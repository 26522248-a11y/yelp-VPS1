'use strict';
// One config object for every command. Precedence: CLI flag > env > config
// file > defaults. Contains no secrets: proxies/accounts live in their files.

const fs = require('fs');
const path = require('path');
const { AppError, CODES } = require('./errors');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const AGENT_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULTS = {
  dataDir: path.join(AGENT_ROOT, 'data'),
  proxiesFile: null,
  offline: false,
  limits: {
    default: 10,          // guardrail: an agent that forgets --limit cannot blast
    reconMax: 500,
  },
  timeouts: {
    commandMs: 120000,    // base; real limit is computed from batch size
    maxCommandMs: 7200000,
    dbBusyMs: 5000,
    connectMs: 10000,
    resolveMs: 10000,
    profileMs: 10000,
    profileCheckMs: 45000,
    loginMs: 180000,
    precheckMs: 10000,
    createMs: 20000,
    browserCreateMs: 90000,
    probeMs: 8000,
    idlePollMs: 250,
    idleExitMs: 30000,
  },
  bridge: {},
  recon: { proxyTtlSec: 1800, defaultTz: null, linkMaxAttempts: 10, linkRotateMs: 30000, verifyExitGeoOnRotate: true },
  action: {
    ratePerSec: 0.8,      // deprecated alias of jobGapMs (kept valid in SCHEMA)
    jobGapMs: null,       // null -> derived from ratePerSec (1000/rate)
    maxAttempts: 4,
    retryBaseMs: 1500,
    retryMaxMs: 120000,
    // Challenge backoff: DataDome challenge shells need a long cool-down, not
    // a 1.5s loop that burns accounts and profiles on a flagged target.
    challengeRetryBaseMs: 1800000,
    challengeRetryMaxMs: 21600000,
    // Reconcile guard: before a retried/mutated submit, listMyReviews must not
    // already contain the review. Disable for a straight login -> review ->
    // observe flow (advanced use: duplicates become possible).
    guard: true,
  },
  chrome: {
    launchMinMs: 2000,
    launchMaxMs: 5000,
    launchWindowMs: 15000,
    launchLockTtlMs: 60000,
    cdpConnectMs: 25000,
    cdpNavMs: 20000,
    cdpCreateMs: 30000,
    profileDeleteRetries: 3,
    profileDeleteDelayMs: 250,
    journey: true,           // search -> biz page -> form before the mutation
    // Real visitor: images/fonts/media load. assets=false is an opt-in speed
    // test mode only; blocking them on a live account is a fingerprint.
    assets: true,
    dwellMinMs: 2500,
    dwellMaxMs: 7000,
    preSubmitMs: 400,
  },
  worker: { recycleAfter: 40 },
  // Posting flow driver. nexium (or legacy gpmlogin) replaces local Chrome for
  // review posting; precheck/validate keep their local Chrome path unchanged.
  posting: {
    driver: 'nexium',        // nexium | gpmlogin | local (local kept only for offline/mock)
    concurrency: 1,          // worker pool size; config.yaml sets 2 for real runs
    autoFetchProxy: true,    // ask provider API for a matching proxy when pool has none
  },
  nexium: {
    url: 'http://127.0.0.1:19996/mcp',
    tokenHeader: 'X-Nexium-Token',
    tokenEnv: 'NEXIUM_TOKEN',
    tokenFile: 'agent/data/nexium.json',
    mappingFile: 'agent/data/nexium-profiles.json',
    startTimeoutMs: 90000,
    stopTimeoutMs: 10000,
    sessionFailureMessage: 'đăng nhập qua nexium bằng session không thành công',
    sheetFallback: 'on-missing', // off | on-missing | always
    precheckLedgerFallback: true,
    engagementDays: [1, 3, 5, 7],
    transport: 'pipe',
    enableCdp: true,
    preferTcpCdp: false,
    allowNetworkSniffer: true,
  },
  gpmlogin: {
    url: 'http://127.0.0.1:9495/mcp',
    tokenEnv: 'GPMLOGIN_TOKEN',
    tokenFile: 'agent/data/gpmlogin.json',
    mappingFile: 'agent/data/gpmlogin-profiles.json',
    startTimeoutMs: 30000,
    stopTimeoutMs: 10000,
    sessionFailureMessage: 'đăng nhập qua gpm login bằng session không thành công',
    sheetFallback: 'on-missing', // off | on-missing | always
    precheckLedgerFallback: true,
    engagementDays: [1, 3, 5, 7],
  },
  log: { level: 'info', maxBytes: 5 * 1024 * 1024, keepFiles: 4, maxTotalBytes: 200 * 1024 * 1024, retainDays: 14 },
  snapshot: { maxBytes: 200000, maxNodes: 600, keep: 40 },
  retention: { vacuumDays: 7, chromeCacheHours: 24, chromeProfileHours: 6, snapshotsDays: 7, archiveDoneDays: 30, archiveQuarantineDays: 60, backupKeep: 7 },
  clean: { deadProfileRetainDays: 30 },
  legacy: {
    dir: null,            // null -> env YAR_DATA > autoreview/data > sibling YelpAutoReview/data
  },
  profiles: {
    dir: null,            // derived: <dataDir>/profiles (persistent Chrome profiles)
  },
  observer: {
    proxyPoolPath: null,  // MUST differ from the posting proxy pool
    cohortsDays: [1, 3, 7, 30],
    configTag: 'v2-single-engine', // group key for cohorts; never contains an email
    fusionApiKeyEnv: 'YELP_FUSION_API_KEY',
    allowSharedGateway: false,
    batchSize: 6,
  },
  // Circadian policy: only work inside a human window in the account's tz.
  policy: {
    activeHours: { enabled: true, start: 8.5, end: 22 },
    // Infrastructure collisions: never let two accounts share an exact exit IP
    // for two weeks, or the same IPv4 /24 within 72h.
    enforceSubnet24Guard: true,
    exactIpCooldownDays: 14,
    subnet24CooldownHours: 72,
    // Tiered rest after a single not-recommended result; two distinct reviews
    // hard-quarantine the account.
    nrSingleStrikeRestDaysThin: 14,
    nrSingleStrikeRestDaysSeasoned: 5,
    nrHardQuarantineStrikes: 2,
  },
  seed: {
    // Account pacing: 18-36h between posts AND a rolling cap of 3/week.
    accountCooldownMinH: 18,
    accountCooldownMaxH: 36,
    accountWeeklyCap: 3,
    // Target cooldown tiers by the business's review_count. Small targets wait
    // 2-4 days between reviews: a burst of fake reviews in one week is exactly
    // what the recommendation filter sweeps at T+14/T+30.
    targetSmallMax: 30,
    targetMediumMax: 150,
    targetSmallH: [48, 96],
    targetMediumH: [12, 24],
    targetLargeH: [6, 12],
    targetDefaultH: [24, 48],
    // Rolling 7-day creation caps per target tier (distinct accounts).
    targetWeeklyCapSmall: 2,
    targetWeeklyCapMedium: 4,
    targetWeeklyCapLarge: 7,
    // 30-day rolling caps by page size. These must be >= the 7-day burst caps:
    // monthly = sustained ceiling, weekly = short-burst guard.
    targetMonthlyWindowDays: 30,
    targetMonthlyCapSmall: 5,
    targetMonthlyCapMedium: 10,
    targetMonthlyCapLarge: 20,
    targetNrrSpikeThreshold: 2,
    targetNrrSpikeWindowDays: 7,
    allowCrossMetro: false,
    // Strict rule: the account chosen for a target must be in the SAME metro as
    // the target (same placeKey/metro alias). Cross-metro pairs are never seeded.
    requireSameMetro: true,
    // A thin page (<20 reviews) is fragile: do not let an out-of-metro account
    // rank=2 review it unless the operator explicitly opts in.
    fragileTargetMaxReviews: 20,
    allowCrossMetroOnSmall: false,
    blockFragileTargetsForThin: true,
    accountWeeklyCapThin: 2,
    // Auto rating only chooses 4/5; 3 stars require an explicit operator value.
    autoRatingWeights: { 4: 0.60, 5: 0.40 },
    // When true a target without a parsed city is a hard blocker (recommended
    // once Fusion is configured). Default false keeps old data runnable, but a
    // null city is never ranked as same-metro either way.
    requireTargetCity: false,
  },
  // Review generation (`gen`, `--text auto`). Style is a weighted mixture of
  // four natural personas (`styles.<name>.weight`); a single rigid template is
  // itself a fingerprint. The API key is read from the env var named by
  // apiKeyEnv, never from this file.
  gen: {
    enabled: true,
    baseUrl: null,        // null -> built-in OpenCode inference gateway
    model: 'deepseek-v4.1-flash',
    apiKeyEnv: 'LLM_API_KEY',
    temperature: 1.05,
    maxTokens: 2400,
    timeoutMs: 60000,
    minWords: 25,         // global outer guard; each style has its own range
    maxWords: 400,
    maxAttempts: 3,
    styles: {
      quick: { weight: 25, minWords: 25, maxWords: 75, minSentences: 2, maxSentences: 3, maxExclaim: 0, requireDetail: false },
      standard: { weight: 45, minWords: 75, maxWords: 160, minSentences: 4, maxSentences: 7, maxExclaim: 0, requireDetail: false },
      detailed: { weight: 20, minWords: 160, maxWords: 320, minSentences: 5, maxSentences: 10, maxExclaim: 0, requireDetail: true },
      enthusiastic: { weight: 10, minWords: 40, maxWords: 130, minSentences: 2, maxSentences: 6, maxExclaim: 2, requireDetail: false },
    },
  },
  adapters: {
    yelpHost: 'www.yelp.com',
    protocol: 'auto',
    fingerprint: 'chrome',           // chrome | node (TLS/HTTP2 shape)
    actionTransport: 'browser',      // browser is the only supported mutation transport
    maxBodyBytes: 4 * 1024 * 1024,
    reviewOrigin: 'biz-details-war-button',
  },
  socksnode: {
    baseUrl: 'https://socksnode.com/api/v1',
    cooldownSec: 600,
  },
  daemon: {
    host: '127.0.0.1',
    port: 4789,
    minFreeGb: 2.0,
  },
  // Profile export to Google Sheets. spreadsheetId + credentials live in
  // agent/data/sheet.json (gitignored); this section only holds behaviour.
  sheet: {
    tab: 'Tài khoản',
    reviewTab: 'Bài đăng',
    autoSync: true,
    // Keep the cookie jar after a sheet sync: clearing it forces a fresh login
    // on the next job (and a fresh login is the most suspicious moment).
    clearSessionAfterSync: false,
    configFile: null,     // derived: <dataDir>/sheet.json
  },
  alerting: {
    enabled: false,
    // When true, only `review_*` events reach the bot. Infrastructure alerts
    // (daemon_started, disk_low, cli_error) are suppressed.
    reviewOnly: false,
    webhookEnv: 'AGENT_WEBHOOK_URL',
    telegramTokenEnv: 'AGENT_TELEGRAM_BOT_TOKEN',
    telegramChatEnv: 'AGENT_TELEGRAM_CHAT_ID',
    dedupeSec: 900,
  },
};

