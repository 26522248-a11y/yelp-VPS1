'use strict';
// Core primitives: timeouts, concurrency, rate limiting, ids, bytes.
// Rule: nothing in this file is allowed to block forever. Every wait is bounded.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const now = () => Date.now();
// Monotonic-ish system uptime in ms. NTP changes wall clock but not uptime.
const monoNow = () => Math.round(os.uptime() * 1000);

function abortError(code = 'ABORTED', message = 'operation aborted') {
  const e = /** @type {any} */ (new Error(message));
  e.code = code;
  return e;
}

// setTimeout that respects an AbortSignal. Timers are ref'd on purpose:
// a CLI command awaiting a sleep must keep the process alive.
function sleep(ms, signal) {
  return new Promise((/** @type {(v?: any) => void} */ resolve, /** @type {(e?: any) => void} */ reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function jitter(ms, pct = 0.25) {
  const v = Math.max(0, Number(ms) || 0);
  const p = Math.max(0, Math.min(1, Number(pct)));
  return Math.round(v * (1 - p + Math.random() * p * 2));
}

// Hard timeout. The losing promise keeps its own lifecycle; callers must
// cancel their underlying socket/child themselves (see Cleanup).
function withTimeout(promise, ms, code = 'TIMEOUT') {
  let timer;
  const limit = Math.max(1, Number(ms) || 1);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = /** @type {any} */ (new Error(`hard timeout after ${limit}ms`));
      e.code = code;
      reject(e);
    }, limit);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A cancellable deadline object shared by engines and the orchestrator.
function deadline(ms) {
  const controller = new AbortController();
  const limit = Math.max(1, Number(ms) || 1);
  const at = now() + limit;
  const timer = setTimeout(() => controller.abort(), limit);
  return {
    signal: controller.signal,
    at,
    expired: () => controller.signal.aborted || now() >= at,
    remaining: () => Math.max(0, at - now()),
    abort: () => controller.abort(),
    cancel: () => clearTimeout(timer),
  };
}

class Semaphore {
  constructor(n) {
    this.n = Math.max(1, Number(n) || 1);
    this.active = 0;
    this.queue = [];
  }

  acquire() {
    if (this.active < this.n) {
      this.active++;
      return Promise.resolve(this._releaser());
    }
    return new Promise(resolve => {
      this.queue.push(() => {
        this.active++;
        resolve(this._releaser());
      });
    });
  }

  _releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    };
  }

  async use(fn) {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

// Token bucket, one token per operation. Action path uses a slow rate.
class RateLimiter {
  constructor(perSec, burst = 1) {
    this.rate = Math.max(0.001, Number(perSec) || 1);
    this.capacity = Math.max(1, Number(burst) || 1);
    this.tokens = this.capacity;
    this.last = now();
  }

  async take(signal) {
    for (;;) {
      const t = now();
      this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.rate);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) / this.rate) * 1000);
      await sleep(jitter(Math.max(20, waitMs), 0.15), signal);
    }
  }
}

class SlidingWindow {
  constructor(size = 20) {
    this.size = Math.max(2, Number(size) || 20);
    this.buf = [];
  }

  push(v) {
    this.buf.push(v);
    if (this.buf.length > this.size) this.buf.shift();
  }

  get length() {
    return this.buf.length;
  }

  rate(pred) {
    if (!this.buf.length) return 0;
    return this.buf.filter(pred).length / this.buf.length;
  }

  clear() {
    this.buf = [];
  }
}

function backoffMs(attempt, base = 800, max = 120000, pct = 0.3) {
  const n = Math.max(1, Number(attempt) || 1);
  const raw = Math.min(Number(max) || 120000, (Number(base) || 800) * Math.pow(2, n - 1));
  return jitter(raw, pct);
}

const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function truncate(s, max = 300) {
  const t = String(s == null ? '' : s);
  const limit = Math.max(0, Number(max) || 0);
  return t.length <= limit ? t : t.slice(0, Math.max(0, limit - 1)) + '…';
}

function formatBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function ownerId() {
  return `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function atomicWrite(file, data, fsMod) {
  const fs = fsMod || require('fs');
  const path = require('path');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data);
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      if (!['EBUSY', 'EPERM', 'EACCES', 'EEXIST'].includes(e.code)) break;
      const sab = new SharedArrayBuffer(4);
      try { Atomics.wait(new Int32Array(sab), 0, 0, 25 * (i + 1)); } catch (x) { /* ignore */ }
    }
  }
  try {
    fs.writeFileSync(file, data);
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  } catch (e) {
    throw lastErr || e;
  }
}

function parseJson(text, fallback = null) {
  try { return JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { return fallback; }
}

function parseBool(v, fallback = false) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

const RETRY_FS_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

// Windows NTFS keeps Chrome profile handles open briefly after the process
// exits. Retry a bounded number of times (5 attempts, 150-500ms backoff) before
// giving up so temp-dir cleanup and profile promotion do not race the close.
async function fsRetry(fn, opts = {}) {
  const attempts = Math.max(1, Number(opts.attempts) || 5);
  const minMs = Math.max(50, Number(opts.backoffMinMs) || 150);
  const maxMs = Math.max(minMs, Number(opts.backoffMaxMs) || 500);
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const code = e && e.code ? String(e.code) : '';
      if (!RETRY_FS_CODES.has(code) || i === attempts - 1) break;
      const delay = Math.min(maxMs, minMs + i * 100);
      await sleep(delay);
    }
  }
  throw lastErr;
}

async function safeRm(target, opts = {}) {
  if (!target) return false;
  await fsRetry(() => {
    let st = null;
    try { st = fs.lstatSync(target); } catch (e) { if (e && e.code === 'ENOENT') return; throw e; }
    if (!st) return;
    fs.rmSync(target, { recursive: true, force: true });
  }, opts);
  return !fs.existsSync(target);
}

async function safeRename(from, to, opts = {}) {
  if (!from || !to) throw new Error('safeRename requires from and to');
  await fsRetry(() => {
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); } catch (e) { /* parent exists */ }
    fs.renameSync(from, to);
  }, opts);
  return true;
}

module.exports = {
  now, monoNow, abortError, sleep, jitter, withTimeout, deadline, Semaphore, RateLimiter,
  SlidingWindow, backoffMs, sha1, sha256, clampInt, truncate, formatBytes,
  ownerId, pidAlive, atomicWrite, parseJson, parseBool,
  safeRm, safeRename, fsRetry,
};
