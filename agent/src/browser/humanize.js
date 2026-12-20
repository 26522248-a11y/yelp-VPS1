'use strict';
// Human-like input primitives for the Yelp posting flow:
//  - per-character typing with rawKeyDown -> Input.insertText -> keyUp,
//    skewed inter-key delays, punctuation pauses and rare typo + Backspace;
//  - curved mouse paths with overshoot and pre-click hover;
//  - stepped scrolling and idle micro-movements during dwell;
//  - live (non-replayable) RNG so retries do not repeat the same rhythm.

const { createSeededRng } = require('../core/sample');

function liveRng(seed) {
  const s = `${seed || 'live'}:${Date.now()}:${Math.random()}:${process.hrtime ? process.hrtime.bigint() : ''}`;
  const r = createSeededRng(s);
  return {
    seed: s,
    float: (a = 0, b = 1) => r.float(a, b),
    int: (a, b) => r.int(a, b),
    chance: (p) => r.float() < p,
  };
}

const PUNCT = {
  '.': { key: '.', code: 'Period', vk: 190, pause: [160, 520] },
  ',': { key: ',', code: 'Comma', vk: 188, pause: [90, 300] },
  '!': { key: '!', code: 'Digit1', vk: 49, pause: [170, 480] },
  '?': { key: '?', code: 'Slash', vk: 191, pause: [180, 520] },
  ';': { key: ';', code: 'Semicolon', vk: 186, pause: [110, 340] },
  ':': { key: ':', code: 'Semicolon', vk: 186, pause: [110, 340] },
  "'": { key: "'", code: 'Quote', vk: 222, pause: [0, 40] },
  '"': { key: '"', code: 'Quote', vk: 222, pause: [0, 40] },
  '-': { key: '-', code: 'Minus', vk: 189, pause: [0, 40] },
  '(': { key: '(', code: 'Digit9', vk: 57, pause: [0, 40] },
  ')': { key: ')', code: 'Digit0', vk: 48, pause: [0, 40] },
  '/': { key: '/', code: 'Slash', vk: 191, pause: [0, 40] },
  '&': { key: '&', code: 'Digit7', vk: 55, pause: [0, 40] },
};

function keyInfo(ch) {
  if (ch === ' ') return { key: ' ', code: 'Space', vk: 32 };
  if (ch >= 'a' && ch <= 'z') return { key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0) };
  if (ch >= 'A' && ch <= 'Z') return { key: ch, code: 'Key' + ch, vk: ch.charCodeAt(0) };
  if (ch >= '0' && ch <= '9') return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0) };
  if (PUNCT[ch]) return { key: PUNCT[ch].key, code: PUNCT[ch].code, vk: PUNCT[ch].vk };
  return { key: ch, code: '', vk: 0 };
}

function rint(rnd, min, max) {
  return Math.floor(min + rnd() * (max - min + 1));
}

const ADJACENT = {
  a: 'sqwz', b: 'vghn', c: 'xdfv', d: 'sefr', e: 'wrd', f: 'dgrt', g: 'fhty', h: 'gjuy',
  i: 'uok', j: 'hkui', k: 'jli', l: 'kop', m: 'njk', n: 'bmhj', o: 'ipk', p: 'ol',
  q: 'wa', r: 'etdf', s: 'adwx', t: 'ryfg', u: 'yij', v: 'cbf', w: 'qeas', x: 'zcd',
  y: 'tuhg', z: 'asx',
};

function wrongNeighbor(ch, rnd) {
  const lower = ch.toLowerCase();
  const pool = ADJACENT[lower] || 'abcdefghijklmnopqrstuvwxyz';
  const w = pool[rint(rnd, 0, pool.length - 1)] || 'x';
  return ch === lower ? w : w.toUpperCase();
}

// One typed character delay: skewed to short gaps with slower capitals,
// symbols, spaces and punctuation pauses.
function charDelay(ch, rnd) {
  let d = 30 + Math.floor(Math.pow(rnd(), 1.5) * 90);
  if (ch >= 'A' && ch <= 'Z') d += 16 + rint(rnd, 0, 44);
  else if (ch >= '0' && ch <= '9') d += 8 + rint(rnd, 0, 28);
  else if (!/[a-zA-Z\s]/.test(ch)) d += 14 + rint(rnd, 0, 46);
  if (ch === ' ') d += rint(rnd, 0, 22);
  if (PUNCT[ch] && PUNCT[ch].pause) d += rint(rnd, PUNCT[ch].pause[0], PUNCT[ch].pause[1]);
  if (rnd() < 0.035) d += rint(rnd, 110, 320); // occasional hesitation
  return Math.max(12, Math.round(d));
}

