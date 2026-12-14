'use strict';
// Proxy inventory + health. Accepts every format the old pipelines accept:
//   http://user:pass@host:port
//   socks5://user:pass@host:port
//   host:port:user:pass
//   host:port
//   user:pass                      (Oxylabs-style, sticky session suffix)
// Credentials never leave this module in logs; stats() exposes host:port only.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now, atomicWrite, sha1 } = require('../core/util');
const { AppError, CODES } = require('../core/errors');
const { stateName } = require('../core/geo');

// Optional trailing metadata on a proxy line:
//   http://user:pass@1.2.3.4:8080#state=virginia&city=norfolk&session=isp1
//   host:port:user:pass?geo_state=va
// The fragment is stripped before the socket URL is built (a `#` in the proxy
// URL would otherwise corrupt auth) but it still feeds parseProxyGeo, which is
// the only way a Static ISP exit can prove its state.
const META_KEYS = ['state', 'geo_state', 'st', 'region', 'country', 'cc', 'city', 'session', 'sessid', 'sid'];

function parseMeta(q) {
  const out = {};
  for (const part of String(q || '').split(/[&;,]/)) {
    const m = part.match(/^\s*([A-Za-z_]+)\s*=\s*([^&;,\s]+)\s*$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (!META_KEYS.includes(key)) continue;
    let val = m[2];
    try { val = decodeURIComponent(val); } catch (e) { /* keep raw */ }
    if (!val) continue;
    if (key === 'state' || key === 'geo_state' || key === 'st' || key === 'region') out.state = val;
    else if (key === 'country' || key === 'cc') out.country = val;
    else if (key === 'city') out.city = val;
    else out.session = val;
  }
  return Object.keys(out).length ? out : null;
}

function splitMeta(line) {
  const m = String(line).match(/^(.*?)[#?]([^#?]*)$/);
  if (!m) return { line, meta: null };
  const meta = parseMeta(m[2]);
  if (!meta) return { line, meta: null };
  return { line: m[1], meta };
}

function parseProxyLine(line) {
  const split = splitMeta(String(line || '').trim());
  const s = split.line.trim();
  if (!s || s.startsWith('#')) return null;
  const withMeta = px => (split.meta ? { ...px, meta: split.meta } : px);
  if (/^(https?|socks5h?):\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const socks = /^socks/i.test(u.protocol);
      return withMeta({
        host: u.hostname,
        port: Number(u.port) || (socks ? 1080 : 7777),
        u: decodeURIComponent(u.username || ''),
        p: decodeURIComponent(u.password || ''),
        kind: socks ? 'socks5' : 'http',
        explicit: true,
      });
    } catch (e) {
      return null;
    }
  }
  const parts = s.split(':');
  if (parts.length >= 4 && /^\d+$/.test(parts[1])) {
    const kind = /^socks/i.test(parts[0]) ? 'socks5' : 'http';
    return withMeta({ host: parts[0], port: Number(parts[1]), u: parts[2], p: parts.slice(3).join(':'), kind, explicit: true });
  }
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return withMeta({ host: parts[0], port: Number(parts[1]), u: '', p: '', kind: /^socks/i.test(parts[0]) ? 'socks5' : 'http', explicit: true });
  }
  if (parts.length === 2) {
    return withMeta({ host: 'pr.oxylabs.io', port: 7777, u: parts[0], p: parts[1], kind: 'http', explicit: false });
  }
  if (parts.length === 3 && /@/.test(parts[0])) {
    const [user, pass] = parts[0].split('@');
    return withMeta({ host: parts[1], port: Number(parts[2]), u: user, p: pass, kind: 'http', explicit: true });
  }
  return null;
}

function keyOf(px) {
  // Full user identity, not host:port. Gateway pools (Oxylabs/SocksNode) share
  // one host:port across every session; truncating this hash or falling back to
  // host:port makes byId() return the first entry and loses the pinned exit.
  return `${px.host}:${px.port}|${px.kind}|${sha1(px.u || 'none')}`;
}

function parseProxies(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const px = parseProxyLine(line);
    if (!px || !px.host) continue;
    px.key = keyOf(px);
    if (seen.has(px.key)) continue;
    seen.add(px.key);
    out.push(px);
  }
  return out;
}

// One canonical city slug: pick() writes it into the gateway credential and
// recon verifies the rotated exit against it. Never duplicate this regex.
function citySlug(city) {
  return String(city || '').replace(/[^a-z0-9_]/gi, '_').toLowerCase();
}

