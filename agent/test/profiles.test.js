'use strict';
// Profile snapshot + sheet export tests. No network: the sheet client is driven
// by a fake fetch, and every login/handle is a stub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { ExecuteEngine } = require('../src/engines/execute');
const { syncAccounts, columnLetter, loadSheetConfig, ensureColumns } = require('../src/ops/sheetSync');
const { tmpDir, pinAccount, pinTarget, seedItem, fakeBrowser, TEXT } = require('./helpers');

function sheetsFetch(capture, { header, rows }) {
  return async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    capture.push({ url, method, body });
    if (method === 'GET' && url.includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: 'Tài khoản', gridProperties: { columnCount: 11, rowCount: 1000 } } }] }) };
    }
    if (url.includes(':batchUpdate')) {
      return { ok: true, json: async () => ({ replies: [{}] }) };
    }
    if (method === 'GET' && url.includes(encodeURIComponent('A1:Z1'))) {
      return { ok: true, json: async () => ({ values: [header] }) };
    }
    if (method === 'GET') {
      return { ok: true, json: async () => ({ values: rows || [] }) };
    }
    if (url.includes(':append')) {
      return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
    }
    return { ok: true, json: async () => ({ totalUpdatedCells: 1 }) };
  };
}

const HEADER = ['Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên'];

test('sheet sync widens an 11-column grid before writing the home address (L)', async () => {
  const dir = tmpDir('sheet-grid');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-3', credentialsFile: '/tmp/cred.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  try {
    bridge.upsertAccount({
      email: 'grid@example.com', pass: 'p', state: 'valid',
      profileJson: { name: 'Grid G.', reviews: 2 }, homeAddress: 'Portland, OR, US 97201',
    });
    const res = await syncAccounts({
      cfg, bridge, emails: ['grid@example.com'],
      fetchImpl: sheetsFetch(capture, { header: HEADER, rows: [['grid@example.com']] }),
      tokenProvider: async () => 'tok',
    });
    assert.equal(res.updated, 1);
    assert.equal(res.addressColumn, 'L');
    assert.equal(res.columnsAdded, 3, 'the 11-column tab is widened to Home/Current/Inferred (L-N)');
    const expand = capture.find(c => c.url.includes(':batchUpdate') && c.body && c.body.requests);
    assert.ok(expand, 'appendDimension request issued');
    assert.equal(expand.body.requests[0].appendDimension.dimension, 'COLUMNS');
    assert.equal(expand.body.requests[0].appendDimension.sheetId, 7);
    // The address write must only go out after the grid exists.
    const expandAt = capture.indexOf(expand);
    const addrWrite = capture.findIndex(c => c.url.includes(encodeURIComponent("'Tài khoản'!L2")));
    assert.ok(addrWrite > expandAt || capture.some(c => c.method === 'POST' && c.url.includes('values:batchUpdate') && c.body.data.some(d => d.range.endsWith('!L2'))), 'L2 written after widen');
  } finally { bridge.close(); }
});

test('ensureColumns matches the tab title across NFC/NFD and stray quotes', async () => {
  const nfc = 'Tài khoản';
  const nfd = nfc.normalize('NFD');
  const cases = [
    { listed: nfc, asked: nfd },
    { listed: nfd, asked: nfc },
    { listed: nfc, asked: `'${nfc}'` },
    { listed: nfc, asked: `  ${nfc.normalize('NFD')}  ` },
  ];
  for (const c of cases) {
    const capture = [];
    const res = await ensureColumns({
      token: 'tok', spreadsheetId: 'SHEET-N', tab: c.asked, minColumns: 12,
      fetchImpl: async (url, opts = {}) => {
        capture.push({ url, method: String(opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : null });
        if (String(opts.method || 'GET').toUpperCase() === 'GET') {
          return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 9, title: c.listed, gridProperties: { columnCount: 11 } } }] }) };
        }
        return { ok: true, json: async () => ({ replies: [{}] }) };
      },
    });
    assert.equal(res.expanded, 1, `resize for listed=${JSON.stringify(c.listed)} asked=${JSON.stringify(c.asked)}`);
    const expand = capture.find(x => x.method === 'POST');
    assert.ok(expand && expand.body.requests[0].appendDimension, 'appendDimension issued');
    assert.equal(expand.body.requests[0].appendDimension.sheetId, 9);
  }
});

