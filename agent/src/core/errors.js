'use strict';
// Failure taxonomy + semantic exit codes.
// Every failure must land on exactly one code; "unknown" is never silent.

const EXIT = Object.freeze({
  OK: 0,        // normal completion
  CONFIG: 1,    // config / syntax / usage error
  TRANSIENT: 2, // rate limit, circuit breaker, timeout -> rest or rotate
  DRIFT: 3,     // schema/DOM drift -> read snapshot, patch parser
  RESOURCE: 4,  // proxies dead or sessions expired in bulk -> refill / re-auth
});

const CODES = Object.freeze({
  OK: 'OK',
  CONFIG_ERROR: 'CONFIG_ERROR',
  USAGE_ERROR: 'USAGE_ERROR',
  LOCKED: 'LOCKED',
  PROXY_DEAD: 'PROXY_DEAD',
  PROXY_EXHAUSTED: 'PROXY_EXHAUSTED',
  PINNED_PROXY_DEAD: 'PINNED_PROXY_DEAD',
  PINNED_PROXY_COOLDOWN: 'PINNED_PROXY_COOLDOWN',
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
  TIMEOUT: 'TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  AUTH_INVALID: 'AUTH_INVALID',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  NEEDS_EMAIL: 'NEEDS_EMAIL',
  LINK_ROTATE_RETRY: 'LINK_ROTATE_RETRY',
  ACCOUNT_BANNED: 'ACCOUNT_BANNED',
  TARGET_CONDITION_NOT_MET: 'TARGET_CONDITION_NOT_MET',
  TARGET_COOLDOWN: 'TARGET_COOLDOWN',
  ACCOUNT_COOLDOWN: 'ACCOUNT_COOLDOWN',
  SCHEMA_DRIFT: 'SCHEMA_DRIFT',
  RESPONSE_TOO_LARGE: 'RESPONSE_TOO_LARGE',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  NO_ACCOUNT: 'NO_ACCOUNT',
  NO_TEXT: 'NO_TEXT',
  CHALLENGE_BLOCKED: 'CHALLENGE_BLOCKED',
  PAGE_LOAD_INCOMPLETE: 'PAGE_LOAD_INCOMPLETE',
  TARGET_NOT_ENRICHED: 'TARGET_NOT_ENRICHED',
  ACCOUNT_GEO_UNPINNED: 'ACCOUNT_GEO_UNPINNED',
  EXACT_IP_COLLISION: 'EXACT_IP_COLLISION',
  SUBNET_24_COLLISION: 'SUBNET_24_COLLISION',
  PROXY_GEO_MISMATCH: 'PROXY_GEO_MISMATCH',
  OBSERVER_GATEWAY_OVERLAP: 'OBSERVER_GATEWAY_OVERLAP',
  TARGET_TOO_SMALL: 'TARGET_TOO_SMALL',
  TARGET_NRR_SPIKE: 'TARGET_NRR_SPIKE',
  ACCOUNT_NR_COOLDOWN: 'ACCOUNT_NR_COOLDOWN',
  LLM_ERROR: 'LLM_ERROR',
  GPM_SESSION_FAILED: 'GPM_SESSION_FAILED',
  GPM_INFRA: 'GPM_INFRA',
  GPM_TZ_MISMATCH: 'GPM_TZ_MISMATCH',
  METRO_MISMATCH: 'METRO_MISMATCH',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
});

const RETRYABLE = new Set([
  CODES.NETWORK_TIMEOUT, CODES.TIMEOUT, CODES.RATE_LIMITED, CODES.CIRCUIT_OPEN,
  CODES.LEASE_EXPIRED, CODES.PROXY_DEAD, CODES.SESSION_EXPIRED, CODES.UNKNOWN_ERROR,
  CODES.TARGET_COOLDOWN,
  CODES.ACCOUNT_COOLDOWN,
  CODES.CHALLENGE_BLOCKED,
  CODES.PAGE_LOAD_INCOMPLETE,
  CODES.PINNED_PROXY_COOLDOWN,
  CODES.LINK_ROTATE_RETRY,
  CODES.EXACT_IP_COLLISION,
  CODES.SUBNET_24_COLLISION,
  CODES.ACCOUNT_NR_COOLDOWN,
  CODES.TARGET_NRR_SPIKE,
]);

