// Weekly leaderboard: a Home card (top 3 + your place) and a full sheet.
// Server state only. Players are shown by alias, never by name or id.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const fa = () => window.I18n && I18n.lang === 'fa';
  const T = (k, v) => (window.I18n ? I18n.t(k, v) : k);
  let metric = 'profit';
  let data = null;
  let loadedAt = 0;

  const alias = (a) => esc((a && (fa() ? a.fa : a.en)) || '');
  const money = (v) => { const n = Number(v) || 0; return (n > 0 ? '+' : n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  const pct = (v) => { const n = Number(v) || 0; return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toFixed(2) + '%'; };
  const val = (r) => (metric === 'return' ? pct(r.return_pct) : money(r.profit));
  const sign = (r) => { const n = Number(metric === 'return' ? r.return_pct : r.profit); return n > 0 ? 'up' : n < 0 ? 'down' : ''; };

  async function load(force) {
    if (!force && data && Date.now() - loadedAt < 30000) return data;
    try { data = await api('/api/leaderboard?metric=' + metric); loadedAt = Date.now(); }
    catch { /* keep the previous data */ }
    return data;
  }

  function rowHtml(r) {
    return `<li class="lb-row${r.you ? ' you' : ''}"><span class="lb-rank r${r.rank}">${r.rank}</span>` +
      `<span class="lb-name"><b>${alias(r.alias)}</b>${r.you ? `<em>${esc(T('You'))}</em>` : ''}<small>${esc(T('{n} trades', { n: r.trades }))}</small></span>` +
      `<span class="lb-val ${sign(r)}">${esc(val(r))}</span></li>`;
  }

  function meLine(d) {
    const m = d.me;
    if (m.hidden) return T('You are hidden from the leaderboard. Turn it on in Profile to compete.');
    if (!m.qualified) return T('Close {n} more futures trades this week to enter the ranking.', { n: m.trades_needed });
    if (m.rank) return T('You are #{rank} of {of} this week.', { rank: m.rank, of: m.of });
    return '';
  }

  function paintCard() {
    const box = $('home-lb');
    if (!box) return;
    const d = data;
    if (!d) return;
    const empty = !d.top.length;
    box.hidden = false;
    $('home-lb-body').innerHTML = empty
      ? `<p class="note" style="margin:0">${esc(T('No one has qualified yet. Close {n} futures trades this week to be the first.', { n: d.min_trades }))}</p>`
      : `<ol class="lb-list">${d.top.slice(0, 3).map(rowHtml).join('')}</ol>`;
    const line = meLine(d);
    const me = $('home-lb-me');
    me.textContent = line; me.hidden = !line;
    $('home-lb-all').hidden = empty;
  }

  function sheetBody(d) {
    const rows = d.top.length ? `<ol class="lb-list">${d.top.map(rowHtml).join('')}</ol>`
      : `<p class="note">${esc(T('No one has qualified yet.'))}</p>`;
    const line = meLine(d);
    return rows + (line ? `<p class="lb-me">${esc(line)}</p>` : '');
  }

  async function openSheet() {
    if (document.querySelector('.lb-sheet')) return;
    const back = document.createElement('div');
    back.className = 'sheet-back lb-sheet';
    back.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(T('Weekly leaderboard'))}">
      <h4>${esc(T('Weekly leaderboard'))}</h4>
      <p>${esc(T('Closed futures trades over the last 7 days. Players appear under an alias.'))}</p>
      <div class="al-chips lb-tabs" role="group" aria-label="${esc(T('Rank by'))}" style="grid-template-columns:repeat(2,1fr)">
        <button type="button" data-m="profit">${esc(T('Profit'))}</button><button type="button" data-m="return">${esc(T('Return'))}</button></div>
      <div id="lb-body" class="lb-scroll"></div>
      <div class="btns"><button type="button" data-x="0">${esc(T('Close'))}</button></div></div>`;
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const paint = () => {
      back.querySelectorAll('[data-m]').forEach((b) => b.classList.toggle('on', b.dataset.m === metric));
      if (data) back.querySelector('#lb-body').innerHTML = sheetBody(data);
    };
    back.addEventListener('click', async (e) => {
      if (e.target === back || (e.target.closest && e.target.closest('[data-x]'))) return close();
      const b = e.target.closest && e.target.closest('[data-m]');
      if (b && b.dataset.m !== metric) { metric = b.dataset.m; paint(); await load(true); paint(); paintCard(); }
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(back);
    await load(true); paint();
  }

  async function refresh() {
    await load();
    paintCard();
    const sw = $('lb-visible');
    if (sw && data) sw.checked = !data.me.hidden;
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('#home-lb-all')) openSheet();
  });
  document.addEventListener('change', async (e) => {
    const sw = e.target;
    if (!sw || sw.id !== 'lb-visible') return;
    const want = sw.checked;
    try { await api('/api/prefs/leaderboard', { method: 'POST', body: JSON.stringify({ hidden: !want }) }); await load(true); paintCard(); }
    catch (err) { sw.checked = !want; toast(err.message || 'Could not save', 'err'); }
  });

  // ---- Achievements (Profile). Derived on the server from your history. ----
  const ACH = {
    first_trade: ['First trade', 'Make your first trade.'],
    first_win: ['First win', 'Close a futures position in profit.'],
    ten_trades: ['Ten trades', 'Make 10 trades.'],
    explorer: ['Explorer', 'Trade 5 different markets.'],
    streak_3: ['3-day streak', 'Trade on 3 days in a row.'],
    streak_7: ['7-day streak', 'Trade on 7 days in a row.'],
    survivor: ['Survivor', 'Get liquidated, then keep trading.'],
  };
  const ICON = {
    first_trade: '<path d="M5 12l4 4 10-10"/>', first_win: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
    ten_trades: '<path d="M4 6h16M4 12h16M4 18h10"/>', explorer: '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    streak_3: '<path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z"/>', streak_7: '<path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z"/><path d="M9 21h6"/>',
    survivor: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  };
  let achSeen = null;
  const seenKey = 'ex_ach_seen';
  function readSeen() { try { return JSON.parse(localStorage.getItem(seenKey) || 'null'); } catch { return null; } }
  function writeSeen(a) { try { localStorage.setItem(seenKey, JSON.stringify(a)); } catch { /* private mode */ } }

  function paintAch(d) {
    const box = $('profile-ach');
    if (!box || !d) return;
    $('profile-ach-sum').textContent = T('{n} of {t} unlocked', { n: d.unlocked, t: d.total });
    $('profile-ach-grid').innerHTML = d.achievements.map((a) => {
      const m = ACH[a.id] || [a.id, ''];
      const pc = Math.round(a.progress / a.target * 100);
      return `<div class="ach${a.unlocked ? ' on' : ''}" role="listitem">` +
        `<span class="ach-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[a.id] || ''}</svg></span>` +
        `<b>${esc(T(m[0]))}</b><small>${esc(T(m[1]))}</small>` +
        (a.unlocked ? `<em>${esc(T('Unlocked'))}</em>` : `<i class="ach-bar" role="img" aria-label="${pc}%"><u style="width:${pc}%"></u></i>`) + `</div>`;
    }).join('');
  }

  async function refreshAch() {
    let d;
    try { d = await api('/api/achievements'); } catch { return; }
    paintAch(d);
    const now = d.achievements.filter((a) => a.unlocked).map((a) => a.id);
    const seen = achSeen || readSeen();
    if (seen) {
      // Toast only what is new since the last visit; first run just records.
      const fresh = now.filter((id) => !seen.includes(id));
      fresh.slice(0, 2).forEach((id) => { try { toast(T('Achievement unlocked: {name}', { name: T((ACH[id] || [id])[0]) }), 'ok'); } catch { /* no toast */ } });
    }
    achSeen = now; writeSeen(now);
  }
  window.addEventListener('hashchange', () => { if (/profile/.test(location.hash)) refreshAch(); });
  if (/profile/.test(location.hash)) refreshAch();
  window.addEventListener('hashchange', refresh);
  setInterval(() => { if (!document.hidden) { loadedAt = 0; refresh(); } }, 60000);
  refresh();
})();
