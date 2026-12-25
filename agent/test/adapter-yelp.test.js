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


test('HTTP 200 without review_id never becomes DONE', () => {
  const dir = tmpDir('noreviewid');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_MISSING_REVIEW: '1' } });
  assert.equal(res.status, 3, res.stdout + res.stderr);
  assert.equal(res.json.code, 'SCHEMA_DRIFT');
  const status = runCli(['status', '--data', dir, '--json']);
  assert.equal(status.json.data.counts.DONE, 0);
  assert.equal(status.json.data.counts.DEAD, 1);
});


test('adapter rejects a 200 success payload without review_id', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'OK' } } }]);
  assert.throws(() => a._classify(200, body, false, JSON.parse(body)), e => e.code === 'SCHEMA_DRIFT');
  const good = JSON.stringify([{ data: { createReview: { code: 'OK', review: { encid: 'RID-1' } } } }]);
  assert.equal(a._classify(200, good, false, JSON.parse(good)).verdict, 'created');
});


test('author engine never prechecks on the first attempt', () => {
  const dir = tmpDir('no-precheck');
  const files = fixture(dir);
  runCli(['seed', '--accounts', files.accounts, '--targets', files.targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  const res = runCli(['run', '--offline', '--limit', '1', '--rate', '20', '--data', dir, '--json'], { env: { AGENT_MOCK_EXISTING: 'biz-1:EXIST-REVIEW-1' } });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.done, 1);
  assert.equal(res.json.data.already, 0);
  assert.equal(res.json.data.mutated, 1);
});


test('per-target and per-proxy pacing reserve only one slot', () => {
  const dir = tmpDir('pacing');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertTarget({ alias: 'biz-pace', biz: 'BIZ', name: 'Pace' });
    assert.equal(bridge.reserveTarget('biz-pace', 60000).reserved, true);
    assert.ok(bridge.reserveTarget('biz-pace', 60000).waitMs > 0);
    assert.equal(bridge.reserveProxy('proxy-a', 60000).reserved, true);
    assert.ok(bridge.reserveProxy('proxy-a', 60000).waitMs > 0);
  } finally { bridge.close(); }
});


test('a 200 OK Yelp page with the DataDome sensor is not a challenge', () => {
  const body = 'x'.repeat(60000);
  const html = `<!doctype html><html data-cookbook-theme="light"><head><title>Ling Ling's Dim Sum & Bakery - Norfolk, VA - Yelp</title><script src="https://js.datadome.co/tags.js"></script></head><body><div id="yelp-main">${body}</div></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html, url: 'https://www.yelp.com/writeareview/biz/x' }).code, null);
  const captcha = `<html><head><title>Access to this page has been denied</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: captcha }).code, 'CHALLENGE_BLOCKED');
});


