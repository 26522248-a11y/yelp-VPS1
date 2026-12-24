'use strict';
// GPMLogin driver for the review-posting flow.
// Node <-> GPMLogin through the local MCP Streamable HTTP endpoint. The browser
// is opened by GPMLogin; this module only receives the CDP websocket URL and
// wraps it in a handle compatible with the Yelp submit methods.
//
// No password login here: the posting flow must reuse a live Yelp session
// seeded from DB / Sheet / precheck ledger. Failures on that path are reported
// with the exact message below and the item stays PENDING.

const fs = require('fs');
const path = require('path');
const { AppError, CODES } = require('../core/errors');
const { now, sha1, sleep } = require('../core/util');
const { proxyToUrl } = require('../net/proxyUrl');
const profiles = require('./gpmloginProfiles');
const seedMod = require('./sessionSeed');

const DEFAULT_SESSION_MESSAGE = 'đăng nhập qua gpm login bằng session không thành công';
const ROOT = profiles.ROOT;

function conf(cfg) {
  const g = (cfg && cfg.gpmlogin) || {};
  return {
    url: g.url || 'http://127.0.0.1:9495/mcp',
    tokenEnv: g.tokenEnv || 'GPMLOGIN_TOKEN',
    tokenFile: g.tokenFile || 'agent/data/gpmlogin.json',
    startTimeoutMs: Math.max(2000, Number(g.startTimeoutMs || 30000)),
    stopTimeoutMs: Math.max(1000, Number(g.stopTimeoutMs || 10000)),
    sessionFailureMessage: g.sessionFailureMessage || DEFAULT_SESSION_MESSAGE,
    sheetFallback: g.sheetFallback || 'on-missing',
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

function redact(text) {
  return String(text == null ? '' : text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/"?(?:token|apiKey|authorization)"?\s*[:=]\s*"?[^"\s,}]+/gi, '"***"')
    .slice(0, 300);
}

// GPMLogin expects the colon form for HTTP proxies (host:port:user:pass).
// The URL form (http://user:pass@host:port) fails GPMLogin's own proxy check
// with ProxyCheckFailed on the GeoNode credentials, so always use colon form
// for http and keep scheme URLs only for socks5.
function rawProxyOf(proxy) {
  if (!proxy || !proxy.host) return '';
  const u = String(proxy.u || '');
  const p = String(proxy.p || '');
  const port = Number(proxy.port) || 0;
  if (proxy.kind === 'socks5') {
    const auth = u || p ? `${encodeURIComponent(u)}:${encodeURIComponent(p)}@` : '';
    return `socks5://${auth}${proxy.host}:${port}`;
  }
  if (u || p) return `${proxy.host}:${port}:${u}:${p}`;
  return `${proxy.host}:${port}`;
}

function sessionFailure(cfg, email, detail, source, tried) {
  const msg = conf(cfg).sessionFailureMessage;
  const err = new AppError(CODES.GPM_SESSION_FAILED, msg, { email, detail: detail || null, source: source || null, tried: tried || null });
  /** @type {any} */ (err).detail = detail || null;
  /** @type {any} */ (err).source = source || null;
  return err;
}

// ---------------------------------------------------------------- MCP client

class GpmClient {
  constructor(cfg, log = null, opts = {}) {
    this.cfg = cfg;
    this.c = conf(cfg);
    this.log = log;
    this.token = tokenOf(cfg);
    this.sessionId = null;
    this.rpcId = 0;
    this.timeoutMs = Math.max(500, Number((opts && opts.timeoutMs) || this.c.startTimeoutMs || 20000));
  }

  _headers() {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }

