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
 *     (pembayaran wajib WA menurut Imam; jeda serial + dedupe
 *     uncertain tetap berlaku)
 *   otp                       -> lolos jam tenang (pelanggan sedang
 *     login), tetapi kena pause darurat/pemutus arus, dedupe teks
 *     identik 10 menit, jeda, dan batas per nomor/global
 *   alert                     -> kena dedupe/batas, lolos jam tenang
 *   ticket_done               -> laporan teknisi selesai: antrean
 *     PRIORITAS (melompati antrean lama), lolos jam tenang, kena
 *     pause darurat + jeda + dedupe per tiket+nomor, TIDAK ditahan
 *     batas alert 3/jam/nomor maupun batas global/pemutus arus
 *     (laporan selesai sah tidak boleh hilang karena batas; tetap
 *     dicatat ke hitungan per nomor agar kategori lain terjaga).
 *   broadcast | briefing | notification (bawaan) -> penuh dijaga
 *   briefing TERJADWAL sah (Audit33 #4: dedupeKey briefing:
 *     peran+pengguna+tanggal+slot dari morningBriefingService)
 *     dikecualikan pemutus arus burst + batas global + gugur
 *     reconnect seperti broadcast, agar >30 penerima tidak
 *     kehilangan briefing di belakang. Tetap kena jeda antar
 *     pesan, dedupe peran+slot, batas per nomor, jam tenang,
 *     dan pause manual. Kategori briefing tanpa dedupeKey
 *     terjadwal tetap penuh dijaga (tidak jadi celah spam).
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
// Audit44 #1: token boolean sama definisi settings
// (moneyStatus.parseMoneyBoolean): ' TRUE '/'yes'/'ya'/'on'/
// 'aktif' = true; 'false'/'0'/'off'/'tidak' = false. Dulu
// pause 'ya' dan telegram_enabled 'aktif' diam-diam mati.
function truthy(v) {
  if (v === true || v === 1) return true;
  if (typeof v !== 'string') return false;
  // Audit46 #1: enabled/hidup/nyala sama aktif; disabled/
  // mati tidak pernah truthy (pause/jam tenang boolean).
  return ['1', 'true', 'on', 'yes', 'ya', 'aktif', 'enabled',
    'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
    .includes(v.trim().toLowerCase());
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}

const LIGHT = new Set(['reply', 'manual', 'payment']);
const TICKET_DONE = 'ticket_done';
const QUIET_BLOCKED = new Set(['broadcast', 'briefing', 'notification', 'isolir']);
// Audit42 #3: kategori dinormalkan (trim/kapital/spasi/strip)
// dan kategori ASING gagal tertutup menjadi notification:
// kena jam tenang + pause + batas, tidak pernah lolos sebagai
// kategori ringan/prioritas hanya karena ejaan berbeda.
const KNOWN_CATEGORIES = new Set([
  'reply', 'manual', 'payment', 'otp', 'alert', 'ticket_done',
  'broadcast', 'briefing', 'notification', 'isolir'
]);
function normalizeCategory(category) {
  const cat = String(category || '').trim().toLowerCase()
    .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  // Audit45 integrasi: alias OTP login sama kategori otp
  // (lolos jam tenang), bukan notification yang tertahan.
  if (['login_otp', 'otp_login', 'kode_otp', 'otp_whatsapp',
       'kode_login', 'login_code'].includes(cat)) return 'otp';
  // Audit46 #1: kategori bertitik/Indonesia wajar sama
  // kategori bakunya; briefing.pagi/laporan briefing tetap
  // kena jam tenang sebagai briefing (bukan notification
  // generik yang kehilangan pengecualian briefing terjadwal),
  // tiket selesai tetap prioritas lolos jam tenang.
  const ALIASES46 = {
    briefing_pagi: 'briefing', briefing_sore: 'briefing',
    briefing_petang: 'briefing', laporan_briefing: 'briefing',
    morning_briefing: 'briefing', evening_briefing: 'briefing',
    broadcast_tagihan: 'broadcast', bc_tagihan: 'broadcast',
    siaran_tagihan: 'broadcast',
    isolir_pelanggan: 'isolir', pelanggan_isolir: 'isolir',
    tiket_selesai: 'ticket_done', laporan_selesai: 'ticket_done',
    ticket_completed: 'ticket_done', tiket_completed: 'ticket_done',
    pembayaran: 'payment', pembayaran_masuk: 'payment',
    bukti_bayar: 'payment', bukti_pembayaran: 'payment',
    balasan: 'reply', balasan_bot: 'reply', reply_bot: 'reply',
    manual_admin: 'manual', kirim_manual: 'manual',
    peringatan: 'alert', peringatan_keamanan: 'alert',
    security_alert: 'alert', darurat: 'alert',
    notifikasi: 'notification', pemberitahuan: 'notification'
  };
  if (ALIASES46[cat]) return ALIASES46[cat];
  return KNOWN_CATEGORIES.has(cat) ? cat : 'notification';
}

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
  uncertainDedupe: new Map(), // kiriman hasil tidak pasti: retry identik ditahan 10 menit
  activeSendSettle: null,  // lease slot serial kiriman aktif (audit 18 #3, 19 #1)
  gatewayBusy: false,      // gateway masih sibuk walau pemanggil sudah timeout
  gatewayBroken: false,    // watchdog: kiriman tidak settle melewati batas (audit 19 #1)
  stats: { sent: 0, held: 0, uncertain: 0, watchdog: 0 }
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

// Jam tenang dikunci Asia/Jakarta (audit putaran 23): setting
// timezone yang berubah/restore tidak boleh menggeser jam tenang
// 21.00-06.00 WIB menjadi jam lain.
function jakartaHour(now = new Date()) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit', hour12: false
    }).format(now)) % 24;
  } catch (_) { return now.getHours(); }
}

