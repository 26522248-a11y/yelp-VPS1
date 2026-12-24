'use strict';
// GPMLogin driver unit tests: session seeding, mapping store, MCP client,
// runner worker pool. No real GPMLogin / Chrome / network: fake localhost only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { AppError, CODES } = require('../src/core/errors');
const seed = require('../src/browser/sessionSeed');
const store = require('../src/browser/gpmloginProfiles');
const gpm = require('../src/browser/gpmlogin');

function docCookie(over = {}) {
  return {
    name: 'zss', value: 'secret-cookie-value', domain: '.yelp.com', path: '/',
    secure: true, httpOnly: true, sameSite: null, expires: Date.now() + 86400000, ...over,
  };
}

test('sessionSeed: Sheet cookie string -> CDP params, expiry ms->s, expired dropped', () => {
  const parsed = seed.parseCookieString('zss=abc%3D; ys=def; __Host-x=1');
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].domain, '.yelp.com');
  assert.equal(parsed[2].domain, '');
  const p = seed.toSetCookieParams(docCookie());
  assert.equal(p.expires > 1e9 && p.expires < 1e11, true, 'expires must be seconds');
  assert.equal(p.url, 'https://www.yelp.com/');
  assert.equal(p.domain, '.yelp.com');
  assert.equal(seed.toSetCookieParams(docCookie({ expires: Date.now() - 1000 })), null, 'expired cookie dropped');
  assert.equal(seed.hasSessionCookie(parsed), true);
  assert.equal(seed.hasSessionCookie([parsed[2]]), false);
});

test('sessionSeed: fingerprint changes when cookie value changes', () => {
  const a = [docCookie()];
  const b = [docCookie({ value: 'rotated' })];
  assert.notEqual(seed.cookiesFingerprint(a), seed.cookiesFingerprint(b));
  assert.equal(seed.cookiesFingerprint(a), seed.cookiesFingerprint([{ ...a[0] }]));
});

test('sessionSeed: resolve candidate order DB -> Sheet -> precheck', async () => {
  const dir = tmpDir('gpm-seed');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'u@example.com', pass: 'p', state: 'valid', session: { proxy_url: '', user_agent: 'UA', cookies: [docCookie()], tz: 'America/Chicago', locale: 'en-US', ip: '' } });
    let sheetCalls = 0;
    const fromDb = await seed.resolveSessionCandidate({ bridge, email: 'u@example.com', sheetReader: async () => { sheetCalls++; return 'zss=sheet'; } });
    assert.equal(fromDb.source, 'db');
    assert.equal(sheetCalls, 0, 'Sheet not read while DB session is alive');

    bridge.upsertAccount({ email: 'u@example.com', session: { cookies: [docCookie({ expires: Date.now() - 1000 })] } });
    const fromSheet = await seed.resolveSessionCandidate({ bridge, email: 'u@example.com', sheetReader: async () => { sheetCalls++; return 'zss=from-sheet; ys=two'; } });
    assert.equal(fromSheet.source, 'sheet');
    assert.equal(sheetCalls, 1);

    await assert.rejects(
      seed.resolveSessionCandidate({ bridge, email: 'u@example.com', sheetReader: async () => { throw new Error('sheets 500'); } }),
      (e) => e && e.sheetReadError === true,
    );

    const now = Date.now();
    bridge.db.prepare("INSERT INTO precheck_results(run_id,email,verdict,code,cookie_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run('pre-test', 'p@example.com', 'valid', 'OK', JSON.stringify([{ name: 'zss', value: 'ledger', domain: '.yelp.com', path: '/', expires: -1 }]), now, now);
    const fromLedger = await seed.resolveSessionCandidate({ bridge, email: 'p@example.com', sheetReader: async () => null });
    assert.equal(fromLedger.source, 'precheck');
    assert.equal(fromLedger.cookies.some(c => c.name === 'zss' && c.value === 'ledger'), true);

    const none = await seed.resolveSessionCandidate({ bridge, email: 'nobody@example.com', sheetReader: async () => null });
    assert.equal(none, null);
  } finally { bridge.close(); }
});

