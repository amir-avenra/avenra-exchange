// Postgres store (primary store). Amounts are NUMERIC in the DB and come back
// from `pg` as strings — never converted to JS floats.
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { D } = require('./money');

function createPgStore(databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl, max: 10,
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
  });

  async function init() {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    await pool.query(schema);
  }

  // Runs fn(client) inside a transaction.
  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
      throw err;
    } finally {
      client.release();
    }
  }

  // Balance change INSIDE an open transaction. Locks the row; throws
  // INSUFFICIENT when the result would be negative.
  async function adjustTx(client, uid, asset, delta, kind = 'adjust', ref = null) {
    await client.query(
      'INSERT INTO balances (uid, asset, amount) VALUES ($1, $2, 0) ON CONFLICT (uid, asset) DO NOTHING', [uid, asset]);
    const { rows } = await client.query(
      'SELECT amount FROM balances WHERE uid = $1 AND asset = $2 FOR UPDATE', [uid, asset]);
    const next = D(rows[0].amount).plus(D(delta));
    if (next.isNegative()) {
      throw Object.assign(new Error(`Insufficient ${asset} balance`), { code: 'INSUFFICIENT', asset });
    }
    await client.query('UPDATE balances SET amount = $3, updated_at = now() WHERE uid = $1 AND asset = $2', [uid, asset, next.toString()]);
    await client.query('INSERT INTO ledger (uid, asset, delta, balance_after, kind, ref) VALUES ($1,$2,$3,$4,$5,$6)',
      [uid, asset, D(delta).toString(), next.toString(), kind, ref == null ? null : String(ref)]);
    return next.toString();
  }

  async function insertTrade(client, t) {
    const { rows } = await client.query(
      `INSERT INTO trades (uid, symbol, side, price, qty, fee, total, pnl)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [t.uid, t.symbol, t.side, t.price, t.qty, t.fee, t.total, t.pnl == null ? null : t.pnl]);
    return rows[0];
  }

  return {
    mode: 'postgres',
    init,

    async ensureAccount(uid) {
      const { rows } = await pool.query(
        'INSERT INTO accounts (uid) VALUES ($1) ON CONFLICT (uid) DO NOTHING RETURNING uid, created_at',
        [uid]
      );
      if (rows.length) return rows[0];
      const existing = await pool.query('SELECT uid, created_at FROM accounts WHERE uid = $1', [uid]);
      return existing.rows[0];
    },

    async getAccount(uid) {
      const { rows } = await pool.query('SELECT uid, created_at, frozen, frozen_reason FROM accounts WHERE uid = $1', [uid]);
      return rows[0] || null;
    },

    async listAccounts() {
      const { rows } = await pool.query('SELECT uid, created_at FROM accounts ORDER BY created_at DESC LIMIT 500');
      return rows;
    },

    async countTrades(uid) {
      const params = [];
      let sql = 'SELECT COUNT(*)::int AS n FROM trades WHERE 1=1';
      if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
      const { rows } = await pool.query(sql, params);
      return rows[0].n;
    },

    async getBalances(uid) {
      const { rows } = await pool.query('SELECT asset, amount FROM balances WHERE uid = $1', [uid]);
      const out = {};
      for (const r of rows) out[r.asset] = r.amount;
      return out;
    },

    // delta is a decimal string, may be negative. Throws if result < 0.
    // Uses SELECT ... FOR UPDATE so concurrent adjustments can't overdraw.
    async adjustBalance(uid, asset, delta) {
      return withTx((c) => adjustTx(c, uid, asset, D(delta)));
    },


    // ---- atomic operations -------------------------------------------------
    // Each is ONE transaction: either everything applies or nothing does.
    // Rows are locked (FOR UPDATE / status-guarded UPDATE) so two requests —
    // or a request racing the engine loop — can never both spend the same
    // funds, fill the same order twice, or close the same position twice.

    async marketSpot({ uid, symbol, side, base, qty, price, fee, total }) {
      return withTx(async (c) => {
        const kind = side === 'buy' ? 'spot_buy' : 'spot_sell';
        const trade = await insertTrade(c, { uid, symbol, side, price, qty, fee, total });
        const debitAsset = side === 'buy' ? 'USDT' : base;
        const debit = side === 'buy' ? D(total).plus(fee) : D(qty);
        await adjustTx(c, uid, debitAsset, debit.neg(), kind, trade.id);
        const creditAsset = side === 'buy' ? base : 'USDT';
        const credit = side === 'buy' ? D(qty) : D(total).minus(fee);
        await adjustTx(c, uid, creditAsset, credit, kind, trade.id);
        return trade;
      });
    },

    async placeLimitOrder({ uid, symbol, side, price, qty, lockAsset, lockAmount }) {
      return withTx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO spot_orders (uid, symbol, side, type, price, qty, locked_asset, locked_amount)
           VALUES ($1,$2,$3,'limit',$4,$5,$6,$7) RETURNING *`,
          [uid, symbol, side, price, qty, lockAsset, String(lockAmount)]
        );
        await adjustTx(c, uid, lockAsset, D(lockAmount).neg(), 'limit_lock', rows[0].id);
        return rows[0];
      });
    },

    // Fill an OPEN limit order exactly once (null if it is no longer open).
    async fillLimitOrder(id, { creditAsset, creditAmount, trade }) {
      return withTx(async (c) => {
        const { rows } = await c.query(
          `UPDATE spot_orders SET status='filled', filled_qty = qty, updated_at = now()
           WHERE id = $1 AND status = 'open' AND type = 'limit' RETURNING uid`,
          [id]
        );
        if (!rows.length) return null;
        const uid = rows[0].uid;
        await adjustTx(c, uid, creditAsset, D(creditAmount), 'limit_fill', id);
        return insertTrade(c, { uid, ...trade });
      });
    },

    async cancelSpotOrder(uid, id) {
      return withTx(async (c) => {
        const { rows } = await c.query(
          `UPDATE spot_orders SET status='cancelled', updated_at = now()
           WHERE id = $1 AND uid = $2 AND status = 'open' RETURNING *`,
          [id, uid]
        );
        if (!rows.length) return null;
        const o = rows[0];
        if (o.locked_asset && o.locked_amount) await adjustTx(c, uid, o.locked_asset, D(o.locked_amount), 'limit_refund', o.id);
        return o;
      });
    },

    async openFutures({ cost, ...p }) {
      return withTx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO futures_positions (uid, symbol, side, leverage, entry_price, qty, margin, liquidation_price, tp_price, sl_price)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [p.uid, p.symbol, p.side, p.leverage, p.entry_price, p.qty, p.margin, p.liquidation_price, p.tp_price ?? null, p.sl_price ?? null]
        );
        await adjustTx(c, p.uid, 'USDT', D(cost).neg(), 'futures_open', rows[0].id);
        return rows[0];
      });
    },

    // Close/liquidate an OPEN position exactly once.
    async settlePosition(id, { uid, status, reason, credit, realized, trade }) {
      return withTx(async (c) => {
        const params = [id, status, String(realized), reason || status, trade && trade.price != null ? String(trade.price) : null];
        let sql = `UPDATE futures_positions SET status = $2, realized_pnl = $3, close_reason = $4, close_price = $5, closed_at = now()
                   WHERE id = $1 AND status = 'open'`;
        if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
        const { rows } = await c.query(sql + ' RETURNING *', params);
        if (!rows.length) return null;
        const pos = rows[0];
        if (D(credit).gt(0)) await adjustTx(c, pos.uid, 'USDT', D(credit), status === 'liquidated' ? 'liquidation' : 'futures_close', pos.id);
        const t = await insertTrade(c, { uid: pos.uid, ...trade });
        return { position: pos, trade: t };
      });
    },

    // Signed admin adjustment (negative = debit). Money, ledger row and audit
    // row commit together or not at all; a debit below zero throws INSUFFICIENT.
    async adminCredit(uid, asset, amount, actor, note) {
      return withTx(async (c) => {
        await c.query('INSERT INTO accounts (uid) VALUES ($1) ON CONFLICT (uid) DO NOTHING', [uid]);
        const neg = D(amount).isNegative();
        const balance = await adjustTx(c, uid, asset, D(amount), neg ? 'admin_debit' : 'admin_credit', actor || null);
        await c.query('INSERT INTO admin_audit (actor, action, detail) VALUES ($1,$2,$3)',
          [actor, neg ? 'debit' : 'credit', JSON.stringify({ uid, asset, amount: D(amount).abs().toString(), balance, note: note || null })]);
        return balance;
      });
    },

    async setFrozen(uid, frozen, reason, actor) {
      return withTx(async (c) => {
        const { rows } = await c.query(
          'UPDATE accounts SET frozen = $2, frozen_reason = $3 WHERE uid = $1 RETURNING uid, frozen, frozen_reason',
          [uid, !!frozen, frozen ? (reason || null) : null]);
        if (!rows.length) return null;
        await c.query('INSERT INTO admin_audit (actor, action, detail) VALUES ($1,$2,$3)',
          [actor, frozen ? 'freeze' : 'unfreeze', JSON.stringify({ uid, reason: reason || null })]);
        return rows[0];
      });
    },

    // ---- v3.4: prefs + price alerts ----
    async getPrefs(uid) {
      const { rows } = await pool.query('SELECT favorites, notify, lang, lb_hidden FROM user_prefs WHERE uid = $1', [uid]);
      const r = rows[0] || { favorites: [], notify: {}, lang: 'en', lb_hidden: false };
      return { favorites: r.favorites, notify: { fills: true, protect: true, liq_warn: true, price_alerts: true, ...r.notify }, lang: r.lang, lb_hidden: !!r.lb_hidden };
    },
    async setPrefs(uid, patch) {
      const ok = await pool.query('SELECT 1 FROM accounts WHERE uid = $1', [uid]);
      if (!ok.rows.length) return null;
      await pool.query(
        `INSERT INTO user_prefs (uid, favorites, notify, lang, lb_hidden) VALUES ($1, COALESCE($2::text[], '{}'), COALESCE($3::jsonb, '{}'::jsonb), COALESCE($4, 'en'), COALESCE($5, false))
         ON CONFLICT (uid) DO UPDATE SET
           favorites = COALESCE($2::text[], user_prefs.favorites),
           notify = user_prefs.notify || COALESCE($3::jsonb, '{}'::jsonb),
           lang = COALESCE($4, user_prefs.lang),
           lb_hidden = COALESCE($5, user_prefs.lb_hidden),
           updated_at = now()`,
        [uid, patch.favorites || null, patch.notify ? JSON.stringify(patch.notify) : null, patch.lang || null, typeof patch.lb_hidden === 'boolean' ? patch.lb_hidden : null]);
      const { rows } = await pool.query('SELECT favorites, notify, lang, lb_hidden FROM user_prefs WHERE uid = $1', [uid]);
      return { favorites: rows[0].favorites, notify: { fills: true, protect: true, liq_warn: true, price_alerts: true, ...rows[0].notify }, lang: rows[0].lang, lb_hidden: !!rows[0].lb_hidden };
    },
    // v3.6: per-user closed-futures aggregates over the last N days.
    async leaderboardRows(days) {
      const { rows } = await pool.query(
        `SELECT f.uid, COALESCE(SUM(f.realized_pnl),0)::text AS pnl, COALESCE(SUM(f.margin),0)::text AS margin,
                COUNT(*)::int AS trades, COALESCE(a.frozen,false) AS frozen, COALESCE(p.lb_hidden,false) AS hidden
         FROM futures_positions f
         JOIN accounts a ON a.uid = f.uid
         LEFT JOIN user_prefs p ON p.uid = f.uid
         WHERE f.status <> 'open' AND f.closed_at >= now() - ($1::int * interval '1 day')
         GROUP BY f.uid, a.frozen, p.lb_hidden`, [days]);
      return rows;
    },
    // v3.6: raw facts for achievements.
    async achievementStats(uid) {
      const t = await pool.query(
        `SELECT COUNT(*)::int AS trades, COUNT(DISTINCT symbol)::int AS symbols,
                COALESCE(array_agg(DISTINCT to_char(created_at AT TIME ZONE 'utc','YYYY-MM-DD')), '{}') AS days
         FROM trades WHERE uid = $1`, [uid]);
      const f = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE realized_pnl > 0)::int AS wins,
                MIN(closed_at) FILTER (WHERE status = 'liquidated') AS liq
         FROM futures_positions WHERE uid = $1 AND status <> 'open'`, [uid]);
      const liq = f.rows[0].liq || null;
      let after = 0;
      if (liq) after = (await pool.query('SELECT COUNT(*)::int AS n FROM trades WHERE uid = $1 AND created_at > $2', [uid, liq])).rows[0].n;
      return {
        trades: t.rows[0].trades, symbols: t.rows[0].symbols, days: [...t.rows[0].days].sort(),
        profit_closes: f.rows[0].wins, liquidated_at: liq ? new Date(liq).toISOString() : null, trades_after_liq: after,
      };
    },
    async createAlert(uid, { symbol, direction, price }, maxActive) {
      return withTx(async (c) => {
        const ok = await c.query('SELECT 1 FROM accounts WHERE uid = $1 FOR UPDATE', [uid]);
        if (!ok.rows.length) return null;
        const n = await c.query("SELECT count(*)::int AS n FROM price_alerts WHERE uid = $1 AND status = 'active'", [uid]);
        if (n.rows[0].n >= maxActive) throw Object.assign(new Error('Too many active alerts'), { code: 'LIMIT' });
        const { rows } = await c.query(
          'INSERT INTO price_alerts (uid, symbol, direction, price) VALUES ($1,$2,$3,$4) RETURNING *',
          [uid, symbol, direction, String(price)]);
        return rows[0];
      });
    },
    async listAlerts(uid, recent = 10) {
      const { rows } = await pool.query(
        `(SELECT * FROM price_alerts WHERE uid = $1 AND status = 'active' ORDER BY id DESC)
         UNION ALL
         (SELECT * FROM price_alerts WHERE uid = $1 AND status = 'triggered' ORDER BY id DESC LIMIT $2)`, [uid, recent]);
      return rows;
    },
    async cancelAlert(uid, id) {
      const { rowCount } = await pool.query("UPDATE price_alerts SET status = 'cancelled' WHERE id = $1 AND uid = $2 AND status = 'active'", [id, uid]);
      return rowCount > 0;
    },
    async listActiveAlerts() {
      const { rows } = await pool.query("SELECT * FROM price_alerts WHERE status = 'active'");
      return rows;
    },
    async triggerAlert(id, price) {
      const { rows } = await pool.query(
        "UPDATE price_alerts SET status = 'triggered', triggered_at = now(), triggered_price = $2 WHERE id = $1 AND status = 'active' RETURNING *",
        [id, String(price)]);
      return rows[0] || null;
    },

    // ---- admin tags + note (user_meta) ----
    async getUserMeta(uid) {
      const { rows } = await pool.query('SELECT tags, note, updated_by, updated_at FROM user_meta WHERE uid = $1', [uid]);
      return rows[0] || { tags: [], note: null, updated_by: null, updated_at: null };
    },
    async setUserMeta(uid, { tags, note }, actor) {
      return withTx(async (c) => {
        const ok = await c.query('SELECT 1 FROM accounts WHERE uid = $1', [uid]);
        if (!ok.rows.length) return null;
        const { rows } = await c.query(
          `INSERT INTO user_meta (uid, tags, note, updated_by, updated_at) VALUES ($1,$2,$3,$4, now())
           ON CONFLICT (uid) DO UPDATE SET tags = EXCLUDED.tags, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()
           RETURNING tags, note, updated_by, updated_at`, [uid, tags, note, actor || null]);
        await c.query('INSERT INTO admin_audit (actor, action, detail) VALUES ($1,$2,$3)',
          [actor, 'user_meta', JSON.stringify({ uid, tags, note: note ? note.slice(0, 80) : null })]);
        return rows[0];
      });
    },
    async listUserMeta() {
      const { rows } = await pool.query("SELECT uid, tags, note FROM user_meta WHERE cardinality(tags) > 0 OR note IS NOT NULL");
      return Object.fromEntries(rows.map((r) => [r.uid, { tags: r.tags, note: r.note }]));
    },

    async auditLog(limit = 100) {
      const { rows } = await pool.query('SELECT id, actor, action, detail, created_at FROM admin_audit ORDER BY id DESC LIMIT $1', [limit]);
      return rows;
    },

    // One query for the whole table (no N+1).
    async listUsersSummary(limit = 2000) {
      const { rows } = await pool.query(
        `SELECT a.uid, a.created_at, a.frozen,
                COALESCE((SELECT json_object_agg(b.asset, b.amount::text) FROM balances b WHERE b.uid = a.uid), '{}'::json) AS balances,
                (SELECT COUNT(*)::int FROM futures_positions p WHERE p.uid = a.uid AND p.status = 'open') AS open_positions,
                (SELECT COALESCE(SUM(p.margin),0)::text FROM futures_positions p WHERE p.uid = a.uid AND p.status = 'open') AS locked_margin,
                COALESCE((SELECT json_object_agg(l.asset, l.amt) FROM (SELECT o.locked_asset AS asset, SUM(o.locked_amount)::text AS amt FROM spot_orders o WHERE o.uid = a.uid AND o.status = 'open' AND o.locked_asset IS NOT NULL GROUP BY o.locked_asset) l), '{}'::json) AS locked_orders,
                (SELECT COUNT(*)::int FROM trades t WHERE t.uid = a.uid) AS trades,
                (SELECT MAX(t.created_at) FROM trades t WHERE t.uid = a.uid) AS last_trade_at
         FROM accounts a ORDER BY a.created_at DESC LIMIT $1`, [limit]);
      return rows;
    },

    async overview() {
      const { rows } = await pool.query(
        `SELECT (SELECT COUNT(*)::int FROM accounts) AS users,
                (SELECT COUNT(*)::int FROM accounts WHERE created_at > now() - interval '24 hours') AS new_users_24h,
                (SELECT COUNT(*)::int FROM accounts WHERE created_at > now() - interval '7 days') AS new_users_7d,
                (SELECT COUNT(*)::int FROM accounts WHERE frozen) AS frozen_users,
                (SELECT COUNT(DISTINCT uid)::int FROM trades WHERE created_at > now() - interval '24 hours') AS active_users_24h,
                (SELECT COALESCE(SUM(amount),0)::text FROM balances WHERE asset = 'USDT') AS total_usdt_balances,
                (SELECT COUNT(*)::int FROM futures_positions WHERE status = 'open') AS open_positions,
                (SELECT COALESCE(SUM(qty * entry_price),0)::text FROM futures_positions WHERE status = 'open') AS open_notional,
                (SELECT COALESCE(SUM(margin),0)::text FROM futures_positions WHERE status = 'open') AS locked_margin,
                (SELECT COUNT(*)::int FROM spot_orders WHERE status = 'open') AS open_orders,
                (SELECT COUNT(*)::int FROM trades) AS total_trades,
                (SELECT COUNT(*)::int FROM trades WHERE created_at > now() - interval '24 hours') AS trades_24h,
                (SELECT COALESCE(SUM(total),0)::text FROM trades WHERE created_at > now() - interval '24 hours') AS volume_24h,
                (SELECT COALESCE(SUM(fee),0)::text FROM trades WHERE created_at > now() - interval '24 hours') AS fees_24h,
                (SELECT COUNT(*)::int FROM futures_positions WHERE status = 'liquidated' AND closed_at > now() - interval '24 hours') AS liquidations_24h`);
      return rows[0];
    },

    async trends(days = 30) {
      const { rows } = await pool.query(
        `WITH days AS (
           SELECT generate_series((now() AT TIME ZONE 'utc')::date - ($1::int - 1), (now() AT TIME ZONE 'utc')::date, interval '1 day')::date AS day),
         u AS (SELECT (created_at AT TIME ZONE 'utc')::date AS day, COUNT(*)::int AS n
               FROM accounts WHERE created_at >= now() - (($1::int + 1) || ' days')::interval GROUP BY 1),
         t AS (SELECT (created_at AT TIME ZONE 'utc')::date AS day, COUNT(*)::int AS n,
                      COALESCE(SUM(total),0)::text AS vol, COUNT(DISTINCT uid)::int AS act
               FROM trades WHERE created_at >= now() - (($1::int + 1) || ' days')::interval GROUP BY 1)
         SELECT to_char(days.day, 'YYYY-MM-DD') AS day, COALESCE(u.n,0) AS new_users, COALESCE(t.n,0) AS trades,
                COALESCE(t.vol,'0') AS volume, COALESCE(t.act,0) AS active_users
         FROM days LEFT JOIN u USING (day) LEFT JOIN t USING (day) ORDER BY days.day`, [days]);
      return rows;
    },

    async setProtection(uid, id, tp, sl) {
      const { rows } = await pool.query(
        `UPDATE futures_positions SET tp_price = $3, sl_price = $4
         WHERE id = $1 AND uid = $2 AND status = 'open' RETURNING *`,
        [id, uid, tp == null ? null : String(tp), sl == null ? null : String(sl)]);
      return rows[0] || null;
    },

    async getLedger(uid, limit = 50, asset) {
      const params = [uid]; let sql = 'SELECT * FROM ledger WHERE uid = $1';
      if (asset) { params.push(asset); sql += ` AND asset = $${params.length}`; }
      params.push(limit);
      const { rows } = await pool.query(sql + ` ORDER BY id DESC LIMIT $${params.length}`, params);
      return rows;
    },

    // One portfolio-value point per user per minGap (idempotent under races).
    async snapshotIfDue(uid, value, minGapMs = 300000) {
      const { rowCount } = await pool.query(
        `INSERT INTO equity_snapshots (uid, value)
         SELECT $1, $2 WHERE NOT EXISTS
           (SELECT 1 FROM equity_snapshots WHERE uid = $1 AND ts > now() - ($3 || ' milliseconds')::interval)`,
        [uid, String(value), String(minGapMs)]);
      if (rowCount && Math.random() < 0.02) {
        pool.query("DELETE FROM equity_snapshots WHERE ts < now() - interval '120 days'").catch(() => {});
      }
      return rowCount > 0;
    },
    async getSnapshots(uid, sinceMs) {
      const { rows } = await pool.query(
        'SELECT ts, value::text AS value FROM equity_snapshots WHERE uid = $1 AND ts >= $2 ORDER BY ts ASC LIMIT 2000',
        [uid, new Date(sinceMs).toISOString()]);
      return rows;
    },

    async close() { await pool.end(); },

    async audit(actor, action, detail) {
      await pool.query('INSERT INTO admin_audit (actor, action, detail) VALUES ($1,$2,$3)', [actor, action, JSON.stringify(detail || {})]);
    },

    async ping() { await pool.query('SELECT 1'); return true; },

    async createSpotOrder(o) {
      const { rows } = await pool.query(
        `INSERT INTO spot_orders (uid, symbol, side, type, price, qty, locked_asset, locked_amount)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [o.uid, o.symbol, o.side, o.type, o.price ?? null, o.qty, o.locked_asset ?? null, o.locked_amount ?? null]
      );
      return rows[0];
    },

    async getSpotOrder(id) {
      const { rows } = await pool.query('SELECT * FROM spot_orders WHERE id = $1', [id]);
      return rows[0] || null;
    },

    async getOpenSpotOrders(uid, symbol) {
      const params = [];
      let sql = "SELECT * FROM spot_orders WHERE status = 'open'";
      if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
      if (symbol) { params.push(symbol); sql += ` AND symbol = $${params.length}`; }
      sql += ' ORDER BY id DESC';
      const { rows } = await pool.query(sql, params);
      return rows;
    },

    async listOpenLimitOrders() {
      const { rows } = await pool.query(
        "SELECT * FROM spot_orders WHERE status = 'open' AND type = 'limit' ORDER BY id ASC"
      );
      return rows;
    },

    async recordTrade(t) {
      const { rows } = await pool.query(
        `INSERT INTO trades (uid, symbol, side, price, qty, fee, total, pnl)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [t.uid, t.symbol, t.side, t.price, t.qty, t.fee, t.total, t.pnl == null ? null : t.pnl]
      );
      return rows[0];
    },

    async getTrades(uid, symbol, limit = 50) {
      const params = [];
      let sql = 'SELECT * FROM trades WHERE 1=1';
      if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
      if (symbol) { params.push(symbol); sql += ` AND symbol = $${params.length}`; }
      params.push(limit);
      sql += ` ORDER BY id DESC LIMIT $${params.length}`;
      const { rows } = await pool.query(sql, params);
      return rows;
    },

    async createPosition(p) {
      const { rows } = await pool.query(
        `INSERT INTO futures_positions (uid, symbol, side, leverage, entry_price, qty, margin, liquidation_price, tp_price, sl_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [p.uid, p.symbol, p.side, p.leverage, p.entry_price, p.qty, p.margin, p.liquidation_price, p.tp_price ?? null, p.sl_price ?? null]
      );
      return rows[0];
    },

    async getPosition(id) {
      const { rows } = await pool.query('SELECT * FROM futures_positions WHERE id = $1', [id]);
      return rows[0] || null;
    },

    async getOpenPositions(uid) {
      const params = [];
      let sql = "SELECT * FROM futures_positions WHERE status = 'open'";
      if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
      sql += ' ORDER BY id DESC';
      const { rows } = await pool.query(sql, params);
      return rows;
    },

    async getClosedPositions(uid, limit = 20) {
      const params = [];
      let sql = "SELECT * FROM futures_positions WHERE status <> 'open'";
      if (uid) { params.push(uid); sql += ` AND uid = $${params.length}`; }
      params.push(limit);
      sql += ` ORDER BY id DESC LIMIT $${params.length}`;
      const { rows } = await pool.query(sql, params);
      return rows;
    },

    async listOpenPositions() {
      const { rows } = await pool.query("SELECT * FROM futures_positions WHERE status = 'open'");
      return rows;
    },
  };
}

module.exports = createPgStore;
