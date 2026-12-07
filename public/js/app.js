// AVENRA app shell: ONE session, ONE router, ONE navigation component.
//
// Why this file exists: tab state used to be spread over four files, each
// toggling classes on its own, with the admin tab revealed by a
// localStorage "latch". The result was an Admin tab that appeared/vanished
// and navigation that differed between admin and non-admin users.
//
// Rules now:
//   * The tab list is DATA (TABS below). The dock is rendered from it.
//   * "Is this user an admin?" has exactly one source of truth: the server
//     (`is_admin` in /api/account). A localStorage hint is used ONLY to
//     avoid a layout jump on the very first paint, and is overwritten by
//     the first server answer. Routing never trusts the hint.
//   * Navigation is hash based (#/home, #/spot, #/futures, #/wallet,
//     #/profile, #/admin): the Back button works, links are shareable.
//   * Every view has the same lifecycle: enter() when shown, leave() when
//     hidden (timers start/stop there). Nothing else shows/hides views.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- session
  const HINT_KEY = 'avenra_admin_hint';
  const Session = {
    account: null,
    isAdmin: null, // null = not known yet, true / false = answered by the server
    _at: 0,
    _inflight: null,
    _subs: [],
    hint() { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } },
    onChange(fn) { this._subs.push(fn); },
    // Cached for 3 s so several views asking at once cost one request.
    async get(force) {
      if (!force && this.account && Date.now() - this._at < 3000) return this.account;
      if (this._inflight) return this._inflight;
      this._inflight = (async () => {
        try {
          const acc = await api('/api/account');
          this.account = acc; this._at = Date.now();
          const was = this.isAdmin;
          this.isAdmin = !!acc.is_admin;
          try { localStorage.setItem(HINT_KEY, this.isAdmin ? '1' : '0'); } catch { /* private mode */ }
          if (was !== this.isAdmin) this._subs.forEach((f) => { try { f(); } catch { /* ignore */ } });
          return acc;
        } finally { this._inflight = null; }
      })();
      return this._inflight;
    },
  };

  // ------------------------------------------------------------------- tabs
  const svg = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const TABS = [
    { name: 'home', label: 'Home', icon: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>') },
    { name: 'spot', label: 'Spot', icon: svg('<path d="M7 4v3M7 15v5M5 7h4v8H5z"/><path d="M17 3v3M17 14v7M15 6h4v8h-4z"/>') },
    { name: 'futures', label: 'Futures', icon: svg('<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>') },
    { name: 'wallet', label: 'Wallet', icon: svg('<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18M16 15h2"/>') },
    { name: 'admin', label: 'Admin', adminOnly: true, icon: svg('<path d="M12 2l8 3v6c0 5-3.5 9.4-8 11-4.5-1.6-8-6-8-11V5z"/><path d="M9 12l2 2 4-4"/>') },
  ];
  // Views that are not tabs (reachable from the avatar).
  const EXTRA = ['profile'];
  const ALL = TABS.map((t) => t.name).concat(EXTRA);

  const views = {}; // name -> { el, enter(ctx), leave() }
  let current = null;

  function adminVisible() { return Session.isAdmin === true || (Session.isAdmin === null && Session.hint()); }

  // ------------------------------------------------------------------- dock
  function renderDock() {
    const dock = $('dock');
    if (!dock) return;
    dock.innerHTML = '<span class="dock-lens" aria-hidden="true"></span>' + TABS
      .filter((t) => !t.adminOnly || adminVisible())
      .map((t) => `<a class="dock-item${t.adminOnly ? ' is-admin' : ''}${t.name === current ? ' active' : ''}" href="#/${t.name}" data-tab="${t.name}"${t.name === current ? ' aria-current="page"' : ''}>${t.icon}<span>${t.label}</span></a>`)
      .join('');
    dock.style.setProperty('--n', String(dock.querySelectorAll('.dock-item').length));
    moveLens(true);
  }
  function moveLens(instant) {
    const dock = $('dock');
    const lens = dock && dock.querySelector('.dock-lens');
    if (!lens) return;
    const active = dock.querySelector('.dock-item.active');
    if (!active) { lens.style.opacity = '0'; return; }
    lens.style.opacity = '1';
    if (instant) lens.style.transition = 'none';
    lens.style.width = active.offsetWidth + 'px';
    lens.style.transform = `translateX(${active.offsetLeft}px)`;
    if (instant) { void lens.offsetWidth; lens.style.transition = ''; }
  }
  // Tiny haptic tick on tab change inside Telegram (no-op elsewhere).
  document.addEventListener('click', (e) => {
    if (!(e.target.closest && e.target.closest('#dock .dock-item'))) return;
    try { const h = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.HapticFeedback; if (h) h.selectionChanged(); } catch { /* ignore */ }
  });
  window.addEventListener('resize', () => moveLens(true));

  // ----------------------------------------------------------------- router
  function parseHash() {
    const m = /^#\/([a-z]+)/.exec(location.hash || '');
    return m && ALL.includes(m[1]) ? m[1] : null;
  }
  function go(name, opts) {
    if (!ALL.includes(name)) name = 'home';
    if (opts && opts.replace) history.replaceState(null, '', '#/' + name);
    else if (parseHash() !== name) location.hash = '#/' + name; // fires hashchange -> render
    else render();
  }

  async function render() {
    let name = parseHash() || 'home';
    // Guard: admin only for server-confirmed admins. While the answer is
    // still unknown we ask (once); a failed lookup falls back to Home.
    if (name === 'admin' && Session.isAdmin !== true) {
      try { await Session.get(); } catch { /* handled below */ }
      if (Session.isAdmin !== true) { history.replaceState(null, '', '#/home'); name = 'home'; }
    }
    if (name === current) return;
    const prev = current && views[current];
    // spot <-> futures share one DOM view: do not leave/enter the view itself.
    const sameDom = prev && views[name] && prev.el === views[name].el;
    if (prev && !sameDom && prev.leave) { try { prev.leave(); } catch (e) { console.error(e); } }
    current = name;
    document.body.dataset.view = name;
    for (const [n, v] of Object.entries(views)) {
      if (v.el) v.el.classList.toggle('hidden', v !== views[name]);
    }
    const v = views[name];
    if (v && v.el) { v.el.classList.remove('view-enter'); void v.el.offsetWidth; v.el.classList.add('view-enter'); }
    window.scrollTo(0, 0);
    document.querySelectorAll('#dock .dock-item').forEach((a) => {
      const on = a.dataset.tab === name;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    moveLens(false);
    if (v && v.enter && !sameDom) { try { await v.enter({ name }); } catch (e) { console.error(e); } }
    else if (v && v.mode) { try { v.mode(name); } catch (e) { console.error(e); } }
    document.dispatchEvent(new CustomEvent('avenra:route', { detail: { name } }));
  }

  function register(name, view) { views[name] = view; }

  // Back-compat: older code calls showView('trade', 'futures') etc.
  let lastTradeMode = 'spot';
  window.showView = function (name, mode) {
    if (name === 'trade') name = mode || lastTradeMode;
    go(name);
  };
  document.addEventListener('avenra:route', (e) => { if (e.detail.name === 'spot' || e.detail.name === 'futures') lastTradeMode = e.detail.name; });

  // --------------------------------------------------------------- ticker tape
  const Tape = {
    rows: {},
    async load() {
      try {
        const rows = await api(`/api/market/ticker24?symbols=${encodeURIComponent(JSON.stringify(SYMBOLS))}`);
        for (const r of rows) this.rows[r.symbol] = r;
        this.render();
      } catch { /* keep the last tape */ }
    },
    render() {
      const el = $('tape-track');
      if (!el) return;
      const items = SYMBOLS.filter((s) => this.rows[s]).map((s) => {
        const r = this.rows[s]; const chg = Number(r.priceChangePercent);
        return `<button class="tape-item" data-symbol="${s}"><b>${BASE_OF[s]}</b><span>${fmtPrice(s, r.lastPrice)}</span><i class="${chg >= 0 ? 'up' : 'down'}">${chg >= 0 ? '▲' : '▼'} ${Math.abs(chg).toFixed(2)}%</i></button>`;
      }).join('');
      if (!items) return;
      el.innerHTML = items + items; // twice: the CSS loop is seamless at -50%
    },
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.tape-item');
    if (!b) return;
    if (window.TradeApp) window.TradeApp.setSymbol(b.dataset.symbol);
    go(lastTradeMode);
  });

  // --------------------------------------------------------------------- boot
  function legacyUrl() {
    // Old links: /?mode=futures, /?view=admin, /wallet.html
    const q = new URLSearchParams(location.search);
    const want = q.get('view') || q.get('mode');
    if (!parseHash() && want && ALL.includes(want)) history.replaceState(null, '', '/#/' + want);
  }

  async function boot() {
    legacyUrl();
    renderDock();
    Session.onChange(() => {
      renderDock();
      // A user who lost admin rights while on the admin view is moved out.
      if (current === 'admin' && Session.isAdmin !== true) go('home', { replace: true });
    });
    window.addEventListener('hashchange', render);
    // Resolve the session first so the very first render already knows
    // whether the Admin tab exists (no flicker, no wrong guard decision).
    try { await Session.get(); } catch { /* offline: render with the hint */ }
    await render();
    Tape.load();
    setInterval(() => Session.get(true).catch(() => {}), 30000);
    setInterval(() => Tape.load(), 15000);
  }

  window.App = { Session, register, go, lastTradeMode: () => lastTradeMode, renderDock, Tape, views: () => views };
  document.addEventListener('DOMContentLoaded', () => {
    // Views register themselves in their own DOMContentLoaded handlers, so
    // booting on the next tick guarantees every view is registered.
    setTimeout(boot, 0);
  });
})();
