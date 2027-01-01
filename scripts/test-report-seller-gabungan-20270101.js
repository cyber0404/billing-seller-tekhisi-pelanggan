'use strict';
/* Report seller gabungan Mikhmon+Billing (Imam 1 Jan 2027):
   satu MikroTik, nama seller sama di comment, penjualan harian
   gabungan + sudah login, stok sisa hanya admin (tidak di
   briefing seller), unmatched jujur bukan nol palsu. */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const vs = require('../utils/voucherSourceSummary');
let n = 0;
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
const [ty, tm, td] = today.split('-');
const stamp = `${tm}.${td}.${ty.slice(2)}`;
const scriptDate = `${['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'][Number(tm)-1]}/${td}/${ty}`;
const raw = new DatabaseSync(':memory:');
raw.exec(`
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT, balance INTEGER);
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY, agent_id INTEGER,
    type TEXT, router_id INTEGER, profile_name TEXT, voucher_code TEXT,
    amount_sell INTEGER, created_at TEXT);
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
    profile_name TEXT, price INTEGER, status TEXT, paid_at TEXT,
    fulfilled_at TEXT, created_at TEXT, voucher_code TEXT, voucher_comment TEXT);
  CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, created_by TEXT,
    created_by_agent_id INTEGER, prefix TEXT, profile_name TEXT, router_id INTEGER);
  CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER, code TEXT,
    comment TEXT, profile_name TEXT, router_id INTEGER);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, prefix TEXT,
    profile_name TEXT, is_active INTEGER, router_id INTEGER);
  INSERT INTO agents VALUES
    (1,'adhar','ADHAR',278000),(2,'mumu','MUMU',283000),
    (3,'vivian','VIVIAN',0),(4,'sech','SECH',0),(5,'evi','EVI',0);
  INSERT INTO agent_transactions VALUES
    (1,1,'voucher_sale',9,'7-Hari','appadhar1',18000,'${today} 09:00:00'),
    (2,2,'voucher_sale',9,'7-Hari','appmumu1',18000,'${today} 10:00:00');
`);
const db = { prepare: (sql) => raw.prepare(sql) };
const script = (time, user, price, profile, comment) => ({
  name: `${scriptDate}-|-${time}-|-${user}-|-${price}-|-10.0.0.2-|-AA-|-7d-|-${profile}-|-${comment}`,
  owner: 'jan2027', comment: 'mikhmon'
});
// Snapshot live 1 Jan: ADHAR/MUMU Billing Rp36rb sudah login +
// aktivasi Mikhmon Rp45rb comment vc-MUMU-UTIL.
const reports = [{ routerId: 9, ok: true, rows: [
  script('09:05:00', 'appadhar1', 18000, '7-Hari', `vc-ADHAR-${stamp}`),
  script('10:05:00', 'appmumu1', 18000, '7-Hari', `vc-MUMU-${stamp}`),
  script('11:00:00', 'utilmumu1', 45000, 'UTIL', 'vc-MUMU-UTIL')
] }];
const om = vs.mergeVoucherOmzet(db, reports, { routerId: 9 });
eq(om.today.amount, 81000, 'total gabungan Rp81.000');
eq(om.today.count, 3, 'total gabungan 3 transaksi');
eq(om.duplicatesRecorded, 2, 'aktivasi tercatat anti-dobel omzet');
const adhar = om.bySeller.today.find(x => x.name === 'ADHAR');
const mumu = om.bySeller.today.find(x => x.name === 'MUMU');
eq(adhar.count, 1, 'ADHAR penjualan gabungan 1');
eq(adhar.loginCount, 1, 'ADHAR sudah login 1 (bukan fisik 0 palsu)');
eq(adhar.loginGenerateCount, 1, 'ADHAR login aplikasi/Billing 1');
eq(mumu.count, 2, 'MUMU penjualan gabungan 2 (Billing+Mikhmon UTIL)');
eq(mumu.amount, 63000, 'MUMU omzet 18rb+45rb');
eq(mumu.loginCount, 2, 'MUMU sudah login 2');
eq(om.unmatched.today.length, 0, 'vc-MUMU-UTIL cocok seller MUMU, bukan unmatched');
eq(om.attribution.today.residual, 0, 'dekomposisi residual 0');
ok(!om.bySeller.today.find(x => x.name === 'VIVIAN'),
  'VIVIAN tanpa penjualan tidak dikarang baris omzet');

// Parser generik aman: suffix dilepas hanya bila seller persis ada.
eq(vs.parseVoucherCommentSource('vc-MUMU-UTIL').name, 'MUMU-UTIL',
  'parser vc-MUMU-UTIL terbaca');
eq(vs.parseVoucherCommentSource('vc-Cyber 7h').name, 'Cyber',
  'vc-Cyber terbaca nama, classify tidak mengklaimnya seller');
const omAsing = vs.mergeVoucherOmzet(db, [{ routerId: 9, ok: true, rows: [
  script('12:00:00', 'asing1', 5000, '1-Hari', 'vc-ASING-UTIL')
] }], { routerId: 9 });
eq(omAsing.unmatched.today.reduce((a, g) => a + g.count, 0), 1,
  'vc-ASING-UTIL jujur belum cocok, tidak ditebak');

// Report kosong terbaca vs gagal terbaca beda.
const omKosong = vs.mergeVoucherOmzet(db,
  [{ routerId: 9, ok: true, rows: [] }], { routerId: 9 });
eq(omKosong.reportAvailable, true, 'report kosong terbaca lengkap');
eq(omKosong.bySeller.today.find(x => x.name === 'ADHAR').loginCount, 0,
  'report kosong: login 0 jujur, penjualan tercatat tetap ada');
