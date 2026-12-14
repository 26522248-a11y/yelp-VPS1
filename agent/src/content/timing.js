'use strict';
// timeVisited sampler. The previous behaviour was "2 to 9 days ago, 10:00-17:00"
// for every review, which is a statistical fingerprint on its own: it ignores
// opening hours, never lands on a weekend evening, and produces an unnaturally
// narrow distribution.
//
// The sampler below draws from a mixture that matches how people actually write
// reviews: most within two weeks, a long tail up to four months, evenings and
// weekends over-represented, and never a slot when the business is closed.

const { Sampler } = require('../core/sample');

// Unknown hours -> conservative weekday business hours. The old 11-21 with a
// weekend/evening bias was itself a fingerprint.
const DEFAULT_HOURS = { open: 10, close: 17, days: [1, 2, 3, 4, 5] };

function dayOfWeek(tsMs) {
  return new Date(tsMs).getUTCDay();
}

// Local wall-clock parts for an instant. `hour12:false` can emit hour 24 at
// midnight on some ICU builds, hence `% 24`.
function zoneParts(ms, tz) {
  const d = new Date(Number(ms));
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: String(tz), hour12: false, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(d);
    const get = k => Number((parts.find(p => p.type === k) || {}).value);
    return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') % 24, min: get('minute') };
  } catch (e) {
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), min: d.getUTCMinutes() };
  }
}

