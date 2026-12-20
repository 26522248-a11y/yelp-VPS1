'use strict';
// Google Sheets export for account profile snapshots and the review-status tab.
//
// The operator's sheet is the live account inventory: email, password (from
// accounts.pass), profile stats, state, session cookie string (column K) and
// the raw home address are written verbatim. The address is copied exactly as
// Yelp returned it, even when it cannot be mapped to a metro.
//
// Secrets live outside config.yaml (tracked): spreadsheetId + credentialsFile
// come from agent/data/sheet.json (gitignored) or SPREADSHEET_ID /
// GOOGLE_APPLICATION_CREDENTIALS env.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now, sleep } = require('../core/util');
const { AppError, CODES } = require('../core/errors');
const { reviewLink } = require('../core/reviewLink');
const { analyzeYelpCookies, geoFromCookieAnalysis } = require('../core/yelpCookieGeo');

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const DEFAULT_TAB = 'Tài khoản';
const DEFAULT_REVIEW_TAB = 'Bài đăng';
const REVIEW_HEADERS = ['alias', 'account', 'rating', 'encid', 'trạng thái', 'posted_at', 'bucket', 'checked_at', 'link'];
const API = 'https://sheets.googleapis.com/v4/spreadsheets';

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function loadSheetConfig(cfg) {
  const s = (cfg && cfg.sheet) || {};
  const local = s.configFile ? readJson(s.configFile) : null;
  return {
    spreadsheetId: (local && local.spreadsheetId) || process.env.SPREADSHEET_ID || null,
    credentialsFile: (local && local.credentialsFile) || process.env.GOOGLE_APPLICATION_CREDENTIALS || null,
    tab: s.tab || DEFAULT_TAB,
    reviewTab: s.reviewTab || DEFAULT_REVIEW_TAB,
    autoSync: s.autoSync !== false,
    clearSessionAfterSync: Boolean(s.clearSessionAfterSync),
    configFile: s.configFile || null,
  };
}

/** @param {Buffer|string} buf */
/** @param {Buffer|string} buf */
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const tokenCache = new Map();

function tokenCacheKey(conf) {
  return `${conf.credentialsFile || ''}|${conf.spreadsheetId || ''}`;
}

async function fetchAccessToken(conf, fetchImpl = fetch) {
  const creds = readJson(conf.credentialsFile);
  if (!creds || !creds.client_email || !creds.private_key) {
    throw new AppError(CODES.CONFIG_ERROR, `sheet credentials unreadable: ${conf.credentialsFile || '(unset)'}`, {
      hint: 'credentialsFile must be a service-account JSON with client_email and private_key (PEM).',
    });
  }
  const iat = Math.floor(Date.now() / 1000);
  const tokenUri = creds.token_uri || 'https://oauth2.googleapis.com/token';
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: creds.client_email, scope: SCOPE, aud: tokenUri, iat, exp: iat + 3600 }));
  // RS256 over `header.claim`. Keep the signature as raw bytes: b64url() expects
  // a Buffer. Passing the base64 STRING here made Buffer.from(str) read it as
  // UTF-8 and re-encode the ASCII, so every token request failed with
  // "Invalid JWT Signature" even for a perfectly valid key.
  let sig = null;
  try {
    sig = crypto.createSign('RSA-SHA256').update(`${header}.${claim}`).sign(creds.private_key);
  } catch (e) {
    throw new AppError(CODES.CONFIG_ERROR, `sheet private key invalid: ${String(e.message || e).slice(0, 120)}`, {
      hint: `Replace ${conf.credentialsFile} with a freshly downloaded service-account key for ${creds.client_email}.`,
    });
  }
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${header}.${claim}.${b64url(sig)}`,
  });
  const res = await fetchImpl(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    // 400 invalid_grant / "Invalid JWT Signature" means the key no longer
    // belongs to this client_email (rotated or revoked). 403 is a key that the
    // spreadsheet owner never shared. Both are operator actions, not crashes.
    let detail = '';
    try { detail = String(await res.text()).replace(/\s+/g, ' ').slice(0, 240); } catch (e) { /* ignore */ }
    const revoked = /invalid_grant|invalid jwt|unauthorized_client|invalid_client/i.test(detail);
    const message = revoked
      ? `sheet OAuth rejected the key for ${creds.client_email}: ${detail || `HTTP ${res.status}`}`
      : `sheet token request failed: ${res.status}${detail ? ` ${detail}` : ''}`;
    throw new AppError(CODES.CONFIG_ERROR, message, {
      hint: revoked
        ? `Key in ${conf.credentialsFile} is revoked or does not match ${creds.client_email}. Download a new JSON key for that service account (or create a new one), overwrite the file, then run doctor --probe.`
        : `Check ${conf.credentialsFile} and that ${creds.client_email} still exists; then run doctor --probe --json.`,
    });
  }
  const j = await res.json();
  if (!j || !j.access_token) throw new AppError(CODES.CONFIG_ERROR, 'sheet token missing in response', {
    hint: `Token endpoint returned no access_token for ${creds.client_email}; re-run doctor --probe --json.`,
  });
  const expiresIn = Math.max(60, Number(j.expires_in) || 3600);
  return { token: j.access_token, expiresIn };
}

async function getAccessToken(conf, fetchImpl = fetch) {
  const key = tokenCacheKey(conf);
  const hit = tokenCache.get(key);
  if (hit && hit.token && hit.expiresAt - 60000 > Date.now()) return hit.token;
  if (hit && hit.promise) return hit.promise;
  const promise = fetchAccessToken(conf, fetchImpl).then(({ token, expiresIn }) => {
    tokenCache.set(key, { token, expiresAt: Date.now() + expiresIn * 1000 });
    return token;
  }).catch((e) => {
    tokenCache.delete(key);
    throw e;
  });
  tokenCache.set(key, { promise });
  return promise;
}

function clearTokenCache() {
  tokenCache.clear();
}

function columnLetter(index) {
  let n = Number(index) + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * @param {{ token: string, spreadsheetId: string, pathname: string, method?: string, body?: any, fetchImpl?: any }} opts
 */
/**
 * @param {{ token: string, spreadsheetId: string, pathname: string, method?: string, body?: any, fetchImpl?: any }} opts
 */
async function sheetRequest({ token, spreadsheetId, pathname, method = 'GET', body, fetchImpl = fetch }) {
  const res = await fetchImpl(`${API}/${spreadsheetId}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch (e) { /* ignore */ }
    if (res.status === 403) {
      throw new AppError(CODES.CONFIG_ERROR, `sheets ${method} 403 ${detail}`.trim(), {
        hint: 'Share the spreadsheet with the service account client_email as Editor (see agent/data/sheet.json credentialsFile).',
      });
    }
    const err = /** @type {any} */ (new Error(`sheets ${method} ${res.status} ${detail}`.trim()));
    err.status = Number(res.status) || 0;
    throw err;
  }
  return res.json();
}

// A tab is a fixed grid: writing L1 into an 11-column sheet fails with
// "exceeds grid limits" instead of growing. Widen the grid before the first
// write so the home-address column always exists, whatever the operator left
// behind when they built the sheet.
//
// The tab title is compared Unicode-normalized and without the single quotes a
// range sometimes carries ("'Tài khoản'" vs "Tài khoản", NFC vs NFD). A raw
// `===` here silently skipped the resize and the next PUT died with 400.
function normalizeTabTitle(value) {
  let s = String(value == null ? '' : value).normalize('NFC').trim();
  // Strip one layer of surrounding single quotes used in A1 ranges.
  if (s.length > 1 && s.startsWith("'") && s.endsWith("'")) s = s.slice(1, -1).replace(/''/g, "'");
  return s.normalize('NFC').trim();
}

