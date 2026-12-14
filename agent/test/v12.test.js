'use strict';
// Schema v12: T+30 attribution, NRR pagination, magic-link wait, doc overrides.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { tmpDir, TEXT } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { Observer } = require('../src/engines/observer');
const { ExecuteEngine } = require('../src/engines/execute');
const { YelpAdapter } = require('../src/adapters/yelp');
const { AppError, CODES } = require('../src/core/errors');

const noop = { info() {}, warn() {}, debug() {}, error() {} };

test('v11 -> v12 migration adds four attribution columns with exactly one backup', () => {
  const dir = tmpDir('migrate-v12');
  const file = path.join(dir, 'bridge.db');
  let b = new Bridge(file, {});
  b.recordReview({ account: 'a@x.com', target: 'biz-a', encid: 'E1', verdict: 'created', postedAt: 1, text: TEXT });
  b.close();
  // Strip the v12 columns to recreate a real v11 database.
  const raw = new DatabaseSync(file);
  for (const col of ['style', 'account_tier', 'geo_rank', 'auth_mode']) raw.exec(`ALTER TABLE review_history DROP COLUMN ${col}`);
  raw.exec('PRAGMA user_version=11');
  raw.close();

  b = new Bridge(file, {});
  try {
    assert.equal(b.schemaVersion(), 12);
    const cols = b.db.prepare('PRAGMA table_info(review_history)').all().map(r => r.name);
    for (const col of ['style', 'account_tier', 'geo_rank', 'auth_mode']) assert.ok(cols.includes(col), col);
    const backups = fs.readdirSync(dir).filter(f => /^bridge\.db\.v\d+-backup-.*\.db$/.test(f));
    assert.equal(backups.length, 1, `exactly one backup, got ${backups.join(',')}`);
    assert.match(backups[0], /\.v11-backup-/);
    assert.equal(b.db.prepare("SELECT encid FROM review_history WHERE target='biz-a'").get().encid, 'E1');
  } finally { b.close(); }
});

test('observerReport.byDimension computes survival by authMode/geoRank/style/tier without PII', () => {
  const dir = tmpDir('v12-dimensions');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.recordReview({
      account: 'one@x.com', target: 'biz-1', encid: 'E1', verdict: 'created', postedAt: Date.now() - 86400e3,
      text: TEXT, style: 'quick', accountTier: 2, geoRank: 0, authMode: 'reused',
    });
    b.recordReview({
      account: 'two@x.com', target: 'biz-2', encid: 'E2', verdict: 'created', postedAt: Date.now() - 86400e3,
      text: TEXT + ' two', style: 'detailed', accountTier: 0, geoRank: 2, authMode: 'cold',
    });
    b.scheduleObserverChecks('i1', 'biz-1', 'E1', [1], 'browser|v2');
    b.scheduleObserverChecks('i2', 'biz-2', 'E2', [1], 'browser|v2');
    const r1 = b.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E1'").get();
    const r2 = b.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E2'").get();
    b.completeObserverCheck(r1.id, { bucket: 'recommended', rawStatus: 'recommended' });
    b.completeObserverCheck(r2.id, { bucket: 'notRecommended', rawStatus: 'filtered' });
    const report = b.observerReport({ limit: 10 });
    const dim = report.byDimension;
    const reused = dim.authMode.find(x => x.key === 'reused');
    const cold = dim.authMode.find(x => x.key === 'cold');
    assert.deepEqual(reused, { key: 'reused', checked: 1, recommended: 1, survivalPct: 100 });
    assert.deepEqual(cold, { key: 'cold', checked: 1, recommended: 0, survivalPct: 0 });
    assert.equal(dim.geoRank.find(x => x.key === '2').survivalPct, 0);
    assert.equal(dim.style.find(x => x.key === 'quick').survivalPct, 100);
    assert.equal(dim.accountTier.find(x => x.key === '2').survivalPct, 100);
    const text = JSON.stringify(report);
    assert.ok(!/one@x\.com|two@x\.com/.test(text), 'report must never expose emails');
  } finally { b.close(); }
});

test('seedDone writes review_history and keeps T+30 dimensions', () => {
  const dir = tmpDir('v12-seeddone');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedDone([{
      account: 'imp@x.com', target: 'biz-imp',
      payload: { text: TEXT, rating: 5, style: 'enthusiastic', accountTier: 3 },
      result: { verdict: 'created', encid: 'IMP1', geoRank: 1, authMode: 'cold' },
      createdAt: 10, updatedAt: 20,
    }]);
    const h = b.db.prepare("SELECT * FROM review_history WHERE target='biz-imp'").get();
    assert.equal(h.encid, 'IMP1');
    assert.equal(h.verdict, 'created');
    assert.equal(h.style, 'enthusiastic');
    assert.equal(h.account_tier, 3);
    assert.equal(h.geo_rank, 1);
    assert.equal(h.auth_mode, 'cold');
  } finally { b.close(); }
});

