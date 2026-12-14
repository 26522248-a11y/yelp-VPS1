'use strict';
// v12.1 policy/prompt hardening: infra gate, velocity/NR guards, content shape.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const policy = require('../src/core/policy');
const { tmpDir, runCli, TEXT } = require('./helpers');

const noop = { info() {}, warn() {}, debug() {}, error() {} };

function acct(over = {}) {
  return { email: 'a@x.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', sticky_proxy_id: 'px1', last_ip: '', ...over };
}

function proxy(over = {}) {
  return { key: 'px1', host: '1.2.3.4', port: 8080, kind: 'http', u: '', meta: null, ...over };
}

function poolOf(px, health = {}) {
  return { byId: () => px, all: () => [px], healthFor: () => ({ missing: false, dead: false, until: 0, ...health }) };
}

test('subnet24Of only accepts IPv4 and ipCollisionWait enforces exact 14d + /24 72h', () => {
  assert.equal(policy.subnet24Of('1.2.3.4'), '1.2.3.0/24');
  assert.equal(policy.subnet24Of('::1'), null);
  assert.equal(policy.subnet24Of('nope'), null);
  const dir = tmpDir('v121-ip');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  try {
    b.upsertAccount({ email: 'a@x.com', pass: 'p', state: 'valid', last_ip: '9.9.9.9' });
    b.upsertAccount({ email: 'b@x.com', pass: 'p', state: 'valid', lastIp: '1.2.3.4', lastLoginAt: nowMs - 86400e3 });
    b.upsertAccount({ email: 'c@x.com', pass: 'p', state: 'valid', lastIp: '1.2.3.99', lastLoginAt: nowMs - 3600e3 });
    b.recordReview({ account: 'b@x.com', target: 'biz-ip', encid: 'IB', verdict: 'created', postedAt: nowMs - 86400e3, text: TEXT });
    b.recordReview({ account: 'b@x.com', target: 'biz-self', encid: 'IBS', verdict: 'created', postedAt: nowMs - 86400e3, text: TEXT + ' self' });
    b.recordReview({ account: 'c@x.com', target: 'biz-ip', encid: 'IC', verdict: 'created', postedAt: nowMs - 3600e3, text: TEXT + ' c' });
    const a = b.getAccount('a@x.com');
    const exact = policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.4', target: 'biz-ip', nowMs });
    assert.equal(exact.blocked, true);
    assert.equal(exact.reason, 'EXACT_IP_COLLISION');
    assert.ok(exact.waitMs > 12 * 86400e3);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '', target: 'biz-ip', nowMs }).blocked, false);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: b.getAccount('b@x.com'), exitIp: '1.2.3.4', target: 'biz-self', nowMs }).blocked, false);
    // Same /24 but a DIFFERENT business is not a collision.
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.42', target: 'biz-other', nowMs }).blocked, false);

    const subnet = policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.42', target: 'biz-ip', nowMs });
    assert.equal(subnet.blocked, true);
    assert.equal(subnet.reason, 'SUBNET_24_COLLISION');
    assert.ok(subnet.waitMs > 70 * 3600e3 && subnet.waitMs < 72 * 3600e3);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.42', target: 'biz-ip', nowMs: nowMs + 73 * 3600e3 }).blocked, false);
  } finally { b.close(); }
});

test('preflightInfraGate blocks missing pin, state mismatch, observer gateway; allows DC/VA cluster and country-only', () => {
  const dir = tmpDir('v121-gate');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  try {
    const missing = policy.preflightInfraGate({ cfg, bridge: b, account: acct({ sticky_proxy_id: '' }), proxy: proxy(), proxyPool: poolOf(proxy()) });
    assert.ok(missing.blockers.some(x => x.code === 'ACCOUNT_GEO_UNPINNED'));

    const wrong = policy.preflightInfraGate({
      cfg, bridge: b, account: acct({ city: 'Norfolk' }),
      proxy: proxy({ meta: { country: 'us', state: 'oregon', city: 'portland' } }), proxyPool: poolOf(proxy()),
    });
    assert.ok(wrong.blockers.some(x => x.code === 'PROXY_GEO_MISMATCH'));

    const cluster = policy.preflightInfraGate({
      cfg, bridge: b, account: acct({ city: 'Arlington' }),
      proxy: proxy({ meta: { country: 'us', state: 'district of columbia', city: 'washington' } }), proxyPool: poolOf(proxy()),
    });
    assert.equal(cluster.ok, true, JSON.stringify(cluster.blockers));

    const countryOnly = policy.preflightInfraGate({
      cfg, bridge: b, account: acct({ city: 'Norfolk' }),
      proxy: proxy({ meta: { country: 'us' } }), proxyPool: poolOf(proxy()),
    });
    assert.equal(countryOnly.ok, true);
    assert.ok(countryOnly.warnings.includes('proxy_country_only'));

    const overlap = policy.preflightInfraGate({
      cfg, bridge: b, account: acct({}), proxy: proxy({ host: 'gate.example.net' }),
      proxyPool: poolOf(proxy({ host: 'gate.example.net' })),
      observerPool: { all: () => [{ host: 'gate.example.net' }] },
    });
    assert.ok(overlap.blockers.some(x => x.code === 'OBSERVER_GATEWAY_OVERLAP'));
  } finally { b.close(); }
});