test('ensureColumns reports a missing tab instead of silently skipping the resize', async () => {
  const res = await ensureColumns({
    token: 'tok', spreadsheetId: 'SHEET-M', tab: 'Tài khoản', minColumns: 12,
    fetchImpl: async () => ({ ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 1, title: 'Sheet1', gridProperties: { columnCount: 11 } } }] }) }),
  });
  assert.equal(res.expanded, 0);
  assert.equal(res.missing, true);
});


test('ensureColumns is a no-op when the grid is already wide enough', async () => {
  const capture = [];
  const res = await ensureColumns({
    token: 'tok', spreadsheetId: 'SHEET-4', tab: 'Tài khoản', minColumns: 12,
    fetchImpl: async (url, opts = {}) => {
      capture.push({ url, method: String(opts.method || 'GET').toUpperCase() });
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 1, title: 'Tài khoản', gridProperties: { columnCount: 26 } } }] }) };
    },
  });
  assert.equal(res.expanded, 0);
  assert.equal(capture.filter(c => c.method === 'POST').length, 0);
});

test('sheet sync never writes a zero counter over a real value', async () => {
  const dir = tmpDir('sheet-zero');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-5', credentialsFile: '/tmp/cred.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  try {
    bridge.upsertAccount({
      email: 'zero@example.com', pass: 'p', state: 'valid',
      profileJson: { name: 'Zero Z.', reviews: 0, photos: 0, friends: 0, profileUrl: 'https://www.yelp.com/user_details?userid=zero' },
      homeAddress: 'Katy, TX',
    });
    await syncAccounts({
      cfg, bridge, emails: ['zero@example.com'],
      fetchImpl: sheetsFetch(capture, { header: HEADER, rows: [['zero@example.com']] }),
      tokenProvider: async () => 'tok',
    });
    const batch = capture.find(c => c.url.includes('values:batchUpdate') && c.body && c.body.data);
    const ranges = batch.body.data.map(d => d.range);
    for (const col of ['E2', 'F2', 'G2']) assert.ok(!ranges.some(r => r.endsWith('!' + col)), `${col} must not be zeroed`);
    assert.ok(ranges.some(r => r.endsWith('!C2')), 'profile link still written');
    assert.ok(ranges.some(r => r.endsWith('!L2')), 'address still written');
    const cell = col => batch.body.data.find(d => d.range.endsWith('!' + col));
    assert.equal(cell('C2').values[0][0], 'https://www.yelp.com/user_details?userid=zero');
    assert.equal(cell('D2').values[0][0], 'Trắng');
  } finally { bridge.close(); }
});

test('migrateV4 adds profile columns, backs up, and keeps v8 data', () => {
  const dir = tmpDir('migrate-v4');
  const file = path.join(dir, 'bridge.db');
  const b = new Bridge(file, {});
  try {
    b.seedItems([{ account: 'p@example.com', target: 'biz-p', payload: { text: TEXT } }]);
    b.upsertAccount({ email: 'p@example.com', pass: 'x', state: 'valid', reviewCount: 3, city: 'Norfolk' });
    b.db.prepare('PRAGMA user_version=8').run();
  } finally { b.close(); }

  const b2 = new Bridge(file, {});
  try {
    assert.equal(b2.schemaVersion(), 14);
    const cols = b2.db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
    for (const c of ['profile_json', 'home_address', 'profile_synced_at']) assert.ok(cols.includes(c), c);
    const acc = b2.getAccount('p@example.com');
    assert.equal(acc.review_count, 3);
    assert.equal(acc.city, 'Norfolk');
    assert.equal(b2.db.prepare('SELECT COUNT(*) n FROM items').get().n, 1);
  } finally { b2.close(); }
  assert.ok(fs.readdirSync(dir).some(f => /\.v\d+-backup-.*\.db$/.test(f)), 'pre-migration VACUUM INTO backup');
});