async function ensureColumns({ token, spreadsheetId, tab, minColumns, fetchImpl = fetch }) {
  const meta = await sheetRequest({
    token, spreadsheetId, fetchImpl,
    pathname: '?fields=sheets(properties(sheetId,title,gridProperties(columnCount,rowCount)))',
  });
  const sheets = (meta && meta.sheets) || [];
  const want = normalizeTabTitle(tab);
  const sheet = sheets.find(s => s.properties && normalizeTabTitle(s.properties.title) === want);
  if (!sheet) return { expanded: 0, missing: true, tab: want };
  const props = sheet.properties;
  const grid = props.gridProperties || {};
  const have = Number(grid.columnCount || 0);
  if (!Number.isFinite(have) || have >= minColumns) return { expanded: 0 };
  await sheetRequest({
    token, spreadsheetId, fetchImpl,
    pathname: ':batchUpdate',
    method: 'POST',
    body: {
      requests: [{
        appendDimension: {
          sheetId: props.sheetId,
          dimension: 'COLUMNS',
          length: minColumns - have,
        },
      }],
    },
  });
  return { expanded: minColumns - have, from: have, to: minColumns };
}

function buildAddress(profile, account) {
  if (account && account.home_address) return String(account.home_address);
  if (!profile || !profile.location) return '';
  const l = profile.location;
  const parts = [];
  if (l.city) parts.push(String(l.city));
  const tail = [l.state, l.country].filter(Boolean).join(', ');
  if (tail) parts.push(tail);
  let addr = parts.join(', ');
  if (l.zip) addr = addr ? `${addr} ${l.zip}` : String(l.zip);
  return addr;
}

// Current Yelp session location from the offline cookie geo analyzer, with the
// legacy profile.location object as a best-effort fallback.
function buildCurrentLocation(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const gp = profile.geoProfile && typeof profile.geoProfile === 'object' ? profile.geoProfile : null;
  const loc = gp && gp.sessionLocation && typeof gp.sessionLocation === 'object' ? gp.sessionLocation : null;
  if (loc) {
    if (loc.unformatted) return String(loc.unformatted);
    if (loc.city || loc.state) {
      let s = [loc.city, loc.state].filter(Boolean).join(', ');
      if (loc.zip) s += ` ${loc.zip}`;
      return s;
    }
  }
  if (profile.currentLocation) return String(profile.currentLocation);
  const l = profile.location;
  if (l && typeof l === 'object') {
    const parts = [];
    if (l.city) parts.push(String(l.city));
    const tail = [l.state, l.country].filter(Boolean).join(', ');
    if (tail) parts.push(tail);
    let addr = parts.join(', ');
    if (l.zip) addr = addr ? `${addr} ${l.zip}` : String(l.zip);
    return addr;
  }
  return '';
}

