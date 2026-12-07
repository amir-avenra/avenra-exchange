// Hyperliquid public info API (no key) for the commodities Binance does not
// list: gold, silver, WTI crude trade on Hyperliquid's HIP-3 xyz dex as
// xyz:GOLD / xyz:SILVER / xyz:CL. One allMids request returns every mid
// price; candleSnapshot returns klines. Fast like Binance (a real exchange
// API), no Yahoo 429, no proxy. Verified live from the VPS 2026-12-07:
// xyz:GOLD 3788.95, xyz:SILVER 46.188, xyz:CL 83.704. Responses are
// converted to the Binance shapes the client already expects. If
// Hyperliquid is unreachable, getQuote/getKlines fall back to Yahoo
// (which itself falls back to gold-api / the proxy).
const HL_API = 'https://api.hyperliquid.xyz/info';
const COIN = { XAUUSDT: 'xyz:GOLD', XAGUSDT: 'xyz:SILVER', WTIUSDT: 'xyz:CL' };
const COMMODITY_SYMBOLS = Object.keys(COIN);
const yahoo = require('./yahoo');
const { syntheticBook, syntheticTrades } = yahoo;

function isCommodity(symbol) { return !!COIN[symbol]; }

// Hyperliquid candle intervals. The client's intervals (1m/5m/15m/30m/1h/
// 4h/1d) all map directly; 6h is not a Hyperliquid interval, so it is
// aggregated from 1h candles (same as Yahoo's 60m aggregation).
const HL_INTERVAL = {
  '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1h', '2h': '2h', '4h': '4h', '8h': '8h', '12h': '12h',
  '1d': '1d', '3d': '3d', '1w': '1w', '1M': '1M',
};
// How many fetched candles make one requested candle (aggregation).
const AGGREGATE_N = { '6h': 6 };
// Binance interval -> milliseconds (for the kline closeTime).
const INTERVAL_MS = {
  '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000,
  '1h': 3600000, '2h': 7200000, '4h': 14400000, '6h': 21600000, '8h': 28800000,
  '12h': 43200000, '1d': 86400000, '3d': 259200000, '1w': 604800000, '1M': 2592000000,
};

// ---- caching -------------------------------------------------------------
// Hyperliquid is fast (a real exchange API), so caches are short: the price
// refreshes every 5s and the chart every 5s — Binance-like, instead of
// Yahoo's 20-30s. Concurrent callers share one in-flight fetch.
const MIDS_TTL_MS = 5000;
const QUOTE_TTL_MS = 5000;
const KLINES_TTL_MS = 5000;
const DAY_TTL_MS = 60000;
let midsCache = null; // { ts, data }
let midsPending = null;
const quoteCache = new Map(); // symbol -> { ts, data } | { pending }
const klinesCache = new Map(); // symbol|interval|limit -> { ts, data } | { pending }
const dayCache = new Map(); // symbol -> { ts, data }
const lastLogTs = {}; // symbol -> ms (failure logging, throttled)
function logFailure(symbol, detail) {
  const now = Date.now();
  if (now - (lastLogTs[symbol] || 0) < 60000) return;
  lastLogTs[symbol] = now;
  console.error('[hyperliquid]', symbol, 'feed failed:', detail, '(fallback to Yahoo)');
}
function _clearCache() { midsCache = null; quoteCache.clear(); klinesCache.clear(); dayCache.clear(); }

async function post(body, fetchImpl = fetch) {
  const res = await fetchImpl(HL_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('Hyperliquid HTTP ' + res.status);
  return res.json();
}

// Live mids for all three commodities (one request, shared + cached).
async function getMids(fetchImpl = fetch) {
  const now = Date.now();
  if (midsCache && now - midsCache.ts < MIDS_TTL_MS) return midsCache.data;
  if (midsPending) return midsPending;
  midsPending = (async () => {
    const data = await post({ type: 'allMids', dex: 'xyz' }, fetchImpl);
    midsCache = { data, ts: Date.now() };
    return data;
  })();
  try { return await midsPending; }
  finally { midsPending = null; }
}

// Daily candles for the 24h change/high/low/volume in the ticker.
// Sorted ascending by open time.
async function getDayCandles(symbol, fetchImpl = fetch) {
  const now = Date.now();
  const hit = dayCache.get(symbol);
  if (hit && now - hit.ts < DAY_TTL_MS) return hit.data;
  const coin = COIN[symbol];
  const endTime = Date.now();
  const startTime = endTime - 3 * 24 * 3600 * 1000;
  const data = await post({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime, endTime } }, fetchImpl);
  const candles = (Array.isArray(data) ? data : []).slice().sort((a, b) => Number(a.t) - Number(b.t));
  dayCache.set(symbol, { data: candles, ts: Date.now() });
  return candles;
}

