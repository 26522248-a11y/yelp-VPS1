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


test('identity import --auto-pin assigns the least-used same-state exit and respects --repin', () => {
  const dir = tmpDir('auto-pin');
  const proxies = path.join(dir, 'proxies.txt');
  fs.writeFileSync(proxies, [
    '10.0.0.1:8080:user-country-us-state-virginia-asn-1-session-aaa:p',
    '10.0.0.2:8080:user-country-us-state-virginia-asn-2-session-bbb:p',
  ].join('\n') + '\n');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'used@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '10.0.0.1:8080|http|' + require('../src/core/util').sha1('user-country-us-state-virginia-asn-1-session-aaa') });
    b.upsertAccount({ email: 'new@example.com', pass: 'p', state: 'valid', city: '', tz: '', stickyProxyId: null });
  } finally { b.close(); }
  const csv = path.join(dir, 'accounts.csv');
  fs.writeFileSync(csv, 'email,city,proxy,ageDays,reviews,hiddenRate,social\nnew@example.com,Norfolk,,300,6,0.05,2\n');
  const res = runCli(['identity', '--action', 'import', '--email', csv, '--auto-pin', '--data', dir, '--proxies', proxies, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.autoPinned, 1);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = check.getAccount('new@example.com');
    assert.equal(row.city, 'Norfolk');
    assert.equal(row.tz, 'America/New_York');
    assert.ok(String(row.sticky_proxy_id).startsWith('10.0.0.2:8080'), `picked ${row.sticky_proxy_id}`);
    assert.equal(check.getAccount('used@example.com').sticky_proxy_id.startsWith('10.0.0.1:8080'), true);
  } finally { check.close(); }
});


// ---------- Seed / policy ----------


test('seed accepts a biz-only target and flags missing hours', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('seed-biz-only');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'h@example.com', pass: 'x', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '1.2.3.4:1', reviewCount: 10 });
    bridge.upsertTarget({ alias: 'biz-h', biz: 'BIZ-H', name: 'H', city: 'Norfolk', reviewCount: 10 });
    const plan = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-h', TEXT)], limit: 1 });
    assert.equal(plan.items, 1);
    const payload = JSON.parse(bridge.db.prepare('SELECT payload_json FROM items').get().payload_json);
    assert.ok(payload.softWarnings.includes('missing_hours'));
  } finally { bridge.close(); }
});


test('seed and execute read one cooldown policy (no 24h/5min drift)', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-parity');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'p@example.com', pass: 'x', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: '127.0.0.1:9000', lastReviewAt: Date.now() - 10 * 3600e3 });
    bridge.upsertTarget({ alias: 'biz-p', biz: 'BIZ', name: 'P', city: 'San Francisco', hoursJson: HOURS, reviewCount: 80 });
    bridge.db.prepare('UPDATE targets SET last_action_at=? WHERE alias=?').run(Date.now() - 8 * 3600e3, 'biz-p');
    assert.ok(policy.accountCooldownWait({ cfg, account: bridge.getAccount('p@example.com') }) > 0);
    assert.ok(policy.targetCooldownWait({ cfg, target: bridge.getTarget('biz-p'), alias: 'biz-p' }) > 0);
    const seeded = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-p', TEXT)], limit: 1 });
    assert.equal(seeded.items, 0);
    assert.ok(seeded.skipped.cooldown >= 1 || seeded.skipped.targetCooldown >= 1);
    const v = policy.preflight({ cfg, account: bridge.getAccount('p@example.com'), target: bridge.getTarget('biz-p'), alias: 'biz-p', text: 'short', nowMs: Date.now(), bridge });
    assert.equal(v.ok, false);
    assert.ok(v.blockers.some(b => b.code === 'NO_TEXT'));
  } finally { bridge.close(); }
});


