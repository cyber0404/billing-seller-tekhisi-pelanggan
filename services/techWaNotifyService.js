/**
 * Notifikasi Teknisi GobesNet — routing Imam 22-23 Des.
 * - WA admin + Telegram + aplikasi (Imam 23 Des): absen teknisi
 *   masuk/pulang, tiket selain laporan selesai (baru, status,
 *   penugasan, terlambat; pengingat umur WA hanya >1 hari
 *   1x/tiket/hari, 4/8 jam Telegram + aplikasi), laporan harian
 *   teknisi (manual + rekap otomatis), pendaftaran baru, dan
 *   laporan pengerjaan selesai. Pelanggan/pendaftar ikut WA bila
 *   kejadian untuk mereka: tiket baru/status/penugasan/selesai
 *   dan pendaftaran baru. Semua WA lewat antrean persisten ini +
 *   waGuard satu pintu (kategori notification: dedupe, jeda,
 *   batas, jam tenang antre pagi, pause darurat).
 * - DARURAT gangguan massal (satu notifikasi gabungan, bukan per
 *   pelanggan) + offline/pulih/monitoring -> Telegram + aplikasi
 *   saja, BUKAN WhatsApp. Tiket darurat tidak ikut WA tiket.
 * - WhatsApp lain daftar Imam: brute-force, briefing pagi, BC
 *   tagihan tgl 28 semua PPPoE aktif, SEMUA pembayaran (lunas,
 *   gagal/kedaluwarsa, bukti QRIS admin), isolir
 *   (+ respons OTP/balasan bot dan kirim manual eksplisit).
 * Kegagalan Telegram tidak menghilangkan antrean WA yang memang
 * routing-nya WA; kategori Telegram-saja tidak fallback ke WA.
 * Anti dobel: dedupe_key unik (Telegram + antrean WA per nomor).
 * Antrean WA pending internal sisa versi lama (peran admin lama)
 * dibuang saat purge, tidak dikirim belakangan sebagai spam
 * (insiden AP VOUCHER PULIH); antrean WA routing baru menunggu
 * jam tenang/WA pulih. Umur: payment + tiket selesai tanpa
 * batas; WA admin lain (admin_notify/tiket selain selesai)
 * maks 24 jam (audit 22 #5) dan WA pelanggan tiket/pendaftaran
 * selain selesai maks 24 jam (audit 23 #3), jam tenang
 * semalam tetap antre.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const ticketAge = require('../utils/ticketAgeReminder');
const matrix = require('../utils/notificationMatrix');
const { completionOpticalSpeed } = require('../utils/techAudit32Guard');
const ticketGreeting = require('../utils/ticketGreeting');

// Audit43 #1/#2: status/peran/event antrean legacy
// (' Pending ', 'Admin Notify', 'ticket-completed-customer')
// dinormalkan sama di purge/proses/kategori/prioritas;
// baris legacy tidak macet, tidak lolos purge, dan laporan
// selesai/pembayaran tetap prioritas+kategori benar.
const normKey = (v) => String(v || '').trim().toLowerCase()
  .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
const normSql = (col) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'__','_'),'__','_')`;
let tableReady = false;
function ensureTable() {
  if (tableReady) return;
  db.prepare(`
    CREATE TABLE IF NOT EXISTS tech_wa_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      recipient_phone TEXT NOT NULL,
      recipient_role TEXT DEFAULT 'admin',
      event_type TEXT NOT NULL,
      message TEXT NOT NULL,
      image_path TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      attempts INTEGER DEFAULT 0,
      last_error TEXT DEFAULT '',
      next_retry_at DATETIME,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      sent_at DATETIME
    )
  `).run();
  db.prepare(`CREATE INDEX IF NOT EXISTS idx_tech_wa_status ON tech_wa_notifications(status, next_retry_at)`).run();
  // Audit 17 #2: klaim atomik pending->sending ber-lease. Baris
  // yang sedang dikirim proses lain tidak bisa diambil/dibuang
  // purge; lease basi = pengirim mati di tengah jalan.
  const cols = db.prepare('PRAGMA table_info(tech_wa_notifications)').all().map(c => c.name);
  if (!cols.includes('claim_token')) {
    db.prepare("ALTER TABLE tech_wa_notifications ADD COLUMN claim_token TEXT DEFAULT ''").run();
  }
  if (!cols.includes('claimed_until')) {
    db.prepare('ALTER TABLE tech_wa_notifications ADD COLUMN claimed_until DATETIME').run();
  }
  db.prepare(`CREATE INDEX IF NOT EXISTS idx_tech_wa_claim ON tech_wa_notifications(status, claimed_until)`).run();
  tableReady = true;
}

const CLAIM_LEASE_MINUTES = 5;
// Audit 26 #2: SEMUA hasil kirim tidak pasti tidak dikirim ulang
// otomatis, bukan hanya selesai/pembayaran. Dulu absen/tiket
// baru/pendaftaran/laporan yang uncertain jatuh ke retry biasa
// sehingga WA yang mungkin sudah terkirim terkirim dobel.
// Baris menjadi 'uncertain' untuk pemeriksaan manual; enqueue
// ulang tidak menghidupkannya (upsert hanya 'failed').
function isUncertainSensitive(row) {
  return true;
}
function isUncertainError(e) {
  return Boolean(e && (e.code === 'WA_SEND_UNCERTAIN' || e.uncertain === true ||
    /WA_SEND_UNCERTAIN/.test(String(e.message || e))));
}
/**
 * Lease sending kedaluwarsa (proses mati saat kirim): semua
 * jenis menjadi 'uncertain' dan tidak diantre ulang otomatis
 * (upsert hanya menghidupkan 'failed', bukan 'uncertain'),
 * karena pesan mungkin sudah terkirim sebelum proses mati.
 * Lease yang masih hidup diperbarui pengirimnya, jadi baris
 * ini benar-benar basi.
 */
function recoverStaleSending() {
  ensureTable();
  let uncertain = 0, requeued = 0;
  try {
    const rows = db.prepare(
      `SELECT id, event_type, recipient_role FROM tech_wa_notifications
       WHERE ${normSql('status')}='sending' AND claimed_until IS NOT NULL
         AND claimed_until < NOW_LOCAL()`).all();
    for (const row of rows) {
      if (isUncertainSensitive(row)) {
        uncertain += db.prepare(
          `UPDATE tech_wa_notifications
           SET status='uncertain', claim_token='', claimed_until=NULL,
               last_error='Pengirim berhenti saat mengirim; hasil tidak pasti, tidak dikirim ulang otomatis agar tidak dobel. Periksa manual.'
           WHERE id=? AND ${normSql('status')}='sending' AND claimed_until < NOW_LOCAL()`).run(row.id).changes;
      } else {
        requeued += db.prepare(
          `UPDATE tech_wa_notifications
           SET status='pending', claim_token='', claimed_until=NULL,
               attempts=attempts+1,
               last_error='Pengirim berhenti saat mengirim; diantre ulang.',
               next_retry_at=datetime(NOW_LOCAL(), '+5 minutes')
           WHERE id=? AND ${normSql('status')}='sending' AND claimed_until < NOW_LOCAL()`).run(row.id).changes;
      }
    }
  } catch (e) {
    logger.warn('[TechWA] pulihkan sending basi gagal: ' + e.message);
  }
  if (uncertain || requeued) {
    logger.warn(`[TechWA] Sending basi dipulihkan: ${uncertain} uncertain (tidak kirim ulang otomatis), ${requeued} antre ulang.`);
  }
  return { uncertain, requeued };
}

function nowLocal() {
  try { return db.prepare('SELECT NOW_LOCAL() AS t').get().t; }
  catch (_) { return new Date().toISOString().slice(0, 19).replace('T', ' '); }
}
const STALE_QUEUE_MINUTES = 60;
// Audit 22 #5: WA admin non-payment/non-selesai (admin_notify +
// admin_ticket selain ticket_completed) berbatas 24 jam: jam
// tenang semalam tetap antre pagi, tetapi WA mati berhari-hari
// tidak meledak jadi spam absen/tiket basi saat pulih.
// Payment + ticket_done tanpa batas umur (keputusan Imam).
const ADMIN_NOTIFY_MAX_AGE_HOURS = 24;
// Audit 23 #3: WA pelanggan tiket baru/status/penugasan +
// pendaftaran baru juga berbatas 24 jam. Dulu tipe itu
// dikecualikan stale 60 menit TANPA batas pengganti: WA mati
// berhari-hari lalu pulih mengirim kabar tiket/pendaftaran basi
// ke pelanggan sebagai spam. ticket_completed_customer +
// payment tetap tanpa batas umur (keputusan Imam).
const CUSTOMER_NOTIFY_MAX_AGE_HOURS = 24;
const CUSTOMER_NOTIFY_TYPES = [
  'ticket_new_customer', 'ticket_status_customer',
  'ticket_assigned_customer', 'registration_customer'
];
const APP_ONLY_TYPE = /^(ap_voucher|ont|user_offline|user_online|mass_offline|mass_online|router_down|router_up|pon_|monitoring|network_(outage|recovery))/i;
const APP_ONLY_MESSAGE = /AP VOUCHER (OFFLINE|PULIH)|PERANGKAT OFFLINE|REDAMAN TINGGI|MONITORING ALERT/i;
function isAppOnlyEvent(type, message) {
  return APP_ONLY_TYPE.test(normKey(type)) || APP_ONLY_MESSAGE.test(String(message || ''));
}
/**
 * Buang antrean WA yang tidak boleh terkirim: event offline/pulih
 * dan internal Admin/Teknisi (routing Telegram + aplikasi, termasuk
 * sisa pending dari versi lama) dan kabar basi >60 menit. Dipanggil saat startup, WA reconnect,
 * dan sebelum pengiriman — juga saat WA mati/pause/jam tenang,
 * supaya antrean spam tidak menunggu hidup lagi.
 */
function purgeStaleQueue() {
  ensureTable();
  // Sending ber-lease basi dipulihkan dulu; sending ber-lease
  // hidup tidak disentuh purge (hanya pending yang dibuang).
  recoverStaleSending();
  let appOnly = 0, stale = 0, internal = 0, adminStale = 0, customerStale = 0;
  try {
    const rows = db.prepare(
      `SELECT id, event_type, message FROM tech_wa_notifications WHERE ${normSql('status')}='pending'`).all();
    const drop = db.prepare(
      `UPDATE tech_wa_notifications SET status='failed', last_error=? WHERE id=? AND ${normSql('status')}='pending'`);
    for (const row of rows) {
      if (isAppOnlyEvent(row.event_type, row.message)) {
        appOnly += drop.run('Routing Telegram + aplikasi Admin/Teknisi, bukan WhatsApp (anti-spam)', row.id).changes;
      }
    }
    // Sisa pending internal peran lama ('admin'/'technician' dsb)
    // dari versi sebelum routing WA 23 Des: jangan kirim belakangan
    // sebagai spam lama. Peran routing baru admin_notify/admin_ticket
    // + pelanggan/pembayaran dipertahankan (antre jam tenang/pagi).
    internal = db.prepare(
      `UPDATE tech_wa_notifications
       SET status='failed', last_error='Antrean WA internal versi lama dibuang (anti-spam)'
       WHERE ${normSql('status')}='pending' AND ${normSql('recipient_role')} NOT IN ('customer','admin_payment','payment_customer','admin_ticket','admin_notify','technician_notify')`).run().changes;
    // Pembayaran wajib WA (Imam): antrean admin_payment tidak dibuang
    // karena umur/reconnect; menunggu WA pulih, dedupe mencegah dobel.
    // Laporan teknisi selesai juga tidak dibuang karena umur: bila
    // selesai malam hari/jam tenang atau WA pause, antrean menunggu
    // pagi/WA pulih, dedupe per tiket mencegah dobel/spam lama.
    stale = db.prepare(`UPDATE tech_wa_notifications
      SET status='failed', last_error='Kedaluwarsa >${STALE_QUEUE_MINUTES} menit, antrean lama dibuang (anti-spam)'
      WHERE ${normSql('status')}='pending' AND ${normSql('recipient_role')} NOT IN ('admin_payment','payment_customer','admin_ticket','admin_notify','technician_notify')
        AND ${normSql('event_type')} NOT IN ('ticket_completed_customer','ticket_new_customer','ticket_status_customer','ticket_assigned_customer','registration_customer')
        AND created_at < datetime(NOW_LOCAL(), '-${STALE_QUEUE_MINUTES} minutes')`).run().changes;
    // Audit 22 #5: batas 24 jam khusus WA admin non-payment/
    // non-selesai. ticket_completed% (admin_ticket selesai) dan
    // payment% tidak disentuh di sini maupun stale di atas.
    adminStale = db.prepare(`UPDATE tech_wa_notifications
      SET status='failed', last_error='Kedaluwarsa >${ADMIN_NOTIFY_MAX_AGE_HOURS} jam, antrean WA admin lama dibuang (anti-spam)'
      WHERE ${normSql('status')}='pending'
        AND ${normSql('recipient_role')} IN ('admin_notify','admin_ticket','technician_notify')
        AND ${normSql('event_type')} NOT LIKE 'ticket_completed%'
        AND ${normSql('event_type')} NOT LIKE 'payment%'
        AND created_at < datetime(NOW_LOCAL(), '-${ADMIN_NOTIFY_MAX_AGE_HOURS} hours')`).run().changes;
    // Audit 23 #3: batas 24 jam WA pelanggan tiket/pendaftaran
    // selain selesai. Penjaga payment/ticket_completed eksplisit
    // walau daftar tipe sudah mengecualikannya: baris salah label
    // peran tidak boleh ikut terbuang.
    customerStale = db.prepare(`UPDATE tech_wa_notifications
      SET status='failed', last_error='Kedaluwarsa >${CUSTOMER_NOTIFY_MAX_AGE_HOURS} jam, antrean WA pelanggan lama dibuang (anti-spam)'
      WHERE ${normSql('status')}='pending'
        AND ${normSql('recipient_role')} = 'customer'
        AND ${normSql('event_type')} IN (${CUSTOMER_NOTIFY_TYPES.map(() => '?').join(',')})
        AND ${normSql('event_type')} NOT LIKE 'ticket_completed%'
        AND ${normSql('event_type')} NOT LIKE 'payment%'
        AND created_at < datetime(NOW_LOCAL(), '-${CUSTOMER_NOTIFY_MAX_AGE_HOURS} hours')`)
      .run(...CUSTOMER_NOTIFY_TYPES).changes;
  } catch (e) {
    logger.warn('[TechWA] purge antrean basi gagal: ' + e.message);
  }
  if (appOnly || stale || internal || adminStale || customerStale) {
    logger.warn(`[TechWA] Antrean WA dibuang anti-spam: ${appOnly} offline/pulih, ${internal} internal (kini Telegram), ${stale} kabar basi >${STALE_QUEUE_MINUTES} menit, ${adminStale} WA admin basi >${ADMIN_NOTIFY_MAX_AGE_HOURS} jam, ${customerStale} WA pelanggan basi >${CUSTOMER_NOTIFY_MAX_AGE_HOURS} jam.`);
  }
  return { appOnly, stale, internal, adminStale, customerStale };
}
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}
/** Audit35 #4: teks akhir pesan PELANGGAN (pendaftaran,
 * tiket baru/status/penugasan/selesai) spintax templat
 * {A|B} diurai di enqueue, bukan tampil literal. Dulu
 * antrean teknisi mengirim spintax:false untuk semua baris
 * sehingga templat pelanggan literal sampai HP pelanggan.
 * Pesan admin/internal tetap spintax:false (fakta {a|b}
 * utuh) di defaultSender. */
