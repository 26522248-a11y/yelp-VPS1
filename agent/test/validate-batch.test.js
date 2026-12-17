'use strict';
// Bulk-validate hardening: 50-state geo, concurrency/resume, heavy-asset block,
// validate-proxy pool, profile cache stripping, and batched sheet sync.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');

const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const { ProxyPool } = require('../src/state/proxies');
const { MockAdapter } = require('../src/adapters/mock');
const { ExecuteEngine } = require('../src/engines/execute');
const { Seeder, inlineTarget } = require('../src/state/seed');
const { syncAccountsBatch, clearTokenCache } = require('../src/ops/sheetSync');
const { stripProfileCaches } = require('../src/ops/hygiene');
const { Observer } = require('../src/engines/observer');
const geo = require('../src/core/geo');
const policy = require('../src/core/policy');
const { sha1 } = require('../src/core/util');
const { tmpDir, pinAccount, pinTarget, runCli, TEXT } = require('./helpers');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

function mkProxy(key, meta, host) {
  return { key, host: host || `${key.toLowerCase()}.example.net`, port: 7777, u: 'user', p: 'pass', kind: 'http', explicit: true, meta };
}

function mockAdapter(cfg, homeAddress, opts = {}) {
  return new MockAdapter({
    cfg,
    faults: {
      proxyDead: false, link: false, sessionExpired: false, delayMs: 0,
      loginRequired: opts.loginRequired !== false,
      homeAddress: homeAddress || null,
      ...(opts.faults || {}),
    },
  });
}

function engineFor(dir, proxies, homeAddress, opts = {}) {
  const cfg = loadConfig({ dataDir: dir, offline: opts.offline !== false });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = proxies || new ProxyPool({ items: [] });
  const adapter = opts.adapter || mockAdapter(cfg, homeAddress, opts);
  const engine = new ExecuteEngine({
    cfg, bridge, adapter, proxies: pool, validateProxies: opts.validateProxies || null,
    log: quietLog, offline: opts.offline !== false,
  });
  return { cfg, bridge, engine, pool };
}

test('50-state geo: Youngstown OH and Boise ID map to state city/tz; garbage stays unmapped_geo', () => {
  const y = geo.geoFromHomeAddress('Youngstown, OH');
  assert.equal(y.ok, true);
  assert.equal(y.city, 'Youngstown, OH');
  assert.equal(y.state, 'OH');
  assert.equal(y.tz, 'America/New_York');
  assert.equal(y.metro, null);
  const b = geo.geoFromHomeAddress('Boise, ID');
  assert.equal(b.ok, true);
  assert.equal(b.city, 'Boise, ID');
  assert.equal(b.state, 'ID');
  assert.equal(b.tz, 'America/Boise');
  const z = geo.geoFromHomeAddress('Mars, ZZ');
  assert.equal(z.ok, false);
  assert.equal(z.reason, 'unmapped_geo');
  assert.equal(z.state, null);

  const dp = geo.deriveProfile({ city: 'Youngstown, OH' });
  assert.equal(dp.confident, true);
  assert.equal(dp.city, 'Youngstown, OH');
  assert.equal(dp.state, 'OH');
  assert.equal(dp.tz, 'America/New_York');
  // Same-name city in another state must not be swallowed by the Portland OR metro.
  const pm = geo.deriveProfile({ city: 'Portland, ME' });
  assert.equal(pm.city, 'Portland, ME');
  assert.equal(pm.state, 'ME');
  assert.equal(pm.tz, 'America/New_York');

  assert.equal(policy.sameArea('Youngstown, OH', 'Youngstown, OH'), true);
  assert.equal(policy.sameArea('Youngstown, OH', 'Youngstown'), false);
  assert.equal(policy.sameState('Youngstown, OH', 'Columbus, OH'), true);
  assert.equal(policy.sameState('Portland, ME', 'Portland, OR'), false);
});

