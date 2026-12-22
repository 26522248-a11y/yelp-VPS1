'use strict';
// Offline coverage for the fast-precheck stage: v13 ledger migration,
// source parsing/dedupe, verdict sanitization, and cookie ledger handling.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Bridge } = require('../src/state/bridge');
const { parseAccountsFile } = require('../src/state/seed');
const {
  parseSourceAccounts, sanitizeVerdict, ledgerValidCredentials, ledgerRun, makeSession, seedPrecheckCaches,
} = require('../src/precheck/run');
const { tmpDir, runCli } = require('./helpers');

test('schema v14 migration creates precheck ledger/session tables with one pre-migration backup', () => {
  const dir = tmpDir('precheck-migrate');
  const file = path.join(dir, 'bridge.db');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE accounts (email TEXT PRIMARY KEY, pass TEXT, state TEXT, class TEXT, session_json TEXT,
      cookie_at INTEGER, last_login_at INTEGER, last_ip TEXT, review_count INTEGER NOT NULL DEFAULT 0,
      last_review_at INTEGER, last_action_at INTEGER, city TEXT, tz TEXT, locale TEXT, sticky_proxy_id TEXT,
      profile_dir TEXT, age_days INTEGER, hidden_rate REAL, metro TEXT, proxy_session TEXT,
      link_attempts INTEGER NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      profile_json TEXT, home_address TEXT, profile_synced_at INTEGER, persona_json TEXT, quarantined_at INTEGER);
    CREATE TABLE targets (alias TEXT PRIMARY KEY, biz TEXT, name TEXT, city TEXT, tz TEXT, hours_json TEXT,
      review_count INTEGER DEFAULT 0, enriched_at INTEGER, last_action_at INTEGER, updated_at INTEGER NOT NULL, category TEXT);
    CREATE TABLE items (id TEXT PRIMARY KEY, account TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL,
      idem_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      mutated INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER NOT NULL DEFAULT 0, payload_json TEXT,
      result_json TEXT, drift_json TEXT, error_code TEXT, error_msg TEXT, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, UNIQUE(account,target), UNIQUE(idem_key));
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE observer_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL,
      business_alias TEXT NOT NULL, review_encid TEXT NOT NULL, cohort_day INTEGER NOT NULL,
      due_at INTEGER NOT NULL, checked_at INTEGER, bucket TEXT, raw_status TEXT, config_tag TEXT,
      UNIQUE(review_encid, cohort_day));
    CREATE TABLE review_history (account TEXT NOT NULL, target TEXT NOT NULL, biz TEXT, encid TEXT,
      rating INTEGER, text_hash TEXT, verdict TEXT NOT NULL DEFAULT 'created', posted_at INTEGER NOT NULL,
      latest_bucket TEXT, style TEXT, account_tier INTEGER, geo_rank INTEGER, auth_mode TEXT,
      PRIMARY KEY (account, target));
    INSERT INTO accounts(email, pass, state, updated_at) VALUES('keep@example.com','p','new',1);
    PRAGMA user_version=12;
  `);
  raw.close();
  const b = new Bridge(file, {});
  try {
    assert.equal(b.schemaVersion(), 14);
    const tables = b.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
    for (const t of ['precheck_runs', 'precheck_results', 'enrich_queue', 'precheck_sessions']) assert.ok(tables.includes(t), t);
    const cols = b.db.prepare('PRAGMA table_info(precheck_results)').all().map(r => r.name);
    for (const c of ['run_id', 'email', 'verdict', 'cookie_json', 'cookie_saved_at', 'zss_present']) assert.ok(cols.includes(c), c);
    assert.equal(b.getAccount('keep@example.com').pass, 'p');
    const backups = fs.readdirSync(dir).filter(f => /^bridge\.db\.v12-backup-.*\.db$/.test(f));
    assert.equal(backups.length, 1, 'exactly one v12 backup');
    const old = new DatabaseSync(path.join(dir, backups[0]), { readOnly: true });
    try {
      const oldTables = old.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      assert.ok(!oldTables.includes('precheck_results'), 'backup is pre-v13');
    } finally { old.close(); }
  } finally { b.close(); }
});

test('parseSourceAccounts starts at line skipLines+1, dedupes and respects limit', () => {
  const dir = tmpDir('precheck-parse');
  const file = path.join(dir, 'accounts.txt');
  fs.writeFileSync(file, [
    'old1@example.com:oldpass1',
    'old2@example.com:oldpass2',
    '# comment',
    'A@Example.com:pass:with:colons',
    'b@example.com:pb',
    'a@example.com:duplicate',
    'c@example.com:pc',
  ].join('\n'));
  const res = parseSourceAccounts(file, { skipLines: 2, limit: 0 });
  assert.equal(res.rows.length, 3);
  assert.equal(res.dupInFile, 1);
  assert.equal(res.rows[0].email, 'A@Example.com');
  assert.equal(res.rows[0].pass, 'pass:with:colons');
  assert.equal(res.rows[0].line, 4);
  assert.equal(res.rows[1].email, 'b@example.com');
  assert.equal(res.rows[2].email, 'c@example.com');
  assert.deepEqual(parseAccountsFile(file).slice(2).map(x => x.email), ['A@Example.com', 'b@example.com', 'a@example.com', 'c@example.com']);
});

test('sanitizeVerdict maps worker flags to ledger verdicts and never treats link/unable as invalid', () => {
  assert.equal(sanitizeVerdict({ success: true }), 'valid');
  assert.equal(sanitizeVerdict({ validated: true }), 'invalid');
  assert.equal(sanitizeVerdict({ closed: true }), 'closed');
  assert.equal(sanitizeVerdict({ link: true }), 'link_device');
  assert.equal(sanitizeVerdict({ link: true, linkKind: 'delivery' }), 'link_delivery');
  assert.equal(sanitizeVerdict({ verdict: 'link_device' }), 'link_device');
  assert.equal(sanitizeVerdict({ verdict: 'link_delivery' }), 'link_delivery');
  assert.equal(sanitizeVerdict({ unable: true }), 'unable');
  assert.equal(sanitizeVerdict({ verdict: 'link', validated: true }), 'link_device');
  assert.equal(sanitizeVerdict({ verdict: 'valid', success: false }), 'error');
  assert.equal(sanitizeVerdict({}), 'error');
});

test('ledger stores cookies only for valid rows and ledgerValidCredentials parses them', () => {
  const dir = tmpDir('precheck-ledger');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const at = Date.now();
    b.db.prepare('INSERT INTO precheck_runs(run_id,source,started_at,status,config_json,updated_at) VALUES(?,?,?,?,?,?)')
      .run('run-1', 'accounts.txt', at, 'done', JSON.stringify({ workers: 1 }), at);
    const ins = b.db.prepare(`INSERT INTO precheck_results(run_id,email,verdict,code,attempts,latency_ms,zss_present,cookie_json,cookie_saved_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const cookies = [{ name: 'zss', value: 'SECRET_VALUE', domain: '.yelp.com', path: '/', secure: true }];
    ins.run('run-1', 'v@example.com', 'valid', 'OK', 1, 1900, 1, JSON.stringify(cookies), at, at, at);
    ins.run('run-1', 'i@example.com', 'invalid', 'BADPASSWORD', 1, 1900, 0, null, null, at, at);
    ins.run('run-1', 'l@example.com', 'link', 'MAGIC_LINK', 1, 1900, 0, JSON.stringify(cookies), at, at, at);
    const creds = ledgerValidCredentials({ bridge: b }, 'run-1');
    assert.equal(creds.size, 1);
    assert.deepEqual(creds.get('v@example.com').cookies, cookies);
    const info = ledgerRun({ bridge: b }, 'run-1');
    assert.equal(info.rows.length, 3);
    assert.equal(info.status, 'done');
  } finally { b.close(); }
});