function finalCustomerMessage(message) {
  return ticketGreeting.parseSpintax(String(message || ''));
}
function parsePhoneList(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw) {
    // Bentuk JSON teks '["0812..","0813.."]' juga diterima.
    const text = String(raw).trim();
    if (text.startsWith('[')) {
      try { const parsed = JSON.parse(text); if (Array.isArray(parsed)) list = parsed; } catch (_) {}
    }
    if (!list.length) list = text.split(/[,;\s]+/);
  }
  return list.map(normalizePhone).filter(p => p.length >= 10);
}
function adminPhones(opts = {}) {
  let phones = parsePhoneList(getSetting('whatsapp_admin_numbers', []));
  if (opts.includeLegacy) {
    // Laporan tiket selesai: nomor admin yang sama dengan yang bot
    // akui sebagai admin (setting lama `admins` + app_settings),
    // agar WA admin tidak hilang diam-diam bila daftar utama kosong.
    // Jalur pembayaran tidak memakai opsi ini (tidak diubah).
    phones = phones.concat(parsePhoneList(getSetting('admins', [])));
    try {
      phones = phones.concat(parsePhoneList(db.getAppSetting('whatsapp_admin_numbers', null)));
      phones = phones.concat(parsePhoneList(db.getAppSetting('admins', null)));
    } catch (_) {}
  }
  phones = [...new Set(phones)];
  if (!phones.length) {
    const fallback = normalizePhone(getSetting('admin_phone', '') || getSetting('company_phone', ''));
    if (fallback.length >= 10) phones = [fallback];
  }
  return phones;
}
function whatsappEnabled() {
  // Audit43 integrasi: satu definisi boolean settings
  // (ya/aktif hidup; tidak/nonaktif mati), sama pintu kirim.
  return require('../utils/backupSchedule')
    .parseBooleanSetting(getSetting('whatsapp_enabled', false), false);
}
function publicPhotoUrl(imagePath) {
  const base = String(getSetting('public_base_url', '') || '').replace(/\/$/, '');
  if (!base || !imagePath) return '';
  return base + (String(imagePath).startsWith('/') ? imagePath : '/' + imagePath);
}
// Audit44 #9: koordinat ketat — null/teks/boolean/di luar
// rentang/0,0 tidak dicetak sebagai lokasi (dulu
// 'Lokasi: null, null').
function strictCoord44(v, min, max) {
  // Audit45 #7: koordinat desimal koma terbaca.
  const n = (typeof v === 'number' && Number.isFinite(v)) ? v
    : (typeof v === 'string' &&
        /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(v.trim()))
      ? Number(v.trim().replace(',', '.')) : null;
  return n === null || n < min || n > max ? null : n;
}
function mapsLink(lat, lng) {
  const la = strictCoord44(lat, -90, 90);
  const ln = strictCoord44(lng, -180, 180);
  if (la === null || ln === null || (la === 0 && ln === 0)) return '';
  return `https://maps.google.com/?q=${la},${ln}`;
}

function telegramEnqueue({ dedupeKey, type, message, severity }) {
  try {
    const guard = require('../utils/telegramGuard');
    const r = guard.enqueue({
      dedupeKey: 'tech-notify:' + dedupeKey,
      type: String(type || 'internal'),
      severity: severity || (String(type || '') === 'emergency' ? 'critical' : 'info'),
      text: String(message || ''),
      immediate: true
    });
    return { queued: Boolean(r.queued), telegram: true, telegramQueued: r.queued ? 1 : 0,
      whatsappQueued: 0, duplicate: Boolean(r.duplicate), reason: r.reason || '' };
  } catch (e) {
    logger.warn('[TechNotify] antre Telegram gagal (tanpa fallback WA): ' + e.message);
    return { queued: false, telegram: true, telegramQueued: 0, whatsappQueued: 0, reason: e.message };
  }
}

/**
 * Masukkan satu kiriman. Internal (admin/teknisi) -> Telegram;
 * pelanggan -> antrean WhatsApp. Dedupe: kunci sama tidak masuk dua kali.
 */
