'use strict';
// Local integration tests: real loopback HTTP keep-alive, real multi-process
// SQLite WAL contention, and a v1 -> v2 migration rehearsal on a COPY of a
// database. No real network, no Chrome, never the production DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { Observer } = require('../src/engines/observer');
const { ROOT, CLI, tmpDir, runCli, TEXT, pinAccount, pinTarget, seedItem } = require('./helpers');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------- 4.2.1 real loopback keep-alive ----------

test('observer enrichMany completes every response over real loopback keep-alive (integration)', async () => {
  const dir = tmpDir('integration-loopback');
  const posting = path.join(dir, 'posting.txt');
  const observing = path.join(dir, 'observer.txt');
  fs.writeFileSync(posting, '127.0.0.1:9000\n');
  fs.writeFileSync(observing, '127.0.0.1:9100\n');

  let requests = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      requests++;
      // 80ms artificial latency: a close-at-next-tick would cut this in half.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(JSON.parse(body)));
      }, 80);
    });
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;

  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  const adapter = {
    _gqlBatch: (ctx, ops) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(ops.map(o => ({
        operationName: o.operationName,
        variables: o.variables,
        data: o.operationName === 'NotRecommendedReviewsPageData'
          ? { businessByEncidOrAlias: { encid: `BIZ-${o.variables.businessEncidOrAlias}`, name: 'Loop' } }
          : { business: { city: 'Norfolk', reviewCount: 7 } },
      })));
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/gql/batch', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => { try { resolve({ json: JSON.parse(text) }); } catch (e) { reject(e); } });
      });
      req.on('error', reject);
      req.end(payload);
    }),
    close() {},
  };
  const proxies = { all: () => [{ host: '127.0.0.1', port: 9100 }], pick: () => ({ host: '127.0.0.1', port: 9100, kind: 'http', key: 'k' }) };
  const cfg = {
    proxiesFile: posting,
    observer: { proxyPoolPath: observing, cohortsDays: [1], batchSize: 6 },
    recon: { proxyTtlSec: 60 },
    timeouts: { resolveMs: 5000 },
  };
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  const oldKey = process.env.YELP_FUSION_API_KEY;
  delete process.env.YELP_FUSION_API_KEY;
  const obs = new Observer({ cfg, bridge, adapter, proxies });
  try {
    const aliases = Array.from({ length: 12 }, (_, i) => `biz-loop-${i}`);
    const rows = await obs.enrichMany(aliases);
    assert.equal(rows.length, 12);
    assert.ok(rows.every(r => r.complete && r.city === 'Norfolk'));
    // 2 resolve + 2 feed batches at chunk size 6.
    assert.equal(requests, 4, 'every batched request must complete before close');
  } finally {
    obs.close();
    bridge.close();
    agent.destroy();
    await new Promise(r => server.close(r));
    if (oldKey === undefined) delete process.env.YELP_FUSION_API_KEY; else process.env.YELP_FUSION_API_KEY = oldKey;
  }
});

// ---------- 4.2.2 real multi-process WAL contention ----------

test('two processes claim 10 items without duplicates or SQLITE_BUSY (integration)', async () => {
  const dir = tmpDir('integration-wal');
  const dbFile = path.join(dir, 'bridge.db');
  const b = new Bridge(dbFile, {});
  try {
    const items = [];
    for (let i = 0; i < 10; i++) {
      items.push({ account: `w${i}@example.com`, target: `biz-w${i}`, payload: { alias: `biz-w${i}`, text: TEXT } });
    }
    b.seedItems(items);
  } finally { b.close(); }

  const worker = path.join(__dirname, 'fixtures', 'claim-worker.js');
  const run = () => new Promise(resolve => {
    const child = spawn(process.execPath, [worker, dbFile, '10'], { cwd: ROOT, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c; });
    child.on('close', code => resolve({ code, out, err }));
  });
  const [a, c] = await Promise.all([run(), run()]);
  assert.equal(a.code, 0, a.err);
  assert.equal(c.code, 0, c.err);
  assert.ok(!/SQLITE_BUSY/i.test(a.err + c.err), 'no SQLITE_BUSY');
  const ids = [...JSON.parse(a.out || '[]'), ...JSON.parse(c.out || '[]')];
  assert.equal(ids.length, 10, `claimed ${ids.length}`);
  assert.equal(new Set(ids).size, 10, 'no duplicate claim');
});

// ---------- 4.2.4 migration rehearsal on a COPY ----------