// Audit45 #1: setting jam tenang bentuk jam manusia
// ('21:00'/'21.30'/'9 malam'/'6 pagi'/'21') terbaca;
// nilai rusak/boolean/array TIDAK mematikan jam tenang
// diam-diam (dulu Number('21:00')=NaN -> tidak pernah
// tenang), melainkan kembali ke bawaan 21.00-06.00.
function parseQuietMinutes(v, fallbackHour) {
  const fb = fallbackHour * 60;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return fb;
    if (Number.isInteger(v) && v >= 0 && v <= 24) return (v % 24) * 60;
    if (v > 0 && v < 24) return Math.round(v * 60); // 21.5 = 21.30
    return fb;
  }
  if (typeof v !== 'string') return fb;
  const s = v.trim().toLowerCase();
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(wib|pagi|siang|sore|malam|am|pm)?$/);
  if (!m) return fb;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (minute > 59 || hour > 24) return fb;
  const suffix = m[3] || '';
  if ((suffix === 'malam' || suffix === 'sore' || suffix === 'pm') &&
      hour >= 1 && hour <= 11) hour += 12;
  if ((suffix === 'pagi' || suffix === 'am') && hour === 12) hour = 0;
  if (suffix === 'siang' && hour >= 1 && hour <= 11) hour += 12;
  if (hour === 24 && minute > 0) return fb;
  return (hour % 24) * 60 + minute;
}
function jakartaMinutes(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta', hour: '2-digit',
      minute: '2-digit', hour12: false
    }).formatToParts(now);
    const get = (k) => Number(parts.find(p => p.type === k)?.value || 0);
    return (get('hour') % 24) * 60 + get('minute');
  } catch (_) { return now.getHours() * 60 + now.getMinutes(); }
}
function isQuietHours(now = new Date()) {
  if (truthy(setting('wa_guard_quiet_disabled', false))) return false;
  const start = parseQuietMinutes(setting('wa_guard_quiet_start', 21), 21);
  const end = parseQuietMinutes(setting('wa_guard_quiet_end', 6), 6);
  const cur = jakartaMinutes(now);
  if (start === end) return false;
  return start > end ? (cur >= start || cur < end)
    : (cur >= start && cur < end);
}

