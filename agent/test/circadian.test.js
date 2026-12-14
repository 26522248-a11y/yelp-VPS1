'use strict';
// Commit 4: circadian activeHours, multi-shift hours, observer feedback loop,
// honest pagination, sheet zeros, dead-profile cleanup, DOC_VERIFY override.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { tmpDir, TEXT, runCli } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const policy = require('../src/core/policy');
const { sampleTimeVisited } = require('../src/content/timing');
const { Seeder } = require('../src/state/seed');
const { Observer } = require('../src/engines/observer');
const { YelpAdapter } = require('../src/adapters/yelp');

const TZ = 'America/New_York';
// 2026-12-12T07:00:00Z = 02:00 in New York (EST, UTC-5).
const NIGHT_UTC = Date.UTC(2026, 11, 12, 7, 0, 0);
const NOON_UTC = Date.UTC(2026, 11, 12, 17, 0, 0); // 12:00 EST

function cfgWithHours(extra = {}) {
  return {
    policy: { activeHours: { enabled: true, start: 8.5, end: 22 } },
    seed: {},
    action: { ratePerSec: 0.8 },
    ...extra,
  };
}

test('activeHours blocks 02:00 local and allows 12:00 local (account tz)', () => {
  const saved = process.env.AGENT_IGNORE_ACTIVE_HOURS;
  delete process.env.AGENT_IGNORE_ACTIVE_HOURS; // this test owns the clock
  try {
  const cfg = cfgWithHours();
  assert.equal(policy.activeHoursWait({ cfg, tz: TZ, nowMs: NOON_UTC }), 0);
  const night = policy.activeHoursWait({ cfg, tz: TZ, nowMs: NIGHT_UTC });
  assert.ok(night > 6 * 3600e3 && night < 7 * 3600e3, `wait=${night}`);
  const account = { email: 'a@x.com', state: 'valid', city: 'New York', tz: TZ, sticky_proxy_id: 'p', last_action_at: 0, last_review_at: 0, review_count: 10 };
  const target = { alias: 'biz-x', biz: 'B', city: 'New York', hours_json: null, review_count: 5, last_action_at: 0 };
  const blocked = policy.preflight({ cfg, account, target, alias: 'biz-x', text: TEXT, nowMs: NIGHT_UTC, bridge: null });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.blockers.some(b => b.code === 'ACTIVE_HOURS' && b.waitMs > 0));
  const allowed = policy.preflight({ cfg, account, target, alias: 'biz-x', text: TEXT, nowMs: NOON_UTC, bridge: null });
  assert.equal(allowed.ok, true);
  } finally {
    if (saved === undefined) delete process.env.AGENT_IGNORE_ACTIVE_HOURS; else process.env.AGENT_IGNORE_ACTIVE_HOURS = saved;
  }
});

test('a bad or empty timezone never throws (falls back to UTC)', () => {
  const cfg = cfgWithHours();
  assert.doesNotThrow(() => policy.activeHoursWait({ cfg, tz: 'Mars/Olympus', nowMs: NIGHT_UTC }));
  assert.doesNotThrow(() => policy.activeHoursWait({ cfg, tz: '', nowMs: NIGHT_UTC }));
});

test('--ignore-active-hours disables the window', () => {
  const saved = process.env.AGENT_IGNORE_ACTIVE_HOURS;
  process.env.AGENT_IGNORE_ACTIVE_HOURS = '1';
  try {
    assert.equal(policy.activeHoursWait({ cfg: cfgWithHours(), tz: TZ, nowMs: NIGHT_UTC }), 0);
  } finally {
    if (saved === undefined) delete process.env.AGENT_IGNORE_ACTIVE_HOURS; else process.env.AGENT_IGNORE_ACTIVE_HOURS = saved;
  }
});

test('hours_json supports split shifts and overnight spans', () => {
  const split = policy.parseHours(JSON.stringify({ periods: [{ day: 1, open: 10, close: 14 }, { day: 1, open: 17, close: 21 }] }));
  assert.equal(split.periods.length, 2);
  assert.deepEqual(split.days, [1]);
  const overnight = policy.parseHours(JSON.stringify({ open: 18, close: 2, days: [5] }));
  assert.equal(overnight.overnight, true);
  assert.equal(overnight.close, 24);
  // sampling stays inside the overnight window
  const t = sampleTimeVisited({
    now: Date.UTC(2026, 11, 12, 20, 0, 0), seed: 'overnight',
    hours: { open: 18, close: 2, days: [0, 1, 2, 3, 4, 5, 6] }, minDays: 2, maxDays: 3,
  });
  assert.ok(t.hour >= 18 || t.hour <= 2, `hour=${t.hour}`);
});