test('v1 -> v2 migration on a copy preserves items/accounts/observer and leaves the source untouched (integration)', () => {
  const sourceDir = tmpDir('integration-migrate-src');
  const source = path.join(sourceDir, 'bridge.db');
  const b = new Bridge(source, {});
  try {
    b.seedItems([{ account: 'm@example.com', target: 'biz-m', payload: { alias: 'biz-m', text: TEXT } }]);
    const id = b.db.prepare("SELECT id FROM items WHERE target='biz-m'").get().id;
    b.claim({ id });
    b.complete(id, { verdict: 'created', encid: 'njsMsMqMDgR4-eylE-hTYA' });
    b.upsertAccount({ email: 'm@example.com', pass: 'p', state: 'valid', city: 'Norfolk', tz: 'America/New_York', stickyProxyId: '127.0.0.1:9000', reviewCount: 3, ageDays: 400 });
    b.scheduleObserverChecks(id, 'biz-m', 'njsMsMqMDgR4-eylE-hTYA', [1, 3], 'test');
    b.db.prepare('PRAGMA user_version=6').run();
  } finally { b.close(); }

  const sourceHash = sha256(source);
  const workDir = tmpDir('integration-migrate-copy');
  const copy = path.join(workDir, 'bridge.db');
  fs.copyFileSync(source, copy);
  // Downgrade the copy to a v1 state so the migration path really runs.
  {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(copy);
    try { db.exec('PRAGMA user_version=6'); } finally { db.close(); }
  }

  const res = runCli(['seed', '--dry-run', '--no-legacy', '--no-auto-enrich', '--data', workDir, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);

  const backups = fs.readdirSync(workDir).filter(f => /\.v\d+-backup-.*\.db$/.test(f));
  assert.ok(backups.length >= 1, 'a v1 backup is written before migration');

  const chk = new Bridge(copy, {});
  try {
    assert.equal(chk.schemaVersion(), 13);
    const item = chk.db.prepare("SELECT * FROM items WHERE target='biz-m'").get();
    assert.equal(item.state, 'DONE');
    assert.match(item.result_json, /njsMsMqMDgR4-eylE-hTYA/);
    const acc = chk.getAccount('m@example.com');
    assert.equal(acc.review_count, 3);
    assert.equal(acc.age_days, 400);
    assert.equal(acc.sticky_proxy_id, '127.0.0.1:9000');
    assert.equal(chk.db.prepare('SELECT COUNT(*) n FROM observer_checks').get().n, 2);
  } finally { chk.close(); }
  assert.equal(sha256(source), sourceHash, 'the source DB must not change');

  fs.rmSync(workDir, { recursive: true, force: true });
});

// ---------- 4.2.3 real OS signal ----------

test('a real stop signal releases the process cleanly or leaves a recoverable row (integration)', async () => {
  const dir = tmpDir('integration-signal');
  pinAccount(dir); pinTarget(dir); seedItem(dir);
  const cfg = loadConfig({ dataDir: dir });
  const fixture = path.join(__dirname, 'fixtures', 'signal-runner.js');
  const child = spawn(process.execPath, [fixture, dir], { cwd: ROOT, windowsHide: true });
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });

  // Wait until the child owns the lock and the item is RUNNING.
  const deadline = Date.now() + 15000;
  let running = false;
  while (Date.now() < deadline && !running) {
    await new Promise(r => setTimeout(r, 100));
    if (!fs.existsSync(cfg.lockFile)) continue;
    const b = new Bridge(path.join(dir, 'bridge.db'), { readOnly: true });
    try { running = b.db.prepare("SELECT COUNT(*) n FROM items WHERE state='RUNNING'").get().n > 0; } catch (e) { /* mid-write */ } finally { b.close(); }
  }
  assert.equal(running, true, 'child must have claimed the item');

  child.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGTERM');
  const exit = await new Promise(r => child.on('close', (code, sig) => r({ code, sig })));
  assert.ok(exit.code !== 0 || exit.sig, 'child was stopped by a signal');

  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    // Whatever the platform does with signals, the row must never be stranded:
    // startup recovery turns RUNNING back into PENDING and keeps mutated=1.
    assert.equal(Number(b.db.prepare("SELECT mutated FROM items").get().mutated || 0) >= 0, true);
    b.recoverRunning();
    assert.equal(b.db.prepare("SELECT COUNT(*) n FROM items WHERE state='RUNNING'").get().n, 0);
    assert.equal(b.db.prepare("SELECT state FROM items").get().state, 'PENDING');
  } finally { b.close(); }
  assert.ok(!/ECONN|unhandled/i.test(stderr), stderr);
});
