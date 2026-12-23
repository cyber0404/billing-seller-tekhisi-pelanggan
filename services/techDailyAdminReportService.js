'use strict';
/**
 * Laporan harian teknisi otomatis untuk admin GobesNet.
 *
 * Setiap hari sesudah jam yang diatur (bawaan 17.10 waktu server/WIB),
 * server membuat SATU rekap semua teknisi aktif lalu:
 * - mengantrekan WA admin (laporan harian teknisi, Imam 23 Des;
 *   antrean persisten techWaNotify + waGuard jam tenang antre pagi)
 *   + Telegram admin (telegramGuard, anti-dobel), dan
 * - membuat satu notifikasi APK admin (adminNotify, anti-dobel).
 *
 * Isi hanya data operasional nyata: absensi, tiket selesai/proses/terlambat,
 * laporan stok + bahan terpakai, laporan manual teknisi (ringkasan,
 * kendala, rencana besok), dan siapa yang belum absen/belum lapor.
 * Nominal keuangan, nomor WA pelanggan, dan alamat pelanggan TIDAK dimuat.
 * Pembayaran/QRIS/OTP tidak disentuh layanan ini.
 */
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');

const DEFAULT_TIME = '17:10';

function tableExists(name) {
  try {
    return Boolean(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).get(name));
  } catch (_) { return false; }
}
function columnsOf(name) {
  try { return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name)); }
  catch (_) { return new Set(); }
}
function safeAll(sql, params = []) {
  try { return db.prepare(sql).all(...params); }
  catch (e) {
    logger.warn('[TechDailyAdminReport] query gagal: ' + e.message);
    return [];
  }
}
function safeGet(sql, params = []) {
  try { return db.prepare(sql).get(...params) || null; }
  catch (e) {
    logger.warn('[TechDailyAdminReport] query gagal: ' + e.message);
    return null;
  }
}
function cleanText(value, max = 300) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}
function timeOnly(value) {
  const m = String(value || '').match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}.${m[2]}` : '';
}
function validDate(value) {
  const date = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const parsed = new Date(date + 'T00:00:00Z');
  return !isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
}
function todayLocal() {
  const row = safeGet('SELECT date(NOW_LOCAL()) AS d');
  if (row && validDate(row.d)) return row.d;
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}
function nowLocal() {
  const row = safeGet('SELECT NOW_LOCAL() AS t');
  if (row && row.t) return String(row.t);
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }).replace('T', ' ');
}
function reportTimeSetting() {
  const raw = String(getSetting('tech_daily_admin_report_time', DEFAULT_TIME) || '').trim();
  const m = raw.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return m ? `${m[1]}:${m[2]}` : DEFAULT_TIME;
}
function reportEnabled() {
  const raw = getSetting('tech_daily_admin_report_enabled', true);
  return raw !== false && String(raw) !== 'false' && String(raw) !== '0';
}

/** Kumpulkan rekap satu tanggal dari data nyata. */
function collectDailyAdminReport(dateInput) {
  const date = validDate(dateInput) || todayLocal();
  const technicians = tableExists('technicians')
    ? safeAll(
      `SELECT id, name, area FROM technicians
       WHERE COALESCE(is_active, 1) = 1 ORDER BY name COLLATE NOCASE ASC, id ASC`)
    : [];

  const attendanceByTech = new Map();
  if (tableExists('attendance')) {
    for (const row of safeAll(
      `SELECT employee_id, employee_name, check_in_time, check_out_time,
              work_duration_minutes, status
       FROM attendance
       WHERE employee_type = 'technician' AND date(check_in_time) = ?
       ORDER BY id ASC`, [date])) {
      // Baris terakhir hari itu yang dipakai (absen ulang tidak dobel).
      attendanceByTech.set(Number(row.employee_id), row);
    }
  }

  const manualByTech = new Map();
  if (tableExists('tech_daily_reports')) {
    const cols = columnsOf('tech_daily_reports');
    const obstacles = cols.has('obstacles') ? 'obstacles' : "'' AS obstacles";
    const plan = cols.has('plan_tomorrow') ? 'plan_tomorrow' : "'' AS plan_tomorrow";
    for (const row of safeAll(
      `SELECT technician_id, summary, ${obstacles}, ${plan}, updated_at
       FROM tech_daily_reports WHERE report_date = ?`, [date])) {
      manualByTech.set(Number(row.technician_id), row);
    }
  }

  const ticketCols = columnsOf('tickets');
  const completedByTech = new Map();
  const activeByTech = new Map();
  let unassignedOpen = 0;
  let unassignedOverdue = 0;
  if (tableExists('tickets')) {
    if (ticketCols.has('completed_at')) {
      for (const row of safeAll(
        `SELECT technician_id, COUNT(*) AS c FROM tickets
         WHERE technician_id IS NOT NULL AND status IN ('resolved','closed')
           AND date(COALESCE(completed_at, updated_at)) = ?
         GROUP BY technician_id`, [date])) {
        completedByTech.set(Number(row.technician_id), Number(row.c) || 0);
      }
    }
    const dueExpr = ticketCols.has('due_at') ? 'due_at' : 'NULL';
    for (const row of safeAll(
      `SELECT technician_id,
              SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
              SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
              SUM(CASE WHEN ${dueExpr} IS NOT NULL
                        AND ${dueExpr} < datetime(?, '+1 day')
                        AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS overdue
       FROM tickets
       WHERE status NOT IN ('resolved','closed')
       GROUP BY technician_id`, [date])) {
      if (row.technician_id === null || row.technician_id === undefined || Number(row.technician_id) === 0) {
        unassignedOpen += (Number(row.in_progress) || 0) + (Number(row.open_count) || 0);
        unassignedOverdue += Number(row.overdue) || 0;
      } else {
        activeByTech.set(Number(row.technician_id), {
          inProgress: Number(row.in_progress) || 0,
          open: Number(row.open_count) || 0,
          overdue: Number(row.overdue) || 0
        });
      }
    }
  }

  const stockByTech = new Map();
  let pendingStockTotal = 0;
  if (tableExists('tech_stock_reports')) {
    for (const row of safeAll(
      `SELECT technician_id, COUNT(*) AS reports,
              SUM(CASE WHEN usage_status = 'used' THEN 1 ELSE 0 END) AS used_reports,
              SUM(CASE WHEN usage_status = 'none' THEN 1 ELSE 0 END) AS none_reports,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_reports
       FROM tech_stock_reports
       WHERE date(created_at) = ?
       GROUP BY technician_id`, [date])) {
      stockByTech.set(Number(row.technician_id), {
        reports: Number(row.reports) || 0,
        usedReports: Number(row.used_reports) || 0,
        noneReports: Number(row.none_reports) || 0,
        pendingReports: Number(row.pending_reports) || 0,
        items: []
      });
    }
    const pendingRow = safeGet(
      "SELECT COUNT(*) AS c FROM tech_stock_reports WHERE status = 'pending'");
    pendingStockTotal = Number(pendingRow?.c) || 0;

    if (tableExists('tech_stock_report_items')) {
      const hasItems = tableExists('inventory_items');
      const itemName = hasItems ? "COALESCE(i.name, 'Barang #' || si.item_id)" : "'Barang #' || si.item_id";
      const itemUnit = hasItems ? "COALESCE(i.unit, si.unit, 'pcs')" : "COALESCE(si.unit, 'pcs')";
      const joinItems = hasItems ? 'LEFT JOIN inventory_items i ON i.id = si.item_id' : '';
      for (const row of safeAll(
        `SELECT r.technician_id, ${itemName} AS item_name, ${itemUnit} AS unit_name,
                SUM(si.quantity) AS quantity
         FROM tech_stock_reports r
         JOIN tech_stock_report_items si ON si.report_id = r.id
         ${joinItems}
         WHERE date(r.created_at) = ? AND r.usage_status = 'used'
           AND COALESCE(r.status, 'pending') <> 'rejected'
         GROUP BY r.technician_id, si.item_id, item_name, unit_name
         ORDER BY quantity DESC, item_name COLLATE NOCASE ASC`, [date])) {
        const techId = Number(row.technician_id);
        if (!stockByTech.has(techId)) {
          stockByTech.set(techId, {
            reports: 0, usedReports: 0, noneReports: 0, pendingReports: 0, items: []
          });
        }
        stockByTech.get(techId).items.push({
          name: cleanText(row.item_name, 60),
          quantity: Number(row.quantity) || 0,
          unit: cleanText(row.unit_name || 'pcs', 20)
        });
      }
    }
  }

  const ratingByTech = new Map();
  if (tableExists('tech_ticket_ratings')) {
    for (const row of safeAll(
      `SELECT technician_id, COUNT(*) AS c, AVG(stars) AS avg_stars
       FROM tech_ticket_ratings WHERE date(created_at) = ?
       GROUP BY technician_id`, [date])) {
      ratingByTech.set(Number(row.technician_id), {
        count: Number(row.c) || 0,
        average: row.avg_stars === null ? null : Math.round(Number(row.avg_stars) * 10) / 10
      });
    }
  }

  let emergencyGroups = 0;
  if (tableExists('tech_emergency_groups')) {
    const row = safeGet(
      'SELECT COUNT(*) AS c FROM tech_emergency_groups WHERE date(created_at) = ?', [date]);
    emergencyGroups = Number(row?.c) || 0;
  }

  const rows = technicians.map(tech => {
    const id = Number(tech.id);
    const attendance = attendanceByTech.get(id) || null;
    const manual = manualByTech.get(id) || null;
    const active = activeByTech.get(id) || { inProgress: 0, open: 0, overdue: 0 };
    const stock = stockByTech.get(id) || {
      reports: 0, usedReports: 0, noneReports: 0, pendingReports: 0, items: []
    };
    return {
      id,
      name: cleanText(tech.name || 'Teknisi', 80),
      area: cleanText(tech.area || '', 80),
      attendance: attendance ? {
        checkIn: attendance.check_in_time || '',
        checkOut: attendance.check_out_time || '',
        durationMinutes: Number(attendance.work_duration_minutes) || 0,
        status: attendance.status || ''
      } : null,
      manualReport: manual ? {
        summary: cleanText(manual.summary, 2000),
        obstacles: cleanText(manual.obstacles, 1000),
        planTomorrow: cleanText(manual.plan_tomorrow, 1000),
        updatedAt: manual.updated_at || ''
      } : null,
      ticketsCompleted: completedByTech.get(id) || 0,
      ticketsInProgress: active.inProgress,
      ticketsOpen: active.open,
      ticketsOverdue: active.overdue,
      stock,
      rating: ratingByTech.get(id) || { count: 0, average: null }
    };
  });

  const totals = {
    technicians: rows.length,
    attended: rows.filter(r => r.attendance).length,
    checkedOut: rows.filter(r => r.attendance?.checkOut).length,
    manualReports: rows.filter(r => r.manualReport).length,
    ticketsCompleted: rows.reduce((sum, r) => sum + r.ticketsCompleted, 0),
    ticketsInProgress: rows.reduce((sum, r) => sum + r.ticketsInProgress, 0),
    ticketsOpen: rows.reduce((sum, r) => sum + r.ticketsOpen, 0),
    ticketsOverdue: rows.reduce((sum, r) => sum + r.ticketsOverdue, 0),
    unassignedOpen,
    unassignedOverdue,
    stockReports: rows.reduce((sum, r) => sum + r.stock.reports, 0),
    stockPendingToday: rows.reduce((sum, r) => sum + r.stock.pendingReports, 0),
    stockPendingTotal: pendingStockTotal,
    emergencyGroups
  };
  const missingAttendance = rows.filter(r => !r.attendance).map(r => r.name);
  const missingManualReport = rows.filter(r => !r.manualReport).map(r => r.name);
  const notCheckedOut = rows
    .filter(r => r.attendance && !r.attendance.checkOut)
    .map(r => r.name);

  return {
    date,
    generatedAt: nowLocal(),
    technicians: rows,
    totals,
    missingAttendance,
    missingManualReport,
    notCheckedOut
  };
}

function formatDailyAdminReport(report) {
  const t = report.totals;
  const lines = [
    '📋 *LAPORAN HARIAN TEKNISI OTOMATIS*',
    `🗓️ ${report.date} • dibuat ${timeOnly(report.generatedAt) || '-'} WIB`,
    `👷 Teknisi aktif: ${t.technicians} • absen: ${t.attended} • pulang: ${t.checkedOut} • lapor: ${t.manualReports}`,
    `✅ Tiket selesai: ${t.ticketsCompleted} • 🔄 proses: ${t.ticketsInProgress} • 📌 terbuka: ${t.ticketsOpen} • ⏰ terlambat: ${t.ticketsOverdue}`,
    `🧰 Laporan stok hari ini: ${t.stockReports} • menunggu verifikasi: ${t.stockPendingTotal}`,
    t.unassignedOpen ? `⚠️ Tiket belum diambil teknisi: ${t.unassignedOpen}${t.unassignedOverdue ? ` (${t.unassignedOverdue} terlambat)` : ''}` : null,
    t.emergencyGroups ? `🚨 Darurat gangguan massal hari ini: ${t.emergencyGroups} laporan` : null
  ].filter(Boolean);

  if (!report.technicians.length) {
    lines.push('', 'Belum ada teknisi aktif tercatat.');
  } else {
    const count = report.technicians.length;
    const summaryLimit = Math.max(80, Math.min(300, Math.floor(3400 / count)));
    const detailLimit = Math.max(60, Math.min(160, Math.floor(1800 / count)));
    for (const tech of report.technicians) {
      lines.push('', `👤 *${tech.name}*${tech.area ? ` (${tech.area})` : ''}`);
      if (tech.attendance) {
        const duration = tech.attendance.durationMinutes
          ? ` • ${Math.floor(tech.attendance.durationMinutes / 60)}j ${tech.attendance.durationMinutes % 60}m`
          : '';
        lines.push(
          `⏰ Masuk ${timeOnly(tech.attendance.checkIn) || '-'} • ` +
          `${tech.attendance.checkOut ? `pulang ${timeOnly(tech.attendance.checkOut)}` : 'belum absen pulang'}${duration}`);
      } else {
        lines.push('⏰ Belum absen masuk');
      }
      lines.push(
        `🎫 Selesai ${tech.ticketsCompleted} • proses ${tech.ticketsInProgress} • ` +
        `terbuka ${tech.ticketsOpen} • terlambat ${tech.ticketsOverdue}` +
        (tech.rating.count ? ` • ⭐ ${tech.rating.average}/5 (${tech.rating.count})` : ''));
      if (tech.stock.reports || tech.stock.items.length) {
        const items = tech.stock.items.slice(0, 4)
          .map(item => `${item.name} x${item.quantity}${item.unit ? ' ' + item.unit : ''}`)
          .join(', ');
        const more = tech.stock.items.length > 4 ? `, +${tech.stock.items.length - 4} barang lain` : '';
        lines.push(
          `🧰 Stok: ${tech.stock.reports} laporan` +
          `${tech.stock.pendingReports ? ` (${tech.stock.pendingReports} menunggu verifikasi)` : ''}` +
          `${items ? ` • ${items}${more}` : ''}` +
          `${tech.stock.noneReports ? ` • ${tech.stock.noneReports}x tidak pakai bahan` : ''}`);
      } else {
        lines.push('🧰 Stok: belum ada laporan hari ini');
      }
      if (tech.manualReport) {
        lines.push(`📝 ${cleanText(tech.manualReport.summary, summaryLimit)}`);
        if (tech.manualReport.obstacles) {
          lines.push(`⚠️ Kendala: ${cleanText(tech.manualReport.obstacles, detailLimit)}`);
        }
        if (tech.manualReport.planTomorrow) {
          lines.push(`🗓️ Besok: ${cleanText(tech.manualReport.planTomorrow, detailLimit)}`);
        }
      } else {
        lines.push('📝 Laporan manual: belum masuk');
      }
    }
  }

  const attention = [];
  if (report.missingAttendance.length) {
    attention.push(`belum absen: ${report.missingAttendance.join(', ')}`);
  }
  if (report.missingManualReport.length) {
    attention.push(`belum lapor: ${report.missingManualReport.join(', ')}`);
  }
  if (report.notCheckedOut.length) {
    attention.push(`belum absen pulang: ${report.notCheckedOut.join(', ')}`);
  }
  if (attention.length) lines.push('', `🔎 Perlu dicek — ${attention.join(' • ')}`);
  lines.push('', 'Rekap otomatis GobesNet. Detail foto, tiket, dan stok ada di panel admin/APK admin.');

  let message = lines.join('\n');
  // Antrean WA memotong 6.000 karakter; potong rapi di sini agar akhir
  // pesan tidak hilang diam-diam dan admin tahu detailnya di panel.
  if (message.length > 5800) {
    message = message.slice(0, 5680).trimEnd() +
      '\n\n…detail dipotong agar pesan tidak terlalu panjang. Lihat panel admin/APK admin.';
  }
  return message;
}

function needsAttention(report) {
  const t = report.totals;
  return Boolean(
    report.missingAttendance.length ||
    report.missingManualReport.length ||
    t.ticketsOverdue ||
    t.unassignedOverdue ||
    t.stockPendingTotal ||
    t.emergencyGroups
  );
}

/**
 * Buat + kirim rekap satu tanggal. Aman dipanggil berulang:
 * WA admin, Telegram, dan notifikasi APK dedupe per tanggal.
 */
function sendDailyAdminReport(options = {}) {
  const date = validDate(options.date) || todayLocal();
  if (!options.force && !reportEnabled()) {
    return { sent: false, skipped: true, reason: 'nonaktif', date };
  }
  const report = collectDailyAdminReport(date);
  const message = formatDailyAdminReport(report);
  const dedupeBase = `tech-daily-admin-report:${date}`;

  let wa = { recipients: 0, queued: 0, telegramQueued: 0, whatsappQueued: 0 };
  let whatsapp = { recipients: 0, queued: 0, whatsappQueued: 0 };
  try {
    const techWaNotify = require('./techWaNotifyService');
    wa = techWaNotify.enqueueAdmins({
      dedupeBase,
      type: 'tech_daily_admin_report',
      message
    });
    whatsapp = techWaNotify.enqueueWhatsAppAdmins({
      dedupeBase,
      type: 'tech_daily_admin_report',
      message
    });
  } catch (e) {
    logger.warn('[TechDailyAdminReport] antre WA/Telegram admin gagal: ' + e.message);
  }

  let adminNotificationCreated = false;
  try {
    const adminNotify = require('./adminNotifyService');
    const t = report.totals;
    adminNotificationCreated = adminNotify.notify({
      dedupeKey: dedupeBase,
      telegramDedupeKey: 'tech-notify:' + dedupeBase,
      type: 'tech_daily_admin_report',
      severity: needsAttention(report) ? 'warning' : 'info',
      title: `📋 Laporan harian teknisi ${date}`,
      body:
        `${t.ticketsCompleted} tiket selesai, ${t.ticketsInProgress} proses, ` +
        `${t.ticketsOverdue} terlambat. Absen ${t.attended}/${t.technicians}, ` +
        `laporan manual ${t.manualReports}/${t.technicians}, ` +
        `stok menunggu verifikasi ${t.stockPendingTotal}.`,
      speech:
        `Laporan harian teknisi tanggal ${date} sudah dibuat. ` +
        `${t.ticketsCompleted} tiket selesai, ${t.ticketsInProgress} masih proses, ` +
        `${report.missingManualReport.length} teknisi belum lapor.`,
      payload: { date, totals: t }
    });
  } catch (e) {
    logger.warn('[TechDailyAdminReport] notifikasi APK admin gagal: ' + e.message);
  }

  const duplicate = wa.queued === 0 && !whatsapp.whatsappQueued && !adminNotificationCreated;
  if (wa.queued || whatsapp.whatsappQueued || adminNotificationCreated) {
    logger.info(
      `[TechDailyAdminReport] ${date}: WA admin antre ${whatsapp.whatsappQueued || 0}, ` +
      `Telegram admin antre ${wa.telegramQueued || 0}, ` +
      `notif APK admin ${adminNotificationCreated ? 'baru' : 'sudah ada'}.`);
  }
  return {
    sent: Boolean(wa.queued || whatsapp.whatsappQueued || adminNotificationCreated),
    duplicate,
    date,
    report,
    message,
    telegram: wa,
    whatsapp,
    adminNotificationCreated
  };
}

/**
 * Dipanggil cron tiap menit. Sesudah jam laporan, rekap hari itu dibuat
 * sekali; server yang sempat mati tetap mengejar di hari yang sama.
 * `nowOverride` hanya untuk tes ("YYYY-MM-DD HH:MM:SS").
 */
function maybeSendDailyAdminReport(nowOverride) {
  if (!reportEnabled()) return { sent: false, skipped: true, reason: 'nonaktif' };
  const now = String(nowOverride || nowLocal());
  const date = validDate(now.slice(0, 10)) || todayLocal();
  const clock = (now.match(/(\d{2}):(\d{2})/) || []).slice(1).join(':');
  if (!clock || clock < reportTimeSetting()) {
    return { sent: false, skipped: true, reason: 'belum waktunya', date, time: reportTimeSetting() };
  }
  return sendDailyAdminReport({ date });
}

module.exports = {
  DEFAULT_TIME,
  collectDailyAdminReport,
  formatDailyAdminReport,
  sendDailyAdminReport,
  maybeSendDailyAdminReport,
  reportEnabled,
  reportTimeSetting
};
