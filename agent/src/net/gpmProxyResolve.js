'use strict';
// GPMLogin proxy resolution shared by the posting engine and the +1/+3/+5/+7
// engagement tick. The exit assigned to an account must match its address
// metro; an expired pinned provider session is replaced by a matching pool
// exit or a freshly fetched GeoNode/SocksNode session (then re-pinned).

const { AppError, CODES } = require('../core/errors');
const { truncate } = require('../core/util');
const { findMetro, stateName, stateOfCity } = require('../core/geo');

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} };

function depsOf(opts = {}) {
  return {
    cfg: opts.cfg,
    bridge: opts.bridge,
    proxies: opts.proxies,
    exitGeo: opts.exitGeo || null,
    log: opts.log || NOOP_LOG,
  };
}

// Append one provider credential to the pool file, reload the pool in memory
// and return the parsed proxy entry. Never logs credentials.
async function reloadPoolWithProviderItem({ cfg, proxies, item }) {
  const proxiesApi = require('../state/proxiesApi');
  const { ProxyPool, parseProxies } = require('../state/proxies');
  const appended = proxiesApi.appendProxies(cfg.proxiesFile, [item]);
  const fresh = ProxyPool.fromFile(cfg.proxiesFile);
  if (proxies && typeof proxies === 'object') {
    proxies.items = fresh.items;
    if (fresh.file) proxies.file = fresh.file;
    proxies.health = { ...(proxies.health || {}), ...(fresh.health || {}) };
  }
  const parsed = parseProxies(proxiesApi.lineOf(item))[0];
  if (!parsed) return { px: null, added: appended.added };
  const px = ((proxies && proxies.items) || []).find(p => p.key === parsed.key) || parsed;
  return { px, added: appended.added };
}

// Priority provider: GeoNode (credentials in agent/data/geonode.json). New
// sessions only rotate the -session-<hex> token; each candidate is verified
// live through the exit and only a metro-matching session is appended to the
// pool and pinned. Random GeoNode US exits that do not match are discarded.
async function fetchMatchingGeoNodeProxy(opts = {}) {
  const { cfg, proxies, exitGeo, log, bridge } = depsOf(opts);
  const acc = opts.account || {};
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const file = cfg && cfg.proxiesFile;
  if (!file) return null;
  let g = null;
  try {
    const dataDir = cfg.dataDir && path.isAbsolute(cfg.dataDir)
      ? cfg.dataDir
      : path.resolve(__dirname, '..', '..', '..', cfg.dataDir || 'agent/data');
    g = JSON.parse(fs.readFileSync(path.join(dataDir, 'geonode.json'), 'utf8'));
  } catch (e) { g = null; }
  if (!g || !g.username || !g.password) return null;
  const { matchGeo } = require('./proxyMatch');
  const { keyOf } = require('../state/proxies');
  const tries = Math.max(1, Math.min(30, Number((cfg.posting && cfg.posting.geoNodeFetchTries) || 12)));
  let geo = exitGeo;
  let ownGeo = false;
  if (!geo) {
    try {
      const { createExitGeo } = require('./exitGeo');
      geo = createExitGeo({ cfg, log, offline: false });
      ownGeo = true;
    } catch (e) { geo = null; }
  }
  if (!geo || typeof geo.geoFor !== 'function') {
    if (ownGeo && geo && typeof geo.close === 'function') { try { geo.close(); } catch (e) { /* ignore */ } }
    return null;
  }
  try {
    // GeoNode gateway accepts geo-target tokens in the username
    // ("-country-us-state-california-city-sanfrancisco-session-...").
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
        const { px: saved, added } = await reloadPoolWithProviderItem({
          cfg, proxies,
          item: { host: px.host, port: px.port, username: px.u, password: px.p, protocol: 'http' },
        });
        if (!saved) continue;
        log.info('gpm_proxy_geonode_fetched', {
          email: acc.email, accountCity: acc.city, attempts, added,
          proxy: `${saved.host}:${saved.port}`,
          region: geoObj.region || null, city: geoObj.city || null, tz: geoObj.timezone || null,
        });
        return { proxy: saved, geo: geoObj, source: 'geonode:live' };
      }
    }
    log.warn('gpm_proxy_geonode_no_match', { email: acc.email, accountCity: acc.city, attempts, lastReason });
    return null;
  } finally {
    if (ownGeo && geo && typeof geo.close === 'function') {
      try { geo.close(); } catch (e) { /* ignore */ }
    }
  }
}

