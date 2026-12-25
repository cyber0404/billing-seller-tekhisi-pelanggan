'use strict';
/* Audit putaran 22 TEKNISI (7 temuan).
   Fungsional: presence teknisi, purge WA admin 24 jam, absen
   offline cap selfie + durasi + WA. Statis terarah: allowlist
   pelanggan/options, channel baterai quiet, pruning klaim
   suara, akses perangkat fail-closed + wifi-settings.
   Tanpa build/upload/live/WA. BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function has(file, needle, msg) {
  ok(read(file).includes(needle), msg + ' [' + needle + ']');
}
function lacks(file, needle, msg) {
  ok(!read(file).includes(needle), msg + ' [tanpa ' + needle + ']');
}
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// DB sementara + stub modul sebelum service dimuat.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit22-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => {
  const d = new Date(Date.now() + 7 * 3600000);
  const pad = x => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
});
db.getAppSetting = (k, d) => d;
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1, phone TEXT DEFAULT '');
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_type TEXT NOT NULL, employee_id INTEGER NOT NULL,
    employee_name TEXT NOT NULL, check_in_time DATETIME NOT NULL,
    check_in_lat TEXT DEFAULT '', check_in_lng TEXT DEFAULT '',
    check_in_note TEXT DEFAULT '', check_in_photo TEXT DEFAULT '',
    check_out_time DATETIME, check_out_lat TEXT DEFAULT '',
    check_out_lng TEXT DEFAULT '', check_out_note TEXT DEFAULT '',
    check_out_photo TEXT DEFAULT '',
    work_duration_minutes INTEGER DEFAULT 0,
    status TEXT DEFAULT 'checked_in',
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    check_in_photo_sha256 TEXT DEFAULT '',
    check_out_photo_sha256 TEXT DEFAULT '',
    check_in_photo_captured_at TEXT DEFAULT '',
    check_out_photo_captured_at TEXT DEFAULT ''
  );
`);
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (k, d) => {
    if (k === 'whatsapp_admin_numbers') return ['081234567890'];
    if (k === 'whatsapp_enabled') return true;
    if (k === 'timezone') return 'Asia/Jakarta';
    if (k === 'attendance_geofencing') return 'false';
    return d;
  },
  getCurrentDateInTimezone: () => new Date(),
  parseDateInTimezone: (raw) => {
    const m = String(raw || '').match(
      /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) { const d = new Date(raw); return isNaN(d) ? null : d; }
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3],
      +m[4] - 7, +m[5], +(m[6] || 0)));
  }
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

try {
  // ── #1 secret AP tidak bocor lewat customerPresence ─────────
  const privacy = require('../utils/techMapPrivacy');
  const presence = privacy.safeTechCustomerPresence(
    { available: true, at: 12345, onlineUsernames: [
      'Budi-PPPoE', 'ap-voucher-secret-1', 'orang-asing',
      'sama-dengan-ap', 'budi-pppoe', 'Siti'] },
    [{ pppoe_username: 'budi-pppoe' }, { pppoe_username: 'siti' },
     { pppoe_username: 'sama-dengan-ap' }],
    { items: [{ secretName: 'ap-voucher-secret-1' },
              { secretName: 'SAMA-DENGAN-AP' }] });
  ok(presence.available === true && presence.at === 12345,
    '#1 presence available/at dipertahankan');
  ok(JSON.stringify(presence.onlineUsernames) ===
     JSON.stringify(['budi-pppoe', 'siti']),
    '#1 hanya pelanggan terdaftar; AP/asing/ambigu dibuang, dedupe');
  ok(privacy.safeTechCustomerPresence(null, [], null) === null,
    '#1 presence kosong tetap null jujur');
  const scrubbed = privacy.scrubTechMonitoring({
    apVoucher: { items: [{ secretName: 'ap-rahasia', displayName: 'AP 1' }] },
    customerPresence: { onlineUsernames: ['ap-rahasia', 'budi'] }
  });
  ok(JSON.stringify(scrubbed.customerPresence.onlineUsernames) ===
     JSON.stringify(['budi']),
    '#1 sapu monitoring: entri secret AP dibuang dari presence');
  has('routes/customerAPI.js', 'safeTechCustomerPresence(',
    '#1 endpoint summary teknisi menyaring presence');
  has('routes/customerAPI.js',
    'customerPresence = techMapPrivacy.safeTechCustomerPresence(',
    '#1 presence tersaring yang dikirim, bukan mentah');

  // ── #2 allowlist operasional teknisi ────────────────────────
  const api = read('routes/customerAPI.js');
  const fieldsSeg = api.slice(api.indexOf('const TECH_CUSTOMER_FIELDS'),
    api.indexOf('function techCustomerApi'));
  for (const f of ['id', 'name', 'phone', 'address', 'area', 'status',
    'package_name', 'pppoe_username', 'genieacs_tag', 'odp_name',
    'router_name', 'olt_name', 'pon_port', 'lat', 'lng']) {
    ok(fieldsSeg.includes(`'${f}'`), `#2 allowlist memuat ${f}`);
  }
  for (const f of ['balance', 'package_price', 'email', 'notes', 'nik',
    'birth_date', 'pppoe_password', 'hotspot_password',
    'unpaid_amount', 'promo_cycles_used']) {
    ok(!fieldsSeg.includes(`'${f}'`), `#2 allowlist tanpa ${f}`);
  }
  lacks('routes/customerAPI.js',
    'const { nik, pppoe_password, hotspot_password, birth_date, ...safe } = c;',
    '#2 denylist lama hilang');
  ok((api.match(/techCustomerApi\(customer\)/g) || []).length >= 2 &&
     api.includes('techCustomerApi(customerSvc.getCustomerById(row.customer_id))'),
    '#2 detail + network + tiket memakai allowlist sama');
  const optSeg = api.slice(api.indexOf("router.get('/app/tech/customers/options'"),
    api.indexOf("router.post('/app/tech/customers/create'"));
  ok(!optSeg.includes('p.price') && !optSeg.includes('price:') &&
     !optSeg.includes('id, name, host'),
    '#2 options teknisi tanpa harga paket/host router');
  ok(optSeg.includes('speed_down') && optSeg.includes("installPppoeRouters"),
    '#2 options tetap nama paket/kecepatan + router id/nama');

  // ── #3 channel baterai rendah quiet terpisah ────────────────
  const loc = KT + 'service/TechLocationService.kt';
  has(loc, 'else -> BATTERY_CHANNEL_ID + "_quiet"',
    '#3 baterai rendah jam tenang channel quiet terpisah');
  has(loc, '"tech_battery_low_v2"',
    '#3 channel loud versi baru lepas kunci channel lama');
  has(loc, 'val notification = NotificationCompat.Builder(this, channelId)',
    '#3 builder memakai channel hasil keputusan loud/quiet');

  // ── #4 pruning klaim suara tidak menghapus klaim baru ───────
  const policy = read(KT + 'service/NotificationPolicy.kt');
  const claimSeg = policy.slice(policy.indexOf('fun claimSound('),
    policy.indexOf('/** Cek klaim tanpa mengambilnya'));
  ok(claimSeg.includes('it.key != key'),
    '#4 pruning mengecualikan key aktif');
  ok(claimSeg.indexOf('expired.forEach') <
     claimSeg.indexOf('editor.putLong(key, now)'),
    '#4 pruning dulu, klaim baru ditulis sesudahnya');
  ok(!claimSeg.includes('prefs.edit().putLong(key, now)'),
    '#4 putLong sebelum pruning hilang');

  // ── #5 purge WA admin 24 jam ────────────────────────────────
  const wa = require('../services/techWaNotifyService');
  wa.ensureTable();
  const ins = db.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key, recipient_phone, recipient_role, event_type, message,
     status, created_at)
    VALUES (?, '6281234567890', ?, ?, 'uji', 'pending',
      datetime(NOW_LOCAL(), ?))`);
  const cases = [
    // [key, role, type, umur, harusPendingSesudahPurge, label]
    ['a22-notify-25', 'admin_notify', 'attendance_checkin', '-25 hours', false, 'admin_notify 25 jam dibuang'],
    ['a22-notify-12', 'admin_notify', 'attendance_checkin', '-12 hours', true, 'admin_notify 12 jam (jam tenang semalam) tetap antre'],
    ['a22-ticket-admin-25', 'admin_notify', 'ticket_new_admin', '-25 hours', false, 'tiket admin selain selesai 25 jam dibuang'],
    ['a22-admin-ticket-25', 'admin_ticket', 'ticket_status_admin', '-25 hours', false, 'admin_ticket selain selesai 25 jam dibuang'],
    ['a22-done-admin-72', 'admin_ticket', 'ticket_completed_admin', '-72 hours', true, 'ticket_done admin tanpa batas umur'],
    ['a22-done-cust-72', 'customer', 'ticket_completed_customer', '-72 hours', true, 'ticket_done pelanggan tanpa batas umur'],
    ['a22-pay-admin-72', 'admin_payment', 'payment', '-72 hours', true, 'payment admin tanpa batas umur'],
    ['a22-pay-cust-72', 'payment_customer', 'payment', '-72 hours', true, 'payment pelanggan tanpa batas umur']
  ];
  for (const [key, role, type, age] of cases) ins.run(key, role, type, age);
  const purged = wa.purgeStaleQueue();
  ok(purged.adminStale === 3, '#5 purge menghitung 3 WA admin basi');
  for (const [key, , , , keep, label] of cases) {
    const row = db.prepare(
      'SELECT status FROM tech_wa_notifications WHERE dedupe_key = ?')
      .get(key);
    ok((row.status === 'pending') === keep, '#5 ' + label);
  }
  ok(wa.ADMIN_NOTIFY_MAX_AGE_HOURS === 24, '#5 batas admin 24 jam');

  // ── #6 akses perangkat fail-closed + wifi-settings ──────────
  const portal = read('routes/techPortal.js');
  const checkSeg = portal.slice(portal.indexOf('function checkTechTagAccess'),
    portal.indexOf("router.get('/api/devices'"));
  ok(checkSeg.includes('if (!tech) return false;'),
    '#6 teknisi tidak ditemukan ditolak');
  ok(checkSeg.includes('if (!filter.isRestricted) return true;'),
    '#6 teknisi tanpa batas area tetap bisa');
  ok(checkSeg.includes('if (ambiguous || !cust) return false;'),
    '#6 tag tak terpetakan/ambigu teknisi terbatas ditolak (audit32 pemetaan persis)');
  ok(!checkSeg.includes('if (!cust) return true;'),
    '#6 fail-open tag tak terpetakan hilang');
  const wifiSeg = portal.slice(
    portal.indexOf("router.get('/api/wifi-settings/:deviceId'"),
    portal.indexOf("router.post('/api/add-wan/:deviceId'"));
  ok(wifiSeg.includes('checkTechTagAccess(req, req.params.deviceId)'),
    '#6 wifi-settings cek area sama perangkat lain');
  ok(wifiSeg.indexOf('checkTechTagAccess') <
     wifiSeg.indexOf('getACSServers'),
    '#6 wifi-settings cek area sebelum ACS dihubungi');
  const gateSeg = portal.slice(portal.indexOf('const attendanceExempt'),
    portal.indexOf('if (attendanceExempt) return next();'));
  ok(!gateSeg.includes('api\\/wifi-settings'),
    '#6 wifi-settings tidak dikecualikan gerbang absensi');

  // ── #7 absen offline cap selfie ─────────────────────────────
  const selfie = require('../utils/attendanceSelfie');
  const now = Date.now();
  const inText = selfie.formatWib(now - 2 * 3600000);
  const outText = selfie.formatWib(now - 30 * 60000);
  ok(selfie.validateSelfieMeta({ capturedAt: now - 2 * 3600000,
    photoAccountId: 7, accountId: 7, queued: true })
    .capturedAtText === inText,
    '#7 selfie antrean 2 jam diterima, cap terbaca');
  assert.throws(() => selfie.validateSelfieMeta({
    capturedAt: now + 10 * 60000, photoAccountId: 7, accountId: 7,
    queued: true }), /masa depan/);
  n++; console.log('ok - #7 selfie masa depan tetap ditolak');

  const attendanceSvc = require('../services/attendanceService');
  const inRes = attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 7,
    employee_name: 'Teknisi Tujuh', lat: '-7.7', lng: '109.0',
    note: 'Check-in [Absen offline]', photo: 'x.jpg',
    photoSha256: 'a'.repeat(64), photoCapturedAt: inText,
    offlineSync: true, recordedAt: inText
  });
  const inId = Number(inRes.lastInsertRowid);
  let row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(inId);
  ok(row.check_in_time === inText,
    '#7 check-in offline tercatat waktu selfie, bukan sync');
  ok(Number(row.check_in_offline) === 1,
    '#7 penanda check_in_offline tersimpan');
  attendanceSvc.checkOut(inId, {
    lat: '-7.7', lng: '109.0', note: 'Check-out [Absen offline]',
    photo: 'y.jpg', photoSha256: 'b'.repeat(64),
    photoCapturedAt: outText, offlineSync: true, recordedAt: outText
  });
  row = db.prepare('SELECT * FROM attendance WHERE id = ?').get(inId);
  ok(row.check_out_time === outText && Number(row.check_out_offline) === 1,
    '#7 check-out offline tercatat waktu selfie + penanda');
  ok(row.work_duration_minutes === 90,
    '#7 durasi dari cap foto masuk-pulang (90 menit)');

  // Jalur langsung: recordedAt tanpa offlineSync tidak dipakai.
  const direct = attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 8,
    employee_name: 'Teknisi Delapan', lat: '-7.7', lng: '109.0',
    note: 'langsung', photo: 'z.jpg',
    photoSha256: 'c'.repeat(64), photoCapturedAt: inText,
    offlineSync: false, recordedAt: inText
  });
  row = db.prepare('SELECT * FROM attendance WHERE id = ?')
    .get(Number(direct.lastInsertRowid));
  ok(row.check_in_time !== inText && Number(row.check_in_offline) === 0,
    '#7 absen langsung tetap waktu server, tanpa penanda offline');

  // Masa depan + tumpang tindih sesi selesai ditolak service.
  assert.throws(() => attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 9,
    employee_name: 'Teknisi Sembilan', lat: '-7.7', lng: '109.0',
    note: 'offline', photo: 'f.jpg', photoSha256: 'd'.repeat(64),
    photoCapturedAt: selfie.formatWib(now + 3600000),
    offlineSync: true, recordedAt: selfie.formatWib(now + 3600000)
  }), /masa depan/);
  n++; console.log('ok - #7 service menolak recordedAt masa depan');
  assert.throws(() => attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 7,
    employee_name: 'Teknisi Tujuh', lat: '-7.7', lng: '109.0',
    note: 'offline lama', photo: 'g.jpg',
    photoSha256: 'e'.repeat(64), photoCapturedAt: inText,
    offlineSync: true, recordedAt: inText
  }), /tidak sesudah absen pulang terakhir/);
  n++; console.log('ok - #7 selfie offline menimpa sesi selesai ditolak');

  // WA waktu selfie + penanda offline. Sender fixture: kick
  // antrean tidak boleh menghubungi WA asli dari tes.
  wa.__setSenderForTest(async () => true);
  const waRes = wa.notifyAttendance({
    attendanceId: inId, type: 'checkin', techName: 'Teknisi Tujuh',
    time: inText, offline: true,
    syncedAt: selfie.formatWib(now), lat: '', lng: '', note: '',
    photoPath: ''
  });
  ok(waRes.whatsappQueued >= 1, '#7 WA absen offline masuk antrean');
  const waRow = db.prepare(
    `SELECT message FROM tech_wa_notifications
      WHERE dedupe_key LIKE ? AND recipient_role = 'admin_notify'`)
    .get(`attendance:${inId}:checkin:wa:%`);
  ok(waRow && waRow.message.includes('Jam: ' + inText) &&
     waRow.message.includes('Absen offline') &&
     waRow.message.includes('tersinkron'),
    '#7 WA jam selfie + penanda offline + waktu sinkron');
  has('routes/customerAPI.js',
    'time: offlineSync ? selfie.capturedAtText : syncTime',
    '#7 route WA check-in memakai cap selfie offline');
  has('config/database.js', "'check_in_offline', 'check_out_offline'",
    '#7 migrasi kolom penanda offline');

  console.log('\n' + n + ' pemeriksaan putaran 22 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
} finally {
  try { db.close(); } catch (_) {}
  fs.rmSync(dir, { recursive: true, force: true });
}
// Timer guard Telegram/WA fixture tidak menahan proses tes.
process.exit(0);
