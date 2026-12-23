/**
 * Notifikasi Teknisi GobesNet — routing Imam 22 Des.
 * - INTERNAL Admin/Teknisi (absen masuk/pulang, darurat massal,
 *   tiket terlambat/>4 jam, laporan harian teknisi, offline/pulih)
 *   -> Telegram saja lewat telegramGuard + notifikasi aplikasi.
 * - PENGECUALIAN Imam 23 Des: laporan pengerjaan teknisi SELESAI
 *   -> WA admin + WA pelanggan/user + Telegram + aplikasi, lewat
 *   antrean persisten ini + waGuard satu pintu (kategori
 *   notification: dedupe, jeda, batas, jam tenang, pause darurat).
 * - WhatsApp internal hanya brute-force + briefing pagi 07.30
 *   (jalur lain, bukan layanan ini).
 * - WhatsApp hanya daftar Imam: brute-force, briefing pagi, BC
 *   tagihan tgl 28 semua PPPoE aktif, SEMUA pembayaran (lunas,
 *   gagal/kedaluwarsa, bukti QRIS admin), isolir
 *   (+ respons OTP/balasan bot dan kirim manual eksplisit),
 *   dan laporan teknisi selesai ke admin + pelanggan.
 * Kegagalan Telegram tidak fallback ke WhatsApp.
 * Anti dobel: dedupe_key unik (Telegram + antrean WA pelanggan).
 * Antrean WA pending internal sisa versi lama dibuang saat purge,
 * tidak dikirim belakangan sebagai spam (insiden AP VOUCHER PULIH).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const ticketAge = require('../utils/ticketAgeReminder');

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
    // Sisa pending internal (absen/tiket/darurat/laporan admin) dari
    // versi lama: routing kini Telegram, jangan kirim via WA belakangan.
    internal = db.prepare(
      `UPDATE tech_wa_notifications
       SET status='failed', last_error='Routing internal kini Telegram saja, bukan WhatsApp'
       WHERE status='pending' AND recipient_role NOT IN ('customer','admin_payment','payment_customer','admin_ticket')`).run().changes;
    // Pembayaran wajib WA (Imam): antrean admin_payment tidak dibuang
    // karena umur/reconnect; menunggu WA pulih, dedupe mencegah dobel.
    // Laporan teknisi selesai juga tidak dibuang karena umur: bila
    // selesai malam hari/jam tenang atau WA pause, antrean menunggu
    // pagi/WA pulih, dedupe per tiket mencegah dobel/spam lama.
    stale = db.prepare(`UPDATE tech_wa_notifications
      SET status='failed', last_error='Kedaluwarsa >${STALE_QUEUE_MINUTES} menit, antrean lama dibuang (anti-spam)'
      WHERE status='pending' AND recipient_role NOT IN ('admin_payment','payment_customer','admin_ticket')
        AND event_type NOT IN ('ticket_completed_customer')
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
function adminPhones() {
  const raw = getSetting('whatsapp_admin_numbers', []);
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw) list = String(raw).split(/[,;\s]+/);
  let phones = list.map(normalizePhone).filter(p => p.length >= 10);
  if (!phones.length) {
    const fallback = normalizePhone(getSetting('admin_phone', '') || getSetting('company_phone', ''));
    if (fallback.length >= 10) phones = [fallback];
  }
  return [...new Set(phones)];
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
 * Pembayaran WAJIB WA admin (Imam 22 Des: pembayaran apa pun itu),
 * selain Telegram + aplikasi. Antrean persisten per nomor admin,
 * kategori payment (lolos jam tenang/pause, tetap antrean serial
 * waGuard anti-banned), retry, dedupe per kejadian+nomor.
 */