// Inferred residence area from recent-location clustering (cookie geo).
function buildInferredAddress(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const gp = profile.geoProfile && typeof profile.geoProfile === 'object' ? profile.geoProfile : null;
  const inf = gp && gp.inferred && typeof gp.inferred === 'object' ? gp.inferred : null;
  if (inf) {
    const place = inf.primaryMetro || inf.primaryState || '';
    if (place) {
      const st = inf.primaryState ? String(inf.primaryState) : '';
      if (st && !new RegExp(`(,|\\b)${st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(String(place))) return `${place}, ${st}`;
      return String(place);
    }
  }
  if (profile.inferredAddress) return String(profile.inferredAddress);
  return '';
}

function normHeaderText(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .trim();
}

function findHeaderCol(header, re) {
  return (header || []).findIndex(h => re.test(normHeaderText(h)));
}

function nextFreeCol(header, start) {
  let c = Math.max(0, Number(start) || 0);
  while (c < (header || []).length && String(header[c] || '').trim() !== '') c++;
  return c;
}

// Normalize legacy class labels to the three canonical tiers.
function normalizeClass(value) {
  const v = String(value || '').trim();
  if (/^vip$/i.test(v)) return 'vip';
  if (/^normal$/i.test(v) || /thường|thuong/i.test(v)) return 'normal';
  if (/^trắng$/i.test(v) || /trang/i.test(v)) return 'Trắng';
  return v;
}

// Used accounts cool down for 5 days from their latest review, then flip back
// to Valid. The sheet cell shows the remaining time while the window is open.
const USED_COOLDOWN_MS = 5 * 24 * 60 * 60 * 1000;

function formatUsedCountdown(ms) {
  const totalMin = Math.max(0, Math.ceil(Number(ms) / 60000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function usedStatusAt(lastPostedAt, nowMs) {
  const last = Number(lastPostedAt);
  if (!Number.isFinite(last) || last <= 0) return 'Used';
  const remaining = last + USED_COOLDOWN_MS - Number(nowMs);
  if (remaining <= 0) return 'Valid';
  return `Used (còn ${formatUsedCountdown(remaining)})`;
}

// Account status shown in the sheet: Sai pass / Valid / Used (còn Xd Yh).
function statusForAccount(acc, map, nowMs = Date.now()) {
  const st = String((acc && acc.state) || '').toLowerCase();
  if (/dead|banned|closed|removed|needs_email|invalid/.test(st)) return 'Sai pass';
  const used = !!(map && Number(map.count) > 0);
  if (!used) return 'Valid';
  return usedStatusAt(map.lastPostedAt, nowMs);
}

// Resolve all semantic column positions from the header so both the legacy
// A-L sheet and the reconciled layout work without hardcoding conflicting
// letters. Missing geo columns are appended from L onward.
function resolveAccountColumns(header, includeAddress) {
  const h = Array.isArray(header) ? header : [];
  const geo = resolveGeoColumns(h, includeAddress);
  let mapCol = findHeaderCol(h, /\bda\s+review\s+map\b|review\s+map/i);
  const headerWrites = geo.headerWrites.slice();
  if (mapCol < 0 && includeAddress) {
    const start = Math.max(geo.addrCol, geo.currentCol, geo.inferredCol, 10) + 1;
    mapCol = nextFreeCol(h, start);
    headerWrites.push({ col: mapCol, value: 'Đã review map' });
  }
  const pick = (re, fallback) => {
    const i = findHeaderCol(h, re);
    return i >= 0 ? i : fallback;
  };
  const cols = {
    pass: pick(/mat\s*khau|password/i, 1),
    profile: pick(/ten\s*profile|^name$/i, 2),
    klass: pick(/phan\s*loai|class/i, 3),
    reviews: pick(/^review$/i, 4),
    photos: pick(/^(anh|photo|photos)$/i, 5),
    friends: pick(/ban\s*be|friends/i, 6),
    status: pick(/trang\s*thai|status/i, 7),
    cookie: pick(/phien|session|cookie/i, 8),
    home: geo.addrCol,
    current: geo.currentCol,
    inferred: geo.inferredCol,
    map: mapCol,
    headerWrites,
  };
  cols.lastCol = Math.max(10, cols.pass, cols.profile, cols.klass, cols.reviews, cols.photos, cols.friends,
    cols.status, cols.cookie, cols.home, cols.current, cols.inferred, cols.map);
  return cols;
}

function formatAnalysisCurrent(analysis, resolved) {
  const loc = analysis && analysis.sessionLocation;
  if (loc) {
    if (loc.unformatted) return String(loc.unformatted);
    if (loc.city || loc.state) {
      let s = [loc.city, loc.state].filter(Boolean).join(', ');
      if (loc.zip) s += ` ${loc.zip}`;
      return s;
    }
  }
  if (resolved && resolved.city) return `${resolved.city}${resolved.state ? `, ${resolved.state}` : ''}`;
  return '';
}

function formatAnalysisInferred(analysis) {
  const inf = (analysis && analysis.inferred) || {};
  const place = inf.primaryMetro || inf.primaryState || '';
  if (!place) return '';
  const st = inf.primaryState ? String(inf.primaryState) : '';
  if (st && !new RegExp(`(,|\\b)${st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(String(place))) return `${place}, ${st}`;
  return String(place);
}

// Offline backfill from cookies already stored in the account session or the
// precheck ledger: current/inferred address and, when missing, a best-effort
// home address. Never launches Chrome or sends a login request.
function backfillGeoFromStoredCookies(bridge, email, acc) {
  if (!acc) return { acc, enriched: false, filled: [] };
  const profile = (acc.profile && typeof acc.profile === 'object') ? acc.profile : {};
  const needCurrent = !buildCurrentLocation(profile);
  const needInferred = !buildInferredAddress(profile);
  const needHome = !acc.home_address;
  const needGeoProfile = !profile.geoProfile;
  if (!needCurrent && !needInferred && !needHome && !needGeoProfile) return { acc, enriched: false, filled: [] };
  const candidates = [];
  if (acc.session && Array.isArray(acc.session.cookies) && acc.session.cookies.length) candidates.push(acc.session.cookies);
  try {
    const row = bridge.db.prepare("SELECT cookie_json FROM precheck_results WHERE lower(trim(email))=lower(trim(?)) AND verdict='valid' AND cookie_json IS NOT NULL ORDER BY id DESC LIMIT 1").get(email);
    if (row && row.cookie_json) { try { candidates.push(JSON.parse(row.cookie_json)); } catch (e) { /* ignore */ } }
  } catch (e) { /* ledger optional */ }
  for (const cookies of candidates) {
    let analysis; let geo;
    try { analysis = analyzeYelpCookies(cookies); geo = geoFromCookieAnalysis(analysis); } catch (e) { continue; }
    const cur = formatAnalysisCurrent(analysis, geo && geo.ok ? geo : null);
    const inf = formatAnalysisInferred(analysis);
    if (!cur && !inf) continue;
    const filled = [];
    const merged = { ...profile };
    if (needCurrent && cur) { merged.currentLocation = cur; filled.push('currentLocation'); }
    if (needInferred && inf) { merged.inferredAddress = inf; filled.push('inferredAddress'); }
    if (!merged.currentLocation && cur) merged.currentLocation = cur;
    if (!merged.inferredAddress && inf) merged.inferredAddress = inf;
    if (needGeoProfile) {
      merged.geoProfile = {
        ...analysis,
        resolved: geo && geo.ok ? { city: geo.city, state: geo.state, metro: geo.metro, tz: geo.tz, source: geo.source, expectedTz: geo.expectedTz || geo.tz } : null,
        updatedAt: new Date().toISOString(),
      };
      filled.push('geoProfile');
    }
    let bestHome = null;
    if (needHome && geo && geo.ok && geo.source === 'cookie_location' && geo.homeCity && geo.state) {
      bestHome = `${geo.homeCity}, ${geo.state}`;
      filled.push('homeAddress');
    }
    bridge.saveProfile(email, { profile: merged, homeAddress: bestHome || undefined });
    let updated = bridge.getAccount(email) || acc;
    if (!updated.city && geo && geo.ok) {
      const patch = { email };
      patch.city = geo.city;
      if (geo.state) patch.state = geo.state;
      if (geo.metro) patch.metro = geo.metro;
      if (!updated.tz) { patch.tz = geo.tz; patch.locale = geo.locale || 'en-US'; }
      updated = bridge.upsertAccount(patch);
    }
    return { acc: updated, enriched: filled.length > 0, filled };
  }
  return { acc, enriched: false, filled: [] };
}

// Resolve the three geo columns (Home address, Current location, Inferred
// address). Existing titled columns are reused; missing ones are placed in the
// next free cells from L onward without overwriting any other title.
function resolveGeoColumns(header, includeAddress) {
  if (!includeAddress) {
    return { addrCol: -1, currentCol: -1, inferredCol: -1, headerWrites: [] };
  }
  const h = Array.isArray(header) ? header : [];
  const headerWrites = [];
  let addrCol = findHeaderCol(h, /home\s*address|dia\s*chi/i);
  if (addrCol < 0) {
    addrCol = nextFreeCol(h, 11);
    headerWrites.push({ col: addrCol, value: 'Home address' });
  }
  let currentCol = findHeaderCol(h, /current\s*location/i);
  if (currentCol < 0) {
    currentCol = nextFreeCol(h, addrCol + 1);
    headerWrites.push({ col: currentCol, value: 'Current location' });
  }
  let inferredCol = findHeaderCol(h, /inferred\s*address/i);
  if (inferredCol < 0) {
    inferredCol = nextFreeCol(h, currentCol + 1);
    headerWrites.push({ col: inferredCol, value: 'Inferred address' });
  }
  return { addrCol, currentCol, inferredCol, headerWrites };
}

// Internal tier derived from the captured Yelp profile counters.
function classifyAccount(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const rv = Number(profile.reviews);
  const fr = Number(profile.friends);
  const hasRv = profile.reviews !== null && profile.reviews !== undefined && profile.reviews !== '' && Number.isFinite(rv);
  const hasFr = profile.friends !== null && profile.friends !== undefined && profile.friends !== '' && Number.isFinite(fr);
  if (!hasRv && !hasFr) return '';
  const reviews = hasRv ? rv : 0;
  const friends = hasFr ? fr : 0;
  if (reviews >= 4 || friends >= 50) return 'vip';
  if (reviews >= 1 || friends >= 1) return 'normal';
  return 'Trắng';
}

// Target-map history for an account: I = number of reviewed map targets,
// J = comma-separated business names (blank when nothing has been mapped).
function reviewMapOf(bridge, email) {
  try {
    const rows = bridge.db.prepare(`
      SELECT rh.target AS target, rh.posted_at AS posted_at, t.name AS name
      FROM review_history rh
      LEFT JOIN targets t ON t.alias = rh.target
      WHERE rh.account = ?
      ORDER BY rh.posted_at ASC
    `).all(String(email));
    const names = [];
    const seen = new Set();
    let lastPostedAt = 0;
    for (const row of rows) {
      const label = String((row && (row.name || row.target)) || '').trim();
      if (label && !seen.has(label)) { seen.add(label); names.push(label); }
      const at = Number(row && row.posted_at);
      if (Number.isFinite(at) && at > lastPostedAt) lastPostedAt = at;
    }
    return { count: rows.length, names: names.join(', '), lastPostedAt };
  } catch (e) {
    return { count: 0, names: '', lastPostedAt: 0 };
  }
}

function cookieStringOf(session) {
  const cookies = session && Array.isArray(session.cookies) ? session.cookies : [];
  return cookies
    .filter(c => c && c.name && c.value !== undefined && c.value !== null && c.value !== '')
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

// Read the session cookie string (column I) for one account from the Sheet.
// Used only as fallback when the DB has no live session. Never logs the cookie.
/**
 * @param {{ cfg?: any, email?: string, fetchImpl?: typeof fetch, tokenProvider?: Function|null }} [opts]
 */
async function readAccountCookie({ cfg, email, fetchImpl = fetch, tokenProvider = null } = {}) {
  const mail = String(email || '').trim().toLowerCase();
  if (!mail) return null;
  const conf = loadSheetConfig(cfg);
  if (!conf.spreadsheetId) throw new Error('sheet spreadsheetId is not configured (agent/data/sheet.json or SPREADSHEET_ID)');
  let token;
  if (typeof tokenProvider === 'function') {
    token = await tokenProvider(conf);
  } else {
    if (!conf.credentialsFile || !fs.existsSync(conf.credentialsFile)) {
      throw new Error(`sheet credentials file not found: ${conf.credentialsFile || '(unset)'}`);
    }
    token = await getAccessToken(conf, fetchImpl);
  }
  const tab = String(conf.tab || DEFAULT_TAB);
  const q = `'${tab.replace(/'/g, "''")}'`;
  const res = await sheetRequest({
    token, spreadsheetId: conf.spreadsheetId,
    pathname: `/values/${encodeURIComponent(`${q}!A1:I`)}`, fetchImpl,
  });
  const rows = (res && res.values) || [];
  for (const r of rows) {
    if (String((r && r[0]) || '').trim().toLowerCase() === mail) {
      return String((r && r[8]) || '').trim() || null;
    }
  }
  return null;
}

// Per-account sheet values shared by syncAccounts and syncAccountsBatch so the
// two write paths can never drift in class/status/counter/geo semantics.
function accountSheetValues({ acc, bridge, cols, includeAddress, nowMs = Date.now() }) {
  const profile = acc.profile || null;
  const name = profile && profile.name ? String(profile.name).trim() : '';
  const profileUrl = profile && profile.profileUrl ? String(profile.profileUrl).trim() : '';
  const reviews = profile && Number.isFinite(Number(profile.reviews)) ? Number(profile.reviews) : null;
  const photos = profile && Number.isFinite(Number(profile.photos)) ? Number(profile.photos) : null;
  const friends = profile && Number.isFinite(Number(profile.friends)) ? Number(profile.friends) : null;
  const klass = normalizeClass(classifyAccount(profile) || (acc.class ? String(acc.class) : ''));
  const map = reviewMapOf(bridge, acc.email);
  const status = statusForAccount(acc, map, nowMs);
  const pass = acc.pass ? String(acc.pass) : '';
  const cookie = cookieStringOf(acc.session);
  const addr = includeAddress ? buildAddress(profile, acc) : '';
  const currentLoc = includeAddress ? buildCurrentLocation(profile) : '';
  const inferredAddr = includeAddress ? buildInferredAddress(profile) : '';
  return { name, profileUrl, reviews, photos, friends, klass, map, status, pass, cookie, addr, currentLoc, inferredAddr };
}

// One append row laid out by the resolved semantic columns.
function accountAppendRow({ email, cols, addrCol, currentCol, inferredCol, v }) {
  const row = [];
  row[0] = email;
  row[cols.pass] = v.pass;
  row[cols.profile] = v.profileUrl || v.name;
  row[cols.klass] = v.klass;
  row[cols.reviews] = v.reviews == null ? '' : v.reviews;
  row[cols.photos] = v.photos == null ? '' : v.photos;
  row[cols.friends] = v.friends == null ? '' : v.friends;
  row[cols.status] = v.status;
  row[cols.cookie] = v.cookie;
  row[cols.map] = v.map.names;
  if (addrCol >= 0) row[addrCol] = v.addr;
  if (currentCol >= 0) row[currentCol] = v.currentLoc;
  if (inferredCol >= 0) row[inferredCol] = v.inferredAddr;
  return row;
}

// Sync the given emails (or every account with a profile) into the sheet.
// Returns { updated, skipped, appended, addressColumn, missing }.
/**
 * @param {any} [opts]
 */
async function syncAccounts({ cfg, bridge, emails = null, append = false, onlyValid = false, includeAddress = true, forceAll = false, log = null, fetchImpl = fetch, tokenProvider = null } = {}) {
  const conf = loadSheetConfig(cfg);
  if (!conf.spreadsheetId) throw new Error('sheet spreadsheetId is not configured (agent/data/sheet.json or SPREADSHEET_ID)');
  if (!tokenProvider && (!conf.credentialsFile || !fs.existsSync(conf.credentialsFile))) {
    throw new Error(`sheet credentials file not found: ${conf.credentialsFile || '(unset)'}`);
  }
  const token = tokenProvider ? await tokenProvider(conf) : await getAccessToken(conf, fetchImpl);
  const tab = String(conf.tab || DEFAULT_TAB);
  const q = `'${tab.replace(/'/g, "''")}'`;

  const headerRes = await sheetRequest({ token, spreadsheetId: conf.spreadsheetId, pathname: `/values/${encodeURIComponent(`${q}!A1:Z1`)}`, fetchImpl });
  const header = (headerRes.values && headerRes.values[0]) || [];

  // Resolve semantic columns from the header; missing geo columns are placed
  // in the first free cells from L onward without overwriting any other title.
  const cols = resolveAccountColumns(header, includeAddress);
  const addrCol = cols.home;
  const currentCol = cols.current;
  const inferredCol = cols.inferred;
  const headerWrites = cols.headerWrites;
  const addrLetter = addrCol >= 0 ? columnLetter(addrCol) : null;
  const currentLetter = currentCol >= 0 ? columnLetter(currentCol) : null;
  const inferredLetter = inferredCol >= 0 ? columnLetter(inferredCol) : null;
  const lastCol = cols.lastCol;
  const letter = c => (c >= 0 ? columnLetter(c) : null);

  // Widen the tab before writing: a fixed 11-column grid rejects new columns outright.
  let grid = { expanded: 0 };
  try {
    grid = await ensureColumns({
      token, spreadsheetId: conf.spreadsheetId, tab, minColumns: lastCol + 1, fetchImpl,
    });
  } catch (e) {
    if (log) log.warn('sheet_grid_expand_failed', { err: String(e && e.message || e).slice(0, 160) });
  }
  // A tab we cannot find is a configuration error, not something to paper over:
  // without the widen every write below returns 400 "exceeds grid limits".
  if (grid && grid.missing) {
    throw new Error(`sheet tab not found: ${JSON.stringify(tab)} (normalized ${JSON.stringify(normalizeTabTitle(tab))})`);
  }

  const readEndCol = columnLetter(lastCol);
  const rowsRes = await sheetRequest({ token, spreadsheetId: conf.spreadsheetId, pathname: `/values/${encodeURIComponent(`${q}!A2:${readEndCol}`)}`, fetchImpl });
  const rows = rowsRes.values || [];
  const rowOf = new Map();
  rows.forEach((r, i) => {
    const email = String((r && r[0]) || '').trim().toLowerCase();
    if (email) rowOf.set(email, i + 2);
  });
  const sheetRowAt = rowIndex => rows[rowIndex - 2] || [];
  const sameCell = (a, b) => {
    const sa = a === null || a === undefined ? '' : String(a);
    const sb = b === null || b === undefined ? '' : String(b);
    return sa === sb;
  };

  const wanted = emails && emails.length
    ? [...new Set(emails.map(e => String(e).trim()).filter(Boolean))]
    : (bridge.db.prepare('SELECT email FROM accounts ORDER BY email').all().map(r => r.email));

  const data = [];
  const appendRows = [];
  const missing = [];
  const synced = [];
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;

  for (const email of wanted) {
    const key = email.toLowerCase();
    const acc = bridge.getAccount(email);
    if (!acc) { skipped++; missing.push(email); continue; }
    const v = accountSheetValues({ acc, bridge, cols, includeAddress });

    const rowIndex = rowOf.get(key);
    if (!rowIndex) {
      // `onlyValid` is used by the job/enrich path: a row is only added for an
      // account whose password has already been proven (state=valid). A dead
      // account must never be appended to the operator's inventory.
      if (!append || (onlyValid && !/^valid$/i.test(String(acc.state || '')))) {
        skipped++; missing.push(email); continue;
      }
      appendRows.push(accountAppendRow({ email, cols, addrCol, currentCol, inferredCol, v }));
      updated++;
      synced.push(email);
      continue;
    }

    const existingRow = sheetRowAt(rowIndex);
    const put = (colIdx, value) => {
      if (colIdx < 0) return;
      if (value === '' || value === null || value === undefined) return;
      // A parsed 0 is real data (a brand-new account, or a removed review) and
      // must be written once the profile has been synced at least once. Only an
      // unknown value (null) is skipped. Name/address are always safe.
      if (typeof value === 'number' && !(value > 0) && !acc.profile_synced_at) return;
      // Diff-only by default: leave unchanged cells alone (quota + audit safe).
      // A full rewrite happens only with an explicit forceAll from the caller.
      if (!forceAll && sameCell(existingRow[colIdx], value)) return;
      data.push({ range: `${q}!${letter(colIdx)}${rowIndex}`, values: [[value]] });
    };
    const before = data.length;
    put(cols.pass, v.pass);
    put(cols.profile, v.profileUrl);
    put(cols.klass, v.klass);
    put(cols.reviews, v.reviews);
    put(cols.photos, v.photos);
    put(cols.friends, v.friends);
    put(cols.status, v.status);
    put(cols.cookie, v.cookie);
    put(cols.map, v.map.names);
    put(addrCol, v.addr);
    put(currentCol, v.currentLoc);
    put(inferredCol, v.inferredAddr);
    // Only a row that actually produced at least one cell counts as synced.
    if (data.length > before) {
      updated++;
      synced.push(email);
    } else {
      unchanged++;
    }
  }

  for (const hw of headerWrites) {
    const hLetter = columnLetter(hw.col);
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!${hLetter}1`)}?valueInputOption=RAW`,
      method: 'PUT', body: { values: [[hw.value]] }, fetchImpl,
    });
  }
  if (data.length) {
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: '/values:batchUpdate',
      method: 'POST',
      body: { valueInputOption: 'RAW', data },
      fetchImpl,
    });
  }
  // Batch the append into one request per chunk: per-row requests blow the Sheets
  // "Write requests per minute" quota on large batches (HTTP 429).
  for (let i = 0; i < appendRows.length; i += 100) {
    const chunk = appendRows.slice(i, i + 100);
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      method: 'POST', body: { values: chunk }, fetchImpl,
    });
  }
  // Mirror the batch path: only mark after every write succeeded, so a failed
  // sync is retried by the next validate/enrich run without opening Chrome.
  if (synced.length) markSheetSynced(bridge, synced, now());
  if (log) log.info('sheet_sync', { updated, unchanged, skipped, appended: appendRows.length, forceAll: !!forceAll, changedCells: data.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, at: new Date(now()).toISOString() });
  return { updated, unchanged, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, missing, synced, changedCells: data.length, forceAll: !!forceAll };
}

