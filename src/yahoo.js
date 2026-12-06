// Yahoo Finance chart API (no key) for the commodities Binance does not
// list: gold (GC=F), silver (SI=F), WTI crude (CL=F). Quoted in USD; the
// app treats 1 USD = 1 USDT, so the engine, balances and fees all stay
// in USDT. Responses are converted to the Binance shapes the client
// already expects (kline arrays, 24h tickers, depth, aggTrades).
const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const MAP = { XAUUSDT: 'GC=F', XAGUSDT: 'SI=F', WTIUSDT: 'CL=F' };
const COMMODITY_SYMBOLS = Object.keys(MAP);
const UA = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36' };

function isCommodity(symbol) { return !!MAP[symbol]; }

// Fallback routes when Yahoo blocks this server's IP (datacenter IPs are
// often blocked outright: both query1 and query2 return 403 from the VPS,
// so the cache fix alone cannot help). The same Yahoo chart request is
// retried through a public proxy — the proxy's IP is not the server's, so
// the block does not apply — and it returns the identical Yahoo JSON, so
// price AND klines both work through it. Gold/silver also have a
// dedicated metals API as a last-resort PRICE source (no candles — it
// only fixes the price, not the chart).
const PROXY_PREFIX = 'https://api.allorigins.win/raw?url=';
const GOLD_API = { XAUUSDT: 'XAU', XAGUSDT: 'XAG' };
const YAHOO_INTERVAL = {
  '1m': '1m', '3m': '2m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '60m', '2h': '60m', '4h': '60m', '6h': '60m', '8h': '60m', '12h': '60m',
  '1d': '1d', '3d': '1d', '1w': '1wk', '1M': '1mo',
};
// How many Yahoo candles make one requested candle (aggregation).
const AGGREGATE_N = { '2h': 2, '4h': 4, '6h': 6, '8h': 8, '12h': 12, '3d': 3 };
// Binance interval -> milliseconds (for the kline closeTime).
const INTERVAL_MS = {
  '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000,
  '1h': 3600000, '2h': 7200000, '4h': 14400000, '6h': 21600000, '8h': 28800000,
  '12h': 43200000, '1d': 86400000, '3d': 259200000, '1w': 604800000, '1M': 2592000000,
};
// Range that covers enough history for the requested Yahoo interval.
function rangeFor(yahooInterval) {
  if (['1m', '2m', '5m', '15m', '30m'].includes(yahooInterval)) return '5d';
  if (yahooInterval === '60m') return '6mo';
  if (yahooInterval === '1d') return '2y';
  return '5y'; // 1wk, 1mo
}

// ---- caching + failure logging -----------------------------------------
// The server polls the feed every 2s and the chart every 2s per user, so
// uncached Yahoo calls would be ~140 requests/min from one IP — Yahoo
// rate-limits (429) or blocks that. A short cache keeps the request rate
// ~15/min while the prices stay fresh enough for the engine (its staleness
// limit is 30s). Concurrent callers for the same quote/klines share one
// in-flight fetch instead of each firing their own.
const QUOTE_TTL_MS = 30000;
const KLINES_TTL_MS = 20000;
const quoteCache = new Map(); // symbol -> { ts, data } | { pending }
const klinesCache = new Map(); // symbol|interval|limit -> { ts, data } | { pending }
const lastLogTs = {}; // symbol -> ms (failure logging, throttled)
function logFailure(symbol, detail) {
  const now = Date.now();
  if (now - (lastLogTs[symbol] || 0) < 60000) return;
  lastLogTs[symbol] = now;
  console.error('[yahoo]', symbol, 'feed failed:', detail, '(check: curl the Yahoo chart URL from this server)');
}
function _clearCache() { quoteCache.clear(); klinesCache.clear(); }

