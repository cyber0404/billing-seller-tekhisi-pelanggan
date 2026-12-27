'use strict';
/**
 * Satu pintu notifikasi Telegram GobesNet (Imam 22 Des: Telegram
 * semua notifikasi harus ada, jangan hilang; spam Telegram aman).
 *
 * Routing tetap:
 * - Telegram + aplikasi untuk SEMUA notifikasi (tidak ada yang
 *   dihilangkan), termasuk offline/pulih, darurat gangguan massal
 *   (satu gabungan, bukan per pelanggan; bukan WA), monitoring,
 *   briefing sore.
 * - WA admin + Telegram + aplikasi (Imam 23 Des): absen teknisi,
 *   tiket selain laporan selesai (baru/status/penugasan/
 *   terlambat/pengingat >4 jam), laporan harian teknisi,
 *   pendaftaran baru, laporan selesai; pelanggan/pendaftar ikut
 *   WA untuk tiket/pendaftaran milik mereka.
 * - Pembayaran apa pun (lunas/gagal/bukti QRIS admin) -> WA admin +
 *   Telegram + aplikasi; WA pelanggan pembayaran tetap.
 * - WhatsApp lain hanya brute-force, briefing pagi+sore per
 *   peran (WA+popup aplikasi, admin juga Telegram), BC tgl 28,
 *   isolir, OTP/balasan bot/manual eksplisit. Report 1 jam
 *   admin/teknisi popup aplikasi saja.
 *
 * Anti-spam Telegram:
 * - Antrean serial persisten (DB), jeda >=1,1 detik per chat
 *   (batas Telegram ±1 pesan/detik/chat).
 * - Dedupe kunci kejadian unik (teks sama kunci beda tetap kirim).
 * - Rate per chat (20/menit) + global (60/menit), ditunda bukan dibuang.
 * - Baseline restart: antrean pulih/online dari sebelum restart
 *   dibuang agar tidak mengumumkan pulih massal belakangan.
 * - Kejadian massal sejenis >5 dalam jendela singkat diringkas 1 pesan,
 *   rincian lengkap tetap di notifikasi aplikasi.
 * - Imam 22 Des 12.08: semua notifikasi Telegram harus ada, spam
 *   Telegram aman. Tidak ada jam tenang/stale yang membuang antrean;
 *   konfigurasi belum lengkap/gagal/rate hanya menunda dan retry.
 * Konfigurasi memakai bot/chat Telegram yang sudah ada (backup admin):
 * telegram_enabled + telegram_bot_token + telegram_admin_id/
 * telegram_admin_chat_id/telegram_chat_id. Token tidak pernah
 * ditampilkan/dicatat di sini.
 */
const crypto = require('crypto');

let logger = console;
try { logger = require('../config/logger').logger || console; } catch (_) {}

