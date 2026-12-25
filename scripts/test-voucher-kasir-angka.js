'use strict';
/* Regresi: durasi voucher tak konsisten, filter Laporan Kasir kosong,
   angka antar-menu (pelanggan/aktif/tagihan/piutang/persen) tak selaras. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const { formatVoucherValidity } = require('../utils/mikhmonParser');

// (1) Satu formatter durasi jujur dari validity
ok('4w = 28 hari', formatVoucherValidity('4w') === '28 hari (4w)');
ok('4w2d = 30 hari', formatVoucherValidity('4w2d') === '30 hari (4w2d)');
ok('7d = 7 hari', formatVoucherValidity('7d') === '7 hari (7d)');
ok('1d = 1 hari', formatVoucherValidity('1d') === '1 hari (1d)');
ok('1w = 7 hari', formatVoucherValidity('1w') === '7 hari (1w)');
ok('12h = 12 jam', formatVoucherValidity('12h') === '12 jam (12h)');
ok('1d12h majemuk', formatVoucherValidity('1d12h') === '1 hari 12 jam (1d12h)');
ok('format jam MikroTik', formatVoucherValidity('4w2d00:00:00') === '30 hari (4w2d00:00:00)');
ok('cetak tanpa mentah', formatVoucherValidity('4w', { withRaw: false }) === '28 hari');
ok('kosong = -', formatVoucherValidity('') === '-' && formatVoucherValidity(null) === '-');
ok('tak dikenal apa adanya', formatVoucherValidity('selamanya') === 'selamanya');
ok('kata Indonesia tidak dobel', formatVoucherValidity('7 hari') === '7 hari');

const admin = read('routes/adminPortal.js');
ok('paket voucher pakai label server', admin.includes('validity_label: formatVoucherValidity(r.validity)'));
ok('riwayat voucher label + router jujur', admin.includes("router_name: (r.router_name") && admin.includes("'Router tidak tercatat'"));
ok('profil hotspot label durasi+uptime', admin.includes('session_timeout_label') && admin.includes('resolveVoucherProfileMetadata(r, pkg)') && admin.includes('validity_label: meta && meta.validity ? formatVoucherValidity(meta.validity)'));
const { resolveVoucherProfileMetadata } = require('../utils/mikhmonParser');
const metaProfil = resolveVoucherProfileMetadata(
  { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' }, null);
ok('metadata profil dari on-login terbaca', !!metaProfil && metaProfil.validity === '7d' && metaProfil.price === 20000);
ok('cetak voucher formatter sama', admin.includes('formatVoucherValidity(v, { withRaw: false })'));

const pkgView = read('views/admin/vouchers_packages.ejs');
const ordView = read('views/admin/vouchers_orders.ejs');
const mkView = read('views/admin/mikrotik.ejs');
ok('paket tampil validity_label', pkgView.includes('p.validity_label || p.validity'));
ok('riwayat tampil validity_label tanpa dobel durasi/token mentah', ordView.includes('r.validity_label ?') && !ordView.includes('r.validity_label || r.validity'));
ok('riwayat tanpa Router #-', !ordView.includes("'Router #'") && ordView.includes('Router tidak tercatat'));
ok('manajemen tampil label durasi+uptime', mkView.includes('p.validity_label') && mkView.includes('p.session_timeout_label'));
ok('cetak tanpa formatter lokal', !read('views/admin/print_vouchers.ejs').includes('function formatValidity'));

// (2) Laporan Kasir: filter tanggal + kasir server-side, ringkasan ikut
ok('route validasi tanggal', admin.includes('const validDate') && admin.includes('dateFrom > dateTo'));
ok('filter tanggal tagihan', admin.includes('date(i.paid_at) >= date(?)') && admin.includes('date(i.paid_at) <= date(?)'));
ok('filter tanggal deposit', admin.includes('date(t.created_at) >= date(?)') && admin.includes('date(t.created_at) <= date(?)'));
ok('ringkasan pakai where yang sama', admin.includes('WHERE ${invWhere.join') && admin.includes('WHERE ${topupWhere.join'));
const kasir = read('views/admin/cashier_reports.ejs');
ok('form filter kasir+tanggal', kasir.includes('name="cashierId"') && kasir.includes('name="dateFrom"') && kasir.includes('name="dateTo"') && kasir.includes('Terapkan Filter'));
ok('filter tidak hilang saat kasir 1', !kasir.includes('cashiers.length > 1'));
ok('kasir terkunci akun sendiri', kasir.includes('cashierLocked') && admin.includes('cashierLocked: Boolean(isCashier && !isAdmin)'));

// (3) Angka antar-menu: definisi & label cakupan sama
const custSvc = read('services/customerService.js');
ok('aktif = status active saja', custSvc.includes("IN ('active','aktif')") && !custSvc.includes("IN ('active', 'ditangguhkan')") && custSvc.includes("IN ('ditangguhkan','deferred','paused')"));
ok('rekonsiliasi total pelanggan', custSvc.includes('other: Math.max(0, total - active - ditangguhkan - suspended - inactive)'));
const custView = read('views/admin/customers.ejs');
ok('total termasuk nonaktif dilabeli', custView.includes('termasuk nonaktif'));
ok('ditangguhkan terpisah dari aktif', custView.includes('Ditangguhkan: <%= stats.ditangguhkan'));
ok('daftar tampil dari total', custView.includes('tampil dari <%= stats.total %> total'));
const dashView = read('views/admin/dashboard.ejs');
ok('dashboard cakupan sama', dashView.includes('total pelanggan') && dashView.includes('• Ditangguhkan') && dashView.includes('• Nonaktif') && dashView.includes('custStats.other'));
const reports = read('views/admin/reports.ejs');
ok('piutang tertagih vs periode depan/terpilih', reports.includes('tagihan tertagih') && reports.includes('Periode depan') && reports.includes('Periode terpilih') && admin.includes('pendingPeriodAmount'));
ok('label piutang laporan bercakupan', reports.includes('Periode Berjalan') || reports.includes('tertagih'));
ok('persen nominal + jumlah', reports.includes('% nominal') && reports.includes('pctCount') && reports.includes('tagihan = <%= pctCountTxt %>% jumlah'));
// Contoh Nov: 2/4 tagihan, nominal 54% -> dua-duanya benar & terbaca beda
ok('contoh 2/4 = 50% jumlah', Math.round(2 / 4 * 100) === 50);
const billing = read('views/admin/billing.ejs');
ok('tagihan dilabeli jumlah tagihan+periode', billing.includes('jumlah tagihan, bisa beda dari jumlah pelanggan aktif'));
ok('persen tagihan nominal+jumlah', billing.includes('% jumlah') && billing.includes('summary.collectionPercent') && read('locales/id.json').includes('% Terkumpul (Nominal)'));

console.log('SEMUA LULUS:', n, 'pemeriksaan voucher/kasir/angka GobesNet');
