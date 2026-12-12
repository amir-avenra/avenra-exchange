// REST API routes. All amounts in requests/responses are decimal strings.
// Identity: Telegram initData ONLY. The client sends its initData in the
// X-Telegram-Init-Data header (verified against TELEGRAM_BOT_TOKEN); the
// account uid is "tg:<numeric telegram id>". There is no legacy UID:
// every user (and the admin) is identified by their numeric Telegram id.
// Admin rights exist ONLY via a verified Telegram identity whose id is
// in TELEGRAM_ADMIN_IDS.
const express = require('express');
const { D, SPOT_FEE_RATE, FUTURES_TAKER_FEE_RATE, liquidationPrice, unrealizedPnl, roe } = require('./money');
const { SYMBOLS, HOSTS } = require('./prices');
const hyperliquid = require('./hyperliquid');
const engine = require('./engine');
const { verifyInitData, isAdminId } = require('./telegram');
const { prepareSharePhoto } = require('./bot');
const { ensureAvatar } = require('./avatars');
const tradeEvents = require('./events');
const alerts = require('./alerts');
const errorStats = require('./errors');
const MAX_ACTIVE_ALERTS = 10;
const MAX_FAVORITES = 40;
const NOTIFY_KEYS = ['fills', 'protect', 'liq_warn', 'price_alerts'];
const { createLimiter } = require('./ratelimit');
const crypto = require('crypto');

