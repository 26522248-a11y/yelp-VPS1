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
    const a = b.getAccount('a@x.com');
    const exact = policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.4', nowMs });
    assert.equal(exact.blocked, true);
    assert.equal(exact.reason, 'EXACT_IP_COLLISION');
    assert.ok(exact.waitMs > 12 * 86400e3);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '', nowMs }).blocked, false);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: b.getAccount('b@x.com'), exitIp: '1.2.3.4', nowMs }).blocked, false);

    b.upsertAccount({ email: 'c@x.com', pass: 'p', state: 'valid', lastIp: '1.2.3.99', lastLoginAt: nowMs - 3600e3 });
    const subnet = policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.42', nowMs });
    assert.equal(subnet.blocked, true);
    assert.equal(subnet.reason, 'SUBNET_24_COLLISION');
    assert.ok(subnet.waitMs > 70 * 3600e3 && subnet.waitMs < 72 * 3600e3);
    assert.equal(policy.ipCollisionWait({ cfg, bridge: b, account: a, exitIp: '1.2.3.42', nowMs: nowMs + 73 * 3600e3 }).blocked, false);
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
