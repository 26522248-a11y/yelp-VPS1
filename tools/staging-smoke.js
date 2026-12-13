'use strict';
// MANUAL staging smoke test. Never part of `npm test`, never automated: it opens
// a real Chrome through a real observer exit and reads one business page.
// It NEVER clicks Post and never writes to an action DB.
//
// Required flags:
//   --confirm-live --data <tempDir> --accounts <file> --proxy-file <file> --alias <A>
//
// Example:
//   node tools/staging-smoke.js --confirm-live --data agent/data/tmp-smoke \
//     --accounts inbox.txt --proxy-file _local/pools/observers.txt --alias my-biz

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'agent', 'bin', 'cli.js');

function argv() {
  const out = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const s = a[i];
    if (!s.startsWith('--')) continue;
    const k = s.slice(2);
    const next = a[i + 1];
    if (!next || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

async function main() {
  const f = argv();
  const missing = ['data', 'accounts', 'proxy-file', 'alias'].filter(k => !f[k]);
  if (f['confirm-live'] !== true || missing.length) {
    console.error(JSON.stringify({
      ok: false,
      error: 'staging smoke is manual and live',
      required: ['--confirm-live', '--data <tempDir>', '--accounts <file>', '--proxy-file <file>', '--alias <A>'],
      missing,
    }));
    process.exit(1);
  }
  const dataDir = path.resolve(ROOT, String(f.data));
  const defaultData = path.join(ROOT, 'agent', 'data');
  if (path.resolve(dataDir) === path.resolve(defaultData)) {
    console.error(JSON.stringify({ ok: false, error: '--data must point at a scratch directory, never agent/data' }));
    process.exit(1);
  }
  if (!fs.existsSync(f.accounts)) { console.error(JSON.stringify({ ok: false, error: `accounts file not found: ${f.accounts}` })); process.exit(1); }
  if (!fs.existsSync(f['proxy-file'])) { console.error(JSON.stringify({ ok: false, error: `proxy file not found: ${f['proxy-file']}` })); process.exit(1); }

  const env = { ...process.env, AGENT_PROXIES: path.resolve(String(f['proxy-file'])) };
  const run = args => spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 300000, windowsHide: true,
  });
  const steps = [];

  // The observer refuses a pool that shares a gateway hostname with the posting
  // pool unless the caller opts in. Pass the flag through when the operator
  // asked for it, or when config.yaml already accepts the shared gateway.
  let allowShared = f['allow-shared-gateway'] === true;
  if (!allowShared) {
    try {
      const cfg = require(path.join(ROOT, 'agent', 'src', 'core', 'config')).load({});
      allowShared = !!(cfg.observer && cfg.observer.allowSharedGateway);
    } catch (e) { allowShared = false; }
  }
  const enrichArgs = ['observe', '--enrich', '--alias', String(f.alias), '--data', dataDir, '--json'];
  if (allowShared) enrichArgs.push('--allow-shared-gateway');

  // 1) anonymous read through the observer pool
  const enrich = run(enrichArgs);
  steps.push({ step: 'observe --enrich', code: enrich.status, allowSharedGateway: allowShared, ok: !!(enrich.stdout && enrich.stdout.includes('"ok":true')) });

  // 2) real Chrome login check + business page probe, no submit
  let browserResult = { ran: false };
  try {
    const { openBrowser, checkProfileSession, setupTab } = require('../agent/src/browser/loginfarm');
    const hygiene = require('../agent/src/ops/hygiene');
    const { ProxyPool } = require('../agent/src/state/proxies');
    const pool = ProxyPool.fromFile(path.resolve(String(f['proxy-file'])));
    const px = pool.alive()[0] || null;
    if (!px) throw new Error('observer pool has no live proxy');
    const script = fs.readFileSync(f.accounts, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
      .map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    if (!script.length) throw new Error('accounts file is empty');
    const B = await openBrowser({ proxy: px, assets: true, log: null });
    const pid = B.chrome && B.chrome.pid;
    try {
      const probe = await checkProfileSession(B, { timeoutMs: 45000 });
      const attached = await B.send('Target.attachToTarget', { targetId: B.first, flatten: true });
      const sid = attached && attached.result && attached.result.sessionId;
      const lane = { sid };
      await setupTab(B, lane, { tz: probe.tz || 'America/New_York', locale: 'en-US', assets: true });
      await B.send('Page.navigate', { url: `https://www.yelp.com/biz/${encodeURIComponent(String(f.alias))}` }, sid);
      await new Promise(r => setTimeout(r, 4000));
      const probeRaw = await B.ev(lane, require('../agent/src/adapters/yelp/dom').journeyProbeJs());
      let page = null;
      try { page = JSON.parse(probeRaw || 'null'); } catch (e) { page = null; }
      browserResult = {
        ran: true,
        loggedIn: !!probe.loggedIn,
        loginRequired: !!probe.loginRequired,
        url: page && page.url,
        title: page && page.title,
        ctaKind: page && page.form && page.form.ctaKind,
        hoursSeen: !!(page && /\\d{1,2}/.test(String(page.open || ''))),
        posted: false,
      };
    } finally {
      await hygiene.closeBrowser(B, { log: null });
      await new Promise(r => setTimeout(r, 500));
      browserResult.zombiePid = !!(pid && require('../agent/src/core/util').pidAlive(pid));
    }
  } catch (e) {
    browserResult = { ran: false, error: String((e && e.message) || e).slice(0, 240) };
  }
  steps.push({ step: 'chrome read-only journey', ...browserResult, ok: browserResult.ran && !browserResult.zombiePid });

  const ok = steps.every(s => s.ok);
  console.log(JSON.stringify({ ok, posted: false, steps }, null, 2));
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error(JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exit(1); });
