// Trading engine: limit-order matching + futures auto-liquidation.
// Runs on every price tick (see server.js). Every state change goes through
// an ATOMIC store operation (fillLimitOrder / settlePosition), so an order
// fills at most once and a position settles at most once — even when the
// engine races a user's cancel/close request.
const { D, SPOT_FEE_RATE, FUTURES_TAKER_FEE_RATE, unrealizedPnl } = require('./money');
const tradeEvents = require('./events');

function baseAsset(symbol) {
  return symbol.replace('USDT', '');
}

/**
 * Try to fill ONE open limit order against the current mark price.
 * Funds were locked at placement (buy: USDT notional+fee, sell: base qty),
 * so a fill only credits the other side. Returns the trade, or null when the
 * price has not been reached / the order is no longer open.
 */
async function tryFillOrder(store, prices, order) {
  const mark = prices.getPrice(order.symbol);
  if (!mark) return null;
  const reached = order.side === 'buy' ? D(mark).lte(order.price) : D(mark).gte(order.price);
  if (!reached) return null;

  const qty = D(order.qty);
  const price = D(order.price);
  const notional = qty.mul(price);
  const fee = notional.mul(SPOT_FEE_RATE);
  const trade = await store.fillLimitOrder(order.id, {
    creditAsset: order.side === 'buy' ? baseAsset(order.symbol) : 'USDT',
    creditAmount: (order.side === 'buy' ? qty : notional.minus(fee)).toString(),
    trade: {
      symbol: order.symbol, side: order.side,
      price: price.toString(), qty: qty.toString(),
      fee: fee.toString(), total: notional.toString(),
    },
  });
  if (trade) {
    console.log(`[engine] filled limit order #${order.id} ${order.symbol} ${order.side} ${order.qty} @ ${order.price}`);
    tradeEvents.push('spot_fill', {
      source: 'engine', uid: order.uid, symbol: order.symbol, side: order.side,
      qty: qty.toString(), price: price.toString(),
      total: notional.toString(), fee: fee.toString(),
    });
  }
  return trade;
}

async function matchLimitOrders(store, prices) {
  const orders = await store.listOpenLimitOrders();
  for (const order of orders) {
    try {
      await tryFillOrder(store, prices, order);
    } catch (err) {
      console.error(`[engine] failed to fill order #${order.id}:`, err.message);
    }
  }
}

/**
 * Settle a position at `price`: the trader keeps margin + pnl - fee,
 * clamped at >= 0 (isolated margin: loss can never exceed the margin).
 */
function settlement(pos, price) {
  const qty = D(pos.qty);
  const pnl = unrealizedPnl(pos, price);
  const notional = qty.mul(D(price));
  const fee = notional.mul(FUTURES_TAKER_FEE_RATE);
  const realized = pnl.minus(fee);
  const credit = D(pos.margin).plus(realized);
  return { pnl, fee, notional, realized, credit: credit.isNegative() ? D(0) : credit };
}

function closingTrade(pos, price, s) {
  return {
    symbol: pos.symbol,
    side: pos.side === 'long' ? 'sell' : 'buy',
    price: D(price).toString(), qty: pos.qty,
    fee: s.fee.toString(), total: s.notional.toString(),
    pnl: s.realized.toString(),
  };
}

/**
 * Which automatic exit (if any) a position has hit at `mark`.
 * Liquidation always wins over TP/SL; if both TP and SL were somehow hit,
 * the stop-loss wins (the conservative reading for the trader's balance).
 * Returns 'liquidated' | 'sl' | 'tp' | null.
 */
function triggerOf(pos, mark) {
  const m = D(mark);
  const long = pos.side === 'long';
  if (long ? m.lte(pos.liquidation_price) : m.gte(pos.liquidation_price)) return 'liquidated';
  if (pos.sl_price != null && (long ? m.lte(pos.sl_price) : m.gte(pos.sl_price))) return 'sl';
  if (pos.tp_price != null && (long ? m.gte(pos.tp_price) : m.lte(pos.tp_price))) return 'tp';
  return null;
}

/**
 * Liquidate positions whose mark crossed the liquidation price (closes AT the
 * liquidation price), and close positions that hit their take-profit /
 * stop-loss (closes at the mark, i.e. what the market actually offered).
 */
async function checkLiquidations(store, prices) {
  const positions = await store.listOpenPositions();
  for (const pos of positions) {
    const mark = prices.getPrice(pos.symbol);
    if (!mark) continue;
    const trig = triggerOf(pos, mark);
    if (!trig) continue;
    try {
      const liq = trig === 'liquidated';
      const price = liq ? pos.liquidation_price : mark;
      const s = settlement(pos, price);
      const done = await store.settlePosition(pos.id, {
        status: liq ? 'liquidated' : 'closed', reason: trig,
        credit: s.credit.toString(), realized: s.realized.toString(),
        trade: closingTrade(pos, price, s),
      });
      if (!done) continue; // the user closed it a moment earlier
      if (liq) {
        tradeEvents.push('futures_liquidated', {
          source: 'engine', uid: pos.uid, symbol: pos.symbol, side: pos.side,
          leverage: pos.leverage, qty: pos.qty,
          entry_price: pos.entry_price, liquidation_price: pos.liquidation_price,
          margin: pos.margin, realized_pnl: s.realized.toString(), fee: s.fee.toString(),
        });
        console.log(`[engine] LIQUIDATED position #${pos.id} ${pos.symbol} ${pos.side} @ ${pos.liquidation_price}`);
      } else {
        tradeEvents.push('futures_close', {
          source: 'engine', uid: pos.uid, symbol: pos.symbol, side: pos.side,
          leverage: pos.leverage, qty: pos.qty, reason: trig,
          entry_price: pos.entry_price, close_price: D(price).toString(),
          realized_pnl: s.realized.toString(), fee: s.fee.toString(), margin: pos.margin,
        });
        console.log(`[engine] ${trig.toUpperCase()} closed position #${pos.id} ${pos.symbol} ${pos.side} @ ${price}`);
      }
    } catch (err) {
      console.error(`[engine] failed to settle position #${pos.id}:`, err.message);
    }
  }
}

async function run(store, prices) {
  await matchLimitOrders(store, prices);
  await checkLiquidations(store, prices);
}

module.exports = { baseAsset, tryFillOrder, matchLimitOrders, checkLiquidations, triggerOf, settlement, closingTrade, run };
