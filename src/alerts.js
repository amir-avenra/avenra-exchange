// Automatic admin alerts: things an operator wants to know about without
// staring at the panel. Every alert is (1) kept in a small in-memory feed that
// the admin panel shows and (2) sent to the admins on Telegram.
//
// Rules (all thresholds can be changed with environment variables):
//   stale_feed     a price symbol has had no fresh price for ALERT_STALE_SEC (90 s)
//   feed_recovered the symbols are fresh again
//   db_down        the database ping fails
//   liq_burst      ALERT_LIQ_COUNT (3) liquidations within ALERT_LIQ_WINDOW_MIN (5) minutes
//   big_win        one closed trade made >= ALERT_BIG_WIN_USDT (5000) USDT,
//                  or >= ALERT_BIG_ROE_PCT (500) % on its margin (with at least 100 USDT)
//   big_open       a futures position with notional >= ALERT_BIG_OPEN_USDT (50000) USDT
//
// Each rule has a cool-down (per key) so one incident is one message, not a
// stream. Nothing here can break a trade: all entry points swallow errors.
const bot = require('./bot');

const num = (name, dflt) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : dflt; };
const cfg = () => ({
  staleSec: num('ALERT_STALE_SEC', 90),
  liqCount: num('ALERT_LIQ_COUNT', 3),
  liqWindowMs: num('ALERT_LIQ_WINDOW_MIN', 5) * 60000,
  bigWin: num('ALERT_BIG_WIN_USDT', 5000),
  bigRoe: num('ALERT_BIG_ROE_PCT', 500),
  bigOpen: num('ALERT_BIG_OPEN_USDT', 50000),
  cooldownMs: num('ALERT_COOLDOWN_MIN', 10) * 60000,
});

const MAX = 100;
const feed = [];
let seq = 0;
const lastSent = new Map();      // key -> ms
const liqTimes = [];             // ms of recent liquidations
let staleNow = new Set();        // symbols currently stale (for recovery detection)
let dbWasDown = false;
let lastDbCheck = 0;
let sender = (text) => bot.notifyAdmins(text); // replaceable in tests

function setSender(fn) { sender = fn; }
function reset() { feed.length = 0; lastSent.clear(); liqTimes.length = 0; staleNow = new Set(); dbWasDown = false; lastDbCheck = 0; seq = 0; }

function fire(level, kind, title, detail, { key = kind, uid = null, now = Date.now() } = {}) {
  const c = cfg();
  const last = lastSent.get(key) || 0;
  if (now - last < c.cooldownMs) return null;
  lastSent.set(key, now);
  const a = { id: ++seq, ts: new Date(now).toISOString(), level, kind, title, detail, uid };
  feed.unshift(a);
  if (feed.length > MAX) feed.pop();
  try {
    const p = sender(`${level === 'critical' ? '🚨' : level === 'warn' ? '⚠️' : 'ℹ️'} ${title}\n${detail}`);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* best-effort */ }
  return a;
}

// Called for every trade event (src/events.js push).
function onTrade(ev, now = Date.now()) {
  try {
    const c = cfg();
    const who = ev.user_name ? `${ev.user} (${ev.user_name})` : (ev.user || ev.uid || '?');
    const sym = String(ev.symbol || '').replace('USDT', '/USDT');
    if (ev.type === 'futures_liquidated') {
      liqTimes.push(now);
      while (liqTimes.length && now - liqTimes[0] > c.liqWindowMs) liqTimes.shift();
      if (liqTimes.length >= c.liqCount) {
        fire('critical', 'liq_burst', `${liqTimes.length} liquidations in ${Math.round(c.liqWindowMs / 60000)} min`,
          `Latest: ${who} · ${sym}. Check the market and the price feed.`, { now });
      }
    } else if (ev.type === 'futures_close' && ev.reason !== 'admin') {
      const pnl = Number(ev.realized_pnl || 0);
      const margin = Number(ev.margin || 0);
      const roe = margin ? (pnl / margin) * 100 : 0;
      if (pnl >= c.bigWin || (pnl >= 100 && roe >= c.bigRoe)) {
        fire('warn', 'big_win', `Big win: +${pnl.toFixed(2)} USDT`,
          `${who} · ${sym} ${String(ev.side || '').toUpperCase()} ${ev.leverage}x · ROE ${roe.toFixed(0)}%`, { key: 'big_win:' + (ev.uid || who), uid: ev.uid || null, now });
      }
    } else if (ev.type === 'futures_open') {
      const notional = Number(ev.qty || 0) * Number(ev.entry_price || 0);
      if (notional >= c.bigOpen) {
        fire('info', 'big_open', `Large position: ${Math.round(notional).toLocaleString('en-US')} USDT`,
          `${who} · ${sym} ${String(ev.side || '').toUpperCase()} ${ev.leverage}x`, { key: 'big_open:' + (ev.uid || who), uid: ev.uid || null, now });
      }
    }
  } catch { /* never break a trade */ }
}

// Called every engine tick (cheap): price freshness every tick, DB every 60 s.
async function tick({ prices, store }, now = Date.now()) {
  try {
    const c = cfg();
    const st = prices && prices.status ? prices.status() : {};
    const stale = new Set(Object.entries(st).filter(([, v]) => v.age_ms != null && v.age_ms > c.staleSec * 1000).map(([k]) => k));
    if (stale.size) {
      fire('critical', 'stale_feed', `Price feed stale: ${[...stale].map((s) => s.replace('USDT', '')).join(', ')}`,
        `No fresh price for more than ${c.staleSec}s. Trades and liquidations on these symbols may be wrong.`, { now });
    } else if (staleNow.size) {
      lastSent.delete('stale_feed');
      fire('info', 'feed_recovered', 'Price feed recovered', 'All symbols are fresh again.', { now });
    }
    staleNow = stale;
    if (store && now - lastDbCheck > 60000) {
      lastDbCheck = now;
      let ok = true;
      try { await store.ping(); } catch { ok = false; }
      if (!ok) { dbWasDown = true; fire('critical', 'db_down', 'Database unreachable', 'store.ping() failed. Users cannot trade until it is back.', { now }); }
      else if (dbWasDown) { dbWasDown = false; lastSent.delete('db_down'); fire('info', 'db_up', 'Database is back', 'store.ping() works again.', { now }); }
    }
  } catch { /* ignore */ }
}

function list(limit = 50) { return feed.slice(0, Math.min(limit, MAX)); }

module.exports = { onTrade, tick, list, setSender, reset, fire };
