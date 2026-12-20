'use strict';
// Command implementations. Each returns { ok, code, exit, summary, data, next }.
// Side effects are explicit; every mutating command is idempotent or guarded.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { AppError, CODES, EXIT, decideExit, hintFor } = require('../core/errors');
const { now, clampInt, formatBytes, truncate, atomicWrite, parseJson, sleep } = require('../core/util');
const { RunLock, readLock, isStale } = require('../core/lock');
const { ProxyPool, requireProxies } = require('../state/proxies');
const { killOrphanChromes, pruneProfiles } = require('../ops/chrome');
const { Seeder, inlineTarget, parseTargetsFile } = require('../state/seed');
const { planImport } = require('../state/importDone');
const { ensure: ensureProxies, account: socksAccount, keyHint, readKey } = require('../state/proxiesApi');
const { createYelpAdapter } = require('../adapters/yelp');
const { MockAdapter, faultsFromEnv } = require('../adapters/mock');
const { suggestNext } = require('./output');
const { usageText } = require('./args');
const { readLegacy } = require('../state/legacy');
const { cmdIdentity, cmdObserve } = require('./planCommands');
const { runFastEnrich } = require('../ops/fastEnrich');

function readPause(cfg) {
  for (const { file, kind } of [{ file: cfg.pausedHumanFile, kind: 'needs_human' }, { file: cfg.pauseFile, kind: 'paused' }]) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = parseJson(fs.readFileSync(file, 'utf8'), {}) || {};
      return {
        active: true,
        kind,
        reason: String(raw.reason || (kind === 'needs_human' ? 'agent loop breaker tripped' : 'operator pause')).slice(0, 200),
        at: raw.at || null,
        file,
      };
    } catch (e) { /* unreadable pause file is ignored */ }
  }
  return { active: false, kind: null, reason: null, at: null, file: null };
}

function tailJsonl(file, maxBytes = 4096) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    return parseJson(lines[lines.length - 1], null);
  } catch (e) {
    return null;
  }
}

function dirUsage(dir, pattern, recursive = false) {
  const out = { files: 0, bytes: 0 };
  const walk = (d) => {
    let names = [];
    try { names = fs.readdirSync(d); } catch (e) { return; }
    for (const name of names) {
      const file = path.join(d, name);
      let st = null;
      try { st = fs.statSync(file); } catch (e) { continue; }
      if (st.isDirectory()) { if (recursive) walk(file); continue; }
      if (!pattern.test(name)) continue;
      out.files++;
      out.bytes += st.size;
    }
  };
  walk(dir);
  return out;
}

function controlUrl(cfg, path) {  const host = cfg.daemon && cfg.daemon.host ? cfg.daemon.host : '127.0.0.1';
  const port = cfg.daemon && cfg.daemon.port ? cfg.daemon.port : 4789;
  return `http://${host}:${port}${path}`;
}

async function controlRequest(cfg, path, method = 'GET') {
  if (process.env.AGENT_NO_DAEMON === '1') return null;
  let token = process.env.AGENT_DAEMON_TOKEN || '';
  if (!token) {
    try { token = fs.readFileSync(cfg.controlTokenFile, 'utf8').trim(); } catch (e) { token = ''; }
  }
  try {
    const res = await fetch(controlUrl(cfg, path), {
      method,
      headers: { 'x-control-token': token, 'x-agent-token': token },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// `validate` owns the database/profiles for its whole run. If the daemon is
// alive it must be stopped first, then brought back in the caller's finally.
async function stopDaemonForValidate(cfg) {
  const health = await controlRequest(cfg, '/health');
  if (!health || !health.ok) return { wasUp: false, stopped: false };
  const ack = await controlRequest(cfg, '/shutdown', 'POST');
  if (!ack || !ack.ok) {
    throw new AppError(CODES.LOCKED, 'daemon is running and did not accept /shutdown', {
      hint: 'Stop the daemon/service manually, then rerun validate.',
    });
  }
  // The daemon may finish an in-flight job first (shutdownGraceSec = 90s).
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const h = await controlRequest(cfg, '/health');
    if (!h || !h.ok) return { wasUp: true, stopped: true, pid: health.pid };
    await sleep(250);
  }
  throw new AppError(CODES.LOCKED, 'daemon did not stop within 120s', {
    hint: 'A service manager may be restarting it; disable auto-restart or stop the service, then rerun validate.',
  });
}

async function restartDaemonForValidate(cfg) {
  try {
    const env = /** @type {NodeJS.ProcessEnv} */ ({ ...process.env, AGENT_DATA: cfg.dataDir });
    if (cfg.configPath) env.AGENT_CONFIG = cfg.configPath;
    if (cfg.proxiesFile) env.AGENT_PROXIES = cfg.proxiesFile;
    if (cfg.offline) env.AGENT_OFFLINE = '1';
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'agent', 'bin', 'daemon.js')], {
      cwd: REPO_ROOT,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (e) {
    return { ok: false, error: `spawn failed: ${String(e && e.message || e).slice(0, 160)}` };
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const h = await controlRequest(cfg, '/health');
    if (h && h.ok) return { ok: true, pid: h.pid };
    await sleep(250);
  }
  return { ok: false, error: 'daemon did not come back within 30s' };
}

function statusData(ctx) {
  const s = ctx.bridge.stats();
  const drift = ctx.forensics.latest();
  const lock = readLock(ctx.cfg.lockFile);
  const px = ctx.proxies.summary();
  const errorsTop = Object.entries(s.errors || {}).slice(0, 3).map(([code, count]) => ({ code, count }));
  const paused = readPause(ctx.cfg);
  if (!paused.active && ctx.bridge.isPaused()) {
    paused.active = true;
    paused.kind = 'paused';
    paused.reason = ctx.bridge.kvGet('PAUSED_REASON') || 'kv pause';
    paused.source = 'kv';
  }
  const observerStats = (() => { try { return ctx.bridge.observerStats(); } catch (e) { return { total: 0, byBucket: {}, pending: 0, due: 0 }; } })();
  const observerReport = (() => { try { return ctx.bridge.observerReport({ limit: 1 }); } catch (e) { return { total: 0, overallSurvivalPct: null, alerts: [] }; } })();
  const accountCounts = s.accounts;
  const geoPinned = (() => {
    try { return Number(ctx.bridge.db.prepare('SELECT COUNT(*) n FROM accounts WHERE city IS NOT NULL AND tz IS NOT NULL AND sticky_proxy_id IS NOT NULL').get().n || 0); }
    catch (e) { return 0; }
  })();
  const storage = {
    db: ctx.bridge.dbSizes ? ctx.bridge.dbSizes() : { db: s.dbBytes, wal: 0, shm: 0, bytes: s.dbBytes },
    human: formatBytes(s.dbBytes),
    logDir: ctx.cfg.log.dir,
    eventLogs: dirUsage(ctx.cfg.log.dir, /^events-\d{4}-\d{2}-\d{2}\.jsonl$/),
    snapshots: dirUsage(ctx.cfg.snapshot.dir, /^(drift-.*\.(json|html)|latest_drift\.(json|html))$/),
    backups: dirUsage(path.join(ctx.cfg.dataDir, 'backups'), /\.db$/),
    readOnly: !!ctx.bridge.readOnly,
  };
  return {
    readOnly: !!ctx.bridge.readOnly,
    items: { total: s.total, byState: s.byState, progress: s.progress, running: s.running },
    accounts: { ...accountCounts, geoPinned },
    observer: {
      total: observerReport.total == null ? observerStats.total : observerReport.total,
      checked: observerReport.checked || 0,
      pending: observerStats.pending,
      due: observerStats.due,
      byBucket: observerStats.byBucket,
      survivalPct: observerReport.overallSurvivalPct,
      coveragePct: observerReport.coveragePct == null ? null : observerReport.coveragePct,
      pagedOut: observerReport.pagedOut || 0,
      alerts: observerReport.alerts || [],
    },
    storage,
    counts: s.byState,
    ready: s.ready,
    progress: s.progress,
    leased: s.leased,
    expiredLeases: s.expiredLeases,
    paused,
    heartbeat: null,
    telemetry: tailJsonl(ctx.cfg.telemetryFile),
    drift: drift ? {
      open: s.driftOpen > 0,
      at: drift.at,
      stage: drift.stage,
      missing: drift.missing,
      file: drift.file,
      metaFile: drift.metaFile,
    } : { open: false, at: null, missing: [], file: null },
    errors: errorsTop,
    targets: s.targets,
    proxies: px,
    lock: lock && !isStale(lock) ? { cmd: lock.cmd, pid: lock.pid, owner: lock.owner, expiresAt: new Date(lock.expiresAt).toISOString() } : null,
    lastRuns: ctx.bridge.recentRuns(3),
  };
}

function flatStatus(st) {
  const c = st.counts || {};
  return {
    items: st.items.total,
    pending: c.PENDING || 0,
    running: c.RUNNING || 0,
    done: c.DONE || 0,
    dead: c.DEAD || 0,
    ready: st.ready.pending,
    drift: st.drift.open ? 'OPEN' : 'none',
    proxies: `${st.proxies.alive}/${st.proxies.total}`,
    lock: st.lock ? `${st.lock.cmd}:${st.lock.pid}` : 'none',
    paused: st.paused.active ? st.paused.kind : 'no',
    heartbeat: st.heartbeat && st.heartbeat.ageSec != null ? `${st.heartbeat.ageSec}s` : 'none',
    observerDue: st.observer ? st.observer.due : 0,
    observerPending: st.observer ? st.observer.pending : 0,
    db: st.storage ? st.storage.human : '0 B',
    readOnly: st.readOnly ? 'yes' : 'no',
  };
}

async function cmdStatus(ctx) {
  // Local WAL is the source of truth and this command is strictly read-only:
  // no daemon HTTP call, no writes, no migration, no Chrome/network.
  const st = statusData(ctx);
  st.source = 'local';
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { ...flatStatus(st), daemon: 'local-only' },
    data: st,
    next: suggestNext({ status: st }),
  };
}

async function cmdHealth(ctx) {
  const live = await controlRequest(ctx.cfg, '/health');
  if (live) {
    const q = live.queueCounts || {};
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { daemon: 'up', paused: live.paused ? 'yes' : 'no', slots: '1/1', queue: q },
      data: live,
      next: ['node agent/bin/cli.js status --json'],
    };
  }
  const st = statusData(ctx);
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { daemon: 'down', paused: st.paused.active ? 'yes' : 'no', slots: '0/0' },
    data: { daemon: 'down', status: st },
    next: ['node agent/bin/daemon.js', 'node agent/bin/cli.js status --json'],
  };
}

async function cmdInspect(ctx) {
  const f = ctx.args.flags;
  if (f.snapshot) {
    const meta = ctx.forensics.latest();
    if (!meta) {
      return {
        ok: true, code: CODES.OK, exit: EXIT.OK,
        summary: { snapshot: 'none' },
        data: { present: false, file: path.join(ctx.cfg.snapshot.dir, 'latest_drift.html') },
        next: ['node agent/bin/cli.js status --json'],
      };
    }
    const head = ctx.forensics.head(f.lines || 40, 6000);
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { snapshot: 'present', missing: (meta.missing || []).length, stage: meta.stage || '?' },
      data: { present: true, meta, head: head ? head.text : null, totalLines: head ? head.totalLines : 0 },
      next: [
        `# patch agent/src/adapters/yelp.js, then: node --test agent/test/agent.test.js`,
        'node agent/bin/cli.js retry-dead --code SCHEMA_DRIFT --limit 3 --json',
      ],
    };
  }
  if (f.id) {
    const item = ctx.bridge.detail(f.id, { events: f.events == null ? 10 : f.events });
    if (!item) throw new AppError(CODES.CONFIG_ERROR, `item not found: ${f.id}`, { hint: 'run status --json to list ids' });
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { id: item.id, state: item.state, account: item.account, target: item.target, error: item.error ? item.error.code : 'none' },
      data: item,
      next: item.drift && item.drift.file ? ['node agent/bin/cli.js inspect --snapshot --json'] : ['node agent/bin/cli.js status --json'],
    };
  }
  const items = ctx.bridge.listItems({ state: f.state, accountId: f.accountId, code: f.code, limit: f.limit || 20 });
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { items: items.length, state: f.state || 'any', account: f.accountId || 'any' },
    data: { items },
    next: items.some(x => x.drift) ? ['node agent/bin/cli.js inspect --snapshot --json'] : ['node agent/bin/cli.js status --json'],
  };
}

const AUTO_PLACEHOLDER = 'Auto-generated review text: the LLM writes one 80-400 word review per target at run time (dry-run never calls it).';

function isAutoText(t) {
  return /^auto$/i.test(String(t == null ? '' : t).trim());
}

