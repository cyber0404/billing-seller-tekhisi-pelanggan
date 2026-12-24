'use strict';
/**
 * Penjaga anti-spam WhatsApp GobesNet (anti banned).
 *
 * Semua kiriman WA (Baileys/Fonnte/Meta) wajib lewat sini:
 * - Antrean serial: satu kiriman selesai dulu, jeda antar pesan
 *   (broadcast/isolir minimal 15 detik + acak, otomatis lain 4-6 detik,
 *   balasan/manual/bukti bayar 1,5 detik). Antrean dibatasi agar
 *   loop tidak menumpuk kiriman basi berjam-jam.
 * - Dedupe: pesan identik ke nomor sama dalam 10 menit ditahan
 *   (balasan bot 30 detik); dedupe hanya dicatat sesudah kiriman
 *   BERHASIL, kegagalan tidak meracuni retry berikutnya.
 * - Batas per nomor & global untuk kiriman otomatis.
 * - Jam tenang 21.00-06.00 WIB: broadcast/briefing/notifikasi
 *   otomatis ditahan (alert keamanan & bukti bayar tetap jalan).
 * - Pause darurat: app setting `wa_guard_paused` = 1 menghentikan
 *   semua kiriman otomatis/broadcast/briefing (balasan bot, kirim
 *   manual admin, dan bukti pembayaran tetap jalan).
 * - Pemutus arus: >30 kiriman otomatis dalam 10 menit = otomatis
 *   dijeda 30 menit (indikasi spam/loop), dicatat di log.
 * - Antrean basi dibuang: kiriman otomatis (bukan broadcast/balasan/
 *   manual/bukti bayar) yang menunggu >10 menit di antrean, atau yang
 *   diantrekan sebelum WA reconnect (invalidatePendingAutomatic),
 *   tidak dikirim belakangan sebagai spam lama.
 *
 * Kategori (options.category):
 *   reply | manual | payment  -> ringan, tidak kena jam tenang/pause
 *   alert                     -> kena dedupe/batas, lolos jam tenang
 *   ticket_done               -> laporan teknisi selesai: antrean
 *     PRIORITAS (melompati antrean lama), lolos jam tenang, kena
 *     pause darurat + jeda + dedupe per tiket+nomor, TIDAK ditahan
 *     batas alert 3/jam/nomor maupun batas global/pemutus arus
 *     (laporan selesai sah tidak boleh hilang karena batas; tetap
 *     dicatat ke hitungan per nomor agar kategori lain terjaga).
 *   broadcast | briefing | notification (bawaan) -> penuh dijaga
 *
 * Pengecualian Imam ditegakkan DI PINTU ini, bukan hanya pemanggil:
 * laporan VOUCHER TERJUAL SELLER ke admin tidak pernah WA (Telegram
 * + aplikasi saja); WA pembeli voucher (recipientRole customer)
 * tetap jalan kategori payment.
 */
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

let logger = console;
try { logger = require('../config/logger').logger || console; } catch (_) {}

