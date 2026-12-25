'use strict';
// Nexium driver for the review-posting flow.
// Node <-> Nexium through the local MCP Streamable HTTP endpoint
// (default http://127.0.0.1:19996/mcp, header X-Nexium-Token). The browser is
// opened by Nexium; this module only receives the CDP websocket URL and wraps
// it in a handle compatible with the Yelp submit methods.
//
// No password login here: the posting flow must reuse a live Yelp session
// seeded from DB / Sheet / precheck ledger. Failures on that path are reported
// with the configured message and the item stays PENDING.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { AppError, CODES } = require('../core/errors');
const { now, sha1, sleep } = require('../core/util');
const { proxyToUrl } = require('../net/proxyUrl');
const profiles = require('./nexiumProfiles');
const seedMod = require('./sessionSeed');
const shared = require('./gpmlogin');
const { RawWebSocket } = require('./rawWs');

const DEFAULT_SESSION_MESSAGE = 'đăng nhập qua nexium bằng session không thành công';
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };
const ROOT = profiles.ROOT;
const {
  attachFirst, setupLane, checkSessionWithSeed, readTimezone, canonTz,
  expectedTimezone, storedSession, captureCookies, redact, rawProxyOf,
} = shared;

function conf(cfg) {
  const n = (cfg && cfg.nexium) || {};
  return {
    url: n.url || 'http://127.0.0.1:19996/mcp',
    tokenHeader: n.tokenHeader || 'X-Nexium-Token',
    tokenEnv: n.tokenEnv || 'NEXIUM_TOKEN',
    tokenFile: n.tokenFile || 'agent/data/nexium.json',
    mappingFile: n.mappingFile || 'agent/data/nexium-profiles.json',
    startTimeoutMs: Math.max(2000, Number(n.startTimeoutMs || 90000)),
    stopTimeoutMs: Math.max(1000, Number(n.stopTimeoutMs || 10000)),
    sessionFailureMessage: n.sessionFailureMessage || DEFAULT_SESSION_MESSAGE,
    sheetFallback: n.sheetFallback || 'on-missing',
    precheckLedgerFallback: n.precheckLedgerFallback !== false,
    engagementDays: Array.isArray(n.engagementDays) ? n.engagementDays : [1, 3, 5, 7],
    transport: n.transport || 'pipe',
    enableCdp: n.enableCdp !== false,
    preferTcpCdp: n.preferTcpCdp === true,
    allowNetworkSniffer: n.allowNetworkSniffer !== false,
  };
}

function tokenOf(cfg) {
  const c = conf(cfg);
  const env = process.env[c.tokenEnv];
  if (env && String(env).trim()) return String(env).trim();
  const file = path.isAbsolute(c.tokenFile) ? c.tokenFile : path.resolve(ROOT, c.tokenFile);
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof j === 'string' && j.trim()) return j.trim();
    if (j && (j.token || j.apiKey) && String(j.token || j.apiKey).trim()) return String(j.token || j.apiKey).trim();
  } catch (e) { /* missing token file */ }
  return '';
}

function sessionFailure(cfg, email, detail, source, tried) {
  const msg = conf(cfg).sessionFailureMessage;
  const err = new AppError(CODES.GPM_SESSION_FAILED, msg, { email, detail: detail || null, source: source || null, tried: tried || null });
  /** @type {any} */ (err).detail = detail || null;
  /** @type {any} */ (err).source = source || null;
  return err;
}

// Redact the configured token as well as the generic Bearer/token patterns.
function scrub(cfg, text) {
  let s = String(text == null ? '' : text);
  const tok = tokenOf(cfg);
  if (tok && tok.length >= 6) s = s.split(tok).join('***');
  return redact(s);
}

function restBaseOf(mcpUrl) {
  const raw = String(mcpUrl || 'http://127.0.0.1:19996/mcp');
  return raw.replace(/\/mcp\/?$/i, '');
}