// `--text auto` -> one LLM review per alias, generated before seeding so a
// failed generation aborts with zero Chrome and zero Yelp traffic. A dry-run
// must stay 0 network, so it plans against a placeholder instead.
// Read-only generation context for one alias. Nothing here opens a write
// transaction: the LLM call that follows never sits inside SQLite.
function genContext(ctx, alias, rating) {
  const policy = require('../core/policy');
  const { sampleTimeVisited, visitContext, hoursFromText } = require('../content/timing');
  let target = null;
  try { target = ctx.bridge.getTarget(alias); } catch (e) { target = null; }
  let account = null;
  try {
    account = ctx.bridge.db.prepare(
      "SELECT * FROM accounts WHERE state='valid' AND city IS NOT NULL AND tz IS NOT NULL ORDER BY review_count DESC, age_days DESC LIMIT 1",
    ).get() || null;
  } catch (e) { account = null; }
  const hours = policy.parseHours(target && target.hours_json) || hoursFromText(target && target.hours_json) || null;
  const visit = sampleTimeVisited({
    now: Date.now(), seed: 'ctx:' + alias, hours: hours || undefined, minDays: 1, maxDays: 21,
    tz: (target && target.tz) || (account && account.tz) || undefined,
  });
  let persona = null;
  if (account && account.persona_json) {
    try { persona = JSON.parse(account.persona_json); } catch (e) { persona = null; }
  }
  const city = (target && target.city) || (account && account.city) || null;
  const tz = (target && target.tz) || (account && account.tz) || null;
  const avoid = [];
  try {
    const rows = ctx.bridge.db.prepare(
      "SELECT payload_json FROM items WHERE (target=? OR account=?) AND payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT 10",
    ).all(String(alias), account ? String(account.email) : '');
    for (const row of rows) {
      try { const p = JSON.parse(row.payload_json); if (p && p.text && avoid.length < 10) avoid.push(String(p.text)); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  return {
    name: (target && target.name) || '',
    city,
    category: (target && target.category) || null,
    persona,
    timeVisited: visit.ts,
    timeContext: visitContext(visit.ts, tz),
    isCrossMetro: !!(account && target && account.city && target.city && !policy.sameArea(account.city, target.city)),
    avoid,
  };
}

async function resolveTexts(ctx, { alias, targetsFile, text, rating, limit }) {
  if (!isAutoText(text)) return { auto: false, text, textsByAlias: null, deferred: false, generated: [] };
  if (ctx.args.flags.dryRun) return { auto: true, text: AUTO_PLACEHOLDER, textsByAlias: null, deferred: true, generated: [] };
  const { generateOne } = require('../core/genReview');
  const aliases = [];
  if (alias) aliases.push(String(alias));
  for (const q of parseTargetsFile(targetsFile, null, rating)) {
    if (!aliases.includes(q.alias)) aliases.push(q.alias);
  }
  // Generation is paid and serial: never call the LLM for more aliases than the
  // run could actually schedule.
  const cap = Math.max(1, Math.min(Number(limit || ctx.cfg.limits.default), aliases.length || 1));
  const textsByAlias = new Map();
  const generated = [];
  for (const a of aliases.slice(0, cap)) {
    // Phase 1 context (read-only): business, city, category, the reviewer
    // persona/history and the visit moment. Generation then happens outside any
    // DB transaction; the same timestamp is written into the item payload so the
    // story and the form metadata cannot drift.
    const genCtx = genContext(ctx, a, rating || 5);
    const r = await generateOne({
      cfg: ctx.cfg, alias: a, name: genCtx.name, rating: rating || 5,
      category: genCtx.category, city: genCtx.city, timeContext: genCtx.timeContext,
      persona: genCtx.persona, isCrossMetro: genCtx.isCrossMetro,
      avoid: [...textsByAlias.values()].map(x => x.text).concat(genCtx.avoid),
      log: ctx.log,
    });
    textsByAlias.set(a, { ...r, timeVisited: genCtx.timeVisited });
    generated.push({ alias: a, words: r.words, style: r.style, attempts: r.attempts, ms: r.ms, visit: genCtx.timeContext });
  }
  return { auto: true, text: null, textsByAlias, deferred: false, generated };
}

// ---------- Phase 3: per-pair LLM generation (outside every DB transaction) ----------

function firstSix(t) {
  return String(t || '').trim().toLowerCase().split(/\s+/).slice(0, 6).join(' ');
}

function recentPairTexts(ctx, alias, email) {
  // Two independent reads: a target with 20 recent reviews must not crowd the
  // account's own history out of the avoid set (and vice versa). Dedupe by text.
  const out = [];
  const seen = new Set();
  const add = (row) => {
    try {
      const p = JSON.parse(row.payload_json);
      const t = p && p.text ? String(p.text) : '';
      if (!t || seen.has(t)) return;
      seen.add(t);
      out.push(t);
    } catch (e) { /* ignore malformed payload */ }
  };
  try {
    for (const row of ctx.bridge.db.prepare(
      "SELECT payload_json FROM items WHERE target=? AND payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT 20",
    ).all(String(alias))) add(row);
    for (const row of ctx.bridge.db.prepare(
      "SELECT payload_json FROM items WHERE account=? AND payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT 20",
    ).all(String(email || ''))) add(row);
  } catch (e) { /* ignore */ }
  return out;
}

function recentGlobalTexts(ctx, limit = 20) {
  const out = [];
  try {
    const rows = ctx.bridge.db.prepare(
      "SELECT payload_json FROM items WHERE payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT ?",
    ).all(Math.max(1, Number(limit) || 20));
    for (const row of rows) {
      try { const p = JSON.parse(row.payload_json); if (p && p.text) out.push(String(p.text)); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  return out;
}

function lastStyleOnTarget(ctx, alias) {
  try {
    const row = ctx.bridge.db.prepare(
      "SELECT payload_json FROM items WHERE target=? AND payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
    ).get(String(alias));
    if (!row) return null;
    const p = JSON.parse(row.payload_json);
    return p && p.style ? String(p.style) : null;
  } catch (e) { return null; }
}

// Generate one review per already-selected (account, target) pair. The visit
// moment comes from the target's own hours and timezone; city/category/persona
// are read from the pair that actually passed the gates.
/** @param {{ rating?: number, hint?: string }} [opts] */
async function generateForPairs(ctx, items, opts = {}) {
  const { rating, hint } = /** @type {{ rating?: number, hint?: string }} */ (opts);
  const policy = require('../core/policy');
  const { sampleTimeVisited, visitContext } = require('../content/timing');
  const { generateOne, pickStyle, similarity, sampleLongTailWordTarget } = require('../core/genReview');
  const globalTexts = recentGlobalTexts(ctx, 20);
  const generated = [];
  for (const it of items) {
    const account = ctx.bridge.getAccount(it.account) || {};
    const target = ctx.bridge.getTarget(it.target) || {};
    const hours = policy.parseHours(target.hours_json);
    const tz = target.tz || account.tz || undefined;
    const visit = sampleTimeVisited({
      now: Date.now(), seed: `auto:${it.account}:${it.target}:${it.id}`,
      hours: hours || undefined, minDays: 1, maxDays: 21, tz,
    });
    const timeContext = visitContext(visit.ts, tz);
    let persona = null;
    try { persona = account.persona_json ? JSON.parse(account.persona_json) : null; } catch (e) { persona = null; }
    const isCrossMetro = !!(account.city && target.city && !policy.sameArea(account.city, target.city));
    const avoidPair = recentPairTexts(ctx, it.target, it.account);
    const lastStyle = lastStyleOnTarget(ctx, it.target);

    let out = null;
    for (let attempt = 0; attempt < 3 && !out; attempt++) {
      let style = pickStyle(ctx.cfg);
      for (let i = 0; i < 4 && lastStyle && style.name === lastStyle; i++) style = pickStyle(ctx.cfg);
      const lt = sampleLongTailWordTarget(`auto:${it.account}:${it.target}:${it.id}`);
      style = {
        ...style, minWords: lt.min, maxWords: lt.max,
        minSentences: lt.paragraphs === 1 ? 2 : 4,
        maxSentences: lt.paragraphs === 1 ? 4 : 9,
        longTail: lt,
      };
      const r = await generateOne({
        cfg: ctx.cfg, alias: it.target, name: target.name || it.payload.name,
        rating: Number(it.payload.rating || rating || 5),
        category: target.category, city: target.city, timeContext,
        persona, isCrossMetro, avoid: avoidPair.slice(), style, hint: hint || '',
        log: ctx.log,
      });
      const collides = globalTexts.some(x => firstSix(x) === firstSix(r.text) || similarity(x, r.text) >= 0.48);
      if (!collides) { out = r; break; }
      // One collision is not fatal: retry with the global set in `avoid` so the
      // next attempt is pushed away from the near-duplicate opening.
      globalTexts.push(r.text);
    }
    if (!out) {
      throw new AppError(CODES.NO_TEXT, `llm produced no globally distinct review for ${it.account}/${it.target}`, {
        hint: 'Pre-generate with `gen --out` and review the file, or loosen the style contract.',
      });
    }
    it.payload.text = out.text;
    it.payload.style = out.style;
    it.payload.timeVisited = visit.ts;
    generated.push({
      id: it.id, account: it.account, target: it.target,
      words: out.words, style: out.style, attempts: out.attempts, visit: timeContext,
    });
    globalTexts.push(out.text);
  }
  return generated;
}

// Enrich -> select pairs -> generate -> commit. No SQLite write transaction is
// held while the LLM is running, and a dry-run never reaches the network.
async function planAndMaybeGenerate(ctx, f, opts = {}) {
  const dryRun = !!f.dryRun;
  const auto = isAutoText(f.text);
  const autoEnrich = !f.noAutoEnrich && !dryRun && !ctx.cfg.offline;
  const inlineTargets = f.alias ? [inlineTarget(f.alias, auto ? (dryRun ? AUTO_PLACEHOLDER : null) : f.text, f.rating)] : [];
  const aliasSet = new Set(inlineTargets.map(t => t.alias));
  try {
    for (const q of parseTargetsFile(f.targets, auto ? null : f.text, f.rating)) aliasSet.add(q.alias);
  } catch (e) { /* parseTargetsFile throws the same config error in plan() */ }
  let observer = null;
  if (opts.observer !== undefined) observer = opts.observer;
  else if (autoEnrich) {
    const { Observer } = require('../engines/observer');
    observer = new Observer({
      cfg: ctx.cfg, bridge: ctx.bridge, log: ctx.log,
      allowSharedGateway: !!f.allowSharedGateway,
    });
  }
  const seeder = new Seeder({ cfg: ctx.cfg, bridge: ctx.bridge, log: ctx.log, observer });
  try {
    // Phase 1: enrich first, so the LLM sees the real biz/city/category/hours.
    const enrich = await seeder.autoEnrich({
      aliases: [...aliasSet], targets: inlineTargets, offline: !!ctx.cfg.offline, autoEnrich,
    });
    const common = {
      accountsFile: f.accounts,
      targetsFile: f.targets,
      inlineTargets,
      fromLegacy: opts.fromLegacy !== false,
      accountsOnly: !!f.accountsOnly,
      onlyTargets: !!opts.onlyTargets,
      allowSmallTarget: !!f.allowSmallTarget,
      autoRating: String(f.rating).toLowerCase() === 'auto',
      rating: f.rating,
      limit: opts.limit || f.limit || ctx.cfg.limits.default,
      all: !!opts.all,
    };
    const failedEnrich = enrich.rows.filter(r => !r.complete);

    if (auto && !dryRun) {
      // Phase 2: real pair selection. Placeholders satisfy the text gate but are
      // never written to `items`.
      const plan = seeder.plan({
        ...common, text: null, textsByAlias: null, dryRun: false,
        selectOnly: true, placeholderText: AUTO_PLACEHOLDER,
      });
      let generated = [];
      if (plan.selected && plan.selected.length) {
        // Phase 3: LLM, exactly one review per selected pair, no write tx open.
        const genPairs = opts.generateForPairs || generateForPairs;
        generated = await genPairs(ctx, plan.selected, { rating: f.rating, hint: f.hint });
        // Phase 4: atomic commit (<10ms) with final text + style + timeVisited.
        const seeded = seeder.commit(plan.selected);
        plan.items = seeded.added;
        plan.seeded = seeded;
        plan.skipped.exists += seeded.skipped;
        plan.sample = plan.selected.slice(0, 12).map(it => ({
          id: it.id, account: it.account, target: it.target,
          rating: it.payload.rating, style: it.payload.style, textChars: it.payload.text.length,
        }));
      }
      delete plan.selected;
      plan.gen = generated;
      return { plan, enrich, auto: { auto: true, deferred: false, generated }, failedEnrich };
    }

    // Non-auto, or a dry-run (0 LLM, 0 writes): plan as before.
    const plan = seeder.plan({
      ...common, text: auto ? AUTO_PLACEHOLDER : f.text, textsByAlias: null, dryRun,
    });
    plan.gen = auto ? { deferred: true } : null;
    return { plan, enrich, auto: { auto, deferred: auto && dryRun, generated: [] }, failedEnrich };
  } finally {
    if (observer && typeof observer.close === 'function') { try { observer.close(); } catch (e) { /* ignore */ } }
  }
}

async function cmdGen(ctx) {
  const f = ctx.args.flags;
  if (!f.alias && !f.name) throw new AppError(CODES.USAGE_ERROR, 'gen requires --alias (or --name)');
  const { generateMany, pickStyle, settings, toTargetsLine } = require('../core/genReview');
  const count = Math.max(1, Math.min(10, Number(f.count || 1)));
  const s = settings(ctx.cfg);
  const out = f.out ? String(f.out) : (f.targetsOut ? String(f.targetsOut) : null);
  if (f.dryRun) {
    const styles = Array.from({ length: count }, () => pickStyle(ctx.cfg));
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { mode: 'dry-run', count, model: s.model, plan: styles.map(b => `${b.name}:${b.minWords}-${b.maxWords}`).join(' ') },
      data: {
        styles,
        settings: {
          model: s.model, minWords: s.minWords, maxWords: s.maxWords,
          weights: Object.fromEntries(Object.entries(s.styles).map(([k, v]) => [k, v.weight])),
        },
      },
      next: ['node agent/bin/cli.js gen --alias ' + (f.alias || '<alias>') + ' --count ' + count + ' --out targets.txt --json'],
    };
  }
  const rows = await generateMany({
    cfg: ctx.cfg, alias: f.alias, name: f.name, rating: f.rating || 5,
    count, hint: f.hint, log: ctx.log,
  });
  const avg = Math.round(rows.reduce((n, r) => n + r.words, 0) / rows.length);
  let outFile = null;
  if (out) {
    outFile = path.isAbsolute(out) ? out : path.resolve(ctx.root, out);
    const lines = rows.map(r => toTargetsLine({ alias: f.alias || f.name, rating: f.rating || 5, text: r.text }));
    try {
      atomicWrite(outFile, lines.join('\n') + '\n');
    } catch (e) {
      throw new AppError(CODES.CONFIG_ERROR, `cannot write --out ${outFile}: ${String(e.message || e).slice(0, 160)}`, {
        hint: 'Use a writable path; the generated reviews are still returned in data.reviews.',
      });
    }
  }
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: {
      generated: rows.length, model: s.model, avgWords: avg,
      styles: rows.map(r => r.style).join(','), words: rows.map(r => r.words).join(','),
      out: outFile ? path.basename(outFile) : 'none',
    },
    data: { reviews: rows, model: s.model, out: outFile },
    next: outFile
      ? ['node agent/bin/cli.js seed --targets ' + path.basename(outFile) + ' --accounts <file> --json']
      : ['node agent/bin/cli.js gen --alias ' + (f.alias || '<alias>') + ' --count 1 --out targets.txt --json'],
  };
}

async function cmdSeed(ctx) {
  const f = ctx.args.flags;
  const fromLegacy = f.noLegacy ? false : (f.fromLegacy !== false);
  const { plan, enrich, auto, failedEnrich } = await planAndMaybeGenerate(ctx, f, {
    fromLegacy,
    onlyTargets: !!f.targetsOnly,
    limit: f.limit || ctx.cfg.limits.default,
    all: !!f.all,
  });
  plan.enrich = enrich;
  const ok = plan.items > 0 || plan.dryRun;
  return {
    ok,
    code: CODES.OK,
    exit: EXIT.OK,
    summary: {
      mode: plan.dryRun ? 'dry-run' : 'applied',
      added: plan.items,
      skippedExists: plan.skipped.exists,
      skippedNoText: plan.skipped.noText,
      skippedNoAccount: plan.skipped.noAccount,
      notEnriched: plan.skipped.notEnriched,
      enriched: enrich.enriched,
      enrichFailed: failedEnrich.length,
      generated: auto.auto ? (auto.deferred ? 'deferred' : auto.generated.length) : 0,
      source: plan.source,
      limitHit: plan.limitHit ? 'yes' : 'no',
    },
    data: plan,
    next: plan.items > 0
      ? ['node agent/bin/cli.js run --limit 1 --json', 'node agent/bin/cli.js status --json']
      : (failedEnrich.length
        ? ['node agent/bin/cli.js observe --enrich --alias ' + failedEnrich[0].alias + ' --json']
        : ['node agent/bin/cli.js status --json']),
  };
}

function buildAdapterFactory(ctx) {
  if (ctx.cfg.offline) {
    return () => new MockAdapter({ cfg: ctx.cfg, log: ctx.log, faults: faultsFromEnv() });
  }
  return () => createYelpAdapter({ cfg: ctx.cfg, log: ctx.log });
}

async function seedOneShot(ctx, f) {
  // An explicit --alias/--targets one-shot must never mix the legacy queue into
  // the plan: `post` would run a stale, unrelated target.
  return planAndMaybeGenerate(ctx, f, {
    fromLegacy: !f.noLegacy,
    onlyTargets: !!(f.alias || f.targets),
    limit: f.limit || ctx.cfg.limits.default,
    all: !!f.all,
  });
}

async function runExecution(ctx, opts = {}) {
  const f = ctx.args.flags;
  const dryRun = !!opts.dryRun;
  const daemon = await controlRequest(ctx.cfg, '/health');
  if (daemon && daemon.ok) {
    throw new AppError(CODES.LOCKED, 'daemon is running; stop it before a one-shot run', {
      hint: 'Stop the daemon/service first; status/health remain available.',
    });
  }
  const paused = readPause(ctx.cfg);
  if (paused.active) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { paused: paused.kind, reason: paused.reason, processed: 0 },
      data: { paused },
      next: ['node agent/bin/cli.js resume --json', 'node agent/bin/cli.js status --json'],
    };
  }
  const hardMs = ctx.hardTimeoutMs;
  const limit = opts.all ? Number.MAX_SAFE_INTEGER : (opts.limit || ctx.cfg.limits.default);
  // Guard toggle: explicit flag wins, otherwise action.guard from config.
  const guard = (f.noGuard || f.guard === false) ? false : (f.guard === true ? true : undefined);
  if (!ctx.cfg.offline && !dryRun) requireProxies(ctx.proxies);

  const { Runner } = require('../engines/runner');
  const runner = new Runner({
    cfg: ctx.cfg,
    bridge: ctx.bridge,
    adapterFactory: buildAdapterFactory(ctx),
    proxies: ctx.proxies,
    forensics: ctx.forensics,
    log: ctx.log,
    cleanup: ctx.cleanup,
    signal: ctx.signal,
    offline: ctx.cfg.offline,
  });
  const outcome = await runner.run({
    cmd: ctx.args.cmd,
    limit,
    all: !!opts.all,
    dryRun,
    id: opts.id || f.id,
    accountId: opts.accountId || f.accountId,
    rate: f.rate,
    guard,
    budgetMs: Math.max(1000, hardMs - 750),
  });
  const exit = decideExit(outcome);
  if (!dryRun) {
    ctx.bridge.recordRun({
      startedAt: now() - outcome.ms, endedAt: now(), cmd: ctx.args.cmd, mode: 'execute',
      processed: outcome.processed, exitCode: exit, counters: outcome,
    });
  }
  const st = statusData(ctx);
  const summary = {
    mode: dryRun ? 'dry-run' : 'execute',
    ...(dryRun ? { dryRun: 1 } : {}),
    planned: Array.isArray(/** @type {any} */ (outcome).plan) ? /** @type {any} */ (outcome).plan.length : 0,
    processed: outcome.processed,
    done: outcome.done,
    already: outcome.already,
    mutated: outcome.mutated,
    dead: outcome.dead,
    retry: outcome.retry,
    drift: outcome.drift.length,
    errors: Object.entries(outcome.errors).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}:${v}`).join(' ') || 'none',
    stopped: outcome.stopped,
  };
  const topError = Object.keys(outcome.errors || {})[0] || null;
  const code = exit === EXIT.OK ? CODES.OK
    : exit === EXIT.DRIFT ? CODES.SCHEMA_DRIFT
      : exit === EXIT.RESOURCE ? selectResourceCode(outcome.errors)
        : exit === EXIT.TRANSIENT
          ? (outcome.timedOut ? CODES.TIMEOUT
            : (outcome.errors.RATE_LIMITED ? CODES.RATE_LIMITED : (topError || CODES.TIMEOUT)))
          : CODES.CONFIG_ERROR;
  return {
    ok: exit === EXIT.OK,
    code,
    exit,
    summary,
    data: outcome,
    next: dryRun
      ? ['node agent/bin/cli.js run --limit 1 --json', 'node agent/bin/cli.js status --json']
      : suggestNext({ status: st, outcome }),
  };
}

async function cmdProfiles(ctx) {
  const f = ctx.args.flags;
  const limit = f.limit || 50;
  if (f.reconcileSheet) {
    const sheetSync = require('../ops/sheetSync');
    const res = await sheetSync.reconcileAccountSheet({
      cfg: ctx.cfg, bridge: ctx.bridge, enrich: true, dryRun: !!f.dryRun, log: ctx.log,
    });
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { mode: 'sheet-reconcile', ...res.summary },
      data: { headers: res.headers },
      next: ['node agent/bin/cli.js profiles --json', 'node agent/bin/cli.js profiles --sync-sheet --json'],
    };
  }
  if (!f.syncSheet) {
    const reveal = !!f.reveal;
    const maskEmail = (e) => {
      const s = String(e || '');
      const at = s.indexOf('@');
      return at > 0 ? `${s.slice(0, 1)}***@${s.slice(at + 1)}` : (s ? '***' : '');
    };
    const rows = ctx.bridge.db.prepare(
      'SELECT email,state,class,review_count,age_days,hidden_rate,home_address,profile_synced_at,profile_json FROM accounts ORDER BY email LIMIT ?',
    ).all(limit).map(r => {
      let profile = null;
      try { profile = r.profile_json ? JSON.parse(r.profile_json) : null; } catch (e) { profile = null; }
      return {
        email: reveal ? r.email : maskEmail(r.email),
        state: r.state,
        class: r.class,
        reviews: profile ? profile.reviews : r.review_count,
        friends: profile ? profile.friends : null,
        photos: profile ? profile.photos : null,
        name: profile ? profile.name : null,
        ageDays: r.age_days,
        hiddenRate: r.hidden_rate,
        homeAddress: reveal ? (r.home_address || null) : (r.home_address ? '[hidden]' : null),
        profileSyncedAt: r.profile_synced_at || null,
        hasSession: !!ctx.bridge.getAccount(r.email).session,
      };
    });
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { accounts: rows.length, withProfile: rows.filter(r => r.profileSyncedAt).length },
      data: { rows },
      next: ['node agent/bin/cli.js profiles --sync-sheet --json', 'node agent/bin/cli.js status --json'],
    };
  }

  const sheetSync = require('../ops/sheetSync');
  const emails = f.email ? [String(f.email)] : null;
  const res = await sheetSync.syncAccounts({
    cfg: ctx.cfg, bridge: ctx.bridge, emails, append: !!f.append,
    includeAddress: !f.noAddress, log: ctx.log,
  });
  for (const email of res.synced || []) ctx.bridge.kvSet(`sheet:synced:${email}`, String(now()));
  let cleared = 0;
  if (f.clearSession || (ctx.cfg.sheet && ctx.cfg.sheet.clearSessionAfterSync)) {
    for (const email of res.synced || []) { ctx.bridge.clearSession(email); cleared++; }
  }
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: {
      mode: 'sheet',
      updated: res.updated,
      skipped: res.skipped,
      appended: res.appended,
      addressColumn: res.addressColumn,
      clearedSessions: cleared,
    },
    data: { ...res, clearedSessions: cleared },
    next: ['node agent/bin/cli.js profiles --json', 'node agent/bin/cli.js status --json'],
  };
}

function maskAccountEmail(e) {
  const s = String(e || '');
  const at = s.indexOf('@');
  return at > 0 ? `${s.slice(0, 1)}***@${s.slice(at + 1)}` : (s ? '***' : '');
}

function dryBorrowableProxy(ctx, poolArg = null) {
  if (ctx.cfg.offline) return true;
  const pool = poolArg || ctx.proxies;
  if (!pool || typeof pool.alive !== 'function') return false;
  let live = [];
  try { live = pool.alive() || []; } catch (e) { live = []; }
  if (!live.length) return false;
  const allowShared = !!(ctx.cfg.observer && ctx.cfg.observer.allowSharedGateway);
  if (allowShared) return true;
  let hosts = new Set();
  try {
    const obsPath = ctx.cfg.observer && ctx.cfg.observer.proxyPoolPath;
    if (obsPath) {
      const { ProxyPool } = require('../state/proxies');
      const obsPool = ProxyPool.fromFile(obsPath);
      hosts = new Set((obsPool.all ? obsPool.all() : []).map(px => String(px.host || '').toLowerCase()).filter(Boolean));
    }
  } catch (e) { hosts = new Set(); }
  return live.some(px => !hosts.has(String(px.host || '').toLowerCase()));
}

function dryValidatePlan(ctx, email, opts = {}) {
  const policy = require('../core/policy');
  const acc = ctx.bridge.getAccount(email);
  const borrowPool = opts.validatePool || ctx.proxies;
  if (!acc) {
    if (opts.fileSet && opts.fileSet.has(email)) {
      if (ctx.cfg.offline || dryBorrowableProxy(ctx, borrowPool)) return { email, planned: true, note: 'will_import_and_borrow_proxy' };
      return { email, planned: false, code: CODES.PROXY_EXHAUSTED, reason: 'no live proxy available to borrow' };
    }
    return { email, planned: false, code: 'NO_ACCOUNT', reason: 'account not in store' };
  }
  const state = String(acc.state || '');
  if (/dead|banned|closed|removed/i.test(state)) return { email, planned: false, code: CODES.ACCOUNT_BANNED, reason: `account state is ${state}` };
  if (/needs_email/i.test(state)) return { email, planned: false, code: CODES.NEEDS_EMAIL, reason: 'account requires email confirmation' };
  if (/quarantined/i.test(state)) return { email, planned: false, code: CODES.ACCOUNT_BANNED, reason: 'account is quarantined' };
  if (!acc.pass) return { email, planned: false, code: CODES.CONFIG_ERROR, reason: 'account has no password' };
  if (!acc.sticky_proxy_id) {
    if (ctx.cfg.offline || dryBorrowableProxy(ctx, borrowPool)) return { email, planned: true, note: 'will_borrow_proxy' };
    return { email, planned: false, code: CODES.PROXY_EXHAUSTED, reason: 'no live proxy available to borrow' };
  }
  if (!ctx.cfg.offline) {
    const proxy = ctx.proxies && ctx.proxies.byId ? ctx.proxies.byId(acc.sticky_proxy_id) : null;
    const gate = policy.preflightInfraGate({
      cfg: ctx.cfg, bridge: ctx.bridge, account: acc, proxy, proxyPool: ctx.proxies,
      nowMs: now(), exitIp: (acc.sticky_proxy_id && acc.last_ip) || '',
      skipIpGuard: true, skipGeoChecks: !acc.city, log: null,
    });
    if (!gate.ok) {
      const b = gate.blockers[0];
      return { email, planned: false, code: b.code, reason: b.message, waitMs: Math.max(0, Number(b.waitMs) || 0) };
    }
  }
  return { email, planned: true };
}

function alreadyValidated(acc) {
  if (!acc) return false;
  const st = String(acc.state || '');
  if (!['valid', 'dead', 'banned', 'closed'].includes(st)) return false;
  return !!(acc.profile || acc.home_address);
}

async function cmdValidate(ctx) {
  const f = ctx.args.flags;
  const dryRun = !!f.dryRun;
  const reveal = !!f.reveal;
  let fileRows = [];
  let fileUnique = [];
  if (f.accounts) {
    const { parseAccountsFile } = require('../state/seed');
    fileRows = parseAccountsFile(f.accounts);
    fileUnique = [...new Set(fileRows.map(r => r.email))];
  }
  const limitDefault = f.accounts ? Math.min(fileUnique.length, 500) : (f.email ? 1 : Number(ctx.cfg.limits.default || 10));
  const limit = Math.max(1, Math.min(1000, Number(f.limit != null ? f.limit : limitDefault)));
  const concurrency = dryRun ? 1 : Math.max(1, Math.min(10, Number(f.concurrency || 1)));
  let validatePool = null;
  if (f.validateProxies) {
    const vf = path.resolve(String(f.validateProxies));
    if (!fs.existsSync(vf)) throw new AppError(CODES.CONFIG_ERROR, `validate proxies file not found: ${f.validateProxies}`);
    validatePool = ProxyPool.fromFile(vf);
  }
  let precheckCookies = null;
  if (f.precheckRun) {
    const { ledgerValidCredentials } = require('../precheck/run');
    precheckCookies = ledgerValidCredentials(ctx, f.precheckRun);
    if (!precheckCookies.size) {
      if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn('precheck_run_no_valid_cookies', { run: String(f.precheckRun) });
    }
  }

  let emails = [];
  let skippedAlreadyValidated = 0;
  const resyncEmails = [];
  if (f.email) {
    emails = [String(f.email).trim()].filter(Boolean);
  } else if (f.accounts) {
    const skipValidated = !f.recheck;
    for (const email of fileUnique) {
      const acc = ctx.bridge.getAccount(email);
      if (skipValidated && alreadyValidated(acc)) {
        skippedAlreadyValidated++;
        // Validated before but the sheet batch never completed (or last run
        // used --no-sheet): queue it for a no-Chrome sheet resync.
        if (!f.noSheet && acc && String(acc.state || '') === 'valid'
          && acc.profile && !Number(acc.profile.sheetSyncedAt)) {
          resyncEmails.push(email);
        }
        continue;
      }
      if (emails.length < limit) emails.push(email);
    }
  } else {
    emails = ctx.bridge.db.prepare('SELECT email FROM accounts ORDER BY email LIMIT ?').all(limit).map(r => r.email);
  }
  if (!emails.length && !skippedAlreadyValidated && !resyncEmails.length) {
    throw new AppError(CODES.NO_ACCOUNT, 'no accounts to validate', { hint: 'Pass --email <e> or --accounts <file> (use --recheck to re-run validated rows).' });
  }
  const mask = (e) => (reveal ? e : maskAccountEmail(e));

  if (dryRun) {
    const fileSet = new Set(fileRows.map(r => r.email));
    const rows = emails.map(email => {
      const plan = dryValidatePlan(ctx, email, { fileSet, validatePool });
      return { ...plan, email: mask(plan.email) };
    });
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        mode: 'dry-run', total: rows.length, planned: rows.filter(r => r.planned).length,
        blocked: rows.filter(r => !r.planned).length, skippedAlreadyValidated, concurrency: 1,
        resyncPending: resyncEmails.length, resyncedSheet: 0, sheetSyncFailed: 0,
      },
      data: { mode: 'validate', dryRun: true, rows, skippedAlreadyValidated, resyncPending: resyncEmails.length },
      next: ['node agent/bin/cli.js validate --email <e> --json'],
    };
  }

  const paused = readPause(ctx.cfg);
  if (paused.active) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { paused: paused.kind, reason: paused.reason, processed: 0 },
      data: { paused },
      next: ['node agent/bin/cli.js resume --json', 'node agent/bin/cli.js status --json'],
    };
  }

  // Validation owns Chrome/profiles for the whole run, so a live daemon is
  // stopped first and restarted after the run (including on errors).
  let daemonWasUp = false;
  let daemonRestart = null;
  let validateLock = null;
  const daemonHealth = await controlRequest(ctx.cfg, '/health');
  if (daemonHealth && daemonHealth.ok) {
    daemonWasUp = true;
    try {
      await stopDaemonForValidate(ctx.cfg);
    } catch (e) {
      const down = await controlRequest(ctx.cfg, '/health');
      if (!down || !down.ok) await restartDaemonForValidate(ctx.cfg);
      throw e;
    }
    // The daemon reports health=false just before its process releases the
    // lock file; wait for the file to clear so RunLock acquire below does not race it.
    for (let i = 0; i < 50 && fs.existsSync(ctx.cfg.lockFile); i++) await sleep(200);
  }
  // The context skipped its lock for validate (it would collide with the
  // daemon). Take the single-writer lock only after the daemon is down, and
  // release it before restarting the daemon or the daemon cannot acquire it.
  try {
    validateLock = new RunLock(ctx.cfg.lockFile, {
      cmd: 'validate', owner: `pid:${process.pid}`,
      ttlMs: Math.max(120000, Number(ctx.cfg.timeouts.maxCommandMs || 7200000) + 120000),
    }).acquire();
    // A hard timeout/signal must not leave the daemon blocked by a validate
    // lock. Cleanup runs before forceExit; normal completion releases it early
    // and the second release below is a harmless no-op.
    if (ctx.cleanup && typeof ctx.cleanup.add === 'function') {
      const held = validateLock;
      ctx.cleanup.add('validate-lock', () => { try { held.release(); } catch (e) { /* already released */ } });
    }
  } catch (e) {
    if (daemonWasUp) await restartDaemonForValidate(ctx.cfg);
    throw e;
  }

  try {
  let imported = 0;
  if (fileRows.length) {
    const wanted = new Set(emails);
    for (const row of fileRows) {
      if (!wanted.has(row.email)) continue;
      if (!ctx.bridge.getAccount(row.email)) {
        ctx.bridge.upsertAccount({ email: row.email, pass: row.pass, state: 'new' });
        imported++;
      }
    }
  }

  const { ExecuteEngine } = require('../engines/execute');
  const engine = new ExecuteEngine({
    cfg: ctx.cfg, bridge: ctx.bridge, adapter: buildAdapterFactory(ctx)(), proxies: ctx.proxies,
    validateProxies: validatePool, forensics: ctx.forensics, log: ctx.log, offline: ctx.cfg.offline, signal: ctx.signal,
  });
  const onAbort = () => { try { engine.abort(); } catch (e) { /* ignore */ } };
  if (ctx.signal && typeof ctx.signal.addEventListener === 'function') ctx.signal.addEventListener('abort', onAbort, { once: true });
  const results = new Array(emails.length);
  const rowByEmail = new Map();
  const counts = { valid: 0, invalid: 0, link: 0, retryable: 0, failed: 0, blocked: 0, error: 0 };
  const sheetState = { batches: 0, updated: 0, appended: 0, synced: 0, failedBatches: 0, failedAccounts: 0, errors: [] };
  const sheetBuffer = [];
  const resyncSet = new Set(resyncEmails);
  let resyncedSheet = 0;
  // Already-validated rows with no sheetSyncedAt marker are resynced without
  // opening Chrome, through the same 25-row batch queue.
  if (resyncEmails.length && !f.noSheet) sheetBuffer.push(...resyncEmails);
  let sheetFlush = null;
  const drainSheet = async (force = false) => {
    if (ctx.cfg.offline) { sheetBuffer.length = 0; return; }
    while (sheetBuffer.length && (force || sheetBuffer.length >= 25)) {
      if (sheetFlush) { await sheetFlush; continue; }
      const batchEmails = sheetBuffer.splice(0, 25);
      sheetFlush = (async () => {
        try {
          const { syncAccountsBatch } = require('../ops/sheetSync');
          const res = await syncAccountsBatch({
            cfg: ctx.cfg, bridge: ctx.bridge, emails: batchEmails, append: true, includeAddress: true, log: ctx.log,
          });
          sheetState.batches++;
          sheetState.updated += Number(res.updated || 0);
          sheetState.appended += Number(res.appended || 0);
          const syncedSet = new Set(res.synced || []);
          sheetState.synced += syncedSet.size;
          for (const em of syncedSet) {
            ctx.bridge.kvSet(`sheet:synced:${em}`, String(now()));
            if (resyncSet.has(em)) resyncedSheet++;
            const row = rowByEmail.get(em);
            if (row) { row.sheetSynced = true; row.needsSheetSync = false; }
            if (ctx.cfg.sheet && ctx.cfg.sheet.clearSessionAfterSync) ctx.bridge.clearSession(em);
          }
        } catch (e) {
          sheetState.failedBatches++;
          sheetState.failedAccounts += batchEmails.length;
          const msg = truncate(e && e.message, 200);
          sheetState.errors.push({ count: batchEmails.length, error: msg });
          ctx.log.warn('validate_sheet_batch_failed', { err: truncate(e && e.message, 160), count: batchEmails.length });
        } finally {
          sheetFlush = null;
        }
      })();
      await sheetFlush;
    }
  };

  try {
    let nextIndex = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped) {
        if (ctx.signal && ctx.signal.aborted) return;
        const i = nextIndex++;
        if (i >= emails.length) return;
        const rawEmail = emails[i];
        let res;
        try {
          const pre = precheckCookies ? precheckCookies.get(String(rawEmail).trim().toLowerCase()) : null;
          res = await engine.validateAccount(rawEmail, {
            noSheet: !!f.noSheet, forceCold: !!f.forceCold, syncGeo: !!f.syncGeo,
            noPromote: !!f.noPromote, blockHeavyAssets: !f.fullAssets, fastFail: true,
            stagger: { minMs: 800, maxMs: 1800 }, deferSheet: !f.noSheet,
            precheckCookie: pre && Array.isArray(pre.cookies) ? pre.cookies : null,
          });
        } catch (e) {
          res = {
            email: rawEmail, verdict: 'error', ok: false, code: CODES.UNKNOWN_ERROR,
            reason: String(e && e.message || e),
            authMode: null, pinStatus: 'skipped',
            geo: { city: null, state: null, tz: null, mismatch: false }, ms: 0,
          };
        }
        results[i] = res;
        if (res.verdict === 'valid' && res.needsSheetSync && !f.noSheet) {
          rowByEmail.set(rawEmail, res);
          sheetBuffer.push(rawEmail);
          if (sheetBuffer.length >= 25) await drainSheet(false);
        }
        if (counts[res.verdict] != null) counts[res.verdict]++;
      }
    };
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, emails.length)) }, () => worker());
    await Promise.all(workers);
    stopped = true;
  } finally {
    if (ctx.signal && typeof ctx.signal.removeEventListener === 'function') ctx.signal.removeEventListener('abort', onAbort);
    try { await drainSheet(true); } catch (e) { /* sheet errors are non-fatal */ }
    try { engine.close(); } catch (e) { /* ignore */ }
  }
  if (validateLock) { try { validateLock.release(); } catch (e) { /* ignore */ } validateLock = null; }
  if (daemonWasUp) daemonRestart = await restartDaemonForValidate(ctx.cfg);
  const restartFailed = !!(daemonWasUp && daemonRestart && daemonRestart.ok === false);
  const rows = results.filter(Boolean).map(res => {
    res.email = mask(res.email);
    res.homeAddress = reveal ? (res.homeAddress || null) : (res.homeAddress ? '[hidden]' : null);
    return res;
  });
  return {
    ok: !restartFailed,
    code: restartFailed ? CODES.LOCKED : CODES.OK,
    exit: restartFailed ? EXIT.TRANSIENT : EXIT.OK,
    summary: {
      mode: 'validate', total: rows.length, ...counts, imported, skippedAlreadyValidated,
      resyncedSheet, sheetSyncFailed: sheetState.failedAccounts,
      concurrency, sheetSync: sheetState,
      daemonStopped: daemonWasUp ? 'yes' : 'no',
      daemonRestarted: daemonWasUp ? (daemonRestart && daemonRestart.ok ? 'yes' : 'no') : 'no',
      ...(daemonRestart && daemonRestart.ok === false ? { daemonRestartError: daemonRestart.error } : {}),
    },
    data: {
      rows, counts, imported, limit, concurrency, skippedAlreadyValidated,
      resyncedSheet, sheetSyncFailed: sheetState.failedAccounts, sheetSync: sheetState,
      daemonStopped: daemonWasUp,
      daemonRestart,
    },
    next: ['node agent/bin/cli.js profiles --json', 'node agent/bin/cli.js status --json'],
  };
  } catch (e) {
    if (validateLock) { try { validateLock.release(); } catch (x) { /* ignore */ } validateLock = null; }
    if (daemonWasUp) await restartDaemonForValidate(ctx.cfg);
    throw e;
  }
}

async function cmdPrecheck(ctx) {
  const f = ctx.args.flags;
  const { runPrecheck, maskEmail } = require('../precheck/run');
  if (!f.accounts) {
    throw new AppError(CODES.CONFIG_ERROR, 'precheck requires --accounts <file>', {
      hint: 'Pass email:password lines (use --skip-lines 249 to start at file line 250).',
    });
  }
  const opts = {
    accounts: path.resolve(String(f.accounts)),
    skipLines: f.skipLines != null ? Number(f.skipLines) : 0,
    limit: f.limit != null ? Number(f.limit) : 0,
    workers: f.workers != null ? Number(f.workers) : 2,
    chunk: f.chunk != null ? Number(f.chunk) : 250,
    noDedupe: !!f.noDedupe,
    dryRun: !!f.dryRun,
    reveal: !!f.reveal,
    provider: f.provider || 'auto',
    linkStopPct: f.linkStopPct != null ? Number(f.linkStopPct) : 0.15,
    runId: f.runId || null,
    maxAttempts: f.maxAttempts != null ? Number(f.maxAttempts) : 3,
    reloadEvery: f.reloadEvery != null ? Number(f.reloadEvery) : 100,
    pace: f.pace != null ? Number(f.pace) : 0,
  };
  if (opts.dryRun) {
    const res = await runPrecheck(ctx, opts);
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        mode: 'precheck', dryRun: true, selected: res.selected, total: res.selected,
        skippedDedupe: res.skippedDedupe,
      },
      data: res,
      next: ['node agent/bin/cli.js precheck --accounts <file> --json'],
    };
  }
  const paused = readPause(ctx.cfg);
  if (paused.active) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { paused: paused.kind, reason: paused.reason, processed: 0 },
      data: { paused },
      next: ['node agent/bin/cli.js resume --json', 'node agent/bin/cli.js status --json'],
    };
  }
  let daemonWasUp = false;
  let daemonRestart = null;
  let preLock = null;
  const daemonHealth = await controlRequest(ctx.cfg, '/health');
  if (daemonHealth && daemonHealth.ok) {
    daemonWasUp = true;
    try {
      await stopDaemonForValidate(ctx.cfg);
    } catch (e) {
      const down = await controlRequest(ctx.cfg, '/health');
      if (!down || !down.ok) await restartDaemonForValidate(ctx.cfg);
      throw e;
    }
    for (let i = 0; i < 50 && fs.existsSync(ctx.cfg.lockFile); i++) await sleep(200);
  }
  try {
    try {
      preLock = new RunLock(ctx.cfg.lockFile, {
        cmd: 'precheck', owner: `pid:${process.pid}`,
        ttlMs: Math.max(120000, Number(ctx.hardTimeoutMs || 3600000) + 120000),
      }).acquire();
    } catch (e) {
      if (daemonWasUp) await restartDaemonForValidate(ctx.cfg);
      throw e;
    }
    let res;
    try {
      res = await runPrecheck(ctx, opts);
    } finally {
      if (preLock) { try { preLock.release(); } catch (e) { /* ignore */ } preLock = null; }
    }
    if (daemonWasUp) daemonRestart = await restartDaemonForValidate(ctx.cfg);
    const restartFailed = !!(daemonWasUp && daemonRestart && daemonRestart.ok === false);
    return {
      ok: !restartFailed,
      code: restartFailed ? CODES.LOCKED : CODES.OK,
      exit: restartFailed ? EXIT.TRANSIENT : EXIT.OK,
      summary: {
        mode: 'precheck', runId: res.runId, selected: res.selected, total: res.total,
        skippedDedupe: res.skippedDedupe, ...res.counts, definitive: res.definitive,
        nonDefinitive: res.counts.link + res.counts.unable + res.counts.error,
        verdictComplete: res.verdictComplete, stopReason: res.stopReason,
        raw: res.raw, real: res.real, canary: res.canary, probes: res.probes,
        sessionBurns: res.sessionBurns, rowsRequeued: res.rowsRequeued,
        provider: res.provider || 'geonode',
        bytesPerPost: res.totals ? res.totals.bytesPerPost : 0,
        bytesPerVerdict: res.totals ? res.totals.bytesPerVerdict : null,
        bytesPerValid: res.totals ? res.totals.bytesPerValid : null,
        rawDeviceLinkRate: res.totals ? res.totals.rawDeviceLinkRate : null,
        workers: opts.workers, chunk: opts.chunk, elapsedMs: res.elapsedMs,
        daemonStopped: daemonWasUp ? 'yes' : 'no',
        daemonRestarted: daemonWasUp ? (daemonRestart && daemonRestart.ok ? 'yes' : 'no') : 'no',
        ...(daemonRestart && daemonRestart.ok === false ? { daemonRestartError: daemonRestart.error } : {}),
      },
      data: {
        runId: res.runId, dir: res.dir, verdictComplete: res.verdictComplete,
        stopReason: res.stopReason, counts: res.counts, skippedDedupe: res.skippedDedupe,
        rows: res.rows.map(r => ({ ...r, email: !!f.reveal ? r.email : maskEmail(r.email) })),
        chunks: res.chunkSummaries, sessions: res.sessions, daemonStopped: daemonWasUp, daemonRestart,
      },
      next: [
        `node agent/bin/cli.js pipeline run --accounts <file> --precheck-run ${res.runId || '<runId>'} --json`,
        'node agent/bin/cli.js pipeline status --run <runId> --json',
      ],
    };
  } catch (e) {
    if (preLock) { try { preLock.release(); } catch (x) { /* ignore */ } }
    if (daemonWasUp) await restartDaemonForValidate(ctx.cfg);
    throw e;
  }
}

async function cmdPipeline(ctx) {
  const action = String((ctx.args.positional && ctx.args.positional[0]) || 'run').toLowerCase();
  const f = ctx.args.flags;
  const { ledgerRun, ledgerValidCredentials, parseSourceAccounts, readGeoNode, maskEmail } = require('../precheck/run');
  if (action === 'status') {
    const runId = f.run ? String(f.run) : '';
    if (!runId) throw new AppError(CODES.CONFIG_ERROR, 'pipeline status requires --run <runId>');
    const info = ledgerRun(ctx, runId);
    if (!info) throw new AppError(CODES.NO_ACCOUNT, `precheck run not found: ${runId}`);
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        mode: 'pipeline', action: 'status', runId, status: info.status,
        startedAt: info.started_at, finishedAt: info.finished_at,
        config: info.config, totals: info.totals, rows: info.rows.length,
      },
      data: {
        runId, status: info.status, config: info.config, totals: info.totals,
        rows: info.rows.map(r => ({ ...r, email: f.reveal ? r.email : maskEmail(r.email) })),
      },
      next: ['node agent/bin/cli.js pipeline status --run <runId> --json'],
    };
  }
  if (action !== 'run') throw new AppError(CODES.USAGE_ERROR, `unknown pipeline action "${action}"`, { hint: 'Use: pipeline run ... | pipeline status --run <id>' });
  let preEnvelope = null;
  let runId = f.precheckRun ? String(f.precheckRun) : null;
  if (!runId) {
    if (!f.accounts) throw new AppError(CODES.CONFIG_ERROR, 'pipeline run requires --accounts <file> (or --precheck-run <id>)');
    preEnvelope = await cmdPrecheck({
      ...ctx,
      args: {
        ...ctx.args, cmd: 'precheck',
        flags: {
          accounts: f.accounts, limit: f.limit, workers: f.workers, chunk: f.chunk,
          skipLines: f.skipLines, noDedupe: f.noDedupe, reveal: f.reveal,
          provider: f.provider || 'auto',
          linkStopPct: f.linkStopPct, runId: f.runId,
          maxAttempts: f.maxAttempts, reloadEvery: f.reloadEvery, pace: f.pace,
        },
      },
    });
    if (!preEnvelope.ok) return preEnvelope;
    runId = preEnvelope.data.runId;
    if (!runId) return { ...preEnvelope, summary: { mode: 'pipeline', stage: 'precheck_empty', ...preEnvelope.summary } };
    if (preEnvelope.data.stopReason) {
      return {
        ok: false, code: CODES.PROXY_EXHAUSTED, exit: EXIT.RESOURCE,
        summary: { mode: 'pipeline', stage: 'precheck_stopped', precheckRunId: runId, stopReason: preEnvelope.data.stopReason, precheck: preEnvelope.summary },
        data: { precheckRunId: runId, stopReason: preEnvelope.data.stopReason, precheck: preEnvelope.data },
        next: [`node agent/bin/cli.js pipeline status --run ${runId} --json`],
      };
    }
  }
  const creds = ledgerValidCredentials(ctx, runId);
  const src = parseSourceAccounts(f.accounts, { skipLines: f.skipLines != null ? Number(f.skipLines) : 0, limit: 0 });
  const byKey = new Map(src.rows.map(r => [r.key, r]));
  const ready = [];
  for (const [key] of creds) {
    const c = byKey.get(key);
    if (c) ready.push(c);
  }
  if (!ready.length) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        mode: 'pipeline', action: 'run', precheckRunId: runId,
        validFromPrecheck: 0, enrich: null, enrichQueue: { queued: 0, enriched: 0, failed: 0 },
        precheck: preEnvelope ? preEnvelope.summary : null,
      },
      data: { precheckRunId: runId, validFromPrecheck: 0, validatedRows: 0 },
      next: [`node agent/bin/cli.js pipeline status --run ${runId} --json`],
    };
  }
  const runDir = path.join(ctx.root, '_local', 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  const enrichAccounts = path.join(runDir, 'enrich-accounts.txt');
  fs.writeFileSync(enrichAccounts, ready.map(x => `${x.email}:${x.pass}`).join('\n') + '\n');
  const geo = readGeoNode(ctx.cfg);
  const proxyLines = [];
  for (let i = 0; i < ready.length; i++) {
    const rnd = require('crypto').randomBytes(4).toString('hex');
    const user = `${geo.username}-country-us-session-${rnd}-lifetime-30`;
    proxyLines.push(`${require('../precheck/run').GEO_HOST}:10000:${user}:${geo.password}`);
  }
  const enrichProxies = path.join(runDir, 'enrich-proxies.txt');
  fs.writeFileSync(enrichProxies, proxyLines.join('\n') + '\n');
  const at = now();
  try {
    const ins = ctx.bridge.db.prepare(`INSERT OR IGNORE INTO enrich_queue(email,precheck_run_id,status,enqueued_at) VALUES(?,?,?,?)`);
    for (const c of ready) ins.run(c.email, runId, 'queued', at);
  } catch (e) { /* ledger queue best effort */ }
  const vArgs = [
    ...process.execArgv, path.join(ctx.root, 'agent', 'bin', 'cli.js'), 'validate',
    '--accounts', enrichAccounts, '--limit', String(ready.length),
    '--concurrency', String(Math.max(1, Math.min(10, Number(f.concurrency || 5)))),
    '--validate-proxies', enrichProxies, '--precheck-run', runId, '--recheck',
    '--timeout-ms', '3600000', '--reveal', '--json',
  ];
  if (f.noSheet) vArgs.push('--no-sheet');
  const vr = spawnSync(process.execPath, vArgs, { cwd: ctx.root, encoding: 'utf8', timeout: 3600000, maxBuffer: 64 * 1024 * 1024 });
  let vjson = null;
  try {
    const s = String(vr.stdout || '');
    const i = s.indexOf('{"ok"');
    vjson = JSON.parse(i >= 0 ? s.slice(i) : s.trim());
  } catch (e) { vjson = null; }
  const vrows = vjson && vjson.data && Array.isArray(vjson.data.rows) ? vjson.data.rows : [];
  const vBy = new Map(vrows.map(r => [String(r.email || '').toLowerCase(), r]));
  let enriched = 0; let failed = 0;
  const upd = ctx.bridge.db.prepare('UPDATE enrich_queue SET status=?, enriched_at=?, error=? WHERE email=? AND precheck_run_id=?');
  const finAt = now();
  for (const c of ready) {
    const r = vBy.get(c.key);
    if (r && r.verdict === 'valid') { enriched++; try { upd.run('enriched', finAt, null, c.email, runId); } catch (e) {} }
    else {
      failed++;
      const err = r ? `${r.verdict || 'error'}:${r.reason || r.code || ''}`.slice(0, 200) : (vjson && vjson.error ? String(vjson.error.message || '').slice(0, 200) : 'validate_no_row');
      try { upd.run('failed', finAt, err, c.email, runId); } catch (e) {}
    }
  }
  let sheetSync = null;
  if (!f.noSheet) {
    const pr = spawnSync(process.execPath, [path.join(ctx.root, 'agent', 'bin', 'cli.js'), 'profiles', '--sync-sheet', '--json'], { cwd: ctx.root, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
    try {
      const s = String(pr.stdout || '');
      const i = s.indexOf('{"ok"');
      const pj = JSON.parse(i >= 0 ? s.slice(i) : s.trim());
      sheetSync = pj && pj.summary ? pj.summary : null;
    } catch (e) { sheetSync = { error: 'profiles sync parse failed' }; }
  }
  const vSummary = vjson && vjson.summary ? vjson.summary : { error: vjson && vjson.error ? vjson.error.message : `validate exit ${vr.status}` };
  const ok = !!(vjson && vjson.ok);
  return {
    ok,
    code: ok ? CODES.OK : (vjson && vjson.code ? vjson.code : CODES.UNKNOWN_ERROR),
    exit: ok ? EXIT.OK : (vjson && vjson.exit ? vjson.exit : EXIT.CONFIG),
    summary: {
      mode: 'pipeline', action: 'run', precheckRunId: runId,
      precheck: preEnvelope ? preEnvelope.summary : null,
      validFromPrecheck: ready.length,
      enrich: vSummary,
      enrichQueue: { queued: ready.length, enriched, failed },
      sheetSync,
    },
    data: {
      precheckRunId: runId, enrichAccounts: path.basename(enrichAccounts),
      validFromPrecheck: ready.length, enrichQueue: { queued: ready.length, enriched, failed },
      enrichSummary: vSummary, sheetSync,
    },
    next: [
      `node agent/bin/cli.js pipeline status --run ${runId} --json`,
      'node agent/bin/cli.js health --json',
    ],
  };
}

async function cmdRun(ctx) {
  const f = ctx.args.flags;
  return runExecution(ctx, {
    limit: f.all ? Number.MAX_SAFE_INTEGER : (f.limit || ctx.cfg.limits.default),
    all: !!f.all,
    id: f.id,
    accountId: f.accountId,
    dryRun: !!f.dryRun,
  });
}

// A one-shot post/batch must not enrich or write while the worker owns the DB or
// the operator has paused the agent. Checked BEFORE seedOneShot.
async function guardOneShot(ctx) {
  const daemon = await controlRequest(ctx.cfg, '/health');
  if (daemon && daemon.ok) {
    throw new AppError(CODES.LOCKED, 'daemon is running; stop it before a one-shot run', {
      hint: 'Stop the daemon/service first; status/health remain available.',
    });
  }
  const paused = readPause(ctx.cfg);
  return paused.active ? paused : null;
}

async function cmdPost(ctx) {
  const f = ctx.args.flags;
  if (!f.alias) throw new AppError(CODES.USAGE_ERROR, 'post requires --alias');
  if (!f.dryRun && !f.text) throw new AppError(CODES.USAGE_ERROR, 'post requires --text (>= 20 chars, or --text auto)');
  if (f.text != null && !isAutoText(f.text)) {
    const chk = require('../core/policy').checkText(f.text);
    if (!chk.ok) throw new AppError(CODES.NO_TEXT, chk.reason);
  }
  if (!f.dryRun) {
    const paused = await guardOneShot(ctx);
    if (paused) {
      return {
        ok: true, code: CODES.OK, exit: EXIT.OK,
        summary: { paused: paused.kind, reason: paused.reason, processed: 0 },
        data: { paused },
        next: ['node agent/bin/cli.js resume --json', 'node agent/bin/cli.js status --json'],
      };
    }
  }
  const seeded = await seedOneShot(ctx, { ...f, limit: 1 });
  if (f.dryRun) {
    return {
      ok: seeded.plan.items > 0,
      code: CODES.OK, exit: EXIT.OK,
      summary: { mode: 'dry-run', planned: seeded.plan.items, alias: f.alias, enrichFailed: seeded.failedEnrich.length },
      data: { ...seeded.plan, enrich: seeded.enrich },
      next: ['node agent/bin/cli.js post --alias ' + f.alias + ' --rating ' + (f.rating || 5) + (isAutoText(f.text) ? ' --text auto' : ' --text "<review>"') + ' --json'],
    };
  }
  const sample = (seeded.plan.sample || [])[0];
  let itemId = sample && sample.id;
  if (!itemId) {
    // Only reuse a genuinely outstanding job for this exact alias. Never fall
    // back to a DONE row of another account and report a fake success.
    const row = ctx.bridge.db.prepare(
      "SELECT id FROM items WHERE target=? AND state IN ('PENDING','DEAD') ORDER BY updated_at DESC LIMIT 1",
    ).get(String(f.alias));
    itemId = row && row.id;
  }
  if (!itemId) {
    throw new AppError(CODES.CONFIG_ERROR, 'post could not create or find a job for this alias', {
      hint: seeded.failedEnrich.length
        ? `enrich failed for ${seeded.failedEnrich[0].alias}; fix the observer proxy/pool first`
        : 'check account geo pin, target biz enrichment and cooldown windows',
    });
  }
  const existing = ctx.bridge.get(itemId);
  if (existing && existing.state === 'DONE') {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { alias: f.alias, state: 'DONE', verdict: existing.result && existing.result.verdict || 'done', submitted: 0 },
      data: ctx.bridge.detail(itemId, { events: 5 }),
      next: ['node agent/bin/cli.js status --json'],
    };
  }
  if (existing && existing.state === 'DEAD') {
    throw new AppError(CODES.USAGE_ERROR, `item ${itemId} is DEAD (${existing.error_code || 'blocked'})`, {
      hint: `Inspect it, then unlock deliberately: node agent/bin/cli.js retry-dead --id ${itemId} --json`,
    });
  }
  const res = await runExecution(ctx, { limit: 1, id: itemId });
  const summary = /** @type {any} */ (res.summary);
  summary.alias = f.alias;
  summary.itemId = itemId;
  summary.gen = seeded.plan.gen;
  return res;
}

async function cmdBatch(ctx) {
  const f = ctx.args.flags;
  // Generating content in the posting loop makes a batch hostage to a single
  // 10-50s LLM call (or one provider outage). Anything above 3 jobs must come
  // from a pre-generated targets file so a human can review it first.
  if (!f.dryRun && /^auto$/i.test(String(f.text == null ? '' : f.text).trim())) {
    const limit = f.all ? Number.MAX_SAFE_INTEGER : Number(f.limit || ctx.cfg.limits.default);
    if (limit > 3) {
      throw new AppError(CODES.USAGE_ERROR, `batch --text auto is capped at --limit 3 (got ${limit})`, {
        hint: 'Pre-generate the text, then run the batch from the file: node agent/bin/cli.js gen --alias <A> --count N --out targets.txt --json && node agent/bin/cli.js batch --targets targets.txt --accounts <file> --json',
      });
    }
  }
  if (!f.dryRun) {
    const paused = await guardOneShot(ctx);
    if (paused) {
      return {
        ok: true, code: CODES.OK, exit: EXIT.OK,
        summary: { paused: paused.kind, reason: paused.reason, processed: 0 },
        data: { paused },
        next: ['node agent/bin/cli.js resume --json', 'node agent/bin/cli.js status --json'],
      };
    }
  }
  const seeded = await seedOneShot(ctx, { ...f, all: !!f.all });
  if (f.dryRun) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        mode: 'dry-run', planned: seeded.plan.items, limitHit: seeded.plan.limitHit ? 'yes' : 'no',
        enrichFailed: seeded.failedEnrich.length,
        generated: seeded.auto.auto ? (seeded.auto.deferred ? 'deferred' : seeded.auto.generated.length) : 0,
      },
      data: { ...seeded.plan, enrich: seeded.enrich },
      next: ['node agent/bin/cli.js batch --accounts <file> --targets <file> --limit 3 --json'],
    };
  }
  const res = await runExecution(ctx, {
    limit: f.all ? Number.MAX_SAFE_INTEGER : (f.limit || ctx.cfg.limits.default),
    all: !!f.all,
    accountId: f.accountId,
  });
  const summary = /** @type {any} */ (res.summary);
  summary.seeded = seeded.plan.items;
  summary.enrichFailed = seeded.failedEnrich.length;
  summary.gen = seeded.plan.gen;
  return res;
}

function cmdImportDone(ctx) {
  const f = ctx.args.flags;
  const stageDir = f.fromStage ? path.resolve(ctx.root, f.fromStage) : path.join(ctx.root, 'stage', 'data');
  const plan = planImport({
    bridge: ctx.bridge,
    stageDir,
    limit: f.limit || ctx.cfg.limits.default,
    all: !!f.all,
    dryRun: !!f.dryRun,
  });
  const st = statusData(ctx);
  return {
    ok: true,
    code: CODES.OK,
    exit: EXIT.OK,
    summary: {
      mode: plan.dryRun ? 'dry-run' : 'applied',
      scanned: plan.scanned,
      added: plan.added,
      upgraded: plan.upgraded,
      wouldAdd: plan.wouldAdd,
      wouldUpgrade: plan.wouldUpgrade,
      skippedExisting: plan.skippedExisting,
      skippedIdem: plan.skippedIdem,
      skippedInvalid: plan.skippedInvalid,
      limitHit: plan.limitHit ? 'yes' : 'no',
    },
    data: plan,
    next: plan.skippedExisting || plan.added
      ? ['node agent/bin/cli.js status --json', 'node agent/bin/cli.js run --limit 3 --dry-run --json']
      : ['node agent/bin/cli.js status --json'],
  };
}

// Exit 4 covers several resource failures. Keep the dominant original code
// instead of flattening every one of them into PROXY_EXHAUSTED.
const RESOURCE_CODE_ORDER = [
  'PINNED_PROXY_DEAD',
  'PROXY_EXHAUSTED',
  'PROXY_DEAD',
  'SESSION_EXPIRED',
  'AUTH_INVALID',
  'NEEDS_EMAIL',
];

function selectResourceCode(errors = {}) {
  for (const code of RESOURCE_CODE_ORDER) {
    if (Number(errors[code]) > 0) return code;
  }
  return 'PROXY_EXHAUSTED';
}

function cmdRetryDead(ctx) {
  const f = ctx.args.flags;
  const state = f.state || 'DEAD';
  if (state === 'DONE' && !f.all) {
    throw new AppError(CODES.USAGE_ERROR, 'resetting DONE can duplicate a live review; pass --all explicitly', {
      hint: 'Prefer --state DEAD or --state PENDING',
    });
  }
  const limit = f.all ? 100000 : (f.limit || ctx.cfg.limits.default);
  let rows;
  if (f.id) {
    const item = ctx.bridge.get(f.id);
    if (!item) throw new AppError(CODES.CONFIG_ERROR, `item not found: ${f.id}`);
    rows = [item];
  } else {
    const where = ['state=?'];
    const args = [state];
    if (f.accountId) { where.push('account=?'); args.push(f.accountId); }
    if (f.code) { where.push('error_code=?'); args.push(f.code); }
    rows = ctx.bridge.db.prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY updated_at ASC LIMIT ?`)
      .all(...args, limit)
      .map(r => ctx.bridge.get(r.id));
  }
  if (f.dryRun) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { mode: 'dry-run', state, wouldReset: rows.length, limit },
      data: { ids: rows.map(r => r.id), limitHit: rows.length >= limit },
      next: [`node agent/bin/cli.js retry-dead --state ${state} --limit ${Math.min(rows.length || 1, limit)} --json`],
    };
  }
  let reset = 0;
  const failed = [];
  const opts = { forceUnmutate: !!f.forceUnmutate, unlockEmail: !!f.unlockEmail };
  for (const r of rows) {
    try { ctx.bridge.reset(r.id, opts); reset++; }
    catch (e) { failed.push({ id: r.id, code: e.code || 'UNKNOWN_ERROR' }); }
  }
  const st = statusData(ctx);
  return {
    ok: failed.length === 0,
    code: failed.length ? CODES.UNKNOWN_ERROR : CODES.OK,
    exit: EXIT.OK,
    summary: {
      state, reset, failed: failed.length, limit, limitHit: rows.length >= limit ? 'yes' : 'no',
      mutatedKept: opts.forceUnmutate ? 'no' : 'yes',
      emailUnlocked: opts.unlockEmail ? 'yes' : 'no',
    },
    data: { ids: rows.map(r => r.id), failed },
    next: suggestNext({ status: st }),
  };
}