function setting(key, fallback) {
  try {
    const { getSetting } = require('../config/settingsManager');
    const v = getSetting(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch (_) { return fallback; }
}
function appSetting(key, fallback) {
  try {
    const db = require('../config/database');
    const v = db.getAppSetting(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch (_) { return fallback; }
}
function truthy(v) { return v === true || v === 1 || v === '1' || v === 'true'; }

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}

const LIGHT = new Set(['reply', 'manual', 'payment']);
const TICKET_DONE = 'ticket_done';
const QUIET_BLOCKED = new Set(['broadcast', 'briefing', 'notification', 'isolir']);

const state = {
  queue: [],               // pekerjaan menunggu {priority, seq, job, resolve, reject}
  pumping: false,
  seq: 0,
  lastSentAt: 0,
  dedupe: new Map(),       // phone|hash -> ts
  perPhone: new Map(),     // phone -> [ts,...] otomatis
  globalAuto: [],          // [ts,...] otomatis (semua kategori)
  burstAuto: [],           // [ts,...] otomatis NON-broadcast (pemutus arus)
  replyPerPhone: new Map(),// phone -> [ts,...] balasan bot
  inFlight: new Set(),     // kunci dedupe yang sedang dikirim
  pending: 0,              // pekerjaan menunggu di antrean
  generation: 0,           // naik saat WA reconnect: antrean otomatis lama gugur
  pausedUntil: 0,          // pemutus arus
  stats: { sent: 0, held: 0 }
};

// Penanda "sudah di dalam pekerjaan penjaga": pemanggil berlapis
// (whatsappService -> sendWA -> gateway Fonnte/Meta) tidak boleh
// mengantre ulang ke rantai serial yang sama, karena pekerjaan luar
// menunggu pekerjaan dalam yang menunggu pekerjaan luar (deadlock
// antrean). Lapisan dalam jalan langsung di bawah payung lapisan luar
// yang sudah kena dedupe/batas/jeda/jam tenang/pause.
const insideGuard = new AsyncLocalStorage();
const MAX_QUEUE_AGE_MS = 10 * 60 * 1000;      // otomatis non-broadcast
const MAX_BROADCAST_QUEUE_AGE_MS = 60 * 60 * 1000;

/**
 * WA baru reconnect / scan QR berhasil: semua kiriman otomatis
 * non-broadcast yang sudah mengantre SEBELUM reconnect adalah kabar
 * lama (mis. AP pulih beruntun) dan digugurkan saat gilirannya tiba,
 * bukan dikirim sebagai spam basi. Broadcast tagihan, balasan bot,
 * kirim manual, dan bukti pembayaran tidak digugurkan.
 */
function invalidatePendingAutomatic(reason) {
  state.generation++;
  logger.warn(`[WA-Guard] Antrean otomatis lama digugurkan (${reason || 'WA reconnect'}), generasi ${state.generation}.`);
  return state.generation;
}

function prune(list, cutoff) {
  let i = 0;
  while (i < list.length && list[i] < cutoff) i++;
  if (i) list.splice(0, i);
  return list;
}

function jakartaHour(now = new Date()) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', {
      timeZone: setting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta',
      hour: '2-digit', hour12: false
    }).format(now)) % 24;
  } catch (_) { return now.getHours(); }
}

function isQuietHours(now = new Date()) {
  if (truthy(setting('wa_guard_quiet_disabled', false))) return false;
  const start = Number(setting('wa_guard_quiet_start', 21));
  const end = Number(setting('wa_guard_quiet_end', 6));
  const h = jakartaHour(now);
  if (start === end) return false;
  return start > end ? (h >= start || h < end) : (h >= start && h < end);
}

function isPaused() {
  if (truthy(appSetting('wa_guard_paused', 0))) return 'pause darurat aktif di Pengaturan WhatsApp';
  if (truthy(setting('wa_send_paused', false))) return 'wa_send_paused aktif';
  if (Date.now() < state.pausedUntil) {
    return `pemutus arus anti-spam sampai ${new Date(state.pausedUntil).toLocaleTimeString('id-ID')}`;
  }
  return null;
}

/** Alasan kiriman otomatis harus ditahan sekarang, atau null bila boleh. */
function holdReason(category) {
  const cat = String(category || 'notification');
  if (LIGHT.has(cat)) return null;
  const paused = isPaused();
  if (paused) return paused;
  if (QUIET_BLOCKED.has(cat) && isQuietHours()) return 'jam tenang 21.00-06.00 WIB';
  return null;
}

/** Error khusus kiriman ditahan penjaga: pemanggil JANGAN retry. */
function heldError(reason) {
  const e = new Error(`WA_GUARD_HELD: kiriman ditahan penjaga anti-spam (${reason}). Jangan retry sekarang.`);
  e.code = 'WA_GUARD_HELD';
  e.heldReason = reason;
  return e;
}
function isHeldError(e) {
  return !!(e && (e.code === 'WA_GUARD_HELD' || /WA_GUARD_HELD/.test(String(e.message || e))));
}