// ---------------------------------------------------------------- MCP client
// NOTE: uses node:http(s) instead of global fetch. The Nexium MCP server
// rejects requests carrying browser-like Sec-Fetch-* headers (403), and
// undici's fetch always adds `sec-fetch-mode: cors`. A plain http request with
// only the token/content headers is accepted.
class NexiumClient {
  constructor(cfg, log = null, opts = {}) {
    this.cfg = cfg;
    this.c = conf(cfg);
    this.log = log;
    this.token = tokenOf(cfg);
    this.sessionId = null;
    this.rpcId = 0;
    this.timeoutMs = Math.max(500, Number((opts && opts.timeoutMs) || this.c.startTimeoutMs || 20000));
  }

  _headers(extra = {}) {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      [this.c.tokenHeader]: this.token,
      ...extra,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }

  _request(method, urlStr, bodyObj, timeoutMs = this.timeoutMs, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const lib = u.protocol === 'https:' ? https : http;
      const body = bodyObj == null ? null : JSON.stringify(bodyObj);
      const headers = this._headers(extraHeaders);
      if (body != null) headers['content-length'] = Buffer.byteLength(body);
      const req = lib.request({
        protocol: u.protocol, hostname: u.hostname, port: u.port || undefined,
        path: u.pathname + u.search, method, headers,
      }, res => {
        const sid = res.headers['mcp-session-id'];
        if (sid) this.sessionId = String(sid);
        let text = '';
        res.setEncoding('utf8');
        res.on('data', d => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, text }));
      });
      req.setTimeout(Math.max(200, Number(timeoutMs) || 10000), () => req.destroy(new Error('request timeout')));
      req.on('error', reject);
      if (body != null) req.write(body);
      req.end();
    });
  }

  async _mcp(payload, timeoutMs = this.timeoutMs) {
    let res;
    try {
      res = await this._request('POST', this.c.url, payload, timeoutMs);
    } catch (e) {
      throw new AppError(CODES.GPM_INFRA, `Nexium MCP unreachable: ${scrub(this.cfg, (e && e.message) || e)}`, { transport: true });
    }
    if (res.status < 200 || res.status >= 300) {
      const err = new AppError(CODES.GPM_INFRA, `Nexium MCP HTTP ${res.status}: ${scrub(this.cfg, res.text)}`, { transport: res.status >= 500, httpStatus: res.status });
      /** @type {any} */ (err).httpStatus = res.status;
      throw err;
    }
    let body = null;
    try { body = JSON.parse(res.text); } catch (e) {
      const line = String(res.text || '').split(/\r?\n/).find(l => l.startsWith('data:'));
      if (line) { try { body = JSON.parse(line.slice(5).trim()); } catch (x) { /* ignore */ } }
    }
    if (!body || typeof body !== 'object') {
      throw new AppError(CODES.GPM_INFRA, `Nexium MCP invalid response: ${scrub(this.cfg, res.text)}`, { transport: true });
    }
    return body;
  }

  async init() {
    if (!this.token) throw new AppError(CODES.GPM_INFRA, 'Nexium token is not configured (NEXIUM_TOKEN or agent/data/nexium.json)');
    let body = null;
    for (let attempt = 0; ; attempt++) {
      try {
        body = await this._mcp({
          jsonrpc: '2.0', id: ++this.rpcId, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'yelp-agent', version: '1' } },
        }, Math.min(15000, this.timeoutMs));
        break;
      } catch (e) {
        if (attempt < 2) { await sleep(300 * (attempt + 1)); continue; }
        throw e;
      }
    }
    if (!body || body.error || !body.result) {
      throw new AppError(CODES.GPM_INFRA, `Nexium MCP initialize failed: ${scrub(this.cfg, JSON.stringify(body))}`, { transport: true });
    }
    // Best effort notification; servers that do not need it answer 202/204/400.
    try {
      await this._request('POST', this.c.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, 5000);
    } catch (e) { /* ignore */ }
    return body.result;
  }

  async callTool(name, args = {}, attempt = 0) {
    if (!this.token) throw new AppError(CODES.GPM_INFRA, 'Nexium token is not configured (NEXIUM_TOKEN or agent/data/nexium.json)');
    const payload = { jsonrpc: '2.0', id: ++this.rpcId, method: 'tools/call', params: { name, arguments: args || {} } };
    let body;
    try {
      body = await this._mcp(payload);
    } catch (e) {
      const httpStatus = Number((e && (e.httpStatus || (e.meta && e.meta.httpStatus))) || 0);
      if (attempt < 1 && (httpStatus === 400 || httpStatus === 404)) {
        this.sessionId = null;
        await this.init();
        return this.callTool(name, args, attempt + 1);
      }
      const transport = !!(e && e.meta && e.meta.transport);
      if (transport && name !== 'nexium_profile_create' && attempt < 2) {
        this.sessionId = null;
        await sleep(400 * (attempt + 1));
        try { await this.init(); } catch (x) { /* next loop attempt surfaces it */ }
        return this.callTool(name, args, attempt + 1);
      }
      throw e;
    }
    if (body.error) {
      const err = new AppError(CODES.GPM_INFRA, `Nexium ${name} RPC error: ${scrub(this.cfg, body.error.message || JSON.stringify(body.error))}`);
      /** @type {any} */ (err).toolFailure = true;
      err.meta.toolFailure = true;
      throw err;
    }
    const result = body.result || {};
    let parsed = null;
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      parsed = result.structuredContent;
    } else {
      const txt = (result.content || []).map(x => x && x.text).filter(Boolean).join('') || '';
      if (txt) {
        try { parsed = JSON.parse(txt); } catch (e) { parsed = { message: txt }; }
      }
    }
    if (result.isError) {
      const msg = (parsed && (parsed.detail || parsed.message || parsed.error))
        || (result.content || []).map(x => x && x.text).filter(Boolean).join(' ').slice(0, 200)
        || 'tool error';
      const err = new AppError(CODES.GPM_INFRA, `Nexium ${name} error: ${scrub(this.cfg, typeof msg === 'string' ? msg : JSON.stringify(msg))}`);
      /** @type {any} */ (err).toolFailure = true;
      err.meta.toolFailure = true;
      throw err;
    }
    if (parsed && typeof parsed === 'object' && parsed.ok === false && (parsed.detail || parsed.message)) {
      const err = new AppError(CODES.GPM_INFRA, `Nexium ${name} failed: ${scrub(this.cfg, parsed.detail || parsed.message)}`);
      /** @type {any} */ (err).toolFailure = true;
      err.meta.toolFailure = true;
      throw err;
    }
    return parsed == null ? { success: true, data: null, message: 'OK' } : parsed;
  }

  // REST helper for the one operation the MCP tool surface lacks: changing a
  // profile's proxy after creation (PATCH /api/v1/profiles/{id}).
  async rest(method, apiPath, bodyObj = null, timeoutMs = this.timeoutMs) {
    if (!this.token) throw new AppError(CODES.GPM_INFRA, 'Nexium token is not configured (NEXIUM_TOKEN or agent/data/nexium.json)');
    const url = restBaseOf(this.c.url) + apiPath;
    let res;
    try {
      res = await this._request(method, url, bodyObj, timeoutMs, { accept: 'application/json' });
    } catch (e) {
      throw new AppError(CODES.GPM_INFRA, `Nexium REST unreachable: ${scrub(this.cfg, (e && e.message) || e)}`, { transport: true });
    }
    let data = null;
    try { data = res.text ? JSON.parse(res.text) : null; } catch (e) { data = { message: res.text }; }
    if (res.status < 200 || res.status >= 300) {
      const msg = (data && (data.detail || data.message)) || res.text;
      throw new AppError(CODES.GPM_INFRA, `Nexium REST ${method} ${apiPath} HTTP ${res.status}: ${scrub(this.cfg, typeof msg === 'string' ? msg : JSON.stringify(msg))}`, { httpStatus: res.status });
    }
    return data;
  }

  async close() {
    if (!this.sessionId) return;
    try {
      await this._request('DELETE', this.c.url, null, 3000);
    } catch (e) { /* best effort */ }
    this.sessionId = null;
  }
}

