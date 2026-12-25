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


test('execute opens exactly one browser for logged-in and login-required profiles', async () => {
  const cases = [
    { label: 'logged-in', open: { loggedIn: true, loginRequired: false, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }, logins: 0 },
    { label: 'login-required', open: { loggedIn: false, loginRequired: true, reason: 'login_redirect', browser: null }, logins: 1 },
  ];
  for (const c of cases) {
    const dir = tmpDir(`one-browser-${c.label}`);
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const browser = fakeBrowser();
    let opened = 0;
    let logins = 0;
    let createHandle = null;
    const adapter = {
      openProfile: async () => { opened++; return { ...c.open, browser }; },
      login: async ({ browser: b }) => {
        logins++;
        assert.equal(b, browser, 'login must run in the same Chrome');
        return { row: { state: 'ok', session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }, browser };
      },
      create: async (ctx, job) => {
        createHandle = job.handle;
        if (job.onPhase) await job.onPhase('submit');
        return { status: 200, verdict: 'created', encid: 'R1', shape: {} };
      },
      close() {},
    };
    const { res } = await runJobWith(dir, adapter);
    assert.equal(res.state, 'DONE', c.label);
    assert.equal(opened, 1, `${c.label}: one Chrome launch`);
    assert.equal(logins, c.logins, `${c.label}: login count`);
    assert.equal(createHandle, browser, `${c.label}: create uses the opened browser`);
    assert.equal(browser.closed, true, `${c.label}: finally closes the browser`);
  }
});


test('execute closes the browser in finally on every error branch', async () => {
  for (const [label, code] of [['drift', 'SCHEMA_DRIFT'], ['proxy', 'PROXY_DEAD']]) {
    const dir = tmpDir(`close-${label}`);
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const browser = fakeBrowser();
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => { throw new AppError(code, label); },
      close() {},
    };
    const { res } = await runJobWith(dir, adapter);
    assert.equal(browser.closed, true, label);
    assert.ok(['PENDING', 'DEAD'].includes(res.state), label);
  }
});


test('CHALLENGE_BLOCKED/PAGE_LOAD_INCOMPLETE keep snapshot but retry up to maxAttempts; SCHEMA_DRIFT stays fatal', async () => {
  for (const code of ['CHALLENGE_BLOCKED', 'PAGE_LOAD_INCOMPLETE']) {
    const dir = tmpDir(`retry-${code}`);
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const browser = fakeBrowser();
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => { throw new AppError(code, 'blocked'); },
      close() {},
    };
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = true;
    cfg.action.maxAttempts = 4;
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const saved = [];
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null,
      forensics: { saveDrift: async (d) => { saved.push(d); return { file: 'snapshot.html', missing: [] }; } },
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    try {
      const id = bridge.db.prepare('SELECT id FROM items ORDER BY created_at LIMIT 1').get().id;
      const item = bridge.claim({ id });
      const tBefore = Date.now();
      const res = await engine.runJob(item);
      assert.equal(res.state, 'PENDING', `${code}: first failure must retry, not die`);
      assert.equal(res.code, code);
      const row = bridge.get(id);
      assert.equal(row.state, 'PENDING');
      assert.ok(Number(row.next_run_at) - tBefore >= 20 * 60 * 1000, `${code}: challenge shell uses long backoff, not 1.5s loop`);
      assert.equal(saved.length, 1, `${code}: snapshot still saved for debugging`);
      assert.equal(browser.closed, true);
    } finally { bridge.close(); }
  }
  // maxAttempts still terminates the retry loop.
  {
    const dir = tmpDir('retry-cap');
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => { throw new AppError('CHALLENGE_BLOCKED', 'blocked'); },
      close() {},
    };
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = true;
    cfg.action.maxAttempts = 1;
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null,
      forensics: { saveDrift: async () => ({ file: 'snapshot.html', missing: [] }) },
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    try {
      const id = bridge.db.prepare('SELECT id FROM items ORDER BY created_at LIMIT 1').get().id;
      const res = await engine.runJob(bridge.claim({ id }));
      assert.equal(res.state, 'DEAD', 'attempts >= maxAttempts still dies');
    } finally { bridge.close(); }
  }
  // SCHEMA_DRIFT remains fatal on the first attempt.
  {
    const dir = tmpDir('drift-fatal');
    pinAccount(dir); pinTarget(dir); seedItem(dir);
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => { throw new AppError('SCHEMA_DRIFT', 'drift'); },
      close() {},
    };
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = true;
    cfg.action.maxAttempts = 4;
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null,
      forensics: { saveDrift: async () => ({ file: 'snapshot.html', missing: ['x'] }) },
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    try {
      const id = bridge.db.prepare('SELECT id FROM items ORDER BY created_at LIMIT 1').get().id;
      const res = await engine.runJob(bridge.claim({ id }));
      assert.equal(res.state, 'DEAD', 'SCHEMA_DRIFT is still fatal');
    } finally { bridge.close(); }
  }
});


