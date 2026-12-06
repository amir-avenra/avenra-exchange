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
    const tgId = account.tg_user ? String(account.tg_user.id) : '';
    let html = '';
    if (account.frozen) {
      html = `<b>Trading is paused on your account</b><p>You can still close positions and cancel orders. Contact support to trade again.</p>`;
    } else if (total < 1 && !open.length) {
      html = `<b>Your wallet is empty</b><p>Balances are credited by the admin. Send them your Telegram ID${tgId ? ' <code>' + esc(tgId) + '</code>' : ''}.</p>${tgId ? '<button class="next-btn" data-copy-id="' + esc(tgId) + '">Copy my ID</button>' : ''}`;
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

  let homeTimer = null;
  function init() {
    // Quick actions and the "next step" card are plain links to routes.
    document.addEventListener('click', (e) => {
      const copy = e.target.closest && e.target.closest('[data-copy-id]');
      if (copy) {
        if (navigator.clipboard) navigator.clipboard.writeText(copy.dataset.copyId).then(() => toast('Telegram ID copied')).catch(() => {});
        return;
      }
      const go = e.target.closest && e.target.closest('[data-go-route]');
      if (go) { e.preventDefault(); window.App.go(go.dataset.goRoute); }
    });
    const avatar = el('profile-avatar');
    if (avatar) avatar.addEventListener('click', () => window.App.go('profile'));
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