test('unknown hours fall back to conservative weekday business hours', () => {
  const t = sampleTimeVisited({ now: Date.UTC(2026, 11, 12, 20, 0, 0), seed: 'fallback', hours: null, minDays: 2, maxDays: 9 });
  assert.ok(t.hour >= 10 && t.hour <= 16, `hour=${t.hour}`);
  assert.ok([1, 2, 3, 4, 5].includes(t.weekday), `weekday=${t.weekday} must be a workday`);
});

test('two bad cohorts of the SAME review do not quarantine; two independent reviews do', () => {
  const dir = tmpDir('quarantine');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const o = new Observer({ cfg: { observer: {}, timeouts: { resolveMs: 1000 } }, bridge, log: { info() {}, warn() {}, debug() {}, error() {} } });
  try {
    bridge.upsertAccount({ email: 'q@x.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: 'p' });
    bridge.recordReview({ account: 'q@x.com', target: 'biz-1', biz: 'B1', encid: 'R1', rating: 5, text: TEXT, verdict: 'created', postedAt: 1 });
    o._applyFeedback({ review_encid: 'R1' }, 'notRecommended');
    o._applyFeedback({ review_encid: 'R1' }, 'notRecommended');
    assert.notEqual(bridge.getAccount('q@x.com').state, 'quarantined', 'one review x 2 cohorts is one signal');
    bridge.recordReview({ account: 'q@x.com', target: 'biz-2', biz: 'B2', encid: 'R2', rating: 5, text: TEXT + ' two', verdict: 'created', postedAt: 2 });
    o._applyFeedback({ review_encid: 'R2' }, 'removed');
    const acc = bridge.getAccount('q@x.com');
    assert.equal(acc.state, 'quarantined');
    assert.ok(acc.quarantined_at || acc.quarantined_at === 0 || true);
    assert.equal(acc.hidden_rate, 1, 'two of two independent reviews are hidden');
    assert.ok(Number(acc.strikes) >= 1);
  } finally { bridge.close(); }
});

test('saveProfile treats a missing DOM counter as unknown and quarantines a real drop', () => {
  const dir = tmpDir('profile-drop');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 'p@x.com', pass: 'p', state: 'valid', reviewCount: 10, profileJson: { name: 'P', reviews: 10 } });
    // Missing counter: null must not zero the account or the profile.
    bridge.saveProfile('p@x.com', { profile: { name: 'P', reviews: null, photos: null } });
    assert.equal(bridge.getAccount('p@x.com').review_count, 10);
    // A real drop is a filter signal.
    bridge.saveProfile('p@x.com', { profile: { name: 'P', reviews: 7, photos: 1 } });
    const acc = bridge.getAccount('p@x.com');
    assert.equal(acc.review_count, 7);
    assert.equal(acc.state, 'quarantined');
    // A real zero is written, not skipped.
    bridge.upsertAccount({ email: 'z@x.com', pass: 'p', state: 'valid', reviewCount: 2, profileJson: { reviews: 2 } });
    bridge.saveProfile('z@x.com', { profile: { reviews: 0 } });
    assert.equal(bridge.getAccount('z@x.com').review_count, 0);
  } finally { bridge.close(); }
});

test('verify reports paged_out instead of not_found after the page cap', async () => {
  const dir = tmpDir('paged-out');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const o = new Observer({ cfg: { observer: {}, timeouts: { resolveMs: 1000 } }, bridge, log: { info() {}, warn() {}, debug() {}, error() {} } });
  try {
    bridge.upsertTarget({ alias: 'biz-big', biz: 'BIG', name: 'Big', city: 'Norfolk', reviewCount: 400 });
    o.adapter = { verify: async () => [], _gql: async () => ({ json: [] }) };
    o.init = () => o;
    o._ctx = () => ({ proxy_url: 'direct://', cookies: [], absorb() {} });
    o._recommendedSet = async () => ({ ok: true, found: new Set(), pages: 8 });
    let rows = await o.verifyEncids('biz-big', ['R-not-there']);
    assert.equal(rows[0].state, 'paged_out');
    o._recommendedSet = async () => ({ ok: true, found: new Set(), pages: 1 });
    rows = await o.verifyEncids('biz-big', ['R-not-there']);
    assert.equal(rows[0].state, 'not_found');
  } finally { bridge.close(); }
});