// ---------- v12.1 Commit 2: target 30d caps, fragile/thin, NRR spike, NR rest ----------

test('targetVelocityWait applies tiered 30-day caps 5/10/20 by page size', () => {
  const dir = tmpDir('v121-velocity');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  const add = (target, account, daysAgo) => b.recordReview({
    account, target, encid: `${target}-${account}`, verdict: 'created',
    postedAt: nowMs - daysAgo * 86400e3, text: TEXT,
  });
  try {
    b.upsertTarget({ alias: 'small30', biz: 'S30', reviewCount: 30 });
    for (let i = 0; i < 4; i++) add('small30', `a${i}@x.com`, 10 + i);
    assert.equal(policy.targetVelocityWait({ cfg, bridge: b, target: b.getTarget('small30'), alias: 'small30', nowMs }), 0);
    add('small30', 'a4@x.com', 14);
    const small = policy.targetVelocityWait({ cfg, bridge: b, target: b.getTarget('small30'), alias: 'small30', nowMs });
    assert.ok(small > 15 * 86400e3 && small <= 16 * 86400e3, `small=${small}`);

    b.upsertTarget({ alias: 'med80', biz: 'M80', reviewCount: 80 });
    for (let i = 0; i < 10; i++) add('med80', `m${i}@x.com`, 10 + i);
    const med = policy.targetVelocityWait({ cfg, bridge: b, target: b.getTarget('med80'), alias: 'med80', nowMs });
    assert.ok(med > 10 * 86400e3 && med <= 11 * 86400e3, `med=${med}`);

    b.upsertTarget({ alias: 'large200', biz: 'L200', reviewCount: 200 });
    for (let i = 0; i < 20; i++) add('large200', `l${i}@x.com`, 10 + i);
    const large = policy.targetVelocityWait({ cfg, bridge: b, target: b.getTarget('large200'), alias: 'large200', nowMs });
    assert.ok(large > 0 && large <= 86400e3, `large=${large}`);
  } finally { b.close(); }
});

