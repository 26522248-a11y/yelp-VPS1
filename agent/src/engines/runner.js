'use strict';
// Runner: the only worker loop. It takes the single-writer lock, runs startup
// recovery, then claims one item at a time and hands it to ExecuteEngine.
//
// There is no stage loop, no watermark, no breaker and no lease sweeper. A job
// either commits DONE/DEAD/PENDING before the next claim, or the process dies
// and the next process turns RUNNING back into PENDING at startup.

const { RunLock } = require('../core/lock');
const { now, sleep, jitter } = require('../core/util');
const { buildPlan } = require('../ops/preview');
const hygiene = require('../ops/hygiene');
const { ExecuteEngine } = require('./execute');

const INFRA_CODES = new Set([
  'NETWORK_TIMEOUT', 'TIMEOUT', 'PROXY_DEAD', 'PROXY_EXHAUSTED', 'PINNED_PROXY_DEAD',
  'PINNED_PROXY_COOLDOWN', 'AUTH_INVALID', 'SESSION_EXPIRED', 'SCHEMA_DRIFT',
  'CHALLENGE_BLOCKED', 'PAGE_LOAD_INCOMPLETE', 'UNKNOWN_ERROR', 'RATE_LIMITED',
]);
const NON_INFRA_CODES = new Set([
  'NEEDS_EMAIL', 'LINK_ROTATE_RETRY', 'ACCOUNT_COOLDOWN', 'TARGET_COOLDOWN', 'NO_TEXT',
  'NO_ACCOUNT', 'ACCOUNT_COOLDOWN', 'TARGET_CONDITION_NOT_MET',
]);

