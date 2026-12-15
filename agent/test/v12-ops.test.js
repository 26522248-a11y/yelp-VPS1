'use strict';
// v12 operational hardening: sheet append, proxy pin, challenge classification.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { tmpDir } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { Observer } = require('../src/engines/observer');
const { CODES } = require('../src/core/errors');

const noop = { info() {}, warn() {}, debug() {}, error() {} };

test('sheet append writes the account password and session cookie verbatim', async () => {
  const { syncAccounts, loadSheetConfig } = require('../src/ops/sheetSync');
  const dir = tmpDir('v12-sheet-append');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET', credentialsFile: 'x' }));
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  const header = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên'];
  const fakeFetch = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    capture.push({ url, method, body });
    if (url.includes('fields=sheets')) return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 1000 } } }] }) };
    if (url.includes(':batchUpdate')) return { ok: true, json: async () => ({ replies: [{}] }) };
    if (method === 'GET' && url.includes(encodeURIComponent('A1:Z1'))) return { ok: true, json: async () => ({ values: [header] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [header] }) };
    return { ok: true, json: async () => ({ updates: { updatedRows: 1 }, totalUpdatedCells: 1 }) };
  };
  try {
    b.upsertAccount({
      email: 'secret@example.com', pass: 'SUPER_SECRET', state: 'valid', city: 'Norfolk', tz: 'America/New_York',
      session: { cookies: [{ name: 'zss', value: 'COOKIE_OK' }, { name: 'ys', value: 'YS1' }] },
    });
    const res = await syncAccounts({ cfg, bridge: b, append: true, fetchImpl: fakeFetch, tokenProvider: async () => 'tok' });
    assert.equal(res.appended, 1);
    const append = capture.find(c => c.url.includes(':append'));
    assert.ok(append, 'append request issued');
    assert.equal(append.body.values[0][1], 'SUPER_SECRET', 'password column is written');
    assert.equal(append.body.values[0][10], 'zss=COOKIE_OK; ys=YS1', 'session cookie string is written');
    assert.equal(loadSheetConfig(cfg).clearSessionAfterSync, false);
  } finally { b.close(); }
});

test('identity pin resolves a shared gateway host:port to the row matching --city', () => {
  const { resolvePinProxy } = require('../src/cli/planCommands');
  const dir = tmpDir('v12-pin-proxy');
  const proxies = path.join(dir, 'proxies.txt');
  fs.writeFileSync(proxies, [
    'gate.example.net:7777:user-country-us-state-oregon-city-portland-session-a:p',
    'gate.example.net:7777:user-country-us-state-virginia-city-norfolk-session-b:p',
  ].join('\n') + '\n');
  const cfg = loadConfig({ dataDir: dir, proxiesFile: proxies });
  const ctx = { cfg, bridge: new Bridge(path.join(dir, 'bridge.db'), {}), log: noop };
  try {
    const portland = resolvePinProxy(ctx, 'gate.example.net:7777', 'Portland');
    assert.equal(portland.resolved, true);
    assert.match(String(portland.key), /^gate\.example\.net:7777\|/);
    assert.match(String(portland.session), /oregon/i);
    assert.throws(() => resolvePinProxy(ctx, 'gate.example.net:7777', 'New York'), /is in oregon, not new york/i);
  } finally { ctx.bridge.close(); }
});

test('a challenge sentence mentioning "network" is not misclassified as NETWORK_TIMEOUT', () => {
  const { codeOf } = require('../src/core/errors');
  assert.notEqual(codeOf(new Error('unusual traffic from your computer or network')), CODES.NETWORK_TIMEOUT);
  assert.equal(codeOf(new Error('fetch failed')), CODES.NETWORK_TIMEOUT);
  assert.equal(codeOf(new Error('ECONNRESET')), CODES.NETWORK_TIMEOUT);
});

test('doc hashes resolve kv > config > env for both verify and feed', () => {
  const dir = tmpDir('v12-docids');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  const cfg = { observer: {}, timeouts: {}, adapters: { docIds: { verify: 'cfgV', feed: 'cfgF' } } };
  const o = new Observer({ cfg, bridge: b, log: noop });
  try {
    assert.equal(o._docVerify(), 'cfgV');
    assert.equal(o._docFeed(), 'cfgF');
    b.kvSet('yelp:doc_verify', 'kvV');
    b.kvSet('yelp:doc_review_feed', 'kvF');
    assert.equal(o._docVerify(), 'kvV');
    assert.equal(o._docFeed(), 'kvF');
  } finally { b.close(); }
});
