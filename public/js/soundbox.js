/**
 * Soundbox Kasir Otomatis - Real-time Voice Speaker untuk Admin Portal
 * Mengumumkan setiap transaksi QRIS, Voucher, Tagihan, dan Donasi secara otomatis
 *
 * Suara lewat inti bersama gobes-audio.js (patokan AliJaya tetap:
 * bel kasir + suara ucapan nama/nominal, sirine keamanan, toggle,
 * tombol tes, live feed Voice Assistant). Perbaikan GobesNet:
 * AudioContext hanya dari gestur pengguna + tombol Aktifkan Suara
 * bila autoplay diblokir (dulu konteks dibuat saat polling lalu
 * ditolak browser diam-diam), klaim tepat-sekali antar tab/refresh
 * dan antar jalur notifikasi web, jam tenang 21.00-06.00 WIB
 * (keamanan/kritis tembus; pembayaran malam ditahan jalur
 * notifikasi web dan dilepas pagi senyap + ringkasan).
 */
(function() {
  'use strict';

  // State
  let isEnabled = localStorage.getItem('admin_soundbox_enabled') !== 'false'; // Default TRUE
  const CURSOR_KEY = 'gobes_soundbox_cursor_v1';
  /* Refresh: lanjut dari cursor tersimpan agar pembayaran segar
     yang terlewat tetap bunyi tepat sekali (klaim bersama menolak
     yang sudah bunyi). Pertama kali: baseline, data lama diam. */
  let lastSeenId = storedCursor() || 0;
  let isInitialized = storedCursor() !== null;
  let audioQueue = [];
  let isPlayingAudio = false;
  function audio() { return window.GobesAudio || null; }
  function saveCursor() {
    try { localStorage.setItem(CURSOR_KEY, String(lastSeenId)); } catch (e) {}
  }
  function storedCursor() {
    try {
      const v = Number(localStorage.getItem(CURSOR_KEY));
      return Number.isSafeInteger(v) && v >= 0 ? v : null;
    } catch (e) { return null; }
  }

  /**
   * Bunyi satu pintu gobes-audio: bel kasir/sirine + ucapan.
   * Mengembalikan 'played'|'queued'|'duplicate'|'unavailable'.
   * 'queued' = autoplay belum dibuka pengguna; bunyi ditahan
   * maks 10 menit dan tombol Aktifkan Suara tampil jelas.
   */
  function announceSoundbox(item, force) {
    const ga = audio();
    if (!ga) return 'unavailable';
    return ga.announce({
      kind: item.type === 'security_alert' ? 'critical'
        : item.type === 'network_recovery' || item.type === 'morning_briefing'
          ? 'normal' : 'payment',
      speech: item.speech_text || '',
      keys: ga.keysForSoundboxEvent(item),
      force: Boolean(force)
    });
  }

  /**
   * Proses antrean suara satu per satu
   */
  async function processAudioQueue() {
    if (isPlayingAudio || audioQueue.length === 0) return;
    if (!isEnabled) {
      audioQueue = [];
      return;
    }
    isPlayingAudio = true;
    const item = audioQueue.shift();
    try {
      // 1. Toast UI (klaim popup bersama: tab/jalur lain yang
      //    sudah menampilkan kejadian ini tidak didobel)
      showSoundboxToast(item);
      // 2. Live feed halaman Voice Assistant bila sedang dibuka
      window.dispatchEvent(new CustomEvent('soundbox:event', { detail: item }));
      // 3. Bel/sirine + ucapan lewat inti audio bersama.
      //    Tes eksplisit pengguna selalu bunyi (gestur + force).
      announceSoundbox(item, item.type === 'test');
    } catch (e) {
      console.warn('[Soundbox] Queue process error:', e);
    } finally {
      isPlayingAudio = false;
      setTimeout(processAudioQueue, 400);
    }
  }

  /**
   * Tampilkan Toast Notifikasi Pembayaran / Keamanan Mengambang di Pojok Layar
   */
  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function showSoundboxToast(ev) {
    const ga = audio();
    if (ga && ev.type !== 'test' &&
        !ga.claimPopup(ga.keysForSoundboxEvent(ev))) return;
    /* HP: toast ringkas di atas nav bawah, tidak menutup layar.
       Desktop tidak diubah. */
    if (!document.getElementById('gobesSoundboxMobileStyle')) {
      const st = document.createElement('style');
      st.id = 'gobesSoundboxMobileStyle';
      st.textContent = '@media (max-width:767px){' +
        '#soundboxToastContainer{left:10px!important;right:10px!important;' +
        'bottom:calc(76px + env(safe-area-inset-bottom))!important;' +
        'max-width:none!important;gap:6px!important}' +
        '.soundbox-toast-card{padding:9px 12px!important;gap:9px!important;' +
        'border-radius:11px!important}}';
      document.head.appendChild(st);
    }
    let container = document.getElementById('soundboxToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'soundboxToastContainer';
      container.style.cssText = `
        position: fixed;
        bottom: 24px;
        right: 24px;
        z-index: 99999;
        display: flex;
        flex-direction: column;
        gap: 12px;
        max-width: 360px;
        pointer-events: none;
      `;
      document.body.appendChild(container);
    }

    const isSecurity = ev.type === 'security_alert';
    const borderColor = isSecurity ? 'rgba(239, 68, 68, 0.7)' : 'rgba(16, 185, 129, 0.5)';
    const shadowColor = isSecurity ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.3)';
    const iconBg = isSecurity ? 'rgba(239, 68, 68, 0.2)' : 'rgba(16, 185, 129, 0.2)';
    const iconBorder = isSecurity ? 'rgba(239, 68, 68, 0.4)' : 'rgba(16, 185, 129, 0.4)';
    const accentColor = isSecurity ? '#ef4444' : '#10b981';

    const iconType = isSecurity ? 'bi-shield-fill-exclamation' :
                     ev.type === 'voucher' ? 'bi-ticket-perforated-fill' : 
                     ev.type === 'invoice' ? 'bi-receipt' :
                     ev.type === 'donation' ? 'bi-heart-fill' : 'bi-cash-coin';

    const formattedAmt = Number(ev.amount || 0).toLocaleString('id-ID');

    const toast = document.createElement('div');
    toast.className = 'soundbox-toast-card';
    toast.style.cssText = `
      pointer-events: auto;
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.96), rgba(30, 41, 59, 0.96));
      border: 1px solid ${borderColor};
      border-radius: 16px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.5), 0 0 20px ${shadowColor};
      padding: 14px 16px;
      color: #f8fafc;
      font-family: inherit;
      display: flex;
      align-items: center;
      gap: 12px;
      backdrop-filter: blur(12px);
      transform: translateX(120%);
      transition: transform 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.35s ease;
      opacity: 0;
    `;

    toast.innerHTML = `
      <div style="width: 44px; height: 44px; border-radius: 12px; background: ${iconBg}; border: 1px solid ${iconBorder}; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
        <i class="bi ${iconType}" style="font-size: 22px; color: ${accentColor};"></i>
      </div>
      <div style="flex: 1; min-width: 0;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px;">
          <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: ${accentColor};">${escapeHtml(ev.title || (isSecurity ? 'PERINGATAN KEAMANAN' : 'DANA MASUK'))}</span>
          <span style="font-size: 10px; color: #94a3b8;">Baru saja</span>
        </div>
        ${isSecurity ? `
          <div style="font-size: 13px; font-weight: 700; color: #fca5a5; margin-top: 2px;">
            ${escapeHtml(ev.customer_name || 'Serangan Login Terdeteksi')}
          </div>
          <div style="font-size: 11px; color: #cbd5e1; white-space: normal; line-height: 1.3; margin-top: 2px;">
            Akses IP penyerang diblokir sementara otomatis.
          </div>
        ` : `
          <div style="font-size: 15px; font-weight: 800; color: #ffffff; margin-top: 2px;">
            Rp ${formattedAmt}
          </div>
          <div style="font-size: 12px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px;">
            ${escapeHtml(ev.customer_name ? (ev.type === 'voucher' ? 'Paket: ' : 'Nama: ') + ev.customer_name : (ev.speech_text || ''))}
          </div>
        `}
      </div>
      <button aria-label="Tutup pemberitahuan" style="background: none; border: none; color: #64748b; font-size: 18px; cursor: pointer; padding: 4px;" onclick="this.parentElement.remove()">
        <i class="bi bi-x"></i>
      </button>
    `;

    // Maksimal 3 toast desktop / 2 toast HP; yang tertua dibuang.
    const maxToast = window.matchMedia &&
      window.matchMedia('(max-width:767px)').matches ? 2 : 3;
    while (container.children.length >= maxToast) {
      container.firstElementChild.remove();
    }
    container.appendChild(toast);

    // Animasi slide in
    setTimeout(() => {
      toast.style.transform = 'translateX(0)';
      toast.style.opacity = '1';
    }, 20);

    // Auto remove setelah 7 detik
    setTimeout(() => {
      toast.style.transform = 'translateX(120%)';
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 400);
    }, 7000);
  }

  /**
   * Polling event soundbox dari server
   */
  async function pollSoundboxEvents() {
    try {
      const res = await fetch(`/admin/api/soundbox/poll?afterId=${lastSeenId}`);
      if (!res.ok) return;

      const data = await res.json();
      if (data.success && Array.isArray(data.events)) {
        // latestId eksplisit server: baseline persis walau event
        // terfilter kasir/kosong, dan cursor > latest (DB
        // direset) baseline ulang diam, bukan macet selamanya.
        const latestId = Number.isSafeInteger(data.latestId) && data.latestId >= 0
          ? data.latestId : null;
        if (latestId !== null && lastSeenId > latestId) {
          lastSeenId = latestId;
          isInitialized = true;
          saveCursor();
          return;
        }
        if (!isInitialized) {
          // Pertama kali: catat ID terbaru agar tidak membunyikan data lama
          if (latestId !== null) {
            lastSeenId = latestId;
          } else if (data.events.length > 0) {
            lastSeenId = Math.max(...data.events.map(e => e.id));
          }
          isInitialized = true;
          saveCursor();
          return;
        }

        const ga = audio();
        const quiet = ga ? ga.isQuietHours(Date.now()) : false;
        for (const ev of data.events) {
          if (ev.id > lastSeenId) {
            lastSeenId = ev.id;
            if (!isEnabled) continue;
            /* Jam tenang 21.00-06.00: pembayaran/briefing/pulih
               tidak bunyi+popup malam; jalur notifikasi web
               menahannya dan melepas pagi senyap+ringkasan.
               Keamanan/kritis dan tes eksplisit tembus. */
            if (quiet && ev.type !== 'security_alert' &&
                ev.type !== 'test') continue;
            /* Terlewat lama saat halaman tertutup: jangan
               rentetan bunyi; badge+riwayat notifikasi web saja. */
            const createdMs = ev.created_at
              ? Date.parse(String(ev.created_at).replace(' ', 'T') +
                  (/[+Z]/.test(String(ev.created_at).slice(10)) ? '' : '+07:00'))
              : NaN;
            if (Number.isFinite(createdMs) &&
                Date.now() - createdMs > 30 * 60 * 1000 &&
                ev.type !== 'test') continue;
            audioQueue.push(ev);
            processAudioQueue();
          }
        }
        saveCursor();
      }
    } catch (e) {
      // Silent error polling
    } finally {
      // Loop polling setiap 3.5 detik
      setTimeout(pollSoundboxEvents, 3500);
    }
  }

  /**
   * Update tampilan icon tombol di sidebar & UI
   */
  function updateSoundboxUI() {
    const btn = document.getElementById('btnSidebarSoundbox');
    const icon = document.getElementById('sidebarSoundboxIcon');
    if (btn && icon) {
      if (isEnabled) {
        icon.className = 'bi bi-volume-up-fill';
        icon.style.color = '#10b981';
        btn.setAttribute('title', 'Soundbox Kasir: Aktif (Membunyikan transaksi otomatis)');
        btn.classList.add('active');
      } else {
        icon.className = 'bi bi-volume-mute-fill';
        icon.style.color = '#94a3b8';
        btn.setAttribute('title', 'Soundbox Kasir: Nonaktif (Klik untuk hidupkan)');
        btn.classList.remove('active');
      }
    }

    // Update elemen Soundbox toggle pada halaman Voice Assistant jika ada
    const switchEl = document.getElementById('soundboxPageSwitch');
    if (switchEl) {
      switchEl.checked = isEnabled;
    }
    const statusPill = document.getElementById('soundboxStatusPill');
    if (statusPill) {
      statusPill.innerHTML = isEnabled 
        ? '<span style="width:8px;height:8px;border-radius:50%;background:#10b981;box-shadow:0 0 8px #10b981;display:inline-block;margin-right:6px;"></span> Aktif Siaga' 
        : '<span style="width:8px;height:8px;border-radius:50%;background:#64748b;display:inline-block;margin-right:6px;"></span> Nonaktif';
    }
  }

  /**
   * Toggle ON / OFF Soundbox Kasir
   */
  window.toggleAdminSoundbox = function() {
    isEnabled = !isEnabled;
    localStorage.setItem('admin_soundbox_enabled', isEnabled ? 'true' : 'false');
    updateSoundboxUI();

    if (isEnabled && audio()) {
      /* Klik toggle = gestur pengguna: buka konteks audio di sini,
         lalu bel + ucapan pembuka sebagai bukti suara hidup. */
      audio().unlock().then(() => {
        audio().announce({
          kind: 'payment',
          speech: 'Speaker kasir soundbox aktif.',
          keys: [],
          force: true
        });
      });
    }
  };

  /**
   * Uji Suara Kasir (Tombol Test)
   */
  window.testSoundboxVoice = async function() {
    try {
      if (audio()) await audio().unlock();
      const res = await fetch('/admin/api/soundbox/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 50000 })
      });
      const data = await res.json();
      if (!res.ok || data.success !== true) {
        alert('Gagal tes soundbox: ' + gobesErrorText(data && data.message, 'terjadi kesalahan — coba lagi.'));
      }
    } catch (e) {
      alert('Gagal tes soundbox: ' + gobesErrorText(e, 'terjadi kesalahan — coba lagi.'));
    }
  };

  // Jalankan saat DOM siap
  document.addEventListener('DOMContentLoaded', () => {
    updateSoundboxUI();
    /* Pembuka audio dari gestur + tombol Aktifkan Suara ditangani
       gobes-audio.js; polling di sini tidak pernah membuat
       AudioContext (autoplay pasti diblokir browser). */
    pollSoundboxEvents();
  });

})();