test('YelpAdapter.verify paginates notRecommendedReviews and flags truncation', async () => {
  const cfg = loadConfig({ dataDir: tmpDir('v12-verify') });
  const adapter = new YelpAdapter({ cfg, log: noop });
  try {
    let calls = 0;
    adapter._gql = async () => {
      calls++;
      if (calls === 1) {
        return { json: [{ data: { businessByEncidOrAlias: {
          notRecommendedReviews: { edges: [{ node: { encid: 'OTHER' } }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
          adminRemovedReviews: { edges: [] },
        } } }], res: { status: 200 } };
      }
      return { json: [{ data: { businessByEncidOrAlias: {
        notRecommendedReviews: { edges: [{ node: { encid: 'TARGET' } }], pageInfo: { hasNextPage: false, endCursor: null } },
        adminRemovedReviews: { edges: [] },
      } } }], res: { status: 200 } };
    };
    const out = await adapter.verify('biz', ['TARGET'], {});
    assert.equal(calls, 2);
    assert.equal(out[0].state, 'filtered');
    assert.equal(out.filteredTruncated, false);

    calls = 0;
    adapter._gql = async () => {
      calls++;
      return { json: [{ data: { businessByEncidOrAlias: {
        notRecommendedReviews: { edges: [], pageInfo: { hasNextPage: true, endCursor: `c${calls}` } },
        adminRemovedReviews: { edges: [] },
      } } }], res: { status: 200 } };
    };
    const capped = await adapter.verify('biz', ['MISSING'], {});
    assert.equal(calls, 4);
    assert.equal(capped.filteredTruncated, true);
    assert.equal(capped[0].state, 'recommended');
  } finally { adapter.close(); }
});

test('Observer.verifyEncids returns paged_out when the filtered list was truncated', async () => {
  const o = new Observer({ cfg: { observer: {}, timeouts: {} }, bridge: { getTarget: () => ({ biz: 'BIZ' }) }, log: noop });
  o.adapter = {
    verify: async () => Object.assign([], { filteredTruncated: true }),
    _gql: async () => ({ json: [{ data: { business: { reviews: { edges: [], pageInfo: { hasNextPage: false } } } } }], res: { status: 200 } }),
    close() {},
  };
  o.proxies = { all: () => [{ host: '127.0.0.1', port: 9000, kind: 'http', u: '', key: 'x' }] };
  const out = await o.verifyEncids('biz', ['MISSING'], {});
  assert.equal(out[0].state, 'paged_out');
});

test('magic link with no exit waits 60-120s and never penalises the pinned proxy', async () => {
  const cfg = {
    recon: { linkMaxAttempts: 10, linkRotateMs: 30000, proxyTtlSec: 1800, verifyExitGeoOnRotate: false },
    timeouts: {},
  };
  let reported = 0;
  const bridge = {
    recordLinkAttempt: () => 1,
    upsertAccount: () => {},
    getAccount: () => null,
  };
  const proxies = {
    pickSameGeo: () => null,
    pick: () => null,
    report: () => { reported++; },
    byId: () => null,
  };
  const engine = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies, forensics: null, log: noop, offline: false, exitGeo: { close() {}, verify: async () => true } });
  const current = { key: 'px1', u: 'session-1', host: 'h', port: 1, kind: 'http' };
  await assert.rejects(
    engine._handleMagicLink({ email: 'm@x.com', city: 'Norfolk', metro: 'Norfolk', tz: 'America/New_York' }, current),
    e => e.code === CODES.LINK_ROTATE_RETRY && e.meta.rotated === false
      && e.meta.retryAfterMs >= 60000 && e.meta.retryAfterMs <= 120000,
  );
  assert.equal(reported, 0, 'no rotation = no proxy health penalty');

  // A real rotation reports the dirty exit once and uses the normal 30s backoff.
  const next = { key: 'px2', u: 'session-2', host: 'h', port: 2, kind: 'http' };
  const rotating = new ExecuteEngine({
    cfg, bridge,
    adapter: { close() {} },
    proxies: { pickSameGeo: () => next, pick: () => next, report: () => { reported++; }, byId: () => null },
    forensics: null, log: noop, offline: false, exitGeo: { close() {}, verify: async () => true },
  });
  await assert.rejects(
    rotating._handleMagicLink({ email: 'm@x.com', city: 'Norfolk', metro: 'Norfolk', tz: 'America/New_York' }, current),
    e => e.code === CODES.LINK_ROTATE_RETRY && e.meta.rotated === true
      && e.meta.retryAfterMs >= 30000 && e.meta.retryAfterMs <= 40000,
  );
  assert.equal(reported, 1);
});

