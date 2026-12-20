'use strict';
// ExecuteEngine: the single author-side engine. One item, one Chrome session,
// one sequential flow:
//
//   validate -> account/proxy -> policy preflight -> open profile in place
//   -> auth (reuse or cold login in the SAME browser) -> reconcile guard
//   -> journey/submit -> DONE / DEAD / PENDING
//
// The old two-engine split froze a 30-minute session and handed a live Chrome
// between two processes. That hand-off is gone: the browser opened for the login
// check is the browser that submits, and it is closed in `finally` on every path.

const fs = require('fs');
const path = require('path');
const { AppError, CODES, classifyError, DriftError } = require('../core/errors');
const { validateCreate } = require('../core/schema');
const { withTimeout, backoffMs, now, truncate, sha1, sleep, safeRm, safeRename } = require('../core/util');
const { deriveProfile, findMetro, stateName, stateAbbr, geoFromHomeAddress, sameGeoCity, stateDefaultTz, stateOfCity } = require('../core/geo');
const { citySuffix, parseProxyGeo } = require('../state/proxies');
const { createExitGeo } = require('../net/exitGeo');
const { authContext } = require('../net/proxyUrl');
const { sampleTimeVisited, hoursFromText } = require('../content/timing');
const hygiene = require('../ops/hygiene');
const { reviewDone, reviewAlready } = require('../ops/notify');
const policy = require('../core/policy');

const VALID_VERDICTS = new Set(['created', 'already', 'needs_email', 'create_error', 'blocked']);
const DEFAULT_HOURS = { open: 11, close: 20, days: [0, 1, 2, 3, 4, 5, 6] };

function assertCreateShape(res) {
  const v = validateCreate(res);
  if (!v.ok) {
    throw new DriftError(`create response shape: ${v.errors.join(', ')}`, {
      stage: 'execute', status: res && res.status, body: res && res.text, missing: v.errors,
    });
  }
  return res;
}

function hasCookies(session) {
  return !!(session && Array.isArray(session.cookies) && session.cookies.length);
}

function gpmloginSessionMessage(cfg) {
  return (cfg && cfg.gpmlogin && cfg.gpmlogin.sessionFailureMessage)
    || 'đăng nhập qua gpm login bằng session không thành công';
}

