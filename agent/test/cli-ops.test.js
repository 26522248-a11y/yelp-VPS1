'use strict';
// Split suite: shared helpers live in ./helpers.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const tls = require('tls');

const { parse, usageText } = require('../src/cli/args');
const { redactText, redactDeep, sanitizeHtml, maskScalar } = require('../src/core/redact');
const { Bridge } = require('../src/state/bridge');
const { sleep } = require('../src/core/util');
const { load: loadConfig } = require('../src/core/config');
const { Logger } = require('../src/core/log');
const { DaemonEngine } = require('../src/engines/daemonEngine');
const { ExecuteEngine } = require('../src/engines/execute');
const { Runner } = require('../src/engines/runner');
const { AgentDaemon } = require('../src/ops/daemon');
const { RunLock } = require('../src/core/lock');
const { isAgentChrome, pruneProfiles, launchStagger, removeProfileDir, isCdpDisconnectError } = require('../src/ops/chrome');
const { tlsOptions, orderHeaders } = require('../src/net/fingerprint');
const { YelpAdapter, classifyPageLoad, pickReviewCta, ctaKindOf, editorLengthVerdict, journeyProbeJs, createReviewEntry, findCreateReviewPayload, encidFromReviewShare } = require('../src/adapters/yelp');
const { AppError, CODES } = require('../src/core/errors');
const {
  ROOT, CLI, tmpDir, runCli, HOURS, TEXT, pinAccount, pinTarget, seedItem,
  fixture, readItem, fakeBrowser, profileAdapter, runJobWith,
} = require('./helpers');


test('args: strict flags, no prompts, safe defaults', () => {
  const p = parse(['status']);
  assert.equal(p.cmd, 'status');
  assert.equal(parse([]).cmd, 'status');
  assert.throws(() => parse(['run', '--wat']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--limit', 'abc']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['run', '--all', '--limit', '3']), e => e.code === 'USAGE_ERROR');
  assert.throws(() => parse(['inspect', 'a', 'b']), e => e.code === 'USAGE_ERROR');
  const q = parse(['run', '--limit=3', '--account-id', 'a@b.c', '--dry-run']);
  assert.equal(q.flags.limit, 3);
  assert.equal(q.flags.accountId, 'a@b.c');
  assert.equal(q.flags.dryRun, true);
  assert.equal(parse(['run', '--no-guard']).flags.noGuard, true);
  assert.equal(parse(['post', '--alias', 'x', '--guard=false']).flags.guard, false);
  assert.match(usageText(), /Exit codes: 0 ok \| 1 config\/usage \| 2 rate-limit\/timeout \| 3 schema drift \| 4 proxies\/sessions/);
  assert.throws(() => parse(['recon', '--limit', '1']), /unknown command/);
  assert.throws(() => parse(['act', '--limit', '1']), /unknown command/);
});


test('redaction masks cookies, bearer tokens, proxy credentials', () => {
  const text = 'cookie: zss=SECRET123; ys=abc\nAuthorization: Bearer abcdefghijklmnop\nhttp://user:pass@1.2.3.4:8000\nhost:9000:user:pass';
  const out = redactText(text);
  assert.ok(!out.includes('SECRET123'));
  assert.ok(!out.includes('abcdefghijklmnop'));
  assert.ok(!out.includes('user:pass@'));
  assert.ok(out.includes('1.2.3.4'));
  const deep = redactDeep({ password: 'hunter2', session: { cookies: [{ name: 'zss', value: 'x' }] }, nested: { token: 'abc' } });
  assert.equal(deep.password, '***');
  assert.equal(deep.session, '[masked]');
  assert.equal(deep.nested.token, '***');
});


test('HTML sanitizer removes scripts/styles/base64 and keeps structure', () => {
  const html = `<html><head><script>window.x="secret"</script><style>.a{background:url(data:image/png;base64,${'A'.repeat(400)})}</style></head>
    <body><main><form action="/writeareview" method="post"><input name="csrf" value="do-not-leak" type="hidden">
    <label for="rating">Rating</label><button type="submit" data-testid="submit-review">Post Review</button></form></main>
    <svg><path d="M0 0"/></svg></body></html>`;
  const out = sanitizeHtml(html, { maxNodes: 100 });
  assert.ok(!out.outline.includes('secret'));
  assert.ok(!out.outline.includes('AAAA'));
  assert.ok(!out.outline.includes('do-not-leak'));
  assert.ok(out.outline.includes('<form'));
  assert.ok(out.outline.includes('data-testid="submit-review"'));
});

// ---------- Bridge: 4 states, recovery, migration, backup ----------


test('config locks linkMaxAttempts=10 and guard default, strict unknown keys, no lease fields', () => {
  const cfg = loadConfig({ dataDir: tmpDir('cfg-v2') });
  assert.equal(cfg.recon.linkMaxAttempts, 10);
  assert.equal(cfg.action.guard, true);
  assert.equal(cfg.adapters.actionTransport, 'browser');
  assert.equal(cfg.bridge.leaseReconMs, undefined, 'lease fields are gone');
  const dir = tmpDir('strict-config');
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const unknown = write('unknown.yaml', 'agent:\n  action:\n    maxDefer: 3\n');
  assert.throws(() => loadConfig({ configPath: unknown }), /unknown key: agent\.action\.maxDefer/);
  const wrong = write('wrong.yaml', 'agent:\n  action:\n    retryBaseMs: "six"\n');
  assert.throws(() => loadConfig({ configPath: wrong }), /action\.retryBaseMs must be number/);
});


test('deleted engine files stay deleted and the new engine has no session handoff', () => {
  for (const rel of [
    'agent/src/engines/recon.js', 'agent/src/engines/action.js', 'agent/src/engines/orchestrator.js',
    'agent/src/engines/runtimeFactory.js', 'agent/src/state/session.js', 'agent/src/core/breaker.js',
    'agent/src/core/browserSessions.js',
  ]) assert.equal(fs.existsSync(path.join(ROOT, rel)), false, rel);
  const exec = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'execute.js'), 'utf8');
  assert.ok(!/SessionContext/.test(exec));
  assert.ok(/_closeBrowser\(browser \|\| this\.active, profileDir\)/.test(exec));
  assert.ok(/markMutated/.test(exec));
  const yelp = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp.js'), 'utf8');
  assert.ok(!/Math\.random\(/.test(yelp));
  assert.ok(/createSeededRng/.test(yelp));
});


test('logger rotation lock prevents a multi-process rename race', () => {
  const dir = tmpDir('loglock');
  const logger = new Logger({ dir, maxBytes: 120, keep: 2, level: 'info' });
  assert.ok(logger.file);
  const lock = `${logger.file}.rotate.lock`;
  fs.writeFileSync(lock, 'held');
  assert.doesNotThrow(() => logger.info('big_event', { value: 'x'.repeat(400) }));
  assert.equal(fs.existsSync(lock), true);
  fs.unlinkSync(lock);
  assert.doesNotThrow(() => logger.info('rotate_now', { value: 'y'.repeat(400) }));
});

// ---------- End-to-end CLI (mock adapter) ----------


test('run --offline: seed -> execute -> DONE, one JSON object, idempotent rerun', () => {
  const dir = tmpDir('e2e');
  const files = fixture(dir);
  const seeded = runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  assert.equal(seeded.json.data.items, 1);
  const res = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.trim().split('\n').length, 1);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.data.mutated, 1);
  const again = runCli(['run', '--offline', '--limit', '3', '--rate', '20', '--data', dir, '--json']);
  assert.equal(again.status, 0);
  assert.equal(again.json.data.mutated, 0);
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.DONE, 1);
});


