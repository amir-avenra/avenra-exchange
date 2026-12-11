// Telegram bot: answers /start with a welcome message that opens the mini app.
// Runs on long polling (getUpdates) — no webhook needed. Telegram signs the
// mini-app auth separately; this bot only sends messages, so setWebhook is
// never required for it to work.
//
// The welcome message is the FIRST thing a new user sees after pressing
// Start, and it carries its own button into the mini app — separate from
// the BotFather menu button. The button is a Telegram web_app button, so
// it opens the mini app right inside the chat.
//
// Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_MINI_APP_URL (the mini-app
// address; defaults to the current tunnel URL — update it in .env whenever
// the public address changes, e.g. a new tunnel or a stable domain).
const crypto = require('crypto');
const DEFAULT_MINI_APP_URL = 'https://obligations-devon-kills-patterns.trycloudflare.com/';

// The welcome text + keyboard. Kept as a pure function so tests can check
// it without touching the network.
function buildStartMessage(miniAppUrl) {
  const url = (miniAppUrl || process.env.RENDER_EXTERNAL_URL || DEFAULT_MINI_APP_URL).trim();
  const text =
    '👋 به صرافی AVENRA خوش اومدی!\n\n' +
    'اینجا می‌تونی اسپات و فیوچرز معامله کنی، با قیمت‌های زنده‌ی بازار.\n\n' +
    '👇 برای ورود به صرافی، دکمه‌ی زیر رو بزن:';
  const reply_markup = {
    inline_keyboard: [
      [{ text: '🚀 ورود به صرافی', web_app: { url } }],
    ],
  };
  return { text, reply_markup };
}

async function callApi(token, method, body, timeoutMs = 40000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

// Long-polling loop. Never throws: network errors are logged and retried
// with a backoff, so a Telegram outage can never take the exchange down.
async function runBotLoop(token, miniAppUrl) {
  let offset = 0;
  let backoffMs = 1000;
  for (;;) {
    try {
      const updates = await callApi(token, 'getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, 35000);
      backoffMs = 1000;
      for (const update of updates || []) {
        offset = Math.max(offset, update.update_id + 1);
        const msg = update.message;
        if (!msg || typeof msg.text !== 'string') continue;
        if (!msg.text.trim().startsWith('/start')) continue;
        const { text, reply_markup } = buildStartMessage(miniAppUrl);
        await callApi(token, 'sendMessage', {
          chat_id: msg.chat.id,
          text,
          reply_markup,
        });
        console.log(`[bot] welcomed chat ${msg.chat.id}`);
      }
    } catch (err) {
      console.error(`[bot] poll error (${err.message}); retrying in ${backoffMs}ms`);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 30000);
    }
  }
}

// Start the bot in the background (fire-and-forget). If there is no bot
// token configured, the bot simply does not start — the exchange works
// exactly as before.
function startBot() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log('[bot] TELEGRAM_BOT_TOKEN not set — /start welcome disabled');
    return;
  }
  const miniAppUrl = process.env.TELEGRAM_MINI_APP_URL || process.env.RENDER_EXTERNAL_URL || DEFAULT_MINI_APP_URL;
  console.log(`[bot] starting /start welcome (mini app: ${miniAppUrl})`);
  runBotLoop(token, miniAppUrl).catch((err) => {
    console.error('[bot] loop crashed (will not restart automatically):', err.message);
  });
}

// ---- trade alerts to admins ---------------------------------------------
// Every trade any user opens or closes is reported to each admin as a
// Telegram message — NOT inside the mini app. The report carries the full
// details: long/short, entry price, USDT amount, % of balance, liquidation
// point and the pair. Best-effort: a failed send must never break a trade,
// so every error is swallowed silently (the polling loop above is the
// visible signal that the bot token works).

