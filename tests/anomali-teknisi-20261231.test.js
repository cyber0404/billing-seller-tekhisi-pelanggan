'use strict';
/* Anomali TEKNISI saja (31 Des 2026), fixture sqlite in-memory,
   tanpa WA asli/data live:
   1 checklist keluhan vs umum satu definisi admin=APK=web,
   2 notifikasi mati popup+bunyi admin + force-stop/lama tidak
     polling sekali per episode + banner jujur,
   3 teguran 1 jam hanya teknisi aktif bertugas/absen sah,
     teks tugas umum benar,
   4 briefing teknisi tanpa "pukul null", hitung utuh bukan
     cap 20, status legacy, tertunggak tampil,
   5 WA teguran tertahan dicek ulang sebelum terkirim,
   6 absen masuk web saat zombie: tanggal sesi + pulang dulu.
   Jalankan:
   NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/anomali-teknisi-20261231.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW_LOCAL = '2026-12-31 10:00:00';
const NOW_MS = Date.parse('2026-12-31T10:00:00+07:00');

const sqlite = new DatabaseSync(':memory:');
sqlite.function('NOW_LOCAL', () => NOW_LOCAL);
sqlite.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, username TEXT, password TEXT, name TEXT,
    phone TEXT, area TEXT, is_active INTEGER, created_at TEXT);
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    address TEXT DEFAULT '');
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, subject TEXT,
    message TEXT DEFAULT '', status TEXT, technician_id INTEGER,
    category TEXT DEFAULT '', source TEXT DEFAULT '',
    priority TEXT DEFAULT 'normal', scheduled_at TEXT, due_at TEXT,
    created_at TEXT, updated_at TEXT, completed_at TEXT,
    checklist_json TEXT DEFAULT '', is_emergency INTEGER DEFAULT 0,
    emergency_group_id TEXT DEFAULT '', technician_notes TEXT DEFAULT '',
    completion_notes TEXT DEFAULT '');
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    status TEXT, check_in_lat TEXT, check_in_lng TEXT,
    check_out_lat TEXT, check_out_lng TEXT, check_in_note TEXT,
    check_out_note TEXT, check_in_photo TEXT, check_out_photo TEXT,
    work_duration_minutes INTEGER DEFAULT 0);
  INSERT INTO customers VALUES (1,'Pelanggan Satu','081200000101','Utara','Jl. Satu');
`);
const settingsMap = {
  timezone: 'Asia/Jakarta',
  whatsapp_admin_numbers: '081200000099',
  telegram_enabled: 'true', telegram_bot_token: 'x',
  telegram_admin_id: '1', attendance_geofencing: 'false'
};
const dbStub = {
  prepare: (sql) => sqlite.prepare(sql),
  exec: (sql) => sqlite.exec(sql),
  transaction: (fn) => (...args) => {
    sqlite.exec('BEGIN');
    try { const r = fn(...args); sqlite.exec('COMMIT'); return r; }
    catch (e) { try { sqlite.exec('ROLLBACK'); } catch (_) {} throw e; }
  }
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => (k in settingsMap ? settingsMap[k] : fb),
      getSettings: () => ({ ...settingsMap }),
      getCurrentDateInTimezone: () => '2026-12-31',
      parseDateInTimezone: (s) =>
        new Date(String(s).trim().replace(' ', 'T') + '+07:00')
    };
  }
  if (/config\/database$/.test(request)) return dbStub;
  return origLoad.call(this, request, ...args);
};

const sopChecklist = require('../utils/techSopChecklist');
const sop = require('../utils/techTaskSop');
const matrix = require('../utils/notificationMatrix');
const ticketAge = require('../utils/ticketAgeReminder');
const ticketSvc = require('../services/ticketService');
const adminNotify = require('../services/adminNotifyService');
const techWa = require('../services/techWaNotifyService');
const briefing = require('../services/morningBriefingService');
const attendanceSvc = require('../services/attendanceService');
const telegram = require('../utils/telegramGuard');
try {
  telegram.__setConfigForTest({ enabled: true, hasToken: true, chats: ['1'] });
  telegram.__setSenderForTest(async () => true);
} catch (_) {}
test.after(() => { setTimeout(() => process.exit(process.exitCode || 0), 200); });

const insTech = (id, name, active = 1) => sqlite.prepare(
  `INSERT INTO technicians (id,username,password,name,phone,area,is_active,created_at)
   VALUES (?,?, 'x', ?, '081200000010', '', ?, '2026-12-01 07:00:00')`)
  .run(id, 'tek' + id, name, active);
const insAtt = (id, techId, checkIn, checkOut, status) => sqlite.prepare(
  `INSERT INTO attendance (id,employee_type,employee_id,employee_name,
     check_in_time,check_out_time,status) VALUES (?,?,?,?,?,?,?)`)
  .run(id, 'technician', techId, 'Tek' + techId, checkIn, checkOut, status);
const insTicket = (row) => sqlite.prepare(
  `INSERT INTO tickets (id,customer_id,subject,status,technician_id,
     category,source,created_at,updated_at,scheduled_at,completed_at,
     checklist_json)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  row.id, row.customer_id ?? null, row.subject || ('Tugas ' + row.id),
  row.status || 'open', row.technician_id ?? null,
  row.category || '', row.source || '',
  row.created_at || '2026-12-31 08:00:00',
  row.updated_at || row.created_at || '2026-12-31 08:00:00',
  row.scheduled_at || null, row.completed_at || null,
  row.checklist_json || '');

// ── 1. Checklist satu definisi ──────────────────────────────
test('1 checklist: berpelanggan=pelanggan, tanpa pelanggan=umum', () => {
  const cases = [
    [{ customer_id: 1, category: 'keluhan' }, 'pelanggan'],
    [{ customer_id: 1, category: 'perbaikan' }, 'pelanggan'],
    [{ customer_id: 1, category: 'pemasangan' }, 'pelanggan'],
    [{ customer_id: 1, category: '' }, 'pelanggan'],
    [{ customer_id: 1, category: 'cek-jalur' }, 'umum'],
    [{ customer_id: 1, category: 'stok' }, 'umum'],
    [{ customer_id: null, category: 'keluhan' }, 'umum'],
    [{ customer_id: 0, category: 'perbaikan' }, 'umum'],
    [{ customer_id: null, category: 'umum' }, 'umum']
  ];
  for (const [ticket, want] of cases) {
    const info = sopChecklist.checklistKindForTicket(ticket);
    assert.equal(info.checklistType, want, JSON.stringify(ticket));
    assert.equal(info.isConsumer, want === 'pelanggan');
    assert.equal(info.isConsumer, sop.isConsumerTicket(ticket));
  }
  const pelanggan = sopChecklist.checklistLabelsForTicket(
    { customer_id: 1, category: 'perbaikan' }, ['Ekstra admin']);
  assert.equal(pelanggan.length, 9);
  for (const frag of ['Redaman RX', 'PPPoE', 'WiFi SSID',
      'Internet dites di HP pelanggan']) {
    assert.ok(pelanggan.some(l => l.includes(frag)), frag);
  }
  const umum = sopChecklist.checklistLabelsForTicket(
    { customer_id: null, category: 'keluhan' }, ['Ekstra admin']);
  assert.deepEqual(umum, sop.GENERAL_CHECKLIST_ITEMS);
  // Form web per tiket sama definisi.
  const formUmum = sopChecklist.checklistFromWebForm(
    { sop_checklist: ['0', '1', '2', '3', '4'] }, ['Ekstra admin'],
    { customer_id: null, category: 'keluhan' });
  assert.equal(sopChecklist.validateChecklistForTicket(
    formUmum, { customer_id: null, category: 'keluhan' },
    ['Ekstra admin']).ok, true);
  const formPelangganKurang = sopChecklist.checklistFromWebForm(
    { sop_checklist: ['0', '1', '2', '3', '4'] }, [],
    { customer_id: 1, category: 'perbaikan' });
  assert.equal(sopChecklist.validateChecklistForTicket(
    formPelangganKurang, { customer_id: 1, category: 'perbaikan' },
    []).ok, false);
  // Payload APK berkategori tidak error lagi.
  assert.equal(sop.categoryLabel('perbaikan'), 'Perbaikan');
  assert.equal(sop.categoryLabel(''), null);
  // APK + web + admin memakai definisi yang sama.
  const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
  assert.match(ops, /is_consumer/);
  assert.match(ops, /"cek_jalur", "stok"/);
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
  assert.match(home, /isConsumer/);
  assert.match(home, /"cek_jalur", "stok"/);
  const dash = read('views/tech/dashboard.ejs');
  assert.match(dash, /ticket\.checklist_labels/);
  assert.doesNotMatch(dash, /value="7" required> Pelanggan diberi tahu/);
  const adminList = read('views/admin/partials/tech_tasks_list.ejs');
  assert.match(adminList, /checklist SOP <\%= task\.is_consumer \? 'pelanggan' : 'tugas umum' \%> lengkap/);
});

test('1 gerbang admin: umum wajib checklist umum, perbaikan wajib pelanggan', () => {
  insTech(70, 'Tek Gate');
  const stock = (ticketId) => {
    require('../services/techStockReportService').ensureTable?.();
    sqlite.exec(`CREATE TABLE IF NOT EXISTS tech_stock_reports (
      id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
      usage_status TEXT, note TEXT, status TEXT, photo_source TEXT,
      photo_path TEXT, photo_is_live_camera INTEGER,
      photo_captured_at TEXT, photo_lat REAL, photo_lng REAL,
      no_material_reason TEXT, created_at TEXT);
      CREATE TABLE IF NOT EXISTS tech_stock_report_items (
      id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER,
      quantity INTEGER, unit TEXT);`);
    sqlite.prepare(`INSERT INTO tech_stock_reports
      (technician_id,ticket_id,usage_status,status,photo_source,
       no_material_reason,created_at)
      VALUES (70,?,'none','pending','konfirmasi_barang',
        'tidak pakai bahan sama sekali','2026-12-31 09:00:00')`)
      .run(ticketId);
  };
  insTicket({ id: 7001, customer_id: null, category: 'keluhan',
    technician_id: 70, subject: 'Tugas umum gate' });
  stock(7001);
  assert.throws(() => ticketSvc.updateTicketStatus(7001, 'resolved', 70),
    /Lokasi dan pekerjaan diperiksa/);
  sqlite.prepare('UPDATE tickets SET checklist_json=? WHERE id=7001')
    .run(JSON.stringify(sop.GENERAL_CHECKLIST_ITEMS
      .map(label => ({ label, done: true }))));
  ticketSvc.updateTicketStatus(7001, 'resolved', 70);
  assert.equal(sqlite.prepare(
    'SELECT status FROM tickets WHERE id=7001').get().status, 'resolved');

  insTicket({ id: 7002, customer_id: 1, category: 'perbaikan',
    technician_id: 70, subject: 'Perbaikan gate',
    checklist_json: JSON.stringify(sop.GENERAL_CHECKLIST_ITEMS
      .map(label => ({ label, done: true }))) });
  stock(7002);
  assert.throws(() => ticketSvc.updateTicketStatus(7002, 'resolved', 70),
    /Redaman RX/);
  sqlite.prepare('UPDATE tickets SET checklist_json=? WHERE id=7002')
    .run(JSON.stringify(sopChecklist.SOP_CHECKLIST_ITEMS
      .map(label => ({ label, done: true }))));
  ticketSvc.updateTicketStatus(7002, 'resolved', 70);
});

// ── 2. Notifikasi mati + force-stop ─────────────────────────
test('2 matriks: tech_notif_health/stale popup+bunyi admin, jam tenang ditunda', () => {
  for (const type of ['tech_notif_health', 'tech_notif_stale']) {
    const day = matrix.presentForRole('admin',
      { type, severity: 'warning', title: 'x', body: 'y',
        payload: { technicianId: 60 } }, null, NOW_MS);
    assert.equal(day.popup.show, true, type);
    assert.equal(day.popup.sound, true, type);
    assert.equal(day.popup.badgeOnly, false, type);
    assert.equal(day.category, 'monitoring_teknisi', type);
    const web = matrix.adjustWebPresented('admin', day);
    assert.equal(web.popup.show, true, type);
    assert.equal(web.popup.sound, true, type);
    const night = matrix.presentForRole('admin',
      { type, severity: 'warning', title: 'x', body: 'y',
        payload: { technicianId: 60 } }, null,
      Date.parse('2026-12-31T22:30:00+07:00'));
    assert.equal(night.popup.show, false, type);
    assert.equal(night.popup.sound, false, type);
    assert.ok(night.popup.holdUntil > 0, type);
    // Teknisi lain tidak menerima kabar admin ini.
    assert.equal(matrix.roleCanSee('tech', type,
      { technicianId: 60 }, 60), false, type);
  }
  const poller = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
  assert.match(poller, /adminTechNotifAlert/);
  assert.match(poller, /tech_notif_stale/);
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
  assert.doesNotMatch(home, /Admin sudah dikabari/);
  assert.match(home, /Admin dikabari lewat server saat aplikasi ini/);
});

test('2 force-stop/lama tidak polling: sekali per episode, hanya bertugas sah', () => {
  insTech(60, 'Tek Polling');
  insAtt(600, 60, '2026-12-31 06:30:00', null, 'checked_in');
  insTech(61, 'Tek Zombie Poll');
  insAtt(601, 61, '2026-12-30 06:30:00', null, 'checked_in');
  insTech(62, 'Tek Nonaktif Poll', 0);
  insAtt(602, 62, '2026-12-31 06:30:00', null, 'checked_in');
  insTech(63, 'Tek Belum Absen Poll');
  // Terakhir polling 20 menit lalu.
  adminNotify._internals.setState(
    'tech_notif_health:60:seen', String(NOW_MS - 20 * 60000), NOW_MS);
  const first = adminNotify.scanTechNotifStale(NOW_MS);
  assert.equal(first.notified, 1);
  const rows = sqlite.prepare(
    "SELECT * FROM admin_notifications WHERE type='tech_notif_stale'").all();
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /Tek Polling/);
  assert.match(rows[0].body, /force-stop/);
  // Scan ulang episode sama: tidak dobel.
  assert.equal(adminNotify.scanTechNotifStale(NOW_MS + 60000).notified, 0);
  // Jam tenang tidak memicu episode baru.
  adminNotify.recordTechNotifHealth(60,
    { notifPerm: true, notifChannel: true, batteryExempt: true }, NOW_MS);
  adminNotify._internals.setState(
    'tech_notif_health:60:seen', String(NOW_MS - 19 * 60000), NOW_MS);
  assert.equal(adminNotify.scanTechNotifStale(
    Date.parse('2026-12-31T22:30:00+07:00')).notified, 0);
  // Episode baru (basis polling terakhir berbeda) di jam kerja
  // sesudah polling hidup lagi.
  assert.equal(adminNotify.scanTechNotifStale(NOW_MS).notified, 1);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM admin_notifications WHERE type='tech_notif_stale'")
    .get().n, 2);
});

// ── 3. Teguran hanya bertugas sah + teks umum ───────────────
test('3 teguran 1 jam: hanya aktif+absen sah, teks tugas umum benar', async () => {
  const sentWa = [];
  techWa.__setSenderForTest(async (phone, message) => {
    sentWa.push({ phone, message }); return true;
  });
  insTech(71, 'Tek Bertugas');
  insAtt(710, 71, '2026-12-31 06:30:00', null, 'checked_in');
  insTech(72, 'Tek Belum Absen');
  insTech(73, 'Tek Nonaktif', 0);
  insAtt(730, 73, '2026-12-31 06:30:00', null, 'checked_in');
  insTech(74, 'Tek Zombie');
  insAtt(740, 74, '2026-12-30 06:30:00', null, 'checked_in');
  insTech(75, 'Tek Pulang');
  insAtt(750, 75, '2026-12-31 06:30:00', '2026-12-31 09:00:00',
    'checked_out');
  insTicket({ id: 7101, customer_id: null, category: 'umum',
    technician_id: 71, subject: 'Cek tiang jalur utara' });
  insTicket({ id: 7102, customer_id: 1, category: 'perbaikan',
    technician_id: 71, subject: 'Internet mati' });
  for (const [tid, tech] of [[7201, 72], [7301, 73], [7401, 74],
      [7501, 75]]) {
    insTicket({ id: tid, customer_id: 1, category: 'keluhan',
      technician_id: tech, subject: 'Tidak boleh ditegur' });
  }
  const idle = ticketAge.listIdleAssignedTickets(sqlite);
  assert.deepEqual(idle.map(r => r.id).sort(), [7101, 7102]);
  const scan = techWa.scanTicketIdleReprimands(NOW_MS);
  assert.equal(scan.scanned, 2);
  const popup = sqlite.prepare(
    `SELECT title, body FROM admin_notifications
     WHERE type='ticket_idle_reprimand' ORDER BY title`).all();
  assert.equal(popup.length, 2);
  const umum = popup.find(p => p.title.includes('Tugas umum'));
  assert.ok(umum, JSON.stringify(popup));
  assert.match(umum.body, /tugas umum #7101/);
  assert.doesNotMatch(umum.body, /pelanggan Tugas umum|Pelanggan menunggu/);
  const waRows = sqlite.prepare(
    `SELECT message FROM tech_wa_notifications
     WHERE event_type='ticket_idle_reprimand'`).all();
  assert.ok(waRows.some(r => r.message.includes('tugas umum #7101')));
  assert.ok(!waRows.some(r => r.message.includes('pelanggan Tugas umum')));
  await new Promise(r => setImmediate(r));
});

// ── 5. WA teguran dicek ulang ───────────────────────────────
test('5 WA teguran tertahan: basi dibuang, jam tenang ditahan, sah terkirim', async () => {
  const decide = techWa._internals.reprimandSendDecision;
  const rowFor = (ticketId, techId, created = NOW_LOCAL) => ({
    event_type: 'ticket_idle_reprimand',
    dedupe_key: `ticket-idle:${ticketId}:${techId}:20261231080000:1h:wa:6281200000010`,
    created_at: created });
  // Tiket 7101 masih open + teknisi bertugas: sah di jam kerja.
  assert.equal(decide(rowFor(7101, 71),
    new Date(NOW_MS)).action, 'send');
  const hold = decide(rowFor(7101, 71, '2026-12-31 20:45:00'),
    new Date(Date.parse('2026-12-31T22:30:00+07:00')));
  assert.equal(hold.action, 'hold');
  assert.equal(hold.retryAt, '2027-01-01 07:00:00');
  // Sudah dikerjakan: buang.
  sqlite.prepare("UPDATE tickets SET status='in_progress' WHERE id=7101").run();
  const drop = decide(rowFor(7101, 71), new Date(NOW_MS));
  assert.equal(drop.action, 'drop');
  assert.match(drop.reason, /sudah dikerjakan/);
  // Antrean basi >2 jam: buang walau masih idle.
  sqlite.prepare("UPDATE tickets SET status='open' WHERE id=7101").run();
  assert.equal(decide(rowFor(7101, 71, '2026-12-31 07:00:00'),
    new Date(NOW_MS)).action, 'drop');
  // Integrasi processQueue: baris teguran tiket yang sudah
  // dikerjakan tidak terkirim WA.
  sqlite.prepare("UPDATE tickets SET status='resolved' WHERE id=7102").run();
  sqlite.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key,recipient_phone,recipient_role,event_type,message,
     status,created_at)
    VALUES ('ticket-idle:7102:71:20261231080000:1h:wa:6281200000010',
      '6281200000010','technician_notify','ticket_idle_reprimand',
      'TEGURAN BASI','pending',?)`).run(NOW_LOCAL);
  const sent = [];
  techWa.__setSenderForTest(async (phone, message) => {
    sent.push(message); return true;
  });
  const res = await techWa.processQueue(50);
  assert.ok(res.dropped >= 1, JSON.stringify(res));
  assert.ok(!sent.includes('TEGURAN BASI'));
  const row = sqlite.prepare(`SELECT status,last_error
    FROM tech_wa_notifications WHERE message='TEGURAN BASI'`).get();
  assert.equal(row.status, 'failed');
  assert.match(row.last_error, /dibatalkan sebelum terkirim/);
});

// ── 4. Briefing teknisi ─────────────────────────────────────
test('4 briefing: pukul tidak null, hitung utuh, legacy, tertunggak', () => {
  insTech(50, 'Tek Briefing');
  // Pulang hari ini, masuk kemarin: dulu "pukul null WIB".
  insAtt(500, 50, '2026-12-30 07:00:00', '2026-12-31 09:15:00',
    'checked_out');
  const legacyActive = ['open', 'baru', 'new', 'menunggu', 'antre',
    'in_progress', 'inProgress', 'on-progress', 'proses',
    'dalam proses', 'dikerjakan', 'pending', 'tertunda', 'ditunda',
    'on_hold', 'belum_dikerjakan', 'sedang_dikerjakan', 'berjalan',
    'menunggu_teknisi', 'assigned', 'antri', 'sedang proses',
    'menunggu tindak lanjut', 'OPEN', 'Pending'];
  assert.equal(legacyActive.length, 25);
  legacyActive.forEach((status, i) => {
    const overdue = i < 4;
    const scheduledToday = i >= 4 && i < 7;
    insTicket({ id: 5000 + i, customer_id: 1, category: 'keluhan',
      technician_id: 50, status,
      subject: 'Briefing tugas ' + i,
      created_at: overdue ? '2026-12-29 08:00:00'
        : '2026-12-31 08:00:00',
      scheduled_at: overdue ? '2026-12-30 08:00:00'
        : scheduledToday ? '2026-12-31 13:00:00' : null });
  });
  const legacyDone = ['resolved', 'closed', 'done', 'completed',
    'selesai', 'ditutup', 'tuntas', 'selesai dikerjakan', 'finish',
    'finished', 'RESOLVED', 'Closed'];
  for (let i = 0; i < 23; i++) {
    insTicket({ id: 5100 + i, customer_id: 1, category: 'keluhan',
      technician_id: 50, status: legacyDone[i % legacyDone.length],
      subject: 'Selesai ' + i, created_at: '2026-12-31 07:00:00',
      completed_at: '2026-12-31 09:00:00',
      updated_at: '2026-12-31 09:00:00' });
  }
  for (let i = 0; i < 3; i++) {
    insTicket({ id: 5200 + i, customer_id: 1, category: 'keluhan',
      technician_id: null, status: ['baru', 'menunggu', 'open'][i],
      subject: 'Pool wilayah ' + i });
  }
  const data = briefing._internals.queryTechBriefingData(
    sqlite, 50, '2026-12-31');
  assert.equal(data.activeCount, 25);
  assert.equal(data.scheduledTodayCount, 3);
  assert.equal(data.overdueCount, 4);
  assert.equal(data.doneTodayCount, 23);
  assert.equal(data.areaOpenCount, 3);
  const pagi = briefing.formatTechBriefing(
    { id: 50, name: 'Tek Briefing' }, 'pagi', '2026-12-31',
    { network: null }, sqlite);
  assert.match(pagi, /Total tugas aktif Kakak: 25 tugas/);
  assert.match(pagi, /Tugas Kakak hari ini: 3 tugas/);
  assert.match(pagi, /Tugas tertunggak dari hari sebelumnya: 4 tugas/);
  assert.match(pagi, /sudah absen pulang pukul 09:15 WIB/);
  assert.doesNotMatch(pagi, /pukul null|pukul undefined|pukul\s+WIB/);
  const sore = briefing.formatTechBriefing(
    { id: 50, name: 'Tek Briefing' }, 'sore', '2026-12-31',
    { network: null }, sqlite);
  assert.match(sore, /selesai hari ini: 23 tugas/);
  assert.match(sore, /Sisa tugas Kakak: 25 tugas/);
  assert.match(sore, /tertunggak dari hari sebelumnya: 4 tugas/);
  assert.doesNotMatch(sore, /pukul null/);
  // Tanggal saja tanpa jam: tidak menulis pukul kosong.
  insTech(51, 'Tek Tanggal Saja');
  insAtt(510, 51, '2026-12-31', null, 'checked_in');
  const pagi51 = briefing.formatTechBriefing(
    { id: 51, name: 'Tek Tanggal Saja' }, 'pagi', '2026-12-31',
    { network: null }, sqlite);
  assert.match(pagi51, /Absensi Kakak: sudah absen masuk\n/);
  assert.doesNotMatch(pagi51, /pukul/);
});

// ── 6. Absen masuk web zombie ───────────────────────────────
test('6 zombie: pesan tanggal sesi + absen pulang dulu', () => {
  insTech(80, 'Tek Zombie Web');
  insAtt(800, 80, '2026-12-23 07:00:00', null, 'checked_in');
  const state = attendanceSvc.getAttendanceSessionState('technician', 80);
  assert.equal(state.zombieSession, true);
  assert.equal(state.sessionDate, '2026-12-23');
  assert.throws(() => attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 80,
    employee_name: 'Tek Zombie Web', lat: '-6.2', lng: '106.8',
    photo: '/uploads/attendance/x.jpg'
  }), /masih absen masuk sejak 2026-12-23.*Absen pulang dulu/);
  const portal = read('routes/techPortal.js');
  const zombieAt = portal.indexOf('sessionIn.zombieSession');
  const gpsAt = portal.indexOf('validateAttendanceGps', zombieAt);
  assert.ok(zombieAt > 0 && gpsAt > zombieAt,
    'zombie ditolak sebelum GPS/selfie');
  assert.match(portal, /ATTENDANCE_ZOMBIE/);
  assert.match(portal,
    /session\.zombieSession[\s\S]{0,200}sessionDate/);
});
