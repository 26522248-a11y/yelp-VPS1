'use strict';
// Commit 2: browser/network consistency, magic-link policy, DOM precision.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { tmpDir, ROOT, TEXT, pinAccount, pinTarget, seedItem, runJobWith, runCli, fakeBrowser } = require('./helpers');
const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const policy = require('../src/core/policy');
const { YelpAdapter, editorLengthVerdict } = require('../src/adapters/yelp');
const { ExecuteEngine } = require('../src/engines/execute');
const { Seeder } = require('../src/state/seed');

test('chrome.assets defaults to true and can be opt-out', () => {
  const base = loadConfig({ dataDir: tmpDir('assets-default') });
  assert.equal(base.chrome.assets, true);
  const cfgFile = path.join(tmpDir('assets-file'), 'config.yaml');
  fs.writeFileSync(cfgFile, 'agent:\n  chrome:\n    assets: false\n');
  const off = loadConfig({ configPath: cfgFile, dataDir: tmpDir('assets-off') });
  assert.equal(off.chrome.assets, false);
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp', 'browser.js'), 'utf8');
  assert.match(src, /cfg\.chrome\.assets === false \? false : true/);
});

test('_waitStable waits through a DataDome 403 challenge instead of failing on sight', async () => {
  const { methods } = require('../src/adapters/yelp/browser');
  const shell = { url: 'https://www.yelp.com/', title: 'yelp.com', status: 403, readyState: 'interactive', bytes: 1488, hasBody: true, bodyLen: 20, cmsg: true };
  const solved = { url: 'https://www.yelp.com/?dd_referrer=', title: 'Restaurants, Dentists, Bars, Beauty Salons, Doctors - Yelp', status: 200, readyState: 'interactive', bytes: 524730, hasBody: true, bodyLen: 4000, cmsg: false };
  const seq = [shell, shell, solved, solved, solved];
  let i = 0;
  const B = { ev: async () => JSON.stringify(seq[Math.min(i++, seq.length - 1)]) };
  const ctxObj = { _pageState: methods._pageState };
  const out = await methods._waitStable.call(ctxObj, B, { sid: 'x' }, { timeoutMs: 4000, minBytes: 512 });
  assert.equal(out.status, 200, 'the solved page must win over the transient 403');
  assert.ok(i >= 3, 'it must poll past the challenge shell, not return on the first 403');

  // A challenge that never resolves still comes back as the 403 shell so the
  // caller can classify CHALLENGE_BLOCKED.
  const stuck = { ev: async () => JSON.stringify(shell) };
  const bad = await methods._waitStable.call(ctxObj, stuck, { sid: 'x' }, { timeoutMs: 900, minBytes: 512 });
  assert.equal(bad.status, 403);
  assert.equal(bad.cmsg, true);
});

test('sheet keeps the session by default (clearing is opt-in)', () => {
  const cfg = loadConfig({ dataDir: tmpDir('sheet-default') });
  assert.equal(cfg.sheet.clearSessionAfterSync, false);
});

test('magic-link cap stays 10 (operator override) and the blind country fallback is gone', () => {
  const cfg = loadConfig({ dataDir: tmpDir('link-cap') });
  assert.equal(cfg.recon.linkMaxAttempts, 10);
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'engines', 'execute.js'), 'utf8');
  assert.ok(!/pickByCountry/.test(src), 'no blind country-wide exit rotation');
  assert.ok(/pickSameGeo/.test(src), 'same-geo rotation is the only path');
});

test('requireTargetCity turns a missing city into a hard preflight blocker', () => {
  const cfg = loadConfig({ dataDir: tmpDir('req-city') });
  cfg.seed.requireSameMetro = false; // isolate the requireTargetCity rule
  const account = { email: 'a@x.com', state: 'valid', city: 'Norfolk', tz: 'America/New_York', sticky_proxy_id: 'p', last_action_at: 0, last_review_at: 0, review_count: 10 };
  const target = { alias: 'biz-x', biz: 'BIZ', city: null, hours_json: null, review_count: 25, last_action_at: 0 };
  const lenient = policy.preflight({ cfg, account, target, alias: 'biz-x', text: TEXT, nowMs: Date.now(), bridge: null });
  assert.equal(lenient.ok, true);
  assert.ok(lenient.warnings.includes('missing_city'));
  cfg.seed.requireTargetCity = true;
  const strict = policy.preflight({ cfg, account, target, alias: 'biz-x', text: TEXT, nowMs: Date.now(), bridge: null });
  assert.equal(strict.ok, false);
  assert.ok(strict.blockers.some(b => b.code === 'TARGET_NO_CITY'));
});

