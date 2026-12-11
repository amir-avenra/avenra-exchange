// Price alerts (bell in the pair header) + Telegram notification switches
// (Profile). Server state only: nothing here is trusted for money.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let alertsCache = [];
  let maxActive = 10;

  const baseOf = (sym) => (window.BASE_OF && BASE_OF[sym]) || sym.replace('USDT', '');
  const sheetOpen = () => !!document.querySelector('.al-sheet');

  async function loadAlerts() {
    try {
      const d = await api('/api/alerts');
      alertsCache = d.alerts || [];
      maxActive = d.max_active || 10;
    } catch { /* keep the old list */ }
    paintBell();
    return alertsCache;
  }

  // A dot on the bell when the pair on screen has an active alert.
  function paintBell() {
    const b = $('alert-btn'), dot = $('alert-dot');
    if (!b || !window.TradeApp) return;
    const sym = TradeApp.getSymbol();
    const has = alertsCache.some((a) => a.status === 'active' && a.symbol === sym);
    b.classList.toggle('has', has);
    if (dot) dot.hidden = !has;
  }

  function when(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString(I18n.loc('en-US'), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function rowHtml(a) {
    const sym = a.symbol, b = baseOf(sym);
    if (a.status === 'active') {
      return `<div class="al-row"><div><b>${esc(b)} ${a.direction === 'above' ? 'rises to' : 'falls to'} $${esc(fmtPrice(sym, a.price))}</b><small>Active</small></div><button class="x" type="button" data-cancel="${esc(a.id)}" aria-label="Cancel alert for ${esc(b)}">Cancel</button></div>`;
    }
    return `<div class="al-row done"><div><b>${esc(b)} reached $${esc(fmtPrice(sym, a.price))}</b><small>${esc(when(a.triggered_at))}</small></div></div>`;
  }

  function listHtml() {
    const act = alertsCache.filter((a) => a.status === 'active');
    const done = alertsCache.filter((a) => a.status === 'triggered');
    let h = '';
    h += `<h5>Active (${act.length}/${maxActive})</h5>` + (act.length ? act.map(rowHtml).join('') : '<p class="note" style="margin:0 0 6px">No active alerts yet.</p>');
    if (done.length) h += '<h5 style="margin-top:12px">Recently reached</h5>' + done.map(rowHtml).join('');
    return h;
  }

  function openSheet() {
    if (sheetOpen() || !window.TradeApp) return;
    const sym = TradeApp.getSymbol();
    const b = baseOf(sym);
    const back = document.createElement('div');
    back.className = 'sheet-back al-sheet';
    back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Price alert for ${esc(b)}">
      <h4>Price alert · ${esc(b)}/USDT</h4>
      <p>We message you in Telegram once, when the price reaches your target.</p>
      <div class="al-now"><span>Current price</span><b id="al-now">—</b></div>
      <label class="al-field"><input id="al-price" type="text" inputmode="decimal" autocomplete="off" placeholder="Target price" aria-label="Target price"><span>USDT</span></label>
      <div class="al-chips" role="group" aria-label="Quick targets">
        <button type="button" data-pct="-5">−5%</button><button type="button" data-pct="-1">−1%</button><button type="button" data-pct="1">+1%</button><button type="button" data-pct="5">+5%</button>
      </div>
      <p class="al-hint" id="al-hint" aria-live="polite"></p>
      <div class="btns"><button type="button" data-x="0">Close</button><button type="button" class="ok" id="al-save">Set alert</button></div>
      <div class="al-list" id="al-list">${listHtml()}</div></div>`;
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); paintBell(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const input = back.querySelector('#al-price');
    const hint = back.querySelector('#al-hint');
    const nowEl = back.querySelector('#al-now');
    const px = () => Number(TradeApp.getPrice()) || 0;
    const setHint = (t, err) => { hint.textContent = t || ''; hint.classList.toggle('err', !!err); };
    const refreshNow = () => { const p = px(); nowEl.textContent = p ? '$' + fmtPrice(sym, p) : '—'; };
    refreshNow();
    const tick = setInterval(() => { if (!back.isConnected) return clearInterval(tick); refreshNow(); showDirection(); }, 2000);

    function showDirection() {
      const t = Number(input.value), p = px();
      if (!input.value.trim()) return setHint('');
      if (!(t > 0)) return setHint('Enter a price above 0.', true);
      if (!p) return setHint('');
      const diff = (t - p) / p * 100;
      if (Math.abs(diff) < 0.0001) return setHint('That is the current price. Pick a different target.', true);
      setHint(I18n.t(diff > 0 ? 'We will message you when {b} rises to {p} ({d} from now).' : 'We will message you when {b} falls to {p} ({d} from now).', { b, p: '$' + fmtPrice(sym, t), d: (diff > 0 ? '+' : '−') + Math.abs(diff).toFixed(2) + '%' }));
    }
    input.addEventListener('input', showDirection);

    async function repaintList() {
      await loadAlerts();
      const l = back.querySelector('#al-list');
      if (l) l.innerHTML = listHtml();
    }

    back.addEventListener('click', async (e) => {
      if (e.target === back) return close();
      const x = e.target.closest('button[data-x="0"]');
      if (x) return close();
      const chip = e.target.closest('button[data-pct]');
      if (chip) {
        const p = px();
        if (!p) return setHint('Waiting for the price. Try again in a moment.', true);
        const t = p * (1 + Number(chip.dataset.pct) / 100);
        input.value = fmtPrice(sym, t).replace(/,/g, '');
        return showDirection();
      }
      const c = e.target.closest('button[data-cancel]');
      if (c) {
        c.disabled = true;
        try { await api('/api/alerts/cancel', { method: 'POST', body: JSON.stringify({ id: Number(c.dataset.cancel) }) }); toast('Alert cancelled'); }
        catch (err) { toast(err.message, 'err'); }
        return repaintList();
      }
      if (e.target.closest('#al-save')) {
        const save = e.target.closest('#al-save');
        const price = input.value.trim().replace(/,/g, '');
        if (!price || !(Number(price) > 0)) return setHint('Enter a target price first.', true);
        save.disabled = true;
        try {
          await api('/api/alerts', { method: 'POST', body: JSON.stringify({ symbol: sym, price }) });
          toast('Alert set. We will message you in Telegram.');
          input.value = ''; setHint('');
          if (window.Polish && Polish.haptic) Polish.haptic('light');
          await repaintList();
        } catch (err) { setHint(err.message, true); }
        finally { save.disabled = false; }
      }
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(back);
    input.focus();
  }

  // ---- Profile switches ----------------------------------------------------
  async function loadNotify() {
    const boxes = document.querySelectorAll('input[data-notify]');
    if (!boxes.length) return;
    try {
      const prefs = await api('/api/prefs');
      boxes.forEach((b) => { b.checked = prefs.notify[b.dataset.notify] !== false; });
    } catch { /* leave defaults */ }
  }
  document.addEventListener('change', async (e) => {
    const b = e.target.closest && e.target.closest('input[data-notify]');
    if (!b) return;
    const want = b.checked;
    try { await api('/api/prefs/notify', { method: 'POST', body: JSON.stringify({ [b.dataset.notify]: want }) }); }
    catch (err) { b.checked = !want; toast(err.message || 'Could not save', 'err'); }
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('#alert-btn')) { e.stopPropagation(); openSheet(); }
  });
  // Keep the bell dot right when the pair changes and when Profile opens.
  window.addEventListener('hashchange', () => { paintBell(); loadNotify(); });
  setInterval(() => { if (!document.hidden && !sheetOpen()) loadAlerts(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAlerts(); });
  document.addEventListener('ex:pair', paintBell);
  loadAlerts(); loadNotify();
})();