test('gpmloginProfiles: mapping store is atomic and keeps old profile ids in history', () => {
  const dir = tmpDir('gpm-map');
  const cfg = { gpmlogin: { mappingFile: path.join(dir, 'profiles.json') } };
  const a = store.putEntry(cfg, 'User@Example.com', { profileId: 'p1', name: 'user@example.com', status: 'idle' });
  assert.equal(a.profileId, 'p1');
  const b = store.putEntry(cfg, 'user@example.com', { profileId: 'p2', name: 'user@example.com-20261220', status: 'idle' });
  assert.equal(b.history[0], 'p1');
  assert.equal(store.getEntry(cfg, 'USER@example.com').profileId, 'p2');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));
  assert.equal(onDisk.profiles['user@example.com'].profileId, 'p2');
  assert.equal(fs.readdirSync(dir).some(f => f.endsWith('.tmp')), false);
});

test('gpmloginProfiles: orphan cleanup only considers running profiles with a dead ownerPid', () => {
  const dir = tmpDir('gpm-orphan');
  const cfg = { gpmlogin: { mappingFile: path.join(dir, 'profiles.json') } };
  store.putEntry(cfg, 'dead@example.com', { profileId: 'p1', status: 'running', ownerPid: 111 });
  store.putEntry(cfg, 'alive@example.com', { profileId: 'p2', status: 'running', ownerPid: 222 });
  store.putEntry(cfg, 'manual@example.com', { profileId: 'p3', status: 'running', ownerPid: null });
  const orphans = store.orphanRunning(cfg, pid => pid === 222);
  assert.deepEqual(orphans.map(o => o.email), ['dead@example.com']);
});

test('GpmClient: MCP handshake, auth header, structured tool results and redacted errors', async () => {
  const dir = tmpDir('gpm-mcp');
  const token = 'super-secret-token-123';
  const tokenFile = path.join(dir, 'gpmlogin.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      seen.push({ auth: req.headers.authorization, sid: req.headers['mcp-session-id'], method: j.method, name: j.params && j.params.name });
      if (j.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sid-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '1' }, capabilities: {} } }));
        return;
      }
      if (j.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (j.method === 'tools/call' && j.params.name === 'list_groups') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { structuredContent: { success: true, data: { data: [{ id: 'g1', name: 'Default group' }] }, message: 'OK' } } }));
        return;
      }
      if (j.method === 'tools/call' && j.params.name === 'start_profile') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { structuredContent: { success: false, data: null, message: 'profile broken' } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'not found' } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.gpmlogin.url = `http://127.0.0.1:${port}/mcp`;
    cfg.gpmlogin.tokenFile = tokenFile;
    const client = new gpm.GpmClient(cfg);
    await client.init();
    const groups = await client.callTool('list_groups', { page: 1, page_size: 10 });
    assert.equal(groups.data.data[0].name, 'Default group');
    assert.equal(seen[0].auth, `Bearer ${token}`);
    assert.equal(seen[1].sid, 'sid-1');
    await assert.rejects(client.callTool('start_profile', { id: 'x' }), (e) => {
      assert.equal(e.code, CODES.GPM_INFRA);
      assert.equal(e.meta.toolFailure, true);
      assert.equal(JSON.stringify(e.message).includes(token), false);
      return true;
    });
    await client.close();
  } finally { await new Promise(r => server.close(r)); }
});

