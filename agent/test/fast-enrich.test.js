'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { Bridge } = require('../src/state/bridge');
const { tmpDir, ROOT } = require('./helpers');
const { analyzeYelpCookies, geoFromCookieAnalysis, parseHexFloat } = require('../src/core/yelpCookieGeo');
const { runFastEnrich, parsePublicProfileHtml, classifyProfile, extractUserId } = require('../src/ops/fastEnrich');

function cookieArray(over = {}) {
  const loc = encodeURIComponent(JSON.stringify({ city: 'Austin', state: 'TX', country: 'US' }));
  return [
    { name: 'location', value: loc },
    { name: 'recentlocations', value: encodeURIComponent('Austin, TX;;Bastrop, TX;;Round Rock, TX') },
    { name: 'OptanonConsent', value: 'datestamp=Tue%2C%2016%20Dec%202026%2010%3A00%3A00%20GMT-0600%20(Central%20Standard%20Time)&landingPath=%2F' },
    { name: 'wdi', value: 'a|b|0x1.9p+30' },
    { name: 'bsi', value: 'a|b|1797460000000|1797460005000|4' },
    { name: 'zss', value: 'secret-zss-value' },
    { name: 'ds', value: 'secret-ds-value' },
    ...Object.entries(over).map(([name, value]) => ({ name, value })),
  ];
}

test('yelpCookieGeo: parses location, timezone, recent clusters, device and triage', () => {
  const a = analyzeYelpCookies(cookieArray());
  assert.equal(a.sessionLocation.city, 'Austin');
  assert.equal(a.sessionLocation.state, 'TX');
  assert.equal(a.browserClock.gmtOffset, '-0600');
  assert.equal(a.browserClock.ianaTz, 'America/Chicago');
  assert.equal(a.browserClock.tzMatchesState, true);
  assert.deepEqual(a.recentLocations, ['Austin, TX', 'Bastrop, TX', 'Round Rock, TX']);
  assert.equal(a.inferred.confidence, 'HIGH');
  assert.equal(a.inferred.primaryMetro, 'Austin');
  assert.equal(a.inferred.primaryState, 'TX');
  assert.equal(a.triage.verdict, 'PASS');
  assert.equal(a.sessionAliveHint, true);
  assert.equal(a.homeAddressInCookie, false);
  assert.ok(a.device.deviceAgeSec !== null);
  assert.ok(!JSON.stringify(a).includes('secret-zss'));
  const g = geoFromCookieAnalysis(a);
  assert.equal(g.ok, true);
  assert.equal(g.source, 'cookie_location');
  assert.equal(g.tz, 'America/Chicago');
});

test('yelpCookieGeo: tz mismatch, stateless, cold and hex float', () => {
  assert.equal(parseHexFloat('0x1.8p+1'), 3);
  const mismatch = analyzeYelpCookies(cookieArray({ OptanonConsent: 'datestamp=Tue%2C%2016%20Dec%202026%2010%3A00%3A00%20GMT-0500%20(Eastern%20Standard%20Time)&landingPath=%2F' }));
  assert.equal(mismatch.browserClock.tzMatchesState, false);
  assert.equal(mismatch.triage.verdict, 'FAIL_TZ');
  const stateless = analyzeYelpCookies(cookieArray({ wdi: 'a|b|0x0p+0', bsi: 'a|b|1000|1000|1', OptanonConsent: 'datestamp=Tue%2C%2016%20Dec%202026%2010%3A00%3A00%20GMT-0600%20(Central%20Standard%20Time)&landingPath=%2Flogin%2F' }));
  assert.equal(stateless.triage.verdict, 'WARN_STATELESS');
  const cold = analyzeYelpCookies('foo=bar; wdi=x|y|0x0p+0');
  assert.equal(cold.triage.verdict, 'COLD');
  assert.equal(cold.inferred.confidence, 'COLD');
});

test('parsePublicProfileHtml: extracts counters/name/avatar/elite and rejects empty layout', () => {
  const html = `<html><script>window.__APOLLO__ = {"user":{"displayName":"Alex R","reviewCount":12,"friendCount":60,"photoCount":5,"displayLocation":"Austin, TX","avatarUrl":"https://cdn.example/a.jpg","eliteYear":2024}}</script></html>`;
  const p = parsePublicProfileHtml(html, { userId: 'abc_123' });
  assert.equal(p.reviews, 12);
  assert.equal(p.friends, 60);
  assert.equal(p.photos, 5);
  assert.equal(p.name, 'Alex R');
  assert.equal(p.location, 'Austin, TX');
  assert.equal(p.avatar, true);
  assert.equal(p.elite, true);
  assert.equal(p.profileUrl, 'https://www.yelp.com/user_details?userid=abc_123');
  assert.equal(classifyProfile(p), 'vip');
  assert.equal(classifyProfile({ reviews: 1, friends: 0 }), 'normal');
  assert.equal(classifyProfile({ reviews: 0, friends: 0 }), 'Tr\u1eafng');
  assert.throws(() => parsePublicProfileHtml('<html>Log In</html>'), /counts_not_found/);
});

