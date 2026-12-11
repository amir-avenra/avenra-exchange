// Language: English (LTR) and Persian (RTL).
// Loaded in <head> (blocking) so <html lang dir> is right before first paint.
//
// How it works
//  - The app is written in English. In Persian mode, every text the user can
//    see goes through a dictionary (I18n.dict, filled by i18n-fa.js) that is
//    keyed by the exact English text, plus a few patterns for sentences that
//    contain numbers (I18n.rules). Anything without a translation stays
//    English instead of breaking.
//  - Static HTML and dynamic content are both handled by one DOM translator
//    (text nodes + placeholder/title/aria-label), re-run by a MutationObserver
//    when the app renders new content. English mode does nothing at all.
//  - Switching language saves the choice and reloads, so every screen is
//    rebuilt cleanly in the new language.
//  - Numbers, prices and symbols keep Latin digits and stay left-to-right
//    inside Persian sentences (wrapped in Unicode isolates by t()).
(function () {
  'use strict';
  const KEY = 'ex_lang';
  const root = document.documentElement;
  const LRI = '⁦', PDI = '⁩';

  function detect() {
    try { const s = localStorage.getItem(KEY); if (s === 'fa' || s === 'en') return s; } catch { /* private mode */ }
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      const code = tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code;
      if (code) return String(code).toLowerCase().startsWith('fa') ? 'fa' : 'en';
    } catch { /* ignore */ }
    return String(navigator.language || '').toLowerCase().startsWith('fa') ? 'fa' : 'en';
  }

  const lang = detect();
  root.lang = lang;
  root.dir = lang === 'fa' ? 'rtl' : 'ltr';

  const dict = Object.create(null);   // exact English text -> Persian
  const rules = [];                   // [RegExp, string | (match...) => string]

  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
  // Keep Latin text / numbers readable inside a right-to-left sentence.
  // Only values that contain digits are isolated: plain words (BTC, LONG) already
  // render LTR on their own and rules compare them as keywords.
  const iso = (v) => { const s = String(v); return /\d/.test(s) ? LRI + s + PDI : s; };

  // tr: translate one finished English string. Returns the input when there is
  // nothing to do, so it is always safe to call.
  function tr(text) {
    if (lang !== 'fa' || text == null) return text;
    const s = String(text);
    const k = norm(s);
    if (!k) return s;
    let out = dict[k];
    if (out == null) {
      for (let i = 0; i < rules.length; i++) {
        const m = k.match(rules[i][0]);
        if (m) {
          const r = rules[i][1];
          out = typeof r === 'function' ? r(...m.slice(1).map(iso)) : r.replace(/\$(\d)/g, (_, n) => iso(m[n]));
          break;
        }
      }
    }
    if (out == null) return s;
    const lead = s.match(/^\s*/)[0], trail = s.match(/\s*$/)[0];
    return lead + out + trail;
  }

  // t: translate a template with {name} placeholders (for strings built in JS).
  function t(key, vars) {
    let s = lang === 'fa' && dict[key] != null ? dict[key] : key;
    if (vars) s = s.replace(/\{(\w+)\}/g, (_, n) => (vars[n] == null ? '' : (lang === 'fa' ? iso(vars[n]) : String(vars[n]))));
    return s;
  }

  // ---- DOM translator (Persian mode only) ----------------------------------
  const ATTRS = ['placeholder', 'aria-label', 'title'];
  const SKIP = { SCRIPT: 1, STYLE: 1, CODE: 1, TEXTAREA: 1 };
  function textNode(n) {
    const v = n.nodeValue;
    if (!v || !/[A-Za-z]/.test(v)) return;
    const out = tr(v);
    if (out !== v) n.nodeValue = out;
  }
  function walk(el) {
    if (el.nodeType === 3) { if (!el.parentNode || !SKIP[el.parentNode.nodeName]) textNode(el); return; }
    if (el.nodeType !== 1 || SKIP[el.nodeName]) return;
    if (el.hasAttribute && el.getAttribute('data-no-i18n') !== null) return;
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v && /[A-Za-z]/.test(v)) { const o = tr(v); if (o !== v) el.setAttribute(a, o); }
    }
    for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
  }
  function start() {
    document.title = tr(document.title);
    walk(document.body);
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'childList') m.addedNodes.forEach(walk);
        else if (m.type === 'characterData') textNode(m.target);
        else if (m.type === 'attributes') { const v = m.target.getAttribute(m.attributeName); if (v) { const o = tr(v); if (o !== v) m.target.setAttribute(m.attributeName, o); } }
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  function set(next) {
    if (next !== 'fa' && next !== 'en') return;
    try { localStorage.setItem(KEY, next); } catch { /* private mode: lasts until reload only */ }
    if (next !== lang) location.reload();
  }

  // Profile -> Language picker, and keep the server's copy of the language in
  // sync (Telegram messages from the bot use it).
  async function syncServer(force) {
    if (typeof window.api !== 'function') return;
    try {
      if (!force) { const p = await window.api('/api/prefs'); if (p.lang === lang) return; }
      await window.api('/api/prefs/lang', { method: 'POST', body: JSON.stringify({ lang }) });
    } catch { /* offline: next launch retries */ }
  }
  document.addEventListener('DOMContentLoaded', () => {
    const pick = document.getElementById('lang-pick');
    if (pick) {
      pick.querySelectorAll('[data-lang-set]').forEach((b) => {
        const on = b.dataset.langSet === lang;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      pick.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-lang-set]');
        if (!b || b.dataset.langSet === lang) return;
        const next = b.dataset.langSet;
        try { localStorage.setItem(KEY, next); } catch { /* private mode */ }
        try { if (typeof window.api === 'function') await window.api('/api/prefs/lang', { method: 'POST', body: JSON.stringify({ lang: next }) }); } catch { /* the app still switches */ }
        location.reload();
      });
    }
    setTimeout(() => syncServer(false), 1500);
  });

  window.I18n = { lang, loc: (dflt) => (lang === 'fa' ? 'fa-IR-u-nu-latn' : dflt), isRtl: lang === 'fa', dict, rules, tr, t, set, add(obj) { Object.assign(dict, obj); } };
  window.t = t;
  if (lang === 'fa') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 0));
    else start();
  }
})();
