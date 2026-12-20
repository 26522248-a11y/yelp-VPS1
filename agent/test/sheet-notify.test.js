'use strict';
// Coverage for the two owner-facing additions:
//   1. a newly valid account is appended to the existing "Tài khoản" tab
//      (A-L format, only state=valid, never a duplicate),
//   2. review_done / review_nr Telegram payloads and the reviewOnly filter.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { load: loadConfig } = require('../src/core/config');
const { Bridge } = require('../src/state/bridge');
const { syncAccounts, statusForAccount, usedStatusAt, formatUsedCountdown, USED_COOLDOWN_MS } = require('../src/ops/sheetSync');
const { send, reviewDoneText, reviewAlreadyText, reviewNrText, reviewRemovedText, reviewLink } = require('../src/ops/notify');
const { tmpDir } = require('./helpers');

const HEADER = [
  'Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh',
  'Bạn bè', 'Trạng thái', 'Đã đăng', 'Đã review map', 'Phiên', 'Home address',
];

test('syncAccounts appends a missing valid account in the existing A-L layout', async () => {
  const dir = tmpDir('sheet-valid-append');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({
    spreadsheetId: 'SHEET-VALID', credentialsFile: '/tmp/not-used.json',
  }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const appended = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
    }
    if (u.includes(':append')) {
      appended.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
    }
    if (method === 'GET' && u.includes('!A1:Z1')) return { ok: true, json: async () => ({ values: [HEADER] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [] }) };
    return { ok: true, json: async () => ({ replies: [{}] }) };
  };
  try {
    bridge.upsertAccount({
      email: 'valid@example.com', pass: 'pw-valid', state: 'valid',
      profileJson: { name: 'Valid Name', reviews: 9, photos: 2, friends: 4, profileUrl: 'https://www.yelp.com/user_details?userid=valid' },
      homeAddress: 'Katy, TX',
      session: { cookies: [{ name: 'zss', value: 'COOKIE' }] },
      reviewCount: 3,
    });
    bridge.upsertAccount({
      email: 'dead@example.com', pass: 'pw-dead', state: 'dead',
      profileJson: { name: 'Dead Name' }, homeAddress: 'Katy, TX',
    });
    const res = await syncAccounts({
      cfg, bridge, emails: ['valid@example.com', 'dead@example.com'],
      append: true, onlyValid: true, fetchImpl, tokenProvider: async () => 'tok',
    });
    assert.equal(res.appended, 1, 'only the valid account becomes a new row');
    assert.equal(res.skipped, 1, 'the dead account is not appended');
    assert.deepEqual(res.missing, ['dead@example.com']);
    assert.equal(appended.length, 1);
    const row = appended[0].values[0];
    assert.equal(row[0], 'valid@example.com');
    assert.equal(row[1], 'pw-valid');
    assert.equal(row[2], 'https://www.yelp.com/user_details?userid=valid');
    assert.equal(row[3], 'vip', 'D auto-classified');
    assert.equal(row[4], 9);
    assert.equal(row[5], 2);
    assert.equal(row[6], 4);
    assert.equal(row[7], 'Valid');
    assert.equal(row[8], null, 'legacy Đã đăng count column is dropped');
    assert.equal(row[9], '', 'review map stays blank with no mapped reviews');
    assert.equal(row[10], 'zss=COOKIE');
    assert.equal(row[11], 'Katy, TX');
    assert.ok(Number(bridge.getAccount('valid@example.com').profile.sheetSyncedAt) > 0, 'row is marked synced');
  } finally { bridge.close(); }
});

