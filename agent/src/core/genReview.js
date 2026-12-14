'use strict';
// Review generation over the OpenCode inference gateway (OpenAI-compatible).
//
// The LLM is a dependency of the *content* only: it runs before seeding, so a
// failed generation aborts with a config error and never touches Chrome, the
// proxy pool or Yelp. `gen --out` writes a targets file that `seed`/`batch`
// consume later, which keeps the 10-50s LLM round-trip out of the posting path.
//
// Style policy is deliberately a mixture, not one template: a wall of 300-word
// reviews with exactly one downside and one `$` price is a statistical
// fingerprint. Four personas are drawn with configurable weights and each one
// has its own length/sentence/punctuation contract.

const crypto = require('crypto');
const { AppError, CODES } = require('./errors');

const SESSION = crypto.randomUUID();

// ---- styles ---------------------------------------------------------------

// weight is a relative share (percent-ish; normalized at pick time).
const STYLES = {
  quick: {
    weight: 25,
    minWords: 25, maxWords: 75,
    minSentences: 2, maxSentences: 3,
    maxExclaim: 0,
    requireDetail: false,
    desc: 'a busy customer: short, blunt, kind. No downside needed, no price/hour required.',
  },
  standard: {
    weight: 45,
    minWords: 75, maxWords: 160,
    minSentences: 4, maxSentences: 7,
    maxExclaim: 0,
    requireDetail: false,
    desc: 'an ordinary visit: 1-2 concrete details, usually positive, sometimes one small nitpick.',
  },
  detailed: {
    weight: 20,
    minWords: 160, maxWords: 320,
    minSentences: 5, maxSentences: 10,
    maxExclaim: 0,
    requireDetail: true,
    desc: 'a full walkthrough: context, sequence of events, a concrete detail (day, wait, price or after-effect).',
  },
  enthusiastic: {
    weight: 10,
    minWords: 40, maxWords: 130,
    minSentences: 2, maxSentences: 6,
    maxExclaim: 2,
    requireDetail: false,
    desc: 'genuinely excited: warm voice, at most two exclamation marks, never ALL CAPS.',
  },
};

const STYLE_NAMES = Object.keys(STYLES);

const DEFAULTS = {
  enabled: true,
  baseUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  apiKeyEnv: 'LLM_API_KEY',
  temperature: 1.05,
  maxTokens: 2400,
  timeoutMs: 60000,
  minWords: 25,
  maxWords: 400,
  styles: STYLES,
  maxAttempts: 3,
};

const KEY_ENVS = ['LLM_API_KEY', 'OPENCODE_API_KEY', 'VENICE_API_KEY'];

const BASE_RULES = `You write Yelp reviews that read like a real customer, never like a marketer or an AI.
- First person, past tense, casual American English.
- Use contractions. Vary sentence length.
- Never start with "I recently", "I had the pleasure", "Amazing", "Stopped in", "Stopped by", "Highly recommend", or the business name.
- No emoji, no bullet lists, no headings, no markdown, no ALL CAPS.
- Never use an em dash or en dash; use a period or a comma instead.
- Never write "not only ... but also".
- Never stack three adjectives in a row.
- Include at least one very short sentence (under 7 words) when the review is 75 words or longer.
- Do not mention that you are writing a review.
- Stay inside the requested word range. Count the words before answering.`;

const STYLE_RULES = {
  quick: `Style: quick. 2-3 short sentences, 25-75 words. Say what you came for and whether it was good.
Do not invent a downside and do not force a price or a time of day. One exclamation mark is not needed.`,
  standard: `Style: standard. 4-7 sentences, 75-160 words. One or two concrete details (wait, price, staff action, result).
Most of the time it is a straight positive review; roughly a third of the time add one small honest nitpick.`,
  detailed: `Style: detailed. 5-10 sentences, 160-320 words. Tell the story of the visit with context (why you went, what happened, how it ended).
Include at least one concrete detail: a day, a wait, a price, or an after-effect.`,
  enthusiastic: `Style: enthusiastic. 2-6 sentences, 40-130 words. Warm, genuinely pleased tone.
You may use at most two exclamation marks in the whole review, and never more than one in a row.`,
};