test('target with biz only passes; a 15-char text is refused', async () => {
  const dir = tmpDir('biz-only');
  pinAccount(dir); pinTarget(dir, 'biz-1', { city: null, hoursJson: null });
  seedItem(dir);
  const adapter = profileAdapter();
  const { res } = await runJobWith(dir, adapter, { cfg: c => { c.seed.requireSameMetro = false; } });
  assert.equal(res.state, 'DONE', 'legacy biz-only target still works when strict metro is disabled');
  assert.equal(adapter.state.creates, 1);

  const dir2 = tmpDir('short-text');
  pinAccount(dir2); pinTarget(dir2);
  seedItem(dir2, 'user1@example.com', 'biz-1', { text: 'too short text' });
  const { res: bad } = await runJobWith(dir2, profileAdapter());
  assert.equal(bad.state, 'DEAD');
  assert.equal(bad.code, 'NO_TEXT');
});


test('mutated/retried item reconciles via listMyReviews and never submits twice', async () => {
  const dir = tmpDir('reconcile-mutated');
  pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const first = bridge.claim({ id });
  bridge.markMutated(first.id);
  bridge.retry(first.id, { code: 'NETWORK_TIMEOUT', message: 'lost', nextRunAt: 0 });
  bridge.close();

  let submissions = 0;
  let reconciles = 0;
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    listMyReviews: async () => { reconciles++; return [{ alias: 'biz-1', encid: 'REV-ALREADY' }]; },
    create: async () => { submissions++; return { status: 200, verdict: 'created', encid: 'NEW', shape: {} }; },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(reconciles, 1);
  assert.equal(submissions, 0);
  assert.equal(res.state, 'DONE');
  assert.equal(row.result.verdict, 'already');
  assert.ok(row.mutated === 1);
});


test('guard disabled: login -> review -> observe, no reconcile read', async () => {
  const dir = tmpDir('guard-off');
  pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const first = bridge.claim({ id });
  bridge.markMutated(first.id);
  bridge.retry(first.id, { code: 'NETWORK_TIMEOUT', message: 'lost', nextRunAt: 0 });
  bridge.close();

  let submissions = 0;
  let reconciles = 0;
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    listMyReviews: async () => { reconciles++; return [{ alias: 'biz-1', encid: 'REV-ALREADY' }]; },
    create: async () => { submissions++; return { status: 200, verdict: 'created', encid: 'NEW', shape: {} }; },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter, { cfg: cfg => { cfg.action.guard = false; } });
  assert.equal(reconciles, 0, 'guard off must not read the author profile');
  assert.equal(submissions, 1);
  assert.equal(res.state, 'DONE');
  assert.equal(row.result.verdict, 'created');
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(chk.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n, 4, 'observe cohorts scheduled'); }
  finally { chk.close(); }
});


