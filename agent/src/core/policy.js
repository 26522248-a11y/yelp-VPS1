'use strict';
// One policy, one preflight. This module is the only place that decides:
//   * how long an account waits between posts (48-96h, deterministic jitter),
//   * how long a business waits between reviews (tiered by review_count),
//   * whether an account/target pair is allowed at all (state, geo, text).
// The seeder and the action engine both call these functions. A previous split
// (seed 48-96h vs action 24h/5min) let a job pass one gate and fail the other;
// that class of drift is what this file exists to prevent.
//
// There is no shadow tier and no defer timer: a blocker either carries a wait
// (time-dependent) or it is static and quarantines the item.

const { findMetro, placeKey, stateOfCity } = require('./geo');
const { now } = require('./util');

const MIN_TEXT = 20;
const BLOCKED_STATE = /dead|banned|closed|removed|sai pass|needs_email|quarantined/i;

function hashUnit(str) {
  let h = 2166136261 >>> 0;
  for (const ch of String(str)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

// Deterministic jitter inside a configured [min,max] hour range.
function jitterHours(range, seed, fallback = 48) {
  const lo = Array.isArray(range) ? Number(range[0]) : NaN;
  const hi = Array.isArray(range) ? Number(range[1]) : NaN;
  if (!Number.isFinite(lo)) return fallback;
  if (!Number.isFinite(hi) || hi <= lo) return lo;
  return lo + hashUnit(seed) * (hi - lo);
}

function targetGapHours(seedCfg, reviewCount, seed) {
  const s = seedCfg || {};
  const rc = Number(reviewCount);
  if (!Number.isFinite(rc) || rc <= 0) return jitterHours(s.targetDefaultH || [24, 48], `${seed}:default`, 24);
  if (rc < Number(s.targetSmallMax || 30)) return jitterHours(s.targetSmallH || [24, 48], `${seed}:small`, 24);
  if (rc <= Number(s.targetMediumMax || 150)) return jitterHours(s.targetMediumH || [12, 24], `${seed}:medium`, 12);
  return jitterHours(s.targetLargeH || [6, 12], `${seed}:large`, 6);
}

function accountGapHours(seedCfg, email) {
  const s = seedCfg || {};
  return jitterHours([s.accountCooldownMinH || 18, s.accountCooldownMaxH || 36], `acct:${email}`, 18);
}

// ---- infrastructure collision guard (v12.1) -------------------------------
// Never let two accounts share an exact exit IP for 14 days, or the same /24
// within 72h. The history source is the account row's last login IP/time: if we
// cannot prove a past use, we do not invent one.
function subnet24Of(ip) {
  const s = String(ip || '').trim();
  if (!s || s.includes(':')) return null; // IPv6 is out of scope for /24
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
  }
  return `${Number(parts[0])}.${Number(parts[1])}.${Number(parts[2])}.0/24`;
}

/** @param {{ cfg?: any, bridge?: any, account?: any, exitIp?: string, target?: string, alias?: string, nowMs?: number }} [opts] */
function ipCollisionWait({ cfg, bridge, account, exitIp, target, alias, nowMs } = {}) {
  const out = { blocked: false, waitMs: 0, reason: null, collisions: 0 };
  const ip = String(exitIp || '').trim();
  if (!ip) return out; // unknown before Chrome: do not fail closed
  if (!bridge || !bridge.db || !account || !account.email) return out;
  const c = (cfg && cfg.policy) || {};
  const exactMs = Math.max(1, Number(c.exactIpCooldownDays == null ? 14 : c.exactIpCooldownDays)) * 86400e3;
  const subnetMs = Math.max(1, Number(c.subnet24CooldownHours == null ? 72 : c.subnet24CooldownHours)) * 3600e3;
  const enforceSubnet = c.enforceSubnet24Guard !== false;
  const t = Number(nowMs || Date.now());
  const subnet = subnet24Of(ip);
  const targetAlias = String(target || alias || '');
  let waitMs = 0;
  let reason = null;
  let collisions = 0;
  try {
    // Production scope is per target: two accounts must never review the SAME
    // business from the same IP/subnet. A /24 shared by unrelated businesses is
    // not a coupling signal and must not throttle the whole queue.
    let rows;
    if (targetAlias) {
      rows = bridge.db.prepare(`
        SELECT a.email AS email, a.last_ip AS last_ip,
               MAX(COALESCE(rh.posted_at, it.updated_at, 0)) AS used_at
        FROM accounts a
        LEFT JOIN review_history rh
          ON rh.account=a.email AND rh.target=? AND rh.verdict='created'
        LEFT JOIN items it
          ON it.account=a.email AND it.target=? AND it.state='DONE'
        WHERE a.email<>? AND a.last_ip IS NOT NULL AND a.last_ip<>''
        GROUP BY a.email
      `).all(targetAlias, targetAlias, String(account.email));
    } else {
      rows = bridge.db.prepare(
        "SELECT email,last_ip,MAX(COALESCE(last_login_at,0),COALESCE(last_action_at,0)) AS used_at FROM accounts WHERE email<>? AND last_ip IS NOT NULL AND last_ip<>'' GROUP BY email",
      ).all(String(account.email));
    }
    for (const r of rows) {
      const otherIp = String(r.last_ip || '').trim();
      if (!otherIp) continue;
      const usedAt = Number(r.used_at || 0);
      if (!usedAt) continue; // no target history / timestamp = cannot prove a collision
      if (otherIp === ip) {
        const remain = usedAt + exactMs - t;
        if (remain > 0) {
          collisions++;
          if (remain > waitMs) waitMs = remain;
          reason = 'EXACT_IP_COLLISION';
          continue;
        }
      }
      if (enforceSubnet && subnet && subnet24Of(otherIp) === subnet) {
        const remain = usedAt + subnetMs - t;
        if (remain > 0) {
          collisions++;
          if (remain > waitMs) waitMs = remain;
          if (!reason) reason = 'SUBNET_24_COLLISION';
        }
      }
    }
  } catch (e) { return out; }
  if (waitMs > 0) return { blocked: true, waitMs: Math.ceil(waitMs), reason, collisions };
  return out;
}

const REGION_CLUSTERS = [
  ['DC', 'MD', 'VA'], ['NY', 'NJ'], ['OR', 'WA'], ['MO', 'KS'], ['IL', 'IN'], ['PA', 'NJ'],
];

function stateAbbrOf(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  const { stateAbbr } = require('./geo');
  const abbr = stateAbbr(v);
  if (abbr) return abbr;
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase();
  return null;
}

function sameRegion(aState, bState) {
  const a = stateAbbrOf(aState);
  const b = stateAbbrOf(bState);
  if (!a || !b) return false;
  if (a === b) return true;
  return REGION_CLUSTERS.some(group => group.includes(a) && group.includes(b));
}

// Synchronous gate that must run BEFORE Chrome is spawned. It only reads the
// DB/pools; any violation is returned as a blocker, never thrown.
function loadProxyPool(file) {
  try {
    if (!file || !require('fs').existsSync(file)) return null;
    const { ProxyPool } = require('../state/proxies');
    return ProxyPool.fromFile(file);
  } catch (e) { return null; }
}

/** @param {{ cfg?: any, bridge?: any, account?: any, proxy?: any, proxyPool?: any, observerPool?: any, exitIp?: string, target?: string, nowMs?: number, log?: any, skipIpGuard?: boolean, skipGeoChecks?: boolean }} [opts] */
function preflightInfraGate({ cfg, bridge, account, proxy, proxyPool, observerPool, exitIp, target, nowMs, log, skipIpGuard = false, skipGeoChecks = false } = {}) {
  const blockers = [];
  const warnings = [];
  const acc = account || {};
  if (!acc.email) {
    blockers.push({ code: 'NO_ACCOUNT', waitMs: 0, message: 'account is missing' });
    return { ok: false, blockers, warnings };
  }
  if (!acc.sticky_proxy_id) {
    blockers.push({ code: 'ACCOUNT_GEO_UNPINNED', waitMs: 0, message: 'account has no pinned proxy' });
  }
  let pool = proxyPool || null;
  if (!pool && cfg && cfg.proxiesFile) pool = loadProxyPool(cfg.proxiesFile);
  let px = proxy || null;
  if (!px && pool && acc.sticky_proxy_id) {
    try { px = pool.byId(acc.sticky_proxy_id); } catch (e) { px = null; }
  }
  if (!px) {
    blockers.push({ code: 'PINNED_PROXY_DEAD', waitMs: 0, message: `pinned proxy missing: ${acc.sticky_proxy_id || '(none)'}` });
  } else if (pool && typeof pool.healthFor === 'function') {
    try {
      const h = pool.healthFor(px);
      if (h.missing || h.dead) blockers.push({ code: 'PINNED_PROXY_DEAD', waitMs: 0, message: `pinned proxy is dead: ${px.key || px.host}` });
      else if (Number(h.until) > Number(nowMs || Date.now())) {
        blockers.push({ code: 'PINNED_PROXY_COOLDOWN', waitMs: Math.max(1000, Number(h.until) - Number(nowMs || Date.now())), message: 'pinned proxy cooling down' });
      }
    } catch (e) { /* health is best effort; the run path still checks it */ }
  }

  if (!skipGeoChecks) {
    if (!acc.city && !acc.metro) {
      blockers.push({ code: 'ACCOUNT_GEO_UNPINNED', waitMs: 0, message: 'account has no pinned city/metro' });
    }
  }
  let proxyGeo = null;
  if (px) {
    try { proxyGeo = require('../state/proxies').parseProxyGeo(px); } catch (e) { proxyGeo = null; }
  }
  if (!skipGeoChecks && acc.city && proxyGeo) {
    if (proxyGeo.country && String(proxyGeo.country).toLowerCase() !== 'us') {
      blockers.push({ code: 'PROXY_GEO_MISMATCH', waitMs: 0, message: `proxy country is ${proxyGeo.country}, not us` });
    } else {
      const accountState = stateOfCity(acc.city);
      let proxyState = proxyGeo.state || null;
      if (!proxyState && proxyGeo.city) {
        const pm = findMetro(proxyGeo.city);
        proxyState = pm ? pm.state : null;
      }
      if (proxyState && accountState && !sameRegion(accountState, proxyState)) {
        blockers.push({
          code: 'PROXY_GEO_MISMATCH', waitMs: 0,
          message: `proxy state ${proxyState} conflicts with account metro ${accountState} (${acc.city})`,
        });
      } else if (!proxyState && (!proxyGeo.city || proxyGeo.country)) {
        // Country-only metadata is not proof of a mismatch.
        if (acc.city && proxyGeo.country) warnings.push('proxy_country_only');
      }
    }
  }

  const allowShared = !!(cfg && cfg.observer && cfg.observer.allowSharedGateway);
  if (!allowShared && px && px.host && !require('net').isIP(String(px.host))) {
    let obsPool = observerPool || null;
    if (!obsPool && cfg && cfg.observer) obsPool = loadProxyPool(cfg.observer.proxyPoolPath);
    if (obsPool && typeof obsPool.all === 'function') {
      const host = String(px.host).toLowerCase();
      const overlap = obsPool.all().some(o => String(o.host || '').toLowerCase() === host);
      if (overlap) {
        blockers.push({ code: 'OBSERVER_GATEWAY_OVERLAP', waitMs: 0, message: `posting gateway ${host} is also in the observer pool` });
      }
    }
  }

  const knownIp = String(exitIp || (acc.sticky_proxy_id && acc.last_ip) || (px && px.ip) || '').trim();
  // Validation-only runs never post to a target: a shared residential /24
  // across unrelated login checks is not a target-coupling signal and must not
  // block credential validation.
  const ipWait = skipIpGuard ? { blocked: false, waitMs: 0 } : ipCollisionWait({ cfg, bridge, account: acc, exitIp: knownIp, target, nowMs });
  if (ipWait.blocked) {
    blockers.push({ code: ipWait.reason, waitMs: ipWait.waitMs, message: `${ipWait.reason} (${knownIp})` });
  }

  if (blockers.length && log && typeof log.warn === 'function') {
    log.warn('infra_gate_blocked', {
      account: acc.email, city: acc.city, proxy: px && px.key,
      blockers: blockers.map(b => b.code),
    });
  }
  return { ok: blockers.length === 0, blockers, warnings, proxyGeo, exitIp: knownIp || null, proxy: px || null };
}

function accountCooldownMs(cfg, email) {
  return Math.round(accountGapHours((cfg && cfg.seed) || {}, email) * 3600e3);
}

function targetCooldownMs(cfg, reviewCount, alias) {
  return Math.round(targetGapHours((cfg && cfg.seed) || {}, reviewCount, `target:${alias}`) * 3600e3);
}

function sameArea(aCity, tCity) {
  if (!aCity || !tCity) return false;
  const ka = placeKey(aCity);
  const kt = placeKey(tCity);
  return !!ka && ka === kt;
}

function sameState(aCity, tCity) {
  if (!aCity || !tCity) return false;
  const a = stateOfCity(aCity);
  const t = stateOfCity(tCity);
  return !!(a && t && a === t);
}

function metroState(city) {
  return stateOfCity(city);
}

// Hours shape: { open, close, days } (legacy) or
// { periods: [{ day, open, close }] } for split shifts and overnight spans
// (close < open means the shift crosses midnight, measured modulo 24h).
function normPeriod(p) {
  const day = Number(p && p.day);
  const open = Number(p && p.open);
  const close = Number(p && p.close);
  if (!Number.isFinite(day) || day < 0 || day > 6) return null;
  if (!Number.isFinite(open) || !Number.isFinite(close) || open === close) return null;
  if (open < 0 || open > 24 || close < 0 || close > 24) return null;
  return { day, open, close, overnight: close < open };
}

function parseHours(json) {
  if (!json) return null;
  try {
    const h = typeof json === 'string' ? JSON.parse(json) : json;
    if (!h || typeof h !== 'object') return null;
    if (Array.isArray(h.periods) && h.periods.length) {
      const periods = h.periods.map(normPeriod).filter(Boolean);
      if (!periods.length) return null;
      const days = [...new Set(periods.map(p => p.day))].sort((a, b) => a - b);
      const open = Math.min(...periods.map(p => p.open));
      const close = Math.max(...periods.map(p => (p.overnight ? 24 : p.close)));
      return { open, close: Math.max(open + 1, close), days, periods };
    }
    const open = Number(h.open);
    const close = Number(h.close);
    if (!Number.isFinite(open) || !Number.isFinite(close) || close === open) return null;
    // Overnight legacy shape: close < open is legal (18:00-02:00).
    const days = Array.isArray(h.days) && h.days.length ? h.days.map(Number).filter(n => n >= 0 && n <= 6) : [0, 1, 2, 3, 4, 5, 6];
    return { open, close: close < open ? 24 : close, days, overnight: close < open, rawClose: close };
  } catch (e) { return null; }
}

// ---- circadian policy -----------------------------------------------------
// Local wall clock in the account's IANA timezone. Never throws on a bad tz:
// a wrong timezone must not take the worker down.
function localParts(ms, tz) {
  const t = Number(ms || Date.now());
  const zone = String(tz || '').trim() || 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hour12: false, hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(t));
    const get = k => Number((parts.find(p => p.type === k) || {}).value);
    return { hour: get('hour') % 24, minute: get('minute') };
  } catch (e) {
    const d = new Date(t);
    return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
  }
}