function markSheetSynced(bridge, emails, at = now()) {
  const done = new Set();
  for (const email of (emails || [])) {
    if (!email || done.has(email)) continue;
    done.add(email);
    try {
      const acc = bridge.getAccount(email);
      if (!acc) continue;
      const prof = (acc.profile && typeof acc.profile === 'object') ? { ...acc.profile } : {};
      prof.sheetSyncedAt = at;
      bridge.upsertAccount({ email, profileJson: prof });
    } catch (e) { /* marker is best effort; a missing one only causes a resync */ }
  }
}

function isRetryableSheetNetworkError(e) {
  if (!e) return false;
  const name = String(e.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const msg = String(e.message || e);
  return /timeout|timed out|network|fetch failed|socket hang up|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(msg);
}

// Retry wrapper around the Google API fetch for batch sync: 429/5xx/network
// timeout get at most 3 attempts with short backoff. Tests inject sleepImpl or
// AGENT_SHEET_RETRY_MS=0,0 to skip real sleeps.
function makeRetryingFetch(fetchImpl, opts = {}) {
  const envDelays = process.env.AGENT_SHEET_RETRY_MS != null && process.env.AGENT_SHEET_RETRY_MS !== ''
    ? process.env.AGENT_SHEET_RETRY_MS.split(',').map(Number).filter(n => Number.isFinite(n) && n >= 0)
    : null;
  const delays = Array.isArray(opts.retryDelaysMs) ? opts.retryDelaysMs
    : (envDelays !== null ? envDelays : [300, 900]);
  const sleepFn = typeof opts.sleepImpl === 'function' ? opts.sleepImpl : sleep;
  return async (url, init) => {
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const res = await fetchImpl(url, init);
        const status = Number(res && res.status) || 0;
        const retryable = res && res.ok === false && (status === 429 || (status >= 500 && status <= 599));
        if (!retryable || attempt === delays.length) return res;
        await sleepFn(delays[attempt]);
      } catch (e) {
        lastErr = e;
        if (!isRetryableSheetNetworkError(e) || attempt === delays.length) throw e;
        await sleepFn(delays[attempt]);
      }
    }
    throw lastErr || new Error('sheet request failed');
  };
}

