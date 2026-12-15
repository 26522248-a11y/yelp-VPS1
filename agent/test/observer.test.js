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


// ---------- Mục 7: Fusion config/timeout + safe city resolution ----------


test('fusion key precedence: env wins over agent/data/fusion.json, key never printed', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('fusion-key');
  fs.writeFileSync(path.join(dir, 'fusion.json'), JSON.stringify({ apiKey: 'FILE-KEY' }));
  const cfg = { dataDir: dir, observer: { fusionApiKeyEnv: 'YELP_FUSION_API_KEY' }, timeouts: { resolveMs: 1000 } };
  const o = new Observer({ cfg, bridge: null, adapter: { close() {} } });
  const saved = process.env.YELP_FUSION_API_KEY;
  try {
    delete process.env.YELP_FUSION_API_KEY;
    assert.deepEqual(o._fusionKey(), { key: 'FILE-KEY', source: 'file' });
    process.env.YELP_FUSION_API_KEY = 'ENV-KEY';
    assert.deepEqual(o._fusionKey(), { key: 'ENV-KEY', source: 'env' });
    delete process.env.YELP_FUSION_API_KEY;
    fs.unlinkSync(path.join(dir, 'fusion.json'));
    assert.deepEqual(o._fusionKey(), { key: null, source: 'none' });
  } finally {
    if (saved === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = saved;
  }
});