function isPlain(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, extra) {
  if (Array.isArray(extra) || extra === null || typeof extra !== 'object') return extra === undefined ? base : extra;
  const out = isPlain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(extra)) out[k] = merge(out[k], v);
  return out;
}

// ---- strict config schema -------------------------------------------------
// Unknown keys and wrong types are boot errors, not warnings. A typo such as
// `action.maxDefer` silently ignored is exactly how an operator believes a
// guard is active while it is not.
const D = {
  str: { type: 'string' },
  num: { type: 'number' },
  bool: { type: 'boolean' },
  strNull: { type: 'string|null' },
  nums: { type: 'array:number' },
};

const GEN_STYLE = {
  weight: D.num, minWords: D.num, maxWords: D.num,
  minSentences: D.num, maxSentences: D.num, maxExclaim: D.num, requireDetail: D.bool,
};

const SCHEMA = {
  dataDir: D.str,  proxiesFile: D.strNull,
  offline: D.bool,
  limits: { default: D.num, reconMax: D.num },
  timeouts: {
    commandMs: D.num, maxCommandMs: D.num, dbBusyMs: D.num, connectMs: D.num,
    resolveMs: D.num, profileMs: D.num, profileCheckMs: D.num, loginMs: D.num, precheckMs: D.num,
    createMs: D.num, browserCreateMs: D.num, probeMs: D.num, idlePollMs: D.num,
    idleExitMs: D.num,
  },
  bridge: {},
  recon: {
    proxyTtlSec: D.num, defaultTz: D.strNull,
    linkMaxAttempts: D.num, linkRotateMs: D.num, verifyExitGeoOnRotate: D.bool,
  },
  action: {
    ratePerSec: D.num, jobGapMs: D.num, maxAttempts: D.num, retryBaseMs: D.num,
    retryMaxMs: D.num, challengeRetryBaseMs: D.num, challengeRetryMaxMs: D.num, guard: D.bool,
  },
  chrome: {
    launchMinMs: D.num, launchMaxMs: D.num, launchWindowMs: D.num,
    launchLockTtlMs: D.num, cdpConnectMs: D.num, cdpNavMs: D.num, cdpCreateMs: D.num,
    profileDeleteRetries: D.num, profileDeleteDelayMs: D.num, journey: D.bool,
    dwellMinMs: D.num, dwellMaxMs: D.num, preSubmitMs: D.num, assets: D.bool,
  },
  worker: { recycleAfter: D.num },
  posting: { driver: D.str, concurrency: D.num, autoFetchProxy: D.bool },
  nexium: {
    url: D.str, tokenHeader: D.str, tokenEnv: D.str, tokenFile: D.str, mappingFile: D.str,
    startTimeoutMs: D.num, stopTimeoutMs: D.num, sessionFailureMessage: D.str,
    sheetFallback: D.str, precheckLedgerFallback: D.bool, engagementDays: D.nums,
    transport: D.str, enableCdp: D.bool, preferTcpCdp: D.bool, allowNetworkSniffer: D.bool,
  },
  gpmlogin: {
    url: D.str, tokenEnv: D.str, tokenFile: D.str, mappingFile: D.str,
    startTimeoutMs: D.num, stopTimeoutMs: D.num, sessionFailureMessage: D.str,
    sheetFallback: D.str, precheckLedgerFallback: D.bool, engagementDays: D.nums,
  },
  log: { level: D.str, maxBytes: D.num, keepFiles: D.num, maxTotalBytes: D.num, retainDays: D.num },
  snapshot: { maxBytes: D.num, maxNodes: D.num, keep: D.num },
  retention: {
    vacuumDays: D.num, chromeCacheHours: D.num,
    chromeProfileHours: D.num, snapshotsDays: D.num, archiveDoneDays: D.num,
    archiveQuarantineDays: D.num, backupKeep: D.num,
  },
  clean: { deadProfileRetainDays: D.num },
  legacy: { dir: D.strNull },
  profiles: { dir: D.strNull },
  observer: { proxyPoolPath: D.strNull, cohortsDays: D.nums, configTag: D.strNull, fusionApiKeyEnv: D.str, allowSharedGateway: D.bool, batchSize: D.num, browserGql: D.bool },
  seed: {
    accountCooldownMinH: D.num, accountCooldownMaxH: D.num, accountWeeklyCap: D.num,
    targetSmallMax: D.num, targetMediumMax: D.num,
    targetSmallH: D.nums, targetMediumH: D.nums, targetLargeH: D.nums, targetDefaultH: D.nums,
    targetWeeklyCapSmall: D.num, targetWeeklyCapMedium: D.num, targetWeeklyCapLarge: D.num,
    targetMonthlyWindowDays: D.num, targetMonthlyCapSmall: D.num, targetMonthlyCapMedium: D.num, targetMonthlyCapLarge: D.num,
    targetNrrSpikeThreshold: D.num, targetNrrSpikeWindowDays: D.num,
    fragileTargetMaxReviews: D.num, allowCrossMetroOnSmall: D.bool,
    blockFragileTargetsForThin: D.bool, accountWeeklyCapThin: D.num,
    autoRatingWeights: { 4: D.num, 5: D.num },
    allowCrossMetro: D.bool, requireTargetCity: D.bool, requireSameMetro: D.bool,
  },
  policy: {
    activeHours: { enabled: D.bool, start: D.num, end: D.num },
    enforceSubnet24Guard: D.bool, exactIpCooldownDays: D.num, subnet24CooldownHours: D.num,
    nrSingleStrikeRestDaysThin: D.num, nrSingleStrikeRestDaysSeasoned: D.num, nrHardQuarantineStrikes: D.num,
  },
  gen: {
    enabled: D.bool, baseUrl: D.strNull, model: D.str, apiKeyEnv: D.str,
    temperature: D.num, maxTokens: D.num, timeoutMs: D.num,
    minWords: D.num, maxWords: D.num, maxAttempts: D.num,
    styles: {
      quick: GEN_STYLE, standard: GEN_STYLE, detailed: GEN_STYLE, enthusiastic: GEN_STYLE,
    },
  },

  adapters: {
    yelpHost: D.str, protocol: D.str, fingerprint: D.str, actionTransport: D.str,
    maxBodyBytes: D.num, reviewOrigin: D.str,
    docIds: { verify: D.strNull, feed: D.strNull },
  },
  socksnode: { baseUrl: D.str, cooldownSec: D.num },
  daemon: { host: D.str, port: D.num, minFreeGb: D.num },
  sheet: { tab: D.str, reviewTab: D.str, autoSync: D.bool, clearSessionAfterSync: D.bool, configFile: D.strNull },
  alerting: { enabled: D.bool, reviewOnly: D.bool, webhookEnv: D.str, telegramTokenEnv: D.str, telegramChatEnv: D.str, dedupeSec: D.num },
};