// Batch variant used by `validate`: one whole-tab read, one batchUpdate (existing
// rows + optional header cell) and one append (new rows). Keeps B=password,
// K=cookie string and the raw home address column identical to syncAccounts.
/**
 * @param {any} [opts]
 */
async function syncAccountsBatch({ cfg, bridge, emails = [], append = true, includeAddress = true, forceAll = false, log = null, fetchImpl = fetch, tokenProvider = null, sleepImpl = null, retryDelaysMs = null } = {}) {
  const conf = loadSheetConfig(cfg);
  if (!conf.spreadsheetId) throw new Error('sheet spreadsheetId is not configured (agent/data/sheet.json or SPREADSHEET_ID)');
  if (!tokenProvider && (!conf.credentialsFile || !fs.existsSync(conf.credentialsFile))) {
    throw new Error(`sheet credentials file not found: ${conf.credentialsFile || '(unset)'}`);
  }
  const retryFetch = makeRetryingFetch(fetchImpl, {
    ...(sleepImpl ? { sleepImpl } : {}),
    ...(Array.isArray(retryDelaysMs) ? { retryDelaysMs } : {}),
  });
  const token = tokenProvider ? await tokenProvider(conf) : await getAccessToken(conf, retryFetch);
  const tab = String(conf.tab || DEFAULT_TAB);
  const q = `'${tab.replace(/'/g, "''")}'`;
  const wanted = [...new Set((emails || []).map(e => String(e).trim()).filter(Boolean))];
  if (!wanted.length) return { updated: 0, skipped: 0, appended: 0, addressColumn: null, columnsAdded: 0, missing: [], synced: [], requests: 0 };

  const allRes = await sheetRequest({ token, spreadsheetId: conf.spreadsheetId, pathname: `/values/${encodeURIComponent(q)}`, fetchImpl: retryFetch });
  const values = allRes.values || [];
  const header = (values[0] || []).slice();
  const bodyRows = values.slice(1);

  const cols = resolveAccountColumns(header, includeAddress);
  const addrCol = cols.home;
  const currentCol = cols.current;
  const inferredCol = cols.inferred;
  const headerWrites = cols.headerWrites;
  const addrLetter = addrCol >= 0 ? columnLetter(addrCol) : null;
  const currentLetter = currentCol >= 0 ? columnLetter(currentCol) : null;
  const inferredLetter = inferredCol >= 0 ? columnLetter(inferredCol) : null;
  const lastCol = cols.lastCol;
  const letter = c => (c >= 0 ? columnLetter(c) : null);
  let grid = { expanded: 0 };
  try {
    grid = await ensureColumns({ token, spreadsheetId: conf.spreadsheetId, tab, minColumns: lastCol + 1, fetchImpl: retryFetch });
  } catch (e) {
    if (log) log.warn('sheet_grid_expand_failed', { err: String(e && e.message || e).slice(0, 160) });
  }
  if (grid && grid.missing) {
    throw new Error(`sheet tab not found: ${JSON.stringify(tab)} (normalized ${JSON.stringify(normalizeTabTitle(tab))})`);
  }

  const rowOf = new Map();
  bodyRows.forEach((r, i) => {
    const email = String((r && r[0]) || '').trim().toLowerCase();
    if (email) rowOf.set(email, i + 2);
  });

  const data = [];
  const appendRows = [];
  const missing = [];
  const synced = [];
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let requests = 2; // whole-tab read + grid metadata read
  const sameCell = (a, b) => {
    const sa = a === null || a === undefined ? '' : String(a);
    const sb = b === null || b === undefined ? '' : String(b);
    return sa === sb;
  };
  for (const hw of headerWrites) {
    data.push({ range: `${q}!${columnLetter(hw.col)}1`, values: [[hw.value]] });
  }
  for (const email of wanted) {
    const key = email.toLowerCase();
    const acc = bridge.getAccount(email);
    if (!acc) { skipped++; missing.push(email); continue; }
    const v = accountSheetValues({ acc, bridge, cols, includeAddress });
    const rowIndex = rowOf.get(key);
    if (!rowIndex) {
      if (!append) { skipped++; missing.push(email); continue; }
      appendRows.push(accountAppendRow({ email, cols, addrCol, currentCol, inferredCol, v }));
      updated++;
      synced.push(email);
      continue;
    }
    const before = data.length;
    const existingRow = bodyRows[rowIndex - 2] || [];
    const put = (colIdx, value) => {
      if (colIdx < 0) return;
      if (value === '' || value === null || value === undefined) return;
      if (typeof value === 'number' && !(value > 0) && !acc.profile_synced_at) return;
      if (!forceAll && sameCell(existingRow[colIdx], value)) return;
      data.push({ range: `${q}!${letter(colIdx)}${rowIndex}`, values: [[value]] });
    };
    put(cols.pass, v.pass);
    put(cols.profile, v.profileUrl);
    put(cols.klass, v.klass);
    put(cols.reviews, v.reviews);
    put(cols.photos, v.photos);
    put(cols.friends, v.friends);
    put(cols.status, v.status);
    put(cols.cookie, v.cookie);
    put(cols.map, v.map.names);
    put(addrCol, v.addr);
    put(currentCol, v.currentLoc);
    put(inferredCol, v.inferredAddr);
    if (data.length > before) { updated++; synced.push(email); } else { unchanged++; }
  }
  if (data.length) {
    requests++;
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: '/values:batchUpdate',
      method: 'POST',
      body: { valueInputOption: 'RAW', data },
      fetchImpl: retryFetch,
    });
  }
  if (appendRows.length) {
    requests++;
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      method: 'POST',
      body: { values: appendRows },
      fetchImpl: retryFetch,
    });
  }
  // Only mark after every write call succeeded; a failed batch keeps the
  // accounts unmarked so --skip-validated resyncs them next run without Chrome.
  if (synced.length) markSheetSynced(bridge, synced, now());
  if (log) log.info('sheet_sync_batch', { updated, unchanged, skipped, appended: appendRows.length, forceAll: !!forceAll, changedCells: data.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, at: new Date(now()).toISOString() });
  return { updated, unchanged, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, missing, synced, requests, changedCells: data.length, forceAll: !!forceAll };
}

