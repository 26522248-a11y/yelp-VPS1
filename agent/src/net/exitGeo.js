'use strict';
// Exit geo verification. A pool entry that only records `country-us` cannot prove
// the rotated exit still sits in the account's state. Before pinning it, ask a
// geo-IP endpoint *through that exit* and require the state (or timezone) to
// match; otherwise the rotation is refused and the caller stops.
//
// Results are cached per exit key. Failures are cached briefly so a broken exit
// cannot stall every rotation.

const tls = require('tls');
const { openTunnel, DEFAULT_UA } = require('./pool');
const { stateName } = require('../core/geo');
const { now, sha1 } = require('../core/util');

const GEO_TTL_MS = 6 * 3600e3;
const ERROR_TTL_MS = 10 * 60e3;
const GEO_HOST = 'ipinfo.io';
const GEO_PATH = '/json?fields=ip,region,city,loc,country,timezone';

function normState(s) {
  return String(s || '').trim().toLowerCase().replace(/_/g, ' ');
}

// One HTTPS/1.1 request tunnelled through the exit itself. PoolRegistry's H2
// fingerprint is rejected by ipinfo (NGHTTP2_PROTOCOL_ERROR) and its H1 fallback
// does not traverse the proxy, so exit-geo must use openTunnel directly.
function lookupViaExit(px, { host = GEO_HOST, path = GEO_PATH, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let raw = null;
    let sock = null;
    let settled = false;
    const timer = setTimeout(() => finish(new Error('exit geo timeout')), timeoutMs);
    if (timer.unref) timer.unref();
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch (e) { /* ignore */ }
      try { if (raw) raw.destroy(); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve(value);
    }
    (async () => {
      raw = await openTunnel(px, host, 443, timeoutMs);
      if (settled) { try { raw.destroy(); } catch (e) {} return; }
      sock = tls.connect({ socket: raw, servername: host });
      sock.once('error', e => finish(e));
      sock.once('secureConnect', () => {
        let buf = '';
        sock.on('data', d => {
          buf += d.toString('utf8');
          if (buf.length > 65536) finish(new Error('exit geo response too large'));
        });
        sock.on('end', () => {
          try {
            const idx = buf.indexOf('\r\n\r\n');
            if (idx < 0) return finish(new Error('exit geo malformed response'));
            const first = buf.slice(0, idx).split('\r\n')[0] || '';
            const m = /^HTTP\/\d(?:\.\d)?\s+(\d+)/.exec(first);
            const status = m ? Number(m[1]) : 0;
            if (status !== 200) return finish(new Error(`exit geo status ${status}`));
            finish(null, JSON.parse(buf.slice(idx + 4) || '{}'));
          } catch (e) { finish(e); }
        });
        sock.on('error', e => finish(e));
        sock.write(
          `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${DEFAULT_UA}\r\n` +
          'Accept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n',
        );
      });
    })().catch(e => finish(e));
  });
}

function createExitGeo(opts = {}) {
  const cfg = opts.cfg || {};
  const log = opts.log || { warn() {}, debug() {}, info() {} };
  const offline = !!opts.offline;
  const ttl = Number(opts.ttlMs || GEO_TTL_MS);
  const cache = new Map();
  const lookup = opts.lookup || (px => lookupViaExit(px, {
    host: opts.host || GEO_HOST,
    path: opts.path || GEO_PATH,
    timeoutMs: Number(opts.timeoutMs || (cfg.timeouts && cfg.timeouts.connectMs) || 8000),
  }));

  async function geoFor(px) {
    const key = String((px && (px.key || `${px.host}:${px.port}`)) || 'direct');
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.geo;
    let geo = null;
    try {
      const j = await lookup(px);
      if (j && (j.country || j.region || j.timezone)) {
        let lat = null;
        let lon = null;
        if (typeof j.loc === 'string' && j.loc.includes(',')) {
          const [la, lo] = j.loc.split(',').map(Number);
          if (Number.isFinite(la) && Number.isFinite(lo)) { lat = la; lon = lo; }
        }
        geo = {
          country: j.country || null,
          region: j.region || null,
          timezone: j.timezone || null,
          city: j.city || null,
          ip: j.ip || null,
          lat, lon,
        };
      }
    } catch (e) {
      log.warn('exit_geo_lookup_failed', { exit: key.slice(0, 40), err: String((e && e.message) || e).slice(0, 120) });
    }
    cache.set(key, { geo, until: now() + (geo ? ttl : ERROR_TTL_MS) });
    return geo;
  }

  // When the geo endpoint reports a region, the state MUST match. A matching
  // timezone alone is not proof: Virginia and Florida share America/New_York.
  // The timezone fallback only applies when region is missing.
  /**
   * @param {any} px
   * @param {{ state?: string, tz?: string }} [want]
   */
  async function verify(px, { state, tz } = {}) {
    if (offline) return false;
    const geo = /** @type {any} */ (await geoFor(px));
    if (!geo) return false;
    const wantState = normState(state);
    const wantStateName = normState(stateName(String(state || '').toUpperCase()));
    const gotState = normState(geo.region);
    const regionKnown = !!gotState;
    const stateOk = regionKnown && (gotState === wantState || gotState === wantStateName);
    const tzOk = !regionKnown && !!tz && !!geo.timezone && String(geo.timezone) === String(tz);
    const ok = regionKnown ? stateOk : tzOk;
    log.info('exit_geo_verify', {
      exit: String(px && px.key || '').slice(0, 40),
      zone: sha1(`${geo.region || ''}|${geo.timezone || ''}`).slice(0, 8),
      basis: regionKnown ? 'state' : 'tz', ok,
    });
    return ok;
  }

  return { verify, geoFor, close: () => { cache.clear(); } };
}

module.exports = { createExitGeo };
