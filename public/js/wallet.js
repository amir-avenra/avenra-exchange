// Wallet view: balances with live USDT value, a ring chart of the
// allocation, and the ledger (every balance change). Runs only while the
// Wallet tab is visible (lifecycle owned by app.js).
(function () {
  const $ = (id) => document.getElementById(id);
  let timers = [];
  let showAll = false;

  function ring(items, total) {
    const g = $('wallet-ring');
    if (!g) return;
    const C = 2 * Math.PI * 48;
    let offset = 0;
    g.innerHTML = total > 0 ? items.filter((i) => i.value > 0.005).map((i) => {
      const len = (i.value / total) * C;
      const seg = `<circle cx="60" cy="60" r="48" fill="none" stroke="${assetColor(i.asset)}" stroke-width="12" stroke-dasharray="${Math.max(0, len - 2).toFixed(2)} ${(C - Math.max(0, len - 2)).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 60 60)" stroke-linecap="butt"/>`;
      offset += len;
      return seg;
    }).join('') : '';
    const legend = $('wallet-legend');
    if (legend) legend.innerHTML = total > 0 ? items.filter((i) => i.value > 0.005).sort((a, b) => b.value - a.value)
      .map((i) => `<span style="--c:${assetColor(i.asset)}">${esc(i.asset)}<b>${(i.value / total * 100).toFixed(1)}%</b></span>`).join('') : '<span class="muted">No assets yet</span>';
  }

  async function refresh() {
    try {
      const [account, prices, positions] = await Promise.all([window.App.Session.get(), api('/api/prices'), api('/api/futures/positions')]);
      const balances = account.balances || {};
      const locked = account.locked || {};
      let total = 0;
      // Open positions count at mark-to-market (margin + unrealized PnL).
      for (const p of (positions.open || [])) total += Number(p.margin || 0) + Number(p.unrealized_pnl || 0);
      const items = [];
      let hidden = 0;
      const rows = ASSETS.map((asset) => {
        const free = Number(balances[asset] || 0);
        const lk = Number(locked[asset] || 0);
        const price = asset === 'USDT' ? 1 : Number(prices.prices[asset + 'USDT'] || 0);
        const value = (free + lk) * price;
        total += value;
        items.push({ asset, value });
        if (!showAll && asset !== 'USDT' && free + lk === 0) { hidden++; return ''; }
        return `<tr>
          <td><span class="asset-cell">${asset === 'USDT' ? '<i class="usdt-dot"></i>' : `<img class="coin-icon" src="/img/${asset.toLowerCase()}.svg" alt="">`}<b>${asset}</b></span></td>
          <td>${fmtNum(free)}${lk > 0 ? `<br><small class="muted">+ ${fmtNum(lk)} in orders</small>` : ''}</td>
          <td>${asset === 'USDT' ? '$1.00' : (price ? fmtUsd(price) : '—')}</td>
          <td>${fmtUsd(value)}</td>
        </tr>`;
      }).join('');
      // margin locked in positions belongs to the USDT slice of the ring
      const inPos = (positions.open || []).reduce((s, p) => s + Number(p.margin || 0) + Number(p.unrealized_pnl || 0), 0);
      items[0].value += inPos;
      $('wallet-body').innerHTML = rows;
      const more = $('wallet-more');
      if (more) { more.classList.toggle('hidden', hidden === 0 && !showAll); more.textContent = showAll ? 'Hide empty assets' : `Show ${hidden} more asset${hidden === 1 ? '' : 's'}`; }
      ring(items, total);
      $('wallet-total-value').textContent = fmtUsd(total);
      $('total-balance-value').textContent = fmt2(total);
      $('uid-value').textContent = account.tg_user ? String(account.tg_user.id) : account.uid;
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  const KINDS = {
    spot_buy: 'Spot buy', spot_sell: 'Spot sell', limit_lock: 'Limit order placed', limit_fill: 'Limit order filled',
    limit_refund: 'Limit order cancelled', futures_open: 'Futures opened', futures_close: 'Futures closed',
    liquidation: 'Liquidation', admin_credit: 'Deposit', admin_debit: 'Withdrawal', adjust: 'Adjustment', opening: 'Opening balance',
  };
  let ledgerAsset = '';
  async function loadLedger() {
    const box = $('ledger-list');
    if (!box) return;
    try {
      const d = await api('/api/ledger?limit=40' + (ledgerAsset ? '&asset=' + ledgerAsset : ''));
      if (!d.entries.length) { box.innerHTML = '<p class="empty">No activity yet. Every balance change will be listed here.</p>'; return; }
      box.innerHTML = d.entries.map((e) => {
        const v = Number(e.delta);
        return `<div class="led-row"><div><b>${esc(KINDS[e.kind] || e.kind)}</b><small>${esc(new Date(e.created_at).toLocaleString(I18n.loc('en-GB'), { dateStyle: 'short', timeStyle: 'short' }))}</small></div>
          <div class="led-amt"><b class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${fmtNum(v, 6)} ${esc(e.asset)}</b><small>Balance ${fmtNum(e.balance_after, 6)}</small></div></div>`;
      }).join('');
    } catch (err) { box.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('#ledger-filter button');
      if (b) {
        ledgerAsset = b.dataset.a;
        document.querySelectorAll('#ledger-filter button').forEach((x) => x.classList.toggle('active', x === b));
        loadLedger();
        return;
      }
      if (e.target.closest && e.target.closest('#wallet-more')) { showAll = !showAll; refresh(); return; }
      if (e.target.closest && e.target.closest('#uid-chip')) {
        const id = $('uid-value').textContent;
        if (navigator.clipboard) navigator.clipboard.writeText(id).catch(() => {});
        toast('Telegram ID copied: ' + id);
      }
    });
    window.App.register('wallet', {
      el: $('wallet-view'),
      enter() { refresh(); loadLedger(); timers = [setInterval(refresh, 5000), setInterval(loadLedger, 15000)]; },
      leave() { timers.forEach(clearInterval); timers = []; },
    });
  });
})();
