// In-memory store implementing the same async interface as the Postgres store.
// Used ONLY when DATABASE_URL is not set (local smoke tests). It is NOT a
// production store: all data is lost on restart.
const { D } = require('./money');

function createMemoryStore() {
  const accounts = new Map(); // uid -> { uid, created_at }
  const balances = new Map(); // uid -> Map(asset -> Decimal-string)
  const orders = new Map(); // id -> order
  const trades = []; // array, newest last
  const positions = new Map(); // id -> position
  const audits = [];
  const ledger = [];
  const snaps = new Map(); // uid -> [{t, v}]
  const extra = {};
  let orderSeq = 1;
  let tradeSeq = 1;
  let positionSeq = 1;

  const now = () => new Date().toISOString();

  function balMap(uid) {
    if (!balances.has(uid)) balances.set(uid, new Map());
    return balances.get(uid);
  }

  const insufficient = (asset) => Object.assign(new Error(`Insufficient ${asset} balance`), { code: 'INSUFFICIENT', asset });

  // Synchronous record creators: the atomic operations below must not yield
  // (`await`) between checking funds and applying the change.
  function newOrder(o) {
    const id = orderSeq++;
    const order = {
      id,
      uid: o.uid,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      price: o.price ?? null,
      qty: o.qty,
      filled_qty: '0',
      status: 'open',
      locked_asset: o.locked_asset ?? null,
      locked_amount: o.locked_amount ?? null,
      created_at: now(),
      updated_at: now(),
    };
    orders.set(id, order);
    return { ...order };
  }
  function newPosition(p) {
    const id = positionSeq++;
    const pos = {
      id,
      uid: p.uid,
      symbol: p.symbol,
      side: p.side,
      leverage: p.leverage,
      entry_price: p.entry_price,
      qty: p.qty,
      margin: p.margin,
      liquidation_price: p.liquidation_price,
      tp_price: p.tp_price ?? null,
      sl_price: p.sl_price ?? null,
      close_reason: null,
      status: 'open',
      realized_pnl: null,
      created_at: now(),
      closed_at: null,
    };
    positions.set(id, pos);
    return { ...pos };
  }

  // ---- atomic operations -------------------------------------------------
  // Each of these is ONE all-or-nothing unit (the Postgres store runs the
  // same unit in a single transaction). No `await` appears between the
  // check and the write, so they are atomic in this single-threaded store too.
  // Every balance change is also written to the ledger (kind + ref).

  // Apply a balance change + ledger row. Callers validate funds first.
  function mv(uid, asset, delta, kind, ref) {
    const m = balMap(uid);
    const next = D(m.get(asset) || '0').plus(delta);
    m.set(asset, next.toString());
    ledger.push({ id: ledger.length + 1, uid, asset, delta: D(delta).toString(), balance_after: next.toString(), kind, ref: ref == null ? null : String(ref), created_at: now() });
    return next;
  }
  const has = (uid, asset, need) => D(balMap(uid).get(asset) || '0').gte(need);

  function _trade(t) {
    const id = tradeSeq++;
    const trade = { id, pnl: null, ...t, created_at: now() };
    trades.push(trade);
    return { ...trade };
  }
  async function marketSpot({ uid, symbol, side, base, qty, price, fee, total }) {
    const debitAsset = side === 'buy' ? 'USDT' : base;
    const debit = side === 'buy' ? D(total).plus(fee) : D(qty);
    if (!has(uid, debitAsset, debit)) throw insufficient(debitAsset);
    const trade = _trade({ uid, symbol, side, price, qty, fee, total });
    mv(uid, debitAsset, debit.neg(), side === 'buy' ? 'spot_buy' : 'spot_sell', trade.id);
    if (side === 'buy') mv(uid, base, D(qty), 'spot_buy', trade.id);
    else mv(uid, 'USDT', D(total).minus(fee), 'spot_sell', trade.id);
    return trade;
  }

  async function placeLimitOrder({ uid, symbol, side, price, qty, lockAsset, lockAmount }) {
    if (!has(uid, lockAsset, lockAmount)) throw insufficient(lockAsset);
    const order = newOrder({
      uid, symbol, side, type: 'limit', price, qty,
      locked_asset: lockAsset, locked_amount: String(lockAmount),
    });
    mv(uid, lockAsset, D(lockAmount).neg(), 'limit_lock', order.id);
    return order;
  }

  // Fill an OPEN limit order exactly once. Returns the trade, or null when
  // the order was already filled/cancelled by someone else.
  async function fillLimitOrder(id, { creditAsset, creditAmount, trade }) {
    const o = orders.get(Number(id));
    if (!o || o.status !== 'open') return null;
    o.status = 'filled';
    o.filled_qty = o.qty;
    o.updated_at = now();
    mv(o.uid, creditAsset, D(creditAmount), 'limit_fill', o.id);
    return _trade({ uid: o.uid, ...trade });
  }

  // Cancel an OPEN order and refund what it locked. null = not open.
  async function cancelSpotOrder(uid, id) {
    const o = orders.get(Number(id));
    if (!o || o.uid !== uid || o.status !== 'open') return null;
    o.status = 'cancelled';
    o.updated_at = now();
    if (o.locked_asset && o.locked_amount) mv(uid, o.locked_asset, D(o.locked_amount), 'limit_refund', o.id);
    return { ...o };
  }

  async function openFutures({ cost, ...p }) {
    if (!has(p.uid, 'USDT', cost)) throw insufficient('USDT');
    const pos = newPosition(p);
    mv(p.uid, 'USDT', D(cost).neg(), 'futures_open', pos.id);
    return pos;
  }

  // Set / clear take-profit and stop-loss on an OPEN position (null clears).
  async function setProtection(uid, id, tp, sl) {
    const p = positions.get(Number(id));
    if (!p || p.uid !== uid || p.status !== 'open') return null;
    p.tp_price = tp == null ? null : String(tp);
    p.sl_price = sl == null ? null : String(sl);
    return { ...p };
  }

  // Close/liquidate an OPEN position exactly once; credits the trader and
  // records the closing trade. Returns { position, trade } or null.
  async function settlePosition(id, { uid, status, reason, credit, realized, trade }) {
    const p = positions.get(Number(id));
    if (!p || p.status !== 'open' || (uid && p.uid !== uid)) return null;
    p.status = status;
    p.close_reason = reason || status;
    p.realized_pnl = String(realized);
    p.close_price = trade && trade.price != null ? String(trade.price) : null;
    p.closed_at = now();
    if (D(credit).gt(0)) mv(p.uid, 'USDT', D(credit), status === 'liquidated' ? 'liquidation' : 'futures_close', p.id);
    const t = _trade({ uid: p.uid, ...trade });
    return { position: { ...p }, trade: t };
  }

  async function adminCredit(uid, asset, amount, actor, note) {
    await store.ensureAccount(uid);
    const neg = D(amount).isNegative();
    if (neg && !has(uid, asset, D(amount).neg())) throw insufficient(asset);
    const balance = mv(uid, asset, D(amount), neg ? 'admin_debit' : 'admin_credit', actor || null);
    audit(actor, neg ? 'debit' : 'credit', { uid, asset, amount: D(amount).abs().toString(), balance: balance.toString(), note: note || null });
    return balance.toString();
  }

  async function setFrozen(uid, frozen, reason, actor) {
    const a = accounts.get(uid);
    if (!a) return null;
    a.frozen = !!frozen;
    a.frozen_reason = frozen ? (reason || null) : null;
    audit(actor, frozen ? 'freeze' : 'unfreeze', { uid, reason: reason || null });
    return { uid, frozen: a.frozen, frozen_reason: a.frozen_reason };
  }


  // ---- v3.4: prefs + price alerts ----
  const NOTIFY_DEFAULT = { fills: true, protect: true, liq_warn: true, price_alerts: true };
  const prefsMap = new Map(); // uid -> { favorites, notify }
  const alertsMap = new Map(); // id -> alert
  let alertSeq = 1;
  async function getPrefs(uid) {
    const p = prefsMap.get(uid) || { favorites: [], notify: {} };
    return { favorites: [...p.favorites], notify: { ...NOTIFY_DEFAULT, ...p.notify }, lang: p.lang || 'en', lb_hidden: !!p.lb_hidden };
  }
  async function setPrefs(uid, patch) {
    if (!accounts.has(uid)) return null;
    const cur = prefsMap.get(uid) || { favorites: [], notify: {} };
    const next = {
      favorites: patch.favorites ? [...patch.favorites] : cur.favorites,
      notify: patch.notify ? { ...cur.notify, ...patch.notify } : cur.notify,
      lang: patch.lang || cur.lang || 'en',
      lb_hidden: typeof patch.lb_hidden === 'boolean' ? patch.lb_hidden : !!cur.lb_hidden,
    };
    prefsMap.set(uid, next);
    return getPrefs(uid);
  }
  // v3.6: closed futures stats per user over the last N days (the route
  // ranks/filters; the store only aggregates). Frozen + hidden flags are
  // returned so the caller can exclude them but still show a user their own row.
  async function leaderboardRows(days) {
    const since = Date.now() - days * 86400000;
    const by = new Map();
    for (const p of positions.values()) {
      if (p.status === 'open' || !p.closed_at || Date.parse(p.closed_at) < since) continue;
      const r = by.get(p.uid) || { uid: p.uid, pnl: D(0), margin: D(0), trades: 0 };
      r.pnl = r.pnl.plus(p.realized_pnl || 0); r.margin = r.margin.plus(p.margin || 0); r.trades += 1;
      by.set(p.uid, r);
    }
    return [...by.values()].map((r) => {
      const a = accounts.get(r.uid) || {}; const pr = prefsMap.get(r.uid) || {};
      return { uid: r.uid, pnl: r.pnl.toString(), margin: r.margin.toString(), trades: r.trades, frozen: !!a.frozen, hidden: !!pr.lb_hidden };
    });
  }
  // v3.6: raw facts for achievements (the route turns them into badges).
  async function achievementStats(uid) {
    const mine = trades.filter((t) => t.uid === uid);
    const days = [...new Set(mine.map((t) => String(t.created_at).slice(0, 10)))].sort();
    const closed = [...positions.values()].filter((p) => p.uid === uid && p.status !== 'open');
    const liq = closed.filter((p) => p.status === 'liquidated').map((p) => p.closed_at).sort();
    const liquidatedAt = liq.length ? liq[0] : null;
    return {
      trades: mine.length, days,
      symbols: new Set(mine.map((t) => t.symbol)).size,
      profit_closes: closed.filter((p) => D(p.realized_pnl || 0).gt(0)).length,
      liquidated_at: liquidatedAt,
      trades_after_liq: liquidatedAt ? mine.filter((t) => Date.parse(t.created_at) > Date.parse(liquidatedAt)).length : 0,
    };
  }
  async function createAlert(uid, { symbol, direction, price }, maxActive) {
    if (!accounts.has(uid)) return null;
    let n = 0;
    for (const a of alertsMap.values()) if (a.uid === uid && a.status === 'active') n++;
    if (n >= maxActive) throw Object.assign(new Error('Too many active alerts'), { code: 'LIMIT' });
    const a = { id: alertSeq++, uid, symbol, direction, price: String(price), status: 'active', created_at: now(), triggered_at: null, triggered_price: null };
    alertsMap.set(a.id, a);
    return { ...a };
  }
  async function listAlerts(uid, recent = 10) {
    const all = [...alertsMap.values()].filter((a) => a.uid === uid && a.status !== 'cancelled').sort((x, y) => y.id - x.id);
    const active = all.filter((a) => a.status === 'active');
    const done = all.filter((a) => a.status === 'triggered').slice(0, recent);
    return [...active, ...done].map((a) => ({ ...a }));
  }
  async function cancelAlert(uid, id) {
    const a = alertsMap.get(Number(id));
    if (!a || a.uid !== uid || a.status !== 'active') return false;
    a.status = 'cancelled';
    return true;
  }
  async function listActiveAlerts() {
    return [...alertsMap.values()].filter((a) => a.status === 'active').map((a) => ({ ...a }));
  }
  async function triggerAlert(id, price) {
    const a = alertsMap.get(Number(id));
    if (!a || a.status !== 'active') return null;
    a.status = 'triggered'; a.triggered_at = now(); a.triggered_price = String(price);
    return { ...a };
  }

  const userMeta = new Map(); // uid -> { tags, note, updated_by, updated_at }
  async function getUserMeta(uid) {
    return { ...(userMeta.get(uid) || { tags: [], note: null, updated_by: null, updated_at: null }) };
  }
  async function setUserMeta(uid, { tags, note }, actor) {
    if (!accounts.has(uid)) return null;
    const m = { tags: [...tags], note: note || null, updated_by: actor || null, updated_at: now() };
    userMeta.set(uid, m);
    audit(actor, 'user_meta', { uid, tags: m.tags, note: m.note ? m.note.slice(0, 80) : null });
    return { ...m };
  }
  async function listUserMeta() {
    const out = {};
    for (const [uid, m] of userMeta) if (m.tags.length || m.note) out[uid] = { tags: [...m.tags], note: m.note };
    return out;
  }

  async function auditLog(limit = 100) {
    return audits.slice(-limit).reverse().map((a, i) => ({ id: audits.length - i, actor: a.actor, action: a.action, detail: a.detail, created_at: a.at }));
  }

  async function getLedger(uid, limit = 50, asset) {
    return ledger.filter((l) => l.uid === uid && (!asset || l.asset === asset)).slice(-limit).reverse().map((l) => ({ ...l }));
  }

  async function snapshotIfDue(uid, value, minGapMs = 300000) {
    const list = snaps.get(uid) || [];
    const last = list[list.length - 1];
    if (last && Date.now() - last.t < minGapMs) return false;
    list.push({ t: Date.now(), v: String(value) });
    if (list.length > 5000) list.shift();
    snaps.set(uid, list);
    return true;
  }
  async function getSnapshots(uid, sinceMs) {
    return (snaps.get(uid) || []).filter((x) => x.t >= sinceMs).map((x) => ({ ts: new Date(x.t).toISOString(), value: x.v }));
  }

  async function listUsersSummary(limit = 2000) {
    const out = [];
    for (const a of [...accounts.values()].sort((x, y) => (x.created_at < y.created_at ? 1 : -1)).slice(0, limit)) {
      const mine = trades.filter((t) => t.uid === a.uid);
      const open = [...positions.values()].filter((p) => p.status === 'open' && p.uid === a.uid);
      const lockedOrders = {};
      for (const o of orders.values()) if (o.uid === a.uid && o.status === 'open' && o.locked_asset) lockedOrders[o.locked_asset] = D(lockedOrders[o.locked_asset] || 0).plus(o.locked_amount).toString();
      out.push({
        locked_orders: lockedOrders,
        uid: a.uid, created_at: a.created_at, frozen: !!a.frozen,
        balances: await store.getBalances(a.uid),
        open_positions: open.length,
        locked_margin: open.reduce((s, p) => s.plus(p.margin), D(0)).toString(),
        trades: mine.length,
        last_trade_at: mine.length ? mine[mine.length - 1].created_at : null,
      });
    }
    return out;
  }

  async function overview() {
    const day = Date.now() - 86400e3, week = Date.now() - 7 * 86400e3;
    const t24 = trades.filter((t) => Date.parse(t.created_at) > day);
    const open = [...positions.values()].filter((p) => p.status === 'open');
    let usdt = D(0);
    for (const m of balances.values()) if (m.get('USDT')) usdt = usdt.plus(m.get('USDT'));
    const all = [...accounts.values()];
    return {
      users: all.length,
      new_users_24h: all.filter((a) => Date.parse(a.created_at) > day).length,
      new_users_7d: all.filter((a) => Date.parse(a.created_at) > week).length,
      frozen_users: all.filter((a) => a.frozen).length,
      active_users_24h: new Set(t24.map((t) => t.uid)).size,
      total_usdt_balances: usdt.toString(),
      open_positions: open.length,
      open_notional: open.reduce((s, p) => s.plus(D(p.qty).mul(p.entry_price)), D(0)).toString(),
      locked_margin: open.reduce((s, p) => s.plus(p.margin), D(0)).toString(),
      open_orders: [...orders.values()].filter((o) => o.status === 'open').length,
      total_trades: trades.length,
      trades_24h: t24.length,
      volume_24h: t24.reduce((s, t) => s.plus(t.total || 0), D(0)).toString(),
      fees_24h: t24.reduce((s, t) => s.plus(t.fee || 0), D(0)).toString(),
      liquidations_24h: [...positions.values()].filter((p) => p.status === 'liquidated' && Date.parse(p.closed_at) > day).length,
    };
  }

  // Per-day numbers for the admin trend chart (UTC days, oldest first, no gaps).
  async function trends(days = 30) {
    const out = [];
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    for (let i = days - 1; i >= 0; i--) {
      const d0 = today.getTime() - i * 86400e3, d1 = d0 + 86400e3;
      const inDay = (iso) => { const t = Date.parse(iso); return t >= d0 && t < d1; };
      const ts = trades.filter((t) => inDay(t.created_at));
      out.push({
        day: new Date(d0).toISOString().slice(0, 10),
        new_users: [...accounts.values()].filter((a) => inDay(a.created_at)).length,
        trades: ts.length,
        volume: ts.reduce((s, t) => s.plus(t.total || 0), D(0)).toString(),
        active_users: new Set(ts.map((t) => t.uid)).size,
      });
    }
    return out;
  }

  async function audit(actor, action, detail) { audits.push({ at: now(), actor, action, detail }); if (audits.length > 500) audits.shift(); }
  Object.assign(extra, { getPrefs, setPrefs, leaderboardRows, achievementStats, createAlert, listAlerts, cancelAlert, listActiveAlerts, triggerAlert, getUserMeta, setUserMeta, listUserMeta, setFrozen, auditLog, marketSpot, placeLimitOrder, fillLimitOrder, cancelSpotOrder, openFutures, setProtection, settlePosition, adminCredit, getLedger, snapshotIfDue, getSnapshots, listUsersSummary, overview, trends, audit, async ping() { return true; }, async close() {} });


  const store = {
    mode: 'memory',
    async init() { /* nothing to do */ },

    async ensureAccount(uid) {
      if (!accounts.has(uid)) accounts.set(uid, { uid, created_at: now() });
      return accounts.get(uid);
    },

    async getAccount(uid) {
      return accounts.get(uid) || null;
    },

    async listAccounts() {
      return [...accounts.values()].map((a) => ({ ...a }));
    },

    async countTrades(uid) {
      return trades.filter((t) => !uid || t.uid === uid).length;
    },

    async getBalances(uid) {
      const out = {};
      for (const [asset, amount] of balMap(uid)) out[asset] = amount;
      return out;
    },

    // delta is a decimal string, may be negative. Throws if result < 0.
    async adjustBalance(uid, asset, delta) {
      if (!has(uid, asset, D(delta).isNegative() ? D(delta).neg() : 0)) throw insufficient(asset);
      return mv(uid, asset, D(delta), 'adjust').toString();
    },


    async createSpotOrder(o) { return newOrder(o); },

    async getSpotOrder(id) {
      const o = orders.get(Number(id));
      return o ? { ...o } : null;
    },

    async getOpenSpotOrders(uid, symbol) {
      return [...orders.values()]
        .filter((o) => o.status === 'open' && (!uid || o.uid === uid) && (!symbol || o.symbol === symbol))
        .sort((a, b) => b.id - a.id)
        .map((o) => ({ ...o }));
    },

    async listOpenLimitOrders() {
      return [...orders.values()]
        .filter((o) => o.status === 'open' && o.type === 'limit')
        .sort((a, b) => a.id - b.id)
        .map((o) => ({ ...o }));
    },

    async recordTrade(t) {
      const id = tradeSeq++;
      const trade = { id, ...t, created_at: now() };
      trades.push(trade);
      return { ...trade };
    },

    async getTrades(uid, symbol, limit = 50) {
      return trades
        .filter((t) => (!uid || t.uid === uid) && (!symbol || t.symbol === symbol))
        .slice(-limit)
        .reverse()
        .map((t) => ({ ...t }));
    },

    async createPosition(p) { return newPosition(p); },

    async getPosition(id) {
      const p = positions.get(Number(id));
      return p ? { ...p } : null;
    },

    async getOpenPositions(uid) {
      return [...positions.values()]
        .filter((p) => p.status === 'open' && (!uid || p.uid === uid))
        .sort((a, b) => b.id - a.id)
        .map((p) => ({ ...p }));
    },

    async getClosedPositions(uid, limit = 20) {
      return [...positions.values()]
        .filter((p) => p.status !== 'open' && (!uid || p.uid === uid))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map((p) => ({ ...p }));
    },

    async listOpenPositions() {
      return [...positions.values()]
        .filter((p) => p.status === 'open')
        .map((p) => ({ ...p }));
    },
  };
  return Object.assign(store, extra);
}

module.exports = createMemoryStore;