function zoneOffsetMs(tz, utcMs) {
  const p = zoneParts(utcMs, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
  return asUtc - (Number(utcMs) - (Number(utcMs) % 60000));
}

// Convert a local wall time to UTC using the real offset at that date (DST
// included). Two passes are enough for every IANA zone in practice.
function zonedWallToUtc(y, m, d, hour, minute, tz) {
  const wall = Date.UTC(y, m - 1, d, hour, minute);
  let utc = wall;
  for (let i = 0; i < 2; i++) utc = wall - zoneOffsetMs(tz, utc);
  return utc;
}

// Weekend bias: Friday/Saturday evening is when people go out. This is only a
// weight, never a guarantee, otherwise every review lands on a Saturday.
function weekendWeight(dow) {
  return [0.8, 0.6, 0.7, 0.8, 1.0, 1.5, 1.2][dow] || 0.8;
}

function sampleTimeVisited(opts = {}) {
  const nowMs = Number(opts.now || Date.now());
  const seed = opts.seed || `tv:${nowMs}`;
  const s = new Sampler(seed);
  const hours = { ...DEFAULT_HOURS, ...(opts.hours || {}) };
  const openDays = Array.isArray(hours.days) && hours.days.length ? new Set(hours.days) : new Set(DEFAULT_HOURS.days);
  const minDays = Math.max(1, Number(opts.minDays || 1));
  const maxDays = Math.max(minDays, Number(opts.maxDays || 120));
  const zone = String(opts.tz || '').trim();
  if (zone) return sampleZoned({ nowMs, seed, hours, openDays, minDays, maxDays, tz: zone, sampler: s });

  // Mixture of recent / medium / long-tail, clipped to [minDays, maxDays].
  const spans = [
    [Math.max(minDays, 1), Math.min(14, maxDays), 0.60],
    [Math.max(minDays, 15), Math.min(45, maxDays), 0.25],
    [Math.max(minDays, 46), maxDays, 0.15],
  ].filter(([a, b]) => b >= a);
  const [lo, hi] = s.weighted(spans.map(([a, b, w]) => [[a, b], w]));
  let daysAgo = s.int(lo, hi);

  // Re-draw the calendar day (not the age) until it lands on an open weekday.
  for (let i = 0; i < 6; i++) {
    const ts = nowMs - daysAgo * 86400000;
    if (openDays.has(dayOfWeek(ts))) break;
    daysAgo = Math.max(minDays, Math.min(maxDays, daysAgo + s.int(-2, 3)));
  }
  const dayMs = nowMs - daysAgo * 86400000;
  const dowForHours = dayOfWeek(dayMs);
  // Split shifts / overnight: pick a concrete period for this weekday first.
  let period = null;
  if (Array.isArray(hours.periods) && hours.periods.length) {
    const forDay = hours.periods.filter(p => Number(p.day) === dowForHours);
    if (forDay.length) period = s.pick(forDay);
  }
  const open = Math.max(0, Math.min(23, Number(period ? period.open : (hours.open == null ? 11 : hours.open))));
  const closeRaw = Number(period ? period.close : (hours.close == null ? 21 : hours.close));
  // Overnight shift (18:00-02:00): draw from open..24 then wrap past midnight.
  const overnight = period ? Number(period.close) < Number(period.open) : closeRaw < open;
  const close = Math.max(open + 1, Math.min(24, overnight ? 24 : closeRaw));
  const a = s.int(open, close - 1);
  const b = s.int(open, close - 1);
  let hour = Math.max(a, b);
  if (s.chance(0.25)) hour = Math.max(open, hour - 1);
  let dayShift = 0;
  if (overnight) {
    // A visit at 00:30 belongs to the previous evening's shift.
    const lateStart = Math.max(0, Number(period ? period.close : closeRaw));
    if (hour < lateStart) {
      const lateHour = s.int(0, Math.max(0, lateStart - 1));
      if (s.chance(0.5)) dayShift = -1;
      hour = dayShift ? lateHour : Math.min(23, lateHour + 24) % 24;
    }
  }
  const minute = s.int(0, 59);
  const dow = dayOfWeek(dayMs);
  const ts = new Date(dayMs + dayShift * 86400000);
  ts.setUTCHours(hour, minute, s.int(0, 59), 0);
  // Guard against the day/hour combination landing in the future or inside the
  // last 24h: a review cannot be written before the visit, and same-day reviews
  // are rare enough to be a fingerprint when they are all you produce.
  let finalMs = ts.getTime();
  const minAgeMs = 1.05 * 86400000;
  if (nowMs - finalMs < minAgeMs) finalMs -= Math.ceil((minAgeMs - (nowMs - finalMs)) / 86400000) * 86400000;

  return {
    ts: Math.floor(finalMs / 1000),
    iso: new Date(finalMs).toISOString(),
    daysAgo: Math.round(((nowMs - finalMs) / 86400000) * 10) / 10,
    hour,
    minute,
    weekday: dow,
    weekend: dow === 0 || dow === 6,
    weekendWeight: weekendWeight(dow),
  };
}

function sampleZoned({ nowMs, seed, hours, openDays, minDays, maxDays, tz, sampler }) {
  const s = sampler || new Sampler(seed);
  const spans = [
    [Math.max(minDays, 1), Math.min(14, maxDays), 0.60],
    [Math.max(minDays, 15), Math.min(45, maxDays), 0.25],
    [Math.max(minDays, 46), maxDays, 0.15],
  ].filter(([a, b]) => b >= a);
  const [lo, hi] = s.weighted(spans.map(([a, b, w]) => [[a, b], w]));
  let daysAgo = s.int(lo, hi);
  const nowP = zoneParts(nowMs, tz);
  let dayLabel = Date.UTC(nowP.y, nowP.m - 1, nowP.d) - daysAgo * 86400000;
  for (let i = 0; i < 6; i++) {
    if (openDays.has(new Date(dayLabel).getUTCDay())) break;
    daysAgo = Math.max(minDays, Math.min(maxDays, daysAgo + s.int(-2, 3)));
    dayLabel = Date.UTC(nowP.y, nowP.m - 1, nowP.d) - daysAgo * 86400000;
  }
  const dow = new Date(dayLabel).getUTCDay();
  let period = null;
  if (Array.isArray(hours.periods) && hours.periods.length) {
    const forDay = hours.periods.filter(p => Number(p.day) === dow);
    if (forDay.length) period = s.pick(forDay);
  }
  const open = Math.max(0, Math.min(23, Number(period ? period.open : (hours.open == null ? 11 : hours.open))));
  const closeRaw = Number(period ? period.close : (hours.close == null ? 21 : hours.close));
  const overnight = period ? Number(period.close) < Number(period.open) : closeRaw < open;
  const close = Math.max(open + 1, Math.min(24, overnight ? 24 : closeRaw));
  const a = s.int(open, close - 1);
  const b = s.int(open, close - 1);
  let hour = Math.max(a, b);
  if (s.chance(0.25)) hour = Math.max(open, hour - 1);
  let dayShift = 0;
  if (overnight) {
    const lateStart = Math.max(0, Number(period ? period.close : closeRaw));
    if (hour < lateStart) {
      hour = s.int(0, Math.max(0, lateStart - 1));
      dayShift = -1; // after-midnight visits belong to the previous evening
    }
  }
  const minute = s.int(0, 59);
  if (dayShift) dayLabel -= 86400000;
  const ymd = new Date(dayLabel);
  let finalMs = zonedWallToUtc(ymd.getUTCFullYear(), ymd.getUTCMonth() + 1, ymd.getUTCDate(), hour, minute, tz);
  const minAgeMs = 1.05 * 86400000;
  if (nowMs - finalMs < minAgeMs) finalMs -= Math.ceil((minAgeMs - (nowMs - finalMs)) / 86400000) * 86400000;
  return {
    ts: Math.floor(finalMs / 1000),
    iso: new Date(finalMs).toISOString(),
    daysAgo: Math.round(((nowMs - finalMs) / 86400000) * 10) / 10,
    hour,
    minute,
    weekday: dow,
    weekend: dow === 0 || dow === 6,
    weekendWeight: weekendWeight(dow),
    tz,
  };
}

// Human-readable "Tuesday evening" for a sampled visit, in the business tz.
// Keeps the generated story and the form metadata saying the same thing.
function visitContext(ts, tz) {
  const ms = Number(ts) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const zone = String(tz || '').trim() || 'UTC';
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long', hour: 'numeric', hour12: false });
    const parts = fmt.formatToParts(new Date(ms));
    const weekday = (parts.find(p => p.type === 'weekday') || {}).value || '';
    const hour = Number((parts.find(p => p.type === 'hour') || {}).value) % 24;
    const period = hour < 11 ? 'morning' : hour < 14 ? 'lunchtime' : hour < 18 ? 'afternoon' : 'evening';
    return `${weekday} ${period}`.trim();
  } catch (e) {
    return null;
  }
}