test('journey probe JS runs without a double-IIFE and returns ctaCandidate', () => {
  const vm = require('node:vm');
  const el = (tagName, text, href) => ({ tagName, innerText: text, textContent: text, getAttribute: k => (k === 'href' ? href : (k === 'aria-label' ? '' : null)) });
  const sandbox = {
    window: {},
    document: {
      title: 'Ling Ling - Yelp', body: { innerText: '11:00 AM - 9:00 PM' },
      querySelectorAll: () => [el('A', 'Write a review', '/writeareview'), el('A', 'Finish your draft', '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A')],
      querySelector: sel => (/review/.test(sel) ? el('A', 'Finish your draft', '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A') : null),
    },
  };
  const out = JSON.parse(vm.runInNewContext(journeyProbeJs(), sandbox));
  assert.equal(out.origin, 'biz-details-war-button');
  assert.equal(out.form.ctaKind, 'draft');
  assert.match(out.form.ctaCandidate.href, /\/writeareview\/biz\//);
});


test('biz CTA is picked by href and draft/edit states are classified', () => {
  const draft = pickReviewCta([
    { text: 'Write a review', ariaLabel: '', href: '/writeareview' },
    { text: 'Finish your draft', ariaLabel: '', href: '/writeareview/biz/70CmRSDl5Tj6iVOdEIgn1A' },
  ]);
  assert.equal(draft.kind, 'draft');
  assert.equal(ctaKindOf('Edit review', ''), 'edit');
  assert.equal(ctaKindOf('Add a photo', ''), '');
  assert.equal(pickReviewCta([{ text: 'Write a review', ariaLabel: '', href: '/writeareview' }]), null);
});


test('editor must match exactly after whitespace normalization', () => {
  const want = 'The review body the operator approved.';
  assert.equal(editorLengthVerdict(want, want), 'ok');
  assert.equal(editorLengthVerdict('  ' + want.replace(/ /g, '   ') + '\n', want), 'ok', 'whitespace is normalized');
  assert.equal(editorLengthVerdict(want + 'x', want), 'mismatch', 'one extra character fails');
  assert.equal(editorLengthVerdict(want.slice(0, -2), want), 'mismatch', 'one missing word fails');
  assert.equal(editorLengthVerdict(want + ' ' + want, want), 'mismatch', 'duplicated body fails');
  const src = fs.readFileSync(path.join(ROOT, 'agent', 'src', 'adapters', 'yelp', 'browser.js'), 'utf8');
  // Safe draft clear: selection/selectAll commands + explicit failure code.
  assert.ok(/commands: \['selectAll'\]/.test(src), 'selectAll command is used');
  assert.ok(/windowsVirtualKeyCode: 8/.test(src), 'Backspace carries a virtual key code');
  assert.ok(/EDITOR_CLEAR_FAILED/.test(src));
  assert.ok(/text_mismatch/.test(src));
});


test('createReview is found across batch entries and before-click traffic is ignored', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const handlers = new Map();
  const bodies = {
    B1: JSON.stringify([{ data: { business: { encid: 'biz-1' } } }, { data: { other: {} } }]),
    B2: JSON.stringify([{ data: { business: { encid: 'biz-1' } } }, { data: { createReview: { code: 'OK', review: { encid: 'rev-42' } } } }]),
  };
  const B = { on: (m, fn) => { handlers.set(m, fn); return () => handlers.delete(m); }, send: async (m, p) => ({ result: { body: bodies[p.requestId] } }) };
  const emit = (m, p) => { const f = handlers.get(m); if (f) f(p); };
  const tap = adapter._networkTap(B, 'S1');
  emit('Network.requestWillBeSent', { requestId: 'OLD', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '{"operationName":"SaveDraft"}' } });
  tap.reset();
  emit('Network.requestWillBeSent', { requestId: 'B1', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"}]' } });
  emit('Network.responseReceived', { requestId: 'B1', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B1' });
  assert.equal(await adapter._tapResult(B, 'S1', tap), null);
  emit('Network.requestWillBeSent', { requestId: 'B2', request: { method: 'POST', url: 'https://www.yelp.com/gql/batch', postData: '[{"operationName":"GetBusinessReviewFeed"},{"operationName":"CreateReview"}]' } });
  emit('Network.responseReceived', { requestId: 'B2', response: { url: 'https://www.yelp.com/gql/batch', status: 200, mimeType: 'application/json' } });
  emit('Network.loadingFinished', { requestId: 'B2' });
  const res = await adapter._tapResult(B, 'S1', tap);
  assert.equal(res.ok, true);
  assert.equal(adapter._classify(200, res.body, false, res.json).encid, 'rev-42');
});


test('star rating is clicked with CDP mouse and verified against React state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: 'Select your rating', candidates: [{ tag: 'label', x: 100, y: 50, w: 20, h: 20, hitSummary: 'path.star' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: 'true', ratingTextAfter: 'Great' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, true);
  // Human mouse path: multiple curved mouseMoved points, then press + release.
  const types = sent.map(e => e.type);
  assert.ok(types.length >= 4, `expected a curved move path, got ${types.length} events`);
  assert.ok(types.slice(0, -2).every(t => t === 'mouseMoved'), 'path consists of mouseMoved steps');
  assert.deepEqual(types.slice(-2), ['mousePressed', 'mouseReleased']);
});


test('review_share redirect yields the created encid and rejects a foreign biz', () => {
  const url = 'https://www.yelp.com/review_share/70CmRSDl5Tj6iVOdEIgn1A/review/njsMsMqMDgR4-eylE-hTYA';
  assert.equal(encidFromReviewShare(url, '70CmRSDl5Tj6iVOdEIgn1A'), 'njsMsMqMDgR4-eylE-hTYA');
  assert.equal(encidFromReviewShare(url, 'OTHERBIZ'), null);
});


test('exit geo refuses a different region even when the timezone matches', async () => {
  const { createExitGeo } = require('../src/net/exitGeo');
  const cfg = loadConfig({ dataDir: tmpDir('exitgeo-unit') });
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  const florida = createExitGeo({ cfg, offline: false, log: noop, lookup: async () => ({ country: 'US', region: 'Florida', timezone: 'America/New_York' }) });
  try { assert.equal(await florida.verify({ key: 'px-fl' }, { state: 'VA', tz: 'America/New_York' }), false); } finally { florida.close(); }
  const noRegion = createExitGeo({ cfg, offline: false, log: noop, lookup: async () => ({ country: 'US', region: null, timezone: 'America/New_York' }) });
  try { assert.equal(await noRegion.verify({ key: 'px-nr' }, { state: 'VA', tz: 'America/New_York' }), true); } finally { noRegion.close(); }
});


test('page shells and challenges are not classified as SCHEMA_DRIFT', () => {
  assert.equal(classifyPageLoad({ status: 200, html: '<html data-cookbook-theme="light"><head></head></html>' }).code, 'PAGE_LOAD_INCOMPLETE');
  assert.equal(classifyPageLoad({ status: 403, html: '<html><body>datadome captcha-delivery</body></html>' }).code, 'CHALLENGE_BLOCKED');
  const big = '<html><body>' + 'x'.repeat(5000) + '<a>Write a review</a></body></html>';
  assert.equal(classifyPageLoad({ status: 200, html: big }).code, null);
});


test('listMyReviews parses the author profile and returns alias/encid pairs', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const paths = [];
  adapter._pool = () => ({
    request: async (o) => {
      paths.push(o.path);
      if (o.path === '/profile') return { status: 200, headers: {}, text: '<a href="/user_details?userid=USER-1">Reviews</a>' };
      return { status: 200, headers: {}, text: '<a href="/biz/biz-x?hrid=ENCID123456789012">review</a><a href="/biz/biz-y?hrid=ENCID098765432109">review2</a>' };
    },
  });
  const rows = await adapter.listMyReviews({ cookies: [], user_agent: 'ua' });
  assert.deepEqual(paths, ['/profile', '/user_details?userid=USER-1']);
  assert.deepEqual(rows, [
    { alias: 'biz-x', encid: 'ENCID123456789012' },
    { alias: 'biz-y', encid: 'ENCID098765432109' },
  ]);
});


test('_waitStable accepts an interactive document with a rendered body', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const state = JSON.stringify({ url: 'https://www.yelp.com/biz/x', title: 'X - Yelp', status: 200, readyState: 'interactive', bytes: 250000, hasBody: true, bodyLen: 4200 });
  const B = { ev: async (lane, expr) => (/querySelector/.test(expr) ? true : state) };
  const t0 = Date.now();
  const last = await adapter._waitStable(B, {}, { timeoutMs: 5000, marker: 'h1' });
  assert.equal(last.readyState, 'interactive');
  assert.ok(Date.now() - t0 < 3000);
});