function activeWindow(cfg) {
  const a = (cfg && cfg.policy && cfg.policy.activeHours) || {};
  const enabled = a.enabled !== false && process.env.AGENT_IGNORE_ACTIVE_HOURS !== '1';
  const start = Number.isFinite(Number(a.start)) ? Number(a.start) : 8.5;
  const end = Number.isFinite(Number(a.end)) ? Number(a.end) : 22;
  return { enabled, start, end };
}

// Milliseconds until the next active window in the account's timezone.
// 0 means "allowed now". Handles wrap-around nights (start > end) too.
/**
 * @param {{ cfg?: any, tz?: string, nowMs?: number, seed?: string }} [opts]
 */
function activeHoursWait({ cfg, tz, nowMs, seed } = {}) {
  const w = activeWindow(cfg);
  if (!w.enabled) return 0;
  const { hour, minute } = localParts(nowMs, tz);
  const cur = hour + minute / 60;
  if (cur >= w.start && cur < w.end) return 0;
  let ahead = w.start - cur;
  if (ahead <= 0) ahead += 24;
  let waitMs = Math.round(ahead * 3600e3);
  // Midnight seeding used to make every item fire at 08:30:00 sharp. Spread
  // the opening by a deterministic 0-75 minutes per item/account pair, while
  // always staying inside the active window.
  if (seed) {
    const winHours = w.end > w.start ? w.end - w.start : (24 - w.start + w.end);
    const maxExtra = Math.max(0, winHours * 3600e3 - 60e3);
    const extra = Math.min(maxExtra, Math.round(hashUnit('morning:' + seed) * 75 * 60e3));
    waitMs += extra;
  }
  return waitMs;
}