// Create the review tab on first use. The account tab is operator-owned and
// must never be reshaped; review history gets its own tab so adding these
// columns cannot disturb the A-L account layout.
async function ensureNamedTab({ token, spreadsheetId, tab, headers, fetchImpl = fetch }) {
  const meta = await sheetRequest({
    token, spreadsheetId, fetchImpl,
    pathname: '?fields=sheets(properties(sheetId,title,gridProperties(columnCount,rowCount)))',
  });
  const sheets = (meta && meta.sheets) || [];
  const want = normalizeTabTitle(tab);
  let created = false;
  if (!sheets.find(s => s.properties && normalizeTabTitle(s.properties.title) === want)) {
    await sheetRequest({
      token, spreadsheetId, fetchImpl,
      pathname: ':batchUpdate',
      method: 'POST',
      body: {
        requests: [{
          addSheet: {
            properties: {
              title: tab,
              gridProperties: { columnCount: Math.max(headers.length, 9), rowCount: 5000 },
            },
          },
        }],
      },
    });
    created = true;
  }
  let expanded = 0;
  try {
    const grid = await ensureColumns({ token, spreadsheetId, tab, minColumns: headers.length, fetchImpl });
    expanded = Number(grid && grid.expanded || 0);
  } catch (e) { /* header write below still fails loud if the tab is unusable */ }
  const q = `'${String(tab).replace(/'/g, "''")}'`;
  const last = columnLetter(headers.length - 1);
  const head = await sheetRequest({
    token, spreadsheetId, fetchImpl,
    pathname: `/values/${encodeURIComponent(`${q}!A1:${last}1`)}`,
  });
  const existing = (head.values && head.values[0]) || [];
  if (!existing.some(v => String(v == null ? '' : v).trim())) {
    await sheetRequest({
      token, spreadsheetId, fetchImpl,
      pathname: `/values/${encodeURIComponent(`${q}!A1`)}?valueInputOption=RAW`,
      method: 'PUT',
      body: { values: [headers] },
    });
  }
  return { created, expanded, tab: want };
}

// One row per review (key = encid). Existing rows are updated in place so the
// tab stays a status board, not an ever-growing append-only log. `rows` may
// carry a fresh bucket/checkedAt from an observer pass; otherwise the permanent
// review_history row supplies the latest state.
/**
 * @param {any} [opts]
 */