test('seed strict metro: only same-metro accounts are paired; cross-metro legacy is opt-out', () => {
  const dir = tmpDir('seed-pair');
  for (let i = 1; i <= 4; i++) pinAccount(dir, `user${i}@example.com`);
  for (let i = 1; i <= 3; i++) pinTarget(dir, `biz-${i}`);
  pinTarget(dir, 'biz-ny', { city: 'New York', tz: 'America/New_York', reviewCount: 20 });
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, Array.from({ length: 4 }, (_, i) => `user${i + 1}@example.com:pass${i + 1}`).join('\n') + '\n');
  fs.writeFileSync(targets, [1, 2, 3].map(i => `biz-${i}|1|5|${TEXT} ${i}`).join('\n') + `\nbiz-ny|1|5|${TEXT} NY\n`);
  const cfgText = fs.readFileSync(path.join(__dirname, '..', '..', 'config.yaml'), 'utf8')
    .replace(/^(\s*)allowCrossMetro:\s*true/m, '$1allowCrossMetro: false')
    .replace(/^(\s*)requireSameMetro:\s*false/m, '$1requireSameMetro: true')
    .replace(/^(\s*)allowCrossMetroOnSmall:\s*true/m, '$1allowCrossMetroOnSmall: false');
  const cfgFile = path.join(dir, 'config-strict.yaml');
  fs.writeFileSync(cfgFile, cfgText);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--all', '--config', cfgFile, '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 3, 'strict same-metro: biz-ny gets no San Francisco account');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const rows = b.db.prepare("SELECT target, account, payload_json FROM items WHERE state='PENDING'").all();
    assert.equal(rows.filter(r => r.target === 'biz-ny').length, 0);
    const p = JSON.parse(rows.find(r => r.target === 'biz-1').payload_json);
    assert.equal(p.city, 'San Francisco');
    assert.equal(p.tz, 'America/Los_Angeles');
    assert.equal(b.getAccount(rows[0].account).sticky_proxy_id, '127.0.0.1:9000');
  } finally { b.close(); }
});


test('normal seed never unlocks needs_email/link_attempts/strikes/hidden_rate', () => {
  const dir = tmpDir('seed-lock');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'locked@example.com', pass: 'p', state: 'needs_email', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', linkAttempts: 2, hiddenRate: 0.25, strikes: 2 });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  fs.writeFileSync(accounts, 'locked@example.com:p\n');
  const run = runCli(['seed', '--accounts', accounts, '--accounts-only', '--no-legacy', '--limit', '1', '--data', dir, '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('locked@example.com');
    assert.equal(acc.state, 'needs_email');
    assert.equal(acc.link_attempts, 2);
    assert.equal(acc.strikes, 2);
    assert.equal(acc.hidden_rate, 0.25);
  } finally { check.close(); }
});


test('plain retry-dead keeps needs_email/mutated; explicit flags unlock', () => {
  const dir = tmpDir('unlock');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  let id = null;
  try {
    b.upsertAccount({ email: 'unlock@example.com', pass: 'p', state: 'needs_email', linkAttempts: 2, city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000' });
    b.upsertTarget({ alias: 'biz-u', biz: 'BIZ-U', name: 'U', city: 'Norfolk', hoursJson: HOURS, reviewCount: 1 });
    b.seedItems([{ account: 'unlock@example.com', target: 'biz-u', payload: { alias: 'biz-u', rating: 5, text: TEXT } }]);
    id = b.db.prepare('SELECT id FROM items').get().id;
    b.claim({ id });
    b.dead(id, { code: 'NEEDS_EMAIL', message: 'magic link cap' });
  } finally { b.close(); }
  // A plain retry must not silently lift the account block.
  const plain = runCli(['retry-dead', '--id', id, '--data', dir, '--json']);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  let check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('unlock@example.com');
    assert.equal(acc.state, 'needs_email', 'needs_email survives a plain retry-dead');
    assert.equal(acc.link_attempts, 2, 'magic-link budget survives a plain retry-dead');
    assert.equal(check.get(id).state, 'PENDING');
  } finally { check.close(); }

  // The operator opts in explicitly.
  const unlocked = runCli(['retry-dead', '--id', id, '--unlock-email', '--force-unmutate', '--data', dir, '--json']);
  assert.equal(unlocked.status, 0, unlocked.stdout + unlocked.stderr);
  check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('unlock@example.com');
    assert.equal(acc.state, 'new');
    assert.equal(acc.link_attempts, 0);
    assert.equal(check.get(id).mutated, 0);
  } finally { check.close(); }
});


test('account ranking prefers real history and cooldowns are 18-36h with jitter', () => {
  const { jitterHours, accountGapHours, targetGapHours } = require('../src/state/seed');
  const cfg = { accountCooldownMinH: 18, accountCooldownMaxH: 36 };
  for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
    const h = accountGapHours(cfg, email);
    assert.ok(h >= 18 && h <= 36);
  }
  assert.equal(jitterHours([24, 48], 'same'), jitterHours([24, 48], 'same'));
  assert.notEqual(jitterHours([24, 48], 'a'), jitterHours([24, 48], 'b'));
  const seedCfg = { targetSmallMax: 30, targetMediumMax: 150, targetSmallH: [24, 48], targetMediumH: [12, 24], targetLargeH: [6, 12], targetDefaultH: [24, 48] };
  assert.ok(targetGapHours(seedCfg, 12, 't1') >= 24 && targetGapHours(seedCfg, 12, 't1') <= 48);
  assert.ok(targetGapHours(seedCfg, 80, 't2') >= 12 && targetGapHours(seedCfg, 80, 't2') <= 24);
  assert.ok(targetGapHours(seedCfg, 400, 't3') >= 6 && targetGapHours(seedCfg, 400, 't3') <= 12);
});