test('journey records the URL it was navigating to before a timeout', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.cfg = { chrome: { cdpNavMs: 1500, dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 1000 } };
  const B = { send: async () => { throw new Error('hard timeout after 20000ms'); }, ev: async () => null };
  const out = await adapter._browseJourney(B, { sid: 's' }, 's', { id: 'x', alias: 'biz-x', city: 'Norfolk' }, 1500);
  assert.equal(out.journey.ok, false);
  assert.match(out.journey.steps[0].url, /\/search\?find_desc=biz%20x/);
  assert.equal(out.journey.steps[0].readyState, 'navigate_failed');
});


test('a real DataDome interstitial is still a challenge', () => {
  const captcha = `<html><head><title>Access to this page has been denied</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=abc"></iframe></body></html>`;
  assert.equal(classifyPageLoad({ status: 200, html: captcha }).code, 'CHALLENGE_BLOCKED');
  assert.equal(classifyPageLoad({ status: 403, html: 'x'.repeat(60000) }).code, 'CHALLENGE_BLOCKED');
});


test('a visible dialog is captured for the submit attempt', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const modal = { htmlClass: 'modal-visible__09f24__ZTVkY', dialogClass: 'modal__09f24__abc', text: 'Verify you are a human', buttons: ['Close'], iframes: ['https://geo.captcha-delivery.com/captcha/'], count: 1 };
  const out = await adapter._modalState({ ev: async () => JSON.stringify(modal) }, {});
  assert.equal(out.iframes.length, 1);
  assert.ok(/human/i.test(out.text));
  assert.equal(await adapter._modalState({ ev: async () => null }, {}), null);
});


