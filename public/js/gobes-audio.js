/* Inti suara notifikasi web + NOC GobesNet (satu pintu).
 *
 * Akar masalah lama: web-notifications.js dan soundbox.js masing-
 * masing membuat AudioContext saat POLLING (bukan gestur pengguna).
 * Browser memblokir autoplay: konteks lahir "suspended", resume()
 * ditolak, dan kegagalan ditelan diam-diam — pembayaran lunas di
 * web/NOC tidak bunyi walau APK bunyi, tanpa tanda apa pun di layar.
 *
 * Perbaikan di sini:
 * 1. AudioContext HANYA dibuat/dibangunkan dari gestur pengguna
 *    (klik/sentuh/tombol keyboard pertama di halaman, atau tombol
 *    "Aktifkan Suara" yang jelas terlihat selama suara belum aktif).
 * 2. Bunyi yang datang sebelum suara aktif TIDAK hilang diam-diam:
 *    ditahan maks 10 menit, tombol menunjukkan jumlahnya, dan
 *    dibunyikan tepat sekali begitu pengguna mengaktifkan suara.
 * 3. Tepat sekali antar refresh/tab dan antar jalur (notifikasi
 *    web vs soundbox pembayaran): klaim bersama di localStorage.
 *    Kunci persis berlaku 48 jam; kunci alias antar-jalur
 *    (alias:payment-invoice:<id> dsb) 20 menit agar pembayaran
 *    ulang invoice yang sama sesudah rollback tetap bisa bunyi.
 * 4. Jam tenang 21.00-06.00 WIB satu definisi untuk semua jalur
 *    (kritis + laporan selesai teknisi tembus, diputuskan pemanggil
 *    dari flag server; di sini hanya jamnya).
 */