  async _post(payload, timeoutMs = this.timeoutMs) {
    let res;
    try {
      res = await fetch(this.c.url, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new AppError(CODES.GPM_INFRA, `GPMLogin MCP unreachable: ${redact((e && e.message) || e)}`, { transport: true });
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new AppError(CODES.GPM_INFRA, `GPMLogin MCP HTTP ${res.status}: ${redact(text)}`, { transport: res.status >= 500, httpStatus: res.status });
      /** @type {any} */ (err).httpStatus = res.status;
      throw err;
    }
    if (!text) return { empty: true };
    let body = null;
    try { body = JSON.parse(text); } catch (e) {
      const line = text.split(/\r?\n/).find(l => l.startsWith('data:'));
      if (line) { try { body = JSON.parse(line.slice(5).trim()); } catch (x) { /* ignore */ } }
    }
    if (!body || typeof body !== 'object') {
      throw new AppError(CODES.GPM_INFRA, `GPMLogin MCP invalid response: ${redact(text)}`, { transport: true });
    }
    return body;
  }

  async init() {
    if (!this.token) throw new AppError(CODES.GPM_INFRA, 'GPMLogin token is not configured (GPMLOGIN_TOKEN or agent/data/gpmlogin.json)');
    let res;
    // The local MCP endpoint can briefly reset/refuse connections right after a
    // long profile start or while GPMLogin is busy. Reconnect a few times with
    // a short backoff instead of failing the whole job as GPM_INFRA.
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(this.c.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0', id: ++this.rpcId, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'yelp-agent', version: '1' } },
          }),
          signal: AbortSignal.timeout(Math.min(15000, this.timeoutMs)),
        });
        break;
      } catch (e) {
        if (attempt < 2) { await sleep(300 * (attempt + 1)); continue; }
        throw new AppError(CODES.GPM_INFRA, `GPMLogin MCP unreachable: ${redact((e && e.message) || e)}`, { transport: true });
      }
    }
    const sid = res.headers.get('mcp-session-id');
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new AppError(CODES.GPM_INFRA, `GPMLogin MCP initialize HTTP ${res.status}: ${redact(text)}`, { transport: true });
    let body = null;
    try { body = JSON.parse(text); } catch (e) { body = null; }
    if (!body || body.error || !body.result) {
      throw new AppError(CODES.GPM_INFRA, `GPMLogin MCP initialize failed: ${redact(text)}`, { transport: true });
    }
    this.sessionId = sid;
    // Best effort notification; servers that do not need it answer 202/204/400.
    try {
      await fetch(this.c.url, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (e) { /* ignore */ }
    return body.result;
  }

  async callTool(name, args = {}, attempt = 0) {
    if (!this.sessionId) await this.init();
    const payload = { jsonrpc: '2.0', id: ++this.rpcId, method: 'tools/call', params: { name, arguments: args || {} } };
    let body;
    try {
      body = await this._post(payload);
    } catch (e) {
      const http = Number((e && (e.httpStatus || (e.meta && e.meta.httpStatus))) || 0);
      if (attempt < 1 && (http === 400 || http === 404)) {
        this.sessionId = null;
        await this.init();
        return this.callTool(name, args, attempt + 1);
      }
      // Transport reset/timeout: the MCP session is gone. Re-initialize and
      // retry idempotent calls (start_profile included: a retry after the
      // original already started returns ProfileInUse, handled by startWithRetry).
      // create_profile is NOT retried to avoid duplicate profiles.
      const transport = !!(e && e.meta && e.meta.transport);
      if (transport && name !== 'create_profile' && attempt < 2) {
        this.sessionId = null;
        await sleep(400 * (attempt + 1));
        try { await this.init(); } catch (x) { /* next loop attempt surfaces it */ }
        return this.callTool(name, args, attempt + 1);
      }
      throw e;
    }
    if (body.error) {
      const err = new AppError(CODES.GPM_INFRA, `GPMLogin ${name} RPC error: ${redact(body.error.message || JSON.stringify(body.error))}`);
      /** @type {any} */ (err).toolFailure = true;
        err.meta.toolFailure = true;
      throw err;
    }
    const result = body.result || {};
    const sc = result.structuredContent;
    const stopOk = name === 'stop_profile' && sc && /^OK$/i.test(String(sc.message || ''));
    if (sc && typeof sc === 'object') {
      if (sc.success === false) {
        if (stopOk) return { success: true, data: sc.data == null ? null : sc.data, message: 'OK' };
        const err = new AppError(CODES.GPM_INFRA, `GPMLogin ${name} failed: ${redact(sc.message || 'unknown')}`);
        /** @type {any} */ (err).toolFailure = true;
        err.meta.toolFailure = true;
        throw err;
      }
      return sc;
    }
    if (result.isError) {
      const msg = (result.content || []).map(x => x && x.text).filter(Boolean).join(' ').slice(0, 200);
      const err = new AppError(CODES.GPM_INFRA, `GPMLogin ${name} error: ${redact(msg || 'tool error')}`);
      /** @type {any} */ (err).toolFailure = true;
      err.meta.toolFailure = true;
      throw err;
    }
    const txt = (result.content || []).map(x => x && x.text).filter(Boolean).join('') || '';
    if (txt) {
      try {
        const j = JSON.parse(txt);
        if (j && j.success === false) {
          if (name === 'stop_profile' && /^OK$/i.test(String(j.message || ''))) return { success: true, data: j.data == null ? null : j.data, message: 'OK' };
          const err = new AppError(CODES.GPM_INFRA, `GPMLogin ${name} failed: ${redact(j.message || 'unknown')}`);
          /** @type {any} */ (err).toolFailure = true;
          err.meta.toolFailure = true;
          throw err;
        }
        return j;
      } catch (e) {
        if (e && e.code === CODES.GPM_INFRA) throw e;
      }
    }
    return { success: true, data: null, message: 'OK' };
  }

  async close() {
    if (!this.sessionId) return;
    try {
      await fetch(this.c.url, {
        method: 'DELETE', headers: this._headers(), signal: AbortSignal.timeout(3000),
      });
    } catch (e) { /* best effort */ }
    this.sessionId = null;
  }
}

