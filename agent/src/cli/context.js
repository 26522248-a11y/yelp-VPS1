'use strict';
// Command context: parse -> config -> logger -> bridge -> lock -> command.
// Owns the hard timeout and guarantees the process exits with a semantic code.

const { parse: parseArgs, usageText } = require('./args');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { load: loadConfig, ensureDirs, ROOT } = require('../core/config');
const { createLogger } = require('../core/log');
const { Bridge } = require('../state/bridge');
const { Forensics } = require('../core/forensics');
const { ProxyPool } = require('../state/proxies');
const { RunLock, readLock } = require('../core/lock');
const { Cleanup } = require('../core/cleanup');
const { AppError, CODES, EXIT, classifyError, hintFor } = require('../core/errors');
const { now } = require('../core/util');
const { buildEnvelope, emit } = require('./output');
const { REGISTRY, needsLock } = require('./commands');

function exitForError(e) {
  const code = e && e.code ? e.code : classifyError(e).code;
  if ([CODES.CONFIG_ERROR, CODES.USAGE_ERROR, CODES.LOCKED].includes(code)) return EXIT.CONFIG;
  if (code === CODES.SCHEMA_DRIFT) return EXIT.DRIFT;
  if ([CODES.PROXY_EXHAUSTED, CODES.PROXY_DEAD, CODES.PINNED_PROXY_DEAD, CODES.SESSION_EXPIRED, CODES.AUTH_INVALID, CODES.NEEDS_EMAIL].includes(code)) return EXIT.RESOURCE;
  if ([CODES.RATE_LIMITED, CODES.TIMEOUT, CODES.NETWORK_TIMEOUT, CODES.CIRCUIT_OPEN, CODES.PINNED_PROXY_COOLDOWN, CODES.LINK_ROTATE_RETRY].includes(code)) return EXIT.TRANSIENT;
  return EXIT.CONFIG;
}

function errorEnvelope(cmd, e, startedAt) {
  const info = classifyError(e);
  const exit = exitForError(e);
  return buildEnvelope({
    ok: false,
    cmd,
    code: info.code,
    exit,
    ms: now() - startedAt,
    summary: { error: info.code },
    error: {
      code: info.code,
      message: info.message,
      hint: (e && e.meta && e.meta.hint) || hintFor(info.code),
      status: info.status || undefined,
    },
    next: [
      (e && e.meta && e.meta.hint) || hintFor(info.code),
      'node agent/bin/cli.js status --json',
    ],
  });
}

// Signals a CLI process must treat as a graceful stop. NSSM uses CTRL_BREAK
// (SIGBREAK) on Windows; registering it only there keeps POSIX untouched.
function signalNames(platform = process.platform) {
  return platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
}

function jsonHintOf(argv) {
  return argv.includes('--json') || process.env.AGENT_JSON === '1' || !process.stdout.isTTY;
}

