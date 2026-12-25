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
ok(view.includes('Laporan Penjualan'), 'report keseluruhan ala Mikhmon');
for (const label of ['Tanggal', 'Jam', 'Nama Pengguna', 'Profil', 'Komentar', 'Harga']) {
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


// --- Rekonsiliasi Billing vs Mikhmon tertutup persis ---
// Fixture atas: Mikhmon mentah Desember = aktivasi unik 7 (termasuk
// kode tercatat 7hgen1) + 1 duplikat persis.
const rec = rep.reconciliation;
eq(rec.residual, 0, 'rekonsiliasi sisa belum jelas wajib 0');
eq(rec.billingAmount, rep.total.amount, 'rekonsiliasi total Billing = total report');
eq(rec.mikhmonRawAmount, 2500 + 2500 + 2000 + 2500 + 2500 + 2500 + 2500,
  'total Mikhmon mentah termasuk duplikat script');
eq(rec.duplicatesReportAmount, 2500, 'duplikat script persis dipisah nominalnya');
eq(rec.matchedInPeriodCount, 1, 'satu pasangan tercatat-aktivasi periode ini');
eq(rec.priceDifference, 0, 'harga jual = harga profil pada fixture');
eq(rec.recordedUnmatchedAmount, 5000 + 2500,
  'tercatat belum teraktivasi: EKA generate + publik');
eq(rec.difference, rec.billingAmount - rec.mikhmonRawAmount,
  'selisih Billing-Mikhmon terjelaskan komponen rekonsiliasi');
ok(rep.unmatched.find(x => x.name === 'ORANGASING'
  && x.reason.includes('tidak ada di Seller Voucher')),
  'comment belum cocok dirinci per nama + alasan, tidak ditebak');

// Selisih harga jual/profil + tercatat luar periode + kode dipakai
// ulang: persamaan tetap tertutup, aktivasi kedua bukan dobel.
raw.exec(`
  INSERT INTO agents VALUES (3,'sari','SARI (@sari)'),(4,'sari2','SARI');
  INSERT INTO agent_transactions VALUES
    (10,1,'voucher_sale',9,'7-Jam','reuse1',3000,'2026-12-05 08:00:00'),
    (11,1,'voucher_sale',9,'7-Jam','novsale',2500,'2026-11-20 08:00:00'),
    (12,3,'voucher_sale',9,'7-Jam','sari1',2500,'2026-12-06 08:00:00');
`);
const reports2 = [{ routerId: 9, ok: true, rows: [
  script('dec/05/2026', '09:00:00', 'reuse1', 2500, '7-Jam', 'vc-ADHAR-05.12.26'),
  script('dec/20/2026', '09:00:00', 'reuse1', 2500, '7-Jam', 'vc-330-11.29.26-Adhar 7h'),
  script('dec/02/2026', '09:00:00', 'novsale', 2500, '7-Jam', 'vc-ADHAR-20.11.26'),
  script('dec/07/2026', '09:00:00', 'ambig1', 2500, '7-Jam', 'vc-100-12.01.26-Sari 7h'),
  script('dec/07/2026', '10:00:00', 'unk1', 2500, '7-Jam', ''),
  script('dec/07/2026', '11:00:00', 'ub1', 2500, '7-Jam', 'vc-335-11.29.26-Ub 7h')
] }];
const rep2 = buildVoucherSalesReport(db, reports2, { year: 2026, month: 12, routerId: 9 });
eq(rep2.reconciliation.residual, 0, 'rekonsiliasi kompleks sisa 0');
eq(rep2.reconciliation.priceDifference, 500,
  'selisih harga jual 3000 vs profil 2500 terjelaskan');
eq(rep2.reconciliation.matchedOutsidePeriodAmount, 2500,
  'aktivasi tercatat November dipisah');
ok(rep2.rows.find(r => r.username === 'reuse1' && r.date === '2026-12-20'),
  'kode dipakai ulang aktivasi kedua tetap omzet baru');
eq(rep2.duplicatesRecorded, 2, 'anti dobel satu-satu reuse+novsale');
ok(rep2.unmatched.find(x => x.name === 'Sari' && x.ambiguous),
  'nama seller ambigu dirinci, tidak diatribusi');
ok(rep2.unmatched.find(x => x.source === 'belum-diketahui'),
  'comment kosong masuk belum diketahui beralasan');
ok(rep2.unmatched.find(x => x.name === 'Ub'),
  'singkatan Ub tidak ditebak jadi seller lain');

// Filter sumber: kartu/tabel seller/sumber dari baris terfilter sama.
const fisik = buildVoucherSalesReport(db, reports,
  { year: 2026, month: 12, source: 'seller-fisik', routerId: 9 });
eq(fisik.filteredTotal.amount,
  fisik.bySeller.reduce((a, x) => a + x.amount, 0),
  'filter sumber: total kartu = tabel seller');
eq(fisik.bySource.length, 1, 'filter sumber: tabel sumber hanya sumber terpilih');
eq(fisik.bySource[0].amount, fisik.filteredTotal.amount,
  'filter sumber: tabel sumber = total terfilter');
eq(fisik.total.amount, fisik.reconciliation.billingAmount,
  'total periode keseluruhan tetap untuk rekonsiliasi');

// UI: Cari Kode langsung, cetak semua, riwayat ikut filter.
ok(view.includes('Cari Kode'), 'kotak Cari Kode tampil');
ok(view.includes("input.addEventListener('input'"), 'ketik langsung mencari tanpa tombol');
ok(view.includes('},350)'), 'pencarian langsung debounce');
ok(view.includes('reportResults'), 'hasil pencarian langsung tanpa reload penuh');
ok(view.includes('/admin/agents/reports/print?'), 'tombol Cetak Semua ke halaman cetak');
ok(view.includes('Rekonsiliasi Billing vs Mikhmon'), 'kartu rekonsiliasi tampil');
ok(view.includes('Komentar Belum Cocok / Belum Diketahui'), 'rincian comment belum cocok tampil');
ok(view.includes('TOTAL SESUAI FILTER'), 'footer tabel sesuai filter');
ok(view.includes('Mengikuti filter seller'), 'riwayat saldo berlabel ikut filter');
const printView = read('views/admin/agent_reports_print.ejs');
ok(printView.includes('allFilteredRows'), 'cetak memakai seluruh baris terfilter');
ok(printView.includes('seluruh hasil filter'), 'cetak berlabel seluruh filter');
ok(routes.includes("router.get('/agents/reports/print'"), 'route cetak semua');
ok(routes.includes('dateFrom: txFrom'), 'riwayat saldo difilter periode');
ok(routes.includes('Sisa belum jelas (wajib 0)'), 'CSV membawa rekonsiliasi');
const agentSvcSrc = read('services/agentService.js');
ok(agentSvcSrc.includes('dateFrom = null, dateTo = null'),
  'listAgentTransactions menerima filter tanggal');

ok(view.includes('Total Potong Saldo Voucher'), 'total potong saldo voucher riwayat tampil');
ok(view.includes('Total Harga Jual Voucher'), 'total harga jual voucher riwayat tampil');
ok(view.includes('Total Komisi/Keuntungan Voucher'), 'total komisi voucher riwayat tampil');
ok(view.includes('Default bulan berjalan'), 'riwayat default bulan berjalan berlabel');
ok(routes.includes('summarizeAgentTransactions'), 'route menghitung total riwayat terfilter');
ok(agentSvcSrc.includes('function summarizeAgentTransactions'),
  'total riwayat dari semua transaksi terfilter, bukan baris tampil');

// Pagination layar 10 per halaman, cari tetap seluruh hasil.
raw.exec(`INSERT INTO agent_transactions VALUES
  (20,1,'voucher_sale',9,'7-Jam','page01',2500,'2026-12-10 08:00:00'),
  (21,1,'voucher_sale',9,'7-Jam','page02',2500,'2026-12-10 08:01:00'),
  (22,1,'voucher_sale',9,'7-Jam','page03',2500,'2026-12-10 08:02:00'),
  (23,1,'voucher_sale',9,'7-Jam','page04',2500,'2026-12-10 08:03:00'),
  (24,1,'voucher_sale',9,'7-Jam','page05',2500,'2026-12-10 08:04:00'),
  (25,1,'voucher_sale',9,'7-Jam','page06',2500,'2026-12-10 08:05:00'),
  (26,1,'voucher_sale',9,'7-Jam','page07',2500,'2026-12-10 08:06:00'),
  (27,1,'voucher_sale',9,'7-Jam','page08',2500,'2026-12-10 08:07:00'),
  (28,1,'voucher_sale',9,'7-Jam','page09',2500,'2026-12-10 08:08:00'),
  (29,1,'voucher_sale',9,'7-Jam','page10',2500,'2026-12-10 08:09:00'),
  (30,1,'voucher_sale',9,'7-Jam','page11',2500,'2026-12-10 08:10:00'),
  (31,1,'voucher_sale',9,'7-Jam','carisaya',2500,'2026-12-10 08:11:00')`);
const paged = buildVoucherSalesReport(db, reports2,
  { year: 2026, month: 12, routerId: 9 });
eq(paged.pageSize, 10, 'report layar 10 baris per halaman');
eq(paged.rows.length, 10, 'halaman pertama tepat 10 nomor');
ok(paged.totalPages > 1, 'pagination tetap ada');
eq(paged.allFilteredRows.length, paged.filteredCount,
  'seluruh hasil tetap tersedia untuk CSV/cetak');
const cariJauh = buildVoucherSalesReport(db, reports2,
  { year: 2026, month: 12, q: 'carisaya', routerId: 9 });
eq(cariJauh.filteredCount, 1, 'Cari Kode menemukan kode di luar halaman pertama');
eq(cariJauh.rows[0].username, 'carisaya', 'hasil Cari Kode langsung tampil');


// --- Bug audit 084815: Buat Sendiri vs Riwayat + ISI SALDO ---
// SUHEM: 6 voucher_sale tercatat Rp52.000 + 1 aktivasi comment
// generate belum tercatat. Buat Sendiri wajib 6 (sama riwayat),
// aktivasi dipisah 1, omzet tetap ikut keduanya.
raw.exec(`INSERT INTO agents VALUES (5,'suhem','SUHEM');
  CREATE TABLE agent_tx_full (id INTEGER PRIMARY KEY, agent_id INTEGER,
    type TEXT, router_id INTEGER, profile_name TEXT, voucher_code TEXT,
    amount_invoice INTEGER, amount_buy INTEGER, amount_sell INTEGER,
    fee INTEGER, balance_before INTEGER, balance_after INTEGER,
    note TEXT, created_at TEXT);`);
const suhemSell = [2500, 3500, 5000, 8000, 15000, 18000]; // total 52000
suhemSell.forEach((sell, i) => {
  raw.prepare(`INSERT INTO agent_transactions VALUES
    (?,5,'voucher_sale',9,'7-Jam',?,?,'2027-01-0${i + 1} 08:00:00')`)
    .run(100 + i, 'suhem' + i, sell);
});
const repSuhem = buildVoucherSalesReport(db, [{ routerId: 9, ok: true, rows: [
  script('jan/07/2027', '09:00:00', 'suhemx', 2500, '7-Jam', 'vc-SUHEM-07.01.27')
] }], { year: 2027, month: 1, routerId: 9 });
const suhem = repSuhem.bySeller.find(x => x.name === 'SUHEM');
eq(suhem.generateCount, 6, 'SUHEM Buat Sendiri tercatat 6 sama Riwayat Saldo');
eq(suhem.generateActivationCount, 1, 'SUHEM aktivasi generate belum tercatat dipisah 1');
eq(suhem.generateTotalCount, 7, 'SUHEM total generate tercatat+aktivasi 7');
eq(suhem.recordedAmount, 52000, 'SUHEM tercatat Rp52.000 sama 6 riwayat');
eq(suhem.amount, 54500, 'omzet SUHEM tetap tercatat+aktivasi');
eq(repSuhem.filteredTotal.generateCount, 6, 'footer Buat Sendiri tercatat konsisten');
const suhemGen = buildVoucherSalesReport(db, [{ routerId: 9, ok: true, rows: [
  script('jan/07/2027', '09:00:00', 'suhemx', 2500, '7-Jam', 'vc-SUHEM-07.01.27')
] }], { year: 2027, month: 1, source: 'seller-generate', routerId: 9 });
eq(suhemGen.filteredCount, 7, 'filter sumber buat sendiri memuat tercatat+aktivasi');
eq(suhemGen.filteredTotal.generateCount
  + suhemGen.filteredTotal.generateActivationCount, 7,
  'filter sumber: tercatat+aktivasi = seluruh baris');

// Total Riwayat Saldo: voucher vs isi saldo/tagihan/penyesuaian.
const { summarizeAgentTransactions } = require('../utils/agentTransactionSummary');
raw.exec(`
  INSERT INTO agent_tx_full VALUES
    (1,5,'voucher_sale',9,'7-Jam','suhem0',0,2000,2500,500,100000,98000,'','2026-11-02 08:00:00'),
    (2,5,'topup',NULL,'','',0,935500,935500,0,98000,1033500,'isi saldo','2026-11-03 08:00:00'),
    (3,5,'invoice_payment',NULL,'','',50000,48000,50000,2000,1033500,985500,'tagihan','2026-11-04 08:00:00'),
    (4,5,'adjustment',NULL,'','',0,0,0,0,985500,990500,'penyesuaian','2026-11-05 08:00:00'),
    (5,5,'voucher_sale',99,'7-Jam','lainrouter',0,2000,2500,500,990500,988500,'','2026-11-06 08:00:00');
`);
const txDb = { prepare: (sql) => raw.prepare(
  sql.replace('FROM agent_transactions t', 'FROM agent_tx_full t')) };
const nov = summarizeAgentTransactions(txDb,
  { dateFrom: '2026-11-01', dateTo: '2026-12-01', routerId: 9 });
eq(nov.count, 4, 'riwayat Nov: voucher router laporan + isi saldo/tagihan/penyesuaian');
eq(nov.voucherCount, 1, 'riwayat Nov voucher router report saja');
eq(nov.totalBuy, 2000, 'ISI SALDO Rp935.500 tidak ikut potong saldo voucher');
eq(nov.totalSell, 2500, 'ISI SALDO tidak ikut harga jual voucher');
eq(nov.totalFee, 500, 'komisi voucher saja');
eq(nov.topupCount, 1, 'isi saldo dihitung terpisah');
eq(nov.topupAmount, 935500, 'total isi saldo Nov Rp935.500 terpisah');
eq(nov.invoiceAmount, 50000, 'tagihan terpisah dari voucher');
eq(nov.invoiceBuy, 48000, 'potong saldo tagihan terpisah');
eq(nov.otherCount, 1, 'penyesuaian terpisah');
eq(nov.otherDelta, 5000, 'penyesuaian perubahan saldo bersih');
const novVoucherOnly = summarizeAgentTransactions(txDb,
  { dateFrom: '2026-11-01', dateTo: '2026-12-01', type: 'voucher_sale', routerId: 9 });
eq(novVoucherOnly.count, 1, 'filter buat sendiri riwayat = voucher tercatat');
eq(novVoucherOnly.topupAmount, 0, 'filter voucher tidak membawa isi saldo');
const cariRiwayat = summarizeAgentTransactions(txDb,
  { dateFrom: '2026-11-01', dateTo: '2026-12-01', q: 'vc-SUHEM-02.11.26', routerId: 9 });
eq(cariRiwayat.voucherCount, 1, 'Cari Kode comment generate menemukan riwayat voucher');
ok(view.includes('Total Isi Saldo'), 'kartu Total Isi Saldo terpisah tampil');
ok(view.includes('Aktivasi Buat Sendiri Belum Tercatat'),
  'kolom aktivasi buat sendiri belum tercatat tampil');
ok(view.includes('Buat Sendiri Tercatat'), 'kolom Buat Sendiri Tercatat tampil');
ok(agentSvcSrc.includes('agentTransactionSummary'),
  'layanan saldo memakai total terpisah satu sumber');
ok(routes.includes('routerId: txRouterId'),
  'riwayat voucher mengikuti router report omzet');

// Bug audit 090426 + Cari Kode di atas tabel report.
ok(view.indexOf('id="fQ"') > view.indexOf('Laporan Penjualan') && view.indexOf('id="fQ"') < view.indexOf('transaksi bersih</span>', view.indexOf('Laporan Penjualan')),
  'Cari Kode di header Report Penjualan kanan atas dekat jumlah transaksi');
ok(view.includes('form="reportFilterForm"'), 'Cari Kode tetap terikat form filter');
ok(view.includes('var next=bind()'), 'Cari Kode diikat ulang sesudah hasil langsung, fokus tidak hilang');
ok(view.includes('Subtotal Sesuai Filter'), 'label total saat filter sumber/cari = subtotal filter');
ok(view.includes('bukan total keseluruhan'), 'subtotal filter tidak diklaim keseluruhan');
ok(view.includes('ISI SALDO tidak termasuk filter sumber/Cari Kode'),
  'ISI SALDO eksplisit tidak hilang saat filter sumber');
ok(routes.includes('txPeriodSummary'), 'total ISI SALDO periode selalu dihitung eksplisit');
ok(view.includes('Aktivasi buat sendiri belum tercatat (harga profil Mikhmon)'),
  'aktivasi SUHEM belum tercatat berlabel harga profil, bukan bug harga');
ok(view.includes('Buat sendiri tercatat (harga jual)'),
  'buat sendiri tercatat berlabel harga jual');
ok(printView.includes('Subtotal Sesuai Filter'), 'cetak filter berlabel subtotal');
ok(routes.includes('SUBTOTAL SESUAI FILTER'), 'CSV filter berlabel subtotal');

console.log(`\n${n} pemeriksaan lulus`);
