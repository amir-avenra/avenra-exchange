# AVENRA Exchange

Spot + USDT-margined futures, live Binance market data, manual admin-credited balances.

## Features

- **5 pairs:** BTC/USDT, ETH/USDT, BNB/USDT, SOL/USDT, XRP/USDT
- **Live chart** (lightweight-charts via CDN): MA5/MA10/MA30, volume panel,
  toggleable MACD, timeframes 1m / 5m / 15m / 30m / 1h / 4h / 1d
- **Real order book + recent trades** from Binance public streams
- **Spot:** Market & Limit orders, 0% fee (KCEX), open orders with cancel, trade history
- **Futures:** USDT-margined perpetuals, Long/Short, 1x–50x, isolated margin,
  0.01% taker fee (KCEX, no spread — orders execute at the mark price),
  estimated liquidation price, automatic liquidation, live unrealized PnL & ROE
- **Wallet page** with live USDT valuation
- **Admin nav is permanent for the admin account** — the Admin item is
  shown on every screen (Home, Trade, Wallet, Profile) and opens the
  Admin panel from anywhere (`/?view=admin` deep link from Wallet). The
  latch is persisted on the device, so a reload shows the button at once
  instead of waiting for the first account fetch; it is cleared only by
  a successful account response that is definitively non-admin.
- **Stable order book + trade feed** — each side always renders a fixed
  number of rows (12 book / 30 feed, padded when the book is thin) and
  the DOM is only rewritten when the content actually changed, so rows
  never vanish or jump while scrolling. A failed market poll never
  clears the book — the last good levels stay until the next success.
  Totals accumulate from the spread outward, KCEX-style.
- **Cache-busting** — the server injects its deploy version (git short
  SHA, or start time) into every local JS/CSS URL as `?v=<version>` and
  serves the HTML shells with `Cache-Control: no-cache`, while versioned
  assets get a 1-year immutable cache. Telegram's WebView caches
  aggressively, so without this a phone can keep running stale JS after
  a `git pull`. No manual version bump is needed: the version follows
  the git HEAD automatically.
- **Telegram Mini App:** every user is identified by their numeric
  Telegram id (Telegram initData, verified server-side). The admin opens
  the same mini app from their own Telegram account and gets a separate
  Admin panel (overview, live open positions with charts, all users, credit form).
  There is no login and no legacy UID.

## Stack

Node.js 18+ · Express (serves API + static frontend from one service) ·
PostgreSQL (`pg`, `DATABASE_URL`) · Decimal.js (all money math is decimal-safe) ·
Binance public REST + WebSocket (no API keys).

## Run locally

```bash
npm install
cp .env.example .env   # optional; without DATABASE_URL it uses an in-memory
                       # store (smoke tests only — data is lost on restart)
npm start              # http://localhost:3000
```

With a local Postgres:

```bash
createdb exchange
# set DATABASE_URL=postgresql://user:pass@localhost:5432/exchange in .env
npm start              # schema.sql runs automatically on boot
```

## Deploy (free — $0)

**1. Database — Neon (free, permanent)**

1. Create a free project at https://neon.tech
2. Copy the Postgres connection string
   (`postgresql://user:password@ep-....neon.tech/dbname?sslmode=require`)

**2. App — Render (free web service)**

1. Push this folder to a GitHub repo
2. In Render: New → Web Service → connect the repo
3. Build command: `npm install` · Start command: `npm start`
4. Environment → add `DATABASE_URL` = the Neon connection string
5. Deploy. The service URL is `https://<name>.onrender.com`

**3. Keep it awake (free)**

Render's free service sleeps after 15 minutes without traffic. Create a
free https://uptimerobot.com monitor (HTTP, 5-minute interval) pointing at
`https://<name>.onrender.com/health` — the regular pings keep it awake.
One always-on free service uses ~720 of the 750 free hours per month, so it fits.

