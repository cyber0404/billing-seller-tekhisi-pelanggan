/**
 * Notifikasi WhatsApp Teknisi GobesNet.
 * - Absen masuk/pulang -> WA admin saja (nama, jam, lokasi, foto).
 * - Laporan pengerjaan selesai -> WA admin lengkap + WA konsumen ringkas
 *   (foto sesudah, garansi, penilaian).
 * - Gangguan massal -> WA admin + semua teknisi aktif (pelapor dikecualikan).
 * - Tiket terlambat -> WA admin.
 * - Tiket belum selesai >4 jam -> WA admin + teknisi penanggung jawab
 *   (eskalasi 4/8/24 jam lalu harian; darurat massal digabung per grup).
 * Anti dobel: setiap kiriman punya dedupe_key unik di antrean database.
 * Bila WA error/offline, antrean dicoba lagi berkala (retry), tidak hilang.
 * Jalur WA lunas/tagihan TIDAK disentuh layanan ini.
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

/** Masukkan satu kiriman ke antrean. Dedupe: kunci sama tidak masuk dua kali. */
function enqueue({ dedupeKey, phone, role = 'admin', type, message, imagePath = '' }) {
  ensureTable();
  const to = normalizePhone(phone);
  if (!dedupeKey || to.length < 10 || !message) return { queued: false, reason: 'data tidak lengkap' };
  const info = db.prepare(`
    INSERT OR IGNORE INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, image_path)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(dedupeKey), to, role, String(type || 'info'), String(message).slice(0, 6000), String(imagePath || ''));
  const queued = info.changes > 0;
  if (queued) kick();
  return { queued, duplicate: !queued };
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
  const phones = adminPhones();
  let queued = 0;
  for (const phone of phones) {
    const r = enqueue({ dedupeKey: `${dedupeBase}:admin:${phone}`, phone, role: 'admin', type, message, imagePath });
    if (r.queued) queued++;
  }
  return { recipients: phones.length, queued };
}
function enqueueAdminsAndTechnicians({ dedupeBase, type, message, imagePath = '' }) {
  const admins = adminPhones();
  const techs = technicianPhones().filter(p => !admins.includes(p));
  let queued = 0;
  for (const phone of admins) {
    if (enqueue({ dedupeKey: `${dedupeBase}:admin:${phone}`, phone, role: 'admin', type, message, imagePath }).queued) queued++;
  }
  for (const phone of techs) {
    if (enqueue({ dedupeKey: `${dedupeBase}:tech:${phone}`, phone, role: 'technician', type, message, imagePath }).queued) queued++;
  }
  return { recipients: admins.length + techs.length, queued };
}

// ── Pengiriman antrean (satu per satu, jeda, retry) ─────────────────────────
let processing = false;
let senderOverride = null; // khusus uji fixture
function __setSenderForTest(fn) { senderOverride = fn; }

async function defaultSender(phone, message, imagePath) {
  const { sendWhatsAppMessage } = require('./whatsappService');
  const options = { spintax: false, category: 'notification' };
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
      if (hold) return { skipped: true, reason: 'WA ditahan penjaga anti-spam: ' + hold };
    } catch (_) {}
  }
  processing = true;
  let sent = 0, failed = 0;
  try {
    // Notifikasi basi >24 jam dibuang, jangan dikirim beruntun saat WA pulih.
    try {
      const stale = db.prepare(`UPDATE tech_wa_notifications SET status='failed', last_error='Kedaluwarsa >24 jam (anti-spam)' WHERE status='pending' AND created_at < datetime(NOW_LOCAL(), '-24 hours')`).run();
      if (stale.changes) logger.warn(`[TechWA] ${stale.changes} notifikasi basi >24 jam dibuang (anti-spam).`);
    } catch (_) {}
    const rows = db.prepare(`
      SELECT * FROM tech_wa_notifications
      WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= NOW_LOCAL())
      ORDER BY id ASC LIMIT ?
    `).all(Math.min(50, Math.max(1, limit)));
    for (const row of rows) {
      try {
        const sender = senderOverride || defaultSender;
        await sender(row.recipient_phone, row.message, row.image_path);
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
        const status = attempts >= 5 ? 'failed' : 'pending';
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

function notifyTicketCompleted({ ticket, techName, extra = {} }) {
  if (!ticket) return { queued: 0 };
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
    ticket.signature_name ? `✍️ Tanda tangan: ${ticket.signature_name}` : null,
    rating ? `⭐ Penilaian pelanggan: ${rating.stars}/5${rating.comment ? ' — ' + rating.comment : ''}` : '⭐ Penilaian: menunggu pelanggan',
    photoUrl ? `📸 Foto sesudah: ${photoUrl}` : null
  ].filter(Boolean);

  let queued = 0;
  queued += enqueueAdmins({
    dedupeBase: `ticket:${ticket.id}:completed`,
    type: 'ticket_completed_admin',
    message: adminLines.join('\n'),
    imagePath: afterPhoto
  }).queued;

  // Konsumen: ringkas saja.
  if (ticket.customer_phone) {
    const custLines = [
      '✅ *Pekerjaan Selesai — Gobes Net*',
      `Halo ${ticket.customer_name || 'Bapak/Ibu'}, keluhan Anda (${ticket.subject || 'layanan internet'}) sudah selesai dikerjakan.`,
      `🛠️ Teknisi: ${techName || ticket.technician_name || '-'}`,
      ticket.completion_notes ? `📝 Catatan: ${String(ticket.completion_notes).slice(0, 300)}` : null,
      `🛡️ ${warranty}`,
      `⭐ Mohon beri penilaian hasil pengerjaan: balas WA ini dengan \`nilai #${ticket.id} 5 komentar\` (bintang 1-5), atau lewat portal pelanggan. Terima kasih 🙏`,
      photoUrl ? `📸 Foto hasil: ${photoUrl}` : null
    ].filter(Boolean);
    const r = enqueue({
      dedupeKey: `ticket:${ticket.id}:completed:customer:${normalizePhone(ticket.customer_phone)}`,
      phone: ticket.customer_phone, role: 'customer', type: 'ticket_completed_customer',
      message: custLines.join('\n'), imagePath: afterPhoto
    });
    if (r.queued) queued++;
  }
  return { queued };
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
  // Admin + semua teknisi aktif sama-sama tahu; satu nomor hanya sekali
  // walau merangkap admin/teknisi, pelapor tidak dikirimi laporan sendiri.
  const reporter = normalizePhone(reporterPhone || '');
  const recipients = new Map();
  for (const phone of technicianPhones()) recipients.set(phone, 'technician');
  for (const phone of adminPhones()) recipients.set(phone, 'admin');
  if (reporter) recipients.delete(reporter);
  let queued = 0;
  for (const [phone, role] of recipients) {
    const r = enqueue({
      dedupeKey: `emergency:${groupId}:${role}:${phone}`,
      phone, role, type: 'emergency', message: text
    });
    if (r.queued) queued++;
  }
  return { recipients: recipients.size, queued };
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
  return enqueueAdmins({
    dedupeBase: `daily-report:${techId}:${report.report_date}:${hash}`,
    type: 'daily_report',
    message: lines.join('\n')
  });
}

