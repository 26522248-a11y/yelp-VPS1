'use strict';
// Validation-only feature: login/reuse + profile enrich + geo auto-pin, never
// posts a review and never touches items/targets/review_history except the
// separate Seeder E2E check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const { ProxyPool } = require('../src/state/proxies');
const { MockAdapter } = require('../src/adapters/mock');
const { ExecuteEngine } = require('../src/engines/execute');
const policy = require('../src/core/policy');
const { Seeder, inlineTarget } = require('../src/state/seed');
const { syncAccounts } = require('../src/ops/sheetSync');
const { isAgentChrome } = require('../src/ops/chrome');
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
  const cfg = loadConfig({ dataDir: dir, offline: true });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = proxies || new ProxyPool({ items: [] });
  const adapter = (opts.adapterFactory || (() => mockAdapter(cfg, homeAddress, opts)))();
  const engine = new ExecuteEngine({
    cfg, bridge, adapter, proxies: pool, log: quietLog, offline: true,
  });
  return { cfg, bridge, engine, pool };
}

test('E2E: validate --accounts new unpinned -> auto geo/pin/promote -> Seeder.plan picks the account', () => {
  const dir = tmpDir('validate-e2e');
  const proxyFile = path.join(dir, 'proxies.txt');
  fs.writeFileSync(proxyFile, [
    'tx.example.net:7777:user-country-us-state-texas-city-katy:secret',
    'ca.example.net:7777:user-country-us-state-california:secret',
  ].join('\n'));
  const accountsFile = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accountsFile, 'newbie@example.com:secret\n');
  pinTarget(dir, 'biz-katy', { biz: 'BIZ-KATY', city: 'Katy', tz: 'America/Chicago', reviewCount: 200 });
  const out = runCli([
    'validate', '--accounts', accountsFile, '--offline', '--proxies', proxyFile, '--no-sheet', '--json', '--data', dir,
  ], { env: { AGENT_MOCK_LOGIN_REQUIRED: '1', AGENT_MOCK_HOME_ADDRESS: 'Katy, TX' } });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.valid, 1, JSON.stringify(out.json));
  const row = out.json.data.rows[0];
  assert.equal(row.authMode, 'cold_promoted');
  assert.equal(row.pinStatus, 'pinned_auto');
  assert.deepEqual(row.geo, { city: 'Houston', state: 'TX', tz: 'America/Chicago', mismatch: false });
  assert.equal(row.profilePromoted, true);
  assert.equal(row.profile.reviews, 12);

  const cfg = loadConfig({ dataDir: dir });
  const txKey = ProxyPool.fromFile(proxyFile).alive().find(px => /tx\.example\.net/.test(px.host)).key;
  const email = 'newbie@example.com';
  const persistentDir = path.join(cfg.profiles.dir, sha1(email));
  const tmpDirPath = path.join(cfg.tmpDir, `validate-${sha1(email)}`);
  const b = new Bridge(cfg.bridge.file, {});
  try {
    const acc = b.getAccount(email);
    assert.equal(acc.state, 'valid');
    assert.equal(acc.city, 'Houston');
    assert.equal(acc.metro, 'Houston');
    assert.equal(acc.tz, 'America/Chicago');
    assert.equal(acc.sticky_proxy_id, txKey);
    assert.equal(acc.home_address, 'Katy, TX');
    assert.equal(JSON.parse(acc.profile_json).reviews, 12);
    assert.ok(acc.session, 'session saved');
    assert.equal(acc.profile_dir, persistentDir);
    assert.ok(fs.existsSync(persistentDir), 'profile promoted to profiles/<sha1>');
    assert.ok(!fs.existsSync(tmpDirPath), 'tmp/validate-* removed after promote');
  } finally { b.close(); }

  const b2 = new Bridge(cfg.bridge.file, {});
  try {
    const seeder = new Seeder({ cfg, bridge: b2, log: quietLog });
    const plan = seeder.plan({
      fromLegacy: false, onlyTargets: true, limit: 1,
      inlineTargets: [inlineTarget('biz-katy', TEXT)],
    });
    assert.equal(plan.items, 1, JSON.stringify(plan.skipped));
    assert.equal(plan.sample[0].account, email);
    assert.equal(plan.sample[0].target, 'biz-katy');
  } finally { b2.close(); }
});