test('fusion timeout is explicit and 429/5xx degrade instead of hanging or throwing', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('fusion-timeout');
  fs.writeFileSync(path.join(dir, 'fusion.json'), JSON.stringify({ apiKey: 'K' }));
  const warns = [];
  const cfg = { dataDir: dir, observer: { fusionApiKeyEnv: 'YELP_FUSION_API_KEY' }, timeouts: { resolveMs: 1500 } };
  const o = new Observer({ cfg, bridge: null, adapter: { close() {} }, log: { warn: (e, d) => warns.push({ e, d }), info() {}, debug() {}, error() {} } });
  const savedFetch = globalThis.fetch;
  let seenSignal = null;
  try {
    globalThis.fetch = async (url, init) => {
      seenSignal = init && init.signal;
      return { ok: false, status: 429 };
    };
    assert.equal(await o._fusionBusiness('biz-x'), null);
    assert.ok(seenSignal && typeof seenSignal.aborted === 'boolean', 'AbortSignal.timeout must be passed');
    assert.ok(warns.some(w => w.e === 'observer_fusion_status' && w.d.status === 429));
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    assert.equal(await o._fusionBusiness('biz-y'), null);
    globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
    assert.equal(await o._fusionBusiness('biz-z'), null);
    assert.ok(warns.some(w => w.e === 'observer_fusion_failed'));
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('city resolution reads location.city / address.city and neighborhoods safely', () => {
  const { Observer } = require('../src/engines/observer');
  const o = new Observer({ cfg: { dataDir: tmpDir('city-node'), timeouts: { resolveMs: 1000 } }, bridge: null, adapter: { close() {} } });
  assert.equal(o._cityFromNode({ city: 'Beaverton' }), 'Beaverton');
  assert.equal(o._cityFromNode({ location: { city: 'Katy' } }), 'Katy');
  assert.equal(o._cityFromNode({ location: { name: 'Norfolk' } }), 'Norfolk');
  assert.equal(o._cityFromNode({ location: { address: { city: 'Portland' } } }), 'Portland');
  assert.equal(o._cityFromNode({ neighborhoods: [{ name: 'Beaverton' }] }), 'Portland', 'neighborhoods map to the metro');
  assert.equal(o._cityFromNode({ neighborhoods: ['Nowhereville'] }), null);
  assert.equal(o._cityFromNode({}), null);
  assert.equal(o._cityFromNode(null), null);
});

test('alias-metro resolution only accepts an exact metro suffix, never guesses', () => {
  const { Observer } = require('../src/engines/observer');
  const o = new Observer({ cfg: { dataDir: tmpDir('city-alias'), timeouts: { resolveMs: 1000 } }, bridge: null, adapter: { close() {} } });
  assert.equal(o._cityFromAlias('ling-lings-dim-sum-and-bakery-norfolk'), 'Norfolk');
  assert.equal(o._cityFromAlias('ling-lings-dim-sum-and-bakery-norfolk-2'), 'Norfolk');
  assert.equal(o._cityFromAlias('paradise-nails-and-spa-beaverton'), 'Portland');
  assert.equal(o._cityFromAlias('marlen-s-nail-bar-katy'), 'Houston');
  assert.equal(o._cityFromAlias('some-nail-place'), null);
  assert.equal(o._cityFromAlias('biz-1'), null);
  assert.equal(o._cityFromAlias('nail-bar-new-york'), 'New York');
  assert.equal(o._cityFromAlias('nailverse'), null, 'substring must not count');
});

test('doctor reports fusion status without ever printing the key', () => {
  const dir = tmpDir('doctor-fusion');
  fs.writeFileSync(path.join(dir, 'fusion.json'), JSON.stringify({ apiKey: 'SUPER-SECRET-FUSION' }));
  const res = runCli(['doctor', '--json', '--data', dir]);
  const check = res.json.data.checks.find(c => c.name === 'fusion');
  assert.ok(check, 'fusion check present');
  assert.equal(check.ok, true);
  assert.equal(check.fatal, false);
  assert.match(check.value, /configured \(file\)/);
  assert.ok(!JSON.stringify(res.json).includes('SUPER-SECRET-FUSION'), 'key must never leak');
});

test('observer refuses a shared gateway host and allows it only with the explicit flag', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-gateway');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, 'global.socksnode.com:8000:user-country-us-session-a:pass\n');
  fs.writeFileSync(observing, 'global.socksnode.com:9000:user-country-us-session-b:pass\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const base = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
    const o = new Observer({ cfg: base, bridge, adapter: { close() {} } });
    assert.throws(() => o.init(), e => e.code === 'CONFIG_ERROR' && /gateway hostname/.test(e.message));
    const ok = new Observer({ cfg: { ...base, observer: { ...base.observer, allowSharedGateway: true } }, bridge, adapter: { close() {} } });
    ok.init();
    assert.deepEqual(ok.warnings, ['shared_gateway']);
  } finally { bridge.close(); }
});


test('observer enrichMany batches 12 aliases into two resolve + two feed requests, cookies empty', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-batch');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const batches = [];
  let cookieSeen = false;
  const adapter = {
    _gqlBatch: async (ctx, ops) => {
      cookieSeen = cookieSeen || (Array.isArray(ctx.cookies) && ctx.cookies.length > 0);
      batches.push(ops.map(o => o.operationName));
      return {
        json: ops.map(op => op.operationName === 'NotRecommendedReviewsPageData'
          ? { data: { businessByEncidOrAlias: { encid: 'BIZ-' + op.variables.businessEncidOrAlias, name: op.variables.businessEncidOrAlias } } }
          : { data: { business: { city: 'Norfolk', reviewCount: 42 } } }),
      };
    },
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing, cohortsDays: [1, 3] }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    const aliases = Array.from({ length: 12 }, (_, i) => `biz-batch-${i}`);
    const rows = await o.enrichMany(aliases);
    assert.equal(rows.length, 12);
    assert.ok(rows.every(r => r.complete && r.city === 'Norfolk' && r.reviewCount === 42));
    assert.equal(batches.filter(x => x[0] === 'NotRecommendedReviewsPageData').length, 2);
    assert.equal(batches.filter(x => x[0] === 'GetBusinessReviewFeed').length, 2);
    assert.equal(cookieSeen, false);
    assert.ok(batches.every(x => x.length >= 5 && x.length <= 8));
    const before = batches.length;
    await o.enrichMany(aliases);
    assert.equal(batches.length, before, 'cache hit costs 0 requests');
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});


test('observer enrichMany falls back to chunk=1 on 429', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-fallback');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let batchCalls = 0;
  let singles = 0;
  const adapter = {
    _gqlBatch: async () => { batchCalls++; throw new AppError(CODES.RATE_LIMITED, '429', { status: 429 }); },
    resolve: async alias => { singles++; return { biz: 'BIZ-' + alias, name: alias }; },
    _gql: async () => ({ json: [{ data: { business: { city: 'Norfolk', reviewCount: 7 } } }] }),
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    const rows = await o.enrichMany(['fb-1', 'fb-2', 'fb-3', 'fb-4', 'fb-5', 'fb-6']);
    assert.equal(batchCalls, 1);
    assert.equal(singles, 6);
    assert.ok(rows.every(r => r.biz && r.city === 'Norfolk' && r.complete));
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});


