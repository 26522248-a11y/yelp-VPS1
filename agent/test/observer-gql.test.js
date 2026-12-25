'use strict';
// Offline regression coverage for the anonymous observer read path.
// Live verification is blocked by Yelp's edge (HTTP 403, empty Varnish body)
// from every available exit; these tests lock the invariants we must not break.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Bridge } = require('../src/state/bridge');
const { Observer } = require('../src/engines/observer');
const { YelpAdapter } = require('../src/adapters/yelp');
const { createObserverGqlTransport } = require('../src/browser/observerGql');
const { AppError, CODES } = require('../src/core/errors');
const { tmpDir } = require('./helpers');

test('observer context is anonymous: no cookies and no account credentials', () => {
  const dir = tmpDir('observer-anon-ctx');
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n127.0.0.1:9101\n');
  const cfg = { observer: { proxyPoolPath: pool }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const o = new Observer({ cfg, bridge: null, adapter: { close() {} } });
  for (let i = 0; i < 4; i++) {
    const ctx = o._ctx(i);
    assert.ok(Array.isArray(ctx.cookies));
    assert.equal(ctx.cookies.length, 0);
    assert.ok(!ctx.cookies.some(c => /^(zss|ys)$/i.test(String((c && c.name) || ''))));
    assert.equal(typeof ctx.absorb, 'function');
  }
});

test('anonymous GQL wire uses batch extensions and never sends account cookies', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000, resolveMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  const seen = [];
  adapter._pool = () => ({
    request: async (req) => {
      seen.push(req);
      return {
        status: 200,
        headers: {},
        text: JSON.stringify([{ data: { businessByEncidOrAlias: { encid: 'BIZ-1', alias: 'biz-1', name: 'Biz' } } }]),
      };
    },
  });
  const ctx = { proxy_url: 'http://127.0.0.1:9', user_agent: '', cookies: [], absorb() {} };
  const out = await adapter._gql(ctx, 'NotRecommendedReviewsPageData', 'docverify', {
    businessEncidOrAlias: 'biz-1', nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
  }, 'query', 1000);
  assert.equal(out.res.status, 200);
  assert.equal(seen.length, 1);
  const req = seen[0];
  assert.equal(req.path, '/gql/batch');
  assert.equal(req.headers['x-apollo-operation-name'], 'NotRecommendedReviewsPageData');
  assert.ok(!/\bzss=|\bys=/.test(String(req.headers.cookie || '')), 'observer must never send account cookies');
  const body = JSON.parse(req.body);
  assert.ok(Array.isArray(body));
  assert.equal(body[0].operationName, 'NotRecommendedReviewsPageData');
  assert.deepEqual(body[0].extensions, { operationType: 'query', documentId: 'docverify' });
  assert.equal(body[0].variables.businessEncidOrAlias, 'biz-1');
});