// ---------------------------------------------------------------- CDP handle
// Same raw-CDDP-over-WebSocket handle contract as the GPMLogin driver, pointed
// at Nexium's pipe websocket (ws_url returned by nexium_profile_start).

/**
 * @param {string} wsUrl
 * @param {{ profileId?: string, stopFn?: Function, timeoutMs?: number }} [opts]
 */
async function connectHandle(wsUrl, { profileId, stopFn, timeoutMs = 15000 } = {}) {
  // Node's global WebSocket cannot connect to Nexium's pipe (extra handshake
  // headers/extensions get rejected); use the minimal RFC6455 client instead.
  const ws = new RawWebSocket(wsUrl, { timeoutMs });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cdp open timeout')), timeoutMs);
    const done = () => { clearTimeout(t); resolve(undefined); };
    ws.addEventListener('open', done, { once: true });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('cdp open error')); }, { once: true });
  }).catch(e => { try { ws.close(); } catch (x) {} throw new AppError(CODES.GPM_INFRA, `Nexium CDP connect failed: ${e.message}`, { transport: true }); });

  let id = 0;
  const pend = new Map();
  const listeners = new Map();
  const evPending = new Set();
  const live = new Set();
  const abortPending = () => {
    for (const [mid, fn] of [...pend.entries()]) {
      pend.delete(mid);
      try { fn({ error: { message: 'cdp connection closed' } }); } catch (e) { /* ignore */ }
    }
    for (const fn of [...evPending]) { evPending.delete(fn); try { fn(null); } catch (e) { /* ignore */ } }
  };
  ws.addEventListener('close', abortPending);
  ws.addEventListener('error', abortPending);
  ws.addEventListener('message', ev => {
    let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch (x) { return; }
    if (m.method) {
      const set = listeners.get(m.method);
      if (set) for (const fn of [...set]) { try { fn(m.params, m.sessionId); } catch (x) { /* listener errors are not fatal */ } }
    }
    if (m.id && pend.has(m.id)) {
      const fn = pend.get(m.id);
      pend.delete(m.id);
      fn(m);
    }
  });
  const send = (method, params, sid) => new Promise(resolve => {
    if (!ws || ws.readyState !== 1) return resolve({ error: { message: 'cdp connection closed' } });
    const mid = ++id;
    const timer = setTimeout(() => { if (pend.has(mid)) { pend.delete(mid); resolve({ error: { message: 'cdp send timeout' } }); } }, 45000);
    if (timer.unref) timer.unref();
    pend.set(mid, (m) => { clearTimeout(timer); resolve(m); });
    try {
      ws.send(JSON.stringify({ id: mid, method, params: params || {}, ...(sid ? { sessionId: sid } : {}) }));
    } catch (e) {
      clearTimeout(timer);
      pend.delete(mid);
      resolve({ error: { message: String((e && e.message) || e) } });
    }
  });
  const sendS = (lane, method, params) => send(method, params, lane && lane.sid);
  const on = (method, fn) => {
    const set = listeners.get(method) || new Set();
    set.add(fn);
    listeners.set(method, set);
    return () => { try { set.delete(fn); } catch (e) { /* ignore */ } };
  };
  const ev = (lane, expression) => new Promise(resolve => {
    let done = false;
    let timer = null;
    const finish = v => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      evPending.delete(finish);
      clearTimeout(outer);
      resolve(v == null ? null : v);
    };
    evPending.add(finish);
    const outer = setTimeout(() => finish(null), 45000);
    if (outer.unref) outer.unref();
    sendS(lane, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      .then(m => {
        const v = m && m.result && m.result.result ? m.result.result.value : null;
        finish(v);
      })
      .catch(() => finish(null));
  });

  // First page target (Nexium opens on about:blank).
  let first = null;
  for (let k = 0; k < 80 && !first; k++) {
    const t = await send('Target.getTargets');
    const pg = t && t.result && (t.result.targetInfos || []).find(x => x.type === 'page');
    if (pg) first = pg.targetId;
    else await sleep(150);
  }
  if (!first) {
    try { ws.close(); } catch (e) { /* ignore */ }
    if (stopFn) { try { await stopFn(); } catch (e) { /* ignore */ } }
    throw new AppError(CODES.GPM_INFRA, 'Nexium CDP: no page target', { transport: true });
  }

  let closed = false;
  let closePromise = null;
  const handle = {
    driver: 'nexium',
    profileId: profileId || null,
    ws,
    first,
    live,
    ref: {},
    send,
    sendS,
    on,
    ev,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (closed) return;
        closed = true;
        try { if (stopFn) await stopFn(); } catch (e) { /* stop failures are logged by stopFn */ }
        try { if (ws.readyState === 1) ws.close(); } catch (e) { /* already closed */ }
        await sleep(50);
      })();
      return closePromise;
    },
  };
  return handle;
}

