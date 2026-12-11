// Telegram profile photos, cached on disk — AVATARS ONLY. The share-card
// photo stays in-memory-only and is never written to disk (see
// prepareSharePhoto in bot.js); this cache is a different thing.
//
// Flow (mirrors the casino's src/avatars.js): the bot downloads the photo
// once with its token (the token never leaves the server), it is stored as
// one small file per user under data/avatars/<tgid>.jpg, and served
// same-origin at /avatars/<tgid>.jpg with a 1-day browser cache. A refresh
// is then instant from the browser cache instead of re-fetching from
// Telegram (3 API round-trips) on every load. A cached file older than a
// day is served immediately and re-fetched in the background — the render
// is never blocked on a re-fetch.
const fs = require('fs');
const path = require('path');
const { getUserAvatar } = require('./bot');

const MISSING_TTL_MS = 60 * 60 * 1000;     // confirmed "no photo": don't re-ask for 1h
const REVALIDATE_MS = 24 * 60 * 60 * 1000; // cached file older than this: refresh in background

// Resolved lazily so tests can point the cache at a temp dir via
// AVATAR_CACHE_DIR before any call (the module is required once).
const cacheDir = () => process.env.AVATAR_CACHE_DIR || path.join(__dirname, '..', 'data', 'avatars');
const known = new Map();   // tgId (string) -> '/avatars/<tgid>.<ext>'
const missing = new Map(); // tgId -> timestamp of last confirmed no-photo
const refreshing = new Set(); // tgIds with a background re-fetch in flight

function extFor(buffer, contentType) {
  if (contentType === 'image/jpeg' || (buffer && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) return 'jpg';
  if (contentType === 'image/png' || (buffer && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) return 'png';
  return null;
}
function urlFor(tgId, ext) { return `/avatars/${tgId}.${ext}`; }
function fileFor(tgId) {
  const url = known.get(String(tgId));
  return url ? path.join(cacheDir(), path.basename(url)) : null;
}
function fileAgeMs(tgId) {
  try { return Date.now() - fs.statSync(fileFor(tgId)).mtimeMs; } catch { return Infinity; }
}

// Pre-populate from disk so cached avatars survive a restart.
try {
  for (const f of fs.readdirSync(cacheDir())) {
    const m = /^(\d+)\.(jpg|png)$/.exec(f);
    if (m) known.set(m[1], '/avatars/' + f);
  }
} catch { /* no cache yet — avatars are optional */ }

async function fetchAndStore(token, tgId) {
  // getUserAvatar reads the token from the environment itself and throws
  // when it is not configured; `token` here is only used by maybeRefresh
  // as a "configured" gate.
  const photo = await getUserAvatar(tgId); // { buffer, contentType } or null
  if (!photo) { missing.set(String(tgId), Date.now()); return null; }
  const ext = extFor(photo.buffer, photo.contentType);
  if (!ext) {
    // Unpredictable type (Telegram profile photos are JPEG in practice):
    // don't write a mislabeled file — hand the bytes back for a one-off
    // data URL instead.
    return { dataUrl: `data:${photo.contentType};base64,${photo.buffer.toString('base64')}` };
  }
  const dir = cacheDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${tgId}.${ext}`), photo.buffer);
  const url = urlFor(tgId, ext);
  known.set(String(tgId), url);
  return { url };
}

// Re-fetch a stale cached file in the background, never blocking the
// render: the caller already served the old file. Deduped per user.
function maybeRefresh(token, tgId) {
  if (!token) return;
  const id = String(tgId);
  if (refreshing.has(id)) return;
  if (fileAgeMs(id) < REVALIDATE_MS) return;
  refreshing.add(id);
  fetchAndStore(token, id).catch(() => {}).finally(() => refreshing.delete(id));
}

// Returns { url } (cached same-origin URL), { dataUrl } (uncachable type,
// one-off), or null (no photo). Throws when the lookup is not configured
// or Telegram fails — the route maps those to 503/502.
async function ensureAvatar(token, tgId) {
  const id = String(tgId);
  if (!/^\d+$/.test(id)) return null;
  const hit = known.get(id);
  if (hit) {
    if (!fs.existsSync(fileFor(id))) { known.delete(id); /* file gone: fetch fresh below */ }
    else { maybeRefresh(token, id); return { url: hit }; }
  }
  const lastMiss = missing.get(id);
  if (lastMiss && Date.now() - lastMiss < MISSING_TTL_MS) return null;
  return fetchAndStore(token, id);
}

function avatarRouter() {
  const express = require('express');
  const r = express.Router();
  r.get('/:file', (req, res) => {
    const m = /^(\d+)\.(jpg|png)$/.exec(req.params.file || '');
    if (!m) return res.sendStatus(404);
    const p = path.join(cacheDir(), m[1] + '.' + m[2]);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(p, (err) => { if (err) res.sendStatus(404); });
  });
  return r;
}

module.exports = { ensureAvatar, avatarRouter };