test('403 on observer verify leaves cohorts retryable and never poisons the account', async () => {
  const dir = tmpDir('observer-403-retry');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  let capturedCtx = null;
  try {
    bridge.upsertAccount({ email: 'u@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '10.0.0.1:8000' });
    bridge.upsertTarget({ alias: 'biz-403', biz: 'BIZ-403', name: 'Biz', city: 'Norfolk' });
    bridge.scheduleObserverChecks('item-1', 'biz-403', 'ENC-403', [1], 'tag');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const rowBefore = bridge.db.prepare("SELECT id, checked_at FROM observer_checks WHERE review_encid='ENC-403'").get();
    const err = new AppError(CODES.PROXY_DEAD, 'NotRecommendedReviewsPageData: proxy rejected (403)', { status: 403 });
    const adapter = {
      resolve: async () => ({ biz: 'BIZ-403' }),
      verify: async (alias, encids, ctx) => { capturedCtx = ctx; throw err; },
      _gql: async () => { throw err; },
      close() {},
    };
    const cfg = { proxiesFile: path.join(dir, 'missing-posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } };
    const o = new Observer({ cfg, bridge, adapter, proxies: { pick: () => null, all: () => [{ host: '127.0.0.1', port: 9100 }] } });
    const out = await o.runDueChecks(10);
    assert.equal(out.checked, 0);
    assert.equal(out.deferred, 1);
    assert.equal(out.feedErrors, 1);
    assert.ok(capturedCtx);
    assert.ok(!(capturedCtx.cookies || []).some(c => /^(zss|ys)$/i.test(String((c && c.name) || ''))));
    const rowAfter = bridge.db.prepare("SELECT checked_at FROM observer_checks WHERE id=?").get(rowBefore.id);
    assert.equal(rowAfter.checked_at, null, '403 must not close a cohort as checked');
    assert.equal(bridge.getAccount('u@example.com').state, 'valid', '403 must not dead/quarantine the account');
  } finally { bridge.close(); }
});

test('YelpAdapter routes _gql/_gqlBatch through gqlTransport and never passes account cookies', async () => {
  const adapter = Object.create(YelpAdapter.prototype);
  adapter.cfg = { timeouts: { profileMs: 1000, precheckMs: 1000 } };
  adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
  adapter.closed = false;
  adapter._closePromise = undefined;
  adapter.pools = { close() {} };
  const calls = [];
  let closed = 0;
  adapter.gqlTransport = {
    async gql(arg) {
      calls.push(arg);
      const body = JSON.parse(arg.body);
      if (Array.isArray(body)) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify(body.map((o, i) => ({
            data: o.operationName === 'NotRecommendedReviewsPageData'
              ? { businessByEncidOrAlias: { encid: `ENC-${i}`, alias: o.variables.businessEncidOrAlias } }
              : { business: { reviews: { edges: [] } } },
          }))),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify([{ data: { businessByEncidOrAlias: { encid: 'ENC-1', alias: body[0].variables.businessEncidOrAlias } } }]),
      };
    },
    async close() { closed++; },
  };
  adapter._pool = () => { throw new Error('HTTP pool must not be used when gqlTransport is set'); };
  const ctx = { cookies: [], user_agent: '', absorb() {} };
  const r = await adapter._gql(ctx, 'NotRecommendedReviewsPageData', 'doc-v', {
    businessEncidOrAlias: 'biz-a', nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
  }, 'query', 1234);
  assert.equal(r.json[0].data.businessByEncidOrAlias.encid, 'ENC-0');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'NotRecommendedReviewsPageData');
  assert.equal(calls[0].opsHeader, 'NotRecommendedReviewsPageData');
  assert.equal(calls[0].timeoutMs, 1234);
  const sentBody = JSON.parse(calls[0].body);
  assert.deepEqual(sentBody[0].extensions, { operationType: 'query', documentId: 'doc-v' });
  assert.ok(!('cookie' in calls[0]) && !('headers' in calls[0]), 'transport payload carries no cookies/headers');
  assert.ok(!/zss=|ys=/.test(JSON.stringify(calls[0])));

  const ops = Array.from({ length: 5 }, (_, i) => ({
    operationName: i === 0 ? 'NotRecommendedReviewsPageData' : 'GetBusinessReviewFeed',
    variables: { businessEncidOrAlias: `biz-${i}` },
    extensions: { operationType: 'query', documentId: 'doc' },
  }));
  const batch = await adapter._gqlBatch(ctx, ops, 4321);
  assert.equal(batch.json.length, 5);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opsHeader, 'NotRecommendedReviewsPageData,GetBusinessReviewFeed,GetBusinessReviewFeed,GetBusinessReviewFeed');
  assert.equal(JSON.parse(calls[1].body).length, 5);
  assert.ok(!/zss=|ys=/.test(JSON.stringify(calls[1])));
  const closeRet = adapter.close();
  assert.ok(closeRet && typeof closeRet.then === 'function', 'close returns a promise when transport is present');
  await closeRet;
  assert.equal(closed, 1);
});

function fakeObserverTransport(over = {}) {
  const calls = [];
  const stops = [];
  const evals = [];
  const handle = {
    first: 'target-1',
    async send(method) {
      calls.push({ method });
      if (method === 'Target.attachToTarget') return { result: { sessionId: 'sid-1' } };
      return { result: {} };
    },
    async sendS(lane, method) {
      calls.push({ method });
      return { result: {} };
    },
    async ev(lane, expr) {
      evals.push(expr);
      if (over.ev) return over.ev(lane, expr, evals.length);
      if (expr.includes('/gql/batch')) {
        return JSON.stringify({
          status: 200,
          text: JSON.stringify([{ data: { businessByEncidOrAlias: { encid: 't9WeVKXLrU_Odgixm-UG0Q', notRecommendedReviews: { totalCount: 91 } } } }]),
        });
      }
      return JSON.stringify({ url: 'https://www.yelp.com/', title: 'yelp.com' });
    },
    async close() { calls.push({ method: 'handle.close' }); },
  };
  const client = {
    async init() {},
    async callTool(name, args) {
      calls.push({ tool: name, args });
      if (name === 'nexium_profile_stop') { stops.push(args); return { ok: true }; }
      if (name === 'delete_profile' || name === 'nexium_profile_delete') throw new Error('forbidden delete_profile');
      return { ok: true };
    },
    async close() { calls.push({ method: 'client.close' }); },
  };
  const created = [];
  const updated = [];
  const deps = {
    NexiumClient: function FakeClient() { return client; },
    findProfileByName: async () => null,
    createProfile: async (c, cfg, name, proxyRaw) => { created.push({ name, proxyRaw }); return { id: 'obs-1', name }; },
    updateProfileProxy: async (c, id, raw) => { updated.push({ id, raw }); return { ok: true }; },
    startOnce: async () => ({ wsUrl: 'ws://fake/pipe/obs-1' }),
    connectHandle: async () => handle,
    setupLane: async () => {},
    rawProxyOf: px => (px ? `${px.host}:${px.port}:${px.u}:${px.p}` : ''),
    readGeoNodeCreds: () => null,
    sleep: async () => {},
    ...(over.deps || {}),
  };
  return { calls, stops, evals, created, updated, handle, deps };
}

test('observerGql transport posts the exact batch body inside the page, keeps one handle and stops once', async () => {
  const f = fakeObserverTransport();
  const t = createObserverGqlTransport({ cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} }, proxyPool: null, deps: f.deps, navWaitMs: 0 });
  const body = JSON.stringify([{
    operationName: 'NotRecommendedReviewsPageData',
    variables: { businessEncidOrAlias: 'paradise-nails-and-spa-beaverton', nrrFirst: 100, nrrAfter: null, removedFirst: 100, removedAfter: null },
    extensions: { operationType: 'query', documentId: 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e' },
  }]);
  const r1 = await t.gql({ op: 'NotRecommendedReviewsPageData', opsHeader: 'NotRecommendedReviewsPageData', body, timeoutMs: 5000 });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers && typeof r1.headers, 'object');
  assert.match(r1.text, /t9WeVKXLrU_Odgixm-UG0Q/);
  const fetchExpr = f.evals.find(x => x.includes('/gql/batch'));
  assert.ok(fetchExpr, 'fetch executed in page context');
  assert.ok(fetchExpr.includes('https://www.yelp.com/gql/batch'));
  assert.ok(fetchExpr.includes('credentials: \'include\''));
  assert.ok(fetchExpr.includes(JSON.stringify(body)), 'body forwarded verbatim');
  assert.match(fetchExpr, /['"]x-apollo-operation-name['"]:\s*"NotRecommendedReviewsPageData"/);
  assert.ok(fetchExpr.includes('AbortController'));
  // Second sequential request reuses the same page handle/connection.
  const r2 = await t.gql({ op: 'GetBusinessReviewFeed', opsHeader: 'GetBusinessReviewFeed', body: JSON.stringify([{ operationName: 'GetBusinessReviewFeed' }]), timeoutMs: 5000 });
  assert.equal(r2.status, 200);
  assert.equal(f.calls.filter(c => c.method === 'Target.attachToTarget').length, 1);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].name, 'yelp-observer-anon');
  await t.close();
  await t.close();
  assert.equal(f.stops.length, 1, 'close stops profile exactly once and is idempotent');
  assert.equal(f.stops[0].profile_id, 'obs-1');
  assert.ok(!f.calls.some(c => /delete_profile/i.test(String(c.tool || ''))), 'never calls delete_profile');
});

