'use strict';
// Windows/Chrome hygiene. A Chrome child that survives its parent keeps the
// profile locked, and the next launch then fails with a cryptic profile error.
// Closing is therefore two-stage: graceful CDP close for up to 3s, then a real
// process-tree kill. Persistent profiles keep Cookies/Local Storage; only
// regenerable caches are removed.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { now, withTimeout, pidAlive, safeRm } = require('../core/util');
const { killTree } = require('./util');
const { CODES } = require('../core/errors');

const CACHE_DIRS = [
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  'GrShaderCache',
  'ShaderCache',
  'Crashpad',
];

const LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

function killProcessTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (!pidAlive(n)) return false;
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 15000,
      });
      if (r && r.status === 0) return true;
    } catch (e) { /* fall through to the portable kill */ }
  }
  return killTree(n, { graceMs: 0 });
}

// ---------- ProfilePolicy: one place that decides what a profile dir means ----------

const THROWAWAY_RE = /^(yfarm-|agent-chrome-)/;

// Only the throwaway farm profiles this agent creates may ever be deleted.
// A real account profile (profiles/<sha1>) never matches.
function isThrowawayProfile(dir) {
  if (!dir) return false;
  return THROWAWAY_RE.test(path.basename(String(dir)));
}

// Chromium leaves Singleton* files when it dies without cleanup. Removing them
// is safe only when no process is holding the profile; the worker is the single
// writer for an account, so a lock that exists here is stale.
function prepareProfileLaunch(profileDir) {
  if (!profileDir) return [];
  const removed = cleanStaleProfileLocks(profileDir);
  // Always drop the previous CDP port: with --remote-debugging-port=0 a stale
  // DevToolsActivePort would point at a dead port from the last session.
  try {
    const f = path.join(profileDir, 'DevToolsActivePort');
    if (fs.existsSync(f)) { fs.unlinkSync(f); removed.push('DevToolsActivePort'); }
  } catch (e) { /* best effort */ }
  return removed;
}

// After close: a persistent account profile keeps Cookies/Local Storage/etc and
// only regenerable caches are pruned. A throwaway profile is removed with retry.
async function cleanupProfileAfterClose(profileDir, opts = {}) {
  if (!profileDir) return { removed: [], deleted: false };
  // Persistent account profiles (and any non-throwaway dir) keep every login
  // artefact; only regenerable caches are pruned.
  if (opts.persistent || !isThrowawayProfile(profileDir)) {
    return { removed: pruneProfileCache(profileDir, { log: opts.log }), deleted: false };
  }
  const retries = Math.max(1, Number(opts.retries || 3));
  const delay = Math.max(50, Number(opts.delayMs || 250));
  for (let i = 1; i <= retries; i++) {
    try {
      if (!fs.existsSync(profileDir)) return { removed: [], deleted: true };
      fs.rmSync(profileDir, { recursive: true, force: true });
      if (!fs.existsSync(profileDir)) return { removed: [], deleted: true };
    } catch (e) { /* Windows may still hold a file */ }
    if (i < retries) await new Promise(r => setTimeout(r, delay));
  }
  if (opts.log) opts.log.warn('profile_delete_failed', { dir: profileDir, retries });
  return { removed: [], deleted: !fs.existsSync(profileDir) };
}

// Close a browser handle. Graceful first; if the PID is still alive after the
// deadline (or close() throws), kill the whole tree. Never throws.
async function closeBrowser(handle, opts = {}) {
  if (!handle) return { closed: true, killed: false };
  const pid = Number((handle.chrome && handle.chrome.pid) || handle.pid || 0) || null;
  let graceful = false;
  try {
    await withTimeout(Promise.resolve(typeof handle.close === 'function' ? handle.close() : null), 3000, CODES.TIMEOUT);
    graceful = true;
  } catch (e) {
    if (opts.log) opts.log.warn('browser_close_timeout', { pid });
  }
  let killed = false;
  if (pid && pidAlive(pid)) killed = killProcessTree(pid);
  return { closed: graceful && !killed, killed, pid };
}