test('timed-out submit reconciles an already-landed review before retrying', async () => {
  const dir = tmpDir('timeout-reconcile');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  let submits = 0;
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    listMyReviews: async () => [{ alias: 'biz-1', encid: 'REV-TIMEOUT' }],
    create: async (ctx, job) => {
      submits++;
      if (job.onPhase) await job.onPhase('submit');
      throw new AppError(CODES.NETWORK_TIMEOUT, 'response lost after submit');
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(submits, 1);
  assert.equal(res.state, 'DONE');
  assert.equal(res.verdict, 'already');
  assert.equal(row.result.encid, 'REV-TIMEOUT');
  assert.equal(row.drift_json, null);
});


test('a pre-submit proxy failure does not burn the target cooldown', async () => {
  const dir = tmpDir('target-pace');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async () => { throw new AppError(CODES.PROXY_DEAD, 'proxy died before submit', { status: 407 }); },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'PENDING');
  assert.equal(row.error_code, CODES.PROXY_DEAD);
  assert.equal(row.mutated, 0, 'a pre-submit failure is not a mutation');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.getTarget('biz-1').last_action_at, null); } finally { b.close(); }
});


test('a dead pinned proxy fails fast and a cooling pin defers without an attempt', () => {
  const { parseProxies, ProxyPool } = require('../src/state/proxies');
  const dir = tmpDir('pinned-health');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const mkPool = () => new ProxyPool({ items: parseProxies('10.9.9.9:8080\n') });
  try {
    const deadPool = mkPool();
    const deadPx = deadPool.all()[0];
    deadPool.health[deadPx.key] = { dead: true, until: 0 };
    const dead = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: deadPool, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false });
    assert.throws(() => dead._proxyFor({ email: 'd@x.com', sticky_proxy_id: deadPx.key }), e => e.code === 'PINNED_PROXY_DEAD');

    const coolPool = mkPool();
    const coolPx = coolPool.all()[0];
    coolPool.report(coolPx, false, '429');
    const cool = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: coolPool, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false });
    assert.throws(() => cool._proxyFor({ email: 'c@x.com', sticky_proxy_id: coolPx.key }), e => e.code === 'PINNED_PROXY_COOLDOWN' && e.meta.retryAfterMs > 0);
  } finally { bridge.close(); }
});


test('hours are backfilled from the journey and timeVisited stays inside them', async () => {
  const dir = tmpDir('hours');
  pinAccount(dir); pinTarget(dir, 'biz-1', { hoursJson: null }); seedItem(dir);
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.resolveVisit) job.resolveVisit('10 AM - 2 PM');
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: 'REV-H', shape: {}, journey: { hours: '10 AM - 2 PM' } };
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  const at = new Date(Number(row.result.timeVisited) * 1000);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hourCycle: 'h23', hour: '2-digit' }).formatToParts(at);
  const hour = Number((parts.find(p => p.type === 'hour') || {}).value) % 24;
  assert.ok(hour >= 10 && hour <= 13, `local hour=${hour}`);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const h = JSON.parse(b.getTarget('biz-1').hours_json);
    assert.equal(h.open, 10);
    assert.equal(h.close, 14);
  } finally { b.close(); }
});


test('evening hours keep the evening hour and the 15-days-ago date (no 10-17 clamp)', async () => {
  const dir = tmpDir('hours-evening');
  pinAccount(dir); pinTarget(dir, 'biz-1', { hoursJson: JSON.stringify({ open: 18, close: 23, days: [0, 1, 2, 3, 4, 5, 6] }) });
  seedItem(dir);
  const fifteenDaysAgo = Math.floor((Date.now() - 15 * 86400e3) / 1000);
  // A visit 15 days back at 19:30 local (UTC-8 in winter -> 03:30Z next day).
  const visitTs = fifteenDaysAgo - (fifteenDaysAgo % 86400) + 19 * 3600;
  let sent = null;
  const b0 = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = b0.db.prepare('SELECT payload_json FROM items').get();
    const payload = JSON.parse(row.payload_json);
    payload.timeVisited = visitTs;
    b0.db.prepare('UPDATE items SET payload_json=?').run(JSON.stringify(payload));
  } finally { b0.close(); }
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      sent = Number(job.timeVisited);
      const direct = Number(job.timeVisited);
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: 'REV-E', shape: {}, timeVisited: direct };
    },
    close() {},
  };
  const { res } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  assert.equal(sent, visitTs, 'the sampled timestamp reaches the adapter untouched');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = b.db.prepare('SELECT result_json FROM items').get();
    const result = JSON.parse(row.result_json);
    assert.equal(Number(result.timeVisited), visitTs, 'payload and result_json agree exactly');
    const daysAgo = (Date.now() / 1000 - Number(result.timeVisited)) / 86400;
    assert.ok(daysAgo > 14 && daysAgo < 16, `daysAgo=${daysAgo}`);
  } finally { b.close(); }
});

