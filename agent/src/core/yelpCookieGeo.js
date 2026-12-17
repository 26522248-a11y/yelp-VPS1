'use strict';
// Offline Yelp cookie geo analyzer. Pure, no network, no DB, no side effects.
// Input: cookie header string or CDP-style [{ name, value }]. Output: normalized
// location/timezone/inferred-metro/device metadata. Raw cookie/token values are
// never returned so callers cannot accidentally log them.

const {
  findMetro, parseUsCityState, stateDefaultTz, stateAbbr, stateOfCity, geoFromHomeAddress, deriveProfile,
} = require('./geo');

function parseCookieString(raw) {
  const out = {};
  const cleaned = String(raw || '').trim().replace(/^"|"$/g, '').replace(/""/g, '"');
  for (const part of cleaned.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function cookieMap(input) {
  if (Array.isArray(input)) {
    const out = {};
    for (const c of input) {
      if (!c || !c.name || c.value === undefined || c.value === null) continue;
      out[String(c.name)] = String(c.value);
    }
    return out;
  }
  if (input && typeof input === 'object') return { ...input };
  return parseCookieString(input);
}

function parseHexFloat(str) {
  const m = /^([+-]?)0x([0-9a-f]+)(?:\.([0-9a-f]*))?p([+-]?\d+)$/i.exec(String(str || '').trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  let val = parseInt(m[2], 16);
  const frac = m[3] || '';
  for (let i = 0; i < frac.length; i++) {
    val += parseInt(frac[i], 16) / Math.pow(16, i + 1);
  }
  const out = sign * val * Math.pow(2, parseInt(m[4], 10));
  return Number.isFinite(out) ? out : null;
}

function safeDecode(val) {
  if (!val) return '';
  const s = String(val);
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch (e) {
    return s;
  }
}

// For numeric cookies (wdi/bsi) '+' is part of the hex-float exponent, not a
// form-encoded space, so never rewrite it.
function decodeStrict(val) {
  if (!val) return '';
  const s = String(val);
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function parseJsonLoose(val) {
  if (!val) return null;
  try {
    const s = safeDecode(val);
    return JSON.parse(s);
  } catch (e) {
    try { return JSON.parse(String(val)); } catch (x) { return null; }
  }
}

function parseConsent(raw) {
  const out = { datestamp: null, gmtOffset: null, tzName: null, landingPath: null, datestampMs: null };
  if (!raw) return out;
  const params = new URLSearchParams(String(raw));
  const datestamp = params.get('datestamp') || null;
  out.datestamp = datestamp;
  out.landingPath = params.get('landingPath') || null;
  if (datestamp) {
    const m = /GMT\s*([+-]?)\s*(\d{4})\s*\(([^)]+)\)/.exec(datestamp);
    if (m) {
      const sign = m[1] ? m[1] : '+';
      out.gmtOffset = `${sign}${m[2]}`;
      out.tzName = m[3];
    }
    const dm = /\b([A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2})\b/.exec(datestamp);
    if (dm) {
      const ms = Date.parse(`${dm[1]} GMT`);
      if (Number.isFinite(ms)) out.datestampMs = ms;
    }
  }
  return out;
}

function offsetForTz(ms, tz) {
  if (!Number.isFinite(ms) || !tz) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date(ms));
    const tzPart = parts.find(p => p.type === 'timeZoneName');
    const m = /GMT([+-])(\d{2}):?(\d{2})/.exec((tzPart && tzPart.value) || '');
    if (m) return `${m[1]}${m[2]}${m[3]}`;
  } catch (e) { /* ignore */ }
  return null;
}

function normLocEntry(entry) {
  const s = String(entry || '').trim();
  if (!s) return null;
  const parsed = parseUsCityState(s);
  if (parsed) {
    const metro = findMetro(parsed.city);
    const sameMetro = metro && metro.state === parsed.state;
    return {
      raw: s,
      city: parsed.city,
      state: parsed.state,
      metro: sameMetro ? metro.city : null,
      clusterKey: sameMetro ? metro.city : `${parsed.city}, ${parsed.state}`,
    };
  }
  // Bare "City, ST" with a zip still normalizes through parseUsCityState. A
  // state-only blob cannot name a city; keep the state for frequency counts.
  const st = /\b([A-Z]{2})\b/.exec(s);
  const abbr = st ? stateAbbr(st[1]) : null;
  if (abbr) return { raw: s, city: null, state: abbr, metro: null, clusterKey: null };
  return { raw: s, city: null, state: null, metro: null, clusterKey: null };
}

/**
 * @param {string|any[]|Record<string, any>} input cookie header or CDP cookie array
 */
function analyzeYelpCookies(input) {
  const c = cookieMap(input);
  const sessionLocation = (() => {
    const loc = parseJsonLoose(c.location);
    if (!loc || typeof loc !== 'object') return null;
    if (!(loc.city || loc.state || loc.country)) return null;
    const state = loc.state ? (stateAbbr(loc.state) || String(loc.state).toUpperCase()) : null;
    return {
      city: loc.city ? String(loc.city) : null,
      state,
      country: loc.country ? String(loc.country) : null,
      zip: loc.zip ? String(loc.zip) : null,
      unformatted: loc.unformatted ? String(loc.unformatted) : null,
      address1: loc.address1 ? String(loc.address1) : null,
      source: 'cookie.location',
    };
  })();

  const recentRaw = safeDecode(c.recentlocations || '');
  const recentLocations = recentRaw.split(';;').map(s => s.trim()).filter(Boolean);
  const recentParsed = recentLocations.map(normLocEntry).filter(Boolean);

  const consent = parseConsent(c.OptanonConsent || '');
  const wdiParts = decodeStrict(c.wdi || '').split('|');
  const wdiCreatedSec = wdiParts[2] ? parseHexFloat(wdiParts[2]) : null;
  const bsiParts = decodeStrict(c.bsi || '').split('|');
  const bsiStartMs = bsiParts[2] ? Number(bsiParts[2]) : null;
  const bsiLastMs = bsiParts[3] ? Number(bsiParts[3]) : null;
  const bsiCount = bsiParts[4] ? Number(bsiParts[4]) : null;
  const deviceAgeSec = (Number.isFinite(wdiCreatedSec) && Number.isFinite(bsiStartMs))
    ? Math.round((bsiStartMs / 1000) - wdiCreatedSec)
    : null;

  const stateFreq = {};
  if (sessionLocation && sessionLocation.state) {
    stateFreq[sessionLocation.state] = (stateFreq[sessionLocation.state] || 0) + 1;
  }
  for (const r of recentParsed) {
    if (!r.state) continue;
    stateFreq[r.state] = (stateFreq[r.state] || 0) + 1;
  }

  // Cluster recent locations. The session's location wins when it appears in
  // recent history; otherwise the most frequent (tie: most recent) cluster wins.
  const sessionKey = (() => {
    if (!sessionLocation || !sessionLocation.city || !sessionLocation.state) return null;
    const metro = findMetro(sessionLocation.city);
    if (metro && metro.state === sessionLocation.state) return metro.city;
    return `${sessionLocation.city}, ${sessionLocation.state}`;
  })();
  const sessionMetro = sessionLocation && sessionLocation.city && sessionLocation.state
    ? findMetro(sessionLocation.city)
    : null;
  const clusters = new Map();
  let recentPos = 0;
  for (const r of recentParsed) {
    const pos = recentPos++;
    if (!r.clusterKey) continue;
    // Small towns without their own metro entry are grouped into the session
    // metro when they are in the same state (e.g. Bastrop/Round Rock -> Austin).
    let key = r.clusterKey;
    let metro = r.metro;
    if (!metro && sessionKey && sessionMetro && r.state === sessionLocation.state) {
      key = sessionKey;
      metro = sessionKey;
    }
    const cur = clusters.get(key) || { key, metro, city: r.city, state: r.state, count: 0, firstIndex: pos };
    cur.count++;
    cur.firstIndex = Math.min(cur.firstIndex, pos);
    clusters.set(key, cur);
  }
  const clusterList = [...clusters.values()].sort((a, b) => (b.count - a.count) || (a.firstIndex - b.firstIndex));
  const primaryCluster = (sessionKey && clusters.get(sessionKey)) || clusterList[0] || null;
  const recentWithKey = recentParsed.filter(r => r.clusterKey).length;
  const metroShare = primaryCluster && recentWithKey ? primaryCluster.count / recentWithKey : 0;
  const matchesSession = !!(sessionKey && primaryCluster && primaryCluster.key === sessionKey);

  let confidence = 'UNKNOWN';
  if (!sessionLocation && !recentLocations.length) confidence = 'COLD';
  else if (recentLocations.length >= 3 && metroShare >= 0.6 && matchesSession) confidence = 'HIGH';
  else if (primaryCluster || sessionLocation) confidence = 'MEDIUM';

  const primaryMetro = primaryCluster && primaryCluster.metro
    ? primaryCluster.metro
    : (sessionKey || (primaryCluster && primaryCluster.key) || null);
  const primaryState = (primaryCluster && primaryCluster.state)
    || (sessionLocation && sessionLocation.state)
    || (primaryMetro ? (stateOfCity(primaryMetro) || null) : null);
  const expectedIanaTz = (() => {
    if (primaryMetro) {
      const m = findMetro(primaryMetro);
      if (m && m.tz) return m.tz;
    }
    return stateDefaultTz(primaryState);
  })();

  let tzMatchesState = null;
  if (consent.gmtOffset && expectedIanaTz) {
    const expected = offsetForTz(consent.datestampMs, expectedIanaTz);
    if (expected) tzMatchesState = expected === consent.gmtOffset;
  }

  const dispersed = clusterList.length >= 2 && metroShare > 0 && metroShare < 0.6;
  const statelessHint = (deviceAgeSec !== null && Math.abs(deviceAgeSec) <= 300)
    && Number(bsiCount) === 1
    && /^\/login(\/|$|\?)/i.test(String(consent.landingPath || ''));

  const flags = [];
  if (tzMatchesState === false) flags.push('tz_mismatch');
  if (dispersed) flags.push('dispersed');
  if (statelessHint) flags.push('stateless');
  if (confidence === 'COLD') flags.push('cold');

  let verdict = 'PASS';
  if (tzMatchesState === false) verdict = 'FAIL_TZ';
  else if (confidence === 'COLD') verdict = 'COLD';
  else if (dispersed) verdict = 'WARN_DISPERSED';
  else if (statelessHint) verdict = 'WARN_STATELESS';

  return {
    sessionLocation,
    browserClock: {
      datestamp: consent.datestamp,
      gmtOffset: consent.gmtOffset,
      tzName: consent.tzName,
      ianaTz: expectedIanaTz,
      landingPath: consent.landingPath,
      tzMatchesState,
    },
    recentLocations,
    inferred: {
      primaryMetro,
      primaryState,
      expectedIanaTz,
      confidence,
      evidence: { recentCount: recentLocations.length, recentWithKey, metroShare: Math.round(metroShare * 100) / 100, clusters: clusterList.length },
    },
    inferredStateCounts: stateFreq,
    device: {
      wdiCreatedIso: Number.isFinite(wdiCreatedSec) ? new Date(wdiCreatedSec * 1000).toISOString() : null,
      bsiStartIso: Number.isFinite(bsiStartMs) ? new Date(bsiStartMs).toISOString() : null,
      bsiDurationSec: (Number.isFinite(bsiStartMs) && Number.isFinite(bsiLastMs)) ? Math.round((bsiLastMs - bsiStartMs) / 1000) : null,
      bsiPageCount: Number.isFinite(bsiCount) ? bsiCount : null,
      deviceAgeSec,
      statelessHint,
    },
    sessionAliveHint: Boolean(c.zss && c.ds),
    homeAddressInCookie: Boolean(sessionLocation && (sessionLocation.address1 || sessionLocation.zip)),
    triage: { verdict, flags },
  };
}

// Convert the parsed cookie analysis into a canonical geo profile, preferring
// the explicit session location and falling back to the inferred cluster.
function geoFromCookieAnalysis(analysis) {
  if (!analysis || typeof analysis !== 'object') return { ok: false, reason: 'no_analysis', state: null };
  const tries = [];
  const loc = analysis.sessionLocation;
  if (loc && loc.city && loc.state) {
    tries.push({ raw: `${loc.city}, ${loc.state}${loc.zip ? ` ${loc.zip}` : ''}`, source: 'cookie_location' });
  }
  const inf = analysis.inferred || {};
  if (inf.primaryMetro) tries.push({ raw: String(inf.primaryMetro), source: 'cookie_inferred' });
  if (inf.primaryState && loc && loc.city) tries.push({ raw: `${loc.city}, ${inf.primaryState}`, source: 'cookie_location' });
  for (const t of tries) {
    const g = geoFromHomeAddress(t.raw);
    if (g && g.ok) return { ...g, source: t.source, confidence: inf.confidence || 'UNKNOWN', triage: analysis.triage || null, expectedTz: inf.expectedIanaTz || g.tz };
    const p = deriveProfile({ city: t.raw });
    if (p && p.confident) {
      return { ok: true, city: p.city, metro: p.source === 'metro' ? p.city : null, state: p.state, tz: p.tz, locale: p.locale, homeCity: p.city, source: t.source, confidence: inf.confidence || 'UNKNOWN', triage: analysis.triage || null, expectedTz: inf.expectedIanaTz || p.tz };
    }
  }
  return { ok: false, reason: 'unresolved_geo', state: (inf.primaryState || (loc && loc.state) || null), source: null, confidence: inf.confidence || 'UNKNOWN', triage: analysis.triage || null };
}

module.exports = {
  parseCookieString, cookieMap, parseHexFloat, safeDecode, parseConsent, offsetForTz,
  analyzeYelpCookies, geoFromCookieAnalysis,
};
