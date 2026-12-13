'use strict';
// Multi-provider proxy formats + Sheet OAuth diagnostics. 100% offline: the
// OAuth exchange is driven by a fake fetch, doctor runs on a throwaway data dir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { ProxyPool, parseProxyLine, parseProxies, parseProxyGeo } = require('../src/state/proxies');
const { proxyToUrl } = require('../src/net/proxyUrl');
const { tmpDir, runCli } = require('./helpers');

const line = s => parseProxyLine(s);

test('SocksNode username still parses country/state/session', () => {
  const px = line('global.socksnode.com:10000:user-country-us-state-virginia-asn-22773-session-e054f4fc-lifetime-60:pw');
  const geo = parseProxyGeo(px);
  assert.equal(px.host, 'global.socksnode.com');
  assert.equal(geo.country, 'us');
  assert.equal(geo.state, 'virginia');
  assert.equal(geo.session, 'e054f4fc');
});

test('BrightData / Oxylabs / Decodo state tokens all canonicalize to the full name', () => {
  const bright = parseProxyGeo(line('brd.superproxy.io:33335:brd-customer-hl_1-zone-z-country-us-state-va-session-x9:pw'));
  assert.equal(bright.state, 'virginia');
  assert.equal(bright.session, 'x9');

  const oxy = parseProxyGeo(line('pr.oxylabs.io:7777:customer-u-cc-us-st-virginia-sessid-abc:pw'));
  assert.equal(oxy.country, 'us');
  assert.equal(oxy.state, 'virginia');
  assert.equal(oxy.session, 'abc');

  const decodo = parseProxyGeo(line('gate.decodo.com:7000:user-zone-z-region-va-sid-42:pw'));
  assert.equal(decodo.state, 'virginia');
  assert.equal(decodo.session, '42');

  const twoWord = parseProxyGeo(line('h.example.net:8000:u-country-us-state-new_york-session-1:pw'));
  assert.equal(twoWord.state, 'new york');
});

test('static ISP line keeps its metadata out of the socket URL', () => {
  const raw = 'http://user:pass@1.2.3.4:8080#state=virginia&city=norfolk&session=isp1';
  const px = line(raw);
  assert.equal(px.host, '1.2.3.4');
  assert.equal(px.port, 8080);
  assert.equal(px.u, 'user', 'fragment must not leak into the username');
  assert.equal(px.p, 'pass');
  const url = proxyToUrl(px);
  assert.ok(!url.includes('#'), `socket URL must not carry a fragment: ${url}`);
  const geo = parseProxyGeo(px);
  assert.equal(geo.state, 'virginia');
  assert.equal(geo.city, 'norfolk');
  assert.equal(geo.session, 'isp1');
  assert.equal(geo.source, 'meta');
});

test('a query-style geo tag is accepted and stripped too', () => {
  const px = line('1.2.3.4:8080:user:pass?geo_state=va&session=s1');
  assert.equal(px.u, 'user');
  assert.equal(px.p, 'pass');
  assert.equal(parseProxyGeo(px).state, 'virginia');
});

test('pick() never appends a session suffix to a static or pinned-session line', () => {
  const staticPool = new ProxyPool({ items: parseProxies('http://user:pass@1.2.3.4:8080#state=virginia&session=isp1') });
  const picked = staticPool.pick({ ttl: 60 });
  assert.equal(picked.u, 'user', 'static ISP must keep the credential byte-for-byte');

  const pinnedPool = new ProxyPool({ items: parseProxies('h.example.net:8000:u-country-us-state-va-session-fixed-1:pw') });
  assert.equal(pinnedPool.pick().u, 'u-country-us-state-va-session-fixed-1');

  // Legacy Oxylabs `user:pass` still uses the rotating city-session suffix.
  const legacy = new ProxyPool({ items: parseProxies('user:pass') });
  const rotated = legacy.pick({ city: 'Norfolk', ttl: 60 });
  assert.ok(rotated.u.startsWith('user'), rotated.u);
  assert.ok(/-sessid-[0-9a-f]{8}-sesstime-60$/.test(rotated.u), rotated.u);
});

test('pickSameGeo finds the static ISP exit by its #state tag', () => {
  const pool = new ProxyPool({
    items: parseProxies([
      'http://u1:p1@1.2.3.4:8080#state=virginia&session=a',
      'http://u2:p2@5.6.7.8:8080#state=oregon&session=b',
      'h.example.net:8000:u3-country-us-state-va-session-c:p3',
    ].join('\n')),
  });
  const hit = pool.pickSameGeo({ state: 'virginia' });
  assert.ok(hit, 'expected a Virginia exit');
  assert.ok(['1.2.3.4', 'h.example.net'].includes(hit.host));
  assert.equal(pool.pickSameGeo({ state: 'texas' }), null);
});