test('adapter fallback samples inside 11:00-20:00 when no timeVisited is supplied', () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { adapters: {}, recon: {} };
  const input = adapter._createInput({ biz: 'B', text: TEXT, rating: 5, id: 'item-fb', alias: 'biz-fb' });
  const d = new Date(Number(input.timeVisited) * 1000);
  const hour = d.getUTCHours();
  assert.ok(hour >= 11 && hour <= 19, `hour=${hour}`);
  const daysAgo = (Date.now() / 1000 - Number(input.timeVisited)) / 86400;
  assert.ok(daysAgo >= 1 && daysAgo <= 22, `daysAgo=${daysAgo}`);
  // Explicit false means "do not send a visit date at all".
  assert.equal(adapter._createInput({ biz: 'B', text: TEXT, rating: 5, timeVisited: false }).timeVisited, undefined);
});

test('timeVisited falls back to 11:00-20:00 and schedules four observer cohorts', async () => {  const dir = tmpDir('hours-default');
  pinAccount(dir); pinTarget(dir, 'biz-1', { hoursJson: null }); seedItem(dir);
  const { res, row } = await runJobWith(dir, profileAdapter());
  assert.equal(res.state, 'DONE');
  const at = new Date(Number(row.result.timeVisited) * 1000);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hourCycle: 'h23', hour: '2-digit' }).formatToParts(at);
  const hour = Number((parts.find(p => p.type === 'hour') || {}).value) % 24;
  assert.ok(hour >= 11 && hour <= 19, `local hour=${hour}`);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const checks = b.db.prepare('SELECT cohort_day, config_tag FROM observer_checks ORDER BY cohort_day').all();
    assert.deepEqual(checks.map(c => Number(c.cohort_day)), [1, 3, 7, 30]);
    assert.ok(checks.every(c => c.config_tag === 'browser|v2-single-engine'));
  } finally { b.close(); }
});


test('magic link reaches the cap of 2: link_attempts stays 2, account needs_email, item DEAD', async () => {
  const dir = tmpDir('link-cap');
  pinAccount(dir, 'link@example.com', { city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'px0' });
  pinTarget(dir, 'biz-link', { city: 'Norfolk', tz: 'America/New_York' });
  const id = seedItem(dir, 'link@example.com', 'biz-link');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.recon.linkMaxAttempts = 2;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {},
    pickSameGeo: () => ({ key: 'px1', host: '10.0.0.2', port: 9000, kind: 'http', u: 'u2', explicit: true }),
    pickByCountry: () => null,
    pick: () => null,
  };
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: true, reason: 'login_redirect', browser: fakeBrowser() }),
    login: async () => ({ row: { state: 'link' }, browser: null }),
    close() {},
  };
  try {
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies,
      forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} },
      offline: false, exitGeo: { verify: async () => true },
    });
    const first = await engine.runJob(bridge.claim({ id }));
    assert.equal(first.code, 'LINK_ROTATE_RETRY');
    assert.equal(bridge.getAccount('link@example.com').link_attempts, 1);
    assert.equal(bridge.getAccount('link@example.com').state, 'valid');
    bridge.db.prepare('UPDATE items SET next_run_at=0 WHERE id=?').run(id);
    const second = await engine.runJob(bridge.claim({ id }));
    assert.equal(second.state, 'DEAD');
    assert.equal(second.code, 'NEEDS_EMAIL');
    const acc = bridge.getAccount('link@example.com');
    assert.equal(acc.link_attempts, 2, 'the cap never resets itself');
    assert.equal(acc.state, 'needs_email');
  } finally { bridge.close(); }
});


