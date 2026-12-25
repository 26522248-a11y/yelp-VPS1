'use strict';
// Browser/DOM transport for YelpAdapter. Split out of the main adapter so the
// wire format, the policy and the browser choreography can be read separately.
//
// These are plain method implementations: yelp.js attaches them onto
// YelpAdapter.prototype with Object.assign, so every caller and test keeps using
// the exact same method signature (this._submitViaDom, this._createInBrowserâ€¦).

const { AppError, DriftError, CODES } = require('../../core/errors');
const { now, truncate, sleep, withTimeout } = require('../../core/util');
const { createSeededRng } = require('../../core/sample');
const human = require('../../browser/humanize');
const { launchStagger, closeBrowserAndProfile, isCdpDisconnectError, killBrowserTree, profileDirOfChild } = require('../../ops/chrome');
const gql = require('./gql');
const dom = require('./dom');

const HOST = 'www.yelp.com';

const {
  PAGE_MIN_BYTES, classifyPageLoad, REVIEW_CTA_PICK_FN, REVIEW_CTA_CLICK_JS, editorLengthVerdict,
  encidFromReviewShare, journeyProbeJs,
} = dom;
const { createReviewEntry, operationNamesOf, dataKeysOf, findCreateReviewPayload } = gql;

const methods = {
  // Human journey before the mutation: internal search, then the business page,
  // then reading/scroll. Returns the review origin observed on the page (so the
  // mutation claims what actually happened) and the page timezone.
  async _pageState(B, lane) {
    const raw = await B.ev(lane, `(() => {
      const nav = (performance.getEntriesByType('navigation')[0]) || {};
      const html = document.documentElement ? document.documentElement.outerHTML : '';
      return JSON.stringify({
        url: location.href,
        title: document.title,
        status: Number(nav.responseStatus) || 0,
        readyState: document.readyState,
        bytes: html.length,
        hasBody: !!document.body,
        bodyLen: document.body ? (document.body.innerText || '').length : 0,
        cmsg: /#cmsg/i.test(html),
      });
    })()`).catch(() => null);
    try { return JSON.parse(raw || 'null') || { url: '', title: '', status: 0, readyState: 'unknown', bytes: 0, hasBody: false, bodyLen: 0, cmsg: false }; }
    catch (e) { return { url: '', title: '', status: 0, readyState: 'unknown', bytes: 0, hasBody: false, bodyLen: 0, cmsg: false }; }
  },

  // Wait until the DOM has real rendered content. A bare readyState=complete
  // with a 280-byte shell is exactly what broke the run; but demanding
  // readyState=complete with assets:true through a proxy hangs forever on a
  // third-party tracker, so an interactive document with a rendered body counts
  // once the step's own DOM marker is present.
  async _waitStable(B, lane, opts = {}) {
    const timeout = Math.max(1000, Number(opts.timeoutMs || 20000));
    const minBytes = Math.max(512, Number(opts.minBytes || PAGE_MIN_BYTES));
    const acceptInteractive = opts.acceptInteractive !== false;
    const marker = opts.marker ? String(opts.marker) : '';
    const end = now() + timeout;
    let last = null;
    while (now() < end) {
      // eslint-disable-next-line no-await-in-loop
      last = await this._pageState(B, lane);
      // A DataDome interstitial is served as HTTP 403 with a ~1.5KB shell, and
      // real Chrome solves it in ~5s then reloads the same URL with
      // `?dd_referrer=`. Returning on the first 403 turned every solvable
      // challenge into CHALLENGE_BLOCKED, so keep polling until the challenge
      // resolves or the step's own budget runs out.
      if (last.status !== 403 && !last.cmsg) {
        const loaded = last.readyState === 'complete'
          || (acceptInteractive && last.readyState === 'interactive');
        if (loaded && last.hasBody && last.bytes >= minBytes) {
          if (!marker) return last;
          // eslint-disable-next-line no-await-in-loop
          const found = await withTimeout(
            B.ev(lane, `!!document.querySelector(${JSON.stringify(marker)})`),
            2000, CODES.TIMEOUT,
          ).catch(() => false);
          if (found) return last;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }
    return last;
  },

  async _browseJourney(B, lane, sid, input, navMs) {
    const C = this.cfg.chrome || {};
    const steps = [];
    const rng = human.liveRng(`journey:${input.id || input.alias || 'unknown'}`);
    const minDwell = Math.max(0, Number(C.dwellMinMs || 2500));
    const maxDwell = Math.max(minDwell + 1, Number(C.dwellMaxMs || 7000));
    const dwell = async () => {
      const ms = rng.int(minDwell, maxDwell);
      if (ms <= 0) return;
      if (sid && B && typeof B.send === 'function') {
        try { await human.idleJitter(B, sid, ms, { rnd: () => rng.float(), sleepFn: sleep }); return; } catch (e) { /* fall back to plain sleep */ }
      }
      await sleep(ms);
    };
    // Per-step wait: navigation is one timeout, the DOM settle is another. A
    // single 20s budget for both is what left the journey with no steps when a
    // tracker stalled the load.
    const stepMs = Math.max(3000, Math.min(navMs, Number(C.stepWaitMs || 12000)));
    const go = async (url, marker, referrer) => {
      // Log the step BEFORE waiting: a timeout must still show the URL chain.
      const step = { url, title: '', status: 0, readyState: 'navigate', bytes: 0, marker: marker || null, at: now() };
      steps.push(step);
      try {
        await withTimeout(B.send('Page.navigate', referrer ? { url, referrer } : { url }, sid), navMs, CODES.TIMEOUT);
      } catch (e) {
        step.readyState = 'navigate_failed';
        step.error = String((e && e.message) || e).slice(0, 80);
        throw e;
      }
      const state = await this._waitStable(B, lane, { timeoutMs: stepMs, marker });
      Object.assign(step, {
        url: state.url || url, title: state.title, status: state.status,
        readyState: state.readyState, bytes: state.bytes,
      });
      return state;
    };
    try {
      const q = encodeURIComponent(String(input.alias).replace(/-/g, ' '));
      const cityRaw = input.city == null ? '' : String(input.city).trim();
      // No city -> no find_loc at all ("find_loc=" or "find_loc=null" is a tell).
      const loc = cityRaw && !/^null$/i.test(cityRaw) ? encodeURIComponent(cityRaw) : '';
      const searchUrl = `https://${HOST}/search?find_desc=${q}${loc ? `&find_loc=${loc}` : ''}`;
      await go(searchUrl);
      await dwell();
      await human.humanScroll(B, lane, { direction: 1, fraction: 0.6, rnd: () => rng.float(), sleepFn: sleep }).catch(() => {});
      // Prefer a real click on the business card: the browser then sends the
      // /search Referer itself. A direct Page.navigate is the fallback and must
      // carry the referrer explicitly.
      // Go to the /biz URL directly WITHOUT the /search Referer. Verified on
      // 2026-12-25 against DataDome: navigating with referrer=/search?... (or
      // a.click() from the search card) triggers a 403 interstitial (1552B),
      // whereas a clean top-level navigation to /biz/<alias> returns 200 and
      // renders the full page (~1.9MB). Keep the search visit + dwell first so
      // the visit history stays human, then navigate top-level.
      const bizUrl = `https://${HOST}/biz/${encodeURIComponent(input.alias)}`;
      let bizState = await go(bizUrl, 'h1');
      if (bizState && (bizState.status === 403 || bizState.cmsg || bizState.readyState === 'unknown')) {
        // Bounded retry on a transient challenge shell: one fresh top-level
        // load after a short pause before declaring CHALLENGE_BLOCKED.
        await sleep(2000);
        bizState = await go(bizUrl, 'h1');
      }
      await human.humanScroll(B, lane, { direction: 1, fraction: 0.45, rnd: () => rng.float(), sleepFn: sleep }).catch(() => {});
      await dwell();
      const probe = await withTimeout(B.ev(lane, journeyProbeJs()), 6000, CODES.TIMEOUT).catch(() => null);
      let info = {};
      try { info = probe ? JSON.parse(probe) : {}; } catch (e) { info = {}; }
      const html = await B.ev(lane, 'document.documentElement ? document.documentElement.outerHTML : ""').catch(() => '');
      const page = classifyPageLoad({ status: bizState.status, html, url: bizState.url });
      const journey = {
        ok: !page.code,
        steps,
        tz: info.tz || null,
        origin: info.origin || null,
        hours: info.open || null,
        title: info.title || null,
        form: info.form || null,
        page: { url: bizState.url, status: bizState.status, bytes: page.bytes, readyState: bizState.readyState },
        blocked: page.code,
      };
      return { journey, html };
    } catch (e) {
      const lastStep = steps.length ? steps[steps.length - 1] : null;
      return {
        journey: {
          ok: false, steps,
          error: String((e && e.message) || e).slice(0, 120),
          page: lastStep ? { url: lastStep.url, status: lastStep.status, bytes: lastStep.bytes, readyState: lastStep.readyState } : null,
        },
        html: '',
      };
    }
  },

  // Second-chance journey when search -> /biz is blocked by DataDome: open the
  // review form URL directly after a /profile warm-up (verified 200 OK live).
  async _directFormJourney(B, lane, sid, input, navMs) {
    if (!input || !input.biz) return null;
    const C = this.cfg.chrome || {};
    const steps = [];
    const rng = human.liveRng(`direct-form:${input.id || input.alias || 'unknown'}`);
    const minDwell = Math.max(0, Number(C.dwellMinMs || 2500));
    const maxDwell = Math.max(minDwell + 1, Number(C.dwellMaxMs || 7000));
    const stepMs = Math.max(3000, Math.min(navMs, Number(C.stepWaitMs || 12000)));
    const pause = (ms) => (typeof this._testSleep === 'function' ? this._testSleep(ms) : sleep(ms));
    const fail = (blocked, page) => ({
      journey: { ok: false, fallback: 'direct_form', steps, ...(page ? { page } : {}), blocked },
      html: '',
    });
    const newStep = (url, marker) => ({ url, title: '', status: 0, readyState: 'navigate', bytes: 0, marker: marker || null, at: now() });

    const profileUrl = `https://${HOST}/profile`;
    const profileStep = newStep(profileUrl, 'input[name="first_name"]');
    steps.push(profileStep);
    let pState = null;
    try {
      await withTimeout(B.send('Page.navigate', { url: profileUrl }, sid), navMs, CODES.TIMEOUT);
    } catch (e) {
      profileStep.readyState = 'navigate_failed';
      profileStep.error = String((e && e.message) || e).slice(0, 80);
      const blocked = /#cmsg|403|challenge/i.test(profileStep.error) ? 'CHALLENGE_BLOCKED' : 'PAGE_LOAD_INCOMPLETE';
      return fail(blocked, { url: profileUrl, status: 0, bytes: 0, readyState: 'navigate_failed' });
    }
    pState = await this._waitStable(B, lane, { timeoutMs: stepMs, marker: 'input[name="first_name"]' });
    Object.assign(profileStep, {
      url: (pState && pState.url) || profileUrl,
      title: (pState && pState.title) || '',
      status: (pState && pState.status) || 0,
      readyState: (pState && pState.readyState) || 'unknown',
      bytes: (pState && pState.bytes) || 0,
    });
    const profileUrlNow = String(profileStep.url || '');
    if (Number(profileStep.status) === 403
        || /\/login(?:[/?#]|$)/i.test(profileUrlNow)
        || (profileStep.readyState === 'unknown' && Number(profileStep.status) === 0 && Number(profileStep.bytes) === 0)) {
      const blocked = Number(profileStep.status) === 403 ? 'CHALLENGE_BLOCKED' : 'PAGE_LOAD_INCOMPLETE';
      return fail(blocked, { url: profileUrlNow, status: profileStep.status, bytes: profileStep.bytes, readyState: profileStep.readyState });
    }
    const dwellMs = rng.int(minDwell, maxDwell);
    if (dwellMs > 0) {
      if (sid && B && typeof B.send === 'function') {
        try { await human.idleJitter(B, sid, dwellMs, { rnd: () => rng.float(), sleepFn: pause }); } catch (e) { await pause(dwellMs); }
      } else {
        await pause(dwellMs);
      }
    }
    await human.humanScroll(B, lane, { direction: 1, fraction: 0.3, rnd: () => rng.float(), sleepFn: pause }).catch(() => {});

    const formUrl = `https://${HOST}/writeareview/biz/${encodeURIComponent(String(input.biz))}`;
    const marker = 'textarea, [contenteditable="true"]';
    const goForm = async () => {
      const step = newStep(formUrl, marker);
      steps.push(step);
      try {
        await withTimeout(B.send('Page.navigate', { url: formUrl }, sid), navMs, CODES.TIMEOUT);
      } catch (e) {
        step.readyState = 'navigate_failed';
        step.error = String((e && e.message) || e).slice(0, 80);
        return { step, state: null, failed: true };
      }
      const state = await this._waitStable(B, lane, { timeoutMs: stepMs, marker });
      Object.assign(step, {
        url: (state && state.url) || formUrl,
        title: (state && state.title) || '',
        status: (state && state.status) || 0,
        readyState: (state && state.readyState) || 'unknown',
        bytes: (state && state.bytes) || 0,
      });
      return { step, state, failed: false };
    };

    let form = await goForm();
    if (form.failed || !form.state || form.state.status === 403 || form.state.cmsg || form.state.readyState === 'unknown') {
      await pause(1500);
      form = await goForm();
    }
    if (form.failed || !form.state) {
      return fail('PAGE_LOAD_INCOMPLETE', { url: formUrl, status: 0, bytes: 0, readyState: 'navigate_failed' });
    }
    const state = form.state;
    const stateUrl = state.url || formUrl;
    const stateStatus = Number(state.status) || 0;
    const html = await B.ev(lane, 'document.documentElement ? document.documentElement.outerHTML : ""').catch(() => '');
    const probe = await withTimeout(B.ev(lane, journeyProbeJs()), 6000, CODES.TIMEOUT).catch(() => null);
    let info = {};
    try { info = probe ? JSON.parse(probe) : {}; } catch (e) { info = {}; }
    const page = classifyPageLoad({ status: stateStatus, html, url: stateUrl });
    const editor = await B.ev(lane, `!!document.querySelector('textarea, [contenteditable="true"]')`).catch(() => false);
    const pageInfo = { url: stateUrl, status: stateStatus, bytes: page.bytes, readyState: state.readyState };
    if (page.code || !editor) {
      return {
        journey: {
          ok: false, fallback: 'direct_form', steps, page: pageInfo, form: null,
          blocked: page.code || 'PAGE_LOAD_INCOMPLETE',
        },
        html,
      };
    }
    const textarea = await B.ev(lane, `!!document.querySelector('textarea')`).catch(() => false);
    const editable = await B.ev(lane, `!!document.querySelector('[contenteditable="true"]')`).catch(() => false);
    const submit = await B.ev(lane, `(() => {
      const btn = document.querySelector('button[data-testid="post-button"]');
      if (btn) return !btn.disabled;
      return [...document.querySelectorAll('button,[role="button"]')].some(e => /(post review|submit review)/i.test((e.textContent || '').trim()) && !e.disabled);
    })()`).catch(() => false);
    return {
      journey: {
        ok: true, fallback: 'direct_form', directForm: true, steps,
        tz: info.tz || input.tz || null,
        origin: input.reviewOrigin || null,
        hours: null,
        title: info.title || state.title || null,
        form: { cta: false, directForm: true, opened: true, textarea: !!textarea, editable: !!editable, submit: !!submit },
        page: pageInfo,
        blocked: null,
      },
      html,
    };
  },

  // The generic header link lands on /writeareview with no business attached.
  // Recover by opening the business review URL we already resolved in Recon.
  async _recoverReviewUrl(B, lane, input) {
    if (!input || !input.biz) return false;
    const cur = await B.ev(lane, 'location.pathname + location.search').catch(() => '');
    const pathOnly = String(cur || '');
    if (!/^\/writeareview\/?(?:[?#]|$)/i.test(pathOnly)) return false;
    const url = `https://${HOST}/writeareview/biz/${encodeURIComponent(input.biz)}`;
    await withTimeout(B.send('Page.navigate', { url }, lane.sid), 20000, CODES.TIMEOUT).catch(() => null);
    await this._waitStable(B, lane, { timeoutMs: 12000, marker: 'textarea, [contenteditable="true"]' });
    this.log.warn('review_url_recovered', { alias: input.alias, biz: input.biz, from: pathOnly });
    return true;
  },

  // Exact star selection: Yelp renders a radio group (name="rating-...",
  // value 1..5). Click the matching input or its label, then confirm checked.
  // Star rating is a radio group in UL[aria-label="Rating"]. A JS .click() does
  // not reliably reach React's handler (the Post button then opens the "you
  // forgot to rate" modal and no mutation is sent), so click with a trusted CDP
  // mouse event and verify both the input state and the rating label text.
  async _selectStar(B, lane, rating) {
    const want = Math.max(1, Math.min(5, Number(rating) || 5));
    const sid = lane && lane.sid;
    const clickRng = human.liveRng(`star:${want}`);
    // Rating label text lives outside the UL, usually 1-2 containers up.
    const LABEL_TEXT_FN = `(function (ul) {
      if (!ul) return '';
      let scope = ul;
      for (let i = 0; i < 2 && scope.parentElement; i++) scope = scope.parentElement;
      const parts = [];
      const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
      let t = walk.nextNode();
      while (t) {
        const parent = t.parentElement;
        if (parent && !ul.contains(parent)) {
          const v = String(t.nodeValue || '').trim();
          if (v) parts.push(v);
        }
        t = walk.nextNode();
      }
      return parts.join(' ').replace(/\\s+/g, ' ').trim().slice(0, 160);
    })`;
    const probeJs = `(() => {
      const labelText = ${LABEL_TEXT_FN};
      const inputs = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || ''));
      const el = inputs.find(i => Number(i.value) === ${want});
      const ul = document.querySelector('ul[aria-label="Rating"], [aria-label="Rating"]');
      const ratingText = labelText(ul);
      if (!el) return JSON.stringify({ matched: false, count: inputs.length, ratingText, candidates: [] });
      const id = el.id || '';
      const label = id ? document.querySelector('label[for="' + id + '"]') : null;
      const boxOf = (n) => {
        const r = n.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return null;
        const cx = Math.round(r.x + r.width / 2);
        const cy = Math.round(r.y + r.height / 2);
        const hit = document.elementFromPoint(cx, cy);
        return {
          tag: n.tagName.toLowerCase(), x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height),
          hitOk: !!(hit && (hit === n || n.contains(hit))),
          hitSummary: hit ? ((hit.tagName || '') + (hit.className && typeof hit.className === 'string' ? '.' + String(hit.className).split(/\\s+/).slice(0, 2).join('.') : '')).slice(0, 100) : 'none',
        };
      };
      const inputBox = boxOf(el);
      const candidates = [];
      // Prefer the input itself only when it is really visible and on top.
      if (inputBox && inputBox.hitOk) candidates.push(inputBox);
      for (const n of [label, el.closest('li')]) {
        if (!n) continue;
        const c = boxOf(n);
        if (c) candidates.push(c);
      }
      if (inputBox && !inputBox.hitOk) candidates.push(inputBox);
      return JSON.stringify({ matched: true, count: inputs.length, ratingText, candidates, value: el.value });
    })()`;
    const verifyJs = `(() => {
      const labelText = ${LABEL_TEXT_FN};
      const inputs = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || ''));
      const el = inputs.find(i => Number(i.value) === ${want});
      const ul = document.querySelector('ul[aria-label="Rating"], [aria-label="Rating"]');
      return JSON.stringify({
        checked: !!(el && el.checked),
        ariaChecked: el ? String(el.getAttribute('aria-checked') || '') : '',
        ratingTextAfter: labelText(ul),
      });
    })()`;

    const readJson = async (js) => {
      const raw = await B.ev(lane, js).catch(() => null);
      try { return JSON.parse(raw || 'null'); } catch (e) { return null; }
    };

    const before = await readJson(probeJs);
    const attempt = {
      matched: !!(before && before.matched),
      targetTag: null, box: null, hitSummary: null,
      checkedAfter: false, ariaChecked: '', ratingTextBefore: (before && before.ratingText) || '',
      ratingTextAfter: (before && before.ratingText) || '', clickedVia: 'cdp-mouse',
      retries: 0, accepted: false, acceptedBy: null, count: before ? before.count : 0,
    };
    if (!before || !before.matched || !before.candidates || !before.candidates.length) {
      return { matched: attempt.matched, count: attempt.count, value: want, selected: false, attempt };
    }

    const candidates = before.candidates;
    for (let i = 0; i < 2; i++) {
      // Retry once with the next element (label <-> input) or the same box.
      const c = candidates[i % candidates.length];
      attempt.targetTag = c.tag;
      attempt.box = { x: c.x, y: c.y, w: c.w, h: c.h };
      attempt.hitSummary = c.hitSummary;
      attempt.retries = i;
      try {
        await human.clickHuman(B, sid, { x: c.x, y: c.y }, { rnd: () => clickRng.float(), sleepFn: sleep });
      } catch (e) { /* try the next candidate */ }
      // eslint-disable-next-line no-await-in-loop
      await sleep(180 + clickRng.int(0, 180));
      // eslint-disable-next-line no-await-in-loop
      const after = await readJson(verifyJs);
      attempt.checkedAfter = !!(after && after.checked);
      attempt.ariaChecked = (after && after.ariaChecked) || '';
      attempt.ratingTextAfter = (after && after.ratingTextAfter) || '';
      const selected = attempt.checkedAfter || attempt.ariaChecked === 'true';
      if (attempt.ratingTextBefore) {
        // A label exists: it must change and stop saying "Select your rating".
        const labelChanged = !!attempt.ratingTextAfter
          && attempt.ratingTextAfter !== attempt.ratingTextBefore
          && !/select your rating/i.test(attempt.ratingTextAfter);
        attempt.accepted = selected && labelChanged;
        if (attempt.accepted) attempt.acceptedBy = 'checked+label';
      } else {
        // No label on this widget: trust the radio state and let the modal gates
        // (before submit / 3s after submit) catch a React state that did not take.
        attempt.accepted = selected;
        if (attempt.accepted) attempt.acceptedBy = 'checked';
      }
      if (attempt.accepted) break;
    }
    // Some Yelp builds render the stars as a radio group whose React state only
    // updates from a synthetic DOM event (a raw CDP mouse click can set the DOM
    // checked flag without firing the handler). Fall back to dispatching the
    // full pointer/mouse/click sequence on the label, then input/change.
    if (!attempt.accepted) {
      const fallbackJs = `(() => {
        const inputs = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || ''));
        const el = inputs.find(i => Number(i.value) === ${want});
        if (!el) return JSON.stringify({ ok: false });
        const id = el.id || '';
        const label = (id && document.querySelector('label[for="' + id + '"]')) || el.closest('label') || el.closest('li');
        const fire = (n, type, Ctor) => { try { n.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, button: 0 })); } catch (e) {} };
        for (const n of [label, el.closest('li'), el]) {
          if (!n) continue;
          fire(n, 'pointerdown', PointerEvent);
          fire(n, 'mousedown', MouseEvent);
          fire(n, 'pointerup', PointerEvent);
          fire(n, 'mouseup', MouseEvent);
          try { n.click(); } catch (e) {}
        }
        el.checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return JSON.stringify({ ok: true, checked: !!el.checked });
      })()`;
      await B.ev(lane, fallbackJs).catch(() => null);
      await sleep(300);
      const after = await readJson(verifyJs);
      attempt.checkedAfter = !!(after && after.checked);
      attempt.ariaChecked = (after && after.ariaChecked) || '';
      attempt.ratingTextAfter = (after && after.ratingTextAfter) || '';
      const selected = attempt.checkedAfter || attempt.ariaChecked === 'true';
      if (attempt.ratingTextBefore) {
        const labelChanged = !!attempt.ratingTextAfter
          && attempt.ratingTextAfter !== attempt.ratingTextBefore
          && !/select your rating/i.test(attempt.ratingTextAfter);
        attempt.accepted = selected && labelChanged;
        if (attempt.accepted) attempt.acceptedBy = 'dom-dispatch+label';
      } else {
        attempt.accepted = selected;
        if (attempt.accepted) attempt.acceptedBy = 'dom-dispatch';
      }
    }
    return { matched: true, count: before.count, value: want, selected: attempt.accepted, attempt };
  },

  // G1 helper: click the CTA, wait for the editor, report the selectors the
  // submit path will use. Never types, never submits.
  async _openReviewForm(B, lane, input) {
    const rng = human.liveRng(`open:${input.id || input.alias || 'unknown'}`);
    const pickRaw = await B.ev(lane, REVIEW_CTA_PICK_FN).catch(() => null);
    let cand = null;
    try { cand = JSON.parse(pickRaw || 'null'); } catch (e) { cand = null; }
    if (!cand || !cand.found) return { ctaClicked: 'missing', opened: false, error: 'cta_missing', ctaCandidate: cand };
    if (cand.kind === 'edit') {
      // A review already exists: never open the editor for a second submission.
      // The caller reconciles the author's review list and marks it already.
      return { ctaClicked: 'blocked', editExisting: true, opened: false, error: 'cta_edit_existing_review', ctaCandidate: cand };
    }
    if (cand.kind !== 'write' && cand.kind !== 'draft') {
      return { ctaClicked: 'unknown', opened: false, error: 'cta_unknown_kind', ctaCandidate: cand };
    }
    const clicked = await B.ev(lane, REVIEW_CTA_CLICK_JS).catch(() => 'error');
    if (clicked !== 'clicked') return { ctaClicked: clicked, opened: false, error: 'cta_' + clicked };
    await this._recoverReviewUrl(B, lane, input).catch(() => false);

    let probe = null;
    for (let i = 0; i < 18; i++) {
      await sleep(300 + rng.int(0, 250));
      const raw = await B.ev(lane, `(() => {
        const stars = [...document.querySelectorAll('input[type="radio"]')].filter(i => /^rating-/.test(i.name || '')).length;
        const ta = !!document.querySelector('textarea');
        const ce = !!document.querySelector('[contenteditable="true"][role="textbox"], [contenteditable="true"]');
        const btn = document.querySelector('button[data-testid="post-button"]');
        const submit = btn ? !btn.disabled : [...document.querySelectorAll('button,[role="button"]')]
          .some(e => /(post review|submit review)/i.test((e.textContent || '').trim()) && !e.disabled);
        return JSON.stringify({ stars, textarea: ta, editable: ce, submit, url: location.href, title: document.title });
      })()`).catch(() => null);
      try { probe = JSON.parse(raw || 'null'); } catch (e) { probe = null; }
      if (probe && (probe.textarea || probe.editable)) break;
    }
    if (!probe) return { ctaClicked: clicked, opened: false, error: 'probe_failed' };
    const star = (probe.textarea || probe.editable) ? await this._selectStar(B, lane, input.rating) : null;
    return {
      ctaClicked: clicked,
      ctaCandidate: cand,
      opened: !!(probe.textarea || probe.editable),
      stars: Number(probe.stars || 0),
      starCount: star ? star.count : 0,
      starValue: star ? star.value : null,
      starSelected: star ? !!star.selected : false,
      textarea: !!probe.textarea,
      editable: !!probe.editable,
      submit: !!probe.submit,
      url: probe.url || null,
      title: String(probe.title || '').slice(0, 120),
    };
  },

  // CDP Network tap: every POST to yelp.com in the submit window plus the JSON
  // responses, including bodies. Nothing touches the page's own JS objects.
  _networkTap(B, sid) {
    const tap = { posts: [], responses: [], finished: new Set(), bodies: new Map(), navigatedTo: null, stop: null, reset: null };
    if (typeof B.on !== 'function') return tap;
    const subs = [];
    subs.push(B.on('Network.requestWillBeSent', (p) => {
      try {
        const req = (p && p.request) || {};
        if (String(req.method || '').toUpperCase() !== 'POST') return;
        const url = String(req.url || '');
        if (!/yelp\.com/.test(url)) return;
        tap.posts.push({
          requestId: p.requestId, url, at: now(),
          bodyHead: String(req.postData || '').slice(0, 400),
          operationNames: operationNamesOf(req.postData),
          status: null, dataKeys: [], skipped: null,
        });
      } catch (e) { /* ignore */ }
    }));
    subs.push(B.on('Network.responseReceived', (p) => {
      try {
        const r = (p && p.response) || {};
        const url = String(r.url || '');
        if (!/yelp\.com/.test(url)) return;
        // Only responses to a POST that started inside this tap window count.
        const posted = tap.posts.find(x => x.requestId === p.requestId);
        if (!posted) return;
        tap.responses.push({
          requestId: p.requestId, url, status: Number(r.status) || 0,
          mimeType: String(r.mimeType || ''), at: now(), operationNames: posted.operationNames,
        });
      } catch (e) { /* ignore */ }
    }));
    // A body can only be read after the stream is complete; reading on
    // responseReceived can fail (or return a partial body) for chunked XHR.
    subs.push(B.on('Network.loadingFinished', (p) => {
      try { if (p && p.requestId) tap.finished.add(p.requestId); } catch (e) { /* ignore */ }
    }));
    subs.push(B.on('Page.frameNavigated', (p) => {
      try {
        const f = (p && p.frame) || {};
        if (!f.parentId && /yelp\.com/.test(String(f.url || ''))) tap.navigatedTo = String(f.url);
      } catch (e) { /* ignore */ }
    }));
    // Drop everything seen before the Post click: draft auto-saves and page
    // loads from the typing phase must never be mistaken for the submission.
    tap.reset = () => {
      tap.posts.length = 0;
      tap.responses.length = 0;
      tap.finished.clear();
      tap.bodies.clear();
      tap.navigatedTo = null;
    };
    tap.stop = () => { for (const un of subs) { try { if (typeof un === 'function') un(); } catch (e) { /* ignore */ } } };
    return tap;
  },

  // Read the body of each finished response and return only a real create-review
  // payload. Anything else is summarised on the post and the wait continues.
  async _tapResult(B, sid, tap) {
    if (!tap || !tap.responses || !tap.responses.length) return null;
    for (const r of tap.responses.slice()) {
      if (tap.bodies.has(r.requestId)) continue;
      // Wait for Network.loadingFinished: getResponseBody on an unfinished
      // stream is exactly how a CreateReview response gets missed.
      if (!tap.finished.has(r.requestId)) continue;
      if (!/json/i.test(r.mimeType) && !/gql|graphql|review|batch/i.test(r.url)) continue;
      let body = null;
      try {
        const b = await withTimeout(B.send('Network.getResponseBody', { requestId: r.requestId }, sid), 3000, CODES.TIMEOUT);
        body = (b && b.result && b.result.body) || null;
      } catch (e) { body = null; }
      if (!body) continue;
      tap.bodies.set(r.requestId, true);
      let json = null;
      try { json = JSON.parse(body); } catch (e) { json = null; }
      const post = tap.posts.find(x => x.requestId === r.requestId);
      if (post) { post.status = r.status; post.dataKeys = dataKeysOf(json); }
      const hit = findCreateReviewPayload(json, /** @type {any} */ (r.operationNames));
      if (hit) return { ok: true, status: r.status, body, json, entry: hit.entry, url: r.url };
      if (post) post.skipped = 'no_create_review';
    }
    return null;
  },

  // Visible dialog/modal state. Yelp shows hCaptcha / verify / error over the
  // form as a real dialog; capturing its text is the difference between "no
  // response" and knowing which wall blocked the submit.
  async _modalState(B, lane) {
    const raw = await B.ev(lane, `(() => {
      const vis = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0.1;
      };
      const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(vis);
      if (!dialogs.length) return null;
      const d = dialogs[0];
      return JSON.stringify({
        htmlClass: String(document.documentElement.className || '').slice(0, 200),
        dialogClass: String(d.className || '').slice(0, 200),
        text: String(d.innerText || d.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
        buttons: [...d.querySelectorAll('button,[role="button"],a')].map(b => (b.innerText || b.textContent || '').trim().slice(0, 60)).filter(Boolean).slice(0, 10),
        iframes: [...d.querySelectorAll('iframe')].map(f => String(f.src || '')).filter(Boolean).slice(0, 5),
        count: dialogs.length,
      });
    })()`).catch(() => null);
    try { return JSON.parse(raw || 'null'); } catch (e) { return null; }
  },

  // Drive the real form: click the CTA, pick stars, type into the editor, click
  // submit, and read the CreateReview response from the CDP Network layer.
  // No page monkey-patching: overriding window.fetch both misses XHR/bound
  // fetch/other endpoints and is an anti-bot tell.
  async _submitViaDom(B, lane, input, timeoutMs) {
    const rng = human.liveRng(`dom:${input.id || input.alias || 'unknown'}`);
    const rating = Math.max(1, Math.min(5, Number(input.rating) || 5));
    const sid = lane.sid;

    let cand = null;
    if (input.directForm === true) {
      let ready = false;
      for (let i = 0; i < 12 && !ready; i++) {
        // eslint-disable-next-line no-await-in-loop
        const probe = await B.ev(lane, `!!document.querySelector('textarea, [contenteditable="true"]')`).catch(() => false);
        ready = !!probe;
        if (!ready && i < 11) await sleep(300);
      }
      if (!ready) return { ok: false, error: 'direct_form_editor_missing' };
      cand = { found: true, kind: 'write', directForm: true };
    } else {
      const pickRaw = await B.ev(lane, REVIEW_CTA_PICK_FN).catch(() => null);
      try { cand = JSON.parse(pickRaw || 'null'); } catch (e) { cand = null; }
      if (!cand || !cand.found) return { ok: false, error: 'cta_missing', ctaCandidate: cand };
      if (cand.kind === 'edit') {
        // The account already has a live review here. Opening it would edit the
        // published text; treat it as terminal instead.
        return { ok: false, verdict: 'already', code: 'ALREADY_REVIEWED', ctaCandidate: cand };
      }
      if (cand.kind !== 'write' && cand.kind !== 'draft') {
        return { ok: false, error: 'cta_unknown_kind', ctaCandidate: cand };
      }
      const cta = await B.ev(lane, REVIEW_CTA_CLICK_JS).catch(() => 'error');
      if (cta !== 'clicked') return { ok: false, error: 'cta_' + cta, ctaCandidate: cand };
      await this._recoverReviewUrl(B, lane, input).catch(() => false);

      let ready = false;
      for (let i = 0; i < 12 && !ready; i++) {
        await sleep(300 + rng.int(0, 300));
        const probe = await B.ev(lane, `JSON.stringify({t:!!document.querySelector('textarea'), c:!!document.querySelector('[contenteditable="true"]')})`).catch(() => null);
        try { const p = JSON.parse(probe || '{}'); ready = !!(p.t || p.c); } catch (e) { ready = false; }
      }
      if (!ready) return { ok: false, error: 'editor_missing' };
    }

    const star = await this._selectStar(B, lane, rating);
    if (!star.matched || !star.selected) {
      // Never click Post without a confirmed rating: Yelp only opens a modal
      // ("Select your rating") and sends no mutation at all.
      return {
        ok: false, error: 'star_not_accepted:' + (star.matched ? 'not_checked' : 'missing'),
        submitAttempt: { starAttempt: star.attempt, ctaCandidate: cand },
      };
    }
    await sleep(200 + rng.int(0, 400));

    const focused = await B.ev(lane, `(() => {
      const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
      if (!el) return false;
      el.focus();
      return true;
    })()`).catch(() => false);
    if (!focused) return { ok: false, error: 'editor_focus_failed' };

    const text = String(input.comment || '');
    const normalize = v => String(v || '').trim().replace(/\s+/g, ' ');
    const want = normalize(text);
    const editorValueJs = `(() => {
      const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
      if (!el) return '';
      const v = el.value !== undefined && el.value !== null ? el.value : (el.innerText || el.textContent || '');
      return String(v);
    })()`;
    const editorText = async () => normalize(await B.ev(lane, editorValueJs).catch(() => ''));

    // Yelp auto-saves a draft from the previous attempt. Read it first, and
    // only type after the editor is verifiably empty (or skip typing when the
    // draft already equals the exact text we want).
    const editorInitial = await editorText();
    const editorInitialLen = editorInitial.length;
    let editorCleared = false;
    let editorSkippedTyping = false;
    let typingSummary = null;
    if (editorInitial === want) {
      editorSkippedTyping = true;
    } else {
      if (editorInitialLen > 0) {
        // React/Lexical ignore Input.insertText into a dirty editor. Select the
        // whole content through the DOM Selection API, then send a trusted
        // Backspace with code/VK fields; verify "" before typing.
        const selectAllJs = `(() => {
          const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
          if (!el) return false;
          el.focus();
          if (el.tagName === 'TEXTAREA') { el.select(); return true; }
          const r = document.createRange();
          r.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          return true;
        })()`;
        let afterClear = editorInitial;
        for (let attempt = 1; attempt <= 2 && afterClear.length; attempt++) {
          if (attempt === 1) {
            await B.send('Input.dispatchKeyEvent', {
              type: 'rawKeyDown', key: 'Backspace', code: 'Backspace',
              windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, commands: ['selectAll'],
            }, sid).catch(() => null);
          } else {
            await B.ev(lane, selectAllJs).catch(() => false);
            await B.send('Input.dispatchKeyEvent', {
              type: 'rawKeyDown', key: 'Backspace', code: 'Backspace',
              windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, commands: ['deleteBackward'],
            }, sid).catch(() => null);
          }
          await B.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, sid).catch(() => null);
          await sleep(180);
          afterClear = await editorText();
        }
        if (afterClear.length) {
          return {
            ok: false, error: 'EDITOR_CLEAR_FAILED:' + afterClear.length,
            submitAttempt: { editorInitialLen, editorBeforeLen: afterClear.length, editorCleared, editorSkippedTyping, ctaCandidate: cand },
          };
        }
        editorCleared = true;
      }
      // Human typing: rawKeyDown -> Input.insertText -> keyUp per character,
      // skewed inter-key delays, punctuation pauses, occasional typo + Backspace.
      typingSummary = await human.humanType(B, sid, text, {
        rnd: () => rng.float(), sleepFn: sleep, budgetMs: 50000,
      });
    }

    let have = editorSkippedTyping ? want : await editorText();
    const editorBeforeLen = have.length;
    const ratio = t => (want.length ? t.length / want.length : 0);
    if (ratio(have) < 0.95) {
      // Append only what is missing, then re-measure. execCommand triggers the
      // input events React uses; setting .value directly would not.
      const remaining = want.slice(Math.min(have.length, want.length));
      await B.ev(lane, `(() => {
        const el = document.querySelector('[contenteditable="true"][role="textbox"]') || document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
        if (!el) return false;
        el.focus();
        return document.execCommand('insertText', false, ${JSON.stringify(remaining)});
      })()`).catch(() => false);
      await sleep(300);
      have = await editorText();
    }
    const editorLen = have.length;
    // Exact match after whitespace normalization: the editor must contain
    // precisely the approved text, never a substring or a duplicated body.
    const verdict = editorLengthVerdict(have, want);
    if (verdict !== 'ok') {
      return {
        ok: false, error: 'text_mismatch:' + editorLen + '/' + want.length,
        submitAttempt: { editorInitialLen, editorBeforeLen, editorAfterLen: editorLen, editorCleared, editorSkippedTyping, ctaCandidate: cand },
      };
    }

    // Real mouse click on the button box: React/Lexical only react reliably to
    // trusted pointer events. `.click()` stays as a last-resort fallback.
    const boxRaw = await B.ev(lane, `(() => {
      const btn = document.querySelector('button[data-testid="post-button"]');
      const el = btn || [...document.querySelectorAll('button,[role="button"]')].find(e => /(post review|submit review)/i.test((e.textContent || '').trim()));
      if (!el) return JSON.stringify({ found: false });
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const cx = Math.round(r.x + r.width / 2);
      const cy = Math.round(r.y + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      const hij = hit ? (hit.closest('button,[role="button"],a') || hit) : null;
      const inViewport = r.top >= 0 && r.left >= 0 && r.bottom <= (window.innerHeight || 0) && r.right <= (window.innerWidth || 0);
      return JSON.stringify({
        found: true, disabled: !!el.disabled, selector: btn ? 'post-button' : 'text-match',
        x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height),
        inViewport,
        hitMatchesButton: !!(hij && (hij === el || el.contains(hij) || hij.contains(el))),
        hitSummary: hit ? ((hit.tagName || '') + (hit.getAttribute && hit.getAttribute('data-testid') ? '[' + hit.getAttribute('data-testid') + ']' : '') + (hit.className && typeof hit.className === 'string' ? '.' + String(hit.className).split(/\\s+/).slice(0, 3).join('.') : '')).slice(0, 120) : 'none',
        text: (el.textContent || '').trim().slice(0, 40),
      });
    })()`).catch(() => null);
    let box = null;
    try { box = JSON.parse(boxRaw || 'null'); } catch (e) { box = null; }
    const submitAttempt = {
      selector: (box && box.selector) || 'missing',
      disabled: !!(box && box.disabled),
      found: !!(box && box.found),
      box: box ? { x: box.x, y: box.y, w: box.w, h: box.h } : null,
      inViewport: !!(box && box.inViewport),
      hitMatchesButton: !!(box && box.hitMatchesButton),
      hitSummary: (box && box.hitSummary) || null,
      text: (box && box.text) || '',
      ctaCandidate: cand,
      starAttempt: star.attempt || null,
      editorInitialLen,
      editorBeforeLen,
      editorAfterLen: null,
      editorCleared,
      editorSkippedTyping,
      typing: typingSummary,
      posts: [],
      domErrors: [],
      modal: null,
      navigatedTo: null,
      at: new Date().toISOString(),
    };
    if (!box || !box.found) { submitAttempt.editorAfterLen = have.length; return { ok: false, error: 'submit_missing_or_disabled', submitAttempt }; }
    if (box.disabled) { submitAttempt.disabled = true; submitAttempt.editorAfterLen = have.length; return { ok: false, error: 'submit_missing_or_disabled', submitAttempt }; }

    const urlBefore = await B.ev(lane, 'location.href').catch(() => null);
    // A dialog already open means the form is not ready to submit.
    const preModal = await this._modalState(B, lane).catch(() => null);
    if (preModal) {
      submitAttempt.modal = preModal;
      submitAttempt.editorAfterLen = have.length;
      return { ok: false, error: 'modal_before_submit', submitAttempt };
    }
    // Last safe point to claim the target slot. A refusal here aborts before
    // any submit traffic; the action engine maps it to ACTION_RETRY.
    if (typeof input.onPhase === 'function') await input.onPhase('submit');
    let tap = null;
    try {
      await B.send('Network.enable', {}, sid);
      tap = this._networkTap(B, sid);
      // Window starts here: only requests triggered by the Post click count.
      if (tap && typeof tap.reset === 'function') tap.reset();
      // Human click: curved path + hover + press/release with jitter.
      await human.clickHuman(B, sid, { x: box.x, y: box.y }, { rnd: () => rng.float(), sleepFn: sleep });
    } catch (e) {
      // Fall back to a DOM click; capture still runs because Network.enable was
      // attempted before the click.
      tap = tap || this._networkTap(B, sid);
      await B.ev(lane, `(() => {
        const btn = document.querySelector('button[data-testid="post-button"]');
        const el = btn || [...document.querySelectorAll('button,[role="button"]')].find(e => /(post review|submit review)/i.test((e.textContent || '').trim()));
        if (el) el.click();
        return !!el;
      })()`).catch(() => {});
    }

    const deadline = now() + Math.max(5000, Number(timeoutMs || 30000));
    const startUrl = urlBefore || null;
    const loopStart = now();
    let failFastModal = null;
    let result = null;
    while (now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      result = await this._tapResult(B, sid, tap).catch(() => null);
      if (result) break;
      // A new dialog plus no GQL POST means the click was rejected client-side;
      // spending the full 30s adds nothing.
      if (now() - loopStart > 3000) {
        const hasGqlPost = !!(tap && tap.posts && tap.posts.some(p => /\/gql|graphql/i.test(p.url)));
        if (!hasGqlPost) {
          // eslint-disable-next-line no-await-in-loop
          const m = await this._modalState(B, lane).catch(() => null);
          if (m) { failFastModal = m; break; }
        }
      }
      if (tap && tap.navigatedTo && (!startUrl || tap.navigatedTo !== startUrl)) {
        result = { ok: true, status: 200, body: '', json: null, navigatedTo: tap.navigatedTo };
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }

    submitAttempt.posts = (tap && tap.posts ? tap.posts : []).map(p => ({
      url: p.url, at: p.at, operationNames: p.operationNames || [],
      status: p.status, dataKeys: p.dataKeys || [], skipped: p.skipped || null,
      bodyHead: p.bodyHead,
    }));
    submitAttempt.navigatedTo = (tap && tap.navigatedTo) || null;
    const editorAfter = await editorText().catch(() => '');
    submitAttempt.editorAfterLen = editorAfter.length;
    submitAttempt.domErrors = await B.ev(lane, `(() => {
      const nodes = [...document.querySelectorAll('[role="alert"],[data-testid*="error" i],[class*="alert" i],[class*="error" i]')];
      return JSON.stringify(nodes.slice(0, 5).map(n => (n.innerText || n.textContent || '').trim().slice(0, 160)).filter(Boolean));
    })()`).catch(() => '[]');
    /** @type {any} */ (submitAttempt).domErrors = (() => { try { return JSON.parse(/** @type {any} */ (submitAttempt).domErrors || '[]'); } catch (e) { return []; } })();
    if (tap && typeof tap.stop === 'function') tap.stop();

    if (result) return { ...result, submitAttempt };
    if (failFastModal) {
      submitAttempt.modal = failFastModal;
      return { ok: false, error: 'modal_after_submit', submitAttempt };
    }
    submitAttempt.modal = await this._modalState(B, lane).catch(() => null);
    return { ok: false, error: 'no_response', submitAttempt };
  },

  // G1 entry point: run the whole journey on a real Chrome profile and stop
  // before the submit click. Used by `act --dry-run` with browser transport.
  async previewJourney(ctx, job) {
    const input = {
      ...this._createInput(job),
      alias: job.alias || null,
      biz: job.biz || null,
      city: job.city || null,
      ts: job.ts,
      id: job.id,
      profileDir: job.profileDir || null,
      locale: job.locale || 'en-US',
      tz: job.tz || null,
      dryRun: true,
      handle: job.handle || null,
      resolveVisit: job.resolveVisit || null,
    };
    return this.browserSem.use(() => withTimeout(
      this._createInBrowser(ctx, input),
      Number(this.cfg.timeouts.browserCreateMs || 90000),
      CODES.TIMEOUT,
    ));
  },

  async _createInBrowser(ctx, input) {
    let openBrowser = null;
    let setupTab = null;
    const useGpm = require('../../browser/posting').isManaged(this.cfg);
    if (useGpm) {
      // Nexium/GPMLogin owns the browser + fingerprint. Never apply the
      // local-login fingerprint overrides; only enable the CDP domains.
      setupTab = require('../../browser/posting').moduleFor(this.cfg).setupLane;
    } else {
      try {
        ({ openBrowser, setupTab } = require('../../browser/loginfarm'));
      } catch (e) {
        throw new AppError(CODES.CONFIG_ERROR, `browser transport unavailable: ${e.message}`, {
          hint: 'Chrome + pipeline/lib dependencies are required for actionTransport=browser',
        });
      }
    }
    const C = this.cfg.chrome || {};
    const cdpConnectMs = Math.max(5000, Number(C.cdpConnectMs || 25000));
    const cdpNavMs = Math.max(3000, Number(C.cdpNavMs || 20000));
    const cdpCreateMs = Math.max(5000, Number(C.cdpCreateMs || 30000));
    let B = input.handle || null;
    let owned = !B;
    let udd = null;
    let aborted = false;
    let submitStarted = false;
    let abortHandler = null;
    const externalPhase = input.onPhase;
    input = {
      ...input,
      onPhase: async phase => {
        if (externalPhase) await externalPhase(phase);
        if (phase === 'submit') submitStarted = true;
      },
    };
    try {
      if (owned && useGpm) {
        throw new AppError(CODES.CONFIG_ERROR, 'managed posting driver requires an active profile handle passed by the session opener', {
          hint: 'Run posting through run/post/batch so the session is seeded into the managed browser profile before submit.',
        });
      }
      if (owned) await launchStagger({ cfg: this.cfg, log: this.log });
      const opening = owned ? openBrowser({
        proxy: ctx.proxy(),
        cacheDir: require('path').join(this.cfg.cacheDir, 'farm'),
        // Persistent profile: the same user-data-dir across recon and action.
        profileDir: input.profileDir || undefined,
        // Real visitor profile by default; assets=false is opt-in test mode.
        assets: this.cfg.chrome && this.cfg.chrome.assets === false ? false : true,
      }) : Promise.resolve(B);
      try {
        B = await withTimeout(opening, cdpConnectMs, CODES.TIMEOUT);
      } catch (e) {
        // openBrowser cannot be cancelled; reap the browser if it arrives late.
        opening.then(late => closeBrowserAndProfile(late, {
          retries: C.profileDeleteRetries,
          delayMs: C.profileDeleteDelayMs,
          log: this.log,
        })).catch(() => {});
        throw e;
      }
      udd = B && B.chrome ? profileDirOfChild(B.chrome) : null;
      if (input.signal) {
        if (input.signal.aborted) {
          aborted = true;
          throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted before navigation', { phase: 'pre-submit', aborted: true });
        }
        abortHandler = () => {
          aborted = true;
          try { B.close(); } catch (e) { /* already gone */ }
        };
        input.signal.addEventListener('abort', abortHandler, { once: true });
      }
      const attached = await withTimeout(B.send('Target.attachToTarget', { targetId: B.first, flatten: true }), cdpNavMs, CODES.TIMEOUT);
      const sid = attached && attached.result && attached.result.sessionId;
      if (!sid) throw new AppError(CODES.NETWORK_TIMEOUT, 'browser: cannot attach to page');
      const lane = { sid };
      const assets = this.cfg.chrome && this.cfg.chrome.assets === false ? false : true;
      await withTimeout(setupTab(B, lane, { tz: input.tz || ctx.tz || null, locale: input.locale || 'en-US', assets }), cdpNavMs, CODES.TIMEOUT);
      // A persistent profile that is already logged in owns the cookie jar.
      // Re-injecting the SQLite snapshot would overwrite fresher cookies
      // (and rotate/expire them) for no reason.
      for (const c of (input.profileLoggedIn ? [] : (ctx.cookies || []))) {
        try {
          await withTimeout(B.send('Network.setCookie', {
            name: c.name,
            value: c.value,
            domain: c.domain || '.yelp.com',
            path: c.path || '/',
            secure: c.secure !== false,
            httpOnly: !!c.httpOnly,
            url: `https://${HOST}/`,
          }, sid), 5000, CODES.TIMEOUT);
        } catch (e) { /* a cookie may be scoped differently; page fetch still uses the jar */ }
      }
      await withTimeout(B.send('Page.navigate', { url: `https://${HOST}/` }, sid), cdpNavMs, CODES.TIMEOUT);
      const navEnd = now() + cdpNavMs;
      while (now() < navEnd) {
        let state = null;
        try { state = await withTimeout(B.ev(lane, 'document.readyState'), 2500, CODES.TIMEOUT); } catch (e) { state = null; }
        if (state === 'complete' || state === 'interactive') break;
        await sleep(250);
      }

      // Journey before mutation. A review submitted from a cold home page with
      // no /biz/<alias> visit has no navigation chain behind it; Yelp scores the
      // gap as "API call without page load" and it is a hard trigger. The
      // sequence here is search -> business page -> scroll/dwell -> mutate, with
      // the origin and timezone read from the page that was actually opened.
      let origin = input.reviewOrigin;
      let journey = { ok: false, steps: [] };
      let lastHtml = '';
      if (input.alias && (C.journey !== false)) {
        const bj = await this._browseJourney(B, lane, sid, input, cdpNavMs).catch(e => ({
          journey: { ok: false, steps: [], error: String((e && e.message) || e).slice(0, 120) }, html: '',
        }));
        journey = bj.journey || journey;
        lastHtml = bj.html || '';
        if (journey.origin) origin = journey.origin;
        // The /biz page already carries the hours text. Recompute timeVisited
        // from it before the form is filled, so a missing hours_json does not
        // force an extra browser or a second navigation. The resolved value is
        // used as-is (no clamp back into a 10:00-17:00 window): a 18:00-23:00
        // business must produce an evening timestamp.
        if (typeof input.resolveVisit === 'function' && journey.hours) {
          try {
            const ts = input.resolveVisit(journey.hours);
            if (Number(ts)) {
              input.ts = Number(ts);
              input.timeVisited = Number(ts);
            }
          } catch (e) { /* hours are soft: keep the sampled fallback */ }
        }
      }
      if (journey.blocked && input.biz) {
        const fb = await this._directFormJourney(B, lane, sid, input, cdpNavMs).catch(() => null);
        if (fb && fb.journey) {
          if (fb.journey.ok) {
            journey = fb.journey;
            lastHtml = fb.html || lastHtml;
            if (journey.origin) origin = journey.origin;
          } else {
            const prevSteps = Array.isArray(journey.steps) ? journey.steps : [];
            const fbSteps = Array.isArray(fb.journey.steps) ? fb.journey.steps : [];
            journey.steps = prevSteps.concat(fbSteps);
            if (fb.journey.page) journey.page = fb.journey.page;
            if (!journey.blocked && fb.journey.blocked) journey.blocked = fb.journey.blocked;
          }
        }
      }

      const pageError = () => {
        const code = journey.blocked === 'CHALLENGE_BLOCKED' ? CODES.CHALLENGE_BLOCKED : CODES.PAGE_LOAD_INCOMPLETE;
        const err = new AppError(code, `page ${journey.blocked}: ${(journey.page && journey.page.url) || journalUrl(journey)}`, {
          body: String(lastHtml || '').slice(0, 200000),
          url: (journey.page && journey.page.url) || null,
          status: (journey.page && journey.page.status) || null,
          journey,
        });
        /** @type {any} */ (err).url = (journey.page && journey.page.url) || null;
        return err;
      };
      const journalUrl = j => (j && j.steps && j.steps.length ? j.steps[j.steps.length - 1].url : '');

      if (input.dryRun) {
        if (journey.blocked) throw pageError();
        if (journey.directForm || journey.formFallback) {
          return {
            status: 0, verdict: 'preview', encid: null,
            shape: { preview: true, directForm: true }, journey,
            preview: { origin, tz: journey.tz || null, form: journey.form || null },
          };
        }
        if (!journey.ok || !journey.form || !journey.form.cta) {
          const err = new DriftError('browser preview: review CTA not found on business page', {
            stage: 'action', status: (journey.page && journey.page.status) || 0,
            body: String(lastHtml || '').slice(0, 200000),
            missing: ['write-review-cta', 'journey.form.cta'],
            journey, url: (journey.page && journey.page.url) || null,
          });
          /** @type {any} */ (err).url = (journey.page && journey.page.url) || null;
          throw err;
        }
        const opened = await this._openReviewForm(B, lane, input).catch(() => ({ opened: false, error: 'exception' }));
        journey.form = { ...(journey.form || {}), ...opened };
        if (!opened.opened) {
          if (/** @type {any} */ (opened).editExisting) {
            const rec = await this._reconcileEdit(ctx, input.alias);
            return {
              status: 200, code: 'CANNOT_CREATE_REVIEW_UPDATE', encid: rec.encid,
              verdict: 'already', via: 'edit-cta-reconcile', shape: { kind: 'reconcile' }, journey,
            };
          }
          const err = new DriftError('browser preview: review form did not open after CTA click', {
            stage: 'action', status: (journey.page && journey.page.status) || 0,
            body: String(lastHtml || '').slice(0, 200000),
            missing: ['review-form', 'textarea or contenteditable', `probe:${opened.error || 'no-editor'}`],
            journey, url: (journey.page && journey.page.url) || null,
          });
          /** @type {any} */ (err).url = (journey.page && journey.page.url) || null;
          throw err;
        }
        return {
          status: 0, verdict: 'preview', encid: null, shape: { preview: true }, journey,
          preview: { origin, tz: journey.tz || null, form: journey.form || null },
        };
      }

      if (journey.blocked) throw pageError();

      // DOM only. If the page is a challenge/blank shell the error is a load
      // failure; only a fully loaded biz page with a missing form is drift.
      const payloadInput = { ...input, reviewOrigin: origin, directForm: !!(journey.formFallback || journey.directForm) };
      const dom = await this._submitViaDom(B, lane, payloadInput, cdpCreateMs)
        .catch(e => {
          // Action-engine refusals (target slot, abort) must reach the engine;
          // they are not selector drift.
          if (e && e.name === 'AppError') throw e;
          return { ok: false, error: 'exception:' + String((e && e.message) || e).slice(0, 80) };
        });
      if (aborted) {
        throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted after submit timeout', {
          phase: submitStarted ? 'submit' : 'pre-submit', aborted: true,
        });
      }
      if (dom && dom.verdict === 'already') {
        return {
          status: 200, code: dom.code || 'ALREADY_REVIEWED', encid: null,
          verdict: 'already', via: 'cta-edit-abort', shape: { kind: 'reconcile' }, journey,
          submitAttempt: (dom && dom.submitAttempt) || null,
        };
      }
      if (dom && /** @type {any} */ (dom).editExisting) {
        const rec = await this._reconcileEdit(ctx, input.alias);
        return {
          status: 200, code: 'CANNOT_CREATE_REVIEW_UPDATE', encid: rec.encid,
          verdict: 'already', via: 'edit-cta-reconcile', shape: { kind: 'reconcile' },
          journey, submitAttempt: (dom && dom.submitAttempt) || null,
        };
      }
      if (!dom || !dom.ok) {
        const state = await this._pageState(B, lane);
        const html = await B.ev(lane, 'document.documentElement.outerHTML').catch(() => '');
        const page = classifyPageLoad({ status: state.status, html, url: state.url });
        const ctxNow = {
          ...journey,
          page: { url: state.url, status: state.status, bytes: page.bytes, readyState: state.readyState },
          blocked: page.code || journey.blocked || null,
        };
        if (page.code) {
          const code = page.code === 'CHALLENGE_BLOCKED' ? CODES.CHALLENGE_BLOCKED : CODES.PAGE_LOAD_INCOMPLETE;
          const err = new AppError(code, `dom page ${page.code}: ${state.url}`, {
            body: String(html || '').slice(0, 200000), url: state.url, status: state.status, journey: ctxNow,
          });
          /** @type {any} */ (err).url = state.url;
          throw err;
        }
        const err = new DriftError(`DOM submit failed: ${dom && dom.error ? dom.error : 'unknown'}`, {
          stage: 'action', status: state.status || 0, body: String(html || '').slice(0, 200000),
          missing: [`dom:${dom && dom.error ? dom.error : 'unknown'}`, 'browser review form', 'submit control'],
          journey: ctxNow, submitAttempt: (dom && dom.submitAttempt) || (dom && dom.ctaCandidate ? { ctaCandidate: dom.ctaCandidate } : null), url: state.url,
        });
        /** @type {any} */ (err).url = state.url;
        throw err;
      }
      // Page unloaded before the CreateReview body arrived: the review_share
      // redirect carries the created review's own encid.
      const navEncid = encidFromReviewShare(dom && dom.navigatedTo, input.biz);
      if (navEncid && (!dom.json || !createReviewEntry(dom.json))) {
        return {
          status: 200, code: 'OK', encid: navEncid, verdict: 'created', via: 'navigation',
          shape: { kind: 'navigation', url: dom.navigatedTo },
          journey, submitAttempt: (dom && dom.submitAttempt) || null, mode: 'dom',
        };
      }

      let classified;
      try {
        classified = this._classifyWithMeta(dom, journey);
      } catch (e) {
        throw e;
      }
      return { ...classified, journey, submitAttempt: (dom && dom.submitAttempt) || null, mode: 'dom' };
    } catch (e) {
      if (aborted) {
        throw new AppError(CODES.NETWORK_TIMEOUT, 'create aborted after submit timeout', {
          phase: submitStarted ? 'submit' : 'pre-submit', aborted: true,
        });
      }
      if (isCdpDisconnectError(e)) {
        if (B && B.chrome && B.chrome.pid) killBrowserTree(B.chrome.pid);
        throw new AppError(CODES.NETWORK_TIMEOUT, `CDP disconnected: ${truncate(e.message, 160)}`, { fastFail: true });
      }
      throw e;
    } finally {
      if (input.signal && abortHandler) {
        try { input.signal.removeEventListener('abort', abortHandler); } catch (e) { /* ignore */ }
      }
      if (B && owned) {
        await closeBrowserAndProfile(B, {
          dir: udd,
          keep: !!input.profileDir,
          retries: C.profileDeleteRetries,
          delayMs: C.profileDeleteDelayMs,
          log: this.log,
        });
      }
    }
  }

};

module.exports = { methods, HOST };