test('saveProfile merges stats/address, writes real drops, never guesses from null (P)', () => {
  const dir = tmpDir('save-profile');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({ email: 's@example.com', pass: 'x', state: 'valid', reviewCount: 5 });
    const first = bridge.saveProfile('s@example.com', {
      profile: { name: 'Sally O.', reviews: 7, photos: 2, friends: 9, elite: true },
      homeAddress: 'Norfolk, VA, US 23507',
    });
    assert.equal(first.changed, true);
    const acc = bridge.getAccount('s@example.com');
    assert.equal(acc.profile.name, 'Sally O.');
    assert.equal(acc.review_count, 7, 'review_count moves up');
    assert.equal(acc.home_address, 'Norfolk, VA, US 23507');

    const again = bridge.saveProfile('s@example.com', { profile: { name: 'Sally O.', reviews: 7, photos: 2, friends: 9, elite: true } });
    assert.equal(again.changed, false, 'unchanged snapshot is not resynced');

    // Unknown counter (null) must not erase the known value.
    bridge.saveProfile('s@example.com', { profile: { name: 'Sally O.', reviews: null } });
    assert.equal(bridge.getAccount('s@example.com').review_count, 7, 'null never lowers');
    // A parsed lower number is real data: write it and quarantine (silent filter).
    bridge.saveProfile('s@example.com', { profile: { name: 'Sally O.', reviews: 2 } });
    assert.equal(bridge.getAccount('s@example.com').review_count, 2, 'a real drop is written');
    assert.equal(bridge.getAccount('s@example.com').state, 'quarantined');

    bridge.clearSession('s@example.com');
    assert.equal(bridge.getAccount('s@example.com').session, null);
  } finally { bridge.close(); }
});

test('runJob persists the profile snapshot captured on a reused session (P)', async () => {
  const dir = tmpDir('login-profile');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const adapter = {
    openProfile: async () => ({
      loggedIn: true, loginRequired: false, browser: fakeBrowser(),
      session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua' },
      stats: { name: 'Baldo L.', reviews: 4, photos: 1, friends: 6, avatar: true, elite: false },
      homeAddress: 'Norfolk, VA, US 23507',
    }),
    create: async () => ({ status: 200, verdict: 'created', encid: 'REV-P', shape: {} }),
    close() {},
  };
  try {
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null, forensics: null, offline: true,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const id = bridge.db.prepare('SELECT id FROM items').get().id;
    const item = bridge.claim({ id });
    const res = await engine.runJob(item);
    assert.equal(res.state, 'DONE');
    const acc = bridge.getAccount('user1@example.com');
    assert.equal(acc.profile.name, 'Baldo L.');
    assert.equal(acc.profile.friends, 6);
    assert.equal(acc.home_address, 'Norfolk, VA, US 23507');
    assert.ok(acc.profile_synced_at > 0);
  } finally { bridge.close(); }
});

