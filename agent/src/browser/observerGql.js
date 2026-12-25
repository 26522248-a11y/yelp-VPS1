'use strict';
// Anonymous observer GQL transport over a Nexium browser page.
//
// Node's TLS/HTTP fingerprint is rejected by Yelp's edge (HTTP 403 from
// Varnish, 0-byte body) from every exit, while a fetch issued inside a real
// browser page context on https://www.yelp.com returns 200 JSON. This module
// owns one dedicated anonymous Nexium profile ("yelp-observer-anon"), never
// sets or reads account cookies, and serializes observer GQL calls over the
// same page to reuse the browser connection.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AppError, CODES } = require('../core/errors');
const { sleep } = require('../core/util');
const nx = require('./nexium');
const { keyOf } = require('../state/proxies');

const PROFILE_NAME = 'yelp-observer-anon';
const YELP_HOME = 'https://www.yelp.com/';
const GQL_URL = 'https://www.yelp.com/gql/batch';
const GEO_HOST = 'us.proxy.geonode.io';
const GEO_PORT = 10000;
const MAX_BODY = 3000000;
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };

function readGeoNodeCreds(cfg) {
  try {
    const dataDir = cfg && cfg.dataDir && path.isAbsolute(cfg.dataDir)
      ? cfg.dataDir
      : path.resolve(__dirname, '..', '..', '..', (cfg && cfg.dataDir) || 'agent/data');
    const g = JSON.parse(fs.readFileSync(path.join(dataDir, 'geonode.json'), 'utf8'));
    if (g && g.username && g.password) {
      return {
        username: String(g.username),
        password: String(g.password),
        host: g.host ? String(g.host) : GEO_HOST,
        port: Number(g.port) || GEO_PORT,
      };
    }
  } catch (e) { /* missing/partial credentials fall back to the observer pool */ }
  return null;
}