function pruneSnapshots(dir, keep, olderThanMs = 0) {
  let removed = 0;
  try {
    const files = fs.readdirSync(dir)
      .filter(f => /^drift-.*\.(json|html)$/.test(f))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    const cutoff = olderThanMs > 0 ? now() - olderThanMs : 0;
    for (let i = 0; i < files.length; i++) {
      const item = files[i];
      const tooOld = cutoff > 0 && item.t < cutoff;
      const tooMany = i >= keep;
      if (!tooOld && !tooMany) continue;
      try { fs.unlinkSync(path.join(dir, item.f)); removed++; } catch (e) {}
    }
  } catch (e) {}
  return removed;
}

function pruneCache(dir, hours) {
  let removed = 0;
  try {
    const cutoff = now() - hours * 3600e3;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(p, { recursive: true, force: true });
          removed++;
        }
      } catch (e) { /* skip */ }
    }
  } catch (e) {}
  return removed;
}

function cmdBackup(ctx) {
  const f = ctx.args.flags;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Canonical name. Older builds wrote `.v1-backup-*`; retention still reads
  // both shapes so an existing backup directory keeps working.
  const out = f.out ? path.resolve(ctx.root, f.out) : `${ctx.cfg.bridge.file}.backup-${stamp}.db`;
  const r = ctx.bridge.backupDatabase(out);
  if (!r.ok) {
    throw new AppError(CODES.CONFIG_ERROR, `backup failed: ${r.error}`, {
      hint: 'Check free disk space and write permissions for the target directory.',
    });
  }
  const check = ctx.bridge.integrity();
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { backup: 'ok', file: r.file, bytes: (() => { try { return fs.statSync(r.file).size; } catch (e) { return null; } })() },
    data: { file: r.file, method: 'VACUUM INTO', source: ctx.cfg.bridge.file, integrity: check.ok },
    next: ['node agent/bin/cli.js status --json'],
  };
}

