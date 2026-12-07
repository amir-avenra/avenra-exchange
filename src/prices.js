// Server-side price feed.
// Crypto: polls Binance public REST ticker (no API keys). Falls back to
// Binance's public data mirror if the main host is unreachable.
// Commodities (gold, silver, oil): Hyperliquid's public info API — the
// xyz HIP-3 dex lists gold (xyz:GOLD), silver (xyz:SILVER) and WTI crude
// (xyz:CL) with live mids + klines, fast like Binance and no key. Quoted
// in USD; the app treats 1 USD = 1 USDT, so the engine, balances and fees
// all stay in USDT. Falls back to Yahoo (then gold-api / the proxy) when
// Hyperliquid is unreachable. Used for market-order execution, limit-order
// matching, futures PnL and automatic liquidation. Falls back to the last
// fresh quote.
const hyperliquid = require('./hyperliquid');

const CRYPTO_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT',
  'GRAMUSDT', 'NOTUSDT', 'DOGEUSDT', 'TRXUSDT', 'ADAUSDT', 'LINKUSDT',
  'AVAXUSDT', 'XLMUSDT', 'SUIUSDT', 'LTCUSDT', 'DOTUSDT',
];
const SYMBOLS = [...CRYPTO_SYMBOLS, ...hyperliquid.COMMODITY_SYMBOLS];
const HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];

const cache = {}; // symbol -> { price: string, ts: number }

// A price older than this is treated as unknown: trading or liquidating on a
// stale quote (feed down) would be wrong in either direction.
const MAX_AGE_MS = 30000;

function getPrice(symbol) {
  const c = cache[symbol];
  return c && Date.now() - c.ts < MAX_AGE_MS ? c.price : null;
}

function getAll() {
  const out = {};
  for (const s of SYMBOLS) out[s] = getPrice(s);
  return out;
}

/** per-symbol feed health for the admin panel */
function status() {
  const out = {};
  for (const s of SYMBOLS) {
    const c = cache[s];
    out[s] = { price: c ? c.price : null, age_ms: c ? Date.now() - c.ts : null, fresh: getPrice(s) !== null };
  }
  return out;
}

/** true when every pair has a fresh quote */
function isFresh() {
  return SYMBOLS.every((s) => getPrice(s) !== null);
}

async function fetchCommodityOnce(symbol) {
  try {
    const q = await hyperliquid.getQuote(symbol);
    if (q && q.lastPrice) {
      cache[symbol] = { price: String(q.lastPrice), ts: Date.now() };
      return cache[symbol].price;
    }
  } catch { /* fall through to the stale quote */ }
  return getPrice(symbol);
}

async function fetchOnce(symbol) {
  if (hyperliquid.isCommodity(symbol)) return fetchCommodityOnce(symbol);
  for (const host of HOSTS) {
    try {
      const res = await fetch(`${host}/api/v3/ticker/price?symbol=${symbol}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.price) {
        cache[symbol] = { price: String(data.price), ts: Date.now() };
        return cache[symbol].price;
      }
    } catch (err) {
      // try next host
    }
  }
  return getPrice(symbol);
}

async function refresh() {
  let ok = false;
  const query = `symbols=${encodeURIComponent(JSON.stringify(CRYPTO_SYMBOLS))}`;
  for (const host of HOSTS) {
    try {
      const res = await fetch(`${host}/api/v3/ticker/price?${query}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data)) {
        for (const row of data) {
          if (row.symbol && row.price) cache[row.symbol] = { price: String(row.price), ts: Date.now() };
        }
        ok = true;
        break;
      }
    } catch (err) {
      // try next host
    }
  }
  // Commodities come from Hyperliquid, in parallel (one small request each).
  const quotes = await Promise.all(hyperliquid.COMMODITY_SYMBOLS.map((s) => hyperliquid.getQuote(s).catch(() => null)));
  for (let i = 0; i < hyperliquid.COMMODITY_SYMBOLS.length; i++) {
    const q = quotes[i];
    if (q && q.lastPrice) {
      cache[hyperliquid.COMMODITY_SYMBOLS[i]] = { price: String(q.lastPrice), ts: Date.now() };
      ok = true;
    }
  }
  return ok;
}

// The server's engine loop calls refresh() itself (one poll per tick);
// this only warms the cache once at boot.
function start() {
  return refresh();
}

module.exports = {
  SYMBOLS, CRYPTO_SYMBOLS, COMMODITY_SYMBOLS: hyperliquid.COMMODITY_SYMBOLS,
  isCommodity: hyperliquid.isCommodity, HOSTS, getPrice, getAll, fetchOnce, refresh, start, isFresh, status, _cache: cache,
};