test('thin accounts cannot open a fragile page; seasoned same-metro or --allow-small-target can', () => {
  const { Seeder, inlineTarget } = require('../src/state/seed');
  const dir = tmpDir('v121-fragile');
  const cfg = loadConfig({ dataDir: dir });
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const mk = (email, rc, city = 'Norfolk') => b.upsertAccount({ email, pass: 'p', state: 'valid', city, tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', reviewCount: rc, ageDays: 200 });
  try {
    mk('thin@x.com', 2); mk('thick@x.com', 10); mk('far@x.com', 10, 'Houston');
    b.upsertTarget({ alias: 'tiny-1', biz: 'T1', city: 'Norfolk', reviewCount: 15 });
    b.upsertTarget({ alias: 'tiny-2', biz: 'T2', city: 'Norfolk', reviewCount: 15 });
    b.upsertTarget({ alias: 'tiny-3', biz: 'T3', city: 'Norfolk', reviewCount: 15 });
    b.upsertTarget({ alias: 'tiny-4', biz: 'T4', city: 'Norfolk', reviewCount: 15 });
    // Restrict the candidate pool to one account at a time via accountsOnly.
    const run = (alias, email, opts = {}) => {
      const f = path.join(dir, `acc-${email}.txt`);
      fs.writeFileSync(f, `${email}:p\n`);
      return new Seeder({ cfg, bridge: b, log: noop }).plan({
        accountsFile: f, accountsOnly: true, fromLegacy: false, onlyTargets: true,
        inlineTargets: [inlineTarget(alias, TEXT + ' ' + alias)], limit: 1, ...opts,
      });
    };
    const thin = run('tiny-1', 'thin@x.com');
    assert.equal(thin.items, 0);
    assert.ok(thin.skipped.targetTooSmall >= 1);
    const thick = run('tiny-2', 'thick@x.com');
    assert.equal(thick.items, 1, JSON.stringify(thick.skipped));
    const thinAllowed = run('tiny-3', 'thin@x.com', { allowSmallTarget: true });
    assert.equal(thinAllowed.items, 1, JSON.stringify(thinAllowed.skipped));
    const far = run('tiny-4', 'far@x.com');
    assert.equal(far.items, 0, 'same-state but not same-metro must stay blocked');
  } finally { b.close(); }
});

test('targetNrrSpikeCheck counts distinct encid, not D1/D3/D7 rows of one review', () => {
  const dir = tmpDir('v121-nrr-spike');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  try {
    b.upsertTarget({ alias: 'spiky', biz: 'SP', reviewCount: 80 });
    b.scheduleObserverChecks('i1', 'spiky', 'E1', [1, 3, 7], 'test');
    for (const r of b.db.prepare("SELECT id FROM observer_checks WHERE review_encid='E1'").all()) {
      b.completeObserverCheck(r.id, { bucket: 'notRecommended', rawStatus: 'filtered' });
    }
    assert.equal(policy.targetNrrSpikeCheck({ cfg, bridge: b, alias: 'spiky', nowMs }).blocked, false);
    for (const encid of ['E2', 'E3']) {
      b.scheduleObserverChecks('i', 'spiky', encid, [1], 'test');
      const id = b.db.prepare('SELECT id FROM observer_checks WHERE review_encid=?').get(encid).id;
      b.completeObserverCheck(id, { bucket: 'notRecommended', rawStatus: 'filtered' });
    }
    const spike = policy.targetNrrSpikeCheck({ cfg, bridge: b, alias: 'spiky', nowMs });
    assert.equal(spike.blocked, true);
    assert.equal(spike.count, 3);
    assert.ok(spike.waitMs > 0);
    assert.equal(policy.targetNrrSpikeCheck({ cfg, bridge: b, alias: 'spiky', nowMs: nowMs + 8 * 86400e3 }).blocked, false);
  } finally { b.close(); }
});

test('accountNrRestWait gives thin accounts 14 days and seasoned accounts 5', () => {
  const dir = tmpDir('v121-nr-rest');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  const setup = (email, rc) => {
    b.upsertAccount({ email, pass: 'p', state: 'valid', reviewCount: rc });
    b.recordReview({ account: email, target: `biz-${email}`, encid: `E-${email}`, verdict: 'created', postedAt: nowMs - 86400e3, text: TEXT });
    b.scheduleObserverChecks('i', `biz-${email}`, `E-${email}`, [1], 'test');
    const id = b.db.prepare('SELECT id FROM observer_checks WHERE review_encid=?').get(`E-${email}`).id;
    b.completeObserverCheck(id, { bucket: 'notRecommended', rawStatus: 'filtered' });
    b.db.prepare('UPDATE observer_checks SET checked_at=? WHERE id=?').run(nowMs - 86400e3, id);
    return b.getAccount(email);
  };
  try {
    const thin = setup('thin-nr@x.com', 3);
    const seasoned = setup('thick-nr@x.com', 10);
    const thinWait = policy.accountNrRestWait({ cfg, bridge: b, account: thin, nowMs });
    const seasonedWait = policy.accountNrRestWait({ cfg, bridge: b, account: seasoned, nowMs });
    assert.ok(thinWait > 12.9 * 86400e3 && thinWait <= 13 * 86400e3, `thin=${thinWait}`);
    assert.ok(seasonedWait > 3.9 * 86400e3 && seasonedWait <= 4 * 86400e3, `seasoned=${seasonedWait}`);
  } finally { b.close(); }
});

test('thin accounts get a 2/week cap (age null does not exempt them); seasoned stay at 3', () => {
  const dir = tmpDir('v121-weekly-thin');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  try {
    assert.equal(policy.accountWeeklyCapFor({ cfg, account: { review_count: 2, age_days: null } }), 2);
    assert.equal(policy.accountWeeklyCapFor({ cfg, account: { review_count: 10, age_days: null } }), 3);
    assert.equal(policy.accountWeeklyCapFor({ cfg, account: { review_count: 10, age_days: 100 } }), 2);
    b.upsertAccount({ email: 'thinwk@x.com', pass: 'p', state: 'valid', reviewCount: 2 });
    for (const t of ['w1', 'w2']) {
      b.seedItems([{ account: 'thinwk@x.com', target: t, payload: { text: TEXT } }]);
      b.db.prepare("UPDATE items SET state='DONE', result_json='{\"verdict\":\"created\"}', updated_at=? WHERE target=?").run(nowMs - 3600e3, t);
    }
    assert.ok(policy.accountWeeklyWait({ bridge: b, email: 'thinwk@x.com', nowMs, cap: 2 }) > 6 * 86400e3);
    assert.equal(policy.accountWeeklyWait({ bridge: b, email: 'thinwk@x.com', nowMs, cap: 3 }), 0);
  } finally { b.close(); }
});

// ---------- v12.1 Commit 3: concrete anchors, long-tail, auto rating ----------

test('concreteAnchorsForCategory returns category-specific anchors and the prompt carries them', () => {
  const { concreteAnchorsForCategory, buildPrompt } = require('../src/core/genReview');
  const pizza = concreteAnchorsForCategory('Pizza', 'p1');
  assert.ok(pizza.length >= 1 && pizza.length <= 2);
  assert.ok(pizza.some(a => /table|dish|portion|parking|check/i.test(a)));
  const nail = concreteAnchorsForCategory('Nail Salons', 'n1');
  assert.ok(nail.some(a => /appointment|finish|space|price/i.test(a)));
  const auto = concreteAnchorsForCategory('Auto Repair', 'a1');
  assert.ok(auto.some(a => /estimate|diagnosis|line item|handoff|bill/i.test(a)));
  const medical = concreteAnchorsForCategory('Dentist', 'm1');
  assert.ok(medical.some(a => /check-in|waiting|cost|follow-up/i.test(a)));
  const retail = concreteAnchorsForCategory('Bookstore', 'r1');
  assert.ok(retail.some(a => /aisle|checkout|return|question/i.test(a)));

  const prompt = buildPrompt({
    alias: 'biz-p', name: 'Pizza Place', category: 'Pizza', rating: 5, count: 1,
    style: { name: 'standard', minWords: 75, maxWords: 160, minSentences: 4, maxSentences: 7 }, rng: () => 0,
  });
  for (const anchor of concreteAnchorsForCategory('Pizza', 'biz-p:')) {
    assert.ok(prompt.includes(anchor), `prompt missing anchor: ${anchor}`);
  }
});

test('validate blocks the six cliché phrases and fabricated staff names', () => {
  const { validate } = require('../src/core/genReview');
  const BODY = ' The visit ran long enough to notice the details and the staff handled the basics without drama.';
  for (const phrase of ['Hidden gem', 'Hands down', 'From the moment I walked in', "Can't recommend enough", '10/10 would recommend']) {
    const v = validate(`${phrase}.${BODY}`, { styleName: 'standard' });
    assert.equal(v.ok, false, phrase);
    assert.equal(v.reason, 'cliche_phrase', phrase);
  }
  const staff = validate('Ask for Sarah at the front desk and she will sort it out quickly. The rest of the visit was normal and the work held up for two weeks.', { styleName: 'standard' });
  assert.equal(staff.ok, false);
  assert.equal(staff.reason, 'fabricated_staff_name');
  const allowed = validate('Ask for Sarah at the front desk and she will sort it out quickly. The rest of the visit was normal and the work held up for two weeks.', { styleName: 'standard', staffNames: ['Sarah'] });
  assert.notEqual(allowed.reason, 'fabricated_staff_name');
});

test('sampleLongTailWordTarget covers 50-220 words in three bands with a 85-105 median', () => {
  const { sampleLongTailWordTarget } = require('../src/core/genReview');
  const rows = Array.from({ length: 100 }, (_, i) => sampleLongTailWordTarget(`tail:${i}`));
  assert.ok(rows.every(r => r.target >= 50 && r.target <= 220));
  assert.ok(rows.every(r => r.min >= 50 && r.max <= 220));
  assert.equal(rows.filter(r => r.target <= 70).length > 0, true);
  assert.equal(rows.filter(r => r.target >= 75 && r.target <= 125).length > 0, true);
  assert.equal(rows.filter(r => r.target >= 130).length > 0, true);
  const sorted = rows.map(r => r.target).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median >= 85 && median <= 110, `median=${median}`);
  assert.ok(rows.filter(r => r.target < 75).every(r => r.paragraphs === 1));
  assert.ok(rows.filter(r => r.target >= 75).every(r => r.paragraphs === 2));
});

test('--rating auto is a 60/40 4-5 star draw and explicit ratings stay intact', () => {
  const { parse } = require('../src/cli/args');
  const { pickAutoRating, Seeder, inlineTarget } = require('../src/state/seed');
  assert.equal(parse(['post', '--alias', 'x', '--rating', 'auto', '--json']).flags.rating, 'auto');
  assert.equal(parse(['post', '--alias', 'x', '--rating', '5', '--json']).flags.rating, 5);

  const cfg = loadConfig({ dataDir: tmpDir('v121-rating') });
  const draws = Array.from({ length: 200 }, (_, i) => pickAutoRating({ cfg, account: `u${i}@x.com`, alias: `biz-${i}` }));
  assert.ok(draws.every(r => r === 4 || r === 5), 'auto never emits 3 stars');
  const four = draws.filter(r => r === 4).length / draws.length;
  assert.ok(four >= 0.52 && four <= 0.68, `four-star share=${four}`);

  const dir = tmpDir('v121-rating-plan');
  const conf = loadConfig({ dataDir: dir });
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.upsertAccount({ email: 'r@x.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', reviewCount: 10 });
    const seeder = new Seeder({ cfg: conf, bridge: b, log: noop });
    const mk = (alias, rating) => {
      b.upsertTarget({ alias, biz: `BIZ-${alias}`, city: 'Norfolk', reviewCount: 60 });
      seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget(alias, TEXT + ' ' + alias, rating)], limit: 1, allowSmallTarget: true });
      return JSON.parse(b.db.prepare('SELECT payload_json FROM items WHERE target=?').get(alias).payload_json);
    };
    assert.equal(mk('rate-3', 3).rating, 3);
    assert.equal(mk('rate-5', 5).rating, 5);
    const auto = mk('rate-auto', 'auto');
    assert.ok(auto.rating === 4 || auto.rating === 5);
    assert.equal(auto.autoRating, true);

    // An explicit line rating wins even when the run-level flag says auto.
    b.upsertTarget({ alias: 'rate-explicit', biz: 'BIZ-EX', city: 'Norfolk', reviewCount: 60 });
    seeder.plan({ fromLegacy: false, onlyTargets: true, inlineTargets: [inlineTarget('rate-explicit', TEXT + ' explicit', 5)], limit: 1, autoRating: true });
    const explicit = JSON.parse(b.db.prepare("SELECT payload_json FROM items WHERE target='rate-explicit'").get().payload_json);
    assert.equal(explicit.rating, 5);
    assert.equal(explicit.autoRating, false);

    const { parseTargetsFile } = require('../src/state/seed');
    const tf = path.join(dir, 'targets-rating.txt');
    fs.writeFileSync(tf, `biz-file|1||${TEXT}\n`);
    assert.equal(parseTargetsFile(tf, null, 5)[0].rating, 5, 'CLI --rating 5 wins over an empty rating cell');
    assert.equal(parseTargetsFile(tf, null, 'auto')[0].rating, 'auto');
    assert.equal(parseTargetsFile(tf, null, null)[0].rating, 'auto');
  } finally { b.close(); }
});