function cmdClean(ctx) {
  const f = ctx.args.flags;
  const auto = !!f.auto;
  const dryRun = !!f.dryRun;
  const paused = readPause(ctx.cfg);
  const before = ctx.bridge.dbBytes();
  const plan = {
    recovered: 0,
    eventFiles: 0,
    snapshotFiles: 0,
    snapshots: 0,
    cache: 0,
    profiles: 0,
    chromeKilled: 0,
    archivedDone: 0,
    archivedQuarantine: 0,
    staleLock: false,
    vacuum: false,
    vacuumState: 'not_due',
    checkpoint: false,
    backup: null,
    optimized: false,
    integrity: null,
    skippedActiveWorker: false,
  };
  // A live worker owns the profile/cache tree and the RUNNING rows. Recovery at
  // this moment would turn its in-flight item back into PENDING and orphan-kill
  // would terminate the Chrome it is driving.
  const curLock = readLock(ctx.cfg.lockFile);
  const workerLive = !!(curLock && !isStale(curLock));
  if (!dryRun && !workerLive) plan.recovered = ctx.bridge.recoverRunning();
  else if (!dryRun && workerLive) plan.skippedActiveWorker = true;
  const lock = curLock;
  if (!dryRun && !workerLive && lock && isStale(lock) && ctx.lock && !ctx.lock.held) {
    try { fs.unlinkSync(ctx.cfg.lockFile); plan.staleLock = true; } catch (e) {}
  }
  // JSONL retention is a file-level policy (log.retainDays, applied by
  // hygiene.pruneRuntimeFiles). There is no per-SQLite event/run table to prune.
  const keep = f.keepSnapshots == null ? ctx.cfg.snapshot.keep : f.keepSnapshots;
  if (dryRun) {
    // A dry-run is also the daemon's shutdown flush: checkpoint WAL only.
    plan.checkpoint = ctx.bridge.checkpoint();
  }
  if (!dryRun) {
    // File-level retention: events-*.jsonl + old drift snapshots by log.retainDays.
    try {
      const files = require('../ops/hygiene').pruneRuntimeFiles(ctx.cfg, { log: ctx.log });
      plan.eventFiles = files.logs.length;
      plan.snapshotFiles = files.snapshots.length;
    } catch (e) { /* retention is best effort */ }
    plan.snapshots = pruneSnapshots(
      ctx.cfg.snapshot.dir,
      auto ? Math.min(keep, 20) : keep,
      auto ? ctx.cfg.retention.snapshotsDays * 86400e3 : 0,
    );
    if (!workerLive) plan.cache = pruneCache(path.join(ctx.cfg.cacheDir, 'farm'), ctx.cfg.retention.chromeCacheHours);
    if (auto && !workerLive) {
      // Reap only Chrome processes whose --user-data-dir is ours (agent tmp),
      // then drop stale profiles. Personal Chrome never matches.
      const killed = killOrphanChromes({
        ownRoots: [ctx.cfg.tmpDir],
        profileRoots: [ctx.cfg.profiles.dir],
        legacyRoots: [],
        log: ctx.log,
      });
      plan.chromeKilled = killed.length;
      // Dead/banned accounts keep their cookies for a month, then the profile
      // directory is removed. valid/new/needs_email/quarantined are never touched.
      try {
        const retainDays = Math.max(1, Number(ctx.cfg.clean && ctx.cfg.clean.deadProfileRetainDays || 30));
        const cutoff = now() - retainDays * 86400e3;
        const dead = ctx.bridge.db.prepare("SELECT email, profile_dir, updated_at FROM accounts WHERE state IN ('dead','banned','closed','removed')").all();
        for (const a of dead) {
          if (Number(a.updated_at || 0) > cutoff) continue;
          const dir = a.profile_dir || path.join(ctx.cfg.profiles.dir, require('../core/util').sha1(a.email));
          try { fs.rmSync(dir, { recursive: true, force: true }); plan.deadProfiles = (plan.deadProfiles || 0) + 1; } catch (e) { /* best effort */ }
        }
      } catch (e) { /* cleanup must not fail the whole command */ }
      const profiles = pruneProfiles({
        ownRoot: ctx.cfg.tmpDir,
        maxAgeHours: ctx.cfg.retention.chromeProfileHours,
        log: ctx.log,
      });
      plan.profiles = profiles.length;
      const archiveDir = path.join(ctx.cfg.dataDir, 'archive');
      const month = new Date().toISOString().slice(0, 7);
      const done = ctx.bridge.archiveItems({
        state: 'DONE',
        olderThan: now() - ctx.cfg.retention.archiveDoneDays * 86400e3,
        file: path.join(archiveDir, `items-${month}.csv`),
      });
      const quarantined = ctx.bridge.archiveItems({
        state: 'DEAD',
        olderThan: now() - ctx.cfg.retention.archiveQuarantineDays * 86400e3,
        file: path.join(archiveDir, `items-${month}.csv`),
      });
      plan.archivedDone = done.archived;
      plan.archivedQuarantine = quarantined.archived;

      plan.optimized = ctx.bridge.optimize();
      plan.integrity = ctx.bridge.integrity();

      const backupDir = path.join(ctx.cfg.dataDir, 'backups');
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const backupFile = path.join(backupDir, `agent-${day}.db`);
      if (!fs.existsSync(backupFile)) {
        const b = ctx.bridge.backup(backupFile);
        plan.backup = { ok: b.ok, file: b.file, error: b.error || null };
      } else {
        plan.backup = { ok: true, file: backupFile, skipped: true };
      }
      try {
        const keepN = Math.max(1, Number(ctx.cfg.retention.backupKeep || 7));
        const backups = fs.readdirSync(backupDir).filter(x => /^agent-\d{8}\.db$/.test(x)).sort();
        for (const old of backups.slice(0, Math.max(0, backups.length - keepN))) {
          try { fs.unlinkSync(path.join(backupDir, old)); } catch (e) {}
        }
      } catch (e) { /* backup dir may not exist yet */ }
    }
    plan.checkpoint = ctx.bridge.checkpoint();
    const lastVacuum = Number(ctx.bridge.kvGet('last_vacuum') || 0);
    const vacuumDue = now() - lastVacuum > ctx.cfg.retention.vacuumDays * 86400e3;
    // VACUUM rewrites the whole DB and takes an exclusive lock; never do it
    // while workers may be active. Periodic clean --auto only checkpoints.
    if (f.vacuum || (paused.active && vacuumDue)) {
      plan.vacuum = ctx.bridge.vacuum();
      plan.vacuumState = plan.vacuum ? 'yes' : 'failed';
      if (plan.vacuum) ctx.bridge.kvSet('last_vacuum', String(now()));
    } else {
      plan.vacuumState = paused.active ? 'not_due' : 'skipped_active';
    }
    ctx.bridge.kvSet('last_clean', String(now()));
  }
  const after = ctx.bridge.dbBytes();
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: {
      mode: dryRun ? 'dry-run' : (auto ? 'auto' : 'applied'),
      recoveredRunning: plan.recovered,
      eventFiles: plan.eventFiles || 0,
      snapshots: plan.snapshots,
      cache: plan.cache,
      profiles: plan.profiles,
      deadProfiles: plan.deadProfiles || 0,
      chromeKilled: plan.chromeKilled,
      archived: plan.archivedDone + plan.archivedQuarantine,
      backup: plan.backup && plan.backup.ok ? 'ok' : (plan.backup ? 'fail' : 'none'),
      integrity: plan.integrity ? (plan.integrity.ok ? 'ok' : 'FAIL') : 'n/a',
      optimized: plan.optimized ? 'yes' : 'no',
      dbBefore: formatBytes(before),
      dbAfter: formatBytes(after),
      vacuum: plan.vacuum ? 'yes' : plan.vacuumState,
      skippedActiveWorker: plan.skippedActiveWorker ? 'yes' : 'no',
    },
    data: { ...plan, before, after },
    next: ['node agent/bin/cli.js status --json'],
  };
}

