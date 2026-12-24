'use strict';
// Minimal RFC 6455 WebSocket client for the Nexium Zero-Port Pipe CDP endpoint.
// Node's global WebSocket (undici) offers no way to omit browser-ish headers /
// extensions; Nexium's pipe rejects that handshake, so we do the upgrade with
// plain net/tls and implement only the small frame subset CDP needs.

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class RawWebSocket {
  constructor(url, opts = {}) {
    this.url = url;
    this.readyState = 0; // 0 connecting, 1 open, 2 closing, 3 closed
    this._listeners = new Map();
    this._buf = Buffer.alloc(0);
    this._frag = [];
    this._fragOp = 0;
    this._closed = false;
    this._sock = null;
    this._connect(opts);
  }

  addEventListener(type, fn, opts = {}) {
    if (typeof fn !== 'function') return;
    const set = this._listeners.get(type) || new Set();
    const wrapped = (opts && opts.once)
      ? (ev => { this.removeEventListener(type, wrapped); fn(ev); })
      : fn;
    wrapped._orig = fn;
    set.add(wrapped);
    this._listeners.set(type, set);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const f of [...set]) if (f === fn || f._orig === fn) set.delete(f);
  }

  _emit(type, ev) {
    const set = this._listeners.get(type);
    if (set) for (const fn of [...set]) { try { fn(ev); } catch (e) { /* listener errors are not fatal */ } }
  }

  _connect(opts) {
    let u;
    try { u = new URL(this.url); } catch (e) { this._fail(new Error('invalid ws url')); return; }
    const secure = u.protocol === 'wss:';
    const port = Number(u.port) || (secure ? 443 : 80);
    const key = crypto.randomBytes(16).toString('base64');
    const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const path = (u.pathname || '/') + (u.search || '');
    const timeoutMs = Math.max(500, Number((opts && opts.timeoutMs) || 15000));
    const onConnect = () => {
      try {
        this._sock.write(
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      } catch (e) { this._fail(e); }
    };
    const sock = secure
      ? tls.connect({ host: u.hostname, port, servername: u.hostname }, onConnect)
      : net.connect({ host: u.hostname, port }, onConnect);
    this._sock = sock;
    let handshakeDone = false;
    let hsBuf = Buffer.alloc(0);
    sock.setTimeout(timeoutMs, () => { if (!handshakeDone) this._fail(new Error('ws handshake timeout')); });
    sock.on('error', e => { if (!handshakeDone) this._fail(e); else this._emitClose(); });
    sock.on('close', () => this._emitClose());
    sock.on('data', chunk => {
      try {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (!handshakeDone) {
          hsBuf = Buffer.concat([hsBuf, part]);
          const idx = hsBuf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (hsBuf.length > 65536) this._fail(new Error('ws handshake too large'));
            return;
          }
          const head = hsBuf.subarray(0, idx).toString('utf8');
          const rest = hsBuf.subarray(idx + 4);
          const lines = head.split('\r\n');
          if (!/^HTTP\/1\.1\s+101\b/i.test(lines[0] || '')) {
            this._fail(new Error('ws handshake failed: ' + String(lines[0] || '').slice(0, 120)));
            return;
          }
          const hmap = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i > 0) hmap[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
          }
          if (hmap['sec-websocket-accept'] !== expected) {
            this._fail(new Error('ws handshake bad accept'));
            return;
          }
          handshakeDone = true;
          this.readyState = 1;
          try { sock.setTimeout(0); } catch (e) { /* ignore */ }
          this._emit('open', { type: 'open', target: this });
          if (rest.length) this._onData(rest);
          return;
        }
        this._onData(part);
      } catch (e) { this._fail(e); }
    });
  }

  _fail(err) {
    if (this._closed) return;
    this.readyState = 3;
    const ev = { type: 'error', error: err, message: err && err.message ? err.message : String(err) };
    this._emit('error', ev);
    try { if (this._sock) this._sock.destroy(); } catch (e) { /* ignore */ }
    this._emitClose();
  }

  _emitClose() {
    if (this._closed) return;
    this._closed = true;
    this.readyState = 3;
    const ev = { type: 'close', target: this };
    this._emit('close', ev);
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      if (this._buf.length < 2) return;
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const big = this._buf.readBigUInt64BE(2);
        if (big > BigInt(64 * 1024 * 1024)) { this._fail(new Error('ws frame too large')); return; }
        len = Number(big);
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (this._buf.length < off + 4) return;
        mask = this._buf.subarray(off, off + 4);
        off += 4;
      }
      if (this._buf.length < off + len) return;
      let payload = this._buf.subarray(off, off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this._buf = this._buf.subarray(off + len);

      if (opcode === 0x8) { // close
        try { this.sendFrame(0x8, Buffer.alloc(0)); } catch (e) { /* ignore */ }
        this.readyState = 3;
        try { if (this._sock) this._sock.destroy(); } catch (e) { /* ignore */ }
        this._emitClose();
        return;
      }
      if (opcode === 0x9) { try { this.sendFrame(0xa, payload); } catch (e) { /* ignore */ } continue; }
      if (opcode === 0xa) continue;
      if (opcode !== 0) { this._fragOp = opcode; this._frag = []; }
      if (payload.length) this._frag.push(Buffer.from(payload));
      if (!fin) continue;
      const data = Buffer.concat(this._frag);
      const op = this._fragOp || opcode;
      this._frag = [];
      this._fragOp = 0;
      const text = op === 0x1 || op === 0x0 ? data.toString('utf8') : data;
      this._emit('message', { type: 'message', data: text });
    }
  }

  sendFrame(opcode, payload) {
    const sock = this._sock;
    if (!sock || this.readyState !== 1) throw new Error('ws is not open');
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    sock.write(Buffer.concat([header, mask, masked]));
  }

  send(data) {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.readyState === 3) return;
    try { this.sendFrame(0x8, Buffer.alloc(0)); } catch (e) { /* ignore */ }
    this.readyState = 2;
    try { if (this._sock) this._sock.end(); } catch (e) { /* ignore */ }
    setTimeout(() => {
      try { if (this._sock) this._sock.destroy(); } catch (e) { /* ignore */ }
      this.readyState = 3;
      this._emitClose();
    }, 30).unref?.();
  }
}

module.exports = { RawWebSocket };