function citySuffix(city) {
  const slug = citySlug(city);
  return slug ? `-city-${slug}` : '';
}

// Gateway usernames encode geo and the rotating session, e.g.
// `user-country-us-state-virginia-asn-123-session-abcd-lifetime-10`. Reading it
// is the only way to prove a static `host:port:user:pass` exit is in-metro.
//
// Every major provider spells the same three facts differently:
//   SocksNode  country-us-state-virginia-session-x-lifetime-60
//   BrightData -country-us-state-va-session-x
//   Oxylabs    -cc-us-st-virginia-sessid-x
//   Decodo     -region-va-sid-x
//   Static ISP (no geo in username) -> `#state=virginia&session=isp1` fragment
// `state` is always returned as the full lowercase name ("virginia"), because
// that is what pickSameGeo() and identity --auto-pin compare against.
const STATE_KEYS = ['state', 'st', 'region'];
const COUNTRY_KEYS = ['country', 'cc', 'geo'];
const CITY_KEYS = ['city'];
const SESSION_KEYS = ['session', 'sessid', 'sid'];

function canonicalState(raw) {
  if (!raw) return null;
  const t = String(raw).toLowerCase().replace(/[_-]+/g, ' ').trim();
  if (!t) return null;
  // Two-letter USPS code -> full name; anything else is already a name.
  if (t.length === 2) return stateName(t) || t;
  return t;
}

function tokenAfter(tokens, keys) {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (keys.includes(tokens[i])) return tokens[i + 1];
  }
  return null;
}

function parseProxyGeo(px) {
  const meta = (px && px.meta) || null;
  if (meta && (meta.country || meta.state || meta.city || meta.session)) {
    const fromMeta = {
      country: meta.country ? String(meta.country).toLowerCase() : null,
      state: canonicalState(meta.state),
      city: meta.city ? String(meta.city).toLowerCase().replace(/[-_]/g, ' ') : null,
      session: meta.session ? String(meta.session) : null,
      source: 'meta',
    };
    if (fromMeta.country || fromMeta.state || fromMeta.city) return fromMeta;
  }
  const u = String((px && px.u) || '');
  if (!u) return null;
  const tokens = u.toLowerCase().split('-').filter(Boolean);
  const country = tokenAfter(tokens, COUNTRY_KEYS);
  const rawState = tokenAfter(tokens, STATE_KEYS);
  const city = tokenAfter(tokens, CITY_KEYS);
  const session = tokenAfter(tokens, SESSION_KEYS);
  const state = canonicalState(rawState);
  if (!country && !state) return null;
  return {
    country: country ? String(country).toLowerCase() : null,
    state,
    city: city ? String(city).replace(/[-_]/g, ' ') : null,
    session: session || null,
    source: 'username',
  };
}