test('Runner worker pool: posting.concurrency=2 runs two jobs in parallel and claims each item once', async () => {
  const dir = tmpDir('gpm-pool');
  const { pinAccount, pinTarget, sleep } = { ...require('./helpers'), sleep: ms => new Promise(r => setTimeout(r, ms)) };
  pinAccount(dir, 'user1@example.com');
  pinAccount(dir, 'user2@example.com');
  pinTarget(dir);
  for (let i = 2; i <= 4; i++) pinTarget(dir, `biz-${i}`, { biz: `BIZ-biz-${i}` });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([1, 2, 3, 4].map(i => ({
      account: i % 2 ? 'user1@example.com' : 'user2@example.com',
      target: i === 1 ? 'biz-1' : `biz-${i}`,
      payload: { alias: i === 1 ? 'biz-1' : `biz-${i}`, rating: 5, text: 'A long enough review text for the pool test case.' },
    })));
    const cfg = loadConfig({ dataDir: dir });
    cfg.posting = { driver: 'local', concurrency: 2 };
    cfg.action.ratePerSec = 1000;
    const { Runner } = require('../src/engines/runner');
    const log = { debug() {}, info() {}, warn() {}, error() {} };
    const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: false, log, adapterFactory: () => ({ close() {} }) });
    let active = 0, maxActive = 0;
    runner._makeEngine = () => ({
      adapter: { close() {} },
      engine: {
        runJob: async (item) => {
          active++; maxActive = Math.max(maxActive, active);
          await sleep(60);
          active--;
          bridge.complete(item.id, { verdict: 'created', encid: 'ENC-' + item.id });
          return { id: item.id, state: 'DONE', code: 'OK', verdict: 'created', mutated: false };
        },
        close() {}, abort() {},
      },
    });
    const out = await runner.run({ limit: 4, lock: false });
    assert.equal(out.processed, 4);
    assert.equal(out.done, 4);
    assert.equal(maxActive, 2, 'two engines must overlap in time');
    const done = bridge.db.prepare("SELECT COUNT(*) n FROM items WHERE state='DONE'").get().n;
    assert.equal(done, 4);
  } finally { bridge.close(); }
});

test('gpmlogin raw proxy uses colon form for HTTP proxies; engagements schedule +1/+3/+5/+7 and retry once', () => {
  assert.equal(gpm.rawProxyOf({ host: 'h.example', port: 1000, u: 'user-session-a', p: 'pass' }), 'h.example:1000:user-session-a:pass');
  assert.equal(gpm.rawProxyOf({ host: 'h.example', port: 1080, kind: 'socks5', u: 'u', p: 'p' }), 'socks5://u:p@h.example:1080');
  const dir = tmpDir('gpm-eng');
  const cfg = { gpmlogin: { mappingFile: path.join(dir, 'profiles.json'), engagementDays: [1, 3, 5, 7] } };
  store.putEntry(cfg, 'e@example.com', { profileId: 'p1', status: 'idle' });
  const posted = Date.UTC(2026, 0, 1, 12, 0, 0);
  const eng = gpm.scheduleEngagement(cfg, 'e@example.com', 'ENC1', posted);
  assert.deepEqual(Object.keys(eng.due), ['1', '3', '5', '7']);
  for (const d of [1, 3, 5, 7]) {
    const due = eng.due[String(d)];
    assert.ok(due >= posted + d * 86400e3 && due < posted + d * 86400e3 + 4 * 3600e3, `day ${d} due jitter within 0-4h`);
  }
  assert.equal(store.dueEngagements(cfg, posted + 2 * 86400e3).length, 1);
  const allDue = store.dueEngagements(cfg, posted + 10 * 86400e3);
  assert.equal(allDue.length, 4);
  const first = allDue.find(t => t.day === 1);
  store.markEngagementDone(cfg, first.email, first.encid, first.day, posted + 10 * 86400e3);
  let left = store.dueEngagements(cfg, posted + 11 * 86400e3);
  assert.equal(left.length, 3, 'done slot is not due again');
  const second = left.find(t => t.day === 3);
  store.markEngagementFailed(cfg, second.email, second.encid, second.day, posted + 11 * 86400e3);
  left = store.dueEngagements(cfg, posted + 11 * 86400e3 + 3600e3);
  assert.equal(left.some(t => t.day === 3), false, 'failed slot waits ~1 day before retry');
  left = store.dueEngagements(cfg, posted + 12 * 86400e3 + 5 * 3600e3);
  assert.equal(left.some(t => t.day === 3), true, 'failed slot becomes due again after retry_at');
  store.markEngagementFailed(cfg, second.email, second.encid, second.day, posted + 12 * 86400e3 + 5 * 3600e3);
  left = store.dueEngagements(cfg, posted + 30 * 86400e3);
  assert.equal(left.some(t => t.day === 3), false, 'second failure gives up');
  const sum = store.engagementSummary(cfg, posted + 30 * 86400e3);
  assert.equal(sum.failed, 1);
  assert.equal(sum.done, 1);
});