test('an edit-only CTA aborts as ALREADY_REVIEWED and never clicks', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const B = {
    ev: async (lane, expr) => (String(expr).includes('ctaKindOf') ? JSON.stringify({ found: true, kind: 'edit', text: 'Edit review', href: '/writeareview/biz/X' }) : null),
    send: async () => { throw new Error('must not click/submit'); },
  };
  const res = await adapter._submitViaDom(B, { sid: 's1' }, { id: 'x', alias: 'biz-x', rating: 5, comment: 'A real review body long enough to pass the guard.' }, 1000);
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'already');
  assert.equal(res.code, 'ALREADY_REVIEWED');
  assert.equal(res.ctaCandidate.kind, 'edit');
});


test('CANNOT_CREATE_REVIEW_UPDATE classifies as already without encid', () => {
  const a = Object.create(YelpAdapter.prototype);
  const body = JSON.stringify([{ data: { createReview: { code: 'CANNOT_CREATE_REVIEW_UPDATE' } } }]);
  const r = a._classify(200, body, false, JSON.parse(body));
  assert.equal(r.verdict, 'already');
  assert.equal(r.encid, null);
});


test('a widget without a rating label accepts the checked radio state', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: '', candidates: [{ tag: 'input', x: 364, y: 265, w: 32, h: 32, hitOk: true, hitSummary: 'INPUT.y-css' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: true, ariaChecked: '', ratingTextAfter: '' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 4);
  assert.equal(out.selected, true);
  assert.equal(out.attempt.acceptedBy, 'checked');
  const types = sent.map(e => e.type);
  assert.ok(types.length >= 4, 'curved move path + click');
  assert.deepEqual(types.slice(-2), ['mousePressed', 'mouseReleased']);
});


test('a rolled-back star rating fails loud instead of clicking Post', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  const sent = [];
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('candidates')) return JSON.stringify({ matched: true, count: 5, ratingText: 'Select your rating', candidates: [{ tag: 'label', x: 10, y: 10, w: 20, h: 20, hitSummary: 'x' }] });
      if (s.includes('aria-checked')) return JSON.stringify({ checked: false, ariaChecked: 'false', ratingTextAfter: 'Select your rating' });
      return null;
    },
    send: async (m, p) => { if (m === 'Input.dispatchMouseEvent') sent.push(p); return { result: {} }; },
  };
  const out = await adapter._selectStar(B, { sid: 'S1' }, 5);
  assert.equal(out.selected, false);
  assert.equal(out.attempt.retries, 1);
  // Two click attempts, each with a curved move path ending in press + release.
  assert.equal(sent.filter(e => e.type === 'mousePressed').length, 2);
  assert.equal(sent.filter(e => e.type === 'mouseReleased').length, 2);
  assert.ok(sent.length >= 8, 'each attempt moved along a path');
});


