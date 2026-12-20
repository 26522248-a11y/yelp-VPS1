#!/usr/bin/env node
'use strict';
// Scheduled review runner: posts exactly one pre-approved review for a job id.
// Job definitions live in <dataDir>/scheduled/jobs.json (no secrets there).
// Accounts come from <dataDir>/scheduled/accounts.txt (email:pass per line, gitignored).
// Usage: node agent/bin/scheduled-post.js --job 2026-12-09 [--json] [--dry-run]
// Exit codes match the CLI: 0 ok, 1 config, 2 rate/timeout, 3 drift, 4 no account/proxy.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Bridge } = require('../src/state/bridge');
const { readLock, isStale } = require('../src/core/lock');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'agent', 'bin', 'cli.js');

function argv() {
  const out = { rest: [] };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const s = a[i];
    if (!s.startsWith('--')) { out.rest.push(s); continue; }
    const k = s.slice(2);
    const next = a[i + 1];
    if (!next || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

function dataDir() {
  return path.resolve(ROOT, process.env.AGENT_DATA || path.join('agent', 'data'));
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return fallback; }
}

function parseAccounts(file) {
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return out; }
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf(':');
    if (i <= 0) continue;
    out.push({ email: s.slice(0, i).trim(), pass: s.slice(i + 1) });
  }
  return out;
}

function openDb(dir) {
  const file = path.join(dir, 'bridge.db');
  if (!fs.existsSync(file)) return null;
  return new Bridge(file, { readOnly: true, busyTimeoutMs: 5000 });
}

function run(args, timeoutMs) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: timeoutMs || 900000, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()); } catch (e) { json = null; }
  return { code: typeof r.status === 'number' ? r.status : 1, json, stderr: String(r.stderr || '').slice(0, 500) };
}

