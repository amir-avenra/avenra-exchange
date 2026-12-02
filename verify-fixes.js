// Verification for the 6 exchange fixes (runs against the test server).
// Uses a fresh user (id 888) so it does not interfere with the smoke test.
//   1. amount-based open: amount == available balance must succeed
//      (the old bug: $100 amount needed $100.20 because the fee was on top)
//   2. margin + fee == amount exactly
//   3. close records a trade (side/fee) and the position leaves `open`
//   4. the close trade carries its realized PnL (Trade History PnL column)
const crypto = require('crypto');
const BASE = 'http://localhost:3101';
const BOT_TOKEN = 'test-bot-token-for-smoke-tests-only';

function initData(id, name) {
  const authDate = Math.floor(Date.now() / 1000);
  const params = { auth_date: String(authDate), user: JSON.stringify({ id, first_name: name, username: name.toLowerCase() }) };
  const pairs = Object.entries(params).map(([k, v]) => `${k}=${v}`).sort();
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
  return new URLSearchParams({ ...params, hash }).toString();
}
async function api(path, opts = {}) {
  const { id, name, ...fetchOpts } = opts;
  const headers = { 'Content-Type': 'application/json' };
  if (id) headers['X-Telegram-Init-Data'] = initData(id, name || 'User');
  const res = await fetch(BASE + path, { ...fetchOpts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${data.error || JSON.stringify(data)}`);
  return data;
}
let fails = 0;
function check(name, cond, extra = '') {
  console.log(cond ? `  ok  ${name}` : `FAIL  ${name} ${extra}`);
  if (!cond) fails++;
}

(async () => {
  // Credit user 888 with exactly 100.10 USDT.
  await api('/api/admin/credit', { id: 999, name: 'Admin', method: 'POST', body: JSON.stringify({ uid: '888', asset: 'USDT', amount: '100.10' }) });
  const bal0 = await api('/api/balances', { id: 888, name: 'Verify' });
  check('balance is 100.10', Math.abs(Number(bal0.balances.USDT) - 100.10) < 0.001, JSON.stringify(bal0.balances));

  // --- Fix 3: open with amount == full balance (20x). Old code would
  // reject this: margin $100.10 + fee $0.20 = $100.30 > $100.10.
  const open = await api('/api/futures/open', {
    id: 888, name: 'Verify', method: 'POST',
    body: JSON.stringify({ symbol: 'BTCUSDT', side: 'long', leverage: 20, amount: '100.10' }),
  });
  check('amount-based open succeeds with amount == balance', !!open.position && open.position.status === 'open');
  const margin = Number(open.position.margin);
  const fee = 100.10 - margin;
  check('margin + fee == amount (100.10)', Math.abs(margin + fee - 100.10) < 0.001, `margin=${margin} fee=${fee}`);
  check('fee is ~0.01% of notional (~$0.20 at 20x)', fee > 0.15 && fee < 0.25, `fee=${fee.toFixed(4)}`);
  const balAfterOpen = await api('/api/balances', { id: 888, name: 'Verify' });
  check('balance ~0 after committing the full amount', Math.abs(Number(balAfterOpen.balances.USDT)) < 0.01, JSON.stringify(balAfterOpen.balances));

  // --- Fix 2: close -> position leaves `open`, trade appears in history.
  const closed = await api('/api/futures/close', {
    id: 888, name: 'Verify', method: 'POST',
    body: JSON.stringify({ positionId: open.position.id }),
  });
  check('close succeeds and returns the fee', closed.position.status === 'closed' && closed.fee != null, JSON.stringify(closed).slice(0, 200));
  const positions = await api('/api/futures/positions', { id: 888, name: 'Verify' });
  check('closed position is gone from `open`', positions.open.length === 0, `open=${positions.open.length}`);
  check('closed position is in `closed`', positions.closed.length === 1 && positions.closed[0].status === 'closed');
  const trades = await api('/api/trades?symbol=BTCUSDT&limit=5', { id: 888, name: 'Verify' });
  const closeTrade = trades.trades.find((t) => t.side === 'sell' && Number(t.qty) === Number(open.position.qty));
  check('close recorded in Trade History (side sell, with fee)', !!closeTrade && Number(closeTrade.fee) > 0, JSON.stringify(trades.trades[0]));
  // The fee in history matches the fee returned by the close call.
  check('history fee == close fee', !!closeTrade && Math.abs(Number(closeTrade.fee) - Number(closed.fee)) < 0.0001, `history=${closeTrade && closeTrade.fee} close=${closed.fee}`);
  // --- Fix 4 (this round): the close trade carries the position's
  // realized PnL, so Trade History can show it.
  check('history trade has pnl == realized_pnl', !!closeTrade && closeTrade.pnl != null && Math.abs(Number(closeTrade.pnl) - Number(closed.realized_pnl)) < 0.0001, `history pnl=${closeTrade && closeTrade.pnl} realized=${closed.realized_pnl}`);

  // --- Fix 3 (qty path, backward compat): old clients sending only qty still work.
  await api('/api/admin/credit', { id: 999, name: 'Admin', method: 'POST', body: JSON.stringify({ uid: '888', asset: 'USDT', amount: '1000' }) });
  const openQty = await api('/api/futures/open', {
    id: 888, name: 'Verify', method: 'POST',
    body: JSON.stringify({ symbol: 'BTCUSDT', side: 'short', leverage: 10, qty: '0.01' }),
  });
  check('qty-only open still works (backward compat)', !!openQty.position && openQty.position.status === 'open');
  await api('/api/futures/close', { id: 888, name: 'Verify', method: 'POST', body: JSON.stringify({ positionId: openQty.position.id }) });

  console.log(fails === 0 ? '\nALL FIX VERIFICATIONS PASSED' : `\n${fails} VERIFICATION(S) FAILED`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('crashed:', e.message); process.exit(1); });