/** Jeda minimum antar kiriman per kategori (ms, sebelum acak). */
function gapMsFor(cat) {
  if (LIGHT.has(cat)) return 1500;
  if (cat === 'broadcast' || cat === 'isolir') {
    // Lantai 15 detik (Imam 22 Des) walau pengaturan
    // whatsapp_broadcast_delay diturunkan admin ke 1-2 detik;
    // pengaturan lebih besar tetap dihormati.
    let broadcastDelayMs = 15000;
    try {
      broadcastDelayMs = require('../config/settingsManager')
        .getBroadcastDelaySeconds() * 1000;
    } catch (_) {}
    const configured = Math.max(
      broadcastDelayMs,
      Number(setting('wa_guard_min_gap_ms', 4000)) || 4000);
    return Math.max(15000, configured);
  }
  return Math.max(4000, Number(setting('wa_guard_min_gap_ms', 4000)) || 4000);
}

/**
 * Laporan voucher terjual seller ke ADMIN: dilarang WA di pintu
 * (Imam: Telegram + aplikasi saja, WA pembeli tetap). Dikenali dari
 * eventType eksplisit maupun teks laporan adminnya, agar pemanggil
 * baru yang lupa whatsapp:false tidak membuat spam WA admin.
 * Pembeli/seller sebagai penerima bukan sasaran larangan ini.
 */
function isSellerVoucherSaleToAdmin({ text, eventType, recipientRole } = {}) {
  const role = String(recipientRole || '').toLowerCase();
  if (['customer', 'buyer', 'pembeli', 'seller', 'agent'].includes(role)) return false;
  const t = String(eventType || '').toLowerCase();
  if (t === 'seller_voucher_sale' || t === 'voucher_sale' ||
      t === 'agent_voucher_sale') return true;
  return /VOUCHER TERJUAL SELLER/i.test(String(text || ''));
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 24);
}

/**
 * Jalankan fn() (pengiriman asli) lewat penjaga.
 * Mengembalikan hasil fn(), atau false bila ditahan penjaga.
 */
