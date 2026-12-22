'use strict';
/* Laporan omzet voucher ala Mikhmon: report keseluruhan
   tanggal/jam/username/profil/comment/harga, omzet total +
   per seller, detail seller, filter hari/bulan/tahun/seller,
   anti dobel comment seller fisik/generate. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const { DatabaseSync } = require('node:sqlite');
const { buildVoucherSalesReport } = require('../utils/voucherSourceSummary');

const raw = new DatabaseSync(':memory:');
raw.exec(`
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT);
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY, agent_id INTEGER,
    type TEXT, router_id INTEGER, profile_name TEXT, voucher_code TEXT,
    amount_sell INTEGER, created_at TEXT);
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
    profile_name TEXT, price INTEGER, status TEXT, paid_at TEXT,
    fulfilled_at TEXT, created_at TEXT, voucher_code TEXT, voucher_comment TEXT);
  CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, created_by TEXT,
    prefix TEXT, profile_name TEXT, router_id INTEGER);
  CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER, code TEXT,
    comment TEXT, profile_name TEXT, router_id INTEGER);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, prefix TEXT,
    profile_name TEXT, is_active INTEGER, router_id INTEGER);
  INSERT INTO agents VALUES (1,'adhar','ADHAR'),(2,'eka','EKA');
  -- Seller generate sendiri tercatat Billing (Desember).
  INSERT INTO agent_transactions VALUES
    (1,1,'voucher_sale',9,'7-Jam','7hgen1',2500,'2026-12-02 08:00:00'),
    (2,1,'topup',NULL,'','',50000,'2026-12-02 09:00:00'),
    (3,2,'voucher_sale',9,'1-Hari','1dgen1',5000,'2026-12-03 10:00:00');
  -- Publik tercatat.
  INSERT INTO public_voucher_orders VALUES
    (1,9,'7-Jam',2500,'paid','2026-12-02 11:00:00',NULL,'2026-12-02 11:00:00','7hpub1','vc-online-02.12.26');
`);
const db = { prepare: (sql) => raw.prepare(sql) };
const script = (date, time, user, price, profile, comment) => ({
  name: `${date}-|-${time}-|-${user}-|-${price}-|-10.0.0.2-|-AA-|-7h-|-${profile}-|-${comment}`,
  owner: 'dec2026', comment: 'mikhmon'
});
const reports = [{ routerId: 9, ok: true, rows: [
  // Aktivasi kode tercatat seller: TIDAK boleh dobel.
  script('dec/02/2026', '08:05:00', '7hgen1', 2500, '7-Jam', 'vc-ADHAR-02.12.26'),
  // Aktivasi fisik print ADHAR comment Mikhmon Imam.
  script('dec/02/2026', '12:00:00', '7hfis1', 2500, '7-Jam', 'vc-330-11.29.26-Adhar 7h'),
  script('dec/02/2026', '12:30:00', '7hfis2', 2000, '7-Jam', 'vc-330-11.29.26-Adhar 7h'),
  // Aktivasi fisik EKA + admin + belum cocok.
  script('dec/03/2026', '09:00:00', '7heka1', 2500, '7-Jam', 'vc-901-10.28.26-Eka 7h'),
  script('dec/03/2026', '09:30:00', '7hadm1', 2500, '7-Jam', 'vc-admin-03.12.26'),
  script('dec/03/2026', '10:00:00', '7hxxx1', 2500, '7-Jam', 'vc-999-11.01.26-ORANGASING 7h'),
  // Duplikat baris report yang sama.
  script('dec/02/2026', '12:00:00', '7hfis1', 2500, '7-Jam', 'vc-330-11.29.26-Adhar 7h'),
  // Bulan lain tidak ikut report Desember.
  script('nov/30/2026', '23:00:00', '7hnov1', 2500, '7-Jam', 'vc-330-11.29.26-Adhar 7h')
] }];

const rep = buildVoucherSalesReport(db, reports, { year: 2026, month: 12, routerId: 9 });
eq(rep.reportAvailable, true, 'laporan Mikhmon terbaca');
eq(rep.duplicatesRecorded, 1, 'aktivasi kode tercatat dilewati anti dobel');
eq(rep.duplicatesReport, 1, 'baris report duplikat dilewati');
eq(rep.total.count, 8, 'total transaksi report keseluruhan');
eq(rep.total.amount, 2500 + 5000 + 2500 + 2500 + 2000 + 2500 + 2500 + 2500,
  'total omzet = tercatat + aktivasi belum tercatat');
eq(rep.total.recordedAmount, 10000, 'tercatat seller+publik, topup tidak dihitung');
eq(rep.total.activationAmount, 12000, 'aktivasi fisik/admin/belum cocok');
const adhar = rep.bySeller.find(s => s.name === 'ADHAR');
ok(adhar, 'omzet per seller ADHAR ada');
eq(adhar.amount, 2500 + 2500 + 2000, 'omzet ADHAR generate+fisik');
eq(adhar.generateCount, 1, 'ADHAR buat sendiri 1');
eq(adhar.fisikCount, 2, 'ADHAR fisik print 2');
const eka = rep.bySeller.find(s => s.name === 'EKA');
eq(eka.amount, 5000 + 2500, 'omzet EKA generate+fisik');
ok(rep.bySource.find(s => s.source === 'publik'), 'sumber publik dipisah');
ok(rep.bySource.find(s => s.source === 'comment-belum-cocok'),
  'comment belum cocok tidak ditebak sellernya');
const fisRow = rep.rows.find(r => r.username === '7hfis1');
eq(fisRow.comment, 'vc-330-11.29.26-Adhar 7h', 'comment Mikhmon tampil apa adanya');
eq(fisRow.date, '2026-12-02', 'tanggal baris report');
eq(fisRow.time, '12:00:00', 'jam baris report');
eq(fisRow.profile, '7-Jam', 'profil baris report');
eq(fisRow.amount, 2500, 'harga baris report');

// Filter hari + detail seller + cari.
const day2 = buildVoucherSalesReport(db, reports, { year: 2026, month: 12, day: 2, routerId: 9 });
eq(day2.total.count, 4, 'filter hari 2 Desember');
const detail = buildVoucherSalesReport(db, reports,
  { year: 2026, month: 12, agentId: 1, routerId: 9 });
eq(detail.filteredCount, 3, 'detail seller ADHAR hanya baris ADHAR');
eq(detail.filteredTotal.amount, adhar.amount, 'total detail = omzet seller');
ok(detail.byProfile.find(x => x.profile === '7-Jam'), 'rincian per profil detail seller');
const search = buildVoucherSalesReport(db, reports,
  { year: 2026, month: 12, q: 'vc-330', routerId: 9 });
eq(search.filteredCount, 2, 'cari comment batch fisik');
const publik = buildVoucherSalesReport(db, reports,
  { year: 2026, month: 12, source: 'publik', routerId: 9 });
eq(publik.filteredCount, 1, 'filter sumber publik');

// Laporan Mikhmon gagal: partial jujur, tercatat tetap tampil.
const partial = buildVoucherSalesReport(db,
  [{ routerId: 9, ok: false, rows: null, error: 'timeout' }],
  { year: 2026, month: 12, routerId: 9 });
eq(partial.reportAvailable, false, 'Mikhmon gagal = belum terbaca');
eq(partial.partial, true, 'partial ditandai');
eq(partial.total.amount, 10000, 'hanya tercatat, aktivasi tidak dikarang 0');

// UI + route: dropdown seller ke halaman detail, filter lengkap.
const view = read('views/admin/agent_reports.ejs');
ok(view.includes('/admin/agents/reports/seller/'), 'dropdown/nama seller ke halaman detail');
ok(view.includes('Omzet Total Keseluruhan'), 'kartu omzet total keseluruhan');
ok(view.includes('Omzet Masing-Masing Seller'), 'tabel omzet masing-masing seller');
ok(view.includes('Report Penjualan'), 'report keseluruhan ala Mikhmon');
for (const label of ['Tanggal', 'Jam', 'Username', 'Profil', 'Comment', 'Harga']) {
  ok(view.includes(`<th${label === 'Harga' ? ' class="num"' : ''}>${label}</th>`),
    `kolom report ${label}`);
}
for (const field of ['name="day"', 'name="month"', 'name="year"', 'id="fSeller"']) {
  ok(view.includes(field), `filter ${field}`);
}
const routes = read('routes/adminPortal.js');
ok(routes.includes("router.get('/agents/reports/seller/:id'"), 'route detail seller');
ok(routes.includes("router.get('/agents/reports.csv'"), 'route CSV report');
ok(routes.includes('getVoucherSalesReport'), 'route memakai report satu sumber');
const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes('Lihat laporan omzet per seller'), 'kartu omzet voucher tautan laporan rapi');
ok(!vouchers.includes('Seller bulan ini: '), 'teks seller panjang di kartu omzet dihapus');

console.log(`\n${n} pemeriksaan lulus`);
