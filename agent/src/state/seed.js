'use strict';
// Deterministic seeder. No network. It only pairs accounts and targets that are
// already enriched and geo-pinned:
//
//   target  : biz + city + hours_json  (from `observe --enrich`)
//   account : city + tz + sticky_proxy_id (from `identity pin`)
//
// Three hard rules replace the old gate soup:
//   1. dedupe          UNIQUE(account,target) + idem_key
//   2. dynamic cooldown shared policy (core/policy): account 48-96h, target
//                      48-72h / 24-36h / 12-24h by review_count
//   3. overlap guard   no account that already shares a completed target with
//                      another account which reviewed this target
//
// Anything that cannot be proven is skipped with a machine code, never guessed.

const fs = require('fs');
const { AppError, CODES } = require('../core/errors');
const { now, sha1, truncate } = require('../core/util');
const { Sampler } = require('../core/sample');
const { readLegacy } = require('./legacy');
const { idOf, idemOf } = require('./bridge');
const policy = require('../core/policy');

const { MIN_TEXT, sameArea, parseHours, jitterHours, targetGapHours, accountGapHours } = policy;

function parseAccountsFile(file) {
  if (!file) return [];
  if (!fs.existsSync(file)) throw new AppError(CODES.CONFIG_ERROR, `accounts file not found: ${file}`);
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf(':');
    if (i <= 0) continue;
    out.push({ email: s.slice(0, i).trim(), pass: s.slice(i + 1), state: 'new', class: null });
  }
  return out;
}

function aliasOf(line) {
  const m = String(line).match(/\/biz\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  return String(line).trim().split(/[\s,;]/)[0];
}

function parseTargetsFile(file, defaultText, defaultRating) {
  if (!file) return [];
  if (!fs.existsSync(file)) throw new AppError(CODES.CONFIG_ERROR, `targets file not found: ${file}`);
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const parts = s.split('|');
    const alias = aliasOf(parts[0]);
    if (!alias) continue;
    const need = Math.max(1, Number(parts[1] || 1) || 1);
    const rawRating = parts[2] != null && parts[2] !== '' ? parts[2] : (defaultRating != null ? defaultRating : 5);
    const emptyAutoCell = parts.length >= 4 && defaultRating == null && (parts[2] == null || String(parts[2]).trim() === '');
    const rating = (emptyAutoCell || String(rawRating).toLowerCase() === 'auto')
      ? 'auto'
      : Math.max(1, Math.min(5, Number(rawRating) || 5));
    const text = parts.length >= 4 ? parts.slice(3).join('|').trim() : String(defaultText || '').trim();
    out.push({
      id: `q_${alias}`,
      alias,
      url: /^https?:/.test(s) ? s : `https://www.yelp.com/biz/${alias}`,
      name: '',
      need,
      done: 0,
      rating,
      texts: text ? [{ text, rating, owner: true }] : [],
      priority: '',
      status: 'pending',
    });
  }
  return out;
}

function mergeQueue(a, b) {
  const out = new Map();
  for (const q of a) out.set(q.alias, { ...q, texts: (q.texts || []).slice() });
  for (const q of b) {
    const cur = out.get(q.alias);
    if (!cur) { out.set(q.alias, q); continue; }
    const texts = [...(cur.texts || []), ...(q.texts || [])];
    out.set(q.alias, { ...cur, ...q, need: Math.max(cur.need || 1, q.need || 1), texts });
  }
  return [...out.values()];
}

function hashText(t) { return sha1(String(t).trim()); }

// Deterministic 60/40 draw for --rating auto. Never returns 3: an explicit 3
// is an operator decision, not a default.
/** @param {{ cfg?: any, account?: string, alias?: string }} [opts] */
function pickAutoRating({ cfg, account, alias } = {}) {
  const w = (cfg && cfg.seed && cfg.seed.autoRatingWeights) || { 4: 0.6, 5: 0.4 };
  const entries = [4, 5].map(k => [k, Math.max(0, Number(w[k] || 0))]).filter(([, v]) => v > 0);
  if (!entries.length) return 5;
  const total = entries.reduce((n, [, v]) => n + v, 0);
  const u = policy.hashUnit(`rating:${account || ''}:${alias || ''}`) * total;
  let acc = 0;
  for (const [rating, weight] of entries) {
    acc += weight;
    if (u < acc) return rating;
  }
  return entries[entries.length - 1][0];
}

