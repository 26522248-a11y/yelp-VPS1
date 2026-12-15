'use strict';
// Orphan Chrome reaper. Personal Chrome must never be touched, so a candidate
// must satisfy ALL of:
//   1. chrome.exe / chrome process
//   2. --user-data-dir=<agent-data>/tmp/yfarm-* (or legacy %TEMP%/yfarm-*)
//   3. --proxy-server=http://127.0.0.1:<port>  (login-farm relay)
//   4. --remote-debugging-port=<port>
// Only then is the process tree killed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { now, sleep, atomicWrite } = require('../core/util');
const hygiene = require('./hygiene');
const { killTree } = require('./util');

const PROFILE_RE = hygiene.THROWAWAY_RE;

function listProcesses() {
  if (process.platform === 'win32') {
    const ps = [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    ];
    const r = spawnSync('powershell.exe', ps, { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return [];
    const text = String(r.stdout).replace(/^\uFEFF/, '').trim();
    if (!text) return [];
    let rows;
    try { rows = JSON.parse(text); } catch (e) { return []; }
    if (!Array.isArray(rows)) rows = [rows];
    return rows.map(x => ({ pid: Number(x.ProcessId), cmd: String(x.CommandLine || '') })).filter(x => x.pid > 0);
  }
  const r = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return [];
  return String(r.stdout).split(/\r?\n/).map(line => {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), cmd: m[2] } : null;
  }).filter(x => x && /(chrome|chromium)/i.test(x.cmd));
}

function userDataDirOf(cmd) {
  const m = String(cmd).match(/--user-data-dir=(?:"([^"]+)"|(\S+))/);
  return m ? (m[1] || m[2]) : null;
}

function isInside(root, target) {
  try {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (e) {
    return false;
  }
}

function isAgentChrome(proc, roots) {
  const udd = userDataDirOf(proc.cmd);
  if (!udd) return false;
  const base = path.basename(udd);
  const throwaway = PROFILE_RE.test(base);
  // A persistent account profile is ours only under <data>/profiles/<sha1>.
  const underProfiles = (roots.profiles || []).some(root => isInside(root, udd));
  const accountProfile = underProfiles && /^[a-f0-9]{40}$/i.test(base);
  const owned = (roots.own || []).some(root => isInside(root, udd));
  const legacy = (roots.legacy || []).some(root => isInside(root, udd));
  // Validation-only temp profile: <data>/tmp/validate-<full sha1>. Only ours
  // when it lives under the agent's own tmp root (or legacy temp root).
  const validateProfile = /^validate-[a-f0-9]{40}$/i.test(base) && (owned || legacy);
  if (!throwaway && !accountProfile && !validateProfile) return false;
  if (throwaway && !owned && !legacy) return false;
  if (!/--proxy-server=http:\/\/127\.0\.0\.1:\d+/i.test(proc.cmd)) return false;
  if (!/--remote-debugging-port=\d+/.test(proc.cmd)) return false;
  return true;
}

function killOrphanChromes(opts = {}) {
  const roots = {
    own: (opts.ownRoots || [opts.ownRoot]).filter(Boolean),
    legacy: (opts.legacyRoots || [os.tmpdir()]).filter(Boolean),
    profiles: (opts.profileRoots || [opts.profileRoot]).filter(Boolean),
  };
  const killed = [];
  const seen = new Set();
  for (const proc of listProcesses()) {
    if (seen.has(proc.pid)) continue;
    if (!isAgentChrome(proc, roots)) continue;
    seen.add(proc.pid);
    const ok = killTree(proc.pid, { graceMs: 0 });
    killed.push({ pid: proc.pid, killed: ok, profile: userDataDirOf(proc.cmd) });
  }
  if (opts.log && killed.length) opts.log.warn('chrome_orphans_killed', { count: killed.length, pids: killed.map(x => x.pid).slice(0, 20) });
  return killed;
}

function pruneProfiles(opts = {}) {
  const maxAgeHours = Math.max(1, Number(opts.maxAgeHours || 24));
  const cutoff = now() - maxAgeHours * 3600e3;
  const roots = [opts.ownRoot, opts.legacyRoot].filter(Boolean);
  const removed = [];
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { continue; }
    for (const name of names) {
      if (!PROFILE_RE.test(name)) continue;
      const dir = path.join(root, name);
      try {
        const st = fs.statSync(dir);
        if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch (e) { /* locked by a live Chrome; next run */ }
    }
  }
  if (opts.log && removed.length) opts.log.info('chrome_profiles_pruned', { count: removed.length });
  return removed;
}

let launchChain = Promise.resolve();

async function acquireFileLock(file, ttlMs) {
  const start = now();
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Close the descriptor immediately: Windows NTFS refuses to unlink a file
      // while any handle (even our own, already-written) is still open, which
      // left chrome-launch.json.lock behind and stalled the next launch 15s.
      const fd = fs.openSync(file, 'wx');
      try { /* lock file is just a marker */ } finally { fs.closeSync(fd); }
      return () => { try { fs.unlinkSync(file); } catch (e) {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(file);
        if (now() - st.mtimeMs > Math.max(5000, Number(ttlMs) || 60000)) {
          fs.unlinkSync(file);
          continue;
        }
      } catch (x) { /* lock vanished; retry */ }
      if (now() - start > 15000) return () => {};
      await sleep(75);
    }
  }
}

