'use strict';
// Offline test suite for the v2 single-engine architecture. No network, no real
// Chrome, no real accounts: every CLI test uses a throwaway data dir and the
// mock adapter.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// The suite must be green at 03:00 local too: circadian pacing is exercised
// explicitly by policy tests that build their own cfg, never by fixtures.
process.env.AGENT_IGNORE_ACTIVE_HOURS = '1';

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'agent', 'bin', 'cli.js');

const { parse, usageText } = require('../src/cli/args');
const { redactText, redactDeep, sanitizeHtml, maskScalar } = require('../src/core/redact');
const { Bridge } = require('../src/state/bridge');
const { sleep } = require('../src/core/util');
const { load: loadConfig } = require('../src/core/config');
const { Logger } = require('../src/core/log');
const { DaemonEngine } = require('../src/engines/daemonEngine');
const { ExecuteEngine } = require('../src/engines/execute');
const { Runner } = require('../src/engines/runner');
const { AgentDaemon } = require('../src/ops/daemon');
const { RunLock } = require('../src/core/lock');
const { isAgentChrome, pruneProfiles, launchStagger, removeProfileDir, isCdpDisconnectError } = require('../src/ops/chrome');
const { tlsOptions, orderHeaders } = require('../src/net/fingerprint');
const { YelpAdapter, classifyPageLoad, pickReviewCta, ctaKindOf, editorLengthVerdict, journeyProbeJs, createReviewEntry, findCreateReviewPayload, encidFromReviewShare } = require('../src/adapters/yelp');
const { AppError, CODES } = require('../src/core/errors');
const tls = require('tls');

let seq = 0;
function tmpDir(label) {
  const dir = path.join(os.tmpdir(), `agent-v2-${process.pid}-${Date.now()}-${seq++}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runCli(args, opts = {}) {
  const env = { ...process.env, AGENT_JSON: '1', ...(opts.env || {}) };
  for (const k of ['AGENT_MOCK_DRIFT', 'AGENT_MOCK_RATE', 'AGENT_MOCK_PROXY_DEAD', 'AGENT_MOCK_SESSION_EXPIRED', 'AGENT_MOCK_NEEDS_EMAIL', 'AGENT_MOCK_DELAY_MS', 'AGENT_MOCK_LINK', 'AGENT_MOCK_MISSING_REVIEW', 'AGENT_MOCK_EXISTING', 'AGENT_MOCK_LOGIN_REQUIRED', 'AGENT_MOCK_HOME_ADDRESS']) {
    if (!(opts.env && k in opts.env)) delete env[k];
  }
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, env, encoding: 'utf8', timeout: opts.timeoutMs || 90000, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(String(res.stdout || '').trim()); } catch (e) { json = null; }
  return { ...res, json, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

const HOURS = JSON.stringify({ open: 11, close: 21, days: [0, 1, 2, 3, 4, 5, 6] });
const TEXT = 'This review is long enough to pass the minimum length requirement and describe a real visit.';

function pinAccount(dir, email = 'user1@example.com', over = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    return b.upsertAccount({
      email, pass: 'pass1', state: 'valid', city: 'San Francisco', tz: 'America/Los_Angeles',
      locale: 'en-US', stickyProxyId: '127.0.0.1:9000', profileDir: path.join(dir, 'profiles', 'p1'),
      ageDays: 300, hiddenRate: 0.01, ...over,
    });
  } finally { b.close(); }
}

function pinTarget(dir, alias = 'biz-1', over = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    return b.upsertTarget({
      alias, biz: `BIZ-${alias}`, name: `Biz ${alias}`, city: 'San Francisco',
      tz: 'America/Los_Angeles', hoursJson: HOURS, reviewCount: 200, ...over,
    });
  } finally { b.close(); }
}

function seedItem(dir, account = 'user1@example.com', target = 'biz-1', payload = {}) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    b.seedItems([{ account, target, payload: { alias: target, rating: 5, text: TEXT, ...payload } }]);
    return b.db.prepare('SELECT id FROM items WHERE account=? AND target=?').get(account, target).id;
  } finally { b.close(); }
}

function fixture(dir) {
  pinAccount(dir);
  pinTarget(dir);
  const accounts = path.join(dir, 'accounts.txt');
  const targets = path.join(dir, 'targets.txt');
  fs.writeFileSync(accounts, 'user1@example.com:pass1\n');
  fs.writeFileSync(targets, `biz-1|1|5|${TEXT}\n`);
  return { accounts, targets };
}

function readItem(dir, id) {
  const b = new Bridge(path.join(dir, 'bridge.db'), {});
  try { return b.get(id); } finally { b.close(); }
}

function fakeBrowser() {
  const b = { closed: false, close() { b.closed = true; } };
  return b;
}

function profileAdapter(over = {}) {
  const browser = over.browser || fakeBrowser();
  const state = { opened: 0, logins: 0, creates: 0, browsers: new Set(), handles: [] };
  const adapter = {
    openProfile: async () => {
      state.opened++;
      return {
        loggedIn: true, loginRequired: false, browser,
        session: { cookies: [{ name: 'zss', value: 'v' }], ua: 'ua', tz: 'America/Los_Angeles', ip: '1.2.3.4' },
        url: 'https://www.yelp.com/user_details?userid=x',
      };
    },
    login: async () => { state.logins++; throw new Error('must not login'); },
    create: async (ctx, job) => {
      state.creates++;
      state.handles.push(job.handle);
      if (job.handle) state.browsers.add(job.handle);
      if (typeof job.onPhase === 'function') await job.onPhase('submit');
      return { status: 200, verdict: 'created', encid: `REV-${state.creates}`, shape: {} };
    },
    close() {},
    ...over,
    state,
  };
  return adapter;
}

// ---------- CLI parsing / redaction ----------


async function runJobWith(dir, adapter, over = {}) {
  const cfg = loadConfig({ dataDir: dir });
  cfg.offline = true;
  if (over.cfg) over.cfg(cfg);
  const bridge = new Bridge(path.join(dir, 'bridge.db'), {});
  try {
    const engine = new ExecuteEngine({
      cfg, bridge, adapter, proxies: null, forensics: null,
      log: { debug() {}, info() {}, warn() {}, error() {} }, offline: true,
    });
    const id = bridge.db.prepare('SELECT id FROM items ORDER BY created_at LIMIT 1').get().id;
    const item = bridge.claim({ id });
    const res = await engine.runJob(item);
    return { res, row: bridge.get(id), bridge, cfg };
  } finally { bridge.close(); }
}

module.exports = {
  ROOT, CLI, tmpDir, runCli, HOURS, TEXT, pinAccount, pinTarget, seedItem, fixture,
  readItem, fakeBrowser, profileAdapter, runJobWith,
};
