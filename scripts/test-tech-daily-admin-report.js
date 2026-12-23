'use strict';
/**
 * Regresi laporan harian teknisi otomatis ke admin.
 * Database sementara sungguhan: rekap absen/tiket/stok/laporan manual,
 * WA admin + Telegram + notifikasi APK admin sekali, dedupe per tanggal,
 * belum waktunya tidak kirim, dan pengaturan nonaktif dihormati.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

// ── Kaitan cron + pengaturan + updater ──
const cron = read('services/cronService.js');
ok(cron.includes("scheduleJob('* * * * *'") &&
   cron.includes('techDailyAdminReportService') &&
   cron.includes('maybeSendDailyAdminReport'),
  'cron mengecek laporan harian teknisi tiap menit');
const settingsView = read('views/admin/settings.ejs');
ok(settingsView.includes('name="tech_daily_admin_report_enabled"') &&
   settingsView.includes('name="tech_daily_admin_report_time"'),
  'Pengaturan admin punya aktif/nonaktif + jam laporan teknisi');
const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes('tech_daily_admin_report_enabled') &&
   adminPortal.includes("newSettings.tech_daily_admin_report_time = '17:10'"),
  'simpan Pengaturan menormalkan aktif + jam laporan teknisi');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techDailyAdminReportService.js'") &&
   updater.includes("'scripts/test-tech-daily-admin-report.js'"),
  'service + tes laporan harian terdaftar permanen di updater');
ok(JSON.parse(read('settings.example.json')).tech_daily_admin_report_time === '17:10',
  'contoh pengaturan jam laporan bawaan 17:10');

// ── Database sementara ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-daily-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 17:10:00');
db.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    is_active INTEGER DEFAULT 1
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    work_duration_minutes INTEGER DEFAULT 0, status TEXT
  );
  CREATE TABLE tech_daily_reports (
    id INTEGER PRIMARY KEY, technician_id INTEGER, report_date TEXT,
    summary TEXT, obstacles TEXT, plan_tomorrow TEXT, updated_at TEXT
  );
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT, due_at TEXT, completed_at TEXT, updated_at TEXT
  );
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, name TEXT, unit TEXT DEFAULT 'pcs'
  );
  CREATE TABLE tech_stock_reports (
    id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
    usage_status TEXT DEFAULT 'used', status TEXT DEFAULT 'pending',
    created_at TEXT
  );
  CREATE TABLE tech_stock_report_items (
    id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER,
    quantity INTEGER DEFAULT 1, unit TEXT DEFAULT 'pcs'
  );
  CREATE TABLE tech_ticket_ratings (
    id INTEGER PRIMARY KEY, technician_id INTEGER, stars INTEGER, created_at TEXT
  );
  CREATE TABLE tech_emergency_groups (
    id TEXT PRIMARY KEY, technician_id INTEGER, created_at TEXT
  );

  INSERT INTO technicians VALUES
    (1, 'Jajang', '081200000001', 'Mendem', 1),
    (2, 'Dedi', '081300000002', 'Panaragan', 1),
    (3, 'Teknisi Nonaktif', '081400000003', '', 0);
  INSERT INTO attendance VALUES
    (1, 'technician', 1, 'Jajang', '2026-12-21 07:55:00',
     '2026-12-21 17:00:00', 545, 'checked_out');
  INSERT INTO tech_daily_reports VALUES
    (1, 1, '2026-12-21', 'Pasang pelanggan baru dan perbaiki redaman.',
     'Hujan deras sore hari.', 'Lanjut tarik kabel area Mendem.',
     '2026-12-21 16:55:00');
  INSERT INTO tickets VALUES
    (1, 11, 1, 'Pasang baru', 'resolved', NULL,
     '2026-12-21 10:00:00', '2026-12-21 10:00:00'),
    (2, 12, 1, 'Redaman tinggi', 'closed', NULL,
     '2026-12-21 13:00:00', '2026-12-21 13:00:00'),
    (3, 13, 1, 'Internet lambat', 'in_progress',
     '2026-12-21 16:00:00', NULL, '2026-12-21 15:00:00'),
    (4, 14, 2, 'Modem mati', 'open',
     '2026-12-22 09:00:00', NULL, '2026-12-21 15:30:00'),
    (5, 15, NULL, 'Belum diambil', 'open',
     '2026-12-21 12:00:00', NULL, '2026-12-21 11:00:00'),
    (6, 16, 1, 'Kemarin selesai', 'resolved', NULL,
     '2026-12-20 10:00:00', '2026-12-20 10:00:00');
  INSERT INTO inventory_items VALUES
    (1, 'Router', 'unit'),
    (2, 'Dropcore', 'meter'),
    (3, 'Patchcore', 'pcs');
  INSERT INTO tech_stock_reports VALUES
    (1, 1, 1, 'used', 'pending', '2026-12-21 10:05:00'),
    (2, 1, 2, 'none', 'verified', '2026-12-21 13:05:00'),
    (3, 2, NULL, 'used', 'pending', '2026-12-20 10:05:00');
  INSERT INTO tech_stock_report_items VALUES
    (1, 1, 1, 1, 'unit'),
    (2, 1, 2, 500, 'meter'),
    (3, 1, 3, 10, 'pcs');
  INSERT INTO tech_ticket_ratings VALUES
    (1, 1, 5, '2026-12-21 10:30:00'),
    (2, 1, 4, '2026-12-21 13:30:00');
  INSERT INTO tech_emergency_groups VALUES
    ('darurat-1', 1, '2026-12-21 14:00:00');
`);

const settings = {
  whatsapp_admin_numbers: ['081100000009', '082200000008'],
  whatsapp_enabled: false,
  tech_daily_admin_report_enabled: true,
  tech_daily_admin_report_time: '17:10'
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key, fallback) =>
    settings[key] !== undefined ? settings[key] : fallback,
  getSettingsWithCache: () => settings
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

const tgGuard = require('../utils/telegramGuard');
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-daily'] });
tgGuard.__setSenderForTest(async () => true);
const service = require('../services/techDailyAdminReportService');

const report = service.collectDailyAdminReport('2026-12-21');
ok(report.totals.technicians === 2 && report.totals.attended === 1 &&
   report.totals.checkedOut === 1 && report.totals.manualReports === 1,
  'rekap hanya teknisi aktif: absen/pulang/lapor terhitung benar');
ok(report.totals.ticketsCompleted === 2 &&
   report.totals.ticketsInProgress === 1 &&
   report.totals.ticketsOpen === 1 &&
   report.totals.ticketsOverdue === 1,
  'tiket selesai hari itu/proses/terbuka/terlambat terhitung benar');
ok(report.totals.unassignedOpen === 1 && report.totals.unassignedOverdue === 1,
  'tiket belum diambil + terlambat ikut dilaporkan');
ok(report.totals.stockReports === 2 &&
   report.totals.stockPendingToday === 1 &&
   report.totals.stockPendingTotal === 2,
  'laporan stok hari ini + antre verifikasi total terhitung benar');
ok(report.missingAttendance.join() === 'Dedi' &&
   report.missingManualReport.join() === 'Dedi' &&
   report.notCheckedOut.length === 0,
  'teknisi belum absen/belum lapor terdeteksi');
const jajang = report.technicians.find(t => t.name === 'Jajang');
ok(jajang.stock.items.some(i => i.name === 'Router' && i.quantity === 1) &&
   jajang.stock.items.some(i => i.name === 'Dropcore' && i.quantity === 500) &&
   jajang.stock.items.some(i => i.name === 'Patchcore' && i.quantity === 10),
  'bahan terpakai router/dropcore/patchcore masuk rekap');
ok(jajang.rating.count === 2 && jajang.rating.average === 4.5,
  'penilaian pelanggan hari itu masuk rekap');

const message = service.formatDailyAdminReport(report);
ok(message.includes('LAPORAN HARIAN TEKNISI OTOMATIS') &&
   message.includes('Jajang') && message.includes('Dedi') &&
   message.includes('Hujan deras') && message.includes('Lanjut tarik kabel') &&
   message.includes('belum lapor: Dedi'),
  'pesan memuat per teknisi, kendala, rencana, dan yang belum lapor');
ok(!/Rp\s?\d/.test(message) &&
   !message.includes('081200000001') &&
   !message.includes('081300000002'),
  'pesan tanpa nominal keuangan dan tanpa nomor WA teknisi/pelanggan');
ok(message.length <= 5800, 'pesan tidak melebihi batas antrean Telegram');

const early = service.maybeSendDailyAdminReport('2026-12-21 17:09:59');
ok(early.skipped && early.reason === 'belum waktunya',
  'sebelum jam laporan tidak mengirim');
ok(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_notifications'").get(),
  'sebelum waktunya antrean Telegram belum dibuat');

const first = service.maybeSendDailyAdminReport('2026-12-21 17:10:00');
ok(first.sent && first.telegram.queued === 1 && first.whatsapp.whatsappQueued === 2,
  'tepat jam laporan WA admin (2 nomor) + Telegram antre (Imam 23 Des)');
ok(first.adminNotificationCreated === true,
  'notifikasi APK admin dibuat sekali');
const waRows = db.prepare(
  'SELECT type AS event_type, text AS message FROM telegram_notifications ORDER BY id'
).all();
ok(waRows.length === 1 &&
   waRows.every(r => r.event_type === 'tech_daily_admin_report'),
  'Telegram hanya chat admin');
const waAdminRows = db.prepare(
  "SELECT recipient_phone, recipient_role, event_type, status FROM tech_wa_notifications WHERE event_type = 'tech_daily_admin_report' ORDER BY recipient_phone"
).all();
ok(waAdminRows.length === 2 &&
   waAdminRows.every(r => r.recipient_role === 'admin_notify' && r.status === 'pending'),
  'WA rekap harian hanya nomor admin, bukan teknisi/kasir/pelanggan');
const adminRows = db.prepare(
  "SELECT type, severity, title, body, speech FROM admin_notifications WHERE type = 'tech_daily_admin_report'"
).all();
ok(adminRows.length === 1 && adminRows[0].severity === 'warning' &&
   adminRows[0].speech.includes('1 teknisi belum lapor'),
  'APK admin menerima satu notifikasi bersuara dengan peringatan belum lapor');

const second = service.maybeSendDailyAdminReport('2026-12-21 18:30:00');
ok(second.duplicate && second.telegram.queued === 0 && second.whatsapp.whatsappQueued === 0 &&
   !second.adminNotificationCreated,
  'cek ulang sesudah jam laporan tidak mengirim dobel');
ok(db.prepare('SELECT COUNT(*) AS c FROM telegram_notifications').get().c === 1 &&
   db.prepare("SELECT COUNT(*) AS c FROM tech_wa_notifications WHERE event_type = 'tech_daily_admin_report'").get().c === 2 &&
   db.prepare("SELECT COUNT(*) AS c FROM admin_notifications WHERE type = 'tech_daily_admin_report'").get().c === 1,
  'antrean WA + Telegram + notif APK tetap satu set per tanggal');

settings.tech_daily_admin_report_enabled = false;
const disabled = service.maybeSendDailyAdminReport('2026-12-22 17:10:00');
ok(disabled.skipped && disabled.reason === 'nonaktif',
  'pengaturan nonaktif menghentikan laporan otomatis');
settings.tech_daily_admin_report_enabled = true;
settings.tech_daily_admin_report_time = 'jam-rusak';
ok(service.reportTimeSetting() === '17:10',
  'jam rusak jatuh kembali ke bawaan 17:10');

console.log(`\n${n} pemeriksaan lulus.`);
process.exit(0);