(function () {
  'use strict';
  if (typeof window !== 'undefined' && window.__gobesAudio) return;
  if (typeof window !== 'undefined') window.__gobesAudio = true;

  var CLAIM_KEY = 'gobes_audio_claims_v1';
  var ALIAS_TTL_MS = 20 * 60 * 1000;
  var CLAIM_TTL_MS = 48 * 60 * 60 * 1000;
  var PENDING_TTL_MS = 10 * 60 * 1000;
  var MAX_FLUSH_SOUNDS = 3;

  /* ── Jam tenang WIB ─────────────────────────────────────────── */
  function jakartaHour(ts) {
    try {
      return Number(new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta', hour: '2-digit', hourCycle: 'h23'
      }).format(new Date(ts))) % 24;
    } catch (e) {
      return new Date(ts).getHours();
    }
  }
  function isQuietHours(ts) {
    var h = jakartaHour(typeof ts === 'number' ? ts : Date.now());
    return h >= 21 || h < 6;
  }

  /* ── Klaim tepat-sekali (localStorage, sinkron = atomik antar tab
   *    untuk baca-cek-tulis dalam satu blok sinkron) ───────────── */
  function readClaims(storage) {
    try {
      var raw = storage && storage.getItem(CLAIM_KEY);
      var obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === 'object' ? obj : {};
    } catch (e) { return {}; }
  }
  function ttlFor(key) {
    return key.indexOf('alias:') >= 0 ? ALIAS_TTL_MS : CLAIM_TTL_MS;
  }
  function isClaimed(storage, namespace, keys, now) {
    var claims = readClaims(storage);
    return (keys || []).some(function (k) {
      if (!k) return false;
      var at = claims[namespace + ':' + k];
      return typeof at === 'number' && now - at < ttlFor(k);
    });
  }
  /* Klaim semua kunci bila belum ada yang terklaim. Mengembalikan
   * true bila pemanggil ini yang menang (boleh bunyi/popup). */
  function claim(storage, namespace, keys, now) {
    var list = (keys || []).filter(Boolean);
    if (!list.length) return true;
    if (isClaimed(storage, namespace, list, now)) return false;
    var claims = readClaims(storage);
    Object.keys(claims).forEach(function (k) {
      if (now - claims[k] >= CLAIM_TTL_MS) delete claims[k];
    });
    list.forEach(function (k) { claims[namespace + ':' + k] = now; });
    try { if (storage) storage.setItem(CLAIM_KEY, JSON.stringify(claims)); }
    catch (e) { /* storage penuh/diblokir: klaim sesi ini tetap jalan
                  lewat memori pemanggil; antar tab tidak terjamin */ }
    return true;
  }

  /* ── Kunci alias antar-jalur: kejadian yang sama dari notifikasi
   *    web dan soundbox harus menghasilkan alias yang sama. ────── */
  function aliasFromDedupeKey(dedupeKey) {
    var dk = String(dedupeKey || '');
    var m = dk.match(/^payment:(invoice|voucher|donation|topup):(\d+)/);
    if (m) return ['alias:payment-' + m[1] + ':' + m[2]];
    m = dk.match(/^payment:soundbox:(\d+)/);
    if (m) return ['alias:soundbox:' + m[1]];
    m = dk.match(/^payment:agent-voucher-sale:(\d+)/);
    if (m) return ['alias:agent-voucher-sale:' + m[1]];
    return [];
  }
  function keysForNotification(n) {
    if (!n) return [];
    var keys = [];
    var dk = (n.popup && n.popup.dedupeKey) || n.dedupeKey || '';
    if (dk) keys.push(String(dk));
    if (n.id != null) keys.push('notif:' + n.id);
    keys = keys.concat(aliasFromDedupeKey(dk));
    var p = n.payload || {};
    if (p.soundboxId) keys.push('alias:soundbox:' + p.soundboxId);
    if (p.invoiceId && /payment|pembayaran|tagihan/i.test(String(n.type || '') + ' ' + String(n.category || ''))) {
      keys.push('alias:payment-invoice:' + p.invoiceId);
    }
    return keys;
  }
  function keysForSoundboxEvent(ev) {
    if (!ev) return [];
    var keys = ['soundbox:' + ev.id, 'alias:soundbox:' + ev.id];
    var m = String(ev.title || '').match(/#(\d+)/);
    var type = String(ev.type || '').toLowerCase();
    if (m && ['invoice', 'voucher', 'donation', 'topup'].indexOf(type) >= 0) {
      keys.push('alias:payment-' + type + ':' + m[1]);
    }
    return keys;
  }

  /* Teks bicara ringkas dari notifikasi server. Server sudah
   * menyaring nominal teknisi; klien menyaring ulang IP/MAC/URL/
   * kode/simbol dan nominal teknisi agar cadangan judul+isi pun
   * tidak membacakan data mentah. Admin/kasir/seller: nominal
   * payload ditambahkan bila teks server belum menyebut rupiah. */
  function speechForNotification(n, role) {
    if (!n) return '';
    var text = String(n.speech || '').trim();
    if (!text) {
      text = [n.title, n.body].filter(Boolean).join('. ');
    }
    var amount = Number(n.payload && n.payload.amount) || 0;
    if (role === 'tech') {
      text = text
        .replace(/Rp\.?\s?[\d][\d.,]*(?:\s*(?:rb|jt|ribu|juta))?/gi, ' ')
        .replace(/\b(?:seratus|dua ratus|tiga ratus|empat ratus|lima ratus|enam ratus|tujuh ratus|delapan ratus|sembilan ratus|seribu|sejuta)(?:\s+\w+){0,4}?\s+(?:ribu|juta)\s+rupiah\b/gi, ' ')
        .replace(/\b[\d][\d.,]*\s*(?:ribu|juta)\s+rupiah\b/gi, ' ');
    } else if (amount > 0 && !/(rupiah|Rp\s?[\d])/i.test(text)) {
      text += '. Sebesar Rp ' + Math.round(amount) + '.';
    }
    text = text
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, ' ')
      .replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, ' ')
      .replace(/#\d+\b/g, ' ')
      .replace(/\b[A-Z]{2,}-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g, ' ')
      .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{10,}\b/gi, ' ')
      .replace(/[^\p{L}\p{N}\s,.?!-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\s+([,.?!])/g, '$1')
      .trim();
    if (text.length > 240) {
      var cut = text.slice(0, 240);
      var dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(', '));
      text = (dot > 80 ? cut.slice(0, dot + 1) : cut.trim()) + '';
    }
    return text;
  }

  var pure = {
    jakartaHour: jakartaHour,
    speechForNotification: speechForNotification,
    isQuietHours: isQuietHours,
    claim: claim,
    isClaimed: isClaimed,
    keysForNotification: keysForNotification,
    keysForSoundboxEvent: keysForSoundboxEvent,
    CLAIM_KEY: CLAIM_KEY
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = pure;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  /* ── Keadaan browser ────────────────────────────────────────── */
  var storage = null;
  try { storage = window.localStorage; } catch (e) {}
  var audioCtx = null;
  var unlocked = false;
  var pending = []; // {kind, speech, keys, expiresAt}
  var button = null;
  var buttonLabel = null;
  var buttonSub = null;
  var unlockWaiters = [];

  function nowMs() { return Date.now(); }

  function ensureButton() {
    if (button || !document.body) return;
    var style = document.createElement('style');
    /* Audit48: tombol TIDAK melayang menutupi menu Chat Langsung
       WA di sidebar, tabel ACS, atau panel NOC. Bila halaman punya
       topbar/kontrol header, tombol masuk alur header itu (halaman
       bergeser, tidak ada yang tertutup). Cadangan melayang hanya
       untuk halaman tanpa header: ringkas di kanan bawah, lebar
       dibatasi layar. */
    style.textContent =
      '#gobesEnableSound{position:fixed;right:14px;' +
      'bottom:calc(86px + env(safe-area-inset-bottom));z-index:2147482002;' +
      'display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;' +
      'max-width:calc(100vw - 28px);min-height:44px;box-sizing:border-box;' +
      'padding:9px 14px;border-radius:12px;border:1px solid rgba(56,189,248,.65);' +
      'background:#0c4a6e;color:#f0f9ff;cursor:pointer;text-align:left;' +
      'box-shadow:0 16px 40px rgba(2,6,23,.55);font-family:inherit}' +
      '#gobesEnableSound.gobes-sound-inflow{position:static;flex:0 1 auto;' +
      'box-shadow:none}' +
      '#gobesEnableSound b{font-size:14px;line-height:1.25;white-space:nowrap}' +
      '#gobesEnableSound span{font-size:12px;opacity:.88;line-height:1.35}' +
      /* Tema terang memaksa <b> gelap; label tombol tetap terang. */
      '#gobesEnableSound b,#gobesEnableSound span{color:#f0f9ff!important}' +
      '.controls-section #gobesEnableSound{padding:7px 10px}' +
      '.controls-section #gobesEnableSound span{display:none}' +
      '@media(max-width:640px){#gobesEnableSound.gobes-sound-inflow' +
      '{flex:none}#gobesEnableSound.gobes-sound-inflow span{display:none}}' +
      '#gobesEnableSound:focus-visible{outline:3px solid #38bdf8;outline-offset:2px}' +
      '@media print{#gobesEnableSound{display:none!important}}';
    document.head.appendChild(style);
    button = document.createElement('button');
    button.id = 'gobesEnableSound';
    button.type = 'button';
    button.setAttribute('aria-label',
      'Aktifkan suara notifikasi dan pembayaran');
    buttonLabel = document.createElement('b');
    buttonLabel.textContent = '🔊 Aktifkan Suara';
    buttonSub = document.createElement('span');
    button.appendChild(buttonLabel);
    button.appendChild(buttonSub);
    button.addEventListener('click', function () { unlock(); });
    var host = null;
    try {
      /* Berurutan prioritas (querySelector daftar koma memilih
         urutan dokumen: .topbar mendahului .tb-right di dalamnya). */
      if (typeof document.querySelector === 'function') {
        var hosts = ['.tb-right', '.controls-section',
          '.top-nav-actions', '.topbar .inner', '.topbar'];
        for (var hi = 0; hi < hosts.length && !host; hi++) {
          host = document.querySelector(hosts[hi]);
        }
      }
    } catch (e) { host = null; }
    if (host && typeof host.appendChild === 'function') {
      button.className = 'gobes-sound-inflow';
      if (host.firstChild && typeof host.insertBefore === 'function') {
        host.insertBefore(button, host.firstChild);
      } else {
        host.appendChild(button);
      }
    } else {
      document.body.appendChild(button);
    }
    renderButton();
  }
  function renderButton() {
    if (!button) return;
    if (unlocked) {
      button.style.display = 'none';
      return;
    }
    /* Khusus /noc dengan suara Cindy default aktif: status
       "klik sekali di mana saja" sudah tampil di tombol mic/HUD
       NOC, tombol ini duplikat dan membingungkan. Bunyi menunggu
       tetap diantre dan klik di mana saja (listener gestur di
       bawah) tetap membukanya. Halaman lain tidak berubah. */
    if (window.__gobesNocVoiceAuto) {
      button.style.display = 'none';
      return;
    }
    button.style.display = 'flex';
    var fresh = pending.filter(function (p) { return p.expiresAt > nowMs(); });
    /* Jumlah menunggu ikut di label utama agar tetap terlihat di
       kontrol NOC yang sempit (sub-teks disembunyikan di sana). */
    if (buttonLabel.textContent.indexOf('tidak didukung') < 0) {
      buttonLabel.textContent = fresh.length
        ? '🔊 Aktifkan Suara (' + fresh.length + ' menunggu)'
        : '🔊 Aktifkan Suara';
    }
    buttonSub.textContent = fresh.length
      ? fresh.length + ' bunyi menunggu — ketuk sekali agar terdengar'
      : 'Ketuk sekali agar bunyi terdengar';
  }
  function mountButton() {
    /* Tunggu DOM selesai diparse agar topbar/kontrol NOC sudah ada
       (skrip ini dimuat dari sidebar, sebelum topbar halaman). */
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', ensureButton);
    } else if (document.body) ensureButton();
    else document.addEventListener('DOMContentLoaded', ensureButton);
  }

  function tones(kind) {
    if (!audioCtx) return;
    var t = audioCtx.currentTime;
    var seq = kind === 'critical'
      ? [[880, 0, 'square', 0.14], [660, 0.18, 'square', 0.14],
         [880, 0.36, 'square', 0.14], [660, 0.54, 'square', 0.14]]
      : kind === 'payment'
        ? [[880, 0, 'sine', 0.22], [1318, 0.16, 'sine', 0.22]]
        : kind === 'failed'
          ? [[520, 0, 'sine', 0.18], [392, 0.18, 'sine', 0.18]]
          : [[880, 0, 'sine', 0.16], [1175, 0.16, 'sine', 0.16]];
    seq.forEach(function (s) {
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = s[2];
      osc.frequency.value = s[0];
      gain.gain.setValueAtTime(0.001, t + s[1]);
      gain.gain.linearRampToValueAtTime(s[3], t + s[1] + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t + s[1] + 0.42);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t + s[1]);
      osc.stop(t + s[1] + 0.46);
    });
  }

  function speakNow(text) {
    return new Promise(function (resolve) {
      try {
        var audio = new Audio('/admin/api/voice-assistant/tts?text=' +
          encodeURIComponent(text));
        audio.preload = 'auto';
        var done = false;
        var timer = setTimeout(function () { finish(true); }, 30000);
        var finish = function (ok) {
          if (!done) { done = true; clearTimeout(timer); resolve(ok); }
        };
        audio.onended = function () { finish(true); };
        audio.onerror = function () { speakWithBrowser(text).then(finish); };
        var p = audio.play();
        if (p && typeof p.catch === 'function') {
          p.catch(function () {
            /* Autoplay ditolak walau konteks jalan: tampilkan lagi
               tombolnya, jangan diam. Bunyi bel sudah terdengar. */
            speakWithBrowser(text).then(function (ok) {
              if (!ok) { unlocked = false; renderButton(); }
              finish(ok);
            });
          });
        }
      } catch (e) { resolve(false); }
    });
  }

  /* Cadangan patokan AliJaya (halaman Voice Assistant): bila TTS
   * server gagal/403/timeout, suara browser Bahasa Indonesia
   * membacakan teks yang sama. Tanpa ini kegagalan TTS server
   * membuat notifikasi hanya bunyi bel tanpa bicara. */
  function speakWithBrowser(text) {
    return new Promise(function (resolve) {
      try {
        var synth = window.speechSynthesis;
        if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
          resolve(false); return;
        }
        var utter = new window.SpeechSynthesisUtterance(text);
        utter.lang = 'id-ID';
        utter.rate = 0.96;
        utter.pitch = 1.04;
        var voices = synth.getVoices ? synth.getVoices() : [];
        /* Cindy perempuan Indonesia natural: utamakan Gadis/
           Damayanti/female, hindari suara laki-laki (Ardi/male). */
        var voice = voices.filter(function (v) {
          return /^id([-_]|$)/i.test(v.lang || '') ||
            /indonesia/i.test(v.name || '');
        }).sort(function (a, b) {
          var score = function (v) {
            var n = String(v.name || '').toLowerCase();
            var sc = v.localService ? 0 : 2;
            if (/gadis|damayanti|female|woman|perempuan/.test(n)) sc += 10;
            if (/natural|neural|online/.test(n)) sc += 4;
            if (/ardi|male|man|laki/.test(n)) sc -= 10;
            return sc;
          };
          return score(b) - score(a);
        })[0];
        if (voice) utter.voice = voice;
        var done = false;
        var timer = setTimeout(function () { finish(true); }, 30000);
        var finish = function (ok) {
          if (!done) { done = true; clearTimeout(timer); resolve(ok); }
        };
        utter.onend = function () { finish(true); };
        utter.onerror = function () { finish(false); };
        synth.speak(utter);
      } catch (e) { resolve(false); }
    });
  }

  function playItem(item) {
    tones(item.kind || 'normal');
    if (item.speech) {
      return new Promise(function (resolve) {
        setTimeout(function () {
          speakNow(item.speech).then(resolve);
        }, item.kind === 'critical' ? 850 : 600);
      });
    }
    return Promise.resolve(true);
  }

  function flushPending() {
    if (!unlocked || !pending.length) { renderButton(); return; }
    var now = nowMs();
    var fresh = pending.filter(function (p) { return p.expiresAt > now; });
    pending = [];
    /* Kritis didahulukan, sisanya urutan datang. Maks 3 bunyi agar
       tidak jadi rentetan; yang tidak dibunyikan tetap diklaim
       supaya jalur/tab lain tidak mengulanginya. */
    fresh.sort(function (a, b) {
      return (b.kind === 'critical') - (a.kind === 'critical');
    });
    var toPlay = [];
    fresh.forEach(function (item) {
      if (!claim(storage, 'sound', item.keys, now)) return;
      if (toPlay.length < MAX_FLUSH_SOUNDS) toPlay.push(item);
    });
    renderButton();
    var chain = Promise.resolve();
    toPlay.forEach(function (item) {
      chain = chain.then(function () { return playItem(item); })
        .then(function () {
          return new Promise(function (r) { setTimeout(r, 350); });
        });
    });
  }

  /* HANYA dari gestur pengguna (klik/sentuh/keyboard/tombol). */
  function unlock() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      if (buttonLabel) buttonLabel.textContent = '🔇 Suara tidak didukung browser ini';
      if (buttonSub) buttonSub.textContent = 'Notifikasi tetap tampil sebagai popup.';
      return Promise.resolve(false);
    }
    try {
      if (!audioCtx) {
        audioCtx = new AC();
        audioCtx.onstatechange = function () {
          if (audioCtx.state === 'running' && !unlocked) {
            unlocked = true;
            renderButton();
            flushPending();
          } else if (audioCtx.state !== 'running' && unlocked) {
            unlocked = false;
            renderButton();
          }
        };
      }
    } catch (e) {
      renderButton();
      return Promise.resolve(false);
    }
    var resumed = audioCtx.state === 'running'
      ? Promise.resolve()
      : audioCtx.resume().catch(function () {});
    return resumed.then(function () {
      if (audioCtx.state === 'running') {
        unlocked = true;
        /* Bel pembuka sangat pelan: membuktikan jalur audio hidup
           tanpa mengagetkan; bunyi menunggu menyusul. */
        try {
          var osc = audioCtx.createOscillator();
          var gain = audioCtx.createGain();
          gain.gain.value = 0.0001;
          osc.connect(gain); gain.connect(audioCtx.destination);
          osc.start(); osc.stop(audioCtx.currentTime + 0.05);
        } catch (e) {}
        renderButton();
        flushPending();
        unlockWaiters.splice(0).forEach(function (fn) { fn(true); });
        return true;
      }
      unlocked = false;
      renderButton();
      return false;
    });
  }

  /* Gestur pertama di mana pun di halaman membuka suara; sesudah
   * terbuka listener dilepas. Bila konteks tertidur lagi (tab lama),
   * gestur berikut membangunkannya. */
  function onGesture() {
    if (unlocked && audioCtx && audioCtx.state === 'running') return;
    unlock();
  }
  document.addEventListener('pointerdown', onGesture, true);
  document.addEventListener('keydown', onGesture, true);
  document.addEventListener('touchend', onGesture, true);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && audioCtx && audioCtx.state !== 'running') {
      unlocked = false;
      renderButton();
    }
  });

  /* Satu pintu bunyi: {kind, speech, keys, force}.
   * Mengembalikan 'played' | 'queued' | 'duplicate'. */
  function announce(item) {
    item = item || {};
    var keys = item.keys || [];
    var now = nowMs();
    if (!item.force && isClaimed(storage, 'sound', keys, now)) {
      return 'duplicate';
    }
    var entry = {
      kind: item.kind || 'normal',
      speech: item.speech || '',
      keys: keys,
      expiresAt: now + (item.ttlMs || PENDING_TTL_MS)
    };
    if (!unlocked || !audioCtx || audioCtx.state !== 'running') {
      var sig = keys.join('|');
      var exists = pending.some(function (p) {
        return p.keys.join('|') === sig && p.expiresAt > now;
      });
      if (!exists && sig) pending.push(entry);
      else if (!sig) pending.push(entry);
      mountButton();
      renderButton();
      return 'queued';
    }
    if (!item.force && !claim(storage, 'sound', keys, now)) {
      return 'duplicate';
    }
    playItem(entry);
    return 'played';
  }

  function claimPopup(keys) {
    return claim(storage, 'popup', keys || [], nowMs());
  }
  function popupClaimed(keys) {
    return isClaimed(storage, 'popup', keys || [], nowMs());
  }

  mountButton();

  window.GobesAudio = {
    unlock: unlock,
    isUnlocked: function () {
      return Boolean(unlocked && audioCtx && audioCtx.state === 'running');
    },
    announce: announce,
    claimPopup: claimPopup,
    popupClaimed: popupClaimed,
    isQuietHours: isQuietHours,
    jakartaHour: jakartaHour,
    keysForNotification: keysForNotification,
    keysForSoundboxEvent: keysForSoundboxEvent,
    speechForNotification: speechForNotification,
    pendingCount: function () { return pending.length; },
    _pure: pure
  };
})();
