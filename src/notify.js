// Telegram notifications to the USER about their own account:
//   - limit order filled (engine only; market orders are instant, no message)
//   - take-profit / stop-loss hit, liquidation
//   - price approaching liquidation (one warning per position)
//   - price alerts the user set ("tell me when BTC reaches X")
// Every message respects the user's notify toggles (user_prefs.notify).
// All sends are best-effort and can never break the engine or a trade.
const { D } = require('./money');
const bot = require('./bot');

let storeRef = null;
function init(store) { storeRef = store; }
let send = (uid, text) => bot.notifyUser(uid, text);
function setSender(fn) { send = fn; }

const WARN_RATIO = 0.25;   // warn when 25% or less of the entry→liquidation distance is left
const REARM_RATIO = 0.5;   // re-arm the warning once price recovers past 50%
const warned = new Set();  // position ids already warned

const base = (s) => String(s).replace('USDT', '');
function num(v) {
  const n = Number(v);
  if (!isFinite(n)) return String(v);
  const abs = Math.abs(n);
  const dp = abs >= 1000 ? 2 : abs >= 1 ? 4 : 6;
  return n.toLocaleString('en-US', { maximumFractionDigits: dp });
}
function money(v) {
  const n = Number(v);
  return (n < 0 ? '−$' : '+$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// build(lang) returns the message text for 'en' or 'fa'. One prefs read gives
// both the on/off switch and the user's language.
async function deliver(store, uid, key, build) {
  try {
    const prefs = await store.getPrefs(uid);
    if (!prefs.notify[key]) return false;
    const text = build(prefs.lang === 'fa' ? 'fa' : 'en');
    return text ? await send(uid, text) : false;
  } catch { return false; }
}

const SIDE = { fa: { long: 'لانگ', short: 'شورت' }, en: { long: 'long', short: 'short' } };

function formatEvent(ev, lang = 'fa') {
  const fa = lang === 'fa';
  const side = (SIDE[lang] || SIDE.en)[ev.side];
  if (ev.type === 'spot_fill') {
    return fa
      ? `✅ سفارش لیمیت شما انجام شد\n${ev.side === 'buy' ? 'خرید' : 'فروش'} ${num(ev.qty)} ${base(ev.symbol)} با قیمت ${num(ev.price)}\nمبلغ کل: ${num(ev.total)} USDT`
      : `✅ Your limit order was filled\n${ev.side === 'buy' ? 'Bought' : 'Sold'} ${num(ev.qty)} ${base(ev.symbol)} at ${num(ev.price)}\nTotal: ${num(ev.total)} USDT`;
  }
  if (ev.type === 'futures_close' && (ev.reason === 'tp' || ev.reason === 'sl')) {
    const tp = ev.reason === 'tp';
    return fa
      ? `${tp ? '🎯 حد سود فعال شد' : '🛑 حد ضرر فعال شد'}\n${ev.symbol} ${side} ${ev.leverage}x بسته شد\nقیمت خروج: ${num(ev.close_price)}\nسود/زیان: ${money(ev.realized_pnl)} USDT`
      : `${tp ? '🎯 Take-profit hit' : '🛑 Stop-loss hit'}\n${ev.symbol} ${side} ${ev.leverage}x was closed\nExit price: ${num(ev.close_price)}\nProfit/loss: ${money(ev.realized_pnl)} USDT`;
  }
  if (ev.type === 'futures_liquidated') {
    return fa
      ? `⚠️ پوزیشن شما لیکوئید شد\n${ev.symbol} ${side} ${ev.leverage}x\nقیمت لیکوئید: ${num(ev.liquidation_price)}\nمارجین از دست رفته: ${num(ev.margin)} USDT`
      : `⚠️ Your position was liquidated\n${ev.symbol} ${side} ${ev.leverage}x\nLiquidation price: ${num(ev.liquidation_price)}\nMargin lost: ${num(ev.margin)} USDT`;
  }
  return null;
}

// Called for every trade event. Only engine-originated events notify
// (a user's own manual actions are already on their screen).
function onTrade(ev) {
  if (!ev || !ev.uid || ev.source !== 'engine' || !storeRef) return;
  if (!formatEvent(ev)) return;
  deliver(storeRef, ev.uid, ev.type === 'spot_fill' ? 'fills' : 'protect', (lang) => formatEvent(ev, lang));
}

// Distance left before liquidation, as a share of entry→liquidation distance.
function liqRatio(pos, mark) {
  const entry = D(pos.entry_price), liq = D(pos.liquidation_price), m = D(mark);
  const span = entry.minus(liq).abs();
  if (span.isZero()) return null;
  const left = pos.side === 'long' ? m.minus(liq) : liq.minus(m);
  return left.div(span).toNumber();
}

async function checkLiqWarnings(store, prices, positions) {
  const open = new Set();
  for (const pos of positions) {
    open.add(pos.id);
    const mark = prices.getPrice(pos.symbol);
    if (!mark) continue;
    const r = liqRatio(pos, mark);
    if (r == null) continue;
    if (r > REARM_RATIO) { warned.delete(pos.id); continue; }
    if (r <= 0 || r > WARN_RATIO || warned.has(pos.id)) continue;
    warned.add(pos.id);
    const pct = Math.max(0, r * 100).toFixed(0);
    deliver(store, pos.uid, 'liq_warn', (lang) => lang === 'fa'
      ? `🔔 نزدیک لیکوئید شدن\n${pos.symbol} ${SIDE.fa[pos.side]} ${pos.leverage}x\nقیمت فعلی: ${num(mark)}\nقیمت لیکوئید: ${num(pos.liquidation_price)}\nفقط ${pct}٪ از فاصلهٔ امن باقی مانده؛ پوزیشن را کوچک‌تر کنید یا ببندید.`
      : `🔔 Close to liquidation\n${pos.symbol} ${SIDE.en[pos.side]} ${pos.leverage}x\nCurrent price: ${num(mark)}\nLiquidation price: ${num(pos.liquidation_price)}\nOnly ${pct}% of the safe distance is left. Reduce or close the position.`);
  }
  for (const id of [...warned]) if (!open.has(id)) warned.delete(id);
}

async function checkPriceAlerts(store, prices) {
  const list = await store.listActiveAlerts();
  for (const a of list) {
    const mark = prices.getPrice(a.symbol);
    if (!mark) continue;
    const hit = a.direction === 'above' ? D(mark).gte(a.price) : D(mark).lte(a.price);
    if (!hit) continue;
    const done = await store.triggerAlert(a.id, mark); // atomic: fires once
    if (!done) continue;
    deliver(store, a.uid, 'price_alerts', (lang) => lang === 'fa'
      ? `🔔 هشدار قیمت\n${base(a.symbol)} به ${num(a.price)} رسید (${a.direction === 'above' ? 'بالاتر' : 'پایین‌تر'})\nقیمت فعلی: ${num(mark)} USDT`
      : `🔔 Price alert\n${base(a.symbol)} reached ${num(a.price)} (${a.direction === 'above' ? 'above' : 'below'})\nCurrent price: ${num(mark)} USDT`);
  }
}

async function tick({ prices, store }) {
  storeRef = store;
  try { await checkPriceAlerts(store, prices); } catch (e) { console.error('[notify] alerts', e.message); }
  try { await checkLiqWarnings(store, prices, await store.listOpenPositions()); } catch (e) { console.error('[notify] liq', e.message); }
}

function reset() { warned.clear(); }

module.exports = { init, tick, onTrade, formatEvent, liqRatio, setSender, reset };
