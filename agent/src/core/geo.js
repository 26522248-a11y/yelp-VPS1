'use strict';
// Offline geography: the single place that decides which timezone, locale and
// coordinate a session is allowed to claim. The pipeline used to hardcode
// America/New_York, which contradicts the proxy exit and the business city on
// most targets and is a top-tier (M1) signal.
//
// Design rule: if we cannot prove the metro of an IP, we return
// `confident: false` instead of guessing. High-value targets refuse to run on
// an unconfident profile; low-value targets may proceed with the configured
// fallback but the decision is recorded.

const METROS = [
  { city: 'New York', state: 'NY', tz: 'America/New_York', locale: 'en-US', lat: 40.7128, lon: -74.006, aliases: ['nyc', 'manhattan', 'brooklyn', 'queens', 'bronx', 'staten island', 'new york city'] },
  { city: 'Boston', state: 'MA', tz: 'America/New_York', locale: 'en-US', lat: 42.3601, lon: -71.0589, aliases: ['cambridge', 'somerville'] },
  { city: 'Philadelphia', state: 'PA', tz: 'America/New_York', locale: 'en-US', lat: 39.9526, lon: -75.1652, aliases: [] },
  { city: 'Washington', state: 'DC', tz: 'America/New_York', locale: 'en-US', lat: 38.9072, lon: -77.0369, aliases: ['washington dc', 'arlington', 'alexandria'] },
  { city: 'Atlanta', state: 'GA', tz: 'America/New_York', locale: 'en-US', lat: 33.749, lon: -84.388, aliases: [] },
  { city: 'Miami', state: 'FL', tz: 'America/New_York', locale: 'en-US', lat: 25.7617, lon: -80.1918, aliases: ['miami beach', 'fort lauderdale'] },
  { city: 'Orlando', state: 'FL', tz: 'America/New_York', locale: 'en-US', lat: 28.5383, lon: -81.3792, aliases: [] },
  { city: 'Charlotte', state: 'NC', tz: 'America/New_York', locale: 'en-US', lat: 35.2271, lon: -80.8431, aliases: [] },
  { city: 'Norfolk', state: 'VA', tz: 'America/New_York', locale: 'en-US', lat: 36.8508, lon: -76.2859, aliases: ['virginia beach', 'chesapeake', 'portsmouth', 'hampton', 'newport news', 'suffolk'] },
  { city: 'Chicago', state: 'IL', tz: 'America/Chicago', locale: 'en-US', lat: 41.8781, lon: -87.6298, aliases: [] },
  { city: 'Dallas', state: 'TX', tz: 'America/Chicago', locale: 'en-US', lat: 32.7767, lon: -96.797, aliases: ['fort worth', 'plano', 'irving'] },
  { city: 'Houston', state: 'TX', tz: 'America/Chicago', locale: 'en-US', lat: 29.7604, lon: -95.3698, aliases: ['katy', 'sugar land', 'the woodlands', 'pearland', 'baytown'] },
  { city: 'Austin', state: 'TX', tz: 'America/Chicago', locale: 'en-US', lat: 30.2672, lon: -97.7431, aliases: [] },
  { city: 'San Antonio', state: 'TX', tz: 'America/Chicago', locale: 'en-US', lat: 29.4241, lon: -98.4936, aliases: [] },
  { city: 'Minneapolis', state: 'MN', tz: 'America/Chicago', locale: 'en-US', lat: 44.9778, lon: -93.265, aliases: ['st paul', 'saint paul'] },
  { city: 'Nashville', state: 'TN', tz: 'America/Chicago', locale: 'en-US', lat: 36.1627, lon: -86.7816, aliases: [] },
  { city: 'New Orleans', state: 'LA', tz: 'America/Chicago', locale: 'en-US', lat: 29.9511, lon: -90.0715, aliases: [] },
  { city: 'Denver', state: 'CO', tz: 'America/Denver', locale: 'en-US', lat: 39.7392, lon: -104.9903, aliases: ['boulder'] },
  { city: 'Salt Lake City', state: 'UT', tz: 'America/Denver', locale: 'en-US', lat: 40.7608, lon: -111.891, aliases: ['slc'] },
  { city: 'Albuquerque', state: 'NM', tz: 'America/Denver', locale: 'en-US', lat: 35.0844, lon: -106.6504, aliases: [] },
  { city: 'Phoenix', state: 'AZ', tz: 'America/Phoenix', locale: 'en-US', lat: 33.4484, lon: -112.074, aliases: ['scottsdale', 'tempe', 'mesa', 'tucson'] },
  { city: 'Las Vegas', state: 'NV', tz: 'America/Los_Angeles', locale: 'en-US', lat: 36.1699, lon: -115.1398, aliases: ['vegas', 'henderson'] },
  { city: 'Los Angeles', state: 'CA', tz: 'America/Los_Angeles', locale: 'en-US', lat: 34.0522, lon: -118.2437, aliases: ['la', 'hollywood', 'santa monica', 'long beach', 'pasadena'] },
  { city: 'San Diego', state: 'CA', tz: 'America/Los_Angeles', locale: 'en-US', lat: 32.7157, lon: -117.1611, aliases: [] },
  { city: 'San Francisco', state: 'CA', tz: 'America/Los_Angeles', locale: 'en-US', lat: 37.7749, lon: -122.4194, aliases: ['sf', 'oakland', 'berkeley', 'san jose', 'palo alto', 'bay area'] },
  { city: 'Sacramento', state: 'CA', tz: 'America/Los_Angeles', locale: 'en-US', lat: 38.5816, lon: -121.4944, aliases: [] },
  { city: 'Seattle', state: 'WA', tz: 'America/Los_Angeles', locale: 'en-US', lat: 47.6062, lon: -122.3321, aliases: ['bellevue', 'tacoma', 'redmond'] },
  { city: 'Portland', state: 'OR', tz: 'America/Los_Angeles', locale: 'en-US', lat: 45.5152, lon: -122.6784, aliases: ['beaverton', 'hillsboro', 'gresham', 'tigard', 'lake oswego'] },
  { city: 'Anchorage', state: 'AK', tz: 'America/Anchorage', locale: 'en-US', lat: 61.2181, lon: -149.9003, aliases: [] },
  { city: 'Honolulu', state: 'HI', tz: 'Pacific/Honolulu', locale: 'en-US', lat: 21.3069, lon: -157.8583, aliases: [] },
];

