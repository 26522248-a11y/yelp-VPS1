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

function findHeaderCol(header, re) {
  return (header || []).findIndex(h => re.test(String(h || '')));
}

function nextFreeCol(header, start) {
  let c = Math.max(0, Number(start) || 0);
  while (c < (header || []).length && String(header[c] || '').trim() !== '') c++;
  return c;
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
  let addrCol = findHeaderCol(h, /home\s*address|địa chỉ/i);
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
      SELECT rh.target AS target, t.name AS name
      FROM review_history rh
      LEFT JOIN targets t ON t.alias = rh.target
      WHERE rh.account = ?
      ORDER BY rh.posted_at ASC
    `).all(String(email));
    const names = [];
    const seen = new Set();
    for (const row of rows) {
      const label = String((row && (row.name || row.target)) || '').trim();
      if (label && !seen.has(label)) { seen.add(label); names.push(label); }
    }
    return { count: rows.length, names: names.join(', ') };
  } catch (e) {
    return { count: 0, names: '' };
  }
}

function cookieStringOf(session) {
  const cookies = session && Array.isArray(session.cookies) ? session.cookies : [];
  return cookies
    .filter(c => c && c.name && c.value !== undefined && c.value !== null && c.value !== '')
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

// Sync the given emails (or every account with a profile) into the sheet.
// Returns { updated, skipped, appended, addressColumn, missing }.
/**
 * @param {any} [opts]
 */
async function syncAccounts({ cfg, bridge, emails = null, append = false, onlyValid = false, includeAddress = true, log = null, fetchImpl = fetch, tokenProvider = null } = {}) {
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

  // Geo columns: reuse existing headers, otherwise place Home address / Current
  // location / Inferred address in the first free cells from L onward. Never
  // overwrite a titled column.
  const geoCols = resolveGeoColumns(header, includeAddress);
  const addrCol = geoCols.addrCol;
  const currentCol = geoCols.currentCol;
  const inferredCol = geoCols.inferredCol;
  const headerWrites = geoCols.headerWrites;
  const addrLetter = addrCol >= 0 ? columnLetter(addrCol) : null;
  const currentLetter = currentCol >= 0 ? columnLetter(currentCol) : null;
  const inferredLetter = inferredCol >= 0 ? columnLetter(inferredCol) : null;
  const lastCol = Math.max(10, addrCol, currentCol, inferredCol);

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

  const wanted = emails && emails.length
    ? [...new Set(emails.map(e => String(e).trim()).filter(Boolean))]
    : (bridge.db.prepare('SELECT email FROM accounts ORDER BY email').all().map(r => r.email));

  const data = [];
  const appendRows = [];
  const missing = [];
  const synced = [];
  let updated = 0;
  let skipped = 0;

  for (const email of wanted) {
    const key = email.toLowerCase();
    const acc = bridge.getAccount(email);
    if (!acc) { skipped++; missing.push(email); continue; }
    const profile = acc.profile || null;
    const name = profile && profile.name ? String(profile.name).trim() : '';
    const profileUrl = profile && profile.profileUrl ? String(profile.profileUrl).trim() : '';
    const reviews = profile && Number.isFinite(Number(profile.reviews)) ? Number(profile.reviews) : null;
    const photos = profile && Number.isFinite(Number(profile.photos)) ? Number(profile.photos) : null;
    const friends = profile && Number.isFinite(Number(profile.friends)) ? Number(profile.friends) : null;
    const klass = classifyAccount(profile) || (acc.class ? String(acc.class) : '');
    const map = reviewMapOf(bridge, email);
    const state = acc.state ? String(acc.state) : '';
    const pass = acc.pass ? String(acc.pass) : '';
    const cookie = cookieStringOf(acc.session);
    const addr = includeAddress ? buildAddress(profile, acc) : '';
    const currentLoc = includeAddress ? buildCurrentLocation(profile) : '';
    const inferredAddr = includeAddress ? buildInferredAddress(profile) : '';

    const rowIndex = rowOf.get(key);
    if (!rowIndex) {
      // `onlyValid` is used by the job/enrich path: a row is only added for an
      // account whose password has already been proven (state=valid). A dead
      // account must never be appended to the operator's inventory.
      if (!append || (onlyValid && !/^valid$/i.test(String(acc.state || '')))) {
        skipped++; missing.push(email); continue;
      }
      const row = [];
      row[0] = email;
      // The operator asked for the full inventory in the sheet: password and
      // session cookie string are written verbatim, never blanked.
      row[1] = pass;
      row[2] = profileUrl || name;
      row[3] = klass;
      row[4] = reviews == null ? '' : reviews;
      row[5] = photos == null ? '' : photos;
      row[6] = friends == null ? '' : friends;
      row[7] = state;
      row[8] = map.count;
      row[9] = map.names;
      row[10] = cookie;
      if (addrCol >= 0) row[addrCol] = addr;
      if (currentCol >= 0) row[currentCol] = currentLoc;
      if (inferredCol >= 0) row[inferredCol] = inferredAddr;
      appendRows.push(row);
      updated++;
      synced.push(email);
      continue;
    }

    const put = (col, value) => {
      if (value === '' || value === null || value === undefined) return;
      // A parsed 0 is real data (a brand-new account, or a removed review) and
      // must be written once the profile has been synced at least once. Only an
      // unknown value (null) is skipped. Name/address are always safe.
      if (typeof value === 'number' && !(value > 0) && !acc.profile_synced_at) return;
      data.push({ range: `${q}!${col}${rowIndex}`, values: [[value]] });
    };
    const forcePut = (col, value) => {
      data.push({ range: `${q}!${col}${rowIndex}`, values: [[value === null || value === undefined ? '' : value]] });
    };
    const before = data.length;
    put('B', pass);
    put('C', profileUrl);
    put('D', klass);
    put('E', reviews);
    put('F', photos);
    put('G', friends);
    put('H', state);
    forcePut('I', map.count);
    forcePut('J', map.names);
    put('K', cookie);
    if (addrLetter) put(addrLetter, addr);
    if (currentLetter) put(currentLetter, currentLoc);
    if (inferredLetter) put(inferredLetter, inferredAddr);
    // Only a row that actually produced at least one cell counts as synced.
    if (data.length > before) {
      updated++;
      synced.push(email);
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
  for (const row of appendRows) {
    await sheetRequest({
      token, spreadsheetId: conf.spreadsheetId,
      pathname: `/values/${encodeURIComponent(`${q}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      method: 'POST', body: { values: [row] }, fetchImpl,
    });
  }
  // Mirror the batch path: only mark after every write succeeded, so a failed
  // sync is retried by the next validate/enrich run without opening Chrome.
  if (synced.length) markSheetSynced(bridge, synced, now());
  if (log) log.info('sheet_sync', { updated, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, at: new Date(now()).toISOString() });
  return { updated, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, missing, synced };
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
async function syncAccountsBatch({ cfg, bridge, emails = [], append = true, includeAddress = true, log = null, fetchImpl = fetch, tokenProvider = null, sleepImpl = null, retryDelaysMs = null } = {}) {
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

  const geoCols = resolveGeoColumns(header, includeAddress);
  const addrCol = geoCols.addrCol;
  const currentCol = geoCols.currentCol;
  const inferredCol = geoCols.inferredCol;
  const headerWrites = geoCols.headerWrites;
  const addrLetter = addrCol >= 0 ? columnLetter(addrCol) : null;
  const currentLetter = currentCol >= 0 ? columnLetter(currentCol) : null;
  const inferredLetter = inferredCol >= 0 ? columnLetter(inferredCol) : null;
  const lastCol = Math.max(10, addrCol, currentCol, inferredCol);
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
  let skipped = 0;
  let requests = 2; // whole-tab read + grid metadata read
  for (const hw of headerWrites) {
    data.push({ range: `${q}!${columnLetter(hw.col)}1`, values: [[hw.value]] });
  }
  for (const email of wanted) {
    const key = email.toLowerCase();
    const acc = bridge.getAccount(email);
    if (!acc) { skipped++; missing.push(email); continue; }
    const profile = acc.profile || null;
    const name = profile && profile.name ? String(profile.name).trim() : '';
    const profileUrl = profile && profile.profileUrl ? String(profile.profileUrl).trim() : '';
    const reviews = profile && Number.isFinite(Number(profile.reviews)) ? Number(profile.reviews) : null;
    const photos = profile && Number.isFinite(Number(profile.photos)) ? Number(profile.photos) : null;
    const friends = profile && Number.isFinite(Number(profile.friends)) ? Number(profile.friends) : null;
    const klass = classifyAccount(profile) || (acc.class ? String(acc.class) : '');
    const map = reviewMapOf(bridge, email);
    const state = acc.state ? String(acc.state) : '';
    const pass = acc.pass ? String(acc.pass) : '';
    const cookie = cookieStringOf(acc.session);
    const addr = includeAddress ? buildAddress(profile, acc) : '';
    const currentLoc = includeAddress ? buildCurrentLocation(profile) : '';
    const inferredAddr = includeAddress ? buildInferredAddress(profile) : '';
    const rowIndex = rowOf.get(key);
    if (!rowIndex) {
      if (!append) { skipped++; missing.push(email); continue; }
      const row = [];
      row[0] = email;
      row[1] = pass;
      row[2] = profileUrl || name;
      row[3] = klass;
      row[4] = reviews == null ? '' : reviews;
      row[5] = photos == null ? '' : photos;
      row[6] = friends == null ? '' : friends;
      row[7] = state;
      row[8] = map.count;
      row[9] = map.names;
      row[10] = cookie;
      if (addrCol >= 0) row[addrCol] = addr;
      if (currentCol >= 0) row[currentCol] = currentLoc;
      if (inferredCol >= 0) row[inferredCol] = inferredAddr;
      appendRows.push(row);
      updated++;
      synced.push(email);
      continue;
    }
    const before = data.length;
    const put = (col, value) => {
      if (value === '' || value === null || value === undefined) return;
      if (typeof value === 'number' && !(value > 0) && !acc.profile_synced_at) return;
      data.push({ range: `${q}!${col}${rowIndex}`, values: [[value]] });
    };
    const forcePut = (col, value) => {
      data.push({ range: `${q}!${col}${rowIndex}`, values: [[value === null || value === undefined ? '' : value]] });
    };
    put('B', pass);
    put('C', profileUrl);
    put('D', klass);
    put('E', reviews);
    put('F', photos);
    put('G', friends);
    put('H', state);
    forcePut('I', map.count);
    forcePut('J', map.names);
    put('K', cookie);
    if (addrLetter) put(addrLetter, addr);
    if (currentLetter) put(currentLetter, currentLoc);
    if (inferredLetter) put(inferredLetter, inferredAddr);
    if (data.length > before) { updated++; synced.push(email); }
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
  if (log) log.info('sheet_sync_batch', { updated, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, at: new Date(now()).toISOString() });
  return { updated, skipped, appended: appendRows.length, addressColumn: addrLetter, columnsAdded: grid.expanded || 0, missing, synced, requests };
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

module.exports = {
  SCOPE, DEFAULT_TAB, DEFAULT_REVIEW_TAB, REVIEW_HEADERS,
  loadSheetConfig, getAccessToken, clearTokenCache, columnLetter, ensureColumns, ensureNamedTab, normalizeTabTitle,
  syncAccounts, syncAccountsBatch, syncReviewRows, buildAddress, cookieStringOf, markSheetSynced, makeRetryingFetch,
};
