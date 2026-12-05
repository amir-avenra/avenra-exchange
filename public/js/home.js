// Home + Profile views (KCEX-style main page) + view switching.
// Home: total asset value, today's realized PnL, trending pairs (tap one
// to open it in the Trade view). Profile: the user's Telegram identity,
// balances and activity. The Trade view's chart is created lazily the
// first time it is shown (TradeApp.ensureChart), so Home can be the
// landing view without a zero-width chart.
(function () {
  function el(id) { return document.getElementById(id); }

  function renderIdentity(account) {
    const u = (account && account.tg_user) || {};
    const letter = ((u.first_name || u.username || 'T') + '').slice(0, 1).toUpperCase();
    const av = el('profile-avatar');
    if (av) av.textContent = letter;
    const big = el('profile-avatar-big');
    if (big) big.textContent = letter;
  }

  // The Admin nav item must be permanently visible for the admin account:
  // it is enabled from EVERY /api/account fetch (Home load, Profile load,
  // and the Trade view's balance refresh), not from a single startup call
  // that a slow first load can skip. enable() is idempotent, so calling
  // it on every load is safe. The latch is also persisted on the device
  // (see admin-panel.js): a reload shows the button at once, and it is
  // cleared ONLY by a successful account response that is definitively
  // non-admin — a failed fetch never clears it. The Wallet page links
  // back here with ?view=admin; when that deep link is present the Admin
  // panel opens once the account check confirms admin.
  let openAdminOnLoad = false;
  function checkAdmin(account) {
    if (account && account.is_admin && window.AdminPanel) window.AdminPanel.enable();
    else if (account && window.AdminPanel && window.AdminPanel.clearLatch) window.AdminPanel.clearLatch();
    if (openAdminOnLoad) {
      openAdminOnLoad = false;
      if (account && account.is_admin && window.AdminPanel) window.AdminPanel.open();
    }
  }

  async function loadHome() {
    try {
      const [account, pricesData, positions] = await Promise.all([
        api('/api/account'),
        api('/api/prices'),
        api('/api/futures/positions'),
      ]);
      renderIdentity(account);
      checkAdmin(account);
      const prices = pricesData.prices || {};
      let total = Number((account.balances || {}).USDT || 0);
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
      if (window.Polish) window.Polish.loadHistory();
      if (window.Polish) {
        const items = ASSETS.map((a) => ({ asset: a, value: Number((account.balances || {})[a] || 0) * (a === 'USDT' ? 1 : Number(prices[a + 'USDT'] || 0)) }));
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
      el('home-trending').innerHTML = SYMBOLS.map((sym) => {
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
      }).join('');
      el('home-trending').querySelectorAll('.trend-row').forEach((row) => {
        row.addEventListener('click', () => {
          if (window.TradeApp) window.TradeApp.setSymbol(row.dataset.symbol);
          showView('trade');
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
        api('/api/account'),
        api('/api/futures/positions'),
      ]);
      renderIdentity(account);
      checkAdmin(account);
      const u = account.tg_user || {};
      el('profile-name').textContent = u.username ? '@' + u.username : (u.first_name || 'Trader');
      el('profile-tgid').textContent = u.id ? String(u.id) : '—';
      el('profile-created').textContent = account.created_at ? new Date(account.created_at).toLocaleDateString() : '—';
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

  // Switch between Home / Trade / Profile / Admin. Trade accepts a mode
  // ('spot' | 'futures') from the bottom nav. A mode-less open (trending
  // tap, admin close) keeps the current Trade mode instead of resetting it.
  function showView(name, mode) {
    const adminView = el('admin-view');
    if (adminView && !adminView.classList.contains('hidden') && window.AdminPanel) {
      window.AdminPanel.close();
    }
    ['home-view', 'trade-view', 'profile-view', 'admin-view'].forEach((id) => {
      const n = document.getElementById(id);
      if (n) n.classList.toggle('hidden', id !== name + '-view');
    });
    let navMode = mode;
    if (name === 'trade' && !navMode && window.TradeApp && window.TradeApp.getMode) {
      navMode = window.TradeApp.getMode();
    }
    document.querySelectorAll('.bn-item').forEach((b) => b.classList.remove('active'));
    // The Trade view has TWO nav items (Spot / Futures): highlight the one
    // matching the mode. The old selector always took the first
    // [data-view="trade"] (Spot), so Futures never looked selected.
    const sel = name === 'trade' && navMode
      ? `.bn-item[data-view="trade"][data-mode="${navMode}"]`
      : `.bn-item[data-view="${name}"]`;
    const nav = document.querySelector(sel);
    if (nav) nav.classList.add('active');
    if (name === 'trade') {
      if (window.TradeApp) {
        window.TradeApp.ensureChart();
        if (navMode) window.TradeApp.setMode(navMode);
      }
    }
    if (name === 'home') loadHome();
    if (name === 'profile') loadProfile();
  }
  window.showView = showView;

  function init() {
    document.querySelectorAll('.bn-item[data-view]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        showView(b.dataset.view, b.dataset.mode || undefined);
      });
    });
    document.querySelectorAll('.quick [data-go]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); showView('trade', a.dataset.go); }));
    const avatar = el('profile-avatar');
    if (avatar) avatar.addEventListener('click', () => showView('profile'));
    const tgid = el('profile-tgid');
    if (tgid) {
      tgid.addEventListener('click', () => {
        const v = tgid.textContent.trim();
        if (v && v !== '—' && navigator.clipboard) {
          navigator.clipboard.writeText(v).then(() => toast('Telegram ID copied')).catch(() => {});
        }
      });
    }
    // ?mode=spot|futures (e.g. from the Wallet page) opens the Trade view.
    // ?view=admin (from the Wallet page's Admin item) opens the Admin panel
    // once the account check confirms the admin (see checkAdmin above).
    const params = new URLSearchParams(location.search);
    if (params.get('view') === 'admin') openAdminOnLoad = true;
    const mode = params.get('mode');
    if (mode === 'spot' || mode === 'futures') showView('trade', mode);
    else showView('home');
    // Keep Home fresh while it is visible.
    setInterval(() => {
      const home = el('home-view');
      if (home && !home.classList.contains('hidden')) loadHome();
    }, 15000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