## API

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET | `/health` | Status, store mode, prices (uptime-monitor target) |
| GET | `/api/prices` | Cached Binance mark prices for the 5 pairs |
| GET | `/api/market/klines?symbol=&interval=&limit=` | Binance klines proxy |
| GET | `/api/account?uid=` | Account + balances (creates the account on first sight) |
| GET | `/api/balances?uid=` | Balances |
| POST | `/api/spot/order` | `{uid, symbol, side: buy\|sell, type: market\|limit, qty, price?}` |
| POST | `/api/spot/cancel` | `{uid, orderId}` (refunds locked funds) |
| GET | `/api/spot/orders?uid=&symbol=` | Open orders |
| GET | `/api/trades?uid=&symbol=&limit=` | Trade history |
| POST | `/api/futures/open` | `{uid, symbol, side: long\|short, leverage 1-50, qty}` |
| POST | `/api/futures/close` | `{uid, positionId}` |
| GET | `/api/futures/positions?uid=` | Open positions (live PnL/ROE) + closed |
| GET | `/api/admin/account?uid=` | Look up an account |
| POST | `/api/admin/credit` | `{uid, asset, amount}` — credit a balance manually |

## How it works (notes for developers)

- **Pricing:** the server polls Binance REST ticker prices every 2s
  (`src/prices.js`). Market orders execute at that mark price; limit orders
  are matched by the engine when the mark reaches the limit price; futures
  PnL and liquidation use the same mark price.
- **Limit orders lock funds at placement** (USDT for buys, base asset for
  sells) and refund on cancel. The exchange is the counterparty — simulated
  infinite liquidity at the Binance price.
- **Liquidation:** `long: entry × (1 − 1/leverage + 0.005)`,
  `short: entry × (1 + 1/leverage − 0.005)`. The engine checks every tick.
- **Money:** all amounts are decimal strings end-to-end (Decimal.js in the
  app, `NUMERIC(36,18)` in Postgres). Never float math on balances.
- **Admin is Telegram-only.** `/api/admin/*` requires a valid Telegram
  initData signature and a Telegram id listed in `TELEGRAM_ADMIN_IDS`
  (`src/telegram.js`). There is no password and no hidden in-app admin
  anymore — the admin opens the same mini app from their own Telegram
  account and gets the separate Admin panel (overview, live open positions
  with charts, users, credit form). Without `TELEGRAM_BOT_TOKEN` the admin endpoints
  return 503 (admin disabled).

## Telegram Mini App (launch)

1. **Create the bot** (owner, on their phone): in Telegram open
   `@BotFather` → `/newbot` → name + username → copy the token.
   The token goes ONLY into the server environment — never into chat.
2. **Server env** (before starting Node):
   `TELEGRAM_BOT_TOKEN=<bot token>` and
   `TELEGRAM_ADMIN_IDS=<owner Telegram id(s), comma-separated>`.
   The admin id is the Telegram user id of the account that opens the
   mini app (find it via `@userinfobot`).
3. **Deploy** the current zip on the server (unzip over
   `~/exchange-deploy`, restart Node — the auto-restart loop picks it up).
4. **Mini app URL** (owner, in BotFather): `/mybots` → the bot → Bot
   Settings → Menu Button → set the app URL to the server's public
   HTTPS address (the Cloudflare tunnel URL for now; a stable domain
   later — the URL can be changed anytime).
5. **Auth flow:** Telegram sends initData to the app; the client sends it
   in `X-Telegram-Init-Data` on every API call; the server verifies the
   HMAC signature and keys the account as `tg:<numeric telegram id>`.
   There is no other identity: no login, no legacy UID — outside
   Telegram the API answers 401 (Telegram auth required).
6. **Trade alerts to the admin (`src/bot.js` notifyTrade):** every spot
   fill, futures open/close and liquidation is sent to each admin as a
   Telegram message the moment it happens — long/short, entry price,
   USDT amount, % of the user's balance, liquidation point and pair.
   The mini app itself shows NO trade feed. The send is fire-and-forget
   (best-effort; a failed send never breaks a trade). The admin panel
   instead shows live open positions with a mini live chart each
   (`GET /api/admin/positions`).
7. **/start welcome bot (`src/bot.js`):** when a new user presses Start,
   the bot answers with a Persian welcome message + a web_app button
   that opens the mini app — a second entry point besides the BotFather
   menu button. It runs on long polling (getUpdates), so **no webhook
   is needed**; it starts automatically with the server when
   `TELEGRAM_BOT_TOKEN` is set. The button URL comes from
   `TELEGRAM_MINI_APP_URL` in `.env` — update it whenever the public
   address changes (new tunnel / stable domain).

