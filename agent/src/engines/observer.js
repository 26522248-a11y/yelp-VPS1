'use strict';
// Observer: the only component allowed to read a review bucket or a business
// page. It never touches the posting session: anonymous HTTP client, separate
// proxy pool, no cookies. That separation is the whole point of M1-03 â€” the
// author checking its own review is the classic bot signature.
//
// The proxy pool is a configuration contract: if observer.proxyPoolPath equals
// the posting pool, the process refuses to start the observer. A missing file
// only fails the `observe` command, never unrelated CLI/test runs.

const path = require('path');
const fs = require('fs');
const net = require('net');
const { AppError, CODES } = require('../core/errors');
const { ProxyPool } = require('../state/proxies');
const { proxyToUrl } = require('../net/proxyUrl');
const { createYelpAdapter } = require('../adapters/yelp');
const { reviewNr, reviewRemoved } = require('../ops/notify');
const { now, withTimeout } = require('../core/util');
const { findMetro, stateName, stateAbbr } = require('../core/geo');
const BAD_BUCKETS = new Set(['notRecommended', 'removed']);

// Public review feed (discovered from the business page network trace). This is
// the only positive source for "recommended": absence from the filtered/removed
// buckets means nothing on its own.
const DOC_REVIEW_FEED = 'dc826b1825d439ff8c6e55d1362cb1dd1222b829cc07e1cf866797fda9324723';
const DOC_VERIFY = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';
const FEED_GUV = '2186CBB87E5EBC9F';
const FEED_PAGE = 10;
// Four pages is the documented cap: after that a missing encid is `paged_out`,
// never `not_found`. Reading further costs exits and still cannot prove absence.
const FEED_MAX_PAGES = 4;

// Fusion returns [{ open: [{ start:'1100', end:'2100', day:0 }, ...] }].
// Collapse it to the target hours shape { open, close, days } used by policy.
function fusionHours(hours) {
  if (!Array.isArray(hours) || !hours.length) return null;
  const spans = [];
  const periodMap = new Map();
  const days = new Set();
  for (const block of hours) {
    for (const e of (block && block.open) || []) {
      const start = String(e.start || '').padStart(4, '0');
      const end = String(e.end || '').padStart(4, '0');
      if (!/^\d{4}$/.test(start) || !/^\d{4}$/.test(end)) continue;
      const so = Number(start.slice(0, 2)) + Number(start.slice(2)) / 60;
      const rawTo = Number(end.slice(0, 2)) + Number(end.slice(2)) / 60;
      const overnight = rawTo <= so;
      const to = overnight ? 24 : rawTo;
      spans.push([so, to]);
      // Yelp Fusion uses 0=Monday..6=Sunday; sampleTimeVisited uses JS
      // getUTCDay() (0=Sunday..6=Saturday), so shift by one.
      const d = Number(e.day);
      if (Number.isFinite(d)) {
        const jsDay = (d + 1) % 7;
        days.add(jsDay);
        // Keep every shift, including a lunch break (two periods per day) and
        // an overnight close < open. Collapsing these to one open/close pair
        // made a dinner-only sample land in the lunch gap.
        const key = `${jsDay}:${so}:${rawTo}`;
        if (!periodMap.has(key)) periodMap.set(key, { day: jsDay, open: so, close: rawTo });
      }
    }
  }
  if (!spans.length) return null;
  const open = Math.max(0, Math.floor(Math.min(...spans.map(s => s[0]))));
  const close = Math.min(24, Math.ceil(Math.max(...spans.map(s => s[1]))));
  if (!(close > open)) return null;
  return {
    open, close,
    days: [...days].filter(d => d >= 0 && d <= 6).sort((a, b) => a - b),
    periods: [...periodMap.values()],
  };
}

function samePath(a, b) {
  if (!a || !b) return false;
  const norm = p => path.resolve(String(p)).toLowerCase();
  return norm(a) === norm(b);
}

