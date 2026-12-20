'use strict';
// JSON mapping store: Yelp account email <-> GPMLogin profile id.
// One writer per process; writes are atomic (tmp + rename).

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_REL = 'agent/data/gpmlogin-profiles.json';

function mappingFile(cfg) {
  const rel = (cfg && cfg.gpmlogin && cfg.gpmlogin.mappingFile) || DEFAULT_REL;
  return path.isAbsolute(rel) ? rel : path.resolve(ROOT, rel);
}

function blankStore() {
  return { version: 1, group: { name: 'Default group', defaultId: null }, profiles: {} };
}

function loadStore(cfg) {
  const file = mappingFile(cfg);
  let state = blankStore();
  try {
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j === 'object') state = { ...state, ...j };
    }
  } catch (e) { /* unreadable/corrupt: start blank; caller rewrites atomically */ }
  if (!state.group || typeof state.group !== 'object') state.group = { name: 'Default group', defaultId: null };
  if (!state.profiles || typeof state.profiles !== 'object') state.profiles = {};
  return state;
}

function saveStore(cfg, state) {
  const file = mappingFile(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(file); } catch (x) { /* absent */ }
    fs.renameSync(tmp, file);
  }
}

function keyOf(email) { return String(email || '').trim().toLowerCase(); }

function getEntry(cfg, email, state = null) {
  const s = state || loadStore(cfg);
  return s.profiles[keyOf(email)] || null;
}

function putEntry(cfg, email, patch) {
  const s = loadStore(cfg);
  const key = keyOf(email);
  const prev = s.profiles[key] || null;
  const next = { ...(prev || {}), ...patch, updated_at: Date.now() };
  if (!next.created_at) next.created_at = next.updated_at;
  if ((!prev || prev.profileId !== next.profileId) && prev && prev.profileId) {
    const hist = Array.isArray(prev.history) ? prev.history.slice() : [];
    if (!hist.includes(prev.profileId)) hist.push(prev.profileId);
    next.history = hist;
  }
  s.profiles[key] = next;
  saveStore(cfg, s);
  return next;
}

function removeRunning(cfg, email) {
  const s = loadStore(cfg);
  const key = keyOf(email);
  const cur = s.profiles[key];
  if (!cur) return null;
  cur.status = 'idle';
  cur.ownerPid = null;
  cur.updated_at = Date.now();
  saveStore(cfg, s);
  return cur;
}

function setGroup(cfg, group) {
  const s = loadStore(cfg);
  s.group = { ...(s.group || {}), ...group };
  saveStore(cfg, s);
  return s.group;
}