test('validateAccount reused pinned profile keeps existing pin and never creates tmp/validate-*', async () => {
  const dir = tmpDir('validate-reused');
  const email = 'reuse@example.com';
  const persistentDir = path.join(dir, 'profiles', sha1(email));
  fs.mkdirSync(persistentDir, { recursive: true });
  fs.writeFileSync(path.join(persistentDir, 'Cookies'), 'marker');
  pinAccount(dir, email, {
    city: 'Houston', metro: 'Houston', tz: 'America/Chicago', locale: 'en-US',
    stickyProxyId: 'TXKEY', profileDir: persistentDir,
  });
  const pool = new ProxyPool({ items: [mkProxy('TXKEY', { country: 'us', state: 'texas', city: 'katy' })] });
  const { cfg, bridge, engine } = engineFor(dir, pool, 'Katy, TX', { loginRequired: false });
  try {
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.authMode, 'reused');
    assert.equal(res.pinStatus, 'kept_existing');
    assert.deepEqual(res.geo, { city: 'Houston', state: 'TX', tz: 'America/Chicago', mismatch: false });
    assert.equal(res.profile.reviews, 12);
    assert.ok(!fs.existsSync(path.join(cfg.tmpDir, `validate-${sha1(email)}`)), 'no tmp validate dir for reused profile');
    assert.ok(fs.existsSync(path.join(persistentDir, 'Cookies')));
    const acc = bridge.getAccount(email);
    assert.equal(acc.state, 'valid');
    assert.equal(acc.sticky_proxy_id, 'TXKEY');
    assert.equal(acc.city, 'Houston');
    assert.equal(acc.last_login_at, null, 'reused session is not a fresh login');
    assert.ok(acc.session);
  } finally { engine.close(); bridge.close(); }
});