// Pause MANUAL (darurat/wa_send_paused) dibedakan dari PEMUTUS ARUS
// otomatis (audit 20): payment lolos keduanya, ticket_done kena
// pause manual tetapi TIDAK kena pemutus arus/batas (laporan
// selesai sah tidak hilang karena ledakan notifikasi lain).
function manualPauseReason() {
  if (truthy(appSetting('wa_guard_paused', 0))) return 'pause darurat aktif di Pengaturan WhatsApp';
  if (truthy(setting('wa_send_paused', false))) return 'wa_send_paused aktif';
  return null;
}
function circuitPauseReason() {
  if (Date.now() < state.pausedUntil) {
    return `pemutus arus anti-spam sampai ${new Date(state.pausedUntil).toLocaleTimeString('id-ID')}`;
  }
  return null;
}
function isPaused() {
  return manualPauseReason() || circuitPauseReason();
}

/** Briefing terjadwal sah: kategori briefing + dedupeKey
 *  peran+pengguna+tanggal+slot dari morningBriefingService. */
function isScheduledBriefing(category, dedupeKey) {
  // Audit46 #1: slot morning/evening/jam + kanal wa sama
  // briefing terjadwal sah (kapital/spasi dirapikan).
  return normalizeCategory(category) === 'briefing' &&
    /^briefing:[^:]+:.+:(pagi|sore|petang|morning|evening|afternoon|07[.:]30|17[.:]00):(whatsapp|wa)$/i
      .test(String(dedupeKey || '').trim());
}