// Metro used only when a target's city is unknown. Deliberately neutral: the
// caller decides whether proceeding with it is acceptable.
const FALLBACK = METROS[0];

function norm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

const STATE_NAMES = {
  AK: 'alaska', AL: 'alabama', AR: 'arkansas', AZ: 'arizona', CA: 'california',
  CO: 'colorado', CT: 'connecticut', DC: 'district of columbia', DE: 'delaware',
  FL: 'florida', GA: 'georgia', HI: 'hawaii', IA: 'iowa', ID: 'idaho',
  IL: 'illinois', IN: 'indiana', KS: 'kansas', KY: 'kentucky', LA: 'louisiana',
  MA: 'massachusetts', MD: 'maryland', ME: 'maine', MI: 'michigan', MN: 'minnesota',
  MO: 'missouri', MS: 'mississippi', MT: 'montana', NC: 'north carolina',
  ND: 'north dakota', NE: 'nebraska', NH: 'new hampshire', NJ: 'new jersey',
  NM: 'new mexico', NV: 'nevada', NY: 'new york', OH: 'ohio', OK: 'oklahoma',
  OR: 'oregon', PA: 'pennsylvania', RI: 'rhode island', SC: 'south carolina',
  SD: 'south dakota', TN: 'tennessee', TX: 'texas', UT: 'utah', VA: 'virginia',
  VT: 'vermont', WA: 'washington', WI: 'wisconsin', WV: 'west virginia', WY: 'wyoming',
};

// Gateway credentials carry full state names (`state-virginia`); metros carry
// USPS abbreviations. This is the only place that bridges the two.
function stateName(abbr) {
  return STATE_NAMES[String(abbr || '').toUpperCase()] || null;
}

const NAME_TO_ABBR = Object.fromEntries(
  Object.entries(STATE_NAMES).map(([abbr, name]) => [name, abbr]),
);

// Reverse lookup for provider usernames that spell the state out
// (`state-virginia`, `st-new_york`). Returns null for anything unknown.
function stateAbbr(name) {
  if (!name) return null;
  const key = norm(String(name)).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!key) return null;
  if (STATE_NAMES[key.toUpperCase()]) return key.toUpperCase();
  return NAME_TO_ABBR[key] || null;
}

function findMetro(city) {
  const key = norm(city);
  if (!key) return null;
  for (const m of METROS) {
    if (norm(m.city) === key) return m;
    if (m.aliases.some(a => norm(a) === key)) return m;
  }
  for (const m of METROS) {
    if (key.includes(norm(m.city)) || m.aliases.some(a => key.includes(norm(a)))) return m;
  }
  return null;
}

