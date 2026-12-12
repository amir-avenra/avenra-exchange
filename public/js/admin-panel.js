// Admin view (registered with app.js as 'admin'). Visibility is decided by
// the server through App.Session — this file never shows or hides tabs.
//
// Overview: KPIs, price-feed health, move funds (credit / debit + note).
// Users:    search + sort, and a full "user card" sheet with every action.
// Positions: live positions with a chart each (entry / liq / mark lines).
// Audit:    every admin action, newest first.
//
// Timers run ONLY while the view is visible (enter/leave lifecycle).
(function () {
  const charts = new Map(); // position id -> chart record
  let pollCount = 0;
  let tab = 'overview';
  let timers = [];
  let userQuery = '';
  let userSort = 'newest';
  let creditDir = 'credit';
  let wired = false;
  let searchDebounce = null;
  let userTag = '';
  let sheetTags = []; // tags being edited in the open user card
  const PRESET_TAGS = ['VIP', 'Watch', 'Suspicious'];

  const $ = (id) => document.getElementById(id);
  const el = $;

  const tgOf = (u) => (u.telegram && u.telegram.username) ? '@' + u.telegram.username
    : (u.telegram && u.telegram.first_name) ? u.telegram.first_name : '';

  function ago(iso) {
    if (!iso) return 'never';
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 48) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }

  function kpi(label, value, sub, tone) {
    return `<div class="kpi${tone ? ' ' + tone : ''}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  }

  // ---- overview ----------------------------------------------------------
  async function loadOverview() {
    try {
      const d = await api('/api/admin/overview');
      const n = (v) => Number(v || 0);
      el('admin-stats').innerHTML =
        kpi('Users', fmtNum(n(d.users), 0), `+${n(d.new_users_24h)} today · +${n(d.new_users_7d)} this week`) +
        kpi('Active 24h', fmtNum(n(d.active_users_24h), 0), 'traded in the last 24 hours') +
        kpi('Frozen', fmtNum(n(d.frozen_users), 0), 'cannot open new trades', n(d.frozen_users) ? 'warn' : '') +
        kpi('USDT in wallets', fmtUsd(n(d.total_usdt_balances)), 'free balances') +
        kpi('Open positions', fmtNum(n(d.open_positions), 0), `notional ${fmtUsd(n(d.open_notional))}`) +
        kpi('Margin locked', fmtUsd(n(d.locked_margin)), `${fmtNum(n(d.open_orders), 0)} open limit orders`) +
        kpi('Volume 24h', fmtUsd(n(d.volume_24h)), `${fmtNum(n(d.trades_24h), 0)} trades`) +
        kpi('Fees 24h', fmtUsd(n(d.fees_24h)), `${fmtNum(n(d.total_trades), 0)} trades all-time`) +
        kpi('Liquidations 24h', fmtNum(n(d.liquidations_24h), 0), 'forced closes', n(d.liquidations_24h) ? 'bad' : '');
      renderHealth(d.health || {});
      renderErrors(d.errors);
    } catch (err) {
      el('admin-stats').innerHTML = `<p class="empty">${esc(err.message)}</p>`;
    }
  }


  // ---- server errors (from the overview) ----------------------------------
  function renderErrors(e) {
    const box = el('admin-errors');
    if (!box || !e) return;
    const max = Math.max(1, ...e.hourly);
    const bars = e.hourly.map((v, i) => `<i style="height:${Math.max(v ? 12 : 3, Math.round(v / max * 100))}%" class="${v ? 'on' : ''}" title="${v} error${v === 1 ? '' : 's'}, ${24 - i}h ago"></i>`).join('');
    const top = e.top_routes.length
      ? e.top_routes.map((r) => `<div class="srow"><span><b>${esc(r.route)}</b><br><small>last ${ago(r.last)}</small></span><span class="srow-r"><b>${fmtNum(r.count, 0)}</b></span></div>`).join('')
      : '';
    const recent = e.recent.length
      ? '<h5 class="sub-h">Latest errors</h5>' + e.recent.map((r) => `<div class="srow"><span><b>${esc(r.route)}</b><br><small>${esc(r.message)}</small></span><span class="srow-r"><small>${ago(r.at)}</small></span></div>`).join('')
      : '';
    box.innerHTML = `<div class="kpis kpis2">${kpi('Server errors 24h', fmtNum(e.errors_24h, 0), e.errors_24h ? 'something failed on the server' : 'none, all good', e.errors_24h ? 'bad' : '')}${kpi('Rate-limited 24h', fmtNum(e.rate_limited_24h, 0), 'requests refused: too many', e.rate_limited_24h > 50 ? 'warn' : '')}</div>`
      + `<div class="err-bars" role="img" aria-label="Server errors per hour, last 24 hours">${bars}</div><div class="err-axis"><span>24h ago</span><span>now</span></div>`
      + (top ? '<h5 class="sub-h">Where they happen</h5>' + top : '') + recent
      + '<p class="note" style="margin:8px 0 0">Counted since the server last started.</p>';
  }

  // ---- 30-day trends -------------------------------------------------------
  const trend = { metric: 'volume', days: 30, data: null, sel: null };
  const TREND_LABEL = { volume: 'Volume', new_users: 'New users', active_users: 'Active users' };
  async function loadTrends() {
    const box = el('trend-chart');
    if (!box) return;
    try {
      const d = await api('/api/admin/trends?days=' + trend.days);
      trend.data = d.series; trend.sel = null;
      drawTrend();
    } catch (err) { box.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
  }
  function drawTrend() {
    const box = el('trend-chart'), sum = el('trend-sum');
    const rows = trend.data || [];
    if (!rows.length) return;
    const val = (r) => Number(r[trend.metric] || 0);
    const isUsd = trend.metric === 'volume';
    const fmtV = (v) => isUsd ? fmtUsd(v) : fmtNum(v, 0);
    const total = rows.reduce((s, r) => s + (trend.metric === 'active_users' ? 0 : val(r)), 0);
    const peak = rows.reduce((m, r) => (val(r) > val(m) ? r : m), rows[0]);
    const last = rows[rows.length - 1];
    const sel = trend.sel != null ? rows[trend.sel] : null;
    sum.innerHTML = sel
      ? `<b>${fmtV(val(sel))}</b><span>${esc(sel.day)}</span>`
      : (trend.metric === 'active_users'
        ? `<b>${fmtV(val(last))}</b><span>today · best day ${fmtV(val(peak))} (${esc(peak.day.slice(5))})</span>`
        : `<b>${fmtV(total)}</b><span>in ${trend.days} days · best day ${fmtV(val(peak))} (${esc(peak.day.slice(5))})</span>`);
    const W = 320, H = 120, padB = 16, n = rows.length, gap = n > 45 ? 1 : 2;
    const bw = (W - gap * (n - 1)) / n;
    const max = Math.max(1, ...rows.map(val));
    const bars = rows.map((r, i) => {
      const h = Math.max(val(r) ? 2 : 0.5, (val(r) / max) * (H - padB - 6));
      const x = i * (bw + gap), y = H - padB - h;
      return `<rect class="tr-bar${trend.sel === i ? ' sel' : ''}" x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" rx="${Math.min(2, bw / 2).toFixed(1)}" data-i="${i}"/>`;
    }).join('');
    const hit = rows.map((r, i) => `<rect class="tr-hit" x="${(i * (bw + gap) - gap / 2).toFixed(2)}" y="0" width="${(bw + gap).toFixed(2)}" height="${H - padB}" data-i="${i}"/>`).join('');
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <line class="tr-grid" x1="0" x2="${W}" y1="${H - padB}" y2="${H - padB}"/>${bars}${hit}</svg>
      <div class="tr-axis"><span>${esc(rows[0].day.slice(5))}</span><span>${esc(rows[Math.floor(n / 2)].day.slice(5))}</span><span>${esc(last.day.slice(5))}</span></div>`;
    box.setAttribute('aria-label', `${TREND_LABEL[trend.metric]} per day, last ${trend.days} days`);
  }
  function bindTrends() {
    const panel = el('admin-trend-panel');
    if (!panel || panel.dataset.bound) return;
    panel.dataset.bound = '1';
    panel.addEventListener('click', (e) => {
      const m = e.target.closest('#trend-metric [data-m]');
      if (m) { trend.metric = m.dataset.m; trend.sel = null; document.querySelectorAll('#trend-metric .chip').forEach((b) => b.classList.toggle('active', b === m)); return drawTrend(); }
      const d = e.target.closest('#trend-range [data-d]');
      if (d) { trend.days = Number(d.dataset.d); document.querySelectorAll('#trend-range .chip').forEach((b) => b.classList.toggle('active', b === d)); return loadTrends(); }
      const bar = e.target.closest('[data-i]');
      if (bar) { const i = Number(bar.dataset.i); trend.sel = trend.sel === i ? null : i; drawTrend(); }
    });
  }

  const LEVEL_ICON = { critical: '🚨', warn: '⚠️', info: 'ℹ️' };
  async function loadAlerts() {
    const box = el('admin-alerts');
    if (!box) return;
    try {
      const d = await api('/api/admin/alerts');
      box.innerHTML = d.alerts.length ? d.alerts.slice(0, 12).map((a) =>
        `<div class="alert-row ${esc(a.level)}"><span class="al-ic" aria-hidden="true">${LEVEL_ICON[a.level] || ''}</span><div><b>${esc(a.title)}</b><small>${esc(a.detail)}</small></div><time>${ago(a.ts)}</time></div>`
      ).join('') : '<p class="empty">No alerts. You will also get a Telegram message when one fires.</p>';
    } catch (err) { box.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
  }

  function renderHealth(h) {
    const rows = Object.entries(h.prices || {});
    const stale = rows.filter(([, v]) => !v.fresh).length;
    const ok = h.db !== false && stale === 0 && rows.length > 0;
    const chip = el('admin-health');
    if (chip) {
      chip.dataset.state = ok ? 'ok' : (h.db === false ? 'bad' : 'warn');
      const b = chip.querySelector('b');
      if (b) b.textContent = h.db === false ? 'Database down' : stale ? `${stale} feed${stale > 1 ? 's' : ''} stale` : rows.length ? 'All systems normal' : 'Waiting for prices';
    }
    const feed = el('admin-feed');
    if (feed) {
      feed.innerHTML = rows.length ? rows.map(([sym, v]) =>
        `<div class="feed-row ${v.fresh ? 'ok' : 'stale'}"><i></i><span>${esc(sym.replace('USDT', '/USDT'))}</span><b>${v.price ? fmtPrice(sym, v.price) : '—'}</b><small>${v.age_ms == null ? '—' : (v.age_ms < 1000 ? '<1s' : Math.round(v.age_ms / 1000) + 's')}</small></div>`
      ).join('') : '<p class="empty">No price data yet.</p>';
    }
  }

  async function credit() {
    let uid = el('admin-credit-uid').value.trim();
    if (/^\d+$/.test(uid)) uid = 'tg:' + uid;
    const asset = el('admin-credit-asset').value;
    const amount = el('admin-credit-amount').value.trim();
    const note = el('admin-credit-note').value.trim();
    const result = el('admin-credit-result');
    if (!uid) return toast('Enter a Telegram ID', 'err');
    if (!amount || Number(amount) <= 0) return toast('Enter a positive amount', 'err');
    const verb = creditDir === 'debit' ? 'Debit' : 'Credit';
    if (creditDir === 'debit' && !confirm(`Debit ${amount} ${asset} from ${uid}?`)) return;
    const btn = el('admin-credit-btn');
    btn.disabled = true;
    try {
      const data = await api('/api/admin/credit', { method: 'POST', body: JSON.stringify({ uid, asset, amount, direction: creditDir, note }) });
      result.textContent = `${verb}ed ${fmtNum(amount)} ${asset} ${creditDir === 'debit' ? 'from' : 'to'} ${uid}. New ${asset} balance: ${fmtNum(data.balance)}`;
      toast(`${verb}ed ${fmtNum(amount)} ${asset}`);
      el('admin-credit-amount').value = '';
      el('admin-credit-note').value = '';
      loadOverview();
      if (tab === 'users') loadUsers();
    } catch (err) {
      result.textContent = '';
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  function setCreditDir(dir) {
    creditDir = dir === 'debit' ? 'debit' : 'credit';
    el('adm-dir').querySelectorAll('button').forEach((b) => {
      const on = b.dataset.dir === creditDir;
      b.classList.toggle('buy-on', on && creditDir === 'credit');
      b.classList.toggle('sell-on', on && creditDir === 'debit');
    });
    const btn = el('admin-credit-btn');
    btn.textContent = creditDir === 'debit' ? 'Debit balance' : 'Credit balance';
    btn.classList.toggle('buy', creditDir === 'credit');
    btn.classList.toggle('sell', creditDir === 'debit');
  }

  // ---- users -------------------------------------------------------------
  async function loadUsers() {
    const box = el('admin-users');
    try {
      const qs = new URLSearchParams({ sort: userSort, limit: '100' });
      if (userQuery) qs.set('q', userQuery);
      if (userTag) qs.set('tag', userTag);
      const d = await api('/api/admin/users?' + qs);
      const tf = el('admin-tagfilter');
      if (tf) {
        const all = new Set([...(d.tags || []), ...(userTag ? [userTag] : [])]);
        tf.innerHTML = all.size ? [`<button class="chip${userTag ? '' : ' active'}" data-tag="">All tags</button>`, ...[...all].sort().map((t) => `<button class="chip${t.toLowerCase() === userTag.toLowerCase() ? ' active' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`)].join('') : '';
      }
      if (!d.users.length) {
        box.innerHTML = `<p class="empty">${userQuery || userTag ? 'No user matches.' : 'No users yet.'}</p>`;
        return;
      }
      box.innerHTML = `<p class="muted count">${fmtNum(d.total, 0)} user${d.total === 1 ? '' : 's'}${d.total > d.users.length ? ` · showing ${d.users.length}` : ''}</p>` +
        d.users.map((u) => {
          const name = tgOf(u);
          return `<button class="urow${u.frozen ? ' is-frozen' : ''}" data-user="${esc(u.uid)}">
            <span class="u-main"><b>${esc(String(u.telegram_id || u.uid))}</b>${name ? `<em>${esc(name)}</em>` : ''}${(u.frozen || (u.tags || []).length || u.has_note) ? `<span class="u-tags">${u.frozen ? '<i class="tag bad">frozen</i>' : ''}${(u.tags || []).slice(0, 3).map((t) => `<i class="tag">${esc(t)}</i>`).join('')}${u.has_note ? '<i class="tag has-note" title="Has a note">note</i>' : ''}</span>` : ''}</span>
            <span class="u-nums"><b>${fmtUsd(u.equity)}</b><small>${u.open_positions} open · ${u.trades} trades · ${ago(u.last_trade_at)}</small></span>
          </button>`;
        }).join('');
    } catch (err) {
      box.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
    }
  }

  // ---- user card (sheet) ---------------------------------------------------
  let sheetUid = null;

  function ensureSheet() {
    let s = el('admin-sheet');
    if (s) return s;
    s = document.createElement('div');
    s.id = 'admin-sheet';
    s.className = 'asheet hidden';
    s.innerHTML = '<div class="asheet-back" data-sheet-close></div><div class="asheet-body" role="dialog" aria-modal="true"><div class="asheet-grab"></div><div id="admin-sheet-content"></div></div>';
    document.body.appendChild(s);
    s.addEventListener('click', onSheetClick);
    return s;
  }

  function closeSheet() {
    const s = el('admin-sheet');
    if (s) s.classList.add('hidden');
    document.body.classList.remove('sheet-open');
    sheetUid = null;
  }

  async function openUser(uid) {
    const s = ensureSheet();
    sheetUid = uid;
    s.classList.remove('hidden');
    document.body.classList.add('sheet-open');
    const box = el('admin-sheet-content');
    if (!box.dataset.uid || box.dataset.uid !== uid) box.innerHTML = '<div class="skel-rows" role="status" aria-label="Loading"><i></i><i></i><i></i><i></i></div>';
    box.dataset.uid = uid;
    try {
      const d = await api('/api/admin/user?uid=' + encodeURIComponent(uid));
      if (sheetUid !== uid) return; // closed or switched meanwhile
      sheetTags = ((d.meta && d.meta.tags) || []).slice();
      box.innerHTML = userCardHtml(d);
    } catch (err) {
      box.innerHTML = `<p class="empty">${esc(err.message)}</p><button class="mini-btn neutral" data-sheet-close>Close</button>`;
    }
  }

  function tagEditHtml() {
    return sheetTags.length ? sheetTags.map((t, i) => `<span class="tag-pill">${esc(t)}<button type="button" data-rm-tag="${i}" aria-label="Remove tag ${esc(t)}">×</button></span>`).join('') : '<span class="muted">No tags yet</span>';
  }
  function addSheetTag(raw) {
    const t = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    if (sheetTags.length >= 8) return toast('Up to 8 tags', 'err');
    if (sheetTags.some((x) => x.toLowerCase() === t.toLowerCase())) return;
    sheetTags.push(t);
    const box = el('sheet-tags');
    if (box) box.innerHTML = tagEditHtml();
  }

  function userCardHtml(d) {
    const name = tgOf(d);
    const bal = Object.entries(d.balances || {}).filter(([, v]) => Number(v) > 0)
      .map(([a, v]) => `<span class="bal"><b>${fmtNum(v, 6)}</b> ${a}</span>`).join('') || '<span class="muted">No balances</span>';
    const pos = (d.positions || []).map((p) => {
      const pnl = Number(p.unrealized_pnl || 0);
      return `<div class="srow"><span><b>${esc(p.symbol.replace('USDT', '/USDT'))}</b> <i class="tag ${p.side === 'long' ? 'up' : 'down'}">${p.side} ${p.leverage}x</i><br><small>entry ${fmtPrice(p.symbol, p.entry_price)} · margin ${fmtUsd(p.margin)}</small></span>
        <span class="srow-r"><b class="${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}</b><button class="mini-btn danger" data-force-close="${p.id}">Close</button></span></div>`;
    }).join('') || '<p class="muted">None</p>';
    const ord = (d.orders || []).map((o) =>
      `<div class="srow"><span><b>${esc(o.symbol.replace('USDT', '/USDT'))}</b> <i class="tag ${o.side === 'buy' ? 'up' : 'down'}">${esc(o.side)} limit</i><br><small>${fmtQty(o.symbol, o.qty)} @ ${fmtPrice(o.symbol, o.price)}</small></span>
        <span class="srow-r"><button class="mini-btn neutral" data-cancel-order="${o.id}">Cancel</button></span></div>`
    ).join('') || '<p class="muted">None</p>';
    const trades = (d.trades || []).slice(0, 12).map((t) => {
      const pnl = t.realized_pnl == null ? null : Number(t.realized_pnl);
      return `<div class="srow"><span><b>${esc(t.symbol.replace('USDT', '/USDT'))}</b> <small>${esc(t.kind || t.side || '')} · ${fmtQty(t.symbol, t.qty)} @ ${fmtPrice(t.symbol, t.price)}</small><br><small>${ago(t.created_at)}</small></span>
        <span class="srow-r">${pnl == null ? '' : `<b class="${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}</b>`}</span></div>`;
    }).join('') || '<p class="muted">None</p>';
    const ledger = (d.ledger || []).slice(0, 12).map((l) => {
      const amt = Number(l.amount);
      return `<div class="srow"><span><b>${esc(String(l.kind || '').replace(/_/g, ' '))}</b> <small>${esc(l.asset)}</small><br><small>${ago(l.created_at)}</small></span>
        <span class="srow-r"><b class="${amt >= 0 ? 'up' : 'down'}">${amt >= 0 ? '+' : ''}${fmtNum(amt, 6)}</b></span></div>`;
    }).join('') || '<p class="muted">None</p>';
    const frozenBlock = d.frozen
      ? `<div class="note bad">Frozen${d.frozen_reason ? ': ' + esc(d.frozen_reason) : ''}. Can still close positions and cancel orders.</div>
         <button class="mini-btn neutral" data-freeze="0">Unfreeze account</button>`
      : `<div class="freeze-row"><input id="sheet-freeze-reason" type="text" maxlength="200" placeholder="Reason (optional)"><button class="mini-btn danger" data-freeze="1">Freeze</button></div>`;
    return `
      <div class="sheet-head">
        <div><h2>${esc(String(d.telegram_id || d.uid))}</h2><p class="muted">${name ? esc(name) + ' · ' : ''}joined ${ago(d.created_at)}</p></div>
        <button class="icon-x" data-sheet-close aria-label="Close">×</button>
      </div>
      <div class="sheet-kpis">
        <div class="kpi"><span>Equity</span><b>${fmtUsd(d.equity)}</b></div>
        <div class="kpi"><span>Realized (last 20)</span><b class="${Number(d.realized_pnl_recent) >= 0 ? 'up' : 'down'}">${fmtUsd(d.realized_pnl_recent)}</b></div>
      </div>
      <div class="bals">${bal}</div>
      <h4>Account status</h4>${frozenBlock}
      <h4>Move funds</h4>
      <div class="credit-grid sheet-credit">
        <select id="sheet-dir"><option value="credit">Credit</option><option value="debit">Debit</option></select>
        <select id="sheet-asset">${ASSETS.map((a) => `<option>${a}</option>`).join('')}</select>
        <input id="sheet-amount" type="number" step="any" min="0" placeholder="Amount">
      </div>
      <input id="sheet-note" type="text" maxlength="200" placeholder="Note (audit log)">
      <button class="submit buy" data-sheet-credit>Apply</button>
      <h4>Tags &amp; private note</h4>
      <div class="tag-edit" id="sheet-tags">${tagEditHtml()}</div>
      <div class="tag-add"><input id="sheet-tag-input" type="text" maxlength="24" placeholder="Add a tag (Enter)"><div class="chip-row">${PRESET_TAGS.map((t) => `<button class="chip" type="button" data-add-tag="${t}">+ ${t}</button>`).join('')}</div></div>
      <textarea id="sheet-note-text" maxlength="500" rows="3" placeholder="Private note (only admins see it)">${esc((d.meta && d.meta.note) || '')}</textarea>
      <button class="mini-btn neutral" type="button" data-save-meta>Save tags &amp; note</button>
      ${d.meta && d.meta.updated_at ? `<p class="muted meta-by">Last edited ${ago(d.meta.updated_at)}${d.meta.updated_by ? ' by ' + esc(String(d.meta.updated_by).replace('tg:', '')) : ''}</p>` : ''}
      <h4>Open positions (${(d.positions || []).length})</h4>${pos}
      <h4>Open orders (${(d.orders || []).length})</h4>${ord}
      <h4>Recent trades</h4>${trades}
      <h4>Ledger</h4>${ledger}`;
  }

  async function onSheetClick(e) {
    const t = e.target;
    if (t.closest('[data-sheet-close]')) return closeSheet();
    const uid = sheetUid;
    const act = async (fn) => { try { await fn(); } catch (err) { toast(err.message, 'err'); } if (uid && sheetUid === uid) openUser(uid); loadOverview(); };
    const addT = t.closest('[data-add-tag]');
    if (addT) return addSheetTag(addT.dataset.addTag);
    const rmT = t.closest('[data-rm-tag]');
    if (rmT) { sheetTags.splice(Number(rmT.dataset.rmTag), 1); el('sheet-tags').innerHTML = tagEditHtml(); return; }
    if (t.closest('[data-save-meta]')) {
      const pending = el('sheet-tag-input');
      if (pending && pending.value.trim()) { addSheetTag(pending.value); pending.value = ''; }
      return act(async () => { await api('/api/admin/user/meta', { method: 'POST', body: JSON.stringify({ uid, tags: sheetTags, note: el('sheet-note-text').value }) }); toast('Saved'); loadUsers(); });
    }
    const fc = t.closest('[data-force-close]');
    if (fc) {
      if (!confirm('Force-close this position at the current mark price?')) return;
      return act(async () => { await api('/api/admin/position/close', { method: 'POST', body: JSON.stringify({ positionId: Number(fc.dataset.forceClose) }) }); toast('Position closed'); });
    }
    const co = t.closest('[data-cancel-order]');
    if (co) return act(async () => { await api('/api/admin/order/cancel', { method: 'POST', body: JSON.stringify({ orderId: Number(co.dataset.cancelOrder) }) }); toast('Order cancelled'); });
    const fr = t.closest('[data-freeze]');
    if (fr) {
      const frozen = fr.dataset.freeze === '1';
      const reason = frozen ? (el('sheet-freeze-reason') || {}).value || '' : '';
      return act(async () => { await api('/api/admin/freeze', { method: 'POST', body: JSON.stringify({ uid, frozen, reason }) }); toast(frozen ? 'Account frozen' : 'Account unfrozen'); });
    }
    if (t.closest('[data-sheet-credit]')) {
      const direction = el('sheet-dir').value, asset = el('sheet-asset').value;
      const amount = el('sheet-amount').value.trim(), note = el('sheet-note').value.trim();
      if (!amount || Number(amount) <= 0) return toast('Enter a positive amount', 'err');
      if (direction === 'debit' && !confirm(`Debit ${amount} ${asset}?`)) return;
      return act(async () => { await api('/api/admin/credit', { method: 'POST', body: JSON.stringify({ uid, asset, amount, direction, note }) }); toast('Balance updated'); });
    }
  }

  // ---- audit -------------------------------------------------------------
  const AUDIT_LABEL = { credit: 'Credited', debit: 'Debited', admin_credit: 'Moved funds', freeze: 'Froze account', user_meta: 'Edited tags or note', unfreeze: 'Unfroze account', force_close: 'Force-closed position', cancel_order: 'Cancelled order' };
  async function loadAudit() {
    const box = el('admin-audit');
    try {
      const d = await api('/api/admin/audit?limit=100');
      if (!d.entries.length) { box.innerHTML = '<p class="empty">No admin actions yet.</p>'; return; }
      box.innerHTML = d.entries.map((a) => {
        const det = a.details || a.detail || {};
        const bits = Object.entries(det).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${esc(k)} ${esc(typeof v === 'object' ? JSON.stringify(v) : String(v))}`).join(' · ');
        return `<div class="srow"><span><b>${esc(AUDIT_LABEL[a.action] || String(a.action).replace(/_/g, ' '))}</b><br><small>${bits}</small></span><span class="srow-r"><small>${esc(String(a.actor || '').replace('tg:', ''))}<br>${ago(a.created_at)}</small></span></div>`;
      }).join('');
    } catch (err) {
      box.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
    }
  }

  const chartCols = () => (window.Theme ? window.Theme.colors() : { text: '#848e9c', grid: 'rgba(255,255,255,.04)', border: 'rgba(255,255,255,.08)' });
  if (window.Theme) window.Theme.onChange(() => {
    const c = chartCols();
    charts.forEach((rec) => { try { rec.chart.applyOptions({ layout: { textColor: c.text }, grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } }, rightPriceScale: { borderColor: c.border }, timeScale: { borderColor: c.border } }); } catch { /* disposed */ } });
  });

  // ---- live open positions (with a mini live chart each) ------------------
  // Every position chart has its OWN timeframe (the admin's choice per
  // position, remembered across reloads). Changing one chart's timeframe
  // re-fetches only that chart's candles — the other charts are untouched.
  const ADMIN_TFS = ['1m', '5m', '15m', '1h', '4h'];
  function posTf(id) {
    try {
      const saved = localStorage.getItem('avenra_admin_tf_' + id);
      if (saved && ADMIN_TFS.includes(saved)) return saved;
    } catch {}
    return '15m';
  }

  // Short age label for a position: "45s", "12m", "2h 15m", "3d".
  function ageLabel(createdAt) {
    const s = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd';
  }

  function posCardHtml(p) {
    const pnl = Number(p.unrealized_pnl || 0);
    const margin = Number(p.margin || 0);
    const roe = margin ? (pnl / margin) * 100 : 0;
    const mark = Number(p.mark_price || 0);
    const liq = Number(p.liquidation_price || 0);
    // Distance from the mark to the liquidation price, as % of the mark:
    // how much room the position has left before it liquidates.
    const liqDist = mark && liq ? (p.side === 'long' ? (mark - liq) / mark : (liq - mark) / mark) * 100 : null;
    const sideCls = p.side === 'long' ? 'long' : 'short';
    const who = p.user_name ? `${esc(p.user)} <span class="muted">(${esc(p.user_name)})</span>` : esc(p.user);
    const tf = posTf(p.id);
    const tfBtns = ADMIN_TFS.map((t) =>
      `<button class="tf-btn${t === tf ? ' active' : ''}" data-pos-tf="${t}">${t}</button>`).join('');
    return `<div class="pos-card" data-pos-id="${p.id}">
      <div class="pos-head">
        <div class="pos-who"><b>${who}</b></div>
        <span class="side-badge ${sideCls}">${p.side.toUpperCase()} ${p.leverage}x</span>
      </div>
      <div class="pos-sym">${p.symbol.replace('USDT', '/USDT')}</div>
      <div class="pos-nums">
        <div class="pos-num"><span>Entry</span><b>${fmtPrice(p.symbol, p.entry_price)}</b></div>
        <div class="pos-num"><span>Mark</span><b data-mark>${p.mark_price ? fmtPrice(p.symbol, p.mark_price) : '—'}</b></div>
        <div class="pos-num"><span>Liq. price</span><b class="liq">${fmtPrice(p.symbol, p.liquidation_price)}</b></div>
        <div class="pos-num"><span>Margin</span><b>${fmtUsd(margin)}</b></div>
        <div class="pos-num"><span>Qty</span><b>${fmtQty(p.symbol, p.qty)}</b></div>
        <div class="pos-num"><span>uPnL</span><b data-pnl class="${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}</b></div>
        <div class="pos-num"><span>ROE</span><b data-roe class="${roe >= 0 ? 'up' : 'down'}">${roe >= 0 ? '+' : ''}${roe.toFixed(2)}%</b></div>
        <div class="pos-num"><span>Liq. distance</span><b>${liqDist == null ? '—' : liqDist.toFixed(2) + '%'}</b></div>
        <div class="pos-num"><span>Open for</span><b>${p.created_at ? ageLabel(p.created_at) : '—'}</b></div>
        <div class="pos-num"><span>Take profit</span><b>${p.take_profit ? fmtPrice(p.symbol, p.take_profit) : '—'}</b></div>
        <div class="pos-num"><span>Stop loss</span><b>${p.stop_loss ? fmtPrice(p.symbol, p.stop_loss) : '—'}</b></div>
      </div>
      <div class="pos-actions">
        <button class="mini-btn neutral" data-open-user="${esc(p.uid)}">User card</button>
        <button class="mini-btn danger" data-force-close="${p.id}">Force close</button>
      </div>
      <div class="tf-row pos-tf-row">${tfBtns}</div>
      <div class="mini-chart" id="pos-chart-${p.id}"></div>
    </div>`;
  }

  function priceLine(series, price, color, title) {
    return series.createPriceLine({
      price,
      color,
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      axisLabelVisible: true,
      title,
      crosshairMarkerVisible: false,
    });
  }

  async function loadKlinesFor(id, pos) {
    const host = el('pos-chart-' + id);
    if (!host || typeof LightweightCharts === 'undefined') return;
    let rec = charts.get(String(id));
    if (!rec) {
      const chart = LightweightCharts.createChart(host, {
        width: host.clientWidth || 320,
        height: 140,
        layout: { background: { type: 'solid', color: 'transparent' }, textColor: chartCols().text, fontSize: 10 },
        grid: { vertLines: { color: chartCols().grid }, horzLines: { color: chartCols().grid } },
        rightPriceScale: { borderColor: chartCols().border },
        timeScale: { borderColor: chartCols().border, timeVisible: false },
      });
      const series = chart.addCandlestickSeries({
        upColor: '#0ecb81', downColor: '#f6465d',
        wickUpColor: '#0ecb81', wickDownColor: '#f6465d', borderVisible: false,
        // No built-in last-price line/label: the blue Mark price line
        // below replaces it. With the series' own line left on, the chart
        // drew TWO current-price indicators — the series' last-value line
        // (at the kline's last close) and the Mark line (at the live
        // mark) — and the dot sat off its line. The main trade chart
        // already does this; the admin chart was the odd one out.
        priceLineVisible: false, lastValueVisible: false,
      });
      rec = { chart, series, entryLine: null, liqLine: null, markLine: null, symbol: pos.symbol, klines: [], tf: posTf(id), pos: null };
      charts.set(String(id), rec);
    }
    rec.pos = pos; // latest position data: setPosTf re-fetches with this
    try {
      const raw = await api(`/api/market/klines?symbol=${pos.symbol}&interval=${rec.tf}&limit=100`);
      rec.klines = raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
        volume: Number(k[5]),
      }));
      rec.series.setData(rec.klines);
      if (!rec.entryLine) {
        const sideColor = pos.side === 'long' ? '#0ecb81' : '#f6465d';
        rec.entryLine = priceLine(rec.series, Number(pos.entry_price), sideColor, 'Entry');
        rec.liqLine = priceLine(rec.series, Number(pos.liquidation_price), '#f0b90b', 'Liq');
      }
      updateMiniChart(String(id), pos);
    } catch (err) {
      console.warn('[admin chart]', pos.symbol, err.message);
    }
  }

  // Refresh the live mark line + last candle from the position poll data.
  function updateMiniChart(id, pos) {
    const rec = charts.get(String(id));
    if (!rec || !rec.klines.length) return;
    const mark = Number(pos.mark_price);
    if (!isFinite(mark) || mark <= 0) return;
    if (rec.markLine) rec.series.removePriceLine(rec.markLine);
    rec.markLine = priceLine(rec.series, mark, '#2962ff', 'Mark');
    const last = rec.klines[rec.klines.length - 1];
    last.close = mark;
    if (mark > last.high) last.high = mark;
    if (mark < last.low) last.low = mark;
    rec.series.update(last);
  }

  // Change the timeframe of ONE position's chart only: the other charts
  // keep their own interval. Re-fetches just this chart's candles.
  function setPosTf(id, tf) {
    if (!ADMIN_TFS.includes(tf)) return;
    const rec = charts.get(String(id));
    if (!rec || rec.tf === tf) return;
    rec.tf = tf;
    try { localStorage.setItem('avenra_admin_tf_' + id, tf); } catch {}
    const card = el('admin-positions')?.querySelector(`[data-pos-id="${id}"]`);
    if (card) card.querySelectorAll('[data-pos-tf]').forEach((b) => b.classList.toggle('active', b.dataset.posTf === tf));
    if (rec.pos) loadKlinesFor(id, rec.pos);
  }

  function destroyChart(id) {
    const rec = charts.get(String(id));
    if (rec) {
      try { rec.chart.remove(); } catch { /* already gone */ }
      charts.delete(String(id));
    }
  }

  async function loadPositions() {
    // Guard against overlapping polls: loadPositions is async (it awaits
    // the kline fetches), and a second 5s tick starting while the first
    // is still fetching could interleave setData / updateMiniChart calls
    // and leave a chart's mark line and last candle on different prices.
    if (loadPositions.busy) return;
    loadPositions.busy = true;
    try {
      const d = await api('/api/admin/positions');
      pollCount++;
      const wrap = el('admin-positions');
      if (!d.positions.length) {
        wrap.innerHTML = '<p class="empty">No open positions.</p>';
        wrap.dataset.ids = '';
        for (const id of [...charts.keys()]) destroyChart(id);
        return;
      }
      const liveIds = new Set(d.positions.map((p) => String(p.id)));
      const ids = [...liveIds].sort().join(',');
      if (wrap.dataset.ids !== ids) {
        // The set of positions changed: rebuild the cards + charts.
        wrap.innerHTML = d.positions.map(posCardHtml).join('');
        wrap.dataset.ids = ids;
        for (const id of [...charts.keys()]) {
          if (!liveIds.has(id)) destroyChart(id);
        }
        for (const p of d.positions) await loadKlinesFor(p.id, p);
      } else {
        // Same positions: update the live numbers + mark lines in place.
        for (const p of d.positions) {
          const card = wrap.querySelector(`[data-pos-id="${p.id}"]`);
          if (card) {
            const markEl = card.querySelector('[data-mark]');
            if (markEl) markEl.textContent = p.mark_price ? fmtPrice(p.symbol, p.mark_price) : '—';
            const pnlEl = card.querySelector('[data-pnl]');
            const pnl = Number(p.unrealized_pnl || 0);
            if (pnlEl) {
              pnlEl.textContent = `${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}`;
              pnlEl.className = pnl >= 0 ? 'up' : 'down';
            }
            const roeEl = card.querySelector('[data-roe]');
            if (roeEl) {
              const margin = Number(p.margin || 0);
              const roe = margin ? (pnl / margin) * 100 : 0;
              roeEl.textContent = `${roe >= 0 ? '+' : ''}${roe.toFixed(2)}%`;
              roeEl.className = roe >= 0 ? 'up' : 'down';
            }
          }
          updateMiniChart(String(p.id), p);
        }
        // Fresh candles every 12th poll (~60s).
        if (pollCount % 12 === 0) {
          for (const p of d.positions) await loadKlinesFor(p.id, p);
        }
      }
      for (const id of [...charts.keys()]) {
        if (!liveIds.has(id)) destroyChart(id);
      }
    } catch (err) {
      const wrap = el('admin-positions');
      if (wrap && !wrap.querySelector('.pos-card')) {
        wrap.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
      }
    } finally {
      loadPositions.busy = false;
    }
  }


  // ---- lifecycle ---------------------------------------------------------
  function setTab(name) {
    tab = name;
    document.querySelectorAll('#admin-tabs [data-at]').forEach((b) => b.classList.toggle('on', b.dataset.at === name));
    document.querySelectorAll('.atab').forEach((p) => p.classList.toggle('hidden', p.id !== 'at-' + name));
    refreshTab();
    // Charts built while hidden have zero width: re-fit on show.
    if (name === 'positions') requestAnimationFrame(() => fitCharts());
  }

  function refreshTab() {
    if (tab === 'overview') { bindTrends(); loadOverview(); loadAlerts(); loadTrends(); }
    else if (tab === 'users') loadUsers();
    else if (tab === 'positions') loadPositions();
    else if (tab === 'audit') loadAudit();
  }

  function fitCharts() {
    for (const [id, rec] of charts) {
      const host = el('pos-chart-' + id);
      if (host && host.clientWidth) rec.chart.applyOptions({ width: host.clientWidth });
    }
  }

  function wire() {
    if (wired) return;
    wired = true;
    el('admin-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-at]'); if (b) setTab(b.dataset.at); });
    el('adm-dir').addEventListener('click', (e) => { const b = e.target.closest('[data-dir]'); if (b) setCreditDir(b.dataset.dir); });
    el('admin-credit-btn').addEventListener('click', credit);
    el('admin-search').addEventListener('input', (e) => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => { userQuery = e.target.value.trim(); loadUsers(); }, 250);
    });
    el('admin-sort').addEventListener('click', (e) => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      userSort = b.dataset.s;
      el('admin-sort').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === b));
      loadUsers();
    });
    el('admin-tagfilter').addEventListener('click', (e) => { const b = e.target.closest('[data-tag]'); if (!b) return; userTag = b.dataset.tag; loadUsers(); });
    el('admin-users').addEventListener('click', (e) => { const r = e.target.closest('[data-user]'); if (r) openUser(r.dataset.user); });
    el('admin-positions').addEventListener('click', async (e) => {
      const tfb = e.target.closest('[data-pos-tf]');
      if (tfb) { const card = tfb.closest('[data-pos-id]'); if (card) setPosTf(card.dataset.posId, tfb.dataset.posTf); return; }
      const u = e.target.closest('[data-open-user]');
      if (u) return openUser(u.dataset.openUser);
      const fc = e.target.closest('[data-force-close]');
      if (fc) {
        if (!confirm('Force-close this position at the current mark price?')) return;
        try {
          await api('/api/admin/position/close', { method: 'POST', body: JSON.stringify({ positionId: Number(fc.dataset.forceClose) }) });
          toast('Position closed');
          loadPositions(); loadOverview();
        } catch (err) { toast(err.message, 'err'); }
      }
    });
    window.addEventListener('resize', fitCharts);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSheet();
      if (e.key === 'Enter' && e.target && e.target.id === 'sheet-tag-input') { e.preventDefault(); addSheetTag(e.target.value); e.target.value = ''; }
    });
    // asset list comes from the shared ASSETS constant, so new markets are creditable automatically
    el('admin-credit-asset').innerHTML = ASSETS.map((a) => `<option>${a}</option>`).join('');
    setCreditDir('credit');
  }

  function stopTimers() { timers.forEach(clearInterval); timers = []; }

  window.App.register('admin', {
    el: document.getElementById('admin-view'),
    enter() {
      wire();
      setTab(tab);
      stopTimers();
      // Overview is always refreshed (feeds the health chip); positions poll faster.
      timers.push(setInterval(() => { if (tab === 'overview') { loadOverview(); loadAlerts(); } else if (tab === 'users') loadUsers(); }, 15000));
      timers.push(setInterval(() => { if (tab === 'positions') loadPositions(); }, 5000));
    },
    leave() {
      stopTimers();
      closeSheet();
    },
  });
})();
