'use strict';
/* Fixture audit putaran 6 v162: 9 item.
   Bukti fixture lokal + pemeriksaan statis, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

function contrast(hexA, hexB) {
  const lum = (hex) => {
    const c = hex.replace('#', '');
    const rgb = [0, 2, 4].map(i => parseInt(c.slice(i, i + 2), 16) / 255)
      .map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const a = lum(hexA), b = lum(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

(async () => {
  // 1. Absen selfie HP kentang: saved-state + filesDir + IO + OOM + recycle
  {
    const util = kt('ui/tech/TechOpsSupport.kt');
    ok(/File\(context\.filesDir, "camera"\)/.test(util) &&
       !/File\(context\.cacheDir, "camera"\)/.test(util),
      '1 file kamera di filesDir, bukan cacheDir');
    ok(/burnWatermarkSafe/.test(util) &&
       /catch \(_: OutOfMemoryError\)/.test(util) &&
       /maxSide: Int = 960/.test(util),
      '1 watermark aman OOM dengan batas 960');
    for (const [file, key, label] of [
      ['ui/tech/TechAttendanceFragment.kt', 'tech_pending_camera_file', 'teknisi'],
      ['ui/admin/CashierAttendanceFragment.kt', 'cashier_pending_camera_file', 'kasir'],
      ['ui/collector/CollectorAttendanceFragment.kt', 'collector_pending_camera_file', 'kolektor'],
    ]) {
      const s = kt(file);
      ok(s.includes(key) &&
         /override fun onCreate\(savedInstanceState: Bundle\?\)/.test(s) &&
         /override fun onSaveInstanceState/.test(s) &&
         /pendingCameraFile = java\.io\.File\(it\)/.test(s),
        '1 pendingCameraFile ' + label + ' saved-state dipulihkan');
      ok(/withContext\(Dispatchers\.IO\)[\s\S]{0,200}decodeSampledFile\(file, 960\)/.test(s) &&
         /withContext\(Dispatchers\.IO\)[\s\S]{0,300}addGeotagWatermark/.test(s) &&
         /Foto tidak tersimpan di HP\. Ini bukan pembatalan/.test(s) &&
         /memori HP penuh/.test(s) &&
         /\.recycle\(\)/.test(s) &&
         !/decodeSampledFile\(it, 1280\)/.test(s),
        '1 decode/watermark ' + label + ' IO batas 960, pesan jujur, recycle');
    }
    const tech = kt('ui/tech/TechAttendanceFragment.kt');
    ok(/File\(it\.filesDir, "tech_attendance_selfie_/.test(tech),
      '1 persistensi selfie teknisi juga filesDir');
  }

  // 2 + 8. Idempotency jangan release sesudah efek; kunci persisten belum pasti
  {
    const money = require('../utils/moneyRolePolicy');
    const mem = money.createIdempotencyStore({ maxEntries: 2 });
    ok(mem.claim('a', 'fp').state === 'new', '8 klaim memori baru');
    mem.beginEffect('a');
    ok(mem.release('a') === false, '2 release sesudah beginEffect ditolak');
    const again = mem.claim('a', 'fp');
    ok(again.state === 'pending' && again.uncertain === true,
      '8 hasil belum pasti tetap pending uncertain');
    mem.complete('a', { ok: true });
    ok(mem.release('a', { force: true }) === false &&
       mem.claim('a', 'fp').state === 'done',
      '2 force-release tidak menghapus done');
    ok(mem.claim('b', 'fp').state === 'new', '8 klaim kedua new');
    const full = mem.claim('c', 'fp');
    ok(full.state === 'pending' && full.uncertain === true &&
       mem.claim('a', 'fp').state === 'done',
      '8 store penuh tidak mengusir kunci lama');

    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    const store = money.createDbIdempotencyStore(db);
    ok(store.claim('k', 'fp').state === 'new', '8 klaim DB baru');
    store.beginEffect('k');
    ok(store.release('k') === false, '2 release DB uncertain ditolak');
    db.prepare(`UPDATE money_idempotency_keys
      SET updated_at = ? WHERE scope_key = 'k'`).run(Date.now() - 86400000);
    const stale = store.claim('k', 'fp');
    ok(stale.state === 'pending' && stale.uncertain === true,
      '8 pending/uncertain basi tidak diklaim ulang');
    ok(store.claim('k', 'beda').state === 'conflict',
      '8 sidik beda tetap conflict');
    store.complete('k', { success: true, id: 7 });
    ok(store.release('k', { force: true }) === false &&
       store.claim('k', 'fp').result.id === 7,
      '2 force-release DB tidak menghapus done/hasil');
    db.close();

    for (const f of ['routes/customerAPI.js', 'routes/adminPortal.js',
                     'routes/agentPortal.js', 'routes/financePortal.js']) {
      const s = read(f);
      ok(/beginEffect/.test(s), '2 route memakai beginEffect: ' + f);
    }
    const api = read('routes/customerAPI.js');
    ok(/runVoucherBatchWorker\(dupBatchId\)/.test(api) &&
       /resumeCreatingVoucherBatches\(\)/.test(api),
      '2/5 duplicate batch API memicu resume worker');
  }

  // 3. QR topup sembunyi bila nominal belum terbaca/QR basi
  {
    const cust = kt('ui/home/CustomerTopupFragment.kt');
    ok(/hideQrisImage\(\)/.test(cust) &&
       /totalAmount != null && totalAmount > 0 && qrisStr\.isNotEmpty\(\)/.test(cust) &&
       /ivQris\.setImageBitmap\(null\)/.test(cust) &&
       /nominal belum terbaca/.test(cust),
      '3 QR pelanggan hanya nominal positif + QR ada, QR lama dibersihkan');
    ok((cust.match(/hideQrisImage\(\)/g) || []).length >= 5,
      '3 QR pelanggan disembunyikan request baru/gagal/paid/expired');
    const agent = kt('ui/agent/AgentHomeFragment.kt');
    ok(/takeIf \{ v -> v > 0 \}/.test(agent) &&
       /totalAmount == null \|\| totalAmount <= 0/.test(agent) &&
       /Nominal belum terbaca — jangan bayar dulu/.test(agent),
      '3 QR seller APK sembunyi nominal kosong/0');
    const web = read('views/agent/dashboard.ejs');
    ok(/topupTotalValid/.test(web) &&
       /topupTotalValid && topupQrImage/.test(web) &&
       /nominal belum terbaca — jangan bayar dulu/.test(web) &&
       !/TOTAL BAYAR:[\s\S]{0,200}Rp <%= topupTotalAmount/.test(web),
      '3 QR seller web sembunyi + total jujur nominal belum terbaca');
  }

  // 4. Simpan paket voucher validasi prefix/charset
  {
    const vc = require('../utils/voucherBatchCodes');
    const good = vc.validateVoucherPackageCodeOptions(
      { prefix: 'GB-', code_length: 8, charset: 'mixed' });
    ok(good.prefix === 'GB-' && good.code_length === 8 && good.charset === 'mixed',
      '4 prefix GB- mixed sah');
    for (const [body, label] of [
      [{ prefix: 'AB', code_length: 8, charset: 'numbers' }, 'huruf untuk numbers'],
      [{ prefix: '12345678', code_length: 8, charset: 'numbers' }, 'prefix sepanjang kode'],
      [{ prefix: '', code_length: 3, charset: 'mixed' }, 'code_length 3'],
      [{ prefix: '', code_length: 8, charset: 'aneh' }, 'charset tidak dikenal'],
      [{ prefix: 'A B', code_length: 8, charset: 'mixed' }, 'prefix spasi'],
      [{ prefix: 'ab', code_length: 8, charset: 'alphanumeric_upper' }, 'huruf kecil untuk upper'],
    ]) {
      assert.throws(() => vc.validateVoucherPackageCodeOptions(body),
        (e) => e.statusCode === 400, label);
      ok(true, '4 ditolak 400: ' + label);
    }
    const admin = read('routes/adminPortal.js');
    const pkg = admin.slice(admin.indexOf("router.post('/api/vouchers/packages'"),
      admin.indexOf("router.post('/api/vouchers/packages/:id/delete'"));
    ok(/validateVoucherPackageCodeOptions\(req\.body/.test(pkg) &&
       /codeOpts\.prefix/.test(pkg) && /codeOpts\.charset/.test(pkg) &&
       !/Math\.max\(4, Math\.min\(16, Number\(code_length\)/.test(pkg),
      '4 endpoint simpan paket memakai validator, clamp diam-diam hilang');
  }

  // 5. Batch worker: regenerasi duplikat, resume, yatim, counter
  {
    const Database = require('better-sqlite3');
    const worker = require('../utils/voucherBatchWorker');
    const db = new Database(':memory:');
    db.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
    db.exec(`
      CREATE TABLE voucher_batches (
        id INTEGER PRIMARY KEY, router_id INTEGER, profile_name TEXT,
        qty_total INTEGER, qty_created INTEGER DEFAULT 0,
        qty_failed INTEGER DEFAULT 0, price INTEGER, validity TEXT,
        prefix TEXT, code_length INTEGER, status TEXT DEFAULT 'creating',
        created_by TEXT, mode TEXT, charset TEXT, created_at TEXT,
        updated_at TEXT);
      CREATE TABLE vouchers (
        id INTEGER PRIMARY KEY, batch_id INTEGER, router_id INTEGER,
        code TEXT, password TEXT, profile_name TEXT, comment TEXT,
        status TEXT DEFAULT 'pending', used_at TEXT,
        UNIQUE(router_id, code));
    `);
    const insB = db.prepare(`INSERT INTO voucher_batches
      (id,router_id,profile_name,qty_total,price,validity,prefix,code_length,status,created_by,mode,charset)
      VALUES (?,?,?,?,5000,'1d','',8,'creating','admin','voucher','numbers')`);
    const insV = db.prepare(`INSERT INTO vouchers
      (batch_id,router_id,code,password,profile_name,comment,status)
      VALUES (?,?,?,?,?,?,?)`);

    // Duplikat MikroTik milik orang lain -> regenerasi.
    insB.run(1, 1, '1-Hari', 1);
    insV.run(1, 1, '11111111', '11111111', '1-Hari', 'vc-1-admin 1d', 'pending');
    let calls = 0;
    let result = await worker.processVoucherBatch({
      db, batchId: 1,
      addHotspotUser: async () => {
        calls++;
        if (calls === 1) throw new Error('already exists');
      },
      findHotspotUser: async () => ({ comment: 'milik orang', profile: '1-Hari' }),
      makeCode: () => ({ userCode: '22222222', passCode: '22222222' }),
    });
    let row = db.prepare('SELECT * FROM vouchers WHERE batch_id=1').get();
    ok(calls === 2 && row.code === '22222222' && row.status === 'created' &&
       result.created === 1 && result.failed === 0 && result.status === 'ready',
      '5 duplikat MikroTik diregenerasi, counter tepat');

    // Duplikat milik batch sendiri -> created tanpa kode kedua.
    insB.run(2, 1, '1-Hari', 1);
    insV.run(2, 1, '33333333', '33333333', '1-Hari', 'vc-2-admin 1d', 'pending');
    result = await worker.processVoucherBatch({
      db, batchId: 2,
      addHotspotUser: async () => { throw new Error('already exists'); },
      findHotspotUser: async () => ({ comment: 'vc-2-admin 1d', profile: '1-Hari' }),
    });
    row = db.prepare('SELECT * FROM vouchers WHERE batch_id=2').get();
    ok(row.code === '33333333' && row.status === 'created' && result.created === 1,
      '5 duplikat milik batch sendiri diakui created');

    // Resume hanya pending; created tidak dibuat ulang.
    insB.run(3, 1, '1-Hari', 2);
    insV.run(3, 1, '44444444', '44444444', '1-Hari', 'vc-3-admin 1d', 'created');
    insV.run(3, 1, '55555555', '55555555', '1-Hari', 'vc-3-admin 1d', 'pending');
    const pushed = [];
    result = await worker.processVoucherBatch({
      db, batchId: 3,
      addHotspotUser: async (u) => { pushed.push(u.name); },
      findHotspotUser: async () => null,
    });
    ok(pushed.length === 1 && pushed[0] === '55555555' &&
       result.created === 2 && result.failed === 0,
      '5 resume hanya pending, created tidak diulang, counter 2');

    // Batch yatim kosong + parsial.
    insB.run(4, 1, '1-Hari', 3);
    result = await worker.processVoucherBatch({
      db, batchId: 4, addHotspotUser: async () => {},
    });
    ok(result.status === 'failed' && result.failed === 3 && result.created === 0,
      '5 batch yatim kosong ditutup failed, tidak creating selamanya');
    insB.run(5, 1, '1-Hari', 3);
    insV.run(5, 1, '66666666', '66666666', '1-Hari', 'vc-5-admin 1d', 'created');
    result = await worker.processVoucherBatch({
      db, batchId: 5, addHotspotUser: async () => {},
    });
    ok(result.status === 'partial' && result.created === 1 && result.failed === 2,
      '5 batch parsial status partial + kekurangan gagal jujur');

    // Resume creating mengambil batch creating saja.
    insB.run(6, 1, '1-Hari', 1);
    insV.run(6, 1, '77777777', '77777777', '1-Hari', 'vc-6-admin 1d', 'pending');
    const resumed = await worker.resumeCreatingVoucherBatches({
      db, addHotspotUser: async () => {}, findHotspotUser: async () => null,
    });
    ok(resumed.ok && resumed.resumed.some(r => r.batchId === 6 && r.created === 1),
      '5 resumeCreatingVoucherBatches menyelesaikan batch creating');
    db.close();

    const api = read('routes/customerAPI.js');
    const batchApi = api.slice(api.indexOf("router.post('/app/admin/vouchers/create-batch'"),
      api.indexOf("router.get('/app/admin/vouchers/batch/:id/vouchers'"));
    ok(/runVoucherBatchWorker\(batchId\)/.test(batchApi) &&
       !/vouchersToPush/.test(batchApi) &&
       /DELETE FROM voucher_batches WHERE id = \?/.test(batchApi),
      '5 batch API memakai worker bersama + orphan dibuang saat insert gagal');
    const admin = read('routes/adminPortal.js');
    ok(/resumeCreatingVoucherBatches\(\);\n  \/\/ Filter router/.test(admin) &&
       /router\.get\('\/api\/vouchers\/batches\/:id'[\s\S]{0,160}resumeCreatingVoucherBatches\(\)/.test(admin),
      '5 daftar/detail batch web memicu resume');
  }

  // 6. Tema terang absensi web kontras
  {
    for (const [fg, bg, label] of [
      ['#475569', '#fffdf7', 'nav item terang'],
      ['#1d4ed8', '#dbeafe', 'nav aktif terang'],
      ['#92400e', '#fffdf7', 'text-warning terang'],
      ['#166534', '#fffdf7', 'text-success terang'],
      ['#b91c1c', '#fffdf7', 'text-danger terang'],
      ['#6d28d9', '#fffdf7', 'statistik ungu terang'],
      ['#bbf7d0', '#764ba2', 'badge hijau kartu gradien'],
      ['#fee2e2', '#764ba2', 'badge merah kartu gradien'],
    ]) {
      ok(contrast(fg, bg) >= 4.5,
        '6 kontras ' + label + ' ' + contrast(fg, bg).toFixed(2) + ':1');
    }
    const header = read('views/tech/partials/header.ejs');
    const collector = read('views/collector/attendance.ejs');
    ok(/Putaran 6: kontras tema terang absensi/.test(header) &&
       /Putaran 6: kontras tema terang absensi/.test(collector) &&
       /--bg: var\(--att-bg\)/.test(collector) &&
       !/--bg: #0f172a;/.test(collector),
      '6 header teknisi + kolektor override terang, variabel kolektor ikut tema');
    const cashier = read('views/admin/cashier_attendance.ejs');
    ok(/data-theme'\) === 'light' \? '#b91c1c'/.test(cashier),
      '6 error lokasi kasir web theme-aware');
  }

  // 7. Modal bayar massal periode/nominal jujur
  {
    const billing = read('views/admin/billing.ejs');
    ok(/data-amount="<%=\s*\(inv\.amount===null/.test(billing) &&
       !/data-amount="<%= Number\(inv\.amount \|\| 0\) %>"/.test(billing),
      '7 data-amount kosong bila nominal belum terbaca, bukan Rp0');
    ok(/function periodLabelJs/.test(billing) &&
       /periode belum terbaca/.test(billing) &&
       /function updatePaySummary/.test(billing) &&
       /total nominal terbaca Rp/.test(billing) &&
       /nominal belum terbaca \(tidak masuk total/.test(billing) &&
       /tagihan sudah lunas dilewati/.test(billing) &&
       /submit\.disabled = checked\.length === 0 \|\| unknown > 0/.test(billing),
      '7 ringkasan modal dinamis + submit terkunci kosong/nominal belum terbaca');
  }

  // 9. Deep-link absensi daftar kosong/error pesan tujuan
  {
    for (const [file, role] of [
      ['ui/admin/AdminCashiersFragment.kt', 'Kasir'],
      ['ui/admin/AdminCollectorsFragment.kt', 'Kolektor'],
      ['ui/admin/AdminTechniciansFragment.kt', 'Teknisi'],
    ]) {
      const s = kt(file);
      ok(s.includes(role + ' dari notifikasi absensi tidak ditemukan karena daftar') &&
         s.includes(role + ' dari notifikasi absensi belum bisa ditampilkan karena daftar'),
        '9 deep-link ' + role.toLowerCase() + ' kosong/error tetap pesan tujuan');
    }
  }

  console.log('\nLULUS ' + n + ' pemeriksaan fixture putaran 6');
})().catch((e) => { console.error(e); process.exit(1); });
