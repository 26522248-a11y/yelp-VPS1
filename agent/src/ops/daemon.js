'use strict';
// Long-lived daemon: one SQLite connection, one worker loop, two housekeeping
// timers. Restart supervision belongs to the OS service manager (NSSM/systemd),
// not to a second Node process.
//
// Loops:
//   1. worker      — sequential claim (predict -> journey -> submit), concurrency 1
//   2. housekeeping— every 60s: disk guard, log compaction, lock refresh,
//                    telemetry row (no separate telemetry loop)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { load, loadOps, ensureDirs, ROOT } = require('../core/config');
const { Bridge } = require('../state/bridge');
const { Forensics } = require('../core/forensics');
const { ProxyPool } = require('../state/proxies');
const { RunLock, readLock } = require('../core/lock');
const { DaemonEngine } = require('../engines/daemonEngine');
const { createYelpAdapter } = require('../adapters/yelp');
const { MockAdapter, faultsFromEnv } = require('../adapters/mock');
const { startControl } = require('./control');
const { compressLogs } = require('./maintenance');
const { now, sleep, atomicWrite } = require('../core/util');
const { send: notify } = require('./notify');

const HOUSEKEEPING_MS = 60000;

class AgentDaemon {
  constructor(opts = {}) {
    this.cfg = opts.cfg || load();
    this.ops = opts.ops || loadOps();
    this.log = opts.log || null;
    this.stopping = false;
    this.lock = null;
    this.bridge = null;
    this.forensics = null;
    this.proxies = null;
    this.engine = null;
    this.control = null;
    this.controller = new AbortController();
    this.timers = [];
    this.startedAt = now();
    this.lastTelemetry = null;
    this.lastMaintenanceDay = null;
    this.diskPaused = false;
    this.observerBusy = false;
    this.observerDisabled = false;
  }

  _adapterFactory(kind) {
    if (this.cfg.offline) return new MockAdapter({ cfg: this.cfg, log: this.log, faults: faultsFromEnv() });
    return createYelpAdapter({ cfg: this.cfg, log: this.log });
  }

  _ensureAbsolute() {
    process.chdir(ROOT);
    process.env.TMP = this.cfg.tmpDir;
    process.env.TEMP = this.cfg.tmpDir;
    process.env.TMPDIR = this.cfg.tmpDir;
  }

  _snapshot() {
    const stats = this.bridge ? this.bridge.stats() : null;
    return {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      stopping: this.stopping,
      control: this.control ? { host: '127.0.0.1', port: this.control.port } : null,
      engine: this.engine ? this.engine.snapshot() : null,
      stats,
      proxies: this.proxies ? this.proxies.summary() : null,
      telemetry: this.lastTelemetry,
      config: { dataDir: this.cfg.dataDir, proxiesFile: this.cfg.proxiesFile, transport: this.cfg.adapters.actionTransport },
    };
  }

  _diskFreeGb() {
    try {
      const s = fs.statfsSync(this.cfg.dataDir);
      return (Number(s.bavail) * Number(s.bsize)) / 1e9;
    } catch (e) { return null; }
  }