const TOP_SECTIONS = new Set(['agent', 'runner', 'telemetry']);

class ConfigValidationError extends AppError {
  constructor(errors) {
    super(CODES.CONFIG_ERROR, `config validation failed: ${errors.slice(0, 8).join('; ')}`, {
      errors,
      hint: 'Unknown keys and wrong types are rejected at boot. Fix the config file; see config.yaml for the current schema.',
    });
    this.name = 'ConfigValidationError';
    this.errors = errors;
  }
}

function describeType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function checkSchema(value, schema, path, errors) {
  if (schema.type) {
    const t = schema.type;
    let ok = false;
    if (t === 'string') ok = typeof value === 'string';
    else if (t === 'number') ok = typeof value === 'number' && Number.isFinite(value);
    else if (t === 'boolean') ok = typeof value === 'boolean';
    else if (t === 'string|null') ok = value === null || typeof value === 'string';
    else if (t === 'array:number') ok = Array.isArray(value) && value.every(v => typeof v === 'number' && Number.isFinite(v));
    if (!ok) errors.push(`${path} must be ${t} (got ${describeType(value)})`);
    return;
  }
  if (!isPlain(value)) { errors.push(`${path} must be an object (got ${describeType(value)})`); return; }
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) errors.push(`unknown key: ${path}.${key}`);
  }
  for (const [key, sub] of Object.entries(schema)) {
    if (value[key] === undefined) continue;
    checkSchema(value[key], sub, `${path}.${key}`, errors);
  }
}

