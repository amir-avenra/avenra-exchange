// Shared helpers: API client, formatting, toast.
// Crypto pairs come from Binance; the three commodities (gold, silver, oil)
// are priced by Yahoo Finance (see src/yahoo.js) and quoted in USDT.
const SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT',
  'GRAMUSDT', 'NOTUSDT', 'DOGEUSDT', 'TRXUSDT', 'ADAUSDT', 'LINKUSDT',
  'AVAXUSDT', 'XLMUSDT', 'SUIUSDT', 'LTCUSDT', 'DOTUSDT',
  'XAUUSDT', 'XAGUSDT', 'WTIUSDT',
];
const ASSETS = ['USDT', 'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'GRAM', 'NOT', 'DOGE', 'TRX', 'ADA', 'LINK', 'AVAX', 'XLM', 'SUI', 'LTC', 'DOT', 'XAU', 'XAG', 'WTI'];
const BASE_OF = {
  BTCUSDT: 'BTC', ETHUSDT: 'ETH', BNBUSDT: 'BNB', SOLUSDT: 'SOL', XRPUSDT: 'XRP',
  GRAMUSDT: 'GRAM', NOTUSDT: 'NOT', DOGEUSDT: 'DOGE', TRXUSDT: 'TRX', ADAUSDT: 'ADA',
  LINKUSDT: 'LINK', AVAXUSDT: 'AVAX', XLMUSDT: 'XLM', SUIUSDT: 'SUI', LTCUSDT: 'LTC',
  DOTUSDT: 'DOT', XAUUSDT: 'XAU', XAGUSDT: 'XAG', WTIUSDT: 'WTI',
};
// Priced by Yahoo, not Binance: no Binance websocket stream exists for them.
const COMMODITY_SYMBOLS = ['XAUUSDT', 'XAGUSDT', 'WTIUSDT'];

// Telegram Mini App identity: when the page runs inside Telegram,
// window.Telegram.WebApp.initData holds the signed user payload.
// It is sent on every API call so the server can verify the user.
function tgInitData() {
  try {
    const tg = window.Telegram && window.Telegram.WebApp;
    return (tg && tg.initData) || '';
  } catch {
    return '';
  }
}

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const initData = tgInitData();
  if (initData) headers['X-Telegram-Init-Data'] = initData;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Number formatting: trims trailing zeros, keeps it readable.
function fmtNum(value, maxDecimals = 8) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: maxDecimals, minimumFractionDigits: 0 });
}
function fmtPrice(symbol, price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return '—';
  // Decimals follow the price so cheap coins stay readable: NOT at $0.002
  // needs 6 decimals, DOGE at $0.15 needs 4, everything $1+ keeps 2.
  // XRP keeps its old 4-decimal display.
  let decimals;
  if (symbol === 'XRPUSDT') decimals = 4;
  else if (p >= 1) decimals = 2;
  else if (p >= 0.1) decimals = 4;
  else decimals = 6;
  return p.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}
function fmtUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtQty(symbol, qty) {
  return fmtNum(qty, symbol === 'XRPUSDT' ? 2 : 6);
}

// HTML-escape any text that is not ours (Telegram names, server errors)
// before it goes into innerHTML.
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = kind;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3500);
}
