// Home + Profile views (KCEX-style main page) + view switching.
// Home: total asset value, today's realized PnL, trending pairs (tap one
// to open it in the Trade view). Profile: the user's Telegram identity,
// balances and activity. The Trade view's chart is created lazily the
// first time it is shown (TradeApp.ensureChart), so Home can be the
// landing view without a zero-width chart.
(function () {
  let trendAll = false; // Home lists the 6 biggest movers; one tap shows every market
  function el(id) { return document.getElementById(id); }

  // The user's Telegram identity, straight from the Mini App payload
  // (initDataUnsafe.user). The server's tg_user has no photo, so the
  // photo can only come from here — and only when the user's privacy
  // settings allow it (Bot API 8.0 made photo_url available to Mini
  // Apps). The photo is only displayed; it is never sent anywhere.
  //
  // How the CASINO does it (and what was wrong here): the casino's
  // profile uses photo_url directly, and its CSP allows every Telegram
  // photo host (t.me + *.telegram.org + *.cdn-telegram.org — see casino
  // src/security.js). The exchange CSP allowed only t.me, so a photo_url
  // served from a Telegram CDN host was blocked and the image fell back
  // to the initial. The CSP now matches the casino's list (server.js
  // img-src). The server copy (GET /api/avatar: the bot fetches the
  // profile photo with its token and serves it) is now a CACHED
  // same-origin URL (/avatars/<tgid>.jpg, 1-day browser cache — see
  // src/avatars.js, same model as the casino's data/avatars), not a
  // base64 data URL fetched from Telegram on every load: the first load
  // downloads it once, every refresh after that is instant from the
  // browser cache. The old code had two more traps: (1) both avatars'
  // onerror handlers raced on one throttled fetch, so only the first
  // got the photo; (2) one transient failure hid the photo for the
  // whole session. Both are fixed: concurrent callers share one
  // in-flight request, a confirmed "no photo" (404) is cached for 60s,
  // and a transient failure retries once after 20s (at most 2 retries
  // per session).
  let avatarServer = null;        // cached same-origin URL from GET /api/avatar, once loaded
  let avatarServerPromise = null; // in-flight fetch, shared by both avatars
  let avatarServerMissAt = 0;     // last 404 ("no photo") — don't re-ask for 60s
  let avatarServerFailAt = 0;     // last transient failure — don't re-ask for 15s
  let avatarRetryTimer = null;    // scheduled retry after a transient failure
  let avatarRetries = 0;          // retries scheduled this session (max 2)
  let lastAccount = null;         // for the scheduled retry re-render
  function fetchServerAvatar() {
    if (avatarServer) return Promise.resolve(avatarServer);
    if (avatarServerPromise) return avatarServerPromise;
    const now = Date.now();
    if (now - avatarServerMissAt < 60000) return Promise.resolve(null); // confirmed no photo
    if (now - avatarServerFailAt < 15000) return Promise.resolve(null); // failed recently, retry is scheduled
    avatarServerPromise = api('/api/avatar').then((data) => {
      // The server returns a cached same-origin URL ({ url }) — or a
      // one-off data URL ({ data_url }) when the photo type can't be
      // cached. Either way it is the photo itself, not an initial.
      avatarServer = (data && (data.url || data.data_url)) || null;
      if (!avatarServer) avatarServerMissAt = Date.now(); // empty answer = no photo
      return avatarServer;
    }).catch(() => {
      // Transient failure (502/429/network): NOT a "no photo" — retry
      // once after 20s so a single hiccup can't hide the photo for the
      // whole session. Capped so a dead server can't retry forever.
      avatarServerFailAt = Date.now();
      if (!avatarRetryTimer && lastAccount && avatarRetries < 2) {
        avatarRetries += 1;
        avatarRetryTimer = setTimeout(() => {
          avatarRetryTimer = null;
          renderIdentity(lastAccount);
        }, 20000);
      }
      return null;
    }).finally(() => { avatarServerPromise = null; });
    return avatarServerPromise;
  }
  function tgUser() {
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      return (tg && tg.initDataUnsafe && tg.initDataUnsafe.user) || null;
    } catch { return null; }
  }
  // allowServerFallback: when the photo is a Telegram photo_url and the
  // image fails to load (blocked URL, dead link), try the server copy
  // once before giving up to the initial. Never set for a server photo
  // itself — a failed data URL has nothing left to fall back to.
  function setAvatar(node, photo, letter, allowServerFallback) {
    if (!node) return;
    if (photo) {
      node.textContent = '';
      const img = document.createElement('img');
      img.src = photo; img.alt = ''; img.referrerPolicy = 'no-referrer';
      img.onerror = () => {
        if (allowServerFallback) {
          fetchServerAvatar().then((srv) => {
            if (srv && srv !== photo) setAvatar(node, srv, letter, false);
            else node.textContent = letter;
          });
        } else node.textContent = letter;
      };
      node.appendChild(img);
    } else node.textContent = letter;
  }
  function renderIdentity(account) {
    lastAccount = account;
    const u = (account && account.tg_user) || {};
    const tu = tgUser() || {};
    const first = tu.first_name || u.first_name;
    const letter = ((first || tu.username || u.username || 'T') + '').slice(0, 1).toUpperCase();
    const photo = tu.photo_url || avatarServer;
    // A photo_url (any Telegram host — the CSP allows them all now) may
    // still fail to load; the server copy is the fallback. A server photo
    // (cached same-origin URL) has no further fallback.
    // The fallback flag means "the img being set is the photo_url one":
    // it must be !!tu.photo_url alone. The old condition (!avatarServer
    // && !!tu.photo_url) wrongly disabled the fallback exactly when the
    // server copy was already warmed and ready — a failed photo_url then
    // fell straight to the initial letter instead of the server photo.
    setAvatar(el('profile-avatar'), photo, letter, !!tu.photo_url);
    setAvatar(el('profile-avatar-big'), photo, letter, !!tu.photo_url);
    // Pre-warm the server copy (like the casino fetches at login) so it
    // is already cached if the photo_url image fails; the apply step
    // below only runs when there is no photo_url at all.
    fetchServerAvatar();
    if (!photo) {
      fetchServerAvatar().then((srv) => {
        if (!srv) return;
        setAvatar(el('profile-avatar'), srv, letter, false);
        setAvatar(el('profile-avatar-big'), srv, letter, false);
      });
    }
  }

  // Time-of-day greeting + the user's name (never hard-coded).
  function renderHello(account) {
    const u = (account && account.tg_user) || {};
    const h = new Date().getHours();
    const greet = h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    const g = el('hello-greet'); if (g) g.textContent = greet;
    const n = el('hello-name'); if (n) n.textContent = u.first_name || (u.username ? '@' + u.username : 'Trader');
  }

  // What should this user do next? One sentence + one or two buttons.
  // Order matters: the first rule that applies wins.
  function renderNext(account, positions, total) {
    const box = el('home-next');
    if (!box) return;
    const usdt = Number((account.balances || {}).USDT || 0);
    const open = positions.open || [];
    const unprotected = open.filter((p) => !p.tp_price && !p.sl_price);
    let html = '';
    if (account.frozen) {
      html = `<b>Trading is paused on your account</b><p>You can still close positions and cancel orders. Contact support to trade again.</p>`;
    } else if (unprotected.length) {
      html = `<b>${unprotected.length === 1 ? 'One position has' : unprotected.length + ' positions have'} no stop-loss</b><p>A stop-loss closes the trade for you before a loss gets bigger.</p><button class="next-btn" data-go-route="futures">Review positions</button>`;
    } else if (usdt >= 1 && !(positions.closed || []).length && !open.length) {
      html = `<b>Ready for a first trade?</b><p>Start with Spot (no leverage) to get a feel for the market.</p><button class="next-btn" data-go-route="spot">Open Spot</button>`;
    }
    box.classList.toggle('hidden', !html);
    box.innerHTML = html;
  }

  // BTC mood chip: how the market feels today, from the 24h change.
  function renderMood(chg) {
    const m = el('home-mood');
    if (!m || chg == null) return;
    const label = chg >= 3 ? 'Surging' : chg >= 0.5 ? 'Bullish' : chg > -0.5 ? 'Calm' : chg > -3 ? 'Bearish' : 'Selling off';
    m.className = 'mood ' + (chg >= 0.5 ? 'up' : chg <= -0.5 ? 'down' : 'flat');
    m.querySelector('b').textContent = `BTC ${label} ${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`;
  }

  async function loadHome() {
    try {
      const [account, pricesData, positions] = await Promise.all([
        window.App.Session.get(),
        api('/api/prices'),
        api('/api/futures/positions'),
      ]);
      renderIdentity(account);
      renderHello(account);
      const prices = pricesData.prices || {};
      let total = Number((account.balances || {}).USDT || 0);
      for (const [asset, amount] of Object.entries(account.locked || {})) {
        total += asset === 'USDT' ? Number(amount) : Number(amount) * Number(prices[asset + 'USDT'] || 0); // funds reserved by limit orders
      }
      for (const [asset, amount] of Object.entries(account.balances || {})) {
        if (asset === 'USDT') continue;
        const p = Number(prices[asset + 'USDT'] || 0);
        if (p) total += Number(amount) * p;
      }
      // Open positions count at mark-to-market: the locked margin was
      // debited from USDT when the position opened, so add margin +
      // unrealized PnL back in — otherwise the total drops the moment a
      // trade opens and never shows its live profit/loss.
      for (const p of positions.open || []) {
        total += Number(p.margin || 0) + Number(p.unrealized_pnl || 0);
      }
      el('home-total-value').textContent = fmtUsd(total);
      el('home-total-value').classList.remove('skel');
      renderNext(account, positions, total);
      if (window.Polish) window.Polish.loadHistory();
      if (window.Polish) {
        const items = ASSETS.map((a) => ({ asset: a, value: (Number((account.balances || {})[a] || 0) + Number((account.locked || {})[a] || 0)) * (a === 'USDT' ? 1 : Number(prices[a + 'USDT'] || 0)) }));
        const inPos = (positions.open || []).reduce((s, p) => s + Number(p.margin || 0) + Number(p.unrealized_pnl || 0), 0);
        items[0].value += inPos; // margin in open futures positions is still the user's USDT
        window.Polish.allocation('home-alloc', items);
      }
      const today = new Date().toDateString();
      let pnl = 0;
      for (const p of positions.closed || []) {
        if (p.closed_at && new Date(p.closed_at).toDateString() === today) pnl += Number(p.realized_pnl || 0);
      }
      const pnlEl = el('home-today-pnl');
      pnlEl.textContent = `${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}`;
      pnlEl.className = pnl >= 0 ? 'up' : 'down';
      const rows = await api(`/api/market/ticker24?symbols=${encodeURIComponent(JSON.stringify(SYMBOLS))}`);
      const bySym = {};
      for (const r of rows) bySym[r.symbol] = r;
      if (bySym.BTCUSDT) renderMood(Number(bySym.BTCUSDT.priceChangePercent));
      const chgOf = (s) => (bySym[s] && Number.isFinite(Number(bySym[s].priceChangePercent)) ? Number(bySym[s].priceChangePercent) : 0);
      const ordered = SYMBOLS.slice().sort((a, b) => Math.abs(chgOf(b)) - Math.abs(chgOf(a)));
      const list = trendAll ? ordered : ordered.slice(0, 6);
      el('home-trending').innerHTML = list.map((sym) => {
        const base = BASE_OF[sym];
        const price = Number(prices[sym] || 0);
        const rawChg = bySym[sym] ? Number(bySym[sym].priceChangePercent) : NaN;
        const chg = Number.isFinite(rawChg) ? rawChg : null;
        return `<button class="trend-row" data-symbol="${sym}">
          <img class="coin-icon" src="/img/${base.toLowerCase()}.svg" alt="${base}">
          <span class="trend-sym">${base}<small>/USDT</small></span>
          <span class="trend-price">${price ? fmtPrice(sym, price) : '—'}</span>
          <span class="trend-chg ${chg != null && chg < 0 ? 'down' : 'up'}">${chg != null ? (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%' : '—'}</span>
        </button>`;
      }).join('') + (SYMBOLS.length > 6 ? `<button class="more-btn" data-trend-more type="button">${trendAll ? 'Show top movers only' : `Show all ${SYMBOLS.length} markets`}</button>` : '');
      el('home-trending').querySelectorAll('[data-trend-more]').forEach((b) => b.addEventListener('click', () => { trendAll = !trendAll; loadHome(); }));
      el('home-trending').querySelectorAll('.trend-row').forEach((row) => {
        row.addEventListener('click', () => {
          if (window.TradeApp) window.TradeApp.setSymbol(row.dataset.symbol);
          window.App.go(window.App.lastTradeMode ? window.App.lastTradeMode() : 'spot');
        });
      });
    } catch (err) {
      const v = el('home-total-value');
      if (v) v.textContent = '—';
    }
  }

  async function loadProfile() {
    try {
      const [account, positions] = await Promise.all([
        window.App.Session.get(),
        api('/api/futures/positions'),
      ]);
      renderIdentity(account);
      const u = account.tg_user || {};
      const tu = tgUser() || {};
      el('profile-name').textContent = tu.first_name || u.first_name || (u.username ? '@' + u.username : 'Trader');
      el('profile-tgid').textContent = u.id ? String(u.id) : '—';
      el('profile-created').textContent = account.created_at ? new Date(account.created_at).toLocaleDateString(I18n.loc(undefined)) : '—';
      const rows = Object.entries(account.balances || {})
        .map(([asset, amount]) => `<div class="kv"><span>${asset}</span><b>${fmtNum(amount, asset === 'USDT' ? 2 : 6)}</b></div>`)
        .join('');
      el('profile-balances').innerHTML = rows || '<p class="empty">No balances yet.</p>';
      el('profile-stats').innerHTML =
        `<div class="stat-card"><span class="stat-label">Open positions</span><b class="stat-value">${(positions.open || []).length}</b></div>` +
        `<div class="stat-card"><span class="stat-label">Closed positions</span><b class="stat-value">${(positions.closed || []).length}</b></div>`;
    } catch (err) {
      const n = el('profile-name');
      if (n) n.textContent = err.message;
    }
  }

  // ---------------------------------------------------------------- deposit / withdraw (demo)
  // Simulated only: no real funds move, no server calls, no balance
  // changes. Deposit shows a placeholder address (never send real funds
  // to it); Withdraw validates like a real form and then says so.
  const DEMO_DEPOSIT_ADDRESS = 'TAVENRADemoDepositxxxxxxxxxxxxxxxx';
  const DEMO_WITHDRAW_FEE = 1; // USDT
  function openSheet(inner) {
    const back = document.createElement('div');
    back.className = 'sheet-back';
    back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${inner}</div>`;
    const done = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') done(); };
    back.addEventListener('click', (e) => { if (e.target === back) done(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(back);
    return { back, done };
  }
  function depositSheet() {
    const { back, done } = openSheet(`
      <h4>Deposit USDT</h4>
      <p>Demo deposit — this is a simulated exchange. The address below is a placeholder; do not send real funds.</p>
      <div class="rows"><div><span>Network</span><b>TRON (TRC20)</b></div><div><span>Address</span><b style="overflow-wrap:anywhere">${DEMO_DEPOSIT_ADDRESS}</b></div><div><span>Min. deposit</span><b>10 USDT</b></div></div>
      <div class="btns"><button data-x="0">Close</button><button data-x="1" class="accent">Copy address</button></div>`);
    back.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('button[data-x]');
      if (!b) return;
      if (b.dataset.x === '1' && navigator.clipboard) {
        navigator.clipboard.writeText(DEMO_DEPOSIT_ADDRESS).then(() => toast('Deposit address copied')).catch(() => {});
      }
      done();
    });
  }
  function withdrawSheet() {
    const acc = window.App.Session.account || {};
    const usdt = Number((acc.balances || {}).USDT || 0);
    const { back, done } = openSheet(`
      <h4>Withdraw USDT</h4>
      <p>Demo withdrawal — simulated only. Your balance won't change.</p>
      <div class="field"><label>Address (TRON · TRC20)</label><input id="wd-addr" type="text" placeholder="T..." autocomplete="off"></div>
      <div class="field"><label>Amount (USDT)</label><input id="wd-amt" type="number" step="any" min="0" inputmode="decimal" placeholder="0.00"></div>
      <div class="rows"><div><span>Available</span><b>${esc(fmtUsd(usdt))}</b></div><div><span>Network fee</span><b>${esc(fmtUsd(DEMO_WITHDRAW_FEE))}</b></div><div><span>You receive</span><b id="wd-recv">—</b></div></div>
      <p class="sheet-err" id="wd-err" role="alert"></p>
      <div class="btns"><button data-x="0">Cancel</button><button data-x="1" class="accent">Withdraw</button></div>`);
    const amtEl = back.querySelector('#wd-amt');
    const recvEl = back.querySelector('#wd-recv');
    const errEl = back.querySelector('#wd-err');
    amtEl.addEventListener('input', () => {
      const v = Number(amtEl.value || 0);
      recvEl.textContent = v > 0 ? fmtUsd(Math.max(0, v - DEMO_WITHDRAW_FEE)) : '—';
    });
    back.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('button[data-x]');
      if (!b) return;
      if (b.dataset.x === '0') return done();
      const addr = back.querySelector('#wd-addr').value.trim();
      const amt = Number(amtEl.value || 0);
      if (!addr) { errEl.textContent = 'Enter a TRON address.'; return; }
      if (!amt || amt <= 0) { errEl.textContent = 'Enter an amount.'; return; }
      if (amt <= DEMO_WITHDRAW_FEE) { errEl.textContent = 'Amount must exceed the 1 USDT fee.'; return; }
      if (amt > usdt) { errEl.textContent = 'Insufficient balance.'; return; }
      done();
      toast('Demo withdrawal — no funds moved');
    });
    back.querySelector('#wd-addr').focus();
  }

  let homeTimer = null;
  function init() {
    // Warm the cached server avatar at once (before the first data load
    // finishes), so renderIdentity usually already has the photo URL and
    // a refresh doesn't flash the initial letter.
    fetchServerAvatar();
    // Quick actions and the "next step" card are plain links to routes.
    document.addEventListener('click', (e) => {
      const go = e.target.closest && e.target.closest('[data-go-route]');
      if (go) { e.preventDefault(); window.App.go(go.dataset.goRoute); }
    });
    const dep = el('home-deposit');
    if (dep) dep.addEventListener('click', depositSheet);
    const wd = el('home-withdraw');
    if (wd) wd.addEventListener('click', withdrawSheet);
    // The avatar IS the settings entry: tapping it (header or the big
    // one on the Profile page) opens Profile scrolled to the Appearance
    // picker, so users find the settings that live there. A small gear
    // badge on the avatar's corner (see style.css) hints that it is
    // tappable — no extra header button or hint line.
    const openAppearance = () => {
      window.App.go('profile');
      setTimeout(() => {
        const pick = document.getElementById('theme-pick');
        if (!pick) return;
        pick.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pick.classList.remove('appearance-flash');
        void pick.offsetWidth;
        pick.classList.add('appearance-flash');
      }, 60);
    };
    const avatar = el('profile-avatar');
    if (avatar) avatar.addEventListener('click', openAppearance);
    const avatarBig = el('profile-avatar-big');
    if (avatarBig) avatarBig.addEventListener('click', openAppearance);
    const tgid = el('profile-tgid');
    if (tgid) {
      tgid.addEventListener('click', () => {
        const v = tgid.textContent.trim();
        if (v && v !== '—' && navigator.clipboard) {
          navigator.clipboard.writeText(v).then(() => toast('Telegram ID copied')).catch(() => {});
        }
      });
    }
    // Lifecycle: data loads and timers run ONLY while the view is visible.
    window.App.register('home', {
      el: el('home-view'),
      enter() { loadHome(); homeTimer = setInterval(loadHome, 15000); },
      leave() { clearInterval(homeTimer); homeTimer = null; },
    });
    window.App.register('profile', {
      el: el('profile-view'),
      enter() { loadProfile(); },
      leave() {},
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