test('run --dry-run is plan-only: 0 Chrome, 0 network, 0 DB writes, 0 lock', async () => {
  const dir = tmpDir('dry-plan');
  pinAccount(dir); pinTarget(dir);
  seedItem(dir);
  let adapterCalls = 0;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const runner = new Runner({
    cfg, bridge, proxies: null, forensics: null, offline: true,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    adapterFactory: () => { adapterCalls++; return { close() {} }; },
  });
  try {
    const before = bridge.get(bridge.db.prepare('SELECT id FROM items').get().id);
    const res = await runner.run({ dryRun: true, limit: 1 });
    assert.equal(res.planOnly, true);
    assert.equal(res.plan.length, 1);
    assert.equal(res.plan[0].stage, 'execute');
    assert.equal(adapterCalls, 0);
    assert.equal(fs.existsSync(cfg.lockFile), false);
    const after = bridge.get(before.id);
    assert.equal(after.state, 'PENDING');
    assert.equal(after.attempts, before.attempts);
    assert.equal(after.updated_at, before.updated_at);
  } finally { bridge.close(); }
});


test('guardrail: run without --limit stops at the default 10', () => {
  const dir = tmpDir('guard');
  for (let i = 1; i <= 12; i++) {
    pinAccount(dir, `user${i}@example.com`);
    pinTarget(dir, `biz-${i}`);
    seedItem(dir, `user${i}@example.com`, `biz-${i}`, { text: TEXT + ` ${i}` });
  }
  const act = runCli(['run', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(act.status, 0, act.stdout + act.stderr);
  assert.equal(act.json.data.processed, 10);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.DONE, 10);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.PENDING, 2);
});