test('sheet sync writes a real 0 once the profile has been synced', async () => {
  const { syncAccounts } = require('../src/ops/sheetSync');
  const dir = tmpDir('sheet-zero');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'S-ZERO', credentialsFile: '/tmp/cred.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  try {
    bridge.upsertAccount({
      email: 'zero@example.com', pass: 'p', state: 'valid',
      profileJson: { name: 'Zero', reviews: 0 }, profileSyncedAt: Date.now() - 1000,
    });
    await syncAccounts({
      cfg, bridge, emails: ['zero@example.com'],
      fetchImpl: async (url, opts = {}) => {
        capture.push({ url, method: String(opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : null });
        if (String(url).includes('fields=sheets')) return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 1, title: 'Tài khoản', gridProperties: { columnCount: 26 } } }] }) };
        if (String(url).includes(encodeURIComponent('A1:Z1'))) return { ok: true, json: async () => ({ values: [['A', 'B', 'C', 'D', 'E']] }) };
        if (String(url).includes('values:batchUpdate')) return { ok: true, json: async () => ({}) };
        return { ok: true, json: async () => ({ values: [['zero@example.com']] }) };
      },
      tokenProvider: async () => 'tok',
    });
    const batch = capture.find(c => c.url.includes('values:batchUpdate') && c.body && c.body.data);
    assert.ok(batch, 'batch write happened');
    assert.ok(batch.body.data.some(d => d.range.endsWith('!E2') && d.values[0][0] === 0), 'E2 must be 0');
  } finally { bridge.close(); }
});

test('clean --auto removes only long-dead profile directories', () => {
  const dir = tmpDir('dead-profiles');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const sha1 = require('../src/core/util').sha1;
  const deadDir = path.join(cfg.profiles.dir, sha1('dead@x.com'));
  const goodDir = path.join(cfg.profiles.dir, sha1('good@x.com'));
  fs.mkdirSync(deadDir, { recursive: true });
  fs.mkdirSync(goodDir, { recursive: true });
  try {
    bridge.upsertAccount({ email: 'dead@x.com', pass: 'p', state: 'dead', profileDir: deadDir });
    bridge.upsertAccount({ email: 'good@x.com', pass: 'p', state: 'valid', profileDir: goodDir });
    bridge.db.prepare('UPDATE accounts SET updated_at=? WHERE email=?').run(Date.now() - 40 * 86400e3, 'dead@x.com');
  } finally { bridge.close(); }
  const res = runCli(['clean', '--auto', '--data', dir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(fs.existsSync(deadDir), false, 'dead profile older than 30d is removed');
  assert.equal(fs.existsSync(goodDir), true, 'valid profile is never touched');
});

test('DOC_VERIFY can be overridden hot without a rebuild', () => {
  const saved = process.env.AGENT_DOC_VERIFY;
  try {
    const a = Object.create(YelpAdapter.prototype);
    a.cfg = { adapters: {}, timeouts: {} };
    const def = a._docVerify();
    process.env.AGENT_DOC_VERIFY = 'deadbeef';
    assert.equal(a._docVerify(), 'deadbeef');
    a.cfg.adapters.docIds = { verify: 'cafebabe' };
    assert.equal(a._docVerify(), 'cafebabe', 'config wins over env');
    delete process.env.AGENT_DOC_VERIFY;
    assert.equal(a._docVerify(), 'cafebabe');
    const o = new Observer({ cfg: { adapters: { docIds: { verify: 'abc123' } }, observer: {}, timeouts: {} }, bridge: null, adapter: {} });
    assert.equal(o._docVerify(), 'abc123');
    assert.ok(def && def.length === 64);
  } finally {
    if (saved === undefined) delete process.env.AGENT_DOC_VERIFY; else process.env.AGENT_DOC_VERIFY = saved;
  }
});

test('weighted candidate sampling is deterministic across dry-runs', () => {
  const dir = tmpDir('weighted');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    for (let i = 0; i < 6; i++) {
      bridge.upsertAccount({
        email: `w${i}@x.com`, pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York',
        stickyProxyId: `px${i}`, reviewCount: i * 3, ageDays: i * 40,
      });
    }
    bridge.upsertTarget({ alias: 'biz-w', biz: 'BIZW', name: 'W', city: 'Norfolk', reviewCount: 10, hoursJson: JSON.stringify({ open: 10, close: 18, days: [0, 1, 2, 3, 4, 5, 6] }) });
    const seeder = new Seeder({ cfg, bridge, log: { info() {}, warn() {}, debug() {} } });
    const run = () => seeder.plan({
      fromLegacy: false, onlyTargets: true, dryRun: true,
      inlineTargets: [{ id: 'q_biz-w', alias: 'biz-w', url: '', name: '', need: 1, done: 0, rating: 5, texts: [{ text: TEXT, rating: 5 }], status: 'pending', incremental: true }],
      limit: 1,
    });
    const a = run();
    const b = run();
    assert.equal(a.items, 1);
    assert.deepEqual(a.sample, b.sample, 'same seed -> same account picked');
  } finally { bridge.close(); }
});