async function syncReviewRows({ cfg, bridge, encids = [], rows = null, log = null, fetchImpl = fetch, tokenProvider = null } = {}) {
  const conf = loadSheetConfig(cfg);
  if (!conf.spreadsheetId) throw new Error('sheet spreadsheetId is not configured (agent/data/sheet.json or SPREADSHEET_ID)');
  if (!tokenProvider && (!conf.credentialsFile || !fs.existsSync(conf.credentialsFile))) {
    throw new Error(`sheet credentials file not found: ${conf.credentialsFile || '(unset)'}`);
  }
  const wanted = new Map();
  for (const encid of (encids || [])) {
    const e = String(encid || '').trim();
    if (e) wanted.set(e, {});
  }
  for (const row of (rows || [])) {
    const e = String(row && row.encid || '').trim();
    if (e) wanted.set(e, { bucket: row.bucket || null, checkedAt: row.checkedAt || null });
  }
  if (!wanted.size) return { updated: 0, appended: 0, skipped: 0, tab: conf.reviewTab };

  const retryFetch = makeRetryingFetch(fetchImpl);
  const token = tokenProvider ? await tokenProvider(conf) : await getAccessToken(conf, retryFetch);
  const tab = String(conf.reviewTab || DEFAULT_REVIEW_TAB);
  const q = `'${tab.replace(/'/g, "''")}'`;
  await ensureNamedTab({ token, spreadsheetId: conf.spreadsheetId, tab, headers: REVIEW_HEADERS, fetchImpl: retryFetch });

  const last = columnLetter(REVIEW_HEADERS.length - 1);
  const rowsRes = await sheetRequest({
    token, spreadsheetId: conf.spreadsheetId, fetchImpl: retryFetch,
    pathname: `/values/${encodeURIComponent(`${q}!A2:${last}`)}`,
  });
  const existing = new Map();
  for (const [i, row] of (rowsRes.values || []).entries()) {
    const encid = String((row && row[3]) || '').trim();
    if (encid) existing.set(encid, { rowIndex: i + 2, values: row || [] });
  }

  const data = [];
  const appendRows = [];
  let updated = 0;
  let skipped = 0;
  for (const encid of wanted.keys()) {
    const h = bridge.db.prepare('SELECT * FROM review_history WHERE encid=? ORDER BY posted_at DESC LIMIT 1').get(encid);
    if (!h) { skipped++; continue; }
    const extra = wanted.get(encid) || {};
    const prior = existing.get(encid);
    const priorValues = prior ? prior.values : [];
    // A DONE sync must not erase a later observer result: preserve checked_at
    // when this call has no fresh cohort timestamp, and fall back to the prior
    // bucket if history does not carry one.
    const bucket = String(extra.bucket || h.latest_bucket || priorValues[6] || '');
    const status = bucket && bucket !== 'recommended' ? bucket : (h.verdict || priorValues[4] || 'created');
    const postedAt = Number(h.posted_at) ? new Date(Number(h.posted_at)).toISOString() : (priorValues[5] || '');
    const checkedAt = Number(extra.checkedAt)
      ? new Date(Number(extra.checkedAt)).toISOString()
      : (priorValues[7] || '');
    const row = [
      h.target, h.account, h.rating == null ? '' : h.rating, encid, status,
      postedAt, bucket, checkedAt, reviewLink(h.target, encid),
    ];
    if (prior) data.push({ range: `${q}!A${prior.rowIndex}:${last}${prior.rowIndex}`, values: [row] });
    else appendRows.push(row);
    updated++;
  }

  if (data.length) {
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: '/values:batchUpdate',
      method: 'POST',
      body: { valueInputOption: 'RAW', data },
      fetchImpl: retryFetch,
    });
  }
  if (appendRows.length) {
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      method: 'POST',
      body: { values: appendRows },
      fetchImpl: retryFetch,
    });
  }
  if (log) log.info('review_sheet_sync', { updated, appended: appendRows.length, skipped, tab, at: new Date(now()).toISOString() });
  return { updated, appended: appendRows.length, skipped, tab };
}

const ACCOUNT_HEADERS = [
  'Tài khoản', 'Mật khẩu', 'Tên profile', 'Phân loại', 'Review', 'Ảnh', 'Bạn bè',
  'Trạng thái', 'Phiên', 'Home address', 'Current location', 'Inferred address', 'Đã review map',
];

function classRank(k) {
  const v = normalizeClass(k);
  if (v === 'vip') return 0;
  if (v === 'normal') return 1;
  if (v === 'Trắng') return 2;
  return 3;
}

function blankCounts(rows, layout) {
  const out = {};
  for (const [label, idx] of layout) {
    out[label] = rows.filter(r => {
      const v = r && r[idx];
      return v === null || v === undefined || String(v).trim() === '';
    }).length;
  }
  return out;
}

