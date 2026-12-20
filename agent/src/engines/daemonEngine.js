'use strict';
// Long-lived daemon wrapper around Runner. The daemon and the one-shot CLI
// share ONE execution loop (Runner): pool of posting.concurrency engines,
// GPM login orphan cleanup, engagement tick, startup recovery, claim/backoff.
// This class only owns the serve loop, pause/resume state and the snapshot
// fields consumed by /health and housekeeping.

const { jitter, now } = require('../core/util');
const { Runner } = require('./runner');

class DaemonEngine {
  constructor(opts = {}) {
    this.cfg = opts.cfg;
    this.bridge = opts.bridge;
    this.proxies = opts.proxies;
    this.forensics = opts.forensics;
    this.log = opts.log || { debug() {}, info() {}, warn() {}, error() {} };
    this.offline = !!opts.offline;
    this.signal = opts.signal || null;
    this.adapterFactory = opts.adapterFactory;
    this.paused = false;
    this.stopped = false;
    this.startedAt = now();
    this.counters = { done: 0, already: 0, dead: 0, retry: 0, mutated: 0, errors: {} };
    this.ticks = 0;
    this.idleMs = Math.max(50, Number(opts.idleMs || ((this.cfg.timeouts && this.cfg.timeouts.idlePollMs) || 250) * 4));
    this.runLimit = Math.max(1, Number(opts.runLimit || this.cfg.limits.default || 10));
    this.guard = opts.guard;
    this._wakeResolve = null;
    this._onAbort = null;
    this.slots = { execute: 1 };
    this.maxSlots = { execute: 1 };
    this.runner = this._makeRunner();
  }

  _makeRunner() {
    return new Runner({
      cfg: this.cfg,
      bridge: this.bridge,
      adapterFactory: this.adapterFactory,
      proxies: this.proxies,
      forensics: this.forensics,
      log: this.log,
      cleanup: null,
      signal: this.signal,
      offline: this.offline,
      pauseCheck: () => this.paused || this.stopped,
    });
  }

  setConfig(cfg) {
    this.cfg = cfg;
    if (this.runner) this.runner.cfg = cfg;
  }

  // Kept for API compatibility with older housekeeping/snapshot callers; the
  // real worker count is cfg.posting.concurrency (Runner pool).
  setSlots(kind, n) {
    this.slots[kind] = Math.max(0, Math.min(16, Number(n)));
  }

  _concurrency() {
    if (this.offline) return 1;
    return Math.max(1, Math.min(16, Math.floor(Number((this.cfg.posting && this.cfg.posting.concurrency) || 1))));
  }

  _mergeCounters(outcome) {
    if (!outcome) return;
    const c = this.counters;
    c.done += Number(outcome.done || 0);
    c.already += Number(outcome.already || 0);
    c.dead += Number(outcome.dead || 0);
    c.retry += Number(outcome.retry || 0);
    c.mutated += Number(outcome.mutated || 0);
    for (const [code, n] of Object.entries(outcome.errors || {})) {
      c.errors[code] = (c.errors[code] || 0) + Number(n || 0);
    }
  }

  pause() {
    this.paused = true;
    this.log.info('engine_paused', {});
  }

  resume() {
    this.paused = false;
    this.log.info('engine_resumed', {});
  }

  stop(reason = 'signal') {
    if (this.stopped) return;
    this.stopped = true;
    try { this.runner.abort(); } catch (e) { /* ignore */ }
    if (this._wakeResolve) { try { this._wakeResolve(); } catch (e) { /* ignore */ } }
    this.log.info('engine_stop', { reason });
  }

  _cycle(limit = this.runLimit) {
    return this.runner.run({
      cmd: 'daemon',
      limit,
      lock: false,
      guard: this.guard,
      budgetMs: Math.max(1000, Number((this.cfg.timeouts && this.cfg.timeouts.commandMs) || 120000)),
    });
  }

  // One item for tests/inspection; the daemon loop uses _cycle(runLimit).
  async step() {
    if (this.stopped || this.paused) return null;
    if (this.signal && this.signal.aborted) return null;
    if (this.bridge.isPaused()) return null;
    const outcome = await this._cycle(1);
    this._mergeCounters(outcome);
    if (!outcome || !outcome.processed) return null;
    this.ticks += Number(outcome.processed || 0);
    return { kind: 'execute', outcome };
  }

  _sleep(ms) {
    return new Promise(resolve => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (this._onAbort && this.signal && typeof this.signal.removeEventListener === 'function') {
          try { this.signal.removeEventListener('abort', this._onAbort); } catch (e) { /* ignore */ }
        }
        this._onAbort = null;
        if (this._wakeResolve === finish) this._wakeResolve = null;
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      if (timer.unref) timer.unref();
      this._wakeResolve = finish;
      this._onAbort = finish;
      if (this.signal && typeof this.signal.addEventListener === 'function') {
        try { this.signal.addEventListener('abort', finish, { once: true }); } catch (e) { /* ignore */ }
      }
    });
  }

  async run() {
    try {
      while (!this.stopped && !(this.signal && this.signal.aborted)) {
        if (this.paused || this.bridge.isPaused()) {
          await this._sleep(jitter(Math.max(200, Math.min(this.idleMs, 2000)), 0.3));
          continue;
        }
        let outcome = null;
        try {
          outcome = await this._cycle();
          this._mergeCounters(outcome);
          if (outcome) this.ticks += Number(outcome.processed || 0);
        } catch (e) {
          this.log.error('daemon_cycle_error', { err: String((e && e.message) || e).slice(0, 240) });
          await this._sleep(jitter(this.idleMs, 0.3));
          continue;
        }
        if (this.stopped || (this.signal && this.signal.aborted)) break;
        if (outcome && outcome.stopped === 'signal') break;
        // Idle / deferred / paused / transient stop: back off before the next
        // cycle (so stopOrphans + engagement are not hammered on every poll).
        // A full limit (`budget`) or clean drain loops immediately.
        if (!outcome || outcome.processed === 0 || outcome.stopped === 'paused'
            || outcome.stopped === 'timeout' || outcome.stopped === 'infra_failures') {
          await this._sleep(jitter(this.idleMs, 0.3));
        }
      }
    } finally {
      try { this.runner._removeSignals(); } catch (e) { /* ignore */ }
    }
    return this.snapshot();
  }

  snapshot() {
    const concurrency = this._concurrency();
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round((now() - this.startedAt) / 1000),
      paused: this.paused || this.bridge.isPaused(),
      concurrency,
      slots: { execute: concurrency },
      maxSlots: { execute: concurrency },
      counters: this.counters,
      queueCounts: this.bridge.queueCounts(),
    };
  }
}

module.exports = { DaemonEngine };
