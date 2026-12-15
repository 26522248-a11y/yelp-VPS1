'use strict';
// Deterministic in-memory adapter used by --offline, CI and the test suite.
// Fault injection is env-driven so the agent can rehearse exit codes 2/3/4:
//   AGENT_MOCK_DRIFT=1          -> create() raises SCHEMA_DRIFT (exit 3)
//   AGENT_MOCK_RATE=1           -> create() raises RATE_LIMITED (exit 2)
//   AGENT_MOCK_PROXY_DEAD=1     -> recon raises PROXY_DEAD (exit 4)
//   AGENT_MOCK_SESSION_EXPIRED=1-> validateSession fails => sessions expire (exit 4)
//   AGENT_MOCK_NEEDS_EMAIL=1    -> create() returns needs_email (quarantine)
//   AGENT_MOCK_DELAY_MS=500     -> every call sleeps (timeout tests)
//   AGENT_MOCK_DRIFT_STAGE=recon|action (default action)

const { DriftError, AppError, CODES } = require('../core/errors');
const { now, sha1, sleep, parseBool } = require('../core/util');

function faultsFromEnv(env = process.env) {
  return {
    drift: parseBool(env.AGENT_MOCK_DRIFT, false),
    driftStage: env.AGENT_MOCK_DRIFT_STAGE || 'action',
    rate: parseBool(env.AGENT_MOCK_RATE, false),
    proxyDead: parseBool(env.AGENT_MOCK_PROXY_DEAD, false),
    sessionExpired: parseBool(env.AGENT_MOCK_SESSION_EXPIRED, false),
    loginRequired: parseBool(env.AGENT_MOCK_LOGIN_REQUIRED, false),
    homeAddress: String(env.AGENT_MOCK_HOME_ADDRESS || '').trim() || null,
    needsEmail: parseBool(env.AGENT_MOCK_NEEDS_EMAIL, false),
    missingReview: parseBool(env.AGENT_MOCK_MISSING_REVIEW, false),
    link: parseBool(env.AGENT_MOCK_LINK, false),
    existing: String(env.AGENT_MOCK_EXISTING || '').split(',').filter(Boolean).map(x => {
      const i = x.indexOf(':');
      return i > 0 ? { alias: x.slice(0, i), encid: x.slice(i + 1) } : null;
    }).filter(Boolean),
    delayMs: Number(env.AGENT_MOCK_DELAY_MS || 0),
  };
}

const MOCK_HTML = `<!doctype html><html><head><title>Yelp</title>
<script>window.__STATE__={"token":"secret-token-abc"};</script>
<style>.a{background:url(data:image/png;base64,${'A'.repeat(300)})}</style></head>
<body><main><div id="root" class="layout"><form action="/writeareview" method="post">
<input name="csrf" value="do-not-leak" type="hidden"><label for="rating">Rating</label>
<button type="submit" data-testid="submit-review">Post Review</button></div></main>
<svg width="10"><path d="M0 0"/></svg></body></html>`;

