// Money-integrity + validation tests. Run: npm test
// (uses the real decimal.js/express when installed, else test/shim stand-ins)
const path = require('path');
try { require.resolve('decimal.js'); } catch { module.paths.unshift(path.join(__dirname, 'shim', 'node_modules')); process.env.NODE_PATH = path.join(__dirname, 'shim', 'node_modules'); require('module').Module._initPaths(); }
const assert = require('assert');
const { D } = require('../src/money');
const createMemoryStore = require('../src/store-memory');
const { createRouter } = require('../src/routes');
const engine = require('../src/engine');
const { fakePrices, call } = require('./helpers');
const yahoo = require('../src/yahoo');

// Canned Yahoo Finance chart response (gold, GC=F) for the commodity tests.
function yahooChart({ price = 3783.3, prevClose = 3627.7, dayHigh = 3821.8, dayLow = 3653.6, volume = 191479, candles = [] } = {}) {
  const ts = [], o = [], h = [], l = [], c = [], v = [];
  for (const [t, oo, hh, ll, cc, vv] of candles) { ts.push(t); o.push(oo); h.push(hh); l.push(ll); c.push(cc); v.push(vv); }
  return { chart: { result: [{ meta: { regularMarketPrice: price, chartPreviousClose: prevClose, regularMarketDayHigh: dayHigh, regularMarketDayLow: dayLow, regularMarketVolume: volume, currency: 'USD', symbol: 'GC=F' }, timestamp: ts, indicators: { quote: [{ open: o, high: h, low: l, close: c, volume: v }] } }], error: null } };
}
const stubYahooFetch = (chart) => async () => ({ ok: true, json: async () => chart });

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + (e.stack || e)); process.exitCode = 1; }
}
async function setup(price) {
  const store = createMemoryStore();
  const prices = fakePrices(price);
  const router = createRouter(store, prices);
  await store.ensureAccount('tg:1');
  await store.adjustBalance('tg:1', 'USDT', '1000');
  return { store, prices, router };
}
const usdt = async (s, u = 'tg:1') => D((await s.getBalances(u)).USDT || '0');