test('syncAccounts updates J (Đã review map) on an existing row', async () => {
  const dir = tmpDir('sheet-j-update');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({
    spreadsheetId: 'SHEET-J', credentialsFile: '/tmp/not-used.json',
  }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let batch = null;
  const fetchImpl = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
    }
    if (u.includes('values:batchUpdate')) {
      batch = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ replies: [{}] }) };
    }
    if (method === 'GET' && u.includes('!A1:Z1')) return { ok: true, json: async () => ({ values: [HEADER] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [['j@example.com']] }) };
    return { ok: true, json: async () => ({}) };
  };
  try {
    bridge.upsertAccount({
      email: 'j@example.com', pass: 'pw', state: 'valid',
      profileJson: { name: 'J', reviews: 5, photos: 1, friends: 2, profileUrl: 'https://www.yelp.com/user_details?userid=j' },
      reviewCount: 7,
    });
    bridge.upsertTarget({ alias: 'biz-j', name: 'Cafe J', biz: 'BIZJ' });
    bridge.recordReview({ account: 'j@example.com', target: 'biz-j', verdict: 'created', postedAt: Date.now() });
    await syncAccounts({ cfg, bridge, emails: ['j@example.com'], fetchImpl, tokenProvider: async () => 'tok' });
    const byRange = Object.fromEntries((batch && batch.data || []).map(d => [d.range.split('!')[1], d.values[0][0]]));
    assert.equal(byRange.J2, 'Cafe J', 'J lists mapped business names');
    assert.equal(byRange.I2, undefined, 'legacy Đã đăng count column is no longer written');
    assert.match(String(byRange.H2), /^Used \(còn 5d 0h\)$/, 'status is Used with a 5-day countdown once a review was created');
  } finally { bridge.close(); }
});

test('syncReviewRows creates the Bài đăng tab and writes status/link/text row', async () => {
  const { syncReviewRows, REVIEW_HEADERS } = require('../src/ops/sheetSync');
  const dir = tmpDir('sheet-review-tab');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({
    spreadsheetId: 'SHEET-REVIEW', credentialsFile: '/tmp/not-used.json',
  }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  let created = false;
  const added = [];
  const appended = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('fields=sheets')) {
      const sheets = created
        ? [{ properties: { sheetId: 9, title: cfg.sheet.reviewTab, gridProperties: { columnCount: 9, rowCount: 1000 } } }]
        : [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 12, rowCount: 100 } } }];
      return { ok: true, json: async () => ({ sheets }) };
    }
    if (u.includes(':batchUpdate') && opts.body) {
      const body = JSON.parse(opts.body);
      if (body.requests && body.requests[0] && body.requests[0].addSheet) {
        added.push(body);
        created = true;
        return { ok: true, json: async () => ({ replies: [{ addSheet: { properties: { sheetId: 9 } } }] }) };
      }
      return { ok: true, json: async () => ({ replies: [{}] }) };
    }
    if (u.includes(':append')) {
      appended.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
    }
    if (method === 'GET' && u.includes('!A1:I1')) return { ok: true, json: async () => ({ values: [] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [] }) };
    return { ok: true, json: async () => ({ replies: [{}] }) };
  };
  try {
    bridge.recordReview({
      account: 'rev@example.com', target: 'biz-rev', biz: 'BIZ-REV', encid: 'ENC-REV',
      rating: 4, text: 'A real review body', verdict: 'created', postedAt: Date.UTC(2026, 11, 14, 10, 30),
    });
    const res = await syncReviewRows({
      cfg, bridge, rows: [{ encid: 'ENC-REV', bucket: 'notRecommended', checkedAt: Date.UTC(2026, 11, 15, 9) }],
      fetchImpl, tokenProvider: async () => 'tok',
    });
    assert.equal(res.appended, 1);
    assert.equal(added.length, 1, 'missing review tab is created');
    assert.deepEqual(added[0].requests[0].addSheet.properties.title, cfg.sheet.reviewTab);
    assert.equal(appended.length, 1);
    const row = appended[0].values[0];
    assert.deepEqual(REVIEW_HEADERS, ['alias', 'account', 'rating', 'encid', 'trạng thái', 'posted_at', 'bucket', 'checked_at', 'link']);
    assert.equal(row[0], 'biz-rev');
    assert.equal(row[1], 'rev@example.com');
    assert.equal(row[2], 4);
    assert.equal(row[3], 'ENC-REV');
    assert.equal(row[4], 'notRecommended');
    assert.match(row[5], /^2026-12-14T10:30:00\.000Z$/);
    assert.equal(row[6], 'notRecommended');
    assert.match(row[7], /^2026-12-15T09:00:00\.000Z$/);
    assert.equal(row[8], 'https://www.yelp.com/biz/biz-rev?hrid=ENC-REV');
  } finally { bridge.close(); }
});