// ---------------------------------------------------------------- CDP handle

/**
 * @param {string} wsUrl
 * @param {{ profileId?: string, stopFn?: Function, timeoutMs?: number }} [opts]
 */
async function connectHandle(wsUrl, { profileId, stopFn, timeoutMs = 15000 } = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cdp open timeout')), timeoutMs);
    const done = () => { clearTimeout(t); resolve(undefined); };
    ws.addEventListener('open', done, { once: true });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('cdp open error')); }, { once: true });
  }).catch(e => { try { ws.close(); } catch (x) {} throw new AppError(CODES.GPM_INFRA, `GPMLogin CDP connect failed: ${e.message}`, { transport: true }); });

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
    let m; try { m = JSON.parse(ev.data); } catch (x) { return; }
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

  // First page target (GPMLogin opens on chrome://newtab/).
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
    throw new AppError(CODES.GPM_INFRA, 'GPMLogin CDP: no page target', { transport: true });
  }

  let closed = false;
  let closePromise = null;
  const handle = {
    driver: 'gpmlogin',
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

async function attachFirst(B) {
  const att = await B.send('Target.attachToTarget', { targetId: B.first, flatten: true });
  const sid = att && att.result && att.result.sessionId;
  if (!sid) throw new Error('attach failed');
  return { sid };
}

// GPMLogin owns the fingerprint (canvas/webgl/UA/timezone). The lane setup only
// enables the domains needed for navigation/cookies; no UA/CH/screen overrides.
async function setupLane(B, lane) {
  await B.sendS(lane, 'Page.enable');
  await B.sendS(lane, 'Network.enable', {});
  try { await B.sendS(lane, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) { /* optional */ }
}

const SESSION_STATE_JS = `(() => {
  const nav = (performance.getEntriesByType('navigation')[0]) || {};
  return JSON.stringify({
    url: location.href,
    title: document.title,
    status: Number(nav.responseStatus) || 0,
    readyState: document.readyState,
    login: !!document.getElementById('ajax-login') || /(^|\\/)login(\\/|\\?|$)/.test(location.pathname),
    userDetails: /\\/user_details/.test(location.pathname),
    captcha: /\\/visit_captcha|yelp captcha/i.test(String(location.href || '') + ' ' + String(document.title || '')),
    challenge: /unusual traffic|are you a robot|verify you are human/i.test((document.body && document.body.innerText) || ''),
  });
})()`;

async function readState(B, lane, timeoutMs = 4000) {
  const raw = await Promise.race([
    B.ev(lane, SESSION_STATE_JS),
    sleep(Math.max(300, timeoutMs)).then(() => null),
  ]);
  try { return JSON.parse(raw || 'null'); } catch (e) { return null; }
}

async function checkSessionWithSeed(B, seedCookies, opts = {}) {
  const t0 = Date.now();
  const lane = await attachFirst(B);
  await setupLane(B, lane);
  const setResults = [];
  for (const c of Array.isArray(seedCookies) ? seedCookies : []) {
    const params = seedMod.toSetCookieParams(c);
    if (!params) continue;
    try {
      const r = await B.sendS(lane, 'Network.setCookie', params);
      setResults.push({ name: c.name, ok: !(r && r.error) && !(r && r.result && r.result.success === false) });
    } catch (e) { setResults.push({ name: c.name, ok: false }); }
  }

  const nav1 = await B.sendS(lane, 'Page.navigate', { url: 'https://www.yelp.com/profile' });
  const navErr1 = nav1 && nav1.result && nav1.result.errorText;
  if (navErr1) {
    return { loggedIn: false, loginRequired: false, reason: 'profile_nav_error:' + String(navErr1), url: 'https://www.yelp.com/profile', setResults, ms: Date.now() - t0 };
  }
  let last = null;
  const firstEnd = Date.now() + 8000;
  while (Date.now() < firstEnd) {
    await sleep(400);
    last = await readState(B, lane, 3000);
    if (last && (last.captcha || last.challenge)) return { loggedIn: false, loginRequired: false, reason: last.captcha ? 'captcha' : 'challenge', url: last.url, setResults, ms: Date.now() - t0 };
    if (last && last.login) return { loggedIn: false, loginRequired: true, reason: 'login_redirect', url: last.url, setResults, ms: Date.now() - t0 };
    if (last && last.userDetails) break;
  }

  if (!last || !last.userDetails) {
    const nav2 = await B.sendS(lane, 'Page.navigate', { url: 'https://www.yelp.com/user_details' });
    const navErr2 = nav2 && nav2.result && nav2.result.errorText;
    if (navErr2) {
      return { loggedIn: false, loginRequired: false, reason: 'details_nav_error:' + String(navErr2), url: 'https://www.yelp.com/user_details', setResults, ms: Date.now() - t0 };
    }
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      await sleep(400);
      last = await readState(B, lane, 3000);
      if (last && (last.captcha || last.challenge)) return { loggedIn: false, loginRequired: false, reason: last.captcha ? 'captcha' : 'challenge', url: last.url, setResults, ms: Date.now() - t0 };
      if (last && last.login) return { loggedIn: false, loginRequired: true, reason: 'login_redirect', url: last.url, setResults, ms: Date.now() - t0 };
      if (last && last.userDetails) break;
    }
  }
  if (!last || !last.userDetails) {
    return { loggedIn: false, loginRequired: false, reason: 'profile_check_timeout', url: last && last.url, setResults, ms: Date.now() - t0 };
  }

  const ck = await B.sendS(lane, 'Network.getAllCookies', {});
  const all = (ck && ck.result && ck.result.cookies) || [];
  const cookies = seedMod.normalizeCookies(seedMod.yelpOnly(all)).filter(c => seedMod.alive(c));
  if (!seedMod.hasSessionCookie(cookies)) {
    return { loggedIn: false, loginRequired: false, reason: 'no_zss', url: last.url, setResults, ms: Date.now() - t0 };
  }
  const ua = String(await B.ev(lane, 'navigator.userAgent') || '');
  const tz = String(await B.ev(lane, 'Intl.DateTimeFormat().resolvedOptions().timeZone') || '');
  return {
    loggedIn: true, loginRequired: false, url: last.url, setResults, ms: Date.now() - t0,
    session: { cookies, ua, tz, ip: opts.ip || '', savedAtMs: Date.now() },
  };
}

async function readTimezone(B) {
  try {
    const lane = await attachFirst(B);
    const tz = await B.ev(lane, 'Intl.DateTimeFormat().resolvedOptions().timeZone');
    return String(tz || '');
  } catch (e) { return ''; }
}

function canonTz(tz) {
  const s = String(tz || '').trim();
  if (!s) return '';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: s }).resolvedOptions().timeZone; } catch (e) { return s; }
}

