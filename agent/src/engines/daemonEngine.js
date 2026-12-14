'use strict';
// Long-lived worker. One process, one loop, concurrency = 1: claim a PENDING
// item, run it through ExecuteEngine, persist the terminal outcome, sleep.
// Pause is a kv row checked before every claim.

const { sleep, jitter, now } = require('../core/util');
const hygiene = require('../ops/hygiene');
const { ExecuteEngine } = require('./execute');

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
    this.slots = { execute: 1 };
    this.maxSlots = { execute: 1 };
    this.counters = { done: 0, already: 0, dead: 0, retry: 0, mutated: 0, errors: {} };
    this.engine = null;
    this.adapter = null;
    this.ticks = 0;
  }

  setSlots(kind, n) {
    this.slots[kind] = Math.max(0, Math.min(1, Number(n)));
  }

  _ensureEngine() {
    if (this.engine) return this.engine;
    this.adapter = this.adapterFactory();
    this.engine = new ExecuteEngine({
      cfg: this.cfg, bridge: this.bridge, adapter: this.adapter, proxies: this.proxies,
      forensics: this.forensics, log: this.log, offline: this.offline, signal: this.signal,
    });
    return this.engine;
  }

  _close() {
    try { if (this.engine) this.engine.abort(); } catch (e) { /* ignore */ }
    try { if (this.engine) this.engine.close(); } catch (e) { /* ignore */ }
    try { if (this.adapter) this.adapter.close(); } catch (e) { /* ignore */ }
    this.engine = null;
    this.adapter = null;
  }

  pause() {
    this.paused = true;
    this._close();
    this.log.info('engine_paused', {});
  }

  resume() { this.paused = false; this.log.info('engine_resumed', {}); }

  stop(reason = 'signal') {
    if (this.stopped) return;
    this.stopped = true;
    this._close();
    this.log.info('engine_stop', { reason });
  }

  _record(res) {
    if (!res) return;
    if (res.code && res.code !== 'OK') this.counters.errors[res.code] = (this.counters.errors[res.code] || 0) + 1;
    if (res.state === 'DONE') {
      this.counters.done++;
      if (res.verdict === 'already') this.counters.already++;
    } else if (res.state === 'DEAD') {
      this.counters.dead++;
    } else {
      this.counters.retry++;
    }
    if (res.mutated) this.counters.mutated++;
  }

  // One unit of work. Exposed so tests can drive it without a running loop.
  async step() {
    if (this.stopped || this.paused) return null;
    if (this.signal && this.signal.aborted) return null;
    if (this.bridge.isPaused()) return null;
    const item = this.bridge.claim({});
    if (!item) return null;
    let res;
    try {
      res = await this._ensureEngine().runJob(item);
    } catch (e) {
      this.log.error('daemon_engine_crash', { id: item.id, err: String(e.message || e).slice(0, 240) });
      try { this.bridge.retry(item.id, { code: e.code || 'UNKNOWN_ERROR', message: String(e.message || e), nextRunAt: now() + 2000 }); } catch (x) { /* ignore */ }
      res = { id: item.id, state: 'PENDING', code: e.code || 'UNKNOWN_ERROR', mutated: false };
    }
    this.ticks++;
    this._record(res);
    if (this.cfg.worker.recycleAfter > 0 && this.ticks % this.cfg.worker.recycleAfter === 0) this._close();
    return { kind: 'execute', res };
  }

  async run() {
    try {
      this.bridge.recoverRunning();
      try { hygiene.pruneRuntimeFiles(this.cfg, { log: this.log }); } catch (e) { /* best effort */ }
      while (!this.stopped && !(this.signal && this.signal.aborted)) {
        if (this.paused || this.bridge.isPaused()) {
          await sleep(jitter(Math.max(200, Number(this.cfg.timeouts.idlePollMs) * 4), 0.3), this.signal || undefined).catch(() => {});
          continue;
        }
        const did = await this.step();
        if (!did) await sleep(jitter(Math.max(200, Number(this.cfg.timeouts.idlePollMs)), 0.4), this.signal || undefined).catch(() => {});
      }
    } finally {
      this._close();
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round((now() - this.startedAt) / 1000),
      paused: this.paused || this.bridge.isPaused(),
      slots: { ...this.slots },
      maxSlots: { ...this.maxSlots },
      counters: this.counters,
      queueCounts: this.bridge.queueCounts(),
    };
  }
}

module.exports = { DaemonEngine };