test('extractUserId: reads profileUrl from profile snapshot', () => {
  assert.equal(extractUserId({ profile: { profileUrl: 'https://www.yelp.com/user_details?userid=u-1' } }), 'u-1');
  assert.equal(extractUserId({ profile: {} }), null);
});

function seedLedger(bridge, email, runId, cookies) {
  const t = Date.now();
  bridge.db.prepare(`INSERT INTO precheck_results(run_id,email,verdict,code,attempts,created_at,updated_at,cookie_json,cookie_saved_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(runId, email, 'valid', 'OK', 1, t, t, JSON.stringify(cookies), t);
}

test('runFastEnrich: fast tier updates geo + public stats without fallback', async () => {
  const dir = tmpDir('fast-enrich-ok');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'fast1@example.com';
    const runId = 'pre-test-ok';
    bridge.upsertAccount({
      email, pass: 'pw', state: 'valid',
      profileJson: { profileUrl: 'https://www.yelp.com/user_details?userid=abc123', reviews: 1, friends: 0, photos: 0 },
    });
    seedLedger(bridge, email, runId, cookieArray());
    let fallbackCalls = 0;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const html = `<script>{"displayName":"Alex R","reviewCount":12,"friendCount":60,"photoCount":5,"displayLocation":"Austin, TX"}</script>`;
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async (uid) => { assert.equal(uid, 'abc123'); return html; },
        runFallback: async () => { fallbackCalls++; return { ok: true, verdict: 'valid' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.summary.fast, 1);
    assert.equal(res.summary.fallback, 0);
    assert.equal(fallbackCalls, 0);
    assert.equal(res.data.rows[0].tier, 'fast');
    const acc = bridge.getAccount(email);
    assert.equal(acc.profile.reviews, 12);
    assert.equal(acc.profile.friends, 60);
    assert.equal(acc.profile.photos, 5);
    assert.equal(acc.profile.geoProfile.inferred.primaryMetro, 'Austin');
    assert.equal(acc.review_count, 12);
    assert.equal(acc.class, 'vip');
    assert.equal(acc.city, 'Austin');
    assert.equal(acc.tz, 'America/Chicago');
    assert.equal(acc.home_address, 'Austin, TX');
    assert.equal(acc.profile.currentLocation, 'Austin, TX');
    assert.equal(acc.profile.inferredAddress, 'Austin, TX');
    assert.equal(res.data.rows[0].geo.currentLocation, 'Austin, TX');
    assert.equal(res.data.rows[0].geo.inferredAddress, 'Austin, TX');
  } finally { bridge.close(); }
});

test('runFastEnrich: fresh precheck valid row is imported from --accounts and enriched geo-only (no login)', async () => {
  const dir = tmpDir('fast-enrich-fresh');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'fresh1@example.com';
    const runId = 'pre-test-fresh';
    const accountsFile = path.join(dir, 'accounts.txt');
    fs.writeFileSync(accountsFile, `${email}:freshpw\n`);
    seedLedger(bridge, email, runId, cookieArray());
    let fallbackCalls = 0;
    let publicCalls = 0;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, accounts: accountsFile, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async () => { publicCalls++; return ''; },
        runFallback: async () => { fallbackCalls++; return { ok: false, verdict: 'error' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.summary.fast, 1);
    assert.equal(res.summary.fallback, 0);
    assert.equal(fallbackCalls, 0);
    assert.equal(publicCalls, 0);
    assert.equal(res.data.rows[0].tier, 'fast');
    assert.equal(res.data.rows[0].reason, 'no_user_id');
    const acc = bridge.getAccount(email);
    assert.equal(acc.state, 'valid');
    assert.equal(acc.pass, 'freshpw');
    assert.equal(acc.city, 'Austin');
    assert.equal(acc.tz, 'America/Chicago');
    assert.equal(acc.profile.currentLocation, 'Austin, TX');
    assert.equal(acc.profile.inferredAddress, 'Austin, TX');
    assert.equal(acc.profile.geoProfile.inferred.primaryMetro, 'Austin');
    // Precheck cookie jar is persisted as the account session (Sheet "Phiên" column).
    assert.ok(acc.session && Array.isArray(acc.session.cookies) && acc.session.cookies.length >= 5);
  } finally { bridge.close(); }
});

test('runFastEnrich: geo-unresolved cookie still uses public stats when userid exists (no login)', async () => {
  const dir = tmpDir('fast-enrich-geo-fail');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'geofail@example.com';
    const runId = 'pre-test-geofail';
    bridge.upsertAccount({ email, pass: 'pw', state: 'valid', profileJson: { profileUrl: 'https://www.yelp.com/user_details?userid=uid777' } });
    seedLedger(bridge, email, runId, [{ name: 'zss', value: 'secret-zss' }]);
    let fallbackCalls = 0;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const html = `<script>{"displayName":"Geo Fail","reviewCount":2,"friendCount":3,"photoCount":1,"displayLocation":"Denver, CO"}</script>`;
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async (uid) => { assert.equal(uid, 'uid777'); return html; },
        runFallback: async () => { fallbackCalls++; return { ok: true, verdict: 'valid' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.summary.fast, 1);
    assert.equal(res.summary.fallback, 0);
    assert.equal(fallbackCalls, 0);
    assert.match(res.data.rows[0].reason, /^geo_/);
    const acc = bridge.getAccount(email);
    assert.equal(acc.profile.reviews, 2);
    assert.equal(acc.profile.friends, 3);
    assert.equal(acc.class, 'normal');
    assert.equal(acc.home_address, 'Denver, CO');
    assert.ok(acc.session && acc.session.cookies.length === 1);
  } finally { bridge.close(); }
});

test('runFastEnrich: geo-unresolved without userid falls back to validate', async () => {
  const dir = tmpDir('fast-enrich-geo-fb');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'geofb@example.com';
    const runId = 'pre-test-geofb';
    bridge.upsertAccount({ email, pass: 'pw', state: 'valid' });
    seedLedger(bridge, email, runId, [{ name: 'zss', value: 'secret-zss' }]);
    let fallbackCalls = 0;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async () => { throw new Error('should_not_fetch'); },
        runFallback: async () => { fallbackCalls++; return { ok: true, verdict: 'valid', code: 'OK', reason: null }; },
      },
    });
    assert.equal(res.summary.fast, 0);
    assert.equal(res.summary.fallback, 1);
    assert.equal(fallbackCalls, 1);
  } finally { bridge.close(); }
});

test('runFastEnrich: account without profileUrl gets offline geo instead of no_user_id fallback', async () => {
  const dir = tmpDir('fast-enrich-nouser');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'nouser@example.com';
    const runId = 'pre-test-nouser';
    bridge.upsertAccount({ email, pass: 'pw', state: 'valid' });
    seedLedger(bridge, email, runId, cookieArray());
    let fallbackCalls = 0;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async () => { throw new Error('should_not_fetch'); },
        runFallback: async () => { fallbackCalls++; return { ok: true, verdict: 'valid' }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.summary.fast, 1);
    assert.equal(res.summary.fallback, 0);
    assert.equal(fallbackCalls, 0);
    assert.equal(res.data.rows[0].tier, 'fast');
    assert.equal(res.data.rows[0].reason, 'no_user_id');
    const acc = bridge.getAccount(email);
    assert.equal(acc.profile.geoProfile.inferred.primaryMetro, 'Austin');
    assert.equal(acc.profile.currentLocation, 'Austin, TX');
  } finally { bridge.close(); }
});

test('runFastEnrich: --accounts scopes candidates to emails in that file', async () => {
  const dir = tmpDir('fast-enrich-scope');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const inFile = 'inscope@example.com';
    const outside = 'outside@example.com';
    const runId = 'pre-test-scope';
    const accountsFile = path.join(dir, 'accounts.txt');
    fs.writeFileSync(accountsFile, `${inFile}:pw1\n`);
    for (const email of [inFile, outside]) {
      bridge.upsertAccount({ email, pass: 'pw', state: 'valid', profileJson: { profileUrl: `https://www.yelp.com/user_details?userid=${email.split('@')[0]}` } });
      seedLedger(bridge, email, runId, cookieArray());
    }
    const fetched = [];
    const html = `<script>{"displayName":"Scope User","reviewCount":3,"friendCount":2,"photoCount":1,"displayLocation":"Austin, TX"}</script>`;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { accounts: accountsFile, limit: 10, noSheet: true },
      deps: { fetchPublic: async (uid) => { fetched.push(uid); return html; }, runFallback: async () => ({ ok: false }) },
    });
    assert.equal(res.summary.selected, 1);
    assert.equal(res.summary.fast, 1);
    assert.equal(res.summary.skippedOutsideAccounts, 1);
    assert.deepEqual(fetched, ['inscope']);
    assert.equal(bridge.getAccount(outside).profile.reviews, undefined);
  } finally { bridge.close(); }
});

