'use strict';
// Session seeding for the GPMLogin posting driver.
// Turns cookies from DB accounts.session_json / Sheet column I / precheck ledger
// into CDP Network.setCookie params. Never logs cookie values.

const crypto = require('crypto');

const YELP_COOKIE_DOMAINS = /(^|\.)yelp\.com$/i;
const SAME_SITE = new Set(['Strict', 'Lax', 'None']);

function msOf(expires) {
  const n = Number(expires);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // fromCdp() stores milliseconds; raw CDP / precheck payloads use seconds (-1 = session).
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function alive(cookie, nowMs = Date.now()) {
  if (!cookie) return false;
  const exp = msOf(cookie.expires);
  return !exp || exp > nowMs;
}

function normalizeCookie(c) {
  if (!c || !c.name) return null;
  const raw = /** @type {any} */ (c);
  return {
    name: String(raw.name),
    value: String(raw.value == null ? '' : raw.value),
    domain: raw.domain ? String(raw.domain) : '',
    path: raw.path ? String(raw.path) : '/',
    secure: raw.secure !== false,
    httpOnly: !!raw.httpOnly,
    sameSite: raw.sameSite || null,
    expires: msOf(raw.expires),
  };
}

function normalizeCookies(list) {
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    const n = normalizeCookie(c);
    if (n && /(^|\.)yelp\.com$/i.test(n.domain.replace(/^\./, '')) || (n && !n.domain)) out.push(n);
  }
  return out;
}

function hasSessionCookie(cookies, nowMs = Date.now()) {
  return (Array.isArray(cookies) ? cookies : []).some(c => c
    && (c.name === 'zss' || c.name === 'ys') && c.value && alive(c, nowMs));
}

// Sheet column I format: "name=value; name=value". Attributes are absent; Yelp's
// cookies are all accepted on .yelp.com over https.
function parseCookieString(str) {
  const text = String(str == null ? '' : str).trim();
  if (!text) return [];
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      const arr = Array.isArray(j) ? j : (Array.isArray(j.cookies) ? j.cookies : []);
      return normalizeCookies(arr);
    } catch (e) { /* fall through to pair parsing */ }
  }
  const out = [];
  for (const part of text.split(';')) {
    const piece = part.trim();
    if (!piece) continue;
    const i = piece.indexOf('=');
    if (i <= 0) continue;
    const name = piece.slice(0, i).trim();
    const value = piece.slice(i + 1).trim();
    if (!name) continue;
    const hostPrefix = /^__Host-/i.test(name);
    out.push({
      name, value,
      domain: hostPrefix ? '' : '.yelp.com',
      path: '/', secure: true, httpOnly: false, sameSite: null, expires: 0,
    });
  }
  return out;
}

// CDP Network.setCookie params. expires goes in SECONDS (source is ms).
function toSetCookieParams(cookie, nowMs = Date.now()) {
  if (!cookie || !cookie.name || !alive(cookie, nowMs)) return null;
  const hostPrefix = /^__(Host|Secure)-/i.test(cookie.name);
  const p = {
    name: cookie.name,
    value: String(cookie.value == null ? '' : cookie.value),
    url: 'https://www.yelp.com/',
    path: cookie.path || '/',
    secure: cookie.secure !== false,
    httpOnly: !!cookie.httpOnly,
  };
  if (!hostPrefix && cookie.domain) p.domain = cookie.domain;
  if (cookie.sameSite && SAME_SITE.has(cookie.sameSite)) p.sameSite = cookie.sameSite;
  const exp = msOf(cookie.expires);
  if (exp > 0) p.expires = Math.max(1, Math.round(exp / 1000));
  return p;
}

function cookiesFingerprint(cookies) {
  const rows = (Array.isArray(cookies) ? cookies : [])
    .filter(c => c && c.name)
    .map(c => [c.name, c.domain || '', c.path || '/', msOf(c.expires), String(c.value == null ? '' : c.value)].join('|'))
    .sort();
  return crypto.createHash('sha1').update(rows.join('\n')).digest('hex');
}

