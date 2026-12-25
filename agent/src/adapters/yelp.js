'use strict';
// Yelp adapter â€” the ONLY file that knows Yelp's wire format.
// Every parse asserts its expected path; a miss raises DriftError with the exact
// missing selectors so the agent can patch this file from a sanitized snapshot.

const { DriftError, AppError, CODES } = require('../core/errors');
const { now, truncate, sleep, withTimeout, Semaphore } = require('../core/util');
const { PoolRegistry } = require('../net/pool');
const { proxyToUrl } = require('../net/proxyUrl');
const hygiene = require('../ops/hygiene');
const { launchStagger, closeBrowserAndProfile, isCdpDisconnectError, killBrowserTree, profileDirOfChild } = require('../ops/chrome');
const { createSeededRng } = require('../core/sample');
const { sampleTimeVisited } = require('../content/timing');

const HOST = 'www.yelp.com';
const DOC_VERIFY = 'b63898b6758757ed72037460fdc3aa902b09c4b2099947245537c2dd0c7cf34e';

const gql = require('./yelp/gql');
const dom = require('./yelp/dom');
const {
  cookieHeader, batchEntries, operationNamesOf, isCreateReviewOp, firstError,
  createReviewEntry, findCreateReviewPayload, dataKeysOf, jsonOf, parseProfile,
} = gql;
const {
  tzOffsetMs, PAGE_MIN_BYTES, classifyPageLoad, ctaKindOf, pickReviewCta,
  editorLengthVerdict, REVIEW_CTA_PICK_FN, REVIEW_CTA_CLICK_JS, journeyProbeJs,
  encidFromReviewShare,
} = dom;