## Project structure

```
server.js            entrypoint: static hosting + API + engine loop
src/
  db.js              store selector (Postgres vs in-memory fallback)
  store-pg.js        Postgres implementation (transactions, row locks)
  store-memory.js    in-memory implementation (local smoke tests only)
  prices.js          Binance price poller + cache
  engine.js          limit-order matching + futures liquidation
  money.js           Decimal helpers, fee, liquidation & PnL math
  routes.js          all REST endpoints
  telegram.js        Telegram initData verification + admin ids
  events.js          in-memory trade-event log + admin Telegram alerts
public/
  index.html         Home / Trade / Profile views (+ separate admin view)
  wallet.html        wallet page
  css/style.css      dark trading theme (Inter font, vendored)
  img/               local coin icons (BTC/ETH/BNB/SOL/XRP)
  fonts/             Inter variable font (vendored, woff2)
  js/common.js       API client (sends Telegram initData), formatting
  js/home.js         Home + Profile views, view switching, bottom nav
  js/trade.js        chart, book, trades, spot & futures UI
  js/wallet.js       wallet UI
  js/admin-panel.js  separate admin panel (stats, live positions, users, credit)
schema.sql           Postgres DDL (auto-applied on boot)
render.yaml          one free Render web service
Dockerfile           optional container build
```

## بخش فارسی (برای مالک پروژه)

این یک صرافی شبیه‌سازی‌شده است؛ پول واقعی ندارد و واریز/برداشت ندارد.
موجودی هر کاربر فقط از پنل ادمین شارژ می‌شود. ادمین مخفی (۵ ضربه روی
«Total balance») حذف شده است — ادمین از اکانت تلگرام خودش مینی‌اپ را
باز می‌کند و پنل ادمین جدا را می‌بیند؛ کاربرها فقط پنل خودشان را می‌بینند.
هر معامله‌ای که کاربری باز یا بسته کند همان لحظه با جزئیات کامل در فید
زنده‌ی پنل ادمین می‌آید.

- **اجرای محلی:** `npm install` و بعد `npm start` — بدون دیتابیس هم با
  حافظه موقت بالا می‌آید (فقط برای تست؛ با ری‌استارت اطلاعات پاک می‌شود).
- **انتشار رایگان:** دیتابیس Neon + هاست Render + مانیتور UptimeRobot —
  همه رایگان؛ راهنمای قدم‌به‌قدم در بخش Deploy همین فایل.
- **توسعه تدریجی:** کد به بخش‌های کوچک تقسیم شده (`src/` برای سرور و
  `public/js/` برای فرانت‌اند) تا اضافه کردن ارز، قابلیت یا صفحه جدید
  راحت باشد. قبل از عمومی کردن، حتماً برای `/api/admin/*` احراز هویت
  بگذارید.

## v2.0 — بازبینی کامل (امنیت، یکپارچگی مالی، UI)

### یکپارچگی مالی
- همهٔ عملیات پولی حالا **اتمیک** هستند (یک تراکنش دیتابیس): خرید/فروش مارکت، ثبت و لغو سفارش لیمیت، پر شدن سفارش، باز و بسته کردن پوزیشن، لیکوییدیشن (`store.marketSpot / placeLimitOrder / fillLimitOrder / cancelSpotOrder / openFutures / settlePosition`).
- پر شدن سفارش و بسته شدن پوزیشن با `UPDATE … WHERE status='open'` فقط **یک‌بار** انجام می‌شود؛ رقابت «موتور ↔ کنسل/کلوز» یا دو بار زدن دکمه دیگر دو بار پول نمی‌دهد.
- قید `CHECK (amount >= 0)` روی بالانس‌ها؛ مقدارها به ۸ رقم اعشار گرد می‌شوند.
- قیمت قدیمی‌تر از ۳۰ ثانیه «نامعتبر» است (روی قیمت کهنه نه معامله می‌شود نه لیکویید).
- حداقل ۱ USDT، سقف مقدار، سقف ۵۰ پوزیشن/۱۰۰ سفارش باز، قیمت لیمیت در بازهٔ ۰٫۲× تا ۵× قیمت بازار.

