'use strict';
// Validation-only feature: cold login + profile enrich, never posts a review
// and never touches items/targets/review_history.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const { ProxyPool } = require('../src/state/proxies');
const { MockAdapter } = require('../src/adapters/mock');
const { ExecuteEngine } = require('../src/engines/execute');
const policy = require('../src/core/policy');
const { tmpDir, pinAccount, runCli } = require('./helpers');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

function engineFor(dir, adapter) {
  const cfg = loadConfig({ dataDir: dir, offline: true });
  const bridge = new Bridge(cfg.bridge.file, {});
  const engine = new ExecuteEngine({
    cfg, bridge, adapter, proxies: new ProxyPool({ items: [] }), log: quietLog, offline: true,
  });
  return { cfg, bridge, engine };
}

test('validateAccount cold-login enriches account profile and never creates items', async () => {
  const dir = tmpDir('validate-ok');
  pinAccount(dir, 'val@example.com');
  const { cfg, bridge, engine } = engineFor(dir, null);
  engine.adapter = new MockAdapter({ cfg });
  try {
    const res = await engine.validateAccount('val@example.com', { noSheet: true });
    assert.equal(res.verdict, 'valid', JSON.stringify(res));
    assert.equal(res.ok, true);
    assert.equal(res.profile.reviews, 12);
    assert.equal(res.profile.photos, 3);
    assert.equal(res.profile.friends, 4);
    const acc = bridge.getAccount('val@example.com');
    assert.equal(acc.state, 'valid');
    assert.ok(acc.session, 'session saved');
    const prof = JSON.parse(acc.profile_json);
    assert.equal(prof.reviews, 12);
    assert.ok(Number(acc.last_login_at) > 0);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM items').get().n, 0);
    assert.equal(bridge.db.prepare('SELECT COUNT(*) n FROM review_history').get().n, 0);
  } finally { engine.close(); bridge.close(); }
});

test('validateAccount marks bad credentials dead and reports magic-link without burning attempts', async () => {
  const dir = tmpDir('validate-states');
  pinAccount(dir, 'bad@example.com');
  pinAccount(dir, 'link@example.com');
  pinAccount(dir, 'q@example.com');
  const { bridge, engine } = engineFor(dir, null);
  try {
    bridge.upsertAccount({ email: 'q@example.com', state: 'quarantined', quarantinedAt: 123 });
    let calls = 0;
    engine.adapter = { login: async ({ email }) => {
      calls++;
      if (email === 'bad@example.com') return { row: { state: 'badpass' } };
      if (email === 'link@example.com') return { row: { state: 'link' } };
      return { row: { state: 'ok' } };
    } };
    const bad = await engine.validateAccount('bad@example.com', { noSheet: true });
    assert.equal(bad.verdict, 'invalid');
    assert.equal(bad.detail, 'badpass');
    assert.equal(bridge.getAccount('bad@example.com').state, 'dead');
    assert.equal(bridge.getAccount('bad@example.com').session, null);

    const link = await engine.validateAccount('link@example.com', { noSheet: true });
    assert.equal(link.verdict, 'link');
    const linkAcc = bridge.getAccount('link@example.com');
    assert.equal(linkAcc.state, 'valid', 'link result must not change state');
    assert.equal(linkAcc.link_attempts, 0, 'link result must not burn the attempt budget');

    const q = await engine.validateAccount('q@example.com', { noSheet: true });
    assert.equal(q.verdict, 'blocked');
    assert.equal(q.code, 'ACCOUNT_BANNED');
    assert.equal(calls, 2, 'quarantined account never reaches login');
    assert.equal(bridge.getAccount('q@example.com').state, 'quarantined');
  } finally { engine.close(); bridge.close(); }
});

test('preflightInfraGate skipIpGuard lets validation ignore unrelated shared /24', () => {
  const dir = tmpDir('validate-ipguard');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = loadConfig({ dataDir: dir });
  const nowMs = Date.now();
  const proxy = { key: 'p1', host: '127.0.0.1', port: 9000, meta: { country: 'us' }, u: '127.0.0.1:9000' };
  const pool = new ProxyPool({ items: [proxy] });
  try {
    b.upsertAccount({ email: 'other@example.com', pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p1', lastIp: '1.2.3.4', lastLoginAt: nowMs - 3600e3 });
    const acc = b.upsertAccount({ email: 'me@example.com', pass: 'p', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles', stickyProxyId: 'p1', lastIp: '1.2.3.4' });
    const blocked = policy.preflightInfraGate({ cfg, bridge: b, account: acc, proxy, proxyPool: pool, exitIp: '1.2.3.4', nowMs });
    assert.ok(blocked.blockers.some(x => x.code === 'EXACT_IP_COLLISION'));
    const allowed = policy.preflightInfraGate({ cfg, bridge: b, account: acc, proxy, proxyPool: pool, exitIp: '1.2.3.4', nowMs, skipIpGuard: true });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.blockers));
  } finally { b.close(); }
});

test('CLI validate --dry-run plans pinned accounts, masks PII, and writes nothing', () => {
  const dir = tmpDir('validate-cli-dry');
  pinAccount(dir, 'dry@example.com', { homeAddress: 'Norfolk, VA' });
  const out = runCli(['validate', '--dry-run', '--json', '--offline', '--data', dir]);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.mode, 'dry-run');
  assert.equal(out.json.summary.planned, 1);
  assert.equal(out.json.data.rows[0].email, 'd***@example.com');
  assert.ok(!/dry@example\.com/.test(out.stdout), 'raw email must not reach stdout');
  const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
  try {
    const acc = b.getAccount('dry@example.com');
    assert.equal(acc.last_login_at, null, 'dry-run must not mutate the account');
    assert.equal(acc.session, null);
  } finally { b.close(); }
});

test('CLI validate --accounts dry-run flags an unpinned file account', () => {
  const dir = tmpDir('validate-cli-file');
  const file = path.join(dir, 'accounts.txt');
  fs.writeFileSync(file, 'newbie@example.com:secret\n');
  const out = runCli(['validate', '--accounts', file, '--dry-run', '--json', '--offline', '--data', dir]);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.planned, 0);
  assert.equal(out.json.data.rows[0].code, 'ACCOUNT_GEO_UNPINNED');
  const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
  try { assert.equal(b.getAccount('newbie@example.com'), null, 'dry-run did not import'); } finally { b.close(); }
});

test('CLI validate --offline logs in a pinned account and persists the enriched profile', () => {
  const dir = tmpDir('validate-cli-live');
  pinAccount(dir, 'live@example.com');
  const out = runCli(['validate', '--email', 'live@example.com', '--offline', '--no-sheet', '--json', '--data', dir]);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.equal(out.json.summary.valid, 1);
  const row = out.json.data.rows[0];
  assert.equal(row.email, 'l***@example.com');
  assert.equal(row.profile.reviews, 12);
  const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
  try {
    const acc = b.getAccount('live@example.com');
    assert.equal(acc.state, 'valid');
    assert.equal(JSON.parse(acc.profile_json).reviews, 12);
    assert.equal(b.db.prepare('SELECT COUNT(*) n FROM items').get().n, 0);
  } finally { b.close(); }
});