// Chromium leaves these three files when it dies without cleanup. They are safe
// to delete before a launch because this process owns the profile: the worker
// is single-writer, and the account is claimed by exactly one job.
function cleanStaleProfileLocks(profileDir, opts = {}) {
  if (!profileDir) return [];
  const removed = [];
  for (const name of LOCK_FILES) {
    const file = path.join(profileDir, name);
    try {
      if (!fs.existsSync(file)) continue;
      fs.unlinkSync(file);
      removed.push(name);
    } catch (e) {
      if (opts.log) opts.log.warn('profile_lock_stale', { file, error: String(e.message || e).slice(0, 120) });
    }
  }
  return removed;
}

// Delete only regenerable caches. The deny-list below is the login contract:
// touching any of these logs the account out.
function pruneProfileCache(profileDir, opts = {}) {
  if (!profileDir || !fs.existsSync(profileDir)) return [];
  const removed = [];
  for (const rel of CACHE_DIRS) {
    const target = path.join(profileDir, rel);
    if (!fs.existsSync(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(rel.split(path.sep).join('/'));
    } catch (e) {
      if (opts.log) opts.log.warn('profile_cache_prune_failed', { target, error: String(e.message || e).slice(0, 120) });
    }
  }
  return removed;
}

function pruneOldFiles(dir, opts = {}) {
  const days = Math.max(1, Number(opts.retainDays || 14));
  const cutoff = now() - days * 86400e3;
  const pattern = opts.pattern instanceof RegExp ? opts.pattern : /.*/;
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return removed; }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      fs.unlinkSync(file);
      removed.push(name);
    } catch (e) {
      if (opts.log) opts.log.warn('retention_delete_failed', { file, error: String(e.message || e).slice(0, 120) });
    }
  }
  return removed;
}

// One startup pass: JSONL event logs and drift snapshots older than retainDays.
function pruneRuntimeFiles(cfg, opts = {}) {
  const days = Math.max(1, Number((cfg && cfg.log && cfg.log.retainDays) || 14));
  const logDir = cfg && cfg.log && cfg.log.dir;
  const snapshotDir = cfg && cfg.snapshot && cfg.snapshot.dir;
  const logs = logDir ? pruneOldFiles(logDir, { retainDays: days, pattern: /^events-\d{4}-\d{2}-\d{2}\.jsonl$/, log: opts.log }) : [];
  const snapshots = snapshotDir ? pruneOldFiles(snapshotDir, { retainDays: days, pattern: /^(drift-.*\.(json|html)|latest_drift\.(json|html))$/, log: opts.log }) : [];
  return { retainDays: days, logs, snapshots };
}

// Cache directories stripped from a validate temp profile before promoting it
// to profiles/<sha1>. Cookies / Network / Local Storage / Session Storage /
// Preferences / Local State are deliberately NOT in this list.
const VALIDATE_CACHE_PATHS = [
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  path.join('Default', 'DawnGraphiteCache'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'Service Worker', 'CacheStorage'),
  'GrShaderCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'BrowserMetrics',
];

async function stripProfileCaches(dir, opts = {}) {
  const removed = [];
  if (!dir) return { removed };
  const root = path.resolve(dir);
  for (const rel of VALIDATE_CACHE_PATHS) {
    const target = path.resolve(root, rel);
    if (!target.startsWith(root + path.sep)) continue;
    try {
      if (!fs.existsSync(target)) continue;
      await safeRm(target, opts);
      removed.push(rel);
    } catch (e) {
      if (opts.log && typeof opts.log.warn === 'function') {
        opts.log.warn('strip_profile_cache_failed', { path: rel, err: String(e && e.message || e).slice(0, 120) });
      }
    }
  }
  return { removed };
}

module.exports = {
  CACHE_DIRS,
  LOCK_FILES,
  THROWAWAY_RE,
  stripProfileCaches,
  killProcessTree,
  closeBrowser,
  isThrowawayProfile,
  prepareProfileLaunch,
  cleanupProfileAfterClose,
  cleanStaleProfileLocks,
  pruneProfileCache,
  pruneOldFiles,
  pruneRuntimeFiles,
};