class MockAdapter {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.faults = opts.faults || faultsFromEnv();
    this.seq = 0;
    this.closed = false;
  }

  async _delay() {
    if (this.faults.delayMs > 0) await sleep(this.faults.delayMs);
  }

  _session(tz) {
    return {
      cookies: [
        { name: 'zss', value: 'mock-session-cookie', domain: '.yelp.com', path: '/', expires: 0, httpOnly: true, secure: true },
        { name: 'ys', value: 'mock-ys', domain: '.yelp.com', path: '/', expires: 0, httpOnly: true, secure: true },
      ],
      ua: 'agent-mock/1.0',
      tz: tz || (this.cfg && this.cfg.recon && this.cfg.recon.defaultTz) || null,
      ip: '203.0.113.7',
      savedAt: new Date().toISOString(),
    };
  }

  _fakeBrowser() {
    return { id: `mock-chrome-${++this.seq}`, closed: false, close() { this.closed = true; } };
  }

  async openProfile({ tz }) {
    await this._delay();
    if (this.faults.proxyDead) throw new AppError(CODES.PROXY_DEAD, 'mock: proxy rejected CONNECT (407)', { status: 407 });
    const browser = this._fakeBrowser();
    if (this.faults.link || this.faults.sessionExpired || this.faults.loginRequired) {
      return {
        loggedIn: false, loginRequired: true, reason: 'login_redirect', browser,
        url: 'https://www.yelp.com/login/',
        state: { url: 'https://www.yelp.com/login/', title: 'Log In - Yelp', status: 200, readyState: 'interactive', hasZss: false, elapsedMs: 5 },
      };
    }
    return {
      loggedIn: true,
      loginRequired: false,
      session: this._session(tz),
      browser,
      url: 'https://www.yelp.com/user_details?userid=mock',
      ...(this.faults.homeAddress ? {
        stats: { name: 'Mock User', reviews: 12, photos: 3, friends: 4, avatar: true, elite: false },
        homeAddress: this.faults.homeAddress,
      } : {}),
    };
  }

  async login({ email, tz, browser }) {
    await this._delay();
    if (this.faults.proxyDead) throw new AppError(CODES.PROXY_DEAD, 'mock: proxy rejected CONNECT (407)', { status: 407 });
    if (this.faults.link) {
      return { row: { email, state: 'link', session: null, body: 'confirm it\'s really you' }, stats: {}, browser, ms: 5 };
    }
    this.seq++;
    return {
      row: {
        email,
        state: 'ok',
        session: this._session(tz),
        stats: { reviews: 12, photos: 3, friends: 4, avatar: true, elite: false },
        homeAddress: this.faults.homeAddress || undefined,
        body: 'ok',
      },
      stats: { ok: 1 },
      browser: browser || this._fakeBrowser(),
      ms: 5,
    };
  }

  async validateSession(ctx) {
    await this._delay();
    if (this.faults.proxyDead) throw new AppError(CODES.PROXY_DEAD, 'mock: proxy 407 during session check', { status: 407 });
    if (this.faults.sessionExpired) {
      return { ok: false, profile: { status: 200, loggedOut: true, reviews: 0, photos: 0, friends: 0, avatar: false, elite: false } };
    }
    return {
      ok: true,
      profile: {
        status: 200, loggedOut: false, reviews: 12, photos: 3, friends: 4,
        name: 'Mock User', avatar: true, elite: false,
        markers: { reviewCount: true, userId: true, login: false, captcha: false },
      },
    };
  }

  async profile(ctx) {
    const r = await this.validateSession(ctx);
    return r.profile;
  }

  async resolve(alias) {
    await this._delay();
    if (this.faults.drift && this.faults.driftStage === 'recon') {
      throw new DriftError('mock: businessByEncidOrAlias missing', {
        stage: 'recon', status: 200, body: MOCK_HTML,
        missing: ['0.data.businessByEncidOrAlias', '0.data.businessByEncidOrAlias.encid'],
      });
    }
    return { biz: 'BIZ-' + sha1(alias).slice(0, 12).toUpperCase(), alias, name: `Mock ${alias}` };
  }

  async verify(alias, encids) {
    await this._delay();
    return (encids || []).map(encid => ({ encid, state: 'filtered' }));
  }

  async listMyReviews() {    await this._delay();
    return this.faults.existing.map(x => ({ alias: x.alias, encid: x.encid }));
  }

  // No DOM in the mock; the action engine then uses the local 11-20 fallback.
  async create(ctx, job) {
    await this._delay();
    // A real browser calls onPhase('submit') immediately before the Post click.
    // The mock must do the same so target pacing and the mutated flag are
    // exercised by offline end-to-end tests.
    if (job && typeof job.onPhase === 'function') await job.onPhase('submit');
    if (this.faults.missingReview) {
      return {
        status: 200, code: null, msg: '', encid: null, html: false,
        text: '{"data":{"createReview":{"code":"OK"}}}',
        shape: { kind: 'json', keys: ['data'] }, verdict: 'created', blocked: false,
      };
    }
    if (this.faults.drift && this.faults.driftStage !== 'recon') {
      throw new DriftError('mock: createReview missing from response', {
        stage: 'action', status: 200, body: MOCK_HTML,
        missing: ['0.data.createReview', '0.data.createReview.code', '0.data.createReview.review.encid', '0.errors'],
      });
    }
    if (this.faults.rate) {
      throw new AppError(CODES.RATE_LIMITED, 'mock: 429 too many requests', { status: 429 });
    }
    if (this.faults.needsEmail) {
      return {
        status: 200, code: 'NEEDS_EMAIL', msg: 'confirm it\'s really you', encid: null,
        html: false, text: '{"errors":[{"message":"confirm it\'s really you"}]}',
        shape: { kind: 'json', keys: ['errors'] }, verdict: 'needs_email', blocked: false,
      };
    }
    this.seq++;
    const encid = 'MOCK-' + sha1(`${job.biz}|${ctx && ctx.user_agent}|${this.seq}`).slice(0, 16);
    return {
      status: 200, code: null, msg: '', encid, html: false,
      text: `{"data":{"createReview":{"code":"OK","review":{"encid":"${encid}"}}}}`,
      shape: { kind: 'json', keys: ['data'] }, verdict: 'created', blocked: false,
      at: new Date(now()).toISOString(),
    };
  }

  async probe() {
    await this._delay();
    if (this.faults.proxyDead) return { ok: false, status: 407, code: CODES.PROXY_DEAD, ms: 5 };
    return { ok: true, status: 200, ms: 5, protocol: 'mock' };
  }

  close() {
    this.closed = true;
  }
}

module.exports = { MockAdapter, faultsFromEnv, MOCK_HTML };