test('observer runDueChecks runs bounded workers and keeps unknown retryable', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-parallel');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n127.0.0.1:9101\n127.0.0.1:9102\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let active = 0;
  let maxActive = 0;
  const adapter = { resolve: async alias => ({ biz: 'BIZ-' + alias }), verify: async () => [], _gql: async () => { throw new Error('feed down'); }, close() {} };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }, { host: '127.0.0.1', port: 9101 }, { host: '127.0.0.1', port: 9102 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', u: '', p: '', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    o.verifyEncids = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(120);
      active--;
      return [{ encid: 'E', state: 'unknown' }];
    };
    for (let i = 0; i < 6; i++) bridge.scheduleObserverChecks(`it-${i}`, `biz-${i}`, `E${i}`, [1], 'test');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const out = await o.runDueChecks(10);
    assert.equal(out.checked, 0);
    assert.equal(out.deferred, 6);
    assert.ok(maxActive >= 2 && maxActive <= 4, `workers=${maxActive}`);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL').get().n, 6);
  } finally { bridge.close(); }
});


test('observer runDueChecks verifies one alias once for all due reviews/cohorts', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-batch');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const adapter = { resolve: async () => ({ biz: 'BIZ-X' }), verify: async () => [], close() {} };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const calls = [];
  try {
    const o = new Observer({ cfg, bridge, adapter, proxies });
    o.verifyEncids = async (alias, encids) => {
      calls.push({ alias, encids: encids.slice() });
      return encids.map(encid => ({ encid, state: 'recommended' }));
    };
    // Four reviews (E1..E4), two of them with two due cohorts.
    bridge.scheduleObserverChecks('it-1', 'biz-x', 'E1', [1, 3], 'test');
    bridge.scheduleObserverChecks('it-2', 'biz-x', 'E2', [1], 'test');
    bridge.scheduleObserverChecks('it-3', 'biz-x', 'E3', [1], 'test');
    bridge.scheduleObserverChecks('it-4', 'biz-x', 'E4', [1], 'test');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const out = await o.runDueChecks(20);
    assert.equal(calls.length, 1, 'one verify call for the whole alias');
    assert.equal(calls[0].alias, 'biz-x');
    assert.deepEqual([...calls[0].encids].sort(), ['E1', 'E2', 'E3', 'E4']);
    assert.equal(out.checked, 5, 'every due cohort is closed from the same result');
    assert.equal(out.deferred, 0);
    assert.equal(out.buckets.recommended, 5);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL').get().n, 0);
  } finally { bridge.close(); }
});

test('observer verify classifies recommended/filtered/removed/not_found and unknown on feed failure', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-4state');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const pool = path.join(dir, 'observer.txt');
  fs.writeFileSync(pool, '127.0.0.1:9100\n');
  try {
    bridge.upsertTarget({ alias: 'biz-x', biz: 'BIZ-X', name: 'X', city: 'Norfolk' });
    const adapter = {
      resolve: async () => ({ biz: 'BIZ-X' }),
      _gql: async () => ({ json: [{ data: { business: { reviews: { totalCount: 2, edges: [{ node: { encid: 'REAL-1' } }, { node: { encid: 'REAL-2' } }], pageInfo: { hasNextPage: false } } } } }] }),
      verify: async () => [{ encid: 'FILT-1', state: 'filtered' }, { encid: 'REM-1', state: 'removed' }],
      close() {},
    };
    const o = new Observer({ cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } }, bridge, adapter, proxies: { pick: () => null, all: () => [] } });
    const out = await o.verifyEncids('biz-x', ['REAL-1', 'FILT-1', 'REM-1', 'DOES-NOT-EXIST-000000']);
    const byId = Object.fromEntries(out.map(x => [x.encid, x.state]));
    assert.equal(byId['REAL-1'], 'recommended');
    assert.equal(byId['FILT-1'], 'filtered');
    assert.equal(byId['REM-1'], 'removed');
    assert.equal(byId['DOES-NOT-EXIST-000000'], 'not_found');

    const bad = new Observer({ cfg: { proxiesFile: path.join(dir, 'posting.txt'), observer: { proxyPoolPath: pool }, recon: {}, timeouts: { resolveMs: 1000 } }, bridge, adapter: { ...adapter, _gql: async () => { throw new Error('feed down'); } }, proxies: { pick: () => null, all: () => [] } });
    const r = await bad.verifyEncids('biz-x', ['E-NET']);
    assert.equal(r[0].state, 'unknown');
  } finally { bridge.close(); }
});