test('resource exit preserves the original error code', () => {
  const { decideExit } = require('../src/core/errors');
  const { selectResourceCode } = require('../src/cli/commands');
  const outcome = { errors: { SESSION_EXPIRED: 2 }, mutated: 1 };
  assert.equal(decideExit(outcome), 4);
  assert.equal(selectResourceCode(outcome.errors), 'SESSION_EXPIRED');
  assert.equal(selectResourceCode({ PINNED_PROXY_DEAD: 1, PROXY_EXHAUSTED: 2 }), 'PINNED_PROXY_DEAD');
  assert.equal(selectResourceCode({ AUTH_INVALID: 1 }), 'AUTH_INVALID');
  assert.equal(decideExit({ errors: { NEEDS_EMAIL: 1 } }), 4);
});


test('YelpAdapter.create forwards biz and resolveVisit into _createInBrowser (P0)', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = {
    adapters: { actionTransport: 'browser', reviewOrigin: 'biz-details-war-button' },
    recon: { defaultTz: 'America/Los_Angeles' },
    timeouts: { browserCreateMs: 5000 },
  };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.browserSem = { use: fn => fn() };
  let captured = null;
  adapter._createInBrowser = async (ctx, input) => {
    captured = input;
    return { status: 200, verdict: 'created', encid: 'ENCID1', shape: {} };
  };
  const resolveVisit = () => 1234567890;
  const out = await adapter.create({}, {
    biz: 'BIZ-XYZ', text: TEXT, rating: 5, alias: 'biz-1', id: 'item-1',
    ts: 111, timeVisited: 222, resolveVisit,
  });
  assert.equal(out.verdict, 'created');
  assert.equal(captured.biz, 'BIZ-XYZ');
  assert.equal(captured.resolveVisit, resolveVisit);
  assert.equal(captured.timeVisited, 222, 'sampled timeVisited must not be clamped');
});

// ---------- P0 regression: every Input.insertText carries the session id ----------


test('every Input.insertText in _submitViaDom is sent with the lane session id (P0)', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter._recoverReviewUrl = async () => false;
  adapter._selectStar = async () => ({ matched: true, selected: true, attempt: null });
  const inserts = [];
  let typed = false;
  const want = 'A review body that is long enough to pass every length guard.';
  const B = {
    ev: async (lane, expr) => {
      const s = String(expr);
      if (s.includes('ctaKindOf')) return JSON.stringify({ found: true, kind: 'write', text: 'Write a review', href: '/writeareview/biz/x' });
      if (s.includes('__agentCta')) return 'clicked';
      if (s.includes('document.readyState')) return 'complete';
      if (s.includes('el.value !== undefined')) { if (typed) return want; return ''; }
      if (s.includes('contenteditable') && s.includes('textarea')) return JSON.stringify({ t: true, c: true });
      if (s.includes('el.focus();') && s.includes('return true')) return true;
      if (s.includes('data-testid="post-button"')) return JSON.stringify({ found: false });
      return null;
    },
    send: async (method, params, sid) => {
      if (method === 'Input.insertText') { inserts.push({ params, sid }); typed = true; }
      return { result: {} };
    },
  };
  const res = await adapter._submitViaDom(B, { sid: 'S-LANE' }, { id: 'x', alias: 'biz-x', rating: 5, comment: want }, 1000);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'submit_missing_or_disabled');
  assert.ok(inserts.length >= 2, 'chunked typing must have happened');
  assert.ok(inserts.every(i => i.sid === 'S-LANE'), 'every insert must carry the session id');
});

// ---------- Phu luc P0: one-shot post ignores the legacy queue ----------


test('yelp wire format and DOM helpers live in their own modules (P2)', () => {
  const gql = require('../src/adapters/yelp/gql');
  const dom = require('../src/adapters/yelp/dom');
  const yelp = require('../src/adapters/yelp');
  assert.equal(typeof gql.createReviewEntry, 'function');
  assert.equal(typeof gql.parseProfile, 'function');
  assert.equal(typeof dom.classifyPageLoad, 'function');
  assert.equal(typeof dom.timeVisitedFor, 'function');
  assert.equal(yelp.parseProfile, gql.parseProfile);
  assert.equal(yelp.classifyPageLoad, dom.classifyPageLoad);
  assert.equal(yelp.createReviewEntry, gql.createReviewEntry);
});


