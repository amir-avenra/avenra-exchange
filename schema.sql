-- AVENRA Exchange (simulated) — Postgres schema.
-- All money columns are NUMERIC (never float). Amounts are handled as
-- decimal strings in the app (Decimal.js) and stored exactly.
-- Run automatically on server boot (store-pg.js) or manually with psql.

CREATE TABLE IF NOT EXISTS accounts (
  uid        TEXT PRIMARY KEY,          -- 8-digit user id, e.g. '12345678'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balances (
  uid        TEXT NOT NULL REFERENCES accounts(uid),
  asset      TEXT NOT NULL,             -- USDT, BTC, ETH, BNB, SOL, XRP
  amount     NUMERIC(36, 18) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (uid, asset)
);
CREATE INDEX IF NOT EXISTS idx_balances_uid ON balances (uid);

CREATE TABLE IF NOT EXISTS spot_orders (
  id            SERIAL PRIMARY KEY,
  uid           TEXT NOT NULL REFERENCES accounts(uid),
  symbol        TEXT NOT NULL,          -- e.g. BTCUSDT
  side          TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  type          TEXT NOT NULL CHECK (type IN ('market', 'limit')),
  price         NUMERIC(36, 18),       -- limit price; NULL for market
  qty           NUMERIC(36, 18) NOT NULL,
  filled_qty    NUMERIC(36, 18) NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'cancelled')),
  locked_asset  TEXT,                   -- asset debited at placement (USDT for buys, base for sells)
  locked_amount NUMERIC(36, 18),       -- amount locked (refunded on cancel)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spot_orders_uid ON spot_orders (uid);
CREATE INDEX IF NOT EXISTS idx_spot_orders_open ON spot_orders (status, type);

CREATE TABLE IF NOT EXISTS trades (
  id         SERIAL PRIMARY KEY,
  uid        TEXT NOT NULL REFERENCES accounts(uid),
  symbol     TEXT NOT NULL,
  side       TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  price      NUMERIC(36, 18) NOT NULL,
  qty        NUMERIC(36, 18) NOT NULL,
  fee        NUMERIC(36, 18) NOT NULL DEFAULT 0,
  total      NUMERIC(36, 18) NOT NULL, -- qty * price (before fee)
  pnl        NUMERIC(36, 18),          -- realized PnL (futures close/liquidation; NULL for spot fills)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The trades table already exists on the live server (created before the
-- pnl column), so CREATE TABLE IF NOT EXISTS alone would never add it.
ALTER TABLE trades ADD COLUMN IF NOT EXISTS pnl NUMERIC(36, 18);
CREATE INDEX IF NOT EXISTS idx_trades_uid ON trades (uid);

CREATE TABLE IF NOT EXISTS futures_positions (
  id                SERIAL PRIMARY KEY,
  uid               TEXT NOT NULL REFERENCES accounts(uid),
  symbol            TEXT NOT NULL,
  side              TEXT NOT NULL CHECK (side IN ('long', 'short')),
  leverage          INTEGER NOT NULL CHECK (leverage BETWEEN 1 AND 50),
  entry_price       NUMERIC(36, 18) NOT NULL,
  qty               NUMERIC(36, 18) NOT NULL,
  margin            NUMERIC(36, 18) NOT NULL,  -- USDT locked as isolated margin
  liquidation_price NUMERIC(36, 18) NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'liquidated')),
  realized_pnl      NUMERIC(36, 18),           -- set on close/liquidation
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_futures_uid ON futures_positions (uid);
CREATE INDEX IF NOT EXISTS idx_futures_open ON futures_positions (status);