test('a magic link with no available exit retries on backoff and only parks at the cap', async () => {
  const dir = tmpDir('link-no-exit');
  pinAccount(dir, 'noexit@example.com', { city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'px0' });
  pinTarget(dir, 'biz-noexit', { city: 'Norfolk', tz: 'America/New_York' });
  const id = seedItem(dir, 'noexit@example.com', 'biz-noexit');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.recon.linkMaxAttempts = 2;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {}, pickSameGeo: () => null, pickByCountry: () => null, pick: () => null,
  };
  const adapter = { openProfile: async () => ({ loggedIn: false, loginRequired: true, browser: fakeBrowser() }), login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
  try {
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false, exitGeo: { verify: async () => false } });
    const first = await engine.runJob(bridge.claim({ id }));
    assert.equal(first.code, 'LINK_ROTATE_RETRY', 'no exit is a retry, not a needs_email verdict');
    assert.equal(first.state, 'PENDING');
    assert.equal(bridge.getAccount('noexit@example.com').state, 'valid');
    assert.equal(bridge.getAccount('noexit@example.com').link_attempts, 1);
    bridge.db.prepare('UPDATE items SET next_run_at=0 WHERE id=?').run(id);
    const second = await engine.runJob(bridge.claim({ id }));
    assert.equal(second.state, 'DEAD');
    assert.equal(second.code, 'NEEDS_EMAIL');
    assert.equal(bridge.getAccount('noexit@example.com').state, 'needs_email');
    assert.equal(bridge.getAccount('noexit@example.com').link_attempts, 2);
  } finally { bridge.close(); }
});


test('a failed exit geo check still rotates to the same-state exit instead of parking', async () => {
  const dir = tmpDir('link-geo-fallback');
  pinAccount(dir, 'geofallback@example.com', { city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'px0' });
  pinTarget(dir, 'biz-geofallback', { city: 'Norfolk', tz: 'America/New_York' });
  const id = seedItem(dir, 'geofallback@example.com', 'biz-geofallback');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const next = { key: 'px1', host: '10.0.0.2', port: 9000, kind: 'http', u: 'u2', explicit: true };
  const proxies = {
    byId: id => ({ key: String(id), host: '10.0.0.1', port: 9000, kind: 'http', u: 'u', explicit: true }),
    healthFor: () => ({ alive: true, dead: false, missing: false, until: 0 }),
    report: () => {}, pickSameGeo: () => next, pickByCountry: () => null, pick: () => null,
  };
  const adapter = { openProfile: async () => ({ loggedIn: false, loginRequired: true, browser: fakeBrowser() }), login: async () => ({ row: { state: 'link' }, browser: null }), close() {} };
  try {
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: false, exitGeo: { verify: async () => false } });
    const res = await engine.runJob(bridge.claim({ id }));
    assert.equal(res.code, 'LINK_ROTATE_RETRY');
    const acc = bridge.getAccount('geofallback@example.com');
    assert.equal(acc.state, 'valid');
    assert.equal(acc.link_attempts, 1);
    assert.equal(acc.sticky_proxy_id, 'px1', 'same-state exit is accepted even when geo-IP verify fails');
  } finally { bridge.close(); }
});


test('infra failure streak stops at 5 and a success resets it', async () => {
  const dir = tmpDir('infra');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.maxAttempts = 100;
  cfg.action.retryBaseMs = 1;
  cfg.action.retryMaxMs = 1;
  let mode = 'fail';
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      await sleep(5);
      if (mode === 'fail') throw new AppError(CODES.NETWORK_TIMEOUT, 'down');
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: 'OK-1', shape: {} };
    },
    close() {},
  };
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  try {
    const four = await runner.run({ limit: 4, lock: false });
    assert.equal(four.processed, 4);
    assert.equal(runner.infraStreak, 4);
    mode = 'ok';
    await sleep(10);
    const success = await runner.run({ limit: 1, lock: false });
    assert.equal(success.done, 1);
    assert.equal(runner.infraStreak, 0, 'success resets the in-RAM streak');
    mode = 'fail';
    bridge.db.prepare('UPDATE accounts SET last_action_at=0, last_review_at=0').run();
    bridge.db.prepare('UPDATE targets SET last_action_at=0').run();
    bridge.reset(bridge.db.prepare('SELECT id FROM items').get().id);
    const five = await runner.run({ limit: 20, lock: false });
    assert.equal(five.stopped, 'infra_failures');
    assert.equal(five.processed, 5);
    assert.equal(runner._infraFailure({ state: 'DONE' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'ACCOUNT_COOLDOWN' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'LINK_ROTATE_RETRY' }), false);
    assert.equal(runner._infraFailure({ state: 'PENDING', code: 'NETWORK_TIMEOUT' }), true);
  } finally { bridge.close(); }
});