test('review notification text carries alias/account/rating/encid/link/text for every event', () => {
  const link = reviewLink('biz-a', 'ENC-1');
  assert.equal(link, 'https://www.yelp.com/biz/biz-a?hrid=ENC-1');
  const base = {
    alias: 'biz-a', name: 'Quán A', account: 'a@example.com', rating: 5,
    encid: 'ENC-1', text: 'The pho was great and the staff were fast.', at: '2026-12-14T10:30:00.000Z',
  };
  for (const [text, marker] of [
    [reviewDoneText(base), /REVIEW ĐÃ ĐĂNG/],
    [reviewAlreadyText(base), /REVIEW ĐÃ CÓ/],
    [reviewNrText({ ...base, bucket: 'notRecommended', prevBucket: 'recommended' }), /REVIEW BỊ ĐẨY NR/],
    [reviewRemovedText({ ...base, bucket: 'removed', prevBucket: 'notRecommended' }), /REVIEW BỊ XOÁ/],
  ]) {
    assert.match(text, marker);
    assert.match(text, /Quán A \(biz-a\)/);
    assert.match(text, /a@example\.com/);
    assert.match(text, /5★/);
    assert.match(text, /ENC-1/);
    assert.match(text, /https:\/\/www\.yelp\.com\/biz\/biz-a\?hrid=ENC-1/);
    assert.match(text, /The pho was great/);
  }
  const nr = reviewNrText({ ...base, bucket: 'notRecommended', prevBucket: 'recommended' });
  assert.match(nr, /notRecommended/);
  assert.match(nr, /recommended/);
});

test('notify send uses payload.text and reviewOnly suppresses infrastructure events', async () => {
  const dir = tmpDir('notify-text');
  const calls = [];
  const prevFetch = global.fetch;
  const prevHook = process.env.AGENT_TEST_NOTIFY_HOOK;
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body || '{}') });
    return { ok: true };
  };
  process.env.AGENT_TEST_NOTIFY_HOOK = 'https://hook.test/agent';
  const cfg = {
    dataDir: dir,
    alerting: {
      enabled: true, reviewOnly: true,
      webhookEnv: 'AGENT_TEST_NOTIFY_HOOK',
      telegramTokenEnv: 'AGENT_TEST_NOTIFY_TOKEN',
      telegramChatEnv: 'AGENT_TEST_NOTIFY_CHAT',
      dedupeSec: 900,
    },
  };
  try {
    const ok = await send(cfg, 'review_done', { key: 'review_done:E1', text: 'XIN CHÀO OWNER' });
    assert.equal(ok.webhook, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.text, 'XIN CHÀO OWNER');

    const blocked = await send(cfg, 'daemon_started', { key: 'review_only_test', text: 'must not send' });
    assert.equal(blocked.skipped, 'review_only');
    assert.equal(calls.length, 1, 'non-review event never reaches the wire');
  } finally {
    global.fetch = prevFetch;
    if (prevHook === undefined) delete process.env.AGENT_TEST_NOTIFY_HOOK;
    else process.env.AGENT_TEST_NOTIFY_HOOK = prevHook;
  }
});