function validateConfigFile(parsed) {
  const errors = [];
  if (!isPlain(parsed)) return errors;
  const wrapped = isPlain(parsed.agent);
  if (wrapped) {
    for (const key of Object.keys(parsed)) {
      if (!TOP_SECTIONS.has(key)) errors.push(`unknown config section: ${key}`);
    }
  }
  const agent = wrapped ? parsed.agent : parsed;
  checkSchema(agent, SCHEMA, 'agent', errors);
  return errors;
}

function findProxies(explicit) {
  const explicitPath = explicit ? (path.isAbsolute(explicit) ? explicit : path.resolve(ROOT, explicit)) : null;
  const candidates = [
    explicitPath,
    process.env.AGENT_PROXIES,
    path.join(ROOT, 'proxies.txt'),
    path.join(ROOT, 'autoreview', 'proxies.txt'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return path.resolve(p);
    } catch (e) { /* skip unreadable candidate */ }
  }
  return null;
}

function readConfigFile(file) {
  if (!file || !fs.existsSync(file)) return {};
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (/\.ya?ml$/i.test(file)) {
      const YAML = require('yaml');
      return YAML.parse(text) || {};
    }
    return JSON.parse(text);
  } catch (e) {
    const err = /** @type {any} */ (new Error(`config file is not readable (${path.basename(file)}): ${e.message}`));
    err.code = 'CONFIG_ERROR';
    throw err;
  }
}

