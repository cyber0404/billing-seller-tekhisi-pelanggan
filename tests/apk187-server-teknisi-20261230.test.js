'use strict';
/* APK v187 sisi SERVER teknisi (30 Des 2026).
   Fixture lokal tanpa data asli/WA asli:
   1 tiket batal terminal + kabar terdampak tepat sekali,
   2 checklist Tugas Umum 5 vs Keluhan 8 + payload jenis/jadwal,
   3 gerbang absen sync per operasi + sesi zombie,
   4 heartbeat GPS segar (diam >5 menit bukan alarm palsu) +
     baterai dari heartbeat,
   5 monitoring tersaring wilayah + umur inform ACS,
   6 logout cabut token, geofence Bahasa Indonesia,
     reopen penanda penyelesaian kedua,
   7 SOP admin tidak menghukum foto APK.
   Jalankan: NODE_PATH=<node_modules> node --test tests/apk187-server-teknisi-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sopChecklist = require('../utils/techSopChecklist');
const sop = require('../utils/techTaskSop');
const attendanceRules = require('../utils/attendanceRules');
const matrix = require('../utils/notificationMatrix');
const monitoring = require('../services/techMonitoringService');
const locations = require('../services/techLocationService');
const gpsAlert = require('../services/techGpsAlertService');
const battery = require('../services/techBatteryService');

const api = read('routes/customerAPI.js');
const portal = read('routes/adminPortal.js');
const techSvcSrc = read('services/techService.js');
const taskSvcSrc = read('services/techTaskService.js');
const waNotifySrc = read('services/techWaNotifyService.js');
const attendanceSrc = read('services/attendanceService.js');

// ── 2. Checklist per jenis ──────────────────────────────────
test('checklist Tugas Umum tepat 5, Keluhan tepat 8 + ekstra', () => {
  const general = sopChecklist.checklistTemplateForTicket(
    { customer_id: null, category: 'pemeliharaan' }, []);
  assert.equal(general.length, 5);
  assert.deepEqual(general.map(i => i.label), sop.GENERAL_CHECKLIST_ITEMS);
  const consumer = sopChecklist.checklistTemplateForTicket(
    { customer_id: 7 }, ['Item ekstra admin']);
  assert.equal(consumer.length, 9);
  assert.equal(consumer[8].label, 'Item ekstra admin');
  assert.equal(sopChecklist.checklistKindForTicket({ customer_id: null }).kind, 'umum');
  assert.equal(sopChecklist.checklistKindForTicket({ customer_id: 7 }).kind, 'keluhan');
  assert.equal(sopChecklist.checklistKindForTicket({ customer_id: null }).checklistType, 'umum');
  assert.equal(sopChecklist.checklistKindForTicket({ customer_id: 7 }).checklistType, 'pelanggan');
});

test('penyelesaian umum wajib checklist umum 5, bukan 8 pelanggan', () => {
  const done5 = sop.GENERAL_CHECKLIST_ITEMS.map(label => ({ label, done: true }));
  assert.equal(sopChecklist.validateChecklistForTicket(
    done5, { customer_id: null }, []).ok, true);
  const kurang = done5.map((i, idx) => ({ ...i, done: idx !== 0 }));
  const res = sopChecklist.validateChecklistForTicket(
    kurang, { customer_id: null }, []);
  assert.equal(res.ok, false);
  assert.equal(res.missing.length, 1);
  // Checklist pelanggan 8 lengkap tidak menggantikan umum 5.
  const done8 = sopChecklist.SOP_CHECKLIST_ITEMS
    .map(label => ({ label, done: true }));
  assert.equal(sopChecklist.validateChecklistForTicket(
    done8, { customer_id: null }, []).ok, false);
  // Keluhan: umum 5 tidak menggantikan pelanggan 8.
  assert.equal(sopChecklist.validateChecklistForTicket(
    done5, { customer_id: 7 }, []).ok, false);
  assert.equal(sopChecklist.validateChecklistForTicket(
    done8, { customer_id: 7 }, []).ok, true);
  // Alias label dokumentasi lama tetap terbaca.
  const alias = done5.map(i => i.label.startsWith('Dokumentasi')
    ? { label: 'Dokumentasi foto sebelum dan sesudah diambil', done: true }
    : i);
  assert.equal(sopChecklist.validateChecklistForTicket(
    alias, { customer_id: null }, []).ok, true);
});

test('payload tiket teknisi: jenis/kategori/jadwal jelas, pool jadwal sama beranda', () => {
  for (const field of ['task_kind', 'kind_label', 'category_label',
      'scheduledAt', 'checklist_type', 'is_cancelled']) {
    assert.match(api, new RegExp(field), field);
  }
  // Jadwal besok + /schedule: tugas umum tanpa pelanggan tampil
  // semua teknisi, sama pool beranda.
  const poolGeneral = /t\.customer_id IS NULL OR t\.customer_id = 0 OR \(\$\{filter\.where\}\)/g;
  assert.ok((api.match(poolGeneral) || []).length >= 3,
    'pool umum konsisten beranda/jadwal besok/jadwal');
  // Tugas tanpa pelanggan tidak dipaksa penerima/barang.
  assert.match(api, /hasCustomer && !receiverName/);
  assert.match(api, /requireExplicit: hasCustomer/);
  assert.match(api, /noPhoto = goods\.noPhoto \|\| !hasCustomer/);
});

// ── 1. Tiket batal terminal + kabar terdampak ───────────────
test('tiket batal ditolak semua core teknisi termasuk sync/chat/stok', () => {
  assert.match(techSvcSrc, /function assertTicketNotCancelled/);
  assert.match(techSvcSrc, /TICKET_CANCELLED/);
  // take + update status service
  assert.ok((techSvcSrc.match(/assertTicketNotCancelled\(/g) || []).length >= 3);
  // core API: event, checklist, optical, speedtest, tools,
  // materials, stok mandiri bertiket, complete, legacy, chat
  assert.ok((api.match(/assertTicketNotCancelled\(/g) || []).length >= 10);
  assert.match(api, /assertTicketEvidenceMutable\(freshTicket/,
    'foto baru tiket batal ditolak lewat bukti beku');
  assert.match(api, /case 'ticket_customer_chat'[\s\S]{0,200}assertTicketNotCancelled/,
    'sync chat pelanggan tiket batal ditolak');
  assert.match(taskSvcSrc, /beforeStatus === 'cancelled'/,
    'admin tugas tidak menghidupkan tiket batal');
  assert.match(portal, /normalizeStatus\(oldTicket\.status\) === 'cancelled'/,
    'admin keluhan tidak menghidupkan tiket batal');
  assert.match(api, /code: 'TICKET_CANCELLED'/,
    'admin API update-status menolak tiket batal');
});

test('kabar batal/lepas/ganti/prioritas/jadwal hanya teknisi terdampak, dedupe tepat sekali', () => {
  for (const fn of ['notifyTicketCancelled', 'notifyTicketUnassigned',
      'notifyTicketPriorityScheduleChanged', 'notifyTicketReopened',
      'notifyAttendanceZombie']) {
    assert.match(waNotifySrc, new RegExp('function ' + fn), fn);
  }
  assert.match(waNotifySrc, /ticket_cancelled:\$\{t\.id\}:\$\{techId\}/);
  assert.match(waNotifySrc, /ticket_unassigned:\$\{t\.id\}:\$\{prevId\}:v\$\{version\}/);
  assert.match(portal, /notifyTicketCancelled\(/);
  assert.match(portal, /notifyTicketUnassigned\(/);
  assert.match(portal, /notifyTicketPriorityScheduleChanged\(/);
  // Matriks: tanpa pemilik eksplisit gagal tertutup untuk
  // teknisi; pemilik benar hanya teknisi itu; admin semua.
  for (const type of ['ticket_cancelled', 'ticket_unassigned',
      'ticket_priority_changed', 'ticket_schedule_changed',
      'ticket_reopened', 'attendance_zombie']) {
    assert.equal(matrix.roleCanSee('tech', type, {}, 1), false, type);
    const own = { technicianId: 1, employeeType: 'technician', employeeId: 1 };
    assert.equal(matrix.roleCanSee('tech', type, own, 1), true, type);
    assert.equal(matrix.roleCanSee('tech', type, own, 2), false, type);
    assert.equal(matrix.roleCanSee(
      'admin', type, { technicianId: 1 }, null), true, type);
  }
});

// ── 3. Gerbang absen sync + zombie ──────────────────────────
test('interval absensi: antrean sah diterima, operasi sesudah pulang/sebelum masuk ditolak', () => {
  const rows = [{
    check_in_time: '2026-12-30 07:00:00',
    check_out_time: '2026-12-30 16:00:00', status: 'checked_out'
  }];
  const covers = (t) => attendanceRules.attendanceIntervalCovers(
    t, rows, '2026-12-30');
  assert.equal(covers('2026-12-30 10:00:00'), true, 'saat absen masuk');
  assert.equal(covers('2026-12-30 16:00:00'), true, 'tepat pulang');
  assert.equal(covers('2026-12-30 16:00:01'), false, 'sesudah pulang');
  assert.equal(covers('2026-12-30 06:59:59'), false, 'sebelum masuk');
  // Sesi terbuka hari ini menaungi; zombie tidak menaungi hari ini
  // tetapi antrean lampau tanggal sesi tetap sah.
  const zombie = [{
    check_in_time: '2026-12-28 07:00:00',
    check_out_time: null, status: 'checked_in'
  }];
  assert.equal(attendanceRules.attendanceIntervalCovers(
    '2026-12-30 10:00:00', zombie, '2026-12-30'), false);
  assert.equal(attendanceRules.attendanceIntervalCovers(
    '2026-12-28 10:00:00', zombie, '2026-12-30'), true);
  assert.equal(attendanceRules.isZombieAttendanceSession(
    '2026-12-28', '2026-12-30'), true);
  assert.equal(attendanceRules.isZombieAttendanceSession(
    '2026-12-30', '2026-12-30'), false);
  // Sambungan sync per operasi + pesan zombie + kabar sekali.
  assert.match(api, /assertSyncOpAttendance\(actor, op, type\)/);
  assert.match(api, /attendanceCoversOperation\('technician'/);
  assert.match(api, /ATTENDANCE_ZOMBIE_SESSION/);
  assert.match(api, /notifyAttendanceZombie\(/);
  assert.match(attendanceSrc, /zombieSession/);
  assert.match(attendanceSrc, /checkedIn = Boolean\(active && !zombieSession\)|checkedIn:.*zombie/s);
});

// ── 4. Heartbeat GPS + baterai ──────────────────────────────
test('teknisi diam >5 menit heartbeat tiap menit: bukan alarm GPS mati, baterai dievaluasi', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-v187-'));
  const db = new Database(path.join(dir, 'test.db'));
  db.function('NOW_LOCAL', () => '2026-12-30 15:00:00');
  db.exec(`
    CREATE TABLE technicians (
      id INTEGER PRIMARY KEY, username TEXT, name TEXT, phone TEXT,
      area TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY, name TEXT, phone TEXT, address TEXT,
      area TEXT, lat TEXT, lng TEXT);
    CREATE TABLE tickets (
      id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
      subject TEXT, status TEXT DEFAULT 'open', priority TEXT DEFAULT 'normal',
      is_emergency INTEGER DEFAULT 0, scheduled_at DATETIME,
      created_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE TABLE attendance (
      id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
      check_in_time DATETIME, check_out_time DATETIME, status TEXT);
    INSERT INTO technicians VALUES (1, 'satu', 'Teknisi Satu', '0800', 'Mendem', 1);
    INSERT INTO attendance VALUES
      (1, 'technician', 1, '2026-12-30 07:00:00', NULL, 'checked_in');
  `);
  const loc = locations._withDb(db);
  loc.ensureSchema();
  const MIN = 60 * 1000;
  const T0 = Date.parse('2026-12-30T08:00:00Z'); // 15.00 WIB
  const point = (t, extra = {}) => ({
    lat: -7.7, lng: 108.5, accuracyM: 9, provider: 'gps',
    isMock: false, recordedAtMs: t, ...extra
  });
  let r = loc.record(1, point(T0, { batteryPercent: 80 }), T0);
  assert.equal(r.accepted, true);
  // Diam 12 menit: heartbeat titik yang sama tiap menit,
  // baterai turun ke 15% pada heartbeat terakhir.
  for (let i = 1; i <= 12; i++) {
    r = loc.record(1, point(T0, {
      heartbeat: true, batteryPercent: i === 12 ? 15 : 80 - i
    }), T0 + i * MIN);
    assert.equal(r.accepted, true, 'heartbeat menit ' + i);
  }
  assert.equal(r.location.gps_alive, true);
  assert.equal(r.location.heartbeat_fresh, true);
  assert.equal(r.location.stationary, true);
  assert.equal(r.location.battery_percent, 15);
  assert.ok(r.location.age_seconds >= 12 * 60, 'umur titik jujur basi');

  const alerts = [];
  const gps = gpsAlert._withDb(db);
  const res = gps.evaluateTechnician(1, T0 + 12 * MIN + 30000,
    (n) => { alerts.push(n); return true; });
  assert.equal(res.level, 0, 'bukan alarm GPS mati palsu');
  assert.equal(alerts.length, 0);

  const battAlerts = [];
  const batt = battery._withDb(db);
  const bres = batt.evaluateTechnician(1, T0 + 12 * MIN + 30000,
    (n) => { battAlerts.push(n); return true; });
  assert.ok(bres && bres.level >= 1, 'baterai rendah dari heartbeat dievaluasi');
  assert.equal(battAlerts.length, 1);

  // Heartbeat berhenti: alarm tetap jalan sesudah ambang.
  const later = gps.evaluateTechnician(1, T0 + 40 * MIN,
    (n) => { alerts.push(n); return true; });
  assert.ok(later.level >= 1, 'heartbeat berhenti tetap alarm');
  db.close();
});

// ── 5. Monitoring wilayah + inform ACS ──────────────────────
test('monitoring teknisi berwilayah hanya wilayahnya, tanpa wilayah semua', () => {
  const snapshot = {
    counts: { total: 3, online: 2, offline: 1 },
    users: [
      { id: 1, area: 'Mendem', state: 'online', statusGroup: 'active', routerId: 1 },
      { id: 2, area: 'Mendem', state: 'offline', statusGroup: 'active', routerId: 1 },
      { id: 3, area: 'Lain', state: 'online', statusGroup: 'suspended', routerId: 1 }
    ],
    offlineLongest: [{ id: 2 }, { id: 3 }],
    flapping: [{ customerId: 3 }],
    routers: [{ id: 1, pppoeQueryOk: true }],
    outageMap: { areas: [], odps: [] }
  };
  const filtered = monitoring.filterSnapshotForAreas(snapshot, ['Mendem']);
  assert.equal(filtered.users.length, 2);
  assert.equal(filtered.counts.total, 2);
  assert.equal(filtered.counts.online, 1);
  assert.equal(filtered.counts.offline, 1);
  assert.equal(filtered.counts.isolated, 0);
  assert.deepEqual(filtered.offlineLongest.map(u => u.id), [2]);
  assert.equal(filtered.flapping.length, 0);
  assert.equal(filtered.outageMap.areas.length, 1);
  assert.equal(filtered.areaScope.restricted, true);
  const all = monitoring.filterSnapshotForAreas(snapshot, []);
  assert.equal(all.users.length, 3);
  assert.equal(all.areaScope.restricted, false);
  assert.match(api, /filterSnapshotForAreas\(merged, filter\.areas\)/);
});

test('umur inform ACS + label data lama walau PPPoE aktif', () => {
  const now = Date.parse('2026-12-30T08:00:00Z');
  const stale = monitoring.acsInformAge('2026-12-30 14:00:00', now, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.ageSeconds, 3600);
  assert.match(stale.label, /Data ACS lama/);
  assert.match(stale.label, /PPPoE tetap aktif/);
  const fresh = monitoring.acsInformAge('2026-12-30 14:55:00', now, true);
  assert.equal(fresh.stale, false);
  const unknown = monitoring.acsInformAge(null, now, true);
  assert.equal(unknown.ageSeconds, null);
  assert.match(unknown.label, /belum terbaca/);
  assert.match(api, /acsInformAgeSeconds/);
  assert.match(api, /acsDataLabel/);
});

// ── 6. Logout, geofence, reopen stok ────────────────────────
test('logout mencabut token server, geofence Bahasa Indonesia, reopen berpenanda', () => {
  assert.match(api, /api_revoked_tokens/);
  assert.match(api, /isApiTokenRevoked\(raw\)/);
  assert.match(api, /router\.post\('\/app\/tech\/logout'/);
  assert.match(api, /jti: crypto\.randomBytes/);
  assert.match(read('utils/techAudit32Guard.js'), /\/app\/tech\/logout/);
  assert.match(attendanceSrc, /terlalu jauh dari kantor|di luar radius|radius absensi/i);
  assert.doesNotMatch(attendanceSrc, /Too far from office|outside.*geofence/i);
  assert.match(techSvcSrc, /function markTicketReopened/);
  assert.match(techSvcSrc, /'reopened'/);
  assert.match(api, /reopenedSameMaterials/);
  assert.match(api, /reopenedDeltaOnly/);
  assert.match(taskSvcSrc, /markTicketReopened/);
});

// ── 7. SOP admin tidak menghukum foto ───────────────────────
test('laporan SOP tanpa foto bisa lengkap, foto admin tetap terhitung', () => {
  const doneChecklist = JSON.stringify(
    sop.GENERAL_CHECKLIST_ITEMS.map(label => ({ label, done: true })));
  const noPhoto = sop.sopReportSummary({
    customer_id: null, checklist_json: doneChecklist,
    before_photo_count: 0, after_photo_count: 0,
    technician_notes: 'Selesai', tools_left: 'tidak ada',
    stock_usage_status: 'none'
  });
  const photoItems = noPhoto.items.filter(i => /Foto/.test(i.label));
  assert.ok(photoItems.every(i => i.required === false));
  assert.equal(noPhoto.photoCount, 0);
  const withPhoto = sop.sopReportSummary({
    customer_id: null, checklist_json: doneChecklist,
    before_photo_count: 2, after_photo_count: 1,
    technician_notes: 'Selesai', tools_left: 'tidak ada',
    stock_usage_status: 'none'
  });
  assert.equal(withPhoto.photoBeforeCount, 2);
  assert.equal(withPhoto.photoAfterCount, 1);
  assert.equal(withPhoto.photoCount, 3);
  // Kelengkapan hanya item wajib: foto tidak masuk penyebut.
  assert.equal(withPhoto.total, noPhoto.total);
});
