'use strict';
/**
 * WA Imam 23 Des — fixture terisolasi, TANPA WA/Telegram asli:
 * - Absen teknisi, tiket selain laporan selesai (baru/status/
 *   penugasan/terlambat), laporan harian teknisi (manual+rekap),
 *   pendaftaran baru: WA admin (+pelanggan/pendaftar) + Telegram
 *   + aplikasi, satu pintu antrean + waGuard.
 * - Darurat/monitoring WA HANYA empat: tiket >1 hari (1x/tiket/
 *   hari), stok kritis (1x masuk/habis + ringkasan harian) +
 *   laporan stok menunggu verifikasi (1x/laporan), brute-force
 *   (langsung lolos jam tenang, dedupe IP/kejadian), e-wallet
 *   belum cocok >=5 (ringkasan 1x/hari/naik besar >=5).
 * - Darurat gangguan massal + monitoring lain Telegram+aplikasi.
 * - Jam tenang antre pagi, WA putus tidak membakar attempts,
 *   purge tidak membuang antrean routing baru.
 * Pembayaran tidak disentuh (e-wallet hanya dibaca jumlahnya).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } else console.log('ok -', label); }
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-wa-routing-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-23 10:00:00');
db.getAppSetting = () => 0;
db.saveAppSetting = () => {};
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, address TEXT,
    area TEXT, package_id INTEGER, pppoe_username TEXT, status TEXT DEFAULT 'active', notes TEXT DEFAULT '');
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, message TEXT, status TEXT DEFAULT 'open', priority TEXT DEFAULT 'normal',
    is_emergency INTEGER DEFAULT 0, emergency_group_id TEXT DEFAULT '',
    scheduled_at TEXT, due_at TEXT, completed_at TEXT, completion_notes TEXT,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_in_lat TEXT, check_in_lng TEXT,
    check_in_note TEXT, check_in_photo TEXT, check_out_time TEXT, check_out_lat TEXT,
    check_out_lng TEXT, check_out_note TEXT, check_out_photo TEXT,
    work_duration_minutes INTEGER DEFAULT 0, status TEXT);
  CREATE TABLE tech_daily_reports (id INTEGER PRIMARY KEY, technician_id INTEGER,
    report_date TEXT, summary TEXT, obstacles TEXT, plan_tomorrow TEXT);
  CREATE TABLE tech_monitor_events (id INTEGER PRIMARY KEY, type TEXT, severity TEXT,
    title TEXT, body TEXT, payload_json TEXT DEFAULT '{}');
  CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5);
  CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER, quantity INTEGER DEFAULT 0, status TEXT DEFAULT 'available');
  CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, type TEXT, quantity INTEGER,
    remaining_stock INTEGER, actor TEXT, note TEXT, item_id INTEGER, technician_id INTEGER);
  CREATE TABLE tech_stock_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
    usage_status TEXT DEFAULT 'used', note TEXT DEFAULT '', status TEXT DEFAULT 'pending');
  CREATE TABLE tech_stock_report_items (id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER, quantity INTEGER DEFAULT 1);
  CREATE TABLE webhook_payment_notifs (id INTEGER PRIMARY KEY, parsed_ok INTEGER DEFAULT 1,
    matched_invoice_id INTEGER, matched_voucher_order_id INTEGER,
    matched_donation_order_id INTEGER, matched_topup_request_id INTEGER, content TEXT DEFAULT '');
  INSERT INTO packages VALUES (1, 'Paket Uji 20Mbps');
  INSERT INTO technicians VALUES (1, 'Teknisi Uji', '081200000301', 1);
  INSERT INTO customers VALUES (1, 'Pelanggan Uji', '081200000199', 'Jl. Uji No. 1', 'Mendem', 1, 'uji1', 'active', '');
  INSERT INTO inventory_items VALUES (1, 'Router Uji', 'pcs', 2), (2, 'Kabel Uji', 'meter', 5);
  INSERT INTO inventory_stock VALUES (1, 1, 100, 'available'), (2, 2, 1, 'available');
`);

const settings = {
  whatsapp_admin_numbers: ['081200000099', '081200000098'],
  whatsapp_enabled: true,
  timezone: 'Asia/Jakarta',
  wa_guard_quiet_start: 21,
  wa_guard_quiet_end: 6
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key, fallback) => (key in settings ? settings[key] : fallback),
  getBroadcastDelaySeconds: () => 15
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

const guard = require('../utils/telegramGuard');
const tgSent = [];
guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-wa-routing'] });
guard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });
guard._state.lastSentByChat.clear();

const techWa = require('../services/techWaNotifyService');
const adminNotify = require('../services/adminNotifyService');
const waGuard = require('../utils/waGuard');
// WA putus dulu: antrean menunggu, attempts tidak dibakar.
techWa.__setSenderForTest(async () => { throw new Error('Bot WhatsApp belum terhubung'); });

const waRows = (like) => db.prepare(
  'SELECT * FROM tech_wa_notifications WHERE dedupe_key LIKE ? ORDER BY id').all(like);
const waCount = (like) => waRows(like).length;
const tick = () => new Promise(r => setImmediate(r));
const NOW = Date.parse('2026-12-23T03:00:00Z'); // 10.00 WIB

(async () => {
  // ── Matriks + label ──
  for (const t of ['attendance_checkin', 'ticket_new', 'ticket_status', 'ticket_assigned',
    'ticket_overdue', 'daily_report', 'tech_daily_admin_report', 'customer_new',
    'stock_critical', 'stock_critical_summary', 'stock_report_new', 'ewallet_unmatched_summary']) {
    ok(guard.routeFor(t) === 'wa+telegram+aplikasi' && guard.waInternalAllowed(t), `matriks ${t} WA+Telegram+aplikasi`);
  }
  for (const t of ['emergency', 'mass_offline', 'monitoring_alert', 'stock_recovered']) {
    ok(guard.routeFor(t) === 'telegram+aplikasi' && !guard.waInternalAllowed(t), `matriks ${t} Telegram+aplikasi saja`);
  }
  for (const f of ['views/admin/whatsapp.ejs', 'views/admin/settings.ejs']) {
    const ui = read(f);
    ok(ui.includes('Darurat/monitoring yang masuk WA admin hanya empat') &&
       ui.includes('tiket belum selesai &gt;1 hari') &&
       ui.includes('stok kritis') && ui.includes('laporan stok teknisi menunggu verifikasi') &&
       ui.includes('brute-force') && ui.includes('e-wallet belum cocok menumpuk ≥5') &&
       ui.includes('darurat gangguan massal (satu notifikasi gabungan'),
      f + ' label empat darurat/monitoring + definisi darurat rinci');
    ok(ui.includes('absen teknisi masuk/pulang') && ui.includes('pendaftaran baru') &&
       ui.includes('laporan harian teknisi (manual + rekap otomatis)'),
      f + ' label absen/laporan harian/pendaftaran WA');
  }
  const anomaly = read('services/anomalyHealthService.js');
  ok(anomaly.includes('Tiket >1 hari masuk WA admin 1x per tiket per hari') &&
     anomaly.includes('WA admin hanya bila tiket melewati 1 hari') &&
     !anomaly.includes('Pengingat WA + aplikasi sudah dikirim ke admin dan teknisi'),
    'teks monitoring tiket >1 hari lurus dengan kode');
  // Brute-force: sudah WA alert lolos jam tenang + dedupe IP/kejadian.
  const watchdog = read('services/securityWatchdogService.js');
  ok(watchdog.includes("category: 'alert'") &&
     watchdog.includes('login_failed:app:${type}:${ip}:') &&
     watchdog.includes('alertCooldownMs = 60 * 60 * 1000'),
    'brute-force WA alert + dedupe IP/portal per jam');
  ok(read('services/whatsappBot.mjs').includes('waGuard.run'),
    'sendWA brute-force lewat waGuard satu pintu');

  // ── Baseline scanner (stok Kabel sudah kritis: ringkasan harian 1x) ──
  await adminNotify.scanOnce(NOW);
  ok(waCount('stock-critical-summary:%') === 2, 'ringkasan harian stok kritis WA 2 admin (baseline)');
  ok(waCount('stock-critical:%') === 0, 'baseline stok lama tidak WA per barang');
  await adminNotify.scanOnce(NOW + 60000);
  ok(waCount('stock-critical-summary:%') === 2, 'ringkasan stok kritis tidak dobel hari sama');

  // ── Absen teknisi ──
  const attIn = techWa.notifyAttendance({ attendanceId: 501, type: 'checkin',
    techName: 'Teknisi Uji', time: '2026-12-23 07:00:00', lat: '-7.1', lng: '110.1', note: '', photoPath: '' });
  ok(attIn.telegramQueued === 1 && attIn.whatsappQueued === 2, 'absen masuk WA 2 admin + Telegram');
  const attOut = techWa.notifyAttendance({ attendanceId: 501, type: 'checkout',
    techName: 'Teknisi Uji', time: '2026-12-23 17:00:00', durationMinutes: 600 });
  ok(attOut.whatsappQueued === 2, 'absen pulang WA 2 admin');
  ok(techWa.notifyAttendance({ attendanceId: 501, type: 'checkin', techName: 'Teknisi Uji' }).whatsappQueued === 0,
    'absen sama dedupe WA tidak dobel');

  // ── Laporan harian manual + rekap ──
  const daily = techWa.notifyDailyReport({ techId: 1, techName: 'Teknisi Uji',
    report: { id: 601, report_date: '2026-12-23', summary: 'Pasang 2 pelanggan', obstacles: 'Hujan', plan_tomorrow: 'Survei' },
    stats: null });
  ok(daily.telegramQueued === 1 && daily.whatsappQueued === 2, 'laporan harian manual WA admin + Telegram');
  const recap = require('../services/techDailyAdminReportService')
    .sendDailyAdminReport({ date: '2026-12-23', force: true });
  ok(recap.whatsapp.whatsappQueued === 2 && recap.telegram.telegramQueued === 1 && recap.adminNotificationCreated,
    'rekap harian teknisi WA admin + Telegram + aplikasi');
  const recapDup = require('../services/techDailyAdminReportService')
    .sendDailyAdminReport({ date: '2026-12-23', force: true });
  ok(recapDup.whatsapp.whatsappQueued === 0, 'rekap harian dedupe per tanggal');

  // ── Pendaftaran baru ──
  const reg = techWa.notifyNewRegistration({ customerId: 701, name: 'Pendaftar Uji',
    phone: '081200000701', address: 'Jl. Daftar No. 2', packageName: 'Paket Uji 20Mbps' });
  ok(reg.adminWhatsappQueued === 2 && reg.customerWhatsappQueued === 1,
    'pendaftaran WA 2 admin + 1 pendaftar');
  ok(techWa.notifyNewRegistration({ customerId: 701, name: 'Pendaftar Uji', phone: '081200000701' }).whatsappQueued === 0,
    'pendaftaran sama dedupe tidak dobel');

  // ── Tiket baru/status/penugasan ──
  db.prepare(`INSERT INTO tickets (id, customer_id, technician_id, subject, message, status, created_at, updated_at)
    VALUES (801, 1, NULL, 'Internet mati uji', 'LOS merah', 'open', '2026-12-23 09:00:00', '2026-12-23 09:00:00')`).run();
  const tNew = techWa.notifyTicketNew({ ticketId: 801, source: 'Uji' });
  ok(tNew.adminWhatsappQueued === 2 && tNew.customerWhatsappQueued === 1, 'tiket baru WA admin + pelanggan');
  ok(techWa.notifyTicketNew({ ticketId: 801 }).whatsappQueued === 0, 'tiket baru dedupe tidak dobel');
  db.prepare("UPDATE tickets SET technician_id = 1, status = 'in_progress', updated_at = '2026-12-23 09:30:00' WHERE id = 801").run();
  const tAssign = techWa.notifyTicketAssigned({ ticketId: 801, technicianId: 1, techName: 'Teknisi Uji' });
  ok(tAssign.adminWhatsappQueued === 2 && tAssign.customerWhatsappQueued === 1, 'penugasan WA admin + pelanggan');
  const tStatus = techWa.notifyTicketStatusChanged({ ticketId: 801, fromStatus: 'open', toStatus: 'in_progress', actorName: 'Teknisi Uji' });
  ok(tStatus.adminWhatsappQueued === 2 && tStatus.customerWhatsappQueued === 1 && tStatus.telegramQueued === 1,
    'status tiket WA admin + pelanggan + Telegram');
  ok(techWa.notifyTicketStatusChanged({ ticketId: 801, fromStatus: 'open', toStatus: 'in_progress' }).whatsappQueued === 0,
    'status sama dedupe WA tidak dobel');

  // ── Darurat massal: Telegram saja ──
  const emerg = techWa.notifyEmergency({ groupId: 'uji-grup-1', title: 'Gangguan massal uji',
    message: 'uji', created: 3, targetCustomers: 3, techName: 'Teknisi Uji' });
  ok(emerg.telegramQueued === 1 && emerg.whatsappQueued === 0, 'darurat massal Telegram saja, WA 0');
  db.prepare(`INSERT INTO tickets (id, customer_id, subject, message, status, is_emergency, emergency_group_id, due_at, created_at, updated_at)
    VALUES (802, 1, 'Darurat uji', 'x', 'open', 1, 'uji-grup-1', '2026-12-20 10:00:00', '2026-12-20 10:00:00', '2026-12-20 10:00:00')`).run();
  ok(techWa.notifyTicketNew({ ticketId: 802 }).whatsappQueued === 0, 'tiket darurat tidak ikut WA tiket baru');

  // ── Tiket >1 hari WA 1x/hari; 5 jam Telegram saja ──
  db.prepare(`INSERT INTO tickets (id, customer_id, technician_id, subject, message, status, created_at, updated_at)
    VALUES (803, 1, 1, 'Tiket tua uji', 'x', 'in_progress', '2026-12-21 09:00:00', '2026-12-21 09:00:00'),
           (804, 1, 1, 'Tiket 5 jam uji', 'x', 'in_progress', '2026-12-23 05:00:00', '2026-12-23 05:00:00')`).run();
  const age1 = techWa.scanTicketAgeReminders();
  ok(age1.whatsappQueued === 2, 'tiket >1 hari WA 2 admin (tiket 5 jam tidak WA)');
  ok(waCount('ticket-age-wa:803:%') === 2 && waCount('ticket-age-wa:804:%') === 0,
    'WA umur hanya tiket >1 hari');
  const age2 = techWa.scanTicketAgeReminders();
  ok(age2.whatsappQueued === 0, 'tiket >1 hari WA 1x per tiket per hari');

  // ── Tiket terlambat (jatuh tempo) WA admin; darurat tidak ──
  db.prepare(`INSERT INTO tickets (id, customer_id, technician_id, subject, message, status, due_at, created_at, updated_at)
    VALUES (805, 1, 1, 'Tiket terlambat uji', 'x', 'in_progress', '2026-12-22 10:00:00', '2026-12-22 09:00:00', '2026-12-22 09:00:00')`).run();
  const overdue = techWa.scanOverdue();
  ok(overdue.whatsappQueued === 2 && waCount('ticket:805:overdue:%:wa:%') === 2 &&
     waCount('ticket:802:overdue:%:wa:%') === 0,
    'tiket terlambat WA admin, tiket darurat terlambat tidak WA');

  // ── Stok kritis transisi + habis + pulih ──
  db.prepare('UPDATE inventory_stock SET quantity = 2 WHERE item_id = 1').run();
  await adminNotify.scanOnce(NOW + 120000);
  ok(waCount('stock-critical:1:%') === 2, 'stok masuk kritis WA 2 admin 1x');
  await adminNotify.scanOnce(NOW + 180000);
  ok(waCount('stock-critical:1:%') === 2, 'masih kritis tidak spam WA');
  db.prepare('UPDATE inventory_stock SET quantity = 0 WHERE item_id = 1').run();
  await adminNotify.scanOnce(NOW + 240000);
  ok(waCount('stock-critical:1:0:%') === 2, 'stok habis WA 2 admin 1x lagi');
  const waBeforeRecover = waCount('%');
  db.prepare('UPDATE inventory_stock SET quantity = 50 WHERE item_id = 1').run();
  await adminNotify.scanOnce(NOW + 300000);
  ok(waCount('%') === waBeforeRecover, 'stok pulih Telegram+aplikasi saja, WA 0');

  // ── Laporan stok menunggu verifikasi 1x/laporan ──
  db.prepare("INSERT INTO tech_stock_reports (id, technician_id, ticket_id, usage_status, note, status) VALUES (901, 1, 801, 'used', 'ganti konektor', 'pending')").run();
  db.prepare('INSERT INTO tech_stock_report_items (report_id, item_id, quantity) VALUES (901, 2, 3)').run();
  await adminNotify.scanOnce(NOW + 360000);
  ok(waCount('stock-report:901:%') === 2, 'laporan stok menunggu verifikasi WA 2 admin');
  await adminNotify.scanOnce(NOW + 420000);
  ok(waCount('stock-report:901:%') === 2, 'laporan stok sama tidak dobel WA');

  // ── E-wallet belum cocok: ambang, harian, naik besar ──
  const addEwallet = (count) => {
    const ins = db.prepare('INSERT INTO webhook_payment_notifs (parsed_ok) VALUES (1)');
    for (let i = 0; i < count; i++) ins.run();
  };
  addEwallet(4);
  await adminNotify.scanOnce(NOW + 480000);
  ok(waCount('ewallet-unmatched:%') === 0, 'e-wallet belum cocok 4 (<5) tidak WA');
  addEwallet(1);
  await adminNotify.scanOnce(NOW + 540000);
  ok(waCount('ewallet-unmatched:%') === 2, 'e-wallet belum cocok 5 ringkasan WA 2 admin');
  await adminNotify.scanOnce(NOW + 600000);
  ok(waCount('ewallet-unmatched:%') === 2, 'e-wallet ringkasan tidak dobel hari sama');
  addEwallet(4);
  await adminNotify.scanOnce(NOW + 660000);
  ok(waCount('ewallet-unmatched:%') === 2, 'e-wallet naik 4 belum besar tidak WA lagi');
  addEwallet(1);
  await adminNotify.scanOnce(NOW + 720000);
  ok(waCount('ewallet-unmatched:%') === 4, 'e-wallet naik besar >=5 ringkasan WA lagi');
  ok(adminNotify._internals.ewalletSummaryDecision({ count: 4, date: '2026-12-24', last: null }).notify === false,
    'keputusan e-wallet di bawah ambang tidak notify');

  // ── Purge basi + WA putus tidak membakar attempts ──
  await tick(); await tick();
  db.prepare("UPDATE tech_wa_notifications SET created_at = datetime(NOW_LOCAL(), '-3 hours') WHERE status = 'pending'").run();
  techWa.purgeStaleQueue();
  const pending = db.prepare("SELECT COUNT(*) c FROM tech_wa_notifications WHERE status = 'pending'").get().c;
  ok(pending > 0 && waRows('%').every(r => r.status !== 'failed'),
    'purge tidak membuang antrean WA routing baru walau >60 menit');
  ok(waRows('%').every(r => Number(r.attempts) === 0),
    'WA putus: attempts tidak dibakar, antrean menunggu');

  // ── Jam tenang antre pagi; brute alert lolos ──
  const jakartaHour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }).format(new Date())) % 24;
  settings.wa_guard_quiet_start = jakartaHour;
  settings.wa_guard_quiet_end = (jakartaHour + 1) % 24;
  ok(Boolean(waGuard.holdReason('notification')), 'jam tenang menahan WA notifikasi');
  ok(waGuard.holdReason('alert') === null, 'brute-force alert lolos jam tenang');
  techWa.__setSenderForTest(null);
  db.prepare("UPDATE tech_wa_notifications SET next_retry_at = NULL WHERE status = 'pending'").run();
  const held = await techWa.processQueue();
  ok(held.skipped && /ditahan/.test(held.reason || ''), 'antrean WA menunggu pagi saat jam tenang');
  ok(db.prepare("SELECT COUNT(*) c FROM tech_wa_notifications WHERE status = 'pending' AND attempts > 0").get().c === 0,
    'jam tenang tidak membakar attempts');
  settings.wa_guard_quiet_start = 21;
  settings.wa_guard_quiet_end = 6;
  // Paksa bukan jam tenang berapa pun jam tes berjalan.
  settings.wa_guard_quiet_start = (jakartaHour + 2) % 24;
  settings.wa_guard_quiet_end = (jakartaHour + 3) % 24;

  // ── Pagi: fixture terkirim serial kategori notification ──
  const waSent = [];
  techWa.__setSenderForTest(async (phone, message, imagePath, row) => {
    waSent.push({ phone, type: row.event_type, role: row.recipient_role });
    return true;
  });
  for (let i = 0; i < 10; i++) {
    await techWa.processQueue(50);
    if (!db.prepare("SELECT COUNT(*) c FROM tech_wa_notifications WHERE status = 'pending'").get().c) break;
  }
  ok(db.prepare("SELECT COUNT(*) c FROM tech_wa_notifications WHERE status = 'pending'").get().c === 0 &&
     waSent.length > 10, 'antrean WA terkirim fixture sesudah jam tenang');
  ok(waSent.some(m => m.type === 'attendance_checkin') &&
     waSent.some(m => m.type === 'ticket_new_customer') &&
     waSent.some(m => m.type === 'registration_customer') &&
     waSent.some(m => m.type === 'stock_critical') &&
     waSent.some(m => m.type === 'ewallet_unmatched_summary'),
    'fixture WA memuat absen/tiket/pendaftaran/stok/e-wallet');
  await guard.processQueue();
  ok(tgSent.length > 0, 'Telegram fixture terkirim (semua notifikasi tetap Telegram)');

  // ── Sweep jalur pemanggil ──
  ok(read('routes/customerPortal.js').includes('notifyNewRegistration') &&
     read('routes/customerPortal.js').includes('notifyTicketNew'),
    'portal: pendaftaran + tiket baru lewat satu pintu');
  ok(read('routes/customerAPI.js').includes('notifyTicketNew') &&
     read('routes/customerAPI.js').includes("fromStatus: 'open', toStatus: 'in_progress'"),
    'API: tiket baru + ambil tiket status WA');
  ok(read('routes/adminPortal.js').includes('notifyTicketAssigned'),
    'admin: penugasan WA');
  ok(read('services/whatsappBot.mjs').includes('notifyCustomer: false'),
    'bot WA: tiket baru WA admin tanpa dobel konfirmasi pelanggan');
  ok(read('services/techWaNotifyService.js').includes("category: isPayment ? 'payment' : 'notification'"),
    'kategori WA notification lewat waGuard (pembayaran tidak disentuh)');

  console.log(`test-wa-absen-tiket-laporan-pendaftaran-monitoring-20261223: ${n} pemeriksaan, ${process.exitCode ? 'ADA GAGAL' : 'semua lulus'}`);
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