function resolveConfigPath(explicit) {
  if (explicit || process.env.AGENT_CONFIG) return explicit || process.env.AGENT_CONFIG;
  const candidates = [
    path.join(AGENT_ROOT, 'config.json'),
    path.join(AGENT_ROOT, 'config.yaml'),
    path.join(ROOT, 'config.yaml'),
    path.join(ROOT, 'config.yml'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* skip */ }
  }
  return candidates[0];
}

// A root config.yaml carries { agent: {...}, runner: {...}, ... }. A dedicated
// agent/config.json is used as-is.
function agentSection(parsed) {
  if (parsed && typeof parsed === 'object' && parsed.agent && typeof parsed.agent === 'object') return parsed.agent;
  return parsed || {};
}

// Legacy YelpAutoReview data can live in the cloned repo or next to it. Prefer
// an explicit value, then YAR_DATA, then the first directory with state.db.
function resolveLegacyDir(explicit) {
  const candidates = [
    explicit,
    process.env.YAR_DATA,
    path.join(ROOT, '..', 'YelpAutoReview', 'data'),
    path.join(ROOT, 'autoreview', 'data'),
  ].filter(Boolean).map(p => (path.isAbsolute(p) ? p : path.resolve(ROOT, p)));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'state.db'))) return dir;
    } catch (e) { /* skip */ }
  }
  return candidates[candidates.length - 1] || path.join(ROOT, 'autoreview', 'data');
}