// Provider auto-fetch when the pool has no matching exit: GeoNode first
// (rotate session token, live-verify metro), then SocksNode API (key in env /
// agent/data/socksnode.json) with a targeted state+city sticky proxy.
async function fetchMatchingProxyFromApi(opts = {}) {
  const { cfg, proxies, exitGeo, log, bridge } = depsOf(opts);
  const acc = opts.account || {};
  const geoPick = await fetchMatchingGeoNodeProxy({ ...opts });
  if (geoPick) return geoPick;
  const proxiesApi = require('../state/proxiesApi');
  const key = proxiesApi.readKey(cfg);
  const file = cfg && cfg.proxiesFile;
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
      baseUrl: cfg.socksnode && cfg.socksnode.baseUrl,
      protocol: 'http', country: 'us', session: 'sticky', minutes: 60, count: 1,
      state: String(stateFull).toLowerCase(),
      city: String(cityName).toLowerCase().replace(/[\s_-]+/g, ''),
      label: 'gpmlogin-geo', timeoutMs: 20000,
    });
  } catch (e) {
    log.warn('gpm_proxy_autofetch_failed', { email: acc.email, city: acc.city, err: truncate((e && e.message) || e, 160) });
    return null;
  }
  const item = Array.isArray(items) ? items.find(x => x && x.username && x.password) : null;
  if (!item) {
    log.warn('gpm_proxy_autofetch_empty', { email: acc.email, city: acc.city, state: stateFull });
    return null;
  }
  try {
    const { px, added } = await reloadPoolWithProviderItem({ cfg, proxies, item });
    if (!px) return null;
    const { matchStatic, proxyMatchesAccountLive } = require('./proxyMatch');
    const st = matchStatic(px, acc);
    let geo = st.geo || null;
    let source = 'provider:metadata';
    if (!(st.known && st.ok)) {
      const chk = /** @type {any} */ (await proxyMatchesAccountLive(px, acc, { exitGeo }));
      if (!(chk && chk.ok)) {
        log.warn('gpm_proxy_autofetch_mismatch', { email: acc.email, city: acc.city, reason: (chk && chk.reason) || (st && st.reason) || 'mismatch' });
        return null;
      }
      geo = chk.geo || geo;
      source = 'provider:live';
    }
    log.info('gpm_proxy_autofetched', {
      email: acc.email, accountCity: acc.city, state: stateFull,
      proxy: String(px.key || '').slice(0, 40), added, source,
    });
    return { proxy: px, geo, source };
  } catch (e) {
    log.warn('gpm_proxy_autofetch_reload_failed', { email: acc.email, err: truncate((e && e.message) || e, 160) });
    return null;
  }
}