// Text is checked once, with one threshold, at seed and again before submit.
function checkText(text) {
  const s = String(text == null ? '' : text).trim();
  if (s.length < MIN_TEXT) return { ok: false, reason: `text_too_short:${s.length}<${MIN_TEXT}` };
  return { ok: true };
}

function cooldownWait(lastAt, cooldownMs, nowMs) {
  const last = Number(lastAt || 0);
  if (!last) return 0;
  return Math.max(0, last + Math.max(0, Number(cooldownMs) || 0) - Number(nowMs || Date.now()));
}

// Rolling 7-day cap: the Nth most recent ACTION_DONE must age out before the
// account may post again. This is the only place the cap is computed, so seed
// and action agree even when a submission fails after the slot was reserved.
/**
 * @param {{ bridge: any, email: string, nowMs?: number, cap?: number, windowMs?: number }} opts
 */
/**
 * @param {{ bridge: any, email: string, nowMs?: number, cap?: number, windowMs?: number }} opts
 */
function accountWeeklyWait({ bridge, email, nowMs, cap, windowMs }) {
  const limit = Math.max(1, Number(cap == null ? 3 : cap));
  const span = Math.max(86400e3, Number(windowMs || 7 * 86400e3));
  if (!bridge || !bridge.db || !email) return 0;
  const t = Number(nowMs || Date.now());
  const posts = new Map();
  const keep = (target, at) => {
    if (!target || !Number.isFinite(at) || at < t - span) return;
    const key = String(target);
    const prev = posts.get(key);
    posts.set(key, prev == null ? at : Math.min(prev, at));
  };
  try {
    const rows = bridge.db.prepare(
      "SELECT target, posted_at FROM review_history WHERE account=? AND verdict='created' AND posted_at>=?",
    ).all(String(email), t - span);
    for (const r of rows) keep(r.target, Number(r.posted_at));
  } catch (e) { /* pre-v11 */ }
  try {
    const rows = bridge.db.prepare(
      "SELECT target, updated_at, result_json FROM items WHERE account=? AND state='DONE' AND updated_at>=?",
    ).all(String(email), t - span);
    for (const r of rows) {
      let verdict = 'created';
      try { verdict = (JSON.parse(r.result_json || '{}').verdict) || 'created'; } catch (e) { verdict = 'created'; }
      if (verdict === 'already') continue;
      keep(r.target, Number(r.updated_at));
    }
  } catch (e) { /* items may be archived */ }
  if (posts.size < limit) return 0;
  const times = [...posts.values()].sort((a, b) => a - b);
  const boundary = Number(times[times.length - limit]) || 0;
  return Math.max(0, boundary + span - t);
}