test('runFastEnrich: skips already-enriched accounts on rerun, --refresh forces re-fetch', async () => {
  const dir = tmpDir('fast-enrich-skip');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'skip1@example.com';
    const runId = 'pre-test-skip';
    bridge.upsertAccount({ email, pass: 'pw', state: 'valid', profileJson: { profileUrl: 'https://www.yelp.com/user_details?userid=skipuid' } });
    seedLedger(bridge, email, runId, cookieArray());
    let fetchCalls = 0;
    const html = `<script>{"displayName":"Skip User","reviewCount":4,"friendCount":10,"photoCount":2,"displayLocation":"Austin, TX"}</script>`;
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const deps = { fetchPublic: async () => { fetchCalls++; return html; }, runFallback: async () => ({ ok: false }) };
    const first = await runFastEnrich(ctx, { flags: { precheckRun: runId, limit: 5, noSheet: true }, deps });
    assert.equal(first.summary.selected, 1);
    assert.equal(first.summary.fast, 1);
    assert.equal(fetchCalls, 1);
    assert.ok(bridge.getAccount(email).profile.fastEnrichedAt);

    const second = await runFastEnrich(ctx, { flags: { precheckRun: runId, limit: 5, noSheet: true }, deps });
    assert.equal(second.summary.selected, 0);
    assert.equal(second.summary.skippedEnriched, 1);
    assert.equal(fetchCalls, 1);

    const third = await runFastEnrich(ctx, { flags: { precheckRun: runId, limit: 5, noSheet: true, refresh: true }, deps });
    assert.equal(third.summary.selected, 1);
    assert.equal(third.summary.fast, 1);
    assert.equal(third.summary.refresh, true);
    assert.equal(fetchCalls, 2);
  } finally { bridge.close(); }
});