test('SCHEMA_DRIFT -> exit 3, sanitized latest_drift.html, missing selectors', () => {
  const dir = tmpDir('drift');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_DRIFT: '1' } });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const htmlFile = path.join(dir, 'debug_snapshots', 'latest_drift.html');
  const metaFile = path.join(dir, 'debug_snapshots', 'latest_drift.json');
  assert.ok(fs.existsSync(htmlFile));
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert.ok(!/<script/i.test(html));
  assert.ok(!html.includes('do-not-leak'));
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  assert.ok(meta.missing.some(m => m.includes('createReview')));
  const inspect = runCli(['inspect', '--snapshot', '--lines', '20', '--data', dir, '--json']);
  assert.equal(inspect.status, 0);
  assert.equal(inspect.json.data.present, true);
});


test('RATE_LIMITED -> exit 2; PROXY_DEAD -> exit 4', () => {
  const dir = tmpDir('rate');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const rate = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_RATE: '1' } });
  assert.equal(rate.status, 2, rate.stdout + rate.stderr);
  assert.equal(rate.json.code, 'RATE_LIMITED');

  const dir2 = tmpDir('proxy');
  const files2 = fixture(dir2);
  runCli(['seed', '--accounts', files2.accounts, '--targets', files2.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir2, '--json']);
  const dead = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir2, '--json'], { env: { AGENT_MOCK_PROXY_DEAD: '1' } });
  assert.equal(dead.status, 4, dead.stdout + dead.stderr);
});


test('hard timeout leaves RUNNING and the next run recovers it', () => {
  const dir = tmpDir('timeout');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const start = Date.now();
  const res = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json', '--timeout-ms', '700'], {
    env: { AGENT_MOCK_DELAY_MS: '5000' }, timeoutMs: 20000,
  });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json.timedOut, true);
  assert.ok(Date.now() - start < 10000);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.stats().byState.RUNNING, 1); } finally { b.close(); }
  const recovered = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.equal(recovered.json.data.done, 1);
});


test('pause blocks batches; resume clears both pause files', () => {
  const dir = tmpDir('pause');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  assert.equal(runCli(['pause', '--reason', 'test', '--data', dir, '--json']).status, 0);
  const paused = runCli(['status', '--data', dir, '--json']);
  assert.equal(paused.json.data.paused.active, true);
  const blocked = runCli(['run', '--offline', '--limit', '1', '--data', dir, '--json']);
  assert.equal(blocked.status, 0);
  assert.equal(blocked.json.summary.paused, 'paused');
  assert.equal(runCli(['resume', '--data', dir, '--json']).status, 0);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.paused.active, false);
});


test('clean --auto archives DONE/DEAD, runs recovery, and writes an atomic backup', () => {
  const dir = tmpDir('clean');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json']);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { b.db.prepare("UPDATE items SET updated_at=? WHERE state='DONE'").run(Date.now() - 90 * 86400000); } finally { b.close(); }
  const clean = runCli(['clean', '--auto', '--data', dir, '--json'], { timeoutMs: 120000 });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(clean.json.summary.integrity, 'ok');
  assert.equal(clean.json.summary.backup, 'ok');
  assert.ok(clean.json.summary.archived >= 1);
  assert.ok(fs.existsSync(path.join(dir, 'archive')));
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.items.total, 0);
});