async function expectedTimezone(exitGeo, proxy, account) {
  let geo = null;
  if (exitGeo && typeof exitGeo.geoFor === 'function' && proxy) {
    try { geo = await exitGeo.geoFor(proxy); } catch (e) { geo = null; }
  }
  if (geo && geo.timezone) return { tz: String(geo.timezone), source: 'proxy_ip' };
  if (account && account.tz) return { tz: String(account.tz), source: 'account_tz' };
  return { tz: '', source: 'none' };
}

// ---------------------------------------------------------------- profile flow

async function ensureDefaultGroup(client, cfg) {
  const r = await client.callTool('list_groups', { page: 1, page_size: 100 });
  const list = (r && r.data && Array.isArray(r.data.data)) ? r.data.data : [];
  const def = list.find(g => /^default\b/i.test(String(g.name || ''))) || list[0];
  if (!def || !def.id) throw new AppError(CODES.GPM_INFRA, 'GPMLogin Default group not found');
  const st = profiles.loadStore(cfg);
  if (!st.group || st.group.defaultId !== def.id || st.group.name !== def.name) {
    profiles.setGroup(cfg, { defaultId: def.id, name: def.name });
  }
  return def;
}

async function findProfileByName(client, name) {
  const r = await client.callTool('list_profiles', { search: String(name), page: 1, page_size: 50 });
  const list = (r && r.data && Array.isArray(r.data.data)) ? r.data.data : [];
  const want = String(name).trim().toLowerCase();
  return list.find(p => p && String(p.name || '').trim().toLowerCase() === want) || null;
}