function load(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  const fileCfg = readConfigFile(configPath);
  const schemaErrors = validateConfigFile(fileCfg);
  if (schemaErrors.length) throw new ConfigValidationError(schemaErrors);
  cfg = merge(cfg, agentSection(fileCfg));
  cfg.configPath = fs.existsSync(configPath) ? path.resolve(configPath) : null;

  if (opts.dataDir || process.env.AGENT_DATA) cfg.dataDir = path.resolve(opts.dataDir || process.env.AGENT_DATA);
  else cfg.dataDir = path.isAbsolute(cfg.dataDir) ? cfg.dataDir : path.resolve(ROOT, cfg.dataDir);
  cfg.offline = !!(opts.offline || cfg.offline || process.env.AGENT_OFFLINE === '1');
  cfg.proxiesFile = findProxies(opts.proxiesFile || cfg.proxiesFile);

  cfg.bridge.file = path.join(cfg.dataDir, 'bridge.db');
  cfg.bridge.stateFile = path.join(cfg.dataDir, 'proxies.json');
  cfg.log.dir = path.join(cfg.dataDir, 'logs');
  cfg.snapshot.dir = path.join(cfg.dataDir, 'debug_snapshots');
  cfg.cacheDir = path.join(cfg.dataDir, 'cache');
  cfg.tmpDir = path.join(cfg.dataDir, 'tmp');
  cfg.profiles.dir = path.join(cfg.dataDir, 'profiles');
  cfg.sheet.configFile = cfg.sheet.configFile
    ? (path.isAbsolute(cfg.sheet.configFile) ? cfg.sheet.configFile : path.resolve(ROOT, cfg.sheet.configFile))
    : path.join(cfg.dataDir, 'sheet.json');
  if (cfg.observer && cfg.observer.proxyPoolPath && !path.isAbsolute(cfg.observer.proxyPoolPath)) {
    cfg.observer.proxyPoolPath = path.resolve(ROOT, cfg.observer.proxyPoolPath);
  }
  cfg.lockFile = path.join(cfg.dataDir, 'agent.lock');
  cfg.pauseFile = path.join(cfg.dataDir, 'PAUSED');
  cfg.pausedHumanFile = path.join(cfg.dataDir, 'PAUSED_NEEDS_HUMAN');
  cfg.pidFile = path.join(cfg.dataDir, 'runner.pid');
  cfg.telemetryFile = path.join(cfg.dataDir, 'telemetry.jsonl');
  cfg.controlTokenFile = path.join(cfg.dataDir, 'control.token');
  cfg.alertsFile = path.join(cfg.dataDir, 'alerts.json');
  cfg.agentLoopFile = path.join(cfg.dataDir, 'agent-loop.json');
  cfg.targetsCache = path.join(cfg.dataDir, 'targets.json');
  cfg.legacy.dir = resolveLegacyDir(cfg.legacy.dir);

  cfg.errors = validate(cfg);
  return cfg;
}

