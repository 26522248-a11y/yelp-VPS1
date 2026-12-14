'use strict';
// P0 hardening tests: the six fixes that must never regress because each one
// either burns a healthy proxy, restarts Chrome mid-submit, leaks PII, or lets
// an LLM tell through into the text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { ProxyPool } = require('../src/state/proxies');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { syncAccounts } = require('../src/ops/sheetSync');
const gen = require('../src/core/genReview');
const { tmpDir, pinAccount, runCli, ROOT } = require('./helpers');

test('two LINK misses count as one strike and a success clears the soft counter', () => {
  const pool = new ProxyPool({ items: [{ key: 'h:1', u: '1.2.3.4:1' }] });
  const px = { key: 'h:1' };
  pool.report(px, false, 'LINK');
  assert.equal(pool.health['h:1'].fail, 0, 'one LINK miss is not a strike');
  assert.equal(pool.health['h:1'].linkFail, 1);
  pool.report(px, false, 'LINK');
  assert.equal(pool.health['h:1'].fail, 1, 'two LINK misses become one strike');
  assert.equal(pool.health['h:1'].linkFail, 0);
  pool.report(px, true, '200');
  assert.equal(pool.health['h:1'].fail, 0, 'success clears strikes');
  assert.equal(pool.health['h:1'].linkFail, 0, 'success clears the soft counter');
  for (let i = 0; i < 6; i++) pool.report(px, false, 'LINK');
  assert.ok(pool.health['h:1'].until > Date.now(), 'six LINK misses still cool the exit down');
});

test('weekly recycle aborts without restarting when pause is not confirmed', () => {
  const ps = fs.readFileSync(path.join(ROOT, 'agent', 'ops', 'weekly-recycle.ps1'), 'utf8');
  assert.match(ps, /\$LASTEXITCODE/, 'pause exit code must be checked');
  assert.match(ps, /Test-Paused/, 'pause must be confirmed by status');
  assert.ok(
    ps.indexOf('Test-Paused') < ps.indexOf('Restart-Service'),
    'the pause check must run before the service restart',
  );
  assert.match(ps, /leaving service untouched/);
});

test('profiles masks email and home address unless --reveal is passed', () => {
  const dir = tmpDir('p0-profiles');
  pinAccount(dir, 'alice@example.com', { homeAddress: 'Norfolk, VA, US 23507' });
  const masked = runCli(['profiles', '--json', '--data', dir]);
  assert.equal(masked.status, 0);
  const row = masked.json.data.rows[0];
  assert.ok(row, 'row present');
  assert.equal(row.email, 'a***@example.com');
  assert.equal(row.homeAddress, '[hidden]');
  assert.ok(!/alice@example\.com/.test(masked.stdout), 'raw email must not reach stdout');
  const revealed = runCli(['profiles', '--json', '--reveal', '--data', dir]);
  assert.equal(revealed.json.data.rows[0].email, 'alice@example.com');
  assert.equal(revealed.json.data.rows[0].homeAddress, 'Norfolk, VA, US 23507');
});

test('sheet sync can omit the home address column', async () => {
  const dir = tmpDir('p0-sheet');
  const cfg = loadConfig({ dataDir: dir });
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    bridge.upsertAccount({
      email: 's@example.com', pass: 'p', state: 'valid',
      profileJson: { name: 'S', reviews: 2 }, homeAddress: 'Katy, TX',
    });
    cfg.sheet.configFile = path.join(dir, 'sheet.json');
    fs.writeFileSync(cfg.sheet.configFile, JSON.stringify({ spreadsheetId: 'SHEET-P0', credentialsFile: '/tmp/x.json' }));
    const capture = [];
    const fetchImpl = async (url, opts = {}) => {
      const method = String(opts.method || 'GET').toUpperCase();
      capture.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.includes('fields=sheets')) {
        return { ok: true, json: async () => ({ sheets: [{ properties: { sheetId: 7, title: 'Tài khoản', gridProperties: { columnCount: 12, rowCount: 100 } } }] }) };
      }
      if (url.includes(':batchUpdate')) return { ok: true, json: async () => ({ replies: [{}] }) };
      if (url.includes(encodeURIComponent('A1:Z1'))) {
        return { ok: true, json: async () => ({ values: [['email', 'pass', 'name', 'class', 'reviews', 'photos', 'friends', 'state', 'posted', 'map', 'session']] }) };
      }
      if (url.includes(':append')) return { ok: true, json: async () => ({ updates: { updatedRows: 1 } }) };
      return { ok: true, json: async () => ({ values: [['s@example.com']] }) };
    };
    await syncAccounts({
      cfg, bridge, emails: ['s@example.com'], includeAddress: false,
      fetchImpl, tokenProvider: async () => 'tok',
    });
    assert.ok(!capture.some(c => /!L\d/.test(c.url)), 'no address cell is written');
  } finally { bridge.close(); }
});