class Observer {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.log = opts.log || { info() {}, warn() {}, debug() {}, error() {} };
    this.adapterOverride = opts.adapter || null;
    this.proxiesOverride = opts.proxies || null;
    this.allowSharedGateway = !!(opts.allowSharedGateway
      || (this.cfg && this.cfg.observer && this.cfg.observer.allowSharedGateway));
    this.adapter = null;
    this.proxies = null;
    this.warnings = [];
    this.poolPath = (this.cfg.observer && this.cfg.observer.proxyPoolPath) || null;
    // Config-level contradiction: fail as soon as the observer is constructed,
    // which only happens inside `observe`.
    if (this.poolPath && samePath(this.poolPath, this.cfg.proxiesFile)) {
      throw new AppError(CODES.CONFIG_ERROR, 'observer.proxyPoolPath must differ from the posting proxy pool', {
        hint: 'Point observer.proxyPoolPath at a separate pool file; the observer must never share an exit with an author.',
      });
    }
  }

  _gatewayHostnames(pool) {
    const out = new Set();
    try {
      const items = pool && typeof pool.all === 'function' ? pool.all() : [];
      for (const px of items) {
        // A bare IP is a static exit, not a shared gateway: two localhost test
        // pools on different ports are still separate exits. Only hostnames
        // (global.socksnode.com, gate.example.net) create the aliasing risk.
        if (px && px.host && net.isIP(String(px.host)) === 0) out.add(String(px.host).toLowerCase());
      }
    } catch (e) { /* an unreadable pool is handled by the normal init checks */ }
    return out;
  }

  init() {
    if (this.adapter) return this;
    if (!this.poolPath) {
      throw new AppError(CODES.CONFIG_ERROR, 'observer.proxyPoolPath is not configured', {
        hint: 'Set agent.observer.proxyPoolPath in config.yaml to a dedicated proxy file.',
      });
    }
    if (!fs.existsSync(this.poolPath)) {
      throw new AppError(CODES.CONFIG_ERROR, `observer proxy pool not found: ${this.poolPath}`, {
        hint: 'Create the observer pool file (one proxy per line) or fix observer.proxyPoolPath.',
      });
    }
    this.proxies = this.proxiesOverride || ProxyPool.fromFile(this.poolPath);
    let gqlTransport = null;
    if (!this.adapterOverride && !this.cfg.offline) {
      let useBrowserGql = false;
      try {
        const postingMod = require('../browser/posting');
        useBrowserGql = postingMod.driverOf(this.cfg) === 'nexium'
          || !!(this.cfg.observer && this.cfg.observer.browserGql === true);
      } catch (e) { useBrowserGql = false; }
      if (useBrowserGql) {
        try {
          const { createObserverGqlTransport } = require('../browser/observerGql');
          gqlTransport = createObserverGqlTransport({ cfg: this.cfg, log: this.log, proxyPool: this.proxies });
        } catch (e) {
          this.log.warn('observer_gql_transport_init_failed', { error: String((e && e.message) || e).slice(0, 140) });
          gqlTransport = null;
        }
      }
    }
    this.adapter = this.adapterOverride || createYelpAdapter({ cfg: this.cfg, log: this.log, ...(gqlTransport ? { gqlTransport } : {}) });

    // Same gateway host on both pools means the "separate" observer can still
    // land on an author exit. Refuse by default; an explicit override keeps the
    // decision visible in the result as warnings=['shared_gateway'].
    const posting = this.cfg.proxiesFile && fs.existsSync(this.cfg.proxiesFile)
      ? ProxyPool.fromFile(this.cfg.proxiesFile)
      : null;
    if (posting) {
      const obsHosts = this._gatewayHostnames(this.proxies);
      const postHosts = this._gatewayHostnames(posting);
      const shared = [...obsHosts].filter(h => postHosts.has(h));
      if (shared.length) {
        if (!this.allowSharedGateway) {
          throw new AppError(CODES.CONFIG_ERROR, `observer pool shares gateway hostname ${shared.sort().join(', ')} with posting proxies`, {
            hint: 'Use a different proxy provider for the observer, or set observer.allowSharedGateway: true / pass --allow-shared-gateway.',
          });
        }
        this.warnings = ['shared_gateway'];
        this.log.warn('observer_shared_gateway', { hosts: shared.sort() });
      }
    }

    // The observer must not exit through an IP that a posting account has pinned:
    // a "read" and a "write" from the same residential exit is exactly the link
    // the co-review graph is built to find.
    try {
      if (this.proxies && typeof this.proxies.all === 'function') {
        const pinned = this.bridge.db.prepare('SELECT sticky_proxy_id FROM accounts WHERE sticky_proxy_id IS NOT NULL').all()
          .map(r => String(r.sticky_proxy_id));
        const overlap = this.proxies.all().filter(px => pinned.some(id => id === `${px.host}:${px.port}` || id === px.key));
        if (overlap.length) {
          throw new AppError(CODES.CONFIG_ERROR, `observer pool shares ${overlap.length} exit(s) with posting accounts`, {
            hint: 'Use a dedicated observer pool; never read a bucket through an author IP.',
          });
        }
      }
    } catch (e) {
      if (e && e.code === CODES.CONFIG_ERROR) throw e;
      this.log.warn('observer_pool_check_failed', { error: String((e && e.message) || e).slice(0, 160) });
    }
    return this;
  }

  _exitCount() {
    try {
      const n = this.proxies && typeof this.proxies.all === 'function' ? this.proxies.all().length : 0;
      return Math.max(1, n);
    } catch (e) { return 1; }
  }

  // One anonymous context per exit. The adapter's pool registry keys sockets by
  // proxy_url, so reusing the same context is what keeps the TCP/TLS connection
  // alive across requests. No cookies, ever.
  _ctx(exitIndex = 0) {
    let px = null;
    try {
      const all = this.proxies && typeof this.proxies.all === 'function' ? this.proxies.all() : [];
      if (all.length) px = all[Math.abs(Number(exitIndex) || 0) % all.length];
      else if (this.proxies && typeof this.proxies.pick === 'function') px = this.proxies.pick({ ttl: this.cfg.recon.proxyTtlSec });
    } catch (e) { px = null; }
    const ctx = {
      proxy_url: px ? proxyToUrl(px) : 'direct://',
      user_agent: '',
      cookies: [],
      tz: '',
      ip: '',
      docVerify: this._docVerify(),
      docFeed: this._docFeed(),
      absorb() {},
      proxy() { return px || null; },
    };
    if (ctx.cookies.length) throw new AppError(CODES.CONFIG_ERROR, 'observer context must be cookie-free');
    return ctx;
  }

  // Official Fusion key. Precedence: env > agent/data/fusion.json (gitignored,
  // same pattern as socksnode.json/sheet.json). The key never lives in
  // config.yaml and is never printed.
  _fusionKey() {
    const envName = (this.cfg.observer && this.cfg.observer.fusionApiKeyEnv) || 'YELP_FUSION_API_KEY';
    const env = process.env[envName];
    if (env && String(env).trim()) return { key: String(env).trim(), source: 'env' };
    try {
      const file = path.join(this.cfg.dataDir || path.join(process.cwd(), 'agent', 'data'), 'fusion.json');
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && j.apiKey && String(j.apiKey).trim()) return { key: String(j.apiKey).trim(), source: 'file' };
    } catch (e) { /* missing file is normal */ }
    return { key: null, source: 'none' };
  }

  // City from a GQL node, in the order Yelp actually exposes it. Neighborhoods
  // are only accepted when they map to a known metro with confident geo; never
  // guess from a random string.
  _cityFromNode(node) {
    if (!node || typeof node !== 'object') return null;
    const direct = [
      node.city,
      node.location && node.location.city,
      node.location && node.location.name,
      node.location && node.location.address && node.location.address.city,
    ].find(v => typeof v === 'string' && v.trim());
    if (direct) return String(direct).trim();
    const hoods = Array.isArray(node.neighborhoods) ? node.neighborhoods : [];
    for (const h of hoods) {
      const name = typeof h === 'string' ? h : (h && (h.name || h.label));
      if (!name) continue;
      const metro = findMetro(name);
      if (metro && findMetro(metro.city)) return metro.city;
    }
    return null;
  }

  _stateFromNode(node) {
    if (!node || typeof node !== 'object') return null;
    const raw = [
      node.state,
      node.location && node.location.state,
      node.location && node.location.address && node.location.address.state,
      node.location && node.location.address && node.location.address.state_code,
    ].find(v => typeof v === 'string' && v.trim());
    return raw ? stateAbbr(raw) : null;
  }

  _composeCity(city, state) {
    const c = city ? String(city).trim() : '';
    if (!c) return null;
    if (/,\s*[A-Za-z]{2}\s*$/.test(c)) return c;
    if (!state) return c;
    const metro = findMetro(c);
    if (metro && metro.state === state) return c;
    return `${c}, ${state}`;
  }

  // Primary business category, used by the generator for topic context.
  _categoryFromNode(node) {
    if (!node || typeof node !== 'object') return null;
    const list = Array.isArray(node.categories) ? node.categories : [];
    for (const c of list) {
      const title = typeof c === 'string' ? c : (c && (c.title || c.name));
      if (title && String(title).trim()) return String(title).trim();
    }
    return null;
  }

  // Metro suffix from the alias ('...-bakery-norfolk-2' -> Norfolk). Only an
  // exact metro/alias match counts; everything else stays null.
  _cityFromAlias(alias) {
    const tokens = String(alias || '').toLowerCase().split('-').filter(t => t && !/^\d+$/.test(t));
    if (tokens.length < 2) return null;
    for (let n = Math.min(3, tokens.length - 1); n >= 1; n--) {
      const phrase = tokens.slice(tokens.length - n).join(' ');
      const metro = findMetro(phrase);
      if (!metro) continue;
      // findMetro also matches substrings; require the suffix to be a real
      // metro/alias name, not an accidental fragment of a longer word.
      const aliases = [metro.city, ...(metro.aliases || [])].map(x => String(x).toLowerCase());
      if (!aliases.includes(phrase)) continue;
      return metro.city;
    }
    return null;
  }

  // Yelp Fusion (official API) is the first tier. It returns the business id,
  // name, city, review_count and the real opening-hours table in one call.
  async _fusionBusiness(alias) {
    const { key, source } = this._fusionKey();
    if (!key) return null;
    const timeoutMs = Math.max(1000, Number((this.cfg.timeouts && this.cfg.timeouts.resolveMs) || 10000));
    try {
      const res = await fetch(`https://api.yelp.com/v3/businesses/${encodeURIComponent(alias)}`, {
        headers: { Authorization: `Bearer ${key}`, accept: 'application/json' },
        // A hung Fusion call used to block a worker forever; the timeout is the
        // same budget as the public GQL resolve.
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        // Rate limit / upstream outage: not a parse failure, and not fatal.
        this.log.warn('observer_fusion_status', { alias, status: res.status, keySource: source });
        return null;
      }
      if (!res.ok) return null;
      const j = await res.json();
      if (!j || !j.id) return null;
      return {
        biz: j.id,
        name: j.name || null,
        city: this._composeCity(j.location && j.location.city ? String(j.location.city) : null, stateAbbr(j.location && j.location.state)),
        reviewCount: Number(j.review_count || 0) || 0,
        category: Array.isArray(j.categories) && j.categories[0] ? String(j.categories[0].title || '').trim() || null : null,
        hours: fusionHours(j.hours),
        source: 'fusion',
      };
    } catch (e) {
      this.log.warn('observer_fusion_failed', { alias, keySource: source, error: String((e && e.message) || e).slice(0, 160) });
      return null;
    }
  }

  // Anonymous public GQL: resolve exactly once, then read the business node from
  // the public review feed (cookies=0). Gives biz/city/review_count; hours are
  // optional and will be backfilled from the /biz DOM at action time.
  async _gqlBusiness(alias, ctx) {
    const basic = await this.adapter.resolve(alias, ctx.proxy_url);
    const biz = basic && basic.biz;
    if (!biz) return null;
    const r = await this.adapter._gql(
      ctx, 'GetBusinessReviewFeed', this._docFeed(),
      this._feedVariables(biz, null, 'DATE_DESC'), 'query', this.cfg.timeouts.resolveMs,
    );
    const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.business;
    if (!node) return null;
    const nodeCity = this._cityFromNode(node);
    const city = nodeCity || this._cityFromAlias(alias);
    return {
      biz,
      name: node.name || (basic && basic.name) || null,
      city: nodeCity ? this._composeCity(city, this._stateFromNode(node)) : (city ? String(city) : null),
      reviewCount: Number(node.reviewCount || node.review_count || 0) || 0,
      category: this._categoryFromNode(node),
      hours: null,
      // Report exactly where the city came from so the operator can tell a
      // Fusion hit from a GQL field or an alias-metro inference.
      source: nodeCity ? 'gql' : (city ? 'gql+alias-metro' : 'gql'),
      citySource: nodeCity ? 'gql' : (city ? 'alias-metro' : 'none'),
    };
  }

  _chunks(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
  }

  async _workerPool(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async (slot) => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i, slot);
      }
    };
    const n = Math.max(1, Math.min(limit, items.length || 1));
    await Promise.all(Array.from({ length: n }, (_, i) => worker(i)));
    return out;
  }

  _resolveOp(alias) {
    return {
      operationName: 'NotRecommendedReviewsPageData',
      variables: {
        businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
      },
      extensions: { operationType: 'query', documentId: this._docVerify() },
    };
  }

  _docVerify() {
    let hot = null;
    try { hot = this.bridge && typeof this.bridge.kvGet === 'function' ? this.bridge.kvGet('yelp:doc_verify') : null; } catch (e) { hot = null; }
    const fromCfg = this.cfg && this.cfg.adapters && this.cfg.adapters.docIds && this.cfg.adapters.docIds.verify;
    return String(hot || fromCfg || process.env.AGENT_DOC_VERIFY || DOC_VERIFY);
  }

  _docFeed() {
    let hot = null;
    try { hot = this.bridge && typeof this.bridge.kvGet === 'function' ? this.bridge.kvGet('yelp:doc_review_feed') : null; } catch (e) { hot = null; }
    const fromCfg = this.cfg && this.cfg.adapters && this.cfg.adapters.docIds && this.cfg.adapters.docIds.feed;
    return String(hot || fromCfg || process.env.AGENT_DOC_REVIEW_FEED || DOC_REVIEW_FEED);
  }

  _feedOp(biz) {
    return {
      operationName: 'GetBusinessReviewFeed',
      variables: { ...this._feedVariables(biz, null, 'DATE_DESC'), reviewsPerPage: 1 },
      extensions: { operationType: 'query', documentId: this._docFeed() },
    };
  }

  _nodeOf(entry) {
    return entry && entry.data && (entry.data.businessByEncidOrAlias || entry.data.business) || null;
  }

  async _batchRequest(ops, exitIndex) {
    const ctx = this._ctx(exitIndex);
    if (this.adapter && typeof this.adapter._gqlBatch === 'function') {
      return this.adapter._gqlBatch(ctx, ops, this.cfg.timeouts.resolveMs);
    }
    // Test doubles and debug adapters may only implement _gql. Keep the same
    // per-exit context so a real adapter still reuses its socket.
    const json = [];
    for (const op of ops) {
      const r = await this.adapter._gql(ctx, op.operationName, op.extensions.documentId, op.variables, op.extensions.operationType, this.cfg.timeouts.resolveMs);
      json.push((r && r.json && r.json[0]) || null);
    }
    return { json };
  }

  async _gqlChunk(chunk, exitIndex) {
    const found = new Map();
    const resolveRes = await this._batchRequest(chunk.map(a => this._resolveOp(a)), exitIndex);
    const resolveEntries = Array.isArray(resolveRes && resolveRes.json) ? resolveRes.json : [];
    if (resolveEntries.some(e => e && e.errors)) {
      throw new AppError(CODES.UNKNOWN_ERROR, 'gql batch resolve returned per-alias errors');
    }
    for (let i = 0; i < chunk.length; i++) {
      const node = this._nodeOf(resolveEntries[i]);
      if (node && (node.encid || node.biz)) {
        const nodeCity = this._cityFromNode(node);
        const aliasCity = nodeCity ? null : this._cityFromAlias(chunk[i]);
        const composed = nodeCity ? this._composeCity(nodeCity, this._stateFromNode(node)) : null;
        found.set(chunk[i], {
          biz: String(node.encid || node.biz),
          name: node.name || null,
          city: composed || (aliasCity ? String(aliasCity) : null),
          reviewCount: Number(node.reviewCount || node.review_count || 0) || 0,
          category: this._categoryFromNode(node),
          hours: null,
          source: nodeCity ? 'gql-batch' : (aliasCity ? 'gql+alias-metro' : 'gql-batch'),
          citySource: nodeCity ? 'gql' : (aliasCity ? 'alias-metro' : 'none'),
        });
      }
    }
    const feedable = [...found.entries()].filter(([, v]) => v.biz);
    if (feedable.length) {
      const feedRes = await this._batchRequest(feedable.map(([, v]) => this._feedOp(v.biz)), exitIndex);
      const feedEntries = Array.isArray(feedRes && feedRes.json) ? feedRes.json : [];
      if (feedEntries.some(e => e && e.errors)) {
        throw new AppError(CODES.UNKNOWN_ERROR, 'gql batch feed returned per-alias errors');
      }
      for (let i = 0; i < feedable.length; i++) {
        const [alias, row] = feedable[i];
        const node = this._nodeOf(feedEntries[i]);
        if (!node) continue;
        const nodeCity = this._cityFromNode(node) || row.city;
        const aliasCity = nodeCity ? null : this._cityFromAlias(alias);
        const city = nodeCity ? this._composeCity(nodeCity, this._stateFromNode(node)) : aliasCity;
        row.city = city ? String(city) : null;
        row.citySource = nodeCity ? (row.citySource === 'alias-metro' ? 'alias-metro' : 'gql') : (aliasCity ? 'alias-metro' : 'none');
        if (aliasCity && row.source === 'gql-batch') row.source = 'gql+alias-metro';
        row.reviewCount = Number(node.reviewCount || node.review_count || row.reviewCount || 0) || 0;
        row.hours = null;
      }
    }
    return found;
  }

  async _fallbackChunk(chunk, exitIndex) {
    const out = new Map();
    for (let i = 0; i < chunk.length; i++) {
      const alias = chunk[i];
      const ctx = this._ctx(exitIndex + i);
      try {
        const gql = await this._gqlBusiness(alias, ctx);
        if (gql) out.set(alias, gql);
      } catch (e) {
        this.log.warn('observer_gql_failed', { alias, error: String((e && e.message) || e).slice(0, 160) });
      }
    }
    return out;
  }

  // Batch enrichment. Cache hits cost 0 network calls; otherwise one resolve
  // batch + one feed batch per chunk of 6 aliases, reusing one exit per worker.
  // A 429 or a local batch failure degrades to chunk=1 on the next exit instead
  // of losing the whole batch.
  async enrichMany(aliases, opts = {}) {
    this.init();
    const list = [...new Set((Array.isArray(aliases) ? aliases : []).map(String).filter(Boolean))];
    if (!list.length) return [];
    const rows = [];
    const marks = list.map(() => '?').join(',');
    const cached = this.bridge.db.prepare(
      `SELECT * FROM targets WHERE alias IN (${marks}) AND biz IS NOT NULL AND city IS NOT NULL`,
    ).all(...list);
    const cachedMap = new Map(cached.map(r => [r.alias, r]));
    const missing = list.filter(a => !cachedMap.has(a));

    const got = new Map();
    if (missing.length) {
      const fusionKey = this._fusionKey().key;
      if (fusionKey) {
        const limit = Math.min(this._exitCount(), 5);
        const out = await this._workerPool(missing, limit, async (alias, i, slot) => {
          await new Promise(r => setTimeout(r, 100 + Math.floor(Math.random() * 200)));
          let parsed = await this._fusionBusiness(alias).catch(() => null);
          if (!parsed || !parsed.biz || !parsed.city) {
            const gql = await this._gqlBusiness(alias, this._ctx(slot)).catch(() => null);
            if (gql) {
              // Keep whatever Fusion already proved (hours/biz) and let GQL fill
              // the rest; the reported source says which layer produced the city.
              parsed = { ...(parsed || {}), ...gql, source: gql.source === 'gql+alias-metro' ? 'gql+alias-metro' : 'gql' };
            }
          }
          return [alias, parsed];
        });
        for (const [alias, parsed] of out) if (parsed) got.set(alias, parsed);
      } else {
        const canBatch = typeof this.adapter._gqlBatch === 'function';
        const chunks = canBatch
          ? this._chunks(missing, Math.max(5, Math.min(8, Number((this.cfg.observer && this.cfg.observer.batchSize) || 6))))
          : missing.map(a => [a]);
        const limit = Math.min(this._exitCount(), 5);
        const out = await this._workerPool(chunks, limit, async (chunk, chunkIndex, slot) => {
          await new Promise(r => setTimeout(r, 100 + Math.floor(Math.random() * 200)));
          if (!canBatch) return this._fallbackChunk(chunk, slot);
          try {
            return await this._gqlChunk(chunk, slot);
          } catch (e) {
            const retryable = e && (e.code === CODES.RATE_LIMITED || Number(e.status) === 429 || Number(e.status) >= 500 || e.code === CODES.NETWORK_TIMEOUT);
            this.log.warn('observer_batch_fallback', {
              chunk: chunk.length, slot, code: e && e.code, status: e && e.status, retryable,
            });
            return this._fallbackChunk(chunk, slot + 1);
          }
        });
        for (const map of out) for (const [alias, parsed] of map) got.set(alias, parsed);
      }
    }

    const writes = [];
    for (const alias of list) {
      if (cachedMap.has(alias)) {
        rows.push(cachedMap.get(alias));
        continue;
      }
      const parsed = got.get(alias);
      if (parsed) {
        const count = Number(parsed.reviewCount);
        writes.push({
          alias, biz: parsed.biz || null, name: parsed.name || null, city: parsed.city || null, tz: null,
          category: parsed.category || null,
          hoursJson: parsed.hours ? JSON.stringify(parsed.hours) : null,
          // null (not 0) so COALESCE(excluded.review_count, targets.review_count)
          // never overwrites a real review_count with an unread value.
          reviewCount: Number.isFinite(count) && count > 0 ? count : null,
          enrichedAt: now(),
        });
      } else {
        writes.push({ alias, biz: null, name: null, city: null, tz: null, hoursJson: null, reviewCount: null, enrichedAt: now() });
      }
    }
    if (writes.length) this.bridge.upsertTargetsBatch(writes);
    const finalRows = writes.length
      ? this.bridge.db.prepare(`SELECT * FROM targets WHERE alias IN (${writes.map(() => '?').join(',')})`).all(...writes.map(w => w.alias))
      : [];
    const finalMap = new Map(finalRows.map(r => [r.alias, r]));
    for (const w of writes) if (finalMap.has(w.alias)) rows.push(finalMap.get(w.alias));
    const ordered = list.map(a => rows.find(r => r && r.alias === a)).filter(Boolean);
    if (!opts.quiet) {
      for (const row of ordered) {
        if (!row.city) {
          this.log.warn('observer_enrich_blocked', {
            alias: row.alias, reason: 'city_not_parsed',
            hint: 'Set YELP_FUSION_API_KEY for the official read, or check the public GQL for this alias.',
          });
        }
      }
    }
    return ordered.map(row => ({
      alias: row.alias,
      biz: row.biz,
      name: row.name,
      city: row.city,
      reviewCount: Number(row.review_count || 0),
      hours: row.hours_json ? JSON.parse(row.hours_json) : null,
      complete: !!(row.biz && row.city),
      category: row.category || null,
      source: cachedMap.has(row.alias) ? 'cache' : (got.get(row.alias) || {}).source || 'none',
      citySource: cachedMap.has(row.alias) ? 'cache' : (got.get(row.alias) || {}).citySource || 'none',
      error: row.city ? null : 'city_not_parsed',
    }));
  }

  async enrichTarget(alias) {
    const rows = await this.enrichMany([alias], { quiet: false });
    return rows[0] || { alias, biz: null, city: null, complete: false, error: 'not_found' };
  }

  async enrichPending(limit = 10) {
    this.init();
    // `complete` is biz+city. A target missing only hours_json is NOT re-enriched:
    // the action journey backfills hours from the live business page.
    const rows = this.bridge.db.prepare('SELECT alias FROM targets WHERE biz IS NULL OR city IS NULL ORDER BY updated_at ASC LIMIT ?')
      .all(Math.max(1, Number(limit) || 10));
    if (!rows.length) return [];
    return this.enrichMany(rows.map(r => r.alias));
  }

  _feedVariables(biz, after, sortBy) {
    return {
      eliteAllStarSourceFlow: 'biz_page_review_feed',
      fetchMediaReviewContent: false,
      photoSize: 'SQUARE_348',
      encBizId: biz,
      reviewsPerPage: FEED_PAGE,
      selectedReviewEncId: '',
      hasSelectedReview: false,
      sortBy: sortBy || 'DATE_DESC',
      ratings: [5, 4, 3, 2, 1],
      queryText: '',
      isSearching: false,
      after: after || null,
      isTranslating: false,
      translateLanguageCode: 'en',
      reactionsSourceFlow: 'businessPageReviewSection',
      guv: FEED_GUV,
      minConfidenceLevel: 'HIGH_CONFIDENCE',
      highlightType: '',
      highlightIdentifier: '',
      isHighlighting: false,
    };
  }

  // Walk the public feed until every wanted encid is found or pages run out.
  // A failed feed is NOT an empty feed: returning a Set here used to turn every
  // unseen encid into not_found, which is indistinguishable from a removed
  // review. Callers must branch on `ok` and keep the cohort retryable.
  async _recommendedSet(ctx, biz, want) {
    const result = {
      ok: false,
      reason: 'not_started',
      found: new Set(),
      pages: 0,
      docId: this._docFeed(),
      status: null,
    };
    const fail = (reason, extra = {}) => {
      result.ok = false;
      result.reason = reason;
      Object.assign(result, extra);
      this.log.warn('observer_feed_drift', {
        biz,
        docId: this._docFeed(),
        status: result.status,
        reason,
        error: extra.error || null,
      });
      return result;
    };
    if (!biz || !want || !want.length) return fail('missing_input');
    let after = null;
    for (let page = 0; page < FEED_MAX_PAGES; page++) {
      let res;
      try {
        res = await this.adapter._gql(ctx, 'GetBusinessReviewFeed', this._docFeed(), this._feedVariables(biz, after, 'DATE_DESC'), 'query', this.cfg.timeouts.resolveMs);
      } catch (e) {
        result.status = e && (e.status || (e.meta && e.meta.status)) || null;
        return fail(e && e.code ? `gql_${e.code}` : 'request_failed', {
          error: String((e && e.message) || e).slice(0, 180),
        });
      }
      result.pages = page + 1;
      const status = Number(res && res.res && res.res.status);
      result.status = Number.isFinite(status) ? status : null;
      if (result.status && result.status !== 200) return fail(`http_${result.status}`);
      if (res && res.err) {
        return fail('graphql_error', { error: String(res.err.message || res.err).slice(0, 180) });
      }
      const batch = Array.isArray(res && res.json) ? res.json : null;
      const node = batch && batch[0] && batch[0].data && batch[0].data.business;
      const conn = node && node.reviews;
      if (!batch || !conn || !Array.isArray(conn.edges)) return fail('schema_missing');
      for (const edge of conn.edges) {
        const encid = edge && edge.node && edge.node.encid;
        if (encid && want.includes(encid)) result.found.add(encid);
      }
      if (result.found.size >= want.length) {
        result.ok = true;
        result.reason = 'complete';
        return result;
      }
      const pi = conn.pageInfo;
      if (!pi) return fail('schema_missing_page_info');
      if (!pi.hasNextPage) {
        result.ok = true;
        result.reason = 'complete';
        return result;
      }
      if (!pi.endCursor) return fail('schema_missing_cursor');
      after = pi.endCursor;
    }
    result.ok = true;
    result.reason = 'page_limit';
    return result;
  }

  // Positive verification. filtered/removed come from the not-recommended GQL;
  // recommended must be *seen* in the public feed; everything else is not_found
  // only when both reads completed. A failed read leaves the encid unknown so
  // the cohort is retried instead of being closed as a missing review.
  async verifyEncids(alias, encids, opts = {}) {
    this.init();
    const list = (Array.isArray(encids) ? encids : []).filter(Boolean);
    if (!list.length) return [];
    const ctx = this._ctx(opts.exitIndex || 0);
    const out = new Map();
    const row = this.bridge.getTarget(alias);
    let biz = row && row.biz;
    if (!biz) {
      try { biz = (await this.adapter.resolve(alias, ctx.proxy_url)).biz; } catch (e) { biz = null; }
    }

    let filtered = [];
    let filteredOk = true;
    let filteredTruncated = false;
    try {
      filtered = await this.adapter.verify(alias, list, ctx);
      filteredTruncated = !!(filtered && /** @type {any} */ (filtered).filteredTruncated);
    } catch (e) {
      filteredOk = false;
      this.log.warn('observer_verify_failed', { alias, error: String(e.message || e).slice(0, 160) });
    }
    for (const item of (Array.isArray(filtered) ? filtered : [])) {
      if (item && item.state === 'filtered') out.set(item.encid, 'filtered');
      else if (item && item.state === 'removed') out.set(item.encid, 'removed');
    }

    const remaining = list.filter(e => !out.has(e));
    let feed = { ok: false, reason: 'no_biz_or_remaining', found: new Set() };
    if (remaining.length && biz) {
      feed = await this._recommendedSet(ctx, biz, remaining);
      if (feed.ok) {
        for (const e of remaining) if (feed.found.has(e)) out.set(e, 'recommended');
      }
    }
    const canConcludeAbsent = filteredOk && feed.ok;
    return list.map(encid => {
      if (out.has(encid)) return { encid, state: out.get(encid) };
      if (!canConcludeAbsent) return { encid, state: 'unknown' };
      // Large page: absence after the maximum number of feed pages is not proof.
      if (filteredTruncated) return { encid, state: 'paged_out' };
      if (feed.ok && Number(feed.pages || 0) >= FEED_MAX_PAGES) return { encid, state: 'paged_out' };
      return { encid, state: 'not_found' };
    });
  }

  // Review text/rating for the owner alert. The permanent review_history row
  // only stores a hash, so the payload is read from the item while it still
  // exists; an archived item simply produces a notification without the body.
  _reviewMeta(row) {
    try {
      const item = row && row.item_id ? this.bridge.get(row.item_id) : null;
      const payload = (item && item.payload) || {};
      return {
        text: payload.text ? String(payload.text) : '',
        rating: payload.rating == null ? null : Number(payload.rating),
      };
    } catch (e) { return { text: '', rating: null }; }
  }

  async _syncReviewRows(rows) {
    if (!this.cfg || !this.cfg.sheet || this.cfg.sheet.autoSync === false) return null;
    try {
      const sheetSync = require('../ops/sheetSync');
      return await withTimeout(
        sheetSync.syncReviewRows({
          cfg: this.cfg, bridge: this.bridge, log: this.log,
          rows: (rows || []).map(r => ({ encid: r.encid, bucket: r.bucket, checkedAt: r.checkedAt })),
        }),
        15000,
        CODES.TIMEOUT,
      );
    } catch (e) {
      this.log.warn('observer_sheet_sync_failed', { err: String(e && e.message || e).slice(0, 160) });
      return null;
    }
  }

  // Closed loop: cohort result -> review_history -> account health. One review
  // is one signal even when its +1d and +3d cohorts both come back bad: the
  // window uses distinct targets, not cohort rows.
  _applyFeedback(row, bucket) {
    const h = this.bridge.db.prepare('SELECT * FROM review_history WHERE encid=?').get(String(row.review_encid));
    if (!h) return;
    const prevBucket = h.latest_bucket;
    this.bridge.db.prepare('UPDATE review_history SET latest_bucket=? WHERE account=? AND target=?')
      .run(bucket, h.account, h.target);
    let distinctNr = 0;
    if (BAD_BUCKETS.has(String(bucket))) {
      try {
        const nr = this.bridge.db.prepare(`
          SELECT COUNT(DISTINCT oc.review_encid) AS n
          FROM observer_checks oc
          JOIN review_history rh ON rh.encid = oc.review_encid
          WHERE rh.account=?
            AND oc.checked_at IS NOT NULL
            AND (oc.bucket IN ('notRecommended','not_recommended')
                 OR oc.raw_status IN ('filtered','not_recommended','notRecommended'))
        `).get(String(h.account));
        distinctNr = Number(nr && nr.n || 0);
      } catch (e) { distinctNr = 0; }
      if (!distinctNr) {
        // Direct feedback calls (and imported history) may not have cohort rows
        // yet: fall back to the permanent latest_bucket ledger, still counting
        // distinct targets (one review is one signal).
        try {
          const last2 = this.bridge.db.prepare(
            "SELECT target FROM review_history WHERE account=? AND verdict='created' AND latest_bucket IN ('notRecommended','removed') ORDER BY posted_at DESC LIMIT 2",
          ).all(h.account);
          if (last2.length === 2 && new Set(last2.map(x => String(x.target))).size === 2) distinctNr = 2;
        } catch (e) { /* ignore */ }
      }
    }
    const recent = this.bridge.db.prepare(
      "SELECT latest_bucket FROM review_history WHERE account=? AND verdict='created' AND latest_bucket IN ('recommended','notRecommended','removed') ORDER BY posted_at DESC LIMIT 5",
    ).all(h.account);
    const hidden = recent.length ? recent.filter(r => String(r.latest_bucket) !== 'recommended').length / recent.length : 0;
    const acc = this.bridge.getAccount(h.account) || {};
    const strikes = Number(acc.strikes || 0) + (bucket === 'removed' && prevBucket !== 'removed' ? 1 : 0);
    this.bridge.upsertAccount({ email: h.account, hiddenRate: hidden, strikes });
    // Two independent reviews in a bad bucket -> quarantine the account. Count
    // distinct encids, not cohort rows: one review checked at D1/D3/D7 is one.
    const hard = Math.max(1, Number(this.cfg && this.cfg.policy && this.cfg.policy.nrHardQuarantineStrikes || 2));
    if (distinctNr >= hard) {
      this.bridge.upsertAccount({ email: h.account, state: 'quarantined', quarantinedAt: now() });
      this.log.warn('account_quarantined', { account: h.account, distinctNr, buckets: BAD_BUCKETS.has(String(bucket)) ? [bucket] : [] });
    }
    // Owner-facing alert only on the transition into a bad bucket. The same
    // review is re-checked at +1/+3/+7/+30 days; without the prevBucket guard
    // the bot would repeat the same bad news on every cohort.
    const meta = this._reviewMeta(row);
    const target = this.bridge.getTarget(h.target) || {};
    const info = {
      alias: h.target,
      name: target.name || '',
      account: h.account,
      encid: row.review_encid,
      rating: meta.rating,
      text: meta.text,
      bucket,
      prevBucket: prevBucket || null,
      at: new Date(now()).toISOString(),
    };
    const notify = bucket === 'notRecommended' && prevBucket !== 'notRecommended'
      ? reviewNr
      : (bucket === 'removed' && prevBucket !== 'removed' ? reviewRemoved : null);
    if (!notify) return null;
    return withTimeout(notify(this.cfg, info), 5000, CODES.TIMEOUT).catch(e => {
      this.log.warn('review_bucket_notify_failed', { encid: row.review_encid, bucket, err: String(e && e.message || e).slice(0, 160) });
      return null;
    });
  }

  // Cohort verification. Bounded concurrency across observer exits; each worker
  // reuses its keep-alive socket. Failures are recorded as retryable and never
  // write checked_at, so a feed outage cannot close a cohort as not_found.
  async runDueChecks(limit = 50) {
    this.init();
    const due = this.bridge.dueObserverChecks(limit);
    const out = { checked: 0, buckets: {}, errors: 0, deferred: 0, feedErrors: 0 };
    if (!due.length) return out;

    // One verify call per business, not per review/cohort. A business with 10
    // reviews due at the same time is one filtered GQL query + one feed walk
    // for 10 encids, instead of 10 independent walks. The same encid can have
    // several due cohorts (+1/+3/+7/+30); it is verified once and the result is
    // written to every due row.
    const groups = new Map();
    for (const row of due) {
      const alias = String(row.business_alias || '');
      if (!groups.has(alias)) groups.set(alias, []);
      groups.get(alias).push(row);
    }
    const entries = [...groups.entries()];
    const limitWorkers = Math.min(this._exitCount(), 4, entries.length);
    const allChecked = [];
    await this._workerPool(entries, limitWorkers, async ([alias, rows], index, slot) => {
      await new Promise(r => setTimeout(r, 100 + Math.floor(Math.random() * 200)));
      const encids = [...new Set(rows.map(r => String(r.review_encid)))];
      let list = [];
      let verifyError = null;
      try {
        list = await this.verifyEncids(alias, encids, { exitIndex: slot });
      } catch (e) {
        verifyError = String(e && e.message || e).slice(0, 160);
        out.errors += rows.length;
      }
      const stateOf = new Map();
      for (const item of (Array.isArray(list) ? list : [])) {
        if (item && item.encid) stateOf.set(String(item.encid), item.state);
      }
      const checkedRows = [];
      for (const row of rows) {
        const raw = stateOf.get(String(row.review_encid));
        if (!raw || raw === 'unknown') {
          // Do not set checked_at: the next pass must retry this cohort. A
          // feed/network failure is not evidence the review is gone.
          out.deferred++;
          out.feedErrors++;
          this.log.warn('observer_cohort_deferred', {
            row: row.id, alias, cohort: row.cohort_day, reason: raw || verifyError || 'unknown', slot,
          });
          continue;
        }
        const bucket = raw === 'recommended' ? 'recommended'
          : raw === 'filtered' ? 'notRecommended'
            : raw === 'removed' ? 'removed'
              : raw === 'paged_out' ? 'paged_out'
                : 'not_found';
        this.bridge.completeObserverCheck(row.id, { bucket, rawStatus: raw });
        checkedRows.push({ encid: row.review_encid, bucket, checkedAt: now(), row });
        out.checked++;
        out.buckets[bucket] = (out.buckets[bucket] || 0) + 1;
      }

      // review_history/account feedback and owner alerts once per review, not
      // once per cohort row.
      const seen = new Set();
      for (const item of checkedRows) {
        const key = String(item.encid);
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const feedback = this._applyFeedback(item.row, item.bucket);
          if (feedback) await feedback;
        } catch (e) { /* feedback/notification must never fail a cohort */ }
      }
      allChecked.push(...checkedRows);
    });
    // One sheet call for the whole pass, not one per business/worker.
    if (allChecked.length) await this._syncReviewRows(allChecked);
    return out;
  }

  async close() {
    try { if (this.adapter && typeof this.adapter.close === 'function') await this.adapter.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = { Observer, samePath, fusionHours, FEED_MAX_PAGES };