function adminChatIds() {
  return (process.env.TELEGRAM_ADMIN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function fmtAlertNum(n, digits = 2) {
  const v = Number(n);
  if (!isFinite(v)) return String(n);
  return v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

// Money in USDT: always exactly 2 decimals, so +$37.70 never shows as +$37.7.
function fmtMoney(n) {
  const v = Number(n);
  if (!isFinite(v)) return String(n);
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Signed USDT amount: +$37.70 / -$12.34 (sign in front of the $, never $-37.70).
function fmtSignedUsd(n) {
  const v = Number(n);
  if (!isFinite(v)) return String(n);
  return (v >= 0 ? '+' : '-') + '$' + fmtMoney(Math.abs(v));
}

// Pure function (no network) so tests can check the message text.
// Layout rules: one fact per line, every value labelled, entry and exit
// on separate lines (never crammed together with a backwards arrow),
// money always with 2 decimals.
// RTL: Telegram decides each line's direction from its first strong
// character, so a line starting with a Latin symbol or a number renders
// LTR and the mixed Persian/number text gets jumbled (labels and values
// swap sides). Every line is prefixed with U+200F (RIGHT-TO-LEFT MARK),
// which forces the whole alert RTL: right-aligned, Persian labels on the
// right, values in the right order. The mark is invisible and the smoke
// tests match on substrings, so it changes nothing but the direction.
const RTL = '\u200F';
function rtlLines(lines) { return lines.map((l) => RTL + l).join('\n'); }

function formatTradeAlert(ev) {
  if (!ev || !ev.type) return null;
  const who = ev.user_name ? `${ev.user} (${ev.user_name})` : (ev.user || '');
  const sym = String(ev.symbol || '').replace('USDT', '/USDT');
  const side = String(ev.side || '').toUpperCase();
  const arrow = side === 'LONG' ? '📈' : '📉';
  const pct = (ev.balance_pct != null && isFinite(Number(ev.balance_pct)))
    ? ` (${fmtAlertNum(ev.balance_pct, 1)}٪ از موجودی)`
    : '';
  if (ev.type === 'futures_open') {
    const lines = [
      '🔔 معامله‌ی جدید — فیوچرز',
      `👤 کاربر: ${who}`,
      `${arrow} ${sym} · ${side} ${ev.leverage}x`,
      `💰 مارجین: ${fmtMoney(ev.margin)} USDT${pct}`,
      `🎯 ورود: ${fmtMoney(ev.entry_price)}`,
    ];
    if (ev.tp_price != null) lines.push(`🟢 حد سود: ${fmtMoney(ev.tp_price)}`);
    if (ev.sl_price != null) lines.push(`🔴 حد ضرر: ${fmtMoney(ev.sl_price)}`);
    lines.push(`💥 لیکویید: ${fmtMoney(ev.liquidation_price)}`);
    return rtlLines(lines);
  }
  if (ev.type === 'futures_close') {
    const pnl = Number(ev.realized_pnl || 0);
    const fee = Number(ev.fee || 0);
    const margin = Number(ev.margin || 0);
    const roe = margin ? (pnl / margin) * 100 : null;
    const why = ev.reason === 'tp' ? '✅ حد سود (TP)'
      : ev.reason === 'sl' ? '🛑 حد ضرر (SL)'
      : ev.reason === 'manual' ? '👋 بستن دستی' : '';
    const lines = [
      '🔔 بسته‌شدن معامله — فیوچرز',
      ...(why ? [why] : []),
      `👤 کاربر: ${who}`,
      `${arrow} ${sym} · ${side} ${ev.leverage}x`,
      `🎯 ورود: ${fmtMoney(ev.entry_price)}`,
      `🚪 خروج: ${fmtMoney(ev.close_price)}`,
      `💵 سود/زیان: ${fmtSignedUsd(pnl)}`,
    ];
    if (ev.fee != null) lines.push(`💸 کارمزد: $${fmtMoney(fee)}`);
    if (roe !== null) lines.push(`📊 بازده: ${roe >= 0 ? '+' : ''}${roe.toFixed(2)}٪`);
    return rtlLines(lines);
  }
  if (ev.type === 'futures_liquidated') {
    const pnl = Number(ev.realized_pnl || 0);
    const lines = [
      '💥 لیکویید شد — فیوچرز',
      `👤 کاربر: ${who}`,
      `${arrow} ${sym} · ${side} ${ev.leverage}x`,
      `🎯 ورود: ${fmtMoney(ev.entry_price)}`,
      `💥 قیمت لیکویید: ${fmtMoney(ev.liquidation_price)}`,
      `💵 سود/زیان: ${fmtSignedUsd(pnl)}`,
    ];
    if (ev.fee != null) lines.push(`💸 کارمزد: $${fmtMoney(Number(ev.fee || 0))}`);
    return rtlLines(lines);
  }
  if (ev.type === 'spot_fill') {
    const base = String(ev.symbol || '').replace('USDT', '');
    const verb = ev.side === 'buy' ? '🟢 خرید' : '🔴 فروش';
    const money = ev.side === 'buy'
      ? `💰 مجموع: ${fmtMoney(ev.total)} USDT${pct}`
      : `💰 دریافت: ${fmtMoney(ev.total)} USDT${pct}`;
    return rtlLines([
      '🔔 معامله‌ی جدید — اسپات',
      `👤 کاربر: ${who}`,
      `${verb} ${base} (${fmtAlertNum(ev.qty, 6)}) @ ${fmtMoney(ev.price)}`,
      money,
    ]);
  }
  return null;
}

// Plain text to every admin (used by src/alerts.js). Best-effort, never throws.
async function notifyAdmins(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chats = adminChatIds();
  if (!token || !chats.length || !text) return;
  for (const chat_id of chats) {
    try { await callApi(token, 'sendMessage', { chat_id, text: rtlLines(String(text).split('\n')) }); } catch { /* best-effort */ }
  }
}

// Plain text to ONE user (chat id = numeric part of uid "tg:<id>").
// Best-effort, never throws; returns true when Telegram accepted it.
async function notifyUser(uid, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const m = /^tg:(\d{1,15})$/.exec(String(uid || ''));
  if (!token || !m || !text) return false;
  try { await callApi(token, 'sendMessage', { chat_id: m[1], text: rtlLines(String(text).split('\n')) }); return true; } catch { return false; }
}

async function notifyTrade(ev) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chats = adminChatIds();
  if (!token || !chats.length) return;
  const text = formatTradeAlert(ev);
  if (!text) return;
  for (const chat_id of chats) {
    try {
      await callApi(token, 'sendMessage', { chat_id, text });
    } catch {
      // Best-effort: never break a trade over a failed alert.
    }
  }
}

module.exports = { buildStartMessage, startBot, notifyTrade, notifyAdmins, notifyUser, formatTradeAlert, DEFAULT_MINI_APP_URL, prepareSharePhoto, shareUploadChatId, getUserAvatar };

// ---- Telegram-native share (WebApp.shareMessage) --------------------------
// Upload-then-delete: the result-card PNG lives in memory only. It is sent
// to Telegram once via sendPhoto so Telegram holds it under a file_id, and
// the storage message is deleted immediately afterwards. Nothing is ever
// written to disk, and the storage chat keeps no copy.
//   1. sendPhoto (multipart) to the upload chat -> file_id of the photo
//   2. deleteMessage on that message, in a finally (even if step 3 fails)
//   3. savePreparedInlineMessage (user_id = the verified Telegram user,
//      result = InlineQueryResultCachedPhoto { type, id, photo_file_id,
//      caption }) -> the prepared message id the Mini App passes to
//      Telegram.WebApp.shareMessage, which opens Telegram's native chat
//      picker (private chats + groups + channels).
// Verified against the current Bot API docs: savePreparedInlineMessage
// REQUIRES user_id; the allow_*_chats flags are optional, and passing all
// four as true lets the user pick any chat type. The result MUST be the
// *Cached* photo variant (photo_file_id) — the plain InlineQueryResultPhoto
// takes a photo_url (JPEG only) and has no file_id field.

// Where the one-off upload goes: SHARE_UPLOAD_CHAT_ID when set, otherwise
// the first id in TELEGRAM_ADMIN_IDS (the same place admin alerts read).
// Returns a chat id string, or null when nothing is configured.
function shareUploadChatId() {
  const env = (process.env.SHARE_UPLOAD_CHAT_ID || '').trim();
  if (env) return env;
  const admins = adminChatIds();
  return admins.length ? admins[0] : null;
}

// Multipart upload to the Bot API (sendPhoto). callApi is JSON-only, so this
// posts FormData directly. Returns the sent Message object.
async function uploadPhoto(token, chatId, pngBuffer, timeoutMs = 40000) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'share-card.png');
  form.append('disable_notification', 'true');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram sendPhoto failed: ${data.description || res.status}`);
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

// Full flow. Returns the prepared message id. Throws on any Telegram
// failure; the storage message is deleted even then (finally below).
async function prepareSharePhoto({ pngBuffer, caption, userId }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('Telegram sharing is not configured (TELEGRAM_BOT_TOKEN missing)');
  const chatId = shareUploadChatId();
  if (!chatId) throw new Error('Telegram sharing is not configured (no upload chat)');
  if (!pngBuffer || !Buffer.isBuffer(pngBuffer) || !pngBuffer.length) {
    throw new Error('PNG image required');
  }
  if (typeof caption !== 'string' || caption.length > 1024) {
    throw new Error('caption must be a string of at most 1024 characters');
  }
  const msg = await uploadPhoto(token, chatId, pngBuffer);
  try {
    const sizes = (msg && msg.photo) || [];
    const best = sizes[sizes.length - 1];
    if (!best || !best.file_id) throw new Error('Telegram sendPhoto returned no photo');
    const prepared = await callApi(token, 'savePreparedInlineMessage', {
      user_id: Number(userId),
      result: {
        type: 'photo',
        id: crypto.randomBytes(8).toString('hex'),
        photo_file_id: best.file_id,
        caption: caption || '',
      },
      allow_user_chats: true,
      allow_bot_chats: true,
      allow_group_chats: true,
      allow_channel_chats: true,
    });
    if (!prepared || !prepared.id) throw new Error('Telegram savePreparedInlineMessage returned no id');
    return prepared.id;
  } finally {
    // The photo now lives on Telegram's servers under its file_id; the
    // storage chat must never keep the message.
    try {
      await callApi(token, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id });
    } catch { /* best-effort: the upload already succeeded */ }
  }
}

// Avatar fallback: initDataUnsafe.user.photo_url is often empty even when
// the user's Telegram photo is public, so the bot asks Telegram for the
// user's current profile photo instead (getUserProfilePhotos, limit 1),
// takes the largest size, resolves it with getFile, and downloads the
// bytes itself. The file URL contains the bot token, so it is NEVER
// returned to the client — only the bytes (the route turns them into a
// data URL). Nothing is written to disk: the photo is fetched on demand
// per request and dropped after. Returns { buffer, contentType } or null
// when the user has no profile photo.
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
async function getUserAvatar(userId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('Telegram avatar lookup is not configured (TELEGRAM_BOT_TOKEN missing)');
  const photos = await callApi(token, 'getUserProfilePhotos', { user_id: Number(userId), limit: 1 });
  const first = photos && photos.photos && photos.photos[0];
  if (!first || !first.length) return null;
  const best = first[first.length - 1];
  if (!best || !best.file_id) return null;
  const file = await callApi(token, 'getFile', { file_id: best.file_id });
  if (!file || !file.file_path) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40000);
  try {
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`Telegram file download failed: ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > AVATAR_MAX_BYTES) throw new Error('Telegram avatar has an unexpected size');
    const ctype = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '';
    const contentType = /^image\//.test(ctype) ? ctype.split(';')[0].trim() : (/\.png$/i.test(file.file_path) ? 'image/png' : 'image/jpeg');
    return { buffer: buf, contentType };
  } finally {
    clearTimeout(timer);
  }
}