function metros() {
  return METROS.map(m => ({ city: m.city, state: m.state, tz: m.tz, locale: m.locale, lat: m.lat, lon: m.lon }));
}

function haversineKm(a, b) {
  if (!a || !b) return null;
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180;
  const la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))) * 10) / 10;
}

// Default IANA timezone per US state (50 states + DC). Split-timezone states
// use the zone of the largest metro; an explicit metro match always wins.
const STATE_TZ = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago',
  CA: 'America/Los_Angeles', CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York',
  DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', HI: 'Pacific/Honolulu',
  ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago',
  KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago',
  MS: 'America/Chicago', MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago',
  NV: 'America/Los_Angeles', NH: 'America/New_York', NJ: 'America/New_York', NM: 'America/Denver',
  NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago', OH: 'America/New_York',
  OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago',
  UT: 'America/Denver', VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles',
  WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver',
};

function stateDefaultTz(state) {
  const abbr = stateAbbr(state) || (STATE_TZ[String(state || '').toUpperCase()] ? String(state).toUpperCase() : null);
  return abbr ? (STATE_TZ[abbr] || null) : null;
}

// A session profile is the atomic claim we make to the platform: one IP, one
// timezone, one locale, one metro. `confident` is false when any part was
// supplied by a fallback rather than derived from evidence.
function deriveProfile(input = {}) {
  const rawCity = input.city ? String(input.city).trim() : '';
  const parsedInput = rawCity ? parseUsCityState(rawCity) : null;
  let metro = null;
  if (parsedInput) {
    const m = findMetro(parsedInput.city);
    if (m && m.state === parsedInput.state) metro = m;
  } else {
    metro = findMetro(input.city) || findMetro(input.homeCity);
  }
  const fallbackTz = input.fallbackTz || null;
  const fallbackLocale = input.fallbackLocale || 'en-US';
  if (metro) {
    return {
      city: metro.city,
      state: metro.state,
      tz: metro.tz,
      locale: fallbackLocale && metro.locale === fallbackLocale ? fallbackLocale : metro.locale,
      lat: metro.lat,
      lon: metro.lon,
      confident: true,
      source: 'metro',
    };
  }
  if (parsedInput) {
    const tz = stateDefaultTz(parsedInput.state);
    if (tz) {
      return {
        city: `${parsedInput.city}, ${parsedInput.state}`,
        state: parsedInput.state,
        tz,
        locale: fallbackLocale,
        lat: null,
        lon: null,
        confident: true,
        source: 'state',
      };
    }
  }
  const tz = fallbackTz || FALLBACK.tz;
  const known = METROS.find(m => m.tz === tz) || FALLBACK;
  return {
    city: input.city || known.city,
    state: known.state,
    tz,
    locale: fallbackLocale,
    lat: known.lat,
    lon: known.lon,
    confident: false,
    source: 'fallback',
  };
}