function enqueue({ dedupeKey, phone, role = 'admin', type, message, imagePath = '' }) {
  ensureTable();
  role = normKey(role) || 'admin';
  if (role !== 'customer') {
    if (!dedupeKey || !message) return { queued: false, reason: 'data tidak lengkap', whatsappQueued: 0 };
    return telegramEnqueue({ dedupeKey, type, message });
  }
  const to = normalizePhone(phone);
  if (!dedupeKey || to.length < 10 || !message) return { queued: false, reason: 'data tidak lengkap' };
  if (isAppOnlyEvent(type, message)) {
    logger.warn(`[TechWA] Ditolak masuk antrean WA (${type}): offline/pulih hanya Telegram + aplikasi.`);
    return { queued: false, reason: 'offline/pulih hanya Telegram + aplikasi, bukan WhatsApp' };
  }
  const info = db.prepare(`
    INSERT OR IGNORE INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(dedupeKey), to, role, String(type || 'info'), finalCustomerMessage(message).slice(0, 6000), String(imagePath || ''));
  const queued = info.changes > 0;
  if (queued) kick();
  return { queued, duplicate: !queued, whatsappQueued: queued ? 1 : 0 };
}
function technicianPhones() {
  try {
    const rows = db.prepare(
      "SELECT phone FROM technicians WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') AND phone IS NOT NULL AND TRIM(phone) <> ''"
    ).all();
    return [...new Set(rows.map(r => normalizePhone(r.phone)).filter(p => p.length >= 10))];
  } catch (e) {
    logger.error('[TechWA] Query nomor teknisi gagal: ' + e.message);
    return [];
  }
}
function enqueueAdmins({ dedupeBase, type, message, imagePath = '' }) {
  // Satu pesan Telegram ke chat admin existing (bukan per nomor WA).
  const r = telegramEnqueue({ dedupeKey: dedupeBase, type, message });
  let chatCount = 0;
  try { chatCount = require('../utils/telegramGuard').status().chatCount; } catch (_) {}
  return { recipients: chatCount, queued: r.telegramQueued,
    telegramQueued: r.telegramQueued, whatsappQueued: 0, duplicate: r.duplicate };
}
function enqueueAdminsAndTechnicians({ dedupeBase, type, message, imagePath = '' }) {
  // Telegram chat admin + notifikasi aplikasi Admin/Teknisi; teknisi
  // tidak lagi di-WA per nomor untuk notifikasi internal.
  return enqueueAdmins({ dedupeBase, type, message, imagePath });
}

/**
 * WA admin routing Imam 23 Des (absen/tiket/laporan harian/
 * pendaftaran): antrean persisten per nomor admin (termasuk
 * nomor legacy seperti laporan selesai, agar tidak hilang
 * diam-diam), kategori notification lewat waGuard satu pintu.
 * Baris failed dihidupkan lagi bila kejadian diulang scanner/
 * jalur langsung; pending/sent tidak disentuh (anti-dobel).
 */
function upsertWaRow(dedupeKey, phone, role, type, message, imagePath = '') {
  const info = db.prepare(`
    INSERT OR IGNORE INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(dedupeKey, phone, role, type,
    String(message || '').slice(0, 6000), String(imagePath || ''));
  if (info.changes) return 1;
  // Audit 25 #3: revive me-reset created_at. Dulu baris
  // failed berumur >24 jam/60 menit yang dihidupkan lagi
  // scanner/jalur langsung langsung dibuang purgeStaleQueue
  // pada processQueue berikutnya sebelum sempat terkirim.
  // Payment/ticket_completed tetap tanpa batas umur purge.
  return db.prepare(`
    UPDATE tech_wa_notifications
    SET status='pending', attempts=0, last_error='', next_retry_at=NULL,
        message=?, image_path=?, created_at=NOW_LOCAL()
    WHERE dedupe_key=? AND ${normSql('status')}='failed'
  `).run(String(message || '').slice(0, 6000), String(imagePath || ''), dedupeKey).changes;
}
function enqueueWhatsAppAdmins({ dedupeBase, type, message, imagePath = '', tierHours = null }) {
  ensureTable();
  if (!dedupeBase || !message) return { queued: 0, whatsappQueued: 0, recipients: 0, duplicate: false };
  // Pintu matriks WA: di luar daftar pilihan Imam ditolak di sini
  // (tetap Telegram + aplikasi), agar monitoring/gangguan tidak
  // pernah bocor ke WA dan membahayakan nomor (banned).
  const wa = matrix.waAllowed(type, { tierHours });
  if (!wa.allowed) {
    logger.warn(`[TechWA] WA admin ditolak matriks (${type}): ${wa.reason}.`);
    return { queued: 0, whatsappQueued: 0, recipients: 0, duplicate: false, rejected: true, reason: wa.reason };
  }
  const phones = adminPhones({ includeLegacy: true });
  let queued = 0;
  for (const phone of phones) {
    queued += upsertWaRow(`${dedupeBase}:wa:${phone}`, phone,
      'admin_notify', String(type || 'notification'), message, imagePath);
  }
  if (!phones.length) {
    logger.warn(`[TechWA] WA admin (${type}): nomor admin kosong (whatsapp_admin_numbers/admins/admin_phone/company_phone), WA admin tidak diantre.`);
  }
  if (queued) kick();
  return { queued, whatsappQueued: queued, recipients: phones.length,
    duplicate: queued === 0 && phones.length > 0 };
}
/**
 * WA teknisi penerima tugas (Imam 31 Des): teguran tiket belum
 * dikerjakan. Satu pintu antrean + waGuard sama WA admin
 * (jam tenang ditahan, jeda anti-banned, dedupe per kejadian).
 * Hanya tipe tiket yang lolos matriks WA.
 */
function enqueueWhatsAppTechnician({ dedupeBase, phone, type, message }) {
  ensureTable();
  const wa = matrix.waAllowed(type, {});
  if (!wa.allowed) {
    logger.warn(`[TechWA] WA teknisi ditolak matriks (${type}): ${wa.reason}.`);
    return { queued: 0, whatsappQueued: 0, recipients: 0, duplicate: false, rejected: true, reason: wa.reason };
  }
  const to = normalizePhone(phone);
  if (!dedupeBase || to.length < 10 || !message) {
    if (message) logger.warn(`[TechWA] WA teknisi (${type}): nomor teknisi kosong/tidak valid, WA teguran tidak diantre (popup aplikasi tetap jalan).`);
    return { queued: 0, whatsappQueued: 0, recipients: 0 };
  }
  const queued = upsertWaRow(`${dedupeBase}:wa:${to}`, to,
    'technician_notify', String(type || 'notification'), message);
  if (queued) kick();
  return { queued, whatsappQueued: queued, recipients: 1, duplicate: queued === 0 };
}
/** WA pelanggan/pendaftar untuk kejadian milik mereka sendiri. */
function enqueueWhatsAppCustomer({ dedupeBase, phone, type, message, imagePath = '' }) {
  ensureTable();
  const wa = matrix.waAllowed(type, { recipient: 'customer' });
  if (!wa.allowed) {
    logger.warn(`[TechWA] WA pelanggan ditolak matriks (${type}): ${wa.reason}.`);
    return { queued: 0, whatsappQueued: 0, recipients: 0, rejected: true, reason: wa.reason };
  }
  const to = normalizePhone(phone);
  if (!dedupeBase || to.length < 10 || !message) {
    if (message) logger.warn(`[TechWA] WA pelanggan (${type}): nomor kosong/tidak valid, WA pelanggan tidak diantre.`);
    return { queued: 0, whatsappQueued: 0, recipients: 0 };
  }
  const queued = upsertWaRow(`${dedupeBase}:customer:wa:${to}`, to,
    'customer', String(type || 'notification'),
    finalCustomerMessage(message), imagePath);
  if (queued) kick();
  return { queued, whatsappQueued: queued, recipients: 1, duplicate: queued === 0 };
}

/**
 * Pembayaran WAJIB WA admin (Imam 22 Des: pembayaran apa pun itu),
 * selain Telegram + aplikasi. Antrean persisten per nomor admin,
 * kategori payment (lolos jam tenang/pause, tetap antrean serial
 * waGuard anti-banned), retry, dedupe per kejadian+nomor.
 */
function enqueuePaymentAdmins({ dedupeBase, type = 'payment', message }) {
  ensureTable();
  if (!dedupeBase || !message) return { queued: 0, recipients: 0, duplicate: false };
  // Pintu pengecualian Imam: laporan voucher terjual seller ke admin
  // tidak pernah masuk antrean WA, siapa pun pemanggilnya (Telegram
  // + aplikasi tetap; WA pembeli jalur payment_customer terpisah).
  if (matrix.isSellerVoucherSaleNotif(type, {}, dedupeBase) ||
      /VOUCHER TERJUAL SELLER/i.test(String(message))) {
    logger.warn('[TechWA] WA admin voucher terjual seller ditolak di pintu antrean (Telegram + aplikasi saja).');
    return { queued: 0, recipients: 0, whatsappQueued: 0, duplicate: false,
      rejected: true, reason: 'voucher terjual seller ke admin hanya Telegram + aplikasi' };
  }
  const phones = adminPhones();
  let queued = 0;
  for (const phone of phones) {
    // Audit 21 #2: baris failed (attempts habis saat WA putus)
    // dihidupkan lagi saat kejadian di-enqueue ulang, sama
    // ticket_done. Pending/sent/uncertain tidak disentuh:
    // dedupe tetap anti-dobel, hasil tak pasti tidak kirim ulang.
    queued += upsertWaRow(`payment-admin:${dedupeBase}:wa:${phone}`, phone,
      'admin_payment', String(type || 'payment'), message);
  }
  if (queued) kick();
  return { queued, recipients: phones.length, whatsappQueued: queued,
    duplicate: queued === 0 && phones.length > 0 };
}

/** WA pembayaran ke pelanggan/pembeli/seller: antrean persisten
 * kategori payment, tidak dibuang karena umur/reconnect. */
function enqueuePaymentCustomer({ dedupeBase, phone, type = 'payment', message }) {
  ensureTable();
  const to = normalizePhone(phone);
  if (!dedupeBase || to.length < 10 || !message) return { queued: 0 };
  // Audit 21 #2: failed dihidupkan enqueue ulang (dedupe sama),
  // pending/sent/uncertain tidak disentuh.
  const queued = upsertWaRow(`payment-customer:${dedupeBase}:wa:${to}`, to,
    'payment_customer', String(type || 'payment'), message);
  if (queued) kick();
  return { queued, whatsappQueued: queued, duplicate: queued === 0 };
}

// ── Pengiriman antrean (satu per satu, jeda, retry) ─────────────────────────
let processing = false;
let senderOverride = null; // khusus uji fixture
function __setSenderForTest(fn) { senderOverride = fn; }
function __setTelegramSenderForTest(fn) {
  require('../utils/telegramGuard').__setSenderForTest(fn);
}

async function defaultSender(phone, message, imagePath, row = {}) {
  const { sendWhatsAppMessage } = require('./whatsappService');
  const rowRole = normKey(row.recipient_role);
  const rowEvent = normKey(row.event_type);
  const isPayment = rowRole === 'admin_payment' || rowRole === 'payment_customer' || /^payment/.test(rowEvent);
  // Laporan teknisi selesai wajib sampai admin+pelanggan walau malam
  // (Imam: selesai tugas tidak ada WA). Kategori ticket_done:
  // prioritas antrean + lolos jam tenang, tetap kena dedupe per
  // tiket+nomor/jeda/pause, tidak ditahan batas alert 3/jam.
  const isTicketDone = /^ticket_completed/.test(rowEvent) || rowEvent === 'report_done';
  // Audit35 #4: spintax:false HANYA admin/internal (fakta
  // {a|b} utuh). Baris pelanggan (termasuk antrean lama
  // sebelum perbaikan) spintax templat diurai pengirim.
  const isCustomerRow = ['customer', 'payment_customer'].includes(rowRole);
  const spintaxOpt = isCustomerRow
    ? { spintax: true } : { spintax: false };
  const options = { ...spintaxOpt,
    category: isPayment ? 'payment' : (isTicketDone ? 'ticket_done' : 'notification'),
    // Konteks sapaan pelanggan dari jenis kejadian antrean;
    // baris admin/seller tidak masuk corong sapaan pelanggan.
    customerContext: /registration/.test(rowEvent)
      ? 'registration'
      : /ticket_/.test(rowEvent) ? 'ticket'
      : /payment_failed/.test(rowEvent)
        ? 'payment_failed' : '',
    // Anti-dobel laporan selesai per tiket+nomor (kunci antrean
    // persisten), bukan sekadar teks identik.
    dedupeKey: isTicketDone ? row.dedupe_key : undefined,
    eventType: row.event_type,
    recipientRole: row.recipient_role };
  if (imagePath) {
    try {
      const full = path.join(__dirname, '../public', String(imagePath).replace(/^\//, ''));
      if (fs.existsSync(full)) {
        const buf = fs.readFileSync(full);
        if (buf.length > 1024 && buf.length <= 10 * 1024 * 1024) options.image = buf;
      }
    } catch (_) {}
  }
  const ok = await sendWhatsAppMessage(phone, message, options);
  if (!ok || ok.sent !== true) throw new Error('Pengiriman WhatsApp gagal.');
  return true;
}

/**
 * Cek ulang WA teguran tertahan SEBELUM terkirim (anomali
 * teknisi 31 Des): antrean bisa tertahan jam tenang/WA putus/
 * jeda anti-banned, dan saat akhirnya giliran kirim tiketnya
 * mungkin sudah dikerjakan/selesai, teknisi sudah pulang/
 * nonaktif, atau sudah masuk jam tenang lagi. Teguran basi
 * DIBUANG (scan tier jam berikut menegur lagi bila masih idle
 * dan bertugas); jam tenang DITAHAN sampai 07.00 WIB lalu
 * dicek ulang lagi di pintu yang sama.
 */
function reprimandSendDecision(row, now = new Date()) {
  const event = normKey(row && row.event_type);
  if (!['ticket_idle_reprimand', 'ticket_idle_escalation_admin']
      .includes(event)) return { action: 'send' };
  const m = String(row.dedupe_key || '')
    .match(/^ticket-idle(?:-admin)?:(\d+):(\d+):/);
  if (!m) {
    return { action: 'drop',
      reason: 'Teguran dibatalkan sebelum terkirim: penanda tiket/teknisi tidak terbaca, tidak ditebak.' };
  }
  const ticketId = Number(m[1]);
  const techId = Number(m[2]);
  let ticket = null;
  try {
    ticket = db.prepare(`
      SELECT t.status, t.technician_id, tech.is_active,
        (SELECT COUNT(*) FROM attendance a
          WHERE LOWER(TRIM(COALESCE(a.employee_type,''))) IN
                  ('technician','teknisi','tech')
            AND a.employee_id = t.technician_id
            AND LOWER(TRIM(COALESCE(a.status,''))) = 'checked_in'
            AND NULLIF(TRIM(a.check_out_time),'') IS NULL
            AND date(a.check_in_time) = date(NOW_LOCAL())) AS on_duty
      FROM tickets t
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE t.id = ?`).get(ticketId);
  } catch (_) { ticket = null; }
  const drop = (reason) => ({ action: 'drop', reason });
  if (!ticket) return drop('Teguran dibatalkan sebelum terkirim: tiket tidak ditemukan lagi.');
  const status = normKey(ticket.status);
  if (!ticketAge.IDLE_UNTOUCHED_STATUSES.includes(status)) {
    return drop('Teguran dibatalkan sebelum terkirim: tiket sudah dikerjakan/berubah status (' +
      String(ticket.status || '-') + '), teguran basi tidak dikirim.');
  }
  if (Number(ticket.technician_id || 0) !== techId) {
    return drop('Teguran dibatalkan sebelum terkirim: penugasan tiket sudah berpindah teknisi.');
  }
  const active = ticket.is_active === null ||
    ticket.is_active === undefined || ticket.is_active === 1 ||
    ['1','true','yes','ya','on','aktif','enabled','enable',
     'hidup','nyala','iya','benar','y','t']
      .includes(String(ticket.is_active).trim().toLowerCase());
  if (!active) return drop('Teguran dibatalkan sebelum terkirim: teknisi sudah nonaktif.');
  if (!Number(ticket.on_duty)) {
    return drop('Teguran dibatalkan sebelum terkirim: teknisi tidak sedang absen masuk sah hari ini (belum absen/sudah pulang/sesi lama).');
  }
  const createdMs = Date.parse(
    String(row.created_at || '').trim().replace(' ', 'T') + '+07:00');
  if (Number.isFinite(createdMs) &&
      now.getTime() - createdMs > 2 * 60 * 60 * 1000) {
    return drop('Teguran dibatalkan sebelum terkirim: antrean teguran sudah basi lebih dari 2 jam; scan berikutnya menegur ulang bila masih belum dikerjakan.');
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  const hour = Number(parts.hour) % 24;
  if (hour < 7 || hour >= 21) {
    const base = new Date(Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
    if (hour >= 21) base.setUTCDate(base.getUTCDate() + 1);
    const retryAt = base.toISOString().slice(0, 10) + ' 07:00:00';
    return { action: 'hold', retryAt,
      reason: 'Teguran ditahan jam tenang, dicek ulang sebelum terkirim pukul 07.00 WIB.' };
  }
  return { action: 'send' };
}

async function processQueue(limit = 20) {
  ensureTable();
  // Audit 17 #2: cek processing DULU, baru purge. Dulu purge jalan
  // walau batch lain sedang mengirim dan bisa membuang baris yang
  // sudah dipilih batch itu sebelum sempat diklaim.
  if (processing) return { skipped: true };
  processing = true;
  let sent = 0, failed = 0, uncertain = 0, dropped = 0, held = 0;
  try {
    // Purge sebelum cek WA aktif/pause/jam tenang: sisa antrean
    // offline/pulih dan kabar basi harus mati walau WA belum reconnect.
    purgeStaleQueue();
    if (!senderOverride && !whatsappEnabled()) {
      return { skipped: true, reason: 'whatsapp nonaktif, antrean menunggu' };
    }
    // Penjaga anti-spam PER KATEGORI (audit 20): payment lolos
    // pause darurat/pemutus arus/jam tenang, ticket_done kena
    // pause manual tetapi tidak pemutus arus, notifikasi lain
    // kena semua. Dulu satu gerbang notification menahan seluruh
    // antrean sehingga payment ikut tertahan pause darurat.
    // Baris kategori tertahan dilewati di SQL (tidak membakar
    // attempts, tidak memblokir payment di belakangnya).
    let categoryWhere = '';
    if (!senderOverride) {
      try {
        const waGuard = require('../utils/waGuard');
        const ticketDoneHold = waGuard.holdReason('ticket_done');
        const notificationHold = waGuard.holdReason('notification');
        const paymentRow = `(${normSql('recipient_role')} IN ('admin_payment','payment_customer') OR ${normSql('event_type')} LIKE 'payment%')`;
        const ticketDoneRow = `(${normSql('event_type')} LIKE 'ticket_completed%' OR ${normSql('event_type')} = 'report_done')`;
        const allowed = [paymentRow];
        if (!ticketDoneHold) allowed.push(ticketDoneRow);
        if (!notificationHold) allowed.push(`(NOT ${paymentRow} AND NOT ${ticketDoneRow})`);
        categoryWhere = `AND (${allowed.join(' OR ')})`;
      } catch (_) { categoryWhere = ''; }
    }
    const rows = db.prepare(`
      SELECT * FROM tech_wa_notifications
      WHERE ${normSql('status')} = 'pending' AND ${normSql('recipient_role')} IN ('customer','admin_payment','payment_customer','admin_ticket','admin_notify','technician_notify')
        ${categoryWhere}
        AND (next_retry_at IS NULL OR next_retry_at <= NOW_LOCAL())
      ORDER BY CASE WHEN ${normSql('event_type')} LIKE 'ticket_completed%' OR ${normSql('event_type')} = 'report_done' THEN 0
                    WHEN ${normSql('recipient_role')} IN ('admin_payment','payment_customer') OR ${normSql('event_type')} LIKE 'payment%' THEN 1
                    ELSE 2 END, id ASC LIMIT ?
    `).all(Math.min(50, Math.max(1, limit)));
    for (const row of rows) {
      // Klaim atomik pending->sending + lease SEBELUM kirim, satu
      // baris sekali (bukan seluruh batch: proses mati tidak
      // membuat baris yang belum disentuh ikut uncertain).
      // Kalah klaim = proses lain yang mengirim, lewati.
      const claimToken = crypto.randomUUID();
      const claimed = db.prepare(`
        UPDATE tech_wa_notifications
        SET status='sending', claim_token=?,
            claimed_until=datetime(NOW_LOCAL(), '+${CLAIM_LEASE_MINUTES} minutes')
        WHERE id=? AND ${normSql('status')}='pending'
          AND (next_retry_at IS NULL OR next_retry_at <= NOW_LOCAL())
      `).run(claimToken, row.id);
      if (!claimed.changes) continue;
      // Lease diperbarui selama pengiriman berjalan (antrean
      // waGuard bisa menunggu lama); berhenti memperbarui =
      // proses mati, baris dipulihkan recoverStaleSending.
      const renew = setInterval(() => {
        try {
          db.prepare(`UPDATE tech_wa_notifications
            SET claimed_until=datetime(NOW_LOCAL(), '+${CLAIM_LEASE_MINUTES} minutes')
            WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`).run(row.id, claimToken);
        } catch (_) {}
      }, 60 * 1000);
      if (renew.unref) renew.unref();
      const finishClaim = (sql, params) => db.prepare(sql).run(...params, row.id, claimToken).changes;
      try {
        // WA teguran tertahan dicek ulang tepat sebelum kirim:
        // tiket sudah dikerjakan/pulang/nonaktif = buang basi;
        // jam tenang = tahan sampai 07.00 lalu cek ulang.
        const decision = reprimandSendDecision(row);
        if (decision.action === 'drop') {
          finishClaim(`UPDATE tech_wa_notifications
            SET status='failed', claim_token='', claimed_until=NULL,
                last_error=?
            WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`,
            [decision.reason]);
          dropped++;
          continue;
        }
        if (decision.action === 'hold') {
          finishClaim(`UPDATE tech_wa_notifications
            SET status='pending', claim_token='', claimed_until=NULL,
                last_error=?, next_retry_at=?
            WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`,
            [decision.reason, decision.retryAt]);
          held++;
          continue;
        }
        const sender = senderOverride || defaultSender;
        await sender(row.recipient_phone, row.message, row.image_path, row);
        const done = finishClaim(
          `UPDATE tech_wa_notifications
           SET status='sent', sent_at=NOW_LOCAL(), attempts=attempts+1,
               last_error='', claim_token='', claimed_until=NULL
           WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`, []);
        if (done) sent++;
        else logger.warn(`[TechWA] Kiriman #${row.id} terbukti terkirim tetapi klaimnya sudah dipulihkan; status tidak ditimpa.`);
      } catch (e) {
        const isWaNotifyRow = ['admin_ticket', 'admin_notify', 'technician_notify'].includes(normKey(row.recipient_role)) ||
          ['ticket_completed_customer', 'ticket_new_customer', 'ticket_status_customer',
           'ticket_assigned_customer', 'registration_customer'].includes(normKey(row.event_type));
        // Audit 21 #2: perlindungan disconnected berlaku SEMUA
        // kategori WA wajib (payment, ticket_done, notifikasi),
        // bukan hanya admin_ticket/admin_notify + pelanggan
        // tertentu. Dulu WA pembayaran membakar attempts saat
        // Baileys putus sampai failed permanen.
        const waDisconnected =
          /belum terhubung|WA_DISABLED|Bot WhatsApp.*offline/i.test(String(e.message || e));
        if (waDisconnected) {
          // WA putus/belum scan QR bukan kegagalan pesan: antrean
          // menunggu WA pulih, attempts tidak dibakar sampai
          // failed permanen (dulu habis ~16 jam WA putus).
          try {
            finishClaim(`UPDATE tech_wa_notifications
              SET status='pending', claim_token='', claimed_until=NULL,
                  last_error=?, next_retry_at=datetime(NOW_LOCAL(), '+15 minutes')
              WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`,
              [String(e.message || e).slice(0, 500)]);
          } catch (_) {}
          logger.warn(`[TechWA] Antrean WA (${row.event_type}) menunggu WA terhubung: ${e.message}`);
          break;
        }
        if (e && (e.code === 'WA_GUARD_HELD' || /WA_GUARD_HELD/.test(String(e.message || e)))) {
          // Ditahan penjaga anti-spam di tengah batch: attempts TIDAK
          // dibakar, antrean menunggu 15 menit, batch berhenti.
          try {
            finishClaim(`UPDATE tech_wa_notifications
              SET status='pending', claim_token='', claimed_until=NULL,
                  last_error=?, next_retry_at=datetime(NOW_LOCAL(), '+15 minutes')
              WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`,
              [String(e.message || e).slice(0, 500)]);
          } catch (_) {}
          logger.warn(`[TechWA] Antrean menunggu penjaga anti-spam: ${e.message}`);
          continue; // kategori lain (payment) tetap jalan
        }
        if (isUncertainError(e) && isUncertainSensitive(row)) {
          // Timeout/hasil tidak pasti (semua jenis, audit 26 #2):
          // mungkin sudah terkirim. Tandai uncertain, JANGAN
          // kirim ulang otomatis (anti dobel).
          finishClaim(`UPDATE tech_wa_notifications
            SET status='uncertain', attempts=attempts+1,
                claim_token='', claimed_until=NULL, last_error=?
            WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?`,
            [String(e.message || e).slice(0, 500)]);
          uncertain++;
          logger.warn(`[TechWA] Kiriman #${row.id} (${row.event_type}) hasilnya tidak pasti; ditandai uncertain, tidak dikirim ulang otomatis.`);
          continue;
        }
        const attempts = Number(row.attempts || 0) + 1;
        const delayMin = Math.min(60, [1, 5, 15, 30, 60][Math.min(attempts - 1, 4)] || 60);
        const maxAttempts = ['admin_payment','payment_customer','admin_ticket','admin_notify','technician_notify'].includes(normKey(row.recipient_role)) || isWaNotifyRow ? 20 : 5;
        const status = attempts >= maxAttempts ? 'failed' : 'pending';
        finishClaim(`
          UPDATE tech_wa_notifications
          SET status=?, attempts=?, last_error=?,
              claim_token='', claimed_until=NULL,
              next_retry_at = datetime(NOW_LOCAL(), '+' || ? || ' minutes')
          WHERE id=? AND ${normSql('status')}='sending' AND claim_token=?
        `, [status, attempts, String(e.message || e).slice(0, 500), delayMin]);
        failed++;
        logger.warn(`[TechWA] Gagal kirim #${row.id} (${row.event_type}) percobaan ${attempts}: ${e.message}`);
      } finally {
        clearInterval(renew);
      }
      // Jeda antar kiriman agar tidak membanjiri gateway WA.
      await new Promise(r => setTimeout(r, senderOverride ? 0 : 1500));
    }
  } finally {
    processing = false;
  }
  return { sent, failed, uncertain, dropped, held };
}
function kick() {
  setImmediate(() => { processQueue().catch(e => logger.warn('[TechWA] ' + e.message)); });
}

// ── Peristiwa ────────────────────────────────────────────────────────────────
function notifyAttendance({ attendanceId, type, techName, employeeType, employeeName, time, lat, lng, note, photoPath, durationMinutes, offline = false, syncedAt = null }) {
  // Audit46 #9: 'absen masuk'/'check-in' masuk;
  // 'absen pulang'/'keluar'/'check out' pulang (dedupe sama).
  const masuk = ['checkin', 'check_in', 'in', 'attendance_in', 'masuk',
    'absen_masuk', 'attendance_checkin', 'hadir'].includes(
    normKey(type).replace(/\./g, '_'));
  const roleLabel = { technician: 'TEKNISI', teknisi: 'TEKNISI', tech: 'TEKNISI', cashier: 'KASIR', kasir: 'KASIR', collector: 'KOLEKTOR', kolektor: 'KOLEKTOR' }[
    normKey(employeeType) || 'technician'] || 'KARYAWAN';
  const displayName = employeeName || techName || roleLabel.toLowerCase();
  const lines = [
    masuk ? `🟢 *ABSEN MASUK ${roleLabel}*` : `🏁 *ABSEN PULANG ${roleLabel}*`,
    `👤 Nama: ${displayName}`,
    `⏰ Jam: ${time || nowLocal()}`
  ];
  // Audit 22 #7: jam di atas waktu selfie; penanda offline +
  // waktu sinkron disebut eksplisit agar tidak dikira terlambat.
  const offline44 = offline === true || offline === 1 ||
    ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'offline'].includes(
      String(offline || '').trim().toLowerCase()); // Audit46 #9
  if (offline44) { // Audit44 #9 'false' bukan offline
    lines.push(`📴 Absen offline: waktu selfie di atas` +
      (syncedAt ? `, baru tersinkron ${syncedAt}` : '') + '.');
  }
  // Audit44 #9: durasi ketat 0..1440 menit bulat; ''/teks/
  // negatif/pecahan tidak jadi 'NaN jam'/'0 jam 0 menit' palsu
  // (0 sah tetap ditampilkan).
  // Audit45 #7: durasi desimal titik/koma ('90.5'/'90,5')
  // dibulatkan ke bawah menit utuh, bukan hilang.
  // Audit46 #9: durasi "1 jam 30 menit"/"90 menit" terbaca.
  const durText46 = typeof durationMinutes === 'string'
    ? durationMinutes.trim().toLowerCase() : '';
  const durMatch46 = durText46.match(/^(?:(\d+)\s*jam)?\s*(?:(\d+)\s*menit)?$/);
  const dur44 = (typeof durationMinutes === 'number' &&
      Number.isFinite(durationMinutes)) ? durationMinutes
    : (/^\d+([.,]\d+)?$/.test(durText46)
      ? Number(durText46.replace(',', '.'))
      : (durMatch46 && (durMatch46[1] || durMatch46[2])
          ? Number(durMatch46[1] || 0) * 60 + Number(durMatch46[2] || 0)
          : null));
  if (!masuk && dur44 !== null && dur44 >= 0 && dur44 <= 1440) {
    const totalMin = Math.floor(dur44);
    lines.push(`🕒 Durasi kerja: ${Math.floor(totalMin / 60)} jam ${totalMin % 60} menit`);
  }
  const la44 = strictCoord44(lat, -90, 90);
  const ln44 = strictCoord44(lng, -180, 180);
  if (la44 !== null && ln44 !== null && !(la44 === 0 && ln44 === 0)) {
    lines.push(`📍 Lokasi: ${la44}, ${ln44}`);
    const link = mapsLink(la44, ln44);
    if (link) lines.push(`🗺️ ${link}`);
  }
  if (note) lines.push(`📝 Catatan: ${note}`);
  const url = publicPhotoUrl(photoPath);
  if (url) lines.push(`📸 Foto: ${url}`);
  const message = lines.join('\n');
  const dedupeBase = `attendance:${attendanceId}:${masuk ? 'checkin' : 'checkout'}`; // Audit44 #9 alias tidak dobel
  const typeName = masuk ? 'attendance_checkin' : 'attendance_checkout';
  const tg = enqueueAdmins({ dedupeBase, type: typeName, message, imagePath: photoPath || '' });
  const wa = enqueueWhatsAppAdmins({ dedupeBase, type: typeName, message, imagePath: photoPath || '' });
  return { queued: tg.queued + wa.whatsappQueued, telegramQueued: tg.telegramQueued,
    whatsappQueued: wa.whatsappQueued, recipients: wa.recipients, duplicate: tg.duplicate && wa.duplicate };
}


/**
 * WA laporan teknisi selesai (Imam 23 Des): admin + pelanggan/user.
 * Antrean persisten per nomor, dedupe per tiket+completed_at+nomor,
 * kategori notification lewat waGuard satu pintu (jeda/batas/jam
 * tenang/pause). Telegram tetap dikirim terpisah oleh pemanggil.
 */
function enqueueTicketCompletedWhatsApp({ ticket, adminMessage, customerMessage, imagePath = '' }) {
  ensureTable();
  if (!ticket || !ticket.id) return { queued: 0, whatsappQueued: 0, adminQueued: 0, customerQueued: 0 };
  const stamp = String(String(ticket.completed_at || '').trim() || String(ticket.updated_at || '').trim() || 'completed').replace(/\D/g, '') || 'completed';
  let adminQueued = 0, customerQueued = 0;
  const phones = adminPhones({ includeLegacy: true });
  // INSERT baru, atau hidupkan lagi baris failed (attempts habis /
  // dibuang purge versi lama) saat penyelesaian diulang/dipulihkan
  // scanner. Baris pending/sent tidak disentuh: dedupe tetap anti-dobel.
  const upsert = (dedupeKey, phone, role, type, message) => {
    const info = db.prepare(`
      INSERT OR IGNORE INTO tech_wa_notifications
        (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(dedupeKey, phone, role, type,
      String(message || '').slice(0, 6000), String(imagePath || ''));
    if (info.changes) return 1;
    // Audit 25 #3 sapu kelas sama: revive laporan selesai
    // juga me-reset created_at (tetap tanpa batas umur purge).
    return db.prepare(`
      UPDATE tech_wa_notifications
      SET status='pending', attempts=0, last_error='', next_retry_at=NULL,
          message=?, image_path=?, created_at=NOW_LOCAL()
      WHERE dedupe_key=? AND ${normSql('status')}='failed'
    `).run(String(message || '').slice(0, 6000), String(imagePath || ''), dedupeKey).changes;
  };
  for (const phone of phones) {
    adminQueued += upsert(`ticket-completed-admin:${ticket.id}:${stamp}:wa:${phone}`,
      phone, 'admin_ticket', 'ticket_completed_admin', adminMessage);
  }
  if (!phones.length) {
    logger.warn(`[TechWA] WA laporan selesai tiket #${ticket.id}: nomor admin kosong (whatsapp_admin_numbers/admins/admin_phone/company_phone), WA admin tidak diantre.`);
  }
  const customerPhone = normalizePhone(ticket.customer_phone);
  if (customerPhone.length >= 10 && customerMessage) {
    customerQueued += upsert(`ticket-completed-customer:${ticket.id}:${stamp}:wa:${customerPhone}`,
      customerPhone, 'customer', 'ticket_completed_customer',
      finalCustomerMessage(customerMessage));
  } else if (customerMessage) {
    logger.warn(`[TechWA] WA laporan selesai tiket #${ticket.id}: nomor pelanggan kosong/tidak valid, WA pelanggan tidak diantre.`);
  }
  const queued = adminQueued + customerQueued;
  if (queued) kick();
  return { queued, whatsappQueued: queued, adminQueued, customerQueued,
    adminRecipients: phones.length, customerRecipient: customerPhone.length >= 10 ? 1 : 0,
    duplicate: queued === 0 };
}

/**
 * Konfirmasi barang tersimpan (audit 23 #5): jalur penyelesaian
 * utama menyimpan goodsConfirmation di metadata event tiket,
 * jalur legacy/web kini juga. WA selesai dari jalur mana pun
 * (admin, legacy, scanner cadangan) yang tidak membawa extra
 * memuatnya dari sini, bukan mengirim laporan tanpa barang.
 * Event TERBARU yang memuat kunci goodsConfirmation yang menang,
 * termasuk daftar kosong/noGoods: goods lama tidak dihidupkan
 * lagi sesudah teknisi mengoreksi jadi tidak ada barang.
 */
function sanitizeGoodsConfirmation(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const g of raw.slice(0, 50)) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const name = String(g.name || g.nama || g.itemName ||
      g.item_name || g.barang || '').trim().slice(0, 200); // Audit45 #11
    const qtyRaw = g.qty ?? g.quantity ?? g.jumlah ?? g.count;
    // Audit45 #11: qty '2 pcs'/'2,0' terbaca; boolean bukan qty.
    const qtyText = typeof qtyRaw === 'string'
      ? qtyRaw.trim().toLowerCase()
          // Audit46 #8: qty "2x"/"x2"/"2 roll" terbaca.
          .replace(/^x\s*/, '').replace(/\s*x$/, '')
          .replace(/\s*(pcs|buah|unit|biji|set|roll|meter|m)$/, '') : '';
    const qty = (typeof qtyRaw === 'number') ? qtyRaw
      : (/^\d+([.,]0+)?$/.test(qtyText)
          ? Number(qtyText.replace(',', '.')) : NaN);
    if (!name || !Number.isInteger(qty) || qty < 1 || qty > 100000) continue;
    const cond = String(g.condition || g.kondisi || '').trim().toLowerCase();
    const receivedRaw = g.received ?? g.diterima ?? g.accepted ??
      g.is_received ?? g.isReceived;
    out.push({
      name, qty,
      // Audit46 #8: 'tidak rusak'/'tanpa cacat' = baik,
      // bukan rusak karena kata rusak di dalamnya.
      condition: (/^(tidak|tanpa|bukan)\s+(rusak|cacat|lecet|retak)/.test(cond)
        ? false
        : /rusak|broken|damaged|cacat|lecet|retak|mati|error/.test(cond))
        ? 'rusak' : 'baik',
      // Audit44 #11 + Audit45 #11: 'sudah diterima'/'ok'
      // diterima; 'belum'/'false' bukan diterima.
      received: receivedRaw === true || receivedRaw === 1 ||
        ['true', '1', 'yes', 'ya', 'on', 'diterima', 'received',
         'sudah', 'sudah diterima', 'ok', '✓', '✔',
         'diterima dengan baik', 'sudah diterima dengan baik'] // Audit46 #8
          .includes(String(receivedRaw || '').trim().toLowerCase()
            .replace(/[.!]+$/, '').trim())
    });
  }
  return out;
}
function storedGoodsConfirmation(ticketId) {
  try {
    const rows = db.prepare(
      `SELECT metadata_json FROM tech_ticket_events
        WHERE ticket_id = ? AND metadata_json LIKE '%goodsConfirmation%'
        ORDER BY id DESC LIMIT 20`).all(ticketId);
    for (const row of rows) {
      let meta = null;
      try { meta = JSON.parse(row.metadata_json || '{}'); } catch (_) { continue; }
      if (!meta || !Object.prototype.hasOwnProperty.call(meta, 'goodsConfirmation')) continue;
      return {
        items: sanitizeGoodsConfirmation(meta.goodsConfirmation),
        receiverName: String(meta.receiverName || '').trim().slice(0, 200)
      };
    }
  } catch (_) {}
  return null;
}


/**
 * Pesan tiket ke pelanggan dari template yang bisa diedit Imam
 * (WhatsApp > Templat Pesan). Template lama tersimpan tanpa
 * sapaan tetap ditambah sapaan Assalamualaikum di awal oleh
 * renderer; pesan tiket diterima juga wajib memuat kalimat
 * permohonan maaf Imam tepat sekali. Pesan admin/teknisi/
 * Telegram internal tidak lewat sini.
 */
function ticketCustomerMessage(settingKey, vars, { apology = false } = {}) {
  const fallback = ticketGreeting.DEFAULT_TICKET_TEMPLATES[settingKey] || '';
  let stored = '';
  try { stored = db.getAppSetting(settingKey, '') || ''; } catch (_) {}
  const rendered = ticketGreeting.renderTicketTemplate(
    String(stored).trim() ? stored : fallback, vars);
  return apology ? ticketGreeting.ensureApology(rendered) : rendered;
}

function notifyTicketCompleted({ ticket, techName, extra = {} }) {
  if (!ticket) return { queued: 0 };
  // Lengkapi dari DB: sebagian jalur (web admin/teknisi, bot) hanya
  // membawa id/subjek, nomor WA pelanggan bisa kosong di objek tiket.
  try {
    const row = db.prepare(`SELECT t.*, c.name AS customer_name, c.phone AS customer_phone,
        c.address AS customer_address, c.area AS customer_area, c.odp_id AS customer_odp_id,
        tech.name AS technician_name
      FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id
      LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.id=?`).get(ticket.id);
    if (row) ticket = { ...row, ...Object.fromEntries(Object.entries(ticket).filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== '-')) };
    if (typeof ticket.checklist === 'string') { try { ticket.checklist = JSON.parse(ticket.checklist); } catch (_) { ticket.checklist = []; } }
    if (!Array.isArray(ticket.checklist) && ticket.checklist_json) {
      try { ticket.checklist = JSON.parse(ticket.checklist_json); } catch (_) { ticket.checklist = []; }
    }
  } catch (_) {}
  const afterPhoto = (() => {
    try {
      const row = db.prepare(
        `SELECT file_path FROM tech_ticket_photos WHERE ticket_id=? AND phase='after' ORDER BY id DESC LIMIT 1`
      ).get(ticket.id);
      return row?.file_path || '';
    } catch (_) { return ''; }
  })();
  const materials = (() => {
    try {
      return db.prepare('SELECT item_name, quantity, unit FROM tech_ticket_materials WHERE ticket_id=? ORDER BY id ASC').all(ticket.id);
    } catch (_) { return []; }
  })();
  const rating = (() => {
    try {
      return db.prepare('SELECT stars, comment FROM tech_ticket_ratings WHERE ticket_id=? ORDER BY id DESC LIMIT 1').get(ticket.id);
    } catch (_) { return null; }
  })();
  // Audit 23 #5: goods dari extra pemanggil, atau tersimpan di
  // event tiket bila jalur ini tidak membawanya (admin/legacy/
  // scanner). Satu pintu di sini = semua jalur WA selesai sama.
  const extraGoods = sanitizeGoodsConfirmation(extra.goodsConfirmation);
  const storedGoods = extraGoods.length
    ? null : storedGoodsConfirmation(ticket.id);
  const goodsConfirmation = extraGoods.length
    ? extraGoods : (storedGoods ? storedGoods.items : []);
  if (!ticket.receiver_name && storedGoods && storedGoods.receiverName) {
    ticket.receiver_name = storedGoods.receiverName;
  }
  const checklist = Array.isArray(ticket.checklist) ? ticket.checklist : [];
  // Audit44 #11: done legacy 'true'/'ya'/1 terhitung;
  // 'false' (truthy string) TIDAK terhitung selesai.
  const doneCount = checklist.filter(x => x &&
    require('../utils/techSopChecklist').isDone(
      x.done ?? x.checked ?? x.completed ?? x.is_done ??
      x.selesai ?? x.status)).length; // Audit45 #11
  const warranty = ticket.warranty_until
    ? `Garansi sampai: ${ticket.warranty_until}${ticket.warranty_days !== null && ticket.warranty_days !== undefined ? ` (${ticket.warranty_days} hari)` : ''}`
    : 'Garansi: belum dicatat';
  const photoUrl = publicPhotoUrl(afterPhoto);

  const adminLines = [
    '✅ *LAPORAN PENGERJAAN SELESAI*',
    `🎫 Tiket: #${ticket.id} — ${ticket.subject || '-'}`,
    `👤 Pelanggan: ${ticket.customer_name || '-'}${ticket.customer_phone ? ` (${ticket.customer_phone})` : ''}`,
    ticket.customer_address ? `🏠 Alamat: ${ticket.customer_address}` : null,
    ticket.customer_area ? `📍 Area/ODP: ${ticket.customer_area}${ticket.customer_odp_id ? ` / ODP ${ticket.customer_odp_id}` : ''}` : null,
    `🛠️ Teknisi: ${ticketGreeting.cleanName(techName || ticket.technician_name) || '-'}`,
    `⏰ Selesai: ${String(ticket.completed_at || '').trim() || nowLocal()}`,
    ticket.total_minutes !== null && ticket.total_minutes !== undefined ? `🕒 Total waktu: ${ticket.total_minutes} menit` : null,
    `📝 Catatan: ${ticket.completion_notes || ticket.technician_notes || '-'}`,
    checklist.length ? `☑️ Checklist: ${doneCount}/${checklist.length} selesai` : null,
    materials.length ? `🧰 Bahan: ${materials.map(m => `${m.item_name} x${m.quantity}${m.unit ? ' ' + m.unit : ''}`).join(', ')}` : '🧰 Bahan: tidak ada tercatat',
    // Audit 32 #9: pengirim completeTicketCore memakai
    // rxDbm/downMbps, pembaca lama rx_dbm/down_mbps, jadi
    // baris ini tidak pernah muncul. Satu pembaca menerima
    // kedua bentuk + kolom tiket tersimpan.
    (() => {
      const m = completionOpticalSpeed(extra, ticket);
      return m.rxDbm !== null ? `📶 Redaman RX: ${m.rxDbm} dBm` : null;
    })(),
    (() => {
      const m = completionOpticalSpeed(extra, ticket);
      return m.downMbps !== null
        ? `🚀 Speed: unduh ${m.downMbps} Mbps${m.upMbps !== null ? ` / unggah ${m.upMbps} Mbps` : ''}${m.pingMs !== null ? ` / ping ${m.pingMs} ms` : ''}`
        : null;
    })(),
    `🛡️ ${warranty}`,
    ticket.tools_left ? `🔧 Alat tertinggal: ${ticket.tools_left}` : null,
    ticket.receiver_name ? `✍️ Penerima pekerjaan: ${ticket.receiver_name}${Number(ticket.work_accepted) ? ' (pekerjaan diterima)' : ''}` : (ticket.signature_name ? `✍️ Tanda tangan: ${ticket.signature_name}` : null),
    rating ? `⭐ Penilaian pelanggan: ${rating.stars}/5${rating.comment ? ' — ' + rating.comment : ''}` : '⭐ Penilaian: menunggu pelanggan',
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null,
    ...(goodsConfirmation.length
      ? ['📦 Konfirmasi barang:', ...goodsConfirmation.map(g =>
          `• ${g.name} x${g.qty} — kondisi ${g.condition}${g.received ? ', diterima ✔' : ''}`)]
      : [])
  ].filter(Boolean);

  let queued = 0, telegramQueued = 0, whatsappQueued = 0;
  const adminRes = enqueueAdmins({
    dedupeBase: `ticket:${ticket.id}:completed`,
    type: 'ticket_completed_admin',
    message: adminLines.join('\n'),
    imagePath: afterPhoto
  });
  queued += adminRes.queued; telegramQueued += adminRes.telegramQueued;
  // Aplikasi juga langsung (scanner report_done cadangan, dedupe sama).
  try {
    require('./adminNotifyService').notify({
      dedupeKey: `report_done:ticket:${ticket.id}:${ticket.completed_at || 'completed'}`,
      telegramDedupeKey: `tech-notify:ticket:${ticket.id}:completed`,
      // Audit 16: warning (bukan critical alarm) + technicianId
      // pemilik; report_done/ticket_completed satu-satunya
      // pengecualian jam tenang aplikasi (notificationMatrix).
      type: 'report_done', severity: 'warning',
      title: `✅ Laporan pengerjaan selesai #${ticket.id}`,
      body: `${ticket.customer_name || 'Pelanggan'} oleh ${techName || ticket.technician_name || 'teknisi'}: ${ticket.completion_notes || ''}`.trim(),
      speech: `Laporan pengerjaan selesai. Pelanggan ${ticket.customer_name || 'tanpa nama'}.`,
      payload: { ticketId: ticket.id,
        technicianId: Number(ticket.technician_id) || null,
        technicianName: techName || ticket.technician_name || '' }
    });
  } catch (_) {}
  // WA admin + pelanggan/user (Imam 23 Des), Telegram di atas tetap.
  const customerDetail = [
    `🎫 Tiket: #${ticket.id} — ${ticket.subject || '-'}`,
    `🛠️ Teknisi: ${ticketGreeting.cleanName(techName || ticket.technician_name) || '-'}`,
    `⏰ Selesai: ${String(ticket.completed_at || '').trim() || nowLocal()}`,
    ticket.completion_notes || ticket.technician_notes ? `📝 Catatan: ${ticket.completion_notes || ticket.technician_notes}` : null,
    `🛡️ ${warranty}`,
    ticket.receiver_name ? `✍️ Diterima oleh: ${ticket.receiver_name}` : null,
    ...(goodsConfirmation.length
      ? ['📦 Barang diterima:', ...goodsConfirmation.map(g =>
          `• ${g.name} x${g.qty} — kondisi ${g.condition}`)]
      : []),
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null
  ].filter(x => x !== null).join('\n');
  const customerMessage = ticketCustomerMessage(
    'whatsapp_ticket_completed_message', {
      nama: ticket.customer_name || '', tiket: ticket.id,
      subjek: ticket.subject || '-', teknisi: ticketGreeting.cleanName(techName || ticket.technician_name) || '-',
      status: 'Selesai', rincian: customerDetail
    });
  try {
    const waRes = enqueueTicketCompletedWhatsApp({
      ticket, adminMessage: adminLines.join('\n'),
      customerMessage, imagePath: afterPhoto
    });
    whatsappQueued += waRes.whatsappQueued;
    queued += waRes.whatsappQueued;
  } catch (e) {
    logger.warn('[TechWA] WA laporan teknisi selesai gagal antre: ' + e.message);
  }
  return { queued, telegramQueued, whatsappQueued };
}

const TICKET_STATUS_LABEL = { open: 'Belum ditangani', in_progress: 'Sedang dikerjakan',
  pending: 'Menunggu', resolved: 'Selesai', done: 'Selesai',
  completed: 'Selesai', selesai: 'Selesai',
  closed: 'Ditutup', ditutup: 'Ditutup' };
/** Perubahan status tiket (selain selesai yang punya laporan detail):
 * WA admin + WA pelanggan pemilik tiket + Telegram + aplikasi
 * (Imam 23 Des), satu pintu antrean + waGuard. */
function notifyTicketStatusChanged({ ticketId, fromStatus, toStatus, actorName }) {
  const from = String(fromStatus || '').toLowerCase();
  const to = String(toStatus || '').toLowerCase();
  if (!ticketId || !to || from === to || to === 'resolved' || to === 'closed') return { queued: 0 };
  let t = null;
  try {
    t = db.prepare(`SELECT t.id, t.subject, t.status, t.updated_at, t.technician_id,
        c.name AS customer_name, c.phone AS customer_phone, tech.name AS technician_name
      FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id
      LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.id=?`).get(ticketId);
  } catch (_) {}
  const stamp = String(t?.updated_at || nowLocal()).replace(/\D/g, '');
  const label = TICKET_STATUS_LABEL[to] || to;
  const text = `🎫 *STATUS TIKET BERUBAH*\n\n🎫 *Tiket:* #${ticketId} — ${t?.subject || '-'}\n👤 *Pelanggan:* ${t?.customer_name || '-'}\n🛠️ *Teknisi:* ${t?.technician_name || 'belum diambil'}\n📌 *Status:* ${TICKET_STATUS_LABEL[from] || from || '-'} → ${label}${actorName ? `\n👤 *Oleh:* ${actorName}` : ''}`;
  try {
    const created = require('./adminNotifyService').notify({
      dedupeKey: `ticket_status:${ticketId}:${from}:${to}:${stamp}`,
      telegramDedupeKey: `ticket-status:${ticketId}:${from}:${to}:${stamp}`,
      type: 'ticket_status', severity: 'info', immediate: true,
      title: `🎫 Tiket #${ticketId}: ${label}`,
      body: `${t?.customer_name || 'Pelanggan'}: ${t?.subject || '-'} (${label}).`,
      speech: `Status tiket ${ticketId} berubah menjadi ${label}.`,
      // Audit 16 #4: pemilik eksplisit; pool HANYA bila query
      // membuktikan technician_id kosong (belum diambil).
      // Query gagal (t null) = gagal tertutup, bukan pool.
      payload: { ticketId: Number(ticketId), fromStatus: from, toStatus: to,
        technicianId: Number(t?.technician_id) || null,
        technicianName: t?.technician_name || '',
        ticketPool: Boolean(t && !Number(t.technician_id)) },
      telegramText: text
    });
    const dedupeBase = `ticket-status:${ticketId}:${from}:${to}:${stamp}`;
    const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_status_admin', message: text });
    const customerText = ticketCustomerMessage(
      'whatsapp_ticket_status_message', {
        nama: t?.customer_name || '', tiket: ticketId,
        subjek: t?.subject || '-',
        status: ticketGreeting.customerStatusLabel(to),
        teknisi: t?.technician_name || '-',
        rincian: t?.technician_name ? `🛠️ Teknisi: ${ticketGreeting.cleanName(t.technician_name)}` : ''
      });
    const waCustomer = enqueueWhatsAppCustomer({
      dedupeBase, phone: t?.customer_phone, type: 'ticket_status_customer', message: customerText });
    const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
    return { queued: (created ? 1 : 0) + whatsappQueued,
      telegramQueued: created ? 1 : 0, whatsappQueued,
      adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
  } catch (e) {
    logger.warn('[TechWA] status tiket gagal antre: ' + e.message);
    return { queued: 0, whatsappQueued: 0 };
  }
}

function notifyEmergency({ groupId, title, message, area, odpId, created, targetCustomers, techName, cause, latitude, longitude, reporterPhone }) {
  const hasGps = latitude !== null && latitude !== undefined && longitude !== null && longitude !== undefined;
  const lines = [
    '🚨 *DARURAT GANGGUAN MASSAL*',
    `📌 ${title}`,
    cause ? `⚠️ Penyebab: ${cause}` : null,
    `📝 ${String(message || '').slice(0, 1000)}`,
    area ? `📍 Area: ${area}` : null,
    odpId ? `🔌 ODP: ${odpId}` : null,
    hasGps ? `📡 GPS pelapor: ${latitude}, ${longitude}` : null,
    hasGps ? `🗺️ ${mapsLink(latitude, longitude)}` : null,
    `🎫 Tiket dibuat: ${created} dari ${targetCustomers} pelanggan sasaran`,
    `🛠️ Dilaporkan: ${techName || 'Teknisi'}`,
    `⏰ ${nowLocal()}`,
    'Mohon admin + teknisi segera tindak lanjuti.'
  ].filter(Boolean);
  const text = lines.join('\n');
  // Darurat internal: satu pesan Telegram chat admin + notifikasi
  // aplikasi Admin/Teknisi. Tidak WA per nomor admin/teknisi lagi.
  const r = telegramEnqueue({
    dedupeKey: `emergency:${groupId}`, type: 'emergency',
    message: text, severity: 'critical'
  });
  let chatCount = 0;
  try { chatCount = require('../utils/telegramGuard').status().chatCount; } catch (_) {}
  return { recipients: chatCount, queued: r.telegramQueued,
    telegramQueued: r.telegramQueued, whatsappQueued: 0 };
}

function notifyDailyReport({ techId, techName, report, stats, revision = false }) {
  if (!report) return { queued: 0 };
  const hash = crypto.createHash('sha256')
    .update(String(report.summary || '') + '|' + String(report.obstacles || '') + '|' + String(report.plan_tomorrow || ''))
    .digest('hex').slice(0, 12);
  if (revision) {
    // Audit 17 #8: revisi laporan harian hanya riwayat aplikasi.
    // WA/Telegram tidak dikirim ulang untuk edit/backdate; dedupe
    // riwayat per laporan+isi revisi agar retry tidak menumpuk.
    try {
      require('./adminNotifyService').notify({
        dedupeKey: `daily_report_revision:${report.id || (techId + ':' + report.report_date)}:${hash}`,
        telegram: false,
        type: 'daily_report', severity: 'info',
        title: `📋 Revisi laporan harian: ${techName || 'Teknisi'}`,
        body: `${report.report_date}: ${String(report.summary || '').slice(0, 200)}`,
        speech: '',
        payload: { technicianId: techId, reportDate: report.report_date, revision: true }
      });
    } catch (_) {}
    return { queued: 0, telegramQueued: 0, whatsappQueued: 0, revision: true, historyOnly: true };
  }
  const lines = [
    '📋 *LAPORAN KEGIATAN HARIAN TEKNISI*',
    `👤 ${techName || 'Teknisi'} — ${report.report_date}`,
    stats ? `✅ Selesai: ${stats.ticketsCompleted} • 🔄 Proses: ${stats.ticketsInProgressNow} • 📌 Event: ${stats.events}` : null,
    stats && stats.attendance
      ? `⏰ Absen masuk: ${stats.attendance.check_in_time || '-'}${stats.attendance.check_out_time ? ` • pulang: ${stats.attendance.check_out_time}` : ' • belum pulang'}`
      : '⏰ Absensi hari ini: belum tercatat',
    '',
    String(report.summary || '').slice(0, 3000),
    report.obstacles ? `\n⚠️ Kendala: ${report.obstacles}` : null,
    report.plan_tomorrow ? `🗓️ Rencana besok: ${report.plan_tomorrow}` : null
  ].filter(x => x !== null);
  const message = lines.join('\n');
  // Audit 17 #8: dedupe per laporan+tanggal, BUKAN per isi. Edit
  // isi tidak lagi membuat kunci baru yang mengirim WA/Telegram
  // ulang (revisi jalurnya history-only di atas).
  const dedupeBase = `daily-report:${techId}:${report.report_date}`;
  const tg = enqueueAdmins({ dedupeBase, type: 'daily_report', message });
  const wa = enqueueWhatsAppAdmins({ dedupeBase, type: 'daily_report', message });
  const res = { queued: tg.queued + wa.whatsappQueued, telegramQueued: tg.telegramQueued,
    whatsappQueued: wa.whatsappQueued, recipients: wa.recipients,
    duplicate: tg.duplicate && (wa.duplicate || wa.recipients === 0) };
  try {
    require('./adminNotifyService').notify({
      dedupeKey: report.id ? `daily_report:${report.id}` : `daily_report:${techId}:${report.report_date}`,
      telegramDedupeKey: `tech-notify:daily-report:${techId}:${report.report_date}`,
      type: 'daily_report', severity: 'info',
      title: `📋 Laporan harian: ${techName || 'Teknisi'}`,
      body: `${report.report_date}: ${String(report.summary || '').slice(0, 200)}`,
      speech: `Laporan kegiatan harian teknisi ${techName || ''} sudah masuk.`,
      payload: { technicianId: techId, reportDate: report.report_date }
    });
  } catch (_) {}
  return res;
}


function loadTicketForNotify(ticketId) {
  try {
    return db.prepare(`SELECT t.id, t.subject, t.message, t.status, t.priority,
        t.is_emergency, t.created_at, t.scheduled_at, t.due_at,
        t.technician_id, t.updated_at, t.category,
        c.name AS customer_name, c.phone AS customer_phone,
        c.address AS customer_address, c.area AS customer_area,
        tech.name AS technician_name
      FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id
      LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.id=?`).get(Number(ticketId));
  } catch (_) {
    // Skema lama tanpa updated_at/category: kabar lama tetap jalan.
    try {
      return db.prepare(`SELECT t.id, t.subject, t.message, t.status, t.priority,
          t.is_emergency, t.created_at, t.scheduled_at, t.due_at,
          t.technician_id, NULL AS updated_at, NULL AS category,
          c.name AS customer_name, c.phone AS customer_phone,
          c.address AS customer_address, c.area AS customer_area,
          tech.name AS technician_name
        FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id
        LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.id=?`)
        .get(Number(ticketId));
    } catch (_) { return null; }
  }
}

/**
 * Tiket baru (Imam 23 Des): WA admin + WA pelanggan pemilik tiket.
 * Telegram + aplikasi dibuat pemanggil (adminNotify ticket_new,
 * dedupe sama) agar isi/sumbernya utuh; fungsi ini hanya WA agar
 * scanner cadangan tidak dobel. Tiket darurat massal dilewati:
 * definisi darurat = Telegram + aplikasi saja. notifyCustomer
 * false untuk tiket dari bot WA (pelanggan sudah dibalas langsung
 * bot, WA konfirmasi kedua = spam) dan catatan admin.
 */
function notifyTicketNew({ ticketId, source = '', notifyCustomer = true } = {}) {
  const t = loadTicketForNotify(ticketId);
  if (!t) return { queued: 0, whatsappQueued: 0 };
  if (t.is_emergency) return { queued: 0, whatsappQueued: 0, emergency: true };
  const label = TICKET_STATUS_LABEL[String(t.status || '').trim().toLowerCase()] || t.status || '-';
  const customerLabel = ticketGreeting.customerStatusLabel(t.status);
  const adminText = [
    '🎫 *TIKET BARU*',
    `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
    `👤 Pelanggan: ${t.customer_name || 'Tugas umum'}${t.customer_phone ? ` (${t.customer_phone})` : ''}`,
    t.customer_address ? `🏠 Alamat: ${t.customer_address}` : null,
    t.customer_area ? `📍 Area: ${t.customer_area}` : null,
    `🛠️ Teknisi: ${ticketGreeting.cleanName(t.technician_name) || 'belum ditugaskan'}`,
    `📌 Status: ${label}${t.priority ? ` • Prioritas: ${t.priority}` : ''}`,
    t.message ? `💬 Pesan: ${String(t.message).slice(0, 1000)}` : null,
    source ? `📥 Sumber: ${source}` : null,
    'Silakan cek di panel Admin/Teknisi untuk menindaklanjuti.'
  ].filter(Boolean).join('\n');
  const dedupeBase = `ticket-new:${t.id}`;
  const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_new_admin', message: adminText });
  let waCustomer = { whatsappQueued: 0 };
  if (notifyCustomer && t.customer_phone) {
    const customerText = ticketCustomerMessage(
      'whatsapp_ticket_new_message', {
        nama: t.customer_name || '', tiket: t.id,
        subjek: t.subject || '-', status: customerLabel,
        teknisi: ticketGreeting.cleanName(t.technician_name) || 'menunggu penugasan admin'
      }, { apology: true });
    waCustomer = enqueueWhatsAppCustomer({
      dedupeBase, phone: t.customer_phone, type: 'ticket_new_customer', message: customerText });
  }
  const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
  return { queued: whatsappQueued, whatsappQueued,
    adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
}

/** Penugasan teknisi: WA admin + WA pelanggan; Telegram +
 * aplikasi dibuat pemanggil (ticket_assigned). */
/**
 * Audit36 #7: versi penugasan persisten per tiket. Dulu
 * dedupe ticket:assigned:<id>:<teknisi> membuat penugasan
 * ulang A->B->A tidak pernah terkirim lagi ke A/admin/
 * pelanggan. Versi naik HANYA pada perubahan penugasan
 * nyata (previous != baru, dinyatakan pemanggil yang tahu
 * penugasan lama); retry penugasan yang sama memakai versi
 * yang sama sehingga dedupe tetap anti-dobel.
 */
function claimAssignmentVersion(ticketId, previousTechnicianId,
    technicianId) {
  ensureTable();
  db.prepare(`CREATE TABLE IF NOT EXISTS tech_ticket_assignment_versions (
    ticket_id INTEGER PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 0,
    technician_id INTEGER,
    updated_at DATETIME DEFAULT (NOW_LOCAL()))`).run();
  const tid = Number(ticketId);
  const prev = previousTechnicianId === null ||
    previousTechnicianId === undefined || previousTechnicianId === ''
    ? null : Number(previousTechnicianId);
  const next = technicianId === null || technicianId === undefined ||
    technicianId === '' ? null : Number(technicianId);
  const row = db.prepare(
    'SELECT version, technician_id FROM tech_ticket_assignment_versions WHERE ticket_id = ?'
  ).get(tid);
  if (!row) {
    db.prepare(`INSERT INTO tech_ticket_assignment_versions
      (ticket_id, version, technician_id) VALUES (?, 1, ?)`)
      .run(tid, next);
    return 1;
  }
  if (prev === next) return Number(row.version) || 1;
  const version = (Number(row.version) || 0) + 1;
  db.prepare(`UPDATE tech_ticket_assignment_versions
    SET version = ?, technician_id = ?, updated_at = NOW_LOCAL()
    WHERE ticket_id = ?`).run(version, next, tid);
  return version;
}

function notifyTicketAssigned({ ticketId, technicianId = null, techName = '',
    previousTechnicianId = undefined, assignmentVersion = null } = {}) {
  const t = loadTicketForNotify(ticketId);
  if (!t || t.is_emergency) return { queued: 0, whatsappQueued: 0 };
  const name = ticketGreeting.cleanName(techName || t.technician_name) || 'Teknisi';
  const version36 = Number.isInteger(Number(assignmentVersion)) &&
      Number(assignmentVersion) > 0
    ? Number(assignmentVersion)
    : claimAssignmentVersion(t.id,
        previousTechnicianId === undefined
          ? technicianId : previousTechnicianId, technicianId);
  const dedupeBase = `ticket:assigned:${t.id}:${technicianId || name}:v${version36}`;
  const adminText = [
    '📌 *PENUGASAN TIKET*',
    `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
    `🛠️ Teknisi: ${name}`,
    `👤 Pelanggan: ${t.customer_name || 'Tugas umum'}${t.customer_phone ? ` (${t.customer_phone})` : ''}`,
    t.customer_address ? `🏠 Alamat: ${t.customer_address}` : null,
    `📌 Status: ${TICKET_STATUS_LABEL[String(t.status || '').trim().toLowerCase()] || t.status || '-'}`
  ].filter(Boolean).join('\n');
  const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_assigned_admin', message: adminText });
  let waCustomer = { whatsappQueued: 0 };
  if (t.customer_phone) {
    waCustomer = enqueueWhatsAppCustomer({
      dedupeBase, phone: t.customer_phone, type: 'ticket_assigned_customer',
      message: ticketCustomerMessage(
        'whatsapp_ticket_assigned_message', {
          nama: t.customer_name || '', tiket: t.id,
          subjek: t.subject || '-', teknisi: name,
          status: ticketGreeting.customerStatusLabel(t.status)
        }) });
  }
  const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
  return { queued: whatsappQueued, whatsappQueued,
    assignmentVersion: version36,
    adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
}


/**
 * Kabar ke teknisi terdampak (APK v187): batal, dilepas ke
 * pool, diganti teknisi lain, prioritas/jadwal berubah, tugas
 * dibuka lagi, sesi absen zombie. Kanal aplikasi + Telegram
 * lewat matriks notifikasi (pemilik eksplisit, gagal tertutup
 * untuk teknisi lain), BUKAN WA per teknisi (anti-banned sama
 * penugasan). Tepat sekali per kejadian: dedupeKey per
 * tiket+teknisi+versi/cap perubahan; retry simpan yang sama
 * tidak mengantre ulang.
 */
function notifyTechImpact({ dedupeKey, type, title, body, speech,
    ticketId, technicianId, extraPayload = {}, severity = 'warning' }) {
  const techId = Number(technicianId) || null;
  if (!techId) return { queued: 0 };
  const created = require('./adminNotifyService').notify({
    dedupeKey, telegramDedupeKey: dedupeKey,
    type, severity, immediate: true, title, body, speech,
    payload: { ticketId: ticketId ? Number(ticketId) : null,
      technicianId: techId, ...extraPayload }
  });
  return { queued: created ? 1 : 0, duplicate: !created };
}
function notifyTicketCancelled({ ticketId, technicianId, reason = '' } = {}) {
  const t = loadTicketForNotify(ticketId);
  const techId = Number(technicianId) || Number(t && t.technician_id) || null;
  if (!t || !techId) return { queued: 0 };
  return notifyTechImpact({
    dedupeKey: `ticket_cancelled:${t.id}:${techId}`,
    type: 'ticket_cancelled',
    title: `🚫 Tugas #${t.id} dibatalkan`,
    body: `${t.subject || 'Tugas'} dibatalkan admin${reason ? ': ' + String(reason).slice(0, 200) : ''}. Tugas ini tidak perlu dikerjakan lagi.`,
    speech: `Tugas nomor ${t.id} dibatalkan admin. Tidak perlu dikerjakan lagi.`,
    ticketId: t.id, technicianId: techId
  });
}
function notifyTicketUnassigned({ ticketId, previousTechnicianId,
    assignmentVersion = null, releasedToPool = false } = {}) {
  const t = loadTicketForNotify(ticketId);
  const prevId = Number(previousTechnicianId) || null;
  if (!t || !prevId) return { queued: 0 };
  const version = Number(assignmentVersion) > 0
    ? Number(assignmentVersion)
    : claimAssignmentVersion(t.id, prevId, t.technician_id || null);
  const old = notifyTechImpact({
    dedupeKey: `ticket_unassigned:${t.id}:${prevId}:v${version}`,
    type: 'ticket_unassigned',
    title: releasedToPool
      ? `↩️ Tugas #${t.id} dilepas ke pool`
      : `↩️ Tugas #${t.id} dialihkan dari Anda`,
    body: releasedToPool
      ? `${t.subject || 'Tugas'} dilepas admin ke pool tugas terbuka. Anda tidak lagi wajib mengerjakannya.`
      : `${t.subject || 'Tugas'} dialihkan admin ke teknisi lain. Anda tidak lagi wajib mengerjakannya.`,
    speech: `Tugas nomor ${t.id} ${releasedToPool ? 'dilepas ke pool' : 'dialihkan ke teknisi lain'}.`,
    ticketId: t.id, technicianId: prevId,
    extraPayload: { assignmentVersion: version, ticketPool: releasedToPool }
  });
  let pool = { queued: 0 };
  if (releasedToPool) {
    // Pool perlu tahu ada tugas terbuka baru; satu kabar pool
    // per pelepasan (versi penugasan), bukan per teknisi.
    try {
      const created = require('./adminNotifyService').notify({
        dedupeKey: `ticket_pool:${t.id}:v${version}`,
        telegramDedupeKey: `ticket_pool:${t.id}:v${version}`,
        type: 'ticket_new', severity: 'warning', immediate: true,
        title: `🎫 Tugas pool terbuka #${t.id}`,
        body: `${t.customer_name || 'Tugas umum'}: ${t.subject || ''} — belum ada teknisi, silakan ambil di aplikasi.`,
        speech: `Tugas pool nomor ${t.id} terbuka dan belum ada teknisi.`,
        payload: { ticketId: t.id, ticketPool: true,
          assignmentVersion: version }
      });
      pool = { queued: created ? 1 : 0 };
    } catch (_) {}
  }
  return { queued: old.queued + pool.queued, assignmentVersion: version };
}
function notifyTicketPriorityScheduleChanged({ ticketId, technicianId,
    priorityChanged = false, scheduleChanged = false,
    fromPriority = '', toPriority = '',
    fromScheduledAt = null, toScheduledAt = null } = {}) {
  const t = loadTicketForNotify(ticketId);
  const techId = Number(technicianId) || Number(t && t.technician_id) || null;
  if (!t || !techId || (!priorityChanged && !scheduleChanged)) {
    return { queued: 0 };
  }
  const stamp = String(t.updated_at || nowLocal()).replace(/\D/g, '');
  const sop = require('../utils/techTaskSop');
  const parts = [];
  if (priorityChanged) {
    parts.push(`prioritas ${sop.priorityLabel(fromPriority)} → ${sop.priorityLabel(toPriority || t.priority)}`);
  }
  if (scheduleChanged) {
    parts.push(`jadwal ${fromScheduledAt || 'belum dijadwalkan'} → ${toScheduledAt || t.scheduled_at || 'belum dijadwalkan'}`);
  }
  const type = priorityChanged && scheduleChanged
    ? 'ticket_schedule_changed'
    : priorityChanged ? 'ticket_priority_changed' : 'ticket_schedule_changed';
  return notifyTechImpact({
    dedupeKey: `${type}:${t.id}:${techId}:${stamp}:` +
      `${priorityChanged ? 'p' + (toPriority || t.priority || '') : ''}` +
      `${scheduleChanged ? 's' + String(toScheduledAt || t.scheduled_at || '').replace(/\D/g, '') : ''}`,
    type, severity: 'info',
    title: `🗓️ Tugas #${t.id} berubah: ${parts.join(', ')}`,
    body: `${t.subject || 'Tugas'}: ${parts.join('; ')}.`,
    speech: `Tugas nomor ${t.id} berubah, ${parts.join(', ')}.`,
    ticketId: t.id, technicianId: techId,
    extraPayload: { priority: t.priority || null,
      scheduledAt: t.scheduled_at || null }
  });
}
function notifyTicketReopened({ ticketId, technicianId, reason = '' } = {}) {
  const t = loadTicketForNotify(ticketId);
  const techId = Number(technicianId) || Number(t && t.technician_id) || null;
  if (!t || !techId) return { queued: 0 };
  const stamp = String(t.updated_at || nowLocal()).replace(/\D/g, '');
  return notifyTechImpact({
    dedupeKey: `ticket_reopened:${t.id}:${techId}:${stamp}`,
    type: 'ticket_reopened',
    title: `🔁 Tugas #${t.id} dibuka lagi`,
    body: `${t.subject || 'Tugas'} dibuka lagi oleh admin${reason ? ': ' + String(reason).slice(0, 200) : ''}. Checklist wajib dicentang ulang; bahan lama yang sama tidak dipotong lagi.`,
    speech: `Tugas nomor ${t.id} dibuka lagi oleh admin.`,
    ticketId: t.id, technicianId: techId
  });
}
function notifyAttendanceZombie({ technicianId, techName = '',
    sessionDate = '' } = {}) {
  const techId = Number(technicianId) || null;
  if (!techId || !sessionDate) return { queued: 0 };
  return notifyTechImpact({
    dedupeKey: `attendance_zombie:${techId}:${sessionDate}`,
    type: 'attendance_zombie', severity: 'warning',
    title: `⏰ Absen lupa pulang: ${techName || 'Teknisi'}`,
    body: `Sesi absen masuk ${sessionDate} belum absen pulang dan tidak berlaku hari ini. Tugas terkunci: absen pulang dulu menutup sesi itu, lalu absen masuk baru.`,
    speech: `Absen masuk tanggal ${sessionDate} belum pulang. Tugas terkunci sampai absen pulang lalu masuk lagi.`,
    ticketId: null, technicianId: techId,
    extraPayload: { sessionDate, employeeType: 'technician',
      employeeId: techId }
  });
}

/**
 * Pendaftaran baru online (Imam 23 Des): WA admin + WA pendaftar.
 * Telegram + aplikasi dibuat pemanggil (customer_new). Scanner
 * cadangan hanya untuk pendaftar online (notes penanda), bukan
 * semua pelanggan baru buatan admin/impor.
 */
function notifyNewRegistration({ customerId = null, name, phone, address = '',
    packageName = '', lat = '', lng = '' } = {}) {
  const dedupeBase = customerId ? `registration:${customerId}`
    : `registration:phone:${normalizePhone(phone)}`;
  const mapLine = (lat && lng)
    ? `\n🗺️ *Lokasi:* https://maps.google.com/?q=${encodeURIComponent(lat)},${encodeURIComponent(lng)}` : '';
  const adminText = `🔔 *PENDAFTARAN BARU - PERLU SURVEI*\n\nAda calon pelanggan baru yang mendaftar via web:\n\n👤 *Nama:* ${name || '-'}\n📞 *WA:* ${phone || '-'}\n📍 *Alamat:* ${address || '-'}\n📦 *Paket:* ${packageName || 'Tidak diketahui'}${mapLine}\n\nSilakan cek di panel Admin, koordinasi jadwal survei teknisi.`;
  const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'registration_admin', message: adminText });
  const registrantText = require('./whatsappService')
    .renderCustomerTemplateMessage('whatsapp_registration_message', {
      nama: name || '', paket: packageName || '-',
      alamat: address || '-' });
  const waCustomer = enqueueWhatsAppCustomer({
    dedupeBase, phone, type: 'registration_customer', message: registrantText });
  const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
  return { queued: whatsappQueued, whatsappQueued,
    adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
}

/** Tiket terlambat: WA admin + Telegram + aplikasi, sekali per tiket per tanggal jatuh tempo (darurat: Telegram + aplikasi saja). */
function scanOverdue() {
  ensureTable();
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT t.id, t.subject, t.priority, t.due_at, t.status, t.is_emergency, t.technician_id,
             c.name AS customer_name, c.phone AS customer_phone, c.area AS customer_area,
             tech.name AS technician_name,
             CAST((julianday(NOW_LOCAL()) - julianday(t.due_at)) * 24 * 60 AS INTEGER) AS overdue_minutes
      FROM tickets t
      LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE LOWER(TRIM(COALESCE(t.status,''))) NOT IN ('resolved','closed','done','completed','selesai','ditutup','cancelled','canceled','batal')
        AND t.due_at IS NOT NULL AND t.due_at < NOW_LOCAL()
      ORDER BY t.due_at ASC LIMIT 100
    `).all();
  } catch (e) {
    logger.warn('[TechWA] scan terlambat gagal: ' + e.message);
    return { scanned: 0, queued: 0 };
  }
  let queued = 0, whatsappQueued = 0;
  for (const t of rows) {
    // Anti ledakan sesudah restart/WA pulih: maks 10 antrean baru
    // per scan, sisanya scan berikutnya (dedupe menjaga tidak dobel).
    if (queued >= 10) break;
    const mins = Number(t.overdue_minutes || 0);
    const late = mins >= 1440 ? `${Math.floor(mins / 1440)} hari ${Math.floor((mins % 1440) / 60)} jam`
      : mins >= 60 ? `${Math.floor(mins / 60)} jam ${mins % 60} menit` : `${mins} menit`;
    const lines = [
      '⏰ *TIKET TERLAMBAT*',
      `🎫 #${t.id} — ${t.subject || '-'}`,
      `👤 Pelanggan: ${t.customer_name || '-'}${t.customer_area ? ` (${t.customer_area})` : ''}`,
      `🛠️ Teknisi: ${t.technician_name || 'belum diambil'}`,
      `📌 Prioritas: ${t.priority || 'normal'} • Status: ${t.status}`,
      `⌛ Jatuh tempo: ${t.due_at} (terlambat ${late})`
    ];
    const overdueBase = `ticket:${t.id}:overdue:${String(t.due_at).replace(/\D/g, '')}`;
    queued += enqueueAdmins({
      dedupeBase: overdueBase,
      type: 'ticket_overdue',
      message: lines.join('\n')
    }).queued;
    // WA admin tiket terlambat (Imam 23 Des); tiket darurat massal
    // tetap Telegram + aplikasi saja (definisi darurat).
    if (!t.is_emergency) {
      whatsappQueued += enqueueWhatsAppAdmins({
        dedupeBase: overdueBase, type: 'ticket_overdue', message: lines.join('\n')
      }).whatsappQueued;
    }
    try {
      require('./adminNotifyService').notify({
        dedupeKey: `ticket_overdue:${t.id}:${String(t.due_at).replace(/\D/g, '')}`,
        telegramDedupeKey: 'tech-notify:' + overdueBase,
        type: 'ticket_overdue', severity: 'warning',
        title: `⏰ Tiket terlambat #${t.id}`,
        body: `${t.customer_name || 'Pelanggan'}: ${t.subject || '-'} terlambat ${late}, teknisi ${t.technician_name || 'belum diambil'}.`,
        speech: `Tiket ${t.id} terlambat ${late}. Mohon segera ditindaklanjuti.`,
        payload: { ticketId: t.id,
          technicianId: Number(t.technician_id) || null,
          technicianName: t.technician_name || '',
          ticketPool: !Number(t.technician_id) },
        telegramText: lines.join('\n')
      });
    } catch (_) {}
  }
  return { scanned: rows.length, queued, whatsappQueued };
}

/**
 * Pengingat tiket belum selesai >4 jam: Telegram + aplikasi
 * (teknisi penanggung jawab lewat notifikasi aplikasi, kasir
 * tidak ikut), sekali per tier eskalasi (4/8/24 jam, lalu tiap
 * 24 jam). WA admin HANYA tiket >1 hari (tier >=24 jam),
 * 1x per tiket per hari (dedupe tanggal WIB) — darurat/monitoring
 * WA Imam 23 Des. Grup darurat massal Telegram + aplikasi saja.
 */
function scanTicketAgeReminders() {
  ensureTable();
  let groups = [];
  try {
    groups = ticketAge.groupStaleTickets(ticketAge.listStaleTickets(db));
  } catch (e) {
    logger.warn('[TechWA] scan tiket >4 jam gagal: ' + e.message);
    return { scanned: 0, queued: 0 };
  }
  let queued = 0, whatsappQueued = 0;
  for (const g of groups) {
    if (queued >= 10) break;
    const first = g.tickets[0];
    // Tier 4 jam: bila Telegram "tiket terlambat" (jatuh tempo) untuk tiket ini
    // sudah terkirim/terantre, jangan dobel di jam yang sama. Eskalasi
    // 8/24 jam tetap dikirim agar tiket yang menggantung terus diingatkan.
    if (!g.isEmergencyGroup && g.tierHours === 4) {
      try {
        const overdueSent = db.prepare(
          "SELECT 1 FROM tech_wa_notifications WHERE dedupe_key LIKE ? LIMIT 1"
        ).get(`ticket:${first.id}:overdue:%`) || (() => {
          try {
            require('../utils/telegramGuard').purgeStale();
            return db.prepare(
              "SELECT 1 FROM telegram_notifications WHERE dedupe_key LIKE ? LIMIT 1"
            ).get(`tech-notify:ticket:${first.id}:overdue:%`);
          } catch (_) { return null; }
        })();
        if (overdueSent) continue;
      } catch (_) {}
    }
    const ageLabel = ticketAge.formatAge(g.ageMinutes);
    const techNames = [...new Set(g.tickets.map(t => t.technician_name).filter(Boolean))];
    let lines;
    if (g.isEmergencyGroup) {
      const names = g.tickets.map(t => t.customer_name).filter(Boolean).slice(0, 5).join(', ');
      lines = [
        '🚨 *DARURAT MASSAL BELUM SELESAI*',
        `⏰ Sudah ${ageLabel} belum selesai (${g.tickets.length} tiket)`,
        `📌 ${g.subject || 'Gangguan massal'}`,
        names ? `👤 Pelanggan: ${names}${g.tickets.length > 5 ? ', …' : ''}` : null,
        `🛠️ Teknisi: ${techNames.join(', ') || 'belum diambil'}`,
        'Mohon admin + teknisi segera tindak lanjuti.'
      ];
    } else {
      lines = [
        '⏰ *PENGINGAT TIKET BELUM SELESAI*',
        `🎫 #${first.id} — ${first.subject || '-'}`,
        `👤 Pelanggan: ${first.customer_name || '-'}${first.customer_area ? ` (${first.customer_area})` : ''}`,
        `🛠️ Teknisi: ${first.technician_name || 'belum diambil — mohon admin tugaskan'}`,
        `📌 Prioritas: ${first.priority || 'normal'} • Status: ${first.status}`,
        `⌛ Dibuat: ${first.created_at} (sudah ${ageLabel} belum selesai)`,
        first.due_at ? `🎯 Jatuh tempo: ${first.due_at}` : null
      ];
    }
    const message = lines.filter(Boolean).join('\n');
    const base = ticketAge.dedupeBase(g);
    queued += enqueueAdmins({ dedupeBase: base, type: 'ticket_age_reminder', message }).queued;
    if (!g.isEmergencyGroup && Number(g.tierHours) >= 24) {
      const dayWib = String(nowLocal()).slice(0, 10);
      whatsappQueued += enqueueWhatsAppAdmins({
        dedupeBase: `ticket-age-wa:${first.id}:${dayWib}`,
        type: 'ticket_age_reminder', tierHours: Number(g.tierHours), message }).whatsappQueued;
    }
  }
  return { scanned: groups.length, queued, whatsappQueued };
}

/**
 * Teguran tiket belum dikerjakan (Imam 31 Des 2026): tiket sudah
 * ditugaskan ke teknisi itu tetapi belum diambil/dikerjakan
 * >= 1 jam -> bunyi keras popup aplikasi + WA teknisi yang sama,
 * berulang tiap 1 jam di jam kerja 07.00-21.00 WIB sampai status
 * berubah dikerjakan/selesai. Jam tenang tidak ditegur; lanjut
 * 07.00 (tier jam menunggu saat itu, tepat sekali per jam).
 * Lewat 2 jam belum bergerak: admin dikabari WA + aplikasi
 * berulang tiap jam selama belum bergerak (paket teknisi
 * 2027-01-01; dulu sekali lalu senyap). Awal menunggu dihitung
 * sejak teknisi absen sah (ticketAgeReminder), bukan tiket dibuat.
 * Anti-spam: dedupe per tiket+teknisi+awal+tier jam untuk popup
 * dan WA; scan ulang 5 menit tidak dobel.
 */
function scanTicketIdleReprimands(now = Date.now()) {
  ensureTable();
  if (!matrix.isTechWorkHours(now)) {
    return { scanned: 0, queued: 0, whatsappQueued: 0, adminQueued: 0, quiet: true };
  }
  let rows = [];
  try {
    rows = ticketAge.listIdleAssignedTickets(db);
  } catch (e) {
    logger.warn('[TechWA] scan teguran tiket belum dikerjakan gagal: ' + e.message);
    return { scanned: 0, queued: 0, whatsappQueued: 0, adminQueued: 0 };
  }
  let queued = 0, whatsappQueued = 0, adminQueued = 0;
  for (const t of rows) {
    // Anti ledakan sesudah restart: maks 10 teguran baru per scan,
    // sisanya scan 5 menit berikut (dedupe menjaga tidak dobel).
    if (queued >= 10) break;
    const waitLabel = ticketAge.formatAge(t.wait_minutes);
    const techName = String(t.technician_name || 'Teknisi').trim();
    // Teks benar per jenis (anomali 31 Des): tugas umum bukan
    // "tiket pelanggan Tugas Umum" dan tidak ada pelanggan
    // yang menunggu.
    const isConsumer = require('../utils/techTaskSop')
      .isConsumerTicket(t);
    const customer = t.customer_name || 'pelanggan';
    const title = `🚨 TEGURAN: ${isConsumer ? 'Tiket' : 'Tugas umum'} #${t.id} belum dikerjakan ${waitLabel}`;
    const body = isConsumer ? [
      `Kak ${techName}, tiket #${t.id} pelanggan ${customer}` +
        `${t.customer_area ? ` (${t.customer_area})` : ''} — ${t.subject || '-'}` +
        ` sudah ${waitLabel} ditugaskan ke Kakak tetapi belum dikerjakan.`,
      'Pelanggan menunggu. Segera buka aplikasi teknisi dan kerjakan tiket ini sekarang.',
      'Teguran ini berulang tiap 1 jam di jam kerja sampai tiket dikerjakan.'
    ].join('\n') : [
      `Kak ${techName}, tugas umum #${t.id} — ${t.subject || '-'}` +
        ` sudah ${waitLabel} ditugaskan ke Kakak tetapi belum dikerjakan.`,
      'Segera buka aplikasi teknisi dan kerjakan tugas umum ini sekarang.',
      'Teguran ini berulang tiap 1 jam di jam kerja sampai tugas dikerjakan.'
    ].join('\n');
    const speech = isConsumer
      ? `Teguran keras. Kak ${techName}, tiket pelanggan ${customer} ` +
        `sudah ${waitLabel} belum dikerjakan. Segera kerjakan sekarang.`
      : `Teguran keras. Kak ${techName}, tugas umum ${t.subject || ''} ` +
        `sudah ${waitLabel} belum dikerjakan. Segera kerjakan sekarang.`;
    const base = ticketAge.idleDedupeBase(t);
    let created = false;
    try {
      created = require('./adminNotifyService').notify({
        dedupeKey: base,
        telegramDedupeKey: 'tech-notify:' + base,
        type: 'ticket_idle_reprimand', severity: 'warning', immediate: true,
        title, body, speech,
        payload: { ticketId: t.id, technicianId: Number(t.technician_id),
          technicianName: techName, customerName: customer,
          waitingMinutes: Number(t.wait_minutes) || 0,
          idleTier: Number(t.idleTier) || 0 },
        telegramText: `${title}\n\n${body}`
      });
    } catch (e) {
      logger.warn('[TechWA] popup teguran tiket #' + t.id + ': ' + e.message);
    }
    if (created) queued++;
    // WA teknisi sama persis popup; dedupe WA sendiri menjaga
    // tidak dobel walau popup sudah ada dari scan sebelumnya.
    whatsappQueued += enqueueWhatsAppTechnician({
      dedupeBase: base, phone: t.technician_phone,
      type: 'ticket_idle_reprimand',
      message: `${title}\n\n${body}\n\nSalam, Tim Gobes Net`
    }).whatsappQueued;
    if (Number(t.idleTier) >= 2) {
      // Eskalasi admin per tier jam (2,3,4,...): tidak hanya
      // sekali lalu senyap; dedupe per tier menjaga tepat
      // sekali per jam, sama teguran teknisi.
      const adminBase = `ticket-idle-admin:${t.id}:${t.technician_id}:` +
        String(t.effective_start || t.created_at || '').replace(/\D/g, '') +
        `:${Number(t.idleTier)}h`;
      const adminTitle = `🚨 ${isConsumer ? 'Tiket' : 'Tugas umum'} #${t.id} belum dikerjakan ${waitLabel} oleh ${techName}`;
      const adminBody = (isConsumer
        ? `Pelanggan ${customer}${t.customer_area ? ` (${t.customer_area})` : ''} — `
        : 'Tugas umum — ') +
        `${t.subject || '-'} sudah ${waitLabel} ditugaskan ke ${techName} tetapi belum bergerak. ` +
        'Teknisi sudah ditegur tiap 1 jam (aplikasi + WA). Mohon admin tindak lanjuti.';
      try {
        const adminCreated = require('./adminNotifyService').notify({
          dedupeKey: adminBase,
          telegramDedupeKey: 'tech-notify:' + adminBase,
          type: 'ticket_idle_escalation_admin', severity: 'warning',
          immediate: true, title: adminTitle, body: adminBody,
          speech: isConsumer
            ? `Tiket pelanggan ${customer} belum dikerjakan ${waitLabel} oleh teknisi ${techName}.`
            : `Tugas umum ${t.subject || ''} belum dikerjakan ${waitLabel} oleh teknisi ${techName}.`,
          payload: { ticketId: t.id, technicianId: Number(t.technician_id),
            technicianName: techName, customerName: customer,
            waitingMinutes: Number(t.wait_minutes) || 0,
            idleTier: Number(t.idleTier) || 0 },
          telegramText: `${adminTitle}\n\n${adminBody}`
        });
        if (adminCreated) adminQueued++;
      } catch (_) {}
      adminQueued += enqueueWhatsAppAdmins({
        dedupeBase: adminBase, type: 'ticket_idle_escalation_admin',
        message: `${adminTitle}\n\n${adminBody}`
      }).whatsappQueued;
    }
  }
  return { scanned: rows.length, queued, whatsappQueued, adminQueued };
}

// ── Penjadwal ringan: retry antrean tiap menit, scan terlambat tiap 5 menit ──
let started = false;
function start() {
  if (started) return;
  started = true;
  try { ensureTable(); purgeStaleQueue(); } catch (_) {}
  try { require('../utils/telegramGuard').start(); } catch (_) {}
  const t1 = setInterval(() => { processQueue().catch(() => {}); }, 60 * 1000);
  const t2 = setInterval(() => { try { scanOverdue(); scanTicketAgeReminders(); scanTicketIdleReprimands(); } catch (_) {} }, 5 * 60 * 1000);
  if (t1.unref) t1.unref();
  if (t2.unref) t2.unref();
  // Startup TIDAK scan tiket lama dan TIDAK mengirim antrean lama:
  // purge dulu, scan berkala 5 menit yang berjalan (dedupe + cap
  // per scan), antrean segar saja yang diproses.
  const t0 = setTimeout(() => { try { purgeStaleQueue(); } catch (_) {} processQueue().catch(() => {}); }, 30 * 1000);
  if (t0.unref) t0.unref();
}

module.exports = {
  enqueue, enqueueAdmins, enqueueAdminsAndTechnicians, enqueuePaymentAdmins, enqueuePaymentCustomer, adminPhones, whatsappEnabled, technicianPhones, processQueue, scanOverdue,
  purgeStaleQueue, ensureTable, isAppOnlyEvent, STALE_QUEUE_MINUTES,
  ADMIN_NOTIFY_MAX_AGE_HOURS, CUSTOMER_NOTIFY_MAX_AGE_HOURS,
  CUSTOMER_NOTIFY_TYPES,
  recoverStaleSending, isUncertainSensitive, isUncertainError,
  scanTicketAgeReminders, scanTicketIdleReprimands, enqueueWhatsAppTechnician, start,
  notifyAttendance, notifyTicketCompleted, enqueueTicketCompletedWhatsApp, notifyTicketStatusChanged, notifyEmergency, notifyDailyReport,
  storedGoodsConfirmation, sanitizeGoodsConfirmation,
  enqueueWhatsAppAdmins, enqueueWhatsAppCustomer, notifyTicketNew, notifyTicketAssigned, notifyNewRegistration, claimAssignmentVersion,
  notifyTicketCancelled, notifyTicketUnassigned, notifyTicketPriorityScheduleChanged, notifyTicketReopened, notifyAttendanceZombie,
  __setSenderForTest, __setTelegramSenderForTest, telegramEnqueue,
  _internals: { finalCustomerMessage, defaultSender, normKey, normSql,
    reprimandSendDecision }
};