// Classify a /profile (or /user_details) HTML response using page structure,
// never raw i18n strings: a logged-in Yelp page embeds "Log In", hcaptcha and
// "We need to confirm it's really you" inside its translation JSON.
function parseProfilePageForGuard(status, text, url = '') {
  const s = Number(status) || 0;
  const t = String(text || '');
  const u = String(url || '');
  const m = t.match(/user_details\?userid=([A-Za-z0-9_-]+)/);
  const userid = m ? m[1] : null;
  const hasFirstName = /\bname\s*=\s*["']?first_name\b/i.test(t);
  if (s === 403 || s === 429) return { ok: false, login: false, retryable: true, status: s, userid, reason: `http_${s}` };
  if (s === 401) return { ok: false, login: true, retryable: false, status: s, userid, reason: 'unauthorized' };
  if (/\/login(?:[/?#]|$)/i.test(u)) return { ok: false, login: true, retryable: false, status: s, userid, reason: 'login_redirect' };
  if (userid || hasFirstName) return { ok: true, login: false, retryable: false, status: s, userid, reason: 'ok' };
  const hasPassword = /\bname\s*=\s*["']?password\b/i.test(t) || /\btype\s*=\s*["']password["']/i.test(t);
  const loginForm = /<form\b[^>]*\baction\s*=\s*["'][^"']*\/login[^"']*["']/i.test(t) || (hasPassword && /\/login/i.test(t));
  if (loginForm) return { ok: false, login: true, retryable: false, status: s, userid: null, reason: 'login_form' };
  if (s === 200) return { ok: false, login: true, retryable: false, status: s, userid: null, reason: 'no_profile_markers' };
  return { ok: false, login: false, retryable: true, status: s, userid: null, reason: `http_${s}` };
}

class YelpAdapter {  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.pools = new PoolRegistry({
      host: HOST,
      port: 443,
      protocol: this.cfg.adapters.protocol,
      fingerprint: this.cfg.adapters.fingerprint,
      connectMs: this.cfg.timeouts.connectMs,
      maxBodyBytes: this.cfg.adapters.maxBodyBytes,
    });
    this.browserSem = new Semaphore(Math.max(1, Number(this.cfg.action.browserConcurrency || 1)));
    this.gqlTransport = opts.gqlTransport || null;
    this.closed = false;
    this._closePromise = undefined;
  }

  _pool(ctx) {
    return this.pools.get({
      proxyUrl: ctx ? ctx.proxy_url : 'direct://',
      ua: ctx ? ctx.user_agent : null,
      protocol: this.cfg.adapters.protocol,
    });
  }

  _headers(ctx, extra = {}) {
    /** @type {Record<string, string|undefined>} */
    const h = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      origin: `https://${HOST}`,
      referer: `https://${HOST}/`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'upgrade-insecure-requests': '1',
      ...extra,
    };
    if (ctx) {
      h['user-agent'] = ctx.user_agent || undefined;
      const ck = cookieHeader(ctx.cookies, HOST, '/');
      if (ck) h.cookie = ck;
    }
    return h;
  }

  async _gql(ctx, op, docId, variables, operationType, timeoutMs) {
    const body = JSON.stringify([{ operationName: op, variables, extensions: { operationType, documentId: docId } }]);
    let res;
    if (this.gqlTransport) {
      res = await this.gqlTransport.gql({ op, body, opsHeader: op, timeoutMs: timeoutMs || this.cfg.timeouts.profileMs });
    } else {
      res = await this._pool(ctx).request({
        method: 'POST',
        path: '/gql/batch',
        headers: this._headers(ctx, { 'content-type': 'application/json', 'x-apollo-operation-name': op }),
        body,
        timeoutMs: timeoutMs || this.cfg.timeouts.profileMs,
      });
    }
    if (ctx && res.headers && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, op);
    const json = jsonOf(res.text);
    const html = /^\s*</.test(res.text);
    if (json === null) {
      if (html && /Log In|hcaptcha|We need to confirm/i.test(res.text)) {
        throw new AppError(CODES.SESSION_EXPIRED, `${op}: response was a login/captcha page`, { status: res.status });
      }
      throw new DriftError(`${op}: response is not JSON`, {
        stage: 'action', status: res.status, body: res.text,
        missing: ['json body', '0.data.<operation>', '0.errors'],
      });
    }
    return { res, json, html, err: firstError(json) };
  }

  // True GraphQL batching: several operations in one HTTP request on the same
  // keep-alive socket. Used by observer enrichment; the response array is in
  // operation order, so callers can map aliases by index.
  async _gqlBatch(ctx, operations, timeoutMs) {
    const ops = (Array.isArray(operations) ? operations : []).filter(Boolean);
    if (!ops.length) return { res: { status: 0, headers: {} }, json: [], err: null };
    const body = JSON.stringify(ops);
    let res;
    if (this.gqlTransport) {
      const names = ops.map(o => o.operationName).filter(Boolean);
      const opsHeader = names.slice(0, 4).join(',');
      res = await this.gqlTransport.gql({
        op: names.join(','), opsHeader, body, timeoutMs: timeoutMs || this.cfg.timeouts.profileMs,
      });
    } else {
      res = await this._pool(ctx).request({
        method: 'POST',
        path: '/gql/batch',
        headers: this._headers(ctx, {
          'content-type': 'application/json',
          'x-apollo-operation-name': ops.map(o => o.operationName).filter(Boolean).slice(0, 4).join(','),
        }),
        body,
        timeoutMs: timeoutMs || this.cfg.timeouts.profileMs,
      });
    }
    if (ctx && res.headers && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, 'gqlBatch');
    const json = jsonOf(res.text);
    if (json === null) {
      throw new DriftError('gqlBatch: response is not JSON', {
        stage: 'action', status: res.status, body: res.text,
        missing: ['json body', '0.data', '0.errors'],
      });
    }
    return { res, json: Array.isArray(json) ? json : [json], err: firstError(Array.isArray(json) ? json : [json]) };
  }

  _guardStatus(res, op) {
    if (res.status === 407 || res.status === 403) throw new AppError(CODES.PROXY_DEAD, `${op}: proxy rejected (${res.status})`, { status: res.status });
    if (res.status === 429) throw new AppError(CODES.RATE_LIMITED, `${op}: rate limited (429)`, { status: 429 });
    if (res.status === 401) throw new AppError(CODES.SESSION_EXPIRED, `${op}: unauthorized (401)`, { status: 401 });
    if (res.status >= 500) throw new AppError(CODES.NETWORK_TIMEOUT, `${op}: upstream ${res.status}`, { status: res.status });
  }

  async validateSession(ctx) {
    const res = await this._pool(ctx).request({
      method: 'GET',
      path: '/profile',
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && res.headers['set-cookie']) ctx.absorb(res.headers['set-cookie']);
    this._guardStatus(res, 'profile');
    const p = parseProfile(res.text);
    p.status = res.status;
    return { ok: res.status === 200 && !p.loggedOut, profile: p };
  }

  async profile(ctx) {
    const chk = await this.validateSession(ctx);
    const p = chk.profile;
    if (chk.ok && !p.markers.reviewCount && !p.markers.userId && !p.markers.login) {
      throw new DriftError('profile: expected markers not found', {
        stage: 'recon', status: p.status,
        body: '', // profile HTML is large; the shape is enough
        missing: ['"reviewCount"', '"userId"', 'Log In title'],
      });
    }
    return p;
  }

  // Discovery hash for the public review-bucket query. Yelp rotates it; an
  // operator can hot-patch config.adapters.docIds.verify or AGENT_DOC_VERIFY
  // without shipping a new build.
  _docVerify() {
    const fromCfg = this.cfg && this.cfg.adapters && this.cfg.adapters.docIds && this.cfg.adapters.docIds.verify;
    return String(fromCfg || process.env.AGENT_DOC_VERIFY || DOC_VERIFY);
  }

  async resolve(alias, proxyUrl) {
    const ctx = proxyUrl ? { proxy_url: proxyUrl, user_agent: '', cookies: [], absorb() {} } : null;
    const timeoutMs = this.cfg.timeouts.resolveMs;
    const r = await this._gql(ctx, 'NotRecommendedReviewsPageData', this._docVerify(), {
      businessEncidOrAlias: alias, nrrFirst: 1, nrrAfter: null, removedFirst: 1, removedAfter: null,
    }, 'query', timeoutMs);
    const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.businessByEncidOrAlias;
    if (!node || !node.encid) {
      throw new DriftError(`resolve: no business for ${alias}`, {
        stage: 'recon', status: r.res.status, body: r.res.text,
        missing: ['0.data.businessByEncidOrAlias', '0.data.businessByEncidOrAlias.encid'],
      });
    }
    return { biz: node.encid, alias: node.alias || alias, name: node.name || '' };
  }

  async verify(alias, encids, ctx) {
    // A filtered review can sit beyond the first 100 not-recommended edges on a
    // busy page. Four pages is the documented cap; if the connection still has
    // more, the caller must report `paged_out`, never a false `not_found`.
    const docId = (ctx && ctx.docVerify) || this._docVerify();
    const info = new Map();
    let after = null;
    let pages = 0;
    let filteredTruncated = false;
    let lastHasNext = false;
    for (let page = 0; page < 4; page++) {
      const r = await this._gql(ctx, 'NotRecommendedReviewsPageData', docId, {
        businessEncidOrAlias: alias, nrrFirst: 100, nrrAfter: after, removedFirst: 100, removedAfter: null,
      }, 'query', this.cfg.timeouts.precheckMs);
      const node = r.json && r.json[0] && r.json[0].data && r.json[0].data.businessByEncidOrAlias;
      if (!node) {
        throw new DriftError(`verify: no business node for ${alias}`, {
          stage: 'action', status: r.res.status, body: r.res.text,
          missing: ['0.data.businessByEncidOrAlias', 'notRecommendedReviews.edges', 'adminRemovedReviews.edges'],
        });
      }
      if (!node.notRecommendedReviews && !node.adminRemovedReviews) {
        throw new DriftError(`verify: review buckets missing for ${alias}`, {
          stage: 'action', status: r.res.status, body: r.res.text,
          missing: ['notRecommendedReviews', 'adminRemovedReviews', 'recommendedReviews'],
        });
      }
      for (const [state, edges] of [
        ['filtered', (node.notRecommendedReviews && node.notRecommendedReviews.edges) || []],
        ['removed', page === 0 ? ((node.adminRemovedReviews && node.adminRemovedReviews.edges) || []) : []],
      ]) {
        for (const e of edges) {
          const n = (e && e.node) || {};
          if (n.encid) info.set(n.encid, { encid: n.encid, state });
        }
      }
      pages = page + 1;
      const conn = node.notRecommendedReviews;
      lastHasNext = !!(conn && conn.pageInfo && conn.pageInfo.hasNextPage);
      const wanted = Array.isArray(encids) ? encids : [];
      if (wanted.length && wanted.every(e => info.has(e))) break;
      if (!conn || !conn.pageInfo || !conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break;
      after = conn.pageInfo.endCursor;
      if (page === 3 && lastHasNext) filteredTruncated = true;
    }
    const out = /** @type {any[] & { filteredTruncated?: boolean }} */ ((encids || []).map(encid => info.get(encid) || { encid, state: 'recommended' }));
    // Array property keeps the old return shape while carrying the truncation
    // signal to Observer.verifyEncids.
    out.filteredTruncated = filteredTruncated;
    return out;
  }

  _createInput(job) {
    const input = {
      businessEncid: job.biz,
      rating: Number(job.rating) || 5,
      comment: String(job.text || ''),
      // The origin must describe how the user reached the form. Hardcoding the
      // button name while never opening /biz/<alias> is a top-tier signal, so
      // callers pass the origin they actually observed; the config value is
      // only the last-resort default.
      reviewOrigin: job.reviewOrigin
        || (this.cfg && this.cfg.adapters && this.cfg.adapters.reviewOrigin)
        || 'biz-details-war-button',
    };
    if (job.timeVisited !== false) {
      // ExecuteEngine samples timeVisited from the target's real hours_json
      // (evening businesses included). That value is the single source of truth:
      // it is forwarded verbatim and later stored in result.timeVisited. Only a
      // caller that never sampled (no hours, adapter used standalone) falls back
      // to the generic 11:00-20:00 window here.
      const direct = Number(job.timeVisited);
      if (Number.isFinite(direct) && direct > 0) {
        input.timeVisited = direct;
      } else {
        input.timeVisited = sampleTimeVisited({
          now: Date.now(),
          seed: `adapter:${job.id || job.alias || 'unknown'}`,
          hours: { open: 11, close: 20, days: [0, 1, 2, 3, 4, 5, 6] },
          minDays: 1,
          maxDays: 21,
        }).ts;
      }
    }
    return input;
  }

  // Wrap the response parser so a drift still carries where we navigated and
  // exactly what the submit attempt did.
  _classifyWithMeta(dom, journey) {
    try {
      return this._classify(dom.status, dom.body, false, dom.json);
    } catch (e) {
      if (e && (e.name === 'DriftError' || e.code === CODES.SCHEMA_DRIFT)) {
        e.meta = {
          ...(e.meta || {}),
          url: (dom && dom.url) || null,
          journey: journey || null,
          submitAttempt: (dom && dom.submitAttempt) || null,
        };
      }
      throw e;
    }
  }

  _classify(status, text, html, json) {
    const hit = createReviewEntry(json);
    const first = batchEntries(json)[0];
    const node = hit && hit.node;
    const err = (hit && hit.error) || null;
    if (!hit) {
      throw new DriftError('create: neither createReview nor errors present', {
        stage: 'action', status, body: text,
        missing: ['data.createReview', 'data.createReview.code', 'data.createReview.review.encid', 'errors'],
      });
    }
    const code = (node && node.code) || (err && (err.code || err.message)) || null;
    const encid = node && node.review && node.review.encid ? node.review.encid : null;
    if (!encid && !err && (!code || /^(OK|SUCCESS|CREATED)$/i.test(String(code)))) {
      throw new DriftError('create: success response without review id', {
        stage: 'action', status, body: text,
        missing: ['data.createReview.review.encid', 'review_id'],
      });
    }
    const out = {
      status,
      code: code == null ? null : String(code),
      msg: truncate((err && err.message) || '', 300),
      encid,
      html: !!html,
      text: truncate(text, 600),
      shape: { kind: 'json', keys: Object.keys((node || first || {})).slice(0, 12) },
      blocked: status === 403 || status === 429,
    };
    if (encid) out.verdict = 'created';
    else if (/CANNOT_CREATE_REVIEW_UPDATE|UPDATE/.test(String(code || ''))) out.verdict = 'already';
    else if (/UNCONFIRMED|FORBIDDEN|NEEDS_EMAIL|EMAIL_NOT_CONFIRMED|require_link/i.test(String(code || '')) || /confirm it's really you/i.test(text)) out.verdict = 'needs_email';
    else if (out.blocked) out.verdict = 'blocked';
    else out.verdict = 'create_error';
    return out;
  }

  // Same reconcile, but executed inside the account's live Chrome session
  // (page-context fetch). Cookies never leave the browser: no zss/ys is sent
  // through the Node TLS pool for an authenticated read.
  async listMyReviewsInBrowser(handle, alias) {
    if (!handle || typeof handle.send !== 'function' || typeof handle.ev !== 'function') {
      throw new AppError(CODES.CONFIG_ERROR, 'browser handle is required for an in-page reconcile');
    }
    const attached = await handle.send('Target.attachToTarget', { targetId: handle.first, flatten: true });
    const sid = attached && attached.result && attached.result.sessionId;
    if (!sid) throw new AppError(CODES.NETWORK_TIMEOUT, 'browser reconcile: cannot attach to page');
    const lane = { sid };
    await handle.sendS(lane, 'Page.navigate', { url: `https://${HOST}/profile` });
    const raw = await handle.ev(lane, `(async () => {
      try {
        const r = await fetch('/profile', { credentials: 'include' });
        const t = await r.text();
        return JSON.stringify({ status: r.status, text: t, url: r.url });
      } catch (e) { return JSON.stringify({ status: 0, error: String((e && e.message) || e).slice(0, 120) }); }
    })()`);
    let j = null;
    try { j = JSON.parse(raw || 'null'); } catch (e) { j = null; }
    if (!j) throw new AppError(CODES.NETWORK_TIMEOUT, 'browser reconcile: empty response');
    if (j.error) throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile: ${j.error}`);
    const guard = parseProfilePageForGuard(j.status, j.text, j.url);
    if (!guard.ok) {
      if (guard.retryable) throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile: HTTP ${guard.status || j.status}`);
      if (guard.login) throw new AppError(CODES.SESSION_EXPIRED, 'browser reconcile: session requires re-login');
      throw new AppError(CODES.SCHEMA_DRIFT, `browser reconcile: ${guard.reason}`, {
        missing: ['user_details?userid', 'profile review list'], status: guard.status,
      });
    }
    if (!guard.userid) {
      throw new AppError(CODES.SCHEMA_DRIFT, 'browser reconcile: no_user_details', {
        missing: ['user_details?userid', 'profile review list'], status: guard.status,
      });
    }
    const detailsPath = '/user_details?userid=' + encodeURIComponent(guard.userid);
    const raw2 = await handle.ev(lane, `(async () => {
      try {
        const r = await fetch(${JSON.stringify(detailsPath)}, { credentials: 'include' });
        const t = await r.text();
        return JSON.stringify({ status: r.status, text: t, url: r.url });
      } catch (e) { return JSON.stringify({ status: 0, error: String((e && e.message) || e).slice(0, 120) }); }
    })()`);
    let j2 = null;
    try { j2 = JSON.parse(raw2 || 'null'); } catch (e) { j2 = null; }
    if (!j2) throw new AppError(CODES.NETWORK_TIMEOUT, 'browser reconcile: empty response');
    if (j2.error) throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile: ${j2.error}`);
    const s2 = Number(j2.status) || 0;
    if (s2 === 403 || s2 === 429) throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile: HTTP ${s2}`);
    if (s2 === 401 || /\/login(?:[/?#]|$)/i.test(String(j2.url || ''))) {
      throw new AppError(CODES.SESSION_EXPIRED, 'browser reconcile: session requires re-login');
    }
    if (s2 && s2 !== 200) throw new AppError(CODES.NETWORK_TIMEOUT, `browser reconcile: HTTP ${s2}`);
    const out = [];
    const re = /href=["'][^"']*\/biz\/([A-Za-z0-9_-]+)[^"']*(?:[?&]|&amp;)hrid=([A-Za-z0-9_-]{15,})[^"']*["']/g;
    let x;
    while ((x = re.exec(String(j2.text || '')))) out.push({ alias: x[1], encid: x[2] });
    return out;
  }

  async listMyReviews(ctx) {
    const pool = this._pool(ctx);
    const p = await pool.request({
      method: 'GET',
      path: '/profile',
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && p.headers && p.headers['set-cookie']) ctx.absorb(p.headers['set-cookie']);
    if (Number(p.status) === 403 || Number(p.status) === 429) {
      throw new AppError(CODES.NETWORK_TIMEOUT, `myReviews: HTTP ${p.status}`);
    }
    this._guardStatus(p, 'myReviews');
    const guard = parseProfilePageForGuard(p.status, p.text, p.url || '');
    if (!guard.ok) {
      if (guard.retryable) throw new AppError(CODES.NETWORK_TIMEOUT, `myReviews: HTTP ${guard.status || p.status}`);
      if (guard.login) {
        throw new AppError(CODES.SESSION_EXPIRED, 'myReviews: profile requires login/challenge', { status: p.status });
      }
      throw new DriftError('myReviews: profile layout has no user_details link', {
        stage: 'action', status: p.status, body: p.text,
        missing: ['user_details?userid', 'profile review list'],
      });
    }
    if (!guard.userid) {
      throw new DriftError('myReviews: profile layout has no user_details link', {
        stage: 'action', status: p.status, body: p.text,
        missing: ['user_details?userid', 'profile review list'],
      });
    }
    const h = await pool.request({
      method: 'GET',
      path: '/user_details?userid=' + encodeURIComponent(guard.userid),
      headers: this._headers(ctx, {
        accept: 'text/html,application/xhtml+xml',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
      timeoutMs: this.cfg.timeouts.profileMs,
    });
    if (ctx && h.headers && h.headers['set-cookie']) ctx.absorb(h.headers['set-cookie']);
    if (Number(h.status) === 403 || Number(h.status) === 429) {
      throw new AppError(CODES.NETWORK_TIMEOUT, `myReviews: HTTP ${h.status}`);
    }
    this._guardStatus(h, 'myReviews');
    const out = [];
    const re = /href=["'][^"']*\/biz\/([A-Za-z0-9_-]+)[^"']*(?:[?&]|&amp;)hrid=([A-Za-z0-9_-]{15,})[^"']*["']/g;
    let x;
    while ((x = re.exec(h.text || ''))) out.push({ alias: x[1], encid: x[2] });
    return out;
  }

  // Resolve an edit-only CTA into a terminal `already` result. A failure to
  // read the author's own profile is not drift: the review may still exist and
  // a retry must not submit a second one.
  async _reconcileEdit(ctx, alias) {
    try {
      const rows = await this.listMyReviews(ctx);
      const hit = (Array.isArray(rows) ? rows : []).find(r => r && String(r.alias || '') === String(alias || ''));
      return { found: !!hit, encid: hit && hit.encid ? hit.encid : null };
    } catch (e) {
      this.log.warn('edit_cta_reconcile_failed', {
        alias, error: String((e && e.message) || e).slice(0, 160),
      });
      return { found: false, encid: null };
    }
  }

  async create(ctx, job) {
    const input = this._createInput(job);
    if (this.cfg.adapters.actionTransport !== 'browser') {
      // A GQL CreateReview sent from Node has no /biz page behind it, which is
      // exactly the "API call without a page load" signal Yelp scores. The
      // mutation is only allowed through the browser transport.
      throw new AppError(CODES.CONFIG_ERROR, `adapters.actionTransport=${this.cfg.adapters.actionTransport} cannot submit reviews`, {
        hint: 'Set adapters.actionTransport: browser in config.yaml.',
      });
    }
    {
      // Exact Chrome TLS/HTTP2 + cookies: execute the mutation inside the page.
      // The AbortSignal is the timeout contract: when the engine's hard budget
      // expires, the adapter closes the tab/browser instead of leaking Chrome.
      return this.browserSem.use(async () => {
        const ac = new AbortController();
        const outer = job.signal;
        const onOuterAbort = () => ac.abort();
        if (outer) {
          if (outer.aborted) ac.abort();
          else outer.addEventListener('abort', onOuterAbort, { once: true });
        }
        try {
          // Attached from ./yelp/browser.js after the class (same prototype).
          const work = /** @type {any} */ (this)._createInBrowser(ctx, {
            ...input,
            alias: job.alias || null,
            biz: job.biz || input.businessEncid || null,
            city: job.city || null,
            ts: job.ts,
            id: job.id,
            handle: job.handle || null,
            profileDir: job.profileDir || null,
            profileLoggedIn: !!job.profileLoggedIn,
            locale: job.locale || 'en-US',
            tz: job.tz || null,
            onPhase: job.onPhase || null,
            resolveVisit: job.resolveVisit || null,
            signal: ac.signal,
          });
          work.catch(() => {});
          return await withTimeout(work, this.cfg.timeouts.browserCreateMs, CODES.TIMEOUT);
        } finally {
          ac.abort();
          if (outer) {
            try { outer.removeEventListener('abort', onOuterAbort); } catch (e) { /* ignore */ }
          }
        }
      });
    }
  }

  // Open the account's persistent profile and decide logged-in vs login-required
  // from /profile. The browser is returned to the caller so a login can happen in
  // the SAME window (no second Chrome).
  async openProfile({ proxy, tz, locale, profileDir, ip, timeoutMs, readStats, email, blockHeavyAssets, skipSessionCheck, stagger, precheckCookies }) {
    let loginFarmMod;
    try { loginFarmMod = require('../browser/loginfarm'); }
    catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `browser profile unavailable: ${e.message}`);
    }
    if (profileDir) hygiene.cleanStaleProfileLocks(profileDir, { log: this.log });
    // Serialize the launch with every other worker and keep the window-size seed
    // a string. Passing the proxy object made windowSizeFor hash "[object
    // Object]", so every account looked identical to the fingerprint.
    const stag = stagger && typeof stagger === 'object' ? stagger : {};
    const stagOpts = { cfg: this.cfg, log: this.log };
    if (stag.minMs != null) stagOpts.minMs = stag.minMs;
    if (stag.maxMs != null) stagOpts.maxMs = stag.maxMs;
    if (stag.windowMs != null) stagOpts.windowMs = stag.windowMs;
    await launchStagger(stagOpts);
    const B = await loginFarmMod.openBrowser({
      proxy, cacheDir: require('path').join(this.cfg.cacheDir, 'farm'), profileDir, assets: true, log: this.log,
      seed: email || profileDir || (proxy && proxy.key),
    });
    // Validation of a brand-new temp profile has no cookies to probe: go
    // straight to login in this same browser/proxy instead of wasting
    // /profile + /user_details requests.
    if (skipSessionCheck === true) {
      return { browser: B, loggedIn: false, loginRequired: true, skippedCheck: true, url: 'about:blank' };
    }
    // Hard budget for the status probe itself: never let a slow proxy turn this
    // into a multi-minute hang. The caller wraps browser launch separately.
    const budget = Math.max(5000, Number(timeoutMs || this.cfg.timeouts.profileCheckMs || 20000));
    const check = await loginFarmMod.checkProfileSession(B, {
      tz, locale, ip, timeoutMs: budget, readStats: !!readStats, blockHeavyAssets: !!blockHeavyAssets,
      precheckCookies: Array.isArray(precheckCookies) ? precheckCookies : null,
    });
    return { browser: B, ...check };
  }

  async login({ email, pass, proxy, tz, locale, profileDir, keepBrowser, browser, blockHeavyAssets, fastFail, stagger }) {
    let loginFarm;
    try {
      ({ loginFarm } = require('../browser/loginfarm'));
    } catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `login farm unavailable: ${e.message}`, {
        hint: 'Chrome + pipeline/lib dependencies are required for a cold login',
      });
    }
    const rows = [];
    const started = now();
    // A login that reuses an already-open browser must not stagger: that would
    // add seconds between the profile probe and the actual submit for no gain.
    if (!browser) {
      const stag = stagger && typeof stagger === 'object' ? stagger : {};
      const stagOpts = { cfg: this.cfg, log: this.log };
      if (stag.minMs != null) stagOpts.minMs = stag.minMs;
      if (stag.maxMs != null) stagOpts.maxMs = stag.maxMs;
      if (stag.windowMs != null) stagOpts.windowMs = stag.windowMs;
      await launchStagger(stagOpts);
    }
    const res = await loginFarm({
      accounts: [{ email, pass }],
      browser: browser || null,
      proxy,
      lanes: 1,
      tz: tz || this.cfg.recon.defaultTz,
      budget: 1,
      cacheDir: require('path').join(this.cfg.cacheDir, 'farm'),
      ip: proxy && proxy.key,
      profile: true,
      locale: locale || 'en-US',
      profileDir: profileDir || undefined,
      assets: true,
      blockHeavyAssets: !!blockHeavyAssets,
      fastFail: !!fastFail,
      keepBrowser: !!keepBrowser,
      seed: email || profileDir || (proxy && proxy.key),
      onRow: row => rows.push(row),
    });
    const row = rows[0] || { state: 'unknowable', body: 'login farm produced no row' };
    return { row, stats: res && res.stats, browser: res && res.browser ? res.browser : null, ms: now() - started };
  }

  async probe(proxyUrl) {
    const ctx = { proxy_url: proxyUrl || 'direct://', user_agent: '', cookies: [], absorb() {} };
    const t0 = now();
    try {
      const res = await this._pool(ctx).request({
        method: 'GET',
        path: '/robots.txt',
        headers: { accept: '*/*' },
        timeoutMs: this.cfg.timeouts.probeMs,
      });
      return { ok: res.status > 0 && res.status < 500, status: res.status, ms: now() - t0, protocol: res.protocol };
    } catch (e) {
      return { ok: false, status: e.status || 0, code: e.code || CODES.NETWORK_TIMEOUT, ms: now() - t0 };
    }
  }

  close() {
    if (this.closed) return this._closePromise;
    this.closed = true;
    this.pools.close();
    if (this.gqlTransport && typeof this.gqlTransport.close === 'function') {
      let closed = null;
      try { closed = this.gqlTransport.close(); } catch (e) { closed = null; }
      this._closePromise = Promise.resolve(closed).catch(() => {});
      return this._closePromise;
    }
    return undefined;
  }
}

// Browser/DOM choreography lives in ./yelp/browser.js; attaching it here keeps
// one prototype (and one test surface) while the file stays a facade.
Object.assign(YelpAdapter.prototype, require('./yelp/browser').methods);

function createYelpAdapter(opts) {
  return new YelpAdapter(opts);
}

module.exports = { createYelpAdapter, YelpAdapter, parseProfilePageForGuard, parseProfile, cookieHeader, classifyPageLoad, ctaKindOf, pickReviewCta, editorLengthVerdict, journeyProbeJs, createReviewEntry, findCreateReviewPayload, operationNamesOf, encidFromReviewShare, HOST, sleep };