test('observer report computes survival by cohort and excludes unknown', () => {
  const dir = tmpDir('observer-report');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.scheduleObserverChecks('item-1', 'biz-a', 'E1', [1, 3], 'tagA');
    bridge.scheduleObserverChecks('item-2', 'biz-b', 'E2', [1], 'tagA');
    bridge.scheduleObserverChecks('item-3', 'biz-c', 'E3', [1], 'tagB');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const rows = bridge.db.prepare('SELECT id, review_encid, cohort_day FROM observer_checks ORDER BY id').all();
    const row = (encid, day) => rows.find(r => r.review_encid === encid && Number(r.cohort_day) === day);
    bridge.completeObserverCheck(row('E1', 1).id, { bucket: 'recommended' });
    bridge.completeObserverCheck(row('E1', 3).id, { bucket: 'removed' });
    bridge.completeObserverCheck(row('E2', 1).id, { bucket: 'notRecommended' });
    bridge.completeObserverCheck(row('E3', 1).id, { bucket: 'unknown' });
    const report = bridge.observerReport({ limit: 10 });
    assert.equal(report.total, 4);
    assert.equal(report.checked, 4);
    assert.equal(report.unknown, 1);
    assert.equal(report.overallSurvivalPct, 0);
    assert.equal(report.resolvedReviews, 2);
    assert.equal(report.byCohort.find(c => c.cohortDay === 1).survivalPct, 50);
    assert.ok(report.alerts.includes('unknown_buckets:1'));
    bridge.scheduleObserverChecks('item-4', 'biz-d', 'E4', [1], 'browser|leak@example.com');
    bridge.db.prepare("UPDATE observer_checks SET due_at=0 WHERE review_encid='E4'").run();
    bridge.completeObserverCheck(bridge.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E4'").get().id, { bucket: 'recommended' });
    assert.ok(!JSON.stringify(bridge.observerReport({ limit: 10 }).byConfigTag).includes('@'));
  } finally { bridge.close(); }
});


test('observer report exposes coveragePct and pagedOut alongside survivalPct', () => {
  const dir = tmpDir('observer-coverage');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.scheduleObserverChecks('item-1', 'biz-a', 'E1', [1, 3], 'tagA');
    bridge.scheduleObserverChecks('item-2', 'biz-b', 'E2', [1], 'tagA');
    bridge.scheduleObserverChecks('item-3', 'biz-c', 'E3', [1], 'tagB');
    bridge.db.prepare('UPDATE observer_checks SET due_at=0').run();
    const rows = bridge.db.prepare('SELECT id, review_encid, cohort_day FROM observer_checks ORDER BY id').all();
    const row = (encid, day) => rows.find(r => r.review_encid === encid && Number(r.cohort_day) === day);
    // Nothing checked yet: every arriving cohort is outstanding -> coverage 0.
    const empty = bridge.observerReport({ limit: 10 });
    assert.equal(empty.coveragePct, 0);
    assert.equal(empty.pagedOut, 0);
    bridge.completeObserverCheck(row('E1', 1).id, { bucket: 'recommended' });
    bridge.completeObserverCheck(row('E1', 3).id, { bucket: 'paged_out' });
    // 2 of 4 due slots resolved -> 50%; the paged one is its own counter.
    const half = bridge.observerReport({ limit: 10 });
    assert.equal(half.coveragePct, 50);
    assert.equal(half.pagedOut, 1);
    assert.equal(half.unknown, 0, 'paged_out is not an unknown bucket');
    assert.ok(half.alerts.includes('paged_out:1'));
    assert.equal(half.byCohort.find(c => c.cohortDay === 3).pagedOut, 1);
    assert.equal(half.byCohort.find(c => c.cohortDay === 3).coveragePct, 100);
    bridge.completeObserverCheck(row('E2', 1).id, { bucket: 'recommended' });
    bridge.completeObserverCheck(row('E3', 1).id, { bucket: 'notRecommended' });
    const full = bridge.observerReport({ limit: 10 });
    assert.equal(full.coveragePct, 100);
    // Survival is per review, not per cohort: E1 ends paged_out, so only E2/E3
    // are resolved and 1 of 2 survived.
    assert.equal(full.overallSurvivalPct, 50);
  } finally { bridge.close(); }
});