function setting(key, fallback) {
  try {
    const { getSetting } = require('../config/settingsManager');
    const v = getSetting(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch (_) { return fallback; }
}
// Audit44 #2: telegram_enabled legacy ya/aktif/on ikut aktif,
// tidak/nonaktif/off ikut mati (satu definisi moneyStatus).
function truthy(v) { return require('./backupSchedule').parseBooleanSetting(v, false); }
function db() { return require('../config/database'); }
const isFixtureProcess = /[\\/]scripts[\\/]test-[^\\/]+\.js$/.test(String(process.argv[1] || ''));

const STALE_MS = 15 * 60 * 1000;
const DEDUPE_MS = 10 * 60 * 1000;
const MIN_GAP_PER_CHAT_MS = 1100;
const MASS_THRESHOLD = 5;
let batchWindowMs = 3000;

let tableReady = false;
function ensureTable() {
  if (tableReady) return;
  db().exec(`
    CREATE TABLE IF NOT EXISTS telegram_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 'internal',
      text TEXT NOT NULL,
      text_hash TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'info',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_ts INTEGER NOT NULL,
      next_retry_ts INTEGER NOT NULL DEFAULT 0,
      sent_ts INTEGER NOT NULL DEFAULT 0,
      sent_chats TEXT NOT NULL DEFAULT '',
      dead_chats TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_tg_notif_status
      ON telegram_notifications(status, next_retry_ts, created_ts);
    CREATE INDEX IF NOT EXISTS idx_tg_notif_hash
      ON telegram_notifications(text_hash, created_ts);
  `);
  // Audit 2026-12-27 (8): progres per chat persisten. Tabel lama
  // (sudah ada di server) ditambah kolomnya; chat yang sudah
  // menerima pesan tidak dikirim ulang saat retry chat lain gagal.
  const cols = db().prepare(
    `PRAGMA table_info(telegram_notifications)`).all().map(c => c.name);
  if (!cols.includes('sent_chats')) {
    db().exec(`ALTER TABLE telegram_notifications
      ADD COLUMN sent_chats TEXT NOT NULL DEFAULT ''`);
  }
  if (!cols.includes('dead_chats')) {
    db().exec(`ALTER TABLE telegram_notifications
      ADD COLUMN dead_chats TEXT NOT NULL DEFAULT ''`);
  }
  tableReady = true;
}
function parseChatList(raw) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    return Array.isArray(arr) ? arr.map(String).filter(Boolean) : [];
  } catch (_) { return []; }
}
/** Gagal permanen per chat (bot diblokir/dikeluarkan, chat tidak
 * ada, user nonaktif, grup naik supergroup): mengulang ke chat itu
 * tidak akan pernah berhasil sampai admin membetulkan chat-nya,
 * jadi chat lain tidak ikut tertahan dan pesan tidak dobel.
 * 401 (token salah) BUKAN permanen per chat: betulkan token lalu
 * antrean hidup lagi. 429 rate limit juga bukan permanen. */
function isPermanentChatError(err) {
  const body = err && err.response && err.response.body;
  const code = Number((body && body.error_code) || (err && err.code) || 0);
  const msg = String((body && body.description) || (err && err.message) || err || '');
  if (code === 401 || code === 429) return false;
  if (code === 403) return true;
  if (code === 400 && /chat not found|user is deactivated|group chat was upgraded|peer_id_invalid|chat_id is empty/i.test(msg)) return true;
  return /bot was blocked|bot is not a member|bot was kicked|chat not found|user is deactivated|group chat was upgraded to a supergroup|peer_id_invalid/i.test(msg);
}
function retryAfterMs(err) {
  const body = err && err.response && err.response.body;
  const secs = Number(body && body.parameters && body.parameters.retry_after);
  return Number.isFinite(secs) && secs > 0 ? Math.min(secs, 3600) * 1000 : 0;
}