function hardTimeoutFor(parsed, cfg) {
  if (parsed.flags.timeoutMs) {
    const v = Math.max(1000, Number(parsed.flags.timeoutMs));
    // A 60 s precheck timeout kills the worker after ~3-4 burned exits, before a clean
    // exit can be found. Keep a 20 min floor for precheck even if --timeout-ms is small.
    if (parsed.cmd === 'precheck') return Math.max(1200000, v);
    return v;
  }
  const cmd = parsed.cmd;
  if (cmd === 'validate') {
    const inScope = parsed.flags.limit ? Number(parsed.flags.limit) : (parsed.flags.accounts ? 500 : 1);
    const n = Math.max(1, Math.min(1000, inScope));
    const c = Math.max(1, Math.min(10, Number(parsed.flags.concurrency || 1)));
    const per = Number(cfg.timeouts.profileCheckMs || 45000) + Number(cfg.timeouts.loginMs || 180000) + 20000;
    const computed = Math.ceil(n / c) * per + 30000;
    return Math.min(Number(cfg.timeouts.maxCommandMs || 7200000), Math.max(Number(cfg.timeouts.commandMs || 120000), computed));
  }
  if (cmd === 'precheck') {
    const n = Math.max(1, Number(parsed.flags.limit || 10));
    const workers = Math.max(1, Number(parsed.flags.workers || 2));
    const chunk = Math.max(1, Number(parsed.flags.chunk || 250));
    const chunks = Math.ceil(n / chunk);
    const waves = Math.ceil(chunks / workers);
    const computed = waves * (150000 + Math.min(chunk, n) * 3500) + 120000;
    // GeoNode fresh sessions can be burned several times in a row before a clean
    // exit appears; each rejected session costs a Chrome launch + canary POST.
    // Give precheck at least 20 minutes so a run is not killed at 291 s mid-retry.
    return Math.min(Number(cfg.timeouts.maxCommandMs || 7200000), Math.max(Number(cfg.timeouts.commandMs || 120000), 1200000, computed));
  }
  if (cmd === 'pipeline') {
    return Math.min(Number(cfg.timeouts.maxCommandMs || 7200000), Math.max(Number(cfg.timeouts.commandMs || 120000), 3600000));
  }
  if (!['run', 'post', 'batch'].includes(cmd)) return cfg.timeouts.commandMs;
  const f = parsed.flags;
  const limit = f.all ? Math.min(100, Number(cfg.limits.reconMax || 100)) : Number(f.limit || cfg.limits.default);
  const login = Number(cfg.timeouts.loginMs || 180000) + 15000;
  const create = cfg.adapters.actionTransport === 'browser'
    ? Number(cfg.timeouts.browserCreateMs || 90000)
    : Number(cfg.timeouts.createMs || 20000);
  const per = login + create + Number(cfg.timeouts.precheckMs || 10000) * 2 + 10000;
  const computed = Number(cfg.timeouts.commandMs || 120000) + Math.max(1, limit) * per;
  return Math.min(Number(cfg.timeouts.maxCommandMs || 7200000), Math.max(Number(cfg.timeouts.commandMs || 120000), computed));
}

function spawnAlert(cfg, cmd, env) {
  if (!cfg || !env || !env.exit || env.exit === 0 || env.code === 'LOCKED') return;
  try {
    const child = spawn(process.execPath, [path.join(ROOT, 'agent', 'bin', 'alert.js')], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        AGENT_ALERT_SILENT: '1',
        AGENT_DATA_DIR: cfg.dataDir,
        AGENT_EVENT: 'cli_error',
        AGENT_EXIT: String(env.exit),
        AGENT_CODE: String(env.code || ''),
        AGENT_SUMMARY: JSON.stringify({ cmd, error: env.error && env.error.message, hint: env.error && env.error.hint }),
      },
    });
    child.unref();
  } catch (e) { /* alerting is best effort */ }
}

