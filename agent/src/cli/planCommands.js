'use strict';
// CLI surface kept after the v2 cleanup: account geo pins and the anonymous
// observer. Everything else (identity ledger, baseline, graph monitor, content
// guard, post-care calendar, effort ledger, rollout gates) was shadow code with
// its own tables; the single accounts table and policy.checkGraph replace it.

const fs = require('fs');
const path = require('path');
const { CODES, EXIT, AppError } = require('../core/errors');
const { sha1 } = require('../core/util');
const { Observer } = require('../engines/observer');
const { ProxyPool, parseProxyGeo } = require('../state/proxies');
const { deriveProfile, stateName, findMetro, stateOfCity } = require('../core/geo');

function ok(summary, data, next) {
  return { ok: true, code: CODES.OK, exit: EXIT.OK, summary, data, next: next || [] };
}

function bad(message, hint) {
  throw new AppError(CODES.USAGE_ERROR, message, hint ? { hint } : {});
}

function looksLikeProxy(s) {
  const v = String(s || '').trim();
  if (!v) return false;
  return /:\d+$/.test(v) || /^[a-z0-9]+:\/\//i.test(v) || /^[^:\s]+:[^:\s]+$/.test(v);
}

// Header CSV (email,city,proxy,ageDays,reviews,hiddenRate,social) or the legacy
// positional CSV without proxy.
function parseIdentityCsv(text) {
  const rows = [];
  const errors = [];
  let header = null;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cells = line.split(',').map(x => x.trim());
    if (!header && /^email$/i.test(cells[0])) { header = cells.map(c => c.toLowerCase()); continue; }
    const pick = (...names) => {
      for (const n of names) { const i = header.indexOf(n); if (i >= 0 && cells[i] !== undefined && cells[i] !== '') return cells[i]; }
      return undefined;
    };
    let row;
    if (header) {
      row = {
        email: pick('email'), city: pick('city'), proxy: pick('proxy'),
        ageDays: pick('agedays', 'age'), reviews: pick('reviews', 'reviewcount'),
        hiddenRate: pick('hiddenrate', 'hidden'), social: pick('social', 'socialedges'),
      };
    } else if (cells.length >= 7 && looksLikeProxy(cells[2])) {
      row = { email: cells[0], city: cells[1], proxy: cells[2], ageDays: cells[3], reviews: cells[4], hiddenRate: cells[5], social: cells[6] };
    } else {
      row = { email: cells[0], city: cells[1], proxy: null, ageDays: cells[2], reviews: cells[3], hiddenRate: cells[4], social: cells[5] };
    }
    if (!row.email || !row.email.includes('@')) { errors.push(`bad_email:${line.slice(0, 40)}`); continue; }
    rows.push(row);
  }
  return { rows, errors };
}

// Least-used healthy exit whose exit geo matches the account city/metro.
// Static state/city tokens are preferred (fast, offline, test-friendly); a
// country-only pool (GeoNode) is verified live through each exit up to 12 tries.
async function pickLeastUsedProxy(ctx, city, tz = null) {
  const file = ctx.cfg.proxiesFile;
  if (!file || !fs.existsSync(file)) return null;
  const pool = ProxyPool.fromFile(file);
  const usage = new Map();
  for (const a of ctx.bridge.db.prepare('SELECT sticky_proxy_id FROM accounts WHERE sticky_proxy_id IS NOT NULL').all()) {
    const id = String(a.sticky_proxy_id);
    usage.set(id, (usage.get(id) || 0) + 1);
  }
  const account = { city, metro: city, tz: tz || null };
  const { matchStatic, selectMatchingProxy } = require('../net/proxyMatch');
  const alive = pool.alive ? pool.alive() : pool.all();
  const staticMatches = alive.filter(px => {
    const m = matchStatic(px, account);
    return m.known && m.ok;
  });
  const rank = list => list.sort((a, b) => (
    (usage.get(a.key) || 0) - (usage.get(b.key) || 0)
    || pool.score(b) - pool.score(a)
    || String(a.key).localeCompare(String(b.key))
  ));
  if (staticMatches.length) return rank(staticMatches)[0];
  let exitGeo = null;
  try {
    const { createExitGeo } = require('../net/exitGeo');
    exitGeo = createExitGeo({ cfg: ctx.cfg, log: ctx.log, offline: false });
  } catch (e) { exitGeo = null; }
  if (!exitGeo) return null;
  try {
    const picked = await selectMatchingProxy({
      pool, exitGeo, account, forceLive: true, maxProbe: 12, usageOf: id => usage.get(id) || 0,
    });
    return picked ? picked.proxy : null;
  } finally {
    try { exitGeo.close(); } catch (e) { /* ignore */ }
  }
}