test('parseProfilePageForGuard treats i18n Log In/hcaptcha/confirm strings on a logged-in profile as logged in', () => {
  const yelp = require('../src/adapters/yelp');
  assert.equal(typeof yelp.parseProfilePageForGuard, 'function');
  const html = [
    '<html><head><script>window.I18N={"Log In":"Log In",',
    '"hcaptcha":"<a %{hcaptcha_info}>This site is protected by hCaptcha</a>",',
    '"confirm":"<0>We need to confirm it’s really you.</0> We’ve sent an email with a login link"}</script></head>',
    '<body><input name="first_name" value="Hanna"><a href="/user_details?userid=ABC">Reviews</a></body></html>',
  ].join('');
  const out = yelp.parseProfilePageForGuard(200, html, 'https://www.yelp.com/profile');
  assert.equal(out.ok, true);
  assert.equal(out.login, false);
  assert.equal(out.userid, 'ABC');
});

test('parseProfilePageForGuard flags a real login form as login, not as a logged-in profile', () => {
  const yelp = require('../src/adapters/yelp');
  const html = '<html><body><form action="/login" method="post"><input type="email" name="email"><input type="password" name="password"><button>Log In</button></form></body></html>';
  const out = yelp.parseProfilePageForGuard(200, html, 'https://www.yelp.com/login');
  assert.equal(out.ok, false);
  assert.equal(out.login, true);
  const formOnly = yelp.parseProfilePageForGuard(200, html, 'https://www.yelp.com/profile');
  assert.equal(formOnly.ok, false);
  assert.equal(formOnly.login, true);
});

test('listMyReviewsInBrowser: logged-in HTML with i18n strings parses rows instead of SESSION_EXPIRED', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const profileHtml = [
    '<script>{"Log In":"Log In","hcaptcha_info":"This site is protected by hCaptcha",',
    '"confirm":"<0>We need to confirm it’s really you.</0>"}</script>',
    '<input name="first_name" value="Hanna"><a href="/user_details?userid=ABC">Reviews</a>',
  ].join('');
  const rowsHtml = '<a href="/biz/biz-x?osq=foo&amp;hrid=ENCID123456789012">review</a>'
    + '<a href="/biz/biz-y?hrid=ENCID098765432109">review2</a>';
  const handle = {
    first: 'target-1',
    send: async (method) => (method === 'Target.attachToTarget' ? { result: { sessionId: 'S1' } } : { result: {} }),
    sendS: async () => ({ result: {} }),
    ev: async (lane, expr) => {
      if (expr.includes("fetch('/profile'")) return JSON.stringify({ status: 200, url: 'https://www.yelp.com/profile', text: profileHtml });
      if (expr.includes('/user_details?userid=')) return JSON.stringify({ status: 200, url: 'https://www.yelp.com/user_details?userid=ABC', text: rowsHtml });
      return null;
    },
  };
  const rows = await adapter.listMyReviewsInBrowser(handle, 'biz-x');
  assert.deepEqual(rows, [
    { alias: 'biz-x', encid: 'ENCID123456789012' },
    { alias: 'biz-y', encid: 'ENCID098765432109' },
  ]);
});

test('listMyReviewsInBrowser maps HTTP 403/429 to retryable NETWORK_TIMEOUT, not SESSION_EXPIRED', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  for (const status of [403, 429]) {
    const handle = {
      first: 'target-1',
      send: async (method) => (method === 'Target.attachToTarget' ? { result: { sessionId: 'S1' } } : { result: {} }),
      sendS: async () => ({ result: {} }),
      ev: async () => JSON.stringify({ status, url: 'https://www.yelp.com/profile', text: '' }),
    };
    await assert.rejects(
      adapter.listMyReviewsInBrowser(handle, 'biz-x'),
      (e) => e instanceof AppError && e.code === CODES.NETWORK_TIMEOUT && /HTTP 403|HTTP 429/.test(e.message) && e.code !== CODES.SESSION_EXPIRED,
    );
  }
});


