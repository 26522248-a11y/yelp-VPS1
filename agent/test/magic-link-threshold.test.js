'use strict';
// Magic-link threshold suite.
//
// This is the gate we run before trusting a precheck/validate run: if every test
// here passes, the browser/environment is in the same state as the verified
// 10/10 clean runs (link=0, error=0, 0 session burns). If any test fails, Yelp
// can answer magic-link / route-noise / 403 even on a fresh SocksNode exit.
//
// The suite intentionally locks BOTH sides of the failures we hit on Machine B:
//   1. Code invariants that trigger magic-link / route-noise:
//      - CDP Emulation.setDeviceMetricsOverride (availHeight === height -> 100%
//        route-noise/403, even in the SSH/admin session).
//      - DPR-1 layout / window clamp (local scaling 125% or 800x600 console ->
//        inner 804x469 -> route-noise). Chrome must stay headful, 900x700,
//        --force-device-scale-factor=1, with JS Screen.prototype parity and a
//        realistic availHeight = height - 40.
//      - Legacy FP_* env (Chrome 158 / 1024x768 / 892x553 / pointer-none) or
//        FP_PARITY=0 -> every row link_device. Legacy env must be ignored.
//      - UA / UA-CH brands, pointer/hover spoof, dark theme, timezone mismatch
//        (US exit with +07 clock -> login_two_factor).
//      - Stale/reused hCaptcha token, empty token POST, cross-IP token, wrong
//        field name, hydration shell (<250k), missing fail-fast callbacks.
//      - Real ledger account used as canary, event rows leaking into byEmail,
//        treating link/unable/error as clean canary, removing fast canonical
//        probe or canonical budget, reverting burn gates / timeout floor /
//        synthetic canary / SocksNode default pool / stale-run cleanup.
//   2. Environment / live layout threshold (Windows):
//      - effective FP_* config from process + HKCU Environment must equal the
//        clean reference identity.
//      - current Windows desktop must have >= 900x700 work area.
//      - a real branded Chrome launched with the worker's flags in THIS session
//        must report the exact fp: sw=1920 sh=1080 aw=1920 ah=1040 dpr=1
//        iw=884 ih=549 ow=900 oh=700, hc=2 dm=4 tp=0, ptr/hv/dark=false,
//        Chrome/159 UA + UA-CH brands, and the overridden exit timezone.
//
// Notes from yelp-master-playbook (kept as regression rules, then superseded by
// the 2026-12-16 precheck fixes where noted):
//   - branded Chrome only (never Chrome for Testing / headless-shell);
//   - /login/ with trailing slash; hydration gate >250k + #ajax-login + hcaptcha;
//   - self-rendered hidden widget is valid; hcaptcha.reset() before every execute;
//   - POST field is hcaptcha_response; token must be minted/POSTed on same page/IP;
//   - "confirm it's really you" / require_link+magic_link = link (not verdict);
//     "trouble sending a login link" = route/delivery noise, not 2FA;
//   - error_fields=password wins over require_link; link/unable/403/407/429 are
//     never verdicts; never mark an account dead from a link;
//   - synthetic precheck canary uses precheck-probe-...@example.invalid (supersedes
//     the older "use real-domain smoke lists" note; the canary is never a real row).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'agent', 'src');
const WORKER_FILE = path.join(SRC, 'precheck', 'worker.js');
const RUN_FILE = path.join(SRC, 'precheck', 'run.js');
const LOGINFARM_FILE = path.join(SRC, 'browser', 'loginfarm.js');
const CONTEXT_FILE = path.join(SRC, 'cli', 'context.js');
const ARGS_FILE = path.join(SRC, 'cli', 'args.js');
const COMMANDS_FILE = path.join(SRC, 'cli', 'commands.js');

const workerSrc = fs.readFileSync(WORKER_FILE, 'utf8');
const runSrc = fs.readFileSync(RUN_FILE, 'utf8');
const loginfarmSrc = fs.readFileSync(LOGINFARM_FILE, 'utf8');
const contextSrc = fs.readFileSync(CONTEXT_FILE, 'utf8');
const argsSrc = fs.readFileSync(ARGS_FILE, 'utf8');
const commandsSrc = fs.readFileSync(COMMANDS_FILE, 'utf8');