test('backup CLI creates a readable snapshot via VACUUM INTO', () => {
  const dir = tmpDir('backup-cli');
  pinAccount(dir); pinTarget(dir);
  const out = path.join(dir, 'snapshot.db');
  const res = runCli(['backup', '--out', out, '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.summary.backup, 'ok');
  assert.ok(fs.existsSync(out));
  const b = new Bridge(out, {});
  try { assert.equal(b.getAccount('user1@example.com').email, 'user1@example.com'); } finally { b.close(); }
});


test('backup uses the canonical <db>.backup-<ts>.db name', () => {
  const dir = tmpDir('backup-name');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try { bridge.seedItems([{ account: 'b@x.com', target: 'biz-b', payload: { alias: 'biz-b', text: 'a long enough review body here' } }]); } finally { bridge.close(); }
  const res = runCli(['backup', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(path.basename(res.json.data.file), /^bridge\.db\.backup-.*\.db$/);
});

test('import-done locks stage completed pairs as DONE and never refires', () => {
  const stage = tmpDir('stage-src');
  const src = new Bridge(path.join(stage, 'bridge.db'), {});
  try {
    for (const c of [{ account: 'old@example.com', target: 'old-biz', encid: 'OLD-1' }, { account: 'old2@example.com', target: 'old-biz-2', encid: 'OLD-2' }]) {
      const facts = { alias: c.target, biz: `BIZ-${c.encid}`, rating: 5, text: `completed history text for ${c.target} and long enough` };
      src.seedDone([{ account: c.account, target: c.target, payload: facts, result: { verdict: 'created', encid: c.encid, status: 200 } }]);
    }
  } finally { src.close(); }
  const dir = tmpDir('import-dst');
  const dst = new Bridge(path.join(dir, 'bridge.db'), {});
  try { dst.seedItems([{ account: 'old@example.com', target: 'old-biz', payload: { alias: 'old-biz', text: TEXT } }]); } finally { dst.close(); }
  const first = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.json.data.added, 1);
  assert.equal(first.json.data.upgraded, 1);
  const second = runCli(['import-done', '--from-stage', stage, '--all', '--data', dir, '--json']);
  assert.equal(second.json.data.added, 0);
  assert.equal(second.json.data.upgraded, 0);
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.counts.DONE, 2);
});


test('post runs one alias in one command and dry-run writes nothing', () => {
  const dir = tmpDir('post');
  const files = fixture(dir);
  const dry = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--no-legacy', '--dry-run', '--data', dir, '--json']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.json.summary.mode, 'dry-run');
  assert.equal(runCli(['status', '--data', dir, '--json']).json.data.items.total, 0, 'dry-run must not write');
  const real = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--no-legacy', '--limit', '1', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(real.status, 0, real.stdout + real.stderr);
  assert.equal(real.json.data.done, 1);
  assert.equal(real.json.summary.alias, 'biz-1');
});


test('post claims the requested itemId even when a higher-priority PENDING item exists', () => {
  const dir = tmpDir('post-exact');
  pinAccount(dir, 'wanted@example.com');
  pinTarget(dir, 'biz-wanted');
  pinAccount(dir, 'decoy@example.com');
  pinTarget(dir, 'biz-decoy');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([
      { account: 'wanted@example.com', target: 'biz-wanted', priority: 0, payload: { alias: 'biz-wanted', rating: 5, text: TEXT + ' wanted' } },
      { account: 'decoy@example.com', target: 'biz-decoy', priority: 100, payload: { alias: 'biz-decoy', rating: 5, text: TEXT + ' decoy' } },
    ]);
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'wanted@example.com:pass1\ndecoy@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-wanted', '--rating', '5', '--text', TEXT + ' wanted', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.summary.alias, 'biz-wanted');
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(check.byAccountTarget('wanted@example.com', 'biz-wanted').state, 'DONE');
    assert.equal(check.byAccountTarget('decoy@example.com', 'biz-decoy').state, 'PENDING', 'higher-priority decoy must not be claimed');
  } finally { check.close(); }
});


test('batch seeds and executes in one command', () => {
  const dir = tmpDir('batch');
  const files = fixture(dir);
  const res = runCli(['batch', '--accounts', files.accounts, '--targets', files.targets, '--no-auto-enrich', '--no-legacy', '--limit', '1', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.summary.seeded, 1);
});

// ---------- Seed / policy ----------


test('chrome reaper only matches agent-owned login-farm profiles', () => {
  const own = path.join(ROOT, 'agent', 'data', 'tmp');
  const valid = `chrome.exe --user-data-dir=${path.join(own, 'yfarm-1-2-ab')} --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001`;
  const personal = 'chrome.exe --user-data-dir=C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data';
  const foreign = 'chrome.exe --user-data-dir=C:\\Windows\\Temp\\yfarm-1 --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001';
  assert.equal(isAgentChrome({ pid: 1, cmd: valid }, { own: [own], legacy: [] }), true);
  assert.equal(isAgentChrome({ pid: 2, cmd: personal }, { own: [own], legacy: [] }), false);
  assert.equal(isAgentChrome({ pid: 3, cmd: foreign }, { own: [own], legacy: [] }), false);
});


test('profile pruner only removes stale agent profile dirs', () => {
  const root = tmpDir('profiles');
  const old = new Date(Date.now() - 3 * 3600e3);
  for (const name of ['yfarm-old-1', 'agent-chrome-old-1', 'Personal Chrome Data']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.utimesSync(dir, old, old);
  }
  const removed = pruneProfiles({ ownRoot: root, maxAgeHours: 1 });
  assert.equal(removed.length, 2);
  assert.ok(fs.existsSync(path.join(root, 'Personal Chrome Data')));
});


test('chrome TLS fingerprint options are valid and headers ordered', () => {
  const opts = tlsOptions('chrome', 'www.yelp.com');
  assert.doesNotThrow(() => tls.createSecureContext(opts));
  assert.equal(opts.minVersion, 'TLSv1.2');
  const ordered = orderHeaders('chrome', { cookie: 'a=b', accept: '*/*', 'sec-ch-ua': '"x"', 'user-agent': 'ua' });
  assert.deepEqual(Object.keys(ordered).slice(0, 2), ['sec-ch-ua', 'user-agent']);
});


test('chrome launch stagger delays overlapping launches', async () => {
  const dir = tmpDir('stagger');
  const cfg = { dataDir: dir, chrome: { launchMinMs: 40, launchMaxMs: 80, launchWindowMs: 60000, launchLockTtlMs: 5000 } };
  const a = await launchStagger({ cfg });
  const b = await launchStagger({ cfg });
  assert.equal(a.delayMs, 0);
  assert.ok(b.delayMs >= 40 && b.delayMs <= 80);
});


test('CDP disconnect errors and profile deletion are handled immediately', async () => {
  assert.equal(isCdpDisconnectError(new Error('Target closed')), true);
  assert.equal(isCdpDisconnectError(new Error('timeout')), false);
  const root = tmpDir('profiledel');
  const profile = path.join(root, 'yfarm-test-1');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'lock'), 'x');
  assert.equal(await removeProfileDir(profile, { retries: 2, delayMs: 50 }), true);
  const personal = path.join(root, 'Personal Chrome Data');
  fs.mkdirSync(personal, { recursive: true });
  assert.equal(await removeProfileDir(personal), false);
});