function yelpOnly(cookies) {
  return (Array.isArray(cookies) ? cookies : []).filter(c => c && c.name
    && (!c.domain || YELP_COOKIE_DOMAINS.test(String(c.domain))));
}

function candidateFromSession(src, source, nowMs) {
  if (!src || !Array.isArray(src.cookies)) return null;
  const cookies = normalizeCookies(yelpOnly(src.cookies)).filter(c => alive(c, nowMs));
  if (!hasSessionCookie(cookies, nowMs)) return null;
  return {
    cookies,
    source,
    savedAt: Number(src.savedAtMs || src.cookie_at || 0) || 0,
    ua: String(src.user_agent || src.ua || ''),
    tz: String(src.tz || ''),
    locale: String(src.locale || ''),
    ip: String(src.ip || ''),
    proxy_url: String(src.proxy_url || ''),
  };
}

/**
 * @param {{ bridge?: any, email?: string, acc?: any, allowSheet?: boolean, allowPrecheck?: boolean, sheetReader?: Function|null, nowMs?: number }} [opts]
 */
async function resolveSessionCandidate({
  bridge, email, acc = null, allowSheet = true, allowPrecheck = true, sheetReader = null, nowMs = Date.now(),
} = {}) {
  const tried = [];
  const account = acc || (bridge && typeof bridge.getAccount === 'function' ? bridge.getAccount(email) : null);
  const mail = String(email || (account && account.email) || '').trim();
  if (account && account.session) {
    tried.push('db');
    const c = candidateFromSession(account.session, 'db', nowMs);
    if (c) { c.tried = tried; c.savedAt = c.savedAt || Number(account.cookie_at || 0) || 0; return c; }
  } else {
    tried.push('db_empty');
  }

  if (allowSheet && typeof sheetReader === 'function') {
    tried.push('sheet');
    let raw = null;
    let err = null;
    try { raw = await sheetReader(mail); } catch (e) { err = e; }
    if (err) {
      const wrapped = new Error(`sheet cookie read failed: ${String((err && err.message) || err).slice(0, 160)}`);
      /** @type {any} */ (wrapped).sheetReadError = true;
      /** @type {any} */ (wrapped).tried = tried;
      throw wrapped;
    }
    if (raw) {
      const cookies = parseCookieString(raw).filter(c => alive(c, nowMs));
      if (hasSessionCookie(cookies, nowMs)) {
        return {
          cookies, source: 'sheet', savedAt: 0,
          ua: (account && account.session && account.session.user_agent) || '',
          tz: (account && account.tz) || '', locale: (account && account.locale) || '',
          ip: '', proxy_url: '', tried,
        };
      }
    }
  }

  if (allowPrecheck && bridge && bridge.db) {
    tried.push('precheck');
    try {
      const row = bridge.db.prepare(
        "SELECT cookie_json FROM precheck_results WHERE lower(trim(email))=lower(trim(?)) AND verdict='valid' AND cookie_json IS NOT NULL ORDER BY id DESC LIMIT 1",
      ).get(mail);
      if (row && row.cookie_json) {
        const list = JSON.parse(row.cookie_json);
        const cookies = normalizeCookies(Array.isArray(list) ? list : []).filter(c => alive(c, nowMs));
        if (hasSessionCookie(cookies, nowMs)) {
          return {
            cookies, source: 'precheck', savedAt: 0,
            ua: '', tz: (account && account.tz) || '', locale: (account && account.locale) || '',
            ip: '', proxy_url: '', tried,
          };
        }
      }
    } catch (e) { /* malformed ledger cookie is not a session */ }
  }
  return null;
}

module.exports = {
  YELP_COOKIE_DOMAINS,
  msOf,
  alive,
  normalizeCookie,
  normalizeCookies,
  hasSessionCookie,
  parseCookieString,
  toSetCookieParams,
  cookiesFingerprint,
  yelpOnly,
  candidateFromSession,
  resolveSessionCandidate,
};