// Rolling 7-day creation cap per target, so a small business never receives a
// burst of reviews in one week (the pattern T+14/T+30 audits look for).
function targetCreatedPosts(bridge, targetAlias, t, span) {
  const posts = new Map();
  const keep = (account, at) => {
    if (!account || !Number.isFinite(at) || at < t - span) return;
    const key = String(account);
    const prev = posts.get(key);
    posts.set(key, prev == null ? at : Math.min(prev, at));
  };
  try {
    const rows = bridge.db.prepare(
      "SELECT account, target, posted_at FROM review_history WHERE target=? AND verdict='created' AND posted_at>=?",
    ).all(targetAlias, t - span);
    for (const r of rows) keep(r.account, Number(r.posted_at));
  } catch (e) { /* pre-v11 */ }
  try {
    const rows = bridge.db.prepare(
      "SELECT account, target, updated_at, result_json FROM items WHERE target=? AND state='DONE' AND updated_at>=?",
    ).all(targetAlias, t - span);
    for (const r of rows) {
      let verdict = 'created';
      try { verdict = (JSON.parse(r.result_json || '{}').verdict) || 'created'; } catch (e) { verdict = 'created'; }
      if (verdict === 'already') continue;
      keep(r.account, Number(r.updated_at));
    }
  } catch (e) { /* items may be archived */ }
  return posts;
}