// Pure planner (testable): returns the event list for humanType.
function planTyping(text, { rnd = Math.random, typoRate = 0.018, maxTypos = 2, budgetMs = 55000 } = {}) {
  const chars = Array.from(String(text == null ? '' : text));
  const events = [];
  let typos = 0;
  let lastWasTypo = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    // Occasional typo + Backspace correction (letters only, not in first chars).
    if (!lastWasTypo && typos < maxTypos && i > 3 && i < chars.length - 2 && /[a-zA-Z]/.test(ch) && rnd() < typoRate) {
      const wrong = wrongNeighbor(ch, rnd);
      events.push({ kind: 'char', ch: wrong, holdMs: rint(rnd, 14, 34), delayAfter: rint(rnd, 45, 120), typo: true });
      events.push({ kind: 'backspace', delayAfter: rint(rnd, 55, 150) });
      typos++;
      lastWasTypo = true;
    } else {
      lastWasTypo = false;
    }
    if (ch === '\n') {
      events.push({ kind: 'enter', delayAfter: rint(rnd, 80, 180) });
    } else if (ch.charCodeAt(0) > 126) {
      events.push({ kind: 'insert', text: ch, delayAfter: rint(rnd, 30, 80) });
    } else {
      events.push({ kind: 'char', ch, holdMs: rint(rnd, 10, 30), delayAfter: charDelay(ch, rnd) });
    }
  }
  // Keep total typing inside the create budget: scale delays evenly if needed.
  const total = events.reduce((s, e) => s + (e.delayAfter || 0) + (e.holdMs || 0), 0);
  if (budgetMs > 0 && total > budgetMs) {
    // Leave headroom for per-event rounding/clamps so the plan never exceeds budget.
    const f = Math.max(0.02, (budgetMs * 0.92) / total);
    for (const e of events) {
      e.delayAfter = Math.max(4, Math.round((e.delayAfter || 0) * f));
      if (e.holdMs) e.holdMs = Math.max(2, Math.round(e.holdMs * f));
    }
    // Deterministic trim if clamping still pushed the total over budget.
    let after = events.reduce((s, e) => s + (e.delayAfter || 0) + (e.holdMs || 0), 0);
    let guard = 0;
    while (after > budgetMs && guard++ < 8) {
      const over = after - budgetMs;
      const reducible = events.filter(e => (e.delayAfter || 0) > 4);
      if (!reducible.length) break;
      const each = reducible.reduce((s, e) => s + Math.max(1, Math.round((e.delayAfter || 0) * 0.1)), 0);
      const cut = Math.max(1, Math.min(over, each));
      for (const e of reducible) {
        const d = Math.max(1, Math.round(((e.delayAfter || 0) * 0.1 * cut) / each));
        e.delayAfter = Math.max(4, (e.delayAfter || 0) - d);
      }
      after = events.reduce((s, e) => s + (e.delayAfter || 0) + (e.holdMs || 0), 0);
    }
  }
  return events;
}

const KEYUP = k => ({ type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });

async function humanType(B, sid, text, { rnd = Math.random, sleepFn = ms => new Promise(r => setTimeout(r, ms)), budgetMs = 55000, planOpts = {} } = {}) {
  const events = planTyping(text, { rnd, budgetMs, ...planOpts });
  let keys = 0;
  let typos = 0;
  for (const ev of events) {
    if (ev.kind === 'backspace') {
      await B.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Backspace', code: 'Backspace',
        windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, commands: ['deleteBackward'],
      }, sid).catch(() => {});
      await B.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
      }, sid).catch(() => {});
      typos++;
    } else if (ev.kind === 'enter') {
      await B.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      }, sid).catch(() => {});
      await B.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      }, sid).catch(() => {});
      keys++;
    } else if (ev.kind === 'insert') {
      await B.send('Input.insertText', { text: ev.text }, sid).catch(() => {});
      keys++;
    } else {
      const k = keyInfo(ev.ch);
      await B.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
      }, sid).catch(() => {});
      if (ev.holdMs) await sleepFn(ev.holdMs);
      await B.send('Input.insertText', { text: ev.ch }, sid).catch(() => {});
      await B.send('Input.dispatchKeyEvent', KEYUP(k), sid).catch(() => {});
      keys++;
    }
    if (ev.delayAfter) await sleepFn(ev.delayAfter);
  }
  return { keys, typos };
}