async function createProfile(client, cfg, name) {
  const group = await ensureDefaultGroup(client, cfg);
  const r = await client.callTool('create_profile', {
    name,
    group_id: group.id,
    browser_type: 1,
    os_type: 1,
    webrtc_mode: 1,
    timezone_base_on_ip: true,
    is_language_base_on_ip: true,
  });
  const id = r && r.data && (r.data.id || r.data.profile_id);
  if (!id) throw new AppError(CODES.GPM_INFRA, 'GPMLogin create_profile returned no id');
  return { id, name, group_id: group.id, raw: r.data };
}

async function ensureProfile(client, cfg, email, log) {
  const entry = profiles.getEntry(cfg, email);
  if (entry && entry.profileId) return entry;
  const found = await findProfileByName(client, email);
  if (found) {
    const saved = profiles.putEntry(cfg, email, {
      profileId: found.id, name: found.name || email, group_id: found.group_id || null, status: 'idle', ownerPid: null,
    });
    log.info('gpm_profile_adopted', { email, profileId: found.id });
    return saved;
  }
  const created = await createProfile(client, cfg, email);
  const saved = profiles.putEntry(cfg, email, {
    profileId: created.id, name: created.name, group_id: created.group_id, status: 'idle', ownerPid: null,
  });
  log.info('gpm_profile_created', { email, profileId: created.id });
  return saved;
}

function stampNow() {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

async function startOnce(client, cfg, entry) {
  let r;
  try {
    r = await client.callTool('start_profile', { id: entry.profileId });
  } catch (e) {
    throw e;
  }
  const d = (r && r.data) || {};
  const wsUrl = d.websocket_debugging_url || d.websocketDebuggingUrl;
  if (!wsUrl) throw new AppError(CODES.GPM_INFRA, 'GPMLogin start_profile returned no websocket_debugging_url');
  return { wsUrl, port: d.remote_debugging_port || d.remoteDebuggingPort || null };
}

async function startTolerant(client, entry, tries = 10) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try { return await startOnce(client, null, entry); }
    catch (e) {
      lastErr = e;
      if (!/ProfileInUse|already running|in use/i.test(String((e && e.message) || ''))) throw e;
      await sleep(700);
    }
  }
  throw lastErr;
}

async function startWithRetry(client, cfg, email, entry, log, proxyRaw = '', proxyHash = null) {
  let lastErr = null;
  let fails = 0;
  // First tolerate ProfileInUse (previous stop still shutting down) without
  // counting it as a broken profile.
  for (let i = 0; i < 10; i++) {
    try {
      return await startOnce(client, cfg, entry);
    } catch (e) {
      if (e && e.meta && e.meta.transport) throw e; // GPMLogin itself is down: not a profile problem
      const emsg = String((e && e.message) || '');
      if (/ProxyCheckFailed|proxy/i.test(emsg)) {
        // The exit was rejected by GPMLogin's proxy check: an infrastructure
        // problem, not a broken profile. Do not replace the profile.
        throw new AppError(CODES.GPM_INFRA, `GPMLogin proxy check failed: ${redact(emsg)}`, { proxy: true });
      }
      if (/ProfileInUse|already running|in use/i.test(emsg)) {
        await sleep(700);
        continue;
      }
      lastErr = e;
      fails++;
      log.warn('gpm_start_failed', { email, profileId: entry.profileId, attempt: fails, err: redact(emsg) });
      if (fails >= 3) break;
      await sleep(500);
    }
  }
  // 3 consecutive failures on the same profile -> replacement profile, old kept.
  const name = `${email}-${stampNow()}`;
  const created = await createProfile(client, cfg, name);
  if (proxyRaw) {
    await client.callTool('update_profile', { id: created.id, raw_proxy: proxyRaw });
  }
  const next = profiles.putEntry(cfg, email, {
    profileId: created.id, name: created.name, group_id: created.group_id, status: 'idle', ownerPid: null,
    last_proxy_hash: proxyRaw ? proxyHash : null,
  });
  log.warn('gpm_profile_replaced', { email, oldProfileId: entry.profileId, newProfileId: created.id, err: redact((lastErr && lastErr.message) || lastErr) });
  return startTolerant(client, next);
}