test('gateway proxies keep distinct full user identities for sticky pins', () => {
  const { parseProxies, ProxyPool, keyOf } = require('../src/state/proxies');
  const items = parseProxies('gateway-user-a:pass-a\ngateway-user-b:pass-b\n');
  assert.notEqual(items[0].key, items[1].key);
  assert.equal(new ProxyPool({ items }).byId(items[0].key).u, 'gateway-user-a');
  const parts = keyOf(items[0]).split('|');
  const legacy = `${parts[0]}|${parts[1]}|${parts[2].slice(0, 8)}`;
  assert.equal(new ProxyPool({ items }).byId(legacy).u, 'gateway-user-a');
});

// ---------- Windows/Chrome hygiene + graceful shutdown ----------


test('pruneProfileCache removes caches but never session state', () => {
  const { pruneProfileCache } = require('../src/ops/hygiene');
  const dir = tmpDir('profile-cache');
  for (const rel of ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'GrShaderCache', 'ShaderCache', 'Crashpad', 'Default/Network', 'Default/Local Storage', 'Default/IndexedDB', 'Default/Session Storage']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
  }
  for (const rel of ['Default/Cookies', 'Default/Preferences', 'Local State']) fs.writeFileSync(path.join(dir, rel), 'x');
  const removed = pruneProfileCache(dir);
  assert.ok(removed.includes('Default/Cache'));
  assert.ok(removed.includes('Default/GPUCache'));
  assert.equal(fs.existsSync(path.join(dir, 'Default/Cookies')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Network')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Local Storage')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/IndexedDB')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Default/Preferences')), true);
  assert.equal(fs.existsSync(path.join(dir, 'Local State')), true);
});


test('stale Singleton locks are removed before a launch; retention prunes old files only', () => {
  const { cleanStaleProfileLocks, pruneOldFiles } = require('../src/ops/hygiene');
  const dir = tmpDir('singleton');
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(cleanStaleProfileLocks(dir).sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket']);
  assert.equal(fs.existsSync(path.join(dir, 'SingletonLock')), false);

  const logs = tmpDir('retention');
  const old = new Date(Date.now() - 20 * 86400e3);
  fs.writeFileSync(path.join(logs, 'events-2020-01-01.jsonl'), '{}');
  fs.writeFileSync(path.join(logs, 'events-2099-01-01.jsonl'), '{}');
  fs.utimesSync(path.join(logs, 'events-2020-01-01.jsonl'), old, old);
  const removed = pruneOldFiles(logs, { retainDays: 14, pattern: /^events-.*\.jsonl$/ });
  assert.deepEqual(removed, ['events-2020-01-01.jsonl']);
  assert.equal(fs.existsSync(path.join(logs, 'events-2099-01-01.jsonl')), true);
});


test('killProcessTree kills a live child process tree', async () => {
  const { killProcessTree } = require('../src/ops/hygiene');
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
  await sleep(250);
  assert.equal(killProcessTree(child.pid), true);
  await sleep(400);
  let alive = true;
  try { process.kill(child.pid, 0); } catch (e) { alive = false; }
  assert.equal(alive, false);
});


test('DaemonEngine claims and completes sequentially; kv pause stops before claim', async () => {
  const dir = tmpDir('daemon-engine');
  pinAccount(dir); pinTarget(dir);
  pinAccount(dir, 'user2@example.com');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.proxyCooldownMs = 0;
  cfg.timeouts.idlePollMs = 50;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'user1@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT } },
      { account: 'user2@example.com', target: 'biz-2', payload: { alias: 'biz-2', rating: 5, text: TEXT + ' 2' } },
    ]);
    bridge.upsertTarget({ alias: 'biz-2', biz: 'BIZ-2', name: 'B2', city: 'San Francisco', hoursJson: HOURS, reviewCount: 200 });
    const engine = new DaemonEngine({ cfg, bridge, proxies: null, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true, adapterFactory: () => ({ close() {} }) });
    // Override the engine's adapter with the mock so the job can complete.
    engine._ensureEngine = () => {
      if (!engine.engine) {
        const { MockAdapter } = require('../src/adapters/mock');
        engine.adapter = new MockAdapter({ cfg, log: engine.log });
        engine.engine = new ExecuteEngine({ cfg, bridge, adapter: engine.adapter, proxies: null, forensics: null, log: engine.log, offline: true });
      }
      return engine.engine;
    };
    bridge.setPaused(true, 'test');
    assert.equal(await engine.step(), null);
    assert.equal(bridge.stats().byState.PENDING, 2);
    bridge.setPaused(false);
    const first = await engine.step();
    assert.equal(first.res.state, 'DONE');
    const second = await engine.step();
    assert.equal(second.res.state, 'DONE', `code=${second.res.code}`);
    assert.equal(bridge.stats().byState.DONE, 2);
  } finally { bridge.close(); }
});