// ── Konfigurasi existing (tanpa menampilkan token) ──────────────────
let configOverride = null; // khusus uji fixture
function config() {
  if (configOverride) return configOverride;
  const chats = String(setting('telegram_admin_id', '') ||
    setting('telegram_admin_chat_id', '') ||
    setting('telegram_chat_id', '') || '')
    .split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  return {
    enabled: truthy(setting('telegram_enabled', false)),
    hasToken: Boolean(String(setting('telegram_bot_token', '') || '').trim()),
    chats: [...new Set(chats)]
  };
}
function configured(cfg = config()) {
  return Boolean(cfg.enabled && cfg.hasToken && cfg.chats.length);
}
// Audit43 #1: status antrean Telegram legacy (' Pending ')
// sama pending di hitungan status/purge/proses.
const normStatusSql = (col = 'status') =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'__','_'),'__','_')`;
function status() {
  const cfg = config();
  let pending = 0, failed = 0;
  try {
    ensureTable();
    pending = db().prepare(
      `SELECT COUNT(*) c FROM telegram_notifications WHERE ${normStatusSql()}='pending'`).get().c;
    failed = db().prepare(
      `SELECT COUNT(*) c FROM telegram_notifications WHERE ${normStatusSql()}='failed'`).get().c;
  } catch (_) {}
  let polling = null;
  try {
    const st = require('../services/telegramBot').getTelegramBotStatus();
    if (st) polling = Boolean(st.polling);
  } catch (_) {}
  const ready = configured(cfg);
  return {
    enabled: cfg.enabled,
    configured: ready,
    // Jujur: "terhubung" hanya bila bot polling jalan; terkonfigurasi
    // tapi polling belum jalan tetap bisa kirim lewat API bot.
    connected: ready && polling === true,
    polling,
    chatCount: cfg.chats.length,
    pending,
    failed,
    sent: state.stats.sent,
    held: state.stats.held,
    quietHours: isQuietHours(),
    lastSentAt: state.lastSentAt || null,
    label: !cfg.enabled ? 'Nonaktif'
      : !ready ? 'Aktif, belum lengkap (token/Admin ID)'
      : polling ? 'Terhubung' : 'Terkonfigurasi (bot siap kirim)'
  };
}

// ── Klasifikasi routing (matriks) ───────────────────────────────────
const WA_INTERNAL_ALLOWED = new Set(['brute_force', 'login_failed', 'briefing_pagi', 'briefing_sore', 'briefing_admin_pagi', 'briefing_admin_sore', 'briefing_tech_pagi', 'briefing_tech_sore', 'briefing_teknisi_pagi', 'briefing_teknisi_sore', 'briefing_seller_pagi', 'briefing_seller_sore', 'payment', 'payment_failed', 'payment_proof_admin', 'ticket_completed_admin',
  // Imam 23 Des: absen, tiket selain selesai, laporan harian, pendaftaran.
  'attendance_checkin', 'attendance_checkout', 'attendance_in', 'attendance_out',
  'ticket_new', 'ticket_new_admin', 'ticket_status', 'ticket_status_admin',
  'ticket_assigned', 'ticket_assigned_admin', 'ticket_overdue', 'ticket_age_reminder',
  'daily_report', 'tech_daily_admin_report', 'customer_new', 'registration_admin',
  // Darurat/monitoring WA hanya empat isi (Imam 23 Des): tiket >1 hari
  // (ticket_age_reminder tier >=24), stok kritis + laporan stok
  // menunggu verifikasi, brute-force, e-wallet belum cocok menumpuk.
  'stock_critical', 'stock_critical_summary', 'stock_report_new',
  'ewallet_unmatched_summary']);
const CUSTOMER_WA = new Set([
  'broadcast', 'broadcast_tagihan', 'isolir', 'bukti_bayar',
  'otp', 'reply', 'manual', 'ticket_completed_customer', 'birthday',
  'ticket_new_customer', 'ticket_status_customer',
  'ticket_assigned_customer', 'registration_customer'
]);
const TELEGRAM_INTERNAL = /^(ap_voucher|ont|user_offline|user_online|mass_|router_|pon_|monitoring|network_|attendance|ticket_|emergency|daily_report|tech_daily|tech_|stock_|wa_down|wa_up|backup_failed|customer_new|isolated|unisolated|chat_profanity|briefing_sore|outage|gps|battery|geofence|payment_proof)/i;
function normalizeType42(type) {
  try {
    return require('./notificationMatrix').normalizeNotificationType(type);
  } catch (_) {
    return String(type || '').trim().toLowerCase()
      .replace(/[\s-]+/g, '_').replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
  }
}
function routeFor(type) {
  const t = normalizeType42(type);
  // Report 1 jam admin/teknisi: popup aplikasi saja (Imam),
  // bukan WA/Telegram.
  if (/^hourly_report/.test(t)) return 'aplikasi';
  if (WA_INTERNAL_ALLOWED.has(t)) return 'wa+telegram+aplikasi';
  if (CUSTOMER_WA.has(t)) return 'wa-pelanggan';
  if (TELEGRAM_INTERNAL.test(t)) return 'telegram+aplikasi';
  return 'telegram+aplikasi';
}
function waInternalAllowed(type) {
  const t = normalizeType42(type);
  return WA_INTERNAL_ALLOWED.has(t);
}
const CRITICAL_TYPES = /^(emergency|mass_offline|router_down|wa_down|backup_failed|brute_force|login_failed|outage)/i;
function isCritical(type, severity) {
  return String(severity || '').toLowerCase() === 'critical' ||
    CRITICAL_TYPES.test(normalizeType42(type));
}
const RECOVERY_TYPES = /(online|pulih|recovery|recovered|router_up|wa_up|unisolated)/i;
const MASSABLE_TYPES = /^(ap_voucher|ont|user_offline|user_online|mass_|monitoring|ticket_new|stock_|tech_gps|tech_battery|tech_out|tech_back)/i;

// Jam tenang dikunci Asia/Jakarta (audit putaran 23): setting
// timezone yang berubah/restore tidak boleh menggeser jam tenang.
function jakartaHour(now = new Date()) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit', hour12: false
    }).format(now)) % 24;
  } catch (_) { return now.getHours(); }
}
function isQuietHours(now = new Date()) {
  if (truthy(setting('telegram_guard_quiet_disabled', false))) return false;
  const h = jakartaHour(now);
  return h >= 21 || h < 6;
}

const state = {
  chain: Promise.resolve(),
  processing: false,
  started: false,
  startedAt: 0,
  lastSentAt: 0,
  lastSentByChat: new Map(),
  sentByChat: new Map(), // chat -> [ts]
  sentGlobal: [],
  stats: { sent: 0, held: 0 }
};
let senderOverride = null;
let nowOverride = null; // khusus uji fixture
function nowMs() { return nowOverride === null ? Date.now() : nowOverride; }
function __setSenderForTest(fn) { senderOverride = fn; }
function __setConfigForTest(cfg) { configOverride = cfg; }
function __setBatchWindowForTest(ms) { batchWindowMs = Math.max(0, Number(ms) || 0); }
function __setNowForTest(ms) { nowOverride = ms === null ? null : Number(ms); }

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 24);
}

/** Kompatibilitas pemanggil lama: antrean Telegram TIDAK dibuang
 * karena umur (Imam: semua notifikasi harus ada). Baseline pulih
 * pra-restart tetap ditangani purgePreRestartRecovery. */
function purgeStale(now = nowMs()) { return 0; }

/**
 * Baseline restart: kabar pulih/online yang mengantre sebelum proses
 * ini hidup adalah kabar lama, jangan diumumkan massal sesudah restart.
 */
function purgePreRestartRecovery(startedAt = state.startedAt || Date.now()) {
  ensureTable();
  const rows = db().prepare(
    `SELECT id, type FROM telegram_notifications WHERE ${normStatusSql()}='pending' AND created_ts < ?`)
    .all(startedAt);
  const drop = db().prepare(
    `UPDATE telegram_notifications SET status='failed',
     last_error='Baseline restart: kabar pulih lama tidak diumumkan massal'
     WHERE id=? AND ${normStatusSql()}='pending'`);
  let n = 0;
  for (const row of rows) if (RECOVERY_TYPES.test(normalizeType42(row.type))) n += drop.run(row.id).changes;
  if (n) logger.warn(`[TelegramGuard] Baseline restart: ${n} kabar pulih lama dibuang.`);
  return n;
}

// ── Ringkas kejadian massal sejenis ─────────────────────────────────
const batches = new Map(); // groupKey -> {items, timer}
function enqueueNow(item) {
  ensureTable();
  const now = item.now || nowMs();
  const text = String(item.text || '').slice(0, 3900);
  if (!text.trim()) return { queued: false, reason: 'teks kosong' };
  const cfg = config();
  const hash = hashText(text);
  // Kunci dedupe persis tetap anti-dobel; teks sama dengan kunci beda
  // adalah kejadian berbeda dan wajib masuk (spam Telegram aman).
  // Konfigurasi belum lengkap tidak membuang: antrean persisten
  // menunggu sampai Telegram dilengkapi, tanpa fallback WA.
  const dedupeKey = String(item.dedupeKey || `${item.type || 'internal'}:${hash}:${Math.floor(now / DEDUPE_MS)}`);
  const info = db().prepare(
    `INSERT OR IGNORE INTO telegram_notifications
       (dedupe_key, type, text, text_hash, severity, created_ts)
     VALUES (?, ?, ?, ?, ?, ?)`)
    .run(dedupeKey, String(item.type || 'internal'), text, hash,
      String(item.severity || 'info'), now);
  if (!info.changes) {
    // Audit 2026-12-27 (8): kejadian sama muncul lagi sesudah
    // antreannya berhenti permanen (failed) = jalan hidup lagi,
    // bukan ditolak dedupe selamanya. Chat yang sudah menerima
    // (sent_chats) tetap tidak dikirim ulang; dead_chats dibersihkan
    // karena pemicunya kejadian baru (chat mungkin sudah dibetulkan).
    const existing = db().prepare(
      `SELECT id, status FROM telegram_notifications WHERE dedupe_key=?`)
      .get(dedupeKey);
    if (existing && String(existing.status || '').trim().toLowerCase() === 'failed') {
      db().prepare(
        `UPDATE telegram_notifications
         SET status='pending', attempts=0, next_retry_ts=0,
             dead_chats='', last_error=''
         WHERE id=?`).run(existing.id);
      kick();
      return { queued: true, revived: true, id: Number(existing.id),
        reason: 'antrean lama yang berhenti permanen dihidupkan lagi' };
    }
    state.stats.held++;
    return { queued: false, duplicate: true, reason: 'kunci dedupe sudah ada' };
  }
  kick();
  return { queued: true, id: Number(info.lastInsertRowid),
    reason: configured(cfg) ? '' : 'menunggu Telegram aktif/lengkap, antrean tidak dibuang' };
}

function flushBatch(groupKey) {
  const batch = batches.get(groupKey);
  if (!batch) return { queued: 0 };
  batches.delete(groupKey);
  if (batch.timer) clearTimeout(batch.timer);
  const items = batch.items;
  if (items.length > MASS_THRESHOLD) {
    const first = items[0];
    const lines = items.slice(0, 5).map(i => '• ' + String(i.title || i.text).split('\n')[0]);
    // Audit43 #11: label grup manusiawi; tipe absen legacy
    // tidak tampil mentah 'attendance_in'/'Attendance In'.
    const groupLabel = String(first.typeLabel || '').trim() ||
      ({ attendance_in: 'absen masuk', attendance_checkin: 'absen masuk',
         attendance_out: 'absen pulang', attendance_checkout: 'absen pulang',
         ticket_new: 'tiket baru', ticket_new_admin: 'tiket baru' }
        [normalizeType42(first.type)] || normalizeType42(first.type).replace(/_/g, ' '));
    const text = `📋 *${items.length} kejadian ${groupLabel}*\n` +
      lines.join('\n') +
      (items.length > 5 ? `\n• …dan ${items.length - 5} lainnya` : '') +
      `\nDiringkas satu pesan anti-spam; rincian di notifikasi aplikasi.`;
    const r = enqueueNow({
      ...first, text,
      dedupeKey: `mass-summary:${groupKey}:${items.map(i => i.dedupeKey || hashText(i.text)).sort().join('|').slice(0, 300)}`
    });
    return { queued: r.queued ? 1 : 0, summarized: items.length };
  }
  let queued = 0;
  for (const item of items) if (enqueueNow(item).queued) queued++;
  return { queued, summarized: 0 };
}
function flushAllBatches() {
  let queued = 0, summarized = 0;
  for (const key of [...batches.keys()]) {
    const r = flushBatch(key);
    queued += r.queued; summarized += r.summarized || 0;
  }
  return { queued, summarized };
}

/**
 * Masukkan notifikasi internal ke antrean Telegram.
 * Kejadian massable ditahan sekejap (jendela batch) agar ledakan >5
 * sejenis menjadi satu ringkasan, bukan belasan pesan.
 */
function enqueue(item = {}) {
  const type = normalizeType42(item.type) || 'internal';
  const massable = item.groupKey || MASSABLE_TYPES.test(type);
  if (!massable || item.immediate || isCritical(type, item.severity) && type.startsWith('emergency')) {
    return enqueueNow(item);
  }
  const groupKey = normalizeType42(item.groupKey || type) || type;
  let batch = batches.get(groupKey);
  if (!batch) {
    batch = { items: [], timer: null };
    batches.set(groupKey, batch);
    batch.timer = setTimeout(() => flushBatch(groupKey), batchWindowMs);
    if (batch.timer.unref) batch.timer.unref();
  }
  batch.items.push(item);
  return { queued: true, batched: true };
}

// ── Pengiriman serial ───────────────────────────────────────────────
async function defaultSender(chatId, text) {
  if (isFixtureProcess && !senderOverride) {
    throw new Error('Fixture tes: pengiriman Telegram asli dilarang');
  }
  const { sendAdminMessageToChat } = require('../services/telegramBot');
  const ok = await sendAdminMessageToChat(chatId, text);
  if (!ok) throw new Error('Pengiriman Telegram gagal');
  return true;
}
function prune(list, cutoff) {
  let i = 0;
  while (i < list.length && list[i] < cutoff) i++;
  if (i) list.splice(0, i);
  return list;
}
function rateWaitMs(chatId, now) {
  const perChat = prune(state.sentByChat.get(chatId) || [], now - 60 * 1000);
  state.sentByChat.set(chatId, perChat);
  prune(state.sentGlobal, now - 60 * 1000);
  if (perChat.length >= 20 || state.sentGlobal.length >= 60) return 60 * 1000;
  const last = state.lastSentByChat.get(chatId) || 0;
  return Math.max(0, last + MIN_GAP_PER_CHAT_MS - now);
}

async function processQueue(limit = 50) {
  ensureTable();
  purgeStale();
  if (state.processing) return { skipped: true };
  state.processing = true;
  let sent = 0, failed = 0, held = 0;
  try {
    const rows = db().prepare(
      `SELECT * FROM telegram_notifications
       WHERE ${normStatusSql()}='pending' AND next_retry_ts <= ?
       ORDER BY id ASC LIMIT ?`).all(nowMs(), Math.min(100, Math.max(1, limit)));
    for (const row of rows) {
      const cfg = config();
      if (!configured(cfg)) {
        // Tahan persisten, jangan gagalkan/hilangkan. Begitu token/
        // Admin ID dilengkapi, antrean lama tetap terkirim serial.
        db().prepare(
          `UPDATE telegram_notifications
           SET next_retry_ts=?, last_error='Menunggu Telegram aktif/lengkap, tanpa fallback WA'
           WHERE id=?`).run(nowMs() + 5 * 60 * 1000, row.id);
        held++;
        continue;
      }
      // Audit 2026-12-27 (8): progres per chat. Dulu gagal di chat
      // ke-2 membuat retry mengirim ulang ke chat ke-1 (dobel),
      // dan 20x gagal berhenti permanen tanpa jalan hidup lagi.
      // Sekarang: chat sukses dicatat persisten SEBELUM lanjut ke
      // chat berikutnya, retry hanya ke chat yang belum menerima,
      // chat permanen gagal (bot diblokir/chat tidak ada) tidak
      // menahan chat lain, dan failed bisa dihidupkan lagi
      // (reviveFailed saat start / kejadian sama masuk lagi).
      const sentChats = new Set(parseChatList(row.sent_chats));
      const deadChats = new Set(parseChatList(row.dead_chats));
      const persistProgress = () => {
        try {
          db().prepare(
            `UPDATE telegram_notifications SET sent_chats=?, dead_chats=?
             WHERE id=?`)
            .run(JSON.stringify([...sentChats]), JSON.stringify([...deadChats]), row.id);
        } catch (_) {}
      };
      let lastErr = '', rateHeld = false, retryAfter = 0;
      let transientFail = false;
      for (const chatId of cfg.chats) {
        if (sentChats.has(String(chatId)) || deadChats.has(String(chatId))) continue;
        const wait = rateWaitMs(chatId, nowMs());
        if (wait >= 60 * 1000) { rateHeld = true; continue; }
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        try {
          const sender = senderOverride || defaultSender;
          const ok = await sender(chatId, row.text);
          if (!ok) throw new Error('Pengiriman Telegram gagal');
          const t = nowMs();
          state.lastSentByChat.set(chatId, t);
          state.lastSentAt = t;
          (state.sentByChat.get(chatId) || state.sentByChat.set(chatId, []).get(chatId)).push(t);
          state.sentGlobal.push(t);
          sentChats.add(String(chatId));
          persistProgress();
        } catch (e) {
          lastErr = String(e.message || e).slice(0, 300);
          if (isPermanentChatError(e)) {
            deadChats.add(String(chatId));
            persistProgress();
            logger.warn(`[TelegramGuard] Chat tujuan permanen gagal untuk #${row.id} (${row.type}): ${lastErr}. Chat lain tetap dikirim, chat ini tidak diulang.`);
            continue;
          }
          const ra = retryAfterMs(e);
          if (ra) { rateHeld = true; retryAfter = Math.max(retryAfter, ra); continue; }
          transientFail = true;
          // Chat lain tetap dicoba putaran ini; yang gagal saja
          // yang diulang putaran berikutnya.
        }
      }
      const remaining = cfg.chats.filter(c =>
        !sentChats.has(String(c)) && !deadChats.has(String(c)));
      if (!remaining.length) {
        const deadNote = deadChats.size
          ? `${deadChats.size} chat tujuan permanen gagal (bot diblokir/chat tidak ada); chat lain sudah menerima`
          : '';
        db().prepare(
          `UPDATE telegram_notifications SET status='sent', sent_ts=?,
           attempts=attempts+1, last_error=? WHERE id=?`)
          .run(Date.now(), deadNote, row.id);
        state.stats.sent++;
        sent++;
      } else if (!transientFail && rateHeld) {
        db().prepare(
          'UPDATE telegram_notifications SET next_retry_ts=?, last_error=? WHERE id=?')
          .run(nowMs() + Math.max(60 * 1000, retryAfter),
            'rate limit Telegram, ditunda (chat yang sudah menerima tidak dikirim ulang)', row.id);
        held++;
      } else {
        const attempts = Number(row.attempts || 0) + 1;
        const giveUp = attempts >= 20;
        db().prepare(
          `UPDATE telegram_notifications SET status=?, attempts=?,
           last_error=?, next_retry_ts=? WHERE id=?`)
          .run(giveUp ? 'failed' : 'pending', attempts,
            (lastErr || 'Pengiriman Telegram gagal') + ' (tanpa fallback WA)',
            nowMs() + Math.min(attempts, 15) * 60 * 1000, row.id);
        failed++;
        logger.warn(`[TelegramGuard] Gagal kirim #${row.id} (${row.type}) percobaan ${attempts}: ${lastErr}. Chat yang sudah menerima tidak dikirim ulang. Tanpa fallback WA.`);
      }
    }
  } finally {
    state.processing = false;
  }
  return { sent, failed, held };
}
/**
 * Hidupkan lagi antrean yang berhenti permanen (failed sesudah
 * 20 percobaan / baseline). Dipanggil saat server start (token/
 * chat mungkin sudah dibetulkan) dan bisa dipanggil manual.
 * sent_chats dipertahankan agar tidak dobel; dead_chats
 * dibersihkan agar chat yang sudah dibetulkan menerima lagi.
 * Kabar pulih lama tetap disaring purgePreRestartRecovery
 * sesudahnya di start(), jadi tidak diumumkan massal.
 */
