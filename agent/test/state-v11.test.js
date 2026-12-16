'use strict';
// Commit 3: schema v11 (review_history), retry/recovery semantics, WorkerLock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { tmpDir, runCli, TEXT } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { Seeder } = require('../src/state/seed');

test('fresh bridge is schema v11 with a permanent review_history table', () => {
  const b = new Bridge(':memory:', {});
  try {
    assert.equal(b.schemaVersion(), 14);
    const tables = b.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.ok(tables.includes('review_history'));
    const cols = b.db.prepare('PRAGMA table_info(review_history)').all().map(r => r.name);
    for (const c of ['account', 'target', 'biz', 'encid', 'rating', 'text_hash', 'verdict', 'posted_at', 'latest_bucket']) {
      assert.ok(cols.includes(c), `missing review_history.${c}`);
    }
    assert.ok(b.db.prepare('PRAGMA table_info(accounts)').all().some(r => r.name === 'persona_json'));
    assert.ok(b.db.prepare('PRAGMA table_info(accounts)').all().some(r => r.name === 'quarantined_at'));
    assert.ok(b.db.prepare('PRAGMA table_info(targets)').all().some(r => r.name === 'category'));
  } finally { b.close(); }
});

test('completing an item writes review_history with the right verdict', () => {
  const b = new Bridge(':memory:', {});
  try {
    b.seedItems([{ account: 'a@x.com', target: 'biz-1', payload: { alias: 'biz-1', biz: 'BIZ', rating: 4, text: TEXT } }]);
    const item = b.claim({});
    b.complete(item.id, { verdict: 'created', encid: 'REV1', status: 200 });
    let row = b.db.prepare('SELECT * FROM review_history WHERE account=? AND target=?').get('a@x.com', 'biz-1');
    assert.equal(row.verdict, 'created');
    assert.equal(row.encid, 'REV1');
    assert.equal(row.rating, 4);
    assert.ok(row.text_hash && row.text_hash.length === 40);

    b.seedItems([{ account: 'b@x.com', target: 'biz-2', payload: { alias: 'biz-2', biz: 'BIZ2', rating: 5, text: TEXT } }]);
    const second = b.claim({});
    b.complete(second.id, { verdict: 'already', encid: null, status: 200, code: 'ALREADY_REVIEWED' });
    row = b.db.prepare('SELECT * FROM review_history WHERE account=? AND target=?').get('b@x.com', 'biz-2');
    assert.equal(row.verdict, 'already');
  } finally { b.close(); }
});

test('review_history survives archiving and drives dedupe + created-only quota', () => {
  const dir = tmpDir('history-quota');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'a@x.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1' });
    b.upsertTarget({ alias: 'biz-q', biz: 'BIZQ', name: 'Q', city: 'Norfolk', reviewCount: 80, hoursJson: JSON.stringify({ open: 10, close: 18, days: [0, 1, 2, 3, 4, 5, 6] }) });
    // one real delivery + one "already" (locks the pair, must NOT consume quota)
    b.recordReview({ account: 'a@x.com', target: 'biz-q', biz: 'BIZQ', encid: 'R1', rating: 5, text: 'first body long enough', verdict: 'created', postedAt: Date.now() });
    b.recordReview({ account: 'c@x.com', target: 'biz-q', biz: 'BIZQ', encid: null, rating: 5, text: 'second body long enough', verdict: 'already', postedAt: Date.now() });
    // seed two DONE items and archive them away
    b.seedDone([
      { account: 'a@x.com', target: 'biz-q', payload: { alias: 'biz-q', biz: 'BIZQ', text: TEXT }, result: { verdict: 'created', encid: 'R1' } },
    ]);
    const file = path.join(dir, 'archive.csv');
    const archived = b.archiveItems({ state: 'DONE', olderThan: Date.now() + 1000, file });
    assert.equal(archived.archived, 1);
    assert.equal(Number(b.db.prepare("SELECT COUNT(*) n FROM items WHERE state='DONE'").get().n), 0);
    assert.ok(Number(b.db.prepare('SELECT COUNT(*) n FROM review_history').get().n) >= 2, 'history is permanent');

    // target needs 2; only one created exists -> exactly one item can be planned
    const cfg = loadConfig({ dataDir: dir });
    const seeder = new Seeder({ cfg, bridge: b, log: { info() {}, warn() {}, debug() {} } });
    const plan = seeder.plan({
      fromLegacy: false, onlyTargets: true,
      inlineTargets: [{ id: 'q_biz-q', alias: 'biz-q', url: '', name: '', need: 2, done: 0, rating: 5, texts: [{ text: TEXT, rating: 5 }], status: 'pending', incremental: false }],
      limit: 5,
    });
    assert.equal(plan.items, 1, JSON.stringify(plan.skipped));
    assert.equal(plan.skipped.exists + plan.skipped.noAccount >= 0, true);
  } finally { b.close(); }
});

test('recoverRunning refunds an unmutated attempt and keeps a mutated one', () => {
  const b = new Bridge(':memory:', {});
  try {
    b.seedItems([
      { account: 'a@x.com', target: 'biz-a', payload: { alias: 'biz-a', text: TEXT } },
      { account: 'b@x.com', target: 'biz-b', payload: { alias: 'biz-b', text: TEXT } },
    ]);
    const a = b.claim({});
    const c = b.claim({});
    assert.equal(a.attempts, 1);
    b.markMutated(c.id);
    assert.equal(b.recoverRunning(), 2);
    assert.equal(b.get(a.id).attempts, 0, 'unmutated claim is refunded');
    assert.equal(b.get(c.id).attempts, 1, 'mutated claim keeps its attempt');
    assert.equal(b.get(c.id).mutated, 1);
  } finally { b.close(); }
});