test('daemon lock guard reacquires a deleted single-writer lock', () => {
  const dir = tmpDir('lockguard');
  const cfg = loadConfig({ dataDir: dir });
  const d = new AgentDaemon({ cfg, ops: { runner: {}, telemetry: {}, watchdog: {} } });
  d.log = { info() {}, warn() {}, error() {} };
  d.engine = { paused: false, pause() { this.paused = true; } };
  d.lock = new RunLock(cfg.lockFile, { cmd: 'daemon', owner: 'pid:guard', ttlMs: 60000 }).acquire();
  try {
    fs.unlinkSync(cfg.lockFile);
    assert.equal(d._lockGuardOnce(), true);
    assert.ok(fs.existsSync(cfg.lockFile));
  } finally { d.lock.release(); }
});


test('atomic config reload rejects an invalid file and keeps old config', () => {
  const dir = tmpDir('reload');
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(file, 'agent:\n  offline: false\nrunner:\n  intervalSec: 60\n');
  const before = loadConfig({ dataDir: dir, configPath: file });
  const d = new AgentDaemon({ cfg: before, ops: { configPath: file, runner: { intervalSec: 60 }, telemetry: { intervalSec: 60 }, dataDir: dir } });
  d.lastConfigMtime = 0;
  fs.writeFileSync(file, 'runner: [broken yaml');
  assert.equal(d._reloadConfig(), false);
  assert.equal(d.ops.runner.intervalSec, 60);
});


test('daemon disables the observer timer on a shared-gateway CONFIG_ERROR instead of retrying forever', async () => {
  const dir = tmpDir('daemon-observer-guard');
  const posting = path.join(dir, 'proxies.txt');
  const observing = path.join(dir, 'observers.txt');
  fs.writeFileSync(posting, 'gate.example.net:8000:user-a:pass-a\n');
  fs.writeFileSync(observing, 'gate.example.net:8000:user-b:pass-b\n');
  const cfg = loadConfig({ dataDir: dir });
  cfg.proxiesFile = posting;
  cfg.observer.proxyPoolPath = observing;
  cfg.observer.allowSharedGateway = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const warnings = [];
  try {
    const d = new AgentDaemon({
      cfg,
      log: { info() {}, warn(e, p) { warnings.push({ e, p }); }, debug() {}, error() {} },
    });
    d.bridge = bridge;
    await d._observerOnce();
    assert.equal(d.observerDisabled, true, 'timer is disabled, daemon keeps running');
    assert.equal(warnings.filter(w => w.e === 'observer_disabled').length, 1);
    // A second tick is a no-op: the daemon does not hammer the same contradiction.
    await d._observerOnce();
    assert.equal(warnings.filter(w => w.e === 'observer_disabled').length, 1);
  } finally { bridge.close(); }
});


test('control plane exposes only GET /health', async () => {
  const { startControl } = require('../src/ops/control');
  const dir = tmpDir('control');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let control = null;
  try {
    control = await startControl({ cfg: { daemon: { port: 0 } }, engine: { paused: false }, bridge, log: { info() {}, warn() {}, error() {}, debug() {} }, token: '', port: 0 });
    const base = 'http://127.0.0.1:' + control.port;
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.equal(body.paused, false);
    assert.ok(body.queueCounts && typeof body.queueCounts === 'object');
    for (const p of ['/status', '/metrics', '/pause', '/resume']) assert.equal((await fetch(base + p)).status, 404);
    assert.equal((await fetch(base + '/health', { method: 'POST' })).status, 405);
  } finally {
    if (control) await control.close();
    bridge.close();
  }
});