const PERMANENT = new Set([
  CODES.SCHEMA_DRIFT, CODES.RESPONSE_TOO_LARGE, CODES.ACCOUNT_BANNED, CODES.AUTH_INVALID,
  CODES.VALIDATION_FAILED, CODES.CONFIG_ERROR, CODES.USAGE_ERROR, CODES.TARGET_CONDITION_NOT_MET,
  CODES.NEEDS_EMAIL, CODES.TARGET_NOT_ENRICHED, CODES.ACCOUNT_GEO_UNPINNED,
  CODES.PINNED_PROXY_DEAD, CODES.LLM_ERROR,
  CODES.PROXY_GEO_MISMATCH, CODES.OBSERVER_GATEWAY_OVERLAP, CODES.TARGET_TOO_SMALL,
]);

class AppError extends Error {
  constructor(code, message, meta = {}) {
    super(message || code);
    this.name = 'AppError';
    this.code = CODES[code] ? code : CODES.UNKNOWN_ERROR;
    this.meta = meta || {};
    this.retryable = RETRYABLE.has(this.code);
    this.permanent = PERMANENT.has(this.code);
  }
}

class DriftError extends AppError {
  constructor(message, meta = {}) {
    super(CODES.SCHEMA_DRIFT, message, meta);
    this.name = 'DriftError';
    this.missing = Array.isArray(meta.missing) ? meta.missing : [];
    this.status = meta.status || null;
    this.body = meta.body;
    this.url = meta.url || '';
    this.stage = meta.stage || '';
  }
}

