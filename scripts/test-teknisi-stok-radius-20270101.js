'use strict';
/**
 * Regresi paket teknisi 2027-01-01 (server saja, lokal):
 * radius absensi/area tugas satu sumber + fail-closed titik
 * kantor kosong, teguran sejak absen sah, eskalasi admin per
 * jam, HP baru fresh, allowlist pool, checklist 8 vs 5 +
 * penerima berpelanggan, monitoring global vs wilayah, login
 * ambigu antarperan, stok gudang dropcore/idempotency.
 * Jalankan: NODE_PATH=../../local-test/node_modules \
 *   node scripts/test-teknisi-stok-radius-20270101.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// ── Radius area tugas: rentang + bawaan policy ──
const geofence = require('../services/techGeofenceService');
let pol = geofence.policyFromSettings({});
ok(pol.enabled && pol.radiusM === 500 && pol.confirmMinutes === 3 &&
   pol.returnRadiusM === 450,
  'pagar area tugas bawaan aktif 500m/3menit');
pol = geofence.policyFromSettings({
  tech_task_geofence_enabled: 'false',
  tech_task_geofence_radius_m: '750',
  tech_task_geofence_confirm_minutes: '5' });
ok(!pol.enabled && pol.radiusM === 750 && pol.confirmMinutes === 5,
  'pagar area tugas mengikuti Pengaturan admin');
pol = geofence.policyFromSettings({
  tech_task_geofence_radius_m: '99999',
  tech_task_geofence_confirm_minutes: '0' });
ok(pol.radiusM === 500 && pol.confirmMinutes === 3,
  'nilai area tugas di luar 50-5000/1-60 jatuh ke bawaan, tidak melonggarkan');

// ── Absensi fail-closed + policy satu sumber (statis kontrak) ──
const att = read('services/attendanceService.js');
ok(att.includes("code: 'OFFICE_LOCATION_NOT_SET'") &&
   att.includes('titik kantor belum diatur admin'),
  'geofence aktif + titik kantor kosong = absensi ditolak jujur');
ok(!att.includes("message: 'Lokasi kantor belum diatur' }"),
  'valid dari mana saja saat kantor kosong sudah hilang');
ok(att.includes('function getRadiusPolicy()') &&
   att.includes('radiusDefaultM: 100') &&
   att.includes('radiusMinM: 50') && att.includes('radiusMaxM: 5000') &&
   att.includes('confirmDefaultMinutes: 3'),
  'getRadiusPolicy: absensi 10-1000 bawaan 100, tugas 50-5000/500, konfirmasi 1-60/3');
ok(att.includes('officeConfigured') && att.includes('radius: radius === null ? null : radius'),
  'titik/radius belum terbaca = null jujur, bukan karangan');
const api = read('routes/customerAPI.js');
ok(api.includes("router.get('/app/tech/radius-policy'") &&
   api.includes('radiusPolicy:'),
  'endpoint GET /app/tech/radius-policy + radiusPolicy di attendance/today');

// ── Teguran sejak absen sah (DB sementara sungguhan) ──
const ticketAge = require('../utils/ticketAgeReminder');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-teknisi-20270101-'));
const db = new Database(path.join(dir, 'test.db'));
let nowLocal = '2027-01-01 09:30:00';
db.function('NOW_LOCAL', () => nowLocal);
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT,
    phone TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, subject TEXT, status TEXT DEFAULT 'open',
    category TEXT DEFAULT 'perbaikan', source TEXT DEFAULT 'admin',
    priority TEXT DEFAULT 'normal', due_at DATETIME,
    scheduled_at DATETIME, is_emergency INTEGER DEFAULT 0,
    created_at DATETIME);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT,
    employee_id INTEGER, check_in_time TEXT, check_out_time TEXT,
    status TEXT DEFAULT 'checked_in');
  INSERT INTO technicians VALUES (1, 'Teknisi Uji', '081200000001', 1);
  INSERT INTO customers VALUES (1, 'Pelanggan Uji', 'Mendem');
  -- Tiket dibuat+dituugaskan 06.00, teknisi baru absen 09.00.
  INSERT INTO tickets (id, customer_id, technician_id, subject, created_at)
    VALUES (10, 1, 1, 'Perbaikan internet', '2027-01-01 06:00:00');
  INSERT INTO attendance (employee_type, employee_id, check_in_time)
    VALUES ('technician', 1, '2027-01-01 09:00:00');
`);
let idle = ticketAge.listIdleAssignedTickets(db);
ok(idle.length === 0,
  '09.30 (30 menit sesudah absen) belum ditegur walau tiket dari 06.00');
nowLocal = '2027-01-01 10:05:00';
idle = ticketAge.listIdleAssignedTickets(db);
ok(idle.length === 1 && idle[0].idleTier === 1 &&
   idle[0].wait_minutes === 65 &&
   idle[0].effective_start === '2027-01-01 09:00:00',
  '10.05 teguran tier 1 dihitung sejak absen 09.00 (65 menit)');
nowLocal = '2027-01-01 11:05:00';
idle = ticketAge.listIdleAssignedTickets(db);
ok(idle.length === 1 && idle[0].idleTier === 2,
  '11.05 tier 2 (eskalasi admin mulai)');
const wa = read('services/techWaNotifyService.js');
ok(wa.includes('ticket-idle-admin:${t.id}:${t.technician_id}:') &&
   wa.includes('`:${Number(t.idleTier)}h`'),
  'eskalasi admin dedupe per tier jam, tidak sekali lalu senyap');

// ── HP baru fresh + login ambigu + pool allowlist (kontrak) ──
ok(api.includes("req.query.fresh") && api.includes('listFreshNotificationsPage'),
  'notifikasi ?fresh=1 untuk HP baru/login pertama teknisi');
const notify = read('services/adminNotifyService.js');
ok(notify.includes('FRESH_WINDOW_MS = 24 * 60 * 60 * 1000') &&
   notify.includes('cursor: latest'),
  'fresh = event segar 24 jam + cursor terbaru, tugas segar tidak dilewatkan');
ok(api.includes("code: 'AMBIGUOUS_ACCOUNT'") &&
   api.includes('staffMatches.length') &&
   api.includes('roleMatchCount > 1'),
  'login username+password cocok >1 peran ditolak 409 AMBIGUOUS_ACCOUNT');
ok(api.includes('contact_hidden: isPool') &&
   api.includes('customer_phone: isPool ? null') &&
   api.includes('customer_address: isPool ? null'),
  'pool belum diambil tanpa HP/alamat pelanggan');
ok(!api.includes('  return {\n    ...row,\n    clientTicketId'),
  'payload tiket tidak lagi spread semua kolom (allowlist)');

// ── Checklist 8 vs 5 + penerima hanya berpelanggan ──
const sop = require('../utils/techTaskSop');
const checklist = require('../utils/techSopChecklist');
const consumer = { customer_id: 1, category: 'perbaikan' };
const general = { customer_id: null, category: 'umum' };
const cekJalur = { customer_id: 1, category: 'cek-jalur' };
ok(sop.isConsumerTicket(consumer) &&
   checklist.checklistLabelsForTicket(consumer).length === 8,
  'berpelanggan perbaikan = checklist pelanggan 8');
ok(!sop.isConsumerTicket(general) &&
   checklist.checklistLabelsForTicket(general).length === 5,
  'tugas umum tanpa pelanggan = checklist umum 5');
ok(!sop.isConsumerTicket(cekJalur) &&
   checklist.checklistLabelsForTicket(cekJalur).length === 5,
  'cek-jalur = umum 5 walau customer_id terisi (satu definisi)');
ok(api.includes('receiver_required: kindInfo.isConsumer') &&
   api.includes('isConsumerTicket(row)'),
  'nama penerima hanya bila berpelanggan (receiver_required)');

// ── Monitoring global vs wilayah + umur ACS ──
ok(api.includes("scope: 'global'") && api.includes('scopeMonitoringEvents') &&
   api.includes("scopeLabel: filter.isRestricted"),
  'monitoring berlabel global vs wilayah, event tersaring wilayah');
ok(api.includes("acsDataLabel: 'Umur inform ACS belum terbaca'") &&
   api.includes('acsInformAgeSeconds'),
  'umur data ACS di cek teknis: terbaca berumur, tak terbaca jujur null');

// ── Stok gudang: kategori, dropcore, cek jalur, barang lama ──
const policy = require('../utils/gudangV194Policy');
ok(policy.WAREHOUSE_CATEGORIES.length === 9 &&
   policy.WAREHOUSE_CATEGORIES.includes('Kabel'),
  'kategori gudang lengkap');
ok(policy.quantityToMeters({ rolls: 1, meters: 250 }).meters === 1250 &&
   policy.metersDisplay(3750).label.includes('3 roll utuh + sisa 750 meter'),
  'dropcore roll<->meter 1 roll = 1000m');
ok(!policy.taskStockRequirement('cek-jalur').askStock &&
   !policy.taskStockRequirement('cek-gangguan').askStock &&
   policy.taskStockRequirement('perbaikan').required &&
   policy.taskStockRequirement('pergantian').required &&
   policy.taskStockRequirement('pemasangan').required,
  'cek jalur/gangguan tanpa stok; perbaikan/pergantian/pasang wajib barang atau Tidak Pakai+alasan');
ok(policy.normalizeOldItemDisposition('kembali_gudang') === 'return_warehouse' &&
   policy.normalizeOldItemDisposition('rusak') === 'broken' &&
   policy.normalizeOldItemDisposition('ditinggal_pelanggan') === 'left_customer',
  'barang lama kembali/rusak/ditinggal pelanggan');
ok(api.includes("'/app/admin/gudang/summary'") &&
   api.includes("'/app/admin/gudang/history'") &&
   api.includes("'/app/admin/gudang/task-cost'") &&
   api.includes("'/app/tech/expenses'") &&
   api.includes("'/app/admin/expenses/:id/verify'"),
  'endpoint gudang admin (nilai/riwayat/biaya) + pengeluaran lapangan teknisi + verifikasi');
ok(!api.includes("'/app/admin/expenses/detailed'") &&
   !api.includes("'/app/admin/expenses/report.pdf'"),
  'pengeluaran umum admin v194 tidak disambungkan');
ok(api.includes('const { purchase_price, price, ...safe } = item;'),
  'harga beli tidak dikirim ke teknisi (admin saja)');

console.log(`\n${n} pemeriksaan teknisi stok/radius 2027-01-01 lulus. ` +
  'Belum terbukti HP fisik/live.');