async function fetchChart(yahooSymbol, range, interval, fetchImpl = fetch) {
  const path = `/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=${range}&interval=${interval}`;
  const urls = YAHOO_HOSTS.map((h) => h + path);
  urls.push(PROXY_PREFIX + encodeURIComponent(YAHOO_HOSTS[0] + path));
  // Race all routes in parallel and take the first success. Yahoo is SLOW
  // from this server (a direct curl works but takes seconds; the old
  // sequential retry waited up to 8s per route — 24s — before giving up,
  // so prices/charts arrived late and mostly 502'd on the 8s timeout).
  // Racing means the fastest route wins in a few seconds; a slow or
  // rate-limited route no longer blocks the others.
  const attempts = urls.map(async (url) => {
    const via = url.startsWith(PROXY_PREFIX) ? 'proxy' : url.split('/')[2];
    const res = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} via ${via}`);
    const data = await res.json();
    const result = data && data.chart && data.chart.result && data.chart.result[0];
    // The meta alone is enough for a quote (when the market is closed
    // there may be no candles in the range, hence no timestamp).
    if (result && result.meta) return result;
    throw new Error('empty chart result via ' + via);
  });
  try {
    return await Promise.any(attempts);
  } catch (agg) {
    const details = (agg && agg.errors ? agg.errors : [agg])
      .map((e) => (e && e.message ? e.message : String(e))).join(' | ');
    logFailure(yahooSymbol, details);
    return null;
  }
}

// Convert a Yahoo chart result to Binance kline arrays:
// [openTime, open, high, low, close, volume, closeTime, quoteVolume, trades,
//  takerBuyBase, takerBuyQuote, ignore]. The client only reads k[0..5].
function toKlines(result, interval, limit) {
  if (!result) return [];
  const ts = result.timestamp || [];
  const q = (result.indicators.quote || [])[0] || {};
  const opens = q.open || [], highs = q.high || [], lows = q.low || [], closes = q.close || [], vols = q.volume || [];
  const raw = [];
  for (let i = 0; i < ts.length; i++) {
    const o = opens[i], h = highs[i], l = lows[i], c = closes[i];
    if (o == null || h == null || l == null || c == null) continue; // skip incomplete candles
    raw.push({ t: ts[i] * 1000, o, h, l, c, v: vols[i] || 0 });
  }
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

// 24h-ticker fields from a Yahoo chart result (Binance /ticker/24hr shape).
function toQuote(result, symbol) {
  if (!result) return null;
  const meta = result.meta || {};
  let price = Number(meta.regularMarketPrice);
  // Market closed / no fresh meta price: fall back to the last candle close.
  if (!Number.isFinite(price)) {
    const q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
    const closes = q.close || [];
    price = Number(closes[closes.length - 1]);
  }
  if (!Number.isFinite(price)) return null;
  const prevClose = Number(meta.chartPreviousClose);
  const high = Number(meta.regularMarketDayHigh);
  const low = Number(meta.regularMarketDayLow);
  const volume = Number(meta.regularMarketVolume);
  return {
    symbol,
    lastPrice: String(price),
    priceChangePercent: Number.isFinite(prevClose) && prevClose
      ? String(((price - prevClose) / prevClose) * 100) : '0',
    highPrice: String(Number.isFinite(high) ? high : price),
    lowPrice: String(Number.isFinite(low) ? low : price),
    quoteVolume: String(Number.isFinite(volume) ? volume : 0),
  };
}

async function getKlines(symbol, interval, limit, fetchImpl = fetch) {
  const yahooSymbol = MAP[symbol];
  if (!yahooSymbol) return null;
  const key = `${symbol}|${interval}|${limit}`;
  const now = Date.now();
  const hit = klinesCache.get(key);
  if (hit && hit.data !== undefined && now - hit.ts < KLINES_TTL_MS) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    const yahooInterval = YAHOO_INTERVAL[interval] || '15m';
    const result = await fetchChart(yahooSymbol, rangeFor(yahooInterval), yahooInterval, fetchImpl);
    if (!result) return null;
    return toKlines(result, interval, limit);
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

async function getQuote(symbol, fetchImpl = fetch) {
  const yahooSymbol = MAP[symbol];
  if (!yahooSymbol) return null;
  const now = Date.now();
  const hit = quoteCache.get(symbol);
  if (hit && hit.data !== undefined && now - hit.ts < QUOTE_TTL_MS) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const prevData = hit && hit.data ? hit.data : null; // for the metals-API fallback below
  const pending = (async () => {
    // Gold/silver: race the fast metals API against Yahoo. Yahoo is
    // rate-limiting this server's IP (429 in 0.02s), so its direct routes
    // usually fail and the proxy takes ~3s; the metals API answers in
    // under a second, so the PRICE is fast even while Yahoo 429s. The
    // metals API gives only the price (no 24h change/high/low), so its
    // quote reuses the last Yahoo fields; when Yahoo (or the proxy) wins
    // the race, the full fresh ticker is used instead.
    const code = GOLD_API[symbol];
    if (code) {
      const metalsQuote = (async () => {
        const res = await fetchImpl(`https://api.gold-api.com/price/${code}`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error('gold-api HTTP ' + res.status);
        const json = await res.json();
        const price = Number(json && json.price);
        if (!Number.isFinite(price) || price <= 0) throw new Error('gold-api bad price');
        return {
          symbol,
          lastPrice: String(price),
          priceChangePercent: prevData ? prevData.priceChangePercent : '0',
          highPrice: prevData ? prevData.highPrice : String(price),
          lowPrice: prevData ? prevData.lowPrice : String(price),
          quoteVolume: prevData ? prevData.quoteVolume : '0',
        };
      })();
      const yahooQuote = (async () => {
        // 5d/15m has candles even when the market is closed (the 1d/1m range can
        // come back with no candles at all); the meta carries the live price.
        const result = await fetchChart(yahooSymbol, '5d', '15m', fetchImpl);
        if (!result) throw new Error('yahoo unavailable');
        return toQuote(result, symbol);
      })();
      try {
        return await Promise.any([metalsQuote, yahooQuote]);
      } catch { return null; }
    }
    // Oil (and any symbol without a metals API): Yahoo only.
    const result = await fetchChart(yahooSymbol, '5d', '15m', fetchImpl);
    return result ? toQuote(result, symbol) : null;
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

