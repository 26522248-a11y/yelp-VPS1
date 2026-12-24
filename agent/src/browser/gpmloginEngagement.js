'use strict';
// Light engagement after a review: at +1/+3/+5/+7 days open the account's
// GPMLogin profile with the same session bootstrap (DB -> Sheet -> precheck),
// browse the Yelp home page briefly, scroll, open the profile page and stop.
// No click, no submit. A dead session is reported with the standard message and
// retried next day once; after two failures the slot is marked failed.

const { CODES } = require('../core/errors');
const { now, truncate, sleep } = require('../core/util');
const policy = require('../core/policy');
const gpmlogin = require('./gpmlogin'); // shared CDP handle helpers (attachFirst/setupLane)
const posting = require('./posting');
const seedMod = require('./sessionSeed');
const { resolveGpmProxy } = require('../net/gpmProxyResolve');

function randBetween(min, max, rnd = Math.random) {
  return Math.floor(min + rnd() * Math.max(0, max - min));
}

async function lightActions(B, { doSleep = sleep, waitMs = null, rnd = Math.random } = {}) {
  const lane = await gpmlogin.attachFirst(B);
  await gpmlogin.setupLane(B, lane);
  await B.sendS(lane, 'Page.navigate', { url: 'https://www.yelp.com/' });
  const homeWait = waitMs == null ? randBetween(8000, 20000, rnd) : waitMs;
  if (homeWait > 0) await doSleep(homeWait);
  const scrolls = 2 + Math.floor(rnd() * 2); // 2-3
  for (let i = 0; i < scrolls; i++) {
    const delta = randBetween(220, 520, rnd) * (i === 1 ? -1 : 1);
    try { await B.ev(lane, `window.scrollBy(0, ${delta})`); } catch (e) { /* best effort */ }
    if (i < scrolls - 1) await doSleep(waitMs == null ? randBetween(600, 1300, rnd) : 0);
  }
  await B.sendS(lane, 'Page.navigate', { url: 'https://www.yelp.com/profile' });
  const profileWait = waitMs == null ? randBetween(3000, 5000, rnd) : waitMs;
  if (profileWait > 0) await doSleep(profileWait);
  return { scrolls, homeWait, profileWait };
}

/**
 * Run due engagement tasks (max `limit` per call). Never throws for one task:
 * failures are recorded in the task state and returned.
 * @param {{ cfg: any, bridge: any, proxies: any, exitGeo?: any, log: any, limit?: number, nowMs?: number, sheetSync?: any, deps?: any }} opts
 */