async function cmdProxies(ctx) {
  const f = ctx.args.flags;
  const action = f.action || 'status';
  const key = f.apiKey || readKey(ctx.cfg);
  const file = f.out ? path.resolve(ctx.root, f.out) : (ctx.cfg.proxiesFile || path.join(ctx.root, 'proxies.txt'));

  if (action === 'status') {
    const poolObj = ProxyPool.fromFile(file);
    const pool = poolObj.summary();
    let balance = null;
    let balanceError = null;
    if (key) {
      try { balance = await socksAccount({ apiKey: key, baseUrl: ctx.cfg.socksnode.baseUrl }); }
      catch (e) { balanceError = { code: e.code || CODES.NETWORK_TIMEOUT, message: e.message.slice(0, 200) }; }
    }
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: {
        action: 'status',
        configured: key ? 'yes' : 'no',
        keyHint: keyHint(key) || 'none',
        alive: pool.alive,
        total: pool.total,
        states: Object.keys(pool.byState || {}).sort().join(',') || 'none',
        remainingGb: balance ? balance.remainingGb : 'n/a',
      },
      data: { file, proxies: pool, sessions: poolObj.stats(), balance, balanceError },
      next: key
        ? ['node agent/bin/cli.js proxies --action ensure --json']
        : ['# set SOCKSNODE_API_KEY or agent/data/socksnode.json, then retry'],
    };
  }

  const result = await ensureProxies({
    cfg: ctx.cfg,
    apiKey: key,
    file,
    min: f.min == null ? 3 : f.min,
    count: f.count || 3,
    protocol: f.protocol || 'http',
    country: f.country || 'us',
    state: f.state,
    city: f.city,
    asn: f.asn,
    session: f.session || 'rotating',
    minutes: f.minutes,
    pool: f.pool,
    gateway: f.gateway,
    os: f.os,
    label: f.label || 'agent-auto',
    force: action === 'fetch' || !!f.force,
    dryRun: !!f.dryRun,
    cooldownSec: ctx.cfg.socksnode.cooldownSec,
  });
  const pool = ProxyPool.fromFile(file).summary();
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: {
      action,
      mode: f.dryRun ? 'dry-run' : 'applied',
      added: result.added || 0,
      skipped: result.skipped ? result.reason : 'no',
      aliveBefore: result.aliveBefore,
      aliveAfter: result.aliveAfter == null ? pool.alive : result.aliveAfter,
      remainingGb: result.balance ? result.balance.remainingGb : 'n/a',
      keyHint: result.keyHint || keyHint(key) || 'none',
    },
    data: { file, ...result },
    next: result.added > 0
      ? ['node agent/bin/cli.js doctor --probe --json', 'node agent/bin/cli.js status --json']
      : ['node agent/bin/cli.js proxies --action status --json'],
  };
}