test('policy thresholds: weekly cap and tiered target gap', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-thresholds');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'w@example.com', pass: 'x', state: 'valid' });
    for (let i = 0; i < 3; i++) bridge.seedItems([{ account: 'w@example.com', target: `biz-w${i}`, payload: { text: TEXT } }]);
    for (const r of bridge.db.prepare('SELECT id FROM items').all()) bridge.db.prepare("UPDATE items SET state='DONE', updated_at=? WHERE id=?").run(Date.now() - 3600e3, r.id);
    assert.ok(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 3 }) > 6 * 86400e3);
    assert.equal(policy.accountWeeklyWait({ bridge, email: 'w@example.com', cap: 4 }), 0);
    const seedCfg = cfg.seed;
    assert.ok(policy.targetGapHours(seedCfg, 12, 't') >= 48 && policy.targetGapHours(seedCfg, 12, 't') <= 96);
    assert.ok(policy.targetGapHours(seedCfg, 80, 't') >= 12 && policy.targetGapHours(seedCfg, 80, 't') <= 24);
    assert.ok(policy.targetGapHours(seedCfg, 400, 't') >= 6 && policy.targetGapHours(seedCfg, 400, 't') <= 12);
  } finally { bridge.close(); }
});


test('policy.checkGraph blocks small-page overlap, 72h lockstep and near-biclique, skips large pages', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('policy-graph');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const add = (account, alias, state, at = Date.now()) => {
    bridge.seedItems([{ account, target: alias, payload: { text: TEXT } }]);
    bridge.db.prepare('UPDATE items SET state=?, updated_at=? WHERE account=? AND target=?').run(state, at, account, alias);
  };
  try {
    bridge.upsertTarget({ alias: 'shared-1', biz: 'B1', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'shared-2', biz: 'B2', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'small-target', biz: 'B3', reviewCount: 20 });
    bridge.upsertTarget({ alias: 'big-target', biz: 'B4', reviewCount: 120 });
    add('a@x.com', 'shared-1', 'DONE');
    add('a@x.com', 'shared-2', 'DONE');
    add('b@x.com', 'shared-1', 'DONE');
    add('b@x.com', 'shared-2', 'DONE');
    add('b@x.com', 'small-target', 'DONE');
    const overlap = policy.checkGraph(bridge.db, 'a@x.com', 'small-target');
    assert.equal(overlap.wouldBlock, true, JSON.stringify(overlap));
    assert.ok(overlap.blockers.some(x => x.startsWith('overlap:')));
    assert.equal(policy.checkGraph(bridge.db, 'a@x.com', 'big-target').skipped, 'large_target');

    // Lockstep: a and b both posted shared-1 inside 72h, b posted lockstep-target.
    bridge.upsertTarget({ alias: 'lockstep-target', biz: 'B5', reviewCount: 60 });
    add('b@x.com', 'lockstep-target', 'DONE');
    add('a@x.com', 'shared-1', 'DONE', Date.now() - 48 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='shared-1'").run(Date.now() - 47 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='lockstep-target'").run(Date.now() - 3600e3);
    const lock48 = policy.checkGraph(bridge.db, 'a@x.com', 'lockstep-target');
    assert.ok(lock48.blockers.includes('lockstep:72h'), JSON.stringify(lock48));
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='b@x.com' AND target='shared-1'").run(Date.now() - 96 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE target='shared-2'").run(Date.now() - 96 * 3600e3);
    bridge.db.prepare("UPDATE items SET updated_at=? WHERE account='a@x.com' AND target='shared-1'").run(Date.now() - 96 * 3600e3);
    const lock96 = policy.checkGraph(bridge.db, 'a@x.com', 'lockstep-target');
    assert.ok(!lock96.blockers.includes('lockstep:72h'), '96h outside the 72h window');

    // Near-biclique: three INDEPENDENT accounts on one target have no shared
    // small page, so density is 0 and the pair is allowed.
    bridge.upsertTarget({ alias: 'dense-target', biz: 'B6', reviewCount: 60 });
    add('c1@x.com', 'dense-target', 'DONE');
    add('c2@x.com', 'dense-target', 'DONE');
    add('c3@x.com', 'dense-target', 'DONE');
    const dense = policy.checkGraph(bridge.db, 'new@x.com', 'dense-target');
    assert.ok(!dense.blockers.some(x => x.startsWith('density:')), JSON.stringify(dense));
    assert.equal(dense.density, 0);

    // ...but three accounts that also share small pages are a real biclique.
    for (const acc of ['c1@x.com', 'c2@x.com', 'c3@x.com']) {
      add(acc, 'shared-1', 'DONE');
      add(acc, 'shared-2', 'DONE');
    }
    const biclique = policy.checkGraph(bridge.db, 'new@x.com', 'dense-target');
    assert.ok(biclique.blockers.some(x => x.startsWith('density:')), JSON.stringify(biclique));
    assert.ok(biclique.density > 0.5);
  } finally { bridge.close(); }
});