/** Tiket terlambat -> WA admin, sekali per tiket per tanggal jatuh tempo. */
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
    queued += enqueueAdmins({
      dedupeBase: `ticket:${t.id}:overdue:${String(t.due_at).replace(/\D/g, '')}`,
      type: 'ticket_overdue',
      message: lines.join('\n')
    }).queued;
  }
  return { scanned: rows.length, queued };
}

/**
 * Pengingat WA tiket belum selesai >4 jam ke admin + teknisi penanggung
 * jawab (kasir tidak ikut). Sekali per tier eskalasi (4/8/24 jam, lalu
 * tiap 24 jam) lewat dedupe_key; scan berulang tidak spam.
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
    const first = g.tickets[0];
    // Tier 4 jam: bila WA "tiket terlambat" (jatuh tempo) untuk tiket ini
    // sudah terkirim/terantre, jangan dobel di jam yang sama. Eskalasi
    // 8/24 jam tetap dikirim agar tiket yang menggantung terus diingatkan.
    if (!g.isEmergencyGroup && g.tierHours === 4) {
      try {
        const overdueSent = db.prepare(
          "SELECT 1 FROM tech_wa_notifications WHERE dedupe_key LIKE ? LIMIT 1"
        ).get(`ticket:${first.id}:overdue:%`);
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
    // Teknisi penanggung jawab ikut diingatkan; nomor yang sama dengan
    // admin hanya sekali (dedupe per nomor di bawah + kunci admin beda
    // peran, jadi cek daftar admin dulu).
    const admins = new Set(adminPhones());
    const techPhones = [...new Set(g.tickets
      .map(t => normalizePhone(t.technician_phone || ''))
      .filter(p => p.length >= 10 && !admins.has(p)))];
    for (const phone of techPhones) {
      const r = enqueue({
        dedupeKey: `${base}:technician:${phone}`, phone, role: 'technician',
        type: 'ticket_age_reminder', message
      });
      if (r.queued) queued++;
    }
  }
  return { scanned: groups.length, queued };
}

// ── Penjadwal ringan: retry antrean tiap menit, scan terlambat tiap 5 menit ──
let started = false;
function start() {
  if (started) return;
  started = true;
  try { ensureTable(); } catch (_) {}
  const t1 = setInterval(() => { processQueue().catch(() => {}); }, 60 * 1000);
  const t2 = setInterval(() => { try { scanOverdue(); scanTicketAgeReminders(); } catch (_) {} }, 5 * 60 * 1000);
  if (t1.unref) t1.unref();
  if (t2.unref) t2.unref();
  // Scan awal sesudah server siap (tiket terlambat lama ikut terlaporkan sekali).
  const t0 = setTimeout(() => { try { scanOverdue(); scanTicketAgeReminders(); } catch (_) {} processQueue().catch(() => {}); }, 30 * 1000);
  if (t0.unref) t0.unref();
}

module.exports = {
  enqueue, enqueueAdmins, enqueueAdminsAndTechnicians, adminPhones, technicianPhones, processQueue, scanOverdue,
  scanTicketAgeReminders, start,
  notifyAttendance, notifyTicketCompleted, notifyEmergency, notifyDailyReport,
  __setSenderForTest
};
