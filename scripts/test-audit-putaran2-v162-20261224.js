'use strict';
/**
 * Audit putaran 2 v162 (24 Des 2026) — fixture + statis, tanpa
 * build/upload/manifest/app-version, gateway tidak disentuh.
 * 1 APK kasir allowlist absen + cashierId owner
 * 2 dialog topup setCancelable(false) saat proses, isian terkunci
 *   sesudah kirim pertama (retry tanpa 409/dobel)
 * 3 idempotency uang persisten tabel DB (bukan in-memory 15 mnt)
 * 4 package_id desimal/teks/negatif ditolak 400
 * 5 pagination kritis tidak tertahan cursor jam tenang
 * 6 soundbox tiket restart sejak lastSeen, grup darurat lintas
 *   poll satu kali, 1 tiket bukan massal
 * 7 scanner absen pulang baseline maju + LIMIT terbaru
 * 8 selfie kasir/kolektor validasi lokasi sebelum simpan /
 *   berkas gagal dihapus
 * 9 BATAS DESAIN (dicatat saja, bukan diperbaiki putaran ini):
 *   - Crash server persis sesudah aksi uang tercatat tetapi
 *     sebelum complete() idempotency tidak bisa dibedakan dari
 *     crash sebelum aksi; pending basi TIDAK diklaim ulang
 *     (aturan putaran 6: hasil belum pasti tidak boleh efek dobel)
 *     ulang hanya sidik sama (pilihan sadar, bukan bukti mutlak).
 *   - Antrean popup tertunda APK dibatasi 500; cursor server
 *     tetap menahan baris tertunda sampai pagi sebagai cadangan.
 *   - Grup darurat yang anggotanya datang lintas poll diumumkan
 *     sekali pada poll pertama (1 anggota = tiket darurat
 *     tunggal); susulan tidak diumumkan ulang sebagai massal.
 * 10 lock dedupe/cursor antar poller
 * 11 ringkasan saldo jam tenang total semalam
 * 12 callback topup/edit pelanggan aman binding null
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);
let n = 0;
function ok(cond, label) { assert(cond, label); n++; console.log('ok -', label); }

// ── Mock DB bersama untuk service yang diuji fixture ──
const fakeDb = new Database(':memory:');
fakeDb.function('NOW_LOCAL', () => '2026-12-24 22:00:00');
function mockModule(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj,
  };
}
mockModule('config/database.js', fakeDb);
mockModule('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettings: () => ({}),
  getCurrentDateInTimezone: () => new Date(),
  parseDateInTimezone: (v) => new Date(v),
});
mockModule('config/logger.js', {
  logger: { warn() {}, error() {}, info() {} },
});
mockModule('utils/telegramGuard.js', { enqueue() {}, start() {} });
mockModule('services/techWaNotifyService.js', {
  notifyAttendance() {}, enqueuePaymentAdmins() {},
  enqueueWhatsAppAdmins: () => ({ whatsappQueued: 0 }),
  notifyTicketNew() {}, ensureTable() {},
});
for (const m of ['services/techGeofenceService.js',
                 'services/techBatteryService.js',
                 'services/techGpsAlertService.js',
                 'services/techGpsIntegrityService.js']) {
  mockModule(m, {});
}

const policy = require('../utils/moneyRolePolicy');
const matrix = require('../utils/notificationMatrix');

// ── 3 idempotency persisten DB ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-idem-'));
  const file = path.join(dir, 'test.db');
  let db1 = new Database(file);
  const store1 = policy.createDbIdempotencyStore(db1);
  ok(store1.claim('k1', '7:add:50000').state === 'new', 'idem DB claim baru');
  ok(store1.claim('k1', '7:add:50000').state === 'pending', 'idem DB pending');
  ok(store1.claim('k1', '7:add:60000').state === 'conflict', 'idem DB sidik beda conflict');
  store1.complete('k1', { success: true, after: 150000 });
  store1.release('k1'); // release tidak menghapus done
  db1.close();
  // Restart server: store baru, berkas DB sama, lewat 15 menit pun done.
  const db2 = new Database(file);
  const store2 = policy.createDbIdempotencyStore(db2);
  const again = store2.claim('k1', '7:add:50000');
  ok(again.state === 'done' && again.result.after === 150000,
    'idem DB done bertahan sesudah restart (bukan in-memory)');
  // Pending basi: TIDAK boleh klaim ulang (putaran 6).
  ok(store2.claim('k2', 'fp-a').state === 'new', 'idem DB pending k2');
  db2.prepare(`UPDATE money_idempotency_keys SET updated_at = ?
    WHERE scope_key = 'k2'`).run(Date.now() - 31 * 60 * 1000);
  ok(store2.claim('k2', 'fp-beda').state === 'conflict',
    'pending basi sidik beda tetap conflict');
  ok(store2.claim('k2', 'fp-a').state === 'pending',
    'pending basi sidik sama tetap pending, tidak klaim ulang');
  store2.release('k2');
  ok(store2.claim('k2', 'fp-a').state === 'new', 'release pending membuka retry sah');
  db2.close();
  for (const f of ['routes/customerAPI.js', 'routes/adminPortal.js',
                   'routes/agentPortal.js']) {
    const src = read(f);
    ok(src.includes('createDbIdempotencyStore(db)') &&
       !src.includes('createIdempotencyStore()') &&
       !src.includes('sellerIdempotency = new Map'),
      'route uang memakai idempotency DB: ' + f);
  }
}

// ── 4 package_id ketat ──
{
  const svc = require('../services/customerService');
  ok(svc.parsePackageIdInput(5).value === 5 &&
     svc.parsePackageIdInput('5').value === 5, 'package_id bulat diterima');
  ok(svc.parsePackageIdInput(0).value === null &&
     svc.parsePackageIdInput('0').value === null &&
     svc.parsePackageIdInput(null).value === null &&
     svc.parsePackageIdInput('').value === null, 'package_id 0/null = tanpa paket');
  for (const bad of [1.5, '1.5', 'abc', -1, '-1', '1e2', true, [], {}, ' 1.0 ']) {
    ok(svc.parsePackageIdInput(bad).ok === false,
      'package_id ditolak: ' + JSON.stringify(bad));
  }
  const api = read('routes/customerAPI.js');
  ok(api.includes('parsedPkgUpdate') && api.includes('parsedPkgCreate') &&
     api.includes('parsedPkgTech') &&
     (api.match(/res\.status\(400\)\.json\(\{ success: false, message: parsedPkg/g) || []).length >= 3,
    'API create/update/tech package_id tidak sah = 400');
  const svcSrc = read('services/customerService.js');
  ok(svcSrc.includes('e.statusCode = 400') &&
     svcSrc.includes('if (!parsedPkg.ok) throw packageIdError()'),
    'service menolak package_id tidak sah statusCode 400');
}

// ── 5 pagination kritis + 7 scanner absen pulang ──
(async () => {
  const adminNotify = require('../services/adminNotifyService');
  adminNotify._internals.ensureTables();
  const ins = fakeDb.prepare(`INSERT INTO admin_notifications
    (dedupe_key, type, title, body, speech, severity, payload_json, created_ts)
    VALUES (?, ?, 't', 'b', 's', ?, ?, ?)`);
  const night = Date.parse('2026-12-24T15:00:00Z'); // 22.00 WIB
  const tx = fakeDb.transaction(() => {
    for (let i = 0; i < 6000; i++) {
      ins.run('att:' + i, 'attendance_in', 'info',
        JSON.stringify({ employeeType: 'technician', employeeId: 1 }), night);
    }
    ins.run('crit:1', 'router_down', 'critical', '{}', night);
  });
  tx();
  const page = adminNotify.listNotificationsPage(0, 50, 'tech', 1, night);
  ok(page.data.some(d => d.type === 'router_down' && d.popup.critical),
    'kritis di belakang 6000 baris tertunda tetap terkirim malam ini');
  ok(page.cursor === 0, 'cursor tetap tertahan baris tertunda pertama');
  const morning = adminNotify.listNotificationsPage(
    0, 50, 'tech', 1, Date.parse('2026-12-24T23:00:00Z')); // 06.00 WIB
  ok(morning.data.length === 50 &&
     morning.data.every(d => d.type === 'attendance_in'),
    'pagi baris tertunda terkirim normal');

  // Scanner absen pulang: >100 checkout, terbaru tidak terlewat,
  // baseline maju.
  fakeDb.exec(`CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    check_in_lat TEXT, check_in_lng TEXT, check_in_note TEXT,
    check_in_photo TEXT, check_out_lat TEXT, check_out_lng TEXT,
    check_out_note TEXT, check_out_photo TEXT,
    work_duration_minutes INTEGER, status TEXT)`);
  const insAtt = fakeDb.prepare(`INSERT INTO attendance
    (id, employee_type, employee_id, employee_name, check_in_time,
     check_out_time, status)
    VALUES (?, 'cashier', 3, 'Kasir Uji', datetime('now','-3 hours'),
     datetime('now', ?), 'checked_out')`);
  const tx2 = fakeDb.transaction(() => {
    for (let i = 1; i <= 150; i++) {
      insAtt.run(i, '-' + (200 - i) + ' minutes');
    }
  });
  tx2();
  adminNotify._internals.setState('wm_attendance_out_baseline', 'set:', Date.now());
  await adminNotify.scanOnce(Date.now());
  const outs = fakeDb.prepare(`SELECT dedupe_key FROM admin_notifications
    WHERE type = 'attendance_out'`).all().map(r => r.dedupe_key);
  ok(outs.some(k => k.startsWith('attendance_out:150:')),
    'scanner absen pulang mengambil TERBARU (id 150) walau >100 baris');
  ok(!outs.some(k => k.startsWith('attendance_out:1:')),
    'scanner absen pulang LIMIT terbaru, bukan tertua');
  const baseline = adminNotify._internals.getState('wm_attendance_out_baseline', '');
  ok(baseline.includes('150:'), 'baseline absen pulang maju memuat kunci terbaru');
  const before = outs.length;
  await adminNotify.scanOnce(Date.now());
  const after = fakeDb.prepare(`SELECT COUNT(*) AS c FROM admin_notifications
    WHERE type = 'attendance_out'`).get().c;
  ok(after === before, 'scan ulang absen pulang tidak dobel');

  // ── 1 kasir allowlist absen + owner ──
  ok(matrix.CASHIER_CATEGORIES.has('absen') &&
     matrix.roleCanSee('cashier', 'attendance_in',
       { employeeType: 'cashier', employeeId: 3 }, 3) &&
     !matrix.roleCanSee('cashier', 'attendance_in',
       { employeeType: 'cashier', employeeId: 4 }, 3) &&
     !matrix.roleCanSee('cashier', 'attendance_in',
       { employeeType: 'technician', employeeId: 3 }, 3),
    'matriks server absen kasir hanya pemiliknya');
  const policyKt = kt('service/NotificationPolicy.kt');
  ok(policyKt.includes('"setoran", "topup", "absen"'),
    'allowlist APK kasir memuat absen (sama server)');
  const pollerKt = kt('service/AdminNotifyPoller.kt');
  ok(pollerKt.includes('empType != "cashier"') &&
     pollerKt.includes('"employeeId", "employee_id", "cashierId", "cashier_id"'),
    'APK cek owner cashierId/employeeId absen kasir');
  const mainKt = kt('ui/main/MainActivity.kt');
  ok(mainKt.includes('CashierAttendanceFragment()') &&
     mainKt.includes('val cashierAllowed = route in setOf(') &&
     mainKt.includes('if (isCashier && !cashierAllowed) AdminHomeFragment()'),
    'deep-link absen kasir dibuka, menu Admin diblokir kasir');

  // ── 2 + 12 dialog topup/edit ──
  for (const f of ['ui/admin/AdminCustomersFragment.kt',
                   'ui/admin/AdminBillingFragment.kt',
                   'ui/admin/AdminAgentsFragment.kt']) {
    const src = kt(f);
    ok(src.includes('dialog.setCancelable(false)') &&
       src.includes('dialog.setCanceledOnTouchOutside(false)') &&
       src.includes('DialogInputs.lock(layout)') &&
       src.includes('dialog.setCancelable(true)') &&
       src.includes('if (dialog.isShowing) dialog.dismiss()'),
      'dialog topup terkunci saat proses, isian terkunci retry: ' + f.split('/').pop());
  }
  for (const f of ['ui/admin/AdminCustomersFragment.kt',
                   'ui/admin/AdminBillingFragment.kt']) {
    const src = kt(f);
    ok(src.includes('_binding?.etSearch') &&
       !src.includes('loadCustomers(binding.etSearch'),
      'callback topup/edit aman binding null: ' + f.split('/').pop());
  }
  const custKt = kt('ui/admin/AdminCustomersFragment.kt');
  ok((custKt.match(/val ctx = context \?: run \{ onResult\((?:false|SubmitOutcome\.REJECTED)\); return \}/g) || []).length >= 3,
    'callback create/update/topup tetap dipanggil saat context null');

  // ── 6 soundbox tiket ──
  const sb = kt('service/SoundboxPoller.kt');
  ok((sb.match(/ticketInitialized = session\.getTicketLastSeenId\(\) > 0/g) || []).length >= 2 &&
     !/ticketScope = [^\n]*\n\s*ticketInitialized = false/.test(sb),
    'soundbox restart membunyikan tiket sejak lastSeen, bukan baseline ulang');
  ok(sb.includes('soundbox_emergency_groups_') &&
     sb.includes('if (groupId in announced) continue') &&
     sb.includes('announced.takeLast(200)'),
    'grup darurat lintas poll dibunyikan satu kali');
  ok(sb.includes('members.size == 1') &&
     sb.includes('Satu tiket darurat BUKAN gangguan massal'),
    '1 tiket darurat bukan massal');

  // ── 8 selfie lokasi sebelum simpan / berkas gagal ──
  const api = read('routes/customerAPI.js');
  const staffFn = api.slice(api.indexOf('function staffAttendanceInput'),
    api.indexOf('function notifyStaffAttendance'));
  ok(staffFn.indexOf('validateLocation') > -1 &&
     staffFn.indexOf('validateLocation') < staffFn.indexOf('saveVerifiedImage'),
    'API kasir/kolektor validasi geofence sebelum simpan berkas');
  ok((api.match(/catch \(e\) \{ removeUploadedFile\(photoPath\); throw e; \}/g) || []).length >= 4,
    'berkas selfie API dihapus bila check-in/out gagal');
  ok(read('routes/adminPortal.js').includes('locCheckCashier') &&
     read('routes/collectorPortal.js').includes('locCheckCollector'),
    'web kasir/kolektor validasi lokasi dini + hapus berkas gagal');

  // ── 10 lock antar poller ──
  ok(policyKt.includes('ReentrantLock()') &&
     policyKt.includes('fun tryPollLock') &&
     policyKt.includes('@Synchronized\n    fun recordHistory'),
    'lock bersama poller + recordHistory synchronized');
  for (const f of ['service/AdminNotifyPoller.kt',
                   'service/SoundboxPoller.kt',
                   'service/TechMonitorPoller.kt']) {
    ok(kt(f).includes('NotificationPolicy.tryPollLock'),
      'poller memakai lock bersama: ' + f.split('/').pop());
  }

  // ── 11 ringkasan saldo total semalam ──
  ok(pollerKt.includes('held_diff_total') &&
     pollerKt.includes('total bersih') &&
     pollerKt.includes('held_count') &&
     pollerKt.includes('Saldo Seller Bertambah Semalam'),
    'ringkasan saldo jam tenang total semalam, bukan perubahan terakhir');

  console.log(`\n${n} pemeriksaan audit putaran2 v162 lulus.`);
})().catch(e => { console.error(e); process.exit(1); });