test('a 4-star auto/manual rating asks the LLM for one honest nitpick', async () => {
  const { generateOne } = require('../src/core/genReview');
  const calls = [];
  await generateOne({
    cfg: {}, alias: 'biz-4', rating: 4,
    style: { name: 'quick', minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3 },
    fetch: async (url, init) => {
      calls.push(init);
      return {
        status: 200, ok: true,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ reviews: ['The visit was solid overall and the work held up, but the wait ran longer than promised and I would plan extra time next trip. The front desk explained the steps and the result was clean, so I would still return.'] }) } }] }),
      };
    },
  });
  const sys = JSON.parse(calls[0].body).messages[0].content;
  assert.match(sys, /4 stars/i);
  assert.match(sys, /nitpick|reservation/i);
  assert.doesNotMatch(sys, /4-5 stars\. Positive/);
});

test('identity pin locks geo until --force-geo', () => {
  const dir = tmpDir('v121-geo-lock');
  const first = runCli(['identity', '--action', 'pin', '--email', 'geo@example.com', '--city', 'Norfolk', '--proxy', '127.0.0.1:9000', '--data', dir, '--json']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const locked = runCli(['identity', '--action', 'pin', '--email', 'geo@example.com', '--city', 'Seattle', '--proxy', '127.0.0.1:9001', '--data', dir, '--json']);
  assert.equal(locked.status, 1, locked.stdout + locked.stderr);
  assert.match(String(locked.json.error.message), /geo is locked to Norfolk; pass --force-geo/);
  const forced = runCli(['identity', '--action', 'pin', '--email', 'geo@example.com', '--city', 'Seattle', '--proxy', '127.0.0.1:9001', '--force-geo', '--data', dir, '--json']);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(forced.json.data.account.city, 'Seattle');
});