test('precheck CLI dry-run selects with skip-lines/dedupe and outputs no secrets', () => {
  const dir = tmpDir('precheck-cli-dry');
  const file = path.join(dir, 'accounts.txt');
  fs.writeFileSync(file, ['skip@example.com:old','one@example.com:secret-one','two@example.com:secret-two','one@example.com:dup'].join('\n'));
  const res = runCli(['precheck', '--accounts', file, '--skip-lines', '1', '--limit', '2', '--no-dedupe', '--dry-run', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.summary.mode, 'precheck');
  assert.equal(res.json.summary.selected, 2);
  assert.ok(!res.stdout.includes('secret-one'));
  assert.ok(!res.stdout.includes('secret-two'));
  assert.ok(!res.stdout.includes('old'));
  assert.deepEqual(res.json.data.rows.map(r => r.email), ['o***@example.com', 't***@example.com']);
  assert.equal(res.json.data.skippedDedupe.internal, 1);
});

test('SocksNode provider rotates sticky session token while GeoNode legacy stays intact', () => {
  const p = {
    type: 'socksnode', host: 'global.socksnode.com', port: 10000,
    username: 'eb458dvg-country-us-session-aaaa1111-lifetime-60', password: 'pw',
  };
  const a = makeSession(p);
  const b = makeSession(p);
  assert.equal(a.host, 'global.socksnode.com');
  assert.equal(a.port, 10000);
  assert.match(a.user, /^eb458dvg-country-us-session-[0-9a-f]{8}-lifetime-60$/);
  assert.notEqual(a.user, b.user);
  assert.equal(a.pass, 'pw');
  assert.match(a.ref, /^socksnode:10000:[0-9a-f]{8}$/);
  const g = makeSession({ username: 'geonode_test', password: 'pw' });
  assert.equal(g.host, 'us.proxy.geonode.io');
  assert.match(g.user, /^geonode_test-country-us-session-[0-9a-f]{8}-lifetime-30$/);
});

test('precheck pool reuses proven-clean sessions and sheet dedupe reads whole column A', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'run.js'), 'utf8');
  assert.match(src, /const cleanPool = \[\];/);
  assert.match(src, /const MAX_SESSION_POSTS = /);
  assert.match(src, /const takeCleanSession = \(needed\) => \{/);
  assert.match(src, /if \(\(s\.usedPosts \|\| 0\) \+ Number\(needed \|\| 0\) > MAX_SESSION_POSTS\) continue;/);
  assert.match(src, /else if \(reuseSession && res\.session\) \{\s*cleanPool\.push\(res\.session\);/);
  assert.match(src, /const pooled = takeCleanSession\(job\.pending\.length \+ \(canary \? 1 : 0\)\);/);
  assert.match(src, /if \(pooled\) \{\s*session = pooled;\s*reusedClean = true;\s*cleanSessionsReused\+\+;/);
  assert.ok(!/A1:H400/.test(src), 'sheet dedupe must not stop at row 400');
  assert.match(src, /!A1:A`/);
});

test('precheck skips recently burned exits, backs off after burns, and allows 20 workers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'run.js'), 'utf8');
  assert.match(src, /function probeExit\(geo, maxTries = 8, burnedSet = null\)/);
  assert.match(src, /if \(burnedSet && burnedSet\.has\(ipHash\)\) \{ rejected\+\+; continue; \}/);
  assert.match(src, /const PROBE_TRIES = 16;/);
  assert.match(src, /SELECT DISTINCT exit_ip_hash FROM precheck_sessions WHERE status='burned' AND exit_ip_hash IS NOT NULL AND updated_at >= \?/);
  assert.match(src, /if \(blockedSummary && res\.session && res\.session\.exit && res\.session\.exit\.ipHash\) burnedExits\.add\(String\(res\.session\.exit\.ipHash\)\);/);
  assert.match(src, /const backoffMs = consecutiveBurns > 0 \? Math\.min\(30000, 2000 \* Math\.pow\(2, Math\.min\(consecutiveBurns - 1, 4\)\)\) : 0;/);
  assert.match(src, /if \(backoffMs > 0\) await sleep\(backoffMs\);/);
  assert.match(src, /Math\.min\(20, Number\(opts\.workers \|\| 2\)\)/);
});

test('precheck worker keeps screen parity without CDP device metrics override', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'worker.js'), 'utf8');
  assert.ok(!/Emulation\.setDeviceMetricsOverride/.test(src.replace(/\/\/[^\n]*/g, '')),
    'CDP device metrics override forces availHeight=screen height and triggers Yelp route noise');
  assert.match(src, /Screen\.prototype,'availHeight'/);
  assert.match(src, /--force-device-scale-factor=1/);
  assert.match(src, /dpr:devicePixelRatio/);
});

test('no runtime source uses the DataDome-flagged page global __fcErr', () => {
  const root = path.join(__dirname, '..', 'src');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
  for (const file of walk(root)) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!src.includes('__fcErr'), `${path.relative(root, file)} uses page-global __fcErr; Yelp/DataDome soft-blocks it, use __hcErr`);
  }
  const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'worker.js'), 'utf8');
  assert.match(worker, /window\.__hcErr/);
  assert.ok(worker.includes("else if(window.__hcErr){ clearInterval(iv); fin(''); }"));
});

test('precheck worker logs redacted route_noise_body and rejects trouble-link exits immediately', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'worker.js'), 'utf8');
  assert.match(src, /event: 'route_noise_body'/);
  assert.match(src, /const isTroubleLink = \/trouble sending a \(login\|magic\) link\/i\.test\(text\);/);
  assert.match(src, /kind: 'trouble_link_delivery'/);
  assert.match(src, /kind: 'magic_route'/);
  assert.match(src, /abandonReason = \(CANARY_FIRST && i === 0\) \? 'canary_trouble_link' : 'trouble_link_delivery';/);
  assert.match(src, /String\(r\.body \|\| ''\)\.replace\(c\.email, '<email>'\)\.slice\(0, 220\)/);
});

test('tools/precheck-diag.js stays wired to classify soft-block and fp mismatch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'precheck-diag.js'), 'utf8');
  assert.match(src, /SOFT_BLOCK_TROUBLE_LINK/);
  assert.match(src, /fpMismatch/);
  assert.match(src, /routeNoiseBodies/);
  assert.match(src, /--line-file/);
  assert.match(src, /precheck-probe-/);
});

test('precheck persistent cache seeding copies a warm worker cache to empty slots', () => {
  const dir = tmpDir('precheck-cache-seed');
  const root = path.join(dir, 'precheck-cache');
  fs.mkdirSync(path.join(root, 'f0', 'Cache', 'Cache_Data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'f0', 'Cache', 'Cache_Data', 'entry.bin'), 'warm');
  const res = seedPrecheckCaches(root, 3);
  assert.equal(res.source, 'f0');
  assert.equal(res.seeded, 2);
  assert.equal(fs.readFileSync(path.join(root, 'f1', 'Cache', 'Cache_Data', 'entry.bin'), 'utf8'), 'warm');
  assert.equal(fs.readFileSync(path.join(root, 'f2', 'Cache', 'Cache_Data', 'entry.bin'), 'utf8'), 'warm');
});

test('precheck uses persistent warm cache and Yelp static blocklist', () => {
  const run = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'run.js'), 'utf8');
  assert.match(run, /_local', 'precheck-cache'/);
  assert.match(run, /CACHE_DIR: cacheDir/);
  assert.match(run, /seedPrecheckCaches\(cacheRoot, workers\)/);
  assert.match(run, /cacheDir: cacheRoot, canaryFirst/);
  const bw = fs.readFileSync(path.join(__dirname, '..', 'src', 'precheck', 'bw-blocklist.js'), 'utf8');
  assert.match(bw, /\*:\/\/\*\.yelpcdn\.com\/assets\/\*/);
  assert.match(bw, /\*:\/\/\*\.yelp\.com\/bunsen\/\*/);
  assert.match(bw, /\*:\/\/appleid\.cdn-apple\.com\/\*/);
  assert.match(bw, /\*:\/\/\*\.w\.hcaptcha\.com\/logo\.png/);
});