// Live verification of a pool proxy against a city/metro/tz. Static metadata
// that is present is authoritative (and rejects mismatches without network);
// country-only rows are checked through the exit itself.
async function verifyPinProxy(ctx, px, city, tz) {
  const { matchStatic, proxyMatchesAccountLive } = require('../net/proxyMatch');
  const account = { city, metro: city, tz: tz || null };
  const st = matchStatic(px, account);
  if (st.known) return st;
  let exitGeo = null;
  try {
    const { createExitGeo } = require('../net/exitGeo');
    exitGeo = createExitGeo({ cfg: ctx.cfg, log: ctx.log, offline: false });
  } catch (e) { return { ok: false, reason: 'exit_geo_unavailable' }; }
  try {
    return await proxyMatchesAccountLive(px, account, { exitGeo });
  } finally {
    try { exitGeo.close(); } catch (e) { /* ignore */ }
  }
}

function poolProxyByKey(ctx, key) {
  try {
    const file = ctx.cfg.proxiesFile;
    if (!file || !fs.existsSync(file)) return null;
    const pool = ProxyPool.fromFile(file);
    const all = pool.all ? pool.all() : [];
    return all.find(px => String(px.key) === String(key) || `${px.host}:${px.port}` === String(key)) || null;
  } catch (e) { return null; }
}

// Resolve --proxy through the pool so a bare host:port on a shared gateway is
// pinned to the row that actually matches --city. A clear geo contradiction is
// a usage error, not a silent cross-state pin.
function resolvePinProxy(ctx, value, city) {
  const raw = String(value || '').trim();
  const file = ctx.cfg.proxiesFile;
  if (!file || !fs.existsSync(file)) return { key: raw, session: null, resolved: false };
  let pool;
  try { pool = ProxyPool.fromFile(file); } catch (e) { return { key: raw, session: null, resolved: false }; }
  const all = pool.all ? pool.all() : [];
  let candidates = all.filter(px => String(px.key) === raw || `${px.host}:${px.port}` === raw);
  if (!candidates.length) return { key: raw, session: null, resolved: false };
  const metro = city ? findMetro(city) : null;
  const wantedState = String(stateName(metro ? metro.state : stateOfCity(city)) || '').toLowerCase().replace(/_/g, ' ') || null;
  if (wantedState) {
    const matching = candidates.filter(px => {
      const geo = parseProxyGeo(px);
      return !!(geo && String(geo.state || '').toLowerCase() === wantedState);
    });
    if (matching.length) return { key: matching[0].key, session: matching[0].u || null, resolved: true };
    // Only reject when at least one candidate carries a different, explicit
    // state. A pool row with no state token is unknown, not a contradiction.
    const known = candidates.map(px => parseProxyGeo(px)).find(g => g && g.state);
    if (known && known.state) {
      bad(`proxy ${raw} is in ${known.state}, not ${wantedState}`);
    }
  }
  return { key: candidates[0].key, session: candidates[0].u || null, resolved: true };
}

