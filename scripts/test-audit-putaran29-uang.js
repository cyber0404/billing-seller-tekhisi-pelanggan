'use strict';
/** Audit putaran 29 kelompok UANG:
 * 1) Promo multi-bulan: payInvoicesForCustomerMonths membaca
 *    pelanggan sekali sebelum transaksi lalu memakai objek yang
 *    sama untuk semua bulan — promo_cycles_used di memori basi,
 *    jadi SEMUA bulan kena harga promo walau kuota siklus promo
 *    cuma sisa 1 (counter DB naik melewati kuota). Perbaikan:
 *    baca ulang pelanggan di dalam transaksi tiap bulan +
 *    perbarui counter di memori sesudah bump. Sapu kelas sama:
 *    generateMonthlyInvoices + generateInvoiceForCustomer
 *    membaca counter segar di dalam transaksi.
 * 2) Cleanup expiry UTC vs NOW_LOCAL: created_at tersimpan
 *    NOW_LOCAL (WIB), tetapi cleanupExpiredPendingOrders
 *    membandingkan created_at < datetime('now','-2 hours')
 *    (UTC) — ambang 7 jam lebih tua, pesanan 2 jam baru
 *    kedaluwarsa sesudah 9 jam. Samakan ke
 *    datetime((NOW_LOCAL()),'-2 hours') untuk voucher/topup/
 *    donasi. Sapu kelas sama: cleanup+insert topup API
 *    (customerAPI) yang memakai 'localtime' OS (bisa UTC di
 *    STB) disamakan ke NOW_LOCAL seperti web/uniqueCode.
 *    payment_expires_at voucher/topup pelanggan format ISO UTC
 *    tetap dibandingkan nowIso (tidak diubah).
 * Lokal saja: DB in-memory, fixture, tanpa jaringan/WA/
 * pembayaran asli/gateway/build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory, NOW_LOCAL tetap 2026-12-24 19:00 WIB ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
rawDb.exec(`
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT,
    price INTEGER DEFAULT 0, promo_price INTEGER,
    promo_cycles INTEGER DEFAULT 0,
    prorate_first_invoice INTEGER DEFAULT 0,
    use_ppn INTEGER DEFAULT 0, ppn_percentage REAL DEFAULT 11,
    use_uso INTEGER DEFAULT 0, uso_percentage REAL DEFAULT 1.75,
    billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
    phone TEXT DEFAULT '', package_id INTEGER,
    status TEXT DEFAULT 'active',
    promo_cycles_used INTEGER DEFAULT 0,
    install_date TEXT, expired_at TEXT);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, period_month INTEGER, period_year INTEGER,
    amount INTEGER DEFAULT 0, notes TEXT DEFAULT '',
    status TEXT DEFAULT 'unpaid', paid_at TEXT,
    paid_by_name TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT,
    created_at TEXT DEFAULT (NOW_LOCAL()));
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY,
    profile_name TEXT DEFAULT 'Paket', price INTEGER DEFAULT 0,
    buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    payment_expires_at TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY,
    customer_id INTEGER, amount INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending', payment_expires_at TEXT,
    proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY,
    donor_name TEXT DEFAULT '', donor_phone TEXT DEFAULT '',
    amount INTEGER DEFAULT 0, qris_amount_unique INTEGER,
    qris_unique_code INTEGER, status TEXT DEFAULT 'pending',
    created_at TEXT, updated_at TEXT);
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY,
    agent_id INTEGER, amount INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending', payment_expires_at TEXT,
    payment_payload TEXT, created_at TEXT, updated_at TEXT);
  INSERT INTO packages (id, name, price, promo_price, promo_cycles)
    VALUES (1, 'Paket Promo', 100000, 50000, 2),
           (2, 'Paket Promo1', 100000, 50000, 1);
`);
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { rawDb.exec('ROLLBACK'); throw e; }
  },
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) {
      t[k] = () => ({ sent: true, success: true, rupiah: (v) => 'Rp ' + v });
    }
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request) {
  if (/config\/database$/.test(request)) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) {
    return { getCurrentDateInTimezone: () => new Date('2026-12-24T19:00:00'),
      getSetting: (k, d) => d };
  }
  if (/auditTrailService$/.test(request)) return { logAuditTrail() {} };
  if (/(paymentNotifyService|techWaNotifyService|customerService|soundboxService)$/.test(request)) {
    return genericStub;
  }
  return origLoad.apply(this, arguments);
};

const billing = require('../services/billingService');
const uniqueCode = require('../services/uniqueCodeService');
const q = (sql, ...a) => rawDb.prepare(sql).all(...a);
const one = (sql, ...a) => rawDb.prepare(sql).get(...a);

// ===== 1a. Promo multi-bulan: kuota sisa 1, bayar 3 bulan =====
rawDb.exec(`INSERT INTO customers (id, name, package_id, promo_cycles_used)
  VALUES (1, 'SisaSatu', 1, 1)`);
let sum = billing.payInvoicesForCustomerMonths(1, 2026, [1, 2, 3], 'Admin', '');
eq(sum.paidInvoices.map((p) => p.amount), [50000, 100000, 100000],
  'promo29: sisa kuota 1 -> hanya bulan pertama harga promo');
eq(sum.totalAmount, 250000, 'promo29: total multi-bulan benar');
eq(one('SELECT promo_cycles_used AS u FROM customers WHERE id=1').u, 2,
  'promo29: counter berhenti di kuota (2), tidak tembus');
eq(q('SELECT amount, notes FROM invoices WHERE customer_id=1 ORDER BY period_month')
  .map((r) => [r.amount, /Promo siklus/.test(r.notes)]),
  [[50000, true], [100000, false], [100000, false]],
  'promo29: catatan siklus hanya di bulan promo');
ok(q("SELECT notes FROM invoices WHERE customer_id=1 AND period_month=1")[0]
  .notes.includes('Promo siklus 2/2'),
  'promo29: label siklus 2/2 (bukan basi 2/2 di semua bulan)');

// ===== 1b. Kuota penuh 2, bayar 3 bulan sekaligus =====
rawDb.exec(`INSERT INTO customers (id, name, package_id, promo_cycles_used)
  VALUES (2, 'KuotaDua', 1, 0)`);
sum = billing.payInvoicesForCustomerMonths(2, 2026, [3, 1, 2], 'Admin', '');
eq(sum.paidInvoices.map((p) => [p.month, p.amount]),
  [[1, 50000], [2, 50000], [3, 100000]],
  'promo29: kuota 2 -> dua bulan promo lalu harga normal');
eq(one('SELECT promo_cycles_used AS u FROM customers WHERE id=2').u, 2,
  'promo29: counter kuota dua berhenti di 2');
eq(q('SELECT notes FROM invoices WHERE customer_id=2 ORDER BY period_month')
  .map((r) => (r.notes.match(/Promo siklus \d+\/2/) || ['-'])[0]),
  ['Promo siklus 1/2', 'Promo siklus 2/2', '-'],
  'promo29: label siklus naik 1/2 lalu 2/2, bulan ketiga tanpa promo');

// ===== 1c. Bulan yang sudah lunas dilewati, sisa bulan tetap benar =====
rawDb.exec(`INSERT INTO customers (id, name, package_id, promo_cycles_used)
  VALUES (3, 'SebagianLunas', 2, 0);
  INSERT INTO invoices (customer_id, period_month, period_year, amount, status)
  VALUES (3, 1, 2026, 50000, 'paid')`);
sum = billing.payInvoicesForCustomerMonths(3, 2026, [1, 2, 3], 'Admin', '');
eq(sum.alreadyPaidMonths, [1], 'promo29: bulan lunas dilewati');
eq(sum.paidInvoices.map((p) => p.amount), [50000, 100000],
  'promo29: sesudah bulan lunas, promo hanya sekali lalu normal');
eq(one('SELECT promo_cycles_used AS u FROM customers WHERE id=3').u, 1,
  'promo29: counter tidak naik untuk bulan yang sudah lunas');

// ===== 1d. Generate per pelanggan berurutan: promo tidak bocor =====
rawDb.exec(`INSERT INTO customers (id, name, package_id, promo_cycles_used)
  VALUES (4, 'GenerateSatu', 2, 0)`);
billing.generateInvoiceForCustomer(4, 1, 2026);
billing.generateInvoiceForCustomer(4, 2, 2026);
eq(q('SELECT amount FROM invoices WHERE customer_id=4 ORDER BY period_month')
  .map((r) => r.amount), [50000, 100000],
  'promo29: generate berurutan promo sekali lalu normal');
eq(one('SELECT promo_cycles_used AS u FROM customers WHERE id=4').u, 1,
  'promo29: counter generate berhenti di kuota 1');

// ===== 1e. Generate massal dua bulan berurutan =====
rawDb.exec(`INSERT INTO customers (id, name, package_id, promo_cycles_used)
  VALUES (5, 'Massal', 2, 0)`);
billing.generateMonthlyInvoices(5, 2026);
billing.generateMonthlyInvoices(6, 2026);
eq(q('SELECT amount FROM invoices WHERE customer_id=5 ORDER BY period_month')
  .map((r) => r.amount), [50000, 100000],
  'promo29: generate massal promo sekali lalu normal');

// Sumber: baca ulang di dalam transaksi multi-bulan.
const billSrc = read('services/billingService.js');
const payMonthsSrc = billSrc.slice(
  billSrc.indexOf('function payInvoicesForCustomerMonths'),
  billSrc.indexOf('function getPaidMonthsForCustomerYear'));
ok(/const run = db\.transaction/.test(payMonthsSrc) &&
   payMonthsSrc.indexOf('db.transaction') <
     payMonthsSrc.lastIndexOf("SELECT * FROM customers WHERE id=?"),
  'promo29: pelanggan dibaca ulang DI DALAM transaksi multi-bulan');
ok(payMonthsSrc.includes('customer.promo_cycles_used'),
  'promo29: counter memori diperbarui sesudah bump');

// ===== 2. Cleanup expiry NOW_LOCAL (ambang 17:00 WIB) =====
// created_at NOW_LOCAL: 16:59:59 = umur >2 jam -> expired.
// 17:00:00 persis belum (< ketat), 18:30 masih segar.
rawDb.exec(`
  INSERT INTO public_voucher_orders (id, price, buyer_phone, status, created_at)
    VALUES (1, 10000, '081', 'pending', '2026-12-24 16:59:59'),
           (2, 10000, '081', 'pending', '2026-12-24 17:00:00'),
           (3, 10000, '081', 'pending', '2026-12-24 18:30:00'),
           (4, 10000, '081', 'paid',    '2026-12-24 10:00:00');
  INSERT INTO public_voucher_orders (id, price, buyer_phone, status, created_at, payment_expires_at)
    VALUES (5, 10000, '081', 'pending', '2026-12-24 18:59:00', '2020-01-01T00:00:00.000Z'),
           (6, 10000, '081', 'pending', '2026-12-24 18:59:00', '2999-01-01T00:00:00.000Z');
  INSERT INTO customer_topup_requests (id, customer_id, amount, status, created_at)
    VALUES (1, 1, 50000, 'pending', '2026-12-24 16:00:00'),
           (2, 1, 50000, 'pending', '2026-12-24 17:00:01'),
           (3, 1, 50000, 'paid',    '2026-12-24 10:00:00');
  INSERT INTO customer_topup_requests (id, customer_id, amount, status, created_at, payment_expires_at)
    VALUES (4, 1, 50000, 'pending', '2026-12-24 18:59:00', '2020-01-01T00:00:00.000Z'),
           (5, 1, 50000, 'pending', '2026-12-24 18:59:00', '2999-01-01T00:00:00.000Z');
  INSERT INTO public_donation_orders (id, donor_phone, amount, status, created_at)
    VALUES (1, '081', 25000, 'pending', '2026-12-24 16:59:59'),
           (2, '081', 25000, 'pending', '2026-12-24 17:30:00'),
           (3, '081', 25000, 'paid',    '2026-12-24 10:00:00');
  INSERT INTO agent_topup_requests (id, agent_id, amount, status, created_at)
    VALUES (1, 1, 50000, 'pending', '2026-12-17 18:59:59'),
           (2, 1, 50000, 'pending', '2026-12-18 19:00:00');
`);
const res = uniqueCode.cleanupExpiredPendingOrders();
eq(q('SELECT id, status FROM public_voucher_orders ORDER BY id')
  .map((r) => r.status),
  ['expired', 'pending', 'pending', 'paid', 'expired', 'pending'],
  'expiry29: voucher >2 jam lokal expired, batas/segar/paid aman, ISO lewat expired');
eq(q('SELECT id, status FROM customer_topup_requests ORDER BY id')
  .map((r) => r.status),
  ['expired', 'pending', 'paid', 'expired', 'pending'],
  'expiry29: topup >2 jam lokal expired, segar/paid/ISO masa depan aman');
eq(q('SELECT id, status FROM public_donation_orders ORDER BY id')
  .map((r) => r.status),
  ['expired', 'pending', 'paid'],
  'expiry29: donasi >2 jam lokal expired, segar/paid aman');
eq(q('SELECT id, status FROM agent_topup_requests ORDER BY id')
  .map((r) => r.status),
  ['expired', 'pending'],
  'expiry29: topup seller >7 hari lokal expired, segar aman');
eq([res.expiredVouchers, res.expiredTopups, res.expiredDonations,
    res.expiredAgentTopups], [2, 2, 1, 1],
  'expiry29: hitungan cleanup jujur per tabel');
eq(one('SELECT updated_at AS u FROM public_voucher_orders WHERE id=1').u,
  '2026-12-24 19:00:00', 'expiry29: updated_at NOW_LOCAL');

// Sumber: tidak ada lagi ambang UTC untuk created_at lokal.
const uniqSrc = read('services/uniqueCodeService.js');
ok(!uniqSrc.includes("datetime('now', '-2 hours')"),
  'expiry29: uniqueCode tanpa datetime UTC -2 jam');
ok((uniqSrc.match(/datetime\(\(NOW_LOCAL\(\)\), '-2 hours'\)/g) || []).length >= 6,
  'expiry29: voucher/topup/donasi SELECT+UPDATE semua NOW_LOCAL -2 jam');

// Sapu topup API: cleanup/insert/update tidak lagi localtime OS.
const apiSrc = read('routes/customerAPI.js');
ok(!/customer_topup_requests[\s\S]{0,200}datetime\('now', 'localtime'/.test(apiSrc),
  'expiry29: cleanup topup pelanggan API NOW_LOCAL, bukan localtime OS');
ok(!/agent_topup_requests[\s\S]{0,300}datetime\('now', 'localtime'/.test(apiSrc),
  'expiry29: cleanup topup seller API NOW_LOCAL, bukan localtime OS');
ok(!apiSrc.includes("VALUES (?, ?, 'pending', ?, ?, datetime('now', 'localtime')"),
  'expiry29: insert topup seller API created_at NOW_LOCAL');
ok(!apiSrc.includes("updated_at=datetime('now', 'localtime')\n      WHERE id=?"),
  'expiry29: update topup seller API updated_at NOW_LOCAL');

console.log(`\nSEMUA LULUS audit putaran29 uang (${n} pemeriksaan)`);
