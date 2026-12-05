// AVENRA polish layer: price flashes, offline banner, confirm sheet,
// haptics, allocation bar. Loaded after common.js; every feature is
// optional — if something here fails the exchange still works.
(function () {
  const tg = () => { try { return window.Telegram && window.Telegram.WebApp; } catch { return null; } };
  function haptic(kind) {
    try {
      const h = tg() && tg().HapticFeedback;
      if (!h) return;
      if (kind === 'ok') h.notificationOccurred('success');
      else if (kind === 'err') h.notificationOccurred('error');
      else h.impactOccurred('light');
    } catch { /* not in Telegram */ }
  }

  // ---- toast + haptics -----------------------------------------------------
  if (typeof window.toast === 'function') {
    const orig = window.toast;
    window.toast = function (msg, kind) { haptic(kind === 'err' ? 'err' : 'ok'); return orig(msg, kind); };
  }

  // ---- price flash ---------------------------------------------------------
  const FLASH = '.pc-price, .trend-price, #total-balance-value, #home-total-value, .ph-price';
  const last = new WeakMap();
  const num = (t) => Number(String(t).replace(/[^0-9.\-]/g, ''));
  function flash(node) {
    const el = node.nodeType === 3 ? node.parentElement : node;
    const target = el && el.closest && el.closest(FLASH);
    if (!target) return;
    const now = num(target.textContent);
    const prev = last.get(target);
    last.set(target, now);
    if (prev == null || !isFinite(now) || !isFinite(prev) || now === prev) return;
    const cls = now > prev ? 'flash-up' : 'flash-down';
    target.classList.remove('flash-up', 'flash-down');
    void target.offsetWidth;
    target.classList.add(cls);
  }
  new MutationObserver((muts) => { for (const m of muts) flash(m.target); })
    .observe(document.body, { childList: true, characterData: true, subtree: true });

  // ---- connection banner ---------------------------------------------------
  const banner = document.createElement('div');
  banner.className = 'net-banner';
  banner.setAttribute('role', 'status');
  banner.textContent = 'Connection lost — retrying…';
  document.body.appendChild(banner);
  let fails = 0;
  const show = (on) => banner.classList.toggle('show', on);
  window.addEventListener('offline', () => show(true));
  window.addEventListener('online', () => { fails = 0; show(false); });
  const origFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isApi = url.startsWith('/api');
    try {
      const res = await origFetch(input, init);
      if (isApi) { if (res.status < 500) { fails = 0; show(false); } else if (++fails >= 3) show(true); }
      return res;
    } catch (err) {
      if (isApi && ++fails >= 2) show(true);
      throw err;
    }
  };

  // ---- confirm sheet -------------------------------------------------------
  function confirmSheet({ title, text, rows = [], ok = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'sheet-back';
      back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h4>${esc(title)}</h4>${text ? `<p>${esc(text)}</p>` : ''}
        ${rows.length ? `<div class="rows">${rows.map((r) => `<div><span>${esc(r[0])}</span><b>${esc(r[1])}</b></div>`).join('')}</div>` : ''}
        <div class="btns"><button data-x="0">Cancel</button><button data-x="1" class="${danger ? 'danger' : 'ok'}">${esc(ok)}</button></div></div>`;
      const done = (v) => { back.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') done(false); };
      back.addEventListener('click', (e) => { if (e.target === back) done(false); const b = e.target.closest('button[data-x]'); if (b) done(b.dataset.x === '1'); });
      document.addEventListener('keydown', onKey);
      document.body.appendChild(back);
      back.querySelector('button[data-x="1"]').focus();
      haptic('light');
    });
  }

  // Closing a position is irreversible: ask first. Capture-phase so it runs
  // before trade.js' own handler, then re-dispatches the click once confirmed.
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('[data-close-pos]');
    if (!btn || btn.dataset.confirmed === '1') return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const card = btn.closest('.pos-item, .pos-card, tr, div');
    const ok = await confirmSheet({
      title: 'Close this position?',
      text: 'It closes at the current market price and the result is added to your balance.',
      ok: 'Close position', danger: true,
    });
    if (!ok) return;
    btn.dataset.confirmed = '1';
    btn.click();
    setTimeout(() => { delete btn.dataset.confirmed; }, 1500);
  }, true);

  // ---- allocation bar ------------------------------------------------------
  const COLORS = { USDT: '#26a17b', BTC: '#f7931a', ETH: '#627eea', BNB: '#f0b90b', SOL: '#9b6bff', XRP: '#9aa7b4' };
  function allocation(containerId, items) {
    const box = document.getElementById(containerId);
    if (!box) return;
    const rows = items.filter((i) => i.value > 0.005).sort((a, b) => b.value - a.value);
    const total = rows.reduce((s, i) => s + i.value, 0);
    if (!total) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.querySelector('.alloc-bar').innerHTML = rows.map((i) => `<i style="flex:${(i.value / total).toFixed(4)} 1 0;background:${COLORS[i.asset] || '#888'}"></i>`).join('');
    box.querySelector('.alloc-legend').innerHTML = rows.map((i) =>
      `<span style="--c:${COLORS[i.asset] || '#888'}">${esc(i.asset)}<b>${(i.value / total * 100).toFixed(1)}%</b></span>`).join('');
  }

  // ---- order confirmation (user can switch it off in Profile) --------------
  const confirmOn = () => { try { return localStorage.getItem('ex_confirm') !== '0'; } catch { return true; } };
  function confirmOrder(opts) { return confirmOn() ? confirmSheet({ ...opts, ok: opts.ok || 'Confirm' }) : Promise.resolve(true); }
  document.addEventListener('DOMContentLoaded', () => {
    const sw = document.getElementById('set-confirm');
    if (sw) {
      sw.checked = confirmOn();
      sw.addEventListener('change', () => { try { localStorage.setItem('ex_confirm', sw.checked ? '1' : '0'); } catch { /* private mode */ } });
    }
  });

  // ---- take-profit / stop-loss sheet ---------------------------------------
  function protectSheet(pos, mark) {
    const long = pos.side === 'long';
    const back = document.createElement('div');
    back.className = 'sheet-back';
    const fp = (v) => (v ? String(Number(v)) : '');
    back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Take-profit and stop-loss">
      <h4>TP / SL · ${esc(pos.symbol.replace('USDT', '/USDT'))} ${long ? 'Long' : 'Short'} ${esc(pos.leverage)}x</h4>
      <p>Closes the position automatically at the market price when it reaches the level. Leave a field empty to remove it.</p>
      <div class="rows"><div><span>Entry</span><b>${esc(fmtPrice(pos.symbol, pos.entry_price))}</b></div><div><span>Mark</span><b>${mark ? esc(fmtPrice(pos.symbol, mark)) : '—'}</b></div><div><span>Liquidation</span><b>${esc(fmtPrice(pos.symbol, pos.liquidation_price))}</b></div></div>
      <div class="field"><label>Take-profit price (${long ? 'above' : 'below'} mark)</label><input id="ps-tp" type="number" step="any" min="0" inputmode="decimal" value="${esc(fp(pos.tp_price))}"></div>
      <div class="field"><label>Stop-loss price (${long ? 'below' : 'above'} mark)</label><input id="ps-sl" type="number" step="any" min="0" inputmode="decimal" value="${esc(fp(pos.sl_price))}"></div>
      <p class="sheet-err" id="ps-err" role="alert"></p>
      <div class="btns"><button data-x="0">Cancel</button><button data-x="1" class="ok">Save</button></div></div>`;
    const done = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') done(); };
    back.addEventListener('click', async (e) => {
      if (e.target === back) return done();
      const b = e.target.closest('button[data-x]');
      if (!b) return;
      if (b.dataset.x === '0') return done();
      b.disabled = true;
      try {
        await api('/api/futures/protect', { method: 'POST', body: JSON.stringify({
          positionId: Number(pos.id), tp: back.querySelector('#ps-tp').value.trim(), sl: back.querySelector('#ps-sl').value.trim() }) });
        done(); toast('TP/SL saved');
        document.dispatchEvent(new Event('avenra:refresh'));
      } catch (err) { back.querySelector('#ps-err').textContent = err.message; b.disabled = false; haptic('err'); }
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(back);
    back.querySelector('#ps-tp').focus();
  }

  // ---- portfolio history (Home hero) ----------------------------------------
  let histRange = '1d';
  function drawHistory(data) {
    const box = document.getElementById('home-hist');
    if (!box) return;
    const svg = box.querySelector('.hist-svg');
    const chg = document.getElementById('hist-chg');
    const pts = (data.points || []).map((p) => ({ t: Date.parse(p.ts), v: Number(p.value) })).filter((p) => isFinite(p.v));
    if (data.current != null) pts.push({ t: Date.now(), v: Number(data.current) });
    box.classList.toggle('thin', pts.length < 2);
    if (data.change != null && pts.length >= 2) {
      const up = data.change >= 0;
      chg.className = 'hist-chg ' + (up ? 'up' : 'down');
      chg.textContent = `${up ? '▲' : '▼'} ${fmtUsd(Math.abs(data.change))} (${data.change_pct >= 0 ? '+' : ''}${(data.change_pct || 0).toFixed(2)}%)`;
    } else { chg.className = 'hist-chg'; chg.textContent = 'Collecting data…'; }
    if (pts.length < 2) { svg.innerHTML = ''; return; }
    const W = 300, H = 80, pad = 6;
    const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
    let lo = Math.min(...pts.map((p) => p.v)), hi = Math.max(...pts.map((p) => p.v));
    if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
    const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
    const y = (v) => pad + (1 - (v - lo) / (hi - lo)) * (H - pad * 2);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
    const up = pts[pts.length - 1].v >= pts[0].v;
    const c = up ? '#12d58a' : '#ff4d63';
    svg.innerHTML = `<defs><linearGradient id="hg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".35"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
      <path d="${line}L${W},${H}L0,${H}Z" fill="url(#hg)"/><path d="${line}" fill="none" stroke="${c}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
      <circle cx="${x(pts[pts.length - 1].t).toFixed(1)}" cy="${y(pts[pts.length - 1].v).toFixed(1)}" r="3" fill="${c}"/>`;
  }
  async function loadHistory() {
    try { drawHistory(await api('/api/portfolio/history?range=' + histRange)); } catch { /* keep last curve */ }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.hist-tabs button');
    if (!b) return;
    histRange = b.dataset.range;
    document.querySelectorAll('.hist-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    haptic('light');
    loadHistory();
  });

  window.Polish = { confirm: confirmSheet, confirmOrder, protectSheet, loadHistory, allocation, haptic };
})();
