// Balance count-up: when a headline number changes, it rolls from the old value
// to the new one (~0.6 s) instead of jumping. Works on whatever text the app
// writes, so the format (currency symbol, decimals, thousands separators) is
// copied from the new text. Skipped when the person prefers reduced motion.
(function () {
  'use strict';
  try { if (matchMedia('(prefers-reduced-motion: reduce)').matches) return; } catch { /* old webview */ }
  const SEL = '#total-balance-value, #home-total-value, #wallet-total-value';
  const DURATION = 600;
  const st = new WeakMap(); // element -> { shown, own, raf }

  function parse(text) {
    const s = String(text).replace(/[⁦⁩‎‏]/g, '');
    const m = s.match(/^(\D*?)(-?[\d,]*\.?\d+)(\D*)$/);
    if (!m) return null;
    const digits = m[2].replace(/,/g, '');
    const dot = digits.indexOf('.');
    return { pre: m[1], suf: m[3], n: Number(digits), dp: dot < 0 ? 0 : digits.length - dot - 1, group: m[2].includes(',') };
  }
  const ease = (x) => 1 - Math.pow(1 - x, 3);

  function onChange(el) {
    const now = el.textContent;
    let s = st.get(el);
    if (s && s.own === now) return;              // our own write
    const to = parse(now);
    if (!to || !isFinite(to.n)) { st.delete(el); return; }
    const from = s && s.shown != null ? s.shown : 0;
    if (s && s.raf) cancelAnimationFrame(s.raf);
    if (from === to.n) { st.set(el, { shown: to.n, own: now }); return; }
    s = { shown: from, own: now, raf: 0 };
    st.set(el, s);
    const t0 = performance.now();
    el.dataset.counting = '1';
    const frame = (t) => {
      const p = Math.min(1, (t - t0) / DURATION);
      if (p >= 1) {
        s.shown = to.n; s.own = now; el.textContent = now; delete el.dataset.counting; s.raf = 0; return;
      }
      s.shown = from + (to.n - from) * ease(p);
      const txt = to.pre + s.shown.toLocaleString('en-US', { minimumFractionDigits: to.dp, maximumFractionDigits: to.dp, useGrouping: to.group }) + to.suf;
      s.own = txt; el.textContent = txt;
      s.raf = requestAnimationFrame(frame);
    };
    s.raf = requestAnimationFrame(frame);
  }

  new MutationObserver((muts) => {
    const seen = new Set();
    for (const m of muts) {
      const n = m.target.nodeType === 3 ? m.target.parentElement : m.target;
      const el = n && n.closest && n.closest(SEL);
      if (el && !seen.has(el)) { seen.add(el); onChange(el); }
    }
  }).observe(document.body, { childList: true, characterData: true, subtree: true });
})();
