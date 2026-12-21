'use strict';
/* Regresi fokus: (1) piutang laporan/dashboard/tagihan konsisten,
   (2) sinkron paket voucher 7-Hari aman, (3) batch/profile/suspended.
   Tanpa menyentuh pembayaran/tagihan/QRIS/OTP. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const { DatabaseSync } = require('node:sqlite');

// ── (2) Sinkron paket: legacy, konflik, kosong, hilang, tak sentuh lain ──
const { syncVoucherPackagesFromProfiles } = require('../utils/voucherPackageSync');
function freshDb() {
  const raw = new DatabaseSync(':memory:');
  raw.function('NOW_LOCAL', () => '2026-12-21 02:00:00');
  raw.exec(`
    CREATE TABLE voucher_packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, router_id INTEGER,
      profile_name TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0,
      validity TEXT DEFAULT '', prefix TEXT DEFAULT '',
      code_length INTEGER NOT NULL DEFAULT 6, charset TEXT DEFAULT 'mixed',
      is_active INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT,
      UNIQUE(router_id, profile_name));
    CREATE TABLE vouchers (id INTEGER PRIMARY KEY, code TEXT, profile_name TEXT, status TEXT, used_at TEXT);
    CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, profile_name TEXT, validity TEXT, price INTEGER);
    CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, profile_name TEXT, validity TEXT, price INTEGER, status TEXT);
    INSERT INTO vouchers VALUES (1,'111','7-Hari','used','2026-12-20 10:00:00');
    INSERT INTO voucher_batches VALUES (1,'7-Hari','4w',20000);
    INSERT INTO public_voucher_orders VALUES (1,'7-Hari','4w',20000,'paid');
  `);
  return raw;
}
const untouched = (raw, name) => {
  eq(raw.prepare('SELECT validity FROM voucher_batches WHERE id=1').get().validity, '4w', name + ': batch lama tidak diubah');
  eq(raw.prepare('SELECT validity FROM public_voucher_orders WHERE id=1').get().validity, '4w', name + ': transaksi tidak diubah');
  eq(raw.prepare('SELECT status FROM vouchers WHERE id=1').get().status, 'used', name + ': voucher terjual tidak diubah');
};

// Legacy NULL 7-Hari aktif 4w -> tidak diadopsi/diubah; profile router
// ini tampil Nonaktif dan konflik ditandai untuk keputusan Imam.
{
  const raw = freshDb();
  raw.exec(`INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active)
            VALUES (NULL,'7-Hari',20000,'4w','GN-',8,'numbers',1)`);
  const db = { prepare: (sql) => raw.prepare(sql) };
  const r = syncVoucherPackagesFromProfiles(db, 2, [
    { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' },
    { name: '30-Hari', onLogin: ':put (",rem,40000,4w,50000,,Disable,");' },
    { name: 'default', onLogin: '' }
  ]);
  eq(r.legacyAdopted, 0, 'legacy 7-Hari tidak diadopsi diam-diam');
  eq(r.inserted, 2, '7-Hari router ini + 30-Hari ditambah Nonaktif');
  eq(r.conflicts, 1, 'legacy 7-Hari konflik durasi ditandai');
  const rows = raw.prepare('SELECT * FROM voucher_packages ORDER BY profile_name, router_id').all();
  eq(rows.length, 3, 'legacy dipertahankan terpisah');
  const seven = rows.find(x => x.profile_name === '7-Hari' && x.router_id === null);
  eq(seven.router_id, null, 'legacy tetap tanpa router');
  eq(seven.validity, '4w', 'legacy 7-Hari tidak diubah otomatis');
  eq(seven.is_active, 1, 'status aktif admin dipertahankan');
  eq(seven.prefix, 'GN-', 'prefix dipertahankan');
  eq(rows.find(x => x.profile_name === '7-Hari' && x.router_id === 2).is_active, 0,
    '7-Hari router ini Nonaktif sampai keputusan Imam');
  eq(rows.find(x => x.profile_name === '30-Hari').is_active, 0, '30-Hari baru Nonaktif');
  untouched(raw, 'legacy');
  raw.close();
}
// Profile hilang dari MikroTik: ditandai stale, tidak dihapus/diubah status.
{
  const raw = freshDb();
  raw.exec(`INSERT INTO voucher_packages (router_id, profile_name, price, validity, is_active)
            VALUES (2,'30-Hari',50000,'4w',1),(2,'7-Hari',20000,'7d',1)`);
  const db = { prepare: (sql) => raw.prepare(sql) };
  const r = syncVoucherPackagesFromProfiles(db, 2, [
    { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' },
    { name: 'default', onLogin: '' }
  ]);
  eq(r.stale, 1, '30-Hari hilang terhitung stale');
  eq(r.staleNames.join(','), '30-Hari', 'staleNames menyebut 30-Hari');
  const thirty = raw.prepare("SELECT * FROM voucher_packages WHERE profile_name='30-Hari'").get();
  ok(thirty, 'paket hilang tidak dihapus');
  eq(thirty.is_active, 1, 'status paket hilang tidak diubah otomatis');
  untouched(raw, 'stale');
  raw.close();
}
// Daftar kosong / metadata rusak / konflik: tidak ada perubahan.
{
  const raw = freshDb();
  raw.exec(`INSERT INTO voucher_packages (router_id, profile_name, price, validity, is_active)
            VALUES (2,'7-Hari',20000,'4w',1)`);
  const db = { prepare: (sql) => raw.prepare(sql) };
  let r = syncVoucherPackagesFromProfiles(db, 2, []);
  eq(r.empty, true, 'profile kosong = tidak ada bukti');
  eq(r.stale, 0, 'profile kosong tidak menandai hilang');
  r = syncVoucherPackagesFromProfiles(db, 2, [
    { name: '7-Hari', onLogin: ':put (",rem,15000,selamanya,20000,,Disable,");' }
  ]);
  eq(r.updated, 0, 'validity tak terbaca tidak mengoreksi');
  eq(r.stale, 0, 'profile ada tanpa metadata sah bukan hilang');
  r = syncVoucherPackagesFromProfiles(db, 2, [
    { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' },
    { name: '7-Hari', onLogin: ':put (",rem,15000,4w,50000,,Disable,");' }
  ]);
  eq(r.profileConflicts, 1, 'profile ganda bertentangan = konflik profile');
  eq(raw.prepare("SELECT validity FROM voucher_packages WHERE profile_name='7-Hari'").get().validity,
    '4w', 'konflik tidak mengubah data paket');
  untouched(raw, 'aman');
  raw.close();
}
// Legacy ambigu (sudah ada baris router lain): legacy dibiarkan, baris baru Nonaktif.
{
  const raw = freshDb();
  raw.exec(`INSERT INTO voucher_packages (router_id, profile_name, price, validity, is_active)
            VALUES (NULL,'7-Hari',20000,'4w',1),(9,'7-Hari',20000,'7d',1)`);
  const db = { prepare: (sql) => raw.prepare(sql) };
  const r = syncVoucherPackagesFromProfiles(db, 2, [
    { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' }
  ]);
  eq(r.legacyAdopted, 0, 'legacy ambigu tidak diadopsi');
  eq(raw.prepare('SELECT validity FROM voucher_packages WHERE router_id IS NULL').get().validity,
    '4w', 'legacy ambigu dibiarkan apa adanya');
  eq(raw.prepare('SELECT is_active FROM voucher_packages WHERE router_id=2').get().is_active,
    0, 'baris router ini Nonaktif');
  raw.close();
}

// ── (3) Batch sync: profile beda/suspended/disabled/duplikat/used-hilang ──
const { classifyBatchSync } = require('../utils/voucherBatchSync');
{
  const vouchers = [
    { id: 1, code: 'A1', status: 'created', used_at: null },   // profile suspended
    { id: 2, code: 'A2', status: 'created', used_at: null },   // disabled belum pakai
    { id: 3, code: 'A3', status: 'created', used_at: null },   // disabled sudah pakai
    { id: 4, code: 'A4', status: 'used', used_at: '2026-12-20' }, // hilang dari MikroTik
    { id: 5, code: 'A5', status: 'created', used_at: null },   // hilang belum pakai
    { id: 6, code: 'A6', status: 'created', used_at: null },   // ganda
    { id: 7, code: 'A7', status: 'created', used_at: null }    // normal belum pakai
  ];
  const users = [
    { name: 'A1', profile: 'suspended', comment: 'vc-admin', uptime: '1h', disabled: false },
    { name: 'A2', profile: '7-Hari', comment: 'vc-admin', uptime: '0s', disabled: true },
    { name: 'A3', profile: '7-Hari', comment: 'vc-admin', uptime: '2h', disabled: true },
    { name: 'A6', profile: '7-Hari', comment: 'vc-admin', uptime: '0s', disabled: false },
    { name: 'A6', profile: '7-Hari', comment: 'vc-admin', uptime: '0s', disabled: false },
    { name: 'A7', profile: '7-Hari', comment: 'vc-admin', uptime: '0s', disabled: false }
  ];
  const { actions, counts } = classifyBatchSync(vouchers, users, '7-Hari');
  const act = Object.fromEntries(actions.map(a => [a.id, a.action]));
  eq(act[1], 'keep', 'profile suspended tidak menandai used/missing');
  eq(act[2], 'keep', 'disabled belum pakai dibiarkan');
  eq(act[3], 'used', 'disabled sudah pakai tercatat used');
  eq(act[4], 'keep', 'used hilang dari MikroTik tetap used');
  eq(act[5], 'missing', 'belum pakai hilang = missing');
  eq(act[6], 'keep', 'kode ganda dilewati');
  eq(act[7], 'seen', 'normal terlihat');
  eq(counts.profileMismatch, 1, 'hitung profileMismatch');
  eq(counts.usedNew, 1, 'hitung usedNew');
  eq(counts.missing, 1, 'hitung missing');
}

// ── (1) Piutang: definisi & tampilan ────────────────────────────────────
const billingSvc = read('services/billingService.js');
ok('ringkasan tagihan ada status lain', billingSvc.includes('other_count') && billingSvc.includes('collectionCountPercent'));
ok('piutang tertinggi urut nominal', billingSvc.includes('ORDER BY total_unpaid DESC, unpaid_count DESC'));
const dash = read('views/admin/dashboard.ejs');
ok('dashboard klik belum bayar ke periode ini', dash.includes("status=unpaid&month=") && dash.includes('_unpaidHref'));
ok('dashboard persen nominal vs jumlah', dash.includes('nominal terkumpul') && dash.includes('% jumlah'));
ok('dashboard suspend terpisah ditangguhkan', dash.includes('Suspend/Isolir') && dash.includes('custStats.suspended'));
const reports = read('views/admin/reports.ejs');
ok('laporan persen 1 desimal', reports.includes('* 1000) / 10') && reports.includes('pctCountTxt'));
ok('laporan belum bayar per bulan', reports.includes('unpaid_amount') && reports.includes('belum bayar Rp'));
ok('laporan top piutang jumlah tagihan', reports.includes('tagihan belum bayar'));
ok('laporan suspend terpisah', reports.includes('Suspend/Isolir') && reports.includes('customerStats.suspended'));
const print = read('views/admin/reports_print.ejs');
ok('cetak piutang tertagih + periode depan', print.includes('Piutang Belum Bayar (Periode Berjalan') && print.includes('pendingFutureCount'));
const billingView = read('views/admin/billing.ejs');
ok('tagihan piutang bercakupan filter + periode depan', billingView.includes('piutang <%= _scope %>') && billingView.includes('termasuk periode depan'));
ok('tagihan persen dari ringkasan server', billingView.includes('summary.collectionPercent') && billingView.includes('summary.collectionCountPercent'));
const portal = read('routes/adminPortal.js');
ok('paket legacy terpisah dari filter router', portal.includes('legacyCount') && !portal.includes('WHERE vp.router_id = ? OR vp.router_id IS NULL'));
ok('paket profile hilang ditandai', portal.includes('profile_missing') && portal.includes('staleByRouter'));
ok('batch legacy sync router voucher', portal.includes("roleRouterIdOrDefault(req.query.routerId, 'voucher')") && portal.includes('classifyBatchSync(list, users, batch.profile_name)'));
ok('batch total terfilter', portal.includes('batchesFiltered') && portal.includes('usedFiltered'));
ok('batch detail legacy berlabel', portal.includes("router_name: batch.router_name || 'Router tidak tercatat'"));
const pkgView = read('views/admin/vouchers_packages.ejs');
ok('paket status sinkron jujur', pkgView.includes('staleNames') && pkgView.includes('profil tidak ada di MikroTik') && pkgView.includes('voucher aktif tidak diubah'));
const vchView = read('views/admin/vouchers.ejs');
ok('manajemen statistik total terfilter + pagination', vchView.includes('batchesFiltered') && vchView.includes('batchPageInfo'));
ok('manajemen profile semua-router dijelaskan', vchView.includes('batch baru dibuat di router Voucher tersebut'));
ok('manajemen hasil sync suspended', vchView.includes('profil beda/ditangguhkan dibiarkan'));

// Contoh persen sama di semua menu: 2/4 tagihan, nominal 54,4%.
eq(Math.round(544000 / 1000000 * 1000) / 10, 54.4, 'contoh persen nominal 54,4');
eq(Math.round(2 / 4 * 1000) / 10, 50, 'contoh persen jumlah 50');

// ── Render view yang diubah ─────────────────────────────────────────────
let ejs;
try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const t = (k, fb) => fb || k;
  const base = { lang: 'id', t, title: 'Tes', activePage: 'dashboard', settings: {}, company: 'Gobes Net', session: {}, msg: null,
    sidebarSections: [], sidebarBottomNavItems: [], multiRouterMode: false, assetVersion: 'x',
    getNowLocal: () => '2026-12-21', formatDateLocal: () => '', formatTimeLocal: () => '' };
  const dashHtml = ejs.render(dash, { ...base,
    custStats: { active: 10, total: 15, ditangguhkan: 2, suspended: 3 },
    billing: { periodMonth: 12, periodYear: 2026, periodPaid: 544000, periodTotal: 1000000,
      periodUnpaid: 456000, periodPaidCount: 2, periodUnpaidCount: 2, periodCount: 4,
      periodOther: 0, periodOtherCount: 0, collectionPercent: 54.4, collectionCountPercent: 50,
      allPendingAmount: 900000, allUnpaidCount: 5 } },
    { filename: path.join(root, 'views/admin/dashboard.ejs') });
  ok('render dashboard 54,4% nominal', dashHtml.includes('54,4%') && dashHtml.includes('nominal terkumpul'));
  ok('render dashboard 50% jumlah', dashHtml.includes('(50% jumlah)'));
  ok('render dashboard tautan periode', dashHtml.includes('/admin/billing?status=unpaid&month=12&year=2026'));
  ok('render dashboard suspend 3', dashHtml.includes('Suspend/Isolir 3'));
  const billHtml = ejs.render(billingView, { ...base, invoices: [], search: '',
    filterMonth: 12, filterYear: 2026, filterStatus: 'unpaid',
    summary: { total: { count: 4, total: 1000000 }, paid: { count: 2, total: 544000 },
      unpaid: { count: 2, total: 456000 }, other: { count: 0, total: 0 },
      collectionPercent: 54.4, collectionCountPercent: 50 } },
    { filename: path.join(root, 'views/admin/billing.ejs') });
  ok('render tagihan 54,4% sama dashboard', billHtml.includes('54,4%') && billHtml.includes('50% jumlah'));
  ok('render tagihan cakupan piutang', billHtml.includes('piutang periode terpilih 2026'));
  const repHtml = ejs.render(reports, { ...base, filterYear: 2026, filterMonth: 12,
    totalRevenue: 544000, thisMonth: 544000, pendingAmount: 900000, pendingCount: 5,
    pendingPeriodAmount: 456000, pendingPeriodCount: 2, activeCustomers: 10,
    customerStats: { total: 15, ditangguhkan: 2, suspended: 3 },
    cashInYear: 0, cashInThisMonth: 0, expensesYear: 0, expensesMonth: 0,
    netProfitYear: 0, netProfitMonth: 0, expensesByCategory: [],
    recentPayments: [], chartData: [], topUnpaid: [{ name: 'A', phone: '08', unpaid_count: 3, total_unpaid: 900000 }],
    monthlyData: [{ month: 12, total_invoices: 4, paid_count: 2, unpaid_count: 2,
      revenue: 544000, unpaid_amount: 456000, other_count: 0, other_amount: 0,
      total_amount: 1000000, income: 0, expense: 0, net_profit: 0 }] },
    { filename: path.join(root, 'views/admin/reports.ejs') });
  ok('render laporan 54,4% nominal', repHtml.includes('54,4% nominal'));
  ok('render laporan 50% jumlah', repHtml.includes('= 50% jumlah'));
  ok('render laporan piutang semua vs periode', repHtml.includes('900.000') && repHtml.includes('456.000'));
  const printHtml = ejs.render(print, { ...base, settings: {}, filterYear: 2026,
    cashInYear: 0, expensesYear: 0, netProfitYear: 0, pendingAmount: 900000, pendingCount: 5,
    activeCustomers: 10, monthlyData: [], expensesByCategory: [],
    formatDateLocal: () => '', getNowLocal: () => '2026-12-21' },
    { filename: path.join(root, 'views/admin/reports_print.ejs') });
  ok('render cetak piutang sama layar', printHtml.includes('900.000') && printHtml.includes('5 tagihan tertagih'));
} else console.log('skip - ejs tidak tersedia');

console.log('\n' + n + ' tes lulus');
