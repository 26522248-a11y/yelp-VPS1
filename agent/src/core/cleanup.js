'use strict';
// Resource registry. Every socket, child process, timer and interval a command
// creates is registered here so the process can always terminate decisively.

const { now } = require('./util');

function killTreePid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  try {
    // Single kill implementation lives in ops/hygiene.
    require('../ops/hygiene').killProcessTree(n);
  } catch (e) { /* best effort */ }
}

class Cleanup {
  constructor() {
    this.items = [];
    this.disposed = false;
    this.startedAt = now();
  }

  add(label, dispose) {
    if (this.disposed) {
      try { dispose(); } catch (e) {}
      return () => {};
    }
    const item = { label, dispose, disposed: false };
    this.items.push(item);
    return () => this._disposeItem(item);
  }

  _disposeItem(item) {
    if (!item || item.disposed) return;
    item.disposed = true;
    try { item.dispose(); } catch (e) { /* best effort */ }
  }

  timer(id) {
    return this.add('timer', () => clearTimeout(id));
  }

  interval(id) {
    return this.add('interval', () => clearInterval(id));
  }

  child(child) {
    return this.add('child', () => {
      if (!child || child.killed) return;
      killTreePid(child.pid);
    });
  }

  childTree(pid) {
    return this.add('childTree', () => killTreePid(pid));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (let i = this.items.length - 1; i >= 0; i--) this._disposeItem(this.items[i]);
    this.items = [];
  }

  // Last-resort exit: dispose everything, flush stdout, then exit. Used for
  // hard command timeouts where an in-flight login farm may still be running.
  async forceExit(code) {
    this.dispose();
    const { flushStdout } = require('../cli/output');
    try { await flushStdout(1000); } catch (e) { /* nothing left */ }
    process.exit(Number(code) || 0);
  }
}

module.exports = { Cleanup, killTreePid };