// No real order book exists for commodities (Yahoo is a price feed, not an
// exchange), so the book is a deterministic ladder around the live mark:
// same rows on every poll, prices tracking the mark. The client renders it
// exactly like a Binance partial-book depth snapshot.
function syntheticBook(price, limit = 20) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const step = Math.max(p * 0.0005, 0.01); // 0.05% per level
  const baseQty = p >= 1000 ? 0.5 : 5;
  const asks = [], bids = [];
  for (let i = 1; i <= limit; i++) {
    asks.push([(p + step * i).toFixed(2), (baseQty * (1 + ((i * 7) % 5))).toFixed(2)]);
    bids.push([(p - step * i).toFixed(2), (baseQty * (1 + ((i * 11) % 5))).toFixed(2)]);
  }
  return { lastUpdateId: Date.now(), bids, asks };
}

// Same idea for the recent-trades feed: deterministic trades around the
// mark, ~45s apart, alternating sides. Binance aggTrade shape.
function syntheticTrades(price, limit = 30) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const out = [];
  const now = Date.now();
  for (let i = 0; i < limit; i++) {
    const drift = Math.sin(i * 1.7) * p * 0.0004;
    out.push({
      a: 9000000 - i,
      p: (p + drift).toFixed(2),
      q: (0.1 + ((i * 13) % 7) * 0.1).toFixed(2),
      T: now - i * 45000,
      m: i % 2 === 0,
    });
  }
  return out;
}

module.exports = {
  MAP, COMMODITY_SYMBOLS, isCommodity,
  YAHOO_INTERVAL, AGGREGATE_N, rangeFor, fetchChart, toKlines, toQuote,
  getKlines, getQuote, syntheticBook, syntheticTrades, _clearCache,
};