async function runCli(argv) {
  const startedAt = now();
  const cleanup = new Cleanup();
  let parsed = null;
  let cfg = null;
  let log = null;
  let bridge = null;
  let forensics = null;
  let lock = null;
  let jsonMode = jsonHintOf(argv);
  let finished = false;
  let readOnlyCmd = false;
  let hardTimer = null;
  let sigTimer = null;
  let alertAfterClose = null;
  const controller = new AbortController();

  const finalize = () => {
    finished = true;
    if (hardTimer) clearTimeout(hardTimer);
    if (sigTimer) clearTimeout(sigTimer);
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
    for (const sig of signalNames()) {
      try { process.removeListener(sig, onSignal); } catch (e) { /* not registered */ }
    }
  };

  const onFatal = (e) => {
    if (finished) return;
    finalize();
    try { if (lock) lock.release(); } catch (x) {}
    try { if (bridge) bridge.close(); } catch (x) {}
    const env = errorEnvelope(parsed ? parsed.cmd : 'unknown', e, startedAt);
    emit(env, jsonMode);
    spawnAlert(cfg, parsed ? parsed.cmd : 'unknown', env);
    cleanup.forceExit(env.exit || EXIT.CONFIG);
  };

  const onSignal = () => {
    if (finished) return;
    controller.abort();
    if (log) log.warn('signal', { cmd: parsed && parsed.cmd });
    if (sigTimer) return;
    sigTimer = setTimeout(() => {
      if (finished) return;
      finalize();
      try { if (lock) lock.release(); } catch (x) {}
      try { if (bridge) bridge.close(); } catch (x) {}
      const env = buildEnvelope({
        ok: false, cmd: parsed ? parsed.cmd : 'unknown', code: CODES.TIMEOUT, exit: EXIT.TRANSIENT,
        ms: now() - startedAt, summary: { stopped: 'signal' },
        error: { code: CODES.TIMEOUT, message: 'interrupted by signal', hint: 'Progress is persisted; run status --json.' },
        next: ['node agent/bin/cli.js status --json'],
      });
      emit(env, jsonMode);
      cleanup.forceExit(EXIT.TRANSIENT);
    }, 10000);
    if (sigTimer.unref) sigTimer.unref();
  };

  process.once('uncaughtException', onFatal);
  process.once('unhandledRejection', onFatal);
  for (const sig of signalNames()) {
    try { process.once(sig, onSignal); } catch (e) { /* signal unsupported */ }
  }

  try {
    try {
      parsed = parseArgs(argv);
      jsonMode = parsed.jsonHint || !!parsed.flags.json;
      readOnlyCmd = !!(REGISTRY[parsed.cmd] && REGISTRY[parsed.cmd].readOnly);
    } catch (e) {
      const env = errorEnvelope('unknown', e, startedAt);
      emit(env, jsonMode);
      finalize();
      return { env, exit: env.exit };
    }

    if (parsed.cmd === 'help' && !jsonMode) {
      process.stdout.write(usageText() + '\n');
      finalize();
      return { env: null, exit: EXIT.OK };
    }

    try {
      if (parsed.flags.ignoreActiveHours) process.env.AGENT_IGNORE_ACTIVE_HOURS = '1';
      cfg = loadConfig({
        configPath: parsed.flags.config,
        dataDir: parsed.flags.data,
        proxiesFile: parsed.flags.proxies,
        offline: !!parsed.flags.offline,
      });
      if (parsed.flags.logLevel) cfg.log.level = parsed.flags.logLevel;
      if (readOnlyCmd) {
        // Zero-write contract: no directories, no log files, no pid cleanup.
        log = { file: null, info() {}, warn() {}, error() {}, debug() {} };
      } else {
        ensureDirs(cfg);
        // Force every child (Chrome profile, temp files) under agent/data/tmp so
        // orphan reaping can target our own processes precisely.
        process.env.TMP = cfg.tmpDir;
        process.env.TEMP = cfg.tmpDir;
        process.env.TMPDIR = cfg.tmpDir;
        log = createLogger(cfg, { cmd: parsed.cmd, level: cfg.log.level, verbose: !!parsed.flags.verbose });
        // A dead PID left by a crashed daemon must not look like a live lock.
        try {
          const { cleanStalePidFile } = require('../ops/daemon');
          cleanStalePidFile(cfg, { log });
        } catch (e) { /* cleanup is best effort */ }
      }
    } catch (e) {
      const env = errorEnvelope(parsed.cmd, e, startedAt);
      emit(env, jsonMode);
      finalize();
      return { env, exit: env.exit };
    }

    if (cfg.errors.length && parsed.cmd !== 'doctor') {
      throw new AppError(CODES.CONFIG_ERROR, `config validation failed: ${cfg.errors.join('; ')}`, {
        hint: 'Fix agent/config.json or the flags you passed.',
      });
    }

    const hardMs = hardTimeoutFor(parsed, cfg);
    bridge = readOnlyCmd
      ? (() => {
        try {
          if (fs.existsSync(cfg.bridge.file) && fs.statSync(cfg.bridge.file).size > 0) {
            const ro = new Bridge(cfg.bridge.file, { readOnly: true, busyTimeoutMs: cfg.timeouts.dbBusyMs });
            ro.readOnly = true;
            return ro;
          }
        } catch (e) { /* unreadable v1 DB: report an empty read-only view */ }
        return new Bridge(':memory:', { readOnly: true });
      })()
      : new Bridge(cfg.bridge.file, {
        busyTimeoutMs: cfg.timeouts.dbBusyMs,
      });
    forensics = new Forensics({
      dir: cfg.snapshot.dir,
      maxBytes: cfg.snapshot.maxBytes,
      maxNodes: cfg.snapshot.maxNodes,
      keep: cfg.snapshot.keep,
      readOnly: readOnlyCmd,
      log,
    });
    const proxies = ProxyPool.fromFile(cfg.proxiesFile);

    if (needsLock(parsed)) {
      lock = new RunLock(cfg.lockFile, {
        cmd: parsed.cmd,
        owner: `pid:${process.pid}`,
        ttlMs: hardMs + 120000,
        force: !!parsed.flags.forceLock,
        allowConcurrent: !!parsed.flags.allowConcurrent,
      }).acquire();
    }

    const entry = REGISTRY[parsed.cmd];
    if (!entry) throw new AppError(CODES.USAGE_ERROR, `unknown command "${parsed.cmd}"`);

    const ctx = {
      root: ROOT,
      cfg,
      log,
      bridge,
      forensics,
      proxies,
      lock,
      cleanup,
      args: parsed,
      jsonMode,
      startedAt,
      hardTimeoutMs: hardMs,
      signal: controller.signal,
    };

    const hardPromise = new Promise(resolve => {
      hardTimer = setTimeout(() => {
        if (finished) return resolve(null);
        finished = true;
        controller.abort();
        if (log) log.error('hard_timeout', { cmd: parsed.cmd, hardMs });
        const st = (() => {
          try { return bridge ? bridge.stats() : null; } catch (e) { return null; }
        })();
        try { if (lock) lock.release(); } catch (e) {}
        try { if (bridge) bridge.close(); } catch (e) {}
        const env = buildEnvelope({
          ok: false,
          cmd: parsed.cmd,
          code: CODES.TIMEOUT,
          exit: EXIT.TRANSIENT,
          ms: now() - startedAt,
          summary: { stopped: 'timeout', state: st ? st.byState : 'unknown' },
          error: {
            code: CODES.TIMEOUT,
            message: `command exceeded hard timeout of ${hardMs}ms`,
            hint: 'Progress is persisted in SQLite. Rerun with a smaller --limit or a larger --timeout-ms.',
          },
          timedOut: true,
          next: ['node agent/bin/cli.js status --json', `node agent/bin/cli.js ${parsed.cmd} --limit 3 --json`],
        });
        emit(env, jsonMode);
        spawnAlert(cfg, parsed.cmd, env);
        cleanup.forceExit(EXIT.TRANSIENT);
        resolve(null);
      }, hardMs);
    });

    const result = await Promise.race([entry.run(ctx), hardPromise]);
    if (result === null || finished) return { env: null, exit: EXIT.TRANSIENT };

    const env = buildEnvelope({
      ok: result.ok,
      cmd: parsed.cmd,
      code: result.code,
      exit: result.exit,
      ms: now() - startedAt,
      summary: result.summary,
      data: result.data,
      next: result.next,
      log: log && log.file ? log.file : undefined,
    });
    emit(env, jsonMode);
    if (log) {
      log.info('command_finished', { cmd: parsed.cmd, code: env.code, exit: env.exit, ms: env.ms, summary: result.summary });
    }
    finalize();
    return { env, exit: env.exit };
  } catch (e) {
    const env = errorEnvelope(parsed ? parsed.cmd : 'unknown', e, startedAt);
    emit(env, jsonMode);
    finalize();
    // Spawn the alert only after the DB and log streams are closed, so the
    // detached child cannot inherit an open bridge.db / .log handle on Windows.
    alertAfterClose = { cfg, cmd: parsed ? parsed.cmd : 'unknown', env };
    return { env, exit: env.exit };
  } finally {
    try { if (lock) lock.release(); } catch (e) {}
    try { if (forensics) forensics.close(); } catch (e) {}
    try { if (bridge) bridge.close(); } catch (e) {}
    try { if (log && typeof log.close === 'function') log.close(); } catch (e) {}
    if (alertAfterClose) spawnAlert(alertAfterClose.cfg, alertAfterClose.cmd, alertAfterClose.env);
    cleanup.dispose();
  }
}

module.exports = { runCli, exitForError, errorEnvelope, jsonHintOf, readLock, signalNames };
