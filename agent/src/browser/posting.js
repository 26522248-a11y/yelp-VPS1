'use strict';
// Posting driver facade. The posting flow (run/post/batch/daemon) uses either
// Nexium (default) or the legacy GPMLogin driver; precheck/validate/local Chrome
// are untouched. Keeping one selector avoids scattering driver checks around.

function driverOf(cfg) {
  const d = cfg && cfg.posting && cfg.posting.driver;
  if (d) return String(d);
  // Ad-hoc config objects in older tests/helpers: infer from the section present.
  if (cfg && cfg.nexium && !cfg.gpmlogin) return 'nexium';
  return 'gpmlogin';
}

function isManaged(cfg) {
  const d = driverOf(cfg);
  return d === 'nexium' || d === 'gpmlogin';
}

function moduleFor(cfg) {
  return driverOf(cfg) === 'gpmlogin' ? require('./gpmlogin') : require('./nexium');
}

function profilesFor(cfg) {
  return driverOf(cfg) === 'gpmlogin' ? require('./gpmloginProfiles') : require('./nexiumProfiles');
}

function sectionFor(cfg) {
  return (cfg && cfg[driverOf(cfg)]) || {};
}

module.exports = { driverOf, isManaged, moduleFor, profilesFor, sectionFor };