// One-line job: `--alias A --text B` builds the same queue row a targets file
// would, so a single review no longer needs a temporary file.
function inlineTarget(alias, text, rating) {
  const auto = String(rating).toLowerCase() === 'auto';
  const r = auto ? 'auto' : Math.max(1, Math.min(5, Number(rating) || 5));
  return {
    id: `q_${alias}`,
    alias,
    url: `https://www.yelp.com/biz/${alias}`,
    name: '',
    need: 1,
    done: 0,
    rating: r,
    texts: text ? [{ text: String(text), rating: r, owner: true }] : [],
    priority: '',
    status: 'pending',
    // A one-shot `post`/`seed --alias` always schedules a NEW review with an
    // account that has not reviewed this alias yet, even when the alias already
    // has a DONE review from another account.
    incremental: true,
  };
}

class Seeder {
  constructor(opts) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {} };
    this.seedCfg = (opts.cfg && opts.cfg.seed) || {};
    this.observer = opts.observer || null;
  }

  // Lazy enrich: a seed run may fetch a target that is missing or incomplete so
  // the operator does not have to remember a separate `observe --enrich` step.
  // Network failures never throw here; they are returned so the CLI can print a
  // precise reason. `--no-auto-enrich` and `--offline` disable this entirely.
  async autoEnrich(opts = {}) {
    const result = { checked: 0, enriched: 0, rows: [] };
    if (!this.observer || opts.autoEnrich === false || opts.offline) return result;
    const aliases = new Set(opts.aliases || []);
    for (const q of (opts.targets || [])) if (q && q.alias) aliases.add(q.alias);
    const missing = [];
    for (const alias of aliases) {
      const row = this.bridge.getTarget(alias);
      if (row && row.biz && row.city) continue;
      missing.push(alias);
    }
    result.checked = missing.length;
    if (!missing.length) return result;
    // One batched call: enrichMany reuses one exit per worker and issues one
    // resolve + one feed request per chunk instead of one round-trip per alias.
    let rows = [];
    try {
      rows = await this.observer.enrichMany(missing);
    } catch (e) {
      rows = missing.map(alias => ({ alias, complete: false, error: String((e && e.message) || e).slice(0, 160) }));
    }
    const byAlias = new Map((rows || []).map(r => [String(r && r.alias), r]));
    for (const alias of missing) {
      const out = byAlias.get(alias);
      result.rows.push({
        alias,
        complete: !!(out && out.complete),
        error: (out && out.error) || (out ? null : 'not_found'),
        source: (out && out.source) || null,
      });
      if (out && out.complete) result.enriched++;
    }
    return result;
  }

  // Cross-metro budget: one completed out-of-metro review per account. Unknown
  // account state counts as used so an unprovable geo can never go cross.
  _crossMetroDone(email) {
    const acc = this.bridge.getAccount(email);
    const home = policy.metroState(acc && acc.city);
    if (!home) return 1;
    try {
      // history is permanent while items are archived after 30 days: a
      // cross-metro review must not become "unused" again when its row ages out.
      // UNION on (target, city) dedupes the one review that exists in BOTH
      // tables while still counting two different targets in the same metro.
      const rows = this.bridge.db.prepare(`
        SELECT city FROM (
          SELECT i.target AS target, t.city AS city FROM items i JOIN targets t ON t.alias=i.target
          WHERE i.account=? AND i.state='DONE'
          UNION
          SELECT h.target AS target, t.city AS city FROM review_history h JOIN targets t ON t.alias=h.target
          WHERE h.account=? AND h.verdict='created'
        )
      `).all(String(email), String(email));
      return rows.filter(r => { const st = policy.metroState(r.city); return st && st !== home; }).length;
    } catch (e) { return 1; }
  }

  // Same pair of accounts on two different businesses inside the lockstep
  // window is the "moved together" signature. All three graph rules now live in
  // core/policy.checkGraph.
  plan(opts = {}) {
    const fromLegacy = opts.fromLegacy !== false;
    const legacy = fromLegacy ? readLegacy(this.cfg.legacy.dir) : { source: 'none', accounts: [], queue: [], reviews: [] };
    const fileAccounts = parseAccountsFile(opts.accountsFile);
    const inline = Array.isArray(opts.inlineTargets) ? opts.inlineTargets : [];
    const fileTargets = inline.length
      ? [...parseTargetsFile(opts.targetsFile, opts.text, opts.rating), ...inline]
      : parseTargetsFile(opts.targetsFile, opts.text, opts.rating);

    // `--text auto`: the CLI generates one review per alias before planning and
    // passes the map in. It overrides any text parsed from the targets file, and
    // never merges: one alias, one generated review.
    if (opts.textsByAlias) {
      const map = opts.textsByAlias;
      const get = map instanceof Map ? (k => map.get(k)) : (k => map[k]);
      for (const q of fileTargets) {
        const hit = get(q.alias);
        const t = hit && (typeof hit === 'string' ? { text: hit } : hit);
        if (t && t.text) q.texts = [{ text: String(t.text), rating: Number(t.rating) || q.rating, owner: true }];
      }
    }
    // Pair-selection phase of `--text auto`: no LLM has run yet, but the seeder
    // still has to exercise every cooldown/geo/graph gate. A distinct long-enough
    // placeholder per needed slot keeps that selection honest without writing.
    if (opts.placeholderText) {
      const ph = String(opts.placeholderText);
      for (const q of fileTargets) {
        const n = Math.max(1, Number(q.need || 1));
        q.texts = Array.from({ length: n }, (_, i) => ({
          text: `${ph} [${q.alias}:${i}]`, rating: q.rating, owner: true,
        }));
      }
    }

    // Accounts are merged from three sources with different column names: the
    // SQLite table uses snake_case, legacy/file rows may use camelCase. Normalize
    // on read and only forward keys that actually carry a value, so a seed run
    // can never blank out real history (review_count, last_*, session_json).
    const accounts = new Map();
    for (const row of this.bridge.db.prepare('SELECT * FROM accounts').all()) accounts.set(row.email, { ...row });
    for (const a of legacy.accounts) {
      const cur = accounts.get(a.email) || {};
      accounts.set(a.email, { ...cur, ...a, email: a.email, pass: a.pass || cur.pass, state: a.state || cur.state || 'new' });
    }
    for (const a of fileAccounts) {
      const cur = accounts.get(a.email) || {};
      accounts.set(a.email, { ...cur, email: a.email, pass: a.pass, state: cur.state || 'new', class: cur.class || null });
    }
    if (opts.accountsOnly && fileAccounts.length) {
      const allow = new Set(fileAccounts.map(a => a.email));
      for (const email of [...accounts.keys()]) if (!allow.has(email)) accounts.delete(email);
    }

    const queue = opts.onlyTargets ? fileTargets : mergeQueue(legacy.queue, fileTargets);
    const live = queue.filter(q => !/paus|done|xong|táº¡m dá»«ng/i.test(String(q.status || '')));
    const limit = opts.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(Number(opts.limit || this.cfg.limits.default), this.cfg.limits.reconMax));
    const existing = this.bridge.existingKeys();

    // Persist account/target identity rows first: planning reads geo columns from
    // the same tables the action engine will use. Dry-run never writes.
    if (!opts.dryRun) {
      const both = (row, snake, camel) => (row[snake] !== undefined ? row[snake] : row[camel]);
      for (const a of accounts.values()) {
        if (!a.pass) continue;
        const state = String(a.state || '');
        this.bridge.upsertAccount({
          email: a.email,
          pass: a.pass,
          // Seeding is job loading, not an unlock: a blocked account keeps its
          // block until an explicit retry-dead/identity action clears it.
          // `quarantined` is sticky here: a seed run must never launder a
          // filtered account back to `valid` (only unquarantine does that).
          state: /dead|banned|closed|removed|needs_email|quarantined/i.test(state) ? state
            : (state === 'new' ? 'new' : 'valid'),
          class: a.class !== undefined ? a.class : undefined,
          // DB rows keep their session_json; only a genuinely new session from
          // the legacy source is forwarded (undefined => bridge keeps current).
          session: a.session,
          lastLoginAt: both(a, 'last_login_at', 'lastLoginAt'),
          lastIp: both(a, 'last_ip', 'lastIp'),
          reviewCount: both(a, 'review_count', 'reviewCount'),
          lastReviewAt: both(a, 'last_review_at', 'lastReviewAt'),
          city: a.city, tz: a.tz, locale: a.locale,
          stickyProxyId: both(a, 'sticky_proxy_id', 'stickyProxyId'),
          profileDir: both(a, 'profile_dir', 'profileDir'),
          ageDays: both(a, 'age_days', 'ageDays'),
          hiddenRate: both(a, 'hidden_rate', 'hiddenRate'),
        });
      }
      for (const q of live) this.bridge.upsertTarget({ alias: q.alias, name: q.name || undefined });
    }

    const targets = new Map();
    for (const row of this.bridge.db.prepare('SELECT * FROM targets').all()) targets.set(row.alias, row);

    const usedAccounts = new Map();
    const usedTexts = new Set();
    const bridgeDone = new Map();
    // Quota counts only reviews that actually created a post. An already-result
    // result locks the pair (dedupe) but must never consume need - done.
    for (const row of this.bridge.db.prepare("SELECT target, account, state, payload_json, result_json FROM items").all()) {
      let res = null;
      try { res = row.result_json ? JSON.parse(row.result_json) : null; } catch (e) { res = null; }
      const verdict = (res && res.verdict) || 'created';
      if (row.state === 'DONE' && verdict !== 'already') bridgeDone.set(row.target, (bridgeDone.get(row.target) || 0) + 1);
      usedAccounts.set(`${row.target}\u0000${row.account}`, true);
      let p = null;
      try { p = row.payload_json ? JSON.parse(row.payload_json) : null; } catch (e) { p = null; }
      if (p && p.text) usedTexts.add(`${row.target}\u0000${hashText(p.text)}`);
    }
    // Permanent history: created rows add to the quota, both verdicts lock pairs.
    const hist = (typeof this.bridge.historyPairs === 'function') ? this.bridge.historyPairs() : { pairs: new Set(), createdByTarget: new Map() };
    for (const [target, n] of hist.createdByTarget) bridgeDone.set(target, Math.max(bridgeDone.get(target) || 0, Number(n) || 0));
    for (const key of hist.pairs) usedAccounts.set(key, true);
    const reviewed = new Set();
    for (const r of legacy.reviews || []) if (!/deleted|removed/i.test(String(r.state))) reviewed.add(`${r.alias}\u0000${r.email}`);
    for (const key of hist.pairs) reviewed.add(key);

    const skipped = {
      exists: 0, noText: 0, noAccount: 0, cooldown: 0,
      targetCooldown: 0, overlap: 0, graph: 0, lockstep: 0, notEnriched: 0, geoUnpinned: 0, cityMismatch: 0, noCity: 0,
      ipCollision: 0, targetTooSmall: 0, nrrSpike: 0,
    };

    const pool = [];
    for (const a of accounts.values()) {
      if (!a.email || !a.pass) continue;
      if (policy.BLOCKED_STATE.test(String(a.state || ''))) continue;
      // Same cooldown function the action engine calls; no second threshold.
      if (policy.accountCooldownWait({ cfg: this.cfg, account: a, nowMs: now(), bridge: this.bridge }) > 0) { skipped.cooldown++; continue; }
      // Managed posting driver (Nexium/GPMLogin) auto-pins a metro-matching
      // proxy at run time, so a valid account with city+tz does not need a
      // pre-existing sticky proxy.
      const managedNoPinOk = !this.cfg.offline && !!(this.cfg.posting && (this.cfg.posting.driver === 'nexium' || this.cfg.posting.driver === 'gpmlogin')) && /^valid$/i.test(String(a.state || ''));
      if (!a.city || !a.tz || (!a.sticky_proxy_id && !managedNoPinOk)) { skipped.geoUnpinned++; continue; }
      pool.push(a);
    }
    const validRank = a => (/valid/i.test(String(a.state || '')) ? 0 : 1);
    // Do NOT put the thinnest nick first: accounts with real history (higher
    // review_count / older) lead, so a fresh account never opens the queue.
    pool.sort((x, y) => (
      validRank(x) - validRank(y)
      || (Number(y.review_count || 0) - Number(x.review_count || 0))
      || (Number(y.age_days || 0) - Number(x.age_days || 0))
      || (Number(x.hidden_rate || 0) - Number(y.hidden_rate || 0))
      || (Number(x.last_action_at || 0) - Number(y.last_action_at || 0))
      || String(x.email).localeCompare(String(y.email))
    ));

    // Identity is just the accounts row now: city/tz/review_count/age_days are
    // read directly by the ranking and preflight below.

    if (opts.dryRun) {
      try { this.bridge.db.exec('BEGIN IMMEDIATE'); } catch (e) { /* already in a tx */ }
    }

    const items = [];
    const sample = [];
    const touchedTargets = new Set();
    const assignedAccounts = new Set();
    const assignedTexts = new Set();
    let textPool = 0;

    const allowCross = this.seedCfg.allowCrossMetro !== false;
    const crossDone = new Map();
    for (const a of pool) crossDone.set(a.email, this._crossMetroDone(a.email));

    for (const q of live) {
      const meta = targets.get(q.alias) || null;
      if (!meta || !meta.biz) { skipped.notEnriched += Math.max(1, Number(q.need || 1)); continue; }
      // Opt-in strict geo: a target with no city cannot be paired at all.
      if (this.seedCfg.requireTargetCity && !meta.city) { skipped.noCity = (skipped.noCity || 0) + Math.max(1, Number(q.need || 1)); continue; }

      const done = Math.max(Number(q.done) || 0, bridgeDone.get(q.alias) || 0);
      // Incremental one-shots always schedule `need` NEW reviews; file-based
      // queues keep the "top up to need" semantics.
      const left = q.incremental === true
        ? Math.max(1, Number(q.need || 1))
        : Math.max(0, Number(q.need || 1) - done);
      if (!left) continue;

      // Same target cooldown function the action engine calls.
      if (policy.targetCooldownWait({ cfg: this.cfg, target: meta, alias: q.alias, nowMs: now(), bridge: this.bridge }) > 0) { skipped.targetCooldown += left; continue; }
      const spike = policy.targetNrrSpikeCheck({ cfg: this.cfg, bridge: this.bridge, alias: q.alias, nowMs: now() });
      if (spike.blocked) { skipped.nrrSpike += left; continue; }

      const texts = (q.texts || [])
        .map(t => (typeof t === 'string' ? { text: t, rating: q.rating } : t))
        .filter(t => t && policy.checkText(t.text).ok)
        .filter(t => !usedTexts.has(`${q.alias}\u0000${hashText(t.text)}`) && !assignedTexts.has(hashText(t.text)));
      textPool += texts.length;
      if (!texts.length) { skipped.noText += left; continue; }

      // Geo is a preference, not a wall: metro first, then same state, then
      // cross-metro. Cross-metro is allowed once per account when enabled; the
      // account keeps its own pinned IP/timezone, never the business city.
      // A thin page (< fragileTargetMaxReviews) never receives an out-of-metro
      // account unless allowCrossMetroOnSmall is explicitly enabled: those are
      // the pages Yelp audits hardest at T+30.
      const strictMetro = this.seedCfg.requireSameMetro !== false;
      if (strictMetro && !meta.city) { skipped.noCity = (skipped.noCity || 0) + Math.max(1, Number(q.need || 1)); continue; }
      const fragile = Number(meta.review_count || 0) < Number(this.seedCfg.fragileTargetMaxReviews == null ? 20 : this.seedCfg.fragileTargetMaxReviews);
      const allowCrossSmall = this.seedCfg.allowCrossMetroOnSmall === true;
      const blockThin = this.seedCfg.blockFragileTargetsForThin !== false && fragile;
      const allowSmallTarget = opts.allowSmallTarget === true;
      const rankedBase = pool
        .filter(a => (
          !assignedAccounts.has(a.email)
          && !usedAccounts.has(`${q.alias}\u0000${a.email}`)
          && !reviewed.has(`${q.alias}\u0000${a.email}`)
        ))
        .map(a => {
          const rank = !meta.city ? 2 : (sameArea(a.city, meta.city) ? 0 : (policy.sameState(a.city, meta.city) ? 1 : 2));
          // Per-target IP scope: sharing a subnet with a review on a DIFFERENT
          // business is not a collision. Only the alias under test matters.
          const ipBlocked = policy.ipCollisionWait({
            cfg: this.cfg, bridge: this.bridge, account: a,
            exitIp: a.sticky_proxy_id ? a.last_ip : '', target: q.alias,
          }).blocked;
          return { a, rank, ipBlocked };
        })
        .filter(({ a, rank, ipBlocked }) => {
          if (ipBlocked) return false;
          if (blockThin && !allowSmallTarget) {
            // Thin page: only a seasoned same-metro account, unless the
            // operator explicitly allowed a small target for this run.
            if (Number(a.review_count || 0) < 5) return false;
            if (rank !== 0) return false;
          }
          // Strict metro rule: only accounts in the same metro as the target.
          if (strictMetro) return rank === 0;
          return rank < 2 || (allowCross && (!fragile || allowCrossSmall) && !assignedAccounts.has(a.email) && (crossDone.get(a.email) || 0) < 1);
        })
        .sort((x, y) => x.rank - y.rank);
      // Stratified weighted sampling: healthy/seasoned accounts lead, but a good
      // new account still gets a share. Seeded by (alias, account) so --dry-run
      // is reproducible.
      const rankedCandidates = (() => {
        if (rankedBase.length <= 1) return rankedBase;
        const sampler = new Sampler(`pick:${q.alias}`);
        const weightOf = ({ a, rank }) => {
          const cr = Number(a.review_count || 0);
          const age = Number(a.age_days || 0);
          const healthy = Math.min(3, Math.floor(cr / 5)) + (age >= 180 ? 2 : age >= 90 ? 1 : 0);
          const geo = rank === 0 ? 3 : rank === 1 ? 2 : 1;
          // On a fragile page, a seasoned account is not just preferred: it is
          // the only safe profile. Give it a real edge, never a guarantee.
          const seasoned = /valid/i.test(String(a.state || '')) && (cr >= 1 || age >= 90);
          const boost = fragile && seasoned ? 1.6 : 1;
          return Math.max(0.2, (geo + healthy * 0.6) * boost);
        };
        return rankedBase
          .map(c => ({ c, k: -Math.log(Math.max(1e-9, sampler.float())) / weightOf(c) }))
          .sort((x, y) => x.k - y.k)
          .map(x => x.c);
      })();
      if (!rankedCandidates.length) {
        if (blockThin) skipped.targetTooSmall += left;
        else {
          if (!allowCross && pool.length) skipped.cityMismatch += 1;
          skipped.noAccount += left;
        }
        continue;
      }
      touchedTargets.add(q.alias);

      const take = Math.min(left, texts.length, rankedCandidates.length);
      for (let i = 0; i < take; i++) {
        if (items.length >= limit) break;
        const { a, rank } = rankedCandidates[i];
        const t = texts[i];
        const graph = policy.checkGraph(this.bridge.db, a.email, q.alias, { reviews: legacy.reviews || [] });
        if (graph.wouldBlock) {
          if (graph.blockers.some(x => x.startsWith('lockstep'))) skipped.lockstep++;
          else if (graph.blockers.some(x => x.startsWith('density'))) skipped.graph++;
          else skipped.overlap++;
          continue;
        }

        // timeVisited is sampled at action time, not here: an item may wait days
        // in cooldown/magic-link backoff and a frozen visit date ages badly.
        const softWarnings = [];
        if (rank === 2) softWarnings.push('cross_metro');
        if (!meta.city) softWarnings.push('missing_city');
        if (!parseHours(meta.hours_json)) softWarnings.push('missing_hours');
        const autoRating = q.rating === 'auto' || t.rating === 'auto';
        const ratingValue = autoRating
          ? pickAutoRating({ cfg: this.cfg, account: a.email, alias: q.alias })
          : (Number(t.rating || q.rating || 5) || 5);
        const payload = {
          alias: q.alias,
          name: meta.name || q.name || '',
          rating: Math.max(1, Math.min(5, ratingValue)),
          autoRating,
          text: String(t.text),
          queueId: q.id,
          accountClass: a.class || null,
          tz: a.tz,
          city: a.city,
          softWarnings,
          accountTier: Number(a.age_days || 0) >= 365 ? 3 : Number(a.age_days || 0) >= 180 ? 2 : Number(a.age_days || 0) >= 90 ? 1 : 0,
          allowSmallTarget: !!opts.allowSmallTarget,
        };
        // A generated review carries the visit moment it was written around.
        if (Number(t.timeVisited) > 0) payload.timeVisited = Number(t.timeVisited);
        // A seed run at 02:00 must not fire every item at 08:30:00 sharp: give
        // each pair its deterministic opening jitter as the initial due time.
        const nightWait = policy.activeHoursWait({
          cfg: this.cfg, tz: a.tz, nowMs: now(), seed: `${a.email}:${q.alias}`,
        });
        const id = idOf(a.email, q.alias);
        const idem = idemOf(a.email, q.alias, meta.biz, q.id, payload.text);
        if (existing.pairs.has(`${a.email}\u0000${q.alias}`) || existing.idems.has(idem)) { skipped.exists++; continue; }
        existing.pairs.add(`${a.email}\u0000${q.alias}`);
        existing.idems.add(idem);
        usedAccounts.set(`${q.alias}\u0000${a.email}`, true);
        usedTexts.add(`${q.alias}\u0000${hashText(payload.text)}`);
        assignedAccounts.add(a.email);
        assignedTexts.add(hashText(payload.text));
        items.push({
          id, account: a.email, target: q.alias, payload,
          priority: /^vip$/i.test(String(q.priority || '')) ? 10 : 0,
          idemKey: idem,
          nextRunAt: nightWait > 0 ? now() + nightWait : 0,
        });
        if (sample.length < 12) sample.push({ id, account: a.email, target: q.alias, rating: payload.rating, textChars: payload.text.length });
      }
      if (items.length >= limit) break;
    }

    const result = {
      dryRun: !!opts.dryRun,
      source: legacy.source,
      queueTargets: live.length,
      accountsAvailable: pool.length,
      textsAvailable: textPool,
      items: items.length,
      limit,
      limitHit: items.length >= limit,
      skipped,
      sample,
      targets: [...touchedTargets].slice(0, 20),
    };

    if (opts.dryRun) {
      try { this.bridge.db.exec('ROLLBACK'); } catch (e) { /* tx already closed */ }
      return opts.selectOnly ? { ...result, selected: items } : result;
    }

    if (opts.selectOnly) {
      // Phase 2 stops here: the CLI generates text for exactly these pairs and
      // commits them atomically, so no SQLite write transaction spans the LLM.
      return { ...result, selected: items };
    }

    const seeded = this.bridge.seedItems(items);
    result.seeded = seeded;
    result.items = seeded.added;
    result.skipped.exists += seeded.skipped;
    this.log.info('seed_plan', {
      added: seeded.added, skipped: seeded.skipped, targetCount: touchedTargets.size,
      accounts: pool.length, legacy: legacy.source,
    });
    return result;
  }

  // Phase 4: write the pairs after their text exists. Idempotency must be
  // recomputed from the final text (the selection phase used placeholders).
  commit(items) {
    const prepared = (Array.isArray(items) ? items : []).map(it => {
      const p = it.payload || {};
      return {
        ...it,
        idemKey: idemOf(it.account, it.target, p.biz, p.queueId, p.text),
      };
    });
    const seeded = this.bridge.seedItems(prepared);
    this.log.info('seed_commit', { added: seeded.added, skipped: seeded.skipped });
    return seeded;
  }

  importAccountsFile(file) {
    const list = parseAccountsFile(file);
    let n = 0;
    for (const a of list) {
      this.bridge.upsertAccount({ email: a.email, pass: a.pass, state: 'new' });
      n++;
    }
    return { imported: n };
  }
}

module.exports = {
  Seeder, parseAccountsFile, parseTargetsFile, mergeQueue, inlineTarget, sameArea, parseHours,
  targetGapHours, accountGapHours, jitterHours, pickAutoRating,
  MIN_TEXT, truncate,
};