test('summary()/stats() expose the detected state per exit', () => {
  const pool = new ProxyPool({ items: parseProxies([
    'http://u:p@1.2.3.4:8080#state=va',
    'h.example.net:8000:u2-country-us-state-oregon-session-z:pw',
    'h.example.net:8000:u3-country-us-session-y:pw',
  ].join('\n')) });
  assert.deepEqual(pool.summary().byState, { virginia: 1, oregon: 1 });
  const rows = pool.stats();
  assert.equal(rows[0].state, 'virginia');
  assert.equal(rows[0].geoSource, 'meta');
  assert.equal(rows[1].state, 'oregon');
  assert.equal(rows[2].state, null, 'country-only exit has no state');
});

test('getAccessToken signs a JWT that verifies with the account public key', async () => {
  const { getAccessToken } = require('../src/ops/sheetSync');
  const crypto = require('crypto');
  const dir = tmpDir('sheet-jwt');
  const credFile = path.join(dir, 'creds.json');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(credFile, JSON.stringify({
    client_email: 'svc@project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }));
  let assertion = null;
  const token = await getAccessToken({ credentialsFile: credFile }, async (url, opts) => {
    assertion = new URLSearchParams(String(opts.body)).get('assertion');
    return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
  });
  assert.equal(token, 'tok');
  const [h, c, s] = String(assertion).split('.');
  assert.equal(s.length > 300, true, 'signature must be the raw RS256 bytes, base64url-encoded');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url'));
  assert.equal(ok, true, 'JWT signature must verify (regression: base64 string re-encoded as utf8)');
});

test('sheet OAuth 400 invalid_grant becomes a CONFIG_ERROR with the client_email and key path', async () => {
  const { getAccessToken } = require('../src/ops/sheetSync');
  const dir = tmpDir('sheet-oauth');
  const credFile = path.join(dir, 'creds.json');
  const key = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(credFile, JSON.stringify({
    client_email: 'svc@project.iam.gserviceaccount.com', private_key: key,
  }));
  await assert.rejects(
    () => getAccessToken({ credentialsFile: credFile }, async () => ({
      ok: false, status: 400,
      text: async () => '{"error":"invalid_grant","error_description":"Invalid JWT Signature."}',
      json: async () => ({}),
    })),
    err => {
      assert.equal(err.code, 'CONFIG_ERROR');
      assert.match(err.message, /svc@project\.iam\.gserviceaccount\.com/);
      assert.match(err.message, /invalid_grant|Invalid JWT Signature/i);
      assert.match(err.hint || (err.meta && err.meta.hint) || '', /creds\.json/);
      return true;
    },
  );
});

test('doctor reports a broken sheet credentials file without failing the run', () => {
  const dir = tmpDir('doctor-sheet');
  const sheetJson = path.join(dir, 'sheet.json');
  fs.writeFileSync(sheetJson, JSON.stringify({
    spreadsheetId: 'S-1', credentialsFile: path.join(dir, 'missing-creds.json'),
  }));
  const cfgFile = path.join(dir, 'cfg.yaml');
  fs.writeFileSync(cfgFile, `sheet:\n  configFile: ${sheetJson.replace(/\\/g, '/')}\n`);
  const res = runCli(['doctor', '--json', '--data', dir, '--config', cfgFile]);
  assert.equal(res.json.ok, true, 'sheet is non-fatal');
  const check = res.json.data.checks.find(c => c.name === 'sheet');
  assert.ok(check, 'doctor must expose a sheet check');
  assert.equal(check.ok, false);
  assert.equal(check.fatal, false);
  assert.match(check.value, /unreadable|not found/i);
});

test('doctor marks the sheet unconfigured when sheet.json is absent', () => {
  const dir = tmpDir('doctor-sheet-empty');
  const cfgFile = path.join(dir, 'cfg.yaml');
  fs.writeFileSync(cfgFile, `sheet:\n  configFile: ${path.join(dir, 'sheet.json').replace(/\\/g, '/')}\n`);
  const res = runCli(['doctor', '--json', '--data', dir, '--config', cfgFile]);
  const check = res.json.data.checks.find(c => c.name === 'sheet');
  assert.ok(check);
  assert.equal(check.ok, true);
  assert.equal(check.value, 'not_configured');
});
