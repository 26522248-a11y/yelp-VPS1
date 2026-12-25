'use strict';
// Fast account enrichment tier: offline cookie geo + public user_details stats.
// No account login/cookie is ever sent to the public fetch. If any step fails,
// the caller may fall back to the existing validate/pipeline path.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { CODES, EXIT } = require('../core/errors');
const { now } = require('../core/util');
const { analyzeYelpCookies, geoFromCookieAnalysis } = require('../core/yelpCookieGeo');
const { maskEmail, parseSourceAccounts } = require('../precheck/run');

function maskTextEmail(e) {
  return maskEmail ? maskEmail(String(e || '')) : String(e || '');
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function firstMatch(text, regexes) {
  for (const re of regexes) {
    const m = re.exec(text);
    if (m) return m;
  }
  return null;
}

function numField(text, keys) {
  for (const key of keys) {
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = firstMatch(text, [
      new RegExp(`"${esc}"\\s*:\\s*"?(\\d+)`),
      new RegExp(`'${esc}'\\s*:\\s*"?(\\d+)`),
    ]);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function strField(text, keys) {
  for (const key of keys) {
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = firstMatch(text, [
      new RegExp(`"${esc}"\\s*:\\s*"([^"]*)"`),
      new RegExp(`'${esc}'\\s*:\\s*'([^']*)'`),
    ]);
    if (m && m[1] != null) {
      const v = decodeHtmlEntities(m[1]).trim();
      if (v) return v;
    }
  }
  return null;
}

// Parse the anonymous public profile page (/user_details?userid=...). Yelp
// embeds counters in several possible JSON blobs; keep several fallbacks and
// treat "nothing recognized" as a parse failure so callers fall back instead
// of overwriting real data with zeros.
function parsePublicProfileHtml(html, opts = {}) {
  const raw = String(html || '');
  if (!raw) throw new Error('empty_html');
  const text = decodeHtmlEntities(raw).replace(/\\"/g, '"');
  if (/captcha|unusual traffic|are you a robot|verify you are human/i.test(text) && !/"reviewCount"\s*:/i.test(text)) {
    throw new Error('challenge_page');
  }
  const reviews = numField(text, ['reviewCount', 'review_count', 'reviewsCount']);
  const friends = numField(text, ['friendCount', 'friendsCount', 'friend_count']);
  const photos = numField(text, ['photoCount', 'businessPhotoCount', 'photosCount', 'photo_count']);
  if (reviews === null && friends === null && photos === null) throw new Error('counts_not_found');

  const userId = opts.userId ? String(opts.userId) : null;
  const name = strField(text, ['displayName', 'name']);
  const displayLocation = strField(text, ['displayLocation', 'location', 'hometown']);
  let location = displayLocation;
  if (!location) {
    const city = strField(text, ['addressLocality', 'city']);
    const region = strField(text, ['addressRegion', 'state']);
    if (city || region) location = [city, region].filter(Boolean).join(', ');
  }
  const avatarMatch = firstMatch(text, [/"avatarUrl"\s*:\s*"(https?:[^"]+)"/, /class="photo-box-img"[^>]*src="([^"]+)"/]);
  const avatarUrl = avatarMatch ? avatarMatch[1] : null;
  const avatar = !!(avatarUrl && !/default|placeholder|anonymous/i.test(avatarUrl));
  const elite = /Elite\s+\d{4}/i.test(text) || /"eliteYear"\s*:\s*20\d{2}/.test(text);
  const profileUrl = userId ? `https://www.yelp.com/user_details?userid=${encodeURIComponent(userId)}` : null;

  return {
    reviews, friends, photos, name: name || null, location: location || null,
    avatar, elite, profileUrl,
    source: 'observer_public',
  };
}

function classifyProfile(profile) {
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
  return 'Tr\u1eafng';
}

function displayCurrentLocation(analysis, resolved) {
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

function displayInferredAddress(analysis) {
  const inf = (analysis && analysis.inferred) || {};
  const place = inf.primaryMetro || inf.primaryState || '';
  if (!place) return '';
  const st = inf.primaryState ? String(inf.primaryState) : '';
  if (st && !new RegExp(`(,|\\b)${st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(String(place))) return `${place}, ${st}`;
  return String(place);
}

function extractUserId(account) {
  const p = account && account.profile ? account.profile : null;
  const candidates = [
    p && p.profileUrl,
    p && p.publicProfile && p.publicProfile.profileUrl,
    account && account.profile_url,
  ];
  for (const c of candidates) {
    const m = /userid=([A-Za-z0-9_-]+)/.exec(String(c || ''));
    if (m) return m[1];
  }
  return null;
}

// A previously completed fast enrich leaves evidence on the account profile:
// the explicit marker for new runs, or publicSyncedAt (userId path) /
// geoProfile.resolved (geo-only path) for accounts enriched before the marker.
function isAlreadyEnriched(account) {
  if (!account) return false;
  const p = account.profile && typeof account.profile === 'object' ? account.profile : null;
  if (!p) return false;
  if (p.fastEnrichedAt) return true;
  if (extractUserId(account)) return !!(p.publicSyncedAt && p.profileUrl);
  return !!(p.geoProfile && p.geoProfile.resolved);
}

function validRowsFromLedger(ctx, opts = {}) {
  const runId = opts.runId ? String(opts.runId) : null;
  const email = opts.email ? String(opts.email).trim() : null;
  let rows;
  if (email) {
    if (runId) {
      rows = ctx.bridge.db.prepare("SELECT email, cookie_json, run_id, cookie_saved_at FROM precheck_results WHERE run_id=? AND lower(trim(email))=lower(trim(?)) AND verdict='valid' AND cookie_json IS NOT NULL ORDER BY id DESC").all(runId, email);
    } else {
      rows = ctx.bridge.db.prepare("SELECT email, cookie_json, run_id, cookie_saved_at FROM precheck_results WHERE lower(trim(email))=lower(trim(?)) AND verdict='valid' AND cookie_json IS NOT NULL ORDER BY id DESC LIMIT 1").all(email);
    }
  } else if (runId) {
    rows = ctx.bridge.db.prepare("SELECT email, cookie_json, run_id, cookie_saved_at FROM precheck_results WHERE run_id=? AND verdict='valid' AND cookie_json IS NOT NULL ORDER BY id").all(runId);
  } else {
    rows = ctx.bridge.db.prepare(`SELECT pr.email, pr.cookie_json, pr.run_id, pr.cookie_saved_at
      FROM precheck_results pr
      JOIN (SELECT lower(trim(email)) AS k, MAX(id) AS mid FROM precheck_results
            WHERE verdict='valid' AND cookie_json IS NOT NULL GROUP BY lower(trim(email))) x ON pr.id=x.mid
      ORDER BY pr.id DESC`).all();
  }
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = String(r.email || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ email: String(r.email).trim(), cookieJson: r.cookie_json, runId: r.run_id, cookieSavedAt: Number(r.cookie_saved_at || 0) });
  }
  return out;
}

function createPublicFetcher(ctx) {
  const { Observer } = require('../engines/observer');
  const obs = new Observer({ cfg: ctx.cfg, bridge: ctx.bridge, log: ctx.log || { info() {}, warn() {}, debug() {}, error() {} } });
  obs.init();
  let turn = 0;
  return {
    async fetchProfile(userId) {
      const o = obs._ctx(turn++);
      const adapter = obs.adapter;
      const res = await adapter._pool(o).request({
        method: 'GET',
        path: `/user_details?userid=${encodeURIComponent(userId)}`,
        headers: adapter._headers(o, {
          accept: 'text/html,application/xhtml+xml',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        }),
        timeoutMs: (ctx.cfg.timeouts && ctx.cfg.timeouts.profileMs) || 20000,
      });
      return { status: res.status, text: res.text };
    },
    async close() { try { if (typeof obs.close === 'function') await obs.close(); } catch (e) { /* ignore */ } },
  };
}

function runFallbackValidate(ctx, email, runId) {
  const root = ctx.root || path.resolve(__dirname, '..', '..', '..');
  const cli = path.join(root, 'agent', 'bin', 'cli.js');
  const args = [cli, 'validate', '--email', String(email), '--recheck', '--no-sheet', '--concurrency', '1', '--timeout-ms', '3600000', '--json'];
  if (runId) args.push('--precheck-run', String(runId));
  const r = spawnSync(process.execPath, args, {
    cwd: root, env: process.env, encoding: 'utf8', timeout: 3600000, maxBuffer: 32 * 1024 * 1024,
  });
  let json = null;
  try {
    const s = String(r.stdout || '');
    const i = s.indexOf('{"ok"');
    json = JSON.parse(i >= 0 ? s.slice(i) : s.trim());
  } catch (e) { json = null; }
  const row = json && json.data && Array.isArray(json.data.rows) ? json.data.rows[0] : null;
  return {
    ok: !!(json && json.ok),
    exit: r.status,
    verdict: row && row.verdict ? row.verdict : (json && json.ok ? 'valid' : 'error'),
    code: row && row.code ? row.code : (json && json.error ? json.error.code : null),
    reason: row && (row.reason || row.code) ? String(row.reason || row.code).slice(0, 160) : (json && json.error ? String(json.error.message || '').slice(0, 160) : null),
    summary: json && json.summary ? {
      total: json.summary.total, valid: json.summary.valid, invalid: json.summary.invalid,
      link: json.summary.link, error: json.summary.error, failed: json.summary.failed,
    } : null,
  };
}

/**
 * Fast account enrichment. Dependency injection is exposed for offline tests.
 */
async function runFastEnrich(ctx, opts = {}) {
  const f = opts.flags || {};
  const limit = Math.max(1, Number(f.limit || 10));
  const reveal = !!f.reveal;
  const noFallback = !!f.noFallback;
  const noSheet = !!f.noSheet;
  const dryRun = !!f.dryRun;
  const concurrency = Math.max(1, Math.min(50, Number(f.concurrency || f.workers || 1)));
  const fetchPublic = opts.deps && opts.deps.fetchPublic ? opts.deps.fetchPublic : null;
  const fallbackFn = opts.deps && opts.deps.runFallback ? opts.deps.runFallback : runFallbackValidate;
  const syncSheetFn = opts.deps && opts.deps.syncSheet ? opts.deps.syncSheet : null;

  // Precheck only writes the ledger; an optional source file lets fresh valid rows be
  // materialized in `accounts` (with their password) without opening Chrome. The file
  // is also the scope: only valid rows from that list are candidates.
  let sourcePass = null;
  let sourceKeys = null;
  if (f.accounts) {
    const parsed = parseSourceAccounts(String(f.accounts), {});
    sourcePass = new Map(parsed.rows.map(r => [r.key, r.pass]));
    sourceKeys = new Set(sourcePass.keys());
  }
  const ledgerCandidates = validRowsFromLedger(ctx, { runId: f.precheckRun, email: f.email });
  const skipped = { enriched: 0, outsideAccounts: 0 };
  const candidates = [];
  for (const cand of ledgerCandidates) {
    const key = String(cand.email || '').trim().toLowerCase();
    if (sourceKeys && !sourceKeys.has(key)) { skipped.outsideAccounts++; continue; }
    if (!f.refresh) {
      let acc = null;
      try { acc = ctx.bridge.getAccount(cand.email); } catch (e) { acc = null; }
      if (isAlreadyEnriched(acc)) { skipped.enriched++; continue; }
    }
    candidates.push(cand);
    if (candidates.length >= limit) break;
  }
  const refresh = !!f.refresh;
  const t0 = now();
  let fetcher = null;
  let fetcherError = null;
  if (!dryRun && !fetchPublic && candidates.length) {
    try { fetcher = createPublicFetcher(ctx); } catch (e) { fetcherError = String((e && e.message) || e).slice(0, 180); }
  }
  const getPublic = async (userId) => {
    if (fetchPublic) return fetchPublic(userId);
    if (fetcherError) throw new Error(`public_fetch_init_failed:${fetcherError}`);
    if (!fetcher) throw new Error('public_fetch_unavailable');
    const res = await fetcher.fetchProfile(userId);
    if (Number(res && res.status) === 429) throw new Error('public_rate_limited');
    if (Number(res && res.status) >= 400) throw new Error(`public_http_${res.status}`);
    return res.text;
  };

  const rows = new Array(candidates.length);
  const sheetEmails = [];
  let fastCount = 0;
  let fallbackCount = 0;
  let failedCount = 0;
  try {
    const processOne = async (cand, idx) => {
      const email = cand.email;
      const base = { email: reveal ? email : maskTextEmail(email) };
      if (dryRun) {
        rows[idx] = { ...base, tier: 'dry_run', ok: true, reason: null };
        return;
      }
      let tier = 'fast';
      let ok = false;
      let reason = null;
      let geoInfo = null;
      let pubInfo = null;
      try {
        let account = ctx.bridge.getAccount(email);
        if (!account) {
          const pass = sourcePass ? sourcePass.get(email.trim().toLowerCase()) : null;
          if (pass == null) throw new Error('account_missing');
          ctx.bridge.upsertAccount({ email, pass, state: 'valid' });
          account = ctx.bridge.getAccount(email);
        }
        if (!account) throw new Error('account_missing');
        let cookies = null;
        try { cookies = cand.cookieJson ? JSON.parse(cand.cookieJson) : null; } catch (e) { cookies = null; }
        if (!cookies) throw new Error('cookie_missing');
        // Persist the precheck cookie jar as the account session so the Sheet
        // "Phiên" column is filled without a login. A newer ledger capture
        // replaces an older/absent DB cookie; a fresher DB login wins.
        const curCookies = account.session && Array.isArray(account.session.cookies) ? account.session.cookies : null;
        const sessionSeedMod = require('../browser/sessionSeed');
        const ledgerAt = Number(cand.cookieSavedAt || 0);
        const curAt = Number(account.cookie_at || 0);
        const sameCookies = !!(curCookies && curCookies.length
          && sessionSeedMod.cookiesFingerprint(curCookies) === sessionSeedMod.cookiesFingerprint(Array.isArray(cookies) ? cookies : []));
        if (Array.isArray(cookies) && cookies.length && !sameCookies
            && (!curCookies || !curCookies.length || ledgerAt >= curAt)) {
          ctx.bridge.upsertAccount({
            email, session: { cookies, ua: null, ip: null, savedAt: new Date().toISOString() }, cookieAt: now(),
          });
          account = ctx.bridge.getAccount(email) || account;
        }
        const analysis = analyzeYelpCookies(cookies);
        const geo = geoFromCookieAnalysis(analysis);
        const geoOk = !!(geo && geo.ok);
        // Offline cookie geo and public stats are independent: fill whichever is
        // available without login. Fall back to validate only when both are missing.
        const userId = extractUserId(account);
        if (!geoOk && !userId) throw new Error(`geo_${(geo && geo.reason) || 'unresolved'}`);
        const currentLocation = geoOk ? displayCurrentLocation(analysis, geo) : '';
        const inferredAddress = geoOk ? displayInferredAddress(analysis) : '';
        geoInfo = geoOk ? {
          city: geo.city, state: geo.state, metro: geo.metro, tz: geo.tz,
          source: geo.source, confidence: geo.confidence,
          currentLocation, inferredAddress,
          inferredConfidence: analysis.inferred ? analysis.inferred.confidence : null,
          triage: analysis.triage ? analysis.triage.verdict : null,
          flags: analysis.triage ? analysis.triage.flags : [],
          browserTz: analysis.browserClock ? analysis.browserClock.ianaTz : null,
          gmtOffset: analysis.browserClock ? analysis.browserClock.gmtOffset : null,
        } : null;
        let pub = null;
        let note = null;
        if (userId) {
          const html = await getPublic(userId);
          pub = parsePublicProfileHtml(html, { userId });
          pubInfo = { reviews: pub.reviews, friends: pub.friends, photos: pub.photos, name: pub.name, location: pub.location, source: pub.source, userId: null };
        } else {
          note = 'no_user_id';
        }
        if (!geoOk) note = note || `geo_${(geo && geo.reason) || 'unresolved'}`;

        const prevProfile = (account.profile && typeof account.profile === 'object') ? account.profile : {};
        const merged = { ...prevProfile };
        if (pub) {
          if (pub.reviews !== null) merged.reviews = pub.reviews;
          if (pub.friends !== null) merged.friends = pub.friends;
          if (pub.photos !== null) merged.photos = pub.photos;
          if (pub.name) merged.name = pub.name;
          if (pub.location) merged.location = merged.location || pub.location;
          if (pub.avatar !== undefined) merged.avatar = pub.avatar;
          if (pub.elite !== undefined) merged.elite = pub.elite;
          merged.profileUrl = merged.profileUrl || pub.profileUrl;
          merged.source = 'observer_public';
          merged.publicSyncedAt = new Date().toISOString();
        } else {
          merged.source = merged.source || 'cookie_geo';
        }
        if (currentLocation) merged.currentLocation = currentLocation;
        if (inferredAddress) merged.inferredAddress = inferredAddress;
        if (geoOk) {
          merged.geoProfile = {
            ...analysis,
            resolved: { city: geo.city, state: geo.state, metro: geo.metro, tz: geo.tz, source: geo.source, expectedTz: geo.expectedTz || geo.tz },
            updatedAt: new Date().toISOString(),
          };
        }
        merged.fastEnrichedAt = new Date().toISOString();
        const bestAddress = account.home_address
          ? null
          : (geoOk
            ? (geo.source === 'cookie_location' && geo.homeCity && geo.state ? `${geo.homeCity}, ${geo.state}` : (geo.city || null))
            : (pub && pub.location ? pub.location : null));
        ctx.bridge.saveProfile(email, { profile: merged, homeAddress: bestAddress || undefined });
        const cls = classifyProfile(merged);
        const patch = { email };
        if (cls) patch.class = cls;
        if (geoOk) {
          if (!account.city) patch.city = geo.city;
          if (!account.state && geo.state) patch.state = geo.state;
          if (!account.metro && geo.metro) patch.metro = geo.metro;
          if (!account.tz) { patch.tz = geo.tz; patch.locale = geo.locale || 'en-US'; }
        }
        if (Object.keys(patch).length > 1) ctx.bridge.upsertAccount(patch);
        ok = true;
        reason = note;
        fastCount++;
        sheetEmails.push(email);
      } catch (e) {
        reason = String((e && e.message) || e).slice(0, 180);
      }

      if (!ok && !noFallback) {
        tier = 'fallback';
        const fb = await fallbackFn(ctx, email, cand.runId || (f.precheckRun ? String(f.precheckRun) : null));
        const fbOk = !!(fb && fb.ok);
        if (fbOk) { fallbackCount++; sheetEmails.push(email); } else failedCount++;
        ok = fbOk;
        rows[idx] = {
          ...base, tier, ok, reason,
          fallback: fb ? { ok: fb.ok, verdict: fb.verdict, code: fb.code, reason: fb.reason, summary: fb.summary } : null,
        };
        return;
      }
      if (!ok) failedCount++;
      rows[idx] = { ...base, tier, ok, reason, geo: geoInfo, publicProfile: pubInfo };
    };
    let nextIdx = 0;
    const worker = async () => {
      for (;;) {
        const i = nextIdx++;
        if (i >= candidates.length) return;
        await processOne(candidates[i], i);
      }
    };
    const n = Math.max(1, Math.min(concurrency, candidates.length || 1));
    await Promise.all(Array.from({ length: n }, () => worker()));
  } finally {
    if (fetcher) await fetcher.close();
  }

  let sheetSync = null;
  if (!dryRun && !noSheet && sheetEmails.length) {
    try {
      if (syncSheetFn) {
        sheetSync = await syncSheetFn(sheetEmails);
      } else {
        const sheetSyncMod = require('./sheetSync');
        const res = await sheetSyncMod.syncAccounts({
          cfg: ctx.cfg, bridge: ctx.bridge, emails: sheetEmails, append: true,
          includeAddress: true, log: ctx.log,
        });
        for (const email of res.synced || []) ctx.bridge.kvSet(`sheet:synced:${email}`, String(now()));
        sheetSync = {
          updated: res.updated, skipped: res.skipped, appended: res.appended,
          addressColumn: res.addressColumn, missing: res.missing || [],
        };
      }
    } catch (e) {
      sheetSync = { error: String((e && e.message) || e).slice(0, 200) };
    }
  }

  return {
    ok: failedCount === 0,
    code: failedCount === 0 ? CODES.OK : CODES.UNKNOWN_ERROR,
    exit: failedCount === 0 ? EXIT.OK : EXIT.CONFIG,
    summary: {
      mode: 'enrich-fast', precheckRunId: f.precheckRun || null,
      selected: candidates.length, fast: fastCount, fallback: fallbackCount, failed: failedCount,
      skippedEnriched: skipped.enriched, skippedOutsideAccounts: skipped.outsideAccounts, refresh,
      dryRun, concurrency, sheetSync, elapsedMs: now() - t0,
    },
    data: { rows, sheetSync },
    next: [
      'node agent/bin/cli.js profiles --sync-sheet --json',
      'node agent/bin/cli.js health --json',
    ],
  };
}

module.exports = {
  runFastEnrich, parsePublicProfileHtml, classifyProfile, extractUserId,
  validRowsFromLedger, createPublicFetcher, runFallbackValidate,
};
