'use strict';
/* Rekonsiliasi voucher: omzet tercatat vs aktivasi Mikhmon, comment
   vc-<batch>-<tanggal>-<seller> <durasi> sebagai kunci atribusi,
   belum cocok dirinci tanpa ditebak, batch Billing vs stok MikroTik,
   seller teratas Dashboard = tabel Laporan, saldo tercatat vs ledger.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/voucher-rekonsiliasi.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const v = require('../utils/voucherSourceSummary');
const fin = require('../utils/adminDashboardFinance');
const { sellerBalanceReconciliation } =
  require('../utils/agentTransactionSummary');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

function jakartaNow() {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date())
    .reduce((o, x) => (o[x.type] = x.value, o), {});
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}
const NOW = jakartaNow();
const YM = `${NOW.year}-${String(NOW.month).padStart(2, '0')}`;
const MONTH_ABBR = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul',
  'aug', 'sep', 'oct', 'nov', 'dec'][NOW.month];
const at = (day, time = '10:00:00') =>
  `${YM}-${String(day).padStart(2, '0')} ${time}`;
const reportDate = (day) =>
  `${MONTH_ABBR}/${String(day).padStart(2, '0')}/${NOW.year}`;
const script = (day, time, user, amount, comment) => ({
  comment: 'mikhmon', owner: `${MONTH_ABBR}${NOW.year}`,
  name: `${reportDate(day)}-|-${time}-|-${user}-|-${amount}-|-10.0.0.2-|-AA:BB-|-7h-|-7-Jam-|-${comment}`
});

function mkdb() {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('NOW_LOCAL', () => at(Math.min(NOW.day, 28), '12:00:00'));
  } catch (_) {}
  db.exec(`
    CREATE TABLE agents(id INTEGER PRIMARY KEY, username TEXT, name TEXT,
      balance REAL);
    CREATE TABLE agent_transactions(id INTEGER PRIMARY KEY, agent_id INT,
      type TEXT, voucher_code TEXT, amount_sell REAL, amount_buy REAL,
      fee REAL, balance_before REAL, balance_after REAL,
      profile_name TEXT, router_id INT, created_at TEXT, note TEXT);
    CREATE TABLE public_voucher_orders(id INTEGER PRIMARY KEY,
      voucher_code TEXT, price REAL, status TEXT, paid_at TEXT,
      fulfilled_at TEXT, created_at TEXT, profile_name TEXT,
      router_id INT, voucher_comment TEXT);
    CREATE TABLE vouchers(id INTEGER PRIMARY KEY, batch_id INT,
      router_id INT, code TEXT, comment TEXT, profile_name TEXT);
    CREATE TABLE voucher_batches(id INTEGER PRIMARY KEY, created_by TEXT,
      created_by_agent_id INT, prefix TEXT, profile_name TEXT,
      router_id INT);
    CREATE TABLE voucher_packages(id INTEGER PRIMARY KEY, prefix TEXT,
      profile_name TEXT, is_active INT, router_id INT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id INT,
      amount REAL, status TEXT, period_month INT, period_year INT,
      paid_at TEXT, paid_by_name TEXT);
    CREATE TABLE money_reversals(id INTEGER PRIMARY KEY, entity_id TEXT,
      amount REAL, created_at TEXT, kind TEXT, entity_type TEXT,
      status TEXT);`);
  return db;
}

function fixture() {
  const db = mkdb();
  db.prepare(`INSERT INTO agents VALUES
    (1,'adhar','ADHAR',100000),(2,'budi','Budi Santoso',50000),
    (3,'ambigu1','Ambigu',0),(4,'ambigu2','Ambigu',0),
    (5,'selisih','Selisih Saldo',90000),(6,'tanpa','Tanpa Riwayat',7000)`)
    .run();
  // Tercatat: seller terhapus terbesar, Adhar + reversal, publik,
  // publik refunded (refund > harga dasar karena kode unik).
  db.prepare(`INSERT INTO agent_transactions
    (id,agent_id,type,voucher_code,amount_sell,amount_buy,fee,
     balance_before,balance_after,profile_name,router_id,created_at)
    VALUES
    (1,99,'voucher_sale','DEL1',500000,450000,50000,0,0,'7-Jam',1,?),
    (2,1,'voucher_sale','A1',100000,90000,10000,190000,100000,'7-Jam',1,?),
    (3,1,'voucher_sale_reversal','A1',30000,27000,3000,100000,127000,'7-Jam',1,?),
    (4,5,'topup',NULL,100000,100000,0,0,100000,NULL,NULL,?),
    (5,5,'voucher_sale','S1',20000,18000,2000,50000,32000,'7-Jam',1,?)`)
    .run(at(5), at(5), at(6), at(5), at(6));
  db.prepare(`INSERT INTO public_voucher_orders
    (id,voucher_code,price,status,paid_at,created_at,profile_name,
     router_id,voucher_comment) VALUES
    (1,'PUB1',50000,'paid',?,?,'7-Jam',1,'vc-online-01.01.26'),
    (2,'PUB2',40000,'refunded',?,?,'7-Jam',1,'vc-online-01.01.26')`)
    .run(at(5), at(5), at(5), at(5));
  db.prepare(`INSERT INTO money_reversals VALUES
    (1,'2',45000,?,'gateway_refund','voucher_order','done')`)
    .run(at(7));
  // Batch Billing hanya 5; stok MikroTik jauh lebih besar.
  for (let b = 1; b <= 5; b++) {
    db.prepare('INSERT INTO voucher_batches VALUES(?,?,?,?,?,?)')
      .run(b, 'admin', b === 1 ? 1 : null, '', '7-Jam', 1);
    db.prepare('INSERT INTO vouchers VALUES(?,?,?,?,?,?)')
      .run(b, b, 1, `BATCHCODE${b}`,
        `vc-${b}-01.01.26-Adhar 7h`, '7-Jam');
  }
  db.prepare('INSERT INTO vouchers VALUES(?,?,?,?,?,?)')
    .run(99, 1, 1, 'CONFLICT1', 'vc-1-01.01.26-Budi_Santoso 7h', '7-Jam');
  const reports = [{ routerId: 1, ok: true, rows: [
    script(5, '10:00:00', 'PHYS1', 200000, 'vc-330-01.01.26-Adhar 7h'),
    script(5, '10:05:00', 'PHYS2', 300000,
      'vc-331-01.01.26-Budi Santoso 1d12h'),
    script(5, '10:10:00', 'UNK1', 1000000, 'vc-332-01.01.26-ORANGASING 7h'),
    script(6, '10:10:00', 'UNK2', 1759000, 'vc-333-02.01.26-ORANGASING 7h'),
    script(6, '10:20:00', 'AMB1', 70000, 'vc-334-02.01.26-Ambigu 7h'),
    script(6, '10:30:00', 'CONFLICT1', 80000,
      'vc-1-01.01.26-Budi_Santoso 7h'),
    script(6, '10:40:00', 'ADM1', 60000, 'vc-335-02.01.26-admin 7h'),
    script(6, '10:50:00', 'ONL1', 55000, 'vc-online-02.01.26'),
    script(6, '11:00:00', 'NOPE1', 45000, '')
  ] }];
  return { db, reports };
}

test('parser comment: batch/tanggal/seller berspasi/durasi majemuk+label',
  () => {
    assert.deepEqual(
      v.parseVoucherCommentSource('vc-330-11.29.26-Adhar 7h').name, 'Adhar');
    const budi = v.parseVoucherCommentSource(
      'vc-331-12.1.26-Budi Santoso 1d12h');
    assert.equal(budi.name, 'Budi Santoso');
    assert.equal(budi.batchId, 331);
    assert.equal(budi.validity, '1d12h');
    assert.equal(v.parseVoucherCommentSource(
      'vc-330-11.29.26-Adhar 7-Jam [233]').qty, 233);
    assert.equal(v.parseVoucherCommentSource(
      'vc-330-11.29.26-Budi Santoso 7 Jam').name, 'Budi Santoso');
    assert.equal(v.parseVoucherCommentSource('vc-online-22.12.26').name,
      'online');
    assert.equal(v.parseVoucherCommentSource('bukan comment'), null);
  });

test('atribusi: nama asing/ambigu/konflik tidak ditebak, dirinci',
  { skip: !DatabaseSync }, () => {
    const { db, reports } = fixture();
    const merge = v.mergeVoucherOmzet(db, reports, { routerId: 1 });
    const unmatched = merge.unmatched.month;
    const asing = unmatched.find(g => g.name === 'ORANGASING');
    assert.equal(asing.count, 2);
    assert.equal(asing.amount, 2759000);
    assert.deepEqual(asing.batches, [332, 333]);
    assert.deepEqual(asing.profiles, ['7-Jam']);
    assert.ok(asing.comments[0].includes('ORANGASING'));
    assert.equal(unmatched.find(g => g.name === 'Ambigu').ambiguous, true);
    assert.ok(unmatched.some(g =>
      /beda seller/.test(g.reason)), 'konflik comment vs pemilik batch');
    // Budi hanya dari comment cocoknya, bukan konflik CONFLICT1.
    const budi = merge.bySeller.month.find(r => r.agentId === 2);
    assert.equal(budi.amount, 300000);
    assert.equal(merge.attribution.month.residual, 0);
    assert.equal(merge.attribution.month.residualCount, 0);
    assert.equal(merge.attribution.month.unmatched.amount,
      unmatched.reduce((a, g) => a + g.amount, 0));
  });

test('omzet bersih satu angka: merge = laporan = dashboard, reversal sekali',
  { skip: !DatabaseSync }, () => {
    const { db, reports } = fixture();
    const merge = v.mergeVoucherOmzet(db, reports, { routerId: 1 });
    const report = v.buildVoucherSalesReport(db, reports, {
      routerId: 1, year: NOW.year, month: NOW.month });
    const dash = fin.getAdminDashboardFinance(db, merge);
    // Tercatat bersih: 500+100-30+20 seller + 50+40-40 publik = 640rb.
    assert.equal(merge.month.recorded.amount, 640000);
    assert.equal(report.total.amount, merge.month.amount);
    assert.equal(report.total.count, merge.month.count);
    assert.equal(dash.omzet.voucher.month.amount, merge.month.amount);
    assert.equal(dash.omzet.voucher.month.count, merge.month.count);
    assert.equal(report.reconciliation.residual, 0);
    assert.equal(report.attribution.residual, 0);
    assert.equal(report.reversals.count, 2);
    assert.equal(report.reversals.amount, 70000);
    // Seller teratas Dashboard ada persis di tabel Laporan.
    const topDash = dash.omzet.sellerRankingMonth.rows[0];
    const topReport = report.bySeller[0];
    assert.equal(topDash.name, 'Seller tidak tercatat');
    assert.equal(topReport.name, topDash.name);
    assert.equal(topReport.amount, topDash.amount);
    assert.equal(topReport.agentId, null);
    assert.equal(dash.omzet.sellerRankingMonth.totalAmount,
      report.bySeller.reduce((a, r) => a + r.amount, 0));
    // Jumlah baris seller + bukan seller = total kartu.
    const nonSeller = report.bySource
      .filter(x => !x.source.startsWith('seller-'))
      .reduce((a, x) => a + x.amount, 0);
    assert.equal(report.bySeller.reduce((a, r) => a + r.amount, 0)
      + nonSeller, report.total.amount);
  });

test('stok: kelompok comment + batch Billing vs pengguna MikroTik tertutup',
  { skip: !DatabaseSync }, () => {
    const { db } = fixture();
    const users = [];
    for (let i = 0; i < 4079; i++) {
      users.push({
        name: i < 5 ? `BATCHCODE${i + 1}` : `MIKH${i}`,
        profile: '7-Jam', uptime: '0s',
        comment: i < 4000
          ? `vc-${330 + (i % 10)}-01.01.26-Adhar 7h`
          : (i < 4050 ? 'jan/02/2026 10:00:00' : '')
      });
    }
    const stock = v.summarizeHotspotStock(users, [], []);
    assert.equal(stock.total, 4079);
    assert.equal(stock.commentReconciliation.residual, 0);
    assert.equal(stock.commentReconciliation.groupedTotal, 4079);
    assert.equal(stock.commentReconciliation.batchGroups, 10);
    const { batchStockReconciliation } =
      require('../services/voucherOmzetService');
    const rec = batchStockReconciliation(users, 1, db);
    assert.equal(rec.dbBatches, 5);
    assert.equal(rec.mikrotikUsers, 4079);
    assert.equal(rec.mikrotikInDbBatch, 5);
    assert.equal(rec.mikrotikNotInDbBatch, 4074);
    assert.equal(rec.mikrotikInDbBatch + rec.mikrotikNotInDbBatch, 4079);
    assert.equal(rec.residual, 0);
  });

test('saldo: tercatat vs ledger terakhir + jejak putus + tanpa riwayat',
  { skip: !DatabaseSync }, () => {
    const { db } = fixture();
    const rec = sellerBalanceReconciliation(db);
    const selisih = rec.sellers.find(x => x.agentId === 5);
    assert.equal(selisih.balance, 90000);
    assert.equal(selisih.ledgerBalance, 32000);
    assert.equal(selisih.difference, 58000);
    assert.equal(selisih.chainBreaks, 1);
    assert.equal(selisih.status, 'selisih');
    const tanpa = rec.sellers.find(x => x.agentId === 6);
    assert.equal(tanpa.status, 'tanpa-riwayat');
    assert.equal(tanpa.ledgerBalance, null);
    assert.ok(rec.mismatchedCount >= 2);
    const one = sellerBalanceReconciliation(db, 5);
    assert.equal(one.seller.difference, 58000);
  });

test('permukaan: API unmatched transaksi, web dekomposisi+saldo, kasir masker',
  () => {
    const api = read('routes/customerAPI.js');
    assert.match(api, /groupCount: unmatchedItems\.length/);
    assert.match(api, /count: unmatchedItems\.reduce/);
    assert.match(api, /balanceReconciliation/);
    assert.match(api, /stockReconciliation/);
    const view = read('views/admin/agent_reports.ejs');
    assert.match(view, /Dekomposisi Omzet/);
    assert.match(view, /belum cocok seller \(dirinci di bawah, tidak ditebak\)/);
    assert.match(view, /saldo ledger terakhir/);
    assert.match(view, /Seller tidak tercatat|agents terhapus/);
    const vouchers = read('views/admin/vouchers.ejs');
    assert.match(vouchers, /Rekonsiliasi kode persis/);
    assert.match(vouchers, /di luar batch Billing/);
    const admin = read('routes/adminPortal.js');
    assert.match(admin, /sellerName: null, comment: ''/);
    assert.match(admin, /buildAgentReportCsv/);
    assert.match(read('utils/voucherReportExport.js'), /BELUM COCOK SELLER \(rincian nama di comment/);
  });