// Convert Hyperliquid candles to Binance kline arrays:
// [openTime, open, high, low, close, volume, closeTime, quoteVolume, trades,
//  takerBuyBase, takerBuyQuote, ignore]. The client only reads k[0..5].
function toKlines(candles, interval, limit) {
  if (!Array.isArray(candles) || !candles.length) return [];
  const raw = candles
    .map((c) => ({ t: Number(c.t), o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c), v: Number(c.v) || 0 }))
    .filter((g) => Number.isFinite(g.t) && Number.isFinite(g.o) && Number.isFinite(g.h) && Number.isFinite(g.l) && Number.isFinite(g.c))
    .sort((a, b) => a.t - b.t);
  const n = AGGREGATE_N[interval] || 1;
  const stepMs = INTERVAL_MS[interval] || 900000;
  const out = [];
  for (let i = 0; i < raw.length; i += n) {
    const group = raw.slice(i, i + n); // trailing partial group = the live candle
    const open = group[0].o;
    const close = group[group.length - 1].c;
    const high = Math.max(...group.map((g) => g.h));
    const low = Math.min(...group.map((g) => g.l));
    const vol = group.reduce((a, g) => a + g.v, 0);
    const openTime = group[0].t;
    out.push([openTime, String(open), String(high), String(low), String(close), String(vol),
      openTime + stepMs - 1, String(close * vol), 0, '0', '0', '0']);
  }
  return out.slice(-limit);
}

async function getKlines(symbol, interval, limit, fetchImpl = fetch) {
  const coin = COIN[symbol];
  if (!coin) return null;
  const key = `${symbol}|${interval}|${limit}`;
  const now = Date.now();
  const hit = klinesCache.get(key);
  if (hit && hit.data !== undefined && now - hit.ts < KLINES_TTL_MS) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    try {
      const hlInterval = HL_INTERVAL[interval] || '15m';
      const fetchInterval = AGGREGATE_N[interval] ? '1h' : hlInterval;
      const fetchMs = INTERVAL_MS[fetchInterval] || 3600000;
      const need = limit * (AGGREGATE_N[interval] || 1) + 2;
      const endTime = Date.now();
      const startTime = endTime - need * fetchMs;
      const data = await post({ type: 'candleSnapshot', req: { coin, interval: fetchInterval, startTime, endTime } }, fetchImpl);
      const kl = toKlines(data, interval, limit);
      if (kl.length) return kl;
      throw new Error('empty Hyperliquid klines');
    } catch (err) {
      logFailure(symbol, err && err.message ? err.message : String(err));
      return yahoo.getKlines(symbol, interval, limit, fetchImpl);
    }
  })();
  klinesCache.set(key, { pending });
  try {
    const data = await pending;
    if (data) klinesCache.set(key, { ts: Date.now(), data });
    else klinesCache.delete(key);
    return data;
  } catch (err) {
    klinesCache.delete(key);
    throw err;
  }
}

// 24h-ticker fields (Binance /ticker/24hr shape): live price from allMids,
// 24h change/high/low/volume from the last two daily candles.
async function getQuote(symbol, fetchImpl = fetch) {
  const coin = COIN[symbol];
  if (!coin) return null;
  const now = Date.now();
  const hit = quoteCache.get(symbol);
  if (hit && hit.data !== undefined && now - hit.ts < QUOTE_TTL_MS) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    try {
      const [mids, days] = await Promise.all([
        getMids(fetchImpl),
        getDayCandles(symbol, fetchImpl).catch(() => []),
      ]);
      const price = mids && Number(mids[coin]);
      if (!Number.isFinite(price) || price <= 0) throw new Error('no Hyperliquid mid for ' + coin);
      let changePct = '0', high = String(price), low = String(price), volume = '0';
      if (days.length >= 2) {
        const prev = days[days.length - 2];
        const cur = days[days.length - 1];
        const prevClose = Number(prev.c);
        const curClose = Number(cur.c);
        if (Number.isFinite(prevClose) && prevClose > 0 && Number.isFinite(curClose)) {
          changePct = String(((curClose - prevClose) / prevClose) * 100);
        }
        high = String(Math.max(Number(cur.h), Number(prev.h), price));
        low = String(Math.min(Number(cur.l), Number(prev.l), price));
        volume = String((Number(cur.v) || 0) + (Number(prev.v) || 0));
      } else if (days.length === 1) {
        const cur = days[0];
        high = String(Math.max(Number(cur.h), price));
        low = String(Math.min(Number(cur.l), price));
        volume = String(Number(cur.v) || 0);
      }
      return { symbol, lastPrice: String(price), priceChangePercent: changePct, highPrice: high, lowPrice: low, quoteVolume: volume };
    } catch (err) {
      logFailure(symbol, err && err.message ? err.message : String(err));
      return yahoo.getQuote(symbol, fetchImpl);
    }
  })();
  quoteCache.set(symbol, { pending });
  try {
    const data = await pending;
    if (data) quoteCache.set(symbol, { ts: Date.now(), data });
    else quoteCache.delete(symbol);
    return data;
  } catch (err) {
    quoteCache.delete(symbol);
    throw err;
  }
}

module.exports = {
  COIN, COMMODITY_SYMBOLS, isCommodity,
  HL_INTERVAL, AGGREGATE_N, post, getMids, getDayCandles, toKlines,
  getKlines, getQuote, syntheticBook, syntheticTrades, _clearCache,
};
