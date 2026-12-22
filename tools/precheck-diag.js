#!/usr/bin/env node
'use strict';
// Single-exit precheck diagnostic. Runs agent/src/precheck/worker.js with a synthetic
// canary + one dummy row through one proxy exit and prints a compact JSON diagnosis.
//
// Usage:
//   node tools/precheck-diag.js --fresh [--fp-parity 0] [--tz America/Chicago]
//   node tools/precheck-diag.js --line-file C:\path\proxy-line.txt
//   node tools/precheck-diag.js --line-file ... --keep
//
// --fresh generates one SocksNode sticky proxy via agent/data/socksnode.json
// (or SOCKSNODE_API_KEY / --data <dir>). Never touches bridge.db or real accounts.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');

function usage() {
  console.log([
    'Usage: node tools/precheck-diag.js (--fresh | --line-file <file> | --line <host:port:user:pass>) [options]',
    '',
    'Options:',
    '  --fresh              generate one SocksNode sticky proxy from --data dir',
    '  --line-file <file>   read first host:port:user:pass line from file',
    '  --line <line>        proxy line inline (avoid shell history/PII)',
    '  --data <dir>         data dir for socksnode.json on --fresh (default agent/data)',
    '  --fp-parity <0|1>    set FP_PARITY=0 to disable fingerprint overrides (default: worker default)',
    '  --tz <zone>          browser TZID (default America/Chicago)',
    '  --locale <locale>    browser locale (default en-US)',
    '  --maxt <ms>          worker MAXT (default 90000)',
    '  --row <email:pass>   dummy row appended after canary (default diag-row@example.invalid:wrongpass1)',
    '  --canary-email <e>   override synthetic canary email',
    '  --canary-pass <p>    override synthetic canary password',
    '  --keep               keep temp dir and print its path',
    '  --bw-diag            emit BW_DIAG=1 to worker (per-URL byte breakdown event bw_top; also returned in report)',
    '  --cache-dir <dir>    persistent Chrome cache dir for repeated runs (default: fresh temp per run)',
    '  --help               show this help',
    '',
    'Diagnosis values:',
    '  CLEAN, SOFT_BLOCK_TROUBLE_LINK, ROUTE_NOISE, R403, TOKFAIL, INCOMPLETE, NO_VERDICT',
    'See PRECHECK_DEBUG.md for the debug playbook.',
  ].join('\n'));
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (!a.startsWith('--')) continue;
    const k = a.slice(2).replace(/-/g, '_');
    const next = argv[i + 1];
    if (k === 'fresh' || k === 'keep' || k === 'bw_diag') { out[k] = true; continue; }
    if (next === undefined || next.startsWith('--')) { out[k] = true; continue; }
    out[k] = next; i++;
  }
  return out;
}

function fail(err) {
  console.log(JSON.stringify({ ok: false, error: String(err && err.message || err) }, null, 2));
  process.exit(1);
}

async function getProxyLine(opts) {
  if (opts.line) return String(opts.line).trim();
  if (opts.line_file) {
    const txt = fs.readFileSync(opts.line_file, 'utf8');
    const line = txt.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (!line) throw new Error('line-file is empty: ' + opts.line_file);
    return line;
  }
  if (!opts.fresh) throw new Error('one of --fresh, --line-file or --line is required');
  const api = require(path.join(repoRoot, 'agent', 'src', 'state', 'proxiesApi.js'));
  const dataDir = path.resolve(repoRoot, opts.data || path.join('agent', 'data'));
  const cfg = { dataDir, socksnode: { baseUrl: 'https://socksnode.com/api/v1' } };
  const key = api.readKey(cfg);
  if (!key) throw new Error('SocksNode API key missing in ' + path.join(dataDir, 'socksnode.json'));
  const items = await api.generate({
    apiKey: key, baseUrl: cfg.socksnode.baseUrl, protocol: 'http', country: 'us',
    session: 'sticky', minutes: 60, count: 1, label: 'precheck-diag',
  });
  const it = items && items.find(x => x && x.username && x.password);
  if (!it) throw new Error('SocksNode API returned no proxy credentials');
  return `${it.host || 'global.socksnode.com'}:${it.port || 10000}:${it.username}:${it.password}`;
}

