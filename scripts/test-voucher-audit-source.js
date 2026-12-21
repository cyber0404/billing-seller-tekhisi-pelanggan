'use strict';
/* Audit voucher: stok hotspot MikroTik, omzet seller/publik +
   aktivasi Mikhmon tanpa dobel, konflik paket, form profile,
   filter legacy, cari/pagination, status Indonesia, loading jujur. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const { DatabaseSync } = require('node:sqlite');
const {
  parseMikhmonReportScript, summarizeHotspotStock, mergeVoucherOmzet,
  voucherStatusLabel
} = require('../utils/voucherSourceSummary');

// Laporan Mikhmon /system/script.
const report = parseMikhmonReportScript({
  name: 'dec/21/2026-|-16:05:00-|-ABC123-|-5000-|-192.168.200.10-|-AA:BB:CC:DD:EE:FF-|-1d-|-1-Hari-|-vc-admin-21.12.26',
  owner: 'dec2026', comment: 'mikhmon', source: 'dec/21/2026'
});
eq(report.date, '2026-12-21', 'tanggal laporan Mikhmon RouterOS 6 terbaca');
eq(report.user, 'ABC123', 'user laporan Mikhmon terbaca');
eq(report.amount, 5000, 'harga laporan Mikhmon terbaca');
eq(report.profile, '1-Hari', 'profile laporan Mikhmon terbaca');
eq(parseMikhmonReportScript({ name: 'x', comment: 'lain' }), null,
  'script bukan laporan Mikhmon diabaikan');
eq(parseMikhmonReportScript({
  name: '2026-12-21-|-16:05:00-|-XYZ-|-20000-|-10.0.0.2-|-AA-|-7d-|-7-Hari-|-vc',
  comment: 'mikhmon'
}).date, '2026-12-21', 'tanggal laporan format baru terbaca');

// Stok MikroTik: tersedia hanya belum terpakai dan tidak disabled.
const stock = summarizeHotspotStock([
  { name: 'A', profile: '1-Hari', comment: 'vc-admin', uptime: '0s', disabled: false },
  { name: 'B', profile: '1-Hari', comment: 'dec/22/2026 10:00:00', uptime: '1h', disabled: false },
  { name: 'C', profile: '7-Hari', comment: 'vc-admin', uptime: '0s', disabled: true },
  { name: 'D', profile: '7-Hari', comment: '', uptime: '0s', disabled: false }
], [{ user: 'B' }], [
  { name: '1-Hari', onLogin: ':put (",rem,3000,1d,5000,,Disable,");' },
  { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' },
  { name: '30-Hari', onLogin: ':put (",rem,40000,4w,50000,,Disable,");' }
]);
eq(stock.total, 4, 'stok total user MikroTik');
eq(stock.availableStock, 2, 'stok tersedia belum terpakai');
eq(stock.used, 1, 'stok terpakai dari comment/uptime');
eq(stock.onlineUsers, 1, 'user online dari sesi aktif');
eq(stock.disabled, 1, 'user nonaktif dipisah');
eq(stock.byProfile.find(x => x.profile_name === '30-Hari').availableStock, 0,
  'profile 30-Hari tampil walau stok 0');
eq(summarizeHotspotStock(null, null, []).availableStock, null,
  'stok gagal dibaca = null, bukan 0 palsu');

// Omzet: seller + publik + aktivasi belum tercatat, kode tercatat
// tidak dobel, topup tidak dihitung.
const raw = new DatabaseSync(':memory:');
raw.exec(`
  CREATE TABLE agent_transactions (
    id INTEGER PRIMARY KEY, type TEXT, router_id INTEGER,
    voucher_code TEXT, amount_sell INTEGER, created_at TEXT);
  CREATE TABLE public_voucher_orders (
    id INTEGER PRIMARY KEY, router_id INTEGER, voucher_code TEXT,
    price INTEGER, status TEXT, paid_at TEXT, fulfilled_at TEXT, created_at TEXT);
  INSERT INTO agent_transactions VALUES
    (1,'voucher_sale',2,'SELLER1',5000,datetime('now','localtime')),
    (2,'topup',2,NULL,100000,datetime('now','localtime'));
  INSERT INTO public_voucher_orders VALUES
    (1,2,'PUBLIC1',20000,'fulfilled',datetime('now','localtime'),NULL,datetime('now','localtime'));
`);
const db = { prepare: (sql) => raw.prepare(sql) };
const todayParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
}).formatToParts(new Date()).reduce((o, x) => (o[x.type] = x.value, o), {});
const monthAbbr = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'][Number(todayParts.month) - 1];
const reportDate = `${monthAbbr}/${todayParts.day}/${todayParts.year}`;
const mkReport = (user, amount, profile) => ({
  name: `${reportDate}-|-10:00:00-|-${user}-|-${amount}-|-10.0.0.2-|-AA-|-1d-|-${profile}-|-vc-admin`,
  owner: `${monthAbbr}${todayParts.year}`, comment: 'mikhmon', source: reportDate
});
const omzet = mergeVoucherOmzet(db, [{
  routerId: 2, ok: true,
  rows: [mkReport('SELLER1', 5000, '1-Hari'), mkReport('BATCH1', 5000, '1-Hari'),
    mkReport('BATCH2', 20000, '7-Hari')]
}], { routerId: 2 });
eq(omzet.today.recorded.amount, 25000, 'omzet tercatat seller+publik, topup tidak dobel');
eq(omzet.today.activationUnrecorded.amount, 25000, 'aktivasi batch/offline belum tercatat terbaca');
eq(omzet.today.amount, 50000, 'total omzet hari ini gabungan tanpa dobel');
eq(omzet.today.count, 4, 'transaksi hari ini seller/publik/aktivasi');
eq(omzet.duplicatesRecorded, 1, 'kode seller yang aktivasi tidak dihitung dobel');
eq(omzet.partial, false, 'laporan terbaca = omzet lengkap');
const partial = mergeVoucherOmzet(db, [{ routerId: 2, ok: false, rows: null, error: 'offline' }], { routerId: 2 });
eq(partial.today.amount, 25000, 'laporan gagal hanya omzet tercatat');
eq(partial.partial, true, 'laporan gagal ditandai sebagian');
raw.close();

eq(voucherStatusLabel('ready'), 'Siap', 'status ready Indonesia');
eq(voucherStatusLabel('created'), 'Terbuat', 'status created Indonesia');
eq(voucherStatusLabel('missing'), 'Tidak ditemukan di MikroTik', 'status missing Indonesia');

// Sumber bersama web/APK/NOC/briefing + pembaca laporan MikroTik.
const mt = read('services/mikrotikService.js');
ok(mt.includes('getMikhmonReportScripts') && mt.includes("?comment=mikhmon"),
  'MikroTik membaca laporan aktivasi Mikhmon');
const svc = read('services/voucherOmzetService.js');
ok(svc.includes('mergeVoucherOmzet') && svc.includes('summarizeHotspotStock'),
  'layanan sumber voucher gabungan stok+omzet');
ok(read('routes/adminPortal.js').includes('voucherOmzetService'),
  'web Admin memakai sumber voucher bersama');
ok(read('routes/customerAPI.js').includes('adminFinanceWithVoucherSource'),
  'APK memakai sumber voucher bersama');
ok(read('services/nocService.js').includes('voucherSource'),
  'NOC memakai sumber voucher bersama');
const briefing = read('services/morningBriefingService.js');
ok(briefing.includes('voucherOmzetService') && briefing.includes('Transaksi Voucher Hari Ini'),
  'briefing memakai sumber voucher bersama');
ok(!briefing.includes("FROM public_voucher_orders \n        WHERE status = 'paid'"),
  'briefing tidak lagi hanya publik paid');

// API/UI audit.
const portal = read('routes/adminPortal.js');
ok(portal.includes('package_config') && portal.includes('price_conflict'),
  'dropdown profile membawa konfigurasi paket + konflik');
ok(portal.includes('readyFiltered') && portal.includes('batchesLegacy') &&
   portal.includes('totalPages') && portal.includes('req.query.q'),
  'batch cari/pagination/legacy/stok siap');
ok(portal.includes("pkg && pkg.prefix") && portal.includes("pkg && pkg.charset"),
  'buat batch fallback prefix/charset paket');
const vch = read('views/admin/vouchers.ejs');
ok(vch.includes("document.getElementById('price').value = String(Number(meta.price"),
  'harga form selalu mengikuti profile, tidak stuck');
ok(vch.includes('source-stock') && vch.includes('source-omzet-today') &&
   vch.includes('Stok &amp; Omzet MikroTik Voucher'),
  'halaman voucher menampilkan stok+omzet MikroTik');
ok(vch.includes('id="stat-batches">—') && !vch.includes('id="stat-batches">0'),
  'loading statistik bukan 0 palsu');
ok(vch.includes('batchSearch') && vch.includes('batchPageInfo'),
  'batch cari + pagination tampil');
ok(vch.includes('statusLabel(status, b.status_label)') &&
   vch.includes('Sinkron Sekarang') && vch.includes('Menyinkronkan'),
  'status Indonesia + tombol sinkron jelas');
const pkg = read('views/admin/vouchers_packages.ejs');
ok(pkg.includes('pkgStock') && pkg.includes('pkgOmzetToday') &&
   pkg.includes('Stok MikroTik') && pkg.includes('conflict-note'),
  'paket menampilkan stok/omzet/konflik');
ok(pkg.includes('Menyinkronkan') && pkg.includes('Harga/durasi lama tidak diubah'),
  'sinkron paket jelas dan tidak mengubah lama');
const sidebar = read('views/admin/partials/sidebar.ejs');
ok(sidebar.includes('sidebarRouterPage') && portal.includes("sidebarRouterPage: '/admin/vouchers'"),
  'filter sidebar/header voucher sinkron');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/voucherOmzetService.js'") &&
   updater.includes("'utils/voucherSourceSummary.js'") &&
   updater.includes("'scripts/test-voucher-audit-source.js'"),
  'file sumber voucher + tes masuk permanen update');

console.log('\n' + n + ' tes lulus');
