'use strict';
// Nexium posting driver unit tests: MCP/REST client shapes, mapping store,
// profile creation/adoption, startup URL parsing and session-failure policy.
// No real Nexium / browser / network: fake localhost HTTP server only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers');
const { Bridge } = require('../src/state/bridge');
const { load: loadConfig } = require('../src/core/config');
const { CODES } = require('../src/core/errors');
const nx = require('../src/browser/nexium');
const nxProfiles = require('../src/browser/nexiumProfiles');

function jsonResult(id, obj, isError = false) {
  return {
    jsonrpc: '2.0', id,
    result: { content: [{ type: 'text', text: JSON.stringify(obj) }], isError },
  };
}

test('posting driver facade selects Nexium by default and keeps legacy GPMLogin selectable', () => {
  const posting = require('../src/browser/posting');
  const dir = tmpDir('nx-driver');
  const cfg = loadConfig({ dataDir: dir });
  assert.equal(cfg.posting.driver, 'nexium');
  assert.equal(posting.isManaged(cfg), true);
  assert.equal(posting.moduleFor(cfg), nx);
  assert.equal(posting.profilesFor(cfg), nxProfiles);
  const legacy = { posting: { driver: 'gpmlogin' }, gpmlogin: { mappingFile: path.join(dir, 'legacy.json') } };
  assert.equal(posting.driverOf(legacy), 'gpmlogin');
  assert.equal(posting.moduleFor(legacy), require('../src/browser/gpmlogin'));
  const local = { posting: { driver: 'local' } };
  assert.equal(posting.isManaged(local), false);
});

test('NexiumClient: MCP handshake, token header, JSON text results and redacted tool errors', async () => {
  const dir = tmpDir('nx-mcp');
  const token = 'nxm-secret-test-token';
  const tokenFile = path.join(dir, 'nexium.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      seen.push({ header: req.headers['x-nexium-token'], secFetch: req.headers['sec-fetch-mode'], method: j.method, name: j.params && j.params.name });
      if (j.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'nexium-mcp', version: '1.1.22' }, capabilities: {} } }));
        return;
      }
      if (j.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      if (j.method === 'tools/call' && j.params.name === 'nexium_profile_list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonResult(j.id, { items: [{ id: 'p1', name: 'u@example.com' }], total: 1, limit: 100, offset: 0 })));
        return;
      }
      if (j.method === 'tools/call' && j.params.name === 'nexium_profile_start') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonResult(j.id, { ok: false, detail: `bad launch with ${token}` }, true)));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'not found' } }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.nexium.url = `http://127.0.0.1:${port}/mcp`;
    cfg.nexium.tokenFile = tokenFile;
    const client = new nx.NexiumClient(cfg);
    const info = await client.init();
    assert.equal(info.serverInfo.name, 'nexium-mcp');
    const list = await client.callTool('nexium_profile_list', { limit: 1 });
    assert.equal(list.total, 1);
    assert.equal(list.items[0].id, 'p1');
    assert.equal(seen[0].header, token);
    assert.equal(seen[0].secFetch, undefined, 'must not send browser Sec-Fetch-* headers');
    await assert.rejects(client.callTool('nexium_profile_start', { profile_id: 'p1' }), (e) => {
      assert.equal(e.code, CODES.GPM_INFRA);
      assert.equal(e.meta.toolFailure, true);
      assert.equal(e.message.includes(token), false, 'token must be redacted from errors');
      return true;
    });
    await client.close();
  } finally { await new Promise(r => server.close(r)); }
});