async function cmdDoctor(ctx) {
  const checks = [];
  const add = (name, ok, value, hint = '', fatal = false) => checks.push({ name, ok: !!ok, value: String(value), hint, fatal });
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number((process.versions.node.split('.')[1] || '0'));
  add('node', major > 22 || (major === 22 && minor >= 5), process.version, 'Install Node 22.5+ (24 LTS recommended)', true);
  let sqlite = false;
  try { sqlite = !!require('node:sqlite').DatabaseSync; } catch (e) {}
  add('sqlite', sqlite, sqlite ? 'node:sqlite ready' : 'missing', 'Upgrade Node', true);
  add('config', ctx.cfg.errors.length === 0, ctx.cfg.errors.join('; ') || 'OK', 'Fix agent/config.json', true);
  try {
    const probeFile = path.join(ctx.cfg.dataDir, `.write-${process.pid}`);
    fs.writeFileSync(probeFile, '1');
    fs.unlinkSync(probeFile);
    add('data_dir', true, ctx.cfg.dataDir, '', true);
  } catch (e) {
    add('data_dir', false, `${ctx.cfg.dataDir} (${e.message})`, 'Choose a writable --data directory', true);
  }
  try {
    const st = fs.statfsSync(ctx.cfg.dataDir);
    const gb = (st.bavail * st.bsize) / 1e9;
    add('disk', gb > 1, `${gb.toFixed(2)} GB free`, 'Free at least 1 GB', false);
  // Chrome DPAPI binds cookies to the user SID; running as Administrator keeps
  // profiles in a shared, privileged context. Non-fatal: warn, do not block.
  if (process.platform === 'win32') {
    const user = String(process.env.USERNAME || '');
    const admin = /^administrator$/i.test(user) || !!(process.env.USERPROFILE && /\\Administrator$/i.test(process.env.USERPROFILE));
    add('windows_user', true, admin ? `elevated (${user || 'Administrator'})` : (user || 'user'), 'Run under a dedicated non-admin Windows account so DPAPI/Chrome profiles stay per-user', false);
  }
  } catch (e) { /* statfs unsupported */ }
  const integrity = ctx.bridge.integrity();
  add('bridge', integrity.ok, integrity.ok ? 'quick_check ok' : JSON.stringify(integrity.result || integrity.error), 'Restore bridge.db from backup', true);
  const px = ctx.proxies.summary();
  add('proxies', px.total > 0, `${px.alive}/${px.total} alive`, 'Add proxies to proxies.txt', false);
  // Official Fusion key status. Non-fatal: without it the observer falls back to
  // public GQL (city/hours are less complete). The key itself is never printed.
  const fusion = (() => {
    const envName = (ctx.cfg.observer && ctx.cfg.observer.fusionApiKeyEnv) || 'YELP_FUSION_API_KEY';
    if (process.env[envName] && String(process.env[envName]).trim()) return 'configured (env)';
    try {
      const file = path.join(ctx.cfg.dataDir, 'fusion.json');
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && j.apiKey && String(j.apiKey).trim()) return 'configured (file)';
    } catch (e) { /* missing file is normal */ }
    return 'not_configured (GQL fallback)';
  })();
  add('fusion', true, fusion, 'Optional: agent/data/fusion.json {"apiKey":"..."} or YELP_FUSION_API_KEY', false);
  // GPMLogin driver: never fatal here; --probe performs the live MCP handshake.
  try {
    const gpm = require('../browser/gpmlogin');
    const driver = (ctx.cfg.posting && ctx.cfg.posting.driver) || 'gpmlogin';
    const tokenPresent = !!gpm.tokenOf(ctx.cfg);
    if (driver !== 'gpmlogin') {
      add('gpmlogin', true, `driver=${driver} (not used)`, '', false);
    } else if (!tokenPresent) {
      add('gpmlogin', false, 'token not configured', 'Set GPMLOGIN_TOKEN or agent/data/gpmlogin.json {"token":"..."}', false);
    } else if (ctx.args.flags.probe && !ctx.cfg.offline) {
      try {
        const gs = await gpm.status(ctx.cfg, { timeoutMs: 4000 });
        add('gpmlogin', true, `reachable (${gs.server && gs.server.version || '?'}; ${gs.profilesTotal} profiles; ${gs.mapped} mapped)`, '', false);
      } catch (e) {
        add('gpmlogin', false, `unreachable: ${gpm.redact((e && e.message) || e)}`, 'Start GPMLogin and check gpmlogin.url', false);
      }
    } else {
      add('gpmlogin', true, 'token configured (run doctor --probe for live MCP check)', '', false);
    }
  } catch (e) {
    add('gpmlogin', false, String((e && e.message) || e).slice(0, 160), 'Check agent/src/browser/gpmlogin.js', false);
  }
  // Google Sheet export: non-fatal, but a revoked service-account key must be
  // visible here instead of surfacing as a mysterious 400 during a job.
  try {
    const { loadSheetConfig } = require('../ops/sheetSync');
    const sheet = loadSheetConfig(ctx.cfg);
    if (!sheet.spreadsheetId) {
      add('sheet', true, 'not_configured', 'Optional: agent/data/sheet.json {"spreadsheetId":"...","credentialsFile":"..."}', false);
    } else {
      let creds = null;
      let credErr = null;
      try { creds = JSON.parse(fs.readFileSync(sheet.credentialsFile || '', 'utf8')); } catch (e) { credErr = e; }
      const hasEmail = !!(creds && creds.client_email);
      const hasKey = !!(creds && typeof creds.private_key === 'string' && /BEGIN [A-Z ]*PRIVATE KEY/.test(creds.private_key));
      if (!creds || !hasEmail || !hasKey) {
        add('sheet', false, `credentials unreadable: ${sheet.credentialsFile || '(unset)'}`,
          'Point sheet.configFile at a service-account JSON with client_email + private_key, then run doctor --probe --json', false);
      } else if (ctx.args.flags.probe && !ctx.cfg.offline) {
        const { getAccessToken } = require('../ops/sheetSync');
        try {
          await getAccessToken(sheet);
          add('sheet', true, `oauth ok (${creds.client_email})`, '', false);
        } catch (e) {
          add('sheet', false, String((e && e.message) || e).slice(0, 180),
            (e && e.hint) || 'Download a new service-account key and run doctor --probe --json', false);
        }
      } else {
        add('sheet', true, `configured (${creds.client_email})`,
          'Run doctor --probe --json to verify the key still gets an OAuth token', false);
      }
    }
  } catch (e) {
    add('sheet', false, String((e && e.message) || e).slice(0, 160), 'Check agent/data/sheet.json', false);
  }
  const acc = ctx.bridge.accountCounts();
  add('accounts', acc.total > 0, `${acc.total} total / ${acc.valid} usable / ${acc.withSession} with session`, 'Run: seed --accounts inbox.txt', false);
  add('targets', ctx.bridge.targetCount() > 0, `${ctx.bridge.targetCount()} targets`, 'Run: seed --targets maps.txt', false);
  const legacy = readLegacy(ctx.cfg.legacy.dir);
  add('legacy', legacy.accounts.length > 0 || legacy.queue.length > 0, `${legacy.source}: ${legacy.accounts.length} accounts / ${legacy.queue.length} targets`, 'Optional: pass --accounts/--targets', false);
  let probeResults = null;
  if (ctx.args.flags.probe) {
    if (ctx.cfg.offline) {
      probeResults = [{ proxy: 'offline', ok: true, status: 200 }];
    } else {
      const adapter = createYelpAdapter({ cfg: ctx.cfg, log: ctx.log });
      try {
        probeResults = [];
        for (const p of ctx.proxies.all().slice(0, 3)) {
          const url = require('../net/proxyUrl').proxyToUrl(p);
          const r = await adapter.probe(url);
          probeResults.push({ proxy: `${p.host}:${p.port}`, ...r });
          ctx.proxies.report(p, r.ok, r.status ? String(r.status) : (r.code || ''));
        }
      } finally {
        adapter.close();
      }
      const anyOk = probeResults.some(r => r.ok);
      add('probe', anyOk, probeResults.map(r => `${r.proxy}:${r.status}`).join(' '), 'Replace failing proxies', false);
    }
  }
  const fatalOk = checks.filter(c => c.fatal).every(c => c.ok);
  return {
    ok: fatalOk,
    code: fatalOk ? CODES.OK : CODES.CONFIG_ERROR,
    exit: fatalOk ? EXIT.OK : EXIT.CONFIG,
    summary: {
      ok: checks.filter(c => c.ok).length,
      fail: checks.filter(c => !c.ok).length,
      fatal: checks.filter(c => c.fatal && !c.ok).length,
      proxies: `${px.alive}/${px.total}`,
      accounts: acc.valid,
      offline: ctx.cfg.offline ? 'yes' : 'no',
    },
    data: { checks, probes: probeResults },
    next: fatalOk
      ? ['node agent/bin/cli.js status --json']
      : ['# fix the failed fatal checks above', 'node agent/bin/cli.js doctor --json'],
  };
}