### امنیت
- هدرهای امنیتی + CSP، `X-Powered-By` خاموش، بدنهٔ JSON حداکثر ۳۲KB.
- Rate-limit: معاملات ۳۰/۱۰ثانیه، خواندن ۲۴۰/دقیقه، دادهٔ بازار ۲۴۰/دقیقه/IP، ادمین ۶۰/دقیقه.
- پیام خطا هرگز جزئیات داخلی (`detail`) نمی‌دهد؛ `/health` فقط وضعیت کلی می‌دهد (و ۵۰۳ اگر دیتابیس/قیمت خراب باشد).
- در production اگر Postgres در دسترس نباشد سرور **بالا نمی‌آید** (دیگر بی‌صدا به حافظهٔ موقت نمی‌رود).
- شارژ ادمین: سقف هر بار، فقط uid عددی تلگرام، و ثبت در جدول `admin_audit`.
- رفع XSS: نام تلگرام کاربر در پنل ادمین escape می‌شود.
- پروکسی بایننس: لیست سفید interval، کش ۱–۲ ثانیه‌ای، ادغام درخواست‌های هم‌زمان.

### کارایی و استقرار
- یک poll قیمت (قبلاً دو تا)، کوئری‌های ادمین N+1 → یک کوئری، ایندکس‌های جدید، کش اعتبارسنجی initData، خاموشی تمیز (SIGTERM)، Dockerfile با کاربر غیر root + HEALTHCHECK.

### ظاهر
- `public/css/polish.css` + `public/js/polish.js`: لوگو، هدر شیشه‌ای، فلش سبز/قرمز قیمت، اسکلتون، نوار تخصیص دارایی (Home و Wallet)، دکمه‌های سریع، تأیید قبل از بستن پوزیشن، بنر قطع اتصال، توست شناور + هپتیک تلگرام، احترام به reduced-motion.

### تست
`npm test` — ۱۱ تست (رقابت‌ها، اعتبارسنجی، rate-limit). بدون `npm install` از stub‌های `test/shim` استفاده می‌کند.

## v2.1 — SL/TP، دفتر کل، تاریخچهٔ پورتفو، تأیید سفارش
- **حد سود / حد ضرر**: هنگام باز کردن پوزیشن (فیلدهای اختیاری) یا بعداً با دکمهٔ `TP/SL` روی کارت پوزیشن. موتور هر ۲ ثانیه بررسی می‌کند و در قیمت بازار می‌بندد؛ اولویت: لیکویید > حد ضرر > حد سود. `POST /api/futures/protect`.
- **دفتر کل (`ledger`)**: هر تغییر بالانس (خرید/فروش، قفل/آزادسازی لیمیت، مارجین، بستن، لیکویید، شارژ ادمین) با مقدار و بالانس بعدی ثبت می‌شود؛ جمع `delta`ها همیشه برابر بالانس است. صفحهٔ Wallet بخش History دارد. `GET /api/ledger`. بالانس‌های قبلی با ردیف `opening` شروع می‌شوند.
- **تاریخچهٔ ارزش پورتفو**: نمودار ۱D/7D/30D در Home (`GET /api/portfolio/history`)؛ هر ۵ دقیقه یک نقطه هنگام استفاده ثبت می‌شود (در زمانی که کاربر آنلاین نیست نقطه‌ای ثبت نمی‌شود).
- **تأیید سفارش**: خلاصهٔ هزینه/کارمزد/قیمت لیکویید قبل از ارسال؛ از Profile → Settings قابل خاموش شدن است.

## v3.0 — هویت بصری «Aurora desk»، ناوبری اصولی، پنل ادمین کامل