function createObserverGqlTransport(opts = {}) {
  const cfg = opts.cfg || {};
  const log = opts.log || NOOP_LOG;
  const proxyPool = opts.proxyPool || null;
  const deps = {
    NexiumClient: nx.NexiumClient,
    findProfileByName: nx.findProfileByName,
    createProfile: nx.createProfile,
    updateProfileProxy: nx.updateProfileProxy,
    startOnce: nx.startOnce,
    connectHandle: nx.connectHandle,
    setupLane: nx.setupLane,
    rawProxyOf: nx.rawProxyOf,
    readGeoNodeCreds,
    createExitGeo: (o) => require('../net/exitGeo').createExitGeo(o),
    sleep,
    ...(opts.deps || {}),
  };
  const navWaitMs = opts.navWaitMs != null ? Math.max(0, Number(opts.navWaitMs) || 0) : 1800;
  const geoNodeTries = Math.max(1, Math.min(12, Number(opts.geoNodeTries || 6)));

  let client = null;
  let profileId = null;
  let profileReady = false;
  let handle = null;
  let lane = null;
  let readyPromise = null;
  let queue = Promise.resolve();
  let currentProxy = null;
  let exitGeo = null;
  let stopped = true;
  let closed = false;
  let closePromise = null;
  let poolCursor = 0;

  async function getClient() {
    if (client) return client;
    client = new deps.NexiumClient(cfg, log);
    if (typeof client.init === 'function') await client.init();
    return client;
  }

  async function stopProfile(force = false) {
    if (!force && stopped) { stopped = true; return; }
    if (!client || !profileId) { stopped = true; return; }
    stopped = true;
    try { await client.callTool('nexium_profile_stop', { profile_id: profileId }); } catch (e) {
      log.warn('observer_gql_stop_failed', { profileId, error: String((e && e.message) || e).slice(0, 120) });
    }
  }

  async function closeHandleOnly() {
    const h = handle;
    handle = null;
    lane = null;
    if (h && typeof h.close === 'function') {
      try { await h.close(); } catch (e) { /* best effort */ }
    }
  }

  async function selectGeoProxy(excludeKey) {
    const creds = deps.readGeoNodeCreds(cfg);
    if (!creds) return null;
    if (!exitGeo) {
      try { exitGeo = deps.createExitGeo({ cfg, log, offline: false }); } catch (e) { exitGeo = null; }
    }
    if (!exitGeo || typeof exitGeo.geoFor !== 'function') return null;
    const base = String(creds.username || '').replace(/-country-us.*$/i, '');
    for (let i = 0; i < geoNodeTries; i++) {
      const target = i % 2 === 0 ? '-country-us-state-california-city-sanfrancisco' : '-country-us';
      const rnd = crypto.randomBytes(4).toString('hex');
      const u = `${base}${target}-session-${rnd}-lifetime-30`;
      const px = { host: creds.host || GEO_HOST, port: Number(creds.port) || GEO_PORT, kind: 'http', u, p: String(creds.password || '') };
      px.key = keyOf(px);
      if (excludeKey && px.key === excludeKey) continue;
      let geo = null;
      try { geo = await exitGeo.geoFor(px); } catch (e) { geo = null; }
      if (!geo) continue;
      if (geo.country && !/^us$/i.test(String(geo.country))) continue;
      log.info('observer_gql_proxy', {
        source: 'geonode', region: geo.region || null, city: geo.city || null, timezone: geo.timezone || null, attempts: i + 1,
      });
      return px;
    }
    log.warn('observer_gql_geonode_unavailable', { attempts: geoNodeTries });
    return null;
  }

  function selectPoolProxy(excludeKey) {
    let items = [];
    try {
      if (proxyPool && typeof proxyPool.alive === 'function') items = proxyPool.alive();
      else if (Array.isArray(proxyPool)) items = proxyPool;
    } catch (e) { items = []; }
    if (!items.length) return null;
    for (let i = 0; i < items.length; i++) {
      const px = items[(poolCursor + i) % items.length];
      if (!px || (excludeKey && px.key === excludeKey)) continue;
      poolCursor = (poolCursor + i + 1) % items.length;
      log.info('observer_gql_proxy', { source: 'pool', proxy: `${px.host}:${px.port}` });
      return px;
    }
    return null;
  }

  async function pickProxy(excludeKey) {
    const geo = await selectGeoProxy(excludeKey);
    if (geo) return geo;
    return selectPoolProxy(excludeKey);
  }

  async function ensureProfile() {
    if (profileReady && profileId) return;
    const c = await getClient();
    let found = null;
    try { found = await deps.findProfileByName(c, PROFILE_NAME); } catch (e) { found = null; }
    if (found && found.id) {
      profileId = found.id;
      if (/running/i.test(String(found.status || ''))) {
        try { await c.callTool('nexium_profile_stop', { profile_id: profileId }); } catch (e) { /* already stopped */ }
        stopped = true;
      }
      const px = await pickProxy(currentProxy && currentProxy.key);
      if (px) {
        currentProxy = px;
        const raw = deps.rawProxyOf(px);
        try { await deps.updateProfileProxy(c, profileId, raw); } catch (e) {
          log.warn('observer_gql_proxy_update_failed', { profileId, error: String((e && e.message) || e).slice(0, 120) });
        }
      }
      log.info('observer_gql_profile', { profileId, adopted: true });
    } else {
      const px = await pickProxy(null);
      currentProxy = px;
      const raw = px ? deps.rawProxyOf(px) : '';
      const created = await deps.createProfile(c, cfg, PROFILE_NAME, raw);
      profileId = created.id;
      log.info('observer_gql_profile', { profileId, adopted: false, proxy: px ? `${px.host}:${px.port}` : null });
    }
    profileReady = true;
  }

  async function attachAndOpenPage() {
    if (!handle) throw new AppError(CODES.GPM_INFRA, 'observer gql: browser handle missing');
    const att = await handle.send('Target.attachToTarget', { targetId: handle.first, flatten: true });
    const sid = att && att.result && att.result.sessionId;
    if (!sid) throw new AppError(CODES.GPM_INFRA, 'observer gql: cannot attach page target');
    lane = { sid };
    await deps.setupLane(handle, lane);
    const nav = await handle.sendS(lane, 'Page.navigate', { url: YELP_HOME });
    if (nav && nav.error) throw new AppError(CODES.NETWORK_TIMEOUT, `observer gql: navigate failed: ${String(nav.error.message || nav.error).slice(0, 120)}`);
    if (nav && nav.result && nav.result.errorText) throw new AppError(CODES.NETWORK_TIMEOUT, `observer gql: navigate failed: ${String(nav.result.errorText).slice(0, 120)}`);
    if (navWaitMs > 0) await deps.sleep(navWaitMs);
    let state = null;
    try {
      const raw = await handle.ev(lane, 'JSON.stringify({url:location.href,title:document.title})');
      state = raw ? JSON.parse(raw) : null;
    } catch (e) { state = null; }
    const url = state && String(state.url || '');
    const title = state && String(state.title || '');
    if (!state || (!title && !/yelp\.com/i.test(url))) {
      throw new AppError(CODES.NETWORK_TIMEOUT, 'observer gql: browser page failed to load yelp.com');
    }
  }

  async function startHandleAndOpen() {
    await ensureProfile();
    const c = await getClient();
    let started = await deps.startOnce(c, cfg, { profileId });
    if (!started || !started.wsUrl) {
      await stopProfile(true);
      stopped = false;
      started = await deps.startOnce(c, cfg, { profileId });
    }
    if (!started || !started.wsUrl) throw new AppError(CODES.GPM_INFRA, 'observer gql: profile_start returned no CDP websocket url');
    stopped = false;
    try {
      handle = await deps.connectHandle(started.wsUrl, { profileId });
      await attachAndOpenPage();
    } catch (e) {
      await closeHandleOnly();
      try { await stopProfile(true); } catch (x) { /* ignore */ }
      throw e;
    }
  }

  async function rotateProxyAndRestart() {
    await closeHandleOnly();
    const c = await getClient();
    await stopProfile(true);
    stopped = false;
    const px = await pickProxy(currentProxy && currentProxy.key);
    if (px) {
      currentProxy = px;
      const raw = deps.rawProxyOf(px);
      try { await deps.updateProfileProxy(c, profileId, raw); } catch (e) {
        log.warn('observer_gql_proxy_update_failed', { profileId, error: String((e && e.message) || e).slice(0, 120) });
      }
    }
  }

  async function openWithOneRetry() {
    let rotated = false;
    for (;;) {
      try {
        await startHandleAndOpen();
        return;
      } catch (e) {
        await closeHandleOnly();
        if (rotated) throw e;
        rotated = true;
        log.warn('observer_gql_open_retry', { error: String((e && e.message) || e).slice(0, 140) });
        await rotateProxyAndRestart();
      }
    }
  }

  async function ensureReady() {
    if (closed) throw new AppError(CODES.GPM_INFRA, 'observer gql transport is closed');
    if (handle && lane) return;
    if (readyPromise) return readyPromise;
    readyPromise = openWithOneRetry().catch(e => { readyPromise = null; throw e; });
    await readyPromise;
  }

  function pageFetchExpr(op, body, opsHeader, timeoutMs) {
    const ms = Math.max(1000, Math.min(Number(timeoutMs || 20000), 25000));
    const header = String(opsHeader || op || '');
    return `(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ${ms});
      try {
        const r = await fetch(${JSON.stringify(GQL_URL)}, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-apollo-operation-name': ${JSON.stringify(header)} },
          credentials: 'include',
          body: ${JSON.stringify(body)},
          signal: ctrl.signal,
        });
        let t = await r.text();
        if (t.length > ${MAX_BODY}) t = t.slice(0, ${MAX_BODY});
        return JSON.stringify({ status: r.status, text: t });
      } catch (e) {
        const msg = (e && e.name === 'AbortError') ? 'timeout' : String((e && e.message) || e);
        return JSON.stringify({ status: 0, error: msg.slice(0, 200) });
      } finally { clearTimeout(timer); }
    })()`;
  }

  async function evalFetch(op, body, opsHeader, timeoutMs) {
    const expr = pageFetchExpr(op, body, opsHeader, timeoutMs);
    const raw = await handle.ev(lane, expr);
    if (raw == null) return null;
    let parsed = null;
    try { parsed = JSON.parse(String(raw)); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== 'object') {
      throw new AppError(CODES.GPM_INFRA, 'observer gql: invalid page fetch response');
    }
    if (parsed.error) {
      const msg = String(parsed.error);
      const code = /timeout|abort/i.test(msg) ? CODES.NETWORK_TIMEOUT : CODES.GPM_INFRA;
      throw new AppError(code, `observer gql page fetch failed: ${msg.slice(0, 160)}`);
    }
    return { status: Number(parsed.status) || 0, headers: {}, text: String(parsed.text || '') };
  }

  async function gqlOnce(args = {}) {
    const op = String(args.op || '');
    const body = String(args.body || '');
    const opsHeader = String(args.opsHeader || op || '');
    const timeoutMs = args.timeoutMs;
    await ensureReady();

    let nullRetried = false;
    let rotated403 = false;
    for (;;) {
      let res;
      try {
        res = await evalFetch(op, body, opsHeader, timeoutMs);
      } catch (e) {
        if (e && (e.code === CODES.NETWORK_TIMEOUT || e.code === CODES.GPM_INFRA)) throw e;
        throw new AppError(CODES.NETWORK_TIMEOUT, `observer gql fetch failed: ${String((e && e.message) || e).slice(0, 140)}`);
      }
      if (res == null) {
        if (nullRetried) throw new AppError(CODES.NETWORK_TIMEOUT, 'observer gql page evaluate returned null');
        nullRetried = true;
        log.warn('observer_gql_eval_null', { op });
        await rotateProxyAndRestart();
        await startHandleAndOpen();
        continue;
      }
      if (res.status === 403) {
        if (rotated403) return { status: 403, headers: {}, text: '' };
        rotated403 = true;
        log.warn('observer_gql_403_rotate', { op });
        await rotateProxyAndRestart();
        try { await startHandleAndOpen(); } catch (e) {
          log.warn('observer_gql_403_retry_failed', { op, error: String((e && e.message) || e).slice(0, 120) });
          throw e;
        }
        continue;
      }
      return res;
    }
  }

  return {
    gql(args = {}) {
      const run = queue.then(() => gqlOnce(args), () => gqlOnce(args));
      queue = run.catch(() => {});
      return run;
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      // Kick off profile stop immediately (same tick) and in parallel with
      // handle teardown: handle.close() can sleep tens of ms, and the CLI may
      // exit ~25ms after close(), which used to leave the profile running.
      const stopP = stopProfile(false);
      const handleP = closeHandleOnly();
      closePromise = (async () => {
        await Promise.allSettled([handleP, stopP]);
        if (exitGeo && typeof exitGeo.close === 'function') {
          try { exitGeo.close(); } catch (e) { /* ignore */ }
        }
        if (client && typeof client.close === 'function') {
          try { await client.close(); } catch (e) { /* ignore */ }
        }
      })();
      return closePromise;
    },
  };
}

module.exports = { createObserverGqlTransport, PROFILE_NAME };