test('an inconclusive profile check is retryable and closes the browser', async () => {
  const dir = tmpDir('inconclusive');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  let closed = 0;
  const browser = { close() { closed++; } };
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: false, browser, reason: 'profile_check_inconclusive' }),
    login: async () => { throw new Error('must not log in'); },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.code, 'NETWORK_TIMEOUT');
  assert.equal(res.state, 'PENDING');
  assert.equal(closed, 1);
  assert.equal(row.error_code, 'NETWORK_TIMEOUT');
});


test('review_share navigation result counts as a mutation and schedules cohorts', async () => {
  const dir = tmpDir('nav-encid');
  pinAccount(dir, 'user1@example.com', { city: 'Norfolk', tz: 'America/New_York' });
  pinTarget(dir, 'biz-n', { biz: '70CmRSDl5Tj6iVOdEIgn1A', city: 'Norfolk' }); seedItem(dir, 'user1@example.com', 'biz-n');
  const url = 'https://www.yelp.com/review_share/70CmRSDl5Tj6iVOdEIgn1A/review/njsMsMqMDgR4-eylE-hTYA';
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.onPhase) await job.onPhase('submit');
      return { status: 200, code: 'OK', encid: 'njsMsMqMDgR4-eylE-hTYA', verdict: 'created', via: 'navigation', shape: { kind: 'navigation', url } };
    },
    close() {},
  };
  const { res, row } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'DONE');
  assert.equal(row.mutated, 1);
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(b.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n, 4); } finally { b.close(); }
});

// ---------- CLI one-shot ----------


