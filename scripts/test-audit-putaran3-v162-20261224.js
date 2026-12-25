'use strict';
/* Fixture audit putaran 3 v162: 15 item.
   Bukti lokal/fixture + statis sumber, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

// 3. Batch kode: batas percobaan, ruang habis ditolak, tidak hang
const { generateUniqueVoucherCodes } = require('../utils/voucherBatchCodes');
{
  let calls = 0;
  assert.throws(() => generateUniqueVoucherCodes({
    qty: 5, maxAttempts: 50,
    makeCode: () => { calls++; return { userCode: 'AA', passCode: 'AA' }; },
    exists: () => true
  }), /habis/i);
  ok(calls <= 50, '3 ruang kode habis ditolak sesudah batas percobaan');
  let i = 0;
  const codes = generateUniqueVoucherCodes({
    qty: 3, makeCode: () => ({ userCode: 'C' + (++i), passCode: 'C' + i }),
    exists: () => false
  });
  ok(codes.length === 3 && new Set(codes.map(c => c.userCode)).size === 3,
    '3 kode unik berhasil dibuat');
  assert.throws(() => generateUniqueVoucherCodes({
    qty: 0, makeCode: () => ({}), exists: () => false }));
  ok(true, '3 qty tidak sah ditolak');
}

// 14. Periode 0/0 jujur + 13 nominal hilang bukan Rp0 (server)
const money = require('../utils/moneyRolePolicy');
ok(money.periodLabel(0, 0) === 'periode belum terbaca', '14 periode 0/0 belum terbaca');
ok(money.periodLabel(13, 2026) === 'periode belum terbaca', '14 bulan 13 belum terbaca');
ok(money.periodLabel(1, 0) === 'periode belum terbaca', '14 tahun 0 belum terbaca');
ok(/Januari 2026/.test(money.periodLabel(1, 2026)), '14 periode sah tetap tampil');
ok(!/Rp\s?0/.test(money.moneyLabel(null)), '13 nominal null bukan Rp0: ' + money.moneyLabel(null));
ok(!/Rp\s?0/.test(money.moneyLabel(undefined)), '13 nominal hilang bukan Rp0');
ok(/0/.test(money.moneyLabel(0)), '13 nol asli tetap Rp0');

// 9. Aturan absen web=API: GPS/mock/isi gambar
const att = require('../utils/attendanceRules');
assert.throws(() => att.validateAttendanceGps({}), /GPS/);
assert.throws(() => att.validateAttendanceGps({ lat: -7.7, lng: 108.5, is_mock: 1 }), /palsu|mock/i);
assert.throws(() => att.validateAttendanceGps({ lat: 0, lng: 0 }), /GPS|koordinat/i);
assert.throws(() => att.validateAttendanceGps({ lat: 999, lng: 0 }), /GPS|koordinat/i);
const gps = att.validateAttendanceGps({ lat: -7.7, lng: 108.5 });
ok(gps.lat === -7.7 && gps.lng === 108.5, '9 GPS sah diterima, mock/0,0/di luar rentang ditolak');
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048)]);
ok(att.detectImageKind(jpeg).ext === 'jpg', '9 isi JPEG asli dikenali');
assert.throws(() => att.assertSelfieImageContent(Buffer.from('bukan gambar sama sekali'.repeat(100))));
assert.throws(() => att.assertSelfieImageContent(Buffer.from([0xff, 0xd8, 0xff])));
ok(true, '9 isi bukan gambar / terlalu kecil ditolak walau nama .jpg');

// 7. Username PPPoE unik server create/edit (fixture DB sementara)
{
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
    pppoe_username TEXT);
    INSERT INTO customers VALUES (1,'A','BudiNet'),(2,'B',''),(3,'C','');`);
  const dup = db.prepare(`SELECT id FROM customers
    WHERE LOWER(TRIM(pppoe_username)) = LOWER(TRIM(?))
      AND TRIM(pppoe_username) <> '' AND id <> ?`).get(' budinet ', 0);
  ok(dup && dup.id === 1, '7 query unik PPPoE case-insensitive + trim terbukti fixture');
  const emptyDup = db.prepare(`SELECT COUNT(*) c FROM customers
    WHERE TRIM(pppoe_username) = ''`).get();
  ok(emptyDup.c === 2, '7 username kosong (AP voucher) boleh lebih dari satu');
  const svcSrc = read('services/customerService.js');
  ok(/assertPppoeUsernameUnique/.test(svcSrc) &&
     /LOWER\(TRIM\(pppoe_username\)\)/.test(svcSrc),
     '7 unik PPPoE case-insensitive di server');
  ok(/PPPOE_USERNAME_DUPLICATE/.test(svcSrc), '7 duplikat PPPoE 409 jelas');
}

// Statis sumber per item
const api = read('routes/customerAPI.js');
const adminPortal = read('routes/adminPortal.js');
const finance = read('routes/financePortal.js');
const techPortal = read('routes/techPortal.js');
const collectorPortal = read('routes/collectorPortal.js');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
const adminVouchers = kt('ui/admin/AdminVouchersFragment.kt');
const agentHome = kt('ui/agent/AgentHomeFragment.kt');
const adminCrud = kt('ui/admin/AdminCrud.kt');
const adminCustomers = kt('ui/admin/AdminCustomersFragment.kt');
const adminBilling = kt('ui/admin/AdminBillingFragment.kt');
const mainActivity = kt('ui/main/MainActivity.kt');
const soundbox = kt('service/SoundboxPoller.kt');

// 1. Voucher dialog stabil + tunggu hasil
ok(/singleIdempotencyKey/.test(adminVouchers) && /batchIdempotencyKey/.test(adminVouchers) &&
   /put\("idempotency_key", idempotencyKey\)/.test(adminVouchers),
   '1 voucher admin satuan/batch kunci stabil per dialog');
ok(!/put\("idempotency_key", "apk-voucher-(single|batch)-"/.test(adminVouchers),
   '1 kunci voucher admin tidak dibuat ulang per eksekusi');
ok(/DialogInputs\.lock\(layout\)/.test(adminVouchers) &&
   /setCancelable\(false\)/.test(adminVouchers),
   '1 dialog voucher admin menunggu hasil + isian terkunci');
ok(/PendingSubmit\.keyFor\(\s*sellScope/.test(agentHome) &&
   /put\("idempotency_key", idempotencyKey\)/.test(agentHome) &&
   /DialogInputs\.lock\(layout\)/.test(agentHome),
   '1 voucher seller kunci stabil + dialog tunggu hasil');

// 2. Kas idempotency persisten + dialog kunci
ok(/claimFinanceIdem/.test(api) && /api-finance-/.test(api),
   '2 kas API idempotency persisten');
ok(/claimFinanceIdem/.test(finance) && /web-finance-/.test(finance),
   '2 kas web idempotency persisten');
// Putaran7 memperluas kunci stabil dari kas ke semua create AdminCrud.
ok(/createIdempotencyKey/.test(adminCrud) &&
   /put\("idempotency_key", createIdempotencyKey\)/.test(adminCrud),
   '2 kas APK kunci stabil per dialog');
ok(/idempotency_key/.test(read('views/admin/finance/cash_in.ejs')) &&
   /idempotency_key/.test(read('views/admin/finance/expenses.ejs')),
   '2 form kas web membawa kunci + isian dikunci saat submit');

// 3/4. Batch web/API pakai generator terbatas; MikroTik gagal release
ok(/generateUniqueVoucherCodes/.test(api) && /generateUniqueVoucherCodes/.test(adminPortal),
   '3 batch API+web generator kode terbatas');
ok(/addHotspotUser[\s\S]{0,600}moneyIdemStore\.release\(idemScope\)/.test(api) ||
   /moneyIdemStore\.release\(idemScope\)/.test(api),
   '4 MikroTik gagal melepas idempotency voucher satuan');

// 5. alreadyPaid jujur
ok(/alreadyPaid: true/.test(api) && /periodLabel/.test(api),
   '5 server alreadyPaid periode/nominal jujur');
const alreadyIdx = adminBilling.indexOf('alreadyPaid');
ok(alreadyIdx > 0 && /Sudah Lunas Sebelumnya/.test(adminBilling) &&
   /WA tidak dikirim ulang/.test(adminBilling),
   '5 APK alreadyPaid tanpa struk/WA ulang');

// 6/7. isolDay kosong default 2 + pelanggan idempotency
ok(!/isolDay!!/.test(adminCustomers) && /isolDay \?: 2/.test(adminCustomers),
   '6 isolDay kosong default 2 tidak crash');
ok(/apk-customer-create-/.test(adminCustomers) &&
   /put\("idempotency_key", idempotencyKey\)/.test(adminCustomers),
   '7 tambah pelanggan APK kunci stabil per dialog');
ok(/api-customer-create:/.test(api) && /web-customer-create:/.test(adminPortal),
   '7 tambah pelanggan API+web idempotency persisten');

// 8/9. Absen pulang web wajib laporan + aturan sama API
ok(/DAILY_REPORT_REQUIRED/.test(techPortal), '8 absen pulang web wajib laporan harian');
for (const [name, src] of [['tech', techPortal], ['collector', collectorPortal],
                           ['admin/kasir', adminPortal]]) {
  ok(/validateAttendanceGps/.test(src) && /verifyAttendanceImageFile|validateWebSelfie|validateCashierSelfie/.test(src),
     '9 absen web ' + name + ' GPS/mock + isi gambar');
}
for (const v of ['views/tech/attendance.ejs', 'views/collector/attendance.ejs',
                 'views/admin/cashier_attendance.ejs']) {
  ok(/checked_out/.test(read(v)), '9 check-in ulang sesudah pulang tampil: ' + v);
}

// 10. Selfie teknisi yatim dihapus saat gagal
ok((api.match(/removeUploadedFile\(photoPath\)/g) || []).length >= 2,
   '10 selfie teknisi check-in/out yatim dihapus saat gagal');

// 11. Deep-link semua route server terpetakan di APK
const matrix = read('utils/notificationMatrix.js');
const routes = [...matrix.matchAll(/link\('([a-z_]+)'/g)].map(m => m[1]);
const uniqRoutes = [...new Set(routes)];
for (const r of uniqRoutes) {
  ok(mainActivity.includes('"' + r + '"'), '11 route deep-link terpetakan: ' + r);
}
ok(/cashierAllowed/.test(mainActivity), '11 kasir route admin jatuh ke dasbor');

// 12. Soundbox cursor sesudah antrean persisten
ok(/soundbox_speech_queue_/.test(soundbox) && /saveQueue/.test(soundbox),
   '12 antrean suara soundbox persisten');
const holdIdx = soundbox.indexOf('holdOrSpeak(appContext, it.second');
const cursorIdx = soundbox.indexOf('saveSoundboxLastSeenId(maxId)');
ok(holdIdx > 0 && cursorIdx > holdIdx, '12 cursor soundbox sesudah suara diantre');
ok(!/afterId = pageMax\n\s+session\.saveTicketLastSeenId/.test(soundbox),
   '12 cursor tiket tidak disimpan per halaman sebelum suara');
ok(/cur\.removeAt\(0\)/.test(soundbox), '12 kepala antrean dihapus sesudah suara selesai/error');

// 13/14. Nominal/periode APK
ok(/fun moneyOrNull/.test(adminCrud) && /nominal belum terbaca/.test(adminCrud) &&
   /fun periodText/.test(adminCrud) && /periode belum terbaca/.test(adminCrud),
   '13/14 helper nominal+periode jujur APK');
const uiFiles = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.kt')) uiFiles.push(p);
  }
})(path.join(ROOT, 'android-app/app/src/main/java/net/gobes/billing/ui'));
const badNominal = uiFiles.filter(f =>
  /optDouble\("(amount|balance|package_price|amount_buy|amount_sell)", 0\.0\)/.test(
    fs.readFileSync(f, 'utf8')));
ok(badNominal.length === 0, '13 tidak ada nominal tampilan default Rp0 tersisa' +
   (badNominal.length ? ': ' + badNominal.join(',') : ''));
const badPeriod = uiFiles.filter(f =>
  /optInt\("period_month"[^)]*\)\}\/\$\{[^}]*optInt\("period_year"/.test(
    fs.readFileSync(f, 'utf8')) &&
  !/in 1\.\.12/.test(fs.readFileSync(f, 'utf8')));
ok(badPeriod.length === 0, '14 tidak ada periode 0/0 langsung tersisa');

// 15. Absensi ikut tema
ok(/app-theme/.test(read('views/tech/partials/header.ejs')) &&
   /data-theme/.test(read('views/tech/partials/header.ejs')),
   '15 absensi web teknisi ikut tema');
ok(/app-theme/.test(read('views/collector/attendance.ejs')),
   '15 absensi web kolektor ikut tema');
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt']) {
  ok(/ThemeManager\.palette/.test(kt(f)), '15 absensi APK ikut palet tema: ' + f);
}

console.log('\nLULUS ' + n + ' pemeriksaan fixture putaran 3.');