test('proxyMatch: static/live metro+state+timezone rules and least-used selection', async () => {
  const pm = require('../src/net/proxyMatch');
  const sf = { city: 'San Francisco', metro: 'San Francisco', tz: 'America/Los_Angeles' };
  // static tokens
  assert.equal(pm.matchStatic({ host: 'g', port: 1, meta: { country: 'us', state: 'california', city: 'oakland' } }, sf).ok, true);
  assert.equal(pm.matchStatic({ host: 'g', port: 1, meta: { country: 'us', state: 'oregon' } }, sf).ok, false);
  assert.equal(pm.matchStatic({ host: 'g', port: 1, meta: { country: 'us', state: 'california', city: 'los angeles' } }, sf).ok, false);
  assert.equal(pm.matchStatic({ host: 'p', port: 1, meta: { country: 'us' } }, sf).known, false, 'country-only needs live verification');
  // SocksNode generated username tokens: city slug without spaces must match "San Francisco"
  assert.equal(pm.matchStatic({ host: 'global.socksnode.com', port: 10000, u: 'u-country-us-state-california-city-sanfrancisco-session-abcd-lifetime-60', p: 'x' }, sf).ok, true);
  assert.equal(pm.matchStatic({ host: 'global.socksnode.com', port: 10000, u: 'u-country-us-state-california-city-losangeles-session-abcd-lifetime-60', p: 'x' }, sf).ok, false);
  assert.equal(pm.citiesMatch('San Francisco', 'sanfrancisco'), true);
  // Non-metro account stored as "City, ST" must still match the bare city from proxy geo.
  assert.equal(pm.citiesMatch('Jacksonville, FL', 'Jacksonville'), true);
  const jax = { city: 'Jacksonville, FL', tz: 'America/New_York' };
  assert.equal(pm.matchGeo({ country: 'US', region: 'Florida', city: 'Jacksonville', timezone: 'America/New_York' }, jax).ok, true);
  assert.equal(pm.matchStatic({ host: 'g', port: 1, meta: { country: 'us', state: 'florida', city: 'jacksonville' } }, jax).ok, true);
  assert.equal(pm.matchGeo({ country: 'US', region: 'Florida', city: 'Miami', timezone: 'America/New_York' }, jax).ok, false);
  // live geo
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'Oakland', timezone: 'America/Los_Angeles' }, sf).ok, true);
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'Los Angeles', timezone: 'America/Los_Angeles' }, sf).ok, false);
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'San Diego', timezone: 'America/Los_Angeles' }, sf).ok, false);
  assert.equal(pm.matchGeo({ country: 'US', region: 'Texas', city: 'Austin', timezone: 'America/Chicago' }, sf).ok, false);
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'San Francisco', timezone: 'America/Chicago' }, sf).ok, false);
  // Metro area radius: suburb IPs near the metro centre count; other metros in the same state do not.
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'San Leandro', timezone: 'America/Los_Angeles', lat: 37.7249, lon: -122.1561 }, sf).ok, true);
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'Oakland', timezone: 'America/Los_Angeles' }, sf).ok, true);
  assert.equal(pm.matchGeo({ country: 'US', region: 'California', city: 'Fresno', timezone: 'America/Los_Angeles', lat: 36.7378, lon: -119.7871 }, sf).ok, false);
  // selection probes live when metadata is country-only
  const pool = {
    alive: () => [
      { key: 'p1', host: 'h', port: 1, meta: { country: 'us' } },
      { key: 'p2', host: 'h', port: 2, meta: { country: 'us' } },
    ],
    score: () => 1,
  };
  const geoMap = { p1: { country: 'US', region: 'California', city: 'Los Angeles', timezone: 'America/Los_Angeles', ip: '1.1.1.1' }, p2: { country: 'US', region: 'California', city: 'Oakland', timezone: 'America/Los_Angeles', ip: '2.2.2.2' } };
  const exitGeo = { geoFor: async px => geoMap[px.key] || null };
  const picked = await pm.selectMatchingProxy({ pool, exitGeo, account: sf, forceLive: true });
  assert.equal(picked.proxy.key, 'p2');
  assert.equal(picked.geo.city, 'Oakland');
  assert.equal(await pm.selectMatchingProxy({ pool, exitGeo, account: sf, forceLive: true, excludeKeys: ['p2'] }), null);
});

