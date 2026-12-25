'use strict';
// SQLite WAL state bridge. Single source of truth across sessions.
//
// v2 is deliberately small: one item moves PENDING -> RUNNING -> DONE/DEAD and
// back to PENDING on a retryable failure. There is no lease clock, no sweeper
// and no multi-stage hand-off: the worker process owns the row for the duration
// of one ExecuteEngine.runJob() call, and a crash is recovered at startup.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now, sha256, truncate, atomicWrite } = require('../core/util');
const { redactDeep } = require('../core/redact');
const { EventLogger } = require('../core/logger');
const { AppError, CODES } = require('../core/errors');

let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { DatabaseSync = null; }

const ALL_STATES = ['PENDING', 'RUNNING', 'DONE', 'DEAD'];
const PENDING_STATES = ['PENDING'];
const LEGACY_STATE_MAP = {
  NEW: 'PENDING',
  RECON_FAILED: 'PENDING',
  RECON_PASSED: 'PENDING',
  ACTION_RETRY: 'PENDING',
  RECON_LOCKED: 'RUNNING',
  ACTION_LOCKED: 'RUNNING',
  ACTION_DONE: 'DONE',
  QUARANTINE: 'DEAD',
};

function jsonOr(raw, fallback) {
  try { return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
}

function cryptoHash(text) {
  return require('crypto').createHash('sha1').update(String(text || '')).digest('hex');
}

const TRANSITIONS = {
  PENDING: ['RUNNING'],
  RUNNING: ['DONE', 'DEAD', 'PENDING'],
  DONE: ['PENDING'],
  DEAD: ['PENDING'],
};

// Schema version this build writes. Migrations are orchestrated by _migrate()
// so a bridge upgrade takes exactly ONE backup, whatever the gap.
const TARGET_VERSION = 14;

const JSON_COLS = ['payload_json', 'result_json', 'drift_json'];
const PATCH_COLS = new Set([
  'payload_json', 'result_json', 'drift_json',
  'error_code', 'error_msg', 'next_run_at', 'priority',
  'attempts', 'mutated',
]);

function idOf(account, target) {
  return crypto.createHash('sha1').update(`${account}\u0000${target}`).digest('hex').slice(0, 20);
}

function idemOf(account, target, biz, queueId, text) {
  return sha256(`${account}|${target}|${biz || ''}|${queueId || ''}|${sha1Text(text)}`).slice(0, 32);
}

function sha1Text(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

const bool = v => (v ? 1 : 0);
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const nul = v => (v === undefined ? null : v);

class Bridge {
  constructor(file, opts = {}) {
    if (!DatabaseSync) {
      throw new AppError(CODES.CONFIG_ERROR, 'node:sqlite is required (Node >= 22.5, Node 24 recommended)', {
        hint: 'Install Node 24 LTS and run: node --version',
      });
    }
    this.file = file;
    this.readOnly = !!opts.readOnly;
    // A read-only command must not create logs/ on disk either.
    this.eventsLog = new EventLogger({ dir: this.readOnly ? null : path.join(path.dirname(file), 'logs') });
    if (this.readOnly) {
      // Status must never migrate or create a DB. Open the existing file with
      // SQLite's readOnly flag and skip every PRAGMA/DDL write.
      this._sideFiles = ['-wal', '-shm'].map(suffix => ({
        file: file + suffix, existed: fs.existsSync(file + suffix),
      }));
      const isMemory = file === ':memory:' || /^file::memory:/i.test(String(file));
      this.db = new DatabaseSync(file, isMemory ? {} : { readOnly: true });
      this.db.exec(`PRAGMA busy_timeout=${Math.max(1000, Number(opts.busyTimeoutMs || 5000))}`);
      // An in-memory view (fresh directory, no DB yet) still needs the schema so
      // `status --json` renders zeros instead of "no such table". Nothing is
      // written to disk: the database itself is ephemeral.
      if (isMemory) {
        this.init();
        this.db.exec(`PRAGMA user_version=${TARGET_VERSION}`);
      }
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // busy_timeout must be in effect BEFORE the first locking PRAGMA: two
    // processes opening a fresh WAL database at the same instant otherwise race
    // on journal_mode and one dies with "database is locked".
    this.db.exec(`PRAGMA busy_timeout=${Math.max(1000, Number(opts.busyTimeoutMs || 5000))}`);
    try { this.db.exec('PRAGMA journal_mode=WAL'); } catch (e) { /* another process already set WAL */ }
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA temp_store=MEMORY');
    this.db.exec('PRAGMA wal_autocheckpoint=1000');
    this.db.exec('PRAGMA journal_size_limit=67108864');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.init();
    this._migrate();
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        target TEXT NOT NULL,
        state TEXT NOT NULL,
        idem_key TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        mutated INTEGER NOT NULL DEFAULT 0,
        next_run_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT,
        result_json TEXT,
        drift_json TEXT,
        error_code TEXT,
        error_msg TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(account, target),
        UNIQUE(idem_key)
      );
      CREATE INDEX IF NOT EXISTS idx_items_claim ON items(state, next_run_at, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_items_account_state ON items(account, state);
      CREATE INDEX IF NOT EXISTS idx_items_target_state ON items(target, state);
      CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at);
      CREATE TABLE IF NOT EXISTS accounts (
        email TEXT PRIMARY KEY,
        pass TEXT,
        state TEXT,
        class TEXT,
        session_json TEXT,
        cookie_at INTEGER,
        last_login_at INTEGER,
        last_ip TEXT,
        review_count INTEGER NOT NULL DEFAULT 0,
        last_review_at INTEGER,
        last_action_at INTEGER,
        city TEXT,
        tz TEXT,
        locale TEXT DEFAULT 'en-US',
        sticky_proxy_id TEXT,
        profile_dir TEXT,
        age_days INTEGER DEFAULT 0,
        hidden_rate REAL DEFAULT 0.0,
        metro TEXT,
        proxy_session TEXT,
        link_attempts INTEGER NOT NULL DEFAULT 0,
        strikes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS targets (
        alias TEXT PRIMARY KEY,
        biz TEXT,
        name TEXT,
        city TEXT,
        tz TEXT,
        hours_json TEXT,
        review_count INTEGER DEFAULT 0,
        enriched_at INTEGER,
        last_action_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS observer_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        business_alias TEXT NOT NULL,
        review_encid TEXT NOT NULL,
        cohort_day INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        checked_at INTEGER,
        bucket TEXT,
        raw_status TEXT,
        config_tag TEXT,
        UNIQUE(review_encid, cohort_day)
      );
      CREATE INDEX IF NOT EXISTS idx_observer_due ON observer_checks(checked_at, due_at);
    `);
    try { this.db.exec('ALTER TABLE targets ADD COLUMN last_action_at INTEGER'); } catch (e) { /* already migrated */ }
    try { this.db.exec('ALTER TABLE accounts ADD COLUMN last_action_at INTEGER'); } catch (e) { /* already migrated */ }
  }

  _hasColumn(table, col) {
    try {
      return this.db.prepare(`PRAGMA table_info(${table})`).all().some(r => r.name === col);
    } catch (e) {
      return false;
    }
  }

  _addColumn(table, col, ddl) {
    if (this._hasColumn(table, col)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    return true;
  }

  _tableExists(name) {
    try {
      return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(String(name));
    } catch (e) { return false; }
  }

  // v2: four states, two counters. The legacy ledger columns stay physically in
  // place until step 3 so a v1 database can be opened by both builds, but no
  // code reads or writes them.
  migrateV2() {
    const version = this.schemaVersion();
    const oldRows = Number((this.db.prepare("SELECT COUNT(*) n FROM items WHERE state NOT IN ('PENDING','RUNNING','DONE','DEAD')").get() || {}).n || 0);
    this._addColumn('items', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    this._addColumn('items', 'mutated', 'INTEGER NOT NULL DEFAULT 0');
    this._addColumn('accounts', 'city', 'TEXT');
    this._addColumn('accounts', 'tz', 'TEXT');
    this._addColumn('accounts', 'locale', "TEXT DEFAULT 'en-US'");
    this._addColumn('accounts', 'sticky_proxy_id', 'TEXT');
    this._addColumn('accounts', 'profile_dir', 'TEXT');
    this._addColumn('accounts', 'age_days', 'INTEGER DEFAULT 0');
    this._addColumn('accounts', 'hidden_rate', 'REAL DEFAULT 0.0');
    this._addColumn('accounts', 'metro', 'TEXT');
    this._addColumn('accounts', 'proxy_session', 'TEXT');
    this._addColumn('accounts', 'link_attempts', 'INTEGER NOT NULL DEFAULT 0');
    this._addColumn('targets', 'hours_json', 'TEXT');
    this._addColumn('targets', 'review_count', 'INTEGER DEFAULT 0');
    this._addColumn('targets', 'enriched_at', 'INTEGER');
    for (const [from, to] of Object.entries(LEGACY_STATE_MAP)) {
      this.db.prepare('UPDATE items SET state=? WHERE state=?').run(to, from);
    }
    // Lease clocks and the old hand-off markers are gone. Drop the indexes that
    // reference them first, then the columns (best effort on very old SQLite).
    try {
      this.db.exec(`
        DROP INDEX IF EXISTS idx_items_lease;
        DROP INDEX IF EXISTS idx_items_lease_mono;
        DROP INDEX IF EXISTS idx_items_account_lock;
      `);
    } catch (e) { /* index may not exist */ }
    for (const col of ['lease_owner', 'lease_until', 'lease_until_mono', 'lease_boot_id']) {
      if (!this._hasColumn('items', col)) continue;
      try { this.db.exec(`ALTER TABLE items DROP COLUMN ${col}`); } catch (e) { /* keep for a legacy DB */ }
    }
    this.db.exec('PRAGMA user_version=7');
  }

  // v3: one accounts table, four core tables + kv. The identity/session shadow
  // ledgers, SQLite log tables, outbox and anti-detection side tables are gone.
  migrateV3() {
    const version = this.schemaVersion();
    if (version >= 8) return;
    const legacyTables = ['account_identity', 'session_ledger', 'events', 'runs', 'outbox', 'business_baseline', 'activity_plan', 'content_audit', 'effort_log', 'gates', 'guard_log'];
    this._addColumn('accounts', 'strikes', 'INTEGER NOT NULL DEFAULT 0');
    if (this._tableExists('account_identity')) {
      try {
        this.db.exec(`
          UPDATE accounts SET
            city = CASE WHEN city IS NULL OR city='' THEN (SELECT home_city FROM account_identity ai WHERE ai.email=accounts.email) ELSE city END,
            tz = CASE WHEN tz IS NULL OR tz='' THEN (SELECT home_tz FROM account_identity ai WHERE ai.email=accounts.email) ELSE tz END,
            locale = CASE WHEN locale IS NULL OR locale='' THEN (SELECT home_locale FROM account_identity ai WHERE ai.email=accounts.email) ELSE locale END,
            age_days = CASE WHEN COALESCE(age_days,0)=0 THEN (SELECT age_days FROM account_identity ai WHERE ai.email=accounts.email) ELSE age_days END,
            review_count = CASE WHEN COALESCE(review_count,0)=0 THEN (SELECT reviews_total FROM account_identity ai WHERE ai.email=accounts.email) ELSE review_count END,
            hidden_rate = CASE WHEN hidden_rate IS NULL THEN (SELECT hidden_rate FROM account_identity ai WHERE ai.email=accounts.email) ELSE hidden_rate END,
            strikes = CASE WHEN COALESCE(strikes,0)=0 THEN (SELECT strikes FROM account_identity ai WHERE ai.email=accounts.email) ELSE strikes END
          WHERE EXISTS (SELECT 1 FROM account_identity ai WHERE ai.email=accounts.email)
        `);
      } catch (e) {
        // A partially migrated v1 DB may have only some columns. The copy is
        // best effort; state/link_attempts are never touched.
      }
    }
    this.db.exec(`
      DROP TABLE IF EXISTS account_identity;
      DROP TABLE IF EXISTS session_ledger;
      DROP TABLE IF EXISTS events;
      DROP TABLE IF EXISTS runs;
      DROP TABLE IF EXISTS outbox;
      DROP TABLE IF EXISTS business_baseline;
      DROP TABLE IF EXISTS activity_plan;
      DROP TABLE IF EXISTS content_audit;
      DROP TABLE IF EXISTS effort_log;
      DROP TABLE IF EXISTS gates;
      DROP TABLE IF EXISTS guard_log;
      PRAGMA user_version=8;
    `);
  }

  // v4: profile snapshot captured on login (name/friends/reviews/photos) plus
  // the account's home address. Stored on the account row so it can be exported
  // to the sheet and the local cookie jar cleared afterwards.
  // Must stay readable by readOnly connections: a read-only Bridge never runs
  // migrations, and the columns are additive.
  migrateV4() {
    if (this.schemaVersion() >= 9) return;
    // Preserve a restore point for the whole v6 -> v7 -> v8 -> v9 chain.
    this._addColumn('accounts', 'profile_json', 'TEXT');
    this._addColumn('accounts', 'home_address', 'TEXT');
    this._addColumn('accounts', 'profile_synced_at', 'INTEGER');
    this.db.exec('PRAGMA user_version=9');
  }

  // v5: the per-item session/recon blobs are dead weight. Auth state belongs on
  // accounts (session_json), and recon data never made it into the payload.
  // A restore point is mandatory because DROP COLUMN is destructive.
  migrateV5() {
    if (this.schemaVersion() >= 10) return;
    for (const col of ['session_json', 'recon_json']) {
      if (!this._hasColumn('items', col)) continue;
      try { this.db.exec(`ALTER TABLE items DROP COLUMN ${col}`); } catch (e) { /* very old SQLite: leave it */ }
    }
    this.db.exec('PRAGMA user_version=10');
  }

  // One dispatcher: back up exactly once (tagged with the version we came from)
  // then run every step. A v9 -> v11 upgrade used to leave two backup files.
  _migrate() {
    const current = this.schemaVersion();
    if (current >= TARGET_VERSION) return;
    if (current > 0) this.autoBackupBeforeMigration('v' + current);
    this.migrateV2();
    this.migrateV3();
    this.migrateV4();
    this.migrateV5();
    this.migrateV6();
    this.migrateV7();
    this.migrateV8();
    this.migrateV9();
  }

  // v6: permanent review history + persona/quarantine/category columns.
  // review_history is append-only truth: clean/archive never touches it, and a
  // pair stays locked forever even after its item row is archived.
  migrateV6() {
    if (this.schemaVersion() >= 11) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS review_history (
        account TEXT NOT NULL,
        target TEXT NOT NULL,
        biz TEXT,
        encid TEXT,
        rating INTEGER,
        text_hash TEXT,
        verdict TEXT NOT NULL DEFAULT 'created',
        posted_at INTEGER NOT NULL,
        latest_bucket TEXT,
        PRIMARY KEY (account, target)
      );
      CREATE INDEX IF NOT EXISTS idx_history_target ON review_history(target, posted_at);
      CREATE INDEX IF NOT EXISTS idx_history_account ON review_history(account, posted_at);
    `);
    this._addColumn('accounts', 'persona_json', 'TEXT');
    this._addColumn('accounts', 'quarantined_at', 'INTEGER');
    this._addColumn('targets', 'category', 'TEXT');
    // Backfill every DONE item. Both verdicts are recorded; an "already" row locks the
    // pair but never counted as a new delivery.
    this._tx(() => {
      let rows = [];
      try { rows = this.db.prepare("SELECT * FROM items WHERE state='DONE'").all(); } catch (e) { rows = []; }
      let n = 0;
      for (const r of rows) {
        let payload = {}; let result = {};
        try { payload = r.payload_json ? JSON.parse(r.payload_json) : {}; } catch (e) { payload = {}; }
        try { result = r.result_json ? JSON.parse(r.result_json) : {}; } catch (e) { result = {}; }
        const verdict = String(result.verdict || 'created') === 'already' ? 'already' : 'created';
        const text = String(payload.text || '');
        this.db.prepare(`INSERT OR REPLACE INTO review_history
          (account,target,biz,encid,rating,text_hash,verdict,posted_at,latest_bucket)
          VALUES (?,?,?,?,?,?,?,?,COALESCE((SELECT latest_bucket FROM review_history WHERE account=? AND target=?),NULL))`)
          .run(
            r.account, r.target, payload.biz || null, result.encid || null,
            Number(payload.rating) || null,
            text ? cryptoHash(text) : null, verdict, Number(r.updated_at) || now(),
            r.account, r.target,
          );
        n++;
      }
      if (n) this.event(null, 'migration', 'MIGRATE_V6', null, { historyRows: n });
    });
    this.db.exec('PRAGMA user_version=11');
  }

  // v7 (schema v12): non-PII attribution dimensions for T+30 survival. Stored
  // on the permanent history row so `observe --report` can answer "cold login
  // vs reused session" or "geoRank=2" without keeping any account identity in
  // the cohort tables.
  migrateV7() {
    if (this.schemaVersion() >= 12) return;
    this._addColumn('review_history', 'style', 'TEXT');
    this._addColumn('review_history', 'account_tier', 'INTEGER');
    this._addColumn('review_history', 'geo_rank', 'INTEGER');
    this._addColumn('review_history', 'auth_mode', 'TEXT');
    this.db.exec('PRAGMA user_version=12');
  }

  // v8 (schema v13): fast-precheck ledger. Precheck results are the source
  // of truth for the routing stage; cookies captured by the precheck worker
  // are stored local-only for cookie-reuse enrichment and never exported.
  migrateV8() {
    if (this.schemaVersion() >= 13) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS precheck_runs (
        run_id TEXT PRIMARY KEY,
        source TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL DEFAULT 'running',
        config_json TEXT,
        totals_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS precheck_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        email TEXT NOT NULL,
        verdict TEXT NOT NULL,
        code TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        proxy_ref TEXT,
        latency_ms INTEGER,
        token_ms INTEGER,
        post_ms INTEGER,
        zss_present INTEGER NOT NULL DEFAULT 0,
        cookie_json TEXT,
        cookie_saved_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(run_id, email)
      );
      CREATE TABLE IF NOT EXISTS enrich_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        precheck_run_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        enqueued_at INTEGER NOT NULL,
        enriched_at INTEGER,
        error TEXT,
        UNIQUE(email, precheck_run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_precheck_results_run ON precheck_results(run_id, verdict);
      CREATE INDEX IF NOT EXISTS idx_precheck_results_email ON precheck_results(email);
      CREATE INDEX IF NOT EXISTS idx_enrich_queue_status ON enrich_queue(status);
      CREATE INDEX IF NOT EXISTS idx_enrich_queue_run ON enrich_queue(precheck_run_id);
    `);
    this.db.exec('PRAGMA user_version=13');
  }

  // v9 (schema v14): per-session proxy/link quality ledger for precheck.
  migrateV9() {
    if (this.schemaVersion() >= 14) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS precheck_sessions (
        session_ref TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        exit_ip_hash TEXT,
        country TEXT,
        state TEXT,
        city TEXT,
        tz TEXT,
        isp TEXT,
        asn TEXT,
        ipv4 INTEGER NOT NULL DEFAULT 1,
        mobile INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'clean',
        abandon_reason TEXT,
        posts INTEGER NOT NULL DEFAULT 0,
        comparisons INTEGER NOT NULL DEFAULT 0,
        link_device INTEGER NOT NULL DEFAULT 0,
        link_delivery INTEGER NOT NULL DEFAULT 0,
        route_noise INTEGER NOT NULL DEFAULT 0,
        tokfail INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        page_loads INTEGER NOT NULL DEFAULT 1,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_precheck_sessions_run ON precheck_sessions(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_precheck_sessions_exit ON precheck_sessions(exit_ip_hash);
    `);
    this.db.exec('PRAGMA user_version=14');
  }

  // Write (or refresh) the permanent history row for a completed pair.
  /**
   * @param {{ account?: string, target?: string, biz?: string|null, encid?: string|null, rating?: number|null, text?: string|null, verdict?: string, postedAt?: number, style?: string|null, accountTier?: number|null, geoRank?: number|null, authMode?: string|null }} [row]
   */
  recordReview({ account, target, biz, encid, rating, text, verdict, postedAt, style, accountTier, geoRank, authMode } = {}) {
    if (!account || !target) return false;
    const at = Number(postedAt) || now();
    try {
      this.db.prepare(`INSERT INTO review_history
        (account,target,biz,encid,rating,text_hash,verdict,posted_at,style,account_tier,geo_rank,auth_mode)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(account,target) DO UPDATE SET
          biz=COALESCE(excluded.biz, review_history.biz),
          encid=COALESCE(excluded.encid, review_history.encid),
          rating=COALESCE(excluded.rating, review_history.rating),
          text_hash=COALESCE(excluded.text_hash, review_history.text_hash),
          verdict=CASE WHEN review_history.verdict='created' THEN 'created' ELSE excluded.verdict END,
          posted_at=MAX(review_history.posted_at, excluded.posted_at),
          style=COALESCE(excluded.style, review_history.style),
          account_tier=COALESCE(excluded.account_tier, review_history.account_tier),
          geo_rank=COALESCE(excluded.geo_rank, review_history.geo_rank),
          auth_mode=COALESCE(excluded.auth_mode, review_history.auth_mode)`)
        .run(String(account), String(target), biz || null, encid || null,
          Number(rating) || null, text ? cryptoHash(text) : null,
          verdict === 'already' ? 'already' : 'created', at,
          style == null ? null : String(style).slice(0, 20),
          Number.isFinite(Number(accountTier)) ? Number(accountTier) : null,
          Number.isFinite(Number(geoRank)) ? Number(geoRank) : null,
          authMode == null ? null : String(authMode).slice(0, 20));
      return true;
    } catch (e) { return false; }
  }

  // All pairs the pipeline must never reuse (history + items + legacy).
  historyPairs() {
    const pairs = new Set();
    const createdByTarget = new Map();
    try {
      for (const r of this.db.prepare('SELECT account,target,verdict FROM review_history').all()) {
        pairs.add(`${r.account}\u0000${r.target}`);
        if (r.verdict === 'created') createdByTarget.set(r.target, (createdByTarget.get(r.target) || 0) + 1);
      }
    } catch (e) { /* pre-v11 */ }
    return { pairs, createdByTarget };
  }

  close() {
    try { this.db.close(); } catch (e) { /* already closed */ }
    // A read-only connection to a WAL database makes SQLite create empty -wal
    // and -shm side files. They carry no data (this connection cannot write);
    // remove only the ones we created and only while they are still empty.
    if (this.readOnly && this._sideFiles) {
      for (const { file, existed } of this._sideFiles) {
        if (existed) continue;
        try {
          // Empty -wal: no data. -shm: only the shared-memory index that this
          // (now closed) connection was the sole user of. Both are recreated on
          // demand; leaving them behind would break the zero-write contract.
          fs.unlinkSync(file);
        } catch (e) { /* live writer holds it or already gone */ }
      }
    }
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (x) { /* ignore */ }
      throw e;
    }
  }

  _row(row) {
    if (!row) return null;
    const o = { ...row };
    for (const col of JSON_COLS) {
      if (o[col] == null) {
        o[col.replace(/_json$/, '')] = null;
        continue;
      }
      try { o[col.replace(/_json$/, '')] = JSON.parse(o[col]); } catch (e) { o[col.replace(/_json$/, '')] = null; }
    }
    o.attempts = Number(o.attempts || 0);
    o.mutated = Number(o.mutated || 0);
    o.priority = Number(o.priority || 0);
    return o;
  }

  event(itemId, stage, type, code, data) {
    try {
      this.eventsLog.append('event', {
        itemId: itemId == null ? null : String(itemId),
        stage: stage == null ? null : String(stage),
        type: String(type || 'EVENT').slice(0, 60),
        code: code ? String(code).slice(0, 60) : null,
        data: data == null ? null : redactDeep(data, { maxString: 400, maxArray: 8, maxDepth: 3 }),
      });
    } catch (e) { /* audit trail is best effort; never fail the item for it */ }
  }

  // ---------- accounts / targets ----------

  upsertAccount(acc) {
    const t = now();
    const cur = this.getAccount(acc.email) || {};
    const row = {
      email: acc.email,
      pass: acc.pass !== undefined ? acc.pass : cur.pass,
      state: acc.state || cur.state || 'new',
      class: acc.class !== undefined ? acc.class : cur.class,
      session_json: acc.session !== undefined ? (acc.session ? JSON.stringify(acc.session) : null) : (cur.session_json || null),
      cookie_at: acc.cookieAt !== undefined ? acc.cookieAt : (cur.cookie_at || null),
      last_login_at: acc.lastLoginAt !== undefined ? acc.lastLoginAt : (cur.last_login_at || null),
      last_ip: acc.lastIp !== undefined ? acc.lastIp : (cur.last_ip || null),
      review_count: num(acc.reviewCount !== undefined ? acc.reviewCount : cur.review_count),
      last_review_at: acc.lastReviewAt !== undefined ? acc.lastReviewAt : (cur.last_review_at || null),
      city: acc.city !== undefined ? acc.city : (cur.city || null),
      tz: acc.tz !== undefined ? acc.tz : (cur.tz || null),
      locale: acc.locale !== undefined ? acc.locale : (cur.locale || 'en-US'),
      sticky_proxy_id: acc.stickyProxyId !== undefined ? acc.stickyProxyId : (cur.sticky_proxy_id || null),
      metro: acc.metro !== undefined ? acc.metro : (cur.metro || null),
      proxy_session: acc.proxySession !== undefined ? acc.proxySession : (cur.proxy_session || null),
      link_attempts: acc.linkAttempts !== undefined ? num(acc.linkAttempts) : num(cur.link_attempts),
      profile_dir: acc.profileDir !== undefined ? acc.profileDir : (cur.profile_dir || null),
      age_days: acc.ageDays !== undefined ? num(acc.ageDays) : num(cur.age_days),
      hidden_rate: acc.hiddenRate !== undefined ? Number(acc.hiddenRate) : num(cur.hidden_rate),
      strikes: acc.strikes !== undefined ? num(acc.strikes) : num(cur.strikes),
      profile_json: acc.profileJson !== undefined ? (acc.profileJson ? JSON.stringify(acc.profileJson) : null) : (cur.profile_json || null),
      home_address: acc.homeAddress !== undefined ? acc.homeAddress : (cur.home_address || null),
      profile_synced_at: acc.profileSyncedAt !== undefined ? acc.profileSyncedAt : (cur.profile_synced_at || null),
      persona_json: acc.personaJson !== undefined ? (acc.personaJson ? JSON.stringify(acc.personaJson) : null) : (cur.persona_json || null),
      quarantined_at: acc.quarantinedAt !== undefined ? acc.quarantinedAt : (cur.quarantined_at || null),
      updated_at: t,
    };
    this.db.prepare(`INSERT INTO accounts(email,pass,state,class,session_json,cookie_at,last_login_at,last_ip,review_count,last_review_at,city,tz,locale,sticky_proxy_id,profile_dir,age_days,hidden_rate,metro,proxy_session,link_attempts,strikes,profile_json,home_address,profile_synced_at,persona_json,quarantined_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET pass=excluded.pass,state=excluded.state,class=excluded.class,session_json=excluded.session_json,
        cookie_at=excluded.cookie_at,last_login_at=excluded.last_login_at,last_ip=excluded.last_ip,review_count=excluded.review_count,
        last_review_at=excluded.last_review_at,city=excluded.city,tz=excluded.tz,locale=excluded.locale,
        sticky_proxy_id=excluded.sticky_proxy_id,profile_dir=excluded.profile_dir,age_days=excluded.age_days,
        hidden_rate=excluded.hidden_rate,metro=excluded.metro,proxy_session=excluded.proxy_session,
        link_attempts=excluded.link_attempts,strikes=excluded.strikes,profile_json=excluded.profile_json,
        home_address=excluded.home_address,profile_synced_at=excluded.profile_synced_at,
        persona_json=excluded.persona_json,quarantined_at=excluded.quarantined_at,updated_at=excluded.updated_at`)
      .run(row.email, nul(row.pass), nul(row.state), nul(row.class), nul(row.session_json), nul(row.cookie_at), nul(row.last_login_at), nul(row.last_ip), row.review_count, nul(row.last_review_at), nul(row.city), nul(row.tz), nul(row.locale), nul(row.sticky_proxy_id), nul(row.profile_dir), row.age_days, row.hidden_rate, nul(row.metro), nul(row.proxy_session), row.link_attempts, row.strikes, nul(row.profile_json), nul(row.home_address), nul(row.profile_synced_at), nul(row.persona_json), nul(row.quarantined_at), row.updated_at);
    return this.getAccount(row.email);
  }

  // Persist the profile snapshot captured on login. review_count only moves up:
  // a profile read must never erase history already recorded by a submit.
  // Returns { changed } so the caller only syncs the sheet when data moved.
  /**
   * @param {string} email
   * @param {{ profile?: any, homeAddress?: string }} [opts]
   */
  saveProfile(email, { profile, homeAddress } = {}) {
    const cur = this.getAccount(email) || {};
    const patch = { email: String(email) };
    let changed = false;
    let dropped = false;
    let prevReviews = null;
    try { prevReviews = cur.profile_json ? JSON.parse(cur.profile_json).reviews : null; } catch (e) { prevReviews = null; }
    if (profile && typeof profile === 'object') {
      // A missing DOM counter is unknown (null), never 0. Only a parsed integer
      // -- including a real 0, or a drop after a removal -- updates the account.
      const n = profile.reviews;
      const parsed = (n === null || n === undefined || n === '') ? null : Number(n);
      const nextProfile = { ...profile };
      if (parsed !== null && Number.isFinite(parsed)) {
        nextProfile.reviews = parsed;
        if (parsed !== Number(cur.review_count || 0)) { patch.reviewCount = parsed; changed = true; }
        if (Number.isFinite(Number(prevReviews)) && parsed < Number(prevReviews)) dropped = true;
      } else {
        nextProfile.reviews = Number.isFinite(Number(prevReviews)) ? Number(prevReviews) : null;
      }
      const next = JSON.stringify(nextProfile);
      if (next !== String(cur.profile_json || '')) changed = true;
      patch.profileJson = nextProfile;
    }
    const addr = homeAddress ? String(homeAddress).trim().slice(0, 240) : '';
    if (addr && addr !== String(cur.home_address || '')) { patch.homeAddress = addr; changed = true; }
    if (!changed && !dropped) return { changed: false, account: cur };
    if (changed) patch.profileSyncedAt = now();
    const account = this.upsertAccount(patch);
    if (dropped) {
      this.event(null, 'profile', 'PROFILE_REVIEW_DROP', null, { email: String(email), prev: Number(prevReviews), now: Number(account.review_count) });
      // A public count that went down while we did not delete anything is the
      // strongest silent-filter signal. Quarantine, do not guess further.
      this.upsertAccount({ email: String(email), state: 'quarantined', quarantinedAt: now() });
    }
    return { changed: changed || dropped, dropped, account };
  }

  // After a successful sheet export the operator may drop the local cookie jar.
  // The on-disk Chrome profile still holds the session, so this is not a logout.
  clearSession(email) {
    return this.upsertAccount({ email: String(email), session: null });
  }

  // Magic-link budget lives on the account, not the item: a fresh item must not
  // reset the ATO guard. Only an explicit retry-dead (reset) unlocks it.
  recordLinkAttempt(email) {
    this.db.prepare('UPDATE accounts SET link_attempts=link_attempts+1, updated_at=? WHERE email=?').run(now(), String(email));
    const row = this.db.prepare('SELECT link_attempts FROM accounts WHERE email=?').get(String(email));
    return Number((row && row.link_attempts) || 0);
  }

  clearLinkAttempts(email) {
    try { this.db.prepare('UPDATE accounts SET link_attempts=0, updated_at=? WHERE email=?').run(now(), String(email)); }
    catch (e) { /* best effort */ }
  }

  getAccount(email) {
    const row = this.db.prepare('SELECT * FROM accounts WHERE email=?').get(String(email));
    if (!row) return null;
    let session = null;
    try { session = row.session_json ? JSON.parse(row.session_json) : null; } catch (e) { session = null; }
    let profile = null;
    try { profile = row.profile_json ? JSON.parse(row.profile_json) : null; } catch (e) { profile = null; }
    return {
      ...row, session, profile,
      review_count: Number(row.review_count || 0),
      link_attempts: Number(row.link_attempts || 0),
      strikes: Number(row.strikes || 0),
    };
  }

  accountCounts() {
    const out = { total: 0, valid: 0, withSession: 0, dead: 0, new: 0, quarantined: 0 };
    for (const r of this.db.prepare("SELECT state, COUNT(*) n, SUM(CASE WHEN session_json IS NOT NULL AND session_json <> 'null' THEN 1 ELSE 0 END) s FROM accounts GROUP BY state").all()) {
      out.total += Number(r.n);
      if (['valid', 'new', 'unconfirmed', ''].includes(String(r.state || ''))) out.valid += Number(r.n);
      if (['dead', 'banned', 'closed', 'removed'].includes(String(r.state || ''))) out.dead += Number(r.n);
      if (String(r.state || '') === 'new') out.new += Number(r.n);
      if (/quarantined/i.test(String(r.state || ''))) out.quarantined += Number(r.n);
      out.withSession += Number(r.s || 0);
    }
    return out;
  }

  upsertTarget(target) {
    const t = now();
    this.db.prepare(`INSERT INTO targets(alias,biz,name,city,tz,hours_json,review_count,category,enriched_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(alias) DO UPDATE SET biz=COALESCE(excluded.biz,targets.biz),name=COALESCE(excluded.name,targets.name),
        city=COALESCE(excluded.city,targets.city),tz=COALESCE(excluded.tz,targets.tz),
        hours_json=COALESCE(excluded.hours_json,targets.hours_json),
        review_count=COALESCE(excluded.review_count,targets.review_count),
        category=COALESCE(excluded.category,targets.category),
        enriched_at=COALESCE(excluded.enriched_at,targets.enriched_at),updated_at=excluded.updated_at`)
      .run(
        String(target.alias),
        nul(target.biz),
        nul(target.name),
        nul(target.city),
        nul(target.tz),
        nul(target.hoursJson),
        target.reviewCount == null ? null : num(target.reviewCount),
        nul(target.category),
        nul(target.enrichedAt !== undefined ? target.enrichedAt : t),
        t,
      );
    return this.getTarget(target.alias);
  }

  getTarget(alias) {
    return this.db.prepare('SELECT * FROM targets WHERE alias=?').get(String(alias)) || null;
  }

  // Enrichment is the only path that writes many targets at once. One
  // BEGIN IMMEDIATE transaction plus a prepared statement keeps a 200-row batch
  // atomic and avoids one fsync per row.
  upsertTargetsBatch(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return { ok: true, written: 0 };
    const t = now();
    const stmt = this.db.prepare(`INSERT INTO targets(alias,biz,name,city,tz,hours_json,review_count,category,enriched_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(alias) DO UPDATE SET
        biz=COALESCE(excluded.biz,targets.biz),
        name=COALESCE(excluded.name,targets.name),
        city=COALESCE(excluded.city,targets.city),
        tz=COALESCE(excluded.tz,targets.tz),
        hours_json=COALESCE(excluded.hours_json,targets.hours_json),
        review_count=COALESCE(excluded.review_count,targets.review_count),
        category=COALESCE(excluded.category,targets.category),
        enriched_at=COALESCE(excluded.enriched_at,targets.enriched_at),
        updated_at=excluded.updated_at`);
    let written = 0;
    this._tx(() => {
      for (const row of list) {
        if (!row || !row.alias) continue;
        stmt.run(
          String(row.alias),
          nul(row.biz),
          nul(row.name),
          nul(row.city),
          nul(row.tz),
          nul(row.hoursJson !== undefined ? row.hoursJson : (row.hours ? JSON.stringify(row.hours) : null)),
          row.reviewCount == null ? null : num(row.reviewCount),
          nul(row.category),
          nul(row.enrichedAt !== undefined ? row.enrichedAt : t),
          t,
        );
        written++;
      }
    });
    return { ok: true, written };
  }

  // Per-account pacing: read-only wait check before create; successful actions
  // call touchAccountAction so failures do not impose a 24h penalty.
  accountCooldownWait(email, cooldownMs = 0, jitterMs = 0) {
    const a = this.db.prepare('SELECT last_action_at FROM accounts WHERE email=?').get(String(email));
    if (!a) return 0;
    const wait = Math.max(0, Number(a.last_action_at || 0) + Math.max(0, Number(cooldownMs) || 0) - now());
    return wait > 0 ? wait + Math.floor(Math.random() * (Math.max(0, Number(jitterMs) || 0) + 1)) : 0;
  }

  touchAccountAction(email) {
    try { this.db.prepare('UPDATE accounts SET last_action_at=? WHERE email=?').run(now(), String(email)); } catch (e) { /* ignore */ }
  }

  targetCooldownWait(alias, cooldownMs = 0) {
    const t = this.db.prepare('SELECT last_action_at FROM targets WHERE alias=?').get(String(alias));
    if (!t) return 0;
    return Math.max(0, Number(t.last_action_at || 0) + Math.max(0, Number(cooldownMs) || 0) - now());
  }

  reserveTarget(alias, cooldownMs = 0, jitterMs = 0) {
    const key = String(alias);
    return this._tx(() => {
      const t = this.db.prepare('SELECT last_action_at FROM targets WHERE alias=?').get(key);
      const tNow = now();
      if (!t) return { waitMs: 0, reserved: false, reason: 'missing_target' };
      const last = Number(t.last_action_at || 0);
      const wait = Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - tNow);
      if (wait > 0) {
        const extra = Math.max(0, Number(jitterMs) || 0);
        return { waitMs: wait + Math.floor(Math.random() * (extra + 1)), reserved: false };
      }
      this.db.prepare('UPDATE targets SET last_action_at=? WHERE alias=?').run(tNow, key);
      return { waitMs: 0, reserved: true };
    });
  }

  reserveProxy(proxyKey, cooldownMs = 0, jitterMs = 0) {
    const key = `pace:proxy:${String(proxyKey || 'direct')}`;
    return this._tx(() => {
      const row = this.db.prepare('SELECT v FROM kv WHERE k=?').get(key);
      const tNow = now();
      const last = Number(row && row.v || 0);
      const wait = Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - tNow);
      if (wait > 0) {
        const extra = Math.max(0, Number(jitterMs) || 0);
        return { waitMs: wait + Math.floor(Math.random() * (extra + 1)), reserved: false };
      }
      const value = String(tNow);
      if (row) this.db.prepare('UPDATE kv SET v=? WHERE k=?').run(value, key);
      else this.db.prepare('INSERT INTO kv(k,v) VALUES(?,?)').run(key, value);
      return { waitMs: 0, reserved: true };
    });
  }

  targetCount() {
    return Number(this.db.prepare('SELECT COUNT(*) n FROM targets').get().n || 0);
  }

  // ---------- items ----------

  seedItems(items) {
    const t = now();
    let added = 0;
    let skipped = 0;
    this._tx(() => {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO items
        (id,account,target,state,idem_key,priority,next_run_at,payload_json,created_at,updated_at)
        VALUES (?,?,?,'PENDING',?,?,?,?,?,?)`);
      for (const it of items) {
        const id = it.id || idOf(it.account, it.target);
        const idem = it.idemKey || idemOf(it.account, it.target, it.payload && it.payload.biz, it.payload && it.payload.queueId, it.payload && it.payload.text);
        const r = ins.run(id, it.account, it.target, idem, num(it.priority), num(it.nextRunAt), JSON.stringify(it.payload || {}), t, t);
        if (r.changes) added++;
        else skipped++;
      }
    });
    this.event(null, 'seed', 'SEED', null, { added, skipped });
    return { added, skipped };
  }

  existingKeys() {
    const pairs = new Set();
    const idems = new Set();
    for (const r of this.db.prepare('SELECT account, target, idem_key FROM items').all()) {
      pairs.add(`${r.account}\u0000${r.target}`);
      idems.add(r.idem_key);
    }
    return { pairs, idems };
  }

  // Import terminal history (e.g. stage v4) directly as DONE. The state is
  // terminal, so the worker can never re-fire these pairs.
  seedDone(items) {
    const t = now();
    let added = 0;
    let skipped = 0;
    this._tx(() => {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO items
        (id,account,target,state,idem_key,priority,attempts,next_run_at,
         payload_json,result_json,created_at,updated_at)
        VALUES (?,?,?,'DONE',?,?,1,0,?,?,?,?)`);
      for (const it of items) {
        const id = it.id || idOf(it.account, it.target);
        const idem = it.idemKey || idemOf(it.account, it.target, it.payload && it.payload.biz, it.payload && it.payload.queueId, it.payload && it.payload.text);
        const r = ins.run(
          id, it.account, it.target, idem, num(it.priority),
          JSON.stringify(it.payload || {}),
          JSON.stringify(it.result || {}),
          Number(it.createdAt) || t,
          Number(it.updatedAt) || t,
        );
        if (r.changes) added++;
        else skipped++;
        // Import history is permanent too: an archived item must leave its
        // review_history row (and its T+30 dimensions) behind.
        const payload = it.payload || {};
        const result = it.result || {};
        this.recordReview({
          account: it.account, target: it.target, biz: payload.biz || null,
          encid: result.encid || null, rating: payload.rating,
          text: payload.text, verdict: result.verdict || 'created',
          postedAt: Number(it.updatedAt) || t,
          style: result.style || payload.style || 'manual',
          accountTier: result.accountTier != null ? result.accountTier : payload.accountTier,
          geoRank: result.geoRank,
          authMode: result.authMode,
        });
      }
    });
    this.event(null, 'import', 'IMPORT_DONE', null, { added, skipped });
    return { added, skipped };
  }

  upgradeToDone(id, opts = {}) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) return { changed: false, reason: 'missing' };
      if (cur.state === 'DONE') return { changed: false, reason: 'terminal' };
      const r = this.db.prepare(`UPDATE items SET state='DONE', result_json=?, payload_json=COALESCE(?,payload_json),
        idem_key=?, next_run_at=0, error_code=NULL, error_msg=NULL,
        attempts=MAX(attempts,1), updated_at=?
        WHERE id=? AND state<>'DONE'`)
        .run(JSON.stringify(opts.result || {}), opts.payload ? JSON.stringify(opts.payload) : null,
          opts.idemKey || cur.idem_key, now(), String(id));
      if (!r.changes) return { changed: false, reason: 'raced' };
      this.recordReview({
        account: cur.account, target: cur.target, biz: (cur.payload || {}).biz || null,
        encid: opts.result && opts.result.encid, rating: (cur.payload || {}).rating,
        text: (cur.payload || {}).text, verdict: (opts.result && opts.result.verdict) || 'created', postedAt: now(),
        style: (opts.result && opts.result.style) || (cur.payload || {}).style || 'manual',
        accountTier: (opts.result && opts.result.accountTier != null) ? opts.result.accountTier : (cur.payload || {}).accountTier,
        geoRank: opts.result && opts.result.geoRank,
        authMode: opts.result && opts.result.authMode,
      });
      this.event(id, 'import', 'IMPORT_UPGRADE', null, { from: cur.state, encid: opts.result && opts.result.encid });
      return { changed: true };
    });
  }

  get(id) { return this._row(this.db.prepare('SELECT * FROM items WHERE id=?').get(String(id))); }
  byAccountTarget(account, target) { return this._row(this.db.prepare('SELECT * FROM items WHERE account=? AND target=?').get(String(account), String(target))); }

  // Startup recovery: a RUNNING row can only belong to a dead process because a
  // single worker owns this database at a time. One UPDATE, no lease clocks.
  recoverRunning() {
    // A crashed claim that never clicked Post refunds its attempt; one that did
    // keeps both attempts and mutated=1 so the guard re-checks before a resubmit.
    const r = this.db.prepare(`UPDATE items SET state='PENDING', next_run_at=0, updated_at=?,
      attempts=CASE WHEN COALESCE(mutated,0)=1 THEN attempts ELSE MAX(0, attempts-1) END
      WHERE state='RUNNING'`).run(now());
    const n = Number(r.changes || 0);
    if (n) this.event(null, 'startup', 'RECOVER_RUNNING', null, { recovered: n });
    return n;
  }

  // One claim transaction. A row is eligible when it is PENDING, due, and no
  // other item for the same account is already RUNNING. `filter.id` is used by
  // the one-shot post/batch commands.
  claim(filter = {}) {
    const f = filter || {};
    if (Array.isArray(f.targets) && f.targets.length === 0) return null;
    const t = now();
    return this._tx(() => {
      const args = [];
      let sql;
      if (f.id || f.itemId) {
        sql = `SELECT * FROM items WHERE id=? AND state='PENDING'
          AND NOT EXISTS (
            SELECT 1 FROM items x WHERE x.account = items.account AND x.id <> items.id AND x.state='RUNNING'
          )
          LIMIT 1`;
        args.push(String(f.id || f.itemId));
      } else {
        sql = `SELECT * FROM items
          WHERE state='PENDING' AND next_run_at<=?
          AND NOT EXISTS (
            SELECT 1 FROM items x WHERE x.account = items.account AND x.id <> items.id AND x.state='RUNNING'
          )`;
        args.push(t);
        if (f.accountId) { sql += ' AND account=?'; args.push(String(f.accountId)); }
        if (Array.isArray(f.targets) && f.targets.length) {
          sql += ` AND target IN (${f.targets.map(() => '?').join(',')})`;
          for (const x of f.targets) args.push(String(x));
        }
        sql += ' ORDER BY priority DESC, next_run_at ASC, updated_at ASC LIMIT 1';
      }
      const row = this.db.prepare(sql).get(...args);
      if (!row) return null;
      const r = this.db.prepare("UPDATE items SET state='RUNNING', attempts=attempts+1, updated_at=? WHERE id=? AND state='PENDING'")
        .run(t, row.id);
      if (!r.changes) return null;
      return this.get(row.id);
    });
  }

  markMutated(id) {
    const r = this.db.prepare('UPDATE items SET mutated=1, updated_at=? WHERE id=?').run(now(), String(id));
    return Number(r.changes || 0) > 0;
  }

  canGo(from, to) {
    return (TRANSITIONS[from] || []).includes(to);
  }

  _transition(id, fromStates, to, patch = {}) {
    const cols = ['state = ?', 'updated_at = ?'];
    const vals = [to, now()];
    for (const [k, v] of Object.entries(patch)) {
      if (!PATCH_COLS.has(k)) throw new Error(`invalid patch column ${k}`);
      cols.push(`${k} = ?`);
      vals.push(typeof v === 'boolean' ? bool(v) : nul(v));
    }
    const where = fromStates && fromStates.length ? ` AND state IN (${fromStates.map(() => '?').join(',')})` : '';
    const r = this.db.prepare(`UPDATE items SET ${cols.join(', ')} WHERE id=?${where}`)
      .run(...vals, String(id), ...(fromStates || []));
    if (!r.changes) {
      const cur = this.get(id);
      throw new AppError(CODES.LEASE_EXPIRED, `transition ${to} rejected for ${id} (current=${cur ? cur.state : 'missing'})`);
    }
    return this.get(id);
  }

  complete(id, result) {
    return this._tx(() => {
      const cur = this.get(id);
      const r = this._transition(id, ['RUNNING'], 'DONE', {
        result_json: JSON.stringify(result || {}),
        next_run_at: 0, error_code: null, error_msg: null,
      });
      this.event(id, 'execute', 'DONE', null, {
        encid: result && result.encid, verdict: result && result.verdict, simulated: !!(result && result.simulated),
      });
      if (cur && !(result && result.simulated)) {
        const payload = cur.payload || {};
        this.recordReview({
          account: cur.account, target: cur.target, biz: payload.biz || null,
          encid: result && result.encid, rating: payload.rating, text: payload.text,
          verdict: result && result.verdict, postedAt: now(),
          style: (result && result.style) || payload.style || 'manual',
          accountTier: result && result.accountTier != null ? result.accountTier : payload.accountTier,
          geoRank: result && result.geoRank,
          authMode: result && result.authMode,
        });
      }
      return r;
    });
  }

  /**
   * @param {string} id
   * @param {{ code?: string, message?: string, nextRunAt?: number }} [opts]
   */
  /**
   * @param {string} id
   * @param {{ code?: string, message?: string, nextRunAt?: number }} [opts]
   */
  retry(id, { code, message, nextRunAt } = {}) {
    return this._tx(() => {
      const r = this._transition(id, ['RUNNING'], 'PENDING', {
        next_run_at: nextRunAt || now(),
        error_code: code || 'UNKNOWN_ERROR', error_msg: truncate(message, 500),
      });
      this.event(id, 'execute', 'PENDING', code, { message: truncate(message, 300), nextRunAt });
      return r;
    });
  }

  // A scheduling condition (account/target cooldown, pinned proxy cooldown) is
  // not a failed attempt: put the row back and refund the claim counter.
  /**
   * @param {string} id
   * @param {{ code?: string, message?: string, nextRunAt?: number }} [opts]
   */
  /**
   * @param {string} id
   * @param {{ code?: string, message?: string, nextRunAt?: number }} [opts]
   */
  defer(id, { code, message, nextRunAt } = {}) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      if (cur.state !== 'RUNNING') throw new AppError(CODES.LEASE_EXPIRED, `defer rejected for ${id} (state=${cur.state})`);
      const r = this._transition(id, ['RUNNING'], 'PENDING', {
        next_run_at: Number(nextRunAt || now()),
        error_code: code || 'COOLDOWN',
        error_msg: truncate(message, 500),
        attempts: Math.max(0, Number(cur.attempts || 1) - 1),
      });
      this.event(id, 'execute', 'DEFERRED', code || 'COOLDOWN', { message: truncate(message, 300), nextRunAt });
      return r;
    });
  }

  /**
   * @param {string} id
   * @param {{ code?: string, message?: string }} [opts]
   */
  /**
   * @param {string} id
   * @param {{ code?: string, message?: string }} [opts]
   */
  dead(id, { code, message } = {}) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      const from = cur.state === 'RUNNING' || cur.state === 'PENDING' ? [cur.state] : null;
      const r = this._transition(id, from, 'DEAD', {
        next_run_at: Number.MAX_SAFE_INTEGER,
        error_code: code || 'UNKNOWN_ERROR', error_msg: truncate(message, 500),
      });
      this.event(id, 'execute', 'DEAD', code, { from: cur.state, message: truncate(message, 300) });
      return r;
    });
  }

  markDrift(id, meta) {
    this.db.prepare('UPDATE items SET drift_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(meta || {}), now(), String(id));
    this.event(id, 'forensics', 'DRIFT', (meta && meta.code) || CODES.SCHEMA_DRIFT, {
      missing: (meta && meta.missing) || [], file: meta && meta.file,
      url: (meta && meta.url) || null,
      journey: (meta && meta.journey) || null,
      submitAttempt: (meta && meta.submitAttempt) || null,
    });
  }

  /**
   * @param {string} id
   * @param {{ forceUnmutate?: boolean, unlockEmail?: boolean }} [opts]
   */
  reset(id, opts = {}) {
    return this._tx(() => {
      const cur = this.get(id);
      if (!cur) throw new AppError(CODES.UNKNOWN_ERROR, `missing item ${id}`);
      const patch = {
        next_run_at: now(),
        attempts: 0, error_code: null, error_msg: null,
        result_json: null, drift_json: null,
      };
      // mutated is evidence that Post was clicked: keep it so the reconcile guard
      // runs again unless the operator explicitly says "this never mutated".
      if (opts.forceUnmutate) patch.mutated = 0;
      const r = this._transition(id, [cur.state], 'PENDING', patch);
      this.event(id, 'manual', 'RESET', null, {
        from: cur.state, mutatedKept: !opts.forceUnmutate && Number(cur.mutated) === 1, unlockEmail: !!opts.unlockEmail,
      });
      // Unlocking an account is a separate, explicit action: a plain retry-dead
      // must not silently lift needs_email or reset the magic-link budget.
      if (opts.unlockEmail) {
        try {
          this.clearLinkAttempts(cur.account);
          const acc = this.getAccount(cur.account);
          if (acc && /needs_email/i.test(String(acc.state || ''))) {
            this.upsertAccount({ email: cur.account, state: 'new', session: null });
          }
        } catch (e) { /* best effort */ }
      }
      return r;
    });
  }

  // ---------- reporting ----------

  stats() {
    const t = now();
    const byState = {};
    for (const s of ALL_STATES) byState[s] = 0;
    for (const r of this.db.prepare('SELECT state, COUNT(*) n FROM items GROUP BY state').all()) {
      const mapped = LEGACY_STATE_MAP[r.state] || r.state;
      if (Object.prototype.hasOwnProperty.call(byState, mapped)) byState[mapped] += Number(r.n);
    }
    const total = Number(this.db.prepare('SELECT COUNT(*) n FROM items').get().n || 0);
    const running = Number(this.db.prepare("SELECT COUNT(*) n FROM items WHERE state='RUNNING'").get().n || 0);
    // v1 databases store HOLD/queue rows under PENDING/NEW/RECON_*/ACTION_RETRY.
    // Count them all (using the column when present) so `status` on a pristine
    // v1 file reports the real backlog instead of zero.
    let readyPending = 0;
    try {
      readyPending = Number(this.db.prepare(
        "SELECT COUNT(*) n FROM items WHERE state IN ('PENDING','NEW','RECON_FAILED','RECON_PASSED','ACTION_RETRY') AND (next_run_at IS NULL OR next_run_at<=?)",
      ).get(t).n || 0);
    } catch (e) {
      try {
        readyPending = Number(this.db.prepare(
          "SELECT COUNT(*) n FROM items WHERE state IN ('PENDING','NEW','RECON_FAILED','RECON_PASSED','ACTION_RETRY')",
        ).get().n || 0);
      } catch (e2) { readyPending = 0; }
    }
    const errs = {};
    for (const r of this.db.prepare("SELECT error_code, COUNT(*) n FROM items WHERE error_code IS NOT NULL AND error_code<>'' GROUP BY error_code ORDER BY n DESC LIMIT 8").all()) {
      errs[r.error_code] = Number(r.n);
    }
    const driftOpen = Number(this.db.prepare("SELECT COUNT(*) n FROM items WHERE drift_json IS NOT NULL AND state<>'DONE'").get().n || 0);
    const done = byState.DONE || 0;
    return {
      total,
      byState,
      ready: { pending: readyPending },
      running,
      lease: { active: running },
      leased: running,
      expiredLeases: 0,
      driftOpen,
      errors: errs,
      accounts: this.accountCounts(),
      targets: this.targetCount(),
      progress: { done, total, pct: total ? Math.round((done / total) * 1000) / 10 : 0 },
      dbBytes: this.dbBytes(),
      checkedAt: new Date(t).toISOString(),
    };
  }

  summarize(row) {
    if (!row) return null;
    const session = row.session;
    const recon = row.recon || null;
    const payload = row.payload || {};
    const result = row.result || null;
    const drift = row.drift || null;
    const text = String(payload.text || (recon && recon.text) || '');
    return {
      id: row.id,
      account: row.account,
      target: row.target,
      state: row.state,
      attempts: row.attempts,
      mutated: row.mutated,
      nextRunAt: row.next_run_at && row.next_run_at < Number.MAX_SAFE_INTEGER ? new Date(row.next_run_at).toISOString() : null,
      error: row.error_code ? { code: row.error_code, message: truncate(row.error_msg || '', 240) } : null,
      drift: drift ? { file: drift.file, missing: drift.missing || [], at: drift.at || null } : null,
      result: result ? {
        verdict: result.verdict || null,
        encid: result.encid || null,
        simulated: !!result.simulated,
        status: result.status == null ? null : result.status,
      } : null,
      payload: {
        alias: payload.alias || row.target,
        biz: payload.biz || (recon && recon.biz) || null,
        rating: payload.rating || (recon && recon.rating) || null,
        queueId: payload.queueId || null,
        textChars: text.length,
        textPreview: truncate(text, 160),
      },
      session: session ? {
        proxy: (() => {
          try {
            return session.proxy_url ? new URL(String(session.proxy_url).replace(/^socks5h?/, 'http')).hostname : null;
          } catch (e) { return null; }
        })(),
        cookies: Array.isArray(session.cookies) ? session.cookies.length : 0,
        hasAuth: Array.isArray(session.cookies) && session.cookies.some(c => c && (c.name === 'zss' || c.name === 'ys') && c.value),
        source: session.source || null,
      } : null,
      timestamps: {
        created: new Date(row.created_at).toISOString(),
        updated: new Date(row.updated_at).toISOString(),
      },
    };
  }

  listItems(opts = {}) {
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 20));
    const where = [];
    const args = [];
    if (opts.state) { where.push('state=?'); args.push(String(opts.state)); }
    if (opts.accountId) { where.push('account=?'); args.push(String(opts.accountId)); }
    if (opts.code) { where.push('error_code=?'); args.push(String(opts.code)); }
    const sql = `SELECT * FROM items${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit).map(r => this.summarize(this._row(r)));
  }

  detail(id, opts = {}) {
    const row = this.get(id);
    if (!row) return null;
    const events = this.eventsLog.query({ kind: 'event', itemId: String(id), limit: Math.max(0, Math.min(50, Number(opts.events) || 10)) })
      .map(e => ({
        at: e.ts, stage: e.stage, type: e.type, code: e.code,
        data: redactDeep(e.data, { maxString: 240, maxDepth: 3 }),
      }));
    return { ...this.summarize(row), events };
  }

  recentRuns(limit = 5) {
    return this.eventsLog.query({ kind: 'run', limit: Math.max(1, Math.min(50, Number(limit) || 5)) }).map(r => ({
      id: r.runId || null,
      cmd: r.cmd || null,
      mode: r.mode || null,
      startedAt: r.startedAt || r.ts,
      endedAt: r.endedAt || null,
      processed: Number(r.processed || 0),
      exitCode: r.exitCode == null ? null : Number(r.exitCode),
      counters: r.counters ? {
        ok: r.counters.done || 0, dead: r.counters.dead || 0,
        drift: (r.counters.drift || []).length, ms: r.counters.ms || 0,
      } : null,
    }));
  }

  recordRun(o) {
    try {
      const runId = `${Date.now()}-${process.pid}`;
      this.eventsLog.append('run', {
        runId,
        cmd: String(o.cmd || ''),
        mode: String(o.mode || ''),
        startedAt: new Date(Number(o.startedAt) || now()).toISOString(),
        endedAt: new Date(Number(o.endedAt) || now()).toISOString(),
        processed: num(o.processed),
        exitCode: num(o.exitCode),
        counters: redactDeep(o.counters || {}, { maxDepth: 4 }),
      });
      return runId;
    } catch (e) {
      return null;
    }
  }

  events(limit = 50) {
    return this.eventsLog.query({ kind: 'event', limit: Math.max(1, Math.min(500, Number(limit) || 50)) }).map(e => ({
      at: e.ts, itemId: e.itemId, stage: e.stage, type: e.type, code: e.code,
      data: redactDeep(e.data, { maxString: 200, maxDepth: 3 }),
    }));
  }

  archiveItems(opts = {}) {
    const state = String(opts.state || '');
    if (!['DONE', 'DEAD'].includes(state)) throw new AppError(CODES.CONFIG_ERROR, 'archiveItems only supports DONE / DEAD');
    const olderThan = Number(opts.olderThan || now() - 30 * 86400000);
    const file = opts.file;
    if (!file) throw new AppError(CODES.CONFIG_ERROR, 'archiveItems requires a file');
    const rows = this.db.prepare('SELECT * FROM items WHERE state=? AND updated_at < ? ORDER BY updated_at ASC LIMIT ?')
      .all(state, olderThan, Math.max(1, Number(opts.limit || 5000)));
    if (!rows.length) return { archived: 0, file };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const esc = v => {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    if (!fs.existsSync(file)) {
      fs.appendFileSync(file, 'id,account,target,state,error_code,error_msg,verdict,encid,created_at,updated_at\n');
    }
    let csv = '';
    const ids = [];
    for (const r of rows) {
      let result = {};
      try { result = r.result_json ? JSON.parse(r.result_json) : {}; } catch (e) { result = {}; }
      csv += [
        esc(r.id), esc(r.account), esc(r.target), esc(r.state), esc(r.error_code),
        esc(truncate(r.error_msg || '', 300)), esc(result.verdict), esc(result.encid),
        esc(new Date(Number(r.created_at)).toISOString()), esc(new Date(Number(r.updated_at)).toISOString()),
      ].join(',') + '\n';
      ids.push(r.id);
    }
    fs.appendFileSync(file, csv);
    let deleted = 0;
    this._tx(() => {
      const del = this.db.prepare('DELETE FROM items WHERE id=? AND state=?');
      for (const id of ids) deleted += Number(del.run(id, state).changes || 0);
    });
    this.event(null, 'clean', 'ARCHIVE', null, { state, archived: deleted, file });
    return { archived: deleted, file, rows: rows.length };
  }

  kvGet(k) {
    const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get(String(k));
    return r ? r.v : null;
  }

  kvSet(k, v) {
    this.db.prepare('INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(String(k), String(v));
  }

  checkpoint() {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); return true; } catch (e) { return false; }
  }

  vacuum() {
    try { this.db.exec('VACUUM'); return true; } catch (e) { return false; }
  }

  schemaVersion() {
    try { return Number((this.db.prepare('PRAGMA user_version').get() || {}).user_version || 0); } catch (e) { return 0; }
  }

  optimize() {
    try { this.db.exec('PRAGMA analysis_limit=400'); this.db.exec('PRAGMA optimize'); return true; } catch (e) { return false; }
  }

  queryPlan(sql, args = []) {
    try { return this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args); } catch (e) { return []; }
  }

  // Consistent hot backup while WAL is live. Never copy .db/.db-wal manually:
  // a raw copy can miss frames that still live in the -wal file.
  backupDatabase(outPath) {
    const target = String(outPath || '').trim();
    if (!target) return { ok: false, error: 'backup path is required' };
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let file = target;
      if (fs.existsSync(file)) {
        const ext = path.extname(file);
        const stem = ext ? file.slice(0, -ext.length) : file;
        file = `${stem}-${Date.now()}${ext}`;
      }
      const p = String(file).replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${p}'`);
      return { ok: true, file };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 300) };
    }
  }

  // Mandatory pre-migration snapshot. A failed VACUUM INTO aborts the
  // migration instead of mutating a database that has no restore point.
  autoBackupBeforeMigration(tag = 'v1') {
    if (!this.file || this.file === ':memory:' || /^file::memory:/i.test(this.file)) {
      return { ok: true, skipped: 'memory' };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = `${this.file}.${tag}-backup-${stamp}.db`;
    const r = this.backupDatabase(out);
    if (!r.ok) {
      throw new AppError(CODES.CONFIG_ERROR, `pre-migration backup failed: ${r.error || 'unknown'}`, {
        hint: 'Free disk space or fix permissions; the migration was not started.',
      });
    }
    return r;
  }

  backup(file) {
    return this.backupDatabase(file);
  }

  integrity() {
    try {
      const rows = this.db.prepare('PRAGMA quick_check').all();
      return { ok: rows.every(r => Object.values(r)[0] === 'ok'), result: rows.map(r => Object.values(r)[0]).slice(0, 5) };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  }

  dbBytes() {
    let n = 0;
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      try { n += fs.statSync(f).size; } catch (e) { /* file may not exist */ }
    }
    return n;
  }

  dbSizes() {
    const size = f => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
    return {
      db: size(this.file),
      wal: size(`${this.file}-wal`),
      shm: size(`${this.file}-shm`),
      bytes: size(this.file) + size(`${this.file}-wal`) + size(`${this.file}-shm`),
    };
  }

  // Observer queue: one row per cohort (1/3/7/30 days) per review. The author
  // session never checks its own bucket; only the anonymous observer does.
  scheduleObserverChecks(itemId, alias, encid, cohortsDays, configTag, opts = {}) {
    const t = Number(opts.at) || now();
    const days = (Array.isArray(cohortsDays) ? cohortsDays : [1, 3, 7, 30]).map(Number).filter(d => d > 0);
    const ins = this.db.prepare('INSERT OR IGNORE INTO observer_checks(item_id,business_alias,review_encid,cohort_day,due_at,config_tag) VALUES (?,?,?,?,?,?)');
    return this._tx(() => {
      let added = 0;
      for (const d of days) {
        const r = ins.run(String(itemId), String(alias), String(encid), d, t + d * 86400000, configTag || null);
        added += Number(r.changes || 0);
      }
      return added;
    });
  }

  dueObserverChecks(limit = 50, at = now()) {
    return this.db.prepare('SELECT * FROM observer_checks WHERE checked_at IS NULL AND due_at<=? ORDER BY due_at ASC LIMIT ?')
      .all(Number(at), Math.max(1, Number(limit) || 50));
  }

  completeObserverCheck(id, { bucket, rawStatus }) {
    this.db.prepare('UPDATE observer_checks SET checked_at=?, bucket=?, raw_status=? WHERE id=?')
      .run(now(), String(bucket || 'unknown'), rawStatus == null ? null : String(rawStatus).slice(0, 200), Number(id));
    return this.db.prepare('SELECT * FROM observer_checks WHERE id=?').get(Number(id));
  }

  observerStats() {
    const rows = this.db.prepare('SELECT bucket, COUNT(*) n FROM observer_checks WHERE checked_at IS NOT NULL GROUP BY bucket').all();
    const byBucket = {};
    for (const r of rows) byBucket[r.bucket] = Number(r.n);
    const pending = this.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL').get();
    const due = this.db.prepare('SELECT COUNT(*) n FROM observer_checks WHERE checked_at IS NULL AND due_at<=?').get(now());
    return { total: Object.values(byBucket).reduce((a, b) => a + b, 0), byBucket, pending: Number(pending.n || 0), due: Number(due.n || 0) };
  }

  observerReport(opts = {}) {
    const at = Number(opts.at) || now();
    const limit = Math.max(1, Math.min(500, Number(opts.limit) || 20));
    const rows = this.db.prepare('SELECT * FROM observer_checks ORDER BY due_at ASC').all();
    const known = new Set(['recommended', 'notRecommended', 'removed', 'not_found']);
    const safeTag = value => String(value || 'untagged')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted>');
    // paged_out is its own signal: the review was neither seen nor proven gone,
    // the feed simply ran out of pages. It is reported next to the bucket counts
    // and kept out of `unknown`, which means "a bucket we do not understand".
    const pagedBuckets = new Set(['paged_out']);
    const blank = day => ({
      cohortDay: day == null ? null : Number(day), total: 0, checked: 0, pending: 0, due: 0,
      unknown: 0, pagedOut: 0, buckets: {}, survivalPct: null, coveragePct: null,
    });
    const byCohort = new Map();
    const byTag = new Map();
    const byTarget = new Map();
    const reviews = new Map();
    let checked = 0;
    let pending = 0;
    let due = 0;
    let unknown = 0;
    let pagedOut = 0;
    let overdue = 0;

    for (const row of rows) {
      const day = Number(row.cohort_day);
      const bucket = row.checked_at == null ? null : String(row.bucket || 'unknown');
      const isChecked = row.checked_at != null;
      const isDue = !isChecked && Number(row.due_at) <= at;
      const tag = safeTag(row.config_tag);
      const tKey = String(row.business_alias || 'unknown');
      if (!byCohort.has(day)) byCohort.set(day, blank(day));
      if (!byTag.has(tag)) byTag.set(tag, { ...blank(null), configTag: tag });
      if (!byTarget.has(tKey)) {
        byTarget.set(tKey, {
          ...blank(null), alias: tKey, encids: new Set(), filteredEncids: new Set(),
          lastBucket: null, lastAt: 0, lastDay: -1,
        });
      }
      const tgt = byTarget.get(tKey);
      for (const group of [byCohort.get(day), byTag.get(tag), tgt]) {
        group.total++;
        if (isChecked) {
          group.checked++;
          group.buckets[bucket] = (group.buckets[bucket] || 0) + 1;
          if (pagedBuckets.has(bucket)) group.pagedOut++;
          else if (!known.has(bucket)) group.unknown++;
        } else if (isDue) {
          group.due++;
        } else {
          group.pending++;
        }
      }
      if (row.review_encid) tgt.encids.add(String(row.review_encid));
      if (isChecked && row.review_encid && (bucket === 'notRecommended' || bucket === 'filtered')) {
        tgt.filteredEncids.add(String(row.review_encid));
      }
      if (isChecked) {
        const checkedAt = Number(row.checked_at) || 0;
        if (day > tgt.lastDay || (day === tgt.lastDay && checkedAt >= Number(tgt.lastAt || 0))) {
          tgt.lastDay = day;
          tgt.lastAt = checkedAt;
          tgt.lastBucket = bucket;
        }
      }
      if (isChecked) checked++;
      else if (isDue) due++;
      else pending++;
      if (isChecked && pagedBuckets.has(bucket)) pagedOut++;
      else if (isChecked && !known.has(bucket)) unknown++;
      if (!isChecked && isDue && Number(row.due_at) < at - 24 * 3600e3) overdue++;

      const key = String(row.review_encid || `${row.item_id}:${day}`);
      if (!reviews.has(key)) {
        reviews.set(key, {
          encid: row.review_encid || null,
          itemId: row.item_id || null,
          alias: row.business_alias || null,
          configTag: tag,
          cohorts: [],
          latestBucket: null,
          latestCohort: null,
        });
      }
      const review = reviews.get(key);
      review.cohorts.push({
        cohortDay: day,
        state: isChecked ? bucket : (isDue ? 'due' : 'pending'),
        bucket,
        dueAt: Number(row.due_at) || null,
        checkedAt: Number(row.checked_at) || null,
      });
      if (isChecked && (review.latestCohort == null || day > review.latestCohort)) {
        review.latestCohort = day;
        review.latestBucket = bucket;
      }
    }

    const pct = (group) => {
      const resolved = Object.entries(group.buckets)
        .filter(([b]) => known.has(b))
        .reduce((sum, [, n]) => sum + Number(n), 0);
      const survived = Number(group.buckets.recommended || 0);
      return resolved ? Math.round((survived / resolved) * 1000) / 10 : null;
    };
    const cohorts = [...byCohort.values()].sort((a, b) => a.cohortDay - b.cohortDay);
    const tags = [...byTag.values()].sort((a, b) => b.total - a.total);
    // coveragePct: how much of the work whose due date has already arrived was
    // actually performed. checked/(checked+due) can never exceed 100 and needs
    // no special case for "nothing due yet" (100% = nothing outstanding).
    const coverage = (group) => {
      const inScope = Number(group.checked || 0) + Number(group.due || 0);
      return inScope ? Math.round((Number(group.checked || 0) / inScope) * 1000) / 10 : 100;
    };
    for (const group of cohorts.concat(tags)) {
      group.survivalPct = pct(group);
      group.coveragePct = coverage(group);
    }

    const list = [...reviews.values()].map(r => {
      const knownCohorts = r.cohorts.filter(c => c.checkedAt);
      const latest = knownCohorts.sort((a, b) => b.cohortDay - a.cohortDay)[0] || null;
      const status = latest ? latest.bucket : (r.cohorts.some(c => c.state === 'due') ? 'due' : 'pending');
      return {
        encid: r.encid,
        itemId: r.itemId,
        alias: r.alias,
        configTag: r.configTag,
        status,
        latestCohort: latest ? latest.cohortDay : null,
        cohorts: r.cohorts.sort((a, b) => a.cohortDay - b.cohortDay),
      };
    }).sort((a, b) => {
      const atA = Math.max(...a.cohorts.map(c => c.checkedAt || c.dueAt || 0));
      const atB = Math.max(...b.cohorts.map(c => c.checkedAt || c.dueAt || 0));
      return atB - atA;
    });

    const resolvedReviews = list.filter(r => known.has(String(r.status)));
    const survivedReviews = resolvedReviews.filter(r => r.status === 'recommended').length;
    const overallSurvivalPct = resolvedReviews.length
      ? Math.round((survivedReviews / resolvedReviews.length) * 1000) / 10
      : null;
    // T+30 attribution: join each checked cohort back to its permanent history
    // row by encid. Unknown dimensions are their own bucket, never dropped.
    const historyByEncid = new Map();
    try {
      for (const h of this.db.prepare('SELECT encid,style,account_tier,geo_rank,auth_mode FROM review_history WHERE encid IS NOT NULL').all()) {
        historyByEncid.set(String(h.encid), h);
      }
    } catch (e) { /* pre-v12 */ }
    const dims = { authMode: new Map(), geoRank: new Map(), accountTier: new Map(), style: new Map() };
    const addDim = (name, key, bucket) => {
      const k = key == null || key === '' ? 'unknown' : String(key);
      const group = dims[name];
      if (!group.has(k)) group.set(k, { key: k, checked: 0, recommended: 0, resolved: 0 });
      const g = group.get(k);
      g.checked++;
      if (known.has(bucket)) {
        g.resolved++;
        if (bucket === 'recommended') g.recommended++;
      }
    };
    for (const row of rows) {
      if (row.checked_at == null) continue;
      const bucket = String(row.bucket || 'unknown');
      const h = historyByEncid.get(String(row.review_encid)) || {};
      addDim('authMode', h.auth_mode, bucket);
      addDim('geoRank', h.geo_rank, bucket);
      addDim('accountTier', h.account_tier, bucket);
      addDim('style', h.style, bucket);
    }
    const byDimension = {};
    for (const [name, group] of Object.entries(dims)) {
      byDimension[name] = [...group.values()]
        .map(g => ({
          key: g.key, checked: g.checked, recommended: g.recommended,
          survivalPct: g.resolved ? Math.round((g.recommended / g.resolved) * 1000) / 10 : null,
        }))
        .sort((a, b) => String(a.key).localeCompare(String(b.key)));
    }
    // Per-target attribution: the spike guard counts DISTINCT encids, so the
    // report must expose the same distinct counts an operator would audit.
    const targets = [...byTarget.values()].map(t => ({
      alias: t.alias,
      total: t.total,
      checked: t.checked,
      pending: t.pending,
      due: t.due,
      unknown: t.unknown,
      pagedOut: t.pagedOut,
      distinctEncids: t.encids.size,
      distinctFiltered: t.filteredEncids.size,
      lastBucket: t.lastBucket,
      survivalPct: pct(t),
      coveragePct: coverage(t),
    })).sort((a, b) => (b.distinctFiltered - a.distinctFiltered) || String(a.alias).localeCompare(String(b.alias)));
    const alerts = [];
    if (due > 0) alerts.push(`due_checks:${due}`);
    if (unknown > 0) alerts.push(`unknown_buckets:${unknown}`);
    if (pagedOut > 0) alerts.push(`paged_out:${pagedOut}`);
    if (overdue > 0) alerts.push(`overdue_checks:${overdue}`);
    if (checked > 0 && overallSurvivalPct == null) alerts.push('no_resolved_buckets');
    return {
      at: new Date(at).toISOString(),
      total: rows.length,
      checked,
      pending,
      due,
      unknown,
      pagedOut,
      overdue,
      coveragePct: coverage({ checked, due }),
      overallSurvivalPct,
      resolvedReviews: resolvedReviews.length,
      byCohort: cohorts,
      byConfigTag: tags,
      byDimension,
      byTarget: targets,
      reviews: list.slice(0, limit),
      alerts,
    };
  }

  setPaused(on, reason) {
    this.kvSet('PAUSED', on ? '1' : '0');
    if (on) this.kvSet('PAUSED_REASON', String(reason || 'operator pause').slice(0, 200));
    return this.isPaused();
  }

  isPaused() {
    return this.kvGet('PAUSED') === '1';
  }

  queueCounts() {
    const s = this.stats();
    return { ...s.byState, readyPending: s.ready.pending, running: s.running };
  }
}

module.exports = { Bridge, TRANSITIONS, ALL_STATES, PENDING_STATES, idOf, idemOf, LEGACY_STATE_MAP };
