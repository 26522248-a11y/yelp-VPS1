'use strict';
// Human-like input helpers: deterministic checks for typing jitter, typo plan,
// budget scaling, curved mouse path, click order and stepped scroll.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSeededRng } = require('../src/core/sample');
const human = require('../src/browser/humanize');

test('planTyping: per-char events with jitter, punctuation pauses, typos and budget cap', () => {
  const rng = createSeededRng('plan-1');
  const text = 'Great little cafe, friendly staff. The espresso was smooth!';
  const ev = human.planTyping(text, { rnd: () => rng.float(), typos: 0, typoRate: 0, budgetMs: 0 });
  const typedChars = ev.filter(e => e.kind === 'char');
  assert.equal(typedChars.length, text.length);
  assert.equal(typedChars.map(e => e.ch).join(''), text);
  const delays = typedChars.map(e => e.delayAfter);
  assert.ok(new Set(delays).size > 10, 'delays must vary per character');
  assert.ok(delays.every(d => d >= 12 && d <= 900), 'char delays stay in a sane band');
  // Punctuation carries an extra pause.
  const dot = ev.find(e => e.kind === 'char' && e.ch === '.');
  assert.ok(dot.delayAfter >= 170, `dot pause ${dot.delayAfter}`);

  // Occasional typo + Backspace correction (forced rate, capped at maxTypos).
  const rng2 = createSeededRng('plan-typo');
  const ev2 = human.planTyping(text, { rnd: () => rng2.float(), typoRate: 1, maxTypos: 2, budgetMs: 0 });
  const backs = ev2.filter(e => e.kind === 'backspace');
  assert.ok(backs.length >= 1 && backs.length <= 2, `typos capped: ${backs.length}`);
  assert.equal(ev2.filter(e => e.kind === 'char').length, text.length + backs.length);
  assert.ok(ev2.some(e => e.kind === 'char' && e.typo));

  // Budget scaling keeps the total inside the create timeout budget.
  const rng3 = createSeededRng('plan-budget');
  const long = 'This is a long review body. '.repeat(30);
  const ev3 = human.planTyping(long, { rnd: () => rng3.float(), typoRate: 0, budgetMs: 20000 });
  const total = ev3.reduce((s, e) => s + (e.delayAfter || 0) + (e.holdMs || 0), 0);
  assert.ok(total <= 20000, `total ${total} must be <= budget`);
});

test('humanType: rawKeyDown -> Input.insertText -> keyUp per char, same session id, Backspace for typo', async () => {
  const sent = [];
  const B = { send: async (m, p, sid) => { sent.push({ m, p, sid }); return { result: {} }; } };
  const rng = createSeededRng('type-1');
  const sleeps = [];
  const res = await human.humanType(B, 'S-1', 'Hi!', {
    rnd: () => rng.float(), sleepFn: async ms => { sleeps.push(ms); }, budgetMs: 0, planOpts: { typoRate: 0 },
  });
  assert.equal(res.keys, 3);
  assert.equal(res.typos, 0);
  assert.ok(sent.every(x => x.sid === 'S-1'), 'every CDP call carries the lane session id');
  assert.equal(sent.filter(x => x.m === 'Input.insertText').length, 3);
  assert.equal(sent.filter(x => x.m === 'Input.dispatchKeyEvent' && x.p.type === 'rawKeyDown').length, 3);
  assert.equal(sent.filter(x => x.m === 'Input.dispatchKeyEvent' && x.p.type === 'keyUp').length, 3);
  // Order for the first character: down, insert, up.
  assert.deepEqual(sent.slice(0, 3).map(x => x.m + ':' + (x.p.type || '')), ['Input.dispatchKeyEvent:rawKeyDown', 'Input.insertText:', 'Input.dispatchKeyEvent:keyUp']);
  assert.ok(sleeps.length >= 3 && sleeps.some(ms => ms > 60), 'human delays were awaited');

  // Forced typo emits Backspace key events.
  const sent2 = [];
  const B2 = { send: async (m, p, sid) => { sent2.push({ m, p, sid }); return { result: {} }; } };
  const rng2 = createSeededRng('type-typo');
  const res2 = await human.humanType(B2, 'S-2', 'The quick brown fox jumps over the lazy dog', {
    rnd: () => rng2.float(), sleepFn: async () => {}, budgetMs: 0, planOpts: { typoRate: 1, maxTypos: 1 },
  });
  assert.equal(res2.typos, 1);
  assert.equal(sent2.filter(x => x.m === 'Input.dispatchKeyEvent' && x.p.key === 'Backspace' && x.p.type === 'rawKeyDown').length, 1);
});

test('mousePath / clickHuman: curved multi-point path, overshoot, press-release order', async () => {
  const rng = createSeededRng('mouse-1');
  const from = { x: 40, y: 60 };
  const to = { x: 420, y: 330 };
  const pts = human.mousePath(from, to, { rnd: () => rng.float() });
  assert.ok(pts.length >= 8, `points ${pts.length}`);
  assert.deepEqual(pts[pts.length - 1], to, 'ends exactly on target');
  // Not a straight line: at least one interior point deviates from the chord.
  const chordY = (x) => from.y + ((to.y - from.y) * (x - from.x)) / (to.x - from.x);
  assert.ok(pts.slice(0, -1).some(p => Math.abs(p.y - chordY(p.x)) > 3), 'path must curve');

  const sent = [];
  const B = { send: async (m, p, sid) => { if (m === 'Input.dispatchMouseEvent') sent.push({ p, sid }); return { result: {} }; } };
  const rng2 = createSeededRng('mouse-2');
  await human.clickHuman(B, 'L1', to, { rnd: () => rng2.float(), sleepFn: async () => {} });
  const types = sent.map(x => x.p.type);
  assert.ok(types.length >= 5);
  assert.ok(types.slice(0, -2).every(t => t === 'mouseMoved'));
  assert.deepEqual(types.slice(-2), ['mousePressed', 'mouseReleased']);
  assert.ok(sent.every(x => x.sid === 'L1'));
  assert.deepEqual({ x: sent[sent.length - 1].p.x, y: sent[sent.length - 1].p.y }, to);
});

test('humanScroll: scrolls in multiple small steps with pauses', async () => {
  const calls = [];
  const B = { ev: async (lane, expr) => { const m = /window\.scrollBy\(0, (-?\d+)\)/.exec(expr); if (m) calls.push(Number(m[1])); return 800; } };
  const rng = createSeededRng('scroll-1');
  const sleeps = [];
  const total = await human.humanScroll(B, { sid: 'S' }, { direction: 1, fraction: 0.6, rnd: () => rng.float(), sleepFn: async ms => { sleeps.push(ms); } });
  assert.ok(calls.length >= 2 && calls.length <= 6, `steps ${calls.length}`);
  assert.equal(calls.reduce((a, b) => a + b, 0), total);
  assert.ok(calls.every(v => v > 0 && v < total), 'each step is smaller than the total');
  assert.equal(sleeps.length, calls.length, 'pauses between scroll steps');
});
