'use strict';
// Proxy <-> account geo matching.
// Requirement: the exit assigned to an account must sit in the account's address
// metro (same metro/alias, same state, same timezone). Static proxy metadata
// (state/city tokens in the proxy line) is checked first when present; pools
// with country-only lines (GeoNode) are verified live through the exit itself
// via exitGeo.geoFor(proxy), which now also returns the city.

const { parseProxyGeo } = require('../state/proxies');
const { findMetro, stateOfCity, stateAbbr, placeKey, haversineKm, parseUsCityState } = require('../core/geo');
const { sameArea } = require('../core/policy');

// Metro area radius (km) around the account metro centre. Geo-IP city names
// are often suburbs (San Leandro / El Sobrante for San Francisco); those still
// belong to the same metro area. 80 km rejects other metros in the same state
// (Los Angeles is ~560 km from San Francisco).
const METRO_RADIUS_KM = 80;

function normCountry(v) {
  const c = String(v || '').trim().toLowerCase();
  if (!c) return '';
  if (c === 'usa' || c === 'united states') return 'us';
  return c;
}

function normStateOf(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const abbr = stateAbbr(s);
  return abbr || s.toLowerCase().replace(/_/g, ' ');
}

function canonTz(tz) {
  const s = String(tz || '').trim();
  if (!s) return '';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: s }).resolvedOptions().timeZone; } catch (e) { return s; }
}