-- ---- integrity & performance (v2) ----------------------------------------
-- A balance can never be negative, even if application code has a bug.
DO $$ BEGIN
  ALTER TABLE balances ADD CONSTRAINT balances_nonneg CHECK (amount >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_trades_uid_id ON trades (uid, id DESC);
CREATE INDEX IF NOT EXISTS idx_spot_orders_uid_status ON spot_orders (uid, status);
CREATE INDEX IF NOT EXISTS idx_futures_uid_status ON futures_positions (uid, status);

-- Every admin balance change is recorded (who, what, when).
CREATE TABLE IF NOT EXISTS admin_audit (
  id         BIGSERIAL PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- v2.1: take-profit / stop-loss, ledger, portfolio history -------------
ALTER TABLE futures_positions ADD COLUMN IF NOT EXISTS tp_price NUMERIC(36, 18);
ALTER TABLE futures_positions ADD COLUMN IF NOT EXISTS sl_price NUMERIC(36, 18);
ALTER TABLE futures_positions ADD COLUMN IF NOT EXISTS close_reason TEXT; -- manual | tp | sl | liquidated

-- Double-entry-style journal: EVERY balance change, with the balance after it.
-- SUM(delta) per (uid, asset) always equals the live balance.
CREATE TABLE IF NOT EXISTS ledger (
  id            BIGSERIAL PRIMARY KEY,
  uid           TEXT NOT NULL REFERENCES accounts(uid),
  asset         TEXT NOT NULL,
  delta         NUMERIC(36, 18) NOT NULL,
  balance_after NUMERIC(36, 18) NOT NULL,
  kind          TEXT NOT NULL,   -- spot_buy spot_sell limit_lock limit_fill limit_refund futures_open futures_close liquidation admin_credit adjust
  ref           TEXT,            -- trade / order / position id, or admin uid
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_uid_id ON ledger (uid, id DESC);

CREATE TABLE IF NOT EXISTS equity_snapshots (
  id    BIGSERIAL PRIMARY KEY,
  uid   TEXT NOT NULL REFERENCES accounts(uid),
  value NUMERIC(36, 18) NOT NULL,
  ts    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_equity_uid_ts ON equity_snapshots (uid, ts);

-- Balances that existed before the ledger get one 'opening' entry so the
-- journal reconciles from day one.
INSERT INTO ledger (uid, asset, delta, balance_after, kind)
SELECT b.uid, b.asset, b.amount, b.amount, 'opening' FROM balances b
WHERE b.amount <> 0 AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.uid = b.uid AND l.asset = b.asset);

-- ---- v3: admin controls -----------------------------------------------------
-- A frozen account cannot open positions or place orders (it can still close
-- positions and cancel orders, so a freeze never traps a user in a risky trade).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS frozen BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS frozen_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_audit_id ON admin_audit (id DESC);
CREATE INDEX IF NOT EXISTS idx_trades_created ON trades (created_at DESC);

-- ---- v3.3: admin tags + private note per user -----------------------------------
CREATE TABLE IF NOT EXISTS user_meta (
  uid        TEXT PRIMARY KEY REFERENCES accounts(uid) ON DELETE CASCADE,
  tags       TEXT[] NOT NULL DEFAULT '{}',
  note       TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_meta_tags ON user_meta USING GIN (tags);

-- ---- v3.3: exit price on closed positions (for the share card) -------------------
ALTER TABLE futures_positions ADD COLUMN IF NOT EXISTS close_price NUMERIC(36,18);

-- ---- v3.4: server-side preferences (favorites, notification toggles) + price alerts ----
CREATE TABLE IF NOT EXISTS user_prefs (
  uid        TEXT PRIMARY KEY REFERENCES accounts(uid) ON DELETE CASCADE,
  favorites  TEXT[] NOT NULL DEFAULT '{}',
  notify     JSONB  NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS price_alerts (
  id              BIGSERIAL PRIMARY KEY,
  uid             TEXT NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  symbol          TEXT NOT NULL,
  direction       TEXT NOT NULL CHECK (direction IN ('above','below')),
  price           NUMERIC(36,18) NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','triggered','cancelled')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  triggered_at    TIMESTAMPTZ,
  triggered_price NUMERIC(36,18)
);
CREATE INDEX IF NOT EXISTS idx_price_alerts_active ON price_alerts (status, symbol) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_price_alerts_uid ON price_alerts (uid, id DESC);

-- ---- v3.5: language of Telegram messages sent to the user ('en' | 'fa') ----
ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS lang TEXT NOT NULL DEFAULT 'en';

-- v3.6: leaderboard opt-out (aliases only; users can hide themselves)
ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS lb_hidden BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_futures_closed_at ON futures_positions (closed_at) WHERE status <> 'open';
