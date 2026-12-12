// Server error counter: where do users run into problems?
// Counts, in memory (resets on restart; the admin panel shows the last 24 h):
//   - server errors (HTTP 5xx) per route and per hour
//   - rate-limit hits (HTTP 429) — a user (or a bug) hammering the API
// and keeps the last 20 server errors with a short, safe message (no stack,
// no request body, no token). An error burst also raises an admin alert.
const alerts = require('./alerts');

const HOUR = 3600e3;
const buckets = new Map();   // hour start (ms) -> { e5: n, e429: n }
const routes = new Map();    // "METHOD /path" -> { n, last }
const recent = [];           // newest first
let burst = [];

const cfgNum = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? v : d; };

function bucket(now) {
  const k = Math.floor(now / HOUR) * HOUR;
  let b = buckets.get(k);
  if (!b) {
    b = { e5: 0, e429: 0 };
    buckets.set(k, b);
    for (const old of buckets.keys()) if (old < now - 25 * HOUR) buckets.delete(old);
  }
  return b;
}

// Never keep numbers that look like ids or tokens in a route label.
function routeLabel(req) {
  const p = (req.route && req.route.path) || req.path || '';
  return `${req.method} ${String(p).replace(/[0-9a-f]{16,}/gi, ':id').slice(0, 80)}`;
}
function safeMessage(err) {
  const m = String((err && err.message) || err || 'unknown error');
  return m.replace(/bot\d+:[\w-]+/g, 'bot<token>').replace(/postgres(ql)?:\/\/\S+/g, 'postgres://<hidden>').slice(0, 160);
}

function record(req, status, err, now = Date.now()) {
  const b = bucket(now);
  if (status === 429) { b.e429++; return; }
  if (status < 500) return;
  b.e5++;
  const label = routeLabel(req);
  const r = routes.get(label) || { n: 0, last: 0 };
  r.n++; r.last = now;
  routes.set(label, r);
  recent.unshift({ at: new Date(now).toISOString(), route: label, status, message: safeMessage(err) });
  if (recent.length > 20) recent.pop();
  const win = cfgNum('ALERT_ERR_WINDOW_MIN', 5) * 60000;
  burst = burst.filter((t) => now - t < win); burst.push(now);
  if (burst.length >= cfgNum('ALERT_ERR_COUNT', 10)) {
    try {
      alerts.fire('critical', 'error_burst', `${burst.length} server errors in ${Math.round(win / 60000)} min`,
        `Latest: ${label} — ${safeMessage(err)}`, { now });
    } catch { /* alerting must never break a request */ }
  }
}

// Express middleware: remember the last error of a request, count when it ends.
function middleware(req, res, next) {
  res.on('finish', () => { try { record(req, res.statusCode, res.locals && res.locals.err); } catch { /* ignore */ } });
  next();
}
function noteError(res, err) { if (res && res.locals) res.locals.err = err; }

function summary(now = Date.now()) {
  const since = now - 24 * HOUR;
  let e5 = 0, e429 = 0;
  const hourly = [];
  for (let i = 23; i >= 0; i--) {
    const k = Math.floor((now - i * HOUR) / HOUR) * HOUR;
    const b = buckets.get(k) || { e5: 0, e429: 0 };
    hourly.push(b.e5);
  }
  for (const [k, b] of buckets) if (k > since - HOUR) { e5 += b.e5; e429 += b.e429; }
  const top = [...routes.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 5).map(([route, v]) => ({ route, count: v.n, last: new Date(v.last).toISOString() }));
  return { errors_24h: e5, rate_limited_24h: e429, hourly, top_routes: top, recent: recent.slice(0, 10) };
}
function reset() { buckets.clear(); routes.clear(); recent.length = 0; burst = []; }

module.exports = { middleware, noteError, record, summary, reset };