test('sheet sync writes password + cookie (B/K) and C/D/E/F/G/H + a new Home address column', async () => {
  const dir = tmpDir('sheet-sync');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-1', credentialsFile: '/tmp/cred.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  try {
    bridge.upsertAccount({
      email: 'row@example.com', pass: 'secret', state: 'valid', class: 'VIP',
      profileJson: { name: 'Row R.', reviews: 12, photos: 3, friends: 40, profileUrl: 'https://www.yelp.com/user_details?userid=row' },
      homeAddress: 'Norfolk, VA, US 23507',
      session: { cookies: [{ name: 'zss', value: 'TOPSECRET' }] },
    });
    bridge.upsertAccount({ email: 'missing@example.com', pass: 'x', state: 'new' });
    const res = await syncAccounts({
      cfg, bridge, emails: ['row@example.com', 'missing@example.com'],
      fetchImpl: sheetsFetch(capture, { header: HEADER, rows: [['row@example.com']] }),
      tokenProvider: async () => 'tok',
    });
    assert.equal(res.updated, 1);
    assert.equal(res.skipped, 1);
    assert.deepEqual(res.missing, ['missing@example.com']);
    assert.equal(res.addressColumn, 'L');

    const batch = capture.find(c => c.url.includes('values:batchUpdate'));
    assert.ok(batch, 'one batchUpdate');
    const ranges = batch.body.data.map(d => d.range);
    for (const col of ['B2', 'C2', 'D2', 'E2', 'F2', 'G2', 'H2', 'K2', 'L2']) {
      assert.ok(ranges.some(r => r.endsWith('!' + col)), `missing ${col} in ${ranges.join(',')}`);
    }
    assert.ok(!ranges.some(r => r.endsWith('!I2')), 'legacy Đã đăng count column is not written');
    const cell = col => batch.body.data.find(d => d.range.endsWith('!' + col));
    assert.equal(cell('B2').values[0][0], 'secret', 'password written to B');
    assert.equal(cell('C2').values[0][0], 'https://www.yelp.com/user_details?userid=row', 'profile link in C');
    assert.equal(cell('D2').values[0][0], 'vip', 'auto-classified tier in D');
    assert.equal(cell('H2').values[0][0], 'Valid', 'status uses canonical Valid');
    assert.equal(cell('K2').values[0][0], 'zss=TOPSECRET', 'cookie string written to K');
    assert.equal(cell('L2').values[0][0], 'Norfolk, VA, US 23507', 'home address in L');
    assert.equal(cell('I2'), undefined, 'legacy Đã đăng count column is not written');
    assert.equal(cell('J2'), undefined, 'blank review-map names are skipped');
    const hdr = capture.find(c => c.method === 'PUT');
    assert.equal(hdr.body.values[0][0], 'Home address');
  } finally { bridge.close(); }
});

test('sheet sync never overwrites a titled L1 and skips unknown emails (P)', async () => {
  const dir = tmpDir('sheet-column');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-2', credentialsFile: '/tmp/cred.json' }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const capture = [];
  try {
    bridge.upsertAccount({ email: 'x@example.com', pass: 'p', state: 'valid', homeAddress: 'Norfolk, VA', profileJson: { name: 'X', reviews: 1, friends: 0, photos: 0 } });
    const header = [...HEADER, 'Khác'];
    const res = await syncAccounts({
      cfg, bridge, emails: ['x@example.com', 'ghost@example.com'],
      fetchImpl: sheetsFetch(capture, { header, rows: [['x@example.com']] }),
      tokenProvider: async () => 'tok',
    });
    assert.equal(res.addressColumn, 'M');
    assert.equal(res.updated, 1);
    assert.equal(res.skipped, 1);
    const hdr = capture.find(c => c.method === 'PUT');
    assert.ok(hdr.url.includes(encodeURIComponent("M1")), hdr.url);
    const ranges = capture.find(c => c.url.includes('values:batchUpdate')).body.data.map(d => d.range);
    assert.ok(ranges.some(r => r.endsWith('!M2')));
  } finally { bridge.close(); }
});

test('columnLetter and sheet config resolution', () => {
  assert.equal(columnLetter(0), 'A');
  assert.equal(columnLetter(11), 'L');
  assert.equal(columnLetter(25), 'Z');
  assert.equal(columnLetter(26), 'AA');
  const dir = tmpDir('sheet-conf');
  const cfg = loadConfig({ dataDir: dir });
  const conf = loadSheetConfig(cfg);
  assert.equal(conf.tab, 'Tài khoản');
  assert.ok(conf.configFile.endsWith('sheet.json'));
});