function storedSession(session, proxy, account) {
  return {
    proxy_url: proxy ? proxyToUrl(proxy) : '',
    user_agent: String((session && (session.ua || session.user_agent)) || ''),
    cookies: Array.isArray(session && session.cookies) ? session.cookies : [],
    tz: String((session && session.tz) || (account && account.tz) || ''),
    locale: String((account && account.locale) || 'en-US'),
    ip: String((session && session.ip) || ''),
  };
}

// Open the GPMLogin profile for one posting job and prove the seeded session is
// live. Throws GPM_SESSION_FAILED (exact message) for any session problem and
// GPM_INFRA / GPM_TZ_MISMATCH for platform problems. Never logs cookie values.
async function openProfileForPosting({ cfg, bridge, log, account, proxy, exitGeo = null, sheetReader = null }) {
  const email = String(account.email || '').trim();
  const c = conf(cfg);
  const allowSheet = c.sheetFallback !== 'off' && typeof sheetReader === 'function';
  const allowPrecheck = !(cfg && cfg.gpmlogin && cfg.gpmlogin.precheckLedgerFallback === false);
  let candidate = null;
  try {
    candidate = await seedMod.resolveSessionCandidate({ bridge, email, acc: account, allowSheet, sheetReader, allowPrecheck });
  } catch (e) {
    if (e && e.sheetReadError) {
      log.warn('gpm_session_failed', { email, source: 'sheet', reason: 'sheet_read_failed', detail: redact(e.message) });
      throw sessionFailure(cfg, email, 'sheet_read_failed', 'sheet', ['db', 'sheet']);
    }
    throw e;
  }
  if (!candidate) {
    log.warn('gpm_session_failed', { email, reason: 'no_session_source', tried: ['db', 'sheet', 'precheck'] });
    throw sessionFailure(cfg, email, 'no_session_source', null, ['db', 'sheet', 'precheck']);
  }

  const client = new GpmClient(cfg, log);
  await client.init();
  let entry = await ensureProfile(client, cfg, email, log);
  const proxyUrl = proxy ? proxyToUrl(proxy) : '';
  const proxyRaw = rawProxyOf(proxy);
  const proxyHash = sha1(proxyRaw || 'direct');
  if (proxyRaw && entry.last_proxy_hash !== proxyHash) {
    await client.callTool('update_profile', { id: entry.profileId, raw_proxy: proxyRaw });
    entry = profiles.putEntry(cfg, email, { last_proxy_hash: proxyHash });
  }

  let handle = null;
  let stopped = false;
  let currentProfileId = entry.profileId;
  const stopProfile = async () => {
    if (stopped) return;
    stopped = true;
    const pidNow = (profiles.getEntry(cfg, email) || {}).profileId || currentProfileId;
    try { await client.callTool('stop_profile', { id: pidNow }); } catch (e) {
      log.warn('gpm_stop_failed', { email, profileId: pidNow, err: redact((e && e.message) || e) });
    }
    try { profiles.putEntry(cfg, email, { status: 'idle', ownerPid: null, last_stopped_at: now() }); } catch (e) { /* ignore */ }
  };
  const connect = async (wsUrl) => connectHandle(wsUrl, { profileId: currentProfileId, stopFn: stopProfile });

  try {
    let started = await startWithRetry(client, cfg, email, entry, log, proxyRaw, proxyHash);
    entry = profiles.getEntry(cfg, email) || entry;
    currentProfileId = entry.profileId;
    stopped = false;
    profiles.putEntry(cfg, email, { status: 'running', ownerPid: process.pid, last_started_at: now() });
    handle = await connect(started.wsUrl);

    // Timezone must match the proxy exit IP. Mismatch -> minimal edit (fixed tz)
    // then one restart; still wrong -> infrastructure error.
    const want = await expectedTimezone(exitGeo, proxy, account);
    let browserTz = await readTimezone(handle);
    if (want.tz && canonTz(browserTz) !== canonTz(want.tz)) {
      log.info('gpm_tz_mismatch_fix', { email, browserTz, expectedTz: want.tz, source: want.source });
      await client.callTool('update_profile', { id: currentProfileId, timezone: want.tz, timezone_base_on_ip: false });
      await handle.close();
      handle = null;
      profiles.putEntry(cfg, email, { status: 'running', ownerPid: process.pid });
      stopped = false;
      await sleep(500);
      const started2 = await startTolerant(client, entry);
      handle = await connect(started2.wsUrl);
      browserTz = await readTimezone(handle);
      if (canonTz(browserTz) !== canonTz(want.tz)) {
        throw new AppError(CODES.GPM_TZ_MISMATCH, `GPMLogin timezone mismatch: browser=${browserTz || '?'} expected=${want.tz}`);
      }
    } else if (!want.tz) {
      log.warn('gpm_tz_unverified', { email, browserTz });
    }

    const check = await checkSessionWithSeed(handle, candidate.cookies, { ip: candidate.ip });
    if (!check.loggedIn) {
      log.warn('gpm_session_failed', {
        email, source: candidate.source, reason: check.reason,
        setCookies: check.setResults ? check.setResults.length : 0,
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

function scheduleEngagement(cfg, email, encid, postedAtMs = Date.now()) {
  const days = (cfg && cfg.gpmlogin && Array.isArray(cfg.gpmlogin.engagementDays))
    ? cfg.gpmlogin.engagementDays : [1, 3, 5, 7];
  return profiles.scheduleEngagement(cfg, email, encid, postedAtMs, days);
}

async function captureCookies(B) {
  try {
    const lane = await attachFirst(B);
    const ck = await B.sendS(lane, 'Network.getAllCookies', {});
    const all = (ck && ck.result && ck.result.cookies) || [];
    return seedMod.normalizeCookies(seedMod.yelpOnly(all)).filter(c => seedMod.alive(c));
  } catch (e) { return []; }
}

// Connectivity probe used by CLI/doctor. Read-only: no profile is created or started.
async function status(cfg, opts = {}) {
  const client = new GpmClient(cfg, null, { timeoutMs: (opts && opts.timeoutMs) || 15000 });
  const info = await client.init();
  const versions = await client.callTool('list_browser_versions', {});
  const groups = await client.callTool('list_groups', { page: 1, page_size: 100 });
  const list = await client.callTool('list_profiles', { page: 1, page_size: 1 });
  const store = profiles.loadStore(cfg);
  const mapped = Object.entries(store.profiles || {}).filter(([, v]) => v && v.profileId);
  await client.close();
  return {
    reachable: true,
    server: info && info.serverInfo ? info.serverInfo : null,
    chromium: versions && versions.data ? versions.data.chromium || [] : [],
    groups: groups && groups.data ? groups.data.data || [] : [],
    profilesTotal: list && list.data ? Number(list.data.total || 0) : 0,
    mapped: mapped.length,
    running: mapped.filter(([, v]) => v.status === 'running').length,
  };
}

// Stop profiles this tool left running whose owner PID is dead. Never touches
// profiles opened manually (no ownerPid) or another live worker's profiles.
async function stopOrphans(cfg, log) {
  const cfgPid = Number((cfg && cfg.__stopAllPid) || 0) || null;
  const orphans = profiles.orphanRunning(cfg);
  const out = [];
  if (!orphans.length) return { stopped: [], skipped: 0 };
  const client = new GpmClient(cfg);
  await client.init();
  for (const p of orphans) {
    if (cfgPid && Number(p.ownerPid) === cfgPid) continue;
    try {
      await client.callTool('stop_profile', { id: p.profileId });
      profiles.resetProfileStatus(cfg, p.email);
      out.push(p.email);
      if (log) log.info('gpm_orphan_stopped', { email: p.email, profileId: p.profileId, ownerPid: p.ownerPid });
    } catch (e) {
      if (log) log.warn('gpm_orphan_stop_failed', { email: p.email, err: redact((e && e.message) || e) });
    }
  }
  await client.close();
  return { stopped: out, skipped: orphans.length - out.length };
}

module.exports = {
  DEFAULT_SESSION_MESSAGE,
  conf, tokenOf, redact, rawProxyOf, GpmClient,
  connectHandle, setupLane, attachFirst, checkSessionWithSeed, readTimezone, canonTz,
  expectedTimezone, ensureDefaultGroup, ensureProfile, startOnce, startWithRetry,
  storedSession, openProfileForPosting, status, stopOrphans, sessionFailure, stampNow,
  scheduleEngagement, captureCookies,
};