test('E2E 50 states: validate Youngstown OH saves geo, pins OH proxy, Seeder pairs Ohio target', async () => {
  const dir = tmpDir('validate-youngstown');
  const email = 'ohio@example.com';
  const pool = new ProxyPool({ items: [
    mkProxy('OHKEY', { country: 'us', state: 'ohio' }),
    mkProxy('CAKEY', { country: 'us', state: 'california' }),
  ] });
  const { bridge, engine } = engineFor(dir, pool, 'Youngstown, OH');
  try {
    bridge.upsertAccount({ email, pass: 'pw', state: 'new' });
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.pinStatus, 'pinned_auto');
    assert.deepEqual(res.geo, { city: 'Youngstown, OH', state: 'OH', tz: 'America/New_York', mismatch: false });
    const acc = bridge.getAccount(email);
    assert.equal(acc.city, 'Youngstown, OH');
    assert.equal(acc.tz, 'America/New_York');
    assert.equal(acc.metro, null);
    assert.equal(acc.sticky_proxy_id, 'OHKEY');
    pinTarget(dir, 'biz-oh', { biz: 'BIZ-OH', city: 'Youngstown, OH', tz: 'America/New_York', reviewCount: 200 });
    const seeder = new Seeder({ cfg: loadConfig({ dataDir: dir }), bridge, log: quietLog });
    const plan = seeder.plan({ fromLegacy: false, onlyTargets: true, limit: 1, inlineTargets: [inlineTarget('biz-oh', TEXT)] });
    assert.equal(plan.items, 1, JSON.stringify(plan.skipped));
    assert.equal(plan.sample[0].account, email);
  } finally { engine.close(); bridge.close(); }
});

test('E2E Boise ID: saves America/Boise tz and pins ID proxy', async () => {
  const dir = tmpDir('validate-boise');
  const email = 'idaho@example.com';
  const pool = new ProxyPool({ items: [mkProxy('IDKEY', { country: 'us', state: 'idaho' })] });
  const { bridge, engine } = engineFor(dir, pool, 'Boise, ID');
  try {
    bridge.upsertAccount({ email, pass: 'pw', state: 'new' });
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.deepEqual(res.geo, { city: 'Boise, ID', state: 'ID', tz: 'America/Boise', mismatch: false });
    const acc = bridge.getAccount(email);
    assert.equal(acc.city, 'Boise, ID');
    assert.equal(acc.tz, 'America/Boise');
    assert.equal(acc.sticky_proxy_id, 'IDKEY');
  } finally { engine.close(); bridge.close(); }
});

test('CLI validate --concurrency 3 finishes 6 rows, cleans tmp, and --skip-validated resumes', () => {
  const dir = tmpDir('validate-concurrency');
  const proxyFile = path.join(dir, 'proxies.txt');
  fs.writeFileSync(proxyFile, 'tx.example.net:7777:user-country-us-state-texas-city-katy:secret\n');
  const accountsFile = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accountsFile, Array.from({ length: 6 }, (_, i) => `u${i}@example.com:pw${i}`).join('\n') + '\n');
  const env = { AGENT_MOCK_LOGIN_REQUIRED: '1', AGENT_MOCK_HOME_ADDRESS: 'Katy, TX' };
  const args = ['validate', '--accounts', accountsFile, '--offline', '--proxies', proxyFile, '--no-sheet', '--concurrency', '3', '--json', '--data', dir];
  const out = runCli(args, { env });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.concurrency, 3);
  assert.equal(out.json.summary.valid, 6, JSON.stringify(out.json.summary));
  assert.equal(out.json.data.rows.length, 6);
  const cfg = loadConfig({ dataDir: dir });
  for (let i = 0; i < 6; i++) {
    assert.ok(fs.existsSync(path.join(cfg.profiles.dir, sha1(`u${i}@example.com`))), `profile promoted for u${i}`);
    assert.ok(!fs.existsSync(path.join(cfg.tmpDir, `validate-${sha1(`u${i}@example.com`)}`)), `no tmp leftover for u${i}`);
  }
  const again = runCli(args, { env });
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.equal(again.json.summary.valid, 0, 'second run skips already-validated rows');
  assert.equal(again.json.summary.skippedAlreadyValidated, 6);
  assert.equal(again.json.data.rows.length, 0);
  const recheck = runCli([...args, '--recheck'], { env });
  assert.equal(recheck.status, 0, recheck.stderr || recheck.stdout);
  assert.equal(recheck.json.summary.valid, 6);
  assert.equal(recheck.json.summary.skippedAlreadyValidated, 0);
});

