// Server-side price feed: polls Binance public REST ticker for the 5 pairs.
// No API keys. Used for market-order execution, limit-order matching,
// futures PnL and automatic liquidation. Falls back to Binance's public
// data mirror if the main host is unreachable.
const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'];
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

async function fetchOnce(symbol) {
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
  const query = `symbols=${encodeURIComponent(JSON.stringify(SYMBOLS))}`;
  for (const host of HOSTS) {
    try {
      const res = await fetch(`${host}/api/v3/ticker/price?${query}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data)) {
        for (const row of data) {
          if (row.symbol && row.price) cache[row.symbol] = { price: String(row.price), ts: Date.now() };
        }
        return true;
      }
    } catch (err) {
      // try next host
    }
  }
  return false;
}

// The server's engine loop calls refresh() itself (one poll per tick);
// this only warms the cache once at boot.
function start() {
  return refresh();
}

module.exports = { SYMBOLS, HOSTS, getPrice, getAll, fetchOnce, refresh, start, isFresh, status, _cache: cache };
