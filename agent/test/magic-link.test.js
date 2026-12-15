'use strict';
// Magic-link / 2FA regression suite (playbook modules/02 + refs/error-codes):
// response taxonomy, exit-timezone alignment, clean-exit rotation in validate,
// and same-state rotation for country-only proxy pools.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const { ProxyPool } = require('../src/state/proxies');
const { ExecuteEngine } = require('../src/engines/execute');
const { classifyLoginResponse } = require('../src/browser/loginfarm');
const { tmpDir } = require('./helpers');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

function mkProxy(key, meta, host) {
  return { key, host: host || `${key.toLowerCase()}.example.net`, port: 7777, u: `user-${key}`, p: 'pass', kind: 'http', explicit: true, meta };
}

function okAdapter(onCall = () => {}) {
  let seq = 0;
  return {
    openProfile: async (o) => {
      seq++;
      onCall({ kind: 'open', tz: o.tz, proxy: o.proxy && o.proxy.key });
      return { browser: { close: async () => {} }, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async (o) => {
      onCall({ kind: 'login', tz: o.tz, proxy: o.proxy && o.proxy.key, seq });
      return {
        row: {
          email: o.email, state: 'ok',
          session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: o.tz, ip: '1.2.3.4' },
          stats: { reviews: 3, photos: 1, friends: 2, name: 'Magic Test', avatar: true, elite: false },
          homeAddress: 'Los Angeles, CA',
        },
        browser: o.browser,
      };
    },
  };
}

test('classifyLoginResponse: delivery trouble is noise, confirmation text is link, bad password wins', () => {
  assert.equal(classifyLoginResponse({
    status: 200,
    text: 'We had some trouble sending a login link to user@example.com.',
    js: { success: false },
  }), 'noise', 'trouble sending a login link is route/delivery noise, not device 2FA');
  assert.equal(classifyLoginResponse({
    status: 200,
    text: "We need to confirm it's really you. We've sent an email with a login link.",
    js: { success: false },
  }), 'link');
  assert.equal(classifyLoginResponse({
    status: 200,
    text: "We need to confirm it's really you.",
    js: { success: false },
  }), 'link', 'confirmation sentence alone is still a link');
  assert.equal(classifyLoginResponse({
    status: 200,
    text: 'The email address or password you entered is incorrect.',
    js: { success: false, error_fields: ['password'], require_link: true, magic_link: true },
  }), 'badpass', 'error_fields=password wins over require_link/magic_link flags');
  assert.equal(classifyLoginResponse({
    status: 200,
    text: 'Please try again.',
    js: { success: false, require_link: true, magic_link: true },
  }), 'link');
  assert.equal(classifyLoginResponse({ status: 429, text: '', js: null }), 'r429');
  assert.equal(classifyLoginResponse({ status: 403, text: '', js: null }), 'block');
  assert.equal(classifyLoginResponse({ status: 200, text: 'This account has been closed.', js: { success: false } }), 'closed');
});

test('validate borrows exit timezone for an unpinned account so the browser clock matches the exit', async () => {
  const dir = tmpDir('magic-tz');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = new ProxyPool({ items: [mkProxy('PX_CA', { country: 'us' })] });
  const calls = [];
  const logs = [];
  const engine = new ExecuteEngine({
    cfg, bridge, adapter: okAdapter(c => calls.push(c)), proxies: pool, log: {
      info: (ev, data) => logs.push({ ev, data }), warn() {}, error() {}, debug() {},
    }, offline: false,
    exitGeo: {
      geoFor: async () => ({ country: 'US', region: 'California', timezone: 'America/Los_Angeles' }),
      verify: async () => true, close() {},
    },
  });
  try {
    bridge.upsertAccount({ email: 'tz@example.com', pass: 'pw', state: 'new' });
    const res = await engine.validateAccount('tz@example.com', { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.ok(calls.length >= 2);
    assert.ok(calls.every(c => c.tz === 'America/Los_Angeles'), 'both openProfile and login use exit timezone');
    const tzLog = logs.find(l => l.ev === 'login_tz');
    assert.ok(tzLog, 'event:tz is logged before the first credential');
    assert.equal(tzLog.data.tz, 'America/Los_Angeles');
    assert.equal(tzLog.data.source, 'exit_geo');
  } finally { engine.close(); bridge.close(); }
});

test('validate rotates to another clean exit when the first exit returns a magic link', async () => {
  const dir = tmpDir('magic-rotate');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = new ProxyPool({ items: [
    mkProxy('PX_TX1', { country: 'us' }),
    mkProxy('PX_TX2', { country: 'us' }),
    mkProxy('PX_TX3', { country: 'us' }),
  ] });
  const calls = [];
  let seq = 0;
  const adapter = {
    openProfile: async (o) => {
      calls.push({ kind: 'open', proxy: o.proxy && o.proxy.key, tz: o.tz });
      return { browser: { close: async () => {} }, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async (o) => {
      seq++;
      calls.push({ kind: 'login', seq, proxy: o.proxy && o.proxy.key, tz: o.tz });
      if (seq === 1) return { row: { email: o.email, state: 'link', body: "confirm it's really you" }, browser: o.browser };
      return {
        row: {
          email: o.email, state: 'ok',
          session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: o.tz, ip: '1.2.3.4' },
          stats: { reviews: 5, photos: 1, friends: 2, name: 'Second Exit', avatar: true, elite: false },
          homeAddress: 'Katy, TX',
        },
        browser: o.browser,
      };
    },
  };
  const engine = new ExecuteEngine({
    cfg, bridge, adapter, proxies: pool, log: quietLog, offline: false,
    exitGeo: {
      geoFor: async () => ({ country: 'US', region: 'Texas', timezone: 'America/Chicago' }),
      verify: async () => true, close() {},
    },
  });
  try {
    bridge.upsertAccount({ email: 'rotate@example.com', pass: 'pw', state: 'new' });
    const res = await engine.validateAccount('rotate@example.com', { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.linkExitsTried, 2);
    const logins = calls.filter(c => c.kind === 'login');
    assert.equal(logins.length, 2, 'link exit is retried on a fresh exit');
    assert.notEqual(logins[0].proxy, logins[1].proxy, 'second attempt uses a different exit');
    assert.ok(logins.every(c => c.tz === 'America/Chicago'));
    const acc = bridge.getAccount('rotate@example.com');
    assert.equal(acc.state, 'valid');
    assert.equal(acc.link_attempts, 0, 'validate never burns the posting magic-link budget');
    const firstProxy = pool.all().find(px => px.key === logins[0].proxy);
    assert.equal(pool.health[firstProxy.key].linkFail, 1, 'dirty exit reported LINK');
  } finally { engine.close(); bridge.close(); }
});

test('validate stops after 3 clean exits with link and never marks the account dead', async () => {
  const dir = tmpDir('magic-cap');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(cfg.bridge.file, {});
  const pool = new ProxyPool({ items: [
    mkProxy('PX_1', { country: 'us' }),
    mkProxy('PX_2', { country: 'us' }),
    mkProxy('PX_3', { country: 'us' }),
    mkProxy('PX_4', { country: 'us' }),
  ] });
  const seen = [];
  const adapter = {
    openProfile: async (o) => {
      seen.push(o.proxy && o.proxy.key);
      return { browser: { close: async () => {} }, loggedIn: false, loginRequired: true, url: 'about:blank' };
    },
    login: async (o) => ({ row: { email: o.email, state: 'link', body: "confirm it's really you" }, browser: o.browser }),
  };
  const engine = new ExecuteEngine({
    cfg, bridge, adapter, proxies: pool, log: quietLog, offline: false,
    exitGeo: {
      geoFor: async () => ({ country: 'US', region: 'Texas', timezone: 'America/Chicago' }),
      verify: async () => true, close() {},
    },
  });
  try {
    bridge.upsertAccount({ email: 'cap@example.com', pass: 'pw', state: 'new' });
    const res = await engine.validateAccount('cap@example.com', { noSheet: true });
    assert.equal(res.verdict, 'link');
    assert.equal(res.code, 'NEEDS_EMAIL');
    assert.equal(res.linkExitsTried, 3);
    assert.match(res.reason, /3 clean exits/);
    assert.equal(res.linkAttempts, 3);
    assert.equal(new Set(seen).size, 3, 'three distinct exits tried');
    const acc = bridge.getAccount('cap@example.com');
    assert.equal(acc.state, 'new', 'link is unresolved, not a credential verdict');
    assert.equal(acc.link_attempts, 3, 'each magic-link blocker attempt is counted');
  } finally { engine.close(); bridge.close(); }
});

test('_handleMagicLink rotates a pinned account across country-only exits after geo verification', async () => {
  const cfg = {
    recon: { linkMaxAttempts: 10, linkRotateMs: 30000, proxyTtlSec: 1800, verifyExitGeoOnRotate: true },
    timeouts: {},
  };
  const acc = {
    email: 'm@example.com', city: 'Norfolk', metro: 'Norfolk', tz: 'America/New_York',
    sticky_proxy_id: 'PX_VA1', proxy_session: 'user-PX_VA1',
  };
  const current = { key: 'PX_VA1', host: 'va1.example.net', port: 7777, u: 'user-PX_VA1', p: 'pass', kind: 'http', explicit: true };
  const poolItems = [
    current,
    mkProxy('PX_CA', { country: 'us' }, 'ca.example.net'),
    mkProxy('PX_VA2', { country: 'us' }, 'va2.example.net'),
  ];
  const reports = [];
  let patches = 0;
  const bridge = {
    recordLinkAttempt: () => 1,
    upsertAccount: (p) => {
      patches++;
      if (p.stickyProxyId !== undefined) acc.sticky_proxy_id = p.stickyProxyId;
      if (p.proxySession !== undefined) acc.proxy_session = p.proxySession;
    },
    getAccount: () => acc,
  };
  const proxies = {
    alive: () => poolItems,
    pickSameGeo: () => null,
    pick: () => null,
    byId: () => null,
    report: (px, ok, code) => reports.push({ key: px.key, ok, code }),
  };
  const engine = new ExecuteEngine({
    cfg, bridge, adapter: { close() {} }, proxies, forensics: null, log: quietLog, offline: false,
    exitGeo: {
      geoFor: async () => ({ country: 'US', region: 'Virginia', timezone: 'America/New_York' }),
      verify: async (px, want) => px.key === 'PX_VA2' && want.state === 'VA',
      close() {},
    },
  });
  await assert.rejects(
    engine._handleMagicLink(acc, current),
    e => e.code === 'LINK_ROTATE_RETRY' && e.meta.rotated === true,
  );
  assert.equal(acc.sticky_proxy_id, 'PX_VA2');
  assert.equal(acc.proxy_session, 'user-PX_VA2');
  assert.ok(patches >= 1, 'new exit persisted on the account');
  assert.deepEqual(reports, [{ key: 'PX_VA1', ok: false, code: 'LINK' }], 'dirty exit reported once');
});