test('Runner SIGINT releases agent.lock, closes the browser, and leaves the item PENDING with mutated preserved', async () => {
  const dir = tmpDir('graceful-stop');
  pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.maxAttempts = 100;
  cfg.action.retryBaseMs = 1;
  cfg.action.retryMaxMs = 1;
  let browserClosed = 0;
  let seenMutated = false;
  const browser = { chrome: { pid: 999999 }, close() { browserClosed++; } };
  const adapter = {
    openProfile: async () => ({ loggedIn: true, loginRequired: false, browser, session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
    create: async (ctx, job) => {
      if (job.onPhase) await job.onPhase('submit');
      seenMutated = true;
      await sleep(150);
      throw new AppError(CODES.NETWORK_TIMEOUT, 'aborted');
    },
    close() {},
  };
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  const p = runner.run({ limit: 1 });
  const until = Date.now() + 3000;
  while (!seenMutated && Date.now() < until) await sleep(20);
  assert.ok(fs.existsSync(cfg.lockFile), 'runner must hold agent.lock while running');
  runner._signalHandler();
  await p;
  const row = bridge.get(id);
  assert.equal(row.state, 'PENDING');
  assert.equal(row.mutated, 1);
  assert.ok(browserClosed >= 1);
  assert.equal(fs.existsSync(cfg.lockFile), false, 'SIGINT must release agent.lock');
  bridge.close();
});

// ---------- daemon / ops ----------


test('Runner uses action.ratePerSec when --rate is not passed (P1)', async () => {
  const dir = tmpDir('runner-rate');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  cfg.action.ratePerSec = 10; // 100ms between jobs
  const adapter = profileAdapter();
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  try {
    const t0 = Date.now();
    const out = await runner.run({ limit: 1, lock: false });
    const ms = Date.now() - t0;
    assert.equal(out.done, 1);
    assert.ok(ms >= 80, `expected the configured pacing delay, got ${ms}ms`);
  } finally { bridge.close(); }
});

// ---------- P1 regression: execute closes a Chrome opened before login failed ----------


test('a failed login still closes the Chrome opened by openProfile (P1)', async () => {
  const dir = tmpDir('login-close');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const browser = fakeBrowser();
  const adapter = {
    openProfile: async () => ({ loggedIn: false, loginRequired: true, browser, session: null }),
    login: async () => { throw new AppError(CODES.NETWORK_TIMEOUT, 'login timeout'); },
    create: async () => { throw new Error('must not create'); },
    close() {},
  };
  const { res } = await runJobWith(dir, adapter);
  assert.equal(res.state, 'PENDING');
  assert.equal(browser.closed, true, 'the opened browser must be closed in finally');
});

// ---------- P1 regression: enrichment never downgrades a real review_count ----------

test('CHALLENGE_BLOCKED distinguishes exit 403 on /search (fast retry + unpin) from target /biz block (long backoff)', async () => {
  const runCase = async (label, steps) => {
    const dir = tmpDir(`challenge-origin-${label}`);
    pinAccount(dir); pinTarget(dir); const id = seedItem(dir);
    const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
    const cfg = loadConfig({ dataDir: dir });
    cfg.offline = true;
    cfg.action.maxAttempts = 5;
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' } }),
      create: async () => {
        throw new AppError('CHALLENGE_BLOCKED', 'blocked', { status: 403, journey: { steps, page: {} } });
      },
      close() {},
    };
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    try {
      const item = bridge.claim({ id });
      const tBefore = Date.now();
      const res = await engine.runJob(item);
      const row = bridge.get(id);
      return { res, row, bridge, tBefore, cfg };
    } catch (e) {
      bridge.close();
      throw e;
    }
  };

  // Case A: first navigation /search returned 403 -> blocked exit, not target.
  {
    const { res, row, bridge, tBefore } = await runCase('exit', [{ status: 403, bytes: 1679 }]);
    try {
      assert.equal(res.state, 'PENDING');
      assert.equal(res.code, 'CHALLENGE_BLOCKED');
      assert.equal(row.state, 'PENDING');
      const delta = Number(row.next_run_at) - tBefore;
      assert.ok(delta > 0 && delta < 2 * 60 * 1000, `exit block retry must be fast, got ${delta}ms`);
      const acc = bridge.getAccount('user1@example.com');
      assert.equal(acc.sticky_proxy_id, null, 'blocked exit must be unpinned from the account');
      const ch = bridge.kvGet('target:challenge:biz-1');
      if (ch) assert.equal(Number((JSON.parse(ch) || {}).until) > 0, false, 'exit block must not set target challenge cooldown');
    } finally { bridge.close(); }
  }

  // Case B: /search was 200, only /biz was blocked -> target challenge backoff stays long.
  {
    const { res, row, bridge, tBefore } = await runCase('target', [{ status: 200, bytes: 51234 }, { status: 403, bytes: 1526 }]);
    try {
      assert.equal(res.state, 'PENDING');
      assert.equal(res.code, 'CHALLENGE_BLOCKED');
      assert.equal(row.state, 'PENDING');
      const delta = Number(row.next_run_at) - tBefore;
      assert.ok(delta >= 20 * 60 * 1000, `target block must keep long backoff, got ${delta}ms`);
    } finally { bridge.close(); }
  }
});

test('Runner.run({ targets }) processes only listed targets and leaves other PENDING items untouched', async () => {
  const dir = tmpDir('runner-targets');
  pinAccount(dir); pinTarget(dir, 'biz-a'); pinTarget(dir, 'biz-b');
  seedItem(dir, 'user1@example.com', 'biz-a');
  seedItem(dir, 'user1@example.com', 'biz-b');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const adapter = profileAdapter();
  const runner = new Runner({ cfg, bridge, proxies: null, forensics: null, offline: true, log: { debug() {}, info() {}, warn() {}, error() {} }, adapterFactory: () => adapter });
  try {
    const out = await runner.run({ targets: ['biz-a'], limit: 10, offline: true, lock: false });
    assert.equal(out.done, 1);
    assert.equal(bridge.db.prepare("SELECT state FROM items WHERE target='biz-a'").get().state, 'DONE');
    const other = bridge.db.prepare("SELECT state, attempts FROM items WHERE target='biz-b'").get();
    assert.equal(other.state, 'PENDING');
    assert.equal(other.attempts, 0);
  } finally { bridge.close(); }
});