// ---------------------------------------------------------------- profile flow

function listItems(r) {
  if (Array.isArray(r)) return r;
  if (r && Array.isArray(r.items)) return r.items;
  if (r && Array.isArray(r.profiles)) return r.profiles;
  if (r && r.data && Array.isArray(r.data.items)) return r.data.items;
  if (r && r.data && Array.isArray(r.data)) return r.data;
  return [];
}

async function findProfileByName(client, name) {
  const r = await client.callTool('nexium_profile_list', { q: String(name), limit: 100 });
  const list = listItems(r);
  const want = String(name).trim().toLowerCase();
  return list.find(p => p && String(p.name || '').trim().toLowerCase() === want) || null;
}

async function createProfile(client, cfg, name, proxyRaw = '') {
  const args = { name, os_platform: 'Windows 11' };
  if (proxyRaw) args.proxy_raw = proxyRaw;
  const r = await client.callTool('nexium_profile_create', args);
  const d = (r && r.data && typeof r.data === 'object') ? r.data : (r || {});
  const id = d.id || d.profile_id || (d.profile && d.profile.id);
  if (!id) throw new AppError(CODES.GPM_INFRA, 'Nexium profile_create returned no id');
  return { id, name: d.name || name, raw: d };
}

async function updateProfileProxy(client, profileId, proxyRaw) {
  return client.rest('PATCH', `/api/v1/profiles/${encodeURIComponent(profileId)}`, { proxy_raw: proxyRaw || '' });
}