test('nexium profile flow: create/adopt via MCP, parse ws_url, PATCH proxy via REST', async () => {
  const dir = tmpDir('nx-profile');
  const cfg = { nexium: { mappingFile: path.join(dir, 'profiles.json'), startTimeoutMs: 5000 } };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const calls = [];
  const restCalls = [];
  const store = new Map();
  const client = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'nexium_profile_list') {
        const q = String(args.q || '').toLowerCase();
        const items = [...store.values()].filter(p => p.name.toLowerCase() === q);
        return { items, total: items.length, limit: 100, offset: 0 };
      }
      if (name === 'nexium_profile_create') {
        const id = `nx-${store.size + 1}`;
        const p = { id, name: args.name, proxy_raw: args.proxy_raw || '' };
        store.set(id, p);
        return { id, name: args.name, status: 'stopped' };
      }
      if (name === 'nexium_profile_start') {
        return { id: args.profile_id, status: 'running', ws_url: `ws://127.0.0.1:1/pipe/${args.profile_id}/tok`, transport: 'zero-port-pipe' };
      }
      if (name === 'nexium_profile_stop') return { id: args.profile_id, ok: true, status: 'stopped' };
      throw new Error('unexpected tool ' + name);
    },
    async rest(method, apiPath, body) {
      restCalls.push({ method, apiPath, body });
      return { ok: true };
    },
  };
  const created = await nx.ensureProfile(client, cfg, 'user@example.com', log, 'h.example:1000:u-secret:p-secret');
  assert.equal(created.profileId, 'nx-1');
  assert.equal(created.last_proxy_hash, require('../src/core/util').sha1('h.example:1000:u-secret:p-secret'));
  assert.equal(calls[0].name, 'nexium_profile_list');
  assert.equal(calls[1].name, 'nexium_profile_create');
  assert.equal(calls[1].args.proxy_raw, 'h.example:1000:u-secret:p-secret');
  // Mapping entry short-circuits lookup on next call.
  const again = await nx.ensureProfile(client, cfg, 'user@example.com', log);
  assert.equal(again.profileId, 'nx-1');
  assert.equal(calls.length, 2);
  // Adopt an existing Nexium profile with the same email as name.
  store.set('nx-adopt', { id: 'nx-adopt', name: 'adopt@example.com' });
  const adopted = await nx.ensureProfile(client, cfg, 'adopt@example.com', log);
  assert.equal(adopted.profileId, 'nx-adopt');
  assert.equal(adopted.status, 'idle');
  // Start returns the pipe websocket URL and uses the Nexium tool name/args.
  const started = await nx.startOnce(client, cfg, created);
  assert.match(started.wsUrl, /^ws:\/\/127\.0\.0\.1:1\/pipe\/nx-1\//);
  const startCall = calls.find(c => c.name === 'nexium_profile_start');
  assert.equal(startCall.args.profile_id, 'nx-1');
  assert.equal(startCall.args.enable_cdp, true);
  assert.equal(startCall.args.transport, 'pipe');
  assert.equal(startCall.args.allow_network_sniffer, true);
  // Proxy update goes through REST PATCH (MCP has no update-profile tool).
  await nx.updateProfileProxy(client, 'nx-1', 'new.example:2000:u:p');
  assert.deepEqual(restCalls[0], { method: 'PATCH', apiPath: '/api/v1/profiles/nx-1', body: { proxy_raw: 'new.example:2000:u:p' } });
});

test('NexiumClient.rest: PATCH profile proxy against the local REST endpoint', async () => {
  const dir = tmpDir('nx-rest');
  const token = 'nxm-rest-token';
  const tokenFile = path.join(dir, 'nexium.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, token: req.headers['x-nexium-token'], body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.nexium.url = `http://127.0.0.1:${port}/mcp`;
    cfg.nexium.tokenFile = tokenFile;
    const client = new nx.NexiumClient(cfg);
    await client.rest('PATCH', '/api/v1/profiles/p1', { proxy_raw: 'h:1:u:p' });
    assert.deepEqual(seen[0], { method: 'PATCH', url: '/api/v1/profiles/p1', token, body: { proxy_raw: 'h:1:u:p' } });
  } finally { await new Promise(r => server.close(r)); }
});

test('Nexium openProfileForPosting: no session source reports exact message and never contacts Nexium', async () => {
  const dir = tmpDir('nx-nosession');
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.nexium.url = 'http://127.0.0.1:1/mcp';
    cfg.nexium.mappingFile = path.join(dir, 'profiles.json');
    const logs = [];
    const log = { info() {}, warn: (ev, d) => logs.push({ ev, d }), error() {}, debug() {} };
    await assert.rejects(
      nx.openProfileForPosting({ cfg, bridge, log, account: { email: 'x@example.com', state: 'valid' }, proxy: null, sheetReader: async () => null }),
      (e) => e.code === CODES.GPM_SESSION_FAILED && e.message === cfg.nexium.sessionFailureMessage && /nexium/i.test(e.message),
    );
    assert.equal(logs.some(l => l.ev === 'gpm_session_failed'), true);
  } finally { bridge.close(); }
});