// A 2-star review written in the 5-star voice is a giveaway. The rating is part
// of the style contract, not an afterthought.
function ratingRules(rating) {
  const r = Number(rating) || 5;
  if (r <= 2) return 'Rating context: 1-2 stars. Sound genuinely disappointed: describe what went wrong and why it mattered. Do not praise the business.';
  if (r === 3) return 'Rating context: 3 stars. Mixed: one or two things worked, at least one did not. No gushing and no rage.';
  if (r === 4) return 'Rating context: 4 stars. Positive overall, but include one small honest reservation or nitpick; do not write a flawless 5-star rave.';
  return 'Rating context: 5 stars. Positive, in the chosen persona voice. A small honest nitpick is allowed but not required.';
}

function sysFor(styleName, rating) {
  return `${BASE_RULES}\n${STYLE_RULES[styleName] || STYLE_RULES.standard}\n${ratingRules(rating)}\nReturn strict JSON: {"reviews":["...","..."]} and nothing else.`;
}

// Legacy export kept for callers/tests that still import SYS.
const SYS = sysFor('standard');

// ---- text helpers ----------------------------------------------------------

const words = t => String(t || '').trim().split(/\s+/).filter(Boolean);
const wordCount = t => words(t).length;
const sentences = t => (String(t || '').match(/[.!?](\s|$)/g) || []).length;
const exclaims = t => (String(t || '').match(/!/g) || []).length;
const firstWords = (t, n = 6) => words(t).slice(0, n).join(' ').toLowerCase();
const hasEmoji = t => /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u.test(String(t || ''));
const isShouty = t => {
  const letters = String(t || '').replace(/[^A-Za-z]/g, '');
  if (letters.length < 20) return false;
  const upper = String(t || '').replace(/[^A-Z]/g, '').length;
  return upper / letters.length > 0.6;
};

function grams(t, n = 3) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
  const g = new Set();
  for (let i = 0; i + n <= s.length; i++) g.add(s.slice(i, i + n));
  return g;
}