test('the same review failing +1d and +3d never quarantines the account', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-same-review');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 's@x.com', pass: 'p', state: 'valid' });
    bridge.recordReview({ account: 's@x.com', target: 'biz-one', encid: 'R-ONE', verdict: 'created', postedAt: Date.now() });
    bridge.scheduleObserverChecks('item-1', 'biz-one', 'R-ONE', [1, 3], 'tagA');
    const rows = bridge.db.prepare('SELECT * FROM observer_checks ORDER BY cohort_day').all();
    const o = new Observer({ cfg: { observer: {}, timeouts: { resolveMs: 1000 } }, bridge, log: { info() {}, warn() {}, debug() {}, error() {} } });
    for (const r of rows) {
      bridge.completeObserverCheck(r.id, { bucket: 'removed' });
      o._applyFeedback(r, 'removed');
    }
    const acc = bridge.getAccount('s@x.com');
    assert.notEqual(acc.state, 'quarantined', 'two cohorts of one review are one signal');
    assert.equal(acc.hidden_rate, 1);
  } finally { bridge.close(); }
});

test('the feed page cap is the documented four pages', () => {
  const { FEED_MAX_PAGES } = require('../src/engines/observer');
  assert.equal(FEED_MAX_PAGES, 4);
});


test('Fusion hours map Mon/Sun to JS days and handle overnight spans', () => {
  const { fusionHours } = require('../src/engines/observer');
  const mapped = fusionHours([{ open: [{ start: '1100', end: '2100', day: 0 }] }, { open: [{ start: '1100', end: '2100', day: 6 }] }]);
  assert.deepEqual({ open: mapped.open, close: mapped.close, days: mapped.days }, { open: 11, close: 21, days: [0, 1] });
  assert.equal(mapped.periods.length, 2);
  assert.ok(mapped.periods.every(p => p.open === 11 && p.close === 21));
  const overnight = fusionHours([{ open: [{ start: '1700', end: '0200', day: 5 }] }]);
  assert.equal(overnight.close, 24);
  assert.deepEqual(overnight.days, [6]);
  assert.deepEqual(overnight.periods, [{ day: 6, open: 17, close: 2 }], 'overnight close < open is preserved');
});

// ---------- Config / single engine wiring ----------


test('cmdObserve closes the pool only after awaited work settles (P0)', async () => {
  const { cmdObserve } = require('../src/cli/planCommands');
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observe-order');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const order = [];
  const origEnrich = Observer.prototype.enrichPending;
  const origClose = Observer.prototype.close;
  try {
    Observer.prototype.enrichPending = async () => { await sleep(80); order.push('enrich'); return []; };
    Observer.prototype.close = function () { order.push('close'); };
    const ctx = {
      cfg: loadConfig({ dataDir: dir }),
      bridge,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      args: { flags: { enrich: true, limit: 2 } },
    };
    const out = await cmdObserve(ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(order, ['enrich', 'close']);
  } finally {
    Observer.prototype.enrichPending = origEnrich;
    Observer.prototype.close = origClose;
    bridge.close();
  }
});

// ---------- P0 regression: second review for an alias that already has DONE ----------


test('observer enrichMany keeps the existing review_count when the feed omits it (P1)', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-count');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const adapter = {
    _gqlBatch: async (ctx, ops) => ({
      json: ops.map(op => op.operationName === 'NotRecommendedReviewsPageData'
        ? { data: { businessByEncidOrAlias: { encid: 'BIZ-K', name: 'K' } } }
        : { data: { business: { city: 'Norfolk', reviewCount: undefined } } }),
    }),
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', key: 'k' }) };
  const cfg = { proxiesFile: posting, observer: { proxyPoolPath: observing, cohortsDays: [1] }, recon: { proxyTtlSec: 60 }, timeouts: { resolveMs: 1000 } };
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  try {
    bridge.upsertTarget({ alias: 'biz-keep', biz: null, city: null, reviewCount: 55 });
    const o = new Observer({ cfg, bridge, adapter, proxies });
    await o.enrichMany(['biz-keep']);
    assert.equal(bridge.getTarget('biz-keep').review_count, 55, 'COALESCE must keep the old count');
    assert.equal(bridge.getTarget('biz-keep').city, 'Norfolk');
  } finally {
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
    bridge.close();
  }
});

// ---------- P1 regression: relay never sends plaintext HTTP from the VPS IP ----------