const ASSETS = ['USDT', 'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'GRAM', 'NOT', 'DOGE', 'TRX', 'ADA', 'LINK', 'AVAX', 'XLM', 'SUI', 'LTC', 'DOT', 'XAU', 'XAG', 'WTI'];

// Sanity limits for user input.
const MAX_AMOUNT = D('1e12');             // no single order/amount may exceed this
const QTY_DP = 8;                         // quantities are stored with 8 decimals
const MIN_BUY_NOTIONAL = D(1);            // 1 USDT minimum for buys / opens
const MAX_OPEN_POSITIONS = 50;            // per user
const MAX_OPEN_ORDERS = 100;              // per user
const ADMIN_CREDIT_MAX = { USDT: D('1000000'), BTC: D('100'), ETH: D('1000'), BNB: D('5000'), SOL: D('50000'), XRP: D('1000000'), GRAM: D('100000'), NOT: D('100000000'), DOGE: D('1000000'), TRX: D('1000000'), ADA: D('1000000'), LINK: D('100000'), AVAX: D('100000'), XLM: D('10000000'), SUI: D('1000000'), LTC: D('100000'), DOT: D('100000'), XAU: D('1000'), XAG: D('100000'), WTI: D('100000') };
const KLINE_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'];

function createRouter(store, prices) {
  const router = express.Router();
  const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // Resolve who is calling. Telegram initData is REQUIRED: every user
  // (and the admin) is identified by their numeric Telegram id, as the
  // account uid "tg:<id>". There is no legacy UID anymore.
  // Returns { uid, tgId, tgUser, isAdmin } or { error: { status, message } }.
  // Verified initData is cached for a short time: the HMAC is cheap, but the
  // app polls many endpoints per second per user.
  const authCache = new Map(); // initData -> { v, exp }
  function verifyCached(initData) {
    const hit = authCache.get(initData);
    const now = Date.now();
    if (hit && hit.exp > now) return hit.v;
    const v = verifyInitData(initData, process.env.TELEGRAM_BOT_TOKEN);
    if (v.ok) {
      if (authCache.size > 5000) authCache.clear();
      authCache.set(initData, { v, exp: now + 5 * 60 * 1000 });
    }
    return v;
  }

  // Money-moving calls: 30 per 10 s per user. Reads: 240 per minute per user.
  // Share prepares have their OWN bucket (30 per minute per user): a share
  // uploads a photo to Telegram, so it must not eat the trade budget — and
  // a flurry of trade calls must never block sharing. A human tapping
  // Share repeatedly cannot reach 30 in a minute (the client also ignores
  // taps while a share is in flight).
  const tradeLimit = createLimiter({ windowMs: 10000, max: 30 });
  const readLimit = createLimiter({ windowMs: 60000, max: 240 });
  const shareLimit = createLimiter({ windowMs: 60000, max: 30 });
  const marketLimit = createLimiter({ windowMs: 60000, max: 240 });
  const adminLimit = createLimiter({ windowMs: 60000, max: 60 });
  function limited(limiter, key, res) {
    const r = limiter(key);
    if (r.ok) return false;
    res.set('Retry-After', String(r.retryAfter));
    res.status(429).json({ error: 'Too many requests, slow down' });
    return true;
  }

  function resolveIdentity(req) {
    const initData = req.get('X-Telegram-Init-Data');
    if (!initData) {
      return { error: { status: 401, message: 'Telegram auth required' } };
    }
    const v = verifyCached(initData);
    if (!v.ok) return { error: { status: 401, message: 'Invalid Telegram auth' } };
    const tgId = String(v.user.id);
    const uid = 'tg:' + tgId;
    tradeEvents.setProfile(uid, v.user);
    return { uid, tgId, tgUser: v.user, isAdmin: isAdminId(tgId) };
  }

  // Normalize an admin-supplied account id: a bare numeric id is a
  // Telegram numeric id -> "tg:<id>" ("tg:<id>" passes through as-is).
  function normalizeTargetUid(raw) {
    const v = String(raw || '').trim();
    if (/^\d+$/.test(v)) return 'tg:' + v;
    return v;
  }

  // Numeric Telegram id for a uid, or null for legacy accounts.
  function tgIdOf(uid) {
    return uid.startsWith('tg:') ? Number(uid.slice(3)) : null;
  }

  // Percentage of a balance an amount represents (for admin trade alerts).
  // Returns a plain number, or null when the balance is zero/unknown.
  function pctOf(part, whole) {
    const w = D(whole || '0');
    if (w.lte(0)) return null;
    return Number(D(part).div(w).mul(100).toString());
  }

  // kind: 'trade' (money-moving, strict limit), 'share' (own bucket) or 'read'.
  function requireIdentity(req, res, kind = 'read') {
    const id = resolveIdentity(req);
    if (id.error) {
      res.status(id.error.status).json({ error: id.error.message });
      return null;
    }
    if (limited(kind === 'trade' ? tradeLimit : kind === 'share' ? shareLimit : readLimit, id.uid, res)) return null;
    return id;
  }

  // Frozen accounts (set by an admin) may not open positions or place orders.
  // Closing positions and cancelling orders stay allowed on purpose: a freeze
  // must never trap a user inside a risky trade. Cached for a few seconds.
  const frozenCache = new Map(); // uid -> { v, exp }
  async function isFrozen(uid) {
    const hit = frozenCache.get(uid);
    if (hit && hit.exp > Date.now()) return hit.v;
    const acc = await store.getAccount(uid);
    const v = !!(acc && acc.frozen);
    if (frozenCache.size > 5000) frozenCache.clear();
    frozenCache.set(uid, { v, exp: Date.now() + 5000 });
    return v;
  }
  async function rejectIfFrozen(id, res) {
    if (!(await isFrozen(id.uid))) return false;
    res.status(403).json({ error: 'Your account is frozen. Closing positions and cancelling orders still work — contact support to trade again.' });
    return true;
  }

  // Admin-only: Telegram auth is mandatory (no legacy-UID admin), and the
  // Telegram id must be listed in TELEGRAM_ADMIN_IDS.
  function requireAdmin(req, res) {
    const initData = req.get('X-Telegram-Init-Data');
    if (!initData) {
      res.status(401).json({ error: 'Telegram auth required for admin' });
      return null;
    }
    const v = verifyCached(initData);
    if (!v.ok) {
      res.status(401).json({ error: 'Invalid Telegram auth' });
      return null;
    }
    const tgId = String(v.user.id);
    if (limited(adminLimit, 'a:' + tgId, res)) return null;
    if (!isAdminId(tgId)) {
      res.status(403).json({ error: 'admin only' });
      return null;
    }
    tradeEvents.setProfile('tg:' + tgId, v.user);
    return { uid: 'tg:' + tgId, tgId, tgUser: v.user, isAdmin: true };
  }

  function parseAmount(value, field = 'amount') {
    let d;
    try {
      d = D(value);
    } catch {
      return null;
    }
    if (!d.isFinite() || d.lte(0) || d.gt(MAX_AMOUNT) || d.decimalPlaces() > 18) return null;
    return d;
  }

  // Quantities are floored to 8 decimals so stored values never overflow
  // NUMERIC(36,18) and totals always match what was charged.
  const roundQty = (d) => d.toDecimalPlaces(QTY_DP, 1 /* ROUND_DOWN */);

  // Store errors that are the user's fault -> 400; anything else -> 500.
  function fail(res, err) {
    if (err && err.code === 'INSUFFICIENT') {
      return res.status(400).json({ error: err.asset === 'USDT' ? 'Insufficient USDT balance' : `Insufficient ${err.asset} balance` });
    }
    throw err;
  }

  // Validate optional take-profit / stop-loss prices against the side, the
  // reference price and the liquidation price. Returns { tp, sl } (strings or
  // null) or { error }. `undefined` input = not provided, '' / null = clear.
  function parseProtection(side, ref, liq, rawTp, rawSl) {
    const out = { tp: null, sl: null };
    const long = side === 'long';
    const one = (raw, name) => {
      if (raw == null || String(raw).trim() === '') return null;
      const d = parseAmount(raw);
      if (!d) throw new Error(`${name} must be a positive price`);
      return d;
    };
    try {
      const tp = one(rawTp, 'Take-profit');
      const sl = one(rawSl, 'Stop-loss');
      const r = D(ref);
      if (tp && (long ? tp.lte(r) : tp.gte(r))) throw new Error(`Take-profit must be ${long ? 'above' : 'below'} the current price`);
      if (sl && (long ? sl.gte(r) : sl.lte(r))) throw new Error(`Stop-loss must be ${long ? 'below' : 'above'} the current price`);
      if (sl && (long ? sl.lte(liq) : sl.gte(liq))) throw new Error('Stop-loss is beyond the liquidation price');
      out.tp = tp ? tp.toString() : null;
      out.sl = sl ? sl.toString() : null;
    } catch (e) { return { error: e.message }; }
    return out;
  }

  // Funds reserved by a user's open limit orders, by asset. They left the
  // spendable balance when the order was placed but still belong to the user,
  // so every "total value" must count them (otherwise placing a limit order
  // would make the total drop and cancelling it make it jump back).
  async function lockedByAsset(uid) {
    const out = {};
    for (const o of await store.getOpenSpotOrders(uid)) {
      if (!o.locked_asset || !o.locked_amount) continue;
      out[o.locked_asset] = D(out[o.locked_asset] || 0).plus(o.locked_amount).toString();
    }
    return out;
  }

  function sumAssets(a, b) {
    const out = { ...a };
    for (const [k, v] of Object.entries(b || {})) out[k] = D(out[k] || 0).plus(v).toString();
    return out;
  }

  async function markOf(symbol) {
    let mark = prices.getPrice(symbol);
    if (!mark) mark = await prices.fetchOnce(symbol);
    return mark;
  }

  function validSymbol(symbol) {
    return SYMBOLS.includes(symbol);
  }

  // ---- market data -------------------------------------------------------
  router.get('/prices', (req, res) => {
    res.json({ prices: prices.getAll() });
  });

  // Binance proxy with a tiny TTL cache + in-flight coalescing: 100 users
  // polling the same order book cost ONE upstream request per second, and a
  // slow upstream can no longer pile up requests.
  const cache = new Map(); // key -> { ts, data } | { pending: Promise }
  async function fetchBinance(pathWithQuery, ttlMs = 1000) {
    const hit = cache.get(pathWithQuery);
    const now = Date.now();
    if (hit && hit.data !== undefined && now - hit.ts < ttlMs) return hit.data;
    if (hit && hit.pending) return hit.pending;
    const pending = (async () => {
      const attempts = HOSTS.map(async (host) => {
        const r = await fetch(`${host}${pathWithQuery}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
        return r.json();
      });
      return Promise.any(attempts);
    })();
    cache.set(pathWithQuery, { ...(hit || {}), pending });
    try {
      const data = await pending;
      cache.set(pathWithQuery, { ts: Date.now(), data });
      if (cache.size > 200) for (const k of cache.keys()) { cache.delete(k); if (cache.size < 100) break; }
      return data;
    } catch (err) {
      if (hit && hit.data !== undefined) { cache.set(pathWithQuery, hit); return hit.data; } // serve stale on error
      cache.delete(pathWithQuery);
      throw err;
    }
  }

  async function proxyBinance(res, binancePath, params, ttlMs) {
    try {
      return res.json(await fetchBinance(`${binancePath}?${params}`, ttlMs));
    } catch (err) {
      console.error('[binance proxy]', binancePath, err && err.message);
      return res.status(502).json({ error: 'Market data unavailable, try again in a moment' });
    }
  }

  // Public market data is rate limited per IP.
  router.use('/market', (req, res, next) => {
    if (limited(marketLimit, 'ip:' + req.ip, res)) return;
    next();
  });

  router.get('/market/klines', asyncHandler(async (req, res) => {
    const { symbol } = req.query;
    const interval = req.query.interval || '1m';
    if (!validSymbol(symbol)) return res.status(400).json({ error: 'invalid symbol' });
    if (!KLINE_INTERVALS.includes(interval)) return res.status(400).json({ error: 'invalid interval' });
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 200, 1), 1000);
    if (hyperliquid.isCommodity(symbol)) {
      // Commodities have no Binance klines: Hyperliquid OHLC, converted to
      // the Binance kline shape the client already reads.
      const kl = await hyperliquid.getKlines(symbol, interval, limit);
      if (!kl) return res.status(502).json({ error: 'Market data unavailable, try again in a moment' });
      return res.json(kl);
    }
    const params = new URLSearchParams({ symbol, interval, limit: String(limit) });
    await proxyBinance(res, '/api/v3/klines', params, 2000);
  }));

  // Order-book snapshot (REST; the page polls this instead of the Binance
  // websocket, which is blocked on some visitor networks).
  router.get('/market/depth', asyncHandler(async (req, res) => {
    const { symbol } = req.query;
    if (!validSymbol(symbol)) return res.status(400).json({ error: 'invalid symbol' });
    const allowed = [5, 10, 20, 50, 100, 500, 1000];
    const wanted = Number(req.query.limit) || 20;
    const limit = allowed.find((v) => v >= wanted) || 1000;
    if (hyperliquid.isCommodity(symbol)) {
      // No real book for commodities (Hyperliquid mids are a price feed,
      // not our order book): a deterministic ladder around the live mark.
      const price = prices.getPrice(symbol);
      const book = price ? hyperliquid.syntheticBook(price, limit) : null;
      if (!book) return res.status(502).json({ error: 'Market data unavailable, try again in a moment' });
      return res.json(book);
    }
    await proxyBinance(res, '/api/v3/depth', new URLSearchParams({ symbol, limit: String(limit) }), 1000);
  }));

  router.get('/market/aggTrades', asyncHandler(async (req, res) => {
    const { symbol } = req.query;
    if (!validSymbol(symbol)) return res.status(400).json({ error: 'invalid symbol' });
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 30, 1), 1000);
    if (hyperliquid.isCommodity(symbol)) {
      const price = prices.getPrice(symbol);
      const trades = price ? hyperliquid.syntheticTrades(price, limit) : null;
      if (!trades) return res.status(502).json({ error: 'Market data unavailable, try again in a moment' });
      return res.json(trades);
    }
    await proxyBinance(res, '/api/v3/aggTrades', new URLSearchParams({ symbol, limit: String(limit) }), 1000);
  }));

  // 24h ticker(s): symbols=<JSON array> like the Binance API, or symbol=<SYMBOL>.
  router.get('/market/ticker24', asyncHandler(async (req, res) => {
    let symbols;
    if (req.query.symbols) {
      try {
        symbols = JSON.parse(req.query.symbols);
      } catch {
        return res.status(400).json({ error: 'symbols must be a JSON array' });
      }
      if (!Array.isArray(symbols) || !symbols.length || !symbols.every((s) => validSymbol(s))) {
        return res.status(400).json({ error: 'invalid symbol in symbols' });
      }
      symbols = [...new Set(symbols)].sort();
    } else if (req.query.symbol) {
      if (!validSymbol(req.query.symbol)) return res.status(400).json({ error: 'invalid symbol' });
      symbols = [req.query.symbol];
    } else {
      return res.status(400).json({ error: 'symbols or symbol required' });
    }
    // Binance covers the crypto symbols; commodities come from Hyperliquid.
    // Merge both into one Binance-shaped array (the client iterates it).
    const cryptoSyms = symbols.filter((s) => !hyperliquid.isCommodity(s));
    const commSyms = symbols.filter((s) => hyperliquid.isCommodity(s));
    const out = [];
    if (cryptoSyms.length) {
      try {
        const rows = await fetchBinance(`/api/v3/ticker/24hr?${new URLSearchParams({ symbols: JSON.stringify(cryptoSyms) })}`, 2000);
        if (Array.isArray(rows)) out.push(...rows);
      } catch (err) {
        console.error('[binance proxy]', '/api/v3/ticker/24hr', err && err.message);
      }
    }
    for (const s of commSyms) {
      const q = await hyperliquid.getQuote(s).catch(() => null);
      if (q) out.push(q);
    }
    if (!out.length) return res.status(502).json({ error: 'Market data unavailable, try again in a moment' });
    return res.json(out);
  }));

  // ---- account / balances -------------------------------------------------
  router.get('/account', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const account = await store.ensureAccount(id.uid);
    const balances = await store.getBalances(id.uid);
    const locked = await lockedByAsset(id.uid);
    res.json({
      uid: account.uid,
      created_at: account.created_at,
      balances,
      locked,
      is_admin: id.isAdmin,
      frozen: !!account.frozen,
      tg_user: id.tgUser ? { id: id.tgUser.id, username: id.tgUser.username || null, first_name: id.tgUser.first_name || null } : null,
    });
  }));

  router.get('/balances', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    await store.ensureAccount(id.uid);
    res.json({ uid: id.uid, balances: await store.getBalances(id.uid) });
  }));

  // ---- spot ---------------------------------------------------------------
  router.post('/spot/order', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res, 'trade');
    if (!id) return;
    if (await rejectIfFrozen(id, res)) return;
    const uid = id.uid;
    const { symbol, side, type } = req.body || {};
    if (!validSymbol(symbol)) return res.status(400).json({ error: 'invalid symbol' });
    if (!['buy', 'sell'].includes(side)) return res.status(400).json({ error: 'side must be buy or sell' });
    if (!['market', 'limit'].includes(type)) return res.status(400).json({ error: 'type must be market or limit' });
    const rawQty = parseAmount(req.body.qty, 'qty');
    if (!rawQty) return res.status(400).json({ error: 'qty must be a positive number' });
    const qty = roundQty(rawQty);
    if (qty.lte(0)) return res.status(400).json({ error: 'qty is too small' });

    const base = engine.baseAsset(symbol);
    await store.ensureAccount(uid);

    if (type === 'market') {
      const mark = await markOf(symbol);
      if (!mark) return res.status(503).json({ error: 'Price unavailable, try again in a moment' });

      const price = D(mark);
      const notional = qty.mul(price);
      if (side === 'buy' && notional.lt(MIN_BUY_NOTIONAL)) return res.status(400).json({ error: 'Minimum order is 1 USDT' });
      const fee = notional.mul(SPOT_FEE_RATE);
      // Balance BEFORE the trade, so the admin alert can say what % of it was used.
      const before = await store.getBalances(uid);
      let trade;
      try {
        trade = await store.marketSpot({
          uid, symbol, side, base,
          qty: qty.toString(), price: price.toString(),
          fee: fee.toString(), total: notional.toString(),
        });
      } catch (err) { return fail(res, err); }
      tradeEvents.push('spot_fill', {
        uid, symbol, side, qty: qty.toString(),
        price: price.toString(), total: notional.toString(), fee: fee.toString(),
        balance_pct: side === 'buy' ? pctOf(notional.plus(fee), before.USDT) : pctOf(qty, before[base]),
        balance_asset: side === 'buy' ? 'USDT' : base,
      });
      return res.json({ filled: true, trade, balances: await store.getBalances(uid) });
    }

    // limit order: lock funds now, fill later when the mark price reaches it
    const limitPrice = parseAmount(req.body.price, 'price');
    if (!limitPrice) return res.status(400).json({ error: 'price must be a positive number for limit orders' });
    const mark = await markOf(symbol);
    if (mark) {
      const m = D(mark);
      if (limitPrice.lt(m.mul('0.2')) || limitPrice.gt(m.mul(5))) {
        return res.status(400).json({ error: 'Price is too far from the market price' });
      }
    }
    const notional = qty.mul(limitPrice);
    if (side === 'buy' && notional.lt(MIN_BUY_NOTIONAL)) return res.status(400).json({ error: 'Minimum order is 1 USDT' });
    if ((await store.getOpenSpotOrders(uid)).length >= MAX_OPEN_ORDERS) {
      return res.status(400).json({ error: `You can have at most ${MAX_OPEN_ORDERS} open orders` });
    }
    const fee = notional.mul(SPOT_FEE_RATE);
    const lockAsset = side === 'buy' ? 'USDT' : base;
    const lockAmount = side === 'buy' ? notional.plus(fee) : qty;
    let order;
    try {
      order = await store.placeLimitOrder({
        uid, symbol, side, price: limitPrice.toString(), qty: qty.toString(),
        lockAsset, lockAmount: lockAmount.toString(),
      });
    } catch (err) { return fail(res, err); }

    // A limit that already crosses the market fills immediately (only THIS
    // order is tried — the engine loop owns the rest of the book).
    try { await engine.tryFillOrder(store, prices, order); } catch (err) {
      console.error('[spot] immediate fill failed:', err.message);
    }
    const fresh = await store.getSpotOrder(order.id);
    res.json({ filled: fresh.status === 'filled', order: fresh, balances: await store.getBalances(uid) });
  }));

  router.post('/spot/cancel', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res, 'trade');
    if (!id) return;
    const uid = id.uid;
    const orderId = Number(req.body && req.body.orderId);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'orderId required' });
    // Atomic: marks it cancelled AND refunds in one step; null means it was
    // not open (already filled by the engine, already cancelled, or not yours).
    const cancelled = await store.cancelSpotOrder(uid, orderId);
    if (!cancelled) {
      const order = await store.getSpotOrder(orderId);
      if (!order || order.uid !== uid) return res.status(404).json({ error: 'order not found' });
      return res.status(400).json({ error: `order is ${order.status}` });
    }
    res.json({ order: cancelled, balances: await store.getBalances(uid) });
  }));

  router.get('/spot/orders', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const uid = id.uid;
    const sym = req.query.symbol && validSymbol(req.query.symbol) ? req.query.symbol : undefined;
    const orders = await store.getOpenSpotOrders(uid, sym);
    res.json({ orders });
  }));

  router.get('/trades', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const uid = id.uid;
    const sym = req.query.symbol && validSymbol(req.query.symbol) ? req.query.symbol : undefined;
    const trades = await store.getTrades(uid, sym, Math.min(Math.max(Math.floor(Number(req.query.limit)) || 50, 1), 200));
    res.json({ trades });
  }));

  // ---- futures ------------------------------------------------------------
  router.post('/futures/open', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res, 'trade');
    if (!id) return;
    if (await rejectIfFrozen(id, res)) return;
    const uid = id.uid;
    const { symbol, side } = req.body || {};
    if (!validSymbol(symbol)) return res.status(400).json({ error: 'invalid symbol' });
    if (!['long', 'short'].includes(side)) return res.status(400).json({ error: 'side must be long or short' });
    const leverage = Number(req.body.leverage);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 50) {
      return res.status(400).json({ error: 'leverage must be an integer 1-50' });
    }
    // The client sends the USDT amount the user typed (the TOTAL it is willing
    // to commit: margin + fee). qty is accepted too for backward compatibility.
    // When amount is given, qty is derived from it at the LIVE entry price.
    let amount = null;
    let qty = null;
    if (req.body.amount != null && String(req.body.amount).trim() !== '') {
      amount = parseAmount(req.body.amount, 'amount');
      if (!amount) return res.status(400).json({ error: 'amount must be a positive number' });
    }
    if (req.body.qty != null && String(req.body.qty).trim() !== '') {
      qty = parseAmount(req.body.qty, 'qty');
      if (!qty) return res.status(400).json({ error: 'qty must be a positive number' });
    }
    if (!amount && !qty) return res.status(400).json({ error: 'amount or qty required' });

    const mark = await markOf(symbol);
    if (!mark) return res.status(503).json({ error: 'Price unavailable, try again in a moment' });

    const entry = D(mark);
    if (amount) {
      // notional = amount / (1/leverage + feeRate): margin + fee == amount.
      qty = amount.div(D(1).div(leverage).plus(FUTURES_TAKER_FEE_RATE)).div(entry);
    }
    qty = roundQty(qty); // floor: the user is never charged more than they typed
    if (qty.lte(0)) return res.status(400).json({ error: 'amount is too small' });
    const notional = qty.mul(entry);
    const margin = notional.div(leverage);
    const fee = notional.mul(FUTURES_TAKER_FEE_RATE);
    if (margin.plus(fee).lt(MIN_BUY_NOTIONAL)) return res.status(400).json({ error: 'Minimum margin is 1 USDT' });

    const liqPx = liquidationPrice(side, entry, leverage);
    const prot = parseProtection(side, entry, liqPx, req.body.tp, req.body.sl);
    if (prot.error) return res.status(400).json({ error: prot.error });

    await store.ensureAccount(uid);
    if ((await store.getOpenPositions(uid)).length >= MAX_OPEN_POSITIONS) {
      return res.status(400).json({ error: `You can have at most ${MAX_OPEN_POSITIONS} open positions` });
    }
    const before = await store.getBalances(uid);
    let position;
    try {
      position = await store.openFutures({
        uid, symbol, side, leverage,
        entry_price: entry.toString(), qty: qty.toString(),
        margin: margin.toString(),
        liquidation_price: liqPx,
        tp_price: prot.tp, sl_price: prot.sl,
        cost: margin.plus(fee).toString(),
      });
    } catch (err) {
      if (err && err.code === 'INSUFFICIENT') return res.status(400).json({ error: 'Insufficient USDT balance for margin' });
      throw err;
    }
    tradeEvents.push('futures_open', {
      uid, symbol, side, leverage,
      qty: qty.toString(), entry_price: entry.toString(),
      margin: margin.toString(), liquidation_price: position.liquidation_price,
      tp_price: prot.tp, sl_price: prot.sl,
      balance_pct: pctOf(margin, before.USDT), balance_asset: 'USDT',
    });
    res.json({ position, balances: await store.getBalances(uid) });
  }));

  router.post('/futures/close', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res, 'trade');
    if (!id) return;
    const uid = id.uid;
    const positionId = Number(req.body && req.body.positionId);
    if (!Number.isInteger(positionId) || positionId < 1) return res.status(400).json({ error: 'positionId required' });
    const position = await store.getPosition(positionId);
    if (!position || position.uid !== uid) return res.status(404).json({ error: 'position not found' });
    if (position.status !== 'open') return res.status(400).json({ error: `position is ${position.status}` });

    const mark = await markOf(position.symbol);
    if (!mark) return res.status(503).json({ error: 'Price unavailable, try again in a moment' });

    const s = engine.settlement(position, mark);
    // Atomic + exactly-once: if the engine liquidated it (or a double tap
    // closed it) a moment ago this returns null and nothing is credited twice.
    const done = await store.settlePosition(position.id, {
      uid, status: 'closed', reason: 'manual', credit: s.credit.toString(), realized: s.realized.toString(),
      trade: engine.closingTrade(position, mark, s),
    });
    if (!done) {
      const now = await store.getPosition(position.id);
      return res.status(400).json({ error: `position is ${now ? now.status : 'closed'}` });
    }
    tradeEvents.push('futures_close', {
      uid, symbol: position.symbol, side: position.side,
      leverage: position.leverage, qty: position.qty,
      entry_price: position.entry_price, close_price: D(mark).toString(),
      realized_pnl: s.realized.toString(), fee: s.fee.toString(), margin: position.margin,
      reason: 'manual',
    });
    res.json({ position: done.position, realized_pnl: s.realized.toString(), fee: s.fee.toString(), balances: await store.getBalances(uid) });
  }));

  // Set / change / clear take-profit and stop-loss of an open position.
  // body: { positionId, tp, sl } — an empty value clears that side.
  router.post('/futures/protect', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res, 'trade');
    if (!id) return;
    const positionId = Number(req.body && req.body.positionId);
    if (!Number.isInteger(positionId) || positionId < 1) return res.status(400).json({ error: 'positionId required' });
    const pos = await store.getPosition(positionId);
    if (!pos || pos.uid !== id.uid) return res.status(404).json({ error: 'position not found' });
    if (pos.status !== 'open') return res.status(400).json({ error: `position is ${pos.status}` });
    const mark = await markOf(pos.symbol);
    if (!mark) return res.status(503).json({ error: 'Price unavailable, try again in a moment' });
    const prot = parseProtection(pos.side, mark, pos.liquidation_price, req.body.tp, req.body.sl);
    if (prot.error) return res.status(400).json({ error: prot.error });
    const updated = await store.setProtection(id.uid, positionId, prot.tp, prot.sl);
    if (!updated) return res.status(400).json({ error: 'position is no longer open' });
    res.json({ position: updated });
  }));

  // Every balance change (the journal). Optional ?asset=USDT&limit=50
  router.get('/ledger', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const asset = ASSETS.includes(req.query.asset) ? req.query.asset : undefined;
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 50, 1), 200);
    res.json({ entries: await store.getLedger(id.uid, limit, asset) });
  }));

  // Portfolio value over time. Each call records a point (at most one per 5
  // minutes) so the curve builds as the user uses the app.
  const RANGES = { '1d': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
  router.get('/portfolio/history', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const range = RANGES[req.query.range] ? req.query.range : '1d';
    await store.ensureAccount(id.uid);
    const [balances, open, locked] = await Promise.all([store.getBalances(id.uid), store.getOpenPositions(id.uid), lockedByAsset(id.uid)]);
    let value = D(0);
    let complete = true;
    for (const [asset, amount] of Object.entries(sumAssets(balances, locked))) {
      if (asset === 'USDT') { value = value.plus(amount); continue; }
      const px = prices.getPrice(asset + 'USDT');
      if (!px) { complete = false; continue; }
      value = value.plus(D(amount).mul(px));
    }
    for (const p of open) {
      const mk = prices.getPrice(p.symbol);
      if (!mk) { complete = false; continue; }
      value = value.plus(D(p.margin)).plus(unrealizedPnl(p, mk));
    }
    // Never record a partial value (a missing quote would look like a crash).
    if (complete) await store.snapshotIfDue(id.uid, value.toDecimalPlaces(2).toString());
    const points = await store.getSnapshots(id.uid, Date.now() - RANGES[range]);
    const first = points.length ? Number(points[0].value) : null;
    const now = Number(value.toString());
    res.json({
      range, points, current: complete ? value.toDecimalPlaces(2).toString() : null,
      change: first != null && complete ? now - first : null,
      change_pct: first ? ((now - first) / first) * 100 : null,
    });
  }));

  router.get('/futures/positions', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const uid = id.uid;
    const open = await store.getOpenPositions(uid);
    const closed = await store.getClosedPositions(uid, 20);
    // Attach live mark price, unrealized PnL and ROE to open positions.
    const openLive = open.map((p) => {
      const mark = prices.getPrice(p.symbol);
      if (!mark) return { ...p, mark_price: null, unrealized_pnl: null, roe: null };
      const pnl = unrealizedPnl(p, mark);
      return {
        ...p,
        mark_price: mark,
        unrealized_pnl: pnl.toString(),
        roe: roe(p, mark).toString(),
      };
    });
    res.json({ open: openLive, closed });
  }));

  // ---- admin (Telegram auth required; id must be in TELEGRAM_ADMIN_IDS) --
  // The hidden in-app admin is gone: the admin opens this same mini app
  // from their own Telegram account and gets the separate Admin panel.
  router.get('/admin/account', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const uid = normalizeTargetUid(req.query.uid);
    if (typeof uid !== 'string' || !uid) return res.status(400).json({ error: 'uid required' });
    const account = await store.getAccount(uid);
    if (!account) return res.status(404).json({ error: 'account not found' });
    const profile = tradeEvents.getProfile(uid);
    res.json({
      uid: account.uid, created_at: account.created_at,
      balances: await store.getBalances(uid),
      open_positions: (await store.getOpenPositions(uid)).length,
      trades: await store.countTrades(uid),
      telegram_id: tgIdOf(uid),
      telegram: profile,
    });
  }));

  // Credit OR debit a balance (direction: 'credit' | 'debit'), with an
  // optional note that is stored in the audit log.
  router.post('/admin/credit', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const uid = normalizeTargetUid(req.body && req.body.uid);
    if (!/^tg:\d{1,15}$/.test(uid)) return res.status(400).json({ error: 'uid must be a numeric Telegram id' });
    const { asset } = req.body;
    if (!ASSETS.includes(asset)) return res.status(400).json({ error: 'invalid asset' });
    const direction = req.body.direction === 'debit' ? 'debit' : 'credit';
    const amount = parseAmount(req.body.amount, 'amount');
    if (!amount) return res.status(400).json({ error: 'amount must be a positive number' });
    if (amount.gt(ADMIN_CREDIT_MAX[asset])) {
      return res.status(400).json({ error: `Max ${ADMIN_CREDIT_MAX[asset].toString()} ${asset} per ${direction}` });
    }
    const note = req.body.note ? String(req.body.note).slice(0, 200) : null;
    let balance;
    try {
      balance = await store.adminCredit(uid, asset, (direction === 'debit' ? amount.neg() : amount).toString(), admin.uid, note);
    } catch (err) {
      if (err && err.code === 'INSUFFICIENT') return res.status(400).json({ error: `User has less than ${amount} ${asset}` });
      throw err;
    }
    console.log(`[admin] ${admin.uid} ${direction}ed ${amount} ${asset} ${direction === 'debit' ? 'from' : 'to'} ${uid}`);
    res.json({ uid, asset, direction, balance, balances: await store.getBalances(uid) });
  }));

  // Users table: search (?q= id / @username / name), sort, page.
  const SORTS = {
    newest: (a, b) => (a.created_at < b.created_at ? 1 : -1),
    equity: (a, b) => b.equity - a.equity,
    usdt: (a, b) => b.usdt - a.usdt,
    trades: (a, b) => b.trades - a.trades,
    active: (a, b) => String(b.last_trade_at || '').localeCompare(String(a.last_trade_at || '')),
  };
  router.get('/admin/users', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const [rows, metaAll] = await Promise.all([store.listUsersSummary(2000), store.listUserMeta()]);
    const tagQ = String(req.query.tag || '').trim().toLowerCase().slice(0, 24);
    const q = String(req.query.q || '').trim().toLowerCase().replace(/^@/, '').slice(0, 64);
    const sort = SORTS[req.query.sort] ? req.query.sort : 'newest';
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 50, 1), 200);
    const offset = Math.max(Math.floor(Number(req.query.offset)) || 0, 0);
    let users = rows.map((u) => {
      const profile = tradeEvents.getProfile(u.uid);
      let equity = D(u.locked_margin || 0);
      for (const [asset, amt] of Object.entries(sumAssets(u.balances || {}, u.locked_orders || {}))) {
        const px = asset === 'USDT' ? D(1) : D(prices.getPrice(asset + 'USDT') || 0);
        equity = equity.plus(D(amt).mul(px));
      }
      return {
        uid: u.uid, created_at: u.created_at, telegram_id: tgIdOf(u.uid), telegram: profile,
        frozen: !!u.frozen, balances: u.balances, open_positions: u.open_positions, trades: u.trades,
        last_trade_at: u.last_trade_at || null,
        tags: (metaAll[u.uid] && metaAll[u.uid].tags) || [], has_note: !!(metaAll[u.uid] && metaAll[u.uid].note),
        usdt: Number(u.balances.USDT || 0), equity: Number(equity.toDecimalPlaces(2).toString()),
      };
    });
    if (q) {
      users = users.filter((u) => String(u.telegram_id || u.uid).includes(q)
        || (u.telegram && ((u.telegram.username || '').toLowerCase().includes(q) || (u.telegram.first_name || '').toLowerCase().includes(q))));
    }
    if (tagQ) users = users.filter((u) => u.tags.some((t) => t.toLowerCase() === tagQ));
    const tagCounts = {};
    for (const u of users) for (const t of u.tags) tagCounts[t] = (tagCounts[t] || 0) + 1;
    users.sort(SORTS[sort]);
    res.json({ total: users.length, users: users.slice(offset, offset + limit), tags: Object.keys(tagCounts).sort() });
  }));

  // Everything about one user in one call (the admin "user card").
  router.get('/admin/user', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const uid = normalizeTargetUid(req.query.uid);
    if (!/^tg:\d{1,15}$/.test(uid)) return res.status(400).json({ error: 'uid must be a numeric Telegram id' });
    const account = await store.getAccount(uid);
    if (!account) return res.status(404).json({ error: 'account not found' });
    const [balances, openPos, openOrders, trades, ledger, closed] = await Promise.all([
      store.getBalances(uid), store.getOpenPositions(uid), store.getOpenSpotOrders(uid),
      store.getTrades(uid, undefined, 30), store.getLedger(uid, 40), store.getClosedPositions(uid, 20),
    ]);
    let equity = D(0);
    for (const [asset, amt] of Object.entries(sumAssets(balances, await lockedByAsset(uid)))) equity = equity.plus(D(amt).mul(asset === 'USDT' ? 1 : (prices.getPrice(asset + 'USDT') || 0)));
    const positions = openPos.map((p) => {
      const mark = prices.getPrice(p.symbol);
      const pnl = mark ? unrealizedPnl(p, mark) : null;
      if (pnl) equity = equity.plus(D(p.margin)).plus(pnl); else equity = equity.plus(D(p.margin));
      return { ...p, mark_price: mark, unrealized_pnl: pnl ? pnl.toString() : null };
    });
    const realized = closed.reduce((s, p) => s.plus(p.realized_pnl || 0), D(0));
    res.json({
      uid, telegram_id: tgIdOf(uid), telegram: tradeEvents.getProfile(uid),
      created_at: account.created_at, frozen: !!account.frozen, frozen_reason: account.frozen_reason || null,
      balances, equity: equity.toDecimalPlaces(2).toString(), realized_pnl_recent: realized.toString(),
      positions, orders: openOrders, trades, ledger, closed,
      meta: await store.getUserMeta(uid),
    });
  }));

  // Tags + private note on a user (admin-only; never shown to the user).
  const TAG_RE = /^[\p{L}\p{N} _\-+./]{1,24}$/u;
  function cleanTags(input) {
    if (!Array.isArray(input) || input.length > 8) return null;
    const seen = new Set();
    const out = [];
    for (const raw of input) {
      const t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      if (!t) continue;
      if (!TAG_RE.test(t)) return null;
      const k = t.toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push(t); }
    }
    return out;
  }
  // ---- v3.4: preferences (favorites, notifications) + price alerts ----------
  router.get('/prefs', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    await store.ensureAccount(id.uid);
    res.json(await store.getPrefs(id.uid));
  }));

  router.post('/prefs/favorites', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const list = req.body && req.body.favorites;
    if (!Array.isArray(list) || list.length > MAX_FAVORITES) return res.status(400).json({ error: `favorites must be a list of at most ${MAX_FAVORITES} symbols` });
    const out = [];
    for (const s of list) {
      if (typeof s !== 'string' || !SYMBOLS.includes(s)) return res.status(400).json({ error: `unknown symbol ${String(s).slice(0, 20)}` });
      if (!out.includes(s)) out.push(s);
    }
    await store.ensureAccount(id.uid);
    res.json(await store.setPrefs(id.uid, { favorites: out }));
  }));

  // ---- v3.6: weekly leaderboard --------------------------------------
  // Ranks realized futures PnL of the last 7 days. Privacy: only aliases
  // leave the server (HMAC of the uid -> adjective + animal + number); a
  // user can hide themselves; frozen accounts never rank.
  const LB_MIN_TRADES = 3, LB_TOP = 20;
  const LB_SECRET = process.env.LB_SECRET || process.env.TELEGRAM_BOT_TOKEN || 'avenra-lb';
  const LB_ADJ = [['Swift','تیزپا'],['Calm','آرام'],['Bold','جسور'],['Lucky','خوش‌شانس'],['Sharp','تیزبین'],['Quiet','ساکت'],['Brave','شجاع'],['Clever','زیرک'],['Steady','استوار'],['Wild','وحشی'],['Silver','نقره‌ای'],['Golden','طلایی'],['Misty','مه‌آلود'],['Rapid','سریع'],['Noble','نجیب'],['Fierce','خشمگین']];
  const LB_ANI = [['Falcon','شاهین'],['Tiger','ببر'],['Wolf','گرگ'],['Fox','روباه'],['Eagle','عقاب'],['Panda','پاندا'],['Lynx','سیاه‌گوش'],['Otter','سمور'],['Hawk','قوش'],['Bear','خرس'],['Cobra','کبرا'],['Raven','کلاغ'],['Shark','کوسه'],['Dolphin','دلفین'],['Leopard','پلنگ'],['Whale','نهنگ']];
  function lbAlias(uid) {
    const h = crypto.createHmac('sha256', LB_SECRET).update(String(uid)).digest();
    const a = LB_ADJ[h[0] % LB_ADJ.length], n = LB_ANI[h[1] % LB_ANI.length], num = 10 + (h[2] % 90);
    return { en: `${a[0]} ${n[0]} ${num}`, fa: `${n[1]} ${a[1]} ${num}` };
  }
  const lbReturn = (r) => (D(r.margin).gt(0) ? D(r.pnl).mul(100).div(r.margin) : D(0));

  router.get('/leaderboard', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const metric = req.query && req.query.metric === 'return' ? 'return' : 'profit';
    const days = 7;
    await store.ensureAccount(id.uid);
    const rows = await store.leaderboardRows(days);
    const value = (r) => (metric === 'return' ? lbReturn(r) : D(r.pnl));
    const eligible = rows.filter((r) => r.trades >= LB_MIN_TRADES && !r.hidden && !r.frozen)
        .sort((a, b) => { const va = value(a), vb = value(b); return (vb.gt(va) ? 1 : vb.lt(va) ? -1 : 0) || b.trades - a.trades || (a.uid < b.uid ? -1 : 1); });
    const shape = (r, i) => ({
      rank: i + 1, alias: lbAlias(r.uid), trades: r.trades, you: r.uid === id.uid,
      profit: D(r.pnl).toDecimalPlaces(2).toString(), return_pct: lbReturn(r).toDecimalPlaces(2).toString(),
    });
    const top = eligible.slice(0, LB_TOP).map(shape);
    const prefs = await store.getPrefs(id.uid);
    const mine = rows.find((r) => r.uid === id.uid);
    const idx = eligible.findIndex((r) => r.uid === id.uid);
    const me = {
      hidden: !!prefs.lb_hidden, alias: lbAlias(id.uid), trades: mine ? mine.trades : 0,
      qualified: !!mine && mine.trades >= LB_MIN_TRADES, trades_needed: Math.max(0, LB_MIN_TRADES - (mine ? mine.trades : 0)),
      rank: idx >= 0 ? idx + 1 : null, of: eligible.length,
      profit: mine ? D(mine.pnl).toDecimalPlaces(2).toString() : '0.00',
      return_pct: mine ? lbReturn(mine).toDecimalPlaces(2).toString() : '0.00',
    };
    res.json({ metric, days, min_trades: LB_MIN_TRADES, top, me, total: eligible.length });
  }));

  router.post('/prefs/leaderboard', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const hidden = req.body && req.body.hidden;
    if (typeof hidden !== 'boolean') return res.status(400).json({ error: 'hidden must be true or false' });
    await store.ensureAccount(id.uid);
    res.json(await store.setPrefs(id.uid, { lb_hidden: hidden }));
  }));

  // ---- v3.6: achievements (derived from existing history; nothing stored) ----
  function bestStreak(days) {
    let best = 0, run = 0, prev = null;
    for (const d of days) {
      const t = Date.parse(d + 'T00:00:00Z');
      run = prev !== null && t - prev === 86400000 ? run + 1 : 1;
      if (run > best) best = run; prev = t;
    }
    return best;
  }
  function buildAchievements(st) {
    const streak = bestStreak(st.days || []);
    const defs = [
      ['first_trade', Math.min(st.trades, 1), 1],
      ['first_win', Math.min(st.profit_closes, 1), 1],
      ['ten_trades', Math.min(st.trades, 10), 10],
      ['explorer', Math.min(st.symbols, 5), 5],
      ['streak_3', Math.min(streak, 3), 3],
      ['streak_7', Math.min(streak, 7), 7],
      ['survivor', st.liquidated_at && st.trades_after_liq > 0 ? 1 : 0, 1],
    ];
    const list = defs.map(([id, progress, target]) => ({ id, progress, target, unlocked: progress >= target }));
    return { achievements: list, unlocked: list.filter((a) => a.unlocked).length, total: list.length, best_streak: streak };
  }
  router.buildAchievements = buildAchievements; // exposed for tests
  router.get('/achievements', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    await store.ensureAccount(id.uid);
    res.json(buildAchievements(await store.achievementStats(id.uid)));
  }));

  router.post('/prefs/lang', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const lang = req.body && req.body.lang;
    if (lang !== 'en' && lang !== 'fa') return res.status(400).json({ error: 'lang must be en or fa' });
    await store.ensureAccount(id.uid);
    res.json(await store.setPrefs(id.uid, { lang }));
  }));

  router.post('/prefs/notify', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const body = req.body || {};
    const patch = {};
    for (const k of Object.keys(body)) {
      if (!NOTIFY_KEYS.includes(k) || typeof body[k] !== 'boolean') return res.status(400).json({ error: `invalid setting ${k}` });
      patch[k] = body[k];
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing to update' });
    await store.ensureAccount(id.uid);
    res.json(await store.setPrefs(id.uid, { notify: patch }));
  }));

  router.get('/alerts', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    await store.ensureAccount(id.uid);
    res.json({ alerts: await store.listAlerts(id.uid), max_active: MAX_ACTIVE_ALERTS });
  }));

  router.post('/alerts', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const symbol = String((req.body && req.body.symbol) || '');
    if (!SYMBOLS.includes(symbol)) return res.status(400).json({ error: 'unknown symbol' });
    let target;
    try { target = D(String(req.body.price)); } catch { return res.status(400).json({ error: 'price must be a number' }); }
    if (!target.isFinite() || target.lte(0) || target.gt(MAX_AMOUNT)) return res.status(400).json({ error: 'price must be a positive number' });
    const mark = prices.getPrice(symbol);
    if (!mark) return res.status(503).json({ error: 'price unavailable, try again in a moment' });
    const m = D(mark);
    if (target.eq(m)) return res.status(400).json({ error: 'Target equals the current price' });
    const direction = target.gt(m) ? 'above' : 'below';
    await store.ensureAccount(id.uid);
    try {
      const a = await store.createAlert(id.uid, { symbol, direction, price: target.toString() }, MAX_ACTIVE_ALERTS);
      res.json({ alert: a });
    } catch (err) {
      if (err.code === 'LIMIT') return res.status(400).json({ error: `You can have at most ${MAX_ACTIVE_ALERTS} active alerts` });
      throw err;
    }
  }));

  router.post('/alerts/cancel', asyncHandler(async (req, res) => {
    const id = requireIdentity(req, res);
    if (!id) return;
    const n = Number(req.body && req.body.id);
    if (!Number.isInteger(n) || n <= 0) return res.status(400).json({ error: 'invalid id' });
    const ok = await store.cancelAlert(id.uid, n);
    if (!ok) return res.status(404).json({ error: 'alert not found or already finished' });
    res.json({ ok: true });
  }));

  router.post('/admin/user/meta', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const uid = normalizeTargetUid(req.body && req.body.uid);
    if (!/^tg:\d{1,15}$/.test(uid)) return res.status(400).json({ error: 'uid must be a numeric Telegram id' });
    const tags = cleanTags(req.body.tags);
    if (!tags) return res.status(400).json({ error: 'Up to 8 tags, each 1-24 letters, numbers or - _ . / +' });
    let note = req.body.note == null ? '' : String(req.body.note);
    if (note.length > 500) return res.status(400).json({ error: 'Note is limited to 500 characters' });
    note = note.trim() || null;
    const meta = await store.setUserMeta(uid, { tags, note }, admin.uid);
    if (!meta) return res.status(404).json({ error: 'account not found' });
    res.json({ uid, meta });
  }));

  router.get('/admin/alerts', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    res.json({ alerts: alerts.list(50) });
  }));

  router.post('/admin/freeze', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const uid = normalizeTargetUid(req.body && req.body.uid);
    if (!/^tg:\d{1,15}$/.test(uid)) return res.status(400).json({ error: 'uid must be a numeric Telegram id' });
    if (uid === admin.uid) return res.status(400).json({ error: 'You cannot freeze your own account' });
    const frozen = !!req.body.frozen;
    const reason = req.body.reason ? String(req.body.reason).slice(0, 200) : null;
    const r = await store.setFrozen(uid, frozen, reason, admin.uid);
    if (!r) return res.status(404).json({ error: 'account not found' });
    frozenCache.delete(uid);
    res.json(r);
  }));

  // Force-close any open position at the current mark (e.g. a runaway
  // position or a frozen account). Same exactly-once settlement as users.
  router.post('/admin/position/close', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const positionId = Number(req.body && req.body.positionId);
    if (!Number.isInteger(positionId) || positionId < 1) return res.status(400).json({ error: 'positionId required' });
    const position = await store.getPosition(positionId);
    if (!position) return res.status(404).json({ error: 'position not found' });
    if (position.status !== 'open') return res.status(400).json({ error: `position is ${position.status}` });
    const mark = await markOf(position.symbol);
    if (!mark) return res.status(503).json({ error: 'Price unavailable, try again in a moment' });
    const s = engine.settlement(position, mark);
    const done = await store.settlePosition(position.id, {
      status: 'closed', reason: 'admin', credit: s.credit.toString(), realized: s.realized.toString(),
      trade: engine.closingTrade(position, mark, s),
    });
    if (!done) return res.status(400).json({ error: 'position is no longer open' });
    await store.audit(admin.uid, 'force_close', { uid: position.uid, positionId, symbol: position.symbol, price: D(mark).toString(), realized: s.realized.toString() });
    tradeEvents.push('futures_close', {
      uid: position.uid, symbol: position.symbol, side: position.side, leverage: position.leverage, qty: position.qty,
      entry_price: position.entry_price, close_price: D(mark).toString(), realized_pnl: s.realized.toString(),
      fee: s.fee.toString(), margin: position.margin, reason: 'admin',
    });
    res.json({ position: done.position, realized_pnl: s.realized.toString() });
  }));

  router.post('/admin/order/cancel', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const orderId = Number(req.body && req.body.orderId);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'orderId required' });
    const order = await store.getSpotOrder(orderId);
    if (!order) return res.status(404).json({ error: 'order not found' });
    const cancelled = await store.cancelSpotOrder(order.uid, orderId);
    if (!cancelled) return res.status(400).json({ error: `order is ${order.status}` });
    await store.audit(admin.uid, 'cancel_order', { uid: order.uid, orderId, symbol: order.symbol });
    res.json({ order: cancelled });
  }));

  router.get('/admin/audit', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 60, 1), 300);
    res.json({ entries: await store.auditLog(limit) });
  }));

  // Totals + feed health for the admin dashboard.
  router.get('/admin/overview', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    let db = true;
    try { await store.ping(); } catch { db = false; }
    res.json({ ...(await store.overview()), errors: errorStats.summary(), health: { db, prices: prices.status ? prices.status() : {} } });
  }));

  // 30-day (or 7/90) daily series for the admin trend chart.
  router.get('/admin/trends', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    res.json({ days, series: await store.trends(days) });
  }));

  // All open positions across users, with live mark price and unrealized
  // PnL — the admin's live view of who holds what. Trade reports
  // themselves go to the admin as Telegram messages (src/bot.js), not here.
  router.get('/admin/positions', asyncHandler(async (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const open = await store.listOpenPositions();
    const positions = open.map((p) => {
      const mark = prices.getPrice(p.symbol);
      const pnl = mark ? unrealizedPnl(p, mark) : null;
      return {
        ...p,
        user: tradeEvents.userLabel(p.uid),
        user_name: tradeEvents.userDisplayName(p.uid),
        telegram_id: tgIdOf(p.uid),
        mark_price: mark,
        unrealized_pnl: pnl ? pnl.toString() : null,
      };
    });
    res.json({ positions });
  }));

  // ------------------------------------------------------- share preparation
  // POST /api/share/prepare — Telegram native share for the result card.
  // The client uploads the card PNG (multipart, memory only — never written
  // to disk); the server hands it to Telegram via sendPhoto, deletes the
  // storage message at once, and returns a prepared-message id the client
  // passes to Telegram.WebApp.shareMessage(). See prepareSharePhoto() in
  // src/bot.js. The user id comes from the verified initData
  // (requireIdentity), never from a client-supplied field.
  const SHARE_MAX_PNG = 2 * 1024 * 1024;
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  function shareHeader(req, name) {
    if (typeof req.get === 'function') {
      const v = req.get(name);
      if (v) return String(v);
    }
    const h = req.headers || {};
    return String(h[name.toLowerCase()] || h[name] || '');
  }

  // Minimal dependency-free multipart parser: splits the raw body on the
  // boundary and returns { fields, files } — binary-safe, no temp files.
  function parseMultipart(buf, boundary) {
    const out = { fields: {}, files: {} };
    const sep = Buffer.from('--' + boundary);
    let start = buf.indexOf(sep);
    while (start !== -1) {
      let pos = start + sep.length;
      if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break; // closing --
      if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
      else if (buf[pos] === 0x0a) pos += 1;
      const headEnd = buf.indexOf('\r\n\r\n', pos);
      if (headEnd === -1) break;
      const head = buf.slice(pos, headEnd).toString('latin1');
      const nameM = /name="([^"]+)"/.exec(head);
      if (!nameM) break;
      const dataStart = headEnd + 4;
      let dataEnd = buf.indexOf(sep, dataStart);
      if (dataEnd === -1) break;
      if (buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
      else if (buf[dataEnd - 1] === 0x0a) dataEnd -= 1;
      const value = buf.slice(dataStart, dataEnd);
      const fileM = /filename="([^"]*)"/.exec(head);
      if (fileM) out.files[nameM[1]] = { filename: fileM[1], data: value };
      else out.fields[nameM[1]] = value.toString('utf8');
      start = buf.indexOf(sep, dataEnd);
    }
    return out;
  }

  // Raw body as a Buffer. In production req is a stream (the global JSON
  // parser skips non-JSON content types, so multipart arrives untouched);
  // the test harness passes the body Buffer directly on req.body.
  function readShareBody(req, limit) {
    if (Buffer.isBuffer(req.body)) {
      return Promise.resolve(req.body.length > limit ? null : req.body);
    }
    if (typeof req.on !== 'function') return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let tooBig = false;
      req.on('data', (c) => {
        total += c.length;
        if (total > limit) { tooBig = true; return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  router.post('/share/prepare', (req, res) => {
    const idn = requireIdentity(req, res, 'share');
    if (!idn) return;
    return (async () => {
      const ctype = shareHeader(req, 'content-type');
      const bm = /multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/.exec(ctype);
      if (!bm) return res.status(400).json({ error: 'multipart form-data with a photo field is required' });
      const body = await readShareBody(req, SHARE_MAX_PNG + 64 * 1024);
      if (!body) return res.status(413).json({ error: 'photo too large (max 2MB)' });
      const parts = parseMultipart(body, (bm[1] || bm[2] || '').trim());
      const file = parts.files.photo;
      if (!file || !file.data || file.data.length === 0) {
        return res.status(400).json({ error: 'photo field is required' });
      }
      if (file.data.length > SHARE_MAX_PNG) {
        return res.status(413).json({ error: 'photo too large (max 2MB)' });
      }
      if (!file.data.slice(0, 8).equals(PNG_MAGIC)) {
        return res.status(400).json({ error: 'photo must be a PNG image' });
      }
      const caption = String(parts.fields.caption || '');
      if (!caption) return res.status(400).json({ error: 'caption is required' });
      if (caption.length > 1024) return res.status(400).json({ error: 'caption too long (max 1024 characters)' });
      try {
        const preparedId = await prepareSharePhoto({ pngBuffer: file.data, caption, userId: idn.tgId });
        res.json({ prepared_id: preparedId });
      } catch (e) {
        if (e && /not configured/i.test(e.message || '')) {
          return res.status(503).json({ error: 'Telegram sharing is not configured on this server' });
        }
        // Log the user + the real Telegram error so the VPS logs show
        // WHY a share failed (e.g. inline mode off, bad file_id) instead
        // of just a bare 502 on the phone.
        console.error('[share] prepare failed for', idn.uid, ':', e && e.message);
        res.status(502).json({ error: 'Telegram sharing failed, please try again' });
      }
    })().catch((e) => {
      console.error('share prepare error:', e);
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    });
  });

  // GET /api/avatar — the user's own Telegram profile photo. The server
  // downloads it once (the bot token never leaves the server) and caches
  // it on disk under data/avatars (AVATARS ONLY — the share-card photo is
  // never written to disk), serving it same-origin at /avatars/<tgid>.jpg
  // with a 1-day browser cache, so a refresh is instant from the browser
  // cache instead of re-fetching from Telegram. A cached file older than
  // a day is served at once and re-fetched in the background. No photo
  // -> 404; the client keeps the initial-letter fallback.
  router.get('/avatar', asyncHandler(async (req, res) => {
    const idn = requireIdentity(req, res, 'read');
    if (!idn) return;
    try {
      const result = await ensureAvatar(process.env.TELEGRAM_BOT_TOKEN, idn.tgId);
      if (!result) return res.status(404).json({ error: 'no profile photo' });
      if (result.url) return res.json({ url: result.url });
      return res.json({ data_url: result.dataUrl });
    } catch (e) {
      if (e && /not configured/i.test(e.message || '')) {
        return res.status(503).json({ error: 'Telegram avatar lookup is not configured on this server' });
      }
      console.error('[avatar] lookup failed for', idn.tgId, ':', e && e.message);
      res.status(502).json({ error: 'could not load profile photo' });
    }
  }));

  return router;
}

module.exports = { createRouter, ASSETS };