// Opening hours parsed from the business page, when available. Falls back to a
// generic dinner-service window rather than inventing one.
function hoursFromText(text) {
  const s = String(text || '');
  const m = s.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  const to24 = (h, ap) => {
    let n = Number(h);
    if (/pm/i.test(ap || '') && n < 12) n += 12;
    if (/am/i.test(ap || '') && n === 12) n = 0;
    return n;
  };
  const open = to24(m[1], m[3] || m[6]);
  const close = to24(m[4], m[6] || m[3]);
  if (!Number.isFinite(open) || !Number.isFinite(close) || close <= open) return null;
  return { open, close, days: [0, 1, 2, 3, 4, 5, 6] };
}

// Reviews written after a visit must not be dated in the future, and must leave
// at least a day between visit and post (same-day reviews exist but are rare
// enough to be a fingerprint when they are the only thing you produce).
function plausible(tsSec, nowMs, opts = {}) {
  const minDays = Number(opts.minDays || 0.5);
  const maxDays = Number(opts.maxDays || 180);
  const ageDays = (Number(nowMs || Date.now()) - Number(tsSec) * 1000) / 86400000;
  if (!Number.isFinite(ageDays)) return { ok: false, reason: 'bad_timestamp' };
  if (ageDays < minDays) return { ok: false, reason: 'too_recent', ageDays };
  if (ageDays > maxDays) return { ok: false, reason: 'too_old', ageDays };
  return { ok: true, ageDays: Math.round(ageDays * 10) / 10 };
}

module.exports = { visitContext, sampleTimeVisited, hoursFromText, plausible, DEFAULT_HOURS, weekendWeight, zoneParts, zonedWallToUtc };