async function syncAccountGeo(ctx, row, isNew = false) {
  const email = String(row.email);
  const account = ctx.bridge.getAccount(email) || {};
  const hadPin = !!(account.metro || account.sticky_proxy_id);
  if (hadPin && !ctx.args.flags.repin) return { skipped: true, hadPin };
  if (!row.city) return { error: 'missing_city', hadPin };
  const p = deriveProfile({ city: row.city });
  if (!p.confident) return { error: `unknown_metro:${row.city}`, hadPin };
  let proxy = row.proxy;
  let proxySession = null;
  let autoPinned = false;
  if (!proxy && ctx.args.flags.autoPin && !hadPin) {
    const px = await pickLeastUsedProxy(ctx, p.city, p.tz);
    if (px) {
      proxy = px.key;
      proxySession = px.u || null;
      autoPinned = true;
    }
  } else if (proxy) {
    try {
      const resolved = resolvePinProxy(ctx, proxy, p.city);
      proxy = resolved.key;
      proxySession = resolved.session || null;
    } catch (e) {
      return { error: 'proxy_geo_mismatch', hadPin };
    }
    const px = poolProxyByKey(ctx, proxy);
    if (px) {
      const chk = await verifyPinProxy(ctx, px, p.city, p.tz);
      if (!chk.ok) return { error: `proxy_geo_mismatch:${chk.reason || ''}`, hadPin };
    }
  }
  const numOr = v => (v === undefined || v === null || v === '' ? undefined : Number(v));
  const patch = {
    email,
    city: p.city,
    metro: p.source === 'metro' ? p.city : null,
    tz: p.tz,
    locale: p.locale,
    profileDir: path.join(ctx.cfg.profiles.dir, sha1(email)),
    ageDays: hadPin ? undefined : numOr(row.ageDays),
    // A brand-new row defaults hidden_rate to 0.0, so `== null` is false even
    // though the CSV value was never applied. Use the explicit isNew flag for
    // fresh rows and keep the non-laundering rule for known accounts.
    hiddenRate: (isNew || account.hidden_rate == null) ? numOr(row.hiddenRate) : undefined,
    reviewCount: (isNew || Number(account.review_count || 0) <= 0) ? numOr(row.reviews) : undefined,
  };
  if (proxy) {
    patch.stickyProxyId = proxy;
    patch.proxySession = proxySession;
  }
  ctx.bridge.upsertAccount(patch);
  return { synced: true, hadPin, autoPinned };
}