test('Used status shows a 5-day countdown and flips to Valid after the window', () => {
  const nowMs = 1_800_000_000_000;
  assert.equal(USED_COOLDOWN_MS, 5 * 24 * 60 * 60 * 1000);
  assert.equal(statusForAccount({ state: 'valid' }, { count: 0 }, nowMs), 'Valid');
  assert.equal(statusForAccount({ state: 'valid' }, { count: 1, lastPostedAt: nowMs }, nowMs), 'Used (còn 5d 0h)');
  assert.equal(statusForAccount({ state: 'valid' }, { count: 1, lastPostedAt: nowMs - 24 * 3600 * 1000 }, nowMs), 'Used (còn 4d 0h)');
  assert.equal(statusForAccount({ state: 'valid' }, { count: 1, lastPostedAt: nowMs - 5 * 24 * 3600 * 1000 }, nowMs), 'Valid');
  assert.equal(statusForAccount({ state: 'dead' }, { count: 1, lastPostedAt: nowMs }, nowMs), 'Sai pass');
  assert.equal(formatUsedCountdown(90 * 60 * 1000), '1h 30m');
  assert.equal(usedStatusAt(nowMs - 3 * 24 * 3600 * 1000, nowMs), 'Used (còn 2d 0h)');
});

test('syncAccounts is diff-only by default and forceAll rewrites every cell', async () => {
  const dir = tmpDir('sheet-diff-only');
  const cfg = loadConfig({ dataDir: dir });
  cfg.sheet.configFile = path.join(dir, 'sheet.json');
  fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({
    spreadsheetId: 'SHEET-DIFF', credentialsFile: '/tmp/not-used.json',
  }));
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const HEADERS = [
    'Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè',
    'Trạng thái', 'Phiên', 'Home address', 'Current location', 'Inferred address', 'Đã review map',
  ];
  let sheetRow = ['d@example.com'];
  const batches = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url));
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('fields=sheets')) {
      return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: cfg.sheet.tab, gridProperties: { columnCount: 15, rowCount: 100 } } }] }) };
    }
    if (u.includes('values:batchUpdate')) {
      batches.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ replies: [{}] }) };
    }
    if (method === 'GET' && u.includes('!A1:Z1')) return { ok: true, json: async () => ({ values: [HEADERS] }) };
    if (method === 'GET') return { ok: true, json: async () => ({ values: [sheetRow] }) };
    return { ok: true, json: async () => ({}) };
  };
  const colIndex = (letters) => letters.split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  try {
    bridge.upsertAccount({
      email: 'd@example.com', pass: 'pw', state: 'valid',
      profileJson: { name: 'D', reviews: 5, photos: 1, friends: 2, profileUrl: 'https://www.yelp.com/user_details?userid=d' },
      reviewCount: 7,
    });
    bridge.upsertTarget({ alias: 'biz-d', name: 'Cafe D', biz: 'BIZD' });
    bridge.recordReview({ account: 'd@example.com', target: 'biz-d', verdict: 'created', postedAt: Date.now() + 60000 });
    const first = await syncAccounts({ cfg, bridge, emails: ['d@example.com'], fetchImpl, tokenProvider: async () => 'tok' });
    assert.ok(first.changedCells > 0 && batches.length === 1);
    sheetRow = Array(HEADERS.length).fill('');
    sheetRow[0] = 'd@example.com';
    for (const d of batches[0].data) {
      const m = /![A-Z]+(\d+)$/.exec(d.range);
      if (m && Number(m[1]) === 2) {
        const letters = /!([A-Z]+)\d+$/.exec(d.range)[1];
        sheetRow[colIndex(letters)] = d.values[0][0];
      }
    }
    const second = await syncAccounts({ cfg, bridge, emails: ['d@example.com'], fetchImpl, tokenProvider: async () => 'tok' });
    assert.equal(batches.length, 1, 'unchanged row causes no batchUpdate');
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 1);
    assert.equal(second.changedCells, 0);
    const forced = await syncAccounts({ cfg, bridge, emails: ['d@example.com'], forceAll: true, fetchImpl, tokenProvider: async () => 'tok' });
    assert.equal(batches.length, 2, 'forceAll writes even unchanged cells');
    assert.ok(forced.changedCells > 0);
    assert.equal(forced.forceAll, true);
  } finally { bridge.close(); }
});