test('autoRatingWeights must sum to 1 and only use 4/5', () => {
  const dir = tmpDir('p0-weights');
  const write = (name, yaml) => { const f = path.join(dir, name); fs.writeFileSync(f, yaml); return f; };
  const partial = write('partial.yaml', 'agent:\n  seed:\n    autoRatingWeights:\n      "4": 0.5\n      "5": 0.3\n');
  const badSum = loadConfig({ configPath: partial, dataDir: tmpDir('p0-weights-a') });
  assert.ok(badSum.errors.some(e => /sum to 1\.0/.test(e)), 'sum mismatch is reported');
  const third = write('third.yaml', 'agent:\n  seed:\n    autoRatingWeights:\n      "3": 0.1\n      "4": 0.9\n');
  assert.throws(() => loadConfig({ configPath: third, dataDir: tmpDir('p0-weights-b') }),
    /unknown key: agent\.seed\.autoRatingWeights\.3/);
});

test('genReview blocks dashes, not-only, adjective stacks and monotone sentence runs', () => {
  const valid = 'We walked in around seven and the room was already about half full that night. '
    + 'The server came by after a couple of minutes and took the whole order. '
    + 'Everything arrived hot and the portions were a little bigger than we expected. '
    + 'We asked for extra sauce and it showed up without anyone making a face. '
    + 'The bill came to about forty dollars and felt fair for the neighborhood. '
    + 'Overall a solid weeknight dinner and I would go back again. Worth it.';
  assert.equal(gen.validate(valid, { styleName: 'standard' }).ok, true, JSON.stringify(gen.validate(valid, { styleName: 'standard' })));
  const dash = valid.replace('about half full', 'about half—mostly local—full');
  assert.equal(gen.validate(dash, { styleName: 'standard' }).reason, 'dash');
  const notOnly = valid.replace('Worth it.', 'It was not only fast but also cheap.');
  assert.equal(gen.validate(notOnly, { styleName: 'standard' }).reason, 'not_only');
  const stacked = valid.replace('and the room was already about half full', 'and the room was friendly clean professional');
  assert.equal(gen.validate(stacked, { styleName: 'standard' }).reason, 'adjective_stack');
  const monotone = 'We walked in around seven and the room was already about half full that night. '
    + 'The server came by after a couple of minutes and took the whole order. '
    + 'Everything arrived hot and the portions were a little bigger than we expected. '
    + 'We asked for extra sauce and it showed up without anyone making a face. '
    + 'The bill came to about forty dollars and felt fair for the neighborhood. '
    + 'Overall a solid weeknight dinner and I would go back again.';
  assert.equal(gen.validate(monotone, { styleName: 'standard' }).reason, 'monotone_sentences');
  assert.match(gen.sysFor('standard', 5), /em dash/);
  assert.match(gen.sysFor('standard', 5), /not only/);
});

test('observerReport.byTarget counts distinct encids, not D1/D3/D7 rows', () => {
  const dir = tmpDir('p0-bytarget');
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.scheduleObserverChecks('i1', 'biz-1', 'E1', [1, 3], 'tag');
    b.scheduleObserverChecks('i2', 'biz-1', 'E2', [1], 'tag');
    const rows = b.db.prepare("SELECT id, review_encid FROM observer_checks ORDER BY review_encid, cohort_day").all();
    for (const r of rows) {
      b.completeObserverCheck(r.id, {
        bucket: r.review_encid === 'E1' ? 'notRecommended' : 'recommended',
        rawStatus: 'checked',
      });
    }
    const report = b.observerReport({ limit: 10 });
    const t = report.byTarget.find(x => x.alias === 'biz-1');
    assert.equal(t.distinctEncids, 2, 'E1 and E2');
    assert.equal(t.distinctFiltered, 1, 'E1 counts once across D1 and D3');
    assert.equal(t.checked, 3);
    assert.equal(t.lastBucket, 'notRecommended');
    assert.ok(!/alice@|@example\.com/.test(JSON.stringify(report)), 'no PII in byTarget');
  } finally { b.close(); }
});