// ---------- Chrome / adapters (preserved behaviour) ----------


test('identity pin writes exactly the accounts row used by seed and execute', () => {
  const dir = tmpDir('pin-geo');
  const res = runCli(['identity', '--action', 'pin', '--email', 'pin@example.com', '--city', 'Seattle', '--proxy', '10.0.0.5:8080', '--age', '200', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.account.city, 'Seattle');
  assert.equal(res.json.data.account.tz, 'America/Los_Angeles');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const row = b.getAccount('pin@example.com');
    assert.equal(row.city, 'Seattle');
    assert.equal(row.tz, 'America/Los_Angeles');
    assert.equal(row.sticky_proxy_id, '10.0.0.5:8080');
    assert.ok(row.profile_dir.includes('profiles'));
  } finally { b.close(); }
});


test('a metro change is refused as geo-jumping before any browser opens', () => {
  const dir = tmpDir('geo-jump');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'geo@example.com', pass: 'p', state: 'valid', city: 'Chicago', tz: 'America/Chicago', stickyProxyId: '127.0.0.1:9001', metro: 'New York' });
    const engine = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: null, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true });
    assert.throws(() => engine._loadAccount({ account: 'geo@example.com' }), e => e.code === 'ACCOUNT_GEO_UNPINNED');
  } finally { bridge.close(); }
});


test('observer refuses the posting pool path and a missing observer pool', () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('observer-pool-guards');
  const pool = path.join(dir, 'posting.txt');
  fs.writeFileSync(pool, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    assert.throws(() => new Observer({ cfg: { proxiesFile: pool, observer: { proxyPoolPath: pool }, recon: {}, timeouts: {} }, bridge }), /must differ/);
    const o = new Observer({ cfg: { proxiesFile: pool, observer: { proxyPoolPath: path.join(dir, 'missing.txt') }, recon: {}, timeouts: {} }, bridge, adapter: { close() {} } });
    assert.throws(() => o.init(), /not found/);
  } finally { bridge.close(); }
});