test('validateAccount --force-cold uses a fresh tmp profile and preserves profiles/<sha1>', async () => {
  const dir = tmpDir('validate-force-cold');
  const email = 'cold@example.com';
  const persistentDir = path.join(dir, 'profiles', sha1(email));
  fs.mkdirSync(persistentDir, { recursive: true });
  fs.writeFileSync(path.join(persistentDir, 'Cookies'), 'keep-me');
  pinAccount(dir, email, {
    city: 'Houston', metro: 'Houston', tz: 'America/Chicago', locale: 'en-US',
    stickyProxyId: 'TXKEY', profileDir: persistentDir,
  });
  const pool = new ProxyPool({ items: [mkProxy('TXKEY', { country: 'us', state: 'texas' })] });
  const { cfg, bridge, engine } = engineFor(dir, pool, 'Katy, TX', { loginRequired: false });
  try {
    const res = await engine.validateAccount(email, { noSheet: true, forceCold: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.authMode, 'cold_temp');
    assert.equal(res.pinStatus, 'kept_existing');
    assert.equal(res.profilePromoted, false);
    assert.ok(!fs.existsSync(path.join(cfg.tmpDir, `validate-${sha1(email)}`)), 'tmp profile cleaned');
    assert.ok(fs.existsSync(path.join(persistentDir, 'Cookies')), 'persistent profile untouched');
    const acc = bridge.getAccount(email);
    assert.equal(acc.profile_dir, persistentDir);
    assert.ok(acc.session);
    assert.ok(Number(acc.last_login_at) > 0);
  } finally { engine.close(); bridge.close(); }
});

test('validateAccount keeps old city with geo.mismatch unless --sync-geo; --sync-geo repins to new state', async () => {
  for (const syncGeo of [false, true]) {
    const dir = tmpDir(`validate-mismatch-${syncGeo ? 'sync' : 'keep'}`);
    const email = syncGeo ? 'm2@example.com' : 'm1@example.com';
    pinAccount(dir, email, {
      city: 'San Francisco', metro: 'San Francisco', tz: 'America/Los_Angeles', locale: 'en-US',
      stickyProxyId: 'CAKEY',
    });
    const pool = new ProxyPool({ items: [
      mkProxy('TXKEY', { country: 'us', state: 'texas', city: 'katy' }),
      mkProxy('CAKEY', { country: 'us', state: 'california' }),
    ] });
    const { bridge, engine } = engineFor(dir, pool, 'Katy, TX');
    try {
      const res = await engine.validateAccount(email, { noSheet: true, syncGeo });
      assert.equal(res.verdict, 'valid', JSON.stringify(res));
      assert.equal(res.geo.mismatch, true);
      const acc = bridge.getAccount(email);
      if (!syncGeo) {
        assert.equal(res.pinStatus, 'kept_existing');
        assert.equal(res.geo.city, 'San Francisco');
        assert.equal(res.geo.state, 'CA');
        assert.equal(acc.city, 'San Francisco');
        assert.equal(acc.tz, 'America/Los_Angeles');
        assert.equal(acc.sticky_proxy_id, 'CAKEY');
      } else {
        assert.equal(res.pinStatus, 'pinned_auto');
        assert.equal(res.geo.city, 'Houston');
        assert.equal(res.geo.state, 'TX');
        assert.equal(acc.city, 'Houston');
        assert.equal(acc.tz, 'America/Chicago');
        assert.equal(acc.sticky_proxy_id, 'TXKEY');
        assert.equal(acc.proxy_session, 'user');
      }
    } finally { engine.close(); bridge.close(); }
  }
});

test('validateAccount with no matching state proxy saves city/tz but leaves sticky_proxy_id null', async () => {
  const dir = tmpDir('validate-nomatch');
  const email = 'nomatch@example.com';
  const pool = new ProxyPool({ items: [mkProxy('CAKEY', { country: 'us', state: 'california' })] });
  const { bridge, engine } = engineFor(dir, pool, 'Katy, TX');
  try {
    bridge.upsertAccount({ email, pass: 'pw', state: 'new' });
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.pinStatus, 'no_matching_proxy');
    assert.equal(res.authMode, 'cold_promoted');
    const acc = bridge.getAccount(email);
    assert.equal(acc.city, 'Houston');
    assert.equal(acc.tz, 'America/Chicago');
    assert.equal(acc.sticky_proxy_id, null);
    assert.equal(acc.home_address, 'Katy, TX');
  } finally { engine.close(); bridge.close(); }
});

test('unmapped home_address yields unmapped_geo, stores raw address, and sheet payload keeps it verbatim', async () => {
  const dir = tmpDir('validate-unmapped');
  const email = 'oh@example.com';
  const pool = new ProxyPool({ items: [mkProxy('TXKEY', { country: 'us', state: 'texas' })] });
  const { cfg, bridge, engine } = engineFor(dir, pool, 'Mars, ZZ');
  try {
    bridge.upsertAccount({ email, pass: 'pw', state: 'new' });
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.pinStatus, 'unmapped_geo');
    assert.equal(res.geo.city, null);
    assert.equal(res.geo.state, null);
    assert.equal(res.geo.tz, null);
    assert.equal(res.homeAddress, 'Mars, ZZ');
    const acc = bridge.getAccount(email);
    assert.equal(acc.home_address, 'Mars, ZZ', 'raw address preserved in DB');
    assert.equal(acc.city, null, 'never falls back to New York');
    assert.equal(acc.tz, null, 'never falls back to New York tz');
    assert.equal(acc.sticky_proxy_id, null, 'never auto-pins an unmatched proxy');

    cfg.sheet.configFile = path.join(dir, 'sheet.json');
    fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-U', credentialsFile: '/tmp/x.json' }));
    const header = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên', 'Home address'];
    const capture = [];
    const fakeFetch = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      capture.push({ url, method, body });
      if (url.includes('fields=sheets')) return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
      if (url.includes(':batchUpdate')) return { ok: true, json: async () => ({ replies: [{}] }) };
      if (url.includes(encodeURIComponent('A1:Z1'))) return { ok: true, json: async () => ({ values: [header] }) };
      if (method === 'GET') return { ok: true, json: async () => ({ values: [[email]] }) };
      return { ok: true, json: async () => ({ totalUpdatedCells: 1 }) };
    };
    await syncAccounts({ cfg, bridge, emails: [email], fetchImpl: fakeFetch, tokenProvider: async () => 'tok' });
    const batch = capture.find(c => c.url.includes('values:batchUpdate') && c.body && c.body.data);
    assert.ok(batch, 'sheet batch issued');
    const byCol = Object.fromEntries(batch.body.data.map(d => [d.range.split('!')[1], d.values[0][0]]));
    assert.equal(byCol.L2, 'Mars, ZZ', 'raw home address copied verbatim');
    assert.ok(!Object.values(byCol).some(v => /new york/i.test(String(v))), 'no New York fallback on the sheet');
    assert.equal(byCol.B2, 'pw', 'password written');
    assert.match(String(byCol.K2), /zss=/, 'cookie string written');
  } finally { engine.close(); bridge.close(); }
});