test('control POST /shutdown is token-gated and invokes the daemon stop callback', async () => {
  const { startControl } = require('../src/ops/control');
  const dir = tmpDir('control-shutdown');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let control = null;
  let stopped = 0;
  try {
    control = await startControl({
      cfg: { daemon: { port: 0 } }, engine: { paused: false }, bridge,
      log: { info() {}, warn() {}, error() {}, debug() {} }, token: 'tok', port: 0,
      shutdown: () => { stopped++; },
    });
    const base = 'http://127.0.0.1:' + control.port;
    assert.equal((await fetch(base + '/shutdown', { method: 'POST' })).status, 401);
    const res = await fetch(base + '/shutdown', { method: 'POST', headers: { 'x-control-token': 'tok' } });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).stopping, true);
    await sleep(20);
    assert.equal(stopped, 1);
    assert.equal((await fetch(base + '/shutdown', { headers: { 'x-control-token': 'tok' } })).status, 405);
  } finally {
    if (control) await control.close();
    bridge.close();
  }
});

test('a stale runner.pid is removed, a live one is kept', () => {
  const { cleanStalePidFile, pidAlive } = require('../src/ops/daemon');
  const dir = tmpDir('pid-clean');
  const file = path.join(dir, 'runner.pid');
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, role: 'daemon' }));
  assert.equal(cleanStalePidFile({ pidFile: file }).removed, true);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, role: 'daemon' }));
  assert.equal(cleanStalePidFile({ pidFile: file }).removed, false);
  assert.equal(pidAlive(999999), false);
});

// ---------- P0 regression: seed account preservation ----------


test('post schedules a second account when the alias already has a DONE review (P0)', () => {
  const dir = tmpDir('post-second');
  pinAccount(dir, 'first@example.com');
  pinAccount(dir, 'second@example.com');
  pinTarget(dir, 'biz-1');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account: 'first@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT + ' first visit' } }]);
    const id = b.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get('first@example.com', 'biz-1').id;
    b.claim({ id });
    b.complete(id, { verdict: 'created', encid: 'ENCID1' });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'first@example.com:pass1\nsecond@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT + ' second visit', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1, res.stdout);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = chk.db.prepare("SELECT account, state FROM items WHERE target='biz-1' ORDER BY account").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].account, 'first@example.com');
    assert.equal(rows[0].state, 'DONE');
    assert.equal(rows[1].account, 'second@example.com');
    assert.equal(rows[1].state, 'DONE');
  } finally { chk.close(); }
});


test('post never reports a stale DONE row for another account as success (P0)', () => {
  const dir = tmpDir('post-stale');
  pinAccount(dir, 'first@example.com');
  pinTarget(dir, 'biz-1');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account: 'first@example.com', target: 'biz-1', payload: { alias: 'biz-1', rating: 5, text: TEXT } }]);
    const id = b.db.prepare("SELECT id FROM items WHERE target='biz-1'").get().id;
    b.claim({ id });
    b.complete(id, { verdict: 'created', encid: 'ENCID1' });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  // Only a brand-new account with no pinned geo: seeding cannot pair it.
  fs.writeFileSync(accounts, 'fresh@example.com:pass1\n');
  const res = runCli(['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT + ' new', '--accounts', accounts, '--no-auto-enrich', '--no-legacy', '--offline', '--rate', '20', '--data', dir, '--json']);
  assert.notEqual(res.json && res.json.summary && res.json.summary.state, 'DONE', res.stdout);
  assert.equal(res.json.ok, false, res.stdout);
});

// ---------- P0 regression: adapter forwards biz + resolveVisit ----------


test('post only seeds the requested alias and never mixes in the legacy queue (P0)', () => {
  const dir = tmpDir('post-legacy');
  const files = fixture(dir);
  pinTarget(dir, 'biz-legacy');
  const legacy = path.join(dir, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(legacy, 'state.db'));
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT, json TEXT)');
    db.prepare('INSERT INTO records(store,json) VALUES(?,?)').run('queue', JSON.stringify({
      alias: 'biz-legacy', need: 1, rating: 5, texts: [{ text: TEXT + ' legacy text', rating: 5 }],
    }));
  } finally { db.close(); }
  const res = runCli(
    ['post', '--alias', 'biz-1', '--rating', '5', '--text', TEXT, '--accounts', files.accounts, '--no-auto-enrich', '--offline', '--rate', '20', '--data', dir, '--json'],
    { env: { YAR_DATA: legacy } },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(chk.db.prepare("SELECT COUNT(*) n FROM items WHERE target='biz-legacy'").get().n, 0, 'legacy target must not be seeded');
    assert.equal(chk.db.prepare("SELECT COUNT(*) n FROM items WHERE target='biz-1'").get().n, 1);
  } finally { chk.close(); }
});