test('RawWebSocket: handshake without Origin/extensions, text frames and masking work against the Nexium pipe contract', async () => {
  const net = require('net');
  const crypto = require('crypto');
  const { RawWebSocket } = require('../src/browser/rawWs');
  const seen = { headers: null, clientText: null };
  const sockets = new Set();
  const server = net.createServer(sock => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let upgraded = false;
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        const head = buf.subarray(0, i).toString('utf8');
        buf = buf.subarray(i + 4);
        const lines = head.split('\r\n');
        seen.headers = lines.slice(1).map(l => l.split(':')[0].trim().toLowerCase());
        const keyLine = lines.find(l => /^sec-websocket-key:/i.test(l)) || '';
        const key = keyLine.slice(keyLine.indexOf(':') + 1).trim();
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        upgraded = true;
        // server text frame (unmasked): {"ok":true}
        const p = Buffer.from('{"ok":true}');
        sock.write(Buffer.concat([Buffer.from([0x81, p.length]), p]));
      }
      if (upgraded && buf.length >= 2) {
        const b1 = buf[1]; const len = b1 & 0x7f;
        if ((b1 & 0x80) && buf.length >= 6 + len) {
          const mask = buf.subarray(2, 6);
          const data = Buffer.from(buf.subarray(6, 6 + len));
          for (let k = 0; k < data.length; k++) data[k] ^= mask[k % 4];
          seen.clientText = data.toString('utf8');
          // echo back unmasked
          sock.write(Buffer.concat([Buffer.from([0x81, data.length]), data]));
        }
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const c = new RawWebSocket(`ws://127.0.0.1:${port}/pipe/p1/tok`, { timeoutMs: 3000 });
    // Listener must be attached before the handshake completes: the server may
    // coalesce 101 + first frame into one TCP segment.
    const firstMsg = new Promise((resolve, reject) => {
      c.addEventListener('message', ev => resolve(ev.data), { once: true });
      c.addEventListener('error', ev => reject(new Error(ev.message || 'ws error')), { once: true });
    });
    await new Promise((resolve, reject) => {
      c.addEventListener('open', () => resolve(undefined), { once: true });
      c.addEventListener('error', ev => reject(new Error(ev.message || 'ws error')), { once: true });
    });
    const msg = await firstMsg;
    assert.equal(msg, '{"ok":true}');
    const echoed = await new Promise(resolve => {
      c.addEventListener('message', ev => resolve(ev.data), { once: true });
      c.send('{"id":1,"method":"Target.getTargets"}');
    });
    assert.equal(echoed, '{"id":1,"method":"Target.getTargets"}');
    assert.equal(seen.clientText, '{"id":1,"method":"Target.getTargets"}');
    assert.equal(seen.headers.includes('origin'), false, 'no Origin header');
    assert.equal(seen.headers.includes('sec-websocket-extensions'), false, 'no extensions header');
    c.close();
  } finally {
    for (const s of sockets) { try { s.destroy(); } catch (e) { /* ignore */ } }
    await new Promise(r => server.close(r));
  }
});

test('nexium CLI status works against a fake MCP server and reports reachability', async () => {
  const dir = tmpDir('nx-status');
  const tokenFile = path.join(dir, 'nexium.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'nx-status-token' }));
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      if (req.url.startsWith('/api/v1/health')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '1.1.22', data_dir: dir }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (j.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { serverInfo: { name: 'nexium-mcp', version: '1.1.22' }, capabilities: {} } }));
        return;
      }
      if (j.method === 'tools/call' && j.params.name === 'nexium_profile_list') {
        res.end(JSON.stringify(jsonResult(j.id, { items: [], total: 7, limit: 1, offset: 0 })));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: {} }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = loadConfig({ dataDir: dir });
    cfg.nexium.url = `http://127.0.0.1:${port}/mcp`;
    cfg.nexium.tokenFile = tokenFile;
    cfg.nexium.mappingFile = path.join(dir, 'profiles.json');
    const s = await nx.status(cfg, { timeoutMs: 3000 });
    assert.equal(s.reachable, true);
    assert.equal(s.profilesTotal, 7);
    assert.equal(s.mapped, 0);
    assert.equal(s.server.version, '1.1.22');
  } finally { await new Promise(r => server.close(r)); }
});