### ظاهر
- پس‌زمینهٔ زندهٔ aurora که رنگش با هر سربرگ عوض می‌شود (خانه بنفش/آبی، اسپات فیروزه‌ای، فیوچرز سرخابی/کهربایی، کیف پول طلایی/سبز، ادمین قرمز/بنفش). سبز/قرمز فقط برای معنی بازار (خرید/فروش، سود/زیان) نگه داشته شد. فونت Inter بدون تغییر.
- نوار قیمت متحرک بالا (کلیک روی هر ارز = رفتن به همان جفت)، دَک شناور پایین با «لنز» لغزان، سربرگ‌های جدید با خوش‌آمد و حال‌وهوای بازار، نوار تیکر با بالاترین/پایین‌ترین/حجم ۲۴ساعته.
- راهنمای متنی زیر فرم‌ها («حدوداً X دریافت می‌کنید»، «موجودی کافی نیست»)، نوار ریسک اهرم با فاصلهٔ تا لیکوئید، کارت «قدم بعدی» در خانه، کیف پول با حلقهٔ توزیع دارایی.

### ناوبری (رفع باگ سربرگ‌ها)
- یک روتر و یک Session در `public/js/app.js`؛ فقط **سرور** تعیین می‌کند ادمین هست یا نه (latch در localStorage حذف شد). سربرگ Admin برای غیرادمین اصلاً ساخته نمی‌شود و `#/admin` او را به خانه برمی‌گرداند. کیف پول هم یک view داخل همان اپ است (نه صفحهٔ جدا با نوار جدا).
- هر view چرخهٔ enter/leave دارد؛ تایمرها فقط وقتی صفحه دیده می‌شود کار می‌کنند.

### پنل ادمین
- Overview: کاربران (جدید ۲۴س/۷روز، فعال، مسدود)، موجودی‌ها، موقعیت‌های باز و نوشنال، مارجین قفل‌شده، سفارش‌های باز، حجم/کارمزد/لیکوئید ۲۴س، سلامت DB و تازگی قیمت هر جفت.
- Users: جستجو (ID/@username/نام) و مرتب‌سازی؛ کارت کامل کاربر (موجودی‌ها، equity، موقعیت‌ها، سفارش‌ها، معاملات، دفتر کل) با Credit/Debit، Freeze/Unfreeze، بستن اجباری موقعیت و لغو سفارش.
- Positions: چارت زنده + TP/SL + Force close. Audit: لاگ همهٔ اقدامات ادمین.
- حساب مسدود نمی‌تواند معامله باز کند ولی می‌تواند ببندد/لغو کند.

### تست
`node test/exchange.test.js` (۱۵ تست). UI با Playwright در ۳۹۰×۸۴۴ برای ادمین و کاربر عادی بررسی شد.

## v3.1 — تمیزکاری و جزئیات (روی تم مشکی/سبز)
- رنگ ثابت برای هر ۲۰ دارایی (`assetColor` در common.js) در حلقهٔ کیف پول، نوار توزیع و راهنما؛ قبلاً داراییِ جدید خاکستری بود.
- کیف پول: عدد داخل حلقه جا می‌شود، راهنما کنار حلقه است، داراییِ صفر پنهان است با دکمهٔ «Show N more assets».
- خانه: فقط ۶ بیشترین تغییر ۲۴ساعته + «Show all markets».
- انتخاب جفت: ردیف دو خطی (نماد/نام)، علامت ▾ واقعی، کارت فعال در نوار افقی به وسط می‌آید، لبهٔ محو نشان می‌دهد ادامه دارد.
- اسلایدر اهرم هم‌رنگ تم (قبلاً آبی پیش‌فرض مرورگر)؛ ورودی‌ها ۱۶px (بدون زوم iOS)؛ موجودی هدر همیشه ۲ رقم اعشار.
- زیر دَک یک محو‌کنندهٔ ملایم تا متن زیرش از وسط دکمه‌ها دیده نشود؛ لرزش ظریف تلگرام هنگام عوض‌کردن سربرگ؛ انتخاب دارایی در Admin → Move funds از همان لیست ۲۰ تایی.
- تست: `NODE_PATH=test/shim/node_modules node test/exchange.test.js` (۳۰ تست). پوشهٔ `test/shim/node_modules` باید در زیپ بماند.
- Favorites: ستارهٔ کنار نام جفت در هدر و در لیست انتخاب جفت؛ جفت‌های ستاره‌دار بالای لیست (گروه Favorites) می‌آیند. ذخیره در localStorage همان دستگاه (کلید `ex_favs`)، با ماندگاری بعد از رفرش.