test('execute._resolveGpmProxy auto-pins a matching proxy and replaces a mismatching pin', async () => {
  const { ExecuteEngine } = require('../src/engines/execute');
  const { YelpAdapter } = require('../src/adapters/yelp');
  const dir = tmpDir('gpm-proxymatch');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'sf@example.com', pass: 'p', state: 'valid', city: 'San Francisco', metro: 'San Francisco', tz: 'America/Los_Angeles' });
    const cfg = loadConfig({ dataDir: dir });
    const proxies = [
      { key: 'p-la', host: 'h', port: 1, meta: { country: 'us' } },
      { key: 'p-oak', host: 'h', port: 2, meta: { country: 'us' } },
    ];
    const pool = {
      alive: () => proxies, all: () => proxies,
      byId: id => proxies.find(p => p.key === id) || null,
      healthFor: () => ({ alive: true, dead: false, until: 0 }),
      score: () => 1,
    };
    const geos = {
      'p-la': { country: 'US', region: 'California', city: 'Los Angeles', timezone: 'America/Los_Angeles', ip: '1.1.1.1' },
      'p-oak': { country: 'US', region: 'California', city: 'Oakland', timezone: 'America/Los_Angeles', ip: '2.2.2.2' },
    };
    const adapter = Object.create(YelpAdapter.prototype);
    adapter.cfg = cfg;
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: pool, forensics: null, offline: false, log: { info() {}, warn() {}, error() {}, debug() {} } });
    engine.exitGeo = { geoFor: async px => geos[px.key] || null };
    const acc = bridge.getAccount('sf@example.com');
    const p1 = await engine._resolveGpmProxy(acc);
    assert.equal(p1.key, 'p-oak');
    assert.equal(bridge.getAccount('sf@example.com').sticky_proxy_id, 'p-oak');
    assert.equal(bridge.getAccount('sf@example.com').last_ip, '2.2.2.2');
    // Wrong pinned proxy gets replaced by the matching one.
    bridge.upsertAccount({ email: 'sf2@example.com', pass: 'p', state: 'valid', city: 'San Francisco', metro: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p-la' });
    const acc2 = bridge.getAccount('sf2@example.com');
    const p2 = await engine._resolveGpmProxy(acc2);
    assert.equal(p2.key, 'p-oak');
    assert.equal(bridge.getAccount('sf2@example.com').sticky_proxy_id, 'p-oak');
    // No matching exit -> PROXY_GEO_MISMATCH (blocked, never uses a wrong proxy).
    // Disable provider auto-fetch for this deterministic failure case.
    cfg.posting.autoFetchProxy = false;
    const onlyLa = { ...pool, alive: () => [proxies[0]], all: () => [proxies[0]], byId: id => (id === 'p-la' ? proxies[0] : null) };
    bridge.upsertAccount({ email: 'sf3@example.com', pass: 'p', state: 'valid', city: 'San Francisco', metro: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p-la' });
    engine.proxies = onlyLa;
    await assert.rejects(engine._resolveGpmProxy(bridge.getAccount('sf3@example.com')), e => e.code === CODES.PROXY_GEO_MISMATCH);
  } finally { bridge.close(); }
});

test('Seeder allows a valid same-metro account without pinned proxy on the GPMLogin path; capacity CLI counts it', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const { runCli, pinTarget, HOURS, TEXT } = require('./helpers');
  const dir = tmpDir('gpm-seed-nopin');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({
      email: 'nopin@example.com', pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', locale: 'en-US',
      session: { cookies: [{ name: 'zss', value: 'v', domain: '.yelp.com', path: '/', expires: Date.now() + 86400000 }] },
    });
    bridge.upsertTarget({ alias: 'biz-nopin', biz: 'BIZ-NP', name: 'NP', city: 'San Francisco', tz: 'America/Los_Angeles', hoursJson: HOURS, reviewCount: 200, category: 'Cafe' });
    const cfg = loadConfig({ dataDir: dir });
    assert.equal(cfg.posting.driver, 'nexium');
    const seeder = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } });
    const plan = seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-nopin', TEXT)], limit: 1 });
    assert.equal(plan.items, 1, JSON.stringify(plan.skipped));
    assert.equal(plan.sample[0].account, 'nopin@example.com');
    bridge.close();
    // Capacity CLI reports the unpinned valid account with session in that metro.
    const cap = runCli(['identity', '--action', 'capacity', '--city', 'San Francisco', '--data', dir, '--json']);
    assert.equal(cap.status, 0, cap.stderr);
    assert.equal(cap.json.data.withSession >= 1, true);
    assert.equal(cap.json.data.pinned, 0);
  } finally { try { bridge.close(); } catch (e) { /* already closed */ } }
});