test('validateAccount handles no home_address without crashing and reports no_home_address', async () => {
  const dir = tmpDir('validate-noaddr');
  const email = 'noaddr@example.com';
  pinAccount(dir, email, { city: 'Houston', metro: 'Houston', tz: 'America/Chicago', stickyProxyId: 'TXKEY' });
  const pool = new ProxyPool({ items: [mkProxy('TXKEY', { country: 'us', state: 'texas' })] });
  const { bridge, engine } = engineFor(dir, pool, null);
  try {
    const res = await engine.validateAccount(email, { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.pinStatus, 'no_home_address');
    assert.equal(res.homeAddress, null);
    assert.equal(bridge.getAccount(email).city, 'Houston');
  } finally { engine.close(); bridge.close(); }
});

test('validateAccount marks bad credentials dead and counts magic-link blocker attempts without changing state', async () => {
  const dir = tmpDir('validate-states');
  pinAccount(dir, 'bad@example.com');
  pinAccount(dir, 'link@example.com');
  pinAccount(dir, 'q@example.com');
  const { bridge, engine } = engineFor(dir, new ProxyPool({ items: [] }), null, {
    adapterFactory: () => ({
      login: async ({ email }) => {
        if (email === 'bad@example.com') return { row: { state: 'badpass' } };
        if (email === 'link@example.com') return { row: { state: 'link' } };
        return { row: { state: 'ok' } };
      },
    }),
  });
  try {
    bridge.upsertAccount({ email: 'q@example.com', state: 'quarantined', quarantinedAt: 123 });
    let calls = 0;
    const baseLogin = engine.adapter.login;
    engine.adapter.login = async (args) => { calls++; return baseLogin(args); };
    const bad = await engine.validateAccount('bad@example.com', { noSheet: true });
    assert.equal(bad.verdict, 'invalid');
    assert.equal(bad.detail, 'badpass');
    assert.equal(bridge.getAccount('bad@example.com').state, 'dead');
    assert.equal(bridge.getAccount('bad@example.com').session, null);

    const link = await engine.validateAccount('link@example.com', { noSheet: true });
    assert.equal(link.verdict, 'link');
    assert.equal(link.linkAttempts, 1, 'magic-link blocker records its attempt');
    const linkAcc = bridge.getAccount('link@example.com');
    assert.equal(linkAcc.state, 'valid', 'link result must not change state');
    assert.equal(linkAcc.link_attempts, 1, 'magic-link blocker consumes the attempt budget');

    const q = await engine.validateAccount('q@example.com', { noSheet: true });
    assert.equal(q.verdict, 'blocked');
    assert.equal(q.code, 'ACCOUNT_BANNED');
    assert.equal(q.pinStatus, 'skipped');
    assert.equal(calls, 2, 'quarantined account never reaches login');
    assert.equal(bridge.getAccount('q@example.com').state, 'quarantined');
  } finally { engine.close(); bridge.close(); }
});

test('preflightInfraGate skipIpGuard lets validation ignore unrelated shared /24', () => {
  const dir = tmpDir('validate-ipguard');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  const proxy = { key: 'p1', host: '127.0.0.1', port: 9000, meta: { country: 'us' }, u: '127.0.0.1:9000' };
  const pool = new ProxyPool({ items: [proxy] });
  try {
    b.upsertAccount({ email: 'other@example.com', pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p1', lastIp: '1.2.3.4', lastLoginAt: nowMs - 3600e3 });
    const acc = b.upsertAccount({ email: 'me@example.com', pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p1', lastIp: '1.2.3.4' });
    const blocked = policy.preflightInfraGate({ cfg, bridge: b, account: acc, proxy, proxyPool: pool, exitIp: '1.2.3.4', nowMs });
    assert.ok(blocked.blockers.some(x => x.code === 'EXACT_IP_COLLISION'));
    const allowed = policy.preflightInfraGate({ cfg, bridge: b, account: acc, proxy, proxyPool: pool, exitIp: '1.2.3.4', nowMs, skipIpGuard: true });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.blockers));
  } finally { b.close(); }
});

test('isAgentChrome recognises tmp/validate-<40hex> orphan and rejects short/foreign dirs', () => {
  const own = path.join('C:', 'data', 'tmp');
  const udd = path.join(own, `validate-${'b'.repeat(40)}`);
  const cmd = `chrome.exe --user-data-dir=${udd} --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001`;
  assert.equal(isAgentChrome({ pid: 1, cmd }, { own: [own], legacy: [], profiles: [] }), true);
  assert.equal(isAgentChrome({ pid: 2, cmd: cmd.replace('--remote-debugging-port=25001', '') }, { own: [own], legacy: [], profiles: [] }), false);
  const foreign = `chrome.exe --user-data-dir=${path.join('C:', 'Windows', 'Temp', `validate-${'b'.repeat(40)}`)} --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001`;
  assert.equal(isAgentChrome({ pid: 3, cmd: foreign }, { own: [own], legacy: [], profiles: [] }), false);
  const shortCmd = `chrome.exe --user-data-dir=${path.join(own, 'validate-abcdef012345')} --proxy-server=http://127.0.0.1:25000 --remote-debugging-port=25001`;
  assert.equal(isAgentChrome({ pid: 4, cmd: shortCmd }, { own: [own], legacy: [], profiles: [] }), false);
});

test('CLI validate --dry-run plans pinned accounts, masks PII, and writes nothing', () => {
  const dir = tmpDir('validate-cli-dry');
  pinAccount(dir, 'dry@example.com', { homeAddress: 'Norfolk, VA' });
  const out = runCli(['validate', '--dry-run', '--json', '--offline', '--data', dir]);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.mode, 'dry-run');
  assert.equal(out.json.summary.planned, 1);
  assert.equal(out.json.data.rows[0].email, 'd***@example.com');
  assert.ok(!/dry@example\.com/.test(out.stdout), 'raw email must not reach stdout');
  const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
  try {
    const acc = b.getAccount('dry@example.com');
    assert.equal(acc.last_login_at, null, 'dry-run must not mutate the account');
    assert.equal(acc.session, null);
  } finally { b.close(); }
});

test('CLI validate --accounts --dry-run plans unpinned file accounts without importing', () => {
  const dir = tmpDir('validate-cli-file');
  const file = path.join(dir, 'accounts.txt');
  fs.writeFileSync(file, 'newbie@example.com:secret\n');
  const out = runCli(['validate', '--accounts', file, '--dry-run', '--json', '--offline', '--data', dir]);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.planned, 1);
  assert.equal(out.json.data.rows[0].note, 'will_import_and_borrow_proxy');
  const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
  try { assert.equal(b.getAccount('newbie@example.com'), null, 'dry-run did not import'); } finally { b.close(); }
});