// Parse a Yelp home address ("Katy, TX", "Katy, TX 77449", "Katy, TX, US 77449")
// into the raw city and USPS state code. Returns null when the address is
// empty or has no recognisable state.
function parseUsCityState(address) {
  const raw = String(address || '').trim();
  if (!raw) return null;
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const city = parts[0];
  let state = null;
  for (const part of parts.slice(1)) {
    const cleaned = part.replace(/\b\d{5}(?:-\d{4})?\b/g, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    if (/^(us|usa|u\.?s\.?a?\.?|united states(?: of america)?)$/i.test(cleaned)) continue;
    const abbr = stateAbbr(cleaned);
    if (abbr) { state = abbr; break; }
  }
  if (!city || !state) return null;
  return { city, state };
}

// Canonical comparison key: metro city for known metros, otherwise normalized
// "city, ST" so same-name cities in different states never collide.
function placeKey(city) {
  const s = String(city || '').trim();
  if (!s) return '';
  const parsed = parseUsCityState(s);
  if (parsed) {
    const metro = findMetro(parsed.city);
    if (metro && metro.state === parsed.state) return metro.city;
    return `${parsed.city.toLowerCase()}, ${parsed.state}`;
  }
  const metro = findMetro(s);
  return metro ? metro.city : s.toLowerCase();
}

function stateOfCity(city) {
  const s = String(city || '').trim();
  if (!s) return null;
  const parsed = parseUsCityState(s);
  if (parsed) return parsed.state;
  const metro = findMetro(s);
  return metro ? metro.state : null;
}

// Map a home address to a canonical geo profile. 30 known metros keep the
// metro-city shape; every other well-formed US "City, ST" address becomes
// city="City, ST" with metro=null and the state default timezone. Never falls
// back to New York: only an empty/unknown state returns unmapped_geo so the
// caller keeps the raw string for the sheet and never auto-pins.
function geoFromHomeAddress(address) {
  const rawAll = String(address || '').trim();
  const raw = rawAll.includes(' | ') ? rawAll.split(' | ')[0].trim() : rawAll;
  if (!raw) return { ok: false, reason: 'no_home_address', state: null };
  const parsed = parseUsCityState(raw);
  if (!parsed) return { ok: false, reason: 'unmapped_geo', state: null };
  const metro = findMetro(parsed.city);
  if (metro && metro.state === parsed.state) {
    const prof = deriveProfile({ city: parsed.city });
    if (prof.confident) {
      return {
        ok: true,
        city: prof.city,
        metro: prof.city,
        state: prof.state,
        tz: prof.tz,
        locale: prof.locale,
        homeCity: parsed.city,
      };
    }
  }
  const tz = stateDefaultTz(parsed.state);
  if (!tz) return { ok: false, reason: 'unmapped_geo', state: parsed.state, rawCity: parsed.city };
  return {
    ok: true,
    city: `${parsed.city}, ${parsed.state}`,
    metro: null,
    state: parsed.state,
    tz,
    locale: 'en-US',
    homeCity: parsed.city,
    stateCity: true,
  };
}

// Two cities are the same when both resolve to the same canonical metro or the
// same exact "City, ST". Both sides must be present so undefined === undefined
// never reports a match.
function sameGeoCity(a, b) {
  const ka = placeKey(a);
  const kb = placeKey(b);
  return !!ka && !!kb && ka === kb;
}

// Consistency gate used before a mutation. Returns every contradiction, not
// just the first, so a single fix pass can clear the whole profile.
function consistency(profile, session = {}) {
  const blockers = [];
  const warnings = [];
  if (!profile) {
    blockers.push('profile_missing');
    return { ok: false, blockers, warnings };
  }
  if (!profile.confident) warnings.push('geo_unconfident');
  if (session.tz && session.tz !== profile.tz) blockers.push(`tz_mismatch:${session.tz}!=${profile.tz}`);
  if (session.locale && String(session.locale).slice(0, 2) !== String(profile.locale).slice(0, 2)) {
    blockers.push(`locale_mismatch:${session.locale}!=${profile.locale}`);
  }
  if (session.city && profile.city && norm(session.city) !== norm(profile.city)) {
    const other = findMetro(session.city);
    if (!other || other.tz !== profile.tz) blockers.push(`city_mismatch:${session.city}!=${profile.city}`);
    else warnings.push('same_tz_different_city');
  }
  return { ok: blockers.length === 0, blockers, warnings };
}

// Travel model: a real person may visit another metro, but not teleport, not
// bounce weekly, and not skip the stay. Distances and dwell are deliberately
// conservative because a false "impossible travel" flag is cheap to avoid.
function travelCheck(prev, next, opts = {}) {
  const maxKm = Number(opts.maxKm || 500);
  const minDwellDays = Number(opts.minDwellDays || 3);
  const minGapDays = Number(opts.minGapDays || 14);
  if (!prev || !next) return { ok: true, reason: 'no_history', km: null };
  const km = haversineKm(prev, next);
  const days = (Number(next.at || 0) - Number(prev.at || 0)) / 86400000;
  if (km == null || !Number.isFinite(days)) return { ok: true, reason: 'unknown', km };
  if (km <= 100) return { ok: true, reason: 'local', km };
  if (days < 0) return { ok: false, reason: 'time_reversal', km, days };
  const impliedKmh = days > 0 ? km / (days * 24) : Infinity;
  if (impliedKmh > 900) return { ok: false, reason: 'impossible_travel', km, days };
  if (km > maxKm) return { ok: false, reason: 'too_far', km, days, maxKm };
  if (days < minDwellDays) return { ok: false, reason: 'stay_too_short', km, days, minDwellDays };
  if (days < minGapDays && prev.city && next.city && norm(prev.city) !== norm(next.city)) {
    return { ok: false, reason: 'trip_too_soon', km, days, minGapDays };
  }
  return { ok: true, reason: 'trip', km, days };
}

module.exports = {
  METROS, FALLBACK, metros, findMetro, stateName, stateAbbr, haversineKm, deriveProfile, consistency, travelCheck, norm,
  parseUsCityState, geoFromHomeAddress, sameGeoCity, stateDefaultTz, placeKey, stateOfCity,
};
