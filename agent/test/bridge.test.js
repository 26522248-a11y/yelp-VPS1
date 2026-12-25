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


test('bridge: idempotent seed, exclusive claim, completion, reset', () => {
  const dir = tmpDir('bridge');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.equal(bridge.schemaVersion(), 14);
    const cols = bridge.db.prepare('PRAGMA table_info(items)').all().map(r => r.name);
    for (const gone of ['lease_owner', 'lease_until', 'lease_until_mono', 'lease_boot_id', 'session_json', 'recon_json']) {
      assert.ok(!cols.includes(gone), `${gone} must be gone`);
    }
    const items = [{ account: 'a@b.c', target: 'biz-1', payload: { text: TEXT } }];
    assert.deepEqual(bridge.seedItems(items), { added: 1, skipped: 0 });
    assert.deepEqual(bridge.seedItems(items), { added: 0, skipped: 1 });
    const first = bridge.claim();
    assert.ok(first);
    assert.equal(first.state, 'RUNNING');
    assert.equal(first.attempts, 1);
    assert.equal(bridge.claim(), null, 'a RUNNING item cannot be claimed twice');
    bridge.retry(first.id, { code: 'NETWORK_TIMEOUT', message: 'x', nextRunAt: 0 });
    const again = bridge.claim();
    assert.equal(again.id, first.id);
    assert.equal(again.attempts, 2);
    bridge.complete(again.id, { verdict: 'created', encid: 'REV1', status: 200 });
    assert.equal(bridge.get(first.id).state, 'DONE');
    assert.equal(bridge.stats().byState.DONE, 1);
    bridge.reset(first.id);
    assert.equal(bridge.get(first.id).state, 'PENDING');
    assert.equal(bridge.get(first.id).attempts, 0);
    assert.equal(bridge.get(first.id).mutated, 0);
  } finally { bridge.close(); }
});


test('status --json is read-only: items/accounts/observer/storage, no migration, DB unchanged', () => {
  const crypto = require('crypto');
  const dir = tmpDir('status-ro');
  const file = path.join(dir, 'bridge.db');
  const b = new Bridge(file, {});
  try {
    b.seedItems([{ account: 's@example.com', target: 'biz-s', payload: { text: TEXT } }]);
    const it = b.claim();
    b.complete(it.id, { verdict: 'created', encid: 'R-S', status: 200 });
    b.upsertAccount({ email: 's@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000' });
    b.scheduleObserverChecks(it.id, 'biz-s', 'R-S', [1, 3], 'test');
    b.db.prepare('PRAGMA user_version=6').run();
  } finally { b.close(); }
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const before = hash();
  const res = runCli(['status', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.readOnly, true);
  for (const key of ['items', 'accounts', 'observer', 'storage']) assert.ok(res.json.data[key], key);
  assert.equal(res.json.data.items.total, 1);
  assert.equal(res.json.data.counts.DONE, 1);
  assert.equal(res.json.data.accounts.total, 1);
  assert.equal(res.json.data.observer.total, 2);
  assert.equal(res.json.data.storage.readOnly, true);
  assert.equal(hash(), before, 'status must not write the DB');
  const raw = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try { assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 6); } finally { raw.close(); }
  assert.equal(fs.readdirSync(dir).filter(f => /v1-backup/.test(f)).length, 0, 'status must not migrate');
});


test('startup recovery turns RUNNING back into PENDING', () => {  const dir = tmpDir('startup-recovery');
  const file = path.join(dir, 'bridge.db');
  const a = new Bridge(file, {});
  a.seedItems([{ account: 'r@example.com', target: 'biz-r', payload: { text: TEXT } }]);
  assert.ok(a.claim());
  assert.equal(a.stats().byState.RUNNING, 1);
  a.close();
  const b = new Bridge(file, {});
  try {
    assert.equal(b.recoverRunning(), 1);
    assert.equal(b.stats().byState.RUNNING, 0);
    assert.equal(b.stats().byState.PENDING, 1);
  } finally { b.close(); }
});

// ---------- Observer: gateway guard + batch enrichment ----------