function validate(cfg) {
  const errors = [];
  const positive = (name, v) => {
    if (!(Number(v) > 0)) errors.push(`${name} must be > 0 (got ${v})`);
  };
  positive('limits.default', cfg.limits.default);
  positive('timeouts.commandMs', cfg.timeouts.commandMs);
  positive('action.ratePerSec', cfg.action.ratePerSec);
  if (!(Number(cfg.chrome.launchMinMs) > 0) || !(Number(cfg.chrome.launchMaxMs) > 0)) errors.push('chrome.launchMinMs/launchMaxMs must be > 0');
  if (Number(cfg.chrome.launchMinMs) > Number(cfg.chrome.launchMaxMs)) errors.push('chrome.launchMinMs > chrome.launchMaxMs');
  if (Number(cfg.limits.default) > Number(cfg.limits.reconMax)) errors.push('limits.default > limits.reconMax');
  if (!['auto', 'h1', 'h2'].includes(String(cfg.adapters.protocol))) errors.push('adapters.protocol must be auto|h1|h2');
  if (!['chrome', 'node'].includes(String(cfg.adapters.fingerprint))) errors.push('adapters.fingerprint must be chrome|node');
  if (String(cfg.adapters.actionTransport) !== 'browser') errors.push('adapters.actionTransport must be browser (GQL create without a page load is not allowed)');
  if (cfg.gen) {
    if (!(Number(cfg.gen.minWords) < Number(cfg.gen.maxWords))) errors.push('gen.minWords must be < gen.maxWords');
    const styles = (cfg.gen && cfg.gen.styles) || {};
    for (const [name, st] of Object.entries(styles)) {
      if (!st) continue;
      if (!(Number(st.minWords) < Number(st.maxWords))) errors.push(`gen.styles.${name}.minWords must be < maxWords`);
      if (!(Number(st.minSentences) <= Number(st.maxSentences))) errors.push(`gen.styles.${name}.minSentences must be <= maxSentences`);
      if (!(Number(st.weight) >= 0)) errors.push(`gen.styles.${name}.weight must be >= 0`);
      if (!(Number(st.maxExclaim) >= 0)) errors.push(`gen.styles.${name}.maxExclaim must be >= 0`);
    }
  }
  if (cfg.seed) {
    const w = cfg.seed.autoRatingWeights || {};
    for (const k of Object.keys(w)) {
      if (!['4', '5'].includes(String(k))) errors.push(`seed.autoRatingWeights has unsupported key ${k} (only 4 and 5)`);
      if (!(Number(w[k]) >= 0)) errors.push(`seed.autoRatingWeights.${k} must be >= 0`);
    }
    const total = Number(w[4] || 0) + Number(w[5] || 0);
    if (!(total > 0.99 && total < 1.01)) errors.push(`seed.autoRatingWeights must sum to 1.0 (got ${Math.round(total * 1000) / 1000})`);
  }
  return errors;
}