async function cmdIdentity(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'summary';

  if (action === 'summary') {
    const counts = ctx.bridge.accountCounts();
    const rows = ctx.bridge.db.prepare('SELECT COUNT(*) n FROM accounts WHERE city IS NOT NULL AND tz IS NOT NULL AND sticky_proxy_id IS NOT NULL').get();
    return ok({ accounts: counts.total, valid: counts.valid, geoPinned: Number(rows.n || 0), mode: 'accounts' }, { ...counts, geoPinned: Number(rows.n || 0) });
  }

  if (action === 'capacity') {
    // Order-planning helper (read-only): how many valid accounts have geo
    // (city/tz) and a live-looking DB session, globally or in one target metro.
    const policy = require('../core/policy');
    const wantCity = f.city ? String(f.city).trim() : '';
    const hasSession = r => {
      try {
        const j = r.session_json ? JSON.parse(r.session_json) : null;
        return !!(j && Array.isArray(j.cookies) && j.cookies.some(c => (c.name === 'zss' || c.name === 'ys') && c.value));
      } catch (e) { return false; }
    };
    const rows = ctx.bridge.db.prepare("SELECT email,state,city,tz,locale,metro,sticky_proxy_id,review_count,age_days,class,session_json FROM accounts WHERE state='valid'").all();
    const hasGeo = r => !!(r.city && r.tz);
    const matched = rows.filter(r => hasGeo(r) && (!wantCity || policy.sameArea(r.city, wantCity)));
    const withSess = matched.filter(hasSession);
    const byCity = new Map();
    for (const r of rows.filter(x => hasGeo(x) && hasSession(x))) {
      const m = findMetro(r.city);
      const key = m ? m.city : String(r.city);
      const o = byCity.get(key) || { city: key, accounts: 0, withReviews: 0 };
      o.accounts++;
      if (Number(r.review_count || 0) > 0) o.withReviews++;
      byCity.set(key, o);
    }
    const topCities = [...byCity.values()].sort((a, b) => b.accounts - a.accounts || a.city.localeCompare(b.city)).slice(0, 20);
    const pinned = matched.filter(r => !!r.sticky_proxy_id).length;
    return ok(
      {
        action: 'capacity', city: wantCity || null,
        validGeo: matched.length, validGeoWithSession: withSess.length,
        withReviews: withSess.filter(r => Number(r.review_count || 0) > 0).length,
        pinned,
      },
      {
        city: wantCity || null,
        matchedGeo: matched.length,
        withSession: withSess.length,
        withReviews: withSess.filter(r => Number(r.review_count || 0) > 0).length,
        pinned,
        topCities,
        note: 'withSession counts DB session cookies only (Sheet column I fallback is not counted).',
      },
      ['node agent/bin/cli.js identity --action list --limit 50 --json'],
    );
  }

  if (action === 'list') {
    const rows = ctx.bridge.db.prepare('SELECT email,state,city,tz,locale,metro,sticky_proxy_id,review_count,age_days,hidden_rate,strikes,link_attempts,last_action_at,last_review_at FROM accounts ORDER BY email LIMIT ?')
      .all(Math.max(1, Number(f.limit || 50)));
    return ok({ accounts: rows.length, atRisk: rows.filter(r => Number(r.strikes || 0) > 0).length }, { rows });
  }

  if (action === 'show') {
    if (!f.email) bad('identity --action show requires --email');
    const account = ctx.bridge.getAccount(f.email);
    if (!account) return { ...ok({ found: 0, email: f.email }, { email: f.email, found: false }), ok: false, code: CODES.NO_ACCOUNT };
    return ok({ email: f.email, city: account.city, state: account.state }, { account });
  }

  if (action === 'pin') {
    if (!f.email) bad('identity --action pin requires --email');
    const current = ctx.bridge.getAccount(f.email) || {};
    if (f.city && !f.forceGeo && (current.metro || current.city)) {
      const locked = findMetro(current.metro || current.city);
      const next = findMetro(f.city);
      if (locked && next && locked.city !== next.city) {
        bad(`account geo is locked to ${current.metro || current.city}; pass --force-geo to override`);
      }
    }
    const patch = { email: f.email };
    if (f.city) {
      const p = deriveProfile({ city: f.city });
      if (!p.confident) bad(`unknown metro: ${f.city}`);
      patch.city = p.city;
      patch.metro = p.source === 'metro' ? p.city : null;
      patch.tz = f.tz || p.tz;
      patch.locale = p.locale;
    } else if (f.tz) patch.tz = f.tz;
    if (f.proxy) {
      const cur = ctx.bridge.getAccount(f.email) || {};
      const resolved = resolvePinProxy(ctx, f.proxy, patch.city || f.city);
      const cityEff = patch.city || cur.city || null;
      const tzEff = patch.tz || cur.tz || null;
      const pxObj = poolProxyByKey(ctx, resolved.key);
      if (pxObj && cityEff) {
        const chk = await verifyPinProxy(ctx, pxObj, cityEff, tzEff);
        if (!chk.ok) bad(`proxy ${String(f.proxy).slice(0, 60)} does not match account address/metro ${cityEff}: ${chk.reason || 'mismatch'}`);
      }
      patch.stickyProxyId = resolved.key;
      if (cur.sticky_proxy_id !== resolved.key || (resolved.session && resolved.session !== cur.proxy_session)) {
        patch.proxySession = resolved.session || null;
      }
    }
    if (f.ip) patch.lastIp = f.ip;
    if (f.age != null) patch.ageDays = f.age;
    if (f.reviews != null) patch.reviewCount = f.reviews;
    if (f.hidden != null) patch.hiddenRate = f.hidden;
    patch.profileDir = path.join(ctx.cfg.profiles.dir, sha1(f.email));
    const acc = ctx.bridge.upsertAccount(patch);
    return ok(
      { email: f.email, city: acc.city, tz: acc.tz, proxy: acc.sticky_proxy_id ? String(acc.sticky_proxy_id).replace(/:[^:]+$/, ':***') : null },
      { account: { email: acc.email, city: acc.city, tz: acc.tz, stickyProxyId: acc.sticky_proxy_id, profileDir: acc.profile_dir } },
      ['node agent/bin/cli.js identity --action show --email ' + f.email + ' --json'],
    );
  }

  if (action === 'unquarantine') {
    if (!f.email) bad('identity --action unquarantine requires --email');
    const account = ctx.bridge.getAccount(f.email);
    if (!account) return { ...ok({ found: 0, email: f.email }, { email: f.email, found: false }), ok: false, code: CODES.NO_ACCOUNT };
    const acc = ctx.bridge.upsertAccount({ email: f.email, state: 'valid', quarantinedAt: null });
    return ok(
      { email: f.email, state: acc.state },
      { account: { email: acc.email, state: acc.state, quarantinedAt: acc.quarantined_at || null } },
      ['node agent/bin/cli.js identity --action show --email ' + f.email + ' --json'],
    );
  }

  if (action === 'import') {
    const file = f.email;
    if (!file) bad('identity --action import requires --email <file.csv>');
    if (!fs.existsSync(file)) bad(`identity file not found: ${file}`);
    const { rows, errors } = parseIdentityCsv(fs.readFileSync(file, 'utf8'));
    const stats = { imported: 0, synced: 0, keptPin: 0, repinned: 0, autoPinned: 0 };
    for (const r of rows) {
      // CSV is a geo map, not a password file: create a pass-less account row
      // when missing, but never reset state/link_attempts/strikes/hidden_rate.
      const isNew = !ctx.bridge.getAccount(r.email);
      if (isNew) ctx.bridge.upsertAccount({ email: r.email, state: 'new' });
      stats.imported++;
      if (!r.city) continue;
      const out = await syncAccountGeo(ctx, r, isNew);
      if (out.error) { errors.push(`${r.email}:${out.error}`); continue; }
      if (out.skipped) { stats.keptPin++; continue; }
      stats.synced++;
      if (out.hadPin && f.repin) stats.repinned++;
      if (out.autoPinned) stats.autoPinned++;
    }
    return ok(
      { ...stats, errors: errors.length },
      { ...stats, errors: errors.slice(0, 10) },
      ['node agent/bin/cli.js identity --action summary --json'],
    );
  }

  return bad(`unknown identity action: ${action}`);
}