class ExecuteEngine {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapter = opts.adapter;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.offline = !!opts.offline;
    this.signal = opts.signal || null;
    this.exitGeo = opts.exitGeo || createExitGeo({ cfg: this.cfg, log: this.log, offline: this.offline });
    this.active = null;
    this.validateBrowsers = new Set();
    this.validateProxies = opts.validateProxies || null;
    this._borrowCounter = 0;
    this._pendingReviewEvent = null;
    this.stopped = false;
    // Reconcile guard toggle. Default is the config value; `--no-guard` (or
    // --guard=false) forces a straight login -> review -> observe flow.
    this.guard = opts.guard !== undefined
      ? !!opts.guard
      : !(this.cfg.action && this.cfg.action.guard === false);
  }

  abort() {
    this.stopped = true;
    const h = this.active;
    if (h) this._closeBrowser(h).catch(() => {});
    // Concurrent validate workers own independent Chrome handles; close every
    // one of them on SIGINT/abort so nothing is left orphaned.
    for (const vh of [...this.validateBrowsers]) {
      this.validateBrowsers.delete(vh);
      try { hygiene.closeBrowser(vh, { log: this.log }).catch(() => {}); } catch (e) { /* ignore */ }
    }
  }

  // Release engine-scoped resources (geo verifier timers/sockets). Called by
  // Runner's finally and by DaemonEngine._close so a recycled engine never
  // leaves the process alive.
  close() {
    try { if (this.exitGeo && typeof this.exitGeo.close === 'function') this.exitGeo.close(); } catch (e) { /* already closed */ }
  }

  _profileDir(acc) {
    if (acc.profile_dir) return acc.profile_dir;
    const dir = path.join(this.cfg.profiles.dir, sha1(acc.email));
    this.bridge.upsertAccount({ email: acc.email, profileDir: dir });
    return dir;
  }

  _proxyFor(acc) {
    if (this.offline) return null;
    if (acc && acc.sticky_proxy_id) {
      const pinned = this.proxies.byId(acc.sticky_proxy_id);
      if (!pinned) {
        throw new AppError(CODES.PINNED_PROXY_DEAD, `pinned proxy missing: ${acc.sticky_proxy_id}`, {
          hint: 'Re-pin the account to a live exit: identity --action pin --proxy <host:port>.',
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      const health = typeof this.proxies.healthFor === 'function'
        ? this.proxies.healthFor(pinned)
        : { alive: true, dead: false, until: 0 };
      if (health.missing || health.dead) {
        throw new AppError(CODES.PINNED_PROXY_DEAD, `pinned proxy is dead: ${acc.sticky_proxy_id}`, {
          hint: 'Re-pin the account deliberately; do not let it rotate to a new metro.',
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      if (Number(health.until) > now()) {
        throw new AppError(CODES.PINNED_PROXY_COOLDOWN, `pinned proxy cooling down: ${acc.sticky_proxy_id}`, {
          retryAfterMs: Math.max(1000, Number(health.until) - now()),
          account: acc.email, proxyId: acc.sticky_proxy_id,
        });
      }
      const rawSession = String(acc.proxy_session || '');
      const sessionUser = rawSession
        && !rawSession.includes('|')
        && !/^[^:]+:\d+$/.test(rawSession)
        ? rawSession
        : null;
      return { ...pinned, u: sessionUser || pinned.u, key: pinned.key };
    }
    const px = this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec });
    if (!px) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');
    const stickyId = px.key || `${px.host}:${px.port}`;
    this.bridge.upsertAccount({ email: acc.email, stickyProxyId: stickyId, proxySession: px.u || null });
    acc.sticky_proxy_id = stickyId;
    acc.proxy_session = px.u || null;
    return px;
  }

  // Append one provider credential to the pool file, reload the pool in memory
  // and return the parsed proxy entry. Never logs credentials.
  async _reloadPoolWithProviderItem(item) {
    const proxiesApi = require('../state/proxiesApi');
    const { ProxyPool, parseProxies } = require('../state/proxies');
    const appended = proxiesApi.appendProxies(this.cfg.proxiesFile, [item]);
    const fresh = ProxyPool.fromFile(this.cfg.proxiesFile);
    if (this.proxies && typeof this.proxies === 'object') {
      this.proxies.items = fresh.items;
      if (fresh.file) this.proxies.file = fresh.file;
      this.proxies.health = { ...(this.proxies.health || {}), ...(fresh.health || {}) };
    }
    const parsed = parseProxies(proxiesApi.lineOf(item))[0];
    if (!parsed) return { px: null, added: appended.added };
    const px = ((this.proxies && this.proxies.items) || []).find(p => p.key === parsed.key) || parsed;
    return { px, added: appended.added };
  }

  // Priority provider: GeoNode (credentials in agent/data/geonode.json). New
  // sessions only rotate the -session-<hex> token (no API call needed); each
  // candidate is verified live through the exit (ipinfo city/region/tz) and
  // only a metro-matching session is appended to the pool and pinned. Random
  // GeoNode US exits that do not match the account metro are discarded.
  async _fetchMatchingGeoNodeProxy(acc) {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    const file = this.cfg && this.cfg.proxiesFile;
    if (!file) return null;
    let g = null;
    try {
      const dataDir = this.cfg.dataDir && path.isAbsolute(this.cfg.dataDir)
        ? this.cfg.dataDir
        : path.resolve(__dirname, '..', '..', '..', this.cfg.dataDir || 'agent/data');
      g = JSON.parse(fs.readFileSync(path.join(dataDir, 'geonode.json'), 'utf8'));
    } catch (e) { g = null; }
    if (!g || !g.username || !g.password) return null;
    const { matchGeo } = require('../net/proxyMatch');
    const { keyOf } = require('../state/proxies');
    const tries = Math.max(1, Math.min(30, Number((this.cfg.posting && this.cfg.posting.geoNodeFetchTries) || 12)));
    const geo = this.exitGeo || createExitGeo({ cfg: this.cfg, log: this.log, offline: false });
    // GeoNode gateway accepts geo-target tokens in the username
    // (verified live: "-country-us-state-california-city-sanfrancisco-session-...").
    const acctMetro = findMetro(acc.metro || acc.city || '');
    const cityName = acctMetro ? acctMetro.city : String(acc.city || '').split(',')[0].trim();
    const stateCode = acctMetro ? acctMetro.state : stateOfCity(acc.city);
    const stateFull = stateCode ? (stateName(stateCode) || stateCode) : '';
    const citySlug = String(cityName || '').toLowerCase().replace(/[\s_-]+/g, '');
    const stateSlug = String(stateFull || '').toLowerCase().replace(/[\s_-]+/g, '');
    const targetTokens = stateSlug && citySlug ? `-state-${stateSlug}-city-${citySlug}` : '';
    const host = 'us.proxy.geonode.io';
    const port = 10000;
    const mk = () => {
      const rnd = crypto.randomBytes(4).toString('hex');
      const u = `${g.username}-country-us${targetTokens}-session-${rnd}-lifetime-30`;
      const px = { host, port, kind: 'http', u, p: g.password };
      px.key = keyOf(px);
      return px;
    };
    let attempts = 0;
    let lastReason = null;
    for (let batch = 0; batch < tries && attempts < tries; batch += 4) {
      const slot = Math.min(4, tries - attempts);
      const cands = [];
      for (let i = 0; i < slot; i++) cands.push(mk());
      attempts += cands.length;
      const results = await Promise.all(cands.map(async px => {
        let geoObj = null;
        try { geoObj = await geo.geoFor(px); } catch (e) { geoObj = null; }
        return { px, geoObj };
      }));
      for (const { px, geoObj } of results) {
        if (!geoObj) { lastReason = 'geo_lookup_failed'; continue; }
        const m = matchGeo(geoObj, acc);
        if (!m.ok) { lastReason = m.reason || 'mismatch'; continue; }
        const { px: saved, added } = await this._reloadPoolWithProviderItem({
          host: px.host, port: px.port, username: px.u, password: px.p, protocol: 'http',
        });
        if (!saved) continue;
        this.log.info('gpm_proxy_geonode_fetched', {
          email: acc.email, accountCity: acc.city, attempts, added,
          proxy: `${saved.host}:${saved.port}`,
          region: geoObj.region || null, city: geoObj.city || null, tz: geoObj.timezone || null,
        });
        return { proxy: saved, geo: geoObj, source: 'geonode:live' };
      }
    }
    this.log.warn('gpm_proxy_geonode_no_match', { email: acc.email, accountCity: acc.city, attempts, lastReason });
    return null;
  }

  // Provider auto-fetch when the pool has no matching exit: GeoNode first
  // (rotate session token, live-verify metro), then SocksNode API (key in env /
  // agent/data/socksnode.json) with targeted state+city sticky proxy.
  async _fetchMatchingProxyFromApi(acc) {
    const geoPick = await this._fetchMatchingGeoNodeProxy(acc);
    if (geoPick) return geoPick;
    const proxiesApi = require('../state/proxiesApi');
    const key = proxiesApi.readKey(this.cfg);
    const file = this.cfg && this.cfg.proxiesFile;
    if (!key || !file) return null;
    const metro = findMetro(acc.metro || acc.city || '');
    const cityName = metro ? metro.city : String(acc.city || '').split(',')[0].trim();
    const stateCode = metro ? metro.state : stateOfCity(acc.city);
    const stateFull = stateCode ? (stateName(stateCode) || stateCode) : null;
    if (!cityName || !stateFull) return null;
    let items = [];
    try {
      items = await proxiesApi.generate({
        apiKey: key,
        baseUrl: this.cfg.socksnode && this.cfg.socksnode.baseUrl,
        protocol: 'http', country: 'us', session: 'sticky', minutes: 60, count: 1,
        state: String(stateFull).toLowerCase(),
        city: String(cityName).toLowerCase().replace(/[\s_-]+/g, ''),
        label: 'gpmlogin-geo', timeoutMs: 20000,
      });
    } catch (e) {
      this.log.warn('gpm_proxy_autofetch_failed', { email: acc.email, city: acc.city, err: truncate((e && e.message) || e, 160) });
      return null;
    }
    const item = Array.isArray(items) ? items.find(x => x && x.username && x.password) : null;
    if (!item) {
      this.log.warn('gpm_proxy_autofetch_empty', { email: acc.email, city: acc.city, state: stateFull });
      return null;
    }
    try {
      const { px, added } = await this._reloadPoolWithProviderItem(item);
      if (!px) return null;
      const { matchStatic, proxyMatchesAccountLive } = require('../net/proxyMatch');
      const st = matchStatic(px, acc);
      let geo = st.geo || null;
      let source = 'provider:metadata';
      if (!(st.known && st.ok)) {
        const chk = /** @type {any} */ (await proxyMatchesAccountLive(px, acc, { exitGeo: this.exitGeo }));
        if (!(chk && chk.ok)) {
          this.log.warn('gpm_proxy_autofetch_mismatch', { email: acc.email, city: acc.city, reason: (chk && chk.reason) || (st && st.reason) || 'mismatch' });
          return null;
        }
        geo = chk.geo || geo;
        source = 'provider:live';
      }
      this.log.info('gpm_proxy_autofetched', {
        email: acc.email, accountCity: acc.city, state: stateFull,
        proxy: String(px.key || '').slice(0, 40), added, source,
      });
      return { proxy: px, geo, source };
    } catch (e) {
      this.log.warn('gpm_proxy_autofetch_reload_failed', { email: acc.email, err: truncate((e && e.message) || e, 160) });
      return null;
    }
  }

  // GPMLogin posting proxy selection: the exit MUST match the account address
  // metro (same metro/state/timezone). A pinned proxy that no longer verifies
  // is replaced by a matching proxy from the pool (least-used first) and the
  // account is re-pinned to it. When the pool has no match, the provider API
  // (SocksNode key) is asked for a sticky proxy in the account state/city.
  // Throws PROXY_GEO_MISMATCH when no matching exit can be obtained.
  async _resolveGpmProxy(acc) {
    const { selectMatchingProxy, proxyMatchesAccountLive } = require('../net/proxyMatch');
    const pool = this.proxies;
    if (!pool) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');
    let usage = null;
    const usageOf = (id) => {
      if (!usage) {
        usage = new Map();
        try {
          for (const r of this.bridge.db.prepare(
            "SELECT sticky_proxy_id id, COUNT(*) n FROM accounts WHERE sticky_proxy_id IS NOT NULL AND sticky_proxy_id != '' GROUP BY sticky_proxy_id",
          ).all()) usage.set(String(r.id), Number(r.n || 0));
        } catch (e) { usage = new Map(); }
      }
      return usage.get(String(id)) || 0;
    };
    let pinned = null;
    if (acc.sticky_proxy_id) {
      try { pinned = typeof pool.byId === 'function' ? pool.byId(acc.sticky_proxy_id) : null; } catch (e) { pinned = null; }
      if (!pinned) this.log.warn('gpm_pinned_proxy_missing', { email: acc.email, proxyId: acc.sticky_proxy_id });
    }
    if (pinned) {
      let healthy = true;
      try {
        if (typeof pool.healthFor === 'function') {
          const h = pool.healthFor(pinned);
          healthy = !(h && (h.missing || h.dead));
        }
      } catch (e) { healthy = true; }
      if (healthy) {
        const chk = /** @type {any} */ (await proxyMatchesAccountLive(pinned, acc, { exitGeo: this.exitGeo }));
        if (chk && chk.ok) {
          const ip = chk.geo && chk.geo.ip ? String(chk.geo.ip) : '';
          if (ip && ip !== acc.last_ip) {
            try { this.bridge.upsertAccount({ email: acc.email, lastIp: ip }); } catch (e) { /* best effort */ }
            acc.last_ip = ip;
          }
          this.log.info('gpm_proxy_matched', {
            email: acc.email, source: chk.source || 'pinned', proxy: String(pinned.key || '').slice(0, 40),
            region: (chk.geo && chk.geo.region) || null, city: (chk.geo && chk.geo.city) || null,
          });
          return pinned;
        }
        this.log.warn('gpm_pinned_proxy_mismatch', { email: acc.email, reason: (chk && chk.reason) || 'mismatch' });
      }
    }
    let picked = /** @type {any} */ (await selectMatchingProxy({
      pool, exitGeo: this.exitGeo, account: acc,
      excludeKeys: pinned ? [pinned.key] : [], forceLive: true, maxProbe: 16, usageOf,
    }));
    if (!picked && (!this.cfg.posting || this.cfg.posting.autoFetchProxy !== false)) {
      picked = await this._fetchMatchingProxyFromApi(acc);
    }
    if (!picked) {
      throw new AppError(CODES.PROXY_GEO_MISMATCH, `no proxy in pool matches account address/metro (${acc.city})`, {
        hint: 'Add a proxy whose exit geo matches the account city/metro (or configure SocksNode API key so a matching proxy can be fetched automatically).',
      });
    }
    const px = picked.proxy;
    const ip = picked.geo && picked.geo.ip ? String(picked.geo.ip) : (acc.last_ip || null);
    this.bridge.upsertAccount({ email: acc.email, stickyProxyId: px.key, proxySession: px.u || null, lastIp: ip });
    acc.sticky_proxy_id = px.key;
    acc.proxy_session = px.u || null;
    if (ip) acc.last_ip = ip;
    this.log.info('gpm_proxy_auto_pinned', {
      email: acc.email, accountCity: acc.city, metro: acc.metro || null,
      proxy: String(px.key || '').slice(0, 40), source: picked.source,
      region: (picked.geo && picked.geo.region) || null, city: (picked.geo && picked.geo.city) || null,
      tz: (picked.geo && picked.geo.timezone) || null,
    });
    return px;
  }

  _linkRetryDelay() {
    const base = Math.max(5000, Number(this.cfg.recon.linkRotateMs) || 30000);
    const spread = Math.min(30000, Math.floor(base * 0.2));
    return base + Math.floor(Math.random() * spread);
  }

  // No exit was available at all: do not burn the magic-link budget in 30s
  // loops, and do not report the pinned proxy as unhealthy (it may be fine).
  _linkNoExitDelay() {
    return 60_000 + Math.floor(Math.random() * 60_001);
  }

  // Magic link = dirty exit. Prefer an exit whose geo verifies, but a same-state
  // token in the credential is enough proof in practice: never park the account
  // as needs_email just because the geo-IP second opinion failed. Rotation keeps
  // going until `linkMaxAttempts` is actually exhausted.
  _reportLinkRotation(current) {
    if (!current || !this.proxies || typeof this.proxies.report !== 'function') return;
    try { this.proxies.report(current, false, 'LINK'); } catch (e) { /* health is best effort */ }
  }

  async _rotateLoginExit(acc, current, opts = {}) {
    if (this.offline || !this.proxies) return null;
    const report = () => { if (!opts || opts.report !== false) this._reportLinkRotation(current); };
    const city = acc.metro || (acc.city ? (findMetro(acc.city) || {}).city : null);
    if (!city) return null;
    const metro = /** @type {any} */ (findMetro(acc.city) || {});
    // Non-metro cities ("Youngstown, OH") still have a state through stateOfCity;
    // without it a magic-link rotation could never look outside the metro table.
    const stateCode = stateOfCity(acc.city) || metro.state || null;
    const state = stateName(stateCode) || (metro.state ? String(metro.state).toLowerCase() : null);
    const tried = new Set();
    if (state && typeof this.proxies.pickSameGeo === 'function') {
      const verify = !!(this.exitGeo && (!this.cfg.recon || this.cfg.recon.verifyExitGeoOnRotate !== false));
      let fallback = null;
      // Walk the same-state exits: verified one wins, otherwise fall back to the
      // first same-state credential we saw (username/meta already proves state).
      while (tried.size < 20) {
        const px = this.proxies.pickSameGeo({ state, country: 'us', excludeKey: current && current.key });
        if (!px || !px.key || tried.has(px.key)) break;
        tried.add(px.key);
        if (!verify) {
          const pinned = this._pinLoginExit(acc, px);
          if (pinned) { report(); return pinned; }
          continue;
        }
        const ok = await this.exitGeo.verify(px, { state: stateCode || metro.state, tz: acc.tz });
        this.log.info('login_link_exit_geo', { account: acc.email, exit: px.key, ok });
        if (ok) {
          const pinned = this._pinLoginExit(acc, px);
          if (pinned) { report(); return pinned; }
        }
        if (!fallback) fallback = px;
      }
      if (fallback) {
        this.log.warn('login_link_exit_geo_unverified', {
          account: acc.email, exit: fallback.key, tried: tried.size,
        });
        const pinned = this._pinLoginExit(acc, fallback);
        if (pinned) { report(); return pinned; }
      }
    }
    // Country-only pools (SocksNode/global residential) carry no state token.
    // Prove their state through the exit geo-IP lookup before pinning one.
    if (state && this.exitGeo && typeof this.exitGeo.verify === 'function'
        && typeof this.proxies.alive === 'function') {
      let live = [];
      try { live = this.proxies.alive() || []; } catch (e) { live = []; }
      let scanned = 0;
      for (const px of live) {
        if (!px || !px.key || scanned >= 20) break;
        if (current && String(px.key) === String(current.key)) continue;
        if (tried.has(String(px.key))) continue;
        const geo = parseProxyGeo(px);
        if (geo && geo.country && String(geo.country).toLowerCase() !== 'us') continue;
        if (geo && geo.state && geo.state !== state) continue;
        tried.add(String(px.key));
        scanned++;
        let ok = false;
        try { ok = await this.exitGeo.verify(px, { state: stateCode || metro.state, tz: acc.tz }); } catch (e) { ok = false; }
        this.log.info('login_link_exit_geo', { account: acc.email, exit: px.key, ok });
        if (ok) {
          const pinned = this._pinLoginExit(acc, px);
          if (pinned) { report(); return pinned; }
        }
      }
    }
    if (typeof this.proxies.pick !== 'function') return null;
    const cityToken = citySuffix(city);
    if (!cityToken) return null;
    if (current && typeof this.proxies.byId === 'function') {
      const base = this.proxies.byId(current.key);
      if (!base || base.explicit) return null;
    }
    let px = null;
    try { px = this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec, city }); } catch (e) { return null; }
    if (!px || !String(px.u || '').includes(cityToken)) return null;
    if (px.key && tried.has(String(px.key))) return null;
    const pinned = this._pinLoginExit(acc, px);
    if (pinned) { report(); return pinned; }
    return null;
  }

  _pinLoginExit(acc, px) {
    const sameKey = String(px.key || '') === String(acc.sticky_proxy_id || '');
    const sameSession = String(px.u || '') === String(acc.proxy_session || '');
    if (sameKey && sameSession) return null;
    this.bridge.upsertAccount({
      email: acc.email, stickyProxyId: px.key, proxySession: px.u || null, session: null,
    });
    acc.sticky_proxy_id = px.key;
    acc.proxy_session = px.u || null;
    return px;
  }

  _loadAccount(item) {
    const acc = this.bridge.getAccount(item.account);
    if (!acc) throw new AppError(CODES.ACCOUNT_BANNED, 'account is not in the agent store');
    if (/dead|banned|closed|removed/i.test(String(acc.state || ''))) {
      throw new AppError(CODES.ACCOUNT_BANNED, `account state is ${acc.state}`);
    }
    if (/needs_email/i.test(String(acc.state || ''))) {
      throw new AppError(CODES.NEEDS_EMAIL, 'account requires email confirmation');
    }
    // A quarantined account is never reopened implicitly: seeding must preserve
    // the state and only `identity --action unquarantine` clears it.
    if (/quarantined/i.test(String(acc.state || ''))) {
      throw new AppError(CODES.ACCOUNT_BANNED, 'account is quarantined');
    }
    if (!acc.pass) throw new AppError(CODES.CONFIG_ERROR, 'account has no password');
    const metro = acc.city ? findMetro(acc.city) : null;
    if (acc.metro && metro && metro.city !== acc.metro) {
      throw new AppError(CODES.ACCOUNT_GEO_UNPINNED, `account ${acc.email} metro moved ${acc.metro} -> ${metro.city}`, {
        hint: 'Geo-jumping is a hard signal. Re-pin the account deliberately, never let it drift.',
      });
    }
    if (!acc.city || !acc.tz || (!acc.sticky_proxy_id && !this._useGpm())) {
      throw new AppError(CODES.ACCOUNT_GEO_UNPINNED, `account ${acc.email} is missing city/tz/sticky_proxy_id`, {
        hint: 'Run: node agent/bin/cli.js identity --action pin --email <e> --city "<city>" --proxy <host:port>',
      });
    }
    const derived = deriveProfile({ city: acc.city, fallbackTz: acc.tz, fallbackLocale: acc.locale });
    const derivedMetro = derived.source === 'metro' ? derived.city : null;
    if (derived.confident && (acc.tz !== derived.tz || acc.metro !== derivedMetro || acc.locale !== derived.locale)) {
      this.bridge.upsertAccount({ email: acc.email, tz: derived.tz, locale: derived.locale, metro: derivedMetro });
      acc.tz = derived.tz;
      acc.locale = derived.locale;
      acc.metro = derivedMetro;
    }
    return acc;
  }

  _ctxFor({ proxy, acc, cookies, userAgent }) {
    return authContext({ proxy, tz: acc.tz, locale: acc.locale, userAgent, cookies });
  }

  _sessionFromLogin(row, acc, proxy) {
    const s = row && row.session;
    if (!hasCookies(s)) throw new AppError(CODES.AUTH_INVALID, 'login returned no cookies');
    return {
      ...this._ctxFor({ proxy, acc, cookies: s.cookies, userAgent: s.ua }),
      ip: s.ip || '',
      source: 'login',
    };
  }

  async _login(acc, proxy, profileDir, browser) {
    const out = await withTimeout(
      this.adapter.login({
        email: acc.email, pass: acc.pass, proxy, tz: acc.tz, locale: acc.locale,
        profileDir, keepBrowser: true, browser: browser || null,
      }),
      this.cfg.timeouts.loginMs,
      CODES.NETWORK_TIMEOUT,
    );
    const row = out && out.row;
    if (!row || row.state !== 'ok' || !row.session) {
      const st = row && row.state;
      if (st === 'badpass' || st === 'closed' || st === 'notfound') {
        this.bridge.upsertAccount({ email: acc.email, state: 'dead', session: null });
        throw new AppError(CODES.ACCOUNT_BANNED, `login rejected: ${st}`);
      }
      if (st === 'link') {
        await this._handleMagicLink(acc, proxy);
        throw new AppError(CODES.LINK_ROTATE_RETRY, 'magic link handled');
      }
      if (st === 'tokfail' || st === 'noise' || st === 'block') {
        try { this.bridge.touchAccountAction(acc.email); } catch (e) { /* best effort */ }
        this.log.warn('ato_guard_stop', {
          account: acc.email, reason: st, proxy: proxy && proxy.key, noProxyRotation: true,
        });
        throw new AppError(CODES.NETWORK_TIMEOUT, `login could not mint a token: ${st} (no proxy rotation)`, {
          noProxyRotation: true,
        });
      }
      throw new AppError(CODES.AUTH_INVALID, `login failed: ${st || 'no row'}`);
    }
    const ctx = this._sessionFromLogin(row, acc, proxy);
    this.bridge.upsertAccount({
      email: acc.email, state: 'valid', session: ctx, cookieAt: now(), lastLoginAt: now(),
      lastIp: row.session.ip || acc.last_ip || null, profileDir,
    });
    if (proxy && this.proxies) this.proxies.report(proxy, true, '200');
    this.bridge.clearLinkAttempts(acc.email);
    return {
      ctx, browser: (out && out.browser) || browser || null,
      profile: row.stats || null,
      homeAddress: row.homeAddress || null,
    };
  }

  async _handleMagicLink(acc, proxy) {
    const max = Math.max(1, Number(this.cfg.recon.linkMaxAttempts) || 10);
    const seen = this.bridge.recordLinkAttempt(acc.email);
    if (seen >= max) {
      this.bridge.upsertAccount({ email: acc.email, state: 'needs_email', session: null });
      this.log.warn('login_link_cap', { account: acc.email, seen, max });
      throw new AppError(CODES.NEEDS_EMAIL, `magic link persists after ${seen} exits; email confirmation required`);
    }
    const next = await this._rotateLoginExit(acc, proxy);
    if (!next) {
      // No exit to rotate to *this* run is not proof the account needs email:
      // keep retrying on the normal backoff until the attempt budget is spent.
      const retryMs = this._linkNoExitDelay();
      this.log.warn('login_link_no_exit_retry', {
        account: acc.email, seen, max, metro: acc.metro || acc.city || null, retryMs,
      });
      throw new AppError(CODES.LINK_ROTATE_RETRY, `magic link; no exit available yet (${seen}/${max})`, {
        rotated: false, retryAfterMs: retryMs,
      });
    }
    this.log.warn('login_link_rotate', { account: acc.email, seen, max, from: proxy && proxy.key, to: next.key });
    throw new AppError(CODES.LINK_ROTATE_RETRY, `magic link on a dirty exit; rotated within metro and will retry (${seen}/${max})`, {
      rotated: true, retryAfterMs: this._linkRetryDelay(),
    });
  }

  // One browser, opened once. Already authenticated -> reuse. Login required ->
  // cold login inside the same Chrome. A profile probe that cannot prove either
  // state is retryable and never damages the account.
  // The /profile read costs one in-page request: only refresh when the account
  // has never been synced or the snapshot is older than 24h.
  // Validation-only flow: cold login with the stored email/pass in a fresh
  // temporary profile (so a logged-in persistent profile cannot hide a rotated
  // password) and enrich the account profile snapshot. It never touches items,
  // targets, review_history or observer checks.
  _validationBlocked(acc) {
    const state = String((acc && acc.state) || '');
    if (/dead|banned|closed|removed/i.test(state)) return { code: CODES.ACCOUNT_BANNED, message: `account state is ${state}` };
    if (/needs_email/i.test(state)) return { code: CODES.NEEDS_EMAIL, message: 'account requires email confirmation' };
    if (/quarantined/i.test(state)) return { code: CODES.ACCOUNT_BANNED, message: 'account is quarantined' };
    return null;
  }

  _loadAccountForValidation(email) {
    const acc = this.bridge.getAccount(email);
    if (!acc) return { error: { code: CODES.NO_ACCOUNT, message: 'account is not in the agent store' } };
    const blocked = this._validationBlocked(acc);
    if (blocked) return { error: blocked };
    if (!acc.pass) return { error: { code: CODES.CONFIG_ERROR, message: 'account has no password' } };
    if (acc.city && acc.metro) {
      const metro = findMetro(acc.city);
      if (metro && metro.city !== acc.metro) {
        return { error: { code: CODES.ACCOUNT_GEO_UNPINNED, message: `account ${acc.email} metro moved ${acc.metro} -> ${metro.city}` } };
      }
    }
    const derived = deriveProfile({ city: acc.city, fallbackTz: acc.tz, fallbackLocale: acc.locale });
    const tz = acc.tz || (acc.city && derived.confident ? derived.tz : null) || (this.cfg.recon && this.cfg.recon.defaultTz) || null;
    const locale = acc.locale || (acc.city && derived.confident ? derived.locale : null) || 'en-US';
    return { acc: { ...acc, tz, locale } };
  }

  _proxyUsage() {
    const usage = new Map();
    try {
      for (const a of this.bridge.db.prepare('SELECT sticky_proxy_id FROM accounts WHERE sticky_proxy_id IS NOT NULL').all()) {
        const id = String(a.sticky_proxy_id);
        usage.set(id, (usage.get(id) || 0) + 1);
      }
    } catch (e) { /* best effort */ }
    return usage;
  }

  _liveValidationProxies(poolArg = null) {
    const pool = poolArg || this.proxies;
    if (!pool || typeof pool.alive !== 'function') return [];
    let live = [];
    try { live = pool.alive() || []; } catch (e) { live = []; }
    const allowShared = !!(this.cfg && this.cfg.observer && this.cfg.observer.allowSharedGateway);
    if (allowShared || !live.length) return live;
    let hosts = new Set();
    try {
      const obsPath = this.cfg && this.cfg.observer && this.cfg.observer.proxyPoolPath;
      if (obsPath) {
        const { ProxyPool } = require('../state/proxies');
        const obsPool = ProxyPool.fromFile(obsPath);
        hosts = new Set((obsPool.all ? obsPool.all() : []).map(px => String(px.host || '').toLowerCase()).filter(Boolean));
      }
    } catch (e) { hosts = new Set(); }
    if (!hosts.size) return live;
    return live.filter(px => !hosts.has(String(px.host || '').toLowerCase()));
  }

  _proxyRankForMetro(px, metro) {
    const geo = parseProxyGeo(px);
    if (!geo) return 99;
    const pm = geo.city ? findMetro(geo.city) : null;
    const ps = geo.state ? stateAbbr(geo.state) : (pm ? pm.state : null);
    if (metro) {
      const city = String(metro.city || '');
      const base = city.split(',')[0].trim().toLowerCase();
      const pCity = geo.city ? String(geo.city).trim().toLowerCase() : '';
      if (pm && pm.city === city) return 0;
      if (pCity && (pCity === city.toLowerCase() || pCity === base)) return 0;
      if (ps && ps === metro.state) return 1;
      if (ps && policy.sameRegion(metro.state, ps)) return 2;
      return 3;
    }
    return 0;
  }

  // Borrow one live exit round-robin for an unpinned account. A fixed login
  // proxy is then used for every request of that account's validation session.
  _borrowProxy(acc, poolArg = null, excludeKeys = null) {
    const pool = poolArg || this.proxies;
    let live = this._liveValidationProxies(pool);
    if (excludeKeys && excludeKeys.size) {
      live = live.filter(px => px && px.key && !excludeKeys.has(String(px.key)));
    }
    if (!live.length) return null;
    if (acc && acc.city) {
      const metro = findMetro(acc.city) || { city: acc.city, state: stateOfCity(acc.city) };
      const matching = live.filter(px => this._proxyRankForMetro(px, metro) <= 2);
      if (matching.length) live = matching;
    }
    const idx = this._borrowCounter++ % live.length;
    return live[idx];
  }

  // Preferred auto-pin order: same metro/city > same state > state cluster.
  // Always selects from the main posting pool; the borrowed login proxy wins
  // ties only when it also belongs to that pool.
  _pickPinProxy(metro, preferred) {
    if (!metro || !metro.city) return null;
    const live = this._liveValidationProxies(this.proxies);
    if (!live.length) return null;
    const usage = this._proxyUsage();
    const score = px => (this.proxies && typeof this.proxies.score === 'function' ? this.proxies.score(px) : 0);
    const candidates = [];
    for (const px of live) {
      const rank = this._proxyRankForMetro(px, metro);
      if (rank <= 2) candidates.push({ px, rank });
    }
    if (!candidates.length) return null;
    const best = Math.min(...candidates.map(x => x.rank));
    const pool = candidates.filter(x => x.rank === best).map(x => x.px);
    if (preferred && preferred.key) {
      const hit = pool.find(px => px.key === preferred.key);
      if (hit) return hit;
    }
    pool.sort((a, b) => ((usage.get(a.key) || 0) - (usage.get(b.key) || 0))
      || (score(b) - score(a))
      || String(a.key).localeCompare(String(b.key)));
    return pool[0];
  }

  _proxyMatchesMetro(px, metro) {
    const geo = parseProxyGeo(px);
    if (!geo) return { known: false, matches: true };
    let ps = geo.state ? stateAbbr(geo.state) : null;
    if (!ps && geo.city) {
      const pm = findMetro(geo.city);
      ps = pm ? pm.state : null;
    }
    if (!ps) return { known: false, matches: true };
    return { known: true, matches: ps === metro.state || policy.sameRegion(metro.state, ps) };
  }

  _geoOutForAccount(acc, extraState = null) {
    const city = (acc && acc.city) || null;
    const state = city ? stateOfCity(city) : null;
    return {
      city,
      state: state || extraState || null,
      tz: (acc && acc.tz) || null,
      mismatch: false,
    };
  }

  // Apply home_address -> city/tz and auto-pin. 30-metro addresses map to the
  // canonical metro; other valid US "City, ST" addresses keep city="City, ST"
  // with metro=null and the state default tz; only an empty/unknown state is
  // unmapped_geo (raw address stays in DB + sheet, never New York fallback).
  _syncValidationGeo(email, homeAddress, opts = {}, borrowedProxy = null) {
    const acc = this.bridge.getAccount(email) || { email };
    const raw = homeAddress ? String(homeAddress).trim() : '';
    const patch = { email };
    let changed = false;
    let pinStatus = 'skipped';
    let mismatch = false;
    let extraState = null;
    let mapped = null;
    if (!raw) {
      pinStatus = 'no_home_address';
    } else {
      mapped = geoFromHomeAddress(raw);
      if (!mapped || !mapped.ok) {
        pinStatus = 'unmapped_geo';
        extraState = mapped && mapped.state ? mapped.state : null;
      } else {
        const existingCity = acc.city || '';
        const existingMetro = existingCity ? findMetro(existingCity) : null;
        mismatch = !!(existingCity && mapped.city && !sameGeoCity(existingCity, mapped.city));
        const syncGeo = !!opts.syncGeo;
        const geoChanged = !existingCity || (syncGeo && mismatch);
        let effCity = existingCity || mapped.city;
        let effMetro = existingMetro || null;
        if (geoChanged) {
          patch.city = mapped.city;
          patch.metro = mapped.metro || null;
          patch.tz = mapped.tz;
          patch.locale = mapped.locale;
          effCity = mapped.city;
          effMetro = /** @type {any} */ ({ city: mapped.city, state: mapped.state, tz: mapped.tz });
        } else {
          if (!acc.tz && existingMetro) { patch.tz = existingMetro.tz; }
          if (!acc.metro && existingMetro) { patch.metro = existingMetro.city; }
        }
        const geoMetro = /** @type {any} */ (findMetro(effCity) || effMetro || { city: mapped.city, state: mapped.state });
        const pinned = acc.sticky_proxy_id && this.proxies && typeof this.proxies.byId === 'function'
          ? this.proxies.byId(acc.sticky_proxy_id) : null;
        const pinnedCheck = acc.sticky_proxy_id && pinned
          ? this._proxyMatchesMetro(pinned, geoMetro)
          : { known: false, matches: true };
        let needPin = false;
        if (!acc.sticky_proxy_id) needPin = true;
        else if (geoChanged && pinnedCheck.known && !pinnedCheck.matches) needPin = true;
        if (needPin) {
          if (geoMetro && geoMetro.city) {
            const chosen = this._pickPinProxy(geoMetro, borrowedProxy);
            if (chosen) {
              patch.stickyProxyId = chosen.key;
              patch.proxySession = chosen.u || null;
              pinStatus = 'pinned_auto';
            } else {
              if (acc.sticky_proxy_id) { patch.stickyProxyId = null; patch.proxySession = null; }
              pinStatus = 'no_matching_proxy';
            }
          } else {
            pinStatus = 'no_matching_proxy';
          }
        } else if (acc.sticky_proxy_id) {
          pinStatus = 'kept_existing';
        } else {
          pinStatus = 'no_matching_proxy';
        }
      }
    }
    if (Object.keys(patch).length > 1) {
      this.bridge.upsertAccount(patch);
      changed = true;
    }
    const finalAcc = this.bridge.getAccount(email) || acc;
    return {
      pinStatus,
      changed,
      geo: {
        city: finalAcc.city || null,
        state: stateOfCity(finalAcc.city) || extraState || (mapped && mapped.ok ? mapped.state : null) || null,
        tz: finalAcc.tz || null,
        mismatch: !!mismatch,
      },
    };
  }

  // The login browser clock must match the exit country/zone (playbook
  // modules/02 §4): a US exit with a mismatched timezone is answered with
  // login_two_factor / magic link for every row. Pinned accounts already have
  // acc.tz; for a borrowed/unpinned exit ask ipinfo *through that exit*.
  async _validationLoginTz(acc, proxy) {
    if (acc && acc.tz) return { tz: acc.tz, source: 'account' };
    const pg = parseProxyGeo(proxy);
    let stateCode = pg && pg.state ? stateAbbr(pg.state) : null;
    if (!stateCode && pg && pg.city) {
      const pm = findMetro(pg.city);
      stateCode = pm ? pm.state : null;
    }
    if (proxy && !this.offline && (!pg || !pg.state)
        && this.exitGeo && typeof this.exitGeo.geoFor === 'function') {
      try {
        const geo = await this.exitGeo.geoFor(proxy);
        if (geo) {
          const tz = geo.timezone || (geo.region ? stateDefaultTz(geo.region) : null);
          if (tz) return { tz, source: 'exit_geo' };
          if (geo.region) stateCode = stateAbbr(geo.region) || stateCode;
        }
      } catch (e) { /* fall through to state/default zone */ }
    }
    const tz = (stateCode && stateDefaultTz(stateCode))
      || (this.cfg.recon && this.cfg.recon.defaultTz)
      || 'America/Chicago';
    return { tz, source: stateCode ? 'proxy_state' : 'default' };
  }

  // Validation-only flow: for each account exactly one browser and one proxy
  // from the first page load through login, profile fetch and session capture.
  // Never creates items/targets and never touches review_history/observer.
  // A magic-link answer is a blocker, not a credential verdict: Yelp did not
  // compare the password. Record the attempt, rotate to a fresh exit (same-geo
  // for pinned accounts honoring verifyExitGeoOnRotate; next live exit for
  // borrowed ones), and stop after the playbook's 2-3 clean-exit gate or the
  // account's recon.linkMaxAttempts budget. The account state is left
  // unresolved (never dead) because a burned exit can hit valid accounts too.
  async validateAccount(email, opts = {}) {
    const emailStr = String(email || '').trim();
    const recon = (this.cfg && this.cfg.recon) || {};
    const maxAttempts = Math.max(1, Number(recon.linkMaxAttempts) || 10);
    const n = Number(opts.maxLinkExits != null ? opts.maxLinkExits : 3);
    const exitCap = Math.max(1, Math.min(3, Number.isFinite(n) ? Math.floor(n) : 3));
    const maxExits = Math.min(maxAttempts, exitCap);
    const pre = emailStr ? this.bridge.getAccount(emailStr) : null;
    if (pre && Number(pre.link_attempts || 0) >= maxAttempts) {
      return {
        email: emailStr, verdict: 'blocked', ok: false, code: CODES.NEEDS_EMAIL,
        reason: `magic link blocker: attempt budget exhausted (${Number(pre.link_attempts || 0)}/${maxAttempts}); use a clean exit/email confirmation and reset attempts`,
        authMode: null, pinStatus: 'skipped', geo: this._geoOutForAccount(pre), ms: 0,
        linkAttempts: Number(pre.link_attempts || 0),
      };
    }
    const tried = new Set();
    /** @type {any} */
    const localOpts = { ...opts };
    let res = null;
    let attempts = 0;
    for (let attempt = 1; attempt <= maxExits; attempt++) {
      localOpts.excludeProxyKeys = tried;
      localOpts._lastProxyKey = null;
      res = await this._validateAccountOnce(emailStr, localOpts);
      attempts = attempt;
      const usedKey = localOpts._lastProxyKey ? String(localOpts._lastProxyKey) : null;
      if (usedKey) tried.add(usedKey);
      if (!res || res.verdict !== 'link') break;
      const accNow = this.bridge.getAccount(emailStr);
      const seen = Number(res.linkAttempts || 0) || Number((accNow && accNow.link_attempts) || 0);
      res.linkAttempts = seen;
      res.retryAfterMs = this._linkRetryDelay();
      if (seen >= maxAttempts) break;
      if (attempt >= maxExits) break;
      if (this.offline) break;
      const acc = accNow;
      if (!acc) break;
      if (acc.sticky_proxy_id) {
        const current = this.proxies && typeof this.proxies.byId === 'function' ? this.proxies.byId(usedKey) : null;
        let next = null;
        try { next = await this._rotateLoginExit(acc, current, { report: false }); } catch (e) { next = null; }
        if (!next) break;
      } else {
        const pool = this.validateProxies || this.proxies;
        const live = pool && typeof pool.alive === 'function' ? pool.alive() : [];
        const hasNext = live.some(px => px && px.key && !tried.has(String(px.key)));
        if (!hasNext) break;
      }
      this.log.warn('validate_link_rotate', {
        account: emailStr, attempt, next: attempt + 1, max: maxExits, exitsTried: tried.size,
        backoffMs: res.retryAfterMs,
      });
    }
    if (res && res.verdict === 'link') {
      res.linkExitsTried = attempts;
      res.linkRotateMs = Math.max(5000, Number(recon.linkRotateMs) || 30000);
      if (attempts > 1) {
        res.reason = `magic link persisted across ${attempts} clean exits; password not compared (dirty exit/email confirmation blocker)`;
      }
    } else if (res && attempts > 1) {
      res.linkExitsTried = attempts;
    }
    return res;
  }

  /**
   * @param {string} email
   * @param {any} [opts]
   */
  async _validateAccountOnce(email, opts = {}) {
    const t0 = now();
    const emailStr = String(email || '').trim();
    const emptyGeo = { city: null, state: null, tz: null, mismatch: false };
    if (!emailStr) {
      return { email: emailStr, verdict: 'blocked', ok: false, code: CODES.NO_ACCOUNT, reason: 'missing email', authMode: null, pinStatus: 'skipped', geo: emptyGeo, ms: 0 };
    }
    const loaded = this._loadAccountForValidation(emailStr);
    if (loaded.error) {
      const rawAcc = this.bridge.getAccount(emailStr) || {};
      return {
        email: emailStr, verdict: 'blocked', ok: false, code: loaded.error.code, reason: loaded.error.message,
        authMode: null, pinStatus: 'skipped', geo: this._geoOutForAccount(rawAcc), ms: now() - t0,
      };
    }
    const acc = loaded.acc;
    const forceCold = !!opts.forceCold;
    const blockHeavyAssets = opts.blockHeavyAssets !== false;
    const fastFail = opts.fastFail !== false;
    const stagger = opts.stagger || { minMs: 800, maxMs: 1800 };
    let proxy = null;
    let borrowed = false;
    let proxyPool = this.proxies;
    if (acc.sticky_proxy_id) {
      try {
        proxy = this._proxyFor(acc);
      } catch (e) {
        const info = classifyError(e);
        return {
          email: emailStr, verdict: 'blocked', ok: false, code: info.code, reason: info.message,
          waitMs: Math.max(0, Number(e && e.meta && e.meta.retryAfterMs) || 0),
          authMode: null, pinStatus: 'skipped', geo: this._geoOutForAccount(acc), ms: now() - t0,
        };
      }
      if (!this.offline) {
        const gate = policy.preflightInfraGate({
          cfg: this.cfg, bridge: this.bridge, account: acc, proxy, proxyPool: this.proxies,
          nowMs: now(), exitIp: (acc.sticky_proxy_id && acc.last_ip) || '',
          skipIpGuard: true, skipGeoChecks: !acc.city, log: this.log,
        });
        if (!gate.ok) {
          const b = gate.blockers[0] || { code: CODES.UNKNOWN_ERROR, message: 'infra gate blocked' };
          return {
            email: emailStr, verdict: 'blocked', ok: false, code: b.code, reason: b.message,
            waitMs: Math.max(0, Number(b.waitMs) || 0),
            authMode: null, pinStatus: 'skipped', geo: this._geoOutForAccount(acc), ms: now() - t0,
          };
        }
      }
    } else if (!this.offline) {
      const sourcePool = this.validateProxies || this.proxies;
      proxy = this._borrowProxy(acc, sourcePool, opts.excludeProxyKeys || null);
      if (!proxy) {
        return {
          email: emailStr, verdict: 'blocked', ok: false, code: CODES.PROXY_EXHAUSTED,
          reason: 'no live proxy available to borrow', authMode: null, pinStatus: 'skipped',
          geo: this._geoOutForAccount(acc), ms: now() - t0,
        };
      }
      borrowed = true;
      proxyPool = sourcePool;
    }
    if (opts && typeof opts === 'object') opts._lastProxyKey = proxy && proxy.key ? String(proxy.key) : null;
    const reportProxy = (ok, code) => {
      if (!proxy || this.offline || !proxyPool || typeof proxyPool.report !== 'function') return;
      try { proxyPool.report(proxy, ok, code); } catch (e) { /* best effort */ }
    };
    const tzInfo = await this._validationLoginTz(acc, proxy);
    const loginTz = tzInfo.tz;
    const loginLocale = acc.locale || 'en-US';
    if (!this.offline) {
      this.log.info('login_tz', {
        account: acc.email, tz: loginTz, source: tzInfo.source,
        exit: proxy && proxy.key ? String(proxy.key).slice(0, 48) : null,
      });
    }

    const emailHash = sha1(emailStr);
    const tmpRoot = this.cfg.tmpDir || path.join(this.cfg.dataDir || '.', 'tmp');
    const tmpDir = path.join(tmpRoot, `validate-${emailHash}`);
    const persistentDir = path.join(this.cfg.profiles.dir, emailHash);
    let persistentExists = false;
    try { persistentExists = fs.existsSync(persistentDir) && fs.statSync(persistentDir).isDirectory(); } catch (e) { persistentExists = false; }
    const usePersistent = !forceCold && persistentExists;
    const workDir = usePersistent ? persistentDir : tmpDir;
    if (!usePersistent) {
      try { await safeRm(tmpDir); } catch (e) { /* best effort */ }
    }
    try { fs.mkdirSync(workDir, { recursive: true }); } catch (e) { /* Chrome creates it */ }

    let browser = null;
    const localBrowsers = new Set();
    const trackBrowser = (h) => {
      if (!h) return;
      browser = h;
      localBrowsers.add(h);
      this.validateBrowsers.add(h);
    };
    let authMode = forceCold ? 'cold_temp' : (persistentExists ? 'reused' : 'cold_promoted');
    let valid = null;
    let failure = null;
    const mapErr = (e) => {
      const info = classifyError(e);
      return { verdict: info.retryable ? 'retryable' : 'error', ok: false, code: info.code, reason: info.message };
    };
    const reportNetFailure = (code) => {
      const mapped = code === CODES.RATE_LIMITED ? '429' : (code === CODES.PROXY_DEAD ? '403' : 'TIMEOUT');
      reportProxy(false, mapped);
    };
    const attemptLogin = async () => {
      const res = await withTimeout(
        this.adapter.login({
          email: acc.email, pass: acc.pass, proxy, tz: loginTz, locale: loginLocale,
          profileDir: workDir, keepBrowser: true, browser: browser || null,
          blockHeavyAssets, fastFail, stagger,
        }),
        Number(this.cfg.timeouts.loginMs || 180000) + 5000,
        CODES.NETWORK_TIMEOUT,
      );
      if (res && res.browser) trackBrowser(res.browser);
      const row = (res && res.row) || {};
      const st = String(row.state || '');
      if (st === 'ok') {
        let ctxSession;
        try { ctxSession = this._sessionFromLogin(row, acc, proxy); }
        catch (e) { const info = classifyError(e); return { error: { verdict: 'retryable', ok: false, code: info.code, reason: info.message } }; }
        this.bridge.upsertAccount({
          email: acc.email, state: 'valid', session: ctxSession, cookieAt: now(), lastLoginAt: now(),
          lastIp: row.session.ip || acc.last_ip || null, profileDir: workDir,
        });
        reportProxy(true, '200');
        this.bridge.clearLinkAttempts(acc.email);
        const profile = row.stats && typeof row.stats === 'object' && row.stats.s !== -1 ? row.stats : null;
        return { profile, homeAddress: row.homeAddress || null };
      }
      if (st === 'badpass' || st === 'closed' || st === 'notfound') {
        this.bridge.upsertAccount({ email: acc.email, state: 'dead', session: null });
        this.log.warn('validate_invalid', { account: acc.email, detail: st });
        return { error: { verdict: 'invalid', ok: false, code: CODES.ACCOUNT_BANNED, detail: st, reason: `login rejected: ${st}` } };
      }
      if (st === 'link') {
        // Yelp did not compare the password: exit/device blocker, never a
        // credential verdict. Count the attempt against linkMaxAttempts and let
        // validateAccount rotate exits (the account state stays unresolved).
        reportProxy(false, 'LINK');
        let seen = 0;
        try { seen = this.bridge.recordLinkAttempt(acc.email); }
        catch (e) { seen = Number(acc.link_attempts || 0) + 1; }
        this.log.warn('validate_link', {
          account: acc.email, link_attempts: seen,
          exit: proxy && proxy.key ? String(proxy.key).slice(0, 48) : null,
        });
        return {
          error: {
            verdict: 'link', ok: false, code: CODES.NEEDS_EMAIL, detail: 'link', linkAttempts: seen,
            reason: 'magic link blocker: password not compared (dirty exit/device or email confirmation)',
          },
        };
      }
      if (st === 'block') {
        reportProxy(false, '403');
        return { error: { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, detail: 'block', reason: `login state: ${st}` } };
      }
      if (st === 'r429') {
        reportProxy(false, '429');
        return { error: { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, detail: 'r429', reason: `login state: ${st}` } };
      }
      if (st === 'tokfail') {
        reportProxy(false, 'TOKFAIL');
        return { error: { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, detail: 'tokfail', reason: `login state: ${st}` } };
      }
      if (st === 'unable') {
        reportProxy(false, 'TOKFAIL');
        return { error: { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, detail: 'unable', reason: `login state: ${st}` } };
      }
      const retryable = ['noise', 'nozss'].includes(st);
      return {
        error: {
          verdict: retryable ? 'retryable' : 'failed', ok: false,
          code: retryable ? CODES.NETWORK_TIMEOUT : CODES.AUTH_INVALID,
          detail: st || 'unknown', reason: `login state: ${st || 'unknown'}`,
        },
      };
    };

    try {
      if (typeof this.adapter.openProfile === 'function') {
        const checkMs = Math.max(5000, Number(this.cfg.timeouts.profileCheckMs || 45000));
        const opening = this.adapter.openProfile({
          proxy, tz: loginTz, locale: loginLocale, profileDir: workDir,
          ip: proxy && proxy.key, email: acc.email,
          timeoutMs: Math.max(5000, checkMs - 20000), readStats: true, seed: acc.email,
          blockHeavyAssets, stagger,
          skipSessionCheck: !usePersistent && !(opts && Array.isArray(opts.precheckCookie) && opts.precheckCookie.length),
          precheckCookies: opts && Array.isArray(opts.precheckCookie) ? opts.precheckCookie : null,
        });
        let opened = null;
        try {
          opened = await withTimeout(opening, checkMs, CODES.NETWORK_TIMEOUT);
        } catch (e) {
          opening.then(late => { try { if (late && late.browser) hygiene.closeBrowser(late.browser, { log: this.log }); } catch (x) { /* ignore */ } }).catch(() => {});
          failure = mapErr(e);
          reportNetFailure(classifyError(e).code);
        }
        if (opened) {
          trackBrowser(opened.browser || null);
          if (!forceCold && opened.loggedIn && hasCookies(opened.session)) {
            authMode = opts && Array.isArray(opts.precheckCookie) && opts.precheckCookie.length ? 'cookie_reuse' : 'reused';
            const ctx = this._ctxFor({ proxy, acc, cookies: opened.session.cookies, userAgent: opened.session.ua });
            ctx.ip = opened.session.ip || '';
            this.bridge.upsertAccount({
              email: acc.email, state: 'valid', session: ctx, cookieAt: now(),
              lastIp: opened.session.ip || acc.last_ip || null, profileDir: persistentDir,
            });
            reportProxy(true, '200');
            this.bridge.clearLinkAttempts(acc.email);
            valid = {
              profile: opened.stats && typeof opened.stats === 'object' && opened.stats.s !== -1 ? opened.stats : null,
              homeAddress: opened.homeAddress || null,
            };
          } else if (opened.loginRequired || forceCold || !opened.loggedIn || opened.skippedCheck) {
            if (!opened.loginRequired && !opened.loggedIn && !forceCold && !opened.skippedCheck) {
              failure = { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, reason: `profile check inconclusive: ${opened.reason || opened.url || 'unknown'}` };
            } else {
              try {
                const res = await attemptLogin();
                if (res.error) failure = res.error;
                else {
                  authMode = forceCold ? 'cold_temp' : (persistentExists ? 'cold_promoted' : 'cold_promoted');
                  valid = res;
                }
              } catch (e) {
                const info = classifyError(e);
                reportNetFailure(info.code);
                failure = mapErr(e);
              }
            }
          } else {
            failure = { verdict: 'retryable', ok: false, code: CODES.NETWORK_TIMEOUT, reason: 'profile check returned no session' };
          }
        }
      } else {
        authMode = this.offline ? 'offline' : (forceCold ? 'cold_temp' : 'cold_promoted');
        try {
          const res = await attemptLogin();
          if (res.error) failure = res.error;
          else valid = res;
        } catch (e) {
          reportNetFailure(classifyError(e).code);
          failure = mapErr(e);
        }
      }
    } finally {
      for (const h of [...localBrowsers]) {
        this.validateBrowsers.delete(h);
        try { await hygiene.closeBrowser(h, { log: this.log }); } catch (e) { /* ignore */ }
      }
      if (usePersistent && persistentDir) {
        try { hygiene.pruneProfileCache(persistentDir, { log: this.log }); } catch (e) { /* ignore */ }
      }
    }

    if (valid) {
      let profilePromoted = false;
      let promoteError = null;
      if (workDir === tmpDir) {
        if (!forceCold && !opts.noPromote) {
          try {
            await hygiene.stripProfileCaches(tmpDir, { log: this.log });
            fs.mkdirSync(path.dirname(persistentDir), { recursive: true });
            await safeRename(tmpDir, persistentDir);
            profilePromoted = true;
          } catch (e) {
            promoteError = String(e && e.message || e).slice(0, 160);
          }
        }
        if (!profilePromoted) { try { await safeRm(tmpDir); } catch (e) { /* best effort */ } }
      }
      if (profilePromoted || usePersistent) {
        this.bridge.upsertAccount({ email: acc.email, profileDir: persistentDir });
      } else {
        this.bridge.upsertAccount({ email: acc.email, profileDir: acc.profile_dir || null });
      }
      const profile = valid.profile;
      const homeAddress = valid.homeAddress;
      let saved = { changed: false };
      if (profile || homeAddress) {
        saved = this.bridge.saveProfile(acc.email, { profile: profile || undefined, homeAddress: homeAddress || undefined });
      }
      const pinPreferred = borrowed && proxyPool === this.proxies ? proxy : null;
      const geoRes = this._syncValidationGeo(acc.email, homeAddress, { syncGeo: !!opts.syncGeo }, pinPreferred);
      const needsSheetSync = !opts.noSheet && (saved.changed || geoRes.changed || !this.bridge.kvGet(`sheet:synced:${acc.email}`));
      let sheetSynced = false;
      if (needsSheetSync && !opts.deferSheet) {
        const sync = await this._syncAccountSheet(acc.email);
        sheetSynced = !!(sync && sync.updated > 0);
      }
      const summary = profile ? {
        name: profile.name || null,
        reviews: Number.isFinite(Number(profile.reviews)) ? Number(profile.reviews) : null,
        photos: Number.isFinite(Number(profile.photos)) ? Number(profile.photos) : null,
        friends: Number.isFinite(Number(profile.friends)) ? Number(profile.friends) : null,
        elite: !!profile.elite,
      } : null;
      this.log.info('validate_ok', {
        account: acc.email, changed: !!saved.changed, sheet: sheetSynced, authMode, pinStatus: geoRes.pinStatus,
      });
      return {
        email: emailStr, verdict: 'valid', ok: true, code: CODES.OK,
        authMode, pinStatus: geoRes.pinStatus, geo: geoRes.geo,
        profile: summary, homeAddress, profileChanged: !!saved.changed,
        profilePromoted, promoteError, sheetSynced, needsSheetSync, geoChanged: !!geoRes.changed, ms: now() - t0,
      };
    }

    if (workDir === tmpDir) {
      try { await safeRm(tmpDir); } catch (e) { /* best effort */ }
    }
    const fail = failure || { verdict: 'failed', ok: false, code: CODES.UNKNOWN_ERROR, reason: 'validation produced no result' };
    const current = this.bridge.getAccount(emailStr) || acc;
    return {
      email: emailStr, ...fail, authMode, pinStatus: 'skipped',
      geo: this._geoOutForAccount(current), ms: now() - t0,
    };
  }

  _profileStale(acc) {
    const at = Number(acc && acc.profile_synced_at || 0);
    if (!acc || !acc.profile || !at) return true;
    return now() - at > 24 * 3600e3;
  }

  _useGpm() {
    if (this.offline) return false;
    if (!(this.cfg && this.cfg.posting && this.cfg.posting.driver === 'gpmlogin')) return false;
    // Only the real Yelp adapter uses the GPMLogin driver. Injected test doubles
    // and the mock adapter keep the original openProfile/login path.
    try {
      const { YelpAdapter } = require('../adapters/yelp');
      return this.adapter instanceof YelpAdapter;
    } catch (e) { return false; }
  }

  // GPMLogin path for posting: session-only (DB -> Sheet -> precheck), never a
  // password login. The profile is opened by GPMLogin and closed via stop_profile.
  async _openSessionGpm(acc, proxy) {
    const gpmlogin = require('../browser/gpmlogin');
    const sessionSeed = require('../browser/sessionSeed');
    const sheetSync = require('../ops/sheetSync');
    const gcfg = this.cfg.gpmlogin || {};
    const allowSheet = (gcfg.sheetFallback || 'on-missing') !== 'off';
    const sheetReader = allowSheet ? (email) => sheetSync.readAccountCookie({ cfg: this.cfg, email }) : null;
    const budget = Number(gcfg.startTimeoutMs || 30000) * 3 + 60000;
    const opening = gpmlogin.openProfileForPosting({
      cfg: this.cfg, bridge: this.bridge, log: this.log,
      account: acc, proxy, exitGeo: this.exitGeo, sheetReader,
    });
    let opened;
    try {
      opened = await withTimeout(opening, budget, CODES.GPM_INFRA);
    } catch (e) {
      opening.then(late => { try { if (late && late.browser) hygiene.closeBrowser(late.browser, { log: this.log }); } catch (x) { /* ignore */ } }).catch(() => {});
      if (e && [CODES.GPM_SESSION_FAILED, CODES.GPM_INFRA, CODES.GPM_TZ_MISMATCH].includes(e.code)) throw e;
      const info = classifyError(e);
      throw new AppError(CODES.GPM_INFRA, `GPMLogin open failed: ${truncate(info.message, 160)}`);
    }
    const sess = (opened && opened.session) || {};
    const cookies = Array.isArray(sess.cookies) ? sess.cookies : [];
    if (!hasCookies({ cookies })) {
      try { if (opened && opened.browser) await opened.browser.close(); } catch (e) { /* ignore */ }
      throw new AppError(CODES.GPM_SESSION_FAILED, gpmlogin.conf(this.cfg).sessionFailureMessage, { detail: 'empty_capture' });
    }
    const ctx = this._ctxFor({ proxy, acc, cookies, userAgent: sess.ua || sess.user_agent || '' });
    ctx.ip = sess.ip || '';
    if (sess.tz) ctx.tz = sess.tz;
    const dbSession = gpmlogin.storedSession(sess, proxy, acc);
    const newFp = sessionSeed.cookiesFingerprint(cookies);
    const oldCookies = acc.session && Array.isArray(acc.session.cookies) ? acc.session.cookies : [];
    const oldFp = oldCookies.length ? sessionSeed.cookiesFingerprint(oldCookies) : '';
    const changed = !oldFp || oldFp !== newFp || opened.source !== 'db';
    if (changed) {
      this.bridge.upsertAccount({ email: acc.email, session: dbSession, cookieAt: now() });
      this.log.info('gpm_session_refreshed', { email: acc.email, source: opened.source, cookies: cookies.length });
    }
    if (this.proxies && typeof this.proxies.report === 'function') {
      try { this.proxies.report(proxy, true, '200'); } catch (e) { /* health is best effort */ }
    }
    this.log.info('gpm_profile_opened', {
      email: acc.email, profileId: opened.profileId || null, source: opened.source || null, tz: opened.browserTz || null,
    });
    return { ctx, browser: opened.browser, profile: null, homeAddress: null, reused: true, sessionChanged: changed };
  }

  async _openSession(acc, proxy, profileDir) {
    if (this._useGpm()) return this._openSessionGpm(acc, proxy);
    let opened = null;
    let browser = null;
    const readStats = this._profileStale(acc);

    if (typeof this.adapter.openProfile === 'function') {
      const checkMs = Math.max(5000, Number(this.cfg.timeouts.profileCheckMs || 45000));
      const opening = this.adapter.openProfile({
        proxy, tz: acc.tz, locale: acc.locale, profileDir, ip: proxy && proxy.key, email: acc.email,
        timeoutMs: Math.max(5000, checkMs - 20000),
        readStats,
      });
      try {
        opened = await withTimeout(opening, checkMs, CODES.NETWORK_TIMEOUT);
      } catch (e) {
        opening.then(late => { try { if (late && late.browser) hygiene.closeBrowser(late.browser, { log: this.log }); } catch (x) { /* ignore */ } }).catch(() => {});
        if (e && e.code && e.code !== CODES.NETWORK_TIMEOUT) throw e;
        throw new AppError(CODES.NETWORK_TIMEOUT, `profile check did not resolve in ${checkMs}ms`, {
          hint: 'Re-run later with a different proxy; do not delete cookies or re-auth by hand.',
        });
      }
      browser = (opened && opened.browser) || null;
      this.active = browser;
      if (opened && opened.loggedIn && hasCookies(opened.session)) {
        const ctx = this._ctxFor({ proxy, acc, cookies: opened.session.cookies, userAgent: opened.session.ua });
        ctx.ip = opened.session.ip || '';
        this.bridge.clearLinkAttempts(acc.email);
        if (proxy && this.proxies) this.proxies.report(proxy, true, '200');
        this.log.info('profile_session_reused', { account: acc.email, url: opened.url });
        return {
          ctx, browser, profile: opened.stats || null,
          homeAddress: opened.homeAddress || null,
          reused: true,
        };
      }
      if (opened && opened.loginRequired) {
        this.log.info('profile_login_required', { account: acc.email, url: opened.url, reason: opened.reason || 'login' });
        return this._login(acc, proxy, profileDir, browser);
      }
      if (opened && browser && browser.close) { try { browser.close(); } catch (e) { /* ignore */ } }
      this.active = null;
      throw new AppError(CODES.NETWORK_TIMEOUT, `profile check inconclusive: ${(opened && (opened.reason || opened.url)) || 'unknown'}`, {
        hint: 'Re-run later with a different proxy; do not delete cookies or re-auth by hand.',
      });
    }

    // Test doubles / transports without a profile probe may still provide a
    // stored authenticated session. Never accept an expired cookie set.
    if (hasCookies(acc.session)) {
      const ctx = this._ctxFor({ proxy, acc, cookies: acc.session.cookies, userAgent: acc.session.ua });
      try {
        const chk = await this.adapter.validateSession(ctx);
        if (chk && chk.ok) {
          this.bridge.clearLinkAttempts(acc.email);
          return { ctx, browser: null, profile: chk.profile || null };
        }
      } catch (e) { /* fall through to a cold login */ }
    }
    return this._login(acc, proxy, profileDir, null);
  }

  async _closeBrowser(handle, profileDir = null) {
    if (!handle) return;
    this.active = null;
    await hygiene.closeBrowser(handle, { log: this.log });
    if (profileDir) hygiene.pruneProfileCache(profileDir, { log: this.log });
  }

  _reportProxy(ctx, ok, code) {
    if (!this.proxies || this.offline) return;
    try {
      const px = ctx && ctx.proxy ? ctx.proxy() : null;
      if (px) this.proxies.report(px, ok, code);
    } catch (e) { /* best effort */ }
  }

  // Best-effort profile export. Runs after the job's Chrome is closed, bounded
  // to 8s, and only clears the local cookie jar when the sheet write succeeded.
  async _syncAccountSheet(email) {
    const s = this.cfg.sheet || {};
    if (!s.autoSync || this.offline) return null;
    try {
      const sheetSync = require('../ops/sheetSync');
      const res = await withTimeout(
        sheetSync.syncAccounts({
          cfg: this.cfg, bridge: this.bridge, emails: [email],
          append: true, onlyValid: true, log: this.log,
        }),
        15000,
        CODES.TIMEOUT,
      );
      if (res && res.updated > 0) {
        this.bridge.kvSet(`sheet:synced:${email}`, String(now()));
        if (s.clearSessionAfterSync) {
          this.bridge.clearSession(email);
          this.log.info('account_session_cleared', { email, reason: 'sheet_synced' });
        }
      }
      this.log.info('account_sheet_sync', { email, updated: res && res.updated, skipped: res && res.skipped });
      return res;
    } catch (e) {
      this.log.warn('account_sheet_sync_failed', { email, err: truncate(e && e.message, 160) });
      return null;
    }
  }

  // Review status tab: one row per encid, created on first use, updated in
  // place on later observer checks. Fire-and-forget is not enough for the CLI
  // (the process may exit); the finally block awaits this bounded write.
  async _syncReviewSheet(encid) {
    const s = this.cfg.sheet || {};
    if (!s.autoSync || this.offline || !encid) return null;
    try {
      const sheetSync = require('../ops/sheetSync');
      const res = await withTimeout(
        sheetSync.syncReviewRows({
          cfg: this.cfg, bridge: this.bridge, rows: [{ encid }], log: this.log,
        }),
        15000,
        CODES.TIMEOUT,
      );
      this.log.info('review_sheet_sync', { encid, updated: res && res.updated, appended: res && res.appended });
      return res;
    } catch (e) {
      this.log.warn('review_sheet_sync_failed', { encid, err: truncate(e && e.message, 160) });
      return null;
    }
  }

  _cdpAlive() {
    const h = this.active;
    if (!h) return false;
    // Test doubles do not expose a websocket; a real browser does.
    if (h.ws === undefined) return true;
    try { return !!h.ws && h.ws.readyState === 1; } catch (e) { return false; }
  }

  async _existingReview(ctx, item, browser = null) {
    const alias = String(item.target || (item.payload && item.payload.alias) || '');
    const browserTransport = this.cfg.adapters && this.cfg.adapters.actionTransport === 'browser';
    if (browserTransport && browser && this.adapter && typeof this.adapter.listMyReviewsInBrowser === 'function') {
      // Browser-only reconcile: the live Chrome session owns the cookies, so the
      // authenticated read never travels through the Node TLS pool.
      try {
        const list = await this.adapter.listMyReviewsInBrowser(browser, alias);
        return (Array.isArray(list) ? list : []).find(r => r && String(r.alias || '') === alias) || null;
      } catch (e) {
        // Fail closed: after a Post click (mutated=1) an unreadable profile must
        // never be interpreted as "no review yet" -> that would post a duplicate.
        if (Number(item.mutated) === 1) {
          throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile failed after submit: ${truncate(e && e.message, 160)}`, {
            hint: 'The review may already be live. The item stays retryable; reconcile again before any submit.',
          });
        }
        this.log.warn('execute_reconcile_browser_failed', { id: item.id, err: truncate(e && e.message, 160) });
        return null;
      }
    }
    if (!this.adapter || typeof this.adapter.listMyReviews !== 'function') return null;
    try {
      const list = await this.adapter.listMyReviews(ctx);
      return (Array.isArray(list) ? list : []).find(r => r && String(r.alias || '') === alias) || null;
    } catch (e) {
      this.log.warn('execute_reconcile_failed', { id: item.id, err: truncate(e.message, 160) });
      return null;
    }
  }

  // Light engagement at +1/+3/+5/+7 days after a posted review (GPMLogin only).
  _scheduleEngagement(item, encid) {
    if (!this._useGpm() || !encid) return;
    try {
      const gpmlogin = require('../browser/gpmlogin');
      gpmlogin.scheduleEngagement(this.cfg, item.account, encid, now());
    } catch (e) {
      this.log.warn('engagement_schedule_failed', { id: item.id, err: truncate(e && e.message, 120) });
    }
  }

  _scheduleObserver(item, encid) {
    try {
      if (!encid) return;
      const counts = this.cfg.observer && this.cfg.observer.cohortsDays ? this.cfg.observer.cohortsDays : [1, 3, 7, 30];
      const version = (this.cfg.observer && this.cfg.observer.configTag) || 'v2-single-engine';
      const tag = `${this.cfg.adapters.actionTransport || 'browser'}|${version}`;
      this.bridge.scheduleObserverChecks(item.id, item.target, encid, counts, tag);
    } catch (e) { /* scheduling must never fail an action */ }
  }

  _bumpAccount(item, created) {
    try {
      const acc = this.bridge.getAccount(item.account);
      if (!acc) return;
      this.bridge.upsertAccount({
        email: item.account,
        reviewCount: Number(acc.review_count || 0) + (created ? 1 : 0),
        lastReviewAt: created ? now() : acc.last_review_at,
      });
    } catch (e) { /* never fail an action for stats */ }
  }

  _dimensions(acc, target, session, item) {
    const payload = (item && item.payload) || {};
    const aCity = acc && acc.city;
    const tCity = target && target.city;
    const geoRank = (!aCity || !tCity) ? null
      : (policy.sameArea(aCity, tCity) ? 0 : (policy.sameState(aCity, tCity) ? 1 : 2));
    return {
      style: payload.style || 'manual',
      accountTier: payload.accountTier == null ? null : Number(payload.accountTier),
      geoRank,
      authMode: this.offline ? 'offline' : (session && session.reused ? 'reused' : 'cold'),
    };
  }

  _completeAlready(item, hit, via, mutated, timeVisited, dims = {}) {
    const encid = hit && hit.encid ? String(hit.encid) : null;
    const result = {
      verdict: 'already', encid, reviewId: encid, status: 200,
      code: encid ? null : 'CANNOT_CREATE_REVIEW_UPDATE', via,
      timeVisited: Number(timeVisited) || null, shape: { kind: 'reconcile' },
      ...dims,
    };
    this.bridge.complete(item.id, result);
    this.bridge.touchAccountAction(item.account);
    if (encid) this._scheduleObserver(item, encid);
    if (encid) this._scheduleEngagement(item, encid);
    const payload = item.payload || {};
    const target = this.bridge.getTarget(item.target) || {};
    this._pendingReviewEvent = {
      id: item.id,
      verdict: 'already',
      alias: item.target || payload.alias || '',
      name: target.name || '',
      account: item.account,
      rating: payload.rating == null ? null : Number(payload.rating),
      text: payload.text || '',
      encid,
      at: new Date(now()).toISOString(),
    };
    this.log.info('execute_already_reconciled', { id: item.id, account: item.account, alias: item.target, encid, via });
    return { id: item.id, state: 'DONE', code: CODES.OK, verdict: 'already', mutated: !!mutated, via };
  }

  async runJob(item) {
    const t0 = now();
    let browser = null;
    let ctx = null;
    let mutated = !!item.mutated;
    let dims = {};
    let submitStarted = false;
    let visitTs = null;
    let profileDir = null;
    let sheetSyncEmail = null;
    let reviewEvent = null;
    this._pendingReviewEvent = null;
    try {
      const payload = item.payload || {};
      const alias = payload.alias || item.target;
      if (!alias) throw new AppError(CODES.CONFIG_ERROR, 'item has no alias');
      const text = String(payload.text || '');
      const textCheck = policy.checkText(text);
      if (!textCheck.ok) throw new AppError(CODES.NO_TEXT, textCheck.reason);

      const acc = this._loadAccount(item);
      let proxy;
      if (this._useGpm()) proxy = await this._resolveGpmProxy(acc);
      else proxy = this._proxyFor(acc);
      profileDir = this._useGpm() ? null : this._profileDir(acc);
      const target = this.bridge.getTarget(alias);
      if (!target || !target.biz) {
        throw new AppError(CODES.TARGET_NOT_ENRICHED, `target ${alias} is missing biz`, {
          hint: 'Run: node agent/bin/cli.js observe --enrich --alias ' + alias,
        });
      }

      const verdict = policy.preflight({
        cfg: this.cfg, account: acc, target, alias, text, nowMs: now(), bridge: this.bridge,
        allowSmallTarget: !!(payload.allowSmallTarget),
      });
      if (!verdict.ok) {
        const wait = verdict.blockers.find(b => Number(b.waitMs) > 0);
        if (wait) {
          const next = now() + Number(wait.waitMs);
          this.bridge.defer(item.id, { code: wait.code, message: wait.message, nextRunAt: next });
          this.log.info('execute_paced', { id: item.id, reason: wait.code, waitMs: wait.waitMs });
          return { id: item.id, state: 'PENDING', code: wait.code, ms: now() - t0, mutated };
        }
        const block = verdict.blockers[0] || { code: CODES.UNKNOWN_ERROR, message: 'policy blocked' };
        if (block.code === CODES.NEEDS_EMAIL) throw new AppError(CODES.NEEDS_EMAIL, block.message);
        this.bridge.dead(item.id, { code: block.code, message: block.message });
        this.log.warn('execute_policy_blocked', { id: item.id, account: item.account, code: block.code });
        return { id: item.id, state: 'DEAD', code: block.code, ms: now() - t0, mutated };
      }

      // Infrastructure gate: no Chrome is spawned until the pin, geo, observer
      // gateway and IP-collision checks all pass. This happens before any
      // mutation and before `openProfile`. Offline/mock runs have no real exit.
      if (!this.offline) {
        const gate = policy.preflightInfraGate({
          cfg: this.cfg, bridge: this.bridge, account: acc, proxy,
          proxyPool: this.proxies, nowMs: now(),
          exitIp: acc.sticky_proxy_id && acc.last_ip ? acc.last_ip : '',
          target: alias,
          log: this.log,
        });
        if (!gate.ok) {
          const wait = gate.blockers.find(b => Number(b.waitMs) > 0);
          if (wait) {
            const next = now() + Number(wait.waitMs);
            this.bridge.defer(item.id, { code: wait.code, message: wait.message, nextRunAt: next });
            this.log.info('execute_infra_deferred', { id: item.id, code: wait.code, waitMs: wait.waitMs });
            return { id: item.id, state: 'PENDING', code: wait.code, ms: now() - t0, mutated };
          }
          const block = gate.blockers[0];
          this.log.warn('execute_infra_blocked', { id: item.id, code: block.code, message: block.message });
          throw new AppError(block.code, block.message);
        }
      }

      const session = await this._openSession(acc, proxy, profileDir);
      ctx = session.ctx;
      browser = session.browser;
      this.active = browser;
      if (session.sessionChanged) sheetSyncEmail = item.account;
      dims = this._dimensions(acc, target, session, item);
      // Snapshot the profile locally first (DB only, no network); the sheet
      // write is deferred to finally, after this Chrome is closed. Every
      // successful enrich is pushed by default: the sheet is the operator's
      // view, so it must not depend on a separate `profiles --sync-sheet`.
      if (session.profile || session.homeAddress) {
        const saved = this.bridge.saveProfile(item.account, {
          profile: session.profile || undefined,
          homeAddress: session.homeAddress || undefined,
        });
        const syncedKey = `sheet:synced:${item.account}`;
        if (saved.changed || !this.bridge.kvGet(syncedKey)) sheetSyncEmail = item.account;
      }

      const hours = policy.parseHours(target.hours_json);
      let visitTsValue = Number(payload.timeVisited || payload.ts || 0)
        || sampleTimeVisited({
          now: Date.now(), seed: `execute:${item.id}:${item.attempts || 1}`,
          hours: hours || DEFAULT_HOURS, minDays: 1, maxDays: 21,
          tz: acc.tz || target.tz || undefined,
        }).ts;
      visitTs = visitTsValue;
      const resolveVisit = hoursText => {
        const parsed = policy.parseHours(hoursText) || hoursFromText(String(hoursText || ''));
        if (!parsed) return null;
        this.bridge.upsertTarget({ alias, hoursJson: JSON.stringify(parsed) });
        this.log.info('target_hours_backfill', { id: item.id, alias, source: 'journey' });
        const ts = sampleTimeVisited({
          now: Date.now(), seed: `execute:${item.id}:${item.attempts || 1}`,
          hours: parsed, minDays: 1, maxDays: 21,
          tz: acc.tz || target.tz || undefined,
        }).ts;
        visitTs = ts;
        visitTsValue = ts;
        return ts;
      };

      // Reconcile guard: a retry or a mutated row must prove the review is not
      // already live before it opens the form again. Zero confident hits -> 0
      // extra submits. With guard disabled the flow goes straight login ->
      // review -> observe (the caller accepts duplicate risk).
      if (this.guard && (Number(item.attempts || 1) > 1 || Number(item.mutated || 0) === 1)) {
        const existing = await this._existingReview(ctx, item, this.active);
        if (existing) return this._completeAlready(item, existing, 'reconcile-guard', mutated, visitTs, dims);
      }

      const targetCooldown = policy.targetCooldownMs(this.cfg, target.review_count, alias);
      const reserveTargetSlot = () => {
        const slot = this.bridge.reserveTarget(alias, targetCooldown, 0);
        if (slot.waitMs > 0) {
          throw new AppError(CODES.TARGET_COOLDOWN, `target cooldown ${slot.waitMs}ms`, { retryAfterMs: slot.waitMs });
        }
        submitStarted = true;
        this.bridge.markMutated(item.id);
        mutated = true;
      };

      const job = {
        biz: payload.biz || target.biz,
        rating: payload.rating || 5,
        text,
        ts: visitTsValue,
        tz: acc.tz || null,
        locale: acc.locale || 'en-US',
        city: acc.city || target.city || null,
        profileDir,
        profileLoggedIn: !!(session && session.reused),
        alias,
        id: item.id,
        reviewOrigin: payload.reviewOrigin || null,
        timeVisited: visitTsValue,
        resolveVisit: hours ? undefined : resolveVisit,
        handle: browser,
        onPhase: phase => { if (phase === 'submit') reserveTargetSlot(); },
      };
      if (!job.biz) throw new AppError(CODES.VALIDATION_FAILED, 'item has no business encid');

      const createMs = this.cfg.adapters.actionTransport === 'browser'
        ? Number(this.cfg.timeouts.browserCreateMs || 90000) + 2000
        : Number(this.cfg.timeouts.createMs || 20000) + 1000;
      if (this.cfg.adapters.actionTransport !== 'browser') reserveTargetSlot();
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), createMs);
      let res;
      try {
        res = await withTimeout(
          this.adapter.create(ctx, { ...job, signal: ac.signal }),
          createMs + 250,
          CODES.NETWORK_TIMEOUT,
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assertCreateShape(res);
      if (!hours && res && res.journey && res.journey.hours) {
        const parsed = hoursFromText(res.journey.hours);
        if (parsed) {
          this.bridge.upsertTarget({ alias, hoursJson: JSON.stringify(parsed) });
          this.log.info('target_hours_backfill', { id: item.id, alias, source: 'journey' });
        }
      }

      if (res.verdict === 'created' || res.verdict === 'already') {
        if (res.verdict === 'already' && (!res.encid || typeof res.encid !== 'string')) {
          this.bridge.complete(item.id, {
            verdict: 'already', encid: null, status: res.status,
            code: res.code || 'CANNOT_CREATE_REVIEW_UPDATE', via: res.via || null, shape: res.shape,
            ...dims,
          });
          this.bridge.touchAccountAction(item.account);
          reviewEvent = {
            id: item.id,
            verdict: 'already',
            alias,
            name: target.name || '',
            account: item.account,
            rating: Number(job.rating) || null,
            text,
            encid: null,
            at: new Date(now()).toISOString(),
          };
          this.log.info('execute_already_update', { id: item.id, account: item.account, code: res.code || null });
          return { id: item.id, state: 'DONE', code: CODES.OK, verdict: 'already', ms: now() - t0, mutated };
        }
        if (!res.encid || typeof res.encid !== 'string') {
          throw new DriftError('create: missing review_id after success response', {
            stage: 'execute', status: res.status, body: res.text,
            missing: ['data.createReview.review.encid', 'review_id'],
          });
        }
        const result = {
          verdict: res.verdict, encid: res.encid, reviewId: res.encid, status: res.status,
          code: res.code || null, via: res.via || null, timeVisited: Number(visitTs) || null, shape: res.shape,
          ...dims,
        };
        if (res.journey) result.shape = { ...(result.shape || {}), journey: res.journey };
        this.bridge.complete(item.id, result);
        this._bumpAccount(item, res.verdict === 'created');
        this.bridge.touchAccountAction(item.account);
        this._scheduleObserver(item, res.encid);
        this._scheduleEngagement(item, res.encid);
        this._reportProxy(ctx, true, String(res.status));
        reviewEvent = {
          id: item.id,
          verdict: res.verdict,
          alias,
          name: target.name || '',
          account: item.account,
          rating: Number(job.rating) || null,
          text,
          encid: res.encid,
          at: new Date(now()).toISOString(),
        };
        this.log.info('execute_done', { id: item.id, account: item.account, alias, verdict: res.verdict, encid: res.encid });
        return { id: item.id, state: 'DONE', code: CODES.OK, verdict: res.verdict, ms: now() - t0, mutated };
      }

      if (res.verdict === 'needs_email') {
        this.bridge.upsertAccount({ email: item.account, state: 'needs_email' });
        this.bridge.dead(item.id, { code: CODES.NEEDS_EMAIL, message: 'Yelp requires email confirmation' });
        this.log.warn('execute_needs_email', { id: item.id, account: item.account });
        return { id: item.id, state: 'DEAD', code: CODES.NEEDS_EMAIL, ms: now() - t0, mutated };
      }

      if (res.status === 429) throw new AppError(CODES.RATE_LIMITED, 'create: rate limited (429)', { status: 429 });
      if (/RATE.?LIMIT|TOO.?MANY/i.test(String(res.code || res.msg || ''))) {
        throw new AppError(CODES.RATE_LIMITED, `create: rate limited (${res.code || 'business error'})`);
      }
      if (res.status === 403 || res.status === 407) throw new AppError(CODES.PROXY_DEAD, `create: blocked (${res.status})`, { status: res.status });
      if (res.html) throw new AppError(CODES.SESSION_EXPIRED, 'create: HTML/login page returned', { status: res.status });
      if (/NEEDS_EMAIL|UNCONFIRMED|FORBIDDEN/i.test(String(res.code || ''))) {
        this.bridge.upsertAccount({ email: item.account, state: 'needs_email' });
        this.bridge.dead(item.id, { code: CODES.NEEDS_EMAIL, message: String(res.code || 'needs email') });
        return { id: item.id, state: 'DEAD', code: CODES.NEEDS_EMAIL, ms: now() - t0, mutated };
      }
      throw new AppError(CODES.TARGET_CONDITION_NOT_MET, `create rejected: ${res.code || 'unknown'} ${res.msg || ''}`, {
        status: res.status, body: res.text,
      });
    } catch (e) {
      const info = classifyError(e);
      const attempts = Number(item.attempts || 1);
      const maxAttempts = Math.max(1, Number(this.cfg.action.maxAttempts || 4));

      if (info.code === CODES.NEEDS_EMAIL) {
        try { this.bridge.upsertAccount({ email: item.account, state: 'needs_email' }); } catch (x) { /* ignore */ }
        try { this.bridge.dead(item.id, { code: info.code, message: info.message }); } catch (x) { /* ignore */ }
        return { id: item.id, state: 'DEAD', code: info.code, ms: now() - t0, mutated };
      }
      // GPMLogin session-only policy: a missing/dead session is reported with the
      // exact configured message; the item stays PENDING (never password-login).
      if (info.code === CODES.GPM_SESSION_FAILED) {
        const msg = String((e && e.message) || gpmloginSessionMessage(this.cfg));
        const waitMs = 15 * 60 * 1000;
        try { this.bridge.retry(item.id, { code: info.code, message: msg, nextRunAt: now() + waitMs }); } catch (x) { /* raced */ }
        this.log.warn('gpm_session_failed', {
          id: item.id, account: item.account, detail: (e && e.meta && e.meta.detail) || null,
        });
        return { id: item.id, state: 'PENDING', code: CODES.GPM_SESSION_FAILED, message: msg, retryAfterMs: waitMs, ms: now() - t0, mutated };
      }
      if (info.code === CODES.GPM_INFRA || info.code === CODES.GPM_TZ_MISMATCH) {
        const waitMs = info.code === CODES.GPM_TZ_MISMATCH ? 30 * 60 * 1000 : 2 * 60 * 1000;
        try { this.bridge.retry(item.id, { code: info.code, message: info.message, nextRunAt: now() + waitMs }); } catch (x) { /* raced */ }
        this.log.warn('gpm_infra_failed', { id: item.id, account: item.account, code: info.code, err: truncate(info.message, 160) });
        return { id: item.id, state: 'PENDING', code: info.code, message: info.message, retryAfterMs: waitMs, ms: now() - t0, mutated };
      }
      if (info.code === CODES.PROXY_GEO_MISMATCH && this._useGpm()) {
        const waitMs = 15 * 60 * 1000;
        try { this.bridge.retry(item.id, { code: info.code, message: info.message, nextRunAt: now() + waitMs }); } catch (x) { /* raced */ }
        this.log.warn('gpm_proxy_unmatched', { id: item.id, account: item.account, err: truncate(info.message, 160) });
        return { id: item.id, state: 'PENDING', code: info.code, message: info.message, retryAfterMs: waitMs, ms: now() - t0, mutated };
      }
      if (info.code === CODES.LINK_ROTATE_RETRY) {
        const waitMs = Math.max(5000, Number(e.meta && e.meta.retryAfterMs) || this._linkRetryDelay());
        try { this.bridge.retry(item.id, { code: info.code, message: info.message, nextRunAt: now() + waitMs }); } catch (x) { /* raced */ }
        this.log.warn('execute_link_retry', { id: item.id, waitMs });
        return { id: item.id, state: 'PENDING', code: info.code, retryAfterMs: waitMs, ms: now() - t0, mutated };
      }
      if (info.code === CODES.PINNED_PROXY_COOLDOWN || info.code === CODES.ACCOUNT_COOLDOWN || info.code === CODES.TARGET_COOLDOWN) {
        const waitMs = Math.max(1000, Number(e.meta && e.meta.retryAfterMs) || 60000);
        try { this.bridge.defer(item.id, { code: info.code, message: info.message, nextRunAt: now() + waitMs }); } catch (x) { /* raced */ }
        this.log.info('execute_deferred', { id: item.id, code: info.code, waitMs });
        return { id: item.id, state: 'PENDING', code: info.code, retryAfterMs: waitMs, ms: now() - t0, mutated };
      }
      if (info.code === CODES.PINNED_PROXY_DEAD) {
        try { this.bridge.dead(item.id, { code: info.code, message: info.message }); } catch (x) { /* raced */ }
        return { id: item.id, state: 'DEAD', code: info.code, ms: now() - t0, mutated };
      }

      // A timeout may happen after the submit click. Reconcile before any retry
      // so a landed review becomes DONE/already instead of a second submission.
      // If abort already tore the CDP socket down, a read would throw from
      // inside the catch and turn a clean retry into an execute_crash loop: skip
      // it and let the normal attempt budget decide.
      if (this.guard && [CODES.NETWORK_TIMEOUT, CODES.TIMEOUT].includes(info.code) && ctx && (submitStarted || attempts > 1) && this._cdpAlive()) {
        try {
          const existing = await this._existingReview(ctx, item, this.active);
          if (existing) return this._completeAlready(item, existing, 'timeout-reconcile', mutated, visitTs, dims);
        } catch (e3) {
          this.log.warn('execute_timeout_reconcile_failed', { id: item.id, err: truncate(e3 && e3.message, 160) });
        }
      }

      let drift = null;
      if ([CODES.SCHEMA_DRIFT, CODES.CHALLENGE_BLOCKED, CODES.PAGE_LOAD_INCOMPLETE].includes(info.code) && this.forensics) {
        try {
          const isDrift = e instanceof DriftError || e.name === 'DriftError';
          drift = await this.forensics.saveDrift({
            stage: 'execute', code: info.code, itemId: item.id, account: item.account, target: item.target,
            missing: isDrift ? e.missing : info.missing,
            status: e.status || (e.meta && e.meta.status),
            url: e.url || (e.meta && e.meta.url) || '',
            body: (isDrift ? e.body : (e.meta && e.meta.body)) || '',
            journey: (e.meta && e.meta.journey) || null,
            submitAttempt: (e.meta && e.meta.submitAttempt) || null,
          });
          if (info.code === CODES.SCHEMA_DRIFT) this.bridge.markDrift(item.id, drift);
        } catch (x) { /* snapshot is best effort */ }
      }
      if ([CODES.SCHEMA_DRIFT, CODES.CHALLENGE_BLOCKED, CODES.PAGE_LOAD_INCOMPLETE].includes(info.code)) {
        this.log.warn('execute_page_blocked', { id: item.id, code: info.code, url: e.url || (e.meta && e.meta.url), snapshot: drift && drift.file });
      }

      try {
        if (drift || info.permanent || !info.retryable || attempts >= maxAttempts) {
          this.bridge.dead(item.id, { code: info.code, message: info.message });
          this.log.warn('execute_dead', { id: item.id, account: item.account, code: info.code, attempts });
          return { id: item.id, state: 'DEAD', code: info.code, ms: now() - t0, mutated, drift: drift || null };
        }
        const delay = backoffMs(attempts, this.cfg.action.retryBaseMs, this.cfg.action.retryMaxMs);
        this.bridge.retry(item.id, { code: info.code, message: info.message, nextRunAt: now() + delay });
        this.log.warn('execute_retry', { id: item.id, account: item.account, code: info.code, delay, attempts });
        return { id: item.id, state: 'PENDING', code: info.code, ms: now() - t0, mutated };
      } catch (e2) {
        this.log.error('execute_persist_failed', { id: item.id, err: truncate(e2.message, 160) });
        return { id: item.id, state: 'ERROR', code: info.code, ms: now() - t0, mutated };
      }
    } finally {
      // `browser` may be null when _login failed after _openSession had already
      // opened one; this.active still points at it, so never leak that Chrome.
      await this._closeBrowser(browser || this.active, profileDir);
      // Telegram and the review-status sheet are deliberately written after
      // Chrome is closed: a slow API must never keep a browser session alive.
      // The notification branch covers both created and already-reconciled
      // reviews; a failure is logged, never allowed to change the job state.
      const reviewNotify = reviewEvent || this._pendingReviewEvent;
      this._pendingReviewEvent = null;
      if (reviewNotify && !this.offline) {
        const notifyFn = reviewNotify.verdict === 'created' ? reviewDone : reviewAlready;
        const tasks = [
          withTimeout(notifyFn(this.cfg, reviewNotify), 8000, CODES.TIMEOUT).catch(e => {
            this.log.warn('review_notify_failed', { id: item.id, err: truncate(e && e.message, 160) });
          }),
        ];
        if (reviewNotify.encid) tasks.push(this._syncReviewSheet(reviewNotify.encid));
        await Promise.allSettled(tasks);
      }
      // Auto sheet sync happens only after the job is done and Chrome is closed.
      // A profile captured earlier but never pushed (grid error, timeout, crash)
      // is retried here instead of waiting for a manual `profiles --sync-sheet`.
      let toSync = sheetSyncEmail;
      if (!toSync) {
        try {
          const acc = this.bridge.getAccount(item.account);
          if (acc && acc.profile && !this.bridge.kvGet(`sheet:synced:${item.account}`)) toSync = item.account;
        } catch (e) { toSync = null; }
      }
      if (toSync) await this._syncAccountSheet(toSync);
    }
  }
}

module.exports = { ExecuteEngine, assertCreateShape, VALID_VERDICTS };