async function ensureProfile(client, cfg, email, log, proxyRaw = '') {
  const entry = profiles.getEntry(cfg, email);
  if (entry && entry.profileId) return entry;
  const found = await findProfileByName(client, email);
  if (found) {
    const saved = profiles.putEntry(cfg, email, {
      profileId: found.id, name: found.name || email, group_id: found.group_id || found.group_name || null,
      status: 'idle', ownerPid: null,
    });
    log.info('gpm_profile_adopted', { email, profileId: found.id, driver: 'nexium' });
    return saved;
  }
  const created = await createProfile(client, cfg, email, proxyRaw);
  const saved = profiles.putEntry(cfg, email, {
    profileId: created.id, name: created.name, status: 'idle', ownerPid: null,
    ...(proxyRaw ? { last_proxy_hash: sha1(proxyRaw) } : {}),
  });
  log.info('gpm_profile_created', { email, profileId: created.id, driver: 'nexium' });
  return saved;
}

function stampNow() {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

function unwrapStart(r) {
  if (r && r.data && typeof r.data === 'object' && !r.ws_url && !r.id) return r.data;
  return r || {};
}

async function startOnce(client, cfg, entry) {
  const c = conf(cfg);
  const r = await client.callTool('nexium_profile_start', {
    profile_id: entry.profileId,
    enable_cdp: c.enableCdp,
    prefer_tcp_cdp: c.preferTcpCdp,
    transport: c.transport,
    // The Yelp submit flow listens to Network.responseReceived; Nexium blocks
    // Network.enable unless packet capture is explicitly opted in.
    allow_network_sniffer: c.allowNetworkSniffer,
  });
  const d = unwrapStart(r);
  const wsUrl = d.ws_url || d.wsUrl || d.websocket_debugging_url || d.websocketDebuggingUrl || d.ws_endpoint || d.pipe_ws_url || d.pipeWsUrl;
  if (!wsUrl) {
    if (d.already_running) return { alreadyRunning: true, wsUrl: null, port: null };
    throw new AppError(CODES.GPM_INFRA, 'Nexium profile_start returned no CDP websocket url');
  }
  return { wsUrl, port: d.debug_port || d.remote_debugging_port || d.bridge_port || null, raw: d };
}

async function safeStop(client, profileId) {
  try { await client.callTool('nexium_profile_stop', { profile_id: profileId }); } catch (e) { /* best effort */ }
}

async function startWithRetry(client, cfg, email, entry, log, proxyRaw = '', proxyHash = null) {
  let lastErr = null;
  let fails = 0;
  for (let i = 0; i < 10; i++) {
    try {
      const st = await startOnce(client, cfg, entry);
      if (st.wsUrl) return st;
      // Already-running without a fresh ws url: stop and start again.
      await safeStop(client, entry.profileId);
      await sleep(600);
    } catch (e) {
      lastErr = e;
      if (e && e.meta && e.meta.transport) throw e; // Nexium itself is down
      const emsg = String((e && e.message) || '');
      if (/ProxyCheckFailed|proxy check|invalid proxy|proxy.*(failed|rejected)/i.test(emsg)) {
        throw new AppError(CODES.GPM_INFRA, `Nexium proxy check failed: ${scrub(cfg, emsg)}`, { proxy: true });
      }
      if (/already running|already_running|in use|ProfileInUse/i.test(emsg)) {
        await sleep(700);
        continue;
      }
      if (/Upstream launch did not establish|active Zero-Port Pipe CDP session|No active CDP session|CDP RPC/i.test(emsg)) {
        throw new AppError(CODES.GPM_INFRA, `Nexium launch failed: ${scrub(cfg, emsg)}`, { upstream: true });
      }
      fails++;
      if (log) log.warn('gpm_start_failed', { email, profileId: entry.profileId, attempt: fails, err: scrub(cfg, emsg), driver: 'nexium' });
      if (fails >= 3) break;
      await sleep(500);
    }
  }
  if (lastErr && lastErr.code === CODES.GPM_INFRA) throw lastErr;
  throw new AppError(CODES.GPM_INFRA, `Nexium profile start failed after retries: ${scrub(cfg, (lastErr && lastErr.message) || lastErr || 'unknown')}`);
}

// Open the Nexium profile for one posting job and prove the seeded session is
// live. Throws GPM_SESSION_FAILED (configured message) for any session problem
// and GPM_INFRA / GPM_TZ_MISMATCH for platform problems. Never logs cookies.
async function openProfileForPosting({ cfg, bridge, log, account, proxy, exitGeo = null, sheetReader = null }) {
  const email = String(account.email || '').trim();
  const c = conf(cfg);
  const allowSheet = c.sheetFallback !== 'off' && typeof sheetReader === 'function';
  const allowPrecheck = !(cfg && cfg.nexium && cfg.nexium.precheckLedgerFallback === false);
  let candidate = null;
  try {
    candidate = await seedMod.resolveSessionCandidate({ bridge, email, acc: account, allowSheet, sheetReader, allowPrecheck });
  } catch (e) {
    if (e && e.sheetReadError) {
      log.warn('gpm_session_failed', { email, source: 'sheet', reason: 'sheet_read_failed', detail: scrub(cfg, e.message), driver: 'nexium' });
      throw sessionFailure(cfg, email, 'sheet_read_failed', 'sheet', ['db', 'sheet']);
    }
    throw e;
  }
  if (!candidate) {
    log.warn('gpm_session_failed', { email, reason: 'no_session_source', tried: ['db', 'sheet', 'precheck'], driver: 'nexium' });
    throw sessionFailure(cfg, email, 'no_session_source', null, ['db', 'sheet', 'precheck']);
  }

  const client = new NexiumClient(cfg, log);
  await client.init();
  const proxyUrl = proxy ? proxyToUrl(proxy) : '';
  const proxyRaw = rawProxyOf(proxy);
  const proxyHash = sha1(proxyRaw || 'direct');
  let entry = await ensureProfile(client, cfg, email, log, proxyRaw);
  if (proxyRaw) {
    if (entry.last_proxy_hash !== proxyHash) {
      await updateProfileProxy(client, entry.profileId, proxyRaw);
      entry = profiles.putEntry(cfg, email, { last_proxy_hash: proxyHash });
    }
  } else if (entry.last_proxy_hash && entry.last_proxy_hash !== proxyHash) {
    // Proxy was removed: clear it on the profile as well.
    await updateProfileProxy(client, entry.profileId, '');
    entry = profiles.putEntry(cfg, email, { last_proxy_hash: proxyHash });
  }

  let handle = null;
  let stopped = false;
  const currentProfileId = entry.profileId;
  const stopProfile = async () => {
    if (stopped) return;
    stopped = true;
    try { await client.callTool('nexium_profile_stop', { profile_id: currentProfileId }); } catch (e) {
      log.warn('gpm_stop_failed', { email, profileId: currentProfileId, err: scrub(cfg, (e && e.message) || e), driver: 'nexium' });
    }
    try { profiles.putEntry(cfg, email, { status: 'idle', ownerPid: null, last_stopped_at: now() }); } catch (e) { /* ignore */ }
  };
  const connect = async (wsUrl) => connectHandle(wsUrl, { profileId: currentProfileId, stopFn: stopProfile });

  try {
    const started = await startWithRetry(client, cfg, email, entry, log, proxyRaw, proxyHash);
    stopped = false;
    profiles.putEntry(cfg, email, { status: 'running', ownerPid: process.pid, last_started_at: now() });
    handle = await connect(started.wsUrl);

    // Timezone must match the proxy exit IP. Nexium derives it from the proxy
    // at launch; if it still disagrees, fail as transient infra so the item is
    // retried later instead of posting from the wrong timezone.
    const want = await expectedTimezone(exitGeo, proxy, account);
    const browserTz = await readTimezone(handle);
    if (want.tz && canonTz(browserTz) !== canonTz(want.tz)) {
      log.warn('gpm_tz_mismatch', { email, browserTz, expectedTz: want.tz, source: want.source, driver: 'nexium' });
      throw new AppError(CODES.GPM_TZ_MISMATCH, `Nexium timezone mismatch: browser=${browserTz || '?'} expected=${want.tz}`);
    } else if (!want.tz) {
      log.warn('gpm_tz_unverified', { email, browserTz, driver: 'nexium' });
    }

    const check = await checkSessionWithSeed(handle, candidate.cookies, { ip: candidate.ip });
    if (!check.loggedIn) {
      log.warn('gpm_session_failed', {
        email, source: candidate.source, reason: check.reason,
        setCookies: check.setResults ? check.setResults.length : 0, driver: 'nexium',
      });
      throw sessionFailure(cfg, email, `session_check:${check.reason}`, candidate.source, candidate.tried || [candidate.source]);
    }
    profiles.putEntry(cfg, email, { last_session_at: now(), last_session_source: candidate.source });
    return {
      browser: handle,
      session: { ...check.session, ip: candidate.ip || '', proxy_url: proxyUrl },
      candidate,
      source: candidate.source,
      browserTz,
      expectedTz: want.tz || null,
      profileId: currentProfileId,
    };
  } catch (e) {
    try { if (handle) await handle.close(); else await stopProfile(); } catch (x) { /* ignore */ }
    throw e;
  }
}

// A blocked page (CHALLENGE_BLOCKED / PAGE_LOAD_INCOMPLETE) usually means the
// profile cookie/fingerprint is flagged. Keep the old profile in Nexium (never
// delete it) and point the mapping at a brand-new profile so the next retry
// starts clean; the caller also drops the pinned proxy.
/**
 * @param {any} cfg
 * @param {string} email
 * @param {any} log
 */
async function rotateProfile(cfg, email, log = NOOP_LOG) {
  const client = new NexiumClient(cfg, log);
  await client.init();
  const prev = profiles.getEntry(cfg, email);
  const base = `${String(email || '').trim()}-${stampNow()}`;
  let name = base;
  let created = null;
  for (let i = 0; i < 3 && !created; i++) {
    const clash = await findProfileByName(client, name);
    if (clash) { name = `${base}-${crypto.randomBytes(2).toString('hex')}`; continue; }
    created = await createProfile(client, cfg, name, '');
  }
  if (!created) throw new AppError(CODES.GPM_INFRA, 'Nexium profile rotate could not allocate a fresh name');
  const saved = profiles.putEntry(cfg, email, {
    profileId: created.id, name: created.name || name, status: 'idle', ownerPid: null,
    last_proxy_hash: null, rotated_from: (prev && prev.profileId) || null, rotated_at: now(),
  });
  log.info('gpm_profile_rotated', { email, from: (prev && prev.profileId) || null, profileId: created.id, driver: 'nexium' });
  return saved;
}

function scheduleEngagement(cfg, email, encid, postedAtMs = Date.now()) {
  const days = (cfg && cfg.nexium && Array.isArray(cfg.nexium.engagementDays))
    ? cfg.nexium.engagementDays : [1, 3, 5, 7];
  return profiles.scheduleEngagement(cfg, email, encid, postedAtMs, days);
}

// Connectivity probe used by CLI/doctor. Read-only: no profile is created or started.
async function status(cfg, opts = {}) {
  const client = new NexiumClient(cfg, null, { timeoutMs: (opts && opts.timeoutMs) || 15000 });
  const info = await client.init();
  let health = null;
  try { health = await client.rest('GET', '/api/v1/health', null, 5000); } catch (e) { health = null; }
  const list = await client.callTool('nexium_profile_list', { limit: 1 });
  const store = profiles.loadStore(cfg);
  const mapped = Object.entries(store.profiles || {}).filter(([, v]) => v && v.profileId);
  await client.close();
  const total = Number(list && (list.total != null ? list.total : list.count)) || 0;
  return {
    reachable: true,
    server: info && info.serverInfo ? info.serverInfo : (health ? { name: 'nexium', version: health.version || null } : null),
    groups: Array.isArray(list && list.groups) ? list.groups : [],
    profilesTotal: total,
    mapped: mapped.length,
    running: mapped.filter(([, v]) => v.status === 'running').length,
    dataDir: health && health.data_dir ? health.data_dir : null,
  };
}

// Stop profiles this tool left running whose owner PID is dead. Never touches
// profiles opened manually (no ownerPid) or another live worker's profiles.
async function stopOrphans(cfg, log) {
  const cfgPid = Number((cfg && cfg.__stopAllPid) || 0) || null;
  const orphans = profiles.orphanRunning(cfg);
  const out = [];
  if (!orphans.length) return { stopped: [], skipped: 0 };
  const client = new NexiumClient(cfg);
  await client.init();
  for (const p of orphans) {
    if (cfgPid && Number(p.ownerPid) === cfgPid) continue;
    try {
      await client.callTool('nexium_profile_stop', { profile_id: p.profileId });
      profiles.resetProfileStatus(cfg, p.email);
      out.push(p.email);
      if (log) log.info('gpm_orphan_stopped', { email: p.email, profileId: p.profileId, ownerPid: p.ownerPid, driver: 'nexium' });
    } catch (e) {
      if (log) log.warn('gpm_orphan_stop_failed', { email: p.email, err: scrub(cfg, (e && e.message) || e), driver: 'nexium' });
    }
  }
  await client.close();
  return { stopped: out, skipped: orphans.length - out.length };
}

module.exports = {
  DEFAULT_SESSION_MESSAGE,
  conf, tokenOf, redact, rawProxyOf, NexiumClient,
  connectHandle, setupLane, attachFirst, checkSessionWithSeed, readTimezone, canonTz,
  expectedTimezone, ensureProfile, createProfile, findProfileByName, updateProfileProxy,
  startOnce, startWithRetry, storedSession, openProfileForPosting, status, stopOrphans,
  rotateProfile, sessionFailure, stampNow, scheduleEngagement, captureCookies, profiles, listItems,
};