// Serialize launches across workers/processes and add a random stagger when a
// previous Chrome started recently. Keeps Windows from spawning N browsers at
// the same instant.
async function launchStagger(opts = {}) {
  const cfg = opts.cfg || {};
  const c = cfg.chrome || {};
  const prev = launchChain;
  let releaseChain;
  launchChain = new Promise(resolve => { releaseChain = resolve; });
  await prev;
  let releaseLock = () => {};
  try {
    const stateFile = path.join(cfg.dataDir, 'chrome-launch.json');
    releaseLock = await acquireFileLock(`${stateFile}.lock`, c.launchLockTtlMs);
    let last = 0;
    try { last = Number(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastLaunchAt || 0); } catch (e) { last = 0; }
    const windowMs = Math.max(0, Number(opts.windowMs != null ? opts.windowMs : (c.launchWindowMs || 15000)));
    const min = Math.max(0, Number(opts.minMs != null ? opts.minMs : (c.launchMinMs || 2000)));
    const max = Math.max(min, Number(opts.maxMs != null ? opts.maxMs : (c.launchMaxMs || 5000)));
    let delay = 0;
    if (last && now() - last < windowMs) delay = min + Math.floor(Math.random() * (max - min + 1));
    if (delay > 0) {
      if (opts.log) opts.log.info('chrome_launch_stagger', { delayMs: delay });
      await sleep(delay);
    }
    atomicWrite(stateFile, JSON.stringify({ lastLaunchAt: now() }, null, 1) + '\n');
    return { delayMs: delay };
  } finally {
    releaseLock();
    releaseChain();
  }
}

function profileDirOfChild(child) {
  const args = (child && (child.spawnargs || child.spawnArgs)) || [];
  for (const a of args) {
    if (typeof a === 'string' && a.startsWith('--user-data-dir=')) {
      return a.slice('--user-data-dir='.length).replace(/^"|"$/g, '');
    }
  }
  return null;
}

async function removeProfileDir(dir, opts = {}) {
  if (!dir) return false;
  const out = await hygiene.cleanupProfileAfterClose(dir, {
    persistent: false,
    retries: opts.retries,
    delayMs: opts.delayMs,
    log: opts.log,
  });
  return out.deleted;
}

function killBrowserTree(pid) {
  if (!pid) return false;
  return killTree(pid, { graceMs: 0 });
}

function isCdpDisconnectError(e) {
  return /Target closed|Execution context was destroyed|Session closed|Protocol error|WebSocket is not open|Browser closed|Inspected target navigated/i
    .test(String((e && e.message) || e || ''));
}

async function closeBrowserAndProfile(browser, opts = {}) {
  const dir = opts.dir || profileDirOfChild(browser && browser.chrome);
  // Graceful first: CDP/ws close, then kill the tree only if the PID survives.
  try { await hygiene.closeBrowser(browser, { log: opts.log }); } catch (e) { /* already gone */ }
  // Persistent profiles survive the session on purpose; only throwaway farm
  // profiles are deleted.
  await hygiene.cleanupProfileAfterClose(dir, {
    persistent: !!opts.keep,
    retries: opts.retries,
    delayMs: opts.delayMs,
    log: opts.log,
  });
  return dir;
}

module.exports = {
  killOrphanChromes, pruneProfiles, listProcesses, isAgentChrome, userDataDirOf,
  acquireFileLock, launchStagger, profileDirOfChild, removeProfileDir, closeBrowserAndProfile,
  killBrowserTree, isCdpDisconnectError,
};