  _telemetryOnce() {
    if (this.stopping) return;
    const mem = process.memoryUsage();
    const db = this.bridge ? this.bridge.dbSizes() : { db: 0, wal: 0, bytes: 0 };
    this.lastTelemetry = {
      at: new Date().toISOString(),
      pid: process.pid,
      state: this.engine && this.engine.paused ? 'paused' : 'running',
      rss_mb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      heap_used_mb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      event_loop_lag_ms: null,
      db_bytes: db.db,
      wal_bytes: db.wal,
      disk_free_gb: (() => { const g = this._diskFreeGb(); return g == null ? null : Math.round(g * 100) / 100; })(),
      counters: this.engine ? this.engine.counters : null,
    };
    try {
      this.bridge.db.prepare("INSERT INTO kv(k,v) VALUES('daemon:telemetry',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(JSON.stringify(this.lastTelemetry));
    } catch (e) { /* ignore */ }
    if (this.log) this.log.info('telemetry', this.lastTelemetry);
  }

  _diskGuardOnce() {
    if (this.stopping) return true;
    const free = this._diskFreeGb();
    const min = Math.max(0.5, Number(this.cfg.daemon.minFreeGb || 2));
    if (free != null && free < min) {
      if (!this.diskPaused) {
        this.diskPaused = true;
        if (this.bridge) this.bridge.setPaused(true, `disk free ${free.toFixed(2)}GB < ${min}GB`);
        else if (this.engine) this.engine.pause();
        atomicWrite(this.cfg.pausedHumanFile, JSON.stringify({
          at: new Date().toISOString(),
          reason: `disk free ${free.toFixed(2)}GB < ${min}GB`,
          code: 'ENOSPC_GUARD',
        }) + '\n');
        this.log.warn('disk_guard_pause', { freeGb: free, minFreeGb: min });
        this._alert('disk_low', { code: 'ENOSPC_GUARD', summary: { freeGb: free, minFreeGb: min } });
      }
      return false;
    }
    if (this.diskPaused && free != null && free > min + 0.5) {
      this.diskPaused = false;
    this.observerBusy = false;
    this.observerDisabled = false;
      if (this.bridge) this.bridge.setPaused(false);
      else if (this.engine) this.engine.resume();
      try { fs.unlinkSync(this.cfg.pausedHumanFile); } catch (e) { /* already gone */ }
      this.log.info('disk_guard_resume', { freeGb: free });
    }
    return true;
  }

  _lockGuardOnce() {
    if (this.stopping || !this.lock) return true;
    try {
      const cur = readLock(this.cfg.lockFile);
      const sameInstance = !!(cur && (cur.instanceToken
        ? cur.instanceToken === this.lock.instanceToken
        : cur.owner === this.lock.owner));
      if (!sameInstance) {
        this.lock = new RunLock(this.cfg.lockFile, {
          cmd: 'daemon', owner: this.lock.owner, ttlMs: 5 * 60 * 1000, force: false,
        }).acquire();
        this.log.warn('daemon_lock_reacquired', { owner: this.lock.owner });
      } else {
        this.lock.refresh();
      }
      return true;
    } catch (e) {
      this.log.error('daemon_lock_lost', { error: String(e.message || e).slice(0, 200) });
      if (this.engine) this.engine.pause();
      return false;
    }
  }

  _housekeepingOnce() {
    if (this.stopping) return;
    if (!this._lockGuardOnce()) return;
    const ok = this._diskGuardOnce();
    if (!ok) return;
    try { this._telemetryOnce(); } catch (e) { /* ignore */ }
    const day = new Date().toISOString().slice(0, 10);
    const hour = new Date().getHours();
    if (this.lastMaintenanceDay !== day && hour >= Number(this.ops.runner.maintenanceHour || 3)) {
      this.lastMaintenanceDay = day;
      try {
        const logs = compressLogs({
          dir: this.cfg.log.dir,
          keepDays: 14,
          maxBytes: Number(this.cfg.log.maxTotalBytes || 200 * 1024 * 1024),
        });
        this.log.info('housekeeping_logs', logs);
      } catch (e) {
        this.log.warn('housekeeping_failed', { error: String(e.message || e).slice(0, 200) });
      }
    }
  }

  _startTimers() {
    const house = setInterval(() => { this._housekeepingOnce(); }, HOUSEKEEPING_MS);
    if (house.unref) house.unref();
    this.timers.push(house);
    this._housekeepingOnce();
    // Cohort checks must not depend on a human running observe --verify.
    const obsEvery = Math.max(60000, Number((this.cfg.observer && this.cfg.observer.checkIntervalSec) || 900) * 1000);
    const obs = setInterval(() => { this._observerOnce().catch(() => {}); }, obsEvery);
    if (obs.unref) obs.unref();
    this.timers.push(obs);
    const first = setTimeout(() => this._observerOnce().catch(() => {}), 30000);
    if (first.unref) first.unref();
  }

  // One observer pass: mutex + pause/stopping guards. A missing/disabled pool
  // disables the timer with one warning instead of crashing the daemon.
  async _observerOnce() {
    if (this.stopping || this.observerBusy || this.observerDisabled) return;
    if (this.bridge && this.bridge.isPaused()) return;
    if (this.engine && this.engine.paused) return;
    this.observerBusy = true;
    try {
      const { Observer } = require('../engines/observer');
      const obs = new Observer({ cfg: this.cfg, bridge: this.bridge, log: this.log });
      try {
        const r = await obs.runDueChecks(50);
        if (this.log) this.log.info('observer_tick', r);
      } finally {
        try { await obs.close(); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      // Any observer configuration problem is permanent for this process: a
      // missing pool, a pool path equal to the posting pool, or a shared gateway
      // without allowSharedGateway. Warn once and stop the timer; never crash
      // the daemon and never retry the same contradiction every 15 minutes.
      const isConfig = e && e.code === 'CONFIG_ERROR';
      if (isConfig || /proxyPoolPath|pool not found|proxy pool|shares gateway|must differ/i.test(msg)) {
        this.observerDisabled = true;
        if (this.log) this.log.warn('observer_disabled', { reason: msg.slice(0, 160) });
      } else if (this.log) {
        this.log.warn('observer_tick_failed', { error: msg.slice(0, 160) });
      }
    } finally {
      this.observerBusy = false;
    }
  }

  _alert(event, payload) {
    try {
      return notify(this.cfg, event, payload).catch(() => {});
    } catch (e) { return Promise.resolve(); }
  }

  _reloadConfig() {
    try {
      const next = load({ configPath: this.ops.configPath });
      if (next.errors && next.errors.length) throw new Error(next.errors.join('; '));
      this.cfg = next;
      if (this.engine && typeof this.engine.setConfig === 'function') this.engine.setConfig(next);
      else if (this.engine) this.engine.cfg = next;
      if (this.log) this.log.info('config_reloaded', { config: next.configPath });
      return true;
    } catch (e) {
      if (this.log) this.log.warn('config_reload_failed', { error: String(e.message || e).slice(0, 200) });
      return false;
    }
  }

  async start() {
    ensureDirs(this.cfg);
    this._ensureAbsolute();
    this.log = this.log || require('../core/log').createLogger(this.cfg, { cmd: 'daemon' });
    this.lock = new RunLock(this.cfg.lockFile, {
      // Heartbeat TTL (refreshed every <=60s), not a day-long lease: a recycled
      // Windows PID cannot keep a stale lock alive for hours.
      cmd: 'daemon', owner: `pid:${process.pid}`, ttlMs: 5 * 60 * 1000, force: false,
    }).acquire();
    this.bridge = new Bridge(this.cfg.bridge.file, {
      busyTimeoutMs: this.cfg.timeouts.dbBusyMs,
    });
    this.forensics = new Forensics({
      dir: this.cfg.snapshot.dir, maxBytes: this.cfg.snapshot.maxBytes,
      maxNodes: this.cfg.snapshot.maxNodes, keep: this.cfg.snapshot.keep, log: this.log,
    });
    this.proxies = ProxyPool.fromFile(this.cfg.proxiesFile);
    const runnerOps = (this.ops && this.ops.runner) || {};
    this.engine = new DaemonEngine({
      cfg: this.cfg, bridge: this.bridge, proxies: this.proxies, forensics: this.forensics,
      log: this.log, offline: this.cfg.offline, signal: this.controller.signal,
      idleMs: runnerOps.idleMs, runLimit: runnerOps.runLimit,
      adapterFactory: () => this._adapterFactory(),
    });
    cleanStalePidFile(this.cfg, { log: this.log });
    atomicWrite(this.cfg.pidFile, JSON.stringify({ pid: process.pid, role: 'daemon', startedAt: new Date().toISOString() }, null, 1) + '\n');
    this._startTimers();
    this.controlToken = process.env.AGENT_DAEMON_TOKEN || crypto.randomBytes(16).toString('hex');
    try { atomicWrite(this.cfg.controlTokenFile, this.controlToken + '\n'); fs.chmodSync(this.cfg.controlTokenFile, 0o600); } catch (e) {}
    this.control = await startControl({
      cfg: this.cfg, engine: this.engine, bridge: this.bridge, log: this.log,
      port: this.cfg.daemon.port,
      token: this.controlToken,
      shutdown: () => this.stop('control-shutdown'),
    });
    this._alert('daemon_started', { code: 'OK', summary: { pid: process.pid, port: this.cfg.daemon.port, dataDir: this.cfg.dataDir } });
    const runPromise = this.engine.run();
    this.runPromise = runPromise;
    this.log.info('daemon_started', { pid: process.pid, port: this.control.port, dataDir: this.cfg.dataDir });
    return this;
  }

  async stop(reason = 'signal') {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info('daemon_stopping', { reason });
    try { this.controller.abort(); } catch (e) {}
    try { if (this.engine) this.engine.stop(reason); } catch (e) {}
    for (const t of this.timers) clearInterval(t);
    const grace = Math.max(1000, Number(this.ops.runner.shutdownGraceSec || 90) * 1000);
    try {
      await Promise.race([
        this.runPromise,
        sleep(grace),
      ]);
    } catch (e) { /* timeout */ }
    try { if (this.control) await this.control.close(); } catch (e) {}
    try { if (this.bridge) this.bridge.checkpoint(); } catch (e) {}
    try { if (this.forensics) this.forensics.close(); } catch (e) {}
    try { if (this.bridge) this.bridge.close(); } catch (e) {}
    try { if (this.lock) this.lock.release(); } catch (e) {}
    try { fs.unlinkSync(this.cfg.pidFile); } catch (e) {}
    this.log.info('daemon_stopped', { reason });
  }
}

module.exports = { AgentDaemon, cleanStalePidFile, pidAlive };

// A crashed/killed daemon leaves runner.pid behind. Treat it as a lock only
// while its PID is actually alive; otherwise remove it so a fresh start is not
// blocked by a ghost.
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function cleanStalePidFile(cfg, opts = {}) {
  try {
    const file = cfg && cfg.pidFile;
    if (!file || !fs.existsSync(file)) return { removed: false, reason: 'absent' };
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { data = null; }
    const pid = Number(data && data.pid);
    if (pid && pidAlive(pid)) return { removed: false, reason: 'alive', pid };
    fs.unlinkSync(file);
    if (opts.log) opts.log.warn('stale_pid_file_removed', { file, pid: pid || null, reason: 'process_not_running' });
    return { removed: true, pid: pid || null };
  } catch (e) {
    return { removed: false, reason: 'error' };
  }
}