function waitForCap(posts, cap, span, t) {
  const limit = Math.max(1, Number(cap) || 1);
  if (posts.size < limit) return 0;
  const times = [...posts.values()].sort((a, b) => a - b);
  const boundary = Number(times[times.length - limit]) || 0;
  return Math.max(0, boundary + span - t);
}

function targetTier(rc, s) {
  if (!Number.isFinite(rc) || rc <= 0) return 'small';
  const smallMax = Number(s.targetSmallMax || 30);
  const mediumMax = Number(s.targetMediumMax || 150);
  if (rc < smallMax) return 'small';
  if (rc <= mediumMax) return 'medium';
  return 'large';
}

function targetWeeklyWait({ cfg, bridge, target, alias, nowMs }) {
  const t = Number(nowMs || Date.now());
  const span = 7 * 86400e3;
  const targetAlias = String(alias || (target && target.alias) || '');
  if (!bridge || !bridge.db || !targetAlias) return 0;
  const s = (cfg && cfg.seed) || {};
  const rc = Number(target && target.review_count);
  const tier = targetTier(rc, s);
  const cap = tier === 'small'
    ? Number(s.targetWeeklyCapSmall == null ? 2 : s.targetWeeklyCapSmall)
    : tier === 'medium'
      ? Number(s.targetWeeklyCapMedium == null ? 4 : s.targetWeeklyCapMedium)
      : Number(s.targetWeeklyCapLarge == null ? 7 : s.targetWeeklyCapLarge);
  return waitForCap(targetCreatedPosts(bridge, targetAlias, t, span), cap, span, t);
}

// v12.1: one target is limited by BOTH the 7-day cadence and a 30-day cap
// tiered by page size. The longest wait wins; callers use the same function
// in Seeder.plan and ExecuteEngine.preflight.
function targetVelocityWait({ cfg, bridge, target, alias, nowMs }) {
  const t = Number(nowMs || Date.now());
  const targetAlias = String(alias || (target && target.alias) || '');
  if (!bridge || !bridge.db || !targetAlias) return 0;
  const s = (cfg && cfg.seed) || {};
  const rc = Number(target && target.review_count);
  const weekly = targetWeeklyWait({ cfg, bridge, target, alias, nowMs: t });
  const monthSpan = Math.max(1, Number(s.targetMonthlyWindowDays == null ? 30 : s.targetMonthlyWindowDays)) * 86400e3;
  // Monthly tiers follow the v12.1 spec: 20-49 -> 1, 50-149 -> 2, >=150 -> 4.
  const monthlyTier = !Number.isFinite(rc) || rc < 50 ? 'small' : rc < 150 ? 'medium' : 'large';
  const monthlyCap = monthlyTier === 'small'
    ? Number(s.targetMonthlyCapSmall == null ? 1 : s.targetMonthlyCapSmall)
    : monthlyTier === 'medium'
      ? Number(s.targetMonthlyCapMedium == null ? 2 : s.targetMonthlyCapMedium)
      : Number(s.targetMonthlyCapLarge == null ? 4 : s.targetMonthlyCapLarge);
  const monthly = waitForCap(targetCreatedPosts(bridge, targetAlias, t, monthSpan), monthlyCap, monthSpan, t);
  return Math.max(weekly, monthly);
}

// Distinct encid count, never cohort rows: one review checked at D1/D3/D7 is
// still one filtered review.
function targetNrrSpikeCheck({ cfg, bridge, alias, nowMs }) {
  const t = Number(nowMs || Date.now());
  const targetAlias = String(alias || '');
  const out = { blocked: false, count: 0, waitMs: 0, reason: null };
  if (!bridge || !bridge.db || !targetAlias) return out;
  const s = (cfg && cfg.seed) || {};
  const days = Math.max(1, Number(s.targetNrrSpikeWindowDays == null ? 7 : s.targetNrrSpikeWindowDays));
  const threshold = Math.max(0, Number(s.targetNrrSpikeThreshold == null ? 2 : s.targetNrrSpikeThreshold));
  const since = t - days * 86400e3;
  try {
    const row = bridge.db.prepare(`
      SELECT COUNT(DISTINCT review_encid) AS n, MIN(checked_at) AS oldest
      FROM observer_checks
      WHERE business_alias=?
        AND checked_at IS NOT NULL AND checked_at>=?
        AND (bucket IN ('notRecommended','not_recommended')
             OR raw_status IN ('filtered','not_recommended','notRecommended'))
    `).get(targetAlias, since);
    const count = Number(row && row.n || 0);
    if (count > threshold) {
      const oldest = Number(row && row.oldest || t);
      return {
        blocked: true, count, reason: 'TARGET_NRR_SPIKE',
        waitMs: Math.max(1000, oldest + days * 86400e3 - t),
      };
    }
    return { ...out, count };
  } catch (e) { return out; }
}

