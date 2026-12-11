// Share card: turns one position (open or closed) into a 1080x1080 picture
// the user can send to friends. Drawn with the Canvas API, so nothing is
// uploaded anywhere and no library is needed.
//
// Privacy by default: the card shows pair, side, leverage, entry/exit and the
// return on margin (%) — NOT the user's id or balance. The USDT amount is
// shown only if the user switches "Show amount" on.
//
// How sharing works (in order):
//   1. Telegram's native chat picker (Bot API 8.0 WebApp.shareMessage):
//      when inside Telegram on a client >= 8.0 with shareMessage, the
//      card PNG is POSTed to /api/share/prepare (multipart, memory only
//      — the server uploads it to Telegram once via sendPhoto, reads the
//      file_id, immediately deletes that message, and returns a prepared
//      message id). tg.shareMessage(preparedId) then opens Telegram's own
//      picker (private chats + groups). The photo carries a caption with
//      the full position details (see buildCaption). Inside Telegram on
//      Android this is the only path that opens a real share sheet — the
//      Web Share API does not exist in Android System WebView. Any failure
//      here falls through to the older paths below.
//   2. The system share sheet via navigator.share({files}), called
//      DIRECTLY whenever the function exists — never gated on
//      navigator.canShare({files}), which wrongly returns false in
//      several environments where share() works (e.g. cross-origin
//      iframes, where the web-share permission policy makes canShare
//      lie). The call stays inside the tap gesture: the only await
//      before it is toBlob(), which is fast.
//   3. No share API here: the picture opens full-screen instead: a
//      long-press brings up the native image menu (save / share).
// Every tap on Share produces visible feedback — a share sheet, the
// full-screen picture, or a toast. It never silently does nothing.
(function () {
  const W = 1080;
  const GREEN = '#19e39a';
  const RED = '#ff5c7a';
  const FONT = '"Inter", -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function hexLogo(ctx, cx, cy, r, color) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = Math.PI / 6 + (i * Math.PI) / 3;
      const px = cx + r * Math.cos(a), py = cy + r * Math.sin(a);
      if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  // Everything the card needs, normalised from an open or a closed position.
  function describe(p) {
    const closed = p.status && p.status !== 'open';
    const margin = Number(p.margin) || 0;
    const pnl = closed ? Number(p.realized_pnl) : Number(p.unrealized_pnl);
    const roe = closed ? (margin ? (pnl / margin) * 100 : 0) : Number(p.roe);
    const exit = closed ? p.close_price : p.mark_price;
    return {
      symbol: String(p.symbol || ''),
      side: p.side === 'short' ? 'short' : 'long',
      leverage: Number(p.leverage) || 1,
      entry: p.entry_price,
      exit: exit == null ? null : exit,
      exitLabel: closed ? (p.status === 'liquidated' ? 'Liquidated at' : 'Exit price') : 'Mark price',
      pnl: Number.isFinite(pnl) ? pnl : 0,
      roe: Number.isFinite(roe) ? roe : 0,
      state: closed ? (p.status === 'liquidated' ? 'Liquidated' : 'Closed') : 'Open',
      ts: closed && p.closed_at ? new Date(p.closed_at) : new Date(),
      qty: p.qty == null ? null : Number(p.qty),
      openedAt: p.created_at ? new Date(p.created_at) : null,
    };
  }

  const fmtP = (sym, v) => (v == null || v === '' ? '—' : (typeof fmtPrice === 'function' ? fmtPrice(sym, v) : String(v)));

  // Caption for the photo Telegram sends: the full position details, one
  // item per line, in English. Times are the trade's own timestamps in
  // Asia/Tehran, labelled so recipients know the timezone. The USDT
  // amount follows the same "Show amount" toggle as the card — ROE % is
  // always shown, the USDT line only when showAmount is true. Any field
  // the data does not have is left out rather than guessed. Well under
  // Telegram's 1024-character photo-caption limit.
  const fmtTehran = (date) => new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tehran', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);

  function fmtDuration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${s}s`;
  }

  function buildCaption(d, showAmount) {
    const pair = d.symbol.replace('USDT', '/USDT');
    const base = d.symbol.replace('USDT', '');
    const lines = [`${pair} ${d.side.toUpperCase()} ${d.leverage}x`];
    lines.push(`Entry: ${fmtP(d.symbol, d.entry)}`);
    if (d.exit != null) lines.push(`${d.exitLabel}: ${fmtP(d.symbol, d.exit)}`);
    if (d.qty != null && Number.isFinite(d.qty) && typeof fmtQty === 'function') {
      lines.push(`Size: ${fmtQty(d.symbol, d.qty)} ${base}`);
    }
    lines.push(`ROE: ${d.roe >= 0 ? '+' : '−'}${Math.abs(d.roe).toFixed(2)}%`);
    if (showAmount) {
      lines.push(`PnL: ${d.pnl >= 0 ? '+' : '−'}${Math.abs(d.pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`);
    }
    if (d.state !== 'Open' && d.ts && !Number.isNaN(d.ts.getTime())) {
      lines.push(`Closed: ${fmtTehran(d.ts)} (Asia/Tehran)`);
    } else if (d.state === 'Open' && d.openedAt && !Number.isNaN(d.openedAt.getTime())) {
      lines.push(`Opened: ${fmtTehran(d.openedAt)} (Asia/Tehran)`);
    }
    if (d.state !== 'Open' && d.openedAt && !Number.isNaN(d.openedAt.getTime()) && d.ts && !Number.isNaN(d.ts.getTime())) {
      lines.push(`Held: ${fmtDuration(d.ts - d.openedAt)}`);
    }
    lines.push('AVENRA');
    return lines.join('\n');
  }

  function draw(canvas, d, { showAmount }) {
    const ctx = canvas.getContext('2d');
    canvas.width = W; canvas.height = W;
    const win = d.pnl >= 0;
    const accent = win ? GREEN : RED;

    // background: near-black, two soft glows in the result colour, faint grid
    ctx.fillStyle = '#050507';
    ctx.fillRect(0, 0, W, W);
    let g = ctx.createRadialGradient(W * 0.85, -80, 20, W * 0.85, -80, 820);
    g.addColorStop(0, win ? 'rgba(25,227,154,.40)' : 'rgba(255,92,122,.38)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, W);
    g = ctx.createRadialGradient(-60, W + 40, 20, -60, W + 40, 700);
    g.addColorStop(0, 'rgba(110,120,255,.22)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, W);
    ctx.strokeStyle = 'rgba(255,255,255,.035)'; ctx.lineWidth = 2;
    for (let i = 1; i < 10; i++) { ctx.beginPath(); ctx.moveTo(i * 108, 0); ctx.lineTo(i * 108, W); ctx.stroke(); ctx.beginPath(); ctx.moveTo(0, i * 108); ctx.lineTo(W, i * 108); ctx.stroke(); }

    // brand
    hexLogo(ctx, 112, 112, 34, GREEN);
    ctx.fillStyle = '#fff'; ctx.font = `800 40px ${FONT}`; ctx.textBaseline = 'middle';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '10px';
    ctx.fillText('AVENRA', 164, 114);
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.font = `600 30px ${FONT}`;
    ctx.fillText(d.ts.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }), W - 80, 114);
    ctx.textAlign = 'left';

    // pair + side chip
    ctx.fillStyle = '#fff'; ctx.font = `800 76px ${FONT}`; ctx.textBaseline = 'alphabetic';
    const pair = d.symbol.replace('USDT', '/USDT');
    ctx.fillText(pair, 80, 300);
    const pw = ctx.measureText(pair).width;
    const chip = `${d.side.toUpperCase()} ${d.leverage}x`;
    ctx.font = `800 34px ${FONT}`;
    const cw = ctx.measureText(chip).width + 44;
    const sideColor = d.side === 'long' ? GREEN : RED;
    ctx.fillStyle = d.side === 'long' ? 'rgba(25,227,154,.16)' : 'rgba(255,92,122,.16)';
    roundRect(ctx, 80 + pw + 28, 246, cw, 62, 31); ctx.fill();
    ctx.fillStyle = sideColor; ctx.textBaseline = 'middle'; ctx.fillText(chip, 80 + pw + 28 + 22, 278);
    ctx.textBaseline = 'alphabetic';

    // the number everyone looks at
    const roeTxt = `${d.roe >= 0 ? '+' : '−'}${Math.abs(d.roe).toFixed(2)}%`;
    let size = 230;
    ctx.font = `800 ${size}px ${FONT}`;
    while (ctx.measureText(roeTxt).width > W - 160 && size > 90) { size -= 6; ctx.font = `800 ${size}px ${FONT}`; }
    ctx.fillStyle = accent;
    ctx.shadowColor = win ? 'rgba(25,227,154,.45)' : 'rgba(255,92,122,.45)'; ctx.shadowBlur = 60;
    ctx.fillText(roeTxt, 74, 560);
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.font = `600 34px ${FONT}`;
    ctx.fillText(d.state === 'Open' ? 'Return on margin · unrealized' : 'Return on margin', 80, 622);
    if (showAmount) {
      ctx.fillStyle = accent; ctx.font = `700 52px ${FONT}`;
      ctx.fillText(`${d.pnl >= 0 ? '+' : '−'}${Math.abs(d.pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`, 80, 700);
    }

    // entry / exit panel
    const top = 760;
    ctx.fillStyle = 'rgba(255,255,255,.06)'; roundRect(ctx, 80, top, W - 160, 170, 28); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.10)'; ctx.lineWidth = 2; roundRect(ctx, 80, top, W - 160, 170, 28); ctx.stroke();
    const cols = [['Entry price', fmtP(d.symbol, d.entry)], [d.exitLabel, fmtP(d.symbol, d.exit)], ['Status', d.state]];
    const cwid = (W - 160) / 3;
    cols.forEach(([k, v], i) => {
      const x = 80 + cwid * i + 36;
      ctx.fillStyle = 'rgba(255,255,255,.5)'; ctx.font = `600 28px ${FONT}`; ctx.fillText(k, x, top + 62);
      ctx.fillStyle = '#fff'; let fs = 40; ctx.font = `800 ${fs}px ${FONT}`;
      while (ctx.measureText(v).width > cwid - 50 && fs > 24) { fs -= 2; ctx.font = `800 ${fs}px ${FONT}`; }
      ctx.fillText(v, x, top + 120);
    });

    // footer
    ctx.fillStyle = 'rgba(255,255,255,.42)'; ctx.font = `600 27px ${FONT}`;
    ctx.fillText('Practice trading with virtual funds — not financial advice', 80, 1010);
  }

  function open(position) {
    const d = describe(position);
    let showAmount = false;
    const canvas = document.createElement('canvas');
    const back = document.createElement('div');
    back.className = 'sheet-back';
    back.innerHTML = `<div class="sheet share-sheet" role="dialog" aria-modal="true" aria-label="Share result">
      <h4>Share your result</h4>
      <img class="share-preview" alt="Result card preview">
      <label class="share-toggle"><input type="checkbox" id="share-amt"> <span>Show amount in USDT</span></label>
      <p class="share-hint" id="share-hint">Your ID and balance are never on the card.</p>
      <div class="btns"><button data-x="close">Close</button><button data-x="share" class="ok">Share</button></div></div>`;
    const img = back.querySelector('.share-preview');
    const hint = back.querySelector('#share-hint');
    const render = () => { draw(canvas, d, { showAmount }); img.src = canvas.toDataURL('image/png'); };
    const done = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') done(); };

    const toBlob = () => new Promise((res) => canvas.toBlob(res, 'image/png'));
    // Full-screen picture viewer: the path that visibly works inside
    // Telegram's WebView. The native image menu on a long-press lets the
    // user save or share the picture; a tap anywhere closes the viewer.
    function openViewer() {
      const view = document.createElement('div');
      view.className = 'img-viewer';
      view.innerHTML = `<img alt="Result card"><p>Long-press the picture to save or share it · tap to close</p>`;
      view.querySelector('img').src = img.src;
      view.addEventListener('click', () => view.remove());
      document.body.appendChild(view);
    }
    async function share() {
      const blob = await toBlob();
      if (!blob) return toast('Could not create the picture', 'err');
      const name = `avenra-${d.symbol.toLowerCase()}-${Date.now()}.png`;
      const file = new File([blob], name, { type: 'image/png' });
      const tg = window.Telegram && window.Telegram.WebApp;
      // 1. Telegram's native chat picker. The server prepares the message
      // (upload once to Telegram, delete the storage message at once) and
      // hands back a prepared id; shareMessage opens the picker. Await
      // the outcome via the callback and/or the shareMessageSent /
      // shareMessageFailed events. 'sent' -> toast and stop. 'failed' ->
      // fall through to the older paths. 'unknown' (picker open, no event
      // within 3s) -> stop: the picker itself is the feedback, and a
      // fallback popping up under it would be wrong.
      if (tg && typeof tg.isVersionAtLeast === 'function' && tg.isVersionAtLeast('8.0') && typeof tg.shareMessage === 'function') {
        try {
          const fd = new FormData();
          fd.append('photo', blob, name);
          fd.append('caption', buildCaption(d, showAmount));
          const res = await fetch('/api/share/prepare', {
            method: 'POST',
            headers: { 'X-Telegram-Init-Data': tgInitData() },
            body: fd,
          });
          if (!res.ok) throw new Error('prepare failed: ' + res.status);
          const data = await res.json();
          if (!data || !data.prepared_id) throw new Error('no prepared id');
          const outcome = await new Promise((resolve) => {
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            let onSent = null, onFailed = null;
            if (typeof tg.onEvent === 'function' && typeof tg.offEvent === 'function') {
              onSent = () => { tg.offEvent('shareMessageSent', onSent); tg.offEvent('shareMessageFailed', onFailed); finish('sent'); };
              onFailed = () => { tg.offEvent('shareMessageSent', onSent); tg.offEvent('shareMessageFailed', onFailed); finish('failed'); };
              tg.onEvent('shareMessageSent', onSent);
              tg.onEvent('shareMessageFailed', onFailed);
            }
            try {
              const r = tg.shareMessage(data.prepared_id, (ok) => finish(ok ? 'sent' : 'failed'));
              if (r === false) finish('failed');
            } catch (e) { finish('failed'); }
            setTimeout(() => finish('unknown'), 3000);
          });
          if (outcome === 'sent') { toast('Shared'); return; }
          if (outcome === 'unknown') return;
          // 'failed' falls through to the older paths below.
        } catch (e) {
          // Prepare/share failed — fall through to the older paths.
        }
      }
      // 2. The system share sheet, attempted directly: do NOT gate on
      // navigator.canShare({files}) — it wrongly returns false in
      // environments where share() works. AbortError means the user
      // dismissed the sheet: silent, no fallback. Any other error
      // falls through to the viewer below.
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share({ files: [file], text: `${d.symbol.replace('USDT', '/USDT')} ${d.side} ${d.leverage}x on AVENRA` });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      // 3. No share API here (Telegram's Android WebView has none — the
      // Web Share API is not implemented in Android System WebView).
      // Open the picture full-screen: a long-press on it brings up the
      // native menu to save or share it.
      if (tg) {
        openViewer();
        toast("Sharing isn't available inside Telegram — long-press the picture to save or share it");
        return;
      }
      // 4. Outside Telegram a plain download works.
      try {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      } catch { /* ignore */ }
      hint.textContent = 'If nothing downloaded, press and hold the picture above and choose Save image.';
      hint.classList.add('show');
    }

    back.addEventListener('click', (e) => {
      if (e.target === back) return done();
      const b = e.target.closest('button[data-x]');
      if (!b) return;
      if (b.dataset.x === 'close') return done();
      if (b.dataset.x === 'share') share();
    });
    back.querySelector('#share-amt').addEventListener('change', (e) => { showAmount = e.target.checked; render(); });
    // Tapping the preview opens it full-screen (long-press there to save/share).
    img.style.cursor = 'zoom-in';
    img.addEventListener('click', openViewer);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(back);
    // draw after fonts are ready so the card uses Inter, not a fallback
    const go = () => { try { render(); } catch (err) { done(); toast('Could not create the picture', 'err'); } };
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(go); else go();
  }

  window.ShareCard = { open, describe, buildCaption };
})();