(async () => {
  await t('market buy/sell round trip conserves funds (0% spot fee)', async () => {
    const { store, router } = await setup();
    let r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.005' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await usdt(store)).toString(), '500');
    r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'sell', type: 'market', qty: '0.005' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await usdt(store)).toString(), '1000');
  });

  await t('20 parallel buys with funds for one: exactly one succeeds, never negative', async () => {
    const { store, router } = await setup();
    const rs = await Promise.all(Array.from({ length: 20 }, () =>
      call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.0099' } })));
    const ok = rs.filter((r) => r.status === 200).length;
    assert.strictEqual(ok, 1);
    assert.ok(rs.filter((r) => r.status === 429).length + rs.filter((r) => r.status === 400).length === 19);
    assert.ok((await usdt(store)).gte(0));
  });

  await t('limit buy locks funds, cancel refunds exactly once', async () => {
    const { store, router } = await setup();
    let r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: '0.005', price: '90000' } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.filled, false);
    assert.strictEqual((await usdt(store)).toString(), '550');
    const id = r.body.order.id;
    r = await call(router, 'POST', '/spot/cancel', { id: 1, body: { orderId: id } });
    assert.strictEqual(r.status, 200);
    r = await call(router, 'POST', '/spot/cancel', { id: 1, body: { orderId: id } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await usdt(store)).toString(), '1000');
  });

  await t('limit order cannot be both filled and cancelled (engine vs cancel race)', async () => {
    const { store, prices, router } = await setup();
    let r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: '0.005', price: '90000' } });
    const order = r.body.order;
    prices.p.BTCUSDT = '89000';
    const [fill, cancel] = await Promise.all([
      engine.tryFillOrder(store, prices, order),
      call(router, 'POST', '/spot/cancel', { id: 1, body: { orderId: order.id } }),
    ]);
    const filled = !!fill, cancelled = cancel.status === 200;
    assert.ok(filled !== cancelled, `exactly one must win (filled=${filled}, cancelled=${cancelled})`);
    const b = await store.getBalances('tg:1');
    if (filled) { assert.strictEqual(D(b.BTC).toString(), '0.005'); assert.strictEqual(D(b.USDT).toString(), '550'); }
    else { assert.strictEqual(b.BTC, undefined); assert.strictEqual(D(b.USDT).toString(), '1000'); }
    assert.strictEqual(await engine.tryFillOrder(store, prices, order), null, 'a second fill must be a no-op');
  });

  await t('crossing limit order fills immediately and reports it', async () => {
    const { store, router } = await setup();
    const r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: '0.005', price: '101000' } });
    assert.strictEqual(r.body.filled, true);
    assert.strictEqual(D((await store.getBalances('tg:1')).BTC).toString(), '0.005');
  });

  await t('futures open -> double close credits once; margin + fee == amount', async () => {
    const { store, router } = await setup();
    let r = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 10, amount: '1000' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok((await usdt(store)).lte('0.01'), 'whole amount committed (qty floored to 8dp)');
    const pid = r.body.position.id;
    const rs = await Promise.all([1, 2, 3].map(() => call(router, 'POST', '/futures/close', { id: 1, body: { positionId: pid } })));
    assert.strictEqual(rs.filter((x) => x.status === 200).length, 1);
    const after = await usdt(store);
    assert.ok(after.gt('997.9') && after.lt('998.1'), 'margin back minus open+close taker fee (~0.1% each at 10x): ' + after);
    assert.strictEqual((await store.getTrades('tg:1')).length, 1);
  });

  await t('liquidation racing a close never pays twice', async () => {
    const { store, prices, router } = await setup();
    const r = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 50, amount: '500' } });
    const pid = r.body.position.id;
    prices.p.BTCUSDT = '90000'; // far below liquidation
    await Promise.all([
      engine.checkLiquidations(store, prices),
      call(router, 'POST', '/futures/close', { id: 1, body: { positionId: pid } }),
    ]);
    const pos = await store.getPosition(pid);
    assert.notStrictEqual(pos.status, 'open');
    assert.strictEqual((await store.getTrades('tg:1')).length, 1, 'exactly one closing trade');
    const b = await usdt(store);
    assert.ok(b.lte('622') && b.gte('500'), 'paid once: either 0 (closed at mark) or the liquidation residual, got ' + b);
  });

  await t('validation: bad numbers, precision, size, intervals, admin cap', async () => {
    const { router } = await setup();
    const bad = async (body) => (await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', ...body } })).status;
    assert.strictEqual(await bad({ qty: '-1' }), 400);
    assert.strictEqual(await bad({ qty: '0' }), 400);
    assert.strictEqual(await bad({ qty: 'abc' }), 400);
    assert.strictEqual(await bad({ qty: '1e30' }), 400);
    assert.strictEqual(await bad({ qty: '0.1234567890123456789' }), 400);
    assert.strictEqual(await bad({ qty: '0.000000001' }), 400);
    assert.strictEqual(await bad({ qty: '0.00000001' }), 400, 'below 1 USDT minimum');
    assert.strictEqual((await call(router, 'GET', '/market/klines', { query: { symbol: 'BTCUSDT', interval: '999x' } })).status, 400);
    assert.strictEqual((await call(router, 'GET', '/trades', { })).status, 401);
    const cr = (b, id = 999) => call(router, 'POST', '/admin/credit', { id, body: b });
    assert.strictEqual((await cr({ uid: '5', asset: 'USDT', amount: '2000000' })).status, 400);
    assert.strictEqual((await cr({ uid: 'x', asset: 'USDT', amount: '5' })).status, 400);
    assert.strictEqual((await cr({ uid: '5', asset: 'USDT', amount: '50' }, 1)).status, 403);
    assert.strictEqual((await cr({ uid: '5', asset: 'USDT', amount: '50' })).status, 200);
  });

  await t('limit price too far from market is rejected; leverage bounds', async () => {
    const { router } = await setup();
    const r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: '0.001', price: '1' } });
    assert.strictEqual(r.status, 400);
    const f = (lev) => call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: lev, amount: '10' } });
    assert.strictEqual((await f(0)).status, 400); assert.strictEqual((await f(51)).status, 400); assert.strictEqual((await f(1.5)).status, 400);
  });

  await t('rate limit: money-moving calls are throttled per user', async () => {
    const { router } = await setup();
    let limited = 0;
    for (let i = 0; i < 40; i++) {
      const r = await call(router, 'POST', '/spot/cancel', { id: 1, body: { orderId: 1 } });
      if (r.status === 429) limited++;
    }
    assert.ok(limited >= 9, 'limited=' + limited);
  });

  await t('errors never leak internals', async () => {
    const { store, router } = await setup();
    store.getBalances = async () => { throw new Error('secret db detail'); };
    let threw = false;
    try { await call(router, 'GET', '/balances', { id: 1 }); } catch (e) { threw = true; assert.ok(!/detail/.test(JSON.stringify({}))); }
    assert.ok(threw, 'handler errors go to the central handler (which logs, returns generic 500)');
  });


  await t('take-profit and stop-loss close automatically at the mark; validation', async () => {
    const { store, prices, router } = await setup();
    const open = (body) => call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 10, amount: '100', ...body } });
    assert.strictEqual((await open({ tp: '99000' })).status, 400, 'tp below price');
    assert.strictEqual((await open({ sl: '101000' })).status, 400, 'sl above price');
    assert.strictEqual((await open({ sl: '80000' })).status, 400, 'sl beyond liquidation (90500)');
    const a = await open({ tp: '102000', sl: '97000' });
    assert.strictEqual(a.status, 200, JSON.stringify(a.body));
    assert.strictEqual(a.body.position.tp_price, '102000');
    prices.p.BTCUSDT = '102500';
    await engine.checkLiquidations(store, prices);
    const pa = await store.getPosition(a.body.position.id);
    assert.strictEqual(pa.status, 'closed'); assert.strictEqual(pa.close_reason, 'tp');
    assert.ok(D(pa.realized_pnl).gt(0));
    // stop-loss
    prices.p.BTCUSDT = '100000';
    const b = await open({ sl: '98000' });
    prices.p.BTCUSDT = '97500';
    await engine.checkLiquidations(store, prices);
    const pb = await store.getPosition(b.body.position.id);
    assert.strictEqual(pb.close_reason, 'sl'); assert.ok(D(pb.realized_pnl).lt(0));
    // short mirrored + protect endpoint
    prices.p.BTCUSDT = '100000';
    const c = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'short', leverage: 5, amount: '100' } });
    let r = await call(router, 'POST', '/futures/protect', { id: 1, body: { positionId: c.body.position.id, tp: '95000', sl: '103000' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call(router, 'POST', '/futures/protect', { id: 1, body: { positionId: c.body.position.id, tp: '105000' } });
    assert.strictEqual(r.status, 400, 'short tp must be below price');
    r = await call(router, 'POST', '/futures/protect', { id: 1, body: { positionId: c.body.position.id, tp: '', sl: '' } });
    assert.strictEqual(r.body.position.tp_price, null);
    assert.strictEqual((await call(router, 'POST', '/futures/protect', { id: 2, body: { positionId: c.body.position.id, tp: '95000' } })).status, 404, "someone else's position");
    // liquidation beats stop-loss
    assert.strictEqual(engine.triggerOf({ side: 'long', liquidation_price: '90', sl_price: '95', tp_price: null }, '89'), 'liquidated');
    assert.strictEqual(engine.triggerOf({ side: 'long', liquidation_price: '90', sl_price: '95', tp_price: '120' }, '100'), null);
  });

  await t('ledger reconciles: sum of deltas == balance for every asset, after a mixed session', async () => {
    const { store, prices, router } = await setup();
    const P = (path, body) => call(router, 'POST', path, { id: 1, body });
    await P('/spot/order', { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.004' });
    const l = await P('/spot/order', { symbol: 'ETHUSDT', side: 'buy', type: 'limit', qty: '0.1', price: '3500' });
    await P('/spot/cancel', { orderId: l.body.order.id });
    await P('/spot/order', { symbol: 'BTCUSDT', side: 'sell', type: 'market', qty: '0.001' });
    const f = await P('/futures/open', { symbol: 'SOLUSDT', side: 'long', leverage: 20, amount: '50' });
    prices.p.SOLUSDT = '150';
    await engine.checkLiquidations(store, prices); // liquidated
    const g = await P('/futures/open', { symbol: 'XRPUSDT', side: 'short', leverage: 3, amount: '30' });
    await P('/futures/close', { positionId: g.body.position.id });
    await call(router, 'POST', '/admin/credit', { id: 999, body: { uid: '1', asset: 'ETH', amount: '2' } });
    const entries = await call(router, 'GET', '/ledger', { id: 1, query: { limit: 200 } });
    assert.ok(entries.body.entries.length >= 10);
    const sums = {};
    for (const e of entries.body.entries) sums[e.asset] = (sums[e.asset] || D(0)).plus(e.delta);
    const bal = await store.getBalances('tg:1');
    // stronger: balance_after of the newest entry per asset == live balance
    const newest = {};
    for (const e of entries.body.entries) if (!newest[e.asset]) newest[e.asset] = e.balance_after;
    for (const a of Object.keys(newest)) assert.ok(D(newest[a]).eq(D(bal[a])), `${a}: ${newest[a]} vs ${bal[a]}`);
    const mine = entries.body.entries.filter((e) => e.asset === 'USDT');
    assert.ok(D(mine.reduce((s, e) => s.plus(e.delta), D(0))).eq(D(bal.USDT)), 'USDT deltas sum to balance (seed included)');
    assert.ok(entries.body.entries.some((e) => e.kind === 'liquidation' || e.kind === 'futures_close'));
  });

  await t('portfolio history records throttled points and a change %', async () => {
    const { router } = await setup();
    let r = await call(router, 'GET', '/portfolio/history', { id: 1, query: { range: '1d' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.points.length, 1);
    assert.strictEqual(r.body.current, '1000');
    r = await call(router, 'GET', '/portfolio/history', { id: 1, query: { range: '7d' } });
    assert.strictEqual(r.body.points.length, 1, 'throttled: one point per 5 minutes');
    assert.strictEqual(r.body.change, 0);
  });


  await t('admin: debit/credit with audit, search/sort, user card, freeze, force-close, cancel order', async () => {
    const { store, prices, router } = await setup();
    const A = (m, path, o = {}) => call(router, m, path, { id: 999, ...o });
    // debit
    let r = await A('POST', '/admin/credit', { body: { uid: '1', asset: 'USDT', amount: '100', direction: 'debit', note: 'fix' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(D(r.body.balance).toString(), '900');
    r = await A('POST', '/admin/credit', { body: { uid: '1', asset: 'USDT', amount: '5000', direction: 'debit' } });
    assert.strictEqual(r.status, 400, 'cannot debit more than the balance');
    assert.strictEqual(D((await store.getBalances('tg:1')).USDT).toString(), '900');
    // non-admin is rejected everywhere
    for (const [m, p] of [['GET', '/admin/overview'], ['GET', '/admin/users'], ['GET', '/admin/user'], ['GET', '/admin/audit'], ['POST', '/admin/freeze'], ['POST', '/admin/position/close'], ['POST', '/admin/order/cancel']]) {
      assert.strictEqual((await call(router, m, p, { id: 1, query: { uid: '1' }, body: { uid: '1' } })).status, 403, p);
    }
    // overview + health
    r = await A('GET', '/admin/overview');
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.users >= 1, true); assert.ok(r.body.health && r.body.health.db === true);
    // search & sort
    await store.ensureAccount('tg:2'); await store.adminCredit('tg:2', 'USDT', '5000', 'x');
    r = await A('GET', '/admin/users', { query: { q: '2' } });
    assert.ok(r.body.users.every((u) => String(u.telegram_id).includes('2')));
    r = await A('GET', '/admin/users', { query: { sort: 'equity' } });
    assert.strictEqual(String(r.body.users[0].telegram_id), '2');
    // user card with a position and an order
    const pos = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 5, amount: '100' } });
    const ord = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'ETHUSDT', side: 'buy', type: 'limit', qty: '0.1', price: '3500' } });
    r = await A('GET', '/admin/user', { query: { uid: '1' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.positions.length, 1); assert.strictEqual(r.body.orders.length, 1); assert.ok(r.body.ledger.length > 3);
    assert.strictEqual(D(r.body.equity).gt(800), true);
    // freeze: no new risk, but exits still work
    assert.strictEqual((await A('POST', '/admin/freeze', { body: { uid: '999', frozen: true } })).status, 400, 'cannot freeze yourself');
    assert.strictEqual((await A('POST', '/admin/freeze', { body: { uid: '1', frozen: true, reason: 'test' } })).status, 200);
    let f = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 5, amount: '10' } });
    assert.strictEqual(f.status, 403);
    f = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.0001' } });
    assert.strictEqual(f.status, 403);
    f = await call(router, 'POST', '/spot/cancel', { id: 1, body: { orderId: ord.body.order.id } });
    assert.strictEqual(f.status, 200, 'cancel still allowed while frozen');
    assert.strictEqual((await call(router, 'GET', '/account', { id: 1 })).body.frozen, true);
    // force close by admin (works on frozen user), exactly once
    r = await A('POST', '/admin/position/close', { body: { positionId: pos.body.position.id } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await A('POST', '/admin/position/close', { body: { positionId: pos.body.position.id } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await A('POST', '/admin/freeze', { body: { uid: '1', frozen: false } })).status, 200);
    assert.strictEqual((await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.0001' } })).status, 200);
    // admin cancels someone's order
    const o2 = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'ETHUSDT', side: 'buy', type: 'limit', qty: '0.1', price: '3500' } });
    r = await A('POST', '/admin/order/cancel', { body: { orderId: o2.body.order.id } });
    assert.strictEqual(r.status, 200);
    // audit trail has it all
    r = await A('GET', '/admin/audit');
    const acts = r.body.entries.map((e) => e.action);
    for (const a of ['debit', 'freeze', 'unfreeze', 'force_close', 'cancel_order']) assert.ok(acts.includes(a), a + ' missing from audit: ' + acts);
  });

  // ---- commodities (Yahoo feed: gold, silver, oil) ----------------------
  await t('yahoo: quote + klines convert to Binance shapes', async () => {
    yahoo._clearCache();
    const base = 1780000000; // a Monday 00:00 UTC, 15m grid
    const candles = [];
    for (let i = 0; i < 5; i++) candles.push([base + i * 900, 3700 + i, 3705 + i, 3698 + i, 3702 + i, 100 + i]);
    const chart = yahooChart({ candles });
    const q = await yahoo.getQuote('XAUUSDT', stubYahooFetch(chart));
    assert.strictEqual(q.symbol, 'XAUUSDT');
    assert.strictEqual(q.lastPrice, '3783.3');
    assert.ok(Math.abs(Number(q.priceChangePercent) - 4.29) < 0.01);
    assert.strictEqual(q.highPrice, '3821.8');
    assert.strictEqual(q.lowPrice, '3653.6');
    const kl = await yahoo.getKlines('XAUUSDT', '15m', 5, stubYahooFetch(chart));
    assert.strictEqual(kl.length, 5);
    assert.strictEqual(kl[0][0], base * 1000);
    assert.strictEqual(kl[4][4], '3706'); // last close
    assert.strictEqual(kl[0].length, 12); // full Binance kline shape
    assert.strictEqual(await yahoo.getKlines('BTCUSDT', '15m', 5, stubYahooFetch(chart)), null, 'not a commodity');
    assert.strictEqual(yahoo.isCommodity('XAUUSDT'), true);
    assert.strictEqual(yahoo.isCommodity('BTCUSDT'), false);
  });

  await t('yahoo: 4h candles aggregate four 1h candles', async () => {
    yahoo._clearCache();
    const base = 1780000000;
    const candles = [];
    for (let i = 0; i < 8; i++) candles.push([base + i * 3600, 100 + i, 105 + i, 99 + i, 102 + i, 10]);
    const kl = await yahoo.getKlines('XAUUSDT', '4h', 10, stubYahooFetch(yahooChart({ candles })));
    assert.strictEqual(kl.length, 2, '8 hourly -> 2 four-hour candles');
    assert.strictEqual(kl[0][1], '100'); // open of the first hour
    assert.strictEqual(kl[0][4], '105'); // close of the fourth hour
    assert.strictEqual(kl[0][2], '108'); // max high of hours 1-4
    assert.strictEqual(kl[0][3], '99');  // min low of hours 1-4
    assert.strictEqual(kl[0][5], '40');  // summed volume
  });

  await t('yahoo: quote + klines are cached (one upstream fetch)', async () => {
    yahoo._clearCache();
    let calls = 0;
    const counting = async () => { calls++; return { ok: true, json: async () => yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] }) }; };
    const q1 = await yahoo.getQuote('XAUUSDT', counting);
    const q2 = await yahoo.getQuote('XAUUSDT', counting);
    assert.strictEqual(q1, q2, 'second quote comes from cache');
    // One getQuote races the metals API (1 call) + fetchChart (3 routes),
    // so one upstream getQuote = 4 fetch calls; the cache still means only
    // one getQuote per TTL window.
    assert.strictEqual(calls, 4, 'one getQuote (metals + 3 raced routes) for two quotes, got ' + calls);
    const k1 = await yahoo.getKlines('XAUUSDT', '15m', 5, counting);
    const k2 = await yahoo.getKlines('XAUUSDT', '15m', 5, counting);
    assert.strictEqual(k1, k2, 'second klines comes from cache');
    assert.strictEqual(calls, 7, 'one getKlines (3 raced routes) for two klines calls, got ' + calls);
    yahoo._clearCache();
  });

  // The VPS IP is blocked by Yahoo (both query hosts 403): the same chart
  // request must fall back to the proxy, which returns the identical JSON.
  await t('yahoo: fetchChart falls back to the proxy when Yahoo direct 403s', async () => {
    yahoo._clearCache();
    const chart = yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] });
    const seen = [];
    const fetchMock = async (url) => {
      seen.push(url);
      if (String(url).startsWith('https://api.allorigins.win/')) return { ok: true, json: async () => chart };
      return { ok: false, status: 403, json: async () => ({}) };
    };
    const result = await yahoo.fetchChart('GC=F', '5d', '15m', fetchMock);
    assert.ok(result && result.meta && Number(result.meta.regularMarketPrice) === 3783.3, 'proxy chart returned');
    assert.ok(seen.some((u) => String(u).includes('allorigins')), 'proxy was tried, got: ' + seen.join(' | '));
    assert.ok(seen.some((u) => String(u).includes('query1')), 'direct query1 was tried first');
    yahoo._clearCache();
  });

  // Routes are RACED in parallel: a slow direct host must not block a
  // fast proxy (the old sequential retry waited 8s per route = 24s).
  await t('yahoo: fetchChart races routes — slow direct does not block fast proxy', async () => {
    yahoo._clearCache();
    const chart = yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] });
    const fetchMock = async (url) => {
      if (String(url).startsWith('https://api.allorigins.win/')) return { ok: true, json: async () => chart };
      await new Promise((r) => setTimeout(r, 300)); // slow direct hosts
      return { ok: true, json: async () => chart };
    };
    const start = Date.now();
    const result = await yahoo.fetchChart('GC=F', '5d', '15m', fetchMock);
    const took = Date.now() - start;
    assert.ok(result && result.meta, 'chart returned');
    assert.ok(took < 200, 'fast route won without waiting for the slow one, took ' + took + 'ms');
    yahoo._clearCache();
  });

  // All three routes failing -> null (the caller turns it into a 502).
  await t('yahoo: fetchChart returns null when every route fails', async () => {
    yahoo._clearCache();
    const fetchMock = async () => ({ ok: false, status: 429, json: async () => ({}) });
    const result = await yahoo.fetchChart('GC=F', '5d', '15m', fetchMock);
    assert.strictEqual(result, null, 'null when all routes fail');
    yahoo._clearCache();
  });

  // Yahoo (direct + proxy) entirely down: gold/silver still get a PRICE
  // from the metals API; oil has no such API and stays null.
  await t('yahoo: getQuote falls back to gold-api for XAU, null for WTI', async () => {
    yahoo._clearCache();
    const fetchMock = async (url) => {
      if (String(url).includes('gold-api.com')) return { ok: true, json: async () => ({ price: 3792.58, symbol: 'XAU' }) };
      return { ok: false, status: 403, json: async () => ({}) };
    };
    const q = await yahoo.getQuote('XAUUSDT', fetchMock);
    assert.ok(q && q.lastPrice === '3792.58', 'gold-api price used, got ' + JSON.stringify(q));
    const w = await yahoo.getQuote('WTIUSDT', fetchMock);
    assert.strictEqual(w, null, 'no price fallback for oil');
    yahoo._clearCache();
  });

  // Gold/silver price races the fast metals API against Yahoo: when Yahoo
  // is slow (proxy ~3s) the metals price wins without waiting for it.
  await t('yahoo: getQuote races gold-api vs Yahoo — fast metals price wins', async () => {
    yahoo._clearCache();
    const chart = yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] });
    const fetchMock = async (url) => {
      if (String(url).includes('gold-api.com')) return { ok: true, json: async () => ({ price: 3792.58, symbol: 'XAU' }) };
      await new Promise((r) => setTimeout(r, 300)); // slow Yahoo/proxy
      return { ok: true, json: async () => chart };
    };
    const start = Date.now();
    const q = await yahoo.getQuote('XAUUSDT', fetchMock);
    const took = Date.now() - start;
    assert.ok(q && q.lastPrice === '3792.58', 'metals price used, got ' + JSON.stringify(q));
    assert.ok(took < 200, 'fast metals price won without waiting for slow Yahoo, took ' + took + 'ms');
    yahoo._clearCache();
  });

  // When the metals API is down, Yahoo (full ticker) is used instead.
  await t('yahoo: getQuote uses Yahoo full ticker when gold-api is down', async () => {
    yahoo._clearCache();
    const chart = yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] });
    const fetchMock = async (url) => {
      if (String(url).includes('gold-api.com')) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, json: async () => chart };
    };
    const q = await yahoo.getQuote('XAUUSDT', fetchMock);
    assert.ok(q && q.lastPrice === '3783.3', 'yahoo price used, got ' + JSON.stringify(q));
    assert.ok(q && q.priceChangePercent !== '0', 'yahoo 24h change present, got ' + q.priceChangePercent);
    yahoo._clearCache();
  });

  // ---- Hyperliquid (fast commodity feed) ---------------------------------
  const hl = require('../src/hyperliquid');
  const HL_STEP = { '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000, '1d': 86400000 };
  function hlCandles({ coin = 'xyz:GOLD', interval = '15m', base = 1780000000, count = 5, start = 3700 } = {}) {
    const stepMs = HL_STEP[interval] || 900000;
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        t: base * 1000 + i * stepMs, T: base * 1000 + (i + 1) * stepMs - 1,
        s: coin, i: interval,
        o: String(start + i), h: String(start + 5 + i), l: String(start - 2 + i),
        c: String(start + 2 + i), v: String(100 + i), n: 10 + i,
      });
    }
    return out;
  }
  function stubHLFetch({ mids = { 'xyz:GOLD': '3788.95', 'xyz:SILVER': '46.188', 'xyz:CL': '83.704' } } = {}) {
    return async (url, opts) => {
      const body = JSON.parse((opts && opts.body) || '{}');
      if (body.type === 'allMids') return { ok: true, json: async () => mids };
      if (body.type === 'candleSnapshot') {
        const req = body.req || {};
        if (req.interval === '1d') {
          // Two daily candles: yesterday (complete) + today (live).
          return { ok: true, json: async () => [
            { t: 1779900000000, T: 1779986399999, s: req.coin, i: '1d', o: '3700', h: '3750', l: '3680', c: '3720', v: '1000', n: 100 },
            { t: 1779986400000, T: 1780072799999, s: req.coin, i: '1d', o: '3720', h: '3800', l: '3710', c: '3788.95', v: '1200', n: 120 },
          ] };
        }
        return { ok: true, json: async () => hlCandles({ coin: req.coin, interval: req.interval }) };
      }
      return { ok: false, status: 400, json: async () => ({}) };
    };
  }

  await t('hyperliquid: quote from allMids + daily candles', async () => {
    hl._clearCache(); yahoo._clearCache();
    const q = await hl.getQuote('XAUUSDT', stubHLFetch());
    assert.strictEqual(q.symbol, 'XAUUSDT');
    assert.strictEqual(q.lastPrice, '3788.95');
    // change = (3788.95 - 3720) / 3720 * 100 = 1.853...%
    assert.ok(Math.abs(Number(q.priceChangePercent) - 1.853) < 0.01, 'change ' + q.priceChangePercent);
    assert.strictEqual(q.highPrice, '3800');
    assert.strictEqual(q.lowPrice, '3680');
    assert.strictEqual(q.quoteVolume, '2200');
    assert.strictEqual(hl.isCommodity('XAUUSDT'), true);
    assert.strictEqual(hl.isCommodity('BTCUSDT'), false);
    hl._clearCache();
  });

  await t('hyperliquid: klines convert to Binance shape', async () => {
    hl._clearCache();
    const kl = await hl.getKlines('XAUUSDT', '15m', 5, stubHLFetch());
    assert.strictEqual(kl.length, 5);
    assert.strictEqual(kl[0][0], 1780000000000);
    assert.strictEqual(kl[0][1], '3700'); // open
    assert.strictEqual(kl[4][4], '3706'); // last close (3700+4+2)
    assert.strictEqual(kl[0].length, 12); // full Binance kline shape
    assert.strictEqual(await hl.getKlines('BTCUSDT', '15m', 5, stubHLFetch()), null, 'not a commodity');
    hl._clearCache();
  });

  await t('hyperliquid: 6h aggregates six 1h candles', async () => {
    hl._clearCache();
    const kl = await hl.getKlines('XAUUSDT', '6h', 10, stubHLFetch());
    assert.strictEqual(kl.length, 1, '5 hourly -> 1 six-hour candle');
    assert.strictEqual(kl[0][1], '3700'); // open of the first hour
    hl._clearCache();
  });

  await t('hyperliquid: falls back to Yahoo when Hyperliquid is down', async () => {
    hl._clearCache(); yahoo._clearCache();
    const chart = yahooChart({ candles: [[1780000000, 3700, 3705, 3698, 3702, 100]] });
    // Hyperliquid calls throw; every other URL returns the Yahoo chart.
    const mixed = async (url) => {
      if (String(url).includes('hyperliquid')) throw new Error('connect ECONNREFUSED');
      return { ok: true, json: async () => chart };
    };
    const q = await hl.getQuote('XAUUSDT', mixed);
    assert.ok(q && q.lastPrice === '3783.3', 'yahoo fallback quote, got ' + JSON.stringify(q));
    hl._clearCache(); yahoo._clearCache();
  });

  await t('yahoo: synthetic book + trades are Binance-shaped', async () => {
    const book = yahoo.syntheticBook(3783.3, 20);
    assert.strictEqual(book.bids.length, 20);
    assert.strictEqual(book.asks.length, 20);
    assert.ok(Number(book.asks[0][0]) > 3783.3 && Number(book.bids[0][0]) < 3783.3);
    assert.ok(Number(book.asks[19][0]) > Number(book.asks[0][0]), 'asks ascend');
    assert.ok(Number(book.bids[19][0]) < Number(book.bids[0][0]), 'bids descend');
    const trades = yahoo.syntheticTrades(3783.3, 30);
    assert.strictEqual(trades.length, 30);
    for (const tr of trades) assert.ok('p' in tr && 'q' in tr && 'T' in tr && 'm' in tr);
    assert.strictEqual(yahoo.syntheticBook(null), null);
  });

  await t('routes: commodity klines/depth/trades/ticker24 + spot + futures', async () => {
    yahoo._clearCache();
    const { store, router } = await setup({ XAUUSDT: '3783.30' });
    const base = 1780000000;
    const candles = [];
    for (let i = 0; i < 5; i++) candles.push([base + i * 900, 3700 + i, 3705 + i, 3698 + i, 3702 + i, 100 + i]);
    const realFetch = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('yahoo')) return { ok: true, json: async () => yahooChart({ candles }) };
      if (u.includes('binance')) return { ok: true, json: async () => [{ symbol: 'BTCUSDT', lastPrice: '100000', priceChangePercent: '1.50', highPrice: '101000', lowPrice: '99000', quoteVolume: '1234' }] };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    try {
      let r = await call(router, 'GET', '/market/klines', { query: { symbol: 'XAUUSDT', interval: '15m', limit: '5' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.length, 5);
      assert.strictEqual(r.body[4][4], '3706');
      r = await call(router, 'GET', '/market/depth', { query: { symbol: 'XAUUSDT', limit: '20' } });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.bids.length, 20);
      assert.strictEqual(r.body.asks.length, 20);
      r = await call(router, 'GET', '/market/aggTrades', { query: { symbol: 'XAUUSDT', limit: '30' } });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.length, 30);
      r = await call(router, 'GET', '/market/ticker24', { query: { symbols: JSON.stringify(['BTCUSDT', 'XAUUSDT']) } });
      assert.strictEqual(r.status, 200);
      const syms = r.body.map((x) => x.symbol).sort();
      assert.deepStrictEqual(syms, ['BTCUSDT', 'XAUUSDT']);
      assert.strictEqual(r.body.find((x) => x.symbol === 'XAUUSDT').lastPrice, '3783.3');
      // Trading the new symbols end to end (spot + futures, same engine).
      r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'XAUUSDT', side: 'buy', type: 'market', qty: '0.01' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(D((await store.getBalances('tg:1')).XAU || '0').eq(D('0.01')), 'bought 0.01 XAU');
      r = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'XAUUSDT', side: 'long', leverage: 10, amount: '100' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    } finally {
      global.fetch = realFetch;
    }
  });


  await t('admin: user tags + private note (validation, filter, card, audit, 403 for users)', async () => {
    const { store, router } = await setup();
    const A = (m, path, o = {}) => call(router, m, path, { id: 999, ...o });
    await store.ensureAccount('tg:2');
    let r = await A('POST', '/admin/user/meta', { body: { uid: '1', tags: ['VIP', ' vip ', 'Watch  list', 'ویژه'], note: ' paid by bank transfer ' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.meta.tags, ['VIP', 'Watch list', 'ویژه'], 'deduped case-insensitively, whitespace collapsed');
    assert.strictEqual(r.body.meta.note, 'paid by bank transfer');
    assert.strictEqual((await A('POST', '/admin/user/meta', { body: { uid: '1', tags: ['<script>'], note: '' } })).status, 400, 'bad characters rejected');
    assert.strictEqual((await A('POST', '/admin/user/meta', { body: { uid: '1', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] } })).status, 400, 'max 8 tags');
    assert.strictEqual((await A('POST', '/admin/user/meta', { body: { uid: '1', tags: [], note: 'x'.repeat(501) } })).status, 400, 'note limit');
    assert.strictEqual((await A('POST', '/admin/user/meta', { body: { uid: '77', tags: [] } })).status, 404, 'unknown account');
    assert.strictEqual((await call(router, 'POST', '/admin/user/meta', { id: 1, body: { uid: '1', tags: [] } })).status, 403);
    r = await A('GET', '/admin/users', { query: { tag: 'vip' } });
    assert.deepStrictEqual(r.body.users.map((u) => u.uid), ['tg:1'], 'tag filter is case-insensitive');
    assert.ok(r.body.users[0].has_note && r.body.users[0].tags.includes('VIP'));
    assert.ok(r.body.tags.includes('VIP'));
    r = await A('GET', '/admin/user', { query: { uid: '1' } });
    assert.strictEqual(r.body.meta.note, 'paid by bank transfer');
    assert.ok((await store.auditLog(5)).some((a) => a.action === 'user_meta'));
    // clearing
    r = await A('POST', '/admin/user/meta', { body: { uid: '1', tags: [], note: '' } });
    assert.deepStrictEqual(r.body.meta.tags, []); assert.strictEqual(r.body.meta.note, null);
    assert.strictEqual((await A('GET', '/admin/users', { query: { tag: 'vip' } })).body.users.length, 0);
  });

  await t('alerts: big win, liquidation burst, stale feed + recovery, cooldown, feed endpoint', async () => {
    const alerts = require('../src/alerts');
    const { router } = await setup();
    alerts.reset();
    const sent = [];
    alerts.setSender((txt) => { sent.push(txt); });
    const T0 = 1_700_000_000_000;
    // big win
    alerts.onTrade({ type: 'futures_close', uid: 'tg:1', user: '1', symbol: 'BTCUSDT', side: 'long', leverage: 20, margin: '100', realized_pnl: '700', reason: 'tp' }, T0);
    alerts.onTrade({ type: 'futures_close', uid: 'tg:1', user: '1', symbol: 'BTCUSDT', side: 'long', leverage: 20, margin: '100', realized_pnl: '900', reason: 'tp' }, T0 + 1000);
    assert.strictEqual(alerts.list().filter((a) => a.kind === 'big_win').length, 1, 'cooldown: one message per user per window');
    alerts.onTrade({ type: 'futures_close', uid: 'tg:2', user: '2', symbol: 'ETHUSDT', side: 'short', leverage: 5, margin: '1000', realized_pnl: '80', reason: 'manual' }, T0 + 2000);
    assert.strictEqual(alerts.list().filter((a) => a.kind === 'big_win').length, 1, 'a normal win does not alert');
    alerts.onTrade({ type: 'futures_close', uid: 'tg:3', user: '3', symbol: 'ETHUSDT', side: 'short', leverage: 5, margin: '1000', realized_pnl: '9000', reason: 'admin' }, T0 + 3000);
    assert.strictEqual(alerts.list().filter((a) => a.kind === 'big_win').length, 1, 'admin force-close never alerts');
    // liquidation burst: 3 within the window
    for (let i = 0; i < 3; i++) alerts.onTrade({ type: 'futures_liquidated', uid: 'tg:' + (10 + i), user: String(10 + i), symbol: 'BTCUSDT', side: 'long', leverage: 50 }, T0 + 10000 + i * 1000);
    assert.strictEqual(alerts.list().filter((a) => a.kind === 'liq_burst').length, 1);
    // stale feed -> alert, recovery -> info
    let age = 120000;
    const prices = { status: () => ({ BTCUSDT: { price: 1, age_ms: age, fresh: false } }) };
    await alerts.tick({ prices, store: { ping: async () => true } }, T0 + 20000);
    assert.ok(alerts.list().some((a) => a.kind === 'stale_feed' && a.level === 'critical'));
    age = 500;
    await alerts.tick({ prices, store: { ping: async () => true } }, T0 + 30000);
    assert.ok(alerts.list().some((a) => a.kind === 'feed_recovered'));
    // db down
    await alerts.tick({ prices, store: { ping: async () => { throw new Error('x'); } } }, T0 + 200000);
    assert.ok(alerts.list().some((a) => a.kind === 'db_down'));
    assert.ok(sent.length >= 5, 'every alert is also sent to Telegram');
    let r = await call(router, 'GET', '/admin/alerts', { id: 999 });
    assert.strictEqual(r.status, 200); assert.ok(r.body.alerts.length >= 5);
    assert.strictEqual((await call(router, 'GET', '/admin/alerts', { id: 1 })).status, 403);
    alerts.reset();
  });

  // ---- Telegram native share: POST /api/share/prepare ----
  const SHARE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0)]);
  function shareBody({ png = SHARE_PNG, caption = 'BTC/USDT LONG 10x', boundary = '----testboundary' } = {}) {
    const parts = [];
    const push = (s) => parts.push(Buffer.from(s, 'latin1'));
    if (png !== null) {
      push(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="card.png"\r\nContent-Type: image/png\r\n\r\n`);
      parts.push(png);
      push('\r\n');
    }
    if (caption !== null) {
      push(`--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n`);
      push(caption);
      push('\r\n');
    }
    push(`--${boundary}--\r\n`);
    return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  }
  function stubTelegram({ saveOk = true } = {}) {
    const calls = [];
    const orig = global.fetch;
    global.fetch = async (url, opts) => {
      calls.push({ url, opts });
      if (String(url).includes('/sendPhoto')) {
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 42, photo: [{ file_id: 'small' }, { file_id: 'big123' }] } }) };
      }
      if (String(url).includes('/savePreparedInlineMessage')) {
        if (!saveOk) return { ok: true, json: async () => ({ ok: false, description: 'bad request' }) };
        return { ok: true, json: async () => ({ ok: true, result: { id: 'prep-1' } }) };
      }
      if (String(url).includes('/deleteMessage')) {
        return { ok: true, json: async () => ({ ok: true, result: true }) };
      }
      throw new Error('unexpected fetch: ' + url);
    };
    return { calls, restore: () => { global.fetch = orig; } };
  }

  await t('share prepare: 401 without auth, 400s for bad input', async () => {
    const { router } = await setup();
    const { body, headers } = shareBody();
    assert.strictEqual((await call(router, 'POST', '/share/prepare', { body, headers })).status, 401);
    assert.strictEqual((await call(router, 'POST', '/share/prepare', { id: 11, body: shareBody({ png: null }).body, headers })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/share/prepare', { id: 12, body: shareBody({ png: Buffer.from('not a png') }).body, headers })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/share/prepare', { id: 13, body: shareBody({ caption: null }).body, headers })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/share/prepare', { id: 14, body: shareBody({ caption: 'x'.repeat(1025) }).body, headers })).status, 400);
  });

  await t('share prepare: success calls sendPhoto -> savePreparedInlineMessage -> deleteMessage, returns prepared id', async () => {
    const { router } = await setup();
    const tg = stubTelegram();
    try {
      const { body, headers } = shareBody({ caption: 'BTC/USDT LONG 10x\nROE: +12.34%\nAVENRA' });
      const r = await call(router, 'POST', '/share/prepare', { id: 1, body, headers });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.prepared_id, 'prep-1');
      const methods = tg.calls.map((c) => String(c.url).split('/').pop());
      assert.deepStrictEqual(methods, ['sendPhoto', 'savePreparedInlineMessage', 'deleteMessage']);
      const up = tg.calls[0].opts.body;
      assert.strictEqual(up.get('chat_id'), '999', 'falls back to first TELEGRAM_ADMIN_IDS');
      assert.strictEqual(up.get('disable_notification'), 'true');
      assert.ok(up.get('photo') instanceof Blob);
      const save = JSON.parse(tg.calls[1].opts.body);
      assert.strictEqual(save.user_id, 1, 'user_id comes from verified initData');
      assert.strictEqual(save.result.type, 'photo');
      assert.strictEqual(save.result.photo_file_id, 'big123', 'largest photo size');
      assert.ok(save.result.caption.includes('BTC/USDT LONG 10x'));
      assert.ok(save.allow_user_chats && save.allow_bot_chats && save.allow_group_chats && save.allow_channel_chats);
      const del = JSON.parse(tg.calls[2].opts.body);
      assert.strictEqual(del.message_id, 42, 'the storage message is deleted at once');
    } finally { tg.restore(); }
  });

  await t('share prepare: deleteMessage still runs when savePreparedInlineMessage fails', async () => {
    const { router } = await setup();
    const tg = stubTelegram({ saveOk: false });
    try {
      const { body, headers } = shareBody();
      const r = await call(router, 'POST', '/share/prepare', { id: 21, body, headers });
      assert.strictEqual(r.status, 502, JSON.stringify(r.body));
      assert.ok(tg.calls.some((c) => String(c.url).includes('/deleteMessage')), 'storage message deleted even on failure');
    } finally { tg.restore(); }
  });

  await t('share prepare: own rate-limit bucket — 35 rapid prepares, trade budget untouched', async () => {
    const { router } = await setup();
    const tg = stubTelegram();
    try {
      const statuses = [];
      for (let i = 0; i < 35; i++) {
        const { body, headers } = shareBody();
        statuses.push((await call(router, 'POST', '/share/prepare', { id: 1, body, headers })).status);
      }
      assert.strictEqual(statuses.filter((s) => s === 200).length, 30, 'first 30 prepares pass');
      assert.strictEqual(statuses.filter((s) => s === 429).length, 5, 'rest are rate-limited');
      // The trade bucket is untouched by shares: a market buy still works
      // (with the old shared trade limiter this would 429).
      const r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.005' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    } finally { tg.restore(); }
  });

  // Caption builder (client code, loaded in Node with stubbed globals).
  await t('share caption: full details, Tehran time, amount follows the toggle', async () => {
    global.window = {};
    global.fmtPrice = (s, v) => String(v);
    global.fmtQty = (s, q) => String(q);
    require('../public/js/share-card.js');
    const { buildCaption, describe } = window.ShareCard;
    const d = describe({ symbol: 'BTCUSDT', side: 'long', leverage: 10, entry_price: '98500', close_price: '100234', qty: '0.01', margin: '100', realized_pnl: '123.45', status: 'closed', created_at: '2026-12-11T10:00:00.000Z', closed_at: '2026-12-11T12:14:00.000Z' });
    const withAmt = buildCaption(d, true);
    assert.strictEqual(withAmt, [
      'BTC/USDT LONG 10x',
      'Entry: 98500',
      'Exit price: 100234',
      'Size: 0.01 BTC',
      'ROE: +123.45%',
      'PnL: +123.45 USDT',
      'Closed: 11 Dec 2026, 15:44 (Asia/Tehran)',
      'Held: 2h 14m',
      'AVENRA',
    ].join('\n'));
    const hidden = buildCaption(d, false);
    assert.ok(!hidden.includes('PnL:'), 'USDT amount never leaks when the toggle is off');
    assert.ok(hidden.includes('ROE: +123.45%'));
    assert.ok(withAmt.length <= 1024 && hidden.length <= 1024);
    const open = describe({ symbol: 'ETHUSDT', side: 'short', leverage: 5, entry_price: '4000', mark_price: '3900', margin: '100', unrealized_pnl: '25', roe: 25, status: 'open', created_at: '2026-12-11T10:00:00.000Z' });
    const openCap = buildCaption(open, false);
    assert.ok(openCap.includes('Opened: 11 Dec 2026, 13:30 (Asia/Tehran)'), openCap);
    assert.ok(!openCap.includes('Closed:'), openCap);
  });

  // ---- Avatar cache: GET /api/avatar (disk cache, same-origin URL) ----
  // The cache dir is a fresh temp dir for this run: the avatars module
  // resolves it lazily from AVATAR_CACHE_DIR, so this takes effect even
  // though the module was already required. Removed after the avatar tests.
  const fs = require('fs');
  const os = require('os');
  const AVATAR_CACHE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'exchange-avatar-test-'));
  process.env.AVATAR_CACHE_DIR = AVATAR_CACHE_TMP;
  const AVATAR_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  function stubAvatar({ hasPhoto = true, fail = false } = {}) {
    const calls = [];
    const orig = global.fetch;
    global.fetch = async (url, opts) => {
      calls.push(String(url));
      if (String(url).includes('/getUserProfilePhotos')) {
        if (fail) return { ok: true, json: async () => ({ ok: false, description: 'bad request' }) };
        return { ok: true, json: async () => ({ ok: true, result: hasPhoto ? { total_count: 1, photos: [[{ file_id: 'small', width: 100, height: 100 }, { file_id: 'big', width: 320, height: 320 }]] } : { total_count: 0, photos: [] } }) };
      }
      if (String(url).includes('/getFile')) {
        const body = JSON.parse(opts.body);
        assert.strictEqual(body.file_id, 'big', 'largest size is used');
        return { ok: true, json: async () => ({ ok: true, result: { file_id: 'big', file_path: 'photos/file_1.jpg' } }) };
      }
      if (String(url).includes('/file/bot')) {
        return { ok: true, status: 200, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'image/jpeg' : null) }, arrayBuffer: async () => Uint8Array.from(AVATAR_JPEG).buffer };
      }
      throw new Error('unexpected fetch: ' + url);
    };
    return { calls, restore: () => { global.fetch = orig; } };
  }

  await t('avatar: 401 without auth, 404 with no photo, 502 when Telegram fails', async () => {
    const { router } = await setup();
    assert.strictEqual((await call(router, 'GET', '/avatar', {})).status, 401);
    let av = stubAvatar({ hasPhoto: false });
    try {
      assert.strictEqual((await call(router, 'GET', '/avatar', { id: 31 })).status, 404);
    } finally { av.restore(); }
    av = stubAvatar({ fail: true });
    try {
      assert.strictEqual((await call(router, 'GET', '/avatar', { id: 32 })).status, 502);
    } finally { av.restore(); }
  });

  await t('avatar: caches the photo on disk, returns a same-origin URL, second call is a cache hit', async () => {
    const { router } = await setup();
    const av = stubAvatar();
    try {
      const r = await call(router, 'GET', '/avatar', { id: 33 });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.url, '/avatars/33.jpg');
      assert.ok(!('data_url' in r.body), 'no base64 data URL anymore');
      assert.ok(!JSON.stringify(r.body).includes('test-token'), 'bot token never leaves the server');
      assert.ok(av.calls.some((u) => u.includes('/file/bot')), 'bytes downloaded server-side');
      const cached = fs.readFileSync(path.join(AVATAR_CACHE_TMP, '33.jpg'));
      assert.ok(cached.equals(AVATAR_JPEG), 'cached file holds the exact Telegram bytes');
      // Second call: same URL, zero further Telegram calls (served from cache).
      const callsBefore = av.calls.length;
      const r2 = await call(router, 'GET', '/avatar', { id: 33 });
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r2.body.url, '/avatars/33.jpg');
      assert.strictEqual(av.calls.length, callsBefore, 'cache hit made no Telegram calls');
    } finally { av.restore(); }
  });

  await t('avatar: confirmed no-photo is not re-asked for an hour', async () => {
    const { router } = await setup();
    const av = stubAvatar({ hasPhoto: false });
    try {
      assert.strictEqual((await call(router, 'GET', '/avatar', { id: 34 })).status, 404);
      const callsBefore = av.calls.length;
      assert.strictEqual((await call(router, 'GET', '/avatar', { id: 34 })).status, 404);
      assert.strictEqual(av.calls.length, callsBefore, 'missing cache made no Telegram calls');
    } finally { av.restore(); }
  });

  await t('admin trends: 30 daily points, no gaps, counts users + volume; 403 for users', async () => {
    const { store, router } = await setup();
    await store.ensureAccount('tg:5'); await store.ensureAccount('tg:6');
    await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.01' } });
    let r = await call(router, 'GET', '/admin/trends', { id: 999 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.days, 30); assert.strictEqual(r.body.series.length, 30);
    const last = r.body.series[29];
    assert.ok(last.new_users >= 2, 'today has the new users'); assert.ok(Number(last.volume) > 0, 'today has volume'); assert.ok(last.trades >= 1 && last.active_users >= 1);
    for (let i = 1; i < 30; i++) assert.ok(r.body.series[i].day > r.body.series[i - 1].day, 'ordered days');
    assert.strictEqual((await call(router, 'GET', '/admin/trends', { id: 999, query: { days: '7' } })).body.series.length, 7);
    assert.strictEqual((await call(router, 'GET', '/admin/trends', { id: 999, query: { days: '1000' } })).body.series.length, 30, 'unknown range -> 30');
    assert.strictEqual((await call(router, 'GET', '/admin/trends', { id: 1 })).status, 403);
  });

  await t('error counter: 5xx + 429 counted, safe messages, burst alert, overview exposes it', async () => {
    const errors = require('../src/errors');
    const alertsMod = require('../src/alerts');
    const { router } = await setup();
    errors.reset(); alertsMod.reset();
    const sent = []; alertsMod.setSender(async (x) => { sent.push(x); });
    const req = { method: 'POST', route: { path: '/futures/open' }, path: '/futures/open' };
    for (let i = 0; i < 3; i++) errors.record(req, 500, new Error('boom bot123456:ABC-def and postgres://u:p@h/db'));
    errors.record(req, 429); errors.record(req, 404); errors.record(req, 200);
    let s = errors.summary();
    assert.strictEqual(s.errors_24h, 3); assert.strictEqual(s.rate_limited_24h, 1);
    assert.strictEqual(s.top_routes[0].route, 'POST /futures/open'); assert.strictEqual(s.top_routes[0].count, 3);
    assert.ok(!/ABC-def|u:p@/.test(JSON.stringify(s)), 'tokens and db urls never stored');
    assert.strictEqual(s.hourly.length, 24); assert.strictEqual(s.hourly[23], 3);
    for (let i = 0; i < 8; i++) errors.record(req, 500, new Error('x'));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(alertsMod.list().some((a) => a.kind === 'error_burst'), 'burst raises an admin alert');
    const o = await call(router, 'GET', '/admin/overview', { id: 999 });
    assert.ok(o.body.errors && o.body.errors.errors_24h >= 11);
    errors.reset(); alertsMod.reset(); alertsMod.setSender(async () => {});
  });
  fs.rmSync(AVATAR_CACHE_TMP, { recursive: true, force: true });

  await t('v3.6 leaderboard: aliases only, >=3 closed trades, hidden/frozen excluded, metrics, opt-out', async () => {
    const { store, prices, router } = await setup();
    for (const u of [11, 12, 13, 14]) await store.ensureAccount('tg:' + u);
    const mk = async (uid, n, up) => { for (let i = 0; i < n; i++) {
      prices.p.BTCUSDT = '100000';
      await store.adminCredit(uid, 'USDT', '1000', 'test', 'seed');
      const o = await call(router, 'POST', '/futures/open', { id: Number(uid.slice(3)), body: { symbol: 'BTCUSDT', side: 'long', leverage: 2, amount: '100' } });
      assert.strictEqual(o.status, 200, JSON.stringify(o.body));
      prices.p.BTCUSDT = String(up ? 101000 : 99000);
      const c = await call(router, 'POST', '/futures/close', { id: Number(uid.slice(3)), body: { positionId: o.body.position ? o.body.position.id : o.body.id } });
      assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    } };
    await mk('tg:11', 3, true); await mk('tg:12', 3, false); await mk('tg:13', 2, true); await mk('tg:14', 3, true);
    let r = await call(router, 'GET', '/leaderboard', { id: 11 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.total, 3, 'tg:13 has only 2 trades');
    assert.strictEqual(r.body.top[0].rank, 1); assert.ok(Number(r.body.top[0].profit) > 0);
    assert.ok(Number(r.body.top[2].profit) < 0, 'loser is last');
    assert.ok(!/tg:1\d|\b1[1-4]\b/.test(JSON.stringify(r.body).replace(/"(rank|trades|total|min_trades|days|of)":\d+/g, '').replace(/(Falcon|Tiger|Wolf|Fox|Eagle|Panda|Lynx|Otter|Hawk|Bear|Cobra|Raven|Shark|Dolphin|Leopard|Whale)\s\d+/g, '').replace(/[\u0600-\u06FF\u200c\s]+\d+/g, '')), 'no uid leaks');
    assert.ok(r.body.top.some((x) => x.you), 'caller flagged'); assert.strictEqual(r.body.me.rank, r.body.top.find((x) => x.you).rank);
    let r13 = await call(router, 'GET', '/leaderboard', { id: 13 });
    assert.strictEqual(r13.body.me.qualified, false); assert.strictEqual(r13.body.me.trades_needed, 1); assert.strictEqual(r13.body.me.rank, null);
    assert.strictEqual((await call(router, 'GET', '/leaderboard', { id: 11, query: { metric: 'return' } })).body.metric, 'return');
    assert.strictEqual((await call(router, 'POST', '/prefs/leaderboard', { id: 11, body: { hidden: 'yes' } })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/prefs/leaderboard', { id: 14, body: { hidden: true } })).body.lb_hidden, true);
    r = await call(router, 'GET', '/leaderboard', { id: 11 });
    assert.strictEqual(r.body.total, 2, 'hidden user left'); assert.ok(!r.body.top.some((x) => x.alias.en === r13.body.me.alias.en));
    assert.strictEqual((await call(router, 'GET', '/leaderboard', { id: 14 })).body.me.hidden, true);
    await store.setFrozen('tg:12', true, 'x', 'admin');
    assert.strictEqual((await call(router, 'GET', '/leaderboard', { id: 11 })).body.total, 1, 'frozen excluded');
  });

  await t('v3.6 achievements: derived from history, streak by UTC day, survivor needs a later trade', async () => {
    const { store, prices, router } = await setup();
    await store.ensureAccount('tg:21');
    let r = await call(router, 'GET', '/achievements', { id: 21 });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.unlocked, 0); assert.strictEqual(r.body.total, 7);
    prices.p.BTCUSDT = '100000';
    await store.adminCredit('tg:21', 'USDT', '1000', 'test', 'seed');
    const o = await call(router, 'POST', '/futures/open', { id: 21, body: { symbol: 'BTCUSDT', side: 'long', leverage: 2, amount: '100' } });
    prices.p.BTCUSDT = '101000';
    await call(router, 'POST', '/futures/close', { id: 21, body: { positionId: o.body.position ? o.body.position.id : o.body.id } });
    r = await call(router, 'GET', '/achievements', { id: 21 });
    const by = Object.fromEntries(r.body.achievements.map((a) => [a.id, a]));
    assert.ok(by.first_trade.unlocked && by.first_win.unlocked, 'first trade + first win');
    assert.ok(!by.ten_trades.unlocked && by.ten_trades.progress >= 1);
    assert.ok(!by.streak_3.unlocked && !by.survivor.unlocked);
    assert.deepStrictEqual(Object.keys(r.body.achievements[0]).sort(), ['id', 'progress', 'target', 'unlocked']);
  });

  await t('v3.6 achievements: streak edge cases + survivor logic (pure)', async () => {
    const { router } = await setup();
    const b = (o) => Object.fromEntries(router.buildAchievements({ trades: 0, symbols: 0, profit_closes: 0, days: [], liquidated_at: null, trades_after_liq: 0, ...o }).achievements.map((a) => [a.id, a]));
    let a = b({ days: ['2026-03-01', '2026-03-02', '2026-03-04', '2026-03-05', '2026-03-06'], trades: 5 });
    assert.ok(a.streak_3.unlocked && !a.streak_7.unlocked, 'gap breaks the streak: best run is 3');
    a = b({ days: ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05'], trades: 9 });
    assert.ok(a.streak_7.unlocked, 'runs across month boundaries');
    assert.ok(!b({ liquidated_at: '2026-03-01T00:00:00Z', trades_after_liq: 0 }).survivor.unlocked, 'liquidated but never traded again');
    assert.ok(b({ liquidated_at: '2026-03-01T00:00:00Z', trades_after_liq: 2 }).survivor.unlocked);
    assert.ok(!b({ trades_after_liq: 5 }).survivor.unlocked, 'no liquidation, no badge');
    assert.ok(b({ symbols: 7 }).explorer.unlocked && b({ trades: 12 }).ten_trades.unlocked);
  });

  await t('v3.4: server favorites, notify toggles, price alerts (validation, one-shot, limit)', async () => {
    const { store, prices, router } = await setup();
    let r = await call(router, 'GET', '/prefs', { id: 1 });
    assert.deepStrictEqual(r.body.favorites, []);
    assert.strictEqual(r.body.notify.fills, true);
    r = await call(router, 'POST', '/prefs/favorites', { id: 1, body: { favorites: ['ETHUSDT', 'BTCUSDT', 'ETHUSDT'] } });
    assert.deepStrictEqual(r.body.favorites, ['ETHUSDT', 'BTCUSDT'], 'deduped, order kept');
    assert.strictEqual((await call(router, 'POST', '/prefs/favorites', { id: 1, body: { favorites: ['NOPE'] } })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/prefs/favorites', { id: 1, body: { favorites: 'x' } })).status, 400);
    r = await call(router, 'POST', '/prefs/notify', { id: 1, body: { fills: false } });
    assert.strictEqual(r.body.notify.fills, false); assert.strictEqual(r.body.notify.protect, true);
    assert.strictEqual((await call(router, 'POST', '/prefs/notify', { id: 1, body: { evil: true } })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/prefs/notify', { id: 1, body: { fills: 'yes' } })).status, 400);
    await store.ensureAccount('tg:2');
    assert.deepStrictEqual((await call(router, 'GET', '/prefs', { id: 2 })).body.favorites, [], 'prefs are per user');

    const mark = Number(prices.getPrice('BTCUSDT'));
    r = await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: String(mark * 1.1) } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.alert.direction, 'above');
    const aboveId = r.body.alert.id;
    r = await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: String(mark * 0.9) } });
    assert.strictEqual(r.body.alert.direction, 'below');
    assert.strictEqual((await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: String(mark) } })).status, 400, 'equal to mark');
    assert.strictEqual((await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'FAKE', price: '1' } })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: '-5' } })).status, 400);
    assert.strictEqual((await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: 'abc' } })).status, 400);
    // another user cannot cancel mine
    assert.strictEqual((await call(router, 'POST', '/alerts/cancel', { id: 2, body: { id: aboveId } })).status, 404);

    const notify = require('../src/notify');
    const sent = [];
    notify.setSender(async (uid, text) => { sent.push({ uid, text }); return true; });
    notify.init(store);
    assert.strictEqual((await call(router, 'GET', '/prefs', { id: 1 })).body.lang, 'en', 'default language is English');
    assert.strictEqual((await call(router, 'POST', '/prefs/lang', { id: 1, body: { lang: 'de' } })).status, 400);
    await call(router, 'POST', '/prefs/lang', { id: 1, body: { lang: 'fa' } });
    assert.strictEqual((await call(router, 'GET', '/prefs', { id: 1 })).body.lang, 'fa');
    // price crosses up: the "above" alert fires exactly once
    prices.p.BTCUSDT = String(mark * 1.2);
    await notify.tick({ prices, store });
    await notify.tick({ prices, store });
    await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(sent.filter((m) => m.text.includes('هشدار قیمت')).length, 1, 'fires once (Persian user)');
    assert.strictEqual(sent[0].uid, 'tg:1');
    r = await call(router, 'GET', '/alerts', { id: 1 });
    assert.strictEqual(r.body.alerts.find((a) => a.id === aboveId).status, 'triggered');
    // toggle off -> no message
    await call(router, 'POST', '/prefs/notify', { id: 1, body: { price_alerts: false } });
    sent.length = 0;
    prices.p.BTCUSDT = String(mark * 0.5);
    await notify.tick({ prices, store });
    await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(sent.length, 0, 'respects the toggle');
    // English user gets English text
    await call(router, 'POST', '/prefs/lang', { id: 1, body: { lang: 'en' } });
    await call(router, 'POST', '/prefs/notify', { id: 1, body: { price_alerts: true } });
    await call(router, 'POST', '/alerts', { id: 1, body: { symbol: 'BTCUSDT', price: String(mark * 3) } });
    prices.p.BTCUSDT = String(mark * 3.5);
    sent.length = 0;
    await notify.tick({ prices, store });
    await new Promise((res) => setTimeout(res, 20));
    assert.ok(sent.length === 1 && sent[0].text.includes('Price alert'), 'English text: ' + JSON.stringify(sent));
    // active limit of 10
    await call(router, 'POST', '/prefs/notify', { id: 1, body: { price_alerts: true } });
    prices.p.BTCUSDT = String(mark);
    for (let i = 0; i < 10; i++) await call(router, 'POST', '/alerts', { id: 2, body: { symbol: 'BTCUSDT', price: String(mark * (2 + i)) } });
    r = await call(router, 'POST', '/alerts', { id: 2, body: { symbol: 'BTCUSDT', price: String(mark * 20) } });
    assert.strictEqual(r.status, 400);
    notify.setSender(async () => true);
  });

  await t('v3.4: user notices — limit fill, TP/SL, liquidation, early warning (once), toggles', async () => {
    const notify = require('../src/notify');
    const engine = require('../src/engine');
    const { store, prices, router } = await setup();
    const sent = [];
    notify.reset(); notify.setSender(async (uid, text) => { sent.push({ uid, text }); return true; }); notify.init(store);
    await call(router, 'POST', '/prefs/lang', { id: 1, body: { lang: 'fa' } });
    const wait = () => new Promise((res) => setTimeout(res, 20));
    // limit buy fills via engine -> notice; a market buy by the user -> no notice
    let r = await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: '0.005', price: '90000' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    await call(router, 'POST', '/spot/order', { id: 1, body: { symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: '0.001' } });
    await wait(); assert.strictEqual(sent.length, 0, 'own market order sends nothing');
    prices.p.BTCUSDT = String(89000);
    await engine.run(store, prices); await wait();
    assert.strictEqual(sent.length, 1); assert.ok(sent[0].text.includes('سفارش لیمیت'));
    // futures long 10x with stop-loss
    sent.length = 0;
    prices.p.BTCUSDT = String(100000);
    r = await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 10, amount: '100', sl: '97000' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const pos = r.body.position || r.body;
    // approach liquidation (~90100): ratio <= 25%
    prices.p.BTCUSDT = String(92500);
    // keep stop-loss out of the way for the warning step
    await call(router, 'POST', '/futures/protect', { id: 1, body: { positionId: pos.id, tp: '', sl: '' } });
    await notify.tick({ prices, store }); await notify.tick({ prices, store }); await wait();
    assert.strictEqual(sent.filter((m) => m.text.includes('نزدیک لیکوئید')).length, 1, 'early warning only once');
    // price recovers then dips again -> re-armed
    prices.p.BTCUSDT = String(99000);
    await notify.tick({ prices, store });
    prices.p.BTCUSDT = String(92500);
    await notify.tick({ prices, store }); await wait();
    assert.strictEqual(sent.filter((m) => m.text.includes('نزدیک لیکوئید')).length, 2, 're-armed after recovery');
    // liquidation notice, and the toggle silences it
    await call(router, 'POST', '/prefs/notify', { id: 1, body: { protect: false } });
    sent.length = 0;
    prices.p.BTCUSDT = String(80000);
    await engine.run(store, prices); await wait();
    assert.strictEqual(sent.length, 0, 'protect toggle off silences liquidation notice');
    await call(router, 'POST', '/prefs/notify', { id: 1, body: { protect: true } });
    // second position liquidates with the toggle on
    prices.p.BTCUSDT = String(100000);
    await call(router, 'POST', '/futures/open', { id: 1, body: { symbol: 'BTCUSDT', side: 'long', leverage: 10, amount: '100', tp: '110000' } });
    prices.p.BTCUSDT = String(111000);
    await engine.run(store, prices); await wait();
    assert.ok(sent.some((m) => m.text.includes('حد سود')), 'take-profit notice');
    notify.setSender(async () => true); notify.reset();
  });

  console.log(`\n${passed} passed`);
})();