class Runner {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.adapterFactory = opts.adapterFactory;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.cleanup = opts.cleanup || null;
    this.offline = !!opts.offline;
    this.signal = opts.signal || null;
    this.lock = null;
    this.engine = null;
    this.engines = [];
    this.stopping = false;
    this.timedOut = false;
    this.infraStreak = 0;
    this._signalHandler = null;
    this._abortHandler = null;
    this.guard = undefined;
    this.pauseCheck = typeof opts.pauseCheck === 'function' ? opts.pauseCheck : null;
    this.counters = this._blankCounters();
  }

  // Stop the current cycle and any in-flight jobs (daemon stop/abort).
  abort() {
    this.stopping = true;
    this._abortEngines();
  }

  _blankCounters() {
    return {
      done: 0, already: 0, dead: 0, retry: 0, mutated: 0,
      errors: {}, drift: [], proxyDead: 0, rateLimited: 0,
    };
  }

  _record(res) {
    const c = this.counters;
    if (res.code && res.code !== 'OK') c.errors[res.code] = (c.errors[res.code] || 0) + 1;
    if (res.drift) c.drift.push({ file: res.drift.file, missing: res.drift.missing, at: res.drift.at });
    if (res.mutated) c.mutated++;
    if (res.state === 'DONE') {
      c.done++;
      if (res.verdict === 'already') c.already++;
    } else if (res.state === 'DEAD') {
      c.dead++;
    } else {
      c.retry++;
    }
    if (res.code === 'PROXY_DEAD' || res.code === 'PINNED_PROXY_DEAD') c.proxyDead++;
    if (res.code === 'RATE_LIMITED') c.rateLimited++;
  }

  _infraFailure(res) {
    if (!res || res.state === 'DONE' || res.state === 'ERROR') return false;
    if (NON_INFRA_CODES.has(String(res.code || ''))) return false;
    return INFRA_CODES.has(String(res.code || ''));
  }

  _makeEngine() {
    const adapter = this.adapterFactory();
    const engine = new ExecuteEngine({
      cfg: this.cfg,
      bridge: this.bridge,
      adapter,
      proxies: this.proxies,
      forensics: this.forensics,
      log: this.log,
      offline: this.offline,
      signal: this.signal,
      guard: this.guard,
    });
    return { adapter, engine };
  }

  _abortEngines() {
    const list = this.engines && this.engines.length ? this.engines : (this.engine ? [this.engine] : []);
    for (const e of list) { try { e.abort(); } catch (x) { /* ignore */ } }
  }

  _installSignals() {
    if (this._signalHandler) return;
    this._signalHandler = () => {
      if (this.stopping) return;
      this.stopping = true;
      this.log.warn('runner_stop_signal', { inflight: !!(this.engines && this.engines.length) || !!this.engine });
      this._abortEngines();
    };
    process.once('SIGINT', this._signalHandler);
    process.once('SIGTERM', this._signalHandler);
    // Windows Ctrl+Break arrives as SIGBREAK, not SIGINT.
    try { process.once('SIGBREAK', this._signalHandler); } catch (e) { /* unsupported */ }
    if (this.signal && typeof this.signal.addEventListener === 'function') {
      this._abortHandler = () => { this._abortEngines(); };
      try { this.signal.addEventListener('abort', this._abortHandler); } catch (e) { /* not an AbortSignal */ }
    }
  }

  _removeSignals() {
    if (this._signalHandler) {
      try { process.removeListener('SIGINT', this._signalHandler); } catch (e) { /* ignore */ }
      try { process.removeListener('SIGTERM', this._signalHandler); } catch (e) { /* ignore */ }
      try { process.removeListener('SIGBREAK', this._signalHandler); } catch (e) { /* ignore */ }
      this._signalHandler = null;
    }
    if (this._abortHandler && this.signal && typeof this.signal.removeEventListener === 'function') {
      try { this.signal.removeEventListener('abort', this._abortHandler); } catch (e) { /* ignore */ }
    }
    this._abortHandler = null;
  }

  async run(opts = {}) {
    const startedAt = now();
    const limit = opts.all ? Number.MAX_SAFE_INTEGER : Math.max(1, Number(opts.limit || this.cfg.limits.default));
    const budgetMs = Math.max(1000, Number(opts.budgetMs || this.cfg.timeouts.commandMs));
    const endAt = now() + budgetMs;
    const filter = {};
    if (opts.accountId) filter.accountId = String(opts.accountId);
    if (opts.id) filter.id = String(opts.id);
    if (Array.isArray(opts.targets) && opts.targets.length) filter.targets = opts.targets.map(String);
    // The configured pacing is the default; --rate still overrides it and
    // --rate 0 disables the delay explicitly.
    // Delay between jobs: --rate (per-second) wins, then action.jobGapMs, then
    // the deprecated ratePerSec. `--rate 0` disables the gap explicitly.
    const gapMs = (() => {
      if (opts.rate !== undefined) return Number(opts.rate) > 0 ? Math.round(1000 / Number(opts.rate)) : 0;
      const a = this.cfg.action || {};
      if (a.jobGapMs != null) return Math.max(0, Number(a.jobGapMs) || 0);
      const r = Number(a.ratePerSec || 0);
      return r > 0 ? Math.round(1000 / r) : 0;
    })();
    this.stopping = false;
    this.timedOut = false;
    this.infraStreak = 0;
    this.guard = opts.guard;
    if (opts.pauseCheck !== undefined) this.pauseCheck = typeof opts.pauseCheck === 'function' ? opts.pauseCheck : null;
    this.counters = this._blankCounters();
    this._installSignals();

    try {
      if (opts.dryRun) {
        const plan = buildPlan({ cfg: this.cfg, bridge: this.bridge, limit, accountId: opts.accountId, id: opts.id });
        return {
          mode: 'execute', simulate: true, planOnly: true, plan, ms: 0, processed: 0,
          ...this.counters, stopped: 'plan_only', timedOut: false,
          limits: { limit: opts.all ? null : limit, all: !!opts.all },
          state: null,
        };
      }

      if (Array.isArray(opts.targets) && opts.targets.length === 0) {
        return {
          mode: 'execute', simulate: false, ms: now() - startedAt, processed: 0,
          ...this.counters, stopped: 'no_work', timedOut: false,
          limits: { limit: opts.all ? null : limit, all: !!opts.all },
          state: null,
        };
      }

      if (opts.lock !== false) {
        this.lock = new RunLock(this.cfg.lockFile, {
          cmd: opts.cmd || 'run',
          owner: `pid:${process.pid}`,
          ttlMs: 5 * 60 * 1000,
          force: !!opts.forceLock,
          allowConcurrent: !!opts.allowConcurrent,
        }).acquire();
      }
      this.bridge.recoverRunning();
      try {
        const pruned = hygiene.pruneRuntimeFiles(this.cfg, { log: this.log });
        if (pruned.logs.length || pruned.snapshots.length) this.log.info('retention_pruned', pruned);
      } catch (e) {
        this.log.warn('retention_prune_failed', { error: String(e.message || e).slice(0, 160) });
      }
      const posting = require('../browser/posting');
      if (!this.offline && posting.isManaged(this.cfg)) {
        // Stop only profiles this tool left running under a dead owner PID;
        // manually opened profiles (no ownerPid) and live workers are untouched.
        try {
          const driver = posting.moduleFor(this.cfg);
          const cleaned = await driver.stopOrphans(this.cfg, this.log);
          if (cleaned.stopped.length) this.log.info('gpm_orphans_cleaned', cleaned);
        } catch (e) {
          this.log.warn('gpm_orphans_cleanup_failed', { err: String((e && e.message) || e).slice(0, 160) });
        }
        // Light engagement (+1/+3/+5/+7 days) runs before the posting pool with
        // the same managed driver; a failure never blocks posting.
        try {
          const eng = require('../browser/gpmloginEngagement');
          const er = await eng.runDueEngagements({
            cfg: this.cfg, bridge: this.bridge, proxies: this.proxies, exitGeo: null, log: this.log, limit: 1,
          });
          if (er && (er.done.length || er.failed.length)) {
            this.log.info('engagement_tick', { done: er.done.length, failed: er.failed.length, skipped: er.skipped.length });
          }
        } catch (e) {
          this.log.warn('engagement_tick_failed', { err: String((e && e.message) || e).slice(0, 160) });
        }
      }

      // Worker pool: N engines/browsers in parallel when posting.concurrency > 1
      // on a real run. Offline/mock runs stay sequential for deterministic tests.
      const concurrency = this.offline ? 1 : Math.max(1, Math.min(16, Math.floor(Number(this.cfg.posting && this.cfg.posting.concurrency) || 1)));
      const pool = [];
      for (let i = 0; i < concurrency; i++) pool.push(this._makeEngine());
      this.engines = pool.map(x => x.engine);
      this.engine = this.engines[0] || null;
      let processed = 0;
      let stopped = 'no_work';
      let infraStop = false;
      let sawSignal = false;
      let sawPaused = false;
      let sawTimeout = false;
      const nextItem = () => {
        if (this.stopping || (this.signal && this.signal.aborted)) { sawSignal = true; return null; }
        if (now() >= endAt) { sawTimeout = true; return null; }
        if (this.bridge.isPaused() || (typeof this.pauseCheck === 'function' && this.pauseCheck())) { sawPaused = true; return null; }
        if (processed >= limit) return null;
        const item = this.bridge.claim(filter);
        if (!item) return null;
        processed++;
        return item;
      };
      const worker = async (engine) => {
        while (!infraStop) {
          const item = nextItem();
          if (!item) return;
          let res;
          try {
            res = await engine.runJob(item);
          } catch (e) {
            this.log.error('execute_crash', { id: item.id, err: String((e && e.message) || e).slice(0, 240) });
            res = { id: item.id, state: 'PENDING', code: e.code || 'UNKNOWN_ERROR', mutated: false };
            try { this.bridge.retry(item.id, { code: res.code, message: String(e.message || e), nextRunAt: now() + 2000 }); } catch (x) { /* ignore */ }
          }
          this._record(res);
          if (res.state === 'DONE') this.infraStreak = 0;
          else if (this._infraFailure(res)) this.infraStreak++;
          else this.infraStreak = 0;
          if (this.infraStreak >= 5) {
            infraStop = true;
            stopped = 'infra_failures';
            this.log.warn('runner_infra_stop', { streak: this.infraStreak, last: res.code });
            this._abortEngines();
            return;
          }
          if (gapMs) await sleep(jitter(gapMs, 0.1)).catch(() => {});
        }
      };
      try {
        await Promise.all(pool.map(x => worker(x.engine)));
      } finally {
        this.engines = [];
        this.engine = null;
        for (const x of pool) {
          try { x.engine.close(); } catch (e) { /* exitGeo best effort */ }
          try { x.adapter.close(); } catch (e) { /* ignore */ }
        }
      }
      if (infraStop) stopped = 'infra_failures';
      else if (sawSignal || this.stopping) stopped = 'signal';
      else if (sawPaused || this.bridge.isPaused()) stopped = 'paused';
      else if (sawTimeout) { stopped = 'timeout'; this.timedOut = true; }
      else if (processed >= limit) stopped = 'budget';
      else stopped = 'no_work';

      const ms = now() - startedAt;
      const state = (() => {
        try {
          const s = this.bridge.stats();
          return { total: s.total, ready: s.ready, byState: s.byState, progress: s.progress, driftOpen: s.driftOpen };
        } catch (e) { return null; }
      })();
      this.log.info('run_finished', {
        ms, processed, stopped, done: this.counters.done, dead: this.counters.dead,
        retry: this.counters.retry, errors: this.counters.errors,
      });
      return {
        mode: 'execute', simulate: false, ms, processed,
        ...this.counters,
        stopped, timedOut: this.timedOut,
        limits: { limit: opts.all ? null : limit, all: !!opts.all },
        state,
      };
    } finally {
      this._removeSignals();
      try { if (this.lock) this.lock.release(); } catch (e) { /* ignore */ }
      this.lock = null;
    }
  }
}

module.exports = { Runner, INFRA_CODES, NON_INFRA_CODES };