test('a target with biz+city but no hours is not re-enriched', async () => {
  const { Observer } = require('../src/engines/observer');
  const dir = tmpDir('enrich-skip-hours');
  const cfg = loadConfig({ dataDir: dir });
  cfg.observer.proxyPoolPath = path.join(dir, 'observers.txt');
  fs.writeFileSync(cfg.observer.proxyPoolPath, '127.0.0.1:9000\n');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const noop = { debug() {}, info() {}, warn() {}, error() {} };
  try {
    bridge.upsertTarget({ alias: 'biz-hours', biz: 'BIZ', name: 'B', city: 'Norfolk', hoursJson: null });
    const obs = new Observer({ cfg, bridge, log: noop, adapter: {}, proxies: { all: () => [], pick: () => null } });
    let calls = 0;
    obs.enrichTarget = async alias => { calls++; return { alias }; };
    assert.deepEqual(await obs.enrichPending(10), []);
    assert.equal(calls, 0);
  } finally { bridge.close(); }
});


test('seed never blanks real account history (P0)', () => {
  const dir = tmpDir('seed-preserve');
  pinAccount(dir, 'keep@example.com', { reviewCount: 7, ageDays: 400, hiddenRate: 0.12 });
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.db.prepare('UPDATE accounts SET last_review_at=?, last_login_at=?, last_ip=?, session_json=? WHERE email=?')
      .run(1111, 2222, '9.9.9.9', JSON.stringify({ cookies: [{ name: 'zss', value: 'x' }], ua: 'ua' }), 'keep@example.com');
    b.upsertTarget({ alias: 'biz-1', biz: 'BIZ-1', name: 'Biz', city: 'San Francisco', hoursJson: HOURS, reviewCount: 200 });
  } finally { b.close(); }
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'keep@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--limit', '1', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const chk = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = chk.getAccount('keep@example.com');
    assert.equal(acc.review_count, 7);
    assert.equal(acc.last_review_at, 1111);
    assert.equal(acc.last_login_at, 2222);
    assert.equal(acc.last_ip, '9.9.9.9');
    assert.equal(acc.session.cookies[0].name, 'zss');
    assert.equal(acc.age_days, 400);
    assert.equal(acc.hidden_rate, 0.12);
  } finally { chk.close(); }
});

// ---------- P0 regression: observer lifecycle ----------

// ---------- Phu luc P0: identity import keeps hiddenRate for new accounts ----------
test('identity import applies hiddenRate/reviews for a brand-new account (P0)', async () => {
  const { cmdIdentity } = require('../src/cli/planCommands');
  const dir = tmpDir('identity-new');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = loadConfig({ dataDir: dir });
    const csv = path.join(dir, 'ids.csv');
    fs.writeFileSync(csv, 'email,city,proxy,ageDays,reviews,hiddenRate,social\nnew@example.com,San Francisco,127.0.0.1:9000,400,12,0.25,\n');
    const ctx = { cfg, bridge, log: { info() {}, warn() {}, debug() {} }, args: { flags: { action: 'import', email: csv } } };
    const out = await cmdIdentity(ctx);
    assert.equal(out.ok, true);
    const acc = bridge.getAccount('new@example.com');
    assert.equal(acc.hidden_rate, 0.25);
    assert.equal(acc.review_count, 12);
    assert.equal(acc.age_days, 400);
  } finally { bridge.close(); }
});

// ---------- P1 regression: redaction never leaks secret fragments ----------


test('Seeder.autoEnrich batches every missing alias into one enrichMany call (P1)', async () => {
  const { Seeder } = require('../src/state/seed');
  const dir = tmpDir('autoenrich-batch');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let calls = 0;
  let seen = null;
  const observer = {
    enrichMany: async (aliases) => {
      calls++;
      seen = aliases.slice();
      return aliases.map(a => ({ alias: a, complete: true, city: 'Norfolk', source: 'stub' }));
    },
  };
  try {
    const seeder = new Seeder({ cfg, bridge, observer, log: { info() {}, warn() {}, debug() {} } });
    const out = await seeder.autoEnrich({ aliases: ['biz-a', 'biz-b', 'biz-c'] });
    assert.equal(calls, 1);
    assert.deepEqual(seen.sort(), ['biz-a', 'biz-b', 'biz-c']);
    assert.equal(out.checked, 3);
    assert.equal(out.enriched, 3);
  } finally { bridge.close(); }
});