test('runFastEnrich: legacy enriched profiles without marker are also skipped', async () => {
  const dir = tmpDir('fast-enrich-legacy-skip');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const publicEmail = 'legacy-public@example.com';
    const geoEmail = 'legacy-geo@example.com';
    const runId = 'pre-test-legacy';
    bridge.upsertAccount({
      email: publicEmail, pass: 'pw', state: 'valid',
      profileJson: {
        profileUrl: 'https://www.yelp.com/user_details?userid=legacy1',
        publicSyncedAt: '2026-12-18T00:00:00.000Z',
        reviews: 2, name: 'Legacy User',
      },
    });
    bridge.upsertAccount({
      email: geoEmail, pass: 'pw', state: 'valid',
      profileJson: {
        source: 'cookie_geo',
        geoProfile: { resolved: { city: 'Austin', state: 'TX', metro: 'Austin', tz: 'America/Chicago', source: 'cookie_location' } },
        currentLocation: 'Austin, TX',
      },
    });
    seedLedger(bridge, publicEmail, runId, cookieArray());
    seedLedger(bridge, geoEmail, runId, cookieArray());
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: { fetchPublic: async () => { throw new Error('should_not_fetch'); }, runFallback: async () => { throw new Error('should_not_fallback'); } },
    });
    assert.equal(res.summary.selected, 0);
    assert.equal(res.summary.skippedEnriched, 2);
  } finally { bridge.close(); }
});

test('runFastEnrich: fast failure falls back to old validate path', async () => {
  const dir = tmpDir('fast-enrich-fb');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const email = 'fast2@example.com';
    const runId = 'pre-test-fb';
    bridge.upsertAccount({ email, pass: 'pw', state: 'valid', profileJson: { profileUrl: 'https://www.yelp.com/user_details?userid=abc999' } });
    seedLedger(bridge, email, runId, cookieArray());
    let fallbackEmails = [];
    const ctx = { root: ROOT, bridge, cfg: {}, log: { info() {}, warn() {}, debug() {}, error() {} } };
    const res = await runFastEnrich(ctx, {
      flags: { precheckRun: runId, limit: 5, noSheet: true },
      deps: {
        fetchPublic: async () => { throw new Error('public_http_403'); },
        runFallback: async (_ctx, em) => { fallbackEmails.push(em); return { ok: true, verdict: 'valid', code: 'OK', reason: null, summary: { valid: 1 } }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.summary.fast, 0);
    assert.equal(res.summary.fallback, 1);
    assert.deepEqual(fallbackEmails, [email]);
    assert.equal(res.data.rows[0].tier, 'fallback');
    assert.equal(res.data.rows[0].fallback.ok, true);
    assert.match(res.data.rows[0].reason, /public_http_403/);
  } finally { bridge.close(); }
});
