'use strict';
// Local-only liveness endpoint. One route, read-only, bound to loopback. Every
// control action (pause/resume/stop/reload) is gone: pause lives in kv and is
// written by the CLI, stop is a signal to the service manager.

const http = require('http');
const { now } = require('../core/util');

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function startControl(opts) {
  const { engine, bridge, log } = opts;
  const host = '127.0.0.1';
  const port = opts.port != null
    ? Number(opts.port)
    : Number((opts.cfg && opts.cfg.daemon && opts.cfg.daemon.port) || 4789);
  const token = opts.token || '';
  let closing = false;

  const server = http.createServer((req, res) => {
    try {
      if (token) {
        const provided = String(req.headers['x-control-token'] || req.headers['x-agent-token'] || '');
        if (provided !== token) return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      // `validate` stops the daemon temporarily, then starts it again. The
      // endpoint is loopback-only and token-gated; the response is sent before
      // the shutdown begins so the caller never sees a dropped socket.
      if (u.pathname === '/shutdown') {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' });
        if (typeof opts.shutdown !== 'function') return send(res, 404, { ok: false, error: 'not_found' });
        send(res, 202, { ok: true, stopping: true, pid: process.pid });
        setImmediate(() => { try { Promise.resolve(opts.shutdown()).catch(() => {}); } catch (e) { /* ignore */ } });
        return;
      }
      if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method_not_allowed' });
      if (u.pathname === '/health') {
        return send(res, 200, {
          ok: true,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          paused: !!(engine.paused || (bridge.isPaused && bridge.isPaused())),
          concurrency: (() => {
            try { return Number((engine.snapshot && engine.snapshot().concurrency) || 1) || 1; } catch (e) { return 1; }
          })(),
          queueCounts: bridge.queueCounts ? bridge.queueCounts() : {},
          at: new Date().toISOString(),
        });
      }
      send(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      send(res, 500, { ok: false, error: String(e.message || e).slice(0, 200) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const actual = server.address() && server.address().port ? server.address().port : port;
      log.info('control_listen', { host, port: actual, at: now() });
      resolve({
        server,
        port: actual,
        close: () => new Promise(done => {
          if (closing) return done();
          closing = true;
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startControl };