// Slug compare catches provider city tokens without spaces ("sanfrancisco"
// from SocksNode) against account cities ("San Francisco").
function citySlug(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Account addresses are stored as "City, ST" (e.g. "Jacksonville, FL") while
// Geo-IP / proxy metadata usually carries just the city name ("Jacksonville").
// Strip the state suffix before fuzzy city comparison so non-metro accounts
// are not rejected by a false proxy_city_Jacksonville_not_Jacksonville, FL.
function cityOnly(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const parsed = parseUsCityState(s);
  if (parsed) return parsed.city;
  return s.split(',')[0].trim();
}

function citiesMatch(a, b) {
  if (!a || !b) return false;
  const ca = cityOnly(a);
  const cb = cityOnly(b);
  if (!ca || !cb) return false;
  return !!(sameArea(a, b) || (placeKey(a) && placeKey(a) === placeKey(b)) || (citySlug(ca) && citySlug(ca) === citySlug(cb)));
}

function accountCityOf(account) {
  return String((account && (account.metro || account.city)) || '').trim();
}

// Match a live geo object { country, region, state, city, timezone } against an
// account { city, metro, tz }. Strict: state/timezone/metro must agree.
function matchGeo(geo, account) {
  const city = accountCityOf(account);
  if (!city) return { ok: false, reason: 'account_city_missing' };
  if (!geo) return { ok: false, reason: 'proxy_geo_unknown' };
  const country = normCountry(geo.country);
  if (country && country !== 'us') return { ok: false, reason: `proxy_country_${country}_not_us` };
  const accState = stateOfCity(city);
  const pState = normStateOf(geo.state || geo.region || null);
  if (accState && pState && accState !== pState) {
    return { ok: false, reason: `proxy_state_${pState}_not_${accState}` };
  }
  const gCity = geo.city ? String(geo.city).trim() : '';
  let cityMatch = false;
  let distanceKm = null;
  if (gCity) {
    cityMatch = citiesMatch(city, gCity);
    if (!cityMatch && geo.lat != null && geo.lon != null) {
      const center = findMetro(city);
      if (center) {
        const d = haversineKm({ lat: center.lat, lon: center.lon }, { lat: Number(geo.lat), lon: Number(geo.lon) });
        if (Number.isFinite(d)) distanceKm = Math.round(d);
        if (Number.isFinite(d) && d <= METRO_RADIUS_KM) cityMatch = true;
      }
    }
    if (!cityMatch) return { ok: false, reason: `proxy_city_${gCity}_not_${city}` };
  }
  const accTz = String((account && account.tz) || '');
  const gTz = String(geo.timezone || '');
  if (accTz && gTz && canonTz(accTz) !== canonTz(gTz)) {
    return { ok: false, reason: `proxy_tz_${gTz}_not_${accTz}` };
  }
  if (!pState && !cityMatch && !gTz) return { ok: false, reason: 'proxy_geo_empty' };
  if (!cityMatch && !gTz) return { ok: false, reason: 'proxy_city_unknown' };
  return {
    ok: true, country: country || 'us', state: pState, city: gCity || null, timezone: gTz || null,
    distanceKm,
    warnings: cityMatch ? [] : ['proxy_city_missing'],
  };
}

// Check static proxy metadata (username/meta tokens). known=false means the
// pool line carries only country (or nothing) -> caller should verify live.
function matchStatic(proxy, account) {
  const geo = parseProxyGeo(proxy);
  if (!geo) return { known: false };
  const city = accountCityOf(account);
  if (!city) return { known: true, ok: false, reason: 'account_city_missing', geo };
  const country = normCountry(geo.country);
  if (country && country !== 'us') return { known: true, ok: false, reason: `proxy_country_${country}_not_us`, geo };
  const accState = stateOfCity(city);
  let pState = normStateOf(geo.state || geo.region || null);
  if (!pState && geo.city) {
    const pm = findMetro(geo.city);
    pState = pm ? pm.state : null;
  }
  if (pState) {
    if (accState && pState !== accState) return { known: true, ok: false, reason: `proxy_state_${pState}_not_${accState}`, geo };
    if (geo.city) {
      const okCity = citiesMatch(city, geo.city);
      if (!okCity) return { known: true, ok: false, reason: `proxy_city_${geo.city}_not_${city}`, geo };
      return { known: true, ok: true, geo, level: 'metro' };
    }
    return { known: true, ok: true, geo, level: 'state' };
  }
  if (geo.city) {
    const okCity = citiesMatch(city, geo.city);
    if (!okCity) return { known: true, ok: false, reason: `proxy_city_${geo.city}_not_${city}`, geo };
    return { known: true, ok: true, geo, level: 'metro' };
  }
  return { known: false, geo };
}

// Live verification used by the posting driver: reject a wrong static token
// immediately, otherwise ask the exit itself (ipinfo through the proxy).
// Metadata alone is not trusted as proof of life: a GeoNode/SocksNode session
// can expire or die while its username still carries the right state/city.
// When exitGeo is provided the live probe is authoritative (it also catches a
// dead pinned proxy and lets the resolver replace it).
async function proxyMatchesAccountLive(proxy, account, { exitGeo = null } = {}) {
  const st = matchStatic(proxy, account);
  if (st.known && !st.ok) return st;
  if (!exitGeo || typeof exitGeo.geoFor !== 'function') {
    return st.known ? { ...st, source: 'metadata' } : { ok: false, reason: 'exit_geo_unavailable' };
  }
  let geo = null;
  try { geo = await exitGeo.geoFor(proxy); } catch (e) { geo = null; }
  if (!geo) {
    return { ok: false, reason: 'exit_geo_lookup_failed', state: st.known ? st.ok : null };
  }
  const m = matchGeo(geo, account);
  return { ...m, geo, source: 'live' };
}

// Pick the least-used alive proxy that matches the account address/metro.
// Static state/city tokens are trusted first (fast, offline, test-friendly);
// country-only rows are probed live through the exit (up to maxProbe).
/**
 * @param {{ pool?: any, exitGeo?: any, account?: any, excludeKeys?: any[], forceLive?: boolean, maxProbe?: number, usageOf?: Function|null, report?: Function|null }} [opts]
 */
async function selectMatchingProxy({ pool, exitGeo = null, account, excludeKeys = [], forceLive = false, maxProbe = 16, usageOf = null, report = null } = {}) {
  if (!pool) return null;
  const alive = (typeof pool.alive === 'function' ? pool.alive() : (typeof pool.all === 'function' ? pool.all() : [])) || [];
  const excluded = new Set((excludeKeys || []).filter(Boolean).map(String));
  const usage = id => (typeof usageOf === 'function' ? Number(usageOf(id) || 0) : 0);
  const score = px => (typeof pool.score === 'function' ? Number(pool.score(px) || 0) : 0);
  const candidates = alive
    .filter(px => px && px.key && !excluded.has(String(px.key)))
    .sort((a, b) => (usage(a.key) - usage(b.key)) || (score(b) - score(a)) || String(a.key).localeCompare(String(b.key)));
  let probed = 0;
  for (const px of candidates) {
    if (!forceLive) {
      const st = matchStatic(px, account);
      if (st.known) {
        if (st.ok) return { proxy: px, geo: st.geo, source: 'metadata' };
        continue;
      }
    }
    if (!exitGeo || typeof exitGeo.geoFor !== 'function') continue;
    if (probed >= Math.max(1, Number(maxProbe) || 16)) break;
    probed++;
    let geo = null;
    try { geo = await exitGeo.geoFor(px); } catch (e) { geo = null; }
    if (!geo) {
      // Dead/expired provider session (e.g. CONNECT 466): record a strike so
      // repeated probes stop re-selecting it once health cooldown kicks in.
      if (typeof report === 'function') { try { report(px, false, 'GEO'); } catch (e) { /* best effort */ } }
      continue;
    }
    const m = matchGeo(geo, account);
    if (m.ok) return { proxy: px, geo, source: 'live' };
  }
  return null;
}

module.exports = { METRO_RADIUS_KM, matchGeo, matchStatic, proxyMatchesAccountLive, selectMatchingProxy, accountCityOf, normCountry, normStateOf, citySlug, cityOnly, citiesMatch };