## v3.3 — کارت اشتراک، تم روشن، اسکلتون، هشدار ادمین، برچسب/یادداشت
- **کارت اشتراک** (`public/js/share-card.js`): از پوزیشن باز («Share») و «Recently closed» یک تصویر ۱۰۸۰×۱۰۸۰ می‌سازد (Canvas، بدون آپلود). پیش‌فرض: فقط ROE٪ و قیمت‌ها؛ مبلغ USDT با سوییچ؛ ID و موجودی هرگز روی کارت نیست. قیمت خروج برای پوزیشن‌های جدید در ستون `futures_positions.close_price` ذخیره می‌شود (مایگریشن خودکار؛ پوزیشن‌های قدیمیِ بدون آن در لیست Recently closed نمی‌آیند). **اشتراک بومی تلگرام** (`POST /api/share/prepare` + `prepareSharePhoto` در `src/bot.js`): داخل تلگرام (کلاینت ≥ ۸٫۰) دکمهٔ Share اول همین مسیر را می‌رود — عکس فقط در حافظه (بدون نوشتن روی دیسک) با `sendPhoto` به چت ذخیره (پیش‌فرض اولین `TELEGRAM_ADMIN_IDS`، یا `SHARE_UPLOAD_CHAT_ID`) فرستاده و پیام همان لحظه حذف می‌شود، بعد `savePreparedInlineMessage` (عکس Cached + کپشن جزئیات کامل پوزیشن) و `tg.shareMessage` پنجرهٔ انتخاب چت تلگرام را باز می‌کند. کپشن: نماد، سمت، اهرم، ورود/خروج، ROE٪، مبلغ USDT فقط وقتی سوییچ «Show amount» روشن است، تاریخ/ساعت بسته‌شدن به وقت تهران، حجم و مدت نگهداری (اگر داده باشد)، خط AVENRA — زیر ۱۰۲۴ حرف. اگر آماده‌سازی یا shareMessage ناموفق باشد، مسیر قدیمی (navigator.share ← نمایش تمام‌صفحه ← دانلود) اجرا می‌شود.
- **دکمهٔ تنظیمات در هدر**: دکمهٔ چرخ‌دنده (SVG) کنار دکمهٔ تم + خط راهنمای «More settings in your Profile» زیر هدر؛ هر دو Profile را باز می‌کنند و به بخش Appearance اسکرول می‌کنند (با هایلایت کوتاه روی انتخاب تم).
- **تم روشن**: `theme-switch.js` (در head، بدون فلش) + `light.css`. Profile → Appearance: Dark / Light / Auto (Auto = تلگرام یا سیستم). چارت‌ها هم رنگ عوض می‌کنند. ذخیره روی همان دستگاه.
- **اسکلتون**: به‌جای «Loading…» شکل محتوا با شیمر نشان داده می‌شود (reduced-motion رعایت می‌شود).
- **هشدار خودکار ادمین** (`src/alerts.js`): قیمت کهنه/برگشت، قطع دیتابیس، ۳ لیکوئید در ۵ دقیقه، سود بزرگ، پوزیشن خیلی بزرگ. هم در Admin → Overview → Alerts و هم در تلگرام ادمین‌ها؛ آستانه‌ها در `.env.example` (`ALERT_*`). بستن اجباری توسط ادمین هشدار نمی‌دهد.
- **برچسب و یادداشت کاربر**: جدول جدید `user_meta` (مایگریشن خودکار). در کارت کاربر: برچسب (تا ۸، هر کدام ≤۲۴ حرف؛ فارسی هم مجاز) + یادداشت خصوصی ≤۵۰۰ حرف؛ فیلتر برچسب در لیست کاربران؛ ثبت در audit. کاربر هرگز این‌ها را نمی‌بیند.
- تست‌ها: ۳۲ تست (`NODE_PATH=test/shim/node_modules node test/exchange.test.js`).

## v3.4 — trading experience

