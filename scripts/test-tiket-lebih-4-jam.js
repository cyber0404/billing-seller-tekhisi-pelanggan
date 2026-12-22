'use strict';
/**
 * Regresi pengingat tiket belum selesai >4 jam.
 * Fungsional DB sementara + simulasi waktu: ambang 4 jam, eskalasi
 * 8/24/48 jam anti-spam, tiket selesai/jadwal masa depan tidak diingatkan,
 * darurat massal digabung, Telegram admin (kasir tidak ikut),
 * dan tidak dobel dengan Telegram tiket terlambat jatuh tempo.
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

// ── Unit tier/format ──
const ticketAge = require('../utils/ticketAgeReminder');
ok(ticketAge.tierForAgeHours(3.99) === null, 'di bawah 4 jam belum diingatkan');
ok(ticketAge.tierForAgeHours(4) === 4 && ticketAge.tierForAgeHours(7.9) === 4, 'tier pertama tepat 4 jam');
ok(ticketAge.tierForAgeHours(8) === 8 && ticketAge.tierForAgeHours(23.9) === 8, 'eskalasi kedua 8 jam');
ok(ticketAge.tierForAgeHours(24) === 24 && ticketAge.tierForAgeHours(47.9) === 24 &&
   ticketAge.tierForAgeHours(48) === 48, 'sesudah 24 jam diingatkan tiap kelipatan 24 jam');
ok(ticketAge.formatAge(245) === '4 jam 5 menit' && ticketAge.formatAge(1500) === '1 hari 1 jam',
  'label umur tiket terbaca manusia');

// ── DB sementara, waktu bisa dimajukan ──
let nowLocal = '2026-12-21 03:59:00';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tiket4jam-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => nowLocal);
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    pppoe_username TEXT, status TEXT DEFAULT 'active');
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, message TEXT, priority TEXT DEFAULT 'normal', status TEXT DEFAULT 'open',
    is_emergency INTEGER DEFAULT 0, emergency_group_id TEXT DEFAULT '',
    scheduled_at DATETIME, due_at DATETIME,
    created_at DATETIME, completed_at DATETIME, completion_notes TEXT);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT, employee_name TEXT,
    check_in_time TEXT, check_out_time TEXT, status TEXT);
  CREATE TABLE tech_daily_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, report_date TEXT, summary TEXT);
  CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5);
  CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER, quantity INTEGER DEFAULT 0, status TEXT DEFAULT 'available');
  CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, item_id INTEGER, technician_id INTEGER,
    type TEXT, quantity INTEGER, remaining_stock INTEGER, actor TEXT, note TEXT);
  CREATE TABLE tech_stock_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
    usage_status TEXT DEFAULT 'used', note TEXT DEFAULT '', status TEXT DEFAULT 'pending');
  CREATE TABLE tech_stock_report_items (id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER, quantity INTEGER DEFAULT 1);
  CREATE TABLE tech_wa_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT NOT NULL UNIQUE,
    recipient_phone TEXT NOT NULL, recipient_role TEXT DEFAULT 'admin',
    event_type TEXT NOT NULL, message TEXT NOT NULL, image_path TEXT DEFAULT '',
    status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0, last_error TEXT DEFAULT '',
    next_retry_at DATETIME, created_at DATETIME, sent_at DATETIME);
  INSERT INTO technicians VALUES
    (1, 'Jajang', '081200000001', 1),
    (2, 'Teknisi Dua', '081300000002', 1);
  INSERT INTO customers VALUES
    (1, 'Pelanggan A', '081400000001', 'Mendem', 'a', 'active'),
    (2, 'Pelanggan B', '081400000002', 'Mendem', 'b', 'active'),
    (3, 'Pelanggan C', '081400000003', 'Mendem', 'c', 'active');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, created_at) VALUES
    (1, 1, 1, 'Internet mati', 'in_progress', '2026-12-21 00:00:00'),
    (2, 1, 1, 'Sudah beres', 'resolved', '2026-12-20 00:00:00'),
    (4, 2, NULL, 'Belum diambil', 'open', '2026-12-21 00:00:00'),
    (99, 1, 1, 'Sudah ada WA terlambat', 'open', '2026-12-21 00:00:00');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, created_at, scheduled_at) VALUES
    (3, 1, 1, 'Jadwal nanti', 'open', '2026-12-20 18:00:00', '2026-12-21 06:00:00');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, is_emergency, emergency_group_id, created_at) VALUES
    (5, 1, 2, 'Darurat massal fiber putus', 'open', 1, 'grup-1', '2026-12-21 00:00:00'),
    (6, 2, 2, 'Darurat massal fiber putus', 'open', 1, 'grup-1', '2026-12-21 00:00:00'),
    (7, 3, 2, 'Darurat massal fiber putus', 'open', 1, 'grup-1', '2026-12-21 00:00:00');
  -- WA tiket terlambat jatuh tempo untuk tiket 99 sudah pernah terantre.
  INSERT INTO tech_wa_notifications (dedupe_key, recipient_phone, event_type, message)
    VALUES ('ticket:99:overdue:20261221040000:admin:6281100000009', '6281100000009', 'ticket_overdue', 'terlambat');
`);

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key) => {
    // Nomor Jajang merangkap admin: WA pengingat harus tetap sekali.
    if (key === 'whatsapp_admin_numbers') return ['081100000009', '081200000001'];
    if (key === 'whatsapp_enabled') return false;
    if (key === 'auto_backup_enabled') return false;
    return '';
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => '2026-12-21'
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

const tgGuard = require('../utils/telegramGuard');
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-tiket'] });
tgGuard.__setSenderForTest(async () => true);
const wa = require('../services/techWaNotifyService');
const adminNotify = require('../services/adminNotifyService');

const appAge = () => db.prepare(
  "SELECT * FROM admin_notifications WHERE type = 'ticket_age_reminder' ORDER BY id").all();
const waAge = () => {
  try {
    return db.prepare(
      "SELECT *, text AS message FROM telegram_notifications WHERE type = 'ticket_age_reminder' ORDER BY id").all();
  } catch (_) { return []; }
};

(async () => {
  let ts = Date.parse('2026-12-21T03:59:00+07:00');

  // 03.59 — belum 4 jam: diam.
  await adminNotify.scanOnce(ts);
  let r = wa.scanTicketAgeReminders();
  ok(appAge().length === 0 && r.queued === 0, 'tiket umur 3 jam 59 menit belum diingatkan');

  // 04.00 — tepat 4 jam.
  nowLocal = '2026-12-21 04:00:00';
  await adminNotify.scanOnce(ts += 60000);
  r = wa.scanTicketAgeReminders();
  const app4 = appAge();
  ok(app4.length === 4, 'notif aplikasi: tiket 1, belum-diambil, grup darurat (1 gabungan), tiket 99');
  ok(app4.some(x => x.title.includes('Tiket #1') && x.body.includes('Jajang')),
    'pengingat menyebut pelanggan dan teknisi penanggung jawab');
  ok(app4.some(x => x.speech.includes('belum diambil teknisi')),
    'tiket belum diambil dibacakan agar admin segera menugaskan');
  const emerg = app4.find(x => x.title.includes('Darurat massal'));
  ok(emerg && emerg.body.includes('3 tiket') && emerg.severity === 'critical',
    '3 tiket darurat massal digabung satu pengingat kritis, bukan 3 bunyi');
  ok(!app4.some(x => x.title.includes('#2') || x.title.includes('#3')),
    'tiket selesai dan tiket jadwal masa depan tidak diingatkan');
  ok(app4.filter(x => x.severity === 'warning').length === 3,
    'pengingat 4 jam biasa severity warning (suara keras hanya kritis)');
  // Telegram: tiket1 + belum-diambil + darurat gabungan = 3;
  // tiket 99 dilewati (sudah Telegram terlambat). Teknisi via aplikasi.
  ok(waAge().length === 3,
    'Telegram admin satu per grup, kasir tidak ikut, WA 0');
  ok(!waAge().some(x => x.message.includes('#99')),
    'tier 4 jam tidak dobel dengan Telegram tiket terlambat jatuh tempo');
  ok(waAge().every(x => x.message.includes('4 jam')),
    'isi Telegram menyebut umur tiket 4 jam');

  // Scan ulang di jam yang sama: tidak spam.
  await adminNotify.scanOnce(ts += 60000);
  r = wa.scanTicketAgeReminders();
  ok(appAge().length === 4 && r.queued === 0, 'scan berulang tidak mengulang pengingat yang sama');

  // 08.00 — eskalasi 8 jam, termasuk tiket 99 yang tadi dilewati.
  nowLocal = '2026-12-21 08:00:00';
  await adminNotify.scanOnce(ts += 4 * 3600000);
  r = wa.scanTicketAgeReminders();
  ok(appAge().length === 8, 'eskalasi 8 jam membunyikan pengingat kedua');
  ok(waAge().length === 7 && waAge().some(x => x.message.includes('#99')),
    'eskalasi 8 jam Telegram terkirim lagi termasuk tiket yang tier 4 jamnya dilewati');

  // Tiket 1 selesai sebelum 24 jam: berhenti diingatkan.
  db.prepare("UPDATE tickets SET status='resolved', completed_at=? WHERE id=1").run(nowLocal);

  // Besok 00.00 — 24 jam: kritis.
  nowLocal = '2026-12-22 00:00:00';
  await adminNotify.scanOnce(ts += 16 * 3600000);
  r = wa.scanTicketAgeReminders();
  const app24 = appAge().filter(x => x.dedupe_key.endsWith(':24h'));
  ok(app24.length === 3 && app24.every(x => x.severity === 'critical'),
    'belum selesai 24 jam jadi kritis; tiket yang sudah selesai berhenti diingatkan');
  ok(waAge().length === 11, 'Telegram eskalasi 24 jam terkirim');

  // 30 jam — tiket biasa masih tier 24: diam. Satu-satunya yang baru
  // adalah tiket jadwal #3 yang tepat 24 jam dari jadwalnya (06.00 kemarin),
  // membuktikan umur tiket jadwal dihitung dari jadwal, bukan dibuat.
  nowLocal = '2026-12-22 06:00:00';
  const beforeApp = appAge().length;
  await adminNotify.scanOnce(ts += 6 * 3600000);
  r = wa.scanTicketAgeReminders();
  const newAt30 = appAge().slice(beforeApp);
  ok(newAt30.length === 1 && newAt30[0].title.includes('Tiket #3') &&
     newAt30[0].dedupe_key.endsWith(':24h'),
    'umur 30 jam tidak spam; tiket jadwal diingatkan dari jam jadwalnya');
  ok(waAge().length === 12, 'Telegram 30 jam hanya untuk tiket jadwal yang baru melewati 24 jam');

  // 48 jam — pengingat harian berikutnya.
  nowLocal = '2026-12-23 00:00:00';
  await adminNotify.scanOnce(ts += 18 * 3600000);
  r = wa.scanTicketAgeReminders();
  ok(appAge().some(x => x.dedupe_key.endsWith(':48h')) && waAge().length > 12,
    'belum selesai 48 jam diingatkan lagi (harian)');

  // ── Statis: penjadwal, anomali, registrasi permanen ──
  const waSrc = read('services/techWaNotifyService.js');
  ok(waSrc.includes('scanOverdue(); scanTicketAgeReminders();'),
    'penjadwal 5 menit menjalankan scan tiket >4 jam');
  const anomaly = read('services/anomalyHealthService.js');
  ok(anomaly.includes('Tiket belum selesai lebih dari 4 jam') &&
     anomaly.includes('Tiket belum selesai lebih dari 1 hari'),
    'panel anomali admin menampilkan tiket >4 jam dan >1 hari');
  const updater = read('services/gobesnetUpdateService.js');
  ok(updater.includes("'utils/ticketAgeReminder.js'") &&
     updater.includes("'scripts/test-tiket-lebih-4-jam.js'"),
    'util + tes terdaftar permanen di updater');
  const adminSrc = read('services/adminNotifyService.js');
  ok(adminSrc.includes("type: 'ticket_age_reminder'") &&
     !adminSrc.includes("type: 'payment', severity: 'warning'"),
    'tipe pengingat bukan pembayaran (kasir hanya notif pembayaran)');

  console.log(`\n${n} pemeriksaan lulus.`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