// Strip comments only (URLs like http:// keep their colon before //).
function codeOnly(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mirror the worker/loginfarm fingerprint resolution exactly, so legacy values
// left in the process/HKCU environment are proven harmless instead of blindly
// failing the gate.
function effectiveFingerprint(env) {
  const disabled = env.FP_PARITY === '0';
  const legacy = env.FP_UA_VER === '158' || env.FP_SCREEN === '1024x768x892x553';
  const E = legacy ? {} : env;
  if (disabled) {
    return { hc: '', dm: '', tp: '', outer: '', screen: '', uaVer: '', uaFull: '', uaPlatformVer: '', blink: '' };
  }
  return {
    hc: E.FP_HC || '2',
    dm: E.FP_DM || '4',
    tp: E.FP_TP !== undefined && E.FP_TP !== '' ? E.FP_TP : '0',
    outer: E.FP_OUTER || '900x700',
    screen: E.FP_SCREEN || '1920x1080x884x549',
    uaVer: E.FP_UA_VER || '159',
    uaFull: E.FP_UA_FULL || '159.0.8154.59',
    uaPlatformVer: E.FP_UA_PLATFORM_VER || '12.0.0',
    blink: E.FP_BLINK && E.FP_BLINK !== 'availablePointerTypes=1,primaryPointerType=1,availableHoverTypes=1,primaryHoverType=1' ? E.FP_BLINK : '',
  };
}

const CLEAN_FP = {
  hc: '2', dm: '4', tp: '0', outer: '900x700', screen: '1920x1080x884x549',
  uaVer: '159', uaFull: '159.0.8154.59', uaPlatformVer: '12.0.0', blink: '',
};

let _hkcuEnv;
function readHkcuFpEnv() {
  if (_hkcuEnv !== undefined) return _hkcuEnv;
  _hkcuEnv = null;
  if (process.platform !== 'win32') return _hkcuEnv;
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "$p=Get-ItemProperty 'HKCU:\\Environment' -ErrorAction SilentlyContinue; " +
    "$o=@{}; if($p){ $p.PSObject.Properties | Where-Object { $_.Name -like 'FP_*' } | ForEach-Object { $o[$_.Name]=[string]$_.Value } }; " +
    "ConvertTo-Json -InputObject $o -Compress";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  if (r.status === 0 && String(r.stdout || '').trim()) {
    try { _hkcuEnv = JSON.parse(String(r.stdout).trim()); } catch (e) { _hkcuEnv = null; }
  }
  return _hkcuEnv;
}

let _winScreen;
function readWindowsScreen() {
  if (_winScreen !== undefined) return _winScreen;
  _winScreen = null;
  if (process.platform !== 'win32') return _winScreen;
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "Add-Type -AssemblyName System.Windows.Forms; " +
    "$s=[System.Windows.Forms.Screen]::PrimaryScreen; " +
    "[pscustomobject]@{boundsWidth=$s.Bounds.Width;boundsHeight=$s.Bounds.Height;" +
    "workWidth=$s.WorkingArea.Width;workHeight=$s.WorkingArea.Height;" +
    "primary=$s.Primary} | ConvertTo-Json -Compress";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  if (r.status === 0 && String(r.stdout || '').trim()) {
    try { _winScreen = JSON.parse(String(r.stdout).trim()); } catch (e) { _winScreen = null; }
  }
  return _winScreen;
}

// ---------- 1. fingerprint / env parity ----------

test('effective FP_* config (process + HKCU Environment) stays on the clean reference identity', () => {
  assert.deepEqual(effectiveFingerprint(process.env), CLEAN_FP,
    'process env must resolve to clean defaults; FP_PARITY=0 or non-legacy FP_* overrides change the fingerprint');
  if (process.platform === 'win32') {
    const hkcu = readHkcuFpEnv();
    if (hkcu !== null) {
      assert.deepEqual(effectiveFingerprint({ ...hkcu }), CLEAN_FP,
        'HKCU Environment FP_* must be empty or legacy values that the code ignores; never FP_PARITY=0/bad overrides');
    }
  }
  // Legacy env left by old helper scripts is ignored as a set.
  assert.deepEqual(effectiveFingerprint({
    FP_UA_VER: '158', FP_SCREEN: '1024x768x892x553', FP_UA_FULL: '158.0.8127.109',
    FP_BLINK: 'availablePointerTypes=1,primaryPointerType=1,availableHoverTypes=1,primaryHoverType=1',
  }), CLEAN_FP, 'legacy FP_* env set is ignored, not applied');
  assert.notDeepEqual(effectiveFingerprint({ FP_PARITY: '0' }), CLEAN_FP,
    'FP_PARITY=0 disables parity and must fail the threshold');
  assert.deepEqual(effectiveFingerprint({ FP_SCREEN: '1024x768x892x553' }), CLEAN_FP,
    'legacy FP_SCREEN alone still triggers the legacy guard and is ignored');
});

test('worker + loginfarm bake in clean fingerprint defaults and legacy-env guard', () => {
  for (const [name, src] of [['worker.js', workerSrc], ['loginfarm.js', loginfarmSrc]]) {
    const c = codeOnly(src);
    assert.match(c, /const FP_DISABLED = process\.env\.FP_PARITY === '0';/, name);
    assert.match(c, /const FP_LEGACY_ENV = process\.env\.FP_UA_VER === '158' \|\| process\.env\.FP_SCREEN === '1024x768x892x553';/, name);
    assert.match(c, /const FP_ENV = FP_LEGACY_ENV \? \{\} : process\.env;/, name);
    assert.match(c, /hc: FP_ENV\.FP_HC \|\| '2'/, name);
    assert.match(c, /dm: FP_ENV\.FP_DM \|\| '4'/, name);
    assert.match(c, /tp: FP_ENV\.FP_TP !== undefined && FP_ENV\.FP_TP !== '' \? FP_ENV\.FP_TP : '0'/, name);
    assert.match(c, /outer: FP_ENV\.FP_OUTER \|\| '900x700'/, name);
    assert.match(c, /screen: FP_ENV\.FP_SCREEN \|\| '1920x1080x884x549'/, name);
    assert.match(c, /uaVer: FP_ENV\.FP_UA_VER \|\| '159'/, name);
    assert.match(c, /uaFull: FP_ENV\.FP_UA_FULL \|\| '159\.0\.8154\.59'/, name);
    assert.match(c, /uaPlatformVer: FP_ENV\.FP_UA_PLATFORM_VER \|\| '12\.0\.0'/, name);
    assert.match(c, /blink: FP_ENV\.FP_BLINK && FP_ENV\.FP_BLINK !== 'availablePointerTypes=1,primaryPointerType=1,availableHoverTypes=1,primaryHoverType=1' \? FP_ENV\.FP_BLINK : ''/, name);
  }
});

test('UA and UA-CH brands match the clean Chrome 159 reference', () => {
  for (const [name, src] of [['worker.js', workerSrc], ['loginfarm.js', loginfarmSrc]]) {
    const c = codeOnly(src);
    assert.ok(/Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\$\{v\}\.0\.0\.0 Safari\/537\.36/.test(c), name + ' UA string');
    assert.ok(/brands: \[\{ brand: 'Google Chrome', version: v \}, \{ brand: 'Not\/A\)Brand', version: '8' \}, \{ brand: 'Chromium', version: v \}\]/.test(c), name + ' brands');
    assert.ok(/fullVersionList: \[\{ brand: 'Google Chrome', version: full \}, \{ brand: 'Not\/A\)Brand', version: '8\.0\.0\.0' \}, \{ brand: 'Chromium', version: full \}\]/.test(c), name + ' fullVersionList');
    assert.match(c, /platformVersion: FP\.uaPlatformVer \|\| '12\.0\.0'/, name);
    assert.match(c, /fullVersion: full, platform: 'Windows'/, name);
    assert.match(c, /acceptLanguage: 'en-US,en', platform: 'Win32'/, name + ' accept-language/platform');
  }
});

// ---------- 2. precheck layout / launch artifacts that broke even admin/SSH ----------

test('precheck worker never uses CDP device-metrics / experimental overrides that break admin runs', () => {
  const c = codeOnly(workerSrc);
  for (const forbidden of [
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setVisibleSize',
    'Emulation.setEmulatedMedia',
    'Browser.setWindowBounds',
    'setDeviceMetricsOverride',
  ]) {
    assert.ok(!c.includes(forbidden), `forbidden experimental override in precheck worker: ${forbidden}`);
  }
  // Deep site-isolation / frame / matchMedia overrides made admin fail 10/10.
  assert.ok(!/IsolateOrigins|site-per-process|site-isolation|--disable-site-isolation-trials/i.test(c),
    'site-isolation experiments must not be present');
  assert.ok(!/--window-position|--headless|--start-fullscreen|--kiosk/i.test(workerSrc),
    'headless/position/fullscreen/kiosk flags must not be added to precheck Chrome');
  // No JS spoofing of inner/visual viewport or DPR; only Screen.prototype and outer getters.
  assert.ok(!/defineProperty\(\s*window\s*,\s*['"](?:innerWidth|innerHeight|devicePixelRatio)['"]/.test(c),
    'do not spoof innerWidth/innerHeight/devicePixelRatio');
  assert.ok(!/visualViewport/.test(c), 'do not override visualViewport');
});

test('precheck worker keeps screen parity via JS and realistic availHeight gap', () => {
  const c = codeOnly(workerSrc);
  assert.match(c, /--window-size=' \+ \(process\.env\.WIN_SIZE \|\| '900,700'\)/);
  const scaleFlags = c.match(/--force-device-scale-factor=/g) || [];
  assert.equal(scaleFlags.length, 1, 'exactly one --force-device-scale-factor flag');
  assert.match(c, /--force-device-scale-factor=1'/);
  assert.ok(!/--force-device-scale-factor=(?!1['"])/.test(c), 'scale factor must be exactly 1');
  assert.match(c, /const availH = Math\.max\(1, p\[1\] - 40\);/);
  assert.match(c, /Object\.defineProperty\(Screen\.prototype,'width'/);
  assert.match(c, /Object\.defineProperty\(Screen\.prototype,'height'/);
  assert.match(c, /Object\.defineProperty\(Screen\.prototype,'availWidth'/);
  assert.match(c, /Object\.defineProperty\(Screen\.prototype,'availHeight'/);
  assert.match(workerSrc, /Object\.defineProperty\(Screen\.prototype,'availHeight',\{get:function\(\)\{return \$\{availH\};\},configurable:true\}\)/);
  assert.match(workerSrc, /dpr:devicePixelRatio/);
  assert.match(workerSrc, /aw:screen\.availWidth,ah:screen\.availHeight,dpr:devicePixelRatio,iw:innerWidth,ih:innerHeight,ow:outerWidth,oh:outerHeight/);
  assert.match(workerSrc, /rec\(\{ event: 'fp', info: fpNow \}\)/);
  // Canvas/WebGL/fonts untouched; no spoof of matchMedia pointer/hover.
  assert.ok(!/matchMedia\s*=\s*function/.test(c), 'do not override matchMedia');
  assert.ok(!/prefers-color-scheme.*get/.test(c), 'do not force dark/light via JS');
});

test('precheck launch flags preserve headful 900x700 layout, timer/focus and bandwidth guards', () => {
  const c = codeOnly(workerSrc);
  for (const flag of [
    "'--no-first-run'", "'--no-default-browser-check'", "'--disable-blink-features=AutomationControlled'",
    "'--disable-quic'", "'--force-webrtc-ip-handling-policy=disable_non_proxied_udp'",
    "'--force-device-scale-factor=1'", "'--disable-background-timer-throttling'",
    "'--disable-backgrounding-occluded-windows'", "'--disable-renderer-backgrounding'",
  ]) assert.ok(c.includes(flag), `missing launch flag ${flag}`);
  assert.ok(c.includes("'--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,Prerender2,SpeculationRulesPrefetch'"));
  assert.match(c, /--blink-settings=' \+ \(\(FP_DISABLED \|\| !FP\.blink\) \? 'imagesEnabled=false' : `imagesEnabled=false,\$\{FP\.blink\}`\)/);
  assert.match(c, /--disable-remote-fonts/);
  assert.match(c, /--disk-cache-dir=/);
  assert.match(c, /--proxy-server=http:\/\/127\.0\.0\.1:/);
  assert.match(c, /--remote-debugging-port=/);
  assert.match(c, /rec\(\{ event: 'bw', noMedia: NO_MEDIA, blockUrls: BLOCK_URLS\.length/);
  // Disk guard: <2GB free aborts rather than silently stalling.
  assert.match(c, /freeGB < 2.*event: 'abort', why: 'disk'/s);
});

test('default Chrome path is branded Chrome, never Chrome for Testing/headless', () => {
  for (const [name, src] of [['worker.js', workerSrc], ['loginfarm.js', loginfarmSrc]]) {
    const c = codeOnly(src);
    assert.match(c, /Program Files[\\/]+Google[\\/]+Chrome[\\/]+Application[\\/]+chrome\.exe/, name + ' branded Chrome default');
    assert.ok(!/process\.env\.CHROME \|\| '[^']*(?:chrome-win|chrome-headless|playwright|testing)/i.test(c), name + ' CfT default');
  }
  if (process.env.CHROME) {
    assert.ok(!/(chrome-win|chrome-for-testing|chrome-headless-shell|ms-playwright|chrome-headless)/i.test(process.env.CHROME),
      `CHROME=${process.env.CHROME} points to Chrome for Testing/headless, not branded Chrome`);
  }
});

test('timezone and locale follow the exit, never the host clock', () => {
  const w = codeOnly(workerSrc);
  assert.match(w, /Emulation\.setTimezoneOverride', \{ timezoneId: process\.env\.TZID \}/);
  assert.match(w, /Emulation\.setLocaleOverride', \{ locale: process\.env\.LOCALE \}/);
  const r = codeOnly(runSrc);
  assert.match(r, /TZID: session\.tz \|\| process\.env\.PRE_TZID \|\| 'America\/Chicago'/);
  assert.match(r, /LOCALE: process\.env\.PRE_LOCALE \|\| 'en-US'/);
  // probeExit only accepts US IPv4 residential exits with a US timezone.
  assert.match(r, /String\(j\.countryCode \|\| ''\)\.toUpperCase\(\) === 'US'/);
  assert.ok(runSrc.includes('j.timezone && /^(America|Pacific\\/Honolulu)\\//.test(String(j.timezone))'), 'probeExit US timezone guard');
  assert.match(r, /j\.hosting !== true && j\.proxy !== true/);
  assert.match(r, /IPV4_RE\.test\(String\(j\.query \|\| ''\)\)/);
});

// ---------- 3. auth/hydration/token magic-link triggers ----------

test('hydration gate and self-rendered hCaptcha widget stay intact', () => {
  const w = codeOnly(workerSrc);
  assert.match(w, /document\.getElementById\('ajax-login'\)/);
  assert.match(w, /window\.hcaptcha/);
  assert.match(w, /o\.l > 250000/);
  assert.match(w, /o\.l > 200000 && \/Log In\/i\.test\(o\.t \|\| ''\)/);
  assert.match(w, /lanes\[0\]\.base \+ '\/login\/'/);
  assert.ok(w.includes("if (!ddok) { rec({ event: 'abort', why: 'dd' }); chrome.kill(); relay.close(); return; }"), 'ddok fail must abort before POST');
  assert.match(w, /for \(let k = 0; k < 100; k\+\+\) \{\s*await sleep\(500\);/);
  assert.match(w, /for \(let k = 0; k < \(keep \? 4 : 30\); k\+\+\) \{\s*await sleep\(500\);/);
  assert.match(w, /d\.id='__fcap'; d\.style\.display='none'/);
  assert.match(w, /window\.hcaptcha\.render\(d,\{sitekey:'\$\{SITEKEY\}',size:'invisible'/);
  assert.match(w, /for \(let k = 0; k < 14; k\+\+\) \{\s*const r = await oneArm\(lane\);/);
  assert.match(w, /if \(r !== 'no-api' && String\(r\)\.indexOf\('err'\) !== 0\) return r;/);
  assert.ok(!/rqdata/i.test(codeOnly(workerSrc)), 'do not add rqdata handling (superseded dead end)');
});

test('mint resets before execute, fails fast on callbacks, allows >=12s first mint, never POSTs empty token', () => {
  const w = codeOnly(workerSrc);
  const mintStart = w.indexOf('const mint = async lane');
  const mintEnd = w.indexOf('const csrfOf', mintStart);
  assert.ok(mintStart > 0 && mintEnd > mintStart);
  const mint = w.slice(mintStart, mintEnd);
  assert.ok(mint.includes("window.hcaptcha.reset(w)"), 'reset before execute');
  assert.ok(mint.includes('var ep=window.hcaptcha.execute(w);'));
  assert.ok(mint.indexOf('window.hcaptcha.reset(w)') < mint.indexOf('window.hcaptcha.execute(w)'), 'reset must precede execute');
  assert.match(mint, /ep\.then\(function\(d\)\{ if\(d && d\.response\) window\.__fcTok=d\.response; \}\)\.catch\(function\(e\)\{ window\.__hcErr=/);
  assert.ok(mint.includes('else if(window.__hcErr){ clearInterval(iv); fin(\'\'); }'));
  assert.ok(mint.includes('else if(n>60){ clearInterval(iv); fin(\'\'); }'));
  assert.match(mint, /\},200\);/);
  assert.ok(!/n\s*>\s*(?:35|40|50)\b/.test(mint), 'mint cap must stay >= 12s (n>60 at 200ms)');
  assert.ok(!workerSrc.includes('__fcErr'), 'page-global __fcErr is soft-blocked by Yelp/DataDome; use __hcErr');
  // Widget callbacks must all exist.
  const renderStart = w.indexOf('window.hcaptcha.render(d,{sitekey:');
  assert.ok(renderStart > 0);
  const render = w.slice(renderStart, renderStart + 400);
  for (const cb of ["callback:function(t)", "'error-callback':function()", "'expired-callback':function()", "'timeout-callback':function()"]) {
    assert.ok(render.includes(cb), `missing hCaptcha callback ${cb}`);
  }
  // Empty token guard must run before any POST/rate counter increments.
  const guardIdx = w.indexOf('if (!tok) {');
  const postIdx = w.indexOf('posted++; lane.posted++;');
  assert.ok(guardIdx > 0 && postIdx > guardIdx, 'tok fail must happen before spending a POST');
  // Fresh token per POST on the same lane/page; correct POST field and headers.
  assert.match(w, /b\.set\('hcaptcha_response', /);
  assert.ok(!/b\.set\('h-captcha-response'/.test(w), 'POST field must be hcaptcha_response underscore');
  assert.match(w, /headers:\{'Content-Type':'application\/x-www-form-urlencoded','X-Requested-With':'XMLHttpRequest'\}/);
  assert.match(w, /credentials:'include'/);
  assert.match(w, /if \(!tok\) \{\s*tokFail\+\+;/s);
});

test('response taxonomy: route noise, 2FA/magic link, bad password, unable, 403/429/407', () => {
  const { classifyLoginResponse } = require('../src/browser/loginfarm');
  // Playbook taxonomy + current precheck behavior.
  assert.equal(classifyLoginResponse({
    status: 200, text: 'We had some trouble sending a login link to user@example.com.', js: { success: false },
  }), 'noise', 'trouble sending a login link is route/delivery noise, not device 2FA');
  assert.equal(classifyLoginResponse({
    status: 200, text: "We need to confirm it's really you. We've sent an email with a login link.", js: { success: false },
  }), 'link');
  assert.equal(classifyLoginResponse({
    status: 200, text: "We need to confirm it's really you.", js: { success: false },
  }), 'link');
  assert.equal(classifyLoginResponse({
    status: 200, text: 'The email address or password you entered is incorrect.',
    js: { success: false, error_fields: ['password'], require_link: true, magic_link: true },
  }), 'badpass', 'error_fields=password wins over require_link/magic_link');
  assert.equal(classifyLoginResponse({
    status: 200, text: 'Please try again.', js: { success: false, require_link: true, magic_link: true },
  }), 'link');
  assert.equal(classifyLoginResponse({
    status: 200, text: "We're unable to log you in right now.", js: { success: false },
  }), 'unable');
  assert.equal(classifyLoginResponse({ status: 200, text: 'This account has been closed.', js: { success: false } }), 'closed');
  assert.equal(classifyLoginResponse({ status: 429, text: '', js: null }), 'r429');
  assert.equal(classifyLoginResponse({ status: 403, text: '', js: null }), 'block');

  const w = codeOnly(workerSrc);
  assert.ok(w.includes("const POST_PATH = process.env.POST_PATH || '/login/%6E%65%77%61%6A%61%78';"), 'default POST path stays percent-encoded');
  assert.match(w, /let isSuccess = !!\(js && js\.success === true\);/);
  assert.match(w, /const isMagicNoise = \/sending a \(login\|magic\) link\/i\.test\(text\);/);
  assert.match(w, /const isLinkDevice = !isInvalid && !isMagicNoise && \(\/confirm it'\?s really you\|sent an email with a login link\|login_two_factor\/i\.test\(text\)\);/);
  assert.match(w, /const isLinkDelivery = !isInvalid && !isMagicNoise && \(\/trouble sending a login link\/i\.test\(text\)\);/);
  assert.match(w, /const isLink = !isInvalid && \(isLinkDevice \|\| isLinkDelivery \|\| !!\(js && \(js\.require_link \|\| js\.magic_link\) && !isSuccess\) \|\| \(\/login link\|magic link\|confirm it\/i\.test\(text\) && !isMagicNoise\)\);/);
  assert.match(w, /const isInvalid = !!\(js && js\.error_fields && js\.error_fields\.indexOf\('password'\) >= 0 && \/incorrect\/i\.test\(text\)\);/);
  assert.match(w, /const isUnable = \/unable to log you in\/i\.test\(text\);/);
  assert.match(w, /const isClosed = \/has been closed\/i\.test\(text\);/);
  assert.ok(w.indexOf('if (isMagicNoise) {') < w.indexOf('const isLinkDevice'), 'route noise checked before link classification');
  // 403/407 drop the session; 429 pauses; 404 falls back to canonical.
  assert.match(w, /if \(r\.status === 429\) \{/);
  assert.match(w, /if \(r\.status === 404 && postPath !== '\/login\/newajax'\) \{/);
  assert.match(w, /if \(r\.status === 403 \|\| r\.status === 407\) \{/);
  assert.match(w, /blocked = true;/);
  // Success requires verified session: /profile 200 + zss length >= 20.
  assert.match(w, /const verified = !!\(isSuccess && profileStatus === 200 && zssLen >= 20\);/);
});

// ---------- 4. precheck canary / fast probe / burn gates / retry / providers ----------

test('synthetic canary is fresh per run, prepended first, never a real ledger account', () => {
  const r = codeOnly(runSrc);
  assert.match(r, /email: `precheck-probe-\$\{crypto\.randomBytes\(6\)\.toString\('hex'\)\}@example\.invalid`/);
  assert.match(r, /pass: `Px\$\{crypto\.randomBytes\(9\)\.toString\('hex'\)\}`/);
  assert.match(r, /synthetic: true/);
  assert.match(r, /if \(canary\) lines\.unshift\(`\$\{canary\.email\}:\$\{canary\.pass\}`\);/);
  assert.match(r, /canaryFirst: !!j\.hasCanary/);
  assert.match(r, /CANARY_FIRST: canaryFirst \? '1' : '0'/);
  // Never read a ledger account as canary / never use a fixed real email.
  assert.ok(!/readFileSync\([^)]*canary/i.test(r));
  assert.ok(!/@(?!example\.invalid)[a-z0-9.-]+\.[a-z]{2,}/i.test(r.match(/precheck-probe-[^`]*/)?.[0] || ''));
  // Stale running runs are cleaned at start.
  assert.match(r, /UPDATE precheck_runs SET status='stopped', updated_at=\? WHERE status='running'/);
});

test('canary gate: byEmail ignores event rows; only invalid/valid/closed are clean; burned sessions keep rows', () => {
  const r = codeOnly(runSrc);
  assert.match(r, /if \(!r \|\| r\.event \|\| !r\.email \|\| r\.i == null\) continue;/);
  assert.match(r, /const CANARY_CLEAN_VERDICTS = new Set\(\['invalid', 'valid', 'closed'\]\);/);
  assert.match(r, /const canaryBurned = !canary \? false : !CANARY_CLEAN_VERDICTS\.has\(canaryVerdict\);/);
  assert.match(r, /const canaryClean = !canary \|\| CANARY_CLEAN_VERDICTS\.has\(canaryVerdict\);/);
  const w = codeOnly(workerSrc);
  assert.match(w, /rec\(\{ event: 'row_unresolved', at: i \+ 1, email: c\.email, why: 'route' \}\);/);
  assert.ok(w.includes('if (CANARY_FIRST && i === 0) {'));
  // Canary burn path must continue before any real-row attempt bookkeeping.
  const burnBlock = r.slice(r.indexOf('if (!canaryClean) {'), r.indexOf('if (blockedSummary)'));
  assert.ok(burnBlock.includes('continue;'), 'burned canary must requeue same pending rows on a fresh exit');
  assert.ok(burnBlock.includes('new Map(res.attempts)'), 'attempt counters must be preserved on canary burn');
  assert.ok(burnBlock.includes('null, false, null'), 'next job must take a fresh exit, not reuse the burned one');
  // Only invalid/closed may mark accounts dead; link/unable/error never do.
  assert.match(r, /if \(\(row\.verdict === 'invalid' \|\| row\.verdict === 'closed'\) && row\.pass\)/);
  // link/unable/error rows are requeued until maxAttempts, then finalized without becoming invalid.
  assert.match(r, /if \(verdict === 'link_device'\) \{\s*if \(attempt < maxAttempts\) \{ rowsRequeued\+\+; pushRetry\(\{ \.\.\.cred, attempts: attempt \}, true\); \}\s*else finalize\(\{ \.\.\.base, verdict: 'link', code: 'LINK_DEVICE_EXHAUSTED' \}\);/);
  assert.match(r, /if \(verdict === 'link_delivery'\) \{/);
  assert.match(r, /if \(verdict === 'unable'\) \{/);
  assert.match(r, /else finalize\(\{ \.\.\.base, verdict: 'error', code \}\);/);
  assert.match(r, /const verdictComplete = allRows\.length === sel\.selected\.length && definitive === sel\.selected\.length;/);
});

test('sanitizeVerdict maps every magic-link outcome to a non-clean verdict', () => {
  const { sanitizeVerdict } = require('../src/precheck/run');
  const clean = new Set(['invalid', 'valid', 'closed']);
  const cases = [
    [{ link: true }, 'link_device'],
    [{ link: true, linkKind: 'delivery' }, 'link_delivery'],
    [{ unable: true }, 'unable'],
    [{}, 'error'],
    [{ verdict: 'link', validated: true }, 'link_device'],
    [{ verdict: 'valid', success: false }, 'error'],
    [{ validated: true }, 'invalid'],
    [{ closed: true }, 'closed'],
    [{ success: true }, 'valid'],
  ];
  for (const [row, want] of cases) {
    const got = sanitizeVerdict(row);
    assert.equal(got, want, JSON.stringify(row));
    if (row.link || row.unable || !row.validated && !row.closed && !row.success) {
      assert.ok(!clean.has(got), `magic-link outcome must never be treated as clean: ${got}`);
    }
  }
});

test('fast canary path probe is single-shot; canonical budget aborts and rotates exit', () => {
  const w = codeOnly(workerSrc);
  assert.ok(w.includes("rec({ event: 'canary_path_probe'"));
  assert.match(w, /if \(!canaryTriedCanonical && postPath !== '\/login\/newajax'\) \{\s*canaryTriedCanonical = true;/);
  const probe = w.slice(w.indexOf('if (!canaryTriedCanonical'), w.indexOf('unresolved++;\n          rec({ event: \'row_unresolved\''));
  assert.ok(probe.includes("rec({ event: 'canary_path_probe', at: i + 1, from: postPath })"));
  assert.ok(probe.includes("postPath = '/login/newajax'"));
  assert.ok(probe.includes('paceRate = 14'));
  assert.ok(probe.includes('budget = Math.min(budget, 30)'));
  assert.ok(probe.includes('noiseReloaded = false'));
  assert.ok(probe.includes('att = -1'));
  assert.ok(probe.includes('continue;'));
  // Canonical budget: 30 POST/IP cap ends the session as blocked canonical_budget.
  assert.match(w, /if \(postPath === '\/login\/newajax'\) \{ abandonReason = 'canonical_budget'; blocked = true; \}/);
  // CANARY_FIRST route noise: reject as canary_route_noise, blocked, after max 2 POSTs.
  assert.match(w, /abandonReason = 'canary_route_noise';\s*blocked = true;\s*break;/);
  // Real-row route noise still falls back to canonical in place, preserving row via att=-1.
  assert.match(w, /rec\(\{ event: 'path_fallback', at: i \+ 1, from: postPath, reason: 'route_noise' \}\);/);
  // Fast canary must not enter the retry/reload loop before the single probe.
  const firstCanary = w.indexOf('if (CANARY_FIRST && i === 0) {');
  const retryRoute = w.indexOf("rec({ event: 'retry_route'");
  assert.ok(firstCanary > 0 && retryRoute > firstCanary, 'canary fast-probe must run before retry_route');
  assert.ok(w.indexOf("if (!noiseReloaded) {") > retryRoute, 'canary must not reach reload_noise before probing canonical');
});

test('burn gates use real decisions (not posted), keep magic-link rows requeued, and keep reuse guarded', () => {
  const w = codeOnly(workerSrc);
  assert.match(w, /const outcome = isSuccess \? 'valid' : isClosed \? 'closed' : isInvalid \? 'invalid' : isLinkDevice \? 'link_device' : isLinkDelivery \? 'link_delivery' : isUnable \? 'unable' : 'unknown';/);
  assert.match(w, /recentOutcomes\.push\(outcome\);/);
  assert.match(w, /if \(recentOutcomes\.length > 30\) recentOutcomes\.shift\(\);/);
  assert.match(w, /if \(!\(isInvalid \|\| isSuccess \|\| isClosed\)\) burn = 'canary_not_clean';/);
  assert.match(w, /else if \(comparisons === 0 && decisions >= 2 && deviceLinks >= 2\) \{\s*burn = 'no_comparison_link2';/);
  assert.match(w, /else if \(posted >= 4 && posted <= 30 && comparisons === 0 && \(linkDevice \+ unable\) >= 3\) \{\s*burn = 'early_no_comparison';/);
  assert.match(w, /else if \(decisions >= 5 && deviceLinks \/ decisions >= 0\.6\) \{\s*burn = 'link_ratio';/);
  assert.match(w, /else if \(linkStreak >= 4\) \{\s*burn = 'link_streak';/);
  // Old posted-based gates must not return.
  assert.ok(!/posted\s*<=\s*2[^\n]*linkDevice/.test(w));
  assert.ok(!/posted\s*<=\s*6[^\n]*linkDevice/.test(w));
  assert.ok(!/posted\s*>=\s*4\s*&&\s*posted\s*<=\s*12/.test(w));
  assert.ok(!/recentOutcomes\.length\s*>=\s*12/.test(w));
  const r = codeOnly(runSrc);
  assert.match(r, /const reuseSession = !blockedSummary && res\.code === 0;/);
  assert.match(r, /const MAX_SESSION_BURNS = Math\.max\(5, Number\(opts\.maxSessionBurns \|\| 30\)\);/);
  // Timeout floor and provider defaults.
  assert.match(codeOnly(contextSrc), /if \(parsed\.cmd === 'precheck'\) return Math\.max\(1200000, v\);/);
  assert.match(codeOnly(contextSrc), /Math\.max\(Number\(cfg\.timeouts\.commandMs \|\| 120000\), 1200000, computed\)/);
  assert.match(codeOnly(commandsSrc), /provider: f\.provider \|\| 'auto'/);
});

test('SocksNode stays the default clean pool and sticky session tokens rotate per exit', async () => {
  const { makeSession } = require('../src/precheck/run');
  const r = codeOnly(runSrc);
  assert.match(r, /const explicit = String\(opts\.provider \|\| process\.env\.PRECHECK_PROVIDER \|\| 'auto'\)\.toLowerCase\(\);/);
  assert.match(r, /if \(explicit === 'socksnode' \|\| proxiesApi\.readKey\(ctx\.cfg\)\) \{/);
  assert.match(r, /protocol: 'http', country: 'us', session: 'sticky',\s*minutes: 60, count: 1, label: 'precheck'/);
  assert.match(r, /const SOCKS_HOST = 'global\.socksnode\.com';/);
  assert.match(r, /const SOCKS_PORT = 10000;/);
  assert.match(r, /precheck_socksnode_fallback/);

  const tpl = {
    type: 'socksnode', host: 'global.socksnode.com', port: 10000,
    username: 'user-country-us-session-aaaaaaaa-lifetime-60', password: 'pw',
  };
  const a = makeSession(tpl);
  const b = makeSession(tpl);
  assert.match(a.user, /^user-country-us-session-[0-9a-f]{8}-lifetime-60$/);
  assert.match(b.user, /^user-country-us-session-[0-9a-f]{8}-lifetime-60$/);
  assert.notEqual(a.user, b.user, 'each exit gets a fresh sticky session token');
  assert.equal(a.pass, 'pw');
  assert.equal(a.host, 'global.socksnode.com');
  assert.equal(a.port, 10000);
  assert.match(a.ref, /^socksnode:10000:[0-9a-f]{8}$/);

  const g = makeSession({ username: 'geonode_x', password: 'pw' });
  assert.equal(g.host, 'us.proxy.geonode.io');
  assert.equal(g.port, 10000);
  assert.match(g.user, /^geonode_x-country-us-session-[0-9a-f]{8}-lifetime-30$/);
  assert.match(g.ref, /^geonode-us:10000:[0-9a-f]{8}$/);
});

// ---------- 5. live environment / layout threshold ----------

test('current Windows desktop has a >= 900x700 work area (no 800x600 / WinDisc clamp)', { skip: process.platform !== 'win32' }, () => {
  const s = readWindowsScreen();
  assert.ok(s, 'could not query System.Windows.Forms.Screen');
  assert.ok(s.workWidth >= 900 && s.workHeight >= 700,
    `desktop working area ${s.workWidth}x${s.workHeight} is too small for the 900x700 parity window; ` +
    'connect the session (console/RDP) at >= 1024x768 (ideally 1920x1080 at 100% scaling) before running precheck');
});

test('live branded Chrome with worker flags reports exact magic-link-safe fingerprint', { skip: process.platform !== 'win32', timeout: 60000 }, async () => {
  const chromePath = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.ok(fs.existsSync(chromePath), `branded Chrome not found at ${chromePath}`);
  assert.ok(!/(chrome-win|chrome-for-testing|chrome-headless-shell|ms-playwright|chrome-headless)/i.test(chromePath),
    `CHROME=${chromePath} is Chrome for Testing/headless, not branded Chrome`);

  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'magic-link-probe-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>magic-link-probe</title></head><body>probe</body></html>');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const httpPort = server.address().port;

  const flags = [
    '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled',
    '--window-size=900,700', '--lang=en-US', '--user-data-dir=' + udd,
    '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--force-device-scale-factor=1',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,Prerender2,SpeculationRulesPrefetch',
    '--blink-settings=imagesEnabled=false', '--disable-remote-fonts',
    '--remote-debugging-port=0', 'about:blank',
  ];
  const chrome = spawn(chromePath, flags, { stdio: 'ignore', windowsHide: true });
  let ws = null;
  try {
    const portFile = path.join(udd, 'DevToolsActivePort');
    let cdpPort = 0;
    for (let i = 0; i < 150; i++) {
      if (fs.existsSync(portFile)) {
        const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (lines[0]) { cdpPort = Number(lines[0]); break; }
      }
      await sleep(100);
    }
    assert.ok(cdpPort > 0, 'Chrome did not publish DevToolsActivePort');
    let ver = null;
    for (let i = 0; i < 50 && !ver; i++) {
      try { ver = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json(); } catch (e) { await sleep(100); }
    }
    assert.ok(ver && ver.webSocketDebuggerUrl, 'Chrome CDP endpoint unavailable');
    ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
    });
    let id = 0;
    const pend = new Map();
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.id && pend.has(m.id)) {
        const p = pend.get(m.id); pend.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error('CDP error: ' + JSON.stringify(m.error)));
        else p.resolve(m.result || m);
      }
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const mid = ++id;
      const timer = setTimeout(() => { pend.delete(mid); reject(new Error('CDP timeout: ' + method)); }, 15000);
      pend.set(mid, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    let target = null;
    for (let i = 0; i < 60 && !target; i++) {
      const t = await send('Target.getTargets');
      target = (t.targetInfos || []).find(x => x.type === 'page') || null;
      if (!target) await sleep(100);
    }
    assert.ok(target, 'Chrome page target not found');
    const att = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sid = att.sessionId;
    assert.ok(sid, 'CDP attach failed');
    await send('Page.enable', {}, sid);
    await send('Network.enable', {}, sid);
    await send('Emulation.setTimezoneOverride', { timezoneId: 'America/Chicago' }, sid);
    await send('Emulation.setLocaleOverride', { locale: 'en-US' }, sid);
    await send('Network.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      acceptLanguage: 'en-US,en', platform: 'Win32',
      userAgentMetadata: {
        brands: [{ brand: 'Google Chrome', version: '159' }, { brand: 'Not/A)Brand', version: '8' }, { brand: 'Chromium', version: '159' }],
        fullVersionList: [{ brand: 'Google Chrome', version: '159.0.8154.59' }, { brand: 'Not/A)Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: '159.0.8154.59' }],
        fullVersion: '159.0.8154.59', platform: 'Windows', platformVersion: '12.0.0',
        architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
      },
    }, sid);
    const fpScript = [
      "try{Object.defineProperty(Screen.prototype,'width',{get:function(){return 1920;},configurable:true});Object.defineProperty(Screen.prototype,'height',{get:function(){return 1080;},configurable:true});Object.defineProperty(Screen.prototype,'availWidth',{get:function(){return 1920;},configurable:true});Object.defineProperty(Screen.prototype,'availHeight',{get:function(){return 1040;},configurable:true});}catch(e){}",
      "try{Object.defineProperty(Navigator.prototype,'hardwareConcurrency',{get:function(){return 2;},configurable:true});}catch(e){}",
      "try{Object.defineProperty(Navigator.prototype,'deviceMemory',{get:function(){return 4;},configurable:true});}catch(e){}",
      "try{Object.defineProperty(Navigator.prototype,'maxTouchPoints',{get:function(){return 0;},configurable:true});}catch(e){}",
      "try{Object.defineProperty(window,'outerWidth',{get:function(){return 900;},configurable:true});Object.defineProperty(window,'outerHeight',{get:function(){return 700;},configurable:true});}catch(e){}",
    ].join('');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: fpScript }, sid);
    await send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` }, sid);
    await sleep(1200);
    const expr = `(async function(){
      var fp={hc:navigator.hardwareConcurrency,dm:navigator.deviceMemory,tp:navigator.maxTouchPoints,
        sw:screen.width,sh:screen.height,aw:screen.availWidth,ah:screen.availHeight,
        dpr:devicePixelRatio,iw:innerWidth,ih:innerHeight,ow:outerWidth,oh:outerHeight,
        ptr:matchMedia('(pointer:none)').matches,hv:matchMedia('(hover:none)').matches,
        dark:matchMedia('(prefers-color-scheme: dark)').matches};
      var he=null, brands=null;
      try{ if(navigator.userAgentData){ brands=navigator.userAgentData.brands; he=await navigator.userAgentData.getHighEntropyValues(['platformVersion','fullVersionList','uaFullVersion','architecture','bitness','model','mobile','platform','wow64']); } }catch(e){}
      return JSON.stringify({fp:fp,ua:navigator.userAgent,lang:navigator.language,
        tz:Intl.DateTimeFormat().resolvedOptions().timeZone,brands:brands,he:he});
    })()`;
    const evalRes = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
    assert.ok(!evalRes.exceptionDetails, 'probe evaluation failed: ' + JSON.stringify(evalRes.exceptionDetails));
    const out = JSON.parse(evalRes.result.value);

    assert.deepEqual(out.fp, {
      hc: 2, dm: 4, tp: 0,
      sw: 1920, sh: 1080, aw: 1920, ah: 1040,
      dpr: 1, iw: 884, ih: 549, ow: 900, oh: 700,
      ptr: false, hv: false, dark: false,
    }, 'live Chrome fingerprint differs from the clean-reference parity (window clamped, DPR != 1, or host theme/pointer mismatch)');

    assert.equal(out.ua, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36');
    assert.equal(out.lang, 'en-US');
    assert.equal(out.tz, 'America/Chicago', 'browser clock/timezone must follow the exit override');
    assert.ok(Array.isArray(out.brands), 'navigator.userAgentData.brands missing');
    assert.deepEqual(out.brands.map(b => [b.brand, b.version]), [
      ['Google Chrome', '159'], ['Not/A)Brand', '8'], ['Chromium', '159'],
    ]);
    assert.ok(out.he, 'highEntropyValues missing');
    assert.equal(out.he.platformVersion, '12.0.0');
    assert.equal(out.he.uaFullVersion, '159.0.8154.59');
    assert.equal(out.he.platform, 'Windows');
    assert.equal(out.he.architecture, 'x86');
    assert.equal(out.he.bitness, '64');
    assert.equal(out.he.wow64, false);
    assert.equal(out.he.mobile, false);
    assert.deepEqual(out.he.fullVersionList.map(b => [b.brand, b.version]), [
      ['Google Chrome', '159.0.8154.59'], ['Not/A)Brand', '8.0.0.0'], ['Chromium', '159.0.8154.59'],
    ]);
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    try { chrome.kill(); } catch (e) {}
    if (process.platform === 'win32' && chrome.pid) {
      try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch (e) {}
    }
    await sleep(500);
    try { server.close(); } catch (e) {}
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(udd, { recursive: true, force: true }); break; } catch (e) { await sleep(300); }
    }
  }
});