async function runDueEngagements({ cfg, bridge, proxies, exitGeo = null, log, limit = 1, nowMs = Date.now(), sheetSync = null, deps = {} }) {
  const driver = posting.moduleFor(cfg);
  const profiles = posting.profilesFor(cfg);
  const tasks = profiles.dueEngagements(cfg, nowMs).slice(0, Math.max(0, Number(limit) || 0));
  const out = { due: tasks.length, done: [], failed: [], skipped: [] };
  if (!tasks.length) return out;
  const logObj = log || { info() {}, warn() {}, error() {}, debug() {} };
  const doSleep = deps.sleep || sleep;
  const sheet = sheetSync || require('../ops/sheetSync');
  let geo = exitGeo;
  let ownGeo = false;
  if (!geo) {
    try {
      const { createExitGeo } = require('../net/exitGeo');
      geo = createExitGeo({ cfg, log: logObj, offline: false });
      ownGeo = true;
    } catch (e) { geo = null; }
  }
  try {
  for (const task of tasks) {
    const email = task.email;
    const acc = bridge.getAccount(email);
    if (!acc || String(acc.state) !== 'valid') {
      profiles.markEngagementFailed(cfg, email, task.encid, task.day, now(), 2);
      out.failed.push({ email, encid: task.encid, day: task.day, code: 'ACCOUNT_NOT_VALID' });
      continue;
    }
    const waitNight = policy.activeHoursWait({ cfg, tz: acc.tz, nowMs: Date.now(), seed: `${email}:${task.encid}:${task.day}` });
    if (waitNight > 0) {
      out.skipped.push({ email, encid: task.encid, day: task.day, reason: 'active_hours' });
      continue;
    }
    // Resolve/re-verify the proxy exactly like the posting engine: a pinned
    // GeoNode/SocksNode session from posting day is long expired at +1 day, so
    // engagement must re-pick a matching exit or auto-fetch a fresh one.
    const resolver = deps && typeof deps.resolveProxy === 'function' ? deps.resolveProxy : resolveGpmProxy;
    let proxy = null;
    try {
      proxy = await resolver({ cfg, bridge, proxies, exitGeo: geo, log: logObj, account: acc });
    } catch (e) {
      const code = (e && e.code) || CODES.PROXY_GEO_MISMATCH;
      logObj.warn('engagement_proxy_unavailable', { email, proxyId: acc.sticky_proxy_id || null, code });
      profiles.markEngagementFailed(cfg, email, task.encid, task.day, now(), 2);
      out.failed.push({ email, encid: task.encid, day: task.day, code });
      continue;
    }
    if (!proxy) {
      logObj.warn('engagement_proxy_missing', { email, proxyId: acc.sticky_proxy_id || null });
      profiles.markEngagementFailed(cfg, email, task.encid, task.day, now(), 2);
      out.failed.push({ email, encid: task.encid, day: task.day, code: 'PROXY_MISSING' });
      continue;
    }
    const gcfg = posting.sectionFor(cfg);
    const allowSheet = (gcfg.sheetFallback || 'on-missing') !== 'off';
    const sheetReader = allowSheet ? (mail) => sheet.readAccountCookie({ cfg, email: mail }) : null;
    const openProfile = deps && typeof deps.openProfile === 'function' ? deps.openProfile : driver.openProfileForPosting;
    let opened = null;
    try {
      opened = await openProfile({ cfg, bridge, log: logObj, account: acc, proxy, exitGeo: geo, sheetReader });
      await (deps && typeof deps.lightActions === 'function' ? deps.lightActions : lightActions)(opened.browser, { doSleep, waitMs: deps.waitMs, rnd: deps.rnd });
      const cookies = await driver.captureCookies(opened.browser);
      if (cookies.length && seedMod.hasSessionCookie(cookies)) {
        const merged = {
          cookies,
          ua: (opened.session && opened.session.ua) || '',
          tz: opened.browserTz || (opened.session && opened.session.tz) || '',
          ip: opened.session && opened.session.ip || '',
        };
        const oldCookies = (acc.session && Array.isArray(acc.session.cookies)) ? acc.session.cookies : [];
        const changed = !oldCookies.length || seedMod.cookiesFingerprint(oldCookies) !== seedMod.cookiesFingerprint(cookies);
        if (changed || opened.source !== 'db') {
          bridge.upsertAccount({ email, session: driver.storedSession(merged, proxy, acc), cookieAt: now() });
          if (cfg.sheet && cfg.sheet.autoSync !== false) {
            try {
              await sheet.syncAccounts({ cfg, bridge, emails: [email], append: true, onlyValid: true, log: logObj });
            } catch (e) {
              logObj.warn('engagement_sheet_sync_failed', { email, err: truncate(e && e.message, 140) });
            }
          }
        }
      }
      profiles.markEngagementDone(cfg, email, task.encid, task.day, now());
      out.done.push({ email, encid: task.encid, day: task.day });
      logObj.info('engagement_done', { email, encid: task.encid, day: task.day, source: opened.source });
    } catch (e) {
      const code = (e && e.code) || null;
      if (code === CODES.GPM_SESSION_FAILED) {
        logObj.warn('gpm_session_failed', {
          email, engagement: true, encid: task.encid, day: task.day,
          detail: (e && e.meta && e.meta.detail) || null,
        });
      } else {
        logObj.warn('engagement_failed', { email, encid: task.encid, day: task.day, code, err: truncate((e && e.message) || e, 160) });
      }
      const fail = profiles.markEngagementFailed(cfg, email, task.encid, task.day, now(), 2);
      out.failed.push({ email, encid: task.encid, day: task.day, code, gaveUp: !!(fail && fail.gave_up) });
    } finally {
      try { if (opened && opened.browser) await opened.browser.close(); } catch (e) { /* ignore */ }
    }
  }
  } finally {
    if (ownGeo && geo && typeof geo.close === 'function') { try { geo.close(); } catch (e) { /* ignore */ } }
  }
  return out;
}

module.exports = { runDueEngagements, lightActions, randBetween };