async function cmdObserve(ctx) {
  const f = ctx.args.flags;
  if (f.report) {
    const report = ctx.bridge.observerReport({ limit: f.limit || 20 });
    return ok({
      total: report.total,
      checked: report.checked,
      pending: report.pending,
      due: report.due,
      unknown: report.unknown,
      pagedOut: report.pagedOut,
      coveragePct: report.coveragePct,
      overallSurvivalPct: report.overallSurvivalPct,
      cohorts: report.byCohort.length,
    }, report, [
      'node agent/bin/cli.js observe --verify --limit 10 --json',
      'node agent/bin/cli.js status --json',
    ]);
  }
  const obs = new Observer({
    cfg: ctx.cfg, bridge: ctx.bridge, log: ctx.log,
    allowSharedGateway: !!f.allowSharedGateway,
  });
  try {
    if (f.enrich) {
      if (f.alias) {
        const row = /** @type {any} */ (await obs.enrichTarget(f.alias));
        return ok({
          alias: row.alias, complete: row.complete, city: row.city,
          source: row.source || 'none', citySource: row.citySource || 'none',
          hours: row.hours ? 'yes' : 'no',
        }, row, ['node agent/bin/cli.js observe --verify --limit 50 --json']);
      }
      const rows = await obs.enrichPending(f.limit || 10);
      const complete = rows.filter(r => r.complete).length;
      const bySource = {};
      for (const r of rows) bySource[r.source || 'none'] = (bySource[r.source || 'none'] || 0) + 1;
      return ok(
        { enriched: rows.length, complete, withCity: rows.filter(r => r.city).length, withHours: rows.filter(r => r.hours).length, bySource },
        { rows },
        ['node agent/bin/cli.js seed --dry-run --json'],
      );
    }
    if (f.verify) {
      const r = await obs.runDueChecks(f.limit || 50);
      return ok(r, r, ['node agent/bin/cli.js observe --verify --limit 50 --json']);
    }
    const st = ctx.bridge.observerStats();
    return ok(st, st, ['node agent/bin/cli.js observe --enrich --limit 10 --json', 'node agent/bin/cli.js observe --verify --limit 50 --json']);
  } finally {
    // Close only after every await above has settled. A setImmediate here would
    // tear down keep-alive sockets mid-request.
    try { await obs.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = { cmdIdentity, cmdObserve, parseIdentityCsv, pickLeastUsedProxy, resolvePinProxy };