// ---------------------------------------------------------------- mouse

function mousePath(from, to, { rnd = Math.random, steps = null } = {}) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const n = steps || Math.max(7, Math.min(18, Math.round(dist / 28) + 4));
  const bend = (rnd() * 2 - 1) * (0.12 + rnd() * 0.22);
  const cx = (from.x + to.x) / 2 - dy * bend;
  const cy = (from.y + to.y) / 2 + dx * bend;
  const pts = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const e = 1 - Math.pow(1 - t, 1.7);
    const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * cx + e * e * to.x;
    const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * cy + e * e * to.y;
    pts.push({ x: Math.round(x), y: Math.round(y) });
  }
  // Overshoot slightly past the target then settle on it.
  if (rnd() < 0.8) {
    const over = 1 + rnd() * 3;
    pts.push({ x: Math.round(to.x + (dx / dist) * over), y: Math.round(to.y + (dy / dist) * over) });
  }
  pts.push({ x: Math.round(to.x), y: Math.round(to.y) });
  return pts;
}

async function moveMouseHuman(B, sid, target, { rnd = Math.random, sleepFn = ms => new Promise(r => setTimeout(r, ms)), from = null } = {}) {
  const start = from || {
    x: Math.max(10, Math.round(target.x + (rnd() * 2 - 1) * 220)),
    y: Math.max(10, Math.round(target.y + (rnd() * 2 - 1) * 160)),
  };
  const pts = mousePath(start, target, { rnd });
  for (const p of pts) {
    // eslint-disable-next-line no-await-in-loop
    await B.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 }, sid).catch(() => {});
    // eslint-disable-next-line no-await-in-loop
    await sleepFn(rint(rnd, 8, 26));
  }
  return pts[pts.length - 1];
}

async function clickHuman(B, sid, target, { rnd = Math.random, sleepFn = ms => new Promise(r => setTimeout(r, ms)), from = null } = {}) {
  await moveMouseHuman(B, sid, target, { rnd, sleepFn, from });
  await sleepFn(rint(rnd, 35, 110));
  await B.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 }, sid).catch(() => {});
  await sleepFn(rint(rnd, 35, 95));
  await B.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 }, sid).catch(() => {});
}

// ---------------------------------------------------------------- scroll / idle

async function humanScroll(B, lane, { direction = 1, fraction = null, steps = null, rnd = Math.random, sleepFn = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let ih = 0;
  try { ih = Number(await B.ev(lane, 'window.innerHeight')) || 0; } catch (e) { ih = 0; }
  if (!ih || ih < 100) ih = 800;
  const frac = fraction == null ? 0.42 + rnd() * 0.25 : fraction;
  const total = Math.max(80, Math.round(ih * frac));
  const n = Math.max(2, Math.min(6, steps || 3 + Math.floor(rnd() * 3)));
  let remaining = total;
  for (let i = 0; i < n; i++) {
    let amt = i === n - 1 ? remaining : Math.round((remaining / (n - i)) * (0.7 + rnd() * 0.6));
    amt = Math.max(24, amt);
    if (amt > remaining) amt = remaining;
    remaining = Math.max(0, remaining - amt);
    try {
      await B.ev(lane, `window.scrollBy(0, ${direction * amt})`);
    } catch (e) { /* best effort */ }
    await sleepFn(rint(rnd, 120, 320));
  }
  return total;
}

async function idleJitter(B, sid, ms, { rnd = Math.random, sleepFn = ms2 => new Promise(r => setTimeout(r, ms2)) } = {}) {
  let left = Math.max(0, Number(ms) || 0);
  while (left > 0) {
    const chunk = Math.min(left, rint(rnd, 450, 1100));
    await sleepFn(chunk);
    left -= chunk;
    if (rnd() < 0.55) {
      const x = rint(rnd, 120, 720);
      const y = rint(rnd, 110, 420);
      await B.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }, sid).catch(() => {});
    }
  }
}

module.exports = {
  liveRng, planTyping, humanType, charDelay,
  mousePath, moveMouseHuman, clickHuman, humanScroll, idleJitter,
};