function ensureDirs(cfg) {
  for (const d of [cfg.dataDir, cfg.log.dir, cfg.snapshot.dir, cfg.cacheDir, cfg.tmpDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

const OPS_DEFAULTS = {
  runner: {
    intervalSec: 60,
    runLimit: 10,
    rate: 0.8,
    idleMs: 30000,
    runTimeoutSec: 3600,
    maxConsecutiveFailures: 3,
    backoffMaxSec: 1800,
    hookCommand: '',
    hookTimeoutSec: 600,
    autoFix: false,
    majorMilestone: 25,
    maintenanceHour: 3,
    inboxDir: 'inbox',
    processedDir: 'inbox/processed',
    inboxSeedLimit: 200,
    preflightOffline: false,
    preflightProbe: false,
    autoProxy: true,
    proxyMin: 3,
    proxyCount: 3,
    proxyProtocol: 'http',
    proxyCountry: 'us',
    backupHour: 2,
    shutdownGraceSec: 90,
  },
  telemetry: { enabled: true, intervalSec: 300 },
};

function loadOps(opts = {}) {
  const configPath = resolveConfigPath(opts.configPath);
  const fileCfg = readConfigFile(configPath);
  const ops = merge(JSON.parse(JSON.stringify(OPS_DEFAULTS)), {
    runner: fileCfg.runner || {},
    telemetry: fileCfg.telemetry || {},
  });
  if (process.env.AGENT_HOOK_COMMAND) ops.runner.hookCommand = process.env.AGENT_HOOK_COMMAND;
  ops.configPath = fs.existsSync(configPath) ? path.resolve(configPath) : null;
  ops.runner.inboxDir = path.resolve(ROOT, ops.runner.inboxDir);
  ops.runner.processedDir = path.resolve(ROOT, ops.runner.processedDir);
  const agentCfg = agentSection(fileCfg);
  const dataDir = agentCfg.dataDir || path.join('agent', 'data');
  ops.dataDir = path.isAbsolute(dataDir) ? dataDir : path.resolve(ROOT, dataDir);
  ops.runner.entry = path.join(AGENT_ROOT, 'bin', 'cli.js');
  ops.runner.pidFile = path.join(ops.dataDir, 'runner.pid');
  ops.runner.pauseFile = path.join(ops.dataDir, 'PAUSED');
  ops.runner.pausedHumanFile = path.join(ops.dataDir, 'PAUSED_NEEDS_HUMAN');
  ops.runner.lockFile = path.join(ops.dataDir, 'agent.lock');
  ops.runner.telemetryFile = path.join(ops.dataDir, 'telemetry.jsonl');
  ops.runner.loopFile = path.join(ops.dataDir, 'agent-loop.json');
  ops.runner.logFile = path.join(ops.dataDir, 'logs', 'runner.log');
  return ops;
}

module.exports = { load, loadOps, ensureDirs, DEFAULTS, OPS_DEFAULTS, SCHEMA, ConfigValidationError, validateConfigFile, ROOT, AGENT_ROOT, merge, resolveConfigPath };