function isPidAlive(pid) {
  const n = Number(pid) || 0;
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

// Profiles left running by a dead owner. Manual profiles (opened outside the
// bot) have no ownerPid and are never touched.
function orphanRunning(cfg, aliveFn = isPidAlive) {
  const s = loadStore(cfg);
  const out = [];
  for (const [email, p] of Object.entries(s.profiles)) {
    if (p && p.status === 'running' && p.ownerPid && !aliveFn(p.ownerPid)) out.push({ email, ...p });
  }
  return out;
}

function resetProfileStatus(cfg, email) {
  const s = loadStore(cfg);
  const key = keyOf(email);
  const cur = s.profiles[key];
  if (!cur) return null;
  cur.status = 'idle';
  cur.ownerPid = null;
  cur.updated_at = Date.now();
  saveStore(cfg, s);
  return cur;
}

// ---------------------------------------------------------------- engagements
// Light interactions at +1/+3/+5/+7 days after a posted review. Stored inside
// the active profile entry so there is no extra DB schema.

function engJitterMs(seed) {
  let h = 2166136261;
  for (const ch of String(seed || '')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % (4 * 3600 * 1000); // 0..4h deterministic per task
}

function scheduleEngagement(cfg, email, encid, postedAtMs, days = [1, 3, 5, 7]) {
  if (!encid) return null;
  const s = loadStore(cfg);
  const key = keyOf(email);
  const entry = s.profiles[key] || { created_at: Date.now(), name: key };
  entry.engagements = entry.engagements && typeof entry.engagements === 'object' ? entry.engagements : {};
  // Re-completing the same encid (e.g. reconcile-guard `already`) must not
  // wipe the +1/+3/+5/+7 progress already recorded for it.
  if (entry.engagements[String(encid)]) return entry.engagements[String(encid)];
  const due = {};
  for (const d of days) {
    const n = Number(d);
    if (!(n > 0)) continue;
    due[String(n)] = Number(postedAtMs) + n * 86400e3 + engJitterMs(`${key}|${encid}|${n}`);
  }
  entry.engagements[String(encid)] = {
    account: key, encid: String(encid), posted_at: Number(postedAtMs),
    due, done: {}, failed: {},
  };
  entry.updated_at = Date.now();
  s.profiles[key] = entry;
  saveStore(cfg, s);
  return entry.engagements[String(encid)];
}

function markEngagementDone(cfg, email, encid, day, atMs = Date.now()) {
  const s = loadStore(cfg);
  const entry = s.profiles[keyOf(email)];
  const e = entry && entry.engagements && entry.engagements[String(encid)];
  if (!e) return null;
  e.done = e.done || {};
  e.done[String(day)] = Number(atMs);
  entry.updated_at = Date.now();
  saveStore(cfg, s);
  return e;
}

function markEngagementFailed(cfg, email, encid, day, atMs = Date.now(), maxFails = 2) {
  const s = loadStore(cfg);
  const entry = s.profiles[keyOf(email)];
  const e = entry && entry.engagements && entry.engagements[String(encid)];
  if (!e) return null;
  e.failed = e.failed || {};
  const prev = e.failed[String(day)] || {};
  const count = Number(prev.count || 0) + 1;
  e.failed[String(day)] = {
    count, at: Number(atMs), retry_at: Number(atMs) + 86400e3, gave_up: count >= maxFails,
  };
  entry.updated_at = Date.now();
  saveStore(cfg, s);
  return e.failed[String(day)];
}

function dueEngagements(cfg, nowMs = Date.now()) {
  const s = loadStore(cfg);
  const out = [];
  for (const [email, entry] of Object.entries(s.profiles || {})) {
    if (!entry || !entry.engagements) continue;
    for (const [encid, e] of Object.entries(entry.engagements)) {
      if (!e || !e.due) continue;
      for (const [day, dueMs] of Object.entries(e.due)) {
        if (!(Number(dueMs) <= nowMs)) continue;
        if (e.done && e.done[day]) continue;
        const fail = e.failed && e.failed[day];
        if (fail && (fail.gave_up || Number(fail.retry_at || 0) > nowMs)) continue;
        out.push({ email, encid, day: Number(day), dueMs: Number(dueMs) });
      }
    }
  }
  return out.sort((a, b) => a.dueMs - b.dueMs);
}

function engagementSummary(cfg, nowMs = Date.now()) {
  const s = loadStore(cfg);
  let total = 0, due = 0, done = 0, failed = 0;
  for (const entry of Object.values(s.profiles || {})) {
    for (const e of Object.values((entry && entry.engagements) || {})) {
      for (const day of Object.keys((e && e.due) || {})) {
        total++;
        if (e.done && e.done[day]) done++;
        else if (e.failed && e.failed[day] && e.failed[day].gave_up) failed++;
        else if (Number(e.due[day]) <= nowMs) due++;
      }
    }
  }
  return { total, done, failed, due };
}

module.exports = {
  ROOT, DEFAULT_REL, mappingFile, blankStore, loadStore, saveStore,
  keyOf, getEntry, putEntry, removeRunning, setGroup, isPidAlive,
  orphanRunning, resetProfileStatus,
  scheduleEngagement, markEngagementDone, markEngagementFailed, dueEngagements, engagementSummary,
};