// ---------- v12 Commit 2: target velocity, fragile geo, morning jitter ----------

test('targetWeeklyWait caps the 3rd created review on a small target for a rolling week', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('target-weekly');
  const cfg = loadConfig({ dataDir: dir });
  cfg.seed.targetWeeklyCapSmall = 2;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const nowMs = Date.now();
  try {
    bridge.upsertTarget({ alias: 'biz-small', biz: 'BS', city: 'Norfolk', reviewCount: 12 });
    const target = bridge.getTarget('biz-small');
    bridge.recordReview({ account: 'a@x.com', target: 'biz-small', encid: 'E1', verdict: 'created', postedAt: nowMs - 2 * 3600e3, text: TEXT });
    assert.equal(policy.targetWeeklyWait({ cfg, bridge, target, alias: 'biz-small', nowMs }), 0);
    bridge.recordReview({ account: 'b@x.com', target: 'biz-small', encid: 'E2', verdict: 'created', postedAt: nowMs - 3600e3, text: TEXT });
    const wait = policy.targetWeeklyWait({ cfg, bridge, target, alias: 'biz-small', nowMs });
    assert.ok(wait > 6 * 86400e3, `wait=${wait}`);
    assert.ok(policy.targetCooldownWait({ cfg, bridge, target, alias: 'biz-small', nowMs }) >= wait);
  } finally { bridge.close(); }
});

test('a fragile target rejects cross-metro accounts unless allowCrossMetroOnSmall is true', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('fragile-geo');
  const cfg = loadConfig({ dataDir: dir });
  cfg.seed.requireSameMetro = true;
  cfg.seed.allowCrossMetro = false;
  cfg.seed.allowCrossMetroOnSmall = false;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'tx@example.com', pass: 'p', state: 'valid', city: 'Houston', tz: 'America/Chicago', stickyProxyId: '127.0.0.1:9000', reviewCount: 8, ageDays: 200 });
    bridge.upsertTarget({ alias: 'biz-thin', biz: 'BT', city: 'Beaverton', reviewCount: 12 });
    const seeder = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } });
    const thin = seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-thin', TEXT)], limit: 1 });
    assert.equal(thin.items, 0, 'thin page must not accept an out-of-metro account');
    assert.ok(thin.skipped.targetTooSmall >= 1);

    bridge.upsertTarget({ alias: 'biz-ok', biz: 'BO', city: 'Beaverton', reviewCount: 25 });
    const strictOk = seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-ok', TEXT + ' bigger page')], limit: 1 });
    assert.equal(strictOk.items, 0, 'strict metro rejects cross-metro account even on a bigger page');

    const opted = loadConfig({ dataDir: dir });
    opted.seed.requireSameMetro = false;
    opted.seed.allowCrossMetro = true;
    opted.seed.allowCrossMetroOnSmall = true;
    const seeder2 = new Seeder({ cfg: opted, bridge, log: { info() {}, warn() {}, debug() {} } });
    const ok = seeder2.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-ok', TEXT + ' bigger page 2')], limit: 1 });
    assert.equal(ok.items, 1, 'legacy opt-out allows cross-metro again');
    bridge.upsertTarget({ alias: 'biz-thin-2', biz: 'BT2', city: 'Beaverton', reviewCount: 10 });
    const allowed = seeder2.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('biz-thin-2', TEXT + ' opt in')], limit: 1, allowSmallTarget: true });
    assert.equal(allowed.items, 1, 'explicit opt-in allows the fragile pairing');
  } finally { bridge.close(); }
});