// Both engines read the same clock sources: last_action_at is written when a
// slot is consumed, last_review_at when a review lands. Taking the maximum keeps
// a failed submit from granting an early second attempt.
/** @param {{ cfg?: any, account?: any }} [opts] */
function accountWeeklyCapFor({ cfg, account } = {}) {
  const s = (cfg && cfg.seed) || {};
  const rc = Number(account && account.review_count || 0);
  const age = Number(account && account.age_days || 0);
  const thin = rc < 5 || (age > 0 && age < 180);
  const cap = thin
    ? Number(s.accountWeeklyCapThin == null ? 2 : s.accountWeeklyCapThin)
    : Number(s.accountWeeklyCap == null ? 3 : s.accountWeeklyCap);
  return Math.max(1, cap);
}

// A single filtered review is not a ban, but it is a real warning: thin
// accounts rest 14 days, seasoned ones 5. Two distinct filtered reviews are
// handled by Observer as a hard quarantine.
/** @param {{ cfg?: any, bridge?: any, account?: any, nowMs?: number }} [opts] */
function accountNrRestWait({ cfg, bridge, account, nowMs } = {}) {
  if (!bridge || !bridge.db || !account || !account.email) return 0;
  const t = Number(nowMs || Date.now());
  let at = 0;
  try {
    const row = bridge.db.prepare(`
      SELECT MAX(oc.checked_at) AS at
      FROM observer_checks oc
      JOIN review_history h ON h.encid = oc.review_encid
      WHERE h.account=?
        AND oc.checked_at IS NOT NULL
        AND (oc.bucket IN ('notRecommended','not_recommended')
             OR oc.raw_status IN ('filtered','not_recommended','notRecommended'))
    `).get(String(account.email));
    at = Number(row && row.at || 0);
  } catch (e) { return 0; }
  if (!at) return 0;
  const p = (cfg && cfg.policy) || {};
  const thin = Number(account.review_count || 0) < 5;
  const days = thin
    ? Number(p.nrSingleStrikeRestDaysThin == null ? 14 : p.nrSingleStrikeRestDaysThin)
    : Number(p.nrSingleStrikeRestDaysSeasoned == null ? 5 : p.nrSingleStrikeRestDaysSeasoned);
  return Math.max(0, at + Math.max(1, days) * 86400e3 - t);
}

function accountCooldownWait({ cfg, account, nowMs, bridge }) {
  const email = account && account.email;
  const t = Number(nowMs || Date.now());
  const last = Math.max(Number(account && account.last_action_at || 0), Number(account && account.last_review_at || 0));
  const interval = cooldownWait(last, accountCooldownMs(cfg, email), t);
  const weekly = accountWeeklyWait({
    bridge, email, nowMs: t,
    cap: accountWeeklyCapFor({ cfg, account }),
  });
  const nrRest = accountNrRestWait({ cfg, bridge, account, nowMs: t });
  return Math.max(interval, weekly, nrRest);
}

function targetCooldownWait({ cfg, target, alias, nowMs, bridge }) {
  const last = Number(target && target.last_action_at || 0);
  const base = cooldownWait(last, targetCooldownMs(cfg, target && target.review_count, alias), nowMs);
  if (!bridge) return base;
  const velocity = targetVelocityWait({ cfg, bridge, target, alias, nowMs });
  return Math.max(base, velocity);
}

