/* Notifikasi web GobesNet: lonceng + badge + popup + suara.
 * Sumber sama persis APK: adminNotifyService + matriks per peran
 * di server (admin semua; teknisi tanpa nominal; kasir pembayaran;
 * seller miliknya; kolektor miliknya). Web dulu hanya polling
 * soundbox pembayaran, notifikasi umum tidak pernah tampil. */
(function () {
  'use strict';
  if (window.__gobesWebNotif) return;
  window.__gobesWebNotif = true;

  var cursor = null;
  var badge = 0;
  var history = [];
  var seenToast = {};
  var audioCtx = null;

  var style = document.createElement('style');
  style.textContent =
    '#gobesNotifBell{position:fixed;top:14px;right:14px;z-index:2147482000;' +
    'width:48px;height:48px;border-radius:50%;border:1px solid rgba(148,163,184,.4);' +
    'background:#1e293b;color:#f8fafc;font-size:21px;cursor:pointer;' +
    'box-shadow:0 8px 24px rgba(2,6,23,.45);display:grid;place-items:center}' +
    '#gobesNotifBadge{position:absolute;top:-4px;right:-4px;min-width:22px;height:22px;' +
    'padding:0 5px;border-radius:999px;background:#dc2626;color:#fff;font-size:12px;' +
    'font-weight:800;display:none;place-items:center;line-height:22px;text-align:center}' +
    '#gobesNotifPanel{position:fixed;top:70px;right:14px;z-index:2147482000;' +
    'width:min(92vw,380px);max-height:min(70vh,560px);overflow:auto;border-radius:16px;' +
    'background:#0f172a;color:#f8fafc;border:1px solid rgba(148,163,184,.35);' +
    'box-shadow:0 24px 60px rgba(2,6,23,.55);display:none}' +
    '.gobes-notif-item{display:block;padding:12px 14px;border-bottom:1px solid rgba(148,163,184,.16);' +
    'color:inherit;text-decoration:none}' +
    '.gobes-notif-item b{display:block;font-size:14px;line-height:1.35}' +
    '.gobes-notif-item span{display:block;font-size:12.5px;opacity:.82;line-height:1.45;margin-top:2px}' +
    '.gobes-notif-item time{display:block;font-size:11px;opacity:.6;margin-top:4px}' +
    '#gobesNotifToasts{position:fixed;right:14px;bottom:86px;z-index:2147482000;' +
    'display:flex;flex-direction:column;gap:10px;width:min(92vw,360px)}' +
    '.gobes-notif-toast{background:#1e293b;color:#f8fafc;border:1px solid rgba(56,189,248,.5);' +
    'border-left:5px solid #38bdf8;border-radius:14px;padding:13px 15px;cursor:pointer;' +
    'box-shadow:0 18px 44px rgba(2,6,23,.5)}' +
    '.gobes-notif-toast.kritis{border-left-color:#dc2626;border-color:rgba(220,38,38,.6)}' +
    '.gobes-notif-toast b{display:block;font-size:14.5px;line-height:1.35}' +
    '.gobes-notif-toast span{display:block;font-size:13px;opacity:.88;line-height:1.45;margin-top:3px}';
  document.head.appendChild(style);

  var bell = document.createElement('button');
  bell.id = 'gobesNotifBell';
  bell.type = 'button';
  bell.setAttribute('aria-label', 'Notifikasi');
  bell.title = 'Notifikasi';
  bell.innerHTML = '🔔<span id="gobesNotifBadge"></span>';
  var panel = document.createElement('div');
  panel.id = 'gobesNotifPanel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Daftar notifikasi');
  var toasts = document.createElement('div');
  toasts.id = 'gobesNotifToasts';
  function mount() {
    if (!document.body) return;
    document.body.appendChild(bell);
    document.body.appendChild(panel);
    document.body.appendChild(toasts);
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function waktu(ts) {
    try {
      return new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short',
        hour: '2-digit', minute: '2-digit'
      }).format(new Date(Number(ts) || Date.now())) + ' WIB';
    } catch (e) { return ''; }
  }
  function renderBadge() {
    var el = document.getElementById('gobesNotifBadge');
    if (!el) return;
    el.textContent = badge > 99 ? '99+' : String(badge);
    el.style.display = badge > 0 ? 'grid' : 'none';
    bell.setAttribute('aria-label',
      badge > 0 ? 'Notifikasi, ' + badge + ' belum dibaca' : 'Notifikasi');
  }
  function renderPanel() {
    var head = '<div style="padding:13px 14px;font-weight:800;' +
      'border-bottom:1px solid rgba(148,163,184,.2)">🔔 Notifikasi</div>';
    if (!history.length) {
      panel.innerHTML = head + '<div style="padding:18px 14px;opacity:.75;' +
        'font-size:13.5px">Belum ada notifikasi.</div>';
      return;
    }
    panel.innerHTML = head + history.map(function (n) {
      var link = n.deepLink && /^\/[a-z]/.test(n.deepLink) ? n.deepLink : '#';
      return '<a class="gobes-notif-item" href="' + esc(link) + '">' +
        '<b>' + esc(n.title || 'Notifikasi') + '</b>' +
        (n.body ? '<span>' + esc(n.body) + '</span>' : '') +
        '<time>' + esc(waktu(n.createdTs)) + '</time></a>';
    }).join('');
  }
  function chime(kritis) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(function () {});
      var now = audioCtx.currentTime;
      [0, 0.18].forEach(function (off, i) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = kritis ? 'square' : 'sine';
        osc.frequency.value = kritis ? (i ? 660 : 880) : (i ? 1318 : 880);
        gain.gain.setValueAtTime(0.001, now + off);
        gain.gain.linearRampToValueAtTime(kritis ? 0.16 : 0.22, now + off + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + off + 0.4);
        osc.connect(gain); gain.connect(audioCtx.destination);
        osc.start(now + off); osc.stop(now + off + 0.45);
      });
    } catch (e) {}
  }
  function toast(n) {
    var key = (n.popup && n.popup.dedupeKey) || ('id:' + n.id);
    if (seenToast[key]) return;
    seenToast[key] = 1;
    var el = document.createElement('div');
    var kritis = Boolean(n.popup && n.popup.critical);
    el.className = 'gobes-notif-toast' + (kritis ? ' kritis' : '');
    el.setAttribute('role', 'alert');
    el.innerHTML = '<b>' + esc(n.title || 'Notifikasi') + '</b>' +
      (n.body ? '<span>' + esc(n.body) + '</span>' : '');
    el.addEventListener('click', function () {
      if (n.deepLink && /^\/[a-z]/.test(n.deepLink)) location.href = n.deepLink;
      el.remove();
    });
    toasts.appendChild(el);
    while (toasts.children.length > 3) toasts.firstChild.remove();
    setTimeout(function () { el.remove(); }, kritis ? 30000 : 12000);
    if (n.popup && n.popup.sound) chime(kritis);
  }
  function markRead() {
    if (cursor === null) return;
    fetch('/api/web-notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ upToId: cursor })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.success) { badge = Number(j.badge) || 0; renderBadge(); }
    }).catch(function () {});
  }
  bell.addEventListener('click', function () {
    var open = panel.style.display !== 'block';
    panel.style.display = open ? 'block' : 'none';
    if (open) { renderPanel(); markRead(); }
  });
  document.addEventListener('click', function (e) {
    if (panel.style.display === 'block' &&
        !panel.contains(e.target) && !bell.contains(e.target)) {
      panel.style.display = 'none';
    }
  });

  function poll() {
    var url = cursor === null
      ? '/api/web-notifications'
      : '/api/web-notifications?afterId=' + encodeURIComponent(cursor);
    fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { bell.style.display = 'none'; return null; }
        return r.json();
      })
      .then(function (j) {
        if (!j || !j.success) return;
        badge = Number(j.badge) || 0;
        renderBadge();
        if (cursor === null) {
          // Baseline: riwayat + badge saja, notifikasi lama
          // tidak dibunyikan/dipopup ulang saat halaman dibuka.
          history = Array.isArray(j.history) ? j.history : [];
          cursor = Number(j.latestNotificationId) || 0;
          renderPanel();
          return;
        }
        var data = Array.isArray(j.data) ? j.data : [];
        data.forEach(function (n) {
          history.unshift(n);
          if (n.popup && n.popup.show && !n.historyOnly) toast(n);
        });
        history = history.slice(0, 50);
        if (typeof j.cursor === 'number') cursor = Math.max(cursor, j.cursor);
        if (panel.style.display === 'block') renderPanel();
      })
      .catch(function () {});
  }
  poll();
  setInterval(poll, 15000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll();
  });
})();