test('status/health on a pristine v1 dir create no files and keep the DB byte-identical (P1)', () => {
  const crypto = require('crypto');
  const dir = tmpDir('zero-write');
  const file = path.join(dir, 'bridge.db');
  const b = new Bridge(file, {});
  try {
    b.seedItems([{ account: 'z@example.com', target: 'biz-z', payload: { text: TEXT } }]);
    // Simulate a v1 row that v2 would call PENDING.
    b.db.prepare("UPDATE items SET state='NEW', next_run_at=0").run();
    b.db.prepare('PRAGMA user_version=6').run();
  } finally { b.close(); }
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const listing = () => {
    const out = [];
    const walk = d => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        out.push(path.relative(dir, p));
        if (fs.statSync(p).isDirectory()) walk(p);
      }
    };
    walk(dir);
    return out.sort();
  };
  const beforeHash = hash();
  const beforeFiles = listing();
  const st = runCli(['status', '--data', dir, '--json']);
  const he = runCli(['health', '--data', dir, '--json']);
  assert.equal(st.status, 0, st.stdout + st.stderr);
  assert.equal(he.status, 0, he.stdout + he.stderr);
  assert.equal(st.json.data.ready.pending, 1, 'v1 NEW rows count as ready');
  assert.deepEqual(listing(), beforeFiles, 'no new files/dirs');
  assert.equal(hash(), beforeHash, 'DB must not change');
});

// ---------- P1 regression: claim(id) keeps the per-account RUNNING guard ----------


test('claim by explicit id still refuses a second RUNNING item for the same account (P1)', () => {
  const dir = tmpDir('claim-id-guard');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([
      { account: 'same@example.com', target: 'biz-1', payload: { text: TEXT } },
      { account: 'same@example.com', target: 'biz-2', payload: { text: TEXT + ' two' } },
      { account: 'other@example.com', target: 'biz-3', payload: { text: TEXT + ' three' } },
    ]);
    const id1 = b.db.prepare("SELECT id FROM items WHERE target='biz-1'").get().id;
    const id2 = b.db.prepare("SELECT id FROM items WHERE target='biz-2'").get().id;
    const id3 = b.db.prepare("SELECT id FROM items WHERE target='biz-3'").get().id;
    assert.ok(b.claim({ id: id1 }));
    assert.equal(b.claim({ id: id2 }), null, 'same account already runs');
    assert.ok(b.claim({ id: id3 }), 'another account may still be claimed');
  } finally { b.close(); }
});

// ---------- P1 regression: autoEnrich issues one batched call ----------


test('bridge: same account is never claimed twice concurrently', () => {
  const dir = tmpDir('account-lock');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'same@example.com', target: 'biz-a', payload: { text: TEXT } },
      { account: 'same@example.com', target: 'biz-b', payload: { text: TEXT + ' two' } },
    ]);
    assert.ok(bridge.claim());
    assert.equal(bridge.claim(), null);
  } finally { bridge.close(); }
});