test('cross-metro budget survives archived items via review_history', () => {
  const { Seeder } = require('../src/state/seed');
  const dir = tmpDir('cross-history');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'hist@example.com', pass: 'p', state: 'valid', city: 'Houston', tz: 'America/Chicago', stickyProxyId: '127.0.0.1:9000' });
    bridge.upsertTarget({ alias: 'biz-away', biz: 'BA', city: 'Beaverton', reviewCount: 30 });
    bridge.recordReview({ account: 'hist@example.com', target: 'biz-away', encid: 'E9', verdict: 'created', postedAt: Date.now(), text: TEXT });
    const seeder = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } });
    assert.equal(seeder._crossMetroDone('hist@example.com'), 1, 'history row must count after items are gone');
  } finally { bridge.close(); }
});

test('accountWeeklyWait counts created posts only, never already verdicts', () => {
  const policy = require('../src/core/policy');
  const dir = tmpDir('weekly-created');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const nowMs = Date.now();
  try {
    bridge.upsertAccount({ email: 'wk@example.com', pass: 'p', state: 'valid' });
    const rows = [
      { target: 'biz-1', verdict: 'created' },
      { target: 'biz-2', verdict: 'created' },
      { target: 'biz-3', verdict: 'already' },
    ];
    for (const r of rows) {
      bridge.seedItems([{ account: 'wk@example.com', target: r.target, payload: { text: TEXT } }]);
      bridge.db.prepare("UPDATE items SET state='DONE', result_json=?, updated_at=? WHERE account=? AND target=?")
        .run(JSON.stringify({ verdict: r.verdict }), nowMs - 3600e3, 'wk@example.com', r.target);
    }
    assert.equal(policy.accountWeeklyWait({ bridge, email: 'wk@example.com', nowMs, cap: 3 }), 0);
    bridge.db.prepare("UPDATE items SET result_json='{\"verdict\":\"created\"}' WHERE target='biz-3'").run();
    assert.ok(policy.accountWeeklyWait({ bridge, email: 'wk@example.com', nowMs, cap: 3 }) > 6 * 86400e3);
  } finally { bridge.close(); }
});

test('morning jitter spreads midnight seed runs inside 08:30-09:45 and never crosses the window', () => {
  const policy = require('../src/core/policy');
  const saved = process.env.AGENT_IGNORE_ACTIVE_HOURS;
  delete process.env.AGENT_IGNORE_ACTIVE_HOURS; // this test owns the clock
  try {
    const cfg = { policy: { activeHours: { enabled: true, start: 8.5, end: 22 } } };
    const nowMs = Date.UTC(2026, 0, 5, 2, 0, 0); // Monday 02:00 UTC
    const base = policy.activeHoursWait({ cfg, tz: 'UTC', nowMs });
    const a = policy.activeHoursWait({ cfg, tz: 'UTC', nowMs, seed: 'a@x.com:biz-1' });
    const b = policy.activeHoursWait({ cfg, tz: 'UTC', nowMs, seed: 'b@x.com:biz-2' });
    assert.equal(base, Math.round(6.5 * 3600e3));
    assert.ok(a >= base && a <= base + 75 * 60e3, `a=${a}`);
    assert.ok(b >= base && b <= base + 75 * 60e3, `b=${b}`);
    assert.notEqual(a, b);
  } finally {
    if (saved === undefined) delete process.env.AGENT_IGNORE_ACTIVE_HOURS; else process.env.AGENT_IGNORE_ACTIVE_HOURS = saved;
  }
});


test('quarantined is sticky through seed, blocked at preflight/execute, and only unquarantine clears it', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const policy = require('../src/core/policy');
  const dir = tmpDir('quarantine-lock');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'q@example.com', pass: 'p', state: 'quarantined', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', quarantinedAt: Date.now() });
    bridge.upsertTarget({ alias: 'biz-q', biz: 'BIZQ', name: 'Q', city: 'Norfolk', hoursJson: HOURS, reviewCount: 10 });
    const counts = bridge.accountCounts();
    assert.equal(counts.quarantined, 1);
    assert.equal(counts.valid, 0);

    const accounts = path.join(dir, 'accounts.txt');
    fs.writeFileSync(accounts, 'q@example.com:p\n');
    new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } }).plan({
      accountsFile: accounts, fromLegacy: false, onlyTargets: true,
      inlineTargets: [inlineTarget('biz-q', TEXT)], limit: 1,
    });
    assert.equal(bridge.getAccount('q@example.com').state, 'quarantined', 'seed must never launder quarantined -> valid');

    const pf = policy.preflight({ cfg, account: bridge.getAccount('q@example.com'), target: bridge.getTarget('biz-q'), alias: 'biz-q', text: TEXT, bridge });
    assert.ok(pf.blockers.some(b => b.code === 'ACCOUNT_BLOCKED'));
    const engine = new ExecuteEngine({ cfg, bridge, adapter: { close() {} }, proxies: null, forensics: null, log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true });
    assert.throws(() => engine._loadAccount({ account: 'q@example.com' }), e => e.code === 'ACCOUNT_BANNED' && /quarantined/i.test(e.message));
  } finally { bridge.close(); }

  const res = runCli(['identity', '--action', 'unquarantine', '--email', 'q@example.com', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const check = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const acc = check.getAccount('q@example.com');
    assert.equal(acc.state, 'valid');
    assert.equal(acc.quarantined_at, null);
  } finally { check.close(); }
});

