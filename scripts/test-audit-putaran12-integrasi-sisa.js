'use strict';
/* Fixture + statis integrasi sisa audit putaran 12.
   Lokal saja: tidak menyentuh DB/server/data asli, tanpa build. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// 1. Endpoint ringkasan AP voucher peta aplikasi + bridge.
{
  const api = read('routes/customerAPI.js');
  ok(api.includes("router.get('/app/map/ap-voucher/summary'"),
    'endpoint /app/map/ap-voucher/summary ada di server');
  const seg = api.slice(api.indexOf("router.get('/app/map/ap-voucher/summary'"),
    api.indexOf("router.post('/app/map/customers/:id/cable-path'"));
  ok(/appMapAuth\(req, res\)/.test(seg),
    'summary memakai auth peta aplikasi (token penuh/cookie app_map)');
  ok(/payload\.role === 'tech'/.test(seg) &&
     /safeTechApSummary/.test(seg) && /stripMoneyKeys/.test(seg),
    'teknisi: ringkasan aman tanpa nominal/secret AP');
  ok(/apVoucher,/.test(seg) && /categories,/.test(seg) &&
     /customerPresence/.test(seg) && /timestamp/.test(seg),
    'bentuk data sama endpoint web (map.ejs + ap_voucher.ejs)');
  const bridge = read('views/admin/partials/app_map_bridge.ejs');
  ok(bridge.includes('/api/customer/app/map/ap-voucher/summary'),
    'bridge menulis ulang summary ke endpoint aplikasi');
  // Sapu kelas sama: cable-path + pppoe-traffic.
  ok(api.includes("router.post('/app/map/customers/:id/cable-path'") &&
     /appMapAuth\(req, res, true\)/.test(
       api.slice(api.indexOf("router.post('/app/map/customers/:id/cable-path'"),
         api.indexOf("router.get('/app/map/customers/:id/pppoe-traffic'"))),
    'cable-path peta aplikasi khusus Admin');
  ok(api.includes("router.get('/app/map/customers/:id/pppoe-traffic'"),
    'pppoe-traffic peta aplikasi ada');
  ok(/customers\\\/\(\\d\+\)\\\/(cable-path\|pppoe-traffic)/.test(bridge) ||
     bridge.includes('(cable-path|cable-traffic|pppoe-traffic)'),
    'bridge menulis ulang cable-path/pppoe-traffic');
  // Semua subpath topology yang ditulis bridge ada di server.
  for (const sub of ['connect', 'path', 'node', 'bulk-odp', 'slack', 'undo']) {
    ok(api.includes(`router.post('/app/map/topology/${sub}'`),
      'topology bridge ada: ' + sub);
  }
  ok(api.includes("router.post('/app/map/topology/node/:id/delete'"),
    'topology bridge ada: node/:id/delete');
  ok(api.includes("router.post('/app/map/odps'") &&
     api.includes("router.post('/app/map/ap-voucher/profile'"),
    'form ODP/profil AP bridge ada di server');
}

// 1b. Privasi teknisi fungsional: secret + nominal hilang, kunci buram.
{
  const privacy = require('../utils/techMapPrivacy');
  const safe = privacy.safeTechApSummary({
    available: true, online: 1,
    items: [{ profileId: 7, secretName: 'AP-RAHASIA-1', locationName: 'AP-RAHASIA-1',
      status: 'online', sales: 150000, revenueToday: 50000,
      password: 'jangan-bocor', voucherUsersOnline: 3 }]
  });
  const text = JSON.stringify(safe);
  ok(!text.includes('AP-RAHASIA-1') && !text.includes('jangan-bocor') &&
     !text.includes('150000') && !text.includes('50000'),
    'ringkasan teknisi tanpa secret/password/nominal');
  ok(safe.items[0].secretName === 'ap-7' && safe.items[0].status === 'online' &&
     safe.items[0].voucherUsersOnline === 3,
    'kunci buram ap-<id> + status operasional tetap ada');
}

// 2. Settings secret Meta/Fonnte/Xendit.
{
  const wa = read('views/admin/whatsapp.ejs');
  ok(/name="meta_app_secret"[^>]*type="password"|type="password"[^>]*name="meta_app_secret"/.test(wa) &&
     /name="meta_app_secret" value=""/.test(wa),
    'kolom meta_app_secret password tersamar kosong');
  ok(/Kosong = tetap pakai yang tersimpan/.test(wa),
    'secret kosong = pertahankan lama tertulis di UI');
  ok(/PERINGATAN KERAS: Gateway Fonnte AKTIF tetapi secret webhook Fonnte KOSONG/.test(wa),
    'peringatan keras Fonnte aktif secret kosong');
  ok(/PERINGATAN KERAS: Gateway Meta AKTIF/.test(wa) &&
     /App Secret/.test(wa) && /Verify Token Meta KOSONG/.test(wa),
    'peringatan keras Meta aktif app secret/verify kosong');
  ok(/name="fonnte_webhook_secret" value=""/.test(wa),
    'kolom fonnte_webhook_secret ada (service membutuhkannya)');
  const admin = read('routes/adminPortal.js');
  ok(!admin.includes('antigravity_meta_wa_secret'),
    'token verify Meta default tidak ditulis lagi');
  ok(/meta_app_secret/.test(admin) && /fonnte_webhook_secret/.test(admin),
    'handler gateway menerima meta_app_secret + fonnte_webhook_secret');
  const allow = admin.slice(admin.indexOf('SETTINGS_FORM_ALLOWLIST'),
    admin.indexOf('router.post(\'/settings\''));
  ok(allow.includes("'meta_app_secret'") &&
     allow.includes("'fonnte_webhook_secret'") &&
     allow.includes("'xendit_callback_token'"),
    'allowlist settings menerima secret baru');
  const secretKeys = admin.slice(admin.indexOf('SECRET_SETTING_KEYS'),
    admin.indexOf('function settingsForRender'));
  ok(secretKeys.includes("'meta_app_secret'") &&
     secretKeys.includes("'fonnte_webhook_secret'"),
    'secret keys: nilai asli tidak ditanam di HTML');
  ok(read('config/settingsEncryption.js').includes("'meta_app_secret'") &&
     read('services/backupService.js').includes("'meta_app_secret'"),
    'enkripsi + backup menyamarkan meta_app_secret');
  const settings = read('views/admin/settings.ejs');
  ok(/name="xendit_callback_token" value=""/.test(settings),
    'kolom xendit_callback_token ada (callback membutuhkannya)');
  ok(read('services/metaWhatsappService.js').includes('webhookSecretStatus'),
    'status secret Meta boolean saja untuk UI');
}

// 3. Nama foto absensi acak kuat + validasi isi gambar.
{
  const up = read('middleware/attendanceUpload.js');
  ok(/crypto\.randomBytes\(24\)/.test(up) && !/Math\.random/.test(up),
    'nama foto absensi acak kriptografis 192 bit');
  const { attendanceRandomFilename, verifyAttendanceImageFile } =
    require('../middleware/attendanceUpload');
  const names = new Set(Array.from({ length: 50 }, () => attendanceRandomFilename()));
  ok(names.size === 50 &&
     [...names].every((x) => /^attendance-[0-9a-f]{48}$/.test(x)),
    'nama foto unik pola acak kuat');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-'));
  const fake = path.join(dir, 'attendance-x.jpg');
  fs.writeFileSync(fake, Buffer.alloc(2048, 0x41));
  assert.throws(
    () => verifyAttendanceImageFile({ path: fake, filename: 'attendance-x.jpg', mimetype: 'image/jpeg' }),
    /bukan gambar/);
  n++; console.log('ok - isi bukan gambar ditolak walau mimetype JPEG');
  const real = path.join(dir, 'attendance-y.png');
  // JPEG 1x1 utuh: sanitizer isi sekarang menolak header palsu,
  // fixture wajib gambar sungguhan (bukan dilonggarkan).
  const jpegCore = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
    'base64');
  // Sisipkan segmen COM sah sesudah SOI agar melewati ukuran
  // minimum selfie; sanitizer membuang COM (metadata).
  const com = Buffer.alloc(2 + 2 + 1500, 0x41);
  com[0] = 0xff; com[1] = 0xfe; com.writeUInt16BE(1502, 2);
  const jpeg = Buffer.concat(
    [jpegCore.subarray(0, 2), com, jpegCore.subarray(2)]);
  // Dimensi SOF dibuat ukuran selfie sah (320x240): gambar
  // 1x1 sekarang ditolak server sebagai terlalu kecil untuk
  // memeriksa wajah (audit48), fixture mengikuti kontrak.
  for (let i = 2; i + 9 < jpeg.length; i++) {
    if (jpeg[i] === 0xff && jpeg[i + 1] === 0xc0) {
      jpeg.writeUInt16BE(240, i + 5);
      jpeg.writeUInt16BE(320, i + 7);
      break;
    }
  }
  fs.writeFileSync(real, jpeg);
  const file = { path: real, filename: 'attendance-y.png', mimetype: 'image/png' };
  verifyAttendanceImageFile(file);
  ok(file.filename.endsWith('.jpg') && file.mimetype === 'image/jpeg',
    'ekstensi disamakan isi gambar terdeteksi');
  fs.rmSync(dir, { recursive: true, force: true });
  const api = read('routes/customerAPI.js');
  ok(/crypto\.randomBytes\(24\)/.test(api),
    'nama berkas unggahan API juga acak kuat');
}

// 4. Peringatan Monitor Semua Android.
{
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminWebhookGatewayFragment.kt');
  ok(/PERINGATAN KERAS: Monitor Semua/.test(kt) &&
     /APLIKASI APA PUN/.test(kt) && /mencocokkan nominalnya/.test(kt) &&
     /Batal, Tetap Mati/.test(kt) && /Saya Paham, Aktifkan/.test(kt),
    'dialog peringatan keras sebelum Monitor Semua aktif');
  ok(/cbMonitorAll\.isChecked = false/.test(kt) &&
     /setGatewayMonitorAll\(true\)/.test(kt),
    'Monitor Semua hanya tersimpan sesudah konfirmasi paham');
}

// 5. CollectorMap + AdminRouters label sebagian/baris rusak.
{
  const col = read('android-app/app/src/main/java/net/gobes/billing/ui/collector/CollectorMapFragment.kt');
  ok(/pageLabel/.test(col) && /pageMeta\(json\)/.test(col) &&
     /skippedRows/.test(col) && /sebagian/.test(col),
    'CollectorMap label pagination/meta sebagian tersimpan render');
  ok(/strictMoney\(c, "invoice_amount"\)/.test(col) &&
     !/package_price/.test(col),
    'CollectorMap nominal hanya invoice, bukan harga paket');
  ok(/BUKAN berarti tidak ada tunggakan/.test(col),
    'CollectorMap semua rusak != tidak ada tunggakan');
  const routers = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminRoutersFragment.kt');
  ok(/skippedRouters/.test(routers) && /baris router belum terbaca/.test(routers),
    'AdminRouters baris rusak disimpan render');
  ok(/BUKAN berarti belum ada router/.test(routers),
    'AdminRouters semua rusak != belum ada router');
}

// 6. GPS meta + index unik hash+akun + anti-balapan.
{
  const { validateAttendanceGps, validateAttendanceGpsMeta } =
    require('../utils/attendanceRules');
  const base = { lat: -7.7, lng: 110.3 };
  // Kontrak audit48: meta GPS wajib semua klien; umur 0 =
  // sentinel belum terbaca, tanpa meta ditolak.
  assert.throws(() => validateAttendanceGps(
    { ...base, gpsAgeMs: 0, accuracy: 50 }));
  n++; console.log('ok - GPS umur 0 ditolak belum terbaca');
  assert.throws(() => validateAttendanceGps({ ...base }));
  n++; console.log('ok - klien tanpa gpsAgeMs/accuracy ditolak');
  ok(validateAttendanceGps({ ...base, gpsAgeMs: 1000, accuracy: 50 }).lat === -7.7,
    'GPS umur sah + akurasi 50m lolos');
  for (const [body, label] of [
    [{ ...base, gpsAgeMs: -1 }, 'umur GPS negatif ditolak'],
    [{ ...base, gpsAgeMs: 120001 }, 'umur GPS >120 detik ditolak'],
    [{ ...base, accuracy: 51 }, 'akurasi GPS >50m ditolak'],
    [{ ...base, gpsAgeMs: 'abc' }, 'umur GPS bukan angka ditolak'],
    [{ ...base, accuracy: -1 }, 'akurasi GPS belum terbaca ditolak']
  ]) {
    assert.throws(() => validateAttendanceGps(body), undefined, label);
    n++; console.log('ok -', label);
  }
  ok(validateAttendanceGpsMeta({ gpsAgeMs: 120000, gpsAccuracyM: 10 }) === true,
    'batas umur tepat 120 detik lolos');
  const api = read('routes/customerAPI.js');
  ok((api.match(/validateAttendanceGpsMeta\(body/g) || []).length >= 3,
    'API teknisi/kolektor/kasir memvalidasi gpsAgeMs/accuracy');
  const dbSrc = read('config/database.js');
  ok(dbSrc.includes('uq_attendance_checkin_photo_hash_account') &&
     dbSrc.includes('uq_attendance_checkout_photo_hash_account') &&
     /CREATE UNIQUE INDEX IF NOT EXISTS/.test(dbSrc) &&
     /employee_type, employee_id/.test(dbSrc),
    'index unik parsial hash+akun masuk+pulang');
  ok(/data lama sudah berisi hash foto duplikat/.test(dbSrc) &&
     /HAVING COUNT\(\*\) > 1/.test(dbSrc),
    'migrasi aman DB lama duplikat: cek dulu, tidak gagal start');
  const svc = read('services/attendanceService.js');
  ok(/db\.transaction/.test(svc) && /assertPhotoHashUnused/.test(svc) &&
     /UNIQUE constraint failed/.test(svc),
    'cek ulang hash dalam transaksi + constraint jadi 400 ramah');

  // Fixture SQLite: index unik menolak hash sama akun sama,
  // hash sama akun lain + hash kosong tetap boleh.
  // node:sqlite bawaan (better-sqlite3 tidak terpasang di fixture).
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    check_in_photo_sha256 TEXT DEFAULT '', check_out_photo_sha256 TEXT DEFAULT '');
    CREATE UNIQUE INDEX uq_attendance_checkin_photo_hash_account
      ON attendance(employee_type, employee_id, check_in_photo_sha256)
      WHERE check_in_photo_sha256 IS NOT NULL AND check_in_photo_sha256 <> '';
    CREATE UNIQUE INDEX uq_attendance_checkout_photo_hash_account
      ON attendance(employee_type, employee_id, check_out_photo_sha256)
      WHERE check_out_photo_sha256 IS NOT NULL AND check_out_photo_sha256 <> '';`);
  const ins = db.prepare(
    'INSERT INTO attendance (employee_type, employee_id, check_in_photo_sha256) VALUES (?, ?, ?)');
  ins.run('technician', 1, 'hash-a');
  assert.throws(() => ins.run('technician', 1, 'hash-a'), /UNIQUE/);
  n++; console.log('ok - balapan foto sama akun sama ditolak index unik');
  ins.run('technician', 2, 'hash-a');
  ins.run('technician', 1, '');
  ins.run('technician', 1, '');
  ok(db.prepare('SELECT COUNT(*) c FROM attendance').get().c === 4,
    'akun lain + hash kosong tidak terhalang index parsial');
  db.close();
}

console.log(`\nPUTARAN12-INTEGRASI OK: ${n} pemeriksaan fixture/statis lulus.`);
console.log('Catatan: bukan bukti live/HP fisik; belum build/upload.');