function main() {
  const flags = argv();
  const dir = dataDir();
  const sdir = path.join(dir, 'scheduled');
  const spec = readJson(path.join(sdir, 'jobs.json'), null);
  const jobId = String(flags.job || '');
  const job = spec && (spec.jobs || []).find(j => j.id === jobId);
  const result = { ok: false, job: jobId, at: new Date().toISOString(), steps: [] };

  if (!spec || !job) {
    result.error = 'unknown job id; check ' + path.join(sdir, 'jobs.json');
    finish(result, flags, 1);
  }

  const poolFile = [path.join(sdir, 'accounts.txt'), path.join(dir, 'live-accounts.txt')]
    .find(f => fs.existsSync(f));
  const accounts = poolFile ? parseAccounts(poolFile) : [];
  result.pool = poolFile ? path.basename(poolFile) : null;
  result.poolSize = accounts.length;

  if (!accounts.length) {
    result.error = 'no accounts in scheduled/accounts.txt';
    finish(result, flags, 1);
  }

  const text = String(job.text || '').replace(/\s+/g, ' ').trim();
  result.textChars = text.length;
  // Job spec may carry either a URL or a bare alias; both live on the job first.
  const targetRef = job.url || job.alias || spec.url || spec.alias;
  const rating = Number(job.rating || spec.rating || 5) || 5;
  const alias = (String(targetRef).match(/\/biz\/([A-Za-z0-9_-]+)/) || [])[1]
    || String(targetRef).trim().split(/[\s,;]/)[0];
  if (!alias) {
    result.error = 'job has no url/alias';
    finish(result, flags, 1);
  }

  // The seeder picks the longest-idle eligible account (it already excludes
  // pairs that already reviewed this business, dead accounts and 24h cooldowns).
  const tmpDir = path.join(sdir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const acctFile = path.join(tmpDir, `accounts-${job.id}.txt`);
  const tgtFile = path.join(tmpDir, `targets-${job.id}.txt`);
  fs.writeFileSync(acctFile, accounts.map(a => `${a.email}:${a.pass}`).join('\n') + '\n', 'utf8');
  fs.writeFileSync(tgtFile, `${targetRef}|1|${rating}|${text}\n`, 'utf8');

  const dry = flags['dry-run'] ? ['--dry-run'] : [];
  const daemonUp = isDaemonUp(dir);
  result.mode = daemonUp ? 'daemon' : 'one-shot';
  let code = 0;
  // `seed` is lock-free by design (it only writes PENDING rows), so it must not
  // receive --force-lock: a live daemon's lock is not ours to override.
  const seed = run(['seed', '--from-legacy', '--accounts-only', '--targets-only', '--accounts', acctFile, '--targets', tgtFile, '--limit', '1', '--json', ...dry]);
  result.steps.push({ step: 'seed', exit: seed.code, summary: seed.json && seed.json.summary, error: seed.json && seed.json.error });
  // The credentials file is only needed for the seed import; do not leave
  // email:password copies under scheduled/tmp after the command finishes.
  for (const f of [acctFile, tgtFile]) {
    try { fs.unlinkSync(f); } catch (e) { /* best effort */ }
  }
  if (seed.code !== 0) code = seed.code;

  const seeded = seed.json && seed.json.data && seed.json.data.sample;
  const acct = { email: (seeded && seeded[0] && seeded[0].account) || null };
  if (flags['dry-run']) {
    result.account = acct.email;
    result.ok = false;
    result.error = 'dry-run only (nothing posted)';
    finish(result, flags, 0);
  }
  if (!acct.email) {
    result.account = (itemRow(dir, null, alias) || {}).account || null;
    result.error = 'seeder produced no item (account/target already used, text reused, or no eligible account)';
    finish(result, flags, 4);
  }
  result.account = acct.email;

  const daemonLive = isDaemonUp(dir);
  if (!daemonLive) {
    result.mode = 'one-shot';
  } else {
    result.mode = 'daemon';
  }
  if (!code && !daemonLive) {
    const r = run(['run', '--account-id', acct.email, '--limit', '1', '--json']);
    result.steps.push({ step: 'run', exit: r.code, summary: r.json && r.json.summary, error: r.json && r.json.error });
    if (r.code !== 0) code = r.code;
  }

  // Daemon owns execution when it is up: wait for it to finish this item.
  const waitMs = Math.max(60000, Number(flags['wait-ms'] || 900000));
  const deadline = Date.now() + waitMs;
  if (!code && !flags['dry-run']) {
    for (;;) {
      const row = itemRow(dir, acct.email, alias);
      result.item = row ? { id: row.id, state: row.state, error: row.error_code || null } : null;
      if (!row) break;
      if (row.state === 'DONE' || row.state === 'DEAD') break;
      if (Date.now() > deadline) break;
      sleep(5000);
    }
  } else if (flags['dry-run']) {
    result.item = null;
  }

  result.ok = code === 0 && !!result.item && result.item.state === 'DONE';
  if (!code && result.item && result.item.state === 'DEAD') code = 4;
  if (!result.ok && !result.error) result.error = `finished with item state ${result.item ? result.item.state : 'absent'}`;
  finish(result, flags, result.ok ? 0 : (code || 4));
}

function itemRow(dir, email, alias) {
  let db = null;
  try {
    db = openDb(dir);
    if (!db) return null;
    if (email) {
      return db.prepare('SELECT id, account, state, error_code FROM items WHERE account = ? AND target = ? ORDER BY created_at DESC LIMIT 1')
        .get(email, alias) || null;
    }
    return db.prepare('SELECT id, account, state, error_code FROM items WHERE target = ? ORDER BY created_at DESC LIMIT 1')
      .get(alias) || null;
  } catch (e) {
    return null;
  } finally {
    try { if (db) db.close(); } catch (e) { /* ignore */ }
  }
}

function isDaemonUp(dir) {
  // The daemon owns execution when its control plane answers. Fall back to the
  // SQLite-visible agent.lock (never the removed heartbeat.json) so a live
  // worker is still detected on an older build.
  try {
    const h = run(['health', '--json', '--data', dir], 15000);
    if (h.code === 0 && h.json && h.json.ok && h.json.summary && h.json.summary.daemon === 'up') return true;
  } catch (e) { /* fall through to the lock */ }
  try {
    const cur = readLock(path.join(dir, 'agent.lock'));
    return !!(cur && !isStale(cur));
  } catch (e) {
    return false;
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function finish(result, flags, code) {
  const dir = dataDir();
  const sdir = path.join(dir, 'scheduled');
  try {
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, `${result.job || 'unknown'}.result.json`), JSON.stringify(result, null, 2) + '\n', 'utf8');
    fs.appendFileSync(path.join(sdir, 'run.log'), JSON.stringify(result) + '\n', 'utf8');
  } catch (e) { /* ignore */ }
  if (code !== 0) {
    try {
      spawnSync(process.execPath, [path.join(ROOT, 'agent', 'bin', 'alert.js')], {
        cwd: ROOT,
        windowsHide: true,
        env: {
          ...process.env,
          AGENT_DATA_DIR: dir,
          AGENT_EVENT: 'scheduled_review',
          AGENT_EXIT: String(code),
          AGENT_CODE: String(result.error || '').slice(0, 60),
          AGENT_SUMMARY: JSON.stringify({ job: result.job, account: result.account, item: result.item, error: result.error }),
        },
      });
    } catch (e) { /* alerting must never crash */ }
  }
  if (flags.json) process.stdout.write(JSON.stringify(result) + '\n');
  else process.stdout.write(`[${result.job}] ${result.ok ? 'OK' : 'FAIL'} ${result.error || ''}\n`);
  process.exit(code);
}

main();