test('transport.close stops the profile immediately without waiting for a slow handle close', async () => {
  const f = fakeObserverTransport();
  f.handle.close = () => new Promise(res => setTimeout(res, 150));
  const t = createObserverGqlTransport({ cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} }, proxyPool: null, deps: f.deps, navWaitMs: 0 });
  const r = await t.gql({ op: 'NotRecommendedReviewsPageData', opsHeader: 'NotRecommendedReviewsPageData', body: '[]', timeoutMs: 1000 });
  assert.equal(r.status, 200);
  assert.equal(f.stops.length, 0);
  const p = t.close();
  // Stop must be kicked off synchronously / within one microtask, well before
  // the 150ms handle close resolves.
  assert.equal(f.stops.length, 1, 'profile_stop dispatched synchronously in close()');
  assert.equal(f.stops[0].profile_id, 'obs-1');
  await new Promise(res => setTimeout(res, 15));
  assert.equal(f.stops.length, 1);
  await p;
  await t.close();
  assert.equal(f.stops.length, 1, 'second close is idempotent');
  assert.ok(!f.calls.some(c => /delete_profile/i.test(String(c.tool || ''))), 'never calls delete_profile');
});

test('observerGql rejects with a clear code when page evaluate throws', async () => {
  const f = fakeObserverTransport({
    ev: (lane, expr, n) => {
      if (expr.includes('/gql/batch')) throw new Error('ws dead');
      return JSON.stringify({ url: 'https://www.yelp.com/', title: 'yelp.com' });
    },
  });
  const t = createObserverGqlTransport({ cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} }, proxyPool: null, deps: f.deps, navWaitMs: 0 });
  await assert.rejects(
    t.gql({ op: 'NotRecommendedReviewsPageData', opsHeader: 'NotRecommendedReviewsPageData', body: '[]', timeoutMs: 1000 }),
    (e) => e instanceof AppError && e.code === CODES.NETWORK_TIMEOUT && /observer gql/i.test(e.message),
  );
  await t.close();
});