function codeOf(e) {
  if (!e) return CODES.UNKNOWN_ERROR;
  if (e.code && CODES[e.code]) return e.code;
  const msg = String(e.message || e).toLowerCase();
  const status = Number(e.status || (e.meta && e.meta.status) || 0);
  if (/locked|another (run|command)/.test(msg)) return CODES.LOCKED;
  // A profile probe that could not resolve its state (timeout / stalled page)
  // is a transport problem: retryable, never AUTH_INVALID.
  if (/profile[_ ]?check[_ ]?(inconclusive|timeout)/.test(msg)) return CODES.NETWORK_TIMEOUT;
  if (/proxy exhausted|no .*proxies|proxy pool (is )?empty/.test(msg)) return CODES.PROXY_EXHAUSTED;
  if (/pinned proxy.*(dead|missing|re-pin)/.test(msg)) return CODES.PINNED_PROXY_DEAD;
  if (/pinned proxy.*(cooldown|cooling)|retryafterms/.test(msg)) return CODES.PINNED_PROXY_COOLDOWN;
  if (/407|proxy auth|proxy 40\d|dead proxy/.test(msg)) return CODES.PROXY_DEAD;
  if (status === 407 || status === 403) return CODES.PROXY_DEAD;
  if (/429|rate.?limit|too many requests/.test(msg)) return CODES.RATE_LIMITED;
  if (/timed?\s?out|etimedout|econnreset|eai_again|enotfound|socket hang|network (error|timeout|failure)|net::|fetch failed|aborted/.test(msg)) return CODES.NETWORK_TIMEOUT;
  if (status === 401 || /unauthor|logged out|log ?in required|no zss|session expired/.test(msg)) return CODES.SESSION_EXPIRED;
  if (/email|confirm it's really you|require_link|two.factor/.test(msg)) return CODES.NEEDS_EMAIL;
  if (/incorrect|bad password|closed account|sai pass|banned/.test(msg)) return CODES.ACCOUNT_BANNED;
  if (/schema|unexpected shape|missing field|missing path|drift|parse/.test(msg)) return CODES.SCHEMA_DRIFT;
  if (/too large|body limit/.test(msg)) return CODES.RESPONSE_TOO_LARGE;
  if (/cannot create|not eligible|condition|business closed/.test(msg)) return CODES.TARGET_CONDITION_NOT_MET;
  if (/config|invalid arg|unknown flag|missing --|requires --/.test(msg)) return CODES.CONFIG_ERROR;
  return CODES.UNKNOWN_ERROR;
}

function classifyError(e) {
  const code = codeOf(e);
  return {
    code,
    message: String((e && e.message) || e || '').slice(0, 400),
    retryable: RETRYABLE.has(code) || (!PERMANENT.has(code) && code === CODES.UNKNOWN_ERROR),
    permanent: PERMANENT.has(code),
    status: (e && (e.status || (e.meta && e.meta.status))) || null,
    missing: e && Array.isArray(e.missing) ? e.missing : [],
  };
}

// Outcome -> exit code. Precedence is intentional and documented in AGENTS.md:
// config > drift > resource > transient > ok. The agent must fix code before
// retrying a drifted parser; refilling proxies cannot fix drift.
function decideExit(outcome) {
  if (!outcome) return EXIT.OK;
  const errors = outcome.errors || {};
  if (errors.CONFIG_ERROR || errors.USAGE_ERROR || errors.LOCKED) return EXIT.CONFIG;
  if (outcome.timedOut) return errors.CONFIG_ERROR ? EXIT.CONFIG : EXIT.TRANSIENT;
  if ((outcome.drift && outcome.drift.length) || errors.SCHEMA_DRIFT) return EXIT.DRIFT;
  if (errors.PROXY_EXHAUSTED || errors.PROXY_DEAD || errors.PINNED_PROXY_DEAD || errors.NEEDS_EMAIL || errors.ACCOUNT_BANNED || errors.SESSION_EXPIRED || errors.AUTH_INVALID || outcome.resourceExhausted) return EXIT.RESOURCE;
  if (errors.PINNED_PROXY_COOLDOWN) return EXIT.TRANSIENT;
  if ((outcome.proxyDead || 0) >= 3) return EXIT.RESOURCE;
  if (errors.RATE_LIMITED || (outcome.rateLimited || 0) > 0) return EXIT.TRANSIENT;
  if (errors.UNKNOWN_ERROR) return EXIT.TRANSIENT;
  return EXIT.OK;
}

function hintFor(code, outcome) {
  switch (code) {
    case CODES.CONFIG_ERROR:
    case CODES.USAGE_ERROR:
      return 'Fix config/flags, then run: node agent/bin/cli.js doctor --json';
    case CODES.LOCKED:
      return 'Another agent command is running. Run status --json, wait for the lease to expire, or pass --force-lock.';
    case CODES.SCHEMA_DRIFT:
      return 'Platform shape changed. Run: node agent/bin/cli.js inspect --snapshot --json, patch agent/src/adapters/yelp.js, then node --test agent/test/agent.test.js';
    case CODES.PROXY_DEAD:
    case CODES.PROXY_EXHAUSTED:
      return 'Add/replace proxies in proxies.txt, then: node agent/bin/cli.js doctor --probe --json';
    case CODES.PINNED_PROXY_DEAD:
    case CODES.PINNED_PROXY_COOLDOWN:
      return 'The account is pinned to an unavailable proxy exit. Re-pin deliberately: node agent/bin/cli.js identity --action pin --email <email> --city "<city>" --proxy <host:port> --json';
    case CODES.SESSION_EXPIRED:
    case CODES.AUTH_INVALID:
    case CODES.NEEDS_EMAIL:
      return 'Sessions expired. Re-auth accounts (login farm) or mark them, then: node agent/bin/cli.js retry-dead --state DEAD --json';
    case CODES.RATE_LIMITED:
      return 'Back off and rotate IP: wait, then run with --rate 0.3 --limit 3 --json';
    case CODES.LLM_ERROR:
      return 'Review generator could not reach the LLM. Pre-generate content with: node agent/bin/cli.js gen --alias <A> --count N --out targets.txt --json, then seed/batch from that file.';
    case CODES.NO_TEXT:
      return 'The generator produced nothing usable. Pre-generate with: node agent/bin/cli.js gen --alias <A> --count N --out targets.txt --json (inspect the text before posting).';
    case CODES.LINK_ROTATE_RETRY:
      return 'Magic link hit a dirty exit; the item is parked on the link retry backoff. No action needed unless it repeats after recon.linkMaxAttempts.';
    case CODES.TIMEOUT:
      return 'Command hit its hard timeout. Progress is persisted; run status --json, then rerun with a smaller --limit.';
    default:
      return outcome && outcome.stopped === 'no_work'
        ? 'No work is ready. Seed items or inspect status.'
        : 'Run: node agent/bin/cli.js status --json';
  }
}

module.exports = {
  EXIT, CODES, RETRYABLE, PERMANENT, AppError, DriftError,
  codeOf, classifyError, decideExit, hintFor,
};