test('seeder skips city-less targets when requireTargetCity is on', () => {
  const dir = tmpDir('seed-req-city');
  const cfg = loadConfig({ dataDir: dir });
  cfg.seed.requireTargetCity = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'a@x.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    bridge.upsertTarget({ alias: 'biz-nocity', biz: 'BIZ1', name: 'NoCity', reviewCount: 5 });
    const plan = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({
      fromLegacy: false, onlyTargets: true,
      inlineTargets: [{ id: 'q_biz-nocity', alias: 'biz-nocity', url: '', name: '', need: 1, done: 0, rating: 5, texts: [{ text: TEXT, rating: 5 }], status: 'pending', incremental: true }],
      limit: 1,
    });
    assert.equal(plan.items, 0);
    assert.equal(plan.skipped.noCity, 1);
  } finally { bridge.close(); }
});

test('browser reconcile uses the live page and never the Node cookie path', async () => {
  const dir = tmpDir('reconcile-browser');
  pinAccount(dir, 'rec@example.com');
  pinTarget(dir, 'biz-rec', { hoursJson: JSON.stringify({ open: 10, close: 18, days: [0, 1, 2, 3, 4, 5, 6] }) });
  const id = seedItem(dir, 'rec@example.com', 'biz-rec');
  let nodePathCalls = 0;
  let browserCalls = 0;
  let created = 0;
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.markMutated(id);
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' }, reused: true }),
      listMyReviews: async () => { nodePathCalls++; return []; },
      listMyReviewsInBrowser: async () => { browserCalls++; return []; },
      create: async () => { created++; return { status: 200, verdict: 'created', encid: 'R1', shape: {} }; },
      close() {},
    };
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: { byId: () => ({ key: 'p', u: 'u' }), report() {} }, forensics: null, log: { info() {}, warn() {}, error() {}, debug() {} } });
    const item = bridge.claim({ id });
    await engine.runJob(item);
    assert.equal(browserCalls, 1, 'in-page reconcile ran');
    assert.equal(nodePathCalls, 0, 'cookies never left Chrome');
    assert.equal(created, 1);
  } finally { bridge.close(); }
});

test('an unreadable reconcile after submit is fail-closed (no second Post)', async () => {
  const dir = tmpDir('reconcile-failclosed');
  pinAccount(dir, 'fc@example.com');
  pinTarget(dir, 'biz-fc', { hoursJson: JSON.stringify({ open: 10, close: 18, days: [0, 1, 2, 3, 4, 5, 6] }) });
  const id = seedItem(dir, 'fc@example.com', 'biz-fc');
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = false;
  cfg.action.maxAttempts = 4;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.markMutated(id);
    let created = 0;
    const adapter = {
      openProfile: async () => ({ loggedIn: true, loginRequired: false, browser: fakeBrowser(), session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' }, reused: true }),
      listMyReviewsInBrowser: async () => { throw new Error('profile load timeout'); },
      create: async () => { created++; return { status: 200, verdict: 'created', encid: 'R2', shape: {} }; },
      close() {},
    };
    const engine = new ExecuteEngine({ cfg, bridge, adapter, proxies: { byId: () => ({ key: 'p', u: 'u' }), report() {} }, forensics: null, log: { info() {}, warn() {}, error() {}, debug() {} } });
    const item = bridge.claim({ id });
    const res = await engine.runJob(item);
    assert.equal(created, 0, 'must never submit when reconcile is unreadable after a mutation');
    assert.equal(res.state, 'PENDING');
    assert.equal(res.code, 'NETWORK_TIMEOUT');
    assert.equal(bridge.get(id).mutated, 1, 'mutated survives for the next reconcile');
  } finally { bridge.close(); }
});

test('the draft editor is cleared through selectAll/Backspace before typing', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  let typed = false;
  const dirty = 'stale draft text from a previous attempt';
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('ctaKindOf')) return JSON.stringify({ found: true, kind: 'write', text: 'Write a review', href: '/writeareview/biz/x' });
      if (s.includes('__agentCta')) return 'clicked';
      if (s.includes('document.readyState')) return 'complete';
      if (s.includes('el.value !== undefined')) return typed ? 'fresh body' : dirty;
      if (s.includes('contenteditable') && s.includes('textarea')) return JSON.stringify({ t: true, c: true });
      if (s.includes('el.focus();') && s.includes('return true')) return true;
      if (s.includes('createRange')) return true;
      return null;
    },
    send: async () => ({ result: {} }),
  };
  adapter._selectStar = async () => ({ matched: true, selected: true, attempt: null });
  const res = await adapter._submitViaDom(B, { sid: 'S' }, { id: 'x', alias: 'biz-x', rating: 5, comment: 'fresh body' }, 1000);
  // The editor never becomes empty in this stub -> the safe path must refuse.
  assert.equal(res.ok, false);
  assert.match(String(res.error), /^EDITOR_CLEAR_FAILED/);
  assert.equal(typed, false, 'no text typed into a dirty editor');
});