test('openProfileForPosting: no session source reports exact message and never opens a browser', async () => {
  const dir = tmpDir('gpm-nosession');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.gpmlogin.url = 'http://127.0.0.1:1/mcp'; // would fail if contacted
    cfg.gpmlogin.mappingFile = path.join(dir, 'profiles.json');
    const logs = [];
    const log = { info() {}, warn: (ev, d) => logs.push({ ev, d }), error() {}, debug() {} };
    await assert.rejects(
      gpm.openProfileForPosting({ cfg, bridge, log, account: { email: 'x@example.com', state: 'valid' }, proxy: null, sheetReader: async () => null }),
      (e) => e.code === CODES.GPM_SESSION_FAILED && e.message === 'đăng nhập qua gpm login bằng session không thành công',
    );
    assert.equal(logs.some(l => l.ev === 'gpm_session_failed'), true);
  } finally { bridge.close(); }
});

test('runJob runs static preflight BEFORE GPMLogin proxy resolution/auto-fetch', async () => {
  const { ExecuteEngine } = require('../src/engines/execute');
  const { YelpAdapter } = require('../src/adapters/yelp');
  const { pinTarget, TEXT } = require('./helpers');
  const dir = tmpDir('gpm-preflight-order');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  try {
    bridge.upsertAccount({
      email: 'cool@example.com', pass: 'p', state: 'valid', city: 'San Francisco', metro: 'San Francisco',
      tz: 'America/Los_Angeles', locale: 'en-US',
    });
    bridge.touchAccountAction('cool@example.com'); // active account cooldown (18-36h)
    pinTarget(dir, 'biz-cool', { biz: 'BIZ-COOL', city: 'San Francisco', reviewCount: 200 });
    bridge.seedItems([{ account: 'cool@example.com', target: 'biz-cool', payload: { alias: 'biz-cool', rating: 5, text: TEXT } }]);
    const cfg = loadConfig({ dataDir: dir });
    cfg.posting.driver = 'gpmlogin';
    const adapter = new YelpAdapter({ cfg, log });
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: { alive: () => [] }, forensics: null, offline: false, log });
    let resolveCalls = 0;
    engine._resolveGpmProxy = async () => { resolveCalls++; return null; };
    try {
      const id = bridge.db.prepare("SELECT id FROM items WHERE account='cool@example.com'").get().id;
      const item = bridge.claim({ id });
      const res = await engine.runJob(item);
      assert.equal(res.state, 'PENDING');
      assert.equal(res.code, 'ACCOUNT_COOLDOWN');
      assert.equal(resolveCalls, 0, 'proxy resolution/auto-fetch must not run for a deferred item');
    } finally { try { engine.close(); } catch (e) { /* ignore */ } }
  } finally { bridge.close(); }
});