test('validate passes skipSessionCheck/blockHeavyAssets/fastFail options; reused profile keeps session check', async () => {
  const dir = tmpDir('validate-flags');
  const seen = { profile: [], login: [] };
  const fakeBrowser = { closed: false, close() { this.closed = true; } };
  const adapter = {
    openProfile: async (o) => {
      seen.profile.push(o);
      return { browser: fakeBrowser, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async (o) => {
      seen.login.push(o);
      return {
        row: {
          email: o.email, state: 'ok',
          session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/Chicago', ip: '1.2.3.4' },
          stats: { reviews: 3, photos: 1, friends: 2, name: 'X', avatar: true, elite: false },
          homeAddress: 'Katy, TX',
        },
      };
    },
  };
  const { cfg, bridge, engine } = engineFor(dir, new ProxyPool({ items: [] }), null, { adapter });
  try {
    bridge.upsertAccount({ email: 'fresh@example.com', pass: 'pw', state: 'new' });
    const res = await engine.validateAccount('fresh@example.com', { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(seen.profile[0].skipSessionCheck, true, 'fresh tmp skips checkProfileSession');
    assert.equal(seen.profile[0].blockHeavyAssets, true);
    assert.deepEqual(seen.profile[0].stagger, { minMs: 800, maxMs: 1800 });
    assert.equal(seen.login[0].fastFail, true);
    assert.equal(seen.login[0].blockHeavyAssets, true);
    assert.equal(seen.login[0].proxy, null);

    // Full-assets opt-out reaches both adapter calls.
    bridge.upsertAccount({ email: 'full@example.com', pass: 'pw', state: 'new' });
    await engine.validateAccount('full@example.com', { noSheet: true, blockHeavyAssets: false });
    assert.equal(seen.profile[1].blockHeavyAssets, false);
    assert.equal(seen.login[1].blockHeavyAssets, false);

    // Existing persistent profile still runs checkProfileSession (skip=false).
    const email = 'reused@example.com';
    const persistentDir = path.join(cfg.profiles.dir, sha1(email));
    fs.mkdirSync(persistentDir, { recursive: true });
    pinAccount(dir, email, { city: 'Houston', metro: 'Houston', tz: 'America/Chicago', stickyProxyId: 'TXKEY', profileDir: persistentDir });
    seen.profile.length = 0;
    await engine.validateAccount(email, { noSheet: true });
    assert.equal(seen.profile[0].skipSessionCheck, false);
  } finally { engine.close(); bridge.close(); }
});

test('block/r429/tokfail in validate report proxy health false with cooldown codes and never sleep', async () => {
  const dir = tmpDir('validate-proxy-report');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = new ProxyPool({ items: [
    mkProxy('PBLK', { country: 'us', state: 'texas' }),
    mkProxy('P429', { country: 'us', state: 'texas' }),
    mkProxy('PTOK', { country: 'us', state: 'texas' }),
  ] });
  const states = { 'blk@example.com': 'block', 'r429@example.com': 'r429', 'tok@example.com': 'tokfail' };
  const adapter = {
    openProfile: async () => ({ browser: { close: async () => {} }, loggedIn: false, loginRequired: true, url: 'about:blank' }),
    login: async ({ email }) => ({ row: { email, state: states[email] } }),
  };
  const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: pool, log: quietLog, offline: false });
  try {
    const mk = (email, pin) => bridge.upsertAccount({
      email, pass: 'pw', state: 'valid', city: 'Houston', metro: 'Houston', tz: 'America/Chicago', stickyProxyId: pin,
    });
    mk('blk@example.com', 'PBLK');
    mk('r429@example.com', 'P429');
    mk('tok@example.com', 'PTOK');
    const before = Date.now();
    const blk = await engine.validateAccount('blk@example.com', { noSheet: true });
    assert.equal(blk.verdict, 'retryable');
    assert.ok(pool.health['PBLK'].until > Date.now(), 'block cools proxy immediately (403)');
    const r429 = await engine.validateAccount('r429@example.com', { noSheet: true });
    assert.equal(r429.verdict, 'retryable');
    assert.ok(pool.health['P429'].until > Date.now(), 'r429 cools proxy immediately (429)');
    assert.equal(pool.health['P429'].until - Date.now() <= 180000 + 1000, true);
    assert.ok(Date.now() - before < 3000, 'r429 did not sleep 60s');
    const tok = await engine.validateAccount('tok@example.com', { noSheet: true });
    assert.equal(tok.verdict, 'retryable');
    assert.equal(pool.health['PTOK'].fail, 1);
    assert.ok(!(pool.health['PTOK'].until > Date.now()), 'tokfail is a 3-strike soft failure');
  } finally { engine.close(); bridge.close(); }
});

test('--validate-proxies borrows login exit from validate pool but auto-pins from main pool', async () => {
  const dir = tmpDir('validate-pool-sep');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(cfg.bridge.file, {});
  const mainPool = new ProxyPool({ items: [mkProxy('MKEY', { country: 'us', state: 'texas', city: 'katy' })] });
  const validatePool = new ProxyPool({ items: [mkProxy('VKEY', { country: 'us', state: 'florida', city: 'miami' })] });
  const seen = [];
  const adapter = {
    openProfile: async (o) => {
      seen.push({ kind: 'open', proxy: o.proxy && o.proxy.key });
      return { browser: { close: async () => {} }, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async (o) => {
      seen.push({ kind: 'login', proxy: o.proxy && o.proxy.key });
      return {
        row: {
          email: o.email, state: 'ok',
          session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/Chicago', ip: '1.2.3.4' },
          stats: { reviews: 4, photos: 0, friends: 1, name: 'Sep', avatar: true, elite: false },
          homeAddress: 'Katy, TX',
        },
      };
    },
  };
  const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: mainPool, validateProxies: validatePool, log: quietLog, offline: false });
  try {
    bridge.upsertAccount({ email: 'sep@example.com', pass: 'pw', state: 'new' });
    const res = await engine.validateAccount('sep@example.com', { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.pinStatus, 'pinned_auto');
    assert.deepEqual(seen, [
      { kind: 'open', proxy: 'VKEY' },
      { kind: 'login', proxy: 'VKEY' },
    ], 'all requests for the account use the same validate proxy');
    const acc = bridge.getAccount('sep@example.com');
    assert.equal(acc.sticky_proxy_id, 'MKEY', 'auto-pin comes from the main posting pool');
    assert.equal(acc.city, 'Houston');
  } finally { engine.close(); bridge.close(); }
});

test('stripProfileCaches removes heavy caches but keeps cookies/storage; promote strips before rename', async () => {
  const dir = tmpDir('strip-direct');
  const mk = (rel) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); };
  const caches = ['Default/Cache/c', 'Default/Code Cache/c', 'Default/GPUCache/c', 'Default/DawnGraphiteCache/c',
    'Default/DawnWebGPUCache/c', 'Default/Service Worker/CacheStorage/c', 'GrShaderCache/c', 'GraphiteDawnCache/c',
    'ShaderCache/c', 'BrowserMetrics/c'];
  const keeps = ['Default/Cookies', 'Default/Network/Cookies', 'Default/Local Storage/leveldb/x',
    'Default/Session Storage/x', 'Default/Preferences', 'Local State'];
  for (const rel of [...caches, ...keeps]) mk(rel);
  const res = await stripProfileCaches(dir, {});
  assert.equal(res.removed.length, caches.length);
  for (const rel of caches) assert.equal(fs.existsSync(path.join(dir, rel)), false, `${rel} removed`);
  for (const rel of keeps) assert.equal(fs.existsSync(path.join(dir, rel)), true, `${rel} kept`);

  // Engine promote strips the tmp profile before moving it to profiles/<sha1>.
  const pdir = tmpDir('strip-promote');
  const email = 'strip@example.com';
  const browser = { close: async () => {} };
  const adapter = {
    openProfile: async (o) => {
      const w = (rel) => { const p = path.join(o.profileDir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); };
      w('Default/Cookies'); w('Default/Local Storage/leveldb/x'); w('Default/Cache/c');
      return { browser, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async () => ({
      row: {
        email, state: 'ok',
        session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/Chicago', ip: '1.2.3.4' },
        stats: { reviews: 1, photos: 0, friends: 0, name: 'Strip', avatar: true, elite: false },
        homeAddress: 'Katy, TX',
      },
    }),
  };
  const { cfg, bridge, engine } = engineFor(pdir, new ProxyPool({ items: [] }), null, { adapter });
  try {
    bridge.upsertAccount({ email, pass: 'pw', state: 'new' });
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.profilePromoted, true);
    const persistentDir = path.join(cfg.profiles.dir, sha1(email));
    assert.ok(fs.existsSync(path.join(persistentDir, 'Default/Cookies')));
    assert.ok(fs.existsSync(path.join(persistentDir, 'Default/Local Storage/leveldb/x')));
    assert.ok(!fs.existsSync(path.join(persistentDir, 'Default/Cache')));
    assert.ok(!fs.existsSync(path.join(cfg.tmpDir, `validate-${sha1(email)}`)));

    // --no-promote deletes tmp, never creates profiles/<sha1>, keeps DB session.
    const email2 = 'nopromote@example.com';
    bridge.upsertAccount({ email: email2, pass: 'pw', state: 'new' });
    const res2 = await engine.validateAccount(email2, { noSheet: true, noPromote: true });
    assert.equal(res2.verdict, 'valid', JSON.stringify(res2));
    assert.equal(res2.profilePromoted, false);
    assert.ok(!fs.existsSync(path.join(cfg.profiles.dir, sha1(email2))));
    assert.ok(!fs.existsSync(path.join(cfg.tmpDir, `validate-${sha1(email2)}`)));
    const acc2 = bridge.getAccount(email2);
    assert.equal(acc2.state, 'valid');
    assert.ok(acc2.session);
    assert.equal(acc2.profile_dir, null);
  } finally { engine.close(); bridge.close(); }
});

test('syncAccountsBatch: 10 valid accounts -> 1 OAuth token, batched update+append, raw address/pass/cookie', async () => {
  const dir = tmpDir('sheet-batch');
  const credFile = path.join(dir, 'creds.json');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(credFile, JSON.stringify({
    client_email: 'svc@project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth.test/token',
  }));
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-BATCH', credentialsFile: credFile }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  clearTokenCache();
  const header = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên', 'Home address'];
  let tokenCalls = 0;
  const calls = [];
  const appended = [];
  const batches = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    calls.push({ url, method });
    if (String(url).includes('oauth.test')) {
      tokenCalls++;
      return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    }
    if (String(url).includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
    }
    if (String(url).includes(':append')) {
      appended.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
    }
    if (String(url).includes('values:batchUpdate')) {
      batches.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ replies: [{}] }) };
    }
    if (method === 'GET') {
      // Whole-tab read: header + an existing row for a0.
      return { ok: true, json: async () => ({ values: [header, ['a0@example.com']] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  try {
    for (let i = 0; i < 10; i++) {
      bridge.upsertAccount({
        email: `a${i}@example.com`, pass: `pw${i}`, state: 'valid',
        profileJson: { name: `N${i}`, reviews: 2, photos: 1, friends: 3 },
        homeAddress: `Katy, TX`,
        session: { cookies: [{ name: 'zss', value: `V${i}` }] },
      });
    }
    const r1 = await syncAccountsBatch({
      cfg, bridge, emails: ['a0@example.com', 'a1@example.com', 'a2@example.com', 'a3@example.com', 'a4@example.com'],
      fetchImpl,
    });
    const r2 = await syncAccountsBatch({
      cfg, bridge, emails: ['a5@example.com', 'a6@example.com', 'a7@example.com', 'a8@example.com', 'a9@example.com'],
      fetchImpl,
    });
    assert.equal(tokenCalls, 1, 'OAuth token requested once across both batches');
    assert.ok(batches.length >= 1 && batches.length <= 2, 'at most one batchUpdate per sync call (plus header cells)');
    const b = batches.flatMap(x => x.data);
    const byRange = Object.fromEntries(b.map(d => [d.range.split('!')[1], d.values[0][0]]));
    assert.equal(byRange.B2, 'pw0');
    assert.equal(byRange.K2, 'zss=V0');
    assert.equal(byRange.L2, 'Katy, TX');
    assert.equal(appended.length, 2, 'one append per batch call (no per-row requests)');
    const rows1 = appended[0].values;
    assert.equal(rows1.length, 4, 'a1..a4 appended together');
    assert.equal(rows1[0][0], 'a1@example.com');
    assert.equal(rows1[0][1], 'pw1');
    assert.equal(rows1[0][10], 'zss=V1');
    assert.equal(rows1[0][11], 'Katy, TX');
    assert.equal(appended[1].values.length, 5);
    assert.equal(r1.appended, 4);
    assert.equal(r2.appended, 5);
    assert.ok(calls.length <= 12, `batched request count (${calls.length}) vs 40-60 unbatched (includes Current/Inferred header setup)`);
  } finally { bridge.close(); clearTokenCache(); }
});

test('YelpAdapter keeps validate-only flags opt-in false by default for runJob', async () => {
  const lfPath = require.resolve('../src/browser/loginfarm');
  const prev = require.cache[lfPath];
  const calls = [];
  require.cache[lfPath] = {
    id: lfPath, filename: lfPath, loaded: true,
    exports: {
      openBrowser: async (o) => { calls.push({ kind: 'open', o }); return { first: 't1', close() {} }; },
      checkProfileSession: async (B, o) => {
        calls.push({ kind: 'check', o });
        return { loggedIn: true, loginRequired: false, session: { cookies: [{ name: 'zss', value: 'v' }] } };
      },
      loginFarm: async (o) => { calls.push({ kind: 'login', o }); return { rows: [], stats: {}, browser: null }; },
    },
  };
  try {
    const { createYelpAdapter } = require('../src/adapters/yelp');
    const dir = tmpDir('adapter-defaults');
    const cfg = loadConfig({ dataDir: dir });
    cfg.chrome.launchMinMs = 1;
    cfg.chrome.launchMaxMs = 1;
    cfg.chrome.launchWindowMs = 0;
    const adapter = createYelpAdapter({ cfg, log: quietLog });
    await adapter.openProfile({ tz: 'America/Chicago', locale: 'en-US', email: 'a@b.com' });
    const check = calls.find(x => x.kind === 'check');
    assert.equal(check.o.blockHeavyAssets, false, 'runJob openProfile default: blockHeavyAssets false');
    calls.length = 0;
    await adapter.login({ email: 'a@b.com', pass: 'p', tz: 'America/Chicago' });
    const loginDefault = calls.find(x => x.kind === 'login');
    assert.equal(loginDefault.o.blockHeavyAssets, false);
    assert.equal(loginDefault.o.fastFail, false);
    calls.length = 0;
    await adapter.login({ email: 'a@b.com', pass: 'p', tz: 'America/Chicago', blockHeavyAssets: true, fastFail: true });
    const loginOpt = calls.find(x => x.kind === 'login');
    assert.equal(loginOpt.o.blockHeavyAssets, true);
    assert.equal(loginOpt.o.fastFail, true);
  } finally {
    if (prev) require.cache[lfPath] = prev; else delete require.cache[lfPath];
  }
});

test('blockHeavyAssets patterns target Yelp heavy media/trackers, never captcha images', () => {
  const { HEAVY_ASSET_PATTERNS } = require('../src/browser/loginfarm');
  for (const bad of ['*.png', '*.jpg', '*.jpeg', '*.webp', '*.gif']) {
    assert.equal(HEAVY_ASSET_PATTERNS.includes(bad), false, `global image wildcard forbidden: ${bad}`);
  }
  const matches = (pat, url) => {
    let p = pat;
    if (p.startsWith('*://')) p = '(?:https?)://' + p.slice(4).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    else p = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + p + '$', 'i').test(url);
  };
  const blocked = (url) => HEAVY_ASSET_PATTERNS.some(p => matches(p, url));
  for (const url of [
    'https://imgs.hcaptcha.com/1/abc.png',
    'https://hcaptcha.com/1/api.js',
    'https://captcha-delivery.com/i/abc.jpg',
    'https://geo.captcha-delivery.com/x.png',
    'https://cdn.datadome.co/captcha.js',
  ]) {
    assert.equal(blocked(url), false, `captcha/DataDome must never be blocked: ${url}`);
  }
  assert.equal(blocked('https://s3-media0.fl.yelpcdn.com/bphoto/abc.jpg'), true);
  assert.equal(blocked('https://s3-media3.fl.yelpcdn.com/ephoto/abc.jpg'), true);
  assert.equal(blocked('https://s3-media0.fl.yelpcdn.com/assets/srv0/yelp_large_assets/x.css'), true);
  assert.equal(blocked('https://www.yelp.com/assets/core.js'), false);
  assert.equal(blocked('https://fonts.example.com/font.woff2'), true);
  assert.equal(blocked('https://googleads.g.doubleclick.net/pagead/x'), true);
});

test('syncAccountsBatch retries HTTP 429 and records sheetSyncedAt inside profile_json', async () => {
  const dir = tmpDir('sheet-retry');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-RETRY', credentialsFile: '/tmp/x.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const header = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên', 'Home address'];
  let failedOnce = false;
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    calls.push(`${method} ${url}`);
    if (!failedOnce && method === 'GET' && !String(url).includes('fields=sheets') && !String(url).includes('oauth')) {
      failedOnce = true;
      return { ok: false, status: 429, text: async () => 'rate limited', json: async () => ({}) };
    }
    if (String(url).includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
    }
    if (String(url).includes(':append')) return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
    if (String(url).includes('values:batchUpdate')) return { ok: true, json: async () => ({ replies: [{}] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [header] }) };
    return { ok: true, json: async () => ({}) };
  };
  let slept = 0;
  try {
    bridge.upsertAccount({
      email: 'r0@example.com', pass: 'pw', state: 'valid',
      profileJson: { name: 'R0', reviews: 2, photos: 1, friends: 0 },
      homeAddress: 'Katy, TX', session: { cookies: [{ name: 'zss', value: 'V0' }] },
    });
    bridge.upsertAccount({
      email: 'r1@example.com', pass: 'pw', state: 'valid',
      profileJson: { name: 'R1', reviews: 3, photos: 1, friends: 0 },
      homeAddress: 'Katy, TX', session: { cookies: [{ name: 'zss', value: 'V1' }] },
    });
    const res = await syncAccountsBatch({
      cfg, bridge, emails: ['r0@example.com', 'r1@example.com'], fetchImpl,
      tokenProvider: async () => 'tok', sleepImpl: async () => { slept++; }, retryDelaysMs: [0, 0],
    });
    assert.equal(res.appended, 2);
    assert.equal(failedOnce, true, 'first GET returned 429');
    assert.ok(slept >= 1, 'retry used the injected sleep (no real sleep)');
    assert.ok(calls.filter(c => c.startsWith('GET') && !c.includes('fields=sheets')).length >= 2, 'request was retried');
    for (const email of ['r0@example.com', 'r1@example.com']) {
      const acc = bridge.getAccount(email);
      assert.ok(Number(acc.profile.sheetSyncedAt) > 0, `${email} carries sheetSyncedAt`);
    }
  } finally { bridge.close(); }
});

test('failed sheet batch leaves no sheetSyncedAt; --skip-validated next run resyncs without Chrome', async () => {
  const dir = tmpDir('sheet-resync');
  const credFile = path.join(dir, 'creds.json');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(credFile, JSON.stringify({
    client_email: 'svc@project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth.test/token',
  }));
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-RESYNC', credentialsFile: credFile }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const email = 'resync@example.com';
  bridge.upsertAccount({
    email, pass: 'pw', state: 'valid', city: 'Houston', metro: 'Houston', tz: 'America/Chicago',
    profileJson: { name: 'Resync', reviews: 2, photos: 1, friends: 0 },
    homeAddress: 'Katy, TX', session: { cookies: [{ name: 'zss', value: 'RV' }] },
  });
  const accountsFile = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accountsFile, `${email}:pw\n`);
  const header = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên', 'Home address'];
  const lfPath = require.resolve('../src/browser/loginfarm');
  const prevLf = require.cache[lfPath];
  let browserLaunches = 0;
  require.cache[lfPath] = {
    id: lfPath, filename: lfPath, loaded: true,
    exports: {
      openBrowser: async () => { browserLaunches++; throw new Error('must not open Chrome for skipped row'); },
      checkProfileSession: async () => { throw new Error('must not probe skipped row'); },
      loginFarm: async () => { browserLaunches++; throw new Error('must not login skipped row'); },
    },
  };
  const prevFetch = global.fetch;
  const prevNoDaemon = process.env.AGENT_NO_DAEMON;
  const prevRetryEnv = process.env.AGENT_SHEET_RETRY_MS;
  process.env.AGENT_NO_DAEMON = '1';
  process.env.AGENT_SHEET_RETRY_MS = '0,0';
  const appended = [];
  const fetchFail = async (url, opts = {}) => {
    const s = String(url);
    if (s.includes('oauth.test')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    return { ok: false, status: 429, text: async () => 'rate limited', json: async () => ({}) };
  };
  const fetchOk = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const s = String(url);
    if (s.includes('oauth.test')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    if (s.includes('fields=sheets')) return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
    if (s.includes(':append')) { appended.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) }; }
    if (s.includes('values:batchUpdate')) return { ok: true, json: async () => ({ replies: [{}] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [header] }) };
    return { ok: true, json: async () => ({}) };
  };
  try {
    const { cmdValidate } = require('../src/cli/commands');
    const makeCtx = () => ({
      cfg, bridge, proxies: new ProxyPool({ items: [] }), forensics: null, log: quietLog,
      signal: new AbortController().signal,
      args: {
        cmd: 'validate',
        flags: {
          accounts: accountsFile, noSheet: false, recheck: false, reveal: true, dryRun: false,
          forceCold: false, syncGeo: false, noPromote: false, fullAssets: false, concurrency: 1,
        },
      },
    });
    // Run 1: sheet returns 429 after all retries -> failed, no marker, no Chrome.
    global.fetch = fetchFail;
    const r1 = await cmdValidate(makeCtx());
    assert.equal(r1.summary.skippedAlreadyValidated, 1);
    assert.equal(r1.summary.resyncedSheet, 0);
    assert.equal(r1.summary.sheetSyncFailed, 1);
    assert.equal(r1.data.sheetSync.errors.length, 1);
    assert.equal(r1.data.sheetSync.errors[0].count, 1);
    assert.equal(browserLaunches, 0, 'no Chrome launched in run 1');
    assert.equal(bridge.getAccount(email).profile.sheetSyncedAt, undefined, 'failed batch leaves no marker');
    // Run 2: sheet healthy -> same skipped row is resynced with no Chrome.
    global.fetch = fetchOk;
    const r2 = await cmdValidate(makeCtx());
    assert.equal(r2.summary.skippedAlreadyValidated, 1);
    assert.equal(r2.summary.resyncedSheet, 1);
    assert.equal(r2.summary.sheetSyncFailed, 0);
    assert.equal(r2.summary.total, 0, 'no row was re-validated');
    assert.equal(browserLaunches, 0, 'no openProfile/login for skipped row');
    assert.ok(Number(bridge.getAccount(email).profile.sheetSyncedAt) > 0, 'marker written after resync');
    assert.equal(appended.length, 1);
    const row = appended[0].values[0];
    assert.equal(row[0], email);
    assert.equal(row[1], 'pw');
    assert.equal(row[10], 'zss=RV');
    assert.equal(row[11], 'Katy, TX');
  } finally {
    global.fetch = prevFetch;
    if (prevNoDaemon === undefined) delete process.env.AGENT_NO_DAEMON; else process.env.AGENT_NO_DAEMON = prevNoDaemon;
    if (prevRetryEnv === undefined) delete process.env.AGENT_SHEET_RETRY_MS; else process.env.AGENT_SHEET_RETRY_MS = prevRetryEnv;
    if (prevLf) require.cache[lfPath] = prevLf; else delete require.cache[lfPath];
    bridge.close();
  }
});

test('Observer composes City, ST for non-metro businesses and keeps metro aliases', () => {
  const o = Object.create(Observer.prototype);
  assert.equal(o._composeCity('Youngstown', 'OH'), 'Youngstown, OH');
  assert.equal(o._composeCity('Portland', 'ME'), 'Portland, ME');
  assert.equal(o._composeCity('Katy', 'TX'), 'Katy');
  assert.equal(o._stateFromNode({ location: { state: 'OH' } }), 'OH');
  assert.equal(o._stateFromNode({ location: { state: 'Texas' } }), 'TX');
  assert.equal(o._stateFromNode({}), null);
});