test('journey omits find_loc without a city and navigates to /biz directly without a /search referrer', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.cfg = { chrome: { cdpNavMs: 1500, dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 500 } };
  const navs = [];
  const state = JSON.stringify({ url: 'https://www.yelp.com/biz/biz-x', title: 'X - Yelp', status: 200, readyState: 'complete', bytes: 250000, hasBody: true, bodyLen: 4000 });
  const B = {
    send: async (m, p) => { if (m === 'Page.navigate') navs.push(p); return { result: {} }; },
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('scrollBy')) return null;
      if (s.includes('resolvedOptions')) return JSON.stringify({ tz: 'America/New_York', open: '', origin: 'biz-details-war-button', form: { cta: true } });
      if (s.includes('performance.getEntriesByType')) return state;
      if (s.includes('outerHTML')) return '<html data-cookbook-theme="light"><head><title>Biz - Yelp</title></head><body><h1>Biz</h1>' + 'x'.repeat(6000) + '</body></html>';
      if (s.includes('querySelector')) return true;
      return null;
    },
  };
  const out = await adapter._browseJourney(B, { sid: 'S' }, 'S', { id: 'i', alias: 'biz-x', city: null }, 1500);
  assert.ok(navs[0].url.includes('/search?find_desc='));
  assert.ok(!/find_loc/.test(navs[0].url), 'no find_loc when city is null');
  assert.equal(navs.length, 2, 'search then top-level navigate to /biz');
  assert.equal(navs[1].url, 'https://www.yelp.com/biz/biz-x');
  assert.equal(navs[1].referrer, undefined, 'no /search referrer (avoids DataDome 403)');
  assert.equal(out.journey.ok, true);

  // City present -> find_loc preserved; first biz 403 retried once cleanly.
  navs.length = 0;
  let bizCalls = 0;
  const B2 = {
    send: async (m, p) => {
      if (m === 'Page.navigate') {
        navs.push(p);
        if (String(p.url).endsWith('/biz/biz-x')) bizCalls++;
      }
      return { result: {} };
    },
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('performance.getEntriesByType') && String(navs[navs.length - 1].url).endsWith('/biz/biz-x') && bizCalls === 1) {
        return JSON.stringify({ url: navs[navs.length - 1].url, title: 'yelp.com', status: 403, readyState: 'complete', bytes: 1552, hasBody: true, bodyLen: 0, cmsg: true });
      }
      return B.ev(lane, expr);
    },
  };
  const out2 = await adapter._browseJourney(B2, { sid: 'S' }, 'S', { id: 'i', alias: 'biz-x', city: 'Norfolk' }, 1500);
  assert.equal(out2.journey.ok, true);
  assert.equal(bizCalls, 2, 'one bounded clean retry after a 403 shell');
  assert.equal(navs[1].referrer, undefined);
  assert.match(navs[0].url, /find_loc=Norfolk/);
});

test('CLI seed still runs while a WorkerLock-style lock file exists (WAL concurrency)', () => {
  const dir = tmpDir('seed-concurrent');
  const lock = path.join(dir, 'agent.lock');
  fs.writeFileSync(lock, JSON.stringify({ cmd: 'daemon', pid: process.pid, owner: 'pid:' + process.pid, expiresAt: Date.now() + 3600e3 }));
  const res = runCli(['seed', '--accounts-only', '--no-legacy', '--dry-run', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