test('clean --auto skips recovery and cache pruning while another worker holds the lock', () => {
  const dir = tmpDir('clean-live-lock');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'c@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000' });
    b.seedItems([{ account: 'c@example.com', target: 'biz-c', payload: { alias: 'biz-c', rating: 5, text: TEXT } }]);
    const id = b.db.prepare('SELECT id FROM items').get().id;
    b.claim({ id });
    b.db.prepare("UPDATE items SET state='RUNNING' WHERE id=?").run(id);
  } finally { b.close(); }
  const cfg = loadConfig({ dataDir: dir });
  const lock = new RunLock(cfg.lockFile, { cmd: 'daemon', owner: 'pid:test', ttlMs: 60000 }).acquire();
  try {
    const res = runCli(['clean', '--auto', '--data', dir, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(res.json.summary.skippedActiveWorker, 'yes');
    const check = new Bridge(path.join(dir, 'bridge.db'), {});
    try {
      const row = check.db.prepare("SELECT state FROM items WHERE target='biz-c'").get();
      assert.equal(row.state, 'RUNNING', 'a live worker\'s row must not be recovered mid-flight');
    } finally { check.close(); }
  } finally { lock.release(); }
});

test('acquireFileLock closes its descriptor so release can unlink on Windows', async () => {
  const { acquireFileLock } = require('../src/ops/chrome');
  const dir = tmpDir('launch-lock');
  const file = path.join(dir, 'chrome-launch.json.lock');
  const release = await acquireFileLock(file, 60000);
  assert.equal(fs.existsSync(file), true);
  release();
  assert.equal(fs.existsSync(file), false, 'lock file must be deletable after release');
});

test('isAgentChrome recognises a persistent profiles/<sha1> orphan with CDP + relay flags', () => {
  const profiles = path.join('C:', 'data', 'profiles');
  const udd = path.join(profiles, 'a'.repeat(40));
  const cmd = `chrome.exe --user-data-dir=${udd} --proxy-server=http://127.0.0.1:5555 --remote-debugging-port=9222`;
  assert.equal(isAgentChrome({ pid: 1, cmd }, { profiles: [profiles] }), true);
  assert.equal(isAgentChrome({ pid: 1, cmd: `chrome.exe --user-data-dir=${udd}` }, { profiles: [profiles] }), false);
});

test('closeBrowser waits for the graceful close promise before reporting closed', async () => {
  const { closeBrowser } = require('../src/ops/hygiene');
  let settled = false;
  const handle = { close: () => new Promise(r => setTimeout(() => { settled = true; r(); }, 30)) };
  const out = await closeBrowser(handle, {});
  assert.equal(settled, true);
  assert.equal(out.closed, true);
  assert.equal(out.killed, false);
});



test('seed refuses un-enriched targets and unpinned accounts', () => {
  const dir = tmpDir('seed-strict');
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'user1@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  const res = runCli(['seed', '--accounts', accounts, '--targets', targets, '--no-legacy', '--no-auto-enrich', '--all', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.data.items, 0);
  assert.ok(res.json.data.skipped.notEnriched >= 1);
  assert.ok(res.json.data.skipped.geoUnpinned >= 1);
});