// The single preflight. Returns blockers in priority order; `waitMs > 0` means
// the item may retry later, `waitMs === 0` means a human must fix it.
// Geo is a soft signal: a cross-metro item is allowed (warning), never blocked
// here — the seed decides the pairing, and the account keeps its own IP/tz.
/** @param {{ cfg?: any, account?: any, target?: any, alias?: string, text?: string, nowMs?: number, bridge?: any, allowSmallTarget?: boolean }} [opts] */
function preflight({ cfg, account, target, alias, text, nowMs, bridge, allowSmallTarget } = {}) {
  const t = Number(nowMs || Date.now());
  const blockers = [];
  const warnings = [];
  // Circadian guard: posting at 3am local is a fingerprint of a VN operator.
  const nightWait = activeHoursWait({ cfg, tz: account && account.tz, nowMs: t, seed: account && account.email && alias ? `${account.email}:${alias}` : undefined });
  if (nightWait > 0) {
    blockers.push({ code: 'ACTIVE_HOURS', waitMs: nightWait, message: 'outside the account timezone active window' });
  }
  const acc = account || {};
  if (!acc.email) blockers.push({ code: 'NO_ACCOUNT', waitMs: 0, message: 'account is missing' });
  else if (BLOCKED_STATE.test(String(acc.state || ''))) {
    blockers.push({ code: 'ACCOUNT_BLOCKED', waitMs: 0, message: `account state is ${acc.state}` });
  } else {
    if (!acc.city || !acc.tz || !acc.sticky_proxy_id) {
      blockers.push({ code: 'ACCOUNT_GEO_UNPINNED', waitMs: 0, message: 'account is missing city/tz/pinned proxy' });
    }
    const accWait = accountCooldownWait({ cfg, account: acc, nowMs: t, bridge });
    if (accWait > 0) blockers.push({ code: 'ACCOUNT_COOLDOWN', waitMs: accWait, message: 'account cooldown' });
  }

  const tg = target || {};
  if (!tg.biz) {
    blockers.push({ code: 'TARGET_NOT_ENRICHED', waitMs: 0, message: 'target has no biz encid' });
  } else {
    if (!tg.city) {
      // Hard blocker only when the operator opted in (Fusion configured). A
      // missing city is never silently treated as a match.
      if (cfg && cfg.seed && cfg.seed.requireTargetCity) {
        blockers.push({ code: 'TARGET_NO_CITY', waitMs: 0, message: 'target has no parsed city (seed.requireTargetCity)' });
      } else {
        warnings.push('missing_city');
      }
    }
    if (!parseHours(tg.hours_json)) warnings.push('missing_hours');
    const strictMetro = !!(cfg && cfg.seed && cfg.seed.requireSameMetro !== false);
    if (strictMetro) {
      if (!tg.city) {
        blockers.push({ code: 'METRO_MISMATCH', waitMs: 0, message: 'target has no city; cannot verify same-metro account pairing' });
      } else if (acc.city && !sameArea(acc.city, tg.city)) {
        blockers.push({ code: 'METRO_MISMATCH', waitMs: 0, message: `account metro ${acc.city} != target metro ${tg.city}` });
      }
    } else if (tg.city && acc.city && !sameArea(acc.city, tg.city)) warnings.push('cross_metro');

    const s = (cfg && cfg.seed) || {};
    const fragileMax = Number(s.fragileTargetMaxReviews == null ? 20 : s.fragileTargetMaxReviews);
    const rc = Number(tg.review_count || 0);
    if (s.blockFragileTargetsForThin !== false && rc < fragileMax) {
      const thinAccount = Number(acc.review_count || 0) < 5;
      const sameMetro = !!(acc.city && tg.city && sameArea(acc.city, tg.city));
      if (thinAccount || (!sameMetro && !allowSmallTarget)) {
        blockers.push({
          code: 'TARGET_TOO_SMALL', waitMs: 0,
          message: `target has ${rc} reviews; thin account or non-local pairing blocked (--allow-small-target to override)`,
        });
      }
    }
  }

  const nrr = targetNrrSpikeCheck({ cfg, bridge, alias, nowMs: t });
  if (nrr.blocked) {
    blockers.push({ code: 'TARGET_NRR_SPIKE', waitMs: nrr.waitMs, message: `${nrr.count} distinct filtered reviews in the window` });
  }

  const tWait = targetCooldownWait({ cfg, target: tg, alias, nowMs: t, bridge });
  if (tWait > 0) blockers.push({ code: 'TARGET_COOLDOWN', waitMs: tWait, message: 'target cooldown' });

  if (text != null) {
    const c = checkText(text);
    if (!c.ok) blockers.push({ code: 'NO_TEXT', waitMs: 0, message: c.reason });
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    retryAt: blockers.reduce((max, b) => Math.max(max, Number(b.waitMs) || 0), 0),
  };
}