function cmdSnapshot(ctx) {
  const meta = ctx.forensics.latest();
  if (!meta) {
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { snapshot: 'none' },
      data: { present: false },
      next: ['node agent/bin/cli.js status --json'],
    };
  }
  const head = ctx.forensics.head(ctx.args.flags.lines || 40, 8000);
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { present: 1, stage: meta.stage || '?', missing: (meta.missing || []).length, bytes: meta.bytes },
    data: { meta, text: head ? head.text : null },
    next: ['# patch agent/src/adapters/yelp.js', 'node --test agent/test/agent.test.js'],
  };
}

async function cmdPause(ctx) {
  const reason = String(ctx.args.flags.reason || 'operator pause').slice(0, 200);
  // kv is the authority the worker reads before every claim; the file remains
  // for human inspection and older tooling.
  ctx.bridge.setPaused(true, reason);
  atomicWrite(ctx.cfg.pauseFile, JSON.stringify({ at: new Date().toISOString(), reason, by: `pid:${process.pid}` }) + '\n');
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { paused: 'yes', reason, daemon: 'kv' },
    data: { file: ctx.cfg.pauseFile, kv: true, reason },
    next: ['node agent/bin/cli.js status --json', 'node agent/bin/cli.js resume --json'],
  };
}

async function cmdResume(ctx) {
  let cleared = 0;
  ctx.bridge.setPaused(false);
  const files = [
    ctx.cfg.pauseFile,
    ctx.cfg.pausedHumanFile,
    ctx.cfg.agentLoopFile,
    path.join(ctx.cfg.dataDir, 'hook-state.json'),
  ];
  for (const file of files) {
    try { fs.unlinkSync(file); cleared++; } catch (e) { /* not present */ }
  }
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { paused: 'no', cleared, daemon: 'kv' },
    data: { cleared, kv: false },
    next: ['node agent/bin/cli.js status --json'],
  };
}