function jaccard(a, b, n = 3) {
  const A = grams(a, n), B = grams(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const similarity = (a, b) => Math.max(jaccard(a, b, 3) * 0.6, jaccard(a, b, 5));

const BANNED_OPEN = [
  /^stopped (in|by)\b/i, /^i (recently|had the pleasure)\b/i, /^amazing\b/i,
  /^so+ (happy|glad)\b/i, /^highly recommend\b/i, /^came in for\b/i,
  /^woke up\b/i, /^walked in\b/i, /^booked\b/i, /^dragged myself\b/i, /^headed (over|to)\b/i,
  /^snuck\b/i, /^drove (over|in)\b/i, /^took a chance\b/i, /^wandered in\b/i,
];

const BANNED_PHRASES = [
  /hidden gem/i,
  /hands down/i,
  /from the moment i walked in/i,
  /can'?t recommend enough/i,
  /10\/10 would recommend/i,
];

const CLICHE = [
  /friendly staff/i, /highly recommend/i, /amazing/i, /great service/i,
  /best i'?ve (ever )?had/i, /so+ happy/i, /10\/10/i, /perfect/i,
  /parking lot/i, /circled (once|twice)/i, /dusty rose/i, /picked over/i,
  /no wait at all/i, /held up (great|well|through)/i,
];

// Common review adjectives: three in a row without a comma/conjunction is the
// "friendly clean professional" LLM tell, not how a customer writes.
const ADJECTIVES = new Set([
  'good', 'great', 'nice', 'clean', 'friendly', 'quick', 'fast', 'slow', 'busy', 'quiet', 'loud',
  'fresh', 'cheap', 'expensive', 'small', 'big', 'large', 'tiny', 'huge', 'bright', 'dark', 'cozy',
  'modern', 'old', 'new', 'polite', 'rude', 'helpful', 'honest', 'professional', 'casual',
  'comfortable', 'crowded', 'tight', 'warm', 'cold', 'hot', 'soft', 'hard', 'smooth', 'rough',
  'sharp', 'gentle', 'careful', 'sloppy', 'solid', 'decent', 'average', 'perfect', 'amazing',
  'awesome', 'terrible', 'awful', 'bad', 'okay', 'fine', 'reasonable', 'fair', 'generous',
  'thin', 'thick', 'long', 'short', 'wide', 'narrow', 'deep', 'shallow', 'dry', 'wet', 'oily',
  'sticky', 'calm', 'relaxing', 'attentive', 'detailed', 'thorough', 'quick', 'easy',
]);

function hasAdjectiveStack(t) {
  const toks = String(t || '').toLowerCase().replace(/[^a-z\s]+/g, ' ').split(/\s+/).filter(Boolean);
  let run = 0;
  let prev = '';
  for (const w of toks) {
    if (w === prev) continue;
    prev = w;
    if (ADJECTIVES.has(w)) {
      run++;
      if (run >= 3) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

const DETAIL = /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\b\d+\s*(min|minutes|hour|hours|days|weeks)\b|\$\d+/i;

const ANGLES = [
  'first visit after seeing the place from the street',
  'returning after a bad experience elsewhere',
  'prepping for a trip or an event',
  'walk-in on a busy evening',
  'squeezing it into a lunch break',
  'bringing a family member along',
  'needing a quick repair before work',
  'comparing it with the place you used for years',
  'going on a slow weekday morning',
  'coming back after a long gap',
];

const NEGATIVE_ANGLES = [
  'went in with normal expectations and left disappointed by the basics',
  'had to ask twice for something that should have been routine',
  'a first visit that never got past the waiting and the excuses',
  'tried it once on a busy day and would not go back on that evidence',
];

// Detail vocabulary must follow the business category, not a hardcoded nail
// salon. A pizza place that talks about "fresh liner" or "drying time" is a
// template fingerprint that Yelp's stylometry picks up at T+30.
const DETAIL_GROUPS = [
  {
    re: /restaurant|food|cafe|coffee|bakery|bar|pizza|sushi|taco|taqueria|deli|diner|kitchen|bistro|grill|noodle|dim sum|brunch/i,
    details: [
      'the exact wait for a table', 'what was ordered and how it came out', 'the price before tip',
      'portion size versus the menu description', 'how loud or cramped the room felt',
      'parking and the walk to the door', 'how attentive the server was after the food landed',
    ],
  },
  {
    re: /nail|salon|spa|barber|hair|beauty|lash|brow|wax|massage|skin/i,
    details: [
      'the exact wait time', 'the price before tip', 'how the technician shaped or prepped',
      'clean tools or a fresh liner', 'parking and getting inside', 'how the booking or phone call went',
      'drying time and aftercare', 'color matching or shade selection',
    ],
  },
  {
    re: /auto|repair|mechanic|plumb|hvac|electric|roof|clean|handyman|contractor|detail|tire|lube/i,
    details: [
      'the written estimate versus the final bill', 'how long the vehicle or unit was in the bay',
      'whether the problem came back afterwards', 'the part or material they actually used',
      'how the drop-off and pickup were handled', 'parking while waiting for the work',
    ],
  },
  {
    re: /dent|medical|clinic|doctor|chiro|therap|health|optom|veterin|urgent care/i,
    details: [
      'the wait in the lobby', 'how the intake paperwork was handled', 'whether the provider explained the next step',
      'the cost after insurance', 'how the follow-up call went', 'parking and finding the suite',
    ],
  },
  {
    re: /store|shop|retail|market|boutique|gym|fitness|pet|laundry|optical|book/i,
    details: [
      'whether the item or size was actually in stock', 'the price compared with the shelf tag',
      'how long checkout took', 'whether staff checked the back room', 'the return or exchange process',
      'parking and store layout',
    ],
  },
];

const NEUTRAL_DETAILS = [
  'the wait before being helped', 'the price quoted versus the final charge',
  'whether the staff explained what they were doing', 'how the place looked and felt',
  'parking and getting to the entrance', 'how the follow-up or receipt was handled',
];

function detailsForCategory(category) {
  const c = String(category || '');
  for (const group of DETAIL_GROUPS) if (group.re.test(c)) return group.details.slice();
  return NEUTRAL_DETAILS.slice();
}

// Concrete "real visit" anchors. These are not required facts; the prompt asks
// the model to weave ONE or TWO in naturally, which is what separates a lived
// review from a generic paragraph.
const ANCHOR_GROUPS = [
  {
    re: /restaurant|food|cafe|coffee|bakery|bar|pizza|sushi|taco|taqueria|deli|diner|kitchen|bistro|grill|noodle|dim sum|brunch/i,
    anchors: [
      'the wait for a table or for the food to arrive',
      'the specific dish or portion that stood out',
      'parking or how loud the room was at peak time',
      'the check total before tip',
    ],
  },
  {
    re: /nail|salon|spa|barber|hair|beauty|lash|brow|wax|massage|skin/i,
    anchors: [
      'whether the appointment started on time or ran late',
      'how meticulous the finish was on the edges/details',
      'the space, the smell of product, or the noise level',
      'the price compared with other places nearby',
    ],
  },
  {
    re: /auto|repair|mechanic|plumb|hvac|electric|roof|clean|handyman|contractor|detail|tire|lube/i,
    anchors: [
      'how long the diagnosis or written estimate took',
      'whether every line item was explained before work began',
      'whether the handoff happened on the promised day',
      'what the final bill looked like versus the quote',
    ],
  },
  {
    re: /dent|medical|clinic|doctor|chiro|therap|health|optom|veterin|urgent care/i,
    anchors: [
      'the check-in paperwork and how it was handled',
      'the time spent in the waiting room',
      'how clearly the cost and next steps were explained',
      'whether the follow-up call actually happened',
    ],
  },
  {
    re: /store|shop|retail|market|boutique|gym|fitness|pet|laundry|optical|book/i,
    anchors: [
      'how easy it was to find the item or the right aisle',
      'the checkout speed at the counter',
      'the return or exchange process',
      'whether staff answered a question on the spot',
    ],
  },
];

const NEUTRAL_ANCHORS = [
  'the wait before anyone acknowledged you',
  'the price quoted versus what you actually paid',
  'whether the person helping explained each step',
  'how easy parking or finding the entrance was',
];

function concreteAnchorsForCategory(category, seed) {
  const c = String(category || '');
  const group = ANCHOR_GROUPS.find(g => g.re.test(c));
  const list = group ? group.anchors : NEUTRAL_ANCHORS;
  const h = crypto.createHash('sha1').update(String(seed || category || 'anchor')).digest();
  const count = 1 + (h[0] % 2);
  const start = h[1] % list.length;
  const out = [];
  for (let i = 0; i < count && i < list.length; i++) out.push(list[(start + i) % list.length]);
  return out;
}

// Deterministic long-tail length: 25% short, 55% medium, 20% long, always in
// the 50-220 word band. The median of the middle band is ~100 words.
function sampleLongTailWordTarget(seed) {
  const h = crypto.createHash('sha1').update(String(seed == null ? 'length' : seed)).digest();
  const u = h.readUInt32BE(0) / 0x100000000;
  const band = u < 0.25 ? [50, 70] : u < 0.80 ? [75, 125] : [130, 220];
  const u2 = h.readUInt32BE(4) / 0x100000000;
  const target = band[0] + Math.floor(u2 * (band[1] - band[0] + 1));
  return {
    min: band[0], max: band[1], target,
    paragraphs: target < 75 ? 1 : 2,
  };
}

// The angle must agree with the sampled visit moment. A review that says
// "busy evening" for a Tuesday-morning visit is internally inconsistent even
// when the prose is good.
/** @param {{ timeContext?: string|null, isCrossMetro?: boolean, rating?: number }} [ctx] */
function anglesForContext({ timeContext, isCrossMetro, rating } = {}) {
  const t = String(timeContext || '').toLowerCase();
  const evening = /evening|night/.test(t);
  const morning = /morning/.test(t);
  const lunch = /lunch|noon|midday/.test(t);
  const weekend = /saturday|sunday/.test(t);
  let list = ANGLES.filter(a => {
    if (/busy evening/.test(a) && !evening) return false;
    if (/lunch break/.test(a) && !lunch) return false;
    if (/weekday morning/.test(a) && (!morning || weekend)) return false;
    if (isCrossMetro && /place you used for years|coming back after a long gap/.test(a)) return false;
    return true;
  });
  if (Number(rating) <= 2) list = NEGATIVE_ANGLES.slice();
  return list.length ? list : (Number(rating) <= 2 ? NEGATIVE_ANGLES.slice() : ANGLES.slice());
}

const DETAILS = DETAIL_GROUPS[1].details;

function clean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'`]+|["'`]+$/g, '').trim();
  t = t.replace(/^Review:\s*/i, '');
  // Keep single exclamation marks; collapse spammy runs to one.
  t = t.replace(/!{2,}/g, '!');
  t = t.replace(/\s+([.,;:!?])/g, '$1');
  if (t && !/[.!?]$/.test(t)) t += '.';
  return t;
}

const pick = (arr, rng) => arr[Math.floor(rng() * arr.length) % arr.length];

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---- policy ---------------------------------------------------------------

function normStyle(name, over) {
  const base = STYLES[name] || STYLES.standard;
  const o = (over && typeof over === 'object') ? over : {};
  const minWords = Math.max(1, num(o.minWords, base.minWords));
  const maxWords = Math.max(minWords + 1, num(o.maxWords, base.maxWords));
  return {
    name: STYLES[name] ? name : 'standard',
    weight: Math.max(0, num(o.weight, base.weight)),
    minWords,
    maxWords,
    minSentences: Math.max(1, num(o.minSentences, base.minSentences)),
    maxSentences: Math.max(1, num(o.maxSentences, base.maxSentences)),
    maxExclaim: Math.max(0, num(o.maxExclaim, base.maxExclaim)),
    requireDetail: o.requireDetail === undefined ? base.requireDetail : !!o.requireDetail,
    desc: base.desc,
  };
}

function settings(cfg) {
  const g = (cfg && cfg.gen && typeof cfg.gen === 'object') ? cfg.gen : {};
  const out = /** @type {any} */ ({ ...DEFAULTS });
  for (const [k, v] of Object.entries(g)) {
    if (k === 'styles' || v === undefined || v === null) continue;
    out[k] = v;
  }
  out.minWords = Math.max(1, num(g.minWords, DEFAULTS.minWords));
  out.maxWords = Math.max(out.minWords + 1, num(g.maxWords, DEFAULTS.maxWords));
  out.maxAttempts = Math.max(1, num(g.maxAttempts, DEFAULTS.maxAttempts));
  /** @type {any} */
  out.styles = {};
  const over = (g.styles && typeof g.styles === 'object') ? g.styles : {};
  for (const name of STYLE_NAMES) out.styles[name] = normStyle(name, over[name]);
  return out;
}

// Deterministic weighted draw. Used both by generateOne (seeded) and by
// `gen --dry-run` so the operator can inspect the mix without calling the LLM.
function pickStyle(cfg, rng = Math.random) {
  const s = settings(cfg);
  const list = STYLE_NAMES.map(name => ({ ...s.styles[name], name }));
  const total = list.reduce((n, st) => n + Math.max(0, st.weight), 0);
  if (!(total > 0)) return { ...s.styles.standard };
  let r = Math.max(0, Math.min(1, Number(rng()) || 0)) * total;
  for (const st of list) {
    r -= Math.max(0, st.weight);
    if (r <= 0) return { ...st };
  }
  return { ...list[list.length - 1] };
}

function styleForSeed(cfg, seed) {
  const h = crypto.createHash('sha1').update(String(seed)).digest();
  const r = h.readUInt32BE(0) / 0x100000000;
  return pickStyle(cfg, () => r);
}

// Backwards-compatible shape for callers that only knew "band".
function pickBand(cfg, rng = Math.random) {
  const st = pickStyle(cfg, rng);
  return { band: st.name, style: st.name, min: st.minWords, max: st.maxWords };
}

// validate(text, { cfg, style|styleName, avoid })
// Bounds come from the drawn style; the global min/max is only the outer guard.
function validate(text, opts = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty', words: 0 };
  const s = settings(opts.cfg);
  const style = opts.style
    ? normStyle(opts.style.name || opts.style.band || 'standard', opts.style)
    : normStyle(opts.styleName || 'standard', s.styles[opts.styleName || 'standard']);
  const wc = wordCount(t);
  // Specific phrases are blocked outright, not counted like generic clichés.
  if (BANNED_PHRASES.some(re => re.test(t))) {
    return { ok: false, reason: 'cliche_phrase', words: wc, style: style.name };
  }
  const ask = t.match(/\bask for ([A-Z][a-z]{2,})\b/i);
  if (ask) {
    const allowed = (Array.isArray(opts.staffNames) ? opts.staffNames : []).map(x => String(x).toLowerCase());
    if (!allowed.includes(String(ask[1]).toLowerCase())) {
      return { ok: false, reason: 'fabricated_staff_name', words: wc, style: style.name };
    }
  }
  // Punctuation violations are length-independent: report them first so a
  // spammy review is never misdiagnosed as "too short".
  const ex = exclaims(t);
  if (/!!+/.test(t)) return { ok: false, reason: 'exclaim_spam', words: wc, style: style.name };
  if (ex > style.maxExclaim) return { ok: false, reason: `exclaim:${ex}>${style.maxExclaim}`, words: wc, style: style.name };
  const min = Math.max(1, num(opts.minWords, style.minWords));
  const max = Math.max(min + 1, num(opts.maxWords, style.maxWords));
  if (wc < min) return { ok: false, reason: `words:${wc}<${min}`, words: wc, style: style.name };
  if (wc > max) return { ok: false, reason: `words:${wc}>${max}`, words: wc, style: style.name };
  if (t.length < 60) return { ok: false, reason: `chars:${t.length}<60`, words: wc, style: style.name };
  const sc = sentences(t);
  if (sc < style.minSentences || sc > style.maxSentences) {
    return { ok: false, reason: `sentences:${sc}!${style.minSentences}-${style.maxSentences}`, words: wc, style: style.name };
  }
  if (hasEmoji(t)) return { ok: false, reason: 'emoji', words: wc, style: style.name };
  if (isShouty(t)) return { ok: false, reason: 'all_caps', words: wc, style: style.name };
  if (/[—–]/.test(t)) return { ok: false, reason: 'dash', words: wc, style: style.name };
  if (/\bnot only\b/i.test(t) && /\bbut also\b/i.test(t)) return { ok: false, reason: 'not_only', words: wc, style: style.name };
  if (hasAdjectiveStack(t)) return { ok: false, reason: 'adjective_stack', words: wc, style: style.name };
  if (wc >= 75 && Number(style.maxWords) >= 150) {
    const lens = t.split(/[.!?]+/).map(s => wordCount(s)).filter(n => n > 0);
    if (lens.length >= 2 && !lens.some(n => n < 7) && !lens.some(n => n > 35)) {
      return { ok: false, reason: 'monotone_sentences', words: wc, style: style.name };
    }
  }
  const banned = BANNED_OPEN.find(re => re.test(t));
  if (banned) return { ok: false, reason: `opening:${banned}`, words: wc, style: style.name };
  if (style.requireDetail && !DETAIL.test(t)) return { ok: false, reason: 'no_detail', words: wc, style: style.name };
  const cliches = CLICHE.filter(re => re.test(t)).length;
  if (cliches >= 2) return { ok: false, reason: `cliche:${cliches}`, words: wc, style: style.name };
  const avoid = Array.isArray(opts.avoid) ? opts.avoid : [];
  if (avoid.some(x => firstWords(x, 6) === firstWords(t, 6))) return { ok: false, reason: 'same_opening', words: wc, style: style.name };
  if (avoid.some(x => similarity(x, t) >= 0.40)) return { ok: false, reason: 'similar_text', words: wc, style: style.name };
  return { ok: true, words: wc, style: style.name };
}

// ---- transport ------------------------------------------------------------

function resolveKey(s) {
  const names = [s.apiKeyEnv, ...KEY_ENVS].filter(Boolean);
  for (const name of names) {
    const v = process.env[name];
    if (v && String(v).trim()) return { key: String(v).trim(), env: name };
  }
  return { key: null, env: null };
}

function buildPrompt({ style, count, name, alias, rating, hint, avoid, rng = Math.random, category, city, timeContext, persona, isCrossMetro }) {
  const st = style && style.name ? style : normStyle('standard', style);
  const angle = pick(anglesForContext({ timeContext, isCrossMetro, rating }), rng);
  const detail = pick(detailsForCategory(category), rng);
  const anchors = concreteAnchorsForCategory(category, `${alias || name || ''}:${city || ''}`);
  return [
    `Business: ${name || alias}${alias && name ? ` (${String(alias).replace(/-/g, ' ')})` : ''}.`,
    category ? `Business category: ${category}.` : '',
    city ? `City: ${city}.` : '',
    `Rating: ${rating || 5}/5. Write ${count} different reviews.`,
    timeContext ? `When you visited: ${timeContext}. Keep the story consistent with that moment (do not describe a busy Saturday night if it was a quiet Tuesday morning).` : '',
    persona && typeof persona === 'object' ? `Reuse this reviewer persona: ${JSON.stringify(persona).slice(0, 300)}.` : '',
    isCrossMetro ? 'You are visiting from out of town: do not claim to be a local regular who comes every week.' : '',
    `Length: each review must be between ${st.minWords} and ${st.maxWords} words, ${st.minSentences}-${st.maxSentences} sentences (${st.name} style).`,
    st.longTail ? `Structure: ${st.longTail.paragraphs} paragraph${st.longTail.paragraphs > 1 ? 's' : ''}, around ${st.longTail.target} words.` : '',
    `Angle: ${angle}.`,
    `Weave in 1-2 concrete visit anchors naturally (never as a checklist): ${anchors.join('; ')}.`,
    st.requireDetail ? `Each review must include a concrete detail about ${detail}.` : `If it fits naturally, mention something concrete such as ${detail}.`,
    hint ? `Notes: ${hint}.` : '',
    avoid && avoid.length
      ? 'Do not reuse these existing reviews, their opening words, or their sequence of details:\n- ' + avoid.slice(-8).map(x => String(x).slice(0, 200)).join('\n- ')
      : '',
  ].filter(Boolean).join('\n');
}

function parseReviews(txt) {
  const body = String(txt || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const tryObj = s => { try { return JSON.parse(s); } catch (e) { return null; } };
  let obj = tryObj(body);
  if (!obj) {
    const a = body.indexOf('{'), b = body.lastIndexOf('}');
    if (a >= 0 && b > a) obj = tryObj(body.slice(a, b + 1));
  }
  if (obj && Array.isArray(obj.reviews)) return obj.reviews;
  const m = body.match(/"reviews"\s*:\s*\[([\s\S]*)\]/);
  if (m) {
    const parts = m[1].match(/"((?:[^"\\]|\\.)*)"/g) || [];
    return parts.map(p => { try { return JSON.parse(p); } catch (e) { return p.slice(1, -1); } });
  }
  return body ? [body] : [];
}

// One round-trip. Retries on 408/429/5xx and on transport errors. A failure is
// LLM_ERROR (not NO_TEXT): "the provider is down" and "the model wrote nothing
// usable" need different operator actions.
async function call({ s, key, prompt, count, styleName, rating, fetchImpl, log }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new AppError(CODES.LLM_ERROR, 'fetch is unavailable (Node 18+)');
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await doFetch(s.baseUrl, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + key,
          'content-type': 'application/json',
          'x-opencode-session': SESSION,
        },
        body: JSON.stringify({
          model: s.model,
          temperature: Number(s.temperature),
          top_p: 0.95,
          max_tokens: Math.min(8000, Number(s.maxTokens) + Number(count || 1) * 600),
          messages: [{ role: 'system', content: sysFor(styleName || 'standard', rating) }, { role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(Number(s.timeoutMs) || DEFAULTS.timeoutMs),
      });
      if ([408, 429, 500, 502, 503, 504].includes(res.status)) {
        const e = /** @type {any} */ (new Error('llm ' + res.status));
        e.status = res.status;
        throw e;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new AppError(CODES.LLM_ERROR, `llm ${res.status}: ${JSON.stringify(json).slice(0, 200)}`, {
        hint: 'Check gen.model / gen.baseUrl / the API key env (LLM_API_KEY).',
      });
      const content = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
      return parseReviews(content).map(clean).filter(Boolean);
    } catch (e) {
      if (e instanceof AppError) throw e;
      lastErr = e;
      if (log && log.warn) log.warn('gen_retry', { attempt, error: String(e && e.message || e).slice(0, 160) });
      if (attempt < 3) await new Promise(r => setTimeout(r, 700 * attempt));
    }
  }
  throw new AppError(CODES.LLM_ERROR, `llm unreachable: ${String(lastErr && lastErr.message || lastErr).slice(0, 200)}`, {
    hint: 'Network/SSL problem reaching gen.baseUrl; nothing was posted. Pre-generate with `gen --out` and run batch later.',
  });
}

// ---- public API -----------------------------------------------------------

// Generate one review. The style is drawn once (or taken from opts.style /
// opts.seed); attempts stay inside that style, and only if every attempt misses
// does it fall back to a candidate that still passes the global 25-400 guard.
async function generateOne(opts = {}) {
  const s = settings(opts.cfg);
  if (s.enabled === false) throw new AppError(CODES.CONFIG_ERROR, 'gen.enabled is false; disable --text auto or enable it');
  const keyInfo = resolveKey(s);
  if (!keyInfo.key) {
    throw new AppError(CODES.CONFIG_ERROR, `missing LLM key: set ${s.apiKeyEnv || 'LLM_API_KEY'} in the environment`, {
      hint: `export ${s.apiKeyEnv || 'LLM_API_KEY'}=... (never commit it)`,
    });
  }
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  let style = opts.style
    ? normStyle(opts.style.name || opts.style.band || 'standard', opts.style)
    : (opts.seed ? styleForSeed(opts.cfg, opts.seed) : pickStyle(opts.cfg, rng));
  if (!opts.style) {
    const lt = sampleLongTailWordTarget(opts.seed || `${opts.alias || 'gen'}:${opts.rating || 5}:${Date.now()}`);
    style = {
      ...style,
      minWords: lt.min,
      maxWords: lt.max,
      minSentences: lt.paragraphs === 1 ? 2 : 4,
      maxSentences: lt.paragraphs === 1 ? 4 : 9,
      longTail: lt,
    };
  }
  const avoid = (opts.avoid || []).slice();
  const started = Date.now();
  let attempts = 0;

  for (let i = 0; i < s.maxAttempts; i++) {
    attempts++;
    const prompt = buildPrompt({
      style, count: 2, name: opts.name, alias: opts.alias, rating: opts.rating,
      hint: opts.hint || opts.notes || '', avoid, rng,
      category: opts.category, city: opts.city, timeContext: opts.timeContext,
      persona: opts.persona, isCrossMetro: !!opts.isCrossMetro,
    });
    const got = await call({
      s, key: keyInfo.key, prompt, count: 2, styleName: style.name, rating: opts.rating,
      fetchImpl: opts.fetch, log: opts.log,
    });
    for (const t of got) {
      const v = validate(t, { cfg: opts.cfg, style, avoid });
      if (!v.ok) continue;
      return { text: t, words: v.words, style: style.name, band: style.name, model: s.model, keyEnv: keyInfo.env, attempts, ms: Date.now() - started };
    }
  }
  // No silent downgrade: a review outside the approved style contract is never
  // posted "because it was close". The item stops and the operator decides.
  throw new AppError(CODES.NO_TEXT, `llm produced no acceptable ${style.name} review in ${attempts} attempt(s)`, {
    hint: `Loosen gen.styles.${style.name} (${style.minWords}-${style.maxWords} words) or raise gen.maxAttempts; or pre-generate with gen --out.`,
  });
}

async function generateMany(opts = {}) {
  const n = Math.max(1, Number(opts.count || 1));
  const out = [];
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const base = opts.seed != null ? String(opts.seed) : (opts.alias ? String(opts.alias) : 'gen');
  for (let i = 0; i < n; i++) {
    const r = await generateOne({
      ...opts,
      rng,
      // Deterministic per (alias, index): the same batch replays identically,
      // while every review still draws its own style from the mixture.
      seed: opts.style ? undefined : `${base}:${i}`,
      avoid: [...(opts.avoid || []), ...out.map(x => x.text)],
    });
    out.push(r);
  }
  return out;
}

// targets.txt line: alias|need|rating|text  (one line per generated review)
function toTargetsLine({ alias, rating, text }) {
  const safe = String(text || '').replace(/[\r\n]+/g, ' ').trim();
  return `${alias}|1|${Number(rating) || 5}|${safe}`;
}

module.exports = {
  DEFAULTS, STYLES, STYLE_NAMES, SYS, generateOne, generateMany, pickStyle, pickBand, styleForSeed,
  validate, buildPrompt, settings, resolveKey, clean, wordCount, similarity, parseReviews, toTargetsLine, sysFor,
  detailsForCategory, anglesForContext, DETAIL_GROUPS, concreteAnchorsForCategory, sampleLongTailWordTarget, BANNED_PHRASES,
};