function enqueuePaymentAdmins({ dedupeBase, type = 'payment', message }) {
  ensureTable();
  if (!dedupeBase || !message) return { queued: 0, recipients: 0, duplicate: false };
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
  const options = { spintax: false, category: isPayment ? 'payment' : 'notification' };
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
  if (!senderOverride && getSetting('whatsapp_enabled', false) !== true &&
      String(getSetting('whatsapp_enabled', 'false')) !== 'true') {
    return { skipped: true, reason: 'whatsapp nonaktif, antrean menunggu' };
  }
  // Penjaga anti-spam: pause darurat/jam tenang = antrean menunggu,
  // percobaan tidak dibakar dan tidak ada kiriman yang meledak nanti.
  if (!senderOverride) {
    try {
      const waGuard = require('../utils/waGuard');
      const hold = waGuard.holdReason('notification');
      if (hold) {
        const payPending = db.prepare(
          "SELECT COUNT(*) c FROM tech_wa_notifications WHERE status='pending' AND recipient_role IN ('admin_payment','payment_customer')").get()?.c || 0;
        if (!payPending) return { skipped: true, reason: 'WA ditahan penjaga anti-spam: ' + hold };
      }
    } catch (_) {}
  }
  processing = true;
  let sent = 0, failed = 0;
  try {
    const rows = db.prepare(`
      SELECT * FROM tech_wa_notifications
      WHERE status = 'pending' AND recipient_role IN ('customer','admin_payment','payment_customer','admin_ticket')
        AND (next_retry_at IS NULL OR next_retry_at <= NOW_LOCAL())
      ORDER BY id ASC LIMIT ?
    `).all(Math.min(50, Math.max(1, limit)));
    for (const row of rows) {
      try {
        const sender = senderOverride || defaultSender;
        await sender(row.recipient_phone, row.message, row.image_path, row);
        db.prepare(`UPDATE tech_wa_notifications SET status='sent', sent_at=NOW_LOCAL(), attempts=attempts+1, last_error='' WHERE id=?`).run(row.id);
        sent++;
      } catch (e) {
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
        const maxAttempts = ['admin_payment','payment_customer','admin_ticket'].includes(row.recipient_role) || row.event_type === 'ticket_completed_customer' ? 20 : 5;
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
  return enqueueAdmins({
    dedupeBase: `attendance:${attendanceId}:${type}`,
    type: masuk ? 'attendance_checkin' : 'attendance_checkout',
    message: lines.join('\n'),
    imagePath: photoPath || ''
  });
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
  const phones = adminPhones();
  for (const phone of phones) {
    const info = db.prepare(`
      INSERT OR IGNORE INTO tech_wa_notifications
        (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
      VALUES (?, ?, 'admin_ticket', 'ticket_completed_admin', ?, ?)
    `).run(`ticket-completed-admin:${ticket.id}:${stamp}:wa:${phone}`, phone,
      String(adminMessage || '').slice(0, 6000), String(imagePath || ''));
    adminQueued += info.changes;
  }
  const customerPhone = normalizePhone(ticket.customer_phone);
  if (customerPhone.length >= 10 && customerMessage) {
    const info = db.prepare(`
      INSERT OR IGNORE INTO tech_wa_notifications
        (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
      VALUES (?, ?, 'customer', 'ticket_completed_customer', ?, ?)
    `).run(`ticket-completed-customer:${ticket.id}:${stamp}:wa:${customerPhone}`, customerPhone,
      String(customerMessage).slice(0, 6000), String(imagePath || ''));
    customerQueued += info.changes;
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
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null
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
 * Telegram + aplikasi, bukan WA. Upstream WA teknisi/pelanggan/admin;
 * aturan Imam memindahkannya ke Telegram semua notifikasi. */
function notifyTicketStatusChanged({ ticketId, fromStatus, toStatus, actorName }) {
  const from = String(fromStatus || '').toLowerCase();
  const to = String(toStatus || '').toLowerCase();
  if (!ticketId || !to || from === to || to === 'resolved') return { queued: 0 };
  let t = null;
  try {
    t = db.prepare(`SELECT t.id, t.subject, t.status, t.updated_at,
        c.name AS customer_name, tech.name AS technician_name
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
    return { queued: created ? 1 : 0, telegramQueued: created ? 1 : 0, whatsappQueued: 0 };
  } catch (_) { return { queued: 0, whatsappQueued: 0 }; }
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
  const res = enqueueAdmins({
    dedupeBase: `daily-report:${techId}:${report.report_date}:${hash}`,
    type: 'daily_report',
    message: lines.join('\n')
  });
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

/** Tiket terlambat -> Telegram admin, sekali per tiket per tanggal jatuh tempo. */
function scanOverdue() {
  ensureTable();
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT t.id, t.subject, t.priority, t.due_at, t.status,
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
  let queued = 0;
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
  return { scanned: rows.length, queued };
}

/**
 * Pengingat Telegram tiket belum selesai >4 jam ke admin (teknisi
 * penanggung jawab lewat notifikasi aplikasi, kasir tidak ikut).
 * Sekali per tier eskalasi (4/8/24 jam, lalu tiap 24 jam) lewat
 * dedupe_key; scan berulang tidak spam.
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
  let queued = 0;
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
    // Telegram chat admin saja; teknisi penanggung jawab lewat
    // notifikasi aplikasi (ticket_age_reminder), bukan WA per nomor.
    queued += enqueueAdmins({ dedupeBase: base, type: 'ticket_age_reminder', message }).queued;
  }
  return { scanned: groups.length, queued };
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
  enqueue, enqueueAdmins, enqueueAdminsAndTechnicians, enqueuePaymentAdmins, enqueuePaymentCustomer, adminPhones, technicianPhones, processQueue, scanOverdue,
  purgeStaleQueue, isAppOnlyEvent, STALE_QUEUE_MINUTES,
  scanTicketAgeReminders, start,
  notifyAttendance, notifyTicketCompleted, enqueueTicketCompletedWhatsApp, notifyTicketStatusChanged, notifyEmergency, notifyDailyReport,
  __setSenderForTest, __setTelegramSenderForTest, telegramEnqueue
};