function readJsonLines(file) {
  const out = [];
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.trim()) { try { out.push(JSON.parse(line)); } catch (e) {} }
    }
  } catch (e) {}
  return out;
}

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); return; }
  const line = await getProxyLine(opts);
  const m = line.match(/^([^:]+):(\d+):([^:]+):(.+)$/);
  if (!m) throw new Error('proxy line must be host:port:user:pass');
  const host = m[1], port = m[2], user = m[3], pass = m[4];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-diag-'));
  const rowsFile = path.join(dir, 'rows.txt');
  const outFile = path.join(dir, 'out.jsonl');
  const secretFile = path.join(dir, 'secret.jsonl');
  const canaryEmail = opts.canary_email || ('precheck-probe-' + crypto.randomBytes(6).toString('hex') + '@example.invalid');
  const canaryPass = opts.canary_pass || ('Px' + crypto.randomBytes(9).toString('hex'));
  const rowLine = opts.row || 'diag-row@example.invalid:wrongpass1';
  fs.writeFileSync(rowsFile, `${canaryEmail}:${canaryPass}\n${rowLine}\n`, 'ascii');

  const maxt = Math.max(20000, Number(opts.maxt || 90000));
  const env = Object.assign({}, process.env, {
    BID: '0', LIST: rowsFile, OUT: outFile, SECRET_OUT: secretFile,
    PU: user, PW: pass, PROXY_HOST: host, PROXY_PORT: String(port),
    TZID: opts.tz || 'America/Chicago', LOCALE: opts.locale || 'en-US',
    WIN_SIZE: '900,700', BUDGET: '250', RELOAD_EVERY: '100',
    PACE: '0', LANE_PACE: '0', GATE: '1', CANARY_FIRST: '1',
    NO_MEDIA: '1', BLOCK_URLS: '1', CACHE_MB: '64', MAXT: String(maxt),
    CACHE_DIR: opts.cache_dir ? path.resolve(repoRoot, opts.cache_dir) : path.join(dir, 'cache'),
  });
  if (String(opts.fp_parity) === '0') env.FP_PARITY = '0'; else delete env.FP_PARITY;
  if (opts.bw_diag) env.BW_DIAG = '1'; else delete env.BW_DIAG;
  // Blank out any inherited proxy override vars so the relay is the only egress.
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) delete env[k];

  const workerPath = path.join(repoRoot, 'agent', 'src', 'precheck', 'worker.js');
  const started = Date.now();
  const res = await new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(process.execPath, [workerPath], { cwd: repoRoot, env, stdio: 'ignore', windowsHide: true });
    const killTree = (pid) => {
      try { require(path.join(repoRoot, 'agent', 'src', 'ops', 'hygiene.js')).killProcessTree(pid); }
      catch (e) { try { child.kill(); } catch (x) {} }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, maxt + 15000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, signal: null, timedOut, spawnError: String(e && e.message || e) }); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, timedOut }); });
  });

  const records = readJsonLines(outFile);
  const fpRec = records.find(r => r && r.event === 'fp');
  let fp = null; try { fp = fpRec ? JSON.parse(fpRec.info) : null; } catch (e) {}
  const expectedFp = { hc: 2, dm: 4, tp: 0, sw: 1920, sh: 1080, aw: 1920, ah: 1040, dpr: 1, iw: 884, ih: 549, ow: 900, oh: 700 };
  const fpMismatch = fp ? Object.keys(expectedFp).filter(k => fp[k] !== expectedFp[k]) : ['no-fp-event'];
  const sumRec = records.find(r => r && r.event === 'summary');
  const summary = sumRec ? {
    posted: sumRec.posted, validated: sumRec.validated, success: sumRec.success,
    link: sumRec.link, linkDevice: sumRec.linkDevice, linkDelivery: sumRec.linkDelivery,
    unable: sumRec.unable, closed: sumRec.closed, unknown: sumRec.unknown,
    routeNoise: sumRec.routeNoise, r403: sumRec.r403, r429: sumRec.r429, tokFail: sumRec.tokFail,
    abandonReason: sumRec.abandonReason, path: sumRec.path, budget: sumRec.budget, reloads: sumRec.reloads,
    bytes: sumRec.bytes, mb: sumRec.mb, bytesPerPost: sumRec.bytesPerPost, pageLoads: sumRec.pageLoads,
    lanes: sumRec.lanes,
  } : null;
  const bwRec = records.find(r => r && r.event === 'bw_top');
  const bwTop = bwRec ? { total: bwRec.total, top: bwRec.top } : null;
  const routeNoiseBodies = records.filter(r => r && r.event === 'route_noise_body').map(r => ({
    at: r.at, status: r.status, kind: r.kind, emailKind: r.emailKind, body: r.body,
  }));
  const rows = records.filter(r => r && r.email !== undefined && r.i != null).map(r => ({
    kind: String(r.email).startsWith('precheck-probe-') ? 'canary' : 'row',
    status: r.status, verdict: r.verdict, success: r.success, validated: r.validated,
    linkKind: r.linkKind, tokLen: r.tokLen, tokMs: r.tokMs, postMs: r.postMs,
  }));
  const events = records.filter(r => r && r.event).map(r => r.event);

  let diagnosis = 'NO_VERDICT';
  let hint = 'Inspect summary/events above.';
  const trouble = routeNoiseBodies.some(b => b.kind === 'trouble_link_delivery');
  if (summary && Number(summary.validated) > 0 && Number(summary.routeNoise || 0) === 0) {
    diagnosis = 'CLEAN';
    hint = 'Worker got a password comparison (canary clean). If batch precheck still burns, inspect run.js canary/reuse gate.';
  } else if (trouble) {
    diagnosis = 'SOFT_BLOCK_TROUBLE_LINK';
    hint = 'Yelp did not compare the password and fell back to magic-link (mail delivery failed). Either a burned/flagged exit (retry another fresh exit) or a client-side page flag (check page-context globals: never __fcErr -> __hcErr, screen/DPR parity, no CDP setDeviceMetricsOverride). If it persists across fresh exits, compare the same exit with the fast pipeline. See PRECHECK_DEBUG.md.';
  } else if (summary && Number(summary.routeNoise) > 0) {
    diagnosis = 'ROUTE_NOISE';
    hint = 'Encoded path landed on the magic-link handler and canonical probe also failed. Normally a bad exit; rotate and retry. Check route_noise_body.kind=magic_route.';
  } else if (summary && Number(summary.r403) > 0) {
    diagnosis = 'R403';
    hint = 'HTTP 403/DataDome block. Rotate proxy exit / check provider; not a password verdict.';
  } else if (summary && Number(summary.tokFail) > 0 && Number(summary.posted) === 0) {
    diagnosis = 'TOKFAIL';
    hint = 'hCaptcha token could not be minted (widget callbacks/fail-fast). Check armed widget, __hcErr path, and exit latency.';
  } else if (!summary) {
    diagnosis = 'INCOMPLETE';
    hint = `Worker ${res.timedOut ? 'timed out' : 'exited'} before summary (exit=${res.code} signal=${res.signal}). Check events; kill leftover Chrome if needed.`;
  }

  const report = {
    ok: true,
    diagnosis,
    hint,
    proxy: { host, port, user },
    fpParity: String(opts.fp_parity) === '0' ? 0 : 'default',
    fp,
    fpMismatch,
    summary,
    bwTop,
    routeNoiseBodies,
    rows,
    events,
    worker: { exitCode: res.code, signal: res.signal, timedOut: res.timedOut, elapsedMs: Date.now() - started },
    tempDir: opts.keep ? dir : undefined,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!opts.keep) rmrf(dir);
})().catch(fail);
