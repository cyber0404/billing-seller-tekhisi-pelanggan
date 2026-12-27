/* Notifikasi web GobesNet: lonceng + badge + popup + suara.
 * Sumber sama persis APK: adminNotifyService + matriks per peran
 * di server (admin semua; teknisi tanpa nominal; kasir pembayaran;
 * seller miliknya; kolektor miliknya). Khusus web/NOC pembayaran
 * admin popup+bunyi nama+nominal seperti APK (adjustWebPresented
 * di server). Suara lewat inti bersama gobes-audio.js: konteks
 * audio hanya dari gestur pengguna, tombol Aktifkan Suara jelas
 * bila autoplay diblokir, klaim tepat-sekali antar refresh/tab
 * dan antar jalur soundbox, jam tenang 21.00-06.00 WIB. */
(function () {
  'use strict';
  if (window.__gobesWebNotif) return;
  window.__gobesWebNotif = true;

  var cursor = null;
  var badge = 0;
  var history = [];
  var seenToast = {};
  var polling = false;
  var myRole = '';
  var CURSOR_KEY = 'gobes_webnotif_cursor_v1';
  var HELD_KEY = 'gobes_webnotif_held_v1';
  /* Popup+bunyi hanya kejadian segar; yang terlewat lama saat
     halaman tertutup cukup badge+riwayat, bukan rentetan bunyi. */
  var FRESH_MS = 30 * 60 * 1000;
  function storedCursor() {
    try {
      var v = Number(localStorage.getItem(CURSOR_KEY));
      return Number.isSafeInteger(v) && v >= 0 ? v : null;
    } catch (e) { return null; }
  }
  function saveCursor() {
    try {
      if (cursor !== null) localStorage.setItem(CURSOR_KEY, String(cursor));
    } catch (e) {}
  }
  function audio() { return window.GobesAudio || null; }

  var style = document.createElement('style');
  style.textContent =
    /* Lonceng TIDAK melayang di kanan atas (dulu menimpa Keluar/aksi
       topbar): ia duduk di baris topbar di samping Keluar. Kelas
       .gobes-notif-floating hanya cadangan halaman tanpa topbar,
       di kanan bawah di atas nav bawah. */
    '#gobesNotifBell{position:relative;flex:0 0 auto;width:44px;height:44px;' +
    'min-width:44px;min-height:44px;border-radius:50%;border:1px solid rgba(148,163,184,.4);' +
    'background:#1e293b;color:#f8fafc;font-size:20px;cursor:pointer;padding:0;' +
    'box-shadow:0 4px 14px rgba(2,6,23,.35);display:grid;place-items:center}' +
    '#gobesNotifBell.gobes-notif-floating{position:fixed;right:14px;' +
    'bottom:calc(86px + env(safe-area-inset-bottom));z-index:2147482000;width:48px;height:48px}' +
    '#gobesNotifBadge{position:absolute;top:-4px;right:-4px;min-width:22px;height:22px;' +
    'padding:0 5px;border-radius:999px;background:#dc2626;color:#fff;font-size:12px;' +
    'font-weight:800;display:none;place-items:center;line-height:22px;text-align:center}' +
    '#gobesNotifPanel{position:fixed;top:70px;right:14px;z-index:2147482001;' +
    'width:min(92vw,380px);max-height:min(70vh,560px);overflow:auto;border-radius:16px;' +
    'background:#0f172a;color:#f8fafc;border:1px solid rgba(148,163,184,.35);' +
    'box-shadow:0 24px 60px rgba(2,6,23,.55);display:none}' +
    '.gobes-notif-item{display:block;padding:12px 14px;border-bottom:1px solid rgba(148,163,184,.16);' +
    'color:inherit;text-decoration:none}' +
    '.gobes-notif-item b{display:block;font-size:14px;line-height:1.35;overflow-wrap:anywhere}' +
    '.gobes-notif-item span{display:block;font-size:12.5px;opacity:.82;line-height:1.45;margin-top:2px;overflow-wrap:anywhere}' +
    '.gobes-notif-item time{display:block;font-size:11px;opacity:.6;margin-top:4px}' +
    '#gobesNotifToasts{position:fixed;right:14px;bottom:calc(86px + env(safe-area-inset-bottom));' +
    'z-index:2147482000;display:flex;flex-direction:column;gap:10px;' +
    'width:min(92vw,360px);pointer-events:none}' +
    '.gobes-notif-toast{pointer-events:auto;overflow-wrap:anywhere;background:#1e293b;color:#f8fafc;border:1px solid rgba(56,189,248,.5);' +
    'border-left:5px solid #38bdf8;border-radius:14px;padding:13px 15px;cursor:pointer;' +
    'box-shadow:0 18px 44px rgba(2,6,23,.5)}' +
    '.gobes-notif-toast.kritis{border-left-color:#dc2626;border-color:rgba(220,38,38,.6)}' +
    '.gobes-notif-toast b{display:block;font-size:14.5px;line-height:1.35}' +
    '.gobes-notif-toast span{display:block;font-size:13px;opacity:.88;line-height:1.45;margin-top:3px}' +
    '.gobes-notif-close{display:none}' +
    /* HP: popup ringkas di atas nav bawah, tidak menutup layar.
       Desktop tidak diubah (berisik di desktop aman kata Imam). */
    '@media (max-width:767px){' +
    '#gobesNotifToasts{left:10px;right:10px;width:auto;gap:6px;' +
    'bottom:calc(76px + env(safe-area-inset-bottom))}' +
    '.gobes-notif-toast{position:relative;padding:9px 38px 9px 12px;border-radius:11px}' +
    '.gobes-notif-toast b{font-size:13px;line-height:1.3}' +
    '.gobes-notif-toast span{font-size:12px;line-height:1.35;margin-top:1px;' +
    'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
    '.gobes-notif-close{display:grid;place-items:center;position:absolute;top:4px;right:4px;' +
    'width:32px;height:32px;border:0;border-radius:50%;background:transparent;' +
    'color:#cbd5e1;font-size:17px;line-height:1;cursor:pointer;padding:0}}' +
    '@media print{#gobesNotifBell,#gobesNotifPanel,#gobesNotifToasts{display:none!important}}';
  document.head.appendChild(style);

  var bell = document.createElement('button');
  bell.id = 'gobesNotifBell';
  bell.type = 'button';
  bell.setAttribute('aria-label', 'Notifikasi');
  bell.setAttribute('aria-haspopup', 'dialog');
  bell.setAttribute('aria-expanded', 'false');
  bell.setAttribute('aria-controls', 'gobesNotifPanel');
  bell.title = 'Notifikasi';
  bell.innerHTML = '🔔<span id="gobesNotifBadge"></span>';
  var panel = document.createElement('div');
  panel.id = 'gobesNotifPanel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Daftar notifikasi');
  var toasts = document.createElement('div');
  toasts.id = 'gobesNotifToasts';
  function mount() {
    if (!document.body || bell.isConnected) return;
    /* Badge/lonceng duplikat: buang sisa node lama (mis. skrip
       terpasang dua kali dengan versi cache berbeda) sebelum pasang. */
    document.querySelectorAll('#gobesNotifBell,#gobesNotifPanel,#gobesNotifToasts')
      .forEach(function (el) { el.remove(); });
    /* Duduk di topbar tepat sebelum Keluar agar tidak menimpa
       Keluar/aksi lain; halaman tanpa Keluar/topbar memakai
       cadangan melayang kanan bawah. */
    var logoutForm = null;
    document.querySelectorAll('form[action$="/logout"]').forEach(function (f) {
      if (!logoutForm && !f.closest('.sidebar,.bottom-nav,.mo,.modal')) logoutForm = f;
    });
    var host = document.querySelector('.tb-right,.top-nav-actions');
    if (logoutForm && logoutForm.parentNode) {
      logoutForm.parentNode.insertBefore(bell, logoutForm);
    } else if (host) {
      host.appendChild(bell);
    } else {
      bell.classList.add('gobes-notif-floating');
      document.body.appendChild(bell);
    }
    document.body.appendChild(panel);
    document.body.appendChild(toasts);
    /* Satu badge saja di dalam lonceng. */
    bell.querySelectorAll('#gobesNotifBadge').forEach(function (el, i) {
      if (i > 0) el.remove();
    });
  }
  /* Skrip ini dimuat dari sidebar SEBELUM topbar terparse: tunggu
     DOM siap agar Keluar/topbar ketemu, jangan jatuh ke cadangan
     melayang. Halaman defer/akhir-body langsung mount. */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else mount();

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
  /* deepLink server berbentuk objek {route, webPath, params}
     (sama APK); bentuk string lama tetap diterima. Hanya path
     internal satu garis miring yang boleh dibuka. */
  function webPathOf(n) {
    var raw = n && n.deepLink;
    var path = typeof raw === 'string' ? raw
      : (raw && typeof raw.webPath === 'string' ? raw.webPath : '');
    return /^\/[a-z]/.test(path) && path.indexOf('//') !== 0
      ? path : '';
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
      var link = webPathOf(n) || '#';
      return '<a class="gobes-notif-item" href="' + esc(link) + '">' +
        '<b>' + esc(n.title || 'Notifikasi') + '</b>' +
        (n.body ? '<span>' + esc(n.body) + '</span>' : '') +
        '<time>' + esc(waktu(n.createdTs)) + '</time></a>';
    }).join('');
  }
  function soundKind(n) {
    if (n.popup && n.popup.critical) return 'critical';
    if (/failed|gagal/i.test(String(n.type || ''))) return 'failed';
    if (['pembayaran', 'pembayaran_pppoe', 'voucher_sale', 'topup',
         'setoran'].indexOf(n.category) >= 0) return 'payment';
    return 'normal';
  }
  function maybeSound(n, keys) {
    if (!n.popup || !n.popup.sound) return;
    var ga = audio();
    if (!ga) return;
    /* Jam tenang dicek ulang di klien (WIB): popup normal tidak
       bunyi malam; kritis + laporan selesai teknisi tembus. */
    if (ga.isQuietHours(Date.now()) && !n.popup.critical &&
        !n.popup.quietExempt) return;
    /* Saklar Soundbox Kasir admin/kasir dimatikan pengguna:
       pembayaran popup saja, tidak dibunyikan jalur lain. */
    if (soundKind(n) === 'payment' &&
        (myRole === 'admin' || myRole === 'cashier')) {
      try {
        if (localStorage.getItem('admin_soundbox_enabled') === 'false') return;
      } catch (e) {}
    }
    ga.announce({ kind: soundKind(n), keys: keys,
      speech: ga.speechForNotification(n, myRole) });
  }
  function toastBody(n) {
    var body = String(n.body || '');
    var amount = Number(n.payload && n.payload.amount) || 0;
    /* Popup pembayaran admin/kasir/seller wajib nominal angka;
       teknisi tidak pernah menerima payload nominal dari server. */
    if (amount > 0 && myRole !== 'tech' && !/Rp\s?[\d.]/.test(body)) {
      body = (body ? body + ' ' : '') + '(Rp ' +
        Math.round(amount).toLocaleString('id-ID') + ')';
    }
    return body;
  }
  function toast(n, opts) {
    opts = opts || {};
    var ga = audio();
    var keys = ga ? ga.keysForNotification(n)
      : ['notif:' + n.id];
    var localKey = keys[0] || ('id:' + n.id);
    if (seenToast[localKey]) return false;
    seenToast[localKey] = 1;
    /* Tepat sekali antar tab/jalur: tab atau soundbox yang sudah
       menampilkan popup kejadian ini menang; tab ini diam. Bunyi
       tetap dicoba lewat klaim bunyi terpisah (mungkin popup
       tampil di tab yang suaranya terkunci). */
    var popupMine = ga ? ga.claimPopup(keys) : true;
    if (!opts.silent) maybeSound(n, keys);
    if (!popupMine) return false;
    var el = document.createElement('div');
    var kritis = Boolean(n.popup && n.popup.critical);
    el.className = 'gobes-notif-toast' + (kritis ? ' kritis' : '');
    el.setAttribute('role', 'alert');
    el.innerHTML = '<b>' + esc(n.title || 'Notifikasi') + '</b>' +
      (toastBody(n) ? '<span>' + esc(toastBody(n)) + '</span>' : '') +
      '<button type="button" class="gobes-notif-close" ' +
      'aria-label="Tutup notifikasi">×</button>';
    el.querySelector('.gobes-notif-close')
      .addEventListener('click', function (e) {
        e.stopPropagation();
        el.remove();
      });
    el.addEventListener('click', function () {
      var target = webPathOf(n);
      if (target) location.href = target;
      el.remove();
    });
    toasts.appendChild(el);
    /* HP maks 2 popup ringkas; desktop tetap 3. */
    var mobile = window.matchMedia &&
      window.matchMedia('(max-width:767px)').matches;
    while (toasts.children.length > (mobile ? 2 : 3)) {
      toasts.firstChild.remove();
    }
    setTimeout(function () { el.remove(); },
      mobile ? (kritis ? 15000 : 8000) : (kritis ? 30000 : 12000));
    return true;
  }
  /* ── Antrean jam tenang: popup normal yang lahir 21.00-06.00
   * ditahan persisten, dilepas pagi sebagai popup senyap + satu
   * bunyi ringkasan (sama APK), bukan rentetan bunyi jam 06.00. */
  function readHeld() {
    try {
      var v = JSON.parse(localStorage.getItem(HELD_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  }
  function writeHeld(list) {
    try { localStorage.setItem(HELD_KEY, JSON.stringify(list.slice(-50))); }
    catch (e) {}
  }
  function holdNotification(n) {
    var held = readHeld();
    if (held.some(function (h) { return h.id === n.id; })) return;
    held.push({
      id: n.id, type: n.type, category: n.category, title: n.title,
      body: n.body, speech: n.speech, deepLink: n.deepLink, createdTs: n.createdTs,
      payload: n.payload || {}, popup: n.popup || {},
      heldUntil: (n.popup && n.popup.holdUntil) || n.heldUntil || 0
    });
    writeHeld(held);
  }
  function releaseHeld() {
    var ga = audio();
    if (ga && ga.isQuietHours(Date.now())) return;
    var held = readHeld();
    if (!held.length) return;
    var now = Date.now();
    var due = held.filter(function (h) { return !(h.heldUntil > now); });
    if (!due.length) return;
    writeHeld(held.filter(function (h) { return h.heldUntil > now; }));
    var shown = 0;
    due.forEach(function (h) {
      if (toast(h, { silent: true })) shown++;
    });
    if (shown > 0 && ga) {
      var d = new Date(now);
      ga.announce({
        kind: 'normal',
        speech: shown === 1
          ? 'Ada satu notifikasi tertunda yang sekarang ditampilkan.'
          : 'Ada ' + shown + ' notifikasi tertunda yang sekarang ditampilkan.',
        keys: ['morning-summary:' + d.getFullYear() + '-' +
          (d.getMonth() + 1) + '-' + d.getDate() + ':' + myRole]
      });
    }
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
  function placePanel() {
    /* Panel menempel di bawah lonceng, dijepit ke dalam layar. */
    var r = bell.getBoundingClientRect();
    var w = Math.min(window.innerWidth * 0.92, 380);
    var left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    panel.style.width = w + 'px';
    panel.style.left = left + 'px';
    panel.style.right = 'auto';
    var top = r.bottom + 8;
    if (top + 180 > window.innerHeight && r.top > 220) {
      panel.style.top = 'auto';
      panel.style.bottom = (window.innerHeight - r.top + 8) + 'px';
      panel.style.maxHeight = Math.min(window.innerHeight * 0.7, r.top - 16) + 'px';
    } else {
      panel.style.bottom = 'auto';
      panel.style.top = top + 'px';
      panel.style.maxHeight = Math.min(window.innerHeight * 0.7,
        Math.max(180, window.innerHeight - top - 12)) + 'px';
    }
  }
  function closePanel(refocus) {
    if (panel.style.display !== 'block') return;
    panel.style.display = 'none';
    bell.setAttribute('aria-expanded', 'false');
    if (refocus) bell.focus();
  }
  bell.addEventListener('click', function () {
    if (audio()) audio().unlock();
    var open = panel.style.display !== 'block';
    if (!open) { closePanel(false); return; }
    panel.style.display = 'block';
    bell.setAttribute('aria-expanded', 'true');
    placePanel();
    renderPanel();
    markRead();
  });
  document.addEventListener('click', function (e) {
    if (panel.style.display === 'block' &&
        !panel.contains(e.target) && !bell.contains(e.target)) {
      closePanel(false);
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && panel.style.display === 'block') {
      e.stopPropagation();
      closePanel(true);
    }
  }, true);
  window.addEventListener('resize', function () {
    if (panel.style.display === 'block') placePanel();
  });

  function processData(data) {
    var known = {};
    history.forEach(function (n) { known['id:' + n.id] = 1; });
    var ga = audio();
    var now = Date.now();
    (Array.isArray(data) ? data : []).forEach(function (n) {
      if (known['id:' + n.id]) return;
      known['id:' + n.id] = 1;
      history.unshift(n);
      var held = n.historyOnly ||
        (n.popup && n.popup.holdUntil && n.popup.holdUntil > now) ||
        n.deferredQuiet;
      if (held && !(n.popup && n.popup.critical)) {
        /* Jam tenang: tahan persisten, lepas pagi senyap. */
        holdNotification(n);
        return;
      }
      if (!n.popup || !n.popup.show) return;
      /* Lahir di jam tenang tetapi baru sampai pagi (halaman baru
         dibuka): popup senyap, bunyi hanya ringkasan pagi sekali. */
      var bornQuiet = ga && n.createdTs &&
        ga.isQuietHours(Number(n.createdTs)) && !ga.isQuietHours(now) &&
        !n.popup.critical && !n.popup.quietExempt &&
        now - Number(n.createdTs) > FRESH_MS;
      if (bornQuiet) { toast(n, { silent: true }); return; }
      /* Terlewat lama (halaman tertutup): badge+riwayat saja. */
      if (n.createdTs && now - Number(n.createdTs) > FRESH_MS &&
          !n.popup.critical) return;
      toast(n);
    });
    history = history.slice(0, 50);
    if (panel.style.display === 'block') renderPanel();
  }
  function fetchPage(afterId) {
    return fetch('/api/web-notifications?afterId=' +
        encodeURIComponent(afterId),
        { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { bell.style.display = 'none'; return null; }
        return r.json();
      });
  }
  function poll() {
    if (polling) return;
    polling = true;
    var done = function () {
      polling = false;
      releaseHeld();
      /* Layar terlihat: 5 detik agar pembayaran cepat bunyi;
         tab tersembunyi 30 detik (klaim antar tab menjaga
         tepat-sekali walau beberapa tab polling). */
      setTimeout(poll, document.hidden ? 30000 : 5000);
    };
    if (cursor === null) {
      fetch('/api/web-notifications',
          { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) {
          if (r.status === 401) { bell.style.display = 'none'; return null; }
          return r.json();
        })
        .then(function (j) {
          if (!j || !j.success) return null;
          myRole = j.role || myRole;
          badge = Number(j.badge) || 0;
          renderBadge();
          var seenBase = {};
          history = (Array.isArray(j.history) ? j.history : [])
            .filter(function (n) {
              var k = 'id:' + n.id;
              if (seenBase[k]) return false;
              seenBase[k] = 1;
              return true;
            });
          var latest = Number(j.latestNotificationId) || 0;
          var resume = storedCursor();
          renderPanel();
          if (resume === null || resume >= latest) {
            /* Pertama kali / tidak ada yang terlewat: baseline,
               notifikasi lama tidak dibunyikan ulang. */
            cursor = latest;
            saveCursor();
            return null;
          }
          /* Refresh: lanjut dari cursor tersimpan agar kejadian
             segar yang terlewat tetap popup+bunyi tepat sekali
             (klaim bersama menolak yang sudah bunyi di tab lain). */
          cursor = resume;
          return fetchPage(resume).then(function (page) {
            if (!page || !page.success) { cursor = latest; saveCursor(); return; }
            myRole = page.role || myRole;
            badge = Number(page.badge) || 0;
            renderBadge();
            processData(page.data);
            if (typeof page.cursor === 'number') {
              cursor = Math.max(cursor, page.cursor);
            }
            saveCursor();
          });
        })
        .catch(function () {})
        .then(done);
      return;
    }
    fetchPage(cursor)
      .then(function (j) {
        if (!j || !j.success) return;
        myRole = j.role || myRole;
        badge = Number(j.badge) || 0;
        renderBadge();
        processData(j.data);
        if (typeof j.cursor === 'number') cursor = Math.max(cursor, j.cursor);
        saveCursor();
      })
      .catch(function () {})
      .then(done);
  }
  poll();
  setInterval(releaseHeld, 30000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll();
  });
})();