// ---------- Phu luc P0: identity import keeps hiddenRate for new accounts ----------

test('redactDeep masks a long secret completely and keeps ISO timestamps (P1)', () => {
  assert.equal(maskScalar('abcdefghijklmnopqrstuvwx'), '***');
  assert.equal(redactDeep({ password: 'abcdefghijklmnopqrstuvwx' }).password, '***');
  const stamp = '2026-12-11T13:29:40.123Z';
  const out = redactText(`at ${stamp} login for user@example.com:s3cretPass`);
  assert.ok(out.includes(stamp), out);
  assert.ok(!out.includes('s3cretPass'), out);
  assert.ok(!out.includes('user@example.com:s3cretPass'), out);
  const proxied = redactText('proxy alice:hunter2 applied');
  assert.ok(!proxied.includes('hunter2'), proxied);
});

// ---------- P1 regression: zero-write read-only commands ----------


test('relay returns 502 for plain http when a proxy is pinned (P1)', async () => {
  const { relay } = require('../src/browser/loginfarm');
  const live = new Set();
  const server = relay({ px: { host: '127.0.0.1', port: 9999 } }, live);
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/anything`);
    assert.equal(res.status, 502);
    await res.text();
  } finally {
    await new Promise(r => server.close(r));
  }
});




// ---------- P2 cleanup: one kill path, one profile policy, no legacy tunnel ----------


test('the legacy browser tunnel is deleted and only hygiene owns the process kill (P2)', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'agent', 'src', 'browser', 'tunnel')), false);
  const files = [];
  const walk = d => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.js$/.test(name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'agent', 'src'));
  const hits = files.filter(f => /taskkill/.test(fs.readFileSync(f, 'utf8')) && !/comment|kill process tree|process-kill/i.test(f));
  assert.deepEqual(hits.map(f => path.relative(ROOT, f)), [path.join('agent', 'src', 'ops', 'hygiene.js')]);
});


test('requiring browser/loginfarm has no filesystem side effect (P2)', () => {
  const target = path.join(ROOT, 'agent', 'src', 'browser', 'data');
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  delete require.cache[require.resolve('../src/browser/loginfarm')];
  require('../src/browser/loginfarm');
  assert.equal(fs.existsSync(target), false, 'require must not create browser/data');
});


test('ProfilePolicy keeps persistent session state and deletes only throwaway dirs (P2)', async () => {
  const hygiene = require('../src/ops/hygiene');
  assert.equal(hygiene.isThrowawayProfile('/x/yfarm-1'), true);
  assert.equal(hygiene.isThrowawayProfile('/x/agent-chrome-1'), true);
  assert.equal(hygiene.isThrowawayProfile('/x/profiles/abc123'), false);

  const root = tmpDir('profile-policy');
  const persistent = path.join(root, 'abc123');
  fs.mkdirSync(path.join(persistent, 'Default', 'Cache'), { recursive: true });
  fs.mkdirSync(path.join(persistent, 'Default', 'Local Storage'), { recursive: true });
  fs.writeFileSync(path.join(persistent, 'Default', 'Cookies'), 'x');
  const kept = await hygiene.cleanupProfileAfterClose(persistent, { persistent: true });
  assert.equal(kept.deleted, false);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Cache')), false);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Cookies')), true);
  assert.equal(fs.existsSync(path.join(persistent, 'Default', 'Local Storage')), true);

  const farm = path.join(root, 'yfarm-test-2');
  fs.mkdirSync(farm, { recursive: true });
  fs.writeFileSync(path.join(farm, 'SingletonLock'), 'x');
  assert.deepEqual(hygiene.prepareProfileLaunch(farm), ['SingletonLock']);
  const gone = await hygiene.cleanupProfileAfterClose(farm, { persistent: false, retries: 2, delayMs: 20 });
  assert.equal(gone.deleted, true);
  assert.equal(fs.existsSync(farm), false);
});


test('parseProxyGeo understands state/city/session gateway usernames', () => {
  const { parseProxyGeo } = require('../src/state/proxies');
  const g = parseProxyGeo({ u: 'u-country-us-state-virginia-city-norfolk-session-abc123-lifetime-30' });
  assert.equal(g.country, 'us');
  assert.equal(g.state, 'virginia');
  assert.equal(g.city, 'norfolk');
  assert.equal(g.session, 'abc123');
  const h = parseProxyGeo({ u: 'u-country-us-state-new_york-session-x-lifetime-30' });
  assert.equal(h.state, 'new york');
  assert.equal(h.city, null);
});
