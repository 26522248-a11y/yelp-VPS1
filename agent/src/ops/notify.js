'use strict';
// Optional remote alerts (webhook/Telegram) with a dedupe window. Tokens are
// read from env first, then from `agent/data/notify.json` (gitignored).

const fs = require('fs');
const path = require('path');
const { atomicWrite, now, truncate } = require('../core/util');

function readEnv(name) { return name ? process.env[name] || '' : ''; }

function credsFile(cfg) { return path.join(cfg.dataDir, 'notify.json'); }

function readCreds(cfg) {
  try { return JSON.parse(fs.readFileSync(credsFile(cfg), 'utf8')) || {}; } catch (e) { return {}; }
}

function saveCreds(cfg, patch) {
  try {
    const next = { ...readCreds(cfg), ...patch };
    atomicWrite(credsFile(cfg), JSON.stringify(next));
    try { fs.chmodSync(credsFile(cfg), 0o600); } catch (e) { /* NTFS best effort */ }
    return next;
  } catch (e) { return null; }
}

async function discoverChat(token, cfg) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=10&timeout=0`, {
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json();
    const updates = Array.isArray(body.result) ? body.result : [];
    for (let i = updates.length - 1; i >= 0; i--) {
      const msg = updates[i].message || updates[i].channel_post || updates[i].edited_message;
      const chat = msg && msg.chat;
      if (chat && chat.id) {
        saveCreds(cfg, { chatId: String(chat.id) });
        return String(chat.id);
      }
    }
  } catch (e) { /* no update available yet */ }
  return '';
}

function dedupeFile(cfg) { return path.join(cfg.dataDir, 'alert-dedupe.json'); }

function deduped(cfg, key) {
  const file = dedupeFile(cfg);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { state = {}; }
  const t = now();
  for (const k of Object.keys(state)) if (t - Number(state[k] || 0) > 24 * 3600e3) delete state[k];
  const windowMs = Math.max(30, Number(cfg.alerting.dedupeSec || 900)) * 1000;
  if (t - Number(state[key] || 0) < windowMs) return true;
  state[key] = t;
  try { atomicWrite(file, JSON.stringify(state)); } catch (e) { /* best effort */ }
  return false;
}

async function post(url, body, headers = {}, timeoutMs = 10000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.ok;
}

async function send(cfg, event, payload = {}) {
  if (!cfg || !cfg.alerting || !cfg.alerting.enabled) return { skipped: 'disabled' };
  // Optional hard filter for an owner who wants the bot to carry review events
  // only. Infra/safety alerts stay available by leaving this false.
  if (cfg.alerting.reviewOnly && !/^review_/.test(String(event))) return { skipped: 'review_only' };
  const key = `${event}:${payload.key || payload.code || payload.reason || ''}`;
  if (deduped(cfg, key)) return { skipped: 'dedupe' };
  const text = payload.text
    ? truncate(String(payload.text), 3000)
    : `[agent] ${event}${payload.code ? ` code=${payload.code}` : ''}: ${truncate(JSON.stringify(payload), 1200)}`;
  const file = readCreds(cfg);
  const out = { webhook: false, telegram: false };
  const webhook = readEnv(cfg.alerting.webhookEnv) || file.webhook || '';
  if (webhook) {
    try { out.webhook = await post(webhook, { event, text, payload }); } catch (e) { out.webhookError = String(e.message || e).slice(0, 160); }
  }
  const token = readEnv(cfg.alerting.telegramTokenEnv) || file.token || '';
  let chat = readEnv(cfg.alerting.telegramChatEnv) || file.chatId || '';
  if (token && !chat) chat = await discoverChat(token, cfg);
  if (token && chat) {
    try {
      out.telegram = await post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text }, {}, 10000);
    } catch (e) { out.telegramError = String(e.message || e).slice(0, 160); }
  }
  if (!webhook && !(token && chat)) {
    out.skipped = 'no_channel';
    try {
      atomicWrite(path.join(cfg.dataDir, 'ALERT-local.json'), JSON.stringify({
        at: new Date().toISOString(), event, text, payload,
      }, null, 1) + '\n');
      out.local = true;
    } catch (e) { /* local alert is best effort */ }
  }
  return out;
}

const { reviewLink } = require('../core/reviewLink');

function fmtWhen(at) {
  const d = at ? new Date(at) : new Date();
  if (Number.isNaN(d.getTime())) return String(at || '');
  return `${d.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

function reviewLabel(info) {
  const name = info && info.name ? String(info.name) : '';
  const alias = info && info.alias ? String(info.alias) : '';
  return name ? `${name} (${alias})` : alias;
}

// Shared body: identity first, then the permalink and the review text. Text is
// collapsed to one paragraph and capped so a 400-word review cannot push the
// message past Telegram's practical reading size.
function reviewBody(info, lines) {
  const where = reviewLabel(info);
  if (where) lines.push(`Quán: ${where}`);
  if (info.account) lines.push(`Account: ${info.account}`);
  if (info.rating != null && info.rating !== '') lines.push(`Rating: ${info.rating}★`);
  if (info.encid) lines.push(`Review ID: ${info.encid}`);
  if (info.at) lines.push(`Lúc: ${fmtWhen(info.at)}`);
  const link = info.link || reviewLink(info.alias, info.encid);
  if (link) lines.push(`Link: ${link}`);
  const text = info.text ? String(info.text).replace(/\s+/g, ' ').trim() : '';
  if (text) lines.push('', 'Nội dung:', truncate(text, 2000));
  return lines.join('\n');
}

function reviewDoneText(info = {}) {
  return reviewBody(info, ['✅ REVIEW ĐÃ ĐĂNG']);
}

function reviewAlreadyText(info = {}) {
  return reviewBody(info, ['ℹ️ REVIEW ĐÃ CÓ (ALREADY)']);
}

function reviewNrText(info = {}) {
  const lines = ['⚠️ REVIEW BỊ ĐẨY NR'];
  if (info.bucket) lines.push(`Bucket: ${info.bucket}`);
  if (info.prevBucket) lines.push(`Trước đó: ${info.prevBucket}`);
  return reviewBody(info, lines);
}

function reviewRemovedText(info = {}) {
  const lines = ['🗑️ REVIEW BỊ XOÁ'];
  if (info.bucket) lines.push(`Bucket: ${info.bucket}`);
  if (info.prevBucket) lines.push(`Trước đó: ${info.prevBucket}`);
  return reviewBody(info, lines);
}

function reviewDone(cfg, info = {}) {
  return send(cfg, 'review_done', {
    ...info,
    key: `review_done:${info.encid || info.id || info.alias || info.account || ''}`,
    text: reviewDoneText(info),
  });
}

function reviewAlready(cfg, info = {}) {
  return send(cfg, 'review_already', {
    ...info,
    key: `review_already:${info.encid || info.id || info.alias || info.account || ''}`,
    text: reviewAlreadyText(info),
  });
}

function reviewNr(cfg, info = {}) {
  return send(cfg, 'review_nr', {
    ...info,
    key: `review_nr:${info.encid || info.alias || info.account || ''}`,
    text: reviewNrText(info),
  });
}

function reviewRemoved(cfg, info = {}) {
  return send(cfg, 'review_removed', {
    ...info,
    key: `review_removed:${info.encid || info.alias || info.account || ''}`,
    text: reviewRemovedText(info),
  });
}

module.exports = {
  send, reviewDone, reviewAlready, reviewNr, reviewRemoved,
  reviewDoneText, reviewAlreadyText, reviewNrText, reviewRemovedText, reviewLink,
};