function directFormMock(over = {}) {
  let currentUrl = 'https://www.yelp.com/profile';
  const navs = [];
  const bigHtml = '<!doctype html><html data-cookbook-theme="light"><head><title>Write a Review for Paradise Nails & Spa - Yelp</title></head>'
    + '<body><h1>Write a Review for Paradise Nails &amp; Spa</h1><textarea name="comment"></textarea>'
    + `<button data-testid="post-button">Post review</button><!--${'x'.repeat(6000)}--></body></html>`;
  const stateFor = (url) => {
    if (/\/writeareview\/biz\//.test(url)) {
      if (over.formStatus === 403) return { url, title: 'yelp.com', status: 403, readyState: 'complete', bytes: 1679, hasBody: true, bodyLen: 20, cmsg: false };
      return { url, title: 'Write a Review for Paradise Nails & Spa', status: 200, readyState: 'complete', bytes: bigHtml.length, hasBody: true, bodyLen: 900, cmsg: false };
    }
    return { url, title: 'Account Settings', status: 200, readyState: 'complete', bytes: 120000, hasBody: true, bodyLen: 4000, cmsg: false };
  };
  const B = {
    send: async (method, params) => {
      if (method === 'Page.navigate') { navs.push(params.url); currentUrl = params.url; }
      return { result: {} };
    },
    sendS: async () => ({ result: {} }),
    ev: async (lane, expr) => {
      if (expr.includes('performance.getEntriesByType')) return JSON.stringify(stateFor(currentUrl));
      if (expr.startsWith('!!document.querySelector')) {
        if (expr.includes('first_name')) return true;
        if (expr.includes('textarea, [contenteditable="true"]')) return /\/writeareview\/biz\//.test(currentUrl);
        if (expr.includes('textarea')) return true;
        if (expr.includes('contenteditable')) return false;
        return false;
      }
      if (expr.includes('document.documentElement')) return /\/writeareview\/biz\//.test(currentUrl) ? bigHtml : '<html><body>profile</body></html>';
      if (expr.includes('Intl.DateTimeFormat')) {
        return JSON.stringify({
          tz: 'America/Los_Angeles', open: '', origin: 'biz-details-war-button',
          title: 'Write a Review for Paradise Nails & Spa', form: { cta: false, ctaKind: null, ctaCandidate: null, textarea: true, editable: false },
        });
      }
      if (expr.includes('post-button')) return true;
      if (expr === 'window.innerHeight') return 800;
      return null;
    },
  };
  return { B, navs, bigHtml };
}

test('_directFormJourney opens /profile then the direct review form and returns directForm ok', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { chrome: { dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 3000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter._testSleep = async () => {};
  const { B, navs } = directFormMock();
  const out = await adapter._directFormJourney(B, { sid: 'S' }, 'S', {
    id: 'verify-direct', biz: 't9WeVKXLrU_Odgixm-UG0Q', alias: 'paradise-nails-and-spa-beaverton',
    rating: 5, tz: 'America/Los_Angeles', reviewOrigin: 'biz-details-war-button',
  }, 20000);
  assert.ok(out && out.journey);
  assert.equal(out.journey.ok, true);
  assert.equal(out.journey.directForm, true);
  assert.equal(out.journey.blocked, null);
  assert.equal(out.journey.form.opened, true);
  assert.equal(out.journey.title, 'Write a Review for Paradise Nails & Spa');
  assert.deepEqual(navs, [
    'https://www.yelp.com/profile',
    'https://www.yelp.com/writeareview/biz/t9WeVKXLrU_Odgixm-UG0Q',
  ]);
});

test('_directFormJourney returns null when input.biz is missing', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { chrome: {} };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const out = await adapter._directFormJourney({}, { sid: 'S' }, 'S', { id: 'x', alias: 'biz-x' }, 5000);
  assert.equal(out, null);
});