function cmdHelp() {
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { help: 1 },
    data: { usage: usageText() },
    next: ['node agent/bin/cli.js status --json'],
  };
}

function cmdVersion(ctx) {
  let version = '0.0.0';
  try { version = require(path.join(ctx.root, 'package.json')).version || version; } catch (e) {}
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: { version, node: process.version },
    data: { version, node: process.version, pid: process.pid },
    next: ['node agent/bin/cli.js status --json'],
  };
}

// Registry consumed by the command context.
// WorkerLock scope: only commands that open Chrome / mutate Yelp / take an
// exclusive DB action hold the worker lock. Short writes go through WAL with
// busyTimeout so they can run while the 24/7 daemon is up.
const REGISTRY = {
  status: { run: cmdStatus, lock: false, readOnly: true },
  health: { run: cmdHealth, lock: false, readOnly: true },
  inspect: { run: cmdInspect, lock: false, readOnly: true },
  gpmlogin: { run: cmdGpmlogin, lock: false },
  seed: { run: cmdSeed, lock: false },
  gen: { run: cmdGen, lock: false, readOnly: true },
  identity: { run: cmdIdentity, lock: false },
  observe: { run: cmdObserve, lock: false },
  'import-done': { run: cmdImportDone, lock: false },
  proxies: {
    run: cmdProxies,
    lock: true,
    lockWhen: p => (p.flags.action || 'status') !== 'status' && !p.flags.dryRun,
  },
  // validate stops the daemon (which owns the lock), then takes its own lock;
  // the context must not acquire it before cmdValidate runs.
  validate: { run: cmdValidate, lock: false },
  precheck: { run: cmdPrecheck, lock: false },
  pipeline: { run: cmdPipeline, lock: false },
  'enrich-fast': { run: cmdEnrichFast, lock: false },
  run: { run: cmdRun, lock: false },
  profiles: { run: cmdProfiles, lock: false },
  post: { run: cmdPost, lock: false },
  batch: { run: cmdBatch, lock: false },
  'retry-dead': { run: cmdRetryDead, lock: false },
  // clean only needs the lock when it may VACUUM (exclusive rewrite).
  clean: { run: cmdClean, lock: true, lockWhen: p => !!p.flags.vacuum },
  backup: { run: cmdBackup, lock: false },
  pause: { run: cmdPause, lock: false },
  resume: { run: cmdResume, lock: false },
  doctor: { run: cmdDoctor, lock: false },
  snapshot: { run: cmdSnapshot, lock: false, readOnly: true },
  help: { run: cmdHelp, lock: false, readOnly: true },
  version: { run: cmdVersion, lock: false, readOnly: true },
};

function needsLock(parsed) {
  const entry = REGISTRY[parsed.cmd];
  if (!entry || !entry.lock) return false;
  if (entry.lockWhen) return !!entry.lockWhen(parsed);
  if (entry.lockUnlessDryRun && parsed.flags.dryRun) return false;
  return true;
}

async function cmdEnrichFast(ctx) {
  return runFastEnrich(ctx, { flags: ctx.args.flags });
}

async function cmdGpmlogin(ctx) {
  const f = ctx.args.flags;
  const action = String(f.action || 'status');
  const gpm = require('../browser/gpmlogin');
  if (action === 'stop-all') {
    const res = await gpm.stopOrphans(ctx.cfg, ctx.log);
    return {
      ok: true, code: CODES.OK, exit: EXIT.OK,
      summary: { action, stopped: res.stopped.length, skipped: res.skipped },
      data: res,
      next: ['node agent/bin/cli.js gpmlogin --action status --json'],
    };
  }
  const s = await gpm.status(ctx.cfg, { timeoutMs: action === 'probe' ? 8000 : 5000 });
  return {
    ok: true, code: CODES.OK, exit: EXIT.OK,
    summary: {
      action, reachable: 'yes', server: s.server && s.server.version || null,
      chromiumTop: s.chromium && s.chromium[0] || null, profiles: s.profilesTotal,
      mapped: s.mapped, running: s.running, driver: (ctx.cfg.posting && ctx.cfg.posting.driver) || null,
    },
    data: s,
    next: ['node agent/bin/cli.js status --json', 'node agent/bin/cli.js doctor --probe --json'],
  };
}

module.exports = {
  REGISTRY, needsLock, statusData, flatStatus,
  cmdStatus, cmdHealth, cmdInspect, cmdSeed, cmdImportDone, cmdRun, cmdPost, cmdBatch, cmdRetryDead, cmdClean, cmdBackup, cmdDoctor, cmdSnapshot, cmdProxies, cmdPause, cmdResume, cmdHelp, cmdVersion, cmdValidate, cmdPrecheck, cmdPipeline, cmdEnrichFast, cmdGpmlogin,
  cmdIdentity, cmdObserve, cmdProfiles, cmdGen, genContext,
  planAndMaybeGenerate, generateForPairs, firstSix, recentPairTexts,
  selectResourceCode,
};