eq(omKosong.bySeller.today.find(x => x.name === 'ADHAR').count, 1,
  'report kosong: penjualan aplikasi ADHAR tetap 1');
const omGagal = vs.mergeVoucherOmzet(db,
  [{ routerId: 9, ok: false, rows: null, error: 'timeout' }], { routerId: 9 });
eq(omGagal.reportAvailable, false, 'report gagal belum terbaca');
eq(omGagal.bySeller, null, 'report gagal bySeller null bukan nol');

// Stok belum login per seller (admin): comment Mikhmon+Billing sama.
const stock = vs.summarizeHotspotStock([
  { name: 'stok1', profile: '7-Jam', comment: 'vc-330-11.29.26-Adhar 7h', uptime: '0s' },
  { name: 'stok2', profile: 'UTIL', comment: 'vc-MUMU-UTIL', uptime: '0s' },
  { name: 'stok3', profile: '7-Hari', comment: `vc-MUMU-${stamp}`, uptime: '1h' },
  { name: 'stok4', profile: '7-Jam', comment: 'jan/02/2027', uptime: '2h' },
  { name: 'stok5', profile: '7-Jam', comment: 'vc-ASING-UTIL', uptime: '0s' }
], [], []);
const attr = vs.sellerAttribution(db, 9);
const sellerStock = vs.sellerStockFromCommentGroups(stock.byComment, attr);
eq(sellerStock.bySeller.find(x => x.name === 'ADHAR').belumLogin, 1,
  'stok belum login ADHAR dari comment Mikhmon');
eq(sellerStock.bySeller.find(x => x.name === 'MUMU').belumLogin, 1,
  'stok belum login MUMU dari vc-MUMU-UTIL');
eq(sellerStock.bySeller.find(x => x.name === 'MUMU').sudahLoginTerbaca, 1,
  'stok sudah login terbaca MUMU');
eq(sellerStock.unmatched.belumLogin, 1,
  'stok comment asing masuk unmatched, tidak ditebak');

// Pergantian bulan/tahun: jual 31 Des, login 1 Jan.
raw.exec(`INSERT INTO agent_transactions VALUES
  (3,1,'voucher_sale',9,'7-Hari','lintas1',18000,'2026-12-31 20:00:00')`);
const janReports = [{ routerId: 9, ok: true, rows: [{
  name: 'jan/01/2027-|-08:00:00-|-lintas1-|-18000-|-10.0.0.2-|-AA-|-7d-|-7-Hari-|-vc-ADHAR-31.12.26',
  owner: 'jan2027', comment: 'mikhmon'
}] }];
const jan = vs.buildVoucherSalesReport(db, janReports,
  { year: 2027, month: 1, routerId: 9 });
eq(jan.loginBySeller.find(x => x.name === 'ADHAR').loginCount, 1,
  'login 1 Jan tercatat di report Januari');
eq(jan.bySeller.find(x => x.name === 'ADHAR').loginCount, 1,
  'kolom sudah login Januari ADHAR 1');
const des = vs.buildVoucherSalesReport(db,
  [{ routerId: 9, ok: true, rows: [] }],
  { year: 2026, month: 12, routerId: 9 });
eq(des.bySeller.find(x => x.name === 'ADHAR').recordedCount, 1,
  'penjualan 31 Des tetap omzet Desember');
eq(des.loginTotal, 0, 'login Desember 0 (loginnya Januari)');

// Briefing seller: penjualan gabungan + sudah login + saldo,
// TANPA stok sisa (koreksi Imam).
const b = require('../services/morningBriefingService');
b.sellerBriefingData = (id, date, m) => b._internals.mergeSellerBriefingData(
  { balance: id === 2 ? 283000 : 278000, todayCount: 1, todaySell: 18000,
    yesterdayCount: 0, yesterdaySell: 0, monthCount: 1, monthSell: 18000 },
  m, id, date);
const metrics = { vouchers: { reportAvailable: true,
  bySeller: om.bySeller, unmatched: om.unmatched,
  stockAvailable: true, stockBySeller: sellerStock.bySeller,
  stockUnmatched: sellerStock.unmatched } };
const malamMumu = b.formatSellerBriefing({ id: 2, name: 'MUMU' },
  'sore', today, metrics);
ok(malamMumu.includes('Penjualan voucher hari ini: 2 voucher'),
  'briefing malam MUMU penjualan gabungan 2');
ok(malamMumu.includes(
  'Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.'),
  'briefing malam MUMU catatan gabungan persis Imam');
ok(!/fisik cetak|sudah login/i.test(malamMumu),
  'briefing seller tanpa rincian fisik/aplikasi terpisah');
ok(malamMumu.includes('Saldo aplikasi Kakak: Rp283.000'),
  'briefing malam MUMU saldo benar');
ok(!/Stok|sisa/i.test(malamMumu), 'briefing seller tanpa stok/sisa');
const malamAdhar = b.formatSellerBriefing({ id: 1, name: 'ADHAR' },
  'sore', today, metrics);
ok(malamAdhar.includes('Penjualan voucher hari ini: 1 voucher'),
  'briefing malam ADHAR penjualan 1');
ok(!malamAdhar.includes('hari ini: 0 voucher'),
  'briefing malam ADHAR bukan nol palsu');
const belum = b.formatSellerBriefing({ id: 1, name: 'ADHAR' },
  'sore', today, { vouchers: { reportAvailable: false } });
ok(belum.includes('Penjualan voucher hari ini: belum terbaca'),
  'report gagal briefing belum terbaca bukan nol');
ok(!belum.includes('hari ini: 0 voucher'),
  'report gagal tidak mencetak 0 palsu');
console.log(`report seller gabungan ${n}/${n} lulus`);
console.log('--- contoh briefing malam MUMU ---');
console.log(malamMumu);