// One-shot reconciliation for the operator's account tab:
//  - offline geo backfill from stored session/precheck cookies (no Chrome/login)
//  - drop the legacy "Đã đăng" column
//  - move "Đã review map" to the far right after Inferred address
//  - normalize Phân loại (vip / normal / Trắng) and Trạng thái (Sai pass / Valid / Used)
//  - sort rows vip -> normal -> Trắng (stable within a tier)
/** @param {any} [opts] */
async function reconcileAccountSheet({ cfg, bridge, enrich = true, dryRun = false, log = null, fetchImpl = fetch, tokenProvider = null, retryDelaysMs = null } = {}) {
  const conf = loadSheetConfig(cfg);
  if (!conf.spreadsheetId) throw new Error('sheet spreadsheetId is not configured (agent/data/sheet.json or SPREADSHEET_ID)');
  if (!tokenProvider && (!conf.credentialsFile || !fs.existsSync(conf.credentialsFile))) {
    throw new Error(`sheet credentials file not found: ${conf.credentialsFile || '(unset)'}`);
  }
  const retryFetch = makeRetryingFetch(fetchImpl, Array.isArray(retryDelaysMs) ? { retryDelaysMs } : {});
  const token = tokenProvider ? await tokenProvider(conf) : await getAccessToken(conf, retryFetch);
  const tab = String(conf.tab || DEFAULT_TAB);
  const q = `'${tab.replace(/'/g, "''")}'`;
  const allRes = await sheetRequest({ token, spreadsheetId: conf.spreadsheetId, pathname: `/values/${encodeURIComponent(q)}`, fetchImpl: retryFetch });
  const values = allRes.values || [];
  const oldHeader = values[0] || [];
  const oldRows = values.slice(1).filter(r => String((r && r[0]) || '').trim());
  const cols = resolveAccountColumns(oldHeader, true);
  const postedIdx = findHeaderCol(oldHeader, /\bda\s+dang\b|posted/i);
  const hasOldLayout = oldHeader.some(h => /\bda\s+dang\b|posted/i.test(normHeaderText(h)));

  const beforeLayout = [
    ['Tên profile', cols.profile], ['Phân loại', cols.klass], ['Review', cols.reviews], ['Ảnh', cols.photos],
    ['Bạn bè', cols.friends], ['Trạng thái', cols.status], ['Phiên', cols.cookie],
    ['Home address', cols.home], ['Current location', cols.current], ['Inferred address', cols.inferred],
    ['Đã review map', cols.map],
  ];
  const missingBefore = blankCounts(oldRows, beforeLayout);

  const legacyRows = [];
  const records = [];
  const nowMs = now();
  let enrichedGeo = 0;
  for (let i = 0; i < oldRows.length; i++) {
    const r = oldRows[i] || [];
    const email = String(r[0] || '').trim();
    if (!email) continue;
    const oldPass = r[cols.pass] == null ? '' : String(r[cols.pass]);
    const oldName = r[cols.profile] == null ? '' : String(r[cols.profile]);
    const oldClass = r[cols.klass] == null ? '' : String(r[cols.klass]);
    const oldReviews = r[cols.reviews] == null ? '' : r[cols.reviews];
    const oldPhotos = r[cols.photos] == null ? '' : r[cols.photos];
    const oldFriends = r[cols.friends] == null ? '' : r[cols.friends];
    const oldStatus = r[cols.status] == null ? '' : String(r[cols.status]);
    const oldPosted = postedIdx >= 0 && r[postedIdx] != null ? String(r[postedIdx]) : '';
    const oldCookie = r[cols.cookie] == null ? '' : String(r[cols.cookie]);
    const oldHome = r[cols.home] == null ? '' : String(r[cols.home]);
    const oldCurrent = r[cols.current] == null ? '' : String(r[cols.current]);
    const oldInferred = r[cols.inferred] == null ? '' : String(r[cols.inferred]);
    const oldMap = r[cols.map] == null ? '' : String(r[cols.map]);

    let acc = bridge.getAccount(email);
    let out;
    if (acc) {
      if (enrich && !dryRun) {
        const bf = backfillGeoFromStoredCookies(bridge, email, acc);
        acc = bf.acc || bridge.getAccount(email) || acc;
        if (bf.enriched) enrichedGeo++;
      }
      const profile = acc.profile || null;
      const name = profile && profile.name ? String(profile.name).trim() : '';
      const profileUrl = profile && profile.profileUrl ? String(profile.profileUrl).trim() : '';
      const dbReviews = profile && profile.reviews !== null && profile.reviews !== undefined && profile.reviews !== '' && Number.isFinite(Number(profile.reviews)) ? Number(profile.reviews) : null;
      const dbPhotos = profile && profile.photos !== null && profile.photos !== undefined && profile.photos !== '' && Number.isFinite(Number(profile.photos)) ? Number(profile.photos) : null;
      const dbFriends = profile && profile.friends !== null && profile.friends !== undefined && profile.friends !== '' && Number.isFinite(Number(profile.friends)) ? Number(profile.friends) : null;
      const reviews = dbReviews == null ? oldReviews : dbReviews;
      const photos = dbPhotos == null ? oldPhotos : dbPhotos;
      const friends = dbFriends == null ? oldFriends : dbFriends;
      const klass = normalizeClass(classifyAccount(profile) || (acc.class ? String(acc.class) : '') || oldClass);
      const map = reviewMapOf(bridge, email);
      const pass = acc.pass ? String(acc.pass) : oldPass;
      const cookie = cookieStringOf(acc.session) || oldCookie;
      const home = buildAddress(profile, acc) || oldHome || '';
      let current = buildCurrentLocation(profile) || oldCurrent || '';
      let inferred = buildInferredAddress(profile) || oldInferred || '';
      if (!current && home) current = home;
      if (!inferred && (home || current)) inferred = home || current;
      const mapNames = map.names || oldMap || '';
      const st = String(acc.state || '').toLowerCase();
      // "Đã review map" (legacy or current) is evidence the account was used
      // for a review even after legacy "Đã đăng" counts are dropped.
      const used = Number(map.count) > 0 || Number(oldPosted) > 0 || !!String(mapNames).trim() || /đã\s*đánh\s*giá|used/i.test(oldStatus);
      const usedStatus = Number(map.count) > 0 ? usedStatusAt(map.lastPostedAt, nowMs) : 'Used';
      const status = /dead|banned|closed|removed|needs_email|invalid/.test(st) ? 'Sai pass' : (used ? usedStatus : 'Valid');
      out = [email, pass, profileUrl || name || oldName, klass, reviews, photos, friends, status, cookie, home, current, inferred, mapNames];
    } else {
      legacyRows.push(email);
      const klass = normalizeClass(oldClass);
      const used = Number(oldPosted) > 0 || /đã\s*đánh\s*giá|used/i.test(oldStatus);
      let ledgerVerdict = '';
      try {
        const lr = bridge.db.prepare("SELECT verdict FROM precheck_results WHERE lower(trim(email))=lower(trim(?)) ORDER BY id DESC LIMIT 1").get(email);
        ledgerVerdict = lr && lr.verdict ? String(lr.verdict).toLowerCase() : '';
      } catch (e) { /* ledger optional */ }
      const status = (
        ledgerVerdict === 'invalid' || ledgerVerdict === 'closed' || ledgerVerdict === 'link'
        || /sai\s*pass|fail|dead|invalid|banned|closed/i.test(oldStatus)
      ) ? 'Sai pass' : (used ? 'Used' : 'Valid');
      out = [email, oldPass, oldName, klass, oldReviews, oldPhotos, oldFriends, status, oldCookie, oldHome, oldCurrent, oldInferred, oldMap];
    }
    records.push({ row: out, idx: i, rank: classRank(out[3]) });
  }

  const sorted = records
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map(x => x.row.slice(0, ACCOUNT_HEADERS.length));

  const afterLayout = ACCOUNT_HEADERS.map((h, i) => [h, i]);
  const missingAfter = blankCounts(sorted, afterLayout);
  const countsBy = idx => sorted.reduce((m, r) => { const k = String(r[idx] || ''); m[k] = (m[k] || 0) + 1; return m; }, {});
  const summary = {
    rows: sorted.length,
    legacyRows: legacyRows.length,
    enrichedGeo,
    removedColumns: hasOldLayout ? ['Đã đăng'] : [],
    movedColumns: ['Đã review map -> M'],
    sortedBy: 'vip > normal > Trắng',
    classCounts: countsBy(3),
    statusCounts: countsBy(7),
    missingBefore,
    missingAfter,
    dryRun,
  };
  if (!dryRun) {
    const grid = await ensureColumns({ token, spreadsheetId: conf.spreadsheetId, tab, minColumns: ACCOUNT_HEADERS.length, fetchImpl: retryFetch });
    if (grid && grid.missing) throw new Error(`sheet tab not found: ${JSON.stringify(tab)}`);
    const lastRow = sorted.length + 1;
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!A1:M${lastRow}`)}?valueInputOption=RAW`,
      method: 'PUT', body: { values: [ACCOUNT_HEADERS, ...sorted] }, fetchImpl: retryFetch,
    });
    // Clear any legacy columns to the right of the new 13-column layout.
    try {
      await sheetRequest({
        token, spreadsheetId: conf.spreadsheetId,
        pathname: `/values/${encodeURIComponent(`${q}!N1:Z${Math.max(lastRow, 100)}`)}:clear`,
        method: 'POST', body: {}, fetchImpl: retryFetch,
      });
    } catch (e) { if (log) log.warn('sheet_clear_trailing_failed', { err: String(e && e.message || e).slice(0, 160) }); }
    if (log) log.info('sheet_reconcile', { ...summary, at: new Date(now()).toISOString() });
  }
  return { summary, headers: ACCOUNT_HEADERS, rows: dryRun ? [] : sorted.map(r => r.map((v, i) => (i === 0 || i === 1 ? '[hidden]' : v))) };
}

module.exports = {
  SCOPE, DEFAULT_TAB, DEFAULT_REVIEW_TAB, REVIEW_HEADERS, ACCOUNT_HEADERS,
  loadSheetConfig, getAccessToken, clearTokenCache, columnLetter, ensureColumns, ensureNamedTab, normalizeTabTitle,
  syncAccounts, syncAccountsBatch, syncReviewRows, reconcileAccountSheet, buildAddress, buildCurrentLocation, buildInferredAddress,
  normalizeClass, statusForAccount, usedStatusAt, formatUsedCountdown, USED_COOLDOWN_MS,
  backfillGeoFromStoredCookies, cookieStringOf, readAccountCookie, markSheetSynced, makeRetryingFetch,
};
