'use strict';
// JSON mapping store for the Nexium posting driver: Yelp account email <->
// Nexium profile id. Reuses the atomic mapping-store implementation; only the
// config section (cfg.nexium) and default filename differ from GPMLogin.

const base = require('./gpmloginProfiles');

const DEFAULT_REL = 'agent/data/nexium-profiles.json';

function mapCfg(cfg) {
  const n = (cfg && cfg.nexium) || {};
  return { gpmlogin: { mappingFile: n.mappingFile || DEFAULT_REL } };
}

function mappingFile(cfg) { return base.mappingFile(mapCfg(cfg)); }
function loadStore(cfg) { return base.loadStore(mapCfg(cfg)); }
function saveStore(cfg, state) { return base.saveStore(mapCfg(cfg), state); }
function getEntry(cfg, email, state = null) { return base.getEntry(mapCfg(cfg), email, state); }
function putEntry(cfg, email, patch) { return base.putEntry(mapCfg(cfg), email, patch); }
function removeRunning(cfg, email) { return base.removeRunning(mapCfg(cfg), email); }
function setGroup(cfg, group) { return base.setGroup(mapCfg(cfg), group); }
function orphanRunning(cfg, aliveFn) { return base.orphanRunning(mapCfg(cfg), aliveFn); }
function resetProfileStatus(cfg, email) { return base.resetProfileStatus(mapCfg(cfg), email); }
function scheduleEngagement(cfg, email, encid, postedAtMs, days = [1, 3, 5, 7]) {
  return base.scheduleEngagement(mapCfg(cfg), email, encid, postedAtMs, days);
}
function markEngagementDone(cfg, email, encid, day, atMs) { return base.markEngagementDone(mapCfg(cfg), email, encid, day, atMs); }
function markEngagementFailed(cfg, email, encid, day, atMs, maxFails) {
  return base.markEngagementFailed(mapCfg(cfg), email, encid, day, atMs, maxFails);
}
function dueEngagements(cfg, nowMs) { return base.dueEngagements(mapCfg(cfg), nowMs); }
function engagementSummary(cfg, nowMs) { return base.engagementSummary(mapCfg(cfg), nowMs); }

module.exports = {
  ROOT: base.ROOT,
  DEFAULT_REL,
  mappingFile, blankStore: base.blankStore, loadStore, saveStore,
  keyOf: base.keyOf, getEntry, putEntry, removeRunning, setGroup, isPidAlive: base.isPidAlive,
  orphanRunning, resetProfileStatus,
  scheduleEngagement, markEngagementDone, markEngagementFailed, dueEngagements, engagementSummary,
};