// One SQL gate for all three graph rules. The target is skipped when it is a
// large page (>=100 reviews): sharing a popular restaurant is not a coupling
// signal. For smaller pages the same query checks overlap (<=2 shared small
// pages), the 72h lockstep and near-biclique link density.
function checkGraph(db, account, target, legacyData = null) {
  const alias = typeof target === 'string' ? target : (target && (target.alias || target.target));
  if (!db || !account || !alias) return { ok: false, wouldBlock: false, blockers: ['graph_missing_input'], warnings: [] };
  const row = typeof target === 'object' && target
    ? target
    : db.prepare('SELECT * FROM targets WHERE alias=?').get(String(alias));
  const reviewCount = Number(row && row.review_count || 0);
  if (reviewCount >= 100) {
    return { ok: true, wouldBlock: false, skipped: 'large_target', blockers: [], warnings: [] };
  }
  const small = reviewCount < 50;
  const since = now() - 72 * 3600e3;
  // review_history is permanent; items may be archived by clean. The graph must
  // see both or an old pair would become "new" again.
  let hasHistory = false;
  try { hasHistory = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_history'").get(); } catch (e) { hasHistory = false; }
  const histDone = hasHistory ? " UNION ALL SELECT account, target, posted_at AS updated_at FROM review_history" : '';
  const histActive = hasHistory ? " UNION ALL SELECT account, target, posted_at AS updated_at, 'DONE' AS state FROM review_history" : '';
  const DONE_PAIRS = `(SELECT account,target,updated_at FROM items WHERE state='DONE'${histDone})`;
  const ACTIVE_PAIRS = `(SELECT account,target,updated_at,state FROM items WHERE state IN ('DONE','RUNNING','PENDING')${histActive})`;
  let counts = { overlap: 0, lockstep: 0, k: 0 };
  try {
    counts = db.prepare(`
      WITH small_targets AS (
        SELECT alias FROM targets WHERE COALESCE(review_count, 0) < 50
      ),
      peers AS (
        SELECT i.account AS peer,
               COUNT(DISTINCT i.target) AS shared
        FROM ${DONE_PAIRS} i
        JOIN small_targets st ON st.alias = i.target
        WHERE i.account <> ?
          AND i.target IN (SELECT target FROM ${DONE_PAIRS} WHERE account = ?)
          AND i.target <> ?
        GROUP BY i.account
      ),
      lockstep AS (
        SELECT 1
        FROM ${DONE_PAIRS} mine
        JOIN ${DONE_PAIRS} peer ON peer.target = mine.target AND peer.account <> mine.account
        JOIN ${ACTIVE_PAIRS} now2 ON now2.account = peer.account AND now2.target = ?
        WHERE mine.account = ?
          AND mine.target <> ?
          AND mine.updated_at >= ?
          AND peer.updated_at >= ?
          AND now2.updated_at >= ?
        LIMIT 1
      )
      SELECT
        COALESCE((SELECT MAX(shared + CASE WHEN EXISTS (
          SELECT 1 FROM ${ACTIVE_PAIRS} t
          WHERE t.account = peers.peer AND t.target = ?
        ) THEN 1 ELSE 0 END) FROM peers), 0) AS overlap,
        (SELECT COUNT(*) FROM lockstep) AS lockstep,
        (SELECT COUNT(DISTINCT account) FROM ${ACTIVE_PAIRS}
          WHERE target = ?) AS k
    `).get(
      String(account), String(account), String(alias),
      String(alias), String(account), String(alias), since, since, since,
      String(alias),
      String(alias),
    ) || counts;
  } catch (e) {
    return { ok: false, wouldBlock: false, blockers: [`graph_query_failed:${String(e.message || e).slice(0, 80)}`], warnings: [] };
  }

  // Near-biclique: real link density of the account set S already on this alias.
  // k accounts -> k*(k-1)/2 possible pairs; a pair is "linked" when both accounts
  // also share at least one OTHER small page. A table with UNIQUE(account,target)
  // would make the naive ratio always 1.0, so density is computed from pairs.
  const k = Number(counts.k || 0);
  let linkedPairs = 0;
  let density = 0;
  if (k >= 3) {
    try {
      const r = db.prepare(`
        SELECT COUNT(*) AS pairs FROM (
          SELECT a.account AS u, b.account AS v
          FROM ${ACTIVE_PAIRS} a
          JOIN ${ACTIVE_PAIRS} b ON b.target = a.target AND b.account > a.account AND b.target <> ?
          JOIN targets t ON t.alias = a.target AND COALESCE(t.review_count, 0) < 50
          WHERE a.account IN (SELECT account FROM ${ACTIVE_PAIRS} WHERE target=?)
            AND b.account IN (SELECT account FROM ${ACTIVE_PAIRS} WHERE target=?)
          GROUP BY a.account, b.account
        )`).get(String(alias), String(alias), String(alias));
      linkedPairs = Number(r && r.pairs || 0);
    } catch (e) { linkedPairs = 0; }
    const possible = k * (k - 1) / 2;
    density = possible > 0 ? linkedPairs / possible : 0;
  }

  const blockers = [];
  const warnings = [];
  let overlap = Number(counts.overlap || 0);
  // Legacy stage history lives in RAM. Count each distinct small alias shared
  // with a peer exactly once (the alias under test is never part of "shared").
  const legacyReviews = Array.isArray(legacyData && legacyData.reviews) ? legacyData.reviews : [];
  if (legacyReviews.length && small) {
    const mine = new Set(
      legacyReviews.filter(r => String(r.email) === String(account)).map(r => String(r.alias)),
    );
    const byPeer = new Map();
    for (const r of legacyReviews) {
      if (!r || String(r.email) === String(account)) continue;
      const a = String(r.alias);
      if (a === String(alias) || !mine.has(a)) continue;
      const peer = String(r.email);
      if (!byPeer.has(peer)) byPeer.set(peer, new Set());
      byPeer.get(peer).add(a);
    }
    for (const [peer, shared] of byPeer) {
      const onTarget = legacyReviews.some(r => String(r.email) === peer && String(r.alias) === String(alias));
      overlap = Math.max(overlap, shared.size + (onTarget ? 1 : 0));
    }
  }
  if (small && overlap > 2) blockers.push(`overlap:${overlap}>2:small`);
  if (Number(counts.lockstep || 0) > 0) blockers.push('lockstep:72h');
  if (k >= 3 && density > 0.5) blockers.push(`density:${Math.round(density * 100) / 100}>0.5`);
  const wouldBlock = blockers.length > 0;
  return {
    ok: !wouldBlock,
    wouldBlock,
    alias: String(alias),
    reviewCount,
    small,
    deg: k,
    onAlias: k,
    linkedPairs,
    density,
    blockers,
    warnings,
  };
}

module.exports = {
  activeWindow, activeHoursWait, localParts,
  MIN_TEXT,
  BLOCKED_STATE,
  hashUnit, jitterHours, accountGapHours, targetGapHours,
  accountCooldownMs, targetCooldownMs, accountCooldownWait, accountWeeklyWait, targetCooldownWait, targetWeeklyWait,
  targetVelocityWait, targetNrrSpikeCheck, accountNrRestWait, accountWeeklyCapFor,
  sameArea, sameState, metroState, parseHours, checkText, preflight, checkGraph,
  subnet24Of, ipCollisionWait, preflightInfraGate, sameRegion, stateAbbrOf,
};