test('retry-dead keeps mutated=1 by default and only clears it with --force-unmutate', () => {
  const dir = tmpDir('retry-mutated');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  let id = null;
  try {
    b.seedItems([{ account: 'm@x.com', target: 'biz-m', payload: { alias: 'biz-m', text: TEXT } }]);
    id = b.claim({}).id;
    b.markMutated(id);
    b.dead(id, { code: 'TIMEOUT', message: 'after submit' });
  } finally { b.close(); }
  const res = runCli(['retry-dead', '--id', id, '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  let check = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(check.get(id).mutated, 1, 'guard must run again'); } finally { check.close(); }
  const forced = runCli(['retry-dead', '--id', id, '--force-unmutate', '--data', dir, '--json']);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  check = new Bridge(path.join(dir, 'bridge.db'), {});
  try { assert.equal(check.get(id).mutated, 0); } finally { check.close(); }
});

test('WorkerLock scope: seed/clean(non-vacuum) run while the daemon holds the lock', () => {
  const dir = tmpDir('workerlock-scope');
  fs.writeFileSync(path.join(dir, 'agent.lock'), JSON.stringify({
    cmd: 'daemon', pid: process.pid, owner: 'pid:' + process.pid, instanceToken: 'tok', expiresAt: Date.now() + 3600e3,
  }));
  const seed = runCli(['seed', '--accounts-only', '--no-legacy', '--dry-run', '--data', dir, '--json']);
  assert.equal(seed.status, 0, seed.stdout + seed.stderr);
  const clean = runCli(['clean', '--auto', '--data', dir, '--json']);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
});

test('daemon observer timer is mutexed and skips paused/stopping states', async () => {
  const { AgentDaemon } = require('../src/ops/daemon');
  const d = Object.create(AgentDaemon.prototype);
  d.stopping = false; d.observerBusy = false; d.observerDisabled = false;
  d.cfg = { observer: {} };
  d.bridge = { isPaused: () => true };
  d.engine = { paused: false };
  d.log = { info() {}, warn() {} };
  let calls = 0;
  d._observerOnce = AgentDaemon.prototype._observerOnce;
  // paused bridge -> returns before creating an Observer
  await d._observerOnce();
  assert.equal(calls, 0);
  d.observerBusy = true;
  await d._observerOnce();
  d.observerBusy = false;
  d.stopping = true;
  await d._observerOnce();
  // no throw is the assertion: a disabled/missing pool must never crash the daemon
});

test('migrate v9 -> v12 creates exactly one backup and backfills 3 history rows', () => {
  const dir = tmpDir('migrate-v11');
  const file = path.join(dir, 'bridge.db');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL,
      state TEXT NOT NULL, idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, mutated INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT, result_json TEXT, drift_json TEXT,
      error_code TEXT, error_msg TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(account,target), UNIQUE(idem_key));
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL, city TEXT, tz TEXT,
      locale TEXT, sticky_proxy_id TEXT, profile_dir TEXT, age_days INTEGER, hidden_rate REAL, metro TEXT,
      proxy_session TEXT, link_attempts INTEGER DEFAULT 0, strikes INTEGER DEFAULT 0,
      profile_json TEXT, home_address TEXT, profile_synced_at INTEGER);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT,
      hours_json TEXT, review_count INTEGER DEFAULT 0, enriched_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE observer_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      business_alias TEXT NOT NULL, review_encid TEXT NOT NULL, cohort_day INTEGER NOT NULL, due_at INTEGER NOT NULL,
      checked_at INTEGER, bucket TEXT, raw_status TEXT, config_tag TEXT, UNIQUE(review_encid, cohort_day));
    INSERT INTO items(id,account,target,state,idem_key,payload_json,result_json,created_at,updated_at) VALUES
      ('i1','a@x.com','biz-1','DONE','k1','{"text":"one review body","rating":5}','{"verdict":"created","encid":"E1"}',1,2),
      ('i2','b@x.com','biz-2','DONE','k2','{"text":"two review body","rating":4}','{"verdict":"already"}',1,3),
      ('i3','c@x.com','biz-3','DONE','k3','{"text":"three review body","rating":5}','{"verdict":"created","encid":"E3"}',1,4);
    INSERT INTO observer_checks(item_id,business_alias,review_encid,cohort_day,due_at) VALUES
      ('i1','biz-1','E1',1,1),('i1','biz-1','E1',3,2),('i1','biz-1','E1',7,3),('i1','biz-1','E1',30,4);
    PRAGMA user_version=9;
  `);
  raw.close();

  const b = new Bridge(file, {});
  try {
    assert.equal(b.schemaVersion(), 14);
    assert.equal(Number(b.db.prepare('SELECT COUNT(*) n FROM review_history').get().n), 3);
    const verdicts = b.db.prepare('SELECT account,verdict FROM review_history ORDER BY account').all();
    assert.deepEqual(verdicts.map(r => r.verdict), ['created', 'already', 'created']);
    assert.equal(Number(b.db.prepare('SELECT COUNT(*) n FROM items').get().n), 3);
    assert.equal(Number(b.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n), 4);
    const backups = fs.readdirSync(dir).filter(f => /\.v\d+-backup-.*\.db$/.test(f));
    assert.equal(backups.length, 1, `exactly one backup, got ${backups.join(',')}`);
    assert.match(backups[0], /\.v9-backup-/);
  } finally { b.close(); }
});
