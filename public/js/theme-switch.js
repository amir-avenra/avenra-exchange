// Theme switch: dark / light / auto. Loaded in <head> (blocking, external so
// the CSP allows it) so the right theme is on <html> before the first paint
// and the page never flashes the wrong colours.
//
// Preference is stored on this device only (localStorage, wrapped in
// try/catch). "auto" follows Telegram's colour scheme inside Telegram and the
// system setting elsewhere.
(function () {
  const KEY = 'ex_theme';
  const root = document.documentElement;
  const listeners = [];
  let markPick = null; // Profile picker marker, set once the DOM is ready
  const COLORS = {
    dark:  { bg: '#050507', chartBg: '#0e0e12', text: '#c9ccd6', grid: 'rgba(255,255,255,.06)', border: 'rgba(255,255,255,.12)' },
    light: { bg: '#f3f5fa', chartBg: '#ffffff', text: '#4a5370', grid: 'rgba(14,20,40,.07)',    border: 'rgba(14,20,40,.14)' },
  };

  function pref() {
    try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'auto'; } catch { return 'auto'; }
  }
  function systemScheme() {
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      if (tg && (tg.colorScheme === 'light' || tg.colorScheme === 'dark')) return tg.colorScheme;
    } catch { /* ignore */ }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  function resolved() { const p = pref(); return p === 'auto' ? systemScheme() : p; }

  function apply() {
    const r = resolved();
    root.dataset.theme = r;
    const c = COLORS[r];
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', c.bg);
    const cs = document.querySelector('meta[name="color-scheme"]');
    if (cs) cs.setAttribute('content', r);
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      if (tg && tg.setHeaderColor) { tg.setHeaderColor(c.bg); tg.setBackgroundColor(c.bg); }
    } catch { /* older clients */ }
    listeners.forEach((fn) => { try { fn(r); } catch { /* a bad listener must not break the others */ } });
    if (markPick) markPick(); // keep the Profile picker in sync when the theme changes elsewhere (e.g. the header toggle)
  }

  function set(p) {
    try { if (p === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, p); } catch { /* private mode: applies until reload */ }
    window.__themePref = p;
    apply();
  }

  window.Theme = {
    pref, resolved, set,
    colors: () => COLORS[resolved()],
    onChange(fn) { listeners.push(fn); },
  };
  apply();
  // follow the system when the preference is "auto"
  try {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => { if (pref() === 'auto') apply(); });
  } catch { /* ignore */ }
  // Telegram loads after us in <head>; re-apply once it is ready
  document.addEventListener('DOMContentLoaded', () => {
    try { const tg = window.Telegram && window.Telegram.WebApp; if (tg && tg.onEvent) tg.onEvent('themeChanged', () => { if (pref() === 'auto') apply(); }); } catch { /* ignore */ }
    if (pref() === 'auto') apply();
    // Profile -> Appearance picker
    const pick = document.getElementById('theme-pick');
    if (pick) {
      markPick = () => pick.querySelectorAll('[data-theme-set]').forEach((b) => {
        const on = b.dataset.themeSet === pref();
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      pick.addEventListener('click', (e) => { const b = e.target.closest('[data-theme-set]'); if (b) { set(b.dataset.themeSet); } });
      markPick();
    }
    // Header sun/moon toggle (next to the avatar): one tap switches
    // light/dark. It sets an explicit preference; Auto stays available
    // in the Profile -> Appearance picker, which markPick() keeps in sync.
    const tog = document.getElementById('theme-toggle');
    if (tog) tog.addEventListener('click', () => { set(resolved() === 'dark' ? 'light' : 'dark'); });
  });
})();