// GPMLogin proxy selection: the exit MUST match the account address metro
// (same metro/state/timezone). A pinned proxy that no longer verifies is
// replaced by a matching proxy from the pool (least-used first) and the
// account is re-pinned to it. When the pool has no match, the provider API is
// asked for a matching sticky proxy. Throws PROXY_GEO_MISMATCH when no matching
// exit can be obtained.
async function resolveGpmProxy(opts = {}) {
  const { cfg, bridge, proxies, exitGeo, log } = depsOf(opts);
  const acc = opts.account || {};
  const { selectMatchingProxy, proxyMatchesAccountLive } = require('./proxyMatch');
  if (!proxies) throw new AppError(CODES.PROXY_EXHAUSTED, 'proxy pool is empty');
  let usage = null;
  const usageOf = (id) => {
    if (!usage) {
      usage = new Map();
      try {
        for (const r of bridge.db.prepare(
          "SELECT sticky_proxy_id id, COUNT(*) n FROM accounts WHERE sticky_proxy_id IS NOT NULL AND sticky_proxy_id != '' GROUP BY sticky_proxy_id",
        ).all()) usage.set(String(r.id), Number(r.n || 0));
      } catch (e) { usage = new Map(); }
    }
    return usage.get(String(id)) || 0;
  };
  let pinned = null;
  if (acc.sticky_proxy_id) {
    try { pinned = typeof proxies.byId === 'function' ? proxies.byId(acc.sticky_proxy_id) : null; } catch (e) { pinned = null; }
    if (!pinned) log.warn('gpm_pinned_proxy_missing', { email: acc.email, proxyId: acc.sticky_proxy_id });
  }
  if (pinned) {
    let healthy = true;
    try {
      if (typeof proxies.healthFor === 'function') {
        const h = proxies.healthFor(pinned);
        healthy = !(h && (h.missing || h.dead));
      }
    } catch (e) { healthy = true; }
    if (healthy) {
      const chk = /** @type {any} */ (await proxyMatchesAccountLive(pinned, acc, { exitGeo }));
      if (chk && chk.ok) {
        const ip = chk.geo && chk.geo.ip ? String(chk.geo.ip) : '';
        if (ip && ip !== acc.last_ip) {
          try { bridge.upsertAccount({ email: acc.email, lastIp: ip }); } catch (e) { /* best effort */ }
          acc.last_ip = ip;
        }
        log.info('gpm_proxy_matched', {
          email: acc.email, source: chk.source || 'pinned', proxy: String(pinned.key || '').slice(0, 40),
          region: (chk.geo && chk.geo.region) || null, city: (chk.geo && chk.geo.city) || null,
        });
        return pinned;
      }
      log.warn('gpm_pinned_proxy_mismatch', { email: acc.email, reason: (chk && chk.reason) || 'mismatch' });
      if (chk && chk.reason === 'exit_geo_lookup_failed' && typeof proxies.report === 'function') {
        try { proxies.report(pinned, false, 'GEO'); } catch (e) { /* best effort */ }
      }
    }
  }
  const reportHealth = (p, ok, c) => {
    try { if (typeof proxies.report === 'function') proxies.report(p, ok, c); } catch (e) { /* best effort */ }
  };
  let picked = /** @type {any} */ (await selectMatchingProxy({
    pool: proxies, exitGeo, account: acc,
    excludeKeys: pinned ? [pinned.key] : [], forceLive: true, maxProbe: 16, usageOf, report: reportHealth,
  }));
  if (!picked && (!cfg.posting || cfg.posting.autoFetchProxy !== false)) {
    picked = await fetchMatchingProxyFromApi({ ...opts });
  }
  if (!picked) {
    throw new AppError(CODES.PROXY_GEO_MISMATCH, `no proxy in pool matches account address/metro (${acc.city})`, {
      hint: 'Add a proxy whose exit geo matches the account city/metro (or configure SocksNode API key so a matching proxy can be fetched automatically).',
    });
  }
  const px = picked.proxy;
  const ip = picked.geo && picked.geo.ip ? String(picked.geo.ip) : (acc.last_ip || null);
  bridge.upsertAccount({ email: acc.email, stickyProxyId: px.key, proxySession: px.u || null, lastIp: ip });
  acc.sticky_proxy_id = px.key;
  acc.proxy_session = px.u || null;
  if (ip) acc.last_ip = ip;
  log.info('gpm_proxy_auto_pinned', {
    email: acc.email, accountCity: acc.city, metro: acc.metro || null,
    proxy: String(px.key || '').slice(0, 40), source: picked.source,
    region: (picked.geo && picked.geo.region) || null, city: (picked.geo && picked.geo.city) || null,
    tz: (picked.geo && picked.geo.timezone) || null,
  });
  return px;
}

module.exports = { resolveGpmProxy, fetchMatchingGeoNodeProxy, fetchMatchingProxyFromApi, reloadPoolWithProviderItem };
