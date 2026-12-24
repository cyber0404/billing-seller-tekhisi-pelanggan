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
 * jam tenang/WA pulih, tidak dibuang karena umur.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const ticketAge = require('../utils/ticketAgeReminder');
const matrix = require('../utils/notificationMatrix');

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
  tableReady = true;
}

function nowLocal() {
  try { return db.prepare('SELECT NOW_LOCAL() AS t').get().t; }
  catch (_) { return new Date().toISOString().slice(0, 19).replace('T', ' '); }
}
const STALE_QUEUE_MINUTES = 60;
const APP_ONLY_TYPE = /^(ap_voucher|ont|user_offline|user_online|mass_offline|mass_online|router_down|router_up|pon_|monitoring|network_(outage|recovery))/i;
const APP_ONLY_MESSAGE = /AP VOUCHER (OFFLINE|PULIH)|PERANGKAT OFFLINE|REDAMAN TINGGI|MONITORING ALERT/i;
function isAppOnlyEvent(type, message) {
  return APP_ONLY_TYPE.test(String(type || '')) || APP_ONLY_MESSAGE.test(String(message || ''));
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
  let appOnly = 0, stale = 0, internal = 0;
  try {
    const rows = db.prepare(
      "SELECT id, event_type, message FROM tech_wa_notifications WHERE status='pending'").all();
    const drop = db.prepare(
      "UPDATE tech_wa_notifications SET status='failed', last_error=? WHERE id=? AND status='pending'");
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
       WHERE status='pending' AND recipient_role NOT IN ('customer','admin_payment','payment_customer','admin_ticket','admin_notify')`).run().changes;
    // Pembayaran wajib WA (Imam): antrean admin_payment tidak dibuang
    // karena umur/reconnect; menunggu WA pulih, dedupe mencegah dobel.
    // Laporan teknisi selesai juga tidak dibuang karena umur: bila
    // selesai malam hari/jam tenang atau WA pause, antrean menunggu
    // pagi/WA pulih, dedupe per tiket mencegah dobel/spam lama.
    stale = db.prepare(`UPDATE tech_wa_notifications
      SET status='failed', last_error='Kedaluwarsa >${STALE_QUEUE_MINUTES} menit, antrean lama dibuang (anti-spam)'
      WHERE status='pending' AND recipient_role NOT IN ('admin_payment','payment_customer','admin_ticket','admin_notify')
        AND event_type NOT IN ('ticket_completed_customer','ticket_new_customer','ticket_status_customer','ticket_assigned_customer','registration_customer')
        AND created_at < datetime(NOW_LOCAL(), '-${STALE_QUEUE_MINUTES} minutes')`).run().changes;
  } catch (e) {
    logger.warn('[TechWA] purge antrean basi gagal: ' + e.message);
  }
  if (appOnly || stale || internal) {
    logger.warn(`[TechWA] Antrean WA dibuang anti-spam: ${appOnly} offline/pulih, ${internal} internal (kini Telegram), ${stale} kabar basi >${STALE_QUEUE_MINUTES} menit.`);
  }
  return { appOnly, stale, internal };
}
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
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
  const v = getSetting('whatsapp_enabled', false);
  // Bentuk tersimpan bisa boolean, 1, '1', atau 'true' tergantung
  // pintu pengaturan (web/APK/impor lama); semuanya berarti aktif.
  // Dulu 1/'1' dianggap nonaktif sehingga antrean WA tiket selesai
  // menunggu selamanya tanpa error.
  return v === true || v === 1 || ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}
function publicPhotoUrl(imagePath) {
  const base = String(getSetting('public_base_url', '') || '').replace(/\/$/, '');
  if (!base || !imagePath) return '';
  return base + (String(imagePath).startsWith('/') ? imagePath : '/' + imagePath);
}
function mapsLink(lat, lng) {
  if (lat === null || lat === undefined || lng === null || lng === undefined || lat === '' || lng === '') return '';
  return `https://maps.google.com/?q=${lat},${lng}`;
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
  `).run(String(dedupeKey), to, role, String(type || 'info'), String(message).slice(0, 6000), String(imagePath || ''));
  const queued = info.changes > 0;
  if (queued) kick();
  return { queued, duplicate: !queued, whatsappQueued: queued ? 1 : 0 };
}
function technicianPhones() {
  try {
    const rows = db.prepare(
      "SELECT phone FROM technicians WHERE is_active = 1 AND phone IS NOT NULL AND TRIM(phone) <> ''"
    ).all();
    return [...new Set(rows.map(r => normalizePhone(r.phone)).filter(p => p.length >= 10))];
  } catch (_) { return []; }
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
  return db.prepare(`
    UPDATE tech_wa_notifications
    SET status='pending', attempts=0, last_error='', next_retry_at=NULL,
        message=?, image_path=?
    WHERE dedupe_key=? AND status='failed'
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
    'customer', String(type || 'notification'), message, imagePath);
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
    const info = db.prepare(`
      INSERT OR IGNORE INTO tech_wa_notifications
        (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
      VALUES (?, ?, 'admin_payment', ?, ?, '')
    `).run(`payment-admin:${dedupeBase}:wa:${phone}`, phone,
      String(type || 'payment'), String(message).slice(0, 6000));
    queued += info.changes;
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
  const info = db.prepare(`
    INSERT OR IGNORE INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
    VALUES (?, ?, 'payment_customer', ?, ?, '')
  `).run(`payment-customer:${dedupeBase}:wa:${to}`, to,
    String(type || 'payment'), String(message).slice(0, 6000));
  if (info.changes) kick();
  return { queued: info.changes, whatsappQueued: info.changes };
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
  const isPayment = row.recipient_role === 'admin_payment' || row.recipient_role === 'payment_customer' || /^payment/i.test(String(row.event_type || ''));
  // Laporan teknisi selesai wajib sampai admin+pelanggan walau malam
  // (Imam: selesai tugas tidak ada WA). Kategori ticket_done:
  // prioritas antrean + lolos jam tenang, tetap kena dedupe per
  // tiket+nomor/jeda/pause, tidak ditahan batas alert 3/jam.
  const isTicketDone = /^ticket_completed/.test(String(row.event_type || ''));
  const options = { spintax: false,
    category: isPayment ? 'payment' : (isTicketDone ? 'ticket_done' : 'notification'),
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
  if (!ok) throw new Error('Pengiriman WhatsApp gagal.');
  return true;
}

async function processQueue(limit = 20) {
  ensureTable();
  // Purge DULU, sebelum cek WA aktif/pause/jam tenang: sisa antrean
  // offline/pulih dan kabar basi harus mati walau WA belum reconnect.
  purgeStaleQueue();
  if (processing) return { skipped: true };
  if (!senderOverride && !whatsappEnabled()) {
    return { skipped: true, reason: 'whatsapp nonaktif, antrean menunggu' };
  }
  // Penjaga anti-spam: pause darurat/jam tenang = antrean menunggu,
  // percobaan tidak dibakar dan tidak ada kiriman yang meledak nanti.
  if (!senderOverride) {
    try {
      const waGuard = require('../utils/waGuard');
      const hold = waGuard.holdReason('notification');
      if (hold) {
        const urgentPending = db.prepare(
          `SELECT COUNT(*) c FROM tech_wa_notifications WHERE status='pending'
             AND (recipient_role IN ('admin_payment','payment_customer')
                  OR event_type LIKE 'ticket_completed%')`).get()?.c || 0;
        // Pause darurat tetap menahan alert; jam tenang tidak.
        if (!urgentPending || waGuard.holdReason('ticket_done')) {
          return { skipped: true, reason: 'WA ditahan penjaga anti-spam: ' + hold };
        }
      }
    } catch (_) {}
  }
  processing = true;
  let sent = 0, failed = 0;
  try {
    const rows = db.prepare(`
      SELECT * FROM tech_wa_notifications
      WHERE status = 'pending' AND recipient_role IN ('customer','admin_payment','payment_customer','admin_ticket','admin_notify')
        AND (next_retry_at IS NULL OR next_retry_at <= NOW_LOCAL())
      ORDER BY CASE WHEN event_type LIKE 'ticket_completed%' THEN 0
                    WHEN recipient_role IN ('admin_payment','payment_customer') THEN 1
                    ELSE 2 END, id ASC LIMIT ?
    `).all(Math.min(50, Math.max(1, limit)));
    for (const row of rows) {
      try {
        const sender = senderOverride || defaultSender;
        await sender(row.recipient_phone, row.message, row.image_path, row);
        db.prepare(`UPDATE tech_wa_notifications SET status='sent', sent_at=NOW_LOCAL(), attempts=attempts+1, last_error='' WHERE id=?`).run(row.id);
        sent++;
      } catch (e) {
        const isWaNotifyRow = ['admin_ticket', 'admin_notify'].includes(row.recipient_role) ||
          ['ticket_completed_customer', 'ticket_new_customer', 'ticket_status_customer',
           'ticket_assigned_customer', 'registration_customer'].includes(row.event_type);
        const waDisconnected = isWaNotifyRow &&
          /belum terhubung|WA_DISABLED|Bot WhatsApp.*offline/i.test(String(e.message || e));
        if (waDisconnected) {
          // WA putus/belum scan QR bukan kegagalan pesan: antrean
          // laporan selesai menunggu WA pulih, attempts tidak dibakar
          // sampai failed permanen (dulu habis ~16 jam WA putus).
          try {
            db.prepare(`UPDATE tech_wa_notifications SET last_error=?, next_retry_at=datetime(NOW_LOCAL(), '+15 minutes') WHERE id=?`)
              .run(String(e.message || e).slice(0, 500), row.id);
          } catch (_) {}
          logger.warn(`[TechWA] Antrean WA (${row.event_type}) menunggu WA terhubung: ${e.message}`);
          break;
        }
        if (e && (e.code === 'WA_GUARD_HELD' || /WA_GUARD_HELD/.test(String(e.message || e)))) {
          // Ditahan penjaga anti-spam di tengah batch: attempts TIDAK
          // dibakar, antrean menunggu 15 menit, batch berhenti.
          try {
            db.prepare(`UPDATE tech_wa_notifications SET last_error=?, next_retry_at=datetime(NOW_LOCAL(), '+15 minutes') WHERE id=?`)
              .run(String(e.message || e).slice(0, 500), row.id);
          } catch (_) {}
          logger.warn(`[TechWA] Antrean menunggu penjaga anti-spam: ${e.message}`);
          break;
        }
        const attempts = Number(row.attempts || 0) + 1;
        const delayMin = Math.min(60, [1, 5, 15, 30, 60][Math.min(attempts - 1, 4)] || 60);
        const maxAttempts = ['admin_payment','payment_customer','admin_ticket','admin_notify'].includes(row.recipient_role) || isWaNotifyRow ? 20 : 5;
        const status = attempts >= maxAttempts ? 'failed' : 'pending';
        db.prepare(`
          UPDATE tech_wa_notifications
          SET status=?, attempts=?, last_error=?,
              next_retry_at = datetime(NOW_LOCAL(), '+' || ? || ' minutes')
          WHERE id=?
        `).run(status, attempts, String(e.message || e).slice(0, 500), delayMin, row.id);
        failed++;
        logger.warn(`[TechWA] Gagal kirim #${row.id} (${row.event_type}) percobaan ${attempts}: ${e.message}`);
      }
      // Jeda antar kiriman agar tidak membanjiri gateway WA.
      await new Promise(r => setTimeout(r, senderOverride ? 0 : 1500));
    }
  } finally {
    processing = false;
  }
  return { sent, failed };
}
function kick() {
  setImmediate(() => { processQueue().catch(e => logger.warn('[TechWA] ' + e.message)); });
}

// ── Peristiwa ────────────────────────────────────────────────────────────────
function notifyAttendance({ attendanceId, type, techName, time, lat, lng, note, photoPath, durationMinutes }) {
  const masuk = type === 'checkin';
  const lines = [
    masuk ? '🟢 *ABSEN MASUK TEKNISI*' : '🏁 *ABSEN PULANG TEKNISI*',
    `👤 Nama: ${techName || 'Teknisi'}`,
    `⏰ Jam: ${time || nowLocal()}`
  ];
  if (!masuk && durationMinutes !== null && durationMinutes !== undefined) {
    const h = Math.floor(durationMinutes / 60), m = durationMinutes % 60;
    lines.push(`🕒 Durasi kerja: ${h} jam ${m} menit`);
  }
  if (lat !== undefined && lat !== '' && lng !== undefined && lng !== '') {
    lines.push(`📍 Lokasi: ${lat}, ${lng}`);
    const link = mapsLink(lat, lng);
    if (link) lines.push(`🗺️ ${link}`);
  }
  if (note) lines.push(`📝 Catatan: ${note}`);
  const url = publicPhotoUrl(photoPath);
  if (url) lines.push(`📸 Foto: ${url}`);
  const message = lines.join('\n');
  const dedupeBase = `attendance:${attendanceId}:${type}`;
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
  const stamp = String(ticket.completed_at || ticket.updated_at || 'completed').replace(/\D/g, '') || 'completed';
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
    return db.prepare(`
      UPDATE tech_wa_notifications
      SET status='pending', attempts=0, last_error='', next_retry_at=NULL,
          message=?, image_path=?
      WHERE dedupe_key=? AND status='failed'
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
      customerPhone, 'customer', 'ticket_completed_customer', customerMessage);
  } else if (customerMessage) {
    logger.warn(`[TechWA] WA laporan selesai tiket #${ticket.id}: nomor pelanggan kosong/tidak valid, WA pelanggan tidak diantre.`);
  }
  const queued = adminQueued + customerQueued;
  if (queued) kick();
  return { queued, whatsappQueued: queued, adminQueued, customerQueued,
    adminRecipients: phones.length, customerRecipient: customerPhone.length >= 10 ? 1 : 0,
    duplicate: queued === 0 };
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
  const checklist = Array.isArray(ticket.checklist) ? ticket.checklist : [];
  const doneCount = checklist.filter(x => x && x.done).length;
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
    `🛠️ Teknisi: ${techName || ticket.technician_name || '-'}`,
    `⏰ Selesai: ${ticket.completed_at || nowLocal()}`,
    ticket.total_minutes !== null && ticket.total_minutes !== undefined ? `🕒 Total waktu: ${ticket.total_minutes} menit` : null,
    `📝 Catatan: ${ticket.completion_notes || ticket.technician_notes || '-'}`,
    checklist.length ? `☑️ Checklist: ${doneCount}/${checklist.length} selesai` : null,
    materials.length ? `🧰 Bahan: ${materials.map(m => `${m.item_name} x${m.quantity}${m.unit ? ' ' + m.unit : ''}`).join(', ')}` : '🧰 Bahan: tidak ada tercatat',
    extra.optical && (extra.optical.rx_dbm !== null && extra.optical.rx_dbm !== undefined)
      ? `📶 Redaman RX: ${extra.optical.rx_dbm} dBm` : null,
    extra.speed && extra.speed.down_mbps !== undefined
      ? `🚀 Speed: unduh ${extra.speed.down_mbps} Mbps / unggah ${extra.speed.up_mbps} Mbps` : null,
    `🛡️ ${warranty}`,
    ticket.tools_left ? `🔧 Alat tertinggal: ${ticket.tools_left}` : null,
    ticket.receiver_name ? `✍️ Penerima pekerjaan: ${ticket.receiver_name}${Number(ticket.work_accepted) ? ' (pekerjaan diterima)' : ''}` : (ticket.signature_name ? `✍️ Tanda tangan: ${ticket.signature_name}` : null),
    rating ? `⭐ Penilaian pelanggan: ${rating.stars}/5${rating.comment ? ' — ' + rating.comment : ''}` : '⭐ Penilaian: menunggu pelanggan',
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null,
    ...(Array.isArray(extra.goodsConfirmation) && extra.goodsConfirmation.length
      ? ['📦 Konfirmasi barang:', ...extra.goodsConfirmation.map(g =>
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
      type: 'report_done', severity: 'info',
      title: `✅ Laporan pengerjaan selesai #${ticket.id}`,
      body: `${ticket.customer_name || 'Pelanggan'} oleh ${techName || ticket.technician_name || 'teknisi'}: ${ticket.completion_notes || ''}`.trim(),
      speech: `Laporan pengerjaan selesai. Pelanggan ${ticket.customer_name || 'tanpa nama'}.`,
      payload: { ticketId: ticket.id }
    });
  } catch (_) {}
  // WA admin + pelanggan/user (Imam 23 Des), Telegram di atas tetap.
  const customerLines = [
    `Halo ${ticket.customer_name || 'Pelanggan'}, pekerjaan teknisi Gobes Net sudah selesai. ✅`,
    `🎫 Tiket: #${ticket.id} — ${ticket.subject || '-'}`,
    `🛠️ Teknisi: ${techName || ticket.technician_name || '-'}`,
    `⏰ Selesai: ${ticket.completed_at || nowLocal()}`,
    ticket.completion_notes || ticket.technician_notes ? `📝 Catatan: ${ticket.completion_notes || ticket.technician_notes}` : null,
    `🛡️ ${warranty}`,
    ticket.receiver_name ? `✍️ Diterima oleh: ${ticket.receiver_name}` : null,
    ...(Array.isArray(extra.goodsConfirmation) && extra.goodsConfirmation.length
      ? ['📦 Barang diterima:', ...extra.goodsConfirmation.map(g =>
          `• ${g.name} x${g.qty} — kondisi ${g.condition}`)]
      : []),
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null,
    '',
    'Bila masih ada kendala, balas pesan ini atau hubungi admin Gobes Net.',
    `Beri penilaian teknisi: ketik *nilai #${ticket.id} 5 komentar* (bintang 1-5).`
  ].filter(x => x !== null);
  try {
    const waRes = enqueueTicketCompletedWhatsApp({
      ticket, adminMessage: adminLines.join('\n'),
      customerMessage: customerLines.join('\n'), imagePath: afterPhoto
    });
    whatsappQueued += waRes.whatsappQueued;
    queued += waRes.whatsappQueued;
  } catch (e) {
    logger.warn('[TechWA] WA laporan teknisi selesai gagal antre: ' + e.message);
  }
  return { queued, telegramQueued, whatsappQueued };
}

const TICKET_STATUS_LABEL = { open: 'Belum ditangani', in_progress: 'Sedang dikerjakan',
  pending: 'Menunggu', resolved: 'Selesai', closed: 'Ditutup' };
/** Perubahan status tiket (selain selesai yang punya laporan detail):
 * WA admin + WA pelanggan pemilik tiket + Telegram + aplikasi
 * (Imam 23 Des), satu pintu antrean + waGuard. */
function notifyTicketStatusChanged({ ticketId, fromStatus, toStatus, actorName }) {
  const from = String(fromStatus || '').toLowerCase();
  const to = String(toStatus || '').toLowerCase();
  if (!ticketId || !to || from === to || to === 'resolved' || to === 'closed') return { queued: 0 };
  let t = null;
  try {
    t = db.prepare(`SELECT t.id, t.subject, t.status, t.updated_at,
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
      payload: { ticketId: Number(ticketId), fromStatus: from, toStatus: to },
      telegramText: text
    });
    const dedupeBase = `ticket-status:${ticketId}:${from}:${to}:${stamp}`;
    const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_status_admin', message: text });
    const customerText = [
      `Halo ${t?.customer_name || 'Pelanggan'}, status tiket Anda berubah. 🎫`,
      `🎫 Tiket: #${ticketId} — ${t?.subject || '-'}`,
      `📌 Status: ${TICKET_STATUS_LABEL[from] || from || '-'} → ${label}`,
      t?.technician_name ? `🛠️ Teknisi: ${t.technician_name}` : null,
      '',
      'Bila masih ada kendala, balas pesan ini atau hubungi admin Gobes Net.'
    ].filter(x => x !== null).join('\n');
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

function notifyDailyReport({ techId, techName, report, stats }) {
  if (!report) return { queued: 0 };
  const hash = crypto.createHash('sha256')
    .update(String(report.summary || '') + '|' + String(report.obstacles || '') + '|' + String(report.plan_tomorrow || ''))
    .digest('hex').slice(0, 12);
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
  const dedupeBase = `daily-report:${techId}:${report.report_date}:${hash}`;
  const tg = enqueueAdmins({ dedupeBase, type: 'daily_report', message });
  const wa = enqueueWhatsAppAdmins({ dedupeBase, type: 'daily_report', message });
  const res = { queued: tg.queued + wa.whatsappQueued, telegramQueued: tg.telegramQueued,
    whatsappQueued: wa.whatsappQueued, recipients: wa.recipients, duplicate: tg.duplicate && wa.duplicate };
  try {
    require('./adminNotifyService').notify({
      dedupeKey: report.id ? `daily_report:${report.id}` : `daily_report:${techId}:${report.report_date}:${hash}`,
      telegramDedupeKey: `tech-notify:daily-report:${techId}:${report.report_date}:${hash}`,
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
        c.name AS customer_name, c.phone AS customer_phone,
        c.address AS customer_address, c.area AS customer_area,
        tech.name AS technician_name
      FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id
      LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.id=?`).get(Number(ticketId));
  } catch (_) { return null; }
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
  const label = TICKET_STATUS_LABEL[String(t.status || '').toLowerCase()] || t.status || '-';
  const adminText = [
    '🎫 *TIKET BARU*',
    `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
    `👤 Pelanggan: ${t.customer_name || 'Tugas umum'}${t.customer_phone ? ` (${t.customer_phone})` : ''}`,
    t.customer_address ? `🏠 Alamat: ${t.customer_address}` : null,
    t.customer_area ? `📍 Area: ${t.customer_area}` : null,
    `🛠️ Teknisi: ${t.technician_name || 'belum ditugaskan'}`,
    `📌 Status: ${label}${t.priority ? ` • Prioritas: ${t.priority}` : ''}`,
    t.message ? `💬 Pesan: ${String(t.message).slice(0, 1000)}` : null,
    source ? `📥 Sumber: ${source}` : null,
    'Silakan cek di panel Admin/Teknisi untuk menindaklanjuti.'
  ].filter(Boolean).join('\n');
  const dedupeBase = `ticket-new:${t.id}`;
  const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_new_admin', message: adminText });
  let waCustomer = { whatsappQueued: 0 };
  if (notifyCustomer && t.customer_phone) {
    const customerText = [
      `Halo ${t.customer_name || 'Pelanggan'}, laporan Anda sudah kami terima. 🎫`,
      `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
      `📌 Status: ${label}`,
      t.technician_name ? `🛠️ Teknisi: ${t.technician_name}` : '🛠️ Teknisi: menunggu penugasan admin',
      '',
      'Tim Gobes Net akan menindaklanjuti. Bila ada tambahan info, balas pesan ini.'
    ].join('\n');
    waCustomer = enqueueWhatsAppCustomer({
      dedupeBase, phone: t.customer_phone, type: 'ticket_new_customer', message: customerText });
  }
  const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
  return { queued: whatsappQueued, whatsappQueued,
    adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
}

/** Penugasan teknisi: WA admin + WA pelanggan; Telegram +
 * aplikasi dibuat pemanggil (ticket_assigned). */
function notifyTicketAssigned({ ticketId, technicianId = null, techName = '' } = {}) {
  const t = loadTicketForNotify(ticketId);
  if (!t || t.is_emergency) return { queued: 0, whatsappQueued: 0 };
  const name = techName || t.technician_name || 'Teknisi';
  const dedupeBase = `ticket:assigned:${t.id}:${technicianId || name}`;
  const adminText = [
    '📌 *PENUGASAN TIKET*',
    `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
    `🛠️ Teknisi: ${name}`,
    `👤 Pelanggan: ${t.customer_name || 'Tugas umum'}${t.customer_phone ? ` (${t.customer_phone})` : ''}`,
    t.customer_address ? `🏠 Alamat: ${t.customer_address}` : null,
    `📌 Status: ${TICKET_STATUS_LABEL[String(t.status || '').toLowerCase()] || t.status || '-'}`
  ].filter(Boolean).join('\n');
  const waAdmin = enqueueWhatsAppAdmins({ dedupeBase, type: 'ticket_assigned_admin', message: adminText });
  let waCustomer = { whatsappQueued: 0 };
  if (t.customer_phone) {
    waCustomer = enqueueWhatsAppCustomer({
      dedupeBase, phone: t.customer_phone, type: 'ticket_assigned_customer',
      message: [
        `Halo ${t.customer_name || 'Pelanggan'}, tiket Anda sudah ditugaskan ke teknisi. 🛠️`,
        `🎫 Tiket: #${t.id} — ${t.subject || '-'}`,
        `🛠️ Teknisi: ${name}`,
        '',
        'Teknisi akan menghubungi/mendatangi sesuai antrean. Balas pesan ini bila ada tambahan info.'
      ].join('\n') });
  }
  const whatsappQueued = waAdmin.whatsappQueued + waCustomer.whatsappQueued;
  return { queued: whatsappQueued, whatsappQueued,
    adminWhatsappQueued: waAdmin.whatsappQueued, customerWhatsappQueued: waCustomer.whatsappQueued };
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
  const registrantText = [
    `Halo ${name || 'Calon Pelanggan'}, pendaftaran Gobes Net Anda sudah kami terima. ✅`,
    `📦 Paket: ${packageName || '-'}`,
    `📍 Alamat pemasangan: ${address || '-'}`,
    '',
    'Tim kami akan menghubungi Anda melalui WhatsApp untuk jadwal survei/pemasangan. Bila ada koreksi data, balas pesan ini.'
  ].join('\n');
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
      SELECT t.id, t.subject, t.priority, t.due_at, t.status, t.is_emergency,
             c.name AS customer_name, c.phone AS customer_phone, c.area AS customer_area,
             tech.name AS technician_name,
             CAST((julianday(NOW_LOCAL()) - julianday(t.due_at)) * 24 * 60 AS INTEGER) AS overdue_minutes
      FROM tickets t
      LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE t.status NOT IN ('resolved','closed')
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
        payload: { ticketId: t.id },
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

// ── Penjadwal ringan: retry antrean tiap menit, scan terlambat tiap 5 menit ──
let started = false;
function start() {
  if (started) return;
  started = true;
  try { ensureTable(); purgeStaleQueue(); } catch (_) {}
  try { require('../utils/telegramGuard').start(); } catch (_) {}
  const t1 = setInterval(() => { processQueue().catch(() => {}); }, 60 * 1000);
  const t2 = setInterval(() => { try { scanOverdue(); scanTicketAgeReminders(); } catch (_) {} }, 5 * 60 * 1000);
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
  scanTicketAgeReminders, start,
  notifyAttendance, notifyTicketCompleted, enqueueTicketCompletedWhatsApp, notifyTicketStatusChanged, notifyEmergency, notifyDailyReport,
  enqueueWhatsAppAdmins, enqueueWhatsAppCustomer, notifyTicketNew, notifyTicketAssigned, notifyNewRegistration,
  __setSenderForTest, __setTelegramSenderForTest, telegramEnqueue
};