function run({ to, text, category, allowDuplicate, onHeld, dedupeKey: dedupeKeyOpt, eventType, recipientRole } = {}, fn) {
  if (insideGuard.getStore()) return Promise.resolve().then(fn);
  const cat = String(category || 'notification');
  // Pintu pengecualian voucher seller: tahan SEBELUM antre, apa pun
  // kategori/pemanggilnya. WA pembeli tidak kena (role customer).
  if (isSellerVoucherSaleToAdmin({ text, eventType, recipientRole })) {
    state.stats.held++;
    const reason = 'voucher terjual seller ke admin hanya Telegram + aplikasi, bukan WA (pengecualian Imam di pintu waGuard)';
    logger.warn(`[WA-Guard] Ditahan (${cat} -> ${normalizePhone(to)}): ${reason}`);
    if (typeof onHeld === 'function') { try { onHeld(reason); } catch (_) {} }
    return Promise.resolve(false);
  }
  const enqueuedAt = Date.now();
  const enqueuedGeneration = state.generation;
  const phone = normalizePhone(to);
  // Batas antrean: loop yang mengantre ribuan kiriman ditolak di
  // depan, bukan dikirim beruntun berjam-jam kemudian (spam basi).
  const maxPending = LIGHT.has(cat) ? 600 : 300;
  if (state.pending >= maxPending) {
    state.stats.held++;
    const reason = `antrean WA penuh (${state.pending} menunggu)`;
    logger.error(`[WA-Guard] Ditolak (${cat} -> ${phone}): ${reason}. Indikasi loop/spam.`);
    if (typeof onHeld === 'function') { try { onHeld(reason); } catch (_) {} }
    return Promise.resolve(false);
  }
  state.pending++;
  const held = (reason) => {
    state.stats.held++;
    logger.warn(`[WA-Guard] Ditahan (${cat} -> ${phone}): ${reason}`);
    if (typeof onHeld === 'function') { try { onHeld(reason); } catch (_) {} }
    return false;
  };
  const job = async () => {
    const now = Date.now();
    // Antrean lama/stale: kabar otomatis yang baru dapat giliran
    // sesudah WA reconnect, atau menunggu terlalu lama, dibuang.
    if (!LIGHT.has(cat) && cat !== 'broadcast' && cat !== TICKET_DONE &&
        enqueuedGeneration !== state.generation) {
      return held('antrean lama sebelum WA reconnect dibuang (anti-spam basi)');
    }
    const maxAge = (cat === 'broadcast' || cat === 'isolir') ? MAX_BROADCAST_QUEUE_AGE_MS
      : (LIGHT.has(cat) || cat === TICKET_DONE) ? 0 : MAX_QUEUE_AGE_MS;
    if (maxAge && now - enqueuedAt > maxAge) {
      return held(`antrean basi >${Math.round(maxAge / 60000)} menit dibuang (anti-spam)`);
    }
    const hold = holdReason(cat);
    if (hold) return held(hold);
    // Dedupe: otomatis 10 menit, balasan bot 30 detik (peringatan
    // rate-limit/penolakan berulang tidak membalas tiap pesan).
    // Manual admin & bukti pembayaran tidak didedupe.
    const dedupeWindowMs = cat === 'reply' ? 30 * 1000
      : (LIGHT.has(cat) ? 0 : 10 * 60 * 1000);
    let dedupeKey = null;
    if (dedupeWindowMs && !allowDuplicate) {
      dedupeKey = dedupeKeyOpt ? `${phone}|${String(dedupeKeyOpt)}` : `${phone}|${hashText(text)}`;
      const last = state.dedupe.get(dedupeKey) || 0;
      if (now - last < dedupeWindowMs || state.inFlight.has(dedupeKey)) {
        return held(`pesan identik sudah terkirim/sedang dikirim (dedupe ${Math.round(dedupeWindowMs / 1000)} detik)`);
      }
      state.inFlight.add(dedupeKey);
    }
    try {
      if (cat === 'reply') {
        // Satu perintah bot boleh membalas beberapa potong, tetapi
        // dibatasi 20 balasan/menit/nomor agar tidak amplifikasi spam.
        const mine = prune(state.replyPerPhone.get(phone) || [], now - 60 * 1000);
        state.replyPerPhone.set(phone, mine);
        if (mine.length >= 20) return held('batas 20 balasan bot/menit ke nomor ini tercapai');
      }
      if (!LIGHT.has(cat)) {
        const hourAgo = now - 3600 * 1000;
        const mine = prune(state.perPhone.get(phone) || [], hourAgo);
        state.perPhone.set(phone, mine);
        const perPhoneCap = cat === 'alert' ? 3 : 6;
        // Laporan selesai sah tidak ditahan batas per nomor (dedupe
        // per tiket+nomor + jeda tetap menjaga anti-banned).
        if (cat !== TICKET_DONE && mine.length >= perPhoneCap) {
          return held(`batas ${perPhoneCap} kiriman otomatis/jam ke nomor ini tercapai`);
        }
        // Ledakan notifikasi ke satu nomor (mis. puluhan AP pulih
        // bersamaan) berhenti di 3 kiriman/10 menit; briefing
        // terjadwal tidak ikut tertahan ledakan notifikasi,
        // walau tiap pesan berbeda sehingga lolos dedupe.
        if (cat === 'notification' &&
            mine.filter(t => t >= now - 10 * 60 * 1000).length >= 3) {
          return held('batas 3 kiriman otomatis/10 menit ke nomor ini tercapai (anti ledakan)');
        }
        prune(state.globalAuto, hourAgo);
        // Broadcast tgl 28 & isolir massal terjadwal sah dan sudah
        // berjeda >=15 detik + progres anti-dobel; batas global
        // 150/jam dulu menghentikan BC sebelum semua PPPoE menerima.
        if (cat !== 'broadcast' && cat !== 'isolir' && cat !== TICKET_DONE &&
            state.globalAuto.length >= 150) {
          return held('batas global 150 kiriman otomatis/jam tercapai');
        }
        // Pemutus arus hanya menghitung kiriman otomatis NON-broadcast:
        // broadcast sah (150 pelanggan, jeda >=5 detik) memang >30/10
        // menit dan tidak boleh mematikan notifikasi lain, sebaliknya
        // ledakan notifikasi/alert/briefing = indikasi loop/spam.
        if (cat !== 'broadcast' && cat !== 'isolir' && cat !== TICKET_DONE) {
          prune(state.burstAuto, now - 10 * 60 * 1000);
          if (state.burstAuto.length >= 30) {
            state.pausedUntil = now + 30 * 60 * 1000;
            logger.error('[WA-Guard] PEMUTUS ARUS: >30 kiriman otomatis non-broadcast/10 menit. Kiriman otomatis dijeda 30 menit agar nomor tidak banned.');
            return held('pemutus arus anti-spam aktif 30 menit');
          }
        }
      }
      // Jeda antar pesan (serial, satu antrean untuk semua gateway).
      const gapMs = gapMsFor(cat) + (LIGHT.has(cat) ? 0 : Math.floor(Math.random() * 2000));
      const wait = state.lastSentAt + gapMs - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      const result = await fn();
      state.lastSentAt = Date.now();
      if (result) {
        state.stats.sent++;
        // Dedupe dicatat HANYA sesudah berhasil: kiriman gagal
        // (offline/error gateway) boleh dicoba lagi, tidak ditahan
        // dedupe lalu dibakar retry oleh pemanggil.
        if (dedupeKey) {
          state.dedupe.set(dedupeKey, Date.now());
          if (state.dedupe.size > 2000) {
            const cutoff = Date.now() - 10 * 60 * 1000;
            for (const [k, v] of state.dedupe) if (v < cutoff) state.dedupe.delete(k);
          }
        }
        const t = Date.now();
        if (cat === 'reply') {
          (state.replyPerPhone.get(phone) || state.replyPerPhone.set(phone, []).get(phone)).push(t);
        }
        if (!LIGHT.has(cat)) {
          (state.perPhone.get(phone) || state.perPhone.set(phone, []).get(phone)).push(t);
          state.globalAuto.push(t);
          if (cat !== 'broadcast' && cat !== 'isolir' && cat !== TICKET_DONE) state.burstAuto.push(t);
        }
      }
      return result;
    } finally {
      if (dedupeKey) state.inFlight.delete(dedupeKey);
    }
  };
  const guardedJob = () => insideGuard.run(true, job);
  // Antrean prioritas: laporan selesai melompati antrean lama
  // (broadcast/notifikasi yang menunggu), sisanya FIFO seperti
  // sebelumnya. Jeda antar kiriman tetap di dalam job (anti-banned
  // tidak dilonggarkan oleh prioritas).
  return new Promise((resolve, reject) => {
    state.queue.push({
      priority: cat === TICKET_DONE ? 0 : 1,
      seq: state.seq++, job: guardedJob, resolve, reject
    });
    pumpQueue();
  });
}

function pumpQueue() {
  if (state.pumping) return;
  state.pumping = true;
  (async () => {
    try {
      while (state.queue.length) {
        let best = 0;
        for (let i = 1; i < state.queue.length; i++) {
          const a = state.queue[i], b = state.queue[best];
          if (a.priority < b.priority ||
              (a.priority === b.priority && a.seq < b.seq)) best = i;
        }
        const item = state.queue.splice(best, 1)[0];
        try { item.resolve(await item.job()); }
        catch (e) { item.reject(e); }
        finally { state.pending--; }
      }
    } finally { state.pumping = false; }
  })();
}

function status() {
  return {
    paused: isPaused(),
    quietHours: isQuietHours(),
    sent: state.stats.sent,
    held: state.stats.held,
    autoLastHour: prune(state.globalAuto, Date.now() - 3600 * 1000).length,
    pending: state.pending
  };
}

module.exports = { run, holdReason, isPaused, isQuietHours, normalizePhone, status, heldError, isHeldError, gapMsFor, invalidatePendingAutomatic, isSellerVoucherSaleToAdmin, MAX_QUEUE_AGE_MS, _state: state };