test('CLI exit/refine: GPM failures map to resource/transient; autoFetch skips proxy preflight', () => {
  const { needsProxyPreflight, refineExitForGpm } = require('../src/cli/commands');
  const { EXIT } = require('../src/core/errors');
  assert.equal(needsProxyPreflight({ posting: { driver: 'gpmlogin', autoFetchProxy: true } }), false);
  assert.equal(needsProxyPreflight({ posting: { driver: 'gpmlogin', autoFetchProxy: false } }), true);
  assert.equal(needsProxyPreflight({ posting: { driver: 'nexium', autoFetchProxy: true } }), false);
  assert.equal(needsProxyPreflight({ posting: { driver: 'nexium', autoFetchProxy: false } }), true);
  assert.equal(needsProxyPreflight({ posting: { driver: 'local', autoFetchProxy: true } }), true);
  assert.equal(refineExitForGpm({ errors: { GPM_SESSION_FAILED: 1 } }, EXIT.OK), EXIT.RESOURCE);
  assert.equal(refineExitForGpm({ errors: { PROXY_GEO_MISMATCH: 2 } }, EXIT.OK), EXIT.RESOURCE);
  assert.equal(refineExitForGpm({ errors: { GPM_INFRA: 1 } }, EXIT.OK), EXIT.TRANSIENT);
  assert.equal(refineExitForGpm({ errors: { GPM_TZ_MISMATCH: 1 } }, EXIT.OK), EXIT.TRANSIENT);
  assert.equal(refineExitForGpm({ errors: {} }, EXIT.OK), EXIT.OK);
  assert.equal(refineExitForGpm({ errors: { GPM_SESSION_FAILED: 1 } }, EXIT.DRIFT), EXIT.DRIFT);
});

test('engagement resolves a fresh proxy via the shared GPM resolver instead of reusing a stale pin', async () => {
  const engagement = require('../src/browser/gpmloginEngagement');
  const dir = tmpDir('gpm-eng-resolve');
  const cfg = {
    gpmlogin: { mappingFile: path.join(dir, 'profiles.json'), engagementDays: [1, 3, 5, 7] },
    sheet: { autoSync: false },
    policy: { activeHours: { enabled: false } },
  };
  const posted = Date.now() - 2 * 86400e3;
  store.putEntry(cfg, 'stale@example.com', { profileId: 'p1', status: 'idle' });
  gpm.scheduleEngagement(cfg, 'stale@example.com', 'ENC-STALE', posted);
  const calls = [];
  const out = await engagement.runDueEngagements({
    cfg,
    bridge: {
      getAccount: () => ({
        email: 'stale@example.com', state: 'valid', city: 'San Francisco',
        tz: 'America/Los_Angeles', sticky_proxy_id: 'expired-geo-key',
      }),
    },
    proxies: { byId: () => { throw new Error('must not reuse stale pin directly'); } },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    nowMs: Date.now(),
    limit: 5,
    deps: {
      resolveProxy: async o => { calls.push(o); return { key: 'fresh-key', host: 'h', port: 1, u: 'u', p: 'p' }; },
      openProfile: async () => ({ browser: { close: async () => {} }, session: {}, source: 'precheck' }),
      lightActions: async () => ({}),
    },
  });
  assert.equal(calls.length >= 1, true, 'resolver was called');
  assert.equal(calls[0].account.email, 'stale@example.com');
  assert.equal(out.done.length >= 1, true, JSON.stringify(out));
  assert.equal(out.done[0].email, 'stale@example.com');
});

test('pipeline run is removed; pipeline status stays ledger-only', () => {
  const { runCli } = require('./helpers');
  const dir = tmpDir('pipeline-removed');
  const res = runCli(['pipeline', 'run', '--accounts', 'x.txt', '--json', '--data', dir]);
  assert.notEqual(res.status, 0);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, 'USAGE_ERROR');
  const st = runCli(['pipeline', 'status', '--json', '--data', dir]);
  assert.notEqual(st.status, 0);
  assert.equal(st.json.code, 'CONFIG_ERROR');
});
