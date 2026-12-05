// Wallet page: all balances with live USDT value.
// Identity is the numeric Telegram id (from /api/account).
(function () {
  async function refresh() {
    try {
      const [account, prices, positions] = await Promise.all([
        api('/api/account'),
        api('/api/prices'),
        api('/api/futures/positions'),
      ]);
      const balances = account.balances;
      // The Admin nav item must be visible on the Wallet page too, for the
      // admin account: without this the Admin button vanished the moment
      // the admin opened Wallet (this page never had the item at all).
      // A definitive non-admin response drops the persisted latch; a
      // failed fetch leaves it alone (see admin-panel.js).
      const nav = document.getElementById('nav-admin');
      if (account.is_admin) {
        // admin-panel.js is not loaded on this page, so persist the latch
        // here too — otherwise a Wallet reload never restores the button.
        try { localStorage.setItem('avenra_admin', '1'); } catch {}
        if (nav) nav.classList.remove('hidden');
      } else {
        try { localStorage.removeItem('avenra_admin'); } catch {}
        if (nav) nav.classList.add('hidden');
      }
      let total = 0;
      // Open positions count at mark-to-market (margin + unrealized PnL),
      // same as the header total: the margin left the USDT balance at open.
      for (const p of (positions.open || [])) {
        total += Number(p.margin || 0) + Number(p.unrealized_pnl || 0);
      }
      const rows = ASSETS.map((asset) => {
        const amount = Number(balances[asset] || 0);
        const price = asset === 'USDT' ? 1 : Number(prices.prices[asset + 'USDT'] || 0);
        const value = amount * price;
        total += value;
        return `<tr>
          <td><b>${asset}</b></td>
          <td>${fmtNum(amount)}</td>
          <td>${asset === 'USDT' ? '$1.00' : (price ? fmtUsd(price) : '—')}</td>
          <td>${fmtUsd(value)}</td>
        </tr>`;
      }).join('');
      document.getElementById('wallet-body').innerHTML = rows;
      if (window.Polish) window.Polish.allocation('wallet-alloc', ASSETS.map((a) => ({ asset: a, value: Number(balances[a] || 0) * (a === 'USDT' ? 1 : Number(prices.prices[a + 'USDT'] || 0)) })));
      document.getElementById('wallet-total-value').textContent = fmtUsd(total);
      // Header shows the plain number + the "USDT" label next to it.
      document.getElementById('total-balance-value').textContent = fmtNum(total, 2);
      // Show the numeric Telegram id (tap to copy).
      const tgId = account.tg_user ? String(account.tg_user.id) : account.uid;
      document.getElementById('uid-value').textContent = tgId;
    } catch (err) {
      toast(err.message, 'err');
    }
  }
  const KINDS = {
    spot_buy: 'Spot buy', spot_sell: 'Spot sell', limit_lock: 'Limit order placed', limit_fill: 'Limit order filled',
    limit_refund: 'Limit order cancelled', futures_open: 'Futures opened', futures_close: 'Futures closed',
    liquidation: 'Liquidation', admin_credit: 'Deposit (admin)', adjust: 'Adjustment', opening: 'Opening balance',
  };
  let ledgerAsset = '';
  async function loadLedger() {
    const box = document.getElementById('ledger-list');
    if (!box) return;
    try {
      const d = await api('/api/ledger?limit=40' + (ledgerAsset ? '&asset=' + ledgerAsset : ''));
      if (!d.entries.length) { box.innerHTML = '<p class="empty">No activity yet. Every balance change will be listed here.</p>'; return; }
      box.innerHTML = d.entries.map((e) => {
        const v = Number(e.delta);
        return `<div class="led-row"><div><b>${esc(KINDS[e.kind] || e.kind)}</b><small>${esc(new Date(e.created_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }))}</small></div>
          <div class="led-amt"><b class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${fmtNum(v, 6)} ${esc(e.asset)}</b><small>Balance ${fmtNum(e.balance_after, 6)}</small></div></div>`;
      }).join('');
    } catch (err) { box.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('#ledger-filter button');
    if (!b) return;
    ledgerAsset = b.dataset.a;
    document.querySelectorAll('#ledger-filter button').forEach((x) => x.classList.toggle('active', x === b));
    loadLedger();
  });
  window.refreshBalances = refresh;

  document.addEventListener('DOMContentLoaded', () => {
    // Telegram Mini App: tell Telegram the app is ready and expand to full height.
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      if (tg) { tg.ready(); tg.expand(); }
    } catch {}
    document.getElementById('uid-chip').addEventListener('click', () => {
      const id = document.getElementById('uid-value').textContent;
      navigator.clipboard?.writeText(id);
      toast('Telegram ID copied: ' + id);
    });
    // Show the Admin item at once if a previous session latched it,
    // instead of waiting for the first account fetch (slow tunnel =
    // no button until the fetch lands).
    try {
      if (localStorage.getItem('avenra_admin') === '1') {
        const nav = document.getElementById('nav-admin');
        if (nav) nav.classList.remove('hidden');
      }
    } catch {}
    refresh();
    loadLedger();
    setInterval(refresh, 5000);
    setInterval(loadLedger, 15000);
  });
})();
