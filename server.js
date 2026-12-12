// AVENRA Exchange (simulated) — single-service server.
// Serves the static frontend from /public and the JSON API under /api.
// Postgres is the default store (DATABASE_URL). Without DATABASE_URL the
// server boots with an in-memory store for local smoke tests only.
require('dotenv').config(); // Loads DATABASE_URL from a .env file when present (e.g. hosts with no env-var settings).
const path = require('path');
const express = require('express');
const { getStore } = require('./src/db');
const prices = require('./src/prices');
const engine = require('./src/engine');
const alerts = require('./src/alerts');
const notify = require('./src/notify');
const errors = require('./src/errors');
const { createRouter } = require('./src/routes');
const { avatarRouter } = require('./src/avatars');
const { startBot } = require('./src/bot');

const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 3000);

// Cache-busting version: the git commit the server was deployed from, so a
// phone never runs stale JS after a `git pull` (Telegram's WebView caches
// aggressively). Falls back to the server start time when git is unavailable.
let APP_VERSION = String(Date.now());
try {
  APP_VERSION = require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname, encoding: 'utf8', timeout: 5000 }).trim() || APP_VERSION;
} catch { /* keep the timestamp fallback */ }

function isProd() { return process.env.NODE_ENV === 'production'; }

async function main() {
  const store = getStore();
  try {
    await store.init();
    console.log(`[db] store ready (mode: ${store.mode})`);
  } catch (err) {
    // A real exchange must never silently switch to an in-memory store:
    // every balance would vanish on the next restart. In production we stop
    // (the host restarts us and the problem is visible); in development we
    // fall back so the app still boots.
    if (isProd() || process.env.ALLOW_MEMORY_FALLBACK !== '1') {
      console.error('[db] Postgres init failed — refusing to start:', err.message);
      console.error('[db] (set ALLOW_MEMORY_FALLBACK=1 for local development only)');
      process.exit(1);
    }
    console.error('[db] Postgres init failed, falling back to in-memory store (DEV ONLY):', err.message);
    const mem = require('./src/store-memory')();
    await mem.init();
    startServer(mem);
    return;
  }
  if (isProd() && store.mode !== 'postgres') {
    console.error('[db] FATAL: production requires DATABASE_URL (Postgres).');
    process.exit(1);
  }
  startServer(store);
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // Telegram opens the mini app in a WebView (iframe on desktop/web), so
  // framing is limited to Telegram's own origins rather than denied.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://telegram.org",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://t.me https://telegram.org https://*.telegram.org https://cdn-telegram.org https://*.cdn-telegram.org", // Telegram profile photos: photo_url may be served from t.me userpics or Telegram's CDN hosts — same list as the casino (src/security.js), plus the bare telegram.org / cdn-telegram.org domains, which a "*.host" entry does NOT cover. The old list allowed only t.me, so a photo_url on a Telegram CDN host was blocked and the avatar fell back to the initial.
    "font-src 'self'",
    "connect-src 'self' wss://stream.binance.com:9443 wss://data-stream.binance.vision",
    "frame-ancestors https://web.telegram.org https://*.telegram.org https://telegram.org",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join('; '));
  if (req.secure || req.get('x-forwarded-proto') === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
  next();
}

function startServer(store) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render / nginx: real client IP for rate limits
  app.use(securityHeaders);
  app.use(express.json({ limit: '32kb' }));
  app.use(errors.middleware); // counts 5xx / 429 per route for the admin Overview

  // Versioned app assets (?v=<commit>) are immutable: cache them hard.
  app.use((req, res, next) => {
    if (req.query.v && (req.path.startsWith('/js/') || req.path.startsWith('/css/'))) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    next();
  });

  // The HTML shells carry the version token: serve them fresh (revalidate
  // every open) with the current version injected.
  const PUBLIC_DIR = path.join(__dirname, 'public');
  const fs = require('fs');
  app.get(['/', '/index.html', '/wallet.html'], (req, res, next) => {
    const file = req.path === '/wallet.html' ? 'wallet.html' : 'index.html';
    fs.readFile(path.join(PUBLIC_DIR, file), 'utf8', (err, html) => {
      if (err) return next(err);
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(html.split('__APP_VERSION__').join(APP_VERSION));
    });
  });

  app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: false }));

  // Telegram profile photos, cached on disk (see src/avatars.js): served
  // same-origin with a 1-day browser cache so a refresh is instant.
  app.use('/avatars', avatarRouter());

  // Health for uptime monitors. Deliberately minimal: no prices, no
  // internals. Liveness is about the server + database only: 200 while
  // they are up, 503 only when the DB is down. Price freshness is reported
  // as a boolean in the body but never fails liveness — a Binance outage
  // must not mark the container unhealthy or restart-loop it.
  app.get('/health', async (req, res) => {
    let dbOk = true;
    try { await store.ping(); } catch { dbOk = false; }
    const pricesOk = prices.isFresh();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ok' : 'degraded',
      db: dbOk, prices: pricesOk,
    });
  });

  app.use('/api', createRouter(store, prices));
  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

  // JSON error handler: log the detail server-side, never send it to clients.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'request too large' });
    console.error('[api error]', req.method, req.path, err);
    errors.noteError(res, err);
    res.status(500).json({ error: 'internal error' });
  });

  // Price feed + engine loop (one poll per tick), guarded against overlap.
  prices.start();
  let engineRunning = false;
  const tick = setInterval(async () => {
    if (engineRunning) return;
    engineRunning = true;
    try {
      await prices.refresh();
      await engine.run(store, prices);
      await alerts.tick({ prices, store });
      await notify.tick({ prices, store });
    } catch (err) {
      console.error('[engine]', err.message);
    } finally {
      engineRunning = false;
    }
  }, 2000);

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[server] listening on http://0.0.0.0:${PORT} (store: ${store.mode})`);
    startBot();
  });

  // Graceful shutdown: stop accepting, let the running engine tick finish,
  // then close the pool (Render sends SIGTERM on every deploy).
  let closing = false;
  async function shutdown(sig) {
    if (closing) return;
    closing = true;
    console.log(`[server] ${sig} received, shutting down`);
    clearInterval(tick);
    server.close();
    const t0 = Date.now();
    while (engineRunning && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 100));
    try { await store.close(); } catch { /* ignore */ }
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (r) => console.error('[unhandledRejection]', r));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