test('bridge: 8 legacy states migrate to 4 with a VACUUM INTO backup', () => {
  const dir = tmpDir('migrate-state');
  const file = path.join(dir, 'bridge.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
      attempts_recon INTEGER NOT NULL DEFAULT 0, attempts_action INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT, lease_until INTEGER, lease_until_mono INTEGER, lease_boot_id TEXT,
      next_run_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT, session_json TEXT, recon_json TEXT,
      result_json TEXT, drift_json TEXT, error_code TEXT, error_msg TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(account,target), UNIQUE(idem_key)
    );
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT,
      last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    PRAGMA user_version=6;
  `);
  const add = (id, state) => raw.prepare('INSERT INTO items(id,account,target,state,idem_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(id, `a-${id}@x.com`, `biz-${id}`, state, `idem-${id}`, Date.now(), Date.now());
  for (const [i, s] of ['NEW', 'RECON_FAILED', 'RECON_PASSED', 'ACTION_RETRY', 'RECON_LOCKED', 'ACTION_LOCKED', 'ACTION_DONE', 'QUARANTINE'].entries()) add(`i${i}`, s);
  raw.close();

  const bridge = new Bridge(file, {});
  try {
    const states = bridge.db.prepare('SELECT state, COUNT(*) n FROM items GROUP BY state ORDER BY state').all();
    const map = Object.fromEntries(states.map(r => [r.state, Number(r.n)]));
    assert.deepEqual(map, { DEAD: 1, DONE: 1, PENDING: 4, RUNNING: 2 });
    assert.equal(bridge.schemaVersion(), 14);
    const backups = fs.readdirSync(dir).filter(f => /^bridge\.db\.v\d+-backup-.*\.db$/.test(f));
    assert.equal(backups.length, 1, 'exactly one pre-migration snapshot');
    assert.match(backups[0], /\.v6-backup-/, 'tagged with the version we came from');
    const old = new DatabaseSync(path.join(dir, backups[0]), { readOnly: true });
    try {
      assert.equal(old.prepare("SELECT state FROM items WHERE id='i0'").get().state, 'NEW', 'backup is pre-migration');
    } finally { old.close(); }
  } finally { bridge.close(); }
});

test('migrateV5 drops dead items columns, keeps rows, and writes a restore point', () => {
  const dir = tmpDir('migrate-v5');
  const file = path.join(dir, 'bridge.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL,
      state TEXT NOT NULL, idem_key TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, mutated INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT, session_json TEXT, recon_json TEXT,
      result_json TEXT, drift_json TEXT, error_code TEXT, error_msg TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(account,target), UNIQUE(idem_key));
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL,
      city TEXT, tz TEXT, locale TEXT, sticky_proxy_id TEXT, profile_dir TEXT, age_days INTEGER,
      hidden_rate REAL, metro TEXT, proxy_session TEXT, link_attempts INTEGER DEFAULT 0, strikes INTEGER DEFAULT 0,
      profile_json TEXT, home_address TEXT, profile_synced_at INTEGER);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT,
      hours_json TEXT, review_count INTEGER DEFAULT 0, enriched_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE observer_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      business_alias TEXT NOT NULL, review_encid TEXT NOT NULL, cohort_day INTEGER NOT NULL, due_at INTEGER NOT NULL,
      checked_at INTEGER, bucket TEXT, raw_status TEXT, config_tag TEXT, UNIQUE(review_encid, cohort_day));
    INSERT INTO items(id,account,target,state,idem_key,payload_json,session_json,recon_json,created_at,updated_at)
      VALUES('keep1','a@x.com','biz-1','DONE','idem-1','{"text":"hello"}','{"cookies":[]}','{"x":1}',1,2);
    INSERT INTO observer_checks(item_id,business_alias,review_encid,cohort_day,due_at)
      VALUES('keep1','biz-1','REV1',1,999),('keep1','biz-1','REV1',3,999),('keep1','biz-1','REV1',7,999),('keep1','biz-1','REV1',30,999);
    PRAGMA user_version=9;
  `);
  raw.close();
  const b = new Bridge(file, {});
  try {
    assert.equal(b.schemaVersion(), 14);
    const cols = b.db.prepare('PRAGMA table_info(items)').all().map(r => r.name);
    assert.ok(!cols.includes('session_json'), 'items.session_json dropped');
    assert.ok(!cols.includes('recon_json'), 'items.recon_json dropped');
    assert.equal(b.get('keep1').state, 'DONE');
    assert.equal(b.get('keep1').payload.text, 'hello');
    assert.equal(Number(b.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n), 4);
    const backups = fs.readdirSync(dir).filter(f => /^bridge\.db\.[a-z0-9]+-backup-.*\.db$/.test(f));
    assert.ok(backups.length >= 1, 'v5 must snapshot before dropping columns');
    assert.ok(backups.some(f => /\.v9-backup-/.test(f)), `pre-migration tag should be v9: ${backups.join(',')}`);
    const old = new DatabaseSync(path.join(dir, backups[0]), { readOnly: true });
    try {
      const oldCols = old.prepare('PRAGMA table_info(items)').all().map(r => r.name);
      assert.ok(oldCols.includes('session_json'), 'backup is pre-migration');
    } finally { old.close(); }
  } finally { b.close(); }
});

test('sqlite perf: composite indexes, batch upsert in one transaction, VACUUM INTO backup', () => {
  const dir = tmpDir('sqlite-perf');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const names = new Set(bridge.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    for (const idx of ['idx_items_claim', 'idx_items_account_state', 'idx_items_target_state', 'idx_observer_due']) {
      assert.ok(names.has(idx), `missing index ${idx}`);
    }
    let begins = 0;
    const rawExec = bridge.db.exec.bind(bridge.db);
    bridge.db.exec = sql => {
      if (/BEGIN\s+IMMEDIATE/i.test(String(sql))) begins++;
      return rawExec(sql);
    };
    const rows = Array.from({ length: 25 }, (_, i) => ({ alias: `batch-${i}`, biz: `B${i}`, name: `Biz ${i}`, city: 'Norfolk', reviewCount: 10 }));
    assert.equal(bridge.upsertTargetsBatch(rows).written, 25);
    bridge.db.exec = rawExec;
    assert.equal(begins, 1, 'one transaction for the whole batch');
    const backup = path.join(dir, 'atomic-backup.db');
    const b = bridge.backupDatabase(backup);
    assert.equal(b.ok, true, b.error);
    const restored = new Bridge(backup, {});
    try {
      assert.equal(restored.getTarget('batch-0').biz, 'B0');
      assert.equal(restored.integrity().ok, true);
    } finally { restored.close(); }
  } finally { bridge.close(); }
});