function reviveFailed() {
  ensureTable();
  const info = db().prepare(
    `UPDATE telegram_notifications
     SET status='pending', attempts=0, next_retry_ts=0, dead_chats=''
     WHERE ${normStatusSql()}='failed'
       AND last_error NOT LIKE 'Baseline restart%'`).run();
  if (info.changes) {
    logger.warn(`[TelegramGuard] ${info.changes} antrean Telegram yang berhenti permanen dihidupkan lagi.`);
    kick();
  }
  return info.changes;
}
function kick() {
  const run = () => processQueue().catch(e =>
    logger.warn('[TelegramGuard] ' + e.message));
  state.chain = state.chain.then(run, run);
  return state.chain;
}
function start() {
  if (state.started) return;
  state.started = true;
  state.startedAt = Date.now();
  try {
    ensureTable();
    // Hidupkan yang berhenti permanen DULU, lalu saring kabar
    // pulih lama pra-restart agar tidak diumumkan massal.
    reviveFailed();
    purgePreRestartRecovery(state.startedAt);
  } catch (_) {}
  const t = setInterval(() => { kick(); }, 60 * 1000);
  if (t.unref) t.unref(); // Audit43: jangan kunci proses tes
  if (t.unref) t.unref();
  const t0 = setTimeout(() => kick(), 20 * 1000);
  if (t0.unref) t0.unref();
}

module.exports = {
  enqueue, enqueueNow, flushBatch, flushAllBatches, processQueue, kick, start,
  purgeStale, purgePreRestartRecovery, reviveFailed, isPermanentChatError,
  status, config, configured,
  routeFor, waInternalAllowed, isCritical, isQuietHours,
  STALE_MS, DEDUPE_MS, MIN_GAP_PER_CHAT_MS, MASS_THRESHOLD,
  __setSenderForTest, __setConfigForTest, __setBatchWindowForTest, __setNowForTest,
  _state: state
};