/** Alasan kiriman otomatis harus ditahan sekarang, atau null bila boleh. */
function holdReason(category, dedupeKey) {
  const cat = normalizeCategory(category);
  if (LIGHT.has(cat)) return null; // payment/reply/manual lolos pause+circuit+jam tenang
  // otp/alert/ticket_done tidak masuk QUIET_BLOCKED: lolos jam
  // tenang, tetapi pause manual + pemutus arus tetap menahan
  // (ticket_done dikecualikan dari pemutus arus di bawah).
  const manual = manualPauseReason();
  if (manual) return manual; // ticket_done ikut kena pause manual
  if (cat !== TICKET_DONE && !isScheduledBriefing(cat, dedupeKey)) {
    const circuit = circuitPauseReason();
    if (circuit) return circuit; // ticket_done/briefing terjadwal tidak kena pemutus arus
  }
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

/**
 * Audit 17 #7: hasil kirim TIDAK PASTI (timeout gateway/Baileys/
 * Fonnte/Meta, socket putus di tengah). Pesan mungkin sudah
 * terkirim; pemanggil JANGAN retry membabi buta (dobel), periksa
 * dulu / tandai uncertain. Dedupe+hitungan dicatat seperti
 * terkirim agar retry identik dekat tidak dobel.
 */
function uncertainError(cause) {
  const detail = String(cause?.message || cause || 'timeout').slice(0, 300);
  const e = new Error(`WA_SEND_UNCERTAIN: hasil kirim WhatsApp tidak pasti (${detail}). Pesan mungkin sudah terkirim; jangan kirim ulang membabi buta, periksa dulu.`);
  e.code = 'WA_SEND_UNCERTAIN';
  e.uncertain = true;
  e.cause = cause;
  return e;
}
function isUncertainError(e) {
  return !!(e && (e.code === 'WA_SEND_UNCERTAIN' || e.uncertain === true ||
    /WA_SEND_UNCERTAIN/.test(String(e.message || e))));
}
function looksUncertain(e) {
  if (!e || isHeldError(e)) return false;
  if (isUncertainError(e)) return true;
  const text = `${e.code || ''} ${e.message || e}`;
  return /ETIMEDOUT|ECONNRESET|EPIPE|socket hang up|timed? ?out|timeout|network.*(reset|timeout)|request.*timeout/i.test(text);
}
let sendTimeoutOverrideMs = null; // hanya tes lokal
function __setSendTimeoutForTest(ms) {
  sendTimeoutOverrideMs = ms === null || ms === undefined ? null : Number(ms);
}
let settleWatchdogExtraOverrideMs = null; // hanya tes lokal
function __setSettleWatchdogForTest(ms) {
  settleWatchdogExtraOverrideMs =
    ms === null || ms === undefined ? null : Number(ms);
}
/**
 * Audit 19 #1: tambahan waktu sesudah timeout kirim sebelum
 * watchdog menyatakan gateway rusak dan melepas slot serial.
 * Bawaan 5 menit; pengaturan wa_guard_settle_watchdog_ms dibatasi
 * 1-30 menit agar tidak bisa dimatikan/dibuat menggantung lagi.
 */
function settleWatchdogExtraMs() {
  if (settleWatchdogExtraOverrideMs !== null &&
      Number.isFinite(settleWatchdogExtraOverrideMs)) {
    return Math.max(1, settleWatchdogExtraOverrideMs);
  }
  const raw = Number(setting('wa_guard_settle_watchdog_ms', 5 * 60 * 1000));
  return Number.isFinite(raw)
    ? Math.min(30 * 60 * 1000, Math.max(60 * 1000, raw))
    : 5 * 60 * 1000;
}
function sendTimeoutMs() {
  if (sendTimeoutOverrideMs !== null && Number.isFinite(sendTimeoutOverrideMs)) {
    return Math.max(1, sendTimeoutOverrideMs);
  }
  const raw = Number(setting('wa_guard_send_timeout_ms', 120000));
  return Number.isFinite(raw) ? Math.min(600000, Math.max(5000, raw)) : 120000;
}
async function sendWithTimeout(fn) {
  const timeoutMs = sendTimeoutMs();
  let timer = null;
  let timedOut = false;
  const sendPromise = Promise.resolve().then(fn);
  // Audit 18 #3: timeout TIDAK melepas slot serial. Pemanggil
  // menerima uncertain tepat waktu, tetapi pumpQueue menunggu
  // promise kiriman ASLI settle sebelum pekerjaan berikut jalan;
  // dulu kiriman berikut mulai selagi gateway masih sibuk
  // mengirim yang lama (dua kiriman bersamaan, anti-spam bocor).
  // Audit 19 #1: penantian itu TIDAK boleh selamanya. Lease slot
  // berakhir pada yang lebih dulu: kiriman asli settle, atau
  // watchdog timeout+5 menit menyatakan gateway rusak, melepas
  // slot, dan baris ini berhenti sebagai uncertain (dedupe
  // uncertain sudah dicatat pemanggil; retry identik ditahan).
  // Settle yang datang sesudah watchdog tidak boleh menyentuh
  // lease kiriman berikut (identitas lease dicek).
  let releaseLease;
  const settlePromise = new Promise(resolve => { releaseLease = resolve; });
  let leaseEnded = false;
  let watchdogTimer = null;
  const endLease = (watchdog) => {
    if (leaseEnded) return;
    leaseEnded = true;
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (watchdog) {
      state.gatewayBroken = true;
      state.stats.watchdog++;
      state.lastSentAt = Date.now();
      logger.error('[WA-Guard] WATCHDOG: kiriman tidak settle ' +
        `${Math.round((timeoutMs + settleWatchdogExtraMs()) / 1000)} detik; ` +
        'gateway dinyatakan rusak, slot serial dilepas, baris ini ' +
        'berhenti sebagai uncertain (tidak dikirim ulang).');
    } else {
      // Kiriman settle (walau terlambat): gateway terbukti hidup lagi.
      state.gatewayBroken = false;
      if (timedOut) state.lastSentAt = Date.now();
    }
    if (state.activeSendSettle === settlePromise) {
      state.activeSendSettle = null;
      state.gatewayBusy = false;
    }
    releaseLease();
  };
  sendPromise.then(() => endLease(false), () => endLease(false));
  watchdogTimer = setTimeout(
    () => endLease(true), timeoutMs + settleWatchdogExtraMs());
  if (watchdogTimer.unref) watchdogTimer.unref();
  state.activeSendSettle = settlePromise;
  state.gatewayBusy = true;
  // Hasil akhir yang datang sesudah timeout tidak boleh jadi
  // unhandled rejection; statusnya tetap uncertain bagi pemanggil.
  sendPromise.catch(() => {});
  try {
    return await Promise.race([
      sendPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(uncertainError(
            new Error(`pengiriman melewati batas ${Math.round(timeoutMs / 1000)} detik; gateway masih sibuk, antrean menunggu kiriman ini benar-benar selesai`)));
        }, timeoutMs);
        if (timer.unref) timer.unref();
      })
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Jeda minimum antar kiriman per kategori (ms, sebelum acak). */
function gapMsFor(rawCat) {
  const cat = normalizeCategory(rawCat);
  if (LIGHT.has(cat) || cat === 'otp') return 1500;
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
function normalizeRecipientRole(role) {
  return String(role || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
}
function isSellerVoucherSaleToAdmin({ text, eventType, recipientRole } = {}) {
  const role = normalizeRecipientRole(recipientRole);
  if (['customer', 'buyer', 'pembeli', 'seller', 'agent'].includes(role)) return false;
  const t = String(eventType || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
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
  const cat = normalizeCategory(category);
  // Pintu pengecualian voucher seller: tahan SEBELUM antre, apa pun
  // kategori/pemanggilnya. WA pembeli tidak kena (role customer).
  if (isSellerVoucherSaleToAdmin({ text, eventType, recipientRole })) {
    state.stats.held++;
    const reason = 'voucher terjual seller ke admin hanya Telegram + aplikasi, bukan WA (pengecualian Imam di pintu waGuard)';
    logger.warn(`[WA-Guard] Ditahan (${cat}): ${reason}`);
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
    logger.error(`[WA-Guard] Ditolak (${cat}): ${reason}. Indikasi loop/spam.`);
    if (typeof onHeld === 'function') { try { onHeld(reason); } catch (_) {} }
    return Promise.resolve(false);
  }
  state.pending++;
  const held = (reason) => {
    state.stats.held++;
    logger.warn(`[WA-Guard] Ditahan (${cat}): ${reason}`);
    if (typeof onHeld === 'function') { try { onHeld(reason); } catch (_) {} }
    return false;
  };
  const scheduledBriefing = isScheduledBriefing(cat, dedupeKeyOpt);
  const job = async () => {
    const now = Date.now();
    // Antrean lama/stale: kabar otomatis yang baru dapat giliran
    // sesudah WA reconnect, atau menunggu terlalu lama, dibuang.
    // Briefing terjadwal sah tidak gugur reconnect (dedupe slot
    // + umur antrean 60 menit di bawah tetap menjaganya).
    if (!LIGHT.has(cat) && cat !== 'broadcast' && cat !== TICKET_DONE &&
        !scheduledBriefing &&
        enqueuedGeneration !== state.generation) {
      return held('antrean lama sebelum WA reconnect dibuang (anti-spam basi)');
    }
    const maxAge = (cat === 'broadcast' || cat === 'isolir' ||
        scheduledBriefing) ? MAX_BROADCAST_QUEUE_AGE_MS
      : (LIGHT.has(cat) || cat === TICKET_DONE) ? 0 : MAX_QUEUE_AGE_MS;
    if (maxAge && now - enqueuedAt > maxAge) {
      return held(`antrean basi >${Math.round(maxAge / 60000)} menit dibuang (anti-spam)`);
    }
    const hold = holdReason(cat, dedupeKeyOpt);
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
    const uncertainKey = dedupeKeyOpt ? `${phone}|${String(dedupeKeyOpt)}`
      : `${phone}|${hashText(text)}`;
    if (!allowDuplicate) {
      const lastUncertain = state.uncertainDedupe.get(uncertainKey) || 0;
      if (now - lastUncertain < 10 * 60 * 1000) {
        if (dedupeKey) state.inFlight.delete(dedupeKey);
        return held('kiriman identik sebelumnya hasilnya tidak pasti (mungkin sudah terkirim); retry ditahan 10 menit agar tidak dobel');
      }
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
            !scheduledBriefing &&
            state.globalAuto.length >= 150) {
          return held('batas global 150 kiriman otomatis/jam tercapai');
        }
        // Pemutus arus hanya menghitung kiriman otomatis
        // NON-broadcast/briefing-terjadwal: broadcast + briefing
        // sah memang >30/10 menit dan tidak boleh mematikan
        // notifikasi lain, sebaliknya ledakan notifikasi/alert
        // (termasuk briefing tanpa dedupe slot) = loop/spam.
        if (cat !== 'broadcast' && cat !== 'isolir' && cat !== TICKET_DONE &&
            !scheduledBriefing) {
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
      // Audit 17 #7: jam tenang/pause dicek ULANG tepat sebelum
      // fn() — jeda/antrean bisa melewati 21.00 atau pause darurat
      // bisa dinyalakan selama menunggu; cek di awal saja bocor.
      const holdBeforeSend = holdReason(cat, dedupeKeyOpt);
      if (holdBeforeSend) return held(holdBeforeSend);
      const recordDelivered = (uncertain) => {
        state.lastSentAt = Date.now();
        if (uncertain) state.stats.uncertain++; else state.stats.sent++;
        // Dedupe dicatat sesudah berhasil ATAU hasil tidak pasti:
        // kegagalan terbukti (offline/error gateway) boleh dicoba
        // lagi, tetapi uncertain mungkin sudah terkirim sehingga
        // retry identik harus ditahan (anti dobel).
        if (dedupeKey) {
          state.dedupe.set(dedupeKey, Date.now());
          if (state.dedupe.size > 2000) {
            const cutoff = Date.now() - 10 * 60 * 1000;
            for (const [k, v] of state.dedupe) if (v < cutoff) state.dedupe.delete(k);
          }
        }
        if (uncertain) {
          state.uncertainDedupe.set(uncertainKey, Date.now());
          if (state.uncertainDedupe.size > 2000) {
            const cutoff = Date.now() - 10 * 60 * 1000;
            for (const [k, v] of state.uncertainDedupe) {
              if (v < cutoff) state.uncertainDedupe.delete(k);
            }
          }
        }
        const t = Date.now();
        if (cat === 'reply') {
          (state.replyPerPhone.get(phone) || state.replyPerPhone.set(phone, []).get(phone)).push(t);
        }
        if (!LIGHT.has(cat)) {
          (state.perPhone.get(phone) || state.perPhone.set(phone, []).get(phone)).push(t);
          state.globalAuto.push(t);
          if (cat !== 'broadcast' && cat !== 'isolir' && cat !== TICKET_DONE &&
              !scheduledBriefing) state.burstAuto.push(t);
        }
      };
      let result;
      try {
        result = await sendWithTimeout(fn);
      } catch (e) {
        if (looksUncertain(e)) {
          recordDelivered(true);
          throw isUncertainError(e) ? e : uncertainError(e);
        }
        throw e;
      }
      const provenSent = result === true ||
        !!(result && typeof result === 'object' &&
           (result.sent === true || result.success === true) &&
           result.sent !== false && result.success !== false);
      // Audit 26 #2: hasil objek uncertain (sent:false +
      // provenFailed:false/uncertain:true dari gambar/dokumen
      // gateway) WAJIB dicatat dedupe uncertain seperti throw
      // WA_SEND_UNCERTAIN. Dulu hanya lastSentAt yang disentuh,
      // sehingga retry identik bisa mengirim pesan dobel.
      const uncertainResult = !provenSent && result &&
        typeof result === 'object' &&
        (result.uncertain === true ||
         (result.provenFailed === false &&
          (result.sent === false || result.success === false)));
      if (provenSent) recordDelivered(false);
      else if (uncertainResult) recordDelivered(true);
      else state.lastSentAt = Date.now();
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
        // Slot serial baru lepas sesudah kiriman asli settle
        // (audit 18 #3): timeout uncertain ke pemanggil tidak
        // boleh membuat kiriman berikut jalan bersamaan.
        if (state.activeSendSettle) {
          try { await state.activeSendSettle; } catch (_) {}
        }
      }
    } finally { state.pumping = false; }
  })();
}

function status() {
  return {
    paused: isPaused(),
    manualPaused: manualPauseReason(),
    circuitPaused: circuitPauseReason(),
    quietHours: isQuietHours(),
    sent: state.stats.sent,
    held: state.stats.held,
    uncertain: state.stats.uncertain,
    autoLastHour: prune(state.globalAuto, Date.now() - 3600 * 1000).length,
    pending: state.pending,
    gatewayBusy: state.gatewayBusy,
    gatewayBroken: state.gatewayBroken,
    watchdog: state.stats.watchdog
  };
}

module.exports = { run, holdReason, isPaused, manualPauseReason, circuitPauseReason, isQuietHours, normalizePhone, status, heldError, isHeldError, uncertainError, isUncertainError, sendTimeoutMs, settleWatchdogExtraMs, gapMsFor, invalidatePendingAutomatic, isSellerVoucherSaleToAdmin, isScheduledBriefing, normalizeCategory, normalizeRecipientRole, truthy, parseQuietMinutes, MAX_QUEUE_AGE_MS, __setSendTimeoutForTest, __setSettleWatchdogForTest, _state: state };