- **Favorites on the server** (`user_prefs.favorites`): follow the user across devices. Local favorites are uploaded once if the server list is empty.
- **Price alerts** (`price_alerts`, bell button in the pair header): up to 10 active per user, direction is derived from the current price, each alert fires once (atomic status change) and sends a Telegram message.
- **Telegram notices to the user** (`src/notify.js`): limit order filled, take-profit / stop-loss hit, liquidation, and one early warning when the price is within 25% of the entry→liquidation distance (re-armed after recovery past 50%). A user's own manual actions send nothing. Four switches in Profile → Telegram notifications (`user_prefs.notify`).
- **Plain-language order confirmation**: one sentence at the top of the spot and futures confirmation sheets.
- API: `GET /prefs`, `POST /prefs/favorites`, `POST /prefs/notify`, `GET/POST /alerts`, `POST /alerts/cancel`.
- Telegram can only message users who have pressed Start in the bot.

## v3.5 — English + Persian (RTL)

- **Two languages, one app.** Profile → Language switches between English (LTR) and فارسی (RTL). The choice is saved on the device and on the server (`user_prefs.lang`); first launch follows the Telegram language, then the browser language. Switching reloads the app so every screen is rebuilt in the new language.
- **How translation works** (`public/js/i18n.js`, `public/js/i18n-fa.js`): the app text stays English; in Persian mode every visible text goes through a dictionary keyed by the exact English text, plus patterns for sentences with numbers. A string that has no translation stays English instead of breaking. To add or fix a translation, edit `i18n-fa.js` only.
- **RTL layout** (`public/css/rtl.css`): layout mirrors; prices, quantities, charts, the order book and ticker stay left-to-right like on any trading terminal; numbers inside Persian sentences are isolated so signs and `$` never jump around; no letter-spacing/uppercase for Persian. Digits stay Latin everywhere; dates use the Persian (Jalali) calendar with Latin digits.
- **Font:** Persian text uses `Vazirmatn` if installed, otherwise the device's own Persian-capable font (Telegram's phones have one). To bundle Vazirmatn, add the font file and an `@font-face` in `rtl.css`.
- **Telegram messages to users** (limit fill, TP/SL, liquidation, price alerts) are sent in the user's language. Admin alerts and the share-card caption stay English.
- **Count-up animation** on the total balance (header, home, wallet): the number rolls to its new value; disabled when the device asks for reduced motion.
- Merged on top of the updated exchange (Telegram-native share, avatars, header theme toggle). New table column: `user_prefs.lang` (migration is idempotent).

## v3.6 — leaderboard, achievements, admin trends, error counter, backups

- **Weekly leaderboard** (`GET /api/leaderboard?metric=profit|return`): realized futures PnL of the last 7 days. A user needs at least 3 closed positions; frozen and hidden accounts never rank. Only an alias (HMAC of the uid -> adjective + animal + number, in English and Persian) leaves the server — never a name or Telegram id. Set `LB_SECRET` in the environment to keep aliases stable and private (falls back to `BOT_TOKEN`). Users opt out in Profile (`POST /api/prefs/leaderboard`, column `user_prefs.lb_hidden`). The Home card shows the top 3 and the user's own place; "See all" opens the top 20.
- **Achievements** (`GET /api/achievements`): derived from existing history, nothing new is stored. 7 badges: first trade, first win, ten trades, explorer (5 markets), 3-day and 7-day streaks (UTC days), survivor (liquidated, then traded again). Profile shows progress; a toast appears once per newly unlocked badge.
- **Admin → Overview:** a 7/30/90-day trend chart (volume, new users, active users; `GET /api/admin/trends`) and a server-error panel (5xx and 429 per hour, top routes, last 20 sanitized errors). A burst of errors raises an admin alert (`ALERT_ERR_COUNT`, `ALERT_ERR_WINDOW_MIN`). Error counts live in memory and reset on restart.
- **Database backups:** `scripts/backup.sh` (pg_dump custom format, verified with `pg_restore --list`, keeps the newest `BACKUP_KEEP`, default 14) and `scripts/restore-test.sh` (restores the latest dump into a scratch database named by `RESTORE_TEST_URL` and compares table counts; refuses to run if it equals `DATABASE_URL`). Example cron: `0 3 * * * DATABASE_URL=... BACKUP_DIR=/var/backups/avenra /app/scripts/backup.sh`. Free Neon/Render plans do not give you restorable backups — run this somewhere that keeps the files off the server.
- Schema: `user_prefs.lb_hidden` and an index on closed futures positions (idempotent migrations).