class ProxyPool {
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.items = opts.items || [];
    this.health = {};
    this.used = 0;
    this.loadHealth();
  }

  static fromFile(file) {
    if (!file || !fs.existsSync(file)) return new ProxyPool({ file, items: [] });
    const text = fs.readFileSync(file, 'utf8');
    const stateFile = file.replace(/\.txt$/i, '') + '.health.json';
    return new ProxyPool({ file: stateFile, items: parseProxies(text) });
  }

  loadHealth() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.health = raw && typeof raw === 'object' ? raw : {};
    } catch (e) {
      this.health = {};
    }
  }

  saveHealth() {
    if (!this.file) return;
    try { atomicWrite(this.file, JSON.stringify(this.health, null, 1)); } catch (e) { /* ignore */ }
  }

  all() { return this.items.slice(); }

  // Sticky lookup: an account pins host:port (or full key) and must always exit
  // through that proxy. Returns null when the pinned proxy is gone.
  byId(id) {
    if (!id) return null;
    const raw = String(id).trim();
    // 1) exact key (host:port|kind|sha1(user)) — the only unambiguous form
    //    on gateways where many sessions share one host:port.
    const byKey = this.items.find(px => px.key === raw);
    if (byKey) return byKey;
    // 1b) legacy key from older builds: host:port|kind|8-char hash. Match the
    //     hash prefix so an existing pin survives the full-hash migration.
    const legacy = raw.match(/^([^|]+)\|([^|]+)\|([0-9a-f]{8,40})$/i);
    if (legacy) {
      const [host, port] = legacy[1].split(':');
      const hit = this.items.find(px => (
        px.host === host
        && Number(px.port) === Number(port)
        && px.kind === legacy[2]
        && sha1(px.u || 'none').slice(0, legacy[3].length) === legacy[3].toLowerCase()
      ));
      if (hit) return hit;
    }
    // 2) full line host:port:user:pass
    const full = this.items.find(px => `${px.host}:${px.port}:${px.u}:${px.p}` === raw);
    if (full) return full;
    // 3) host:port:user (session identity without the secret)
    const m = raw.match(/^([^:]+):(\d+):(.+)$/);
    if (m) {
      const hit = this.items.find(px => px.host === m[1] && Number(px.port) === Number(m[2]) && px.u === m[3]);
      if (hit) return hit;
    }
    // 4) legacy host:port (ambiguous on shared gateways; first match wins)
    const [host, port] = raw.split(':');
    if (!host) return null;
    return this.items.find(px => px.host === host && (!port || Number(px.port) === Number(port))) || null;
  }

  alive() {
    const t = now();
    return this.items.filter(px => {
      const h = this.health[px.key] || {};
      if (h.dead) return false;
      return !(Number(h.until) > t);
    });
  }

  // Health lookup for a pinned proxy. `byId` deliberately resolves legacy
  // host:port pins, so this must use the resolved entry's key.
  healthFor(idOrProxy) {
    const px = typeof idOrProxy === 'string' ? this.byId(idOrProxy) : idOrProxy;
    if (!px) return { missing: true, dead: true, until: 0, alive: false };
    // Existing health files use the pre-migration 8-char key. Read both so a
    // dead/cooldown exit cannot be skipped just because the key format changed.
    const legacyKey = `${px.host}:${px.port}|${px.kind}|${sha1(px.u || 'none').slice(0, 8)}`;
    const h = this.health[px.key] || this.health[legacyKey] || {};
    const until = Number(h.until) || 0;
    return {
      key: px.key,
      missing: false,
      dead: !!h.dead,
      until,
      alive: !h.dead && !(until > now()),
    };
  }

  score(px) {
    const h = this.health[px.key] || {};
    return (Number(h.ok) || 0) * 2 - (Number(h.fail) || 0) * 3 - (Number(h.quota) || 0) * 5;
  }

  pick(opts = {}) {
    const pool = this.alive();
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    const top = ranked.slice(0, Math.max(1, Math.ceil(ranked.length * 0.6)));
    const base = top[this.used++ % top.length];
    const ttl = Number(opts.ttl || 1800);
    const city = citySuffix(opts.city);
    // Only Oxylabs-style `user:pass` lines get the dynamic `-sessid-…-sesstime-…`
    // suffix. Appending it to a static ISP credential (or to a username that
    // already pins its own session) is what returns 407 Proxy Authentication
    // Required on every non-SocksNode provider.
    const geo = parseProxyGeo(base);
    const pinsOwnSession = !!(geo && geo.session) || !!(base.meta && base.meta.session);
    const suffix = (base.explicit || pinsOwnSession) ? '' : `${city}-sessid-${crypto.randomBytes(4).toString('hex')}-sesstime-${ttl}`;
    return { ...base, u: base.u ? base.u + suffix : base.u, key: base.key };
  }

  // Rotate across static exits that provably share the account's state. The
  // username itself carries `country/state/session`; no suffix is appended
  // because `host:port:user:pass` entries are explicit.
  /**
   * @param {{ state?: string, country?: string, excludeKey?: string|null }} [opts]
   */
  /**
   * @param {{ state?: string, country?: string, excludeKey?: string|null }} [opts]
   */
  pickSameGeo({ state, country = 'us', excludeKey = null } = {}) {
    if (!state) return null;
    const want = String(state).toLowerCase().replace(/_/g, ' ');
    const pool = this.alive().filter(px => {
      if (excludeKey && String(px.key) === String(excludeKey)) return false;
      const geo = parseProxyGeo(px);
      if (!geo || geo.state !== want) return false;
      return !country || !geo.country || geo.country === String(country).toLowerCase();
    });
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    return { ...ranked[this.used++ % ranked.length] };
  }

  // Country-only entries (no `-state-` token): the caller must geo-verify the
  // exit before pinning. Keeps the health score order and skips the current pin.
  /**
   * @param {{ country?: string, excludeKey?: string|null }} [opts]
   */
  /**
   * @param {{ country?: string, excludeKey?: string|null }} [opts]
   */
  pickByCountry({ country = 'us', excludeKey = null } = {}) {
    const want = String(country || 'us').toLowerCase();
    const pool = this.alive().filter(px => {
      if (excludeKey && String(px.key) === String(excludeKey)) return false;
      const geo = parseProxyGeo(px);
      return !!geo && geo.country === want && !geo.state;
    });
    if (!pool.length) return null;
    const ranked = pool.slice().sort((a, b) => this.score(b) - this.score(a));
    return { ...ranked[this.used++ % ranked.length] };
  }

  report(px, ok, code) {
    if (!px || !px.key) return;
    const h = this.health[px.key] || { ok: 0, fail: 0, quota: 0 };
    h.lastAt = now();
    h.lastCode = String(code || '');
    if (ok) {
      h.ok = (Number(h.ok) || 0) + 1;
      h.fail = 0;
      h.linkFail = 0;
    } else if (String(code || '') === 'LINK') {
      // A magic link that never arrives is usually an email/provider delay, not
      // a dead exit. Two consecutive LINK misses count as one normal strike, and
      // a single success clears the counter.
      h.linkFail = (Number(h.linkFail) || 0) + 1;
      if (h.linkFail >= 2) {
        h.linkFail = 0;
        h.fail = (Number(h.fail) || 0) + 1;
      }
    } else {
      h.fail = (Number(h.fail) || 0) + 1;
      if (/^40[37]$/.test(String(code))) h.until = now() + 3600e3;          // auth/quota: 1h
      else if (/^429$/.test(String(code))) h.until = now() + 180e3;          // rate: 3m
      else if (h.fail >= 5) h.until = now() + 1800e3;                        // 5 strikes: 30m
      else if (h.fail >= 3) h.until = now() + 300e3;                         // 3 strikes: 5m
    }
    if (!ok && String(code || '') === 'LINK' && h.fail >= 3) h.until = now() + 300e3;
    if (!ok && String(code || '') === 'LINK' && h.fail >= 5) h.until = now() + 1800e3;
    if (/^407$/.test(String(code))) h.quota = (Number(h.quota) || 0) + 1;
    if ((Number(h.quota) || 0) >= 2) h.dead = true;
    // A successful probe revives a cooled-down proxy, never a quota-dead one.
    if (ok && !h.dead) h.until = 0;
    this.health[px.key] = h;
    this.saveHealth();
  }

  stats() {
    return this.items.map(px => {
      const h = this.health[px.key] || {};
      const geo = /** @type {{ country?: string|null, state?: string|null, city?: string|null, session?: string|null, source?: string|null }} */ (parseProxyGeo(px) || {});
      return {
        key: px.key,
        host: px.host,
        port: px.port,
        kind: px.kind,
        country: geo.country || null,
        state: geo.state || null,
        city: geo.city || null,
        session: geo.session || null,
        geoSource: geo.source || null,
        ok: Number(h.ok) || 0,
        fail: Number(h.fail) || 0,
        quota: Number(h.quota) || 0,
        until: Number(h.until) || 0,
        dead: !!h.dead,
        alive: !h.dead && !(Number(h.until) > now()),
      };
    });
  }

  summary() {
    const byState = {};
    for (const row of this.stats()) {
      if (!row.state) continue;
      byState[row.state] = (byState[row.state] || 0) + 1;
    }
    return {
      total: this.items.length,
      alive: this.alive().length,
      dead: this.stats().filter(x => !x.alive).length,
      byState,
    };
  }
}

function requireProxies(pool) {
  if (!pool || !pool.all().length) {
    throw new AppError(CODES.PROXY_EXHAUSTED, 'no proxies configured (proxies.txt missing or empty)', {
      hint: 'Add proxies to proxies.txt or pass --proxies FILE, then run doctor --probe --json',
    });
  }
  if (!pool.alive().length) {
    throw new AppError(CODES.PROXY_EXHAUSTED, 'all proxies are quarantined/dead', {
      hint: 'Replace proxies or run clean --json, then doctor --probe --json',
    });
  }
  return pool;
}

module.exports = { ProxyPool, parseProxies, parseProxyLine, requireProxies, keyOf, citySlug, citySuffix, parseProxyGeo, parseMeta, canonicalState };