test('_directFormJourney retries a 403 form exactly once and reports CHALLENGE_BLOCKED', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { chrome: { dwellMinMs: 0, dwellMaxMs: 1, stepWaitMs: 3000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter._testSleep = async () => {};
  const { B, navs } = directFormMock({ formStatus: 403 });
  adapter._waitStable = async () => {
    const url = navs[navs.length - 1];
    if (/\/writeareview\/biz\//.test(url)) return { url, title: 'yelp.com', status: 403, readyState: 'complete', bytes: 1679, hasBody: true, bodyLen: 20, cmsg: false };
    return { url, title: 'Account Settings', status: 200, readyState: 'complete', bytes: 120000, hasBody: true, bodyLen: 4000, cmsg: false };
  };
  const out = await adapter._directFormJourney(B, { sid: 'S' }, 'S', {
    id: 'verify-403', biz: 'BIZENCID', alias: 'biz-x', rating: 5, tz: 'America/Los_Angeles',
  }, 20000);
  assert.ok(out && out.journey);
  assert.equal(out.journey.ok, false);
  assert.equal(out.journey.blocked, 'CHALLENGE_BLOCKED');
  assert.equal(navs.filter(u => /\/writeareview\/biz\//.test(u)).length, 2, 'one initial attempt + one bounded retry');
});

test('_submitViaDom directForm skips the CTA click and reaches star/post without touching window.__agentCta', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { chrome: {} };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const comment = 'This review is long enough to pass the minimum length requirement and describe a real visit.';
  const evs = [];
  const sends = [];
  const B = {
    send: async (method, params, sid) => { sends.push({ method, params, sid }); return { result: {} }; },
    ev: async (lane, expr) => {
      const e = String(expr);
      evs.push(e);
      if (e.includes('window.__agentCta')) throw new Error('CTA must not be read or clicked in directForm mode');
      if (e === `!!document.querySelector('textarea, [contenteditable="true"]')`) return true;
      if (e.includes('el.focus()')) return true;
      if (e.includes('const v = el.value')) return comment;
      if (e.includes('button[data-testid="post-button"]') && e.includes('getBoundingClientRect')) {
        return JSON.stringify({
          found: true, disabled: false, selector: 'post-button', x: 10, y: 20, w: 100, h: 30,
          inViewport: true, hitMatchesButton: true, hitSummary: 'button', text: 'Post review',
        });
      }
      if (e === 'location.href') return 'https://www.yelp.com/writeareview/biz/BIZENCID';
      if (e.includes('[role="dialog"]')) return null;
      if (e.includes('[role="alert"]')) return '[]';
      return null;
    },
  };
  let starCalls = 0;
  adapter._selectStar = async () => { starCalls++; return { matched: true, selected: true, count: 5, value: 5 }; };
  adapter._networkTap = () => ({ posts: [], responses: [], finished: new Set(), bodies: new Map(), navigatedTo: null, reset() {}, stop() {} });
  adapter._tapResult = async () => ({
    ok: true, status: 200, body: '', json: null,
    navigatedTo: 'https://www.yelp.com/review_share/BIZENCID/review/ENC123',
  });
  const res = await adapter._submitViaDom(B, { sid: 'S' }, {
    id: 'direct-test', alias: 'biz-x', biz: 'BIZENCID', rating: 5, comment, directForm: true,
  }, 5000);
  assert.equal(starCalls, 1, 'star selection runs after the direct-form editor check');
  assert.equal(res.ok, true);
  assert.ok(evs.some(e => e.includes('button[data-testid="post-button"]') && e.includes('getBoundingClientRect')), 'reaches the Post button step');
  assert.ok(sends.some(s => s.method === 'Input.dispatchMouseEvent'), 'reaches the Post click');
  assert.ok(!evs.some(e => e.includes('window.__agentCta')), 'never invokes CTA pick/click');
});