test('v3 migration merges account_identity into accounts and leaves only 4 core tables + kv', () => {
  const dir = tmpDir('migrate-v3');
  const file = path.join(dir, 'bridge.db');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT, session_json TEXT, recon_json TEXT, result_json TEXT, drift_json TEXT,
      error_code TEXT, error_msg TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(account,target), UNIQUE(idem_key));
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, city TEXT, tz TEXT, locale TEXT, sticky_proxy_id TEXT,
      profile_dir TEXT, age_days INTEGER, hidden_rate REAL, metro TEXT, proxy_session TEXT,
      link_attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT, hours_json TEXT,
      review_count INTEGER, enriched_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE observer_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      business_alias TEXT NOT NULL, review_encid TEXT NOT NULL, cohort_day INTEGER NOT NULL,
      due_at INTEGER NOT NULL, checked_at INTEGER, bucket TEXT, raw_status TEXT, config_tag TEXT,
      UNIQUE(review_encid, cohort_day));
    CREATE TABLE account_identity (email TEXT PRIMARY KEY, tier INTEGER NOT NULL DEFAULT 0, age_days INTEGER,
      home_city TEXT, home_tz TEXT, home_locale TEXT, home_lat REAL, home_lon REAL, home_ip TEXT, home_asn TEXT,
      device_id TEXT, verified_email INTEGER NOT NULL DEFAULT 0, verified_phone INTEGER NOT NULL DEFAULT 0,
      hidden_rate REAL, reviews_total INTEGER NOT NULL DEFAULT 0, rating_entropy REAL,
      social_edges INTEGER NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0, asn_history TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE session_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, email TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL);
    CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL);
    CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL);
    PRAGMA user_version=6;
  `);
  raw.prepare('INSERT INTO accounts(email,pass,state,review_count,city,link_attempts,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('locked@example.com', 'p', 'needs_email', 0, null, 2, Date.now());
  raw.prepare(`INSERT INTO account_identity(email,tier,age_days,home_city,home_tz,home_locale,hidden_rate,reviews_total,strikes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('locked@example.com', 2, 420, 'Norfolk', 'America/New_York', 'en-US', 0.25, 9, 2, Date.now(), Date.now());
  raw.close();

  const bridge = new Bridge(file, {});
  try {
    const acc = bridge.getAccount('locked@example.com');
    assert.equal(acc.state, 'needs_email', 'bad state is never overwritten');
    assert.equal(acc.link_attempts, 2, 'magic-link budget is preserved');
    assert.equal(acc.city, 'Norfolk');
    assert.equal(acc.tz, 'America/New_York');
    assert.equal(acc.age_days, 420);
    assert.equal(acc.review_count, 9);
    assert.equal(acc.hidden_rate, 0.25);
    assert.equal(acc.strikes, 2);
    const tables = bridge.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(tables, ['accounts', 'enrich_queue', 'items', 'kv', 'observer_checks', 'precheck_results', 'precheck_runs', 'precheck_sessions', 'review_history', 'targets']);
  } finally { bridge.close(); }
});

test('events/runs go to append-only JSONL and secrets are masked', () => {
  const dir = tmpDir('jsonl-log');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.event('item-1', 'execute', 'TEST', 'OK', {
      password: 'hunter2',
      proxy: 'http://user:pass@1.2.3.4:8000',
      session: { cookies: [{ name: 'zss', value: 'SECRET' }] },
      note: 'cookie: zss=SECRET; ys=abc',
    });
    bridge.recordRun({ cmd: 'run', mode: 'execute', processed: 1, exitCode: 0, counters: { done: 1 } });
    const file = path.join(dir, 'logs', fs.readdirSync(path.join(dir, 'logs')).find(f => /^events-.*\.jsonl$/.test(f)));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.filter(l => l.kind === 'event').length, 1);
    assert.equal(lines.filter(l => l.kind === 'run').length, 1);
    const text = JSON.stringify(lines);
    assert.ok(!text.includes('hunter2'));
    assert.ok(!text.includes('SECRET'));
    assert.ok(!text.includes('user:pass@'));
    assert.ok(text.includes('item-1'));
    assert.ok(text.includes('"kind":"run"'));
    assert.ok(lines[1].ts.includes('T'), 'timestamp must not be eaten by redaction');
  } finally { bridge.close(); }
});

test('bridge.claim({ targets }) only claims matching targets and empty targets claims nothing', () => {
  const dir = tmpDir('claim-targets');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.seedItems([
      { account: 'a@example.com', target: 'biz-a', payload: { text: TEXT } },
      { account: 'b@example.com', target: 'biz-b', payload: { text: TEXT } },
    ]);
    const bRow = bridge.db.prepare("SELECT id FROM items WHERE target='biz-b'").get();
    assert.equal(bridge.claim({ targets: [] }), null, 'empty targets must not claim anything');
    const claimed = bridge.claim({ targets: ['biz-a'] });
    assert.ok(claimed);
    assert.equal(claimed.target, 'biz-a');
    assert.equal(bridge.get(bRow.id).state, 'PENDING', 'biz-b must stay untouched');
  } finally { bridge.close(); }
});



