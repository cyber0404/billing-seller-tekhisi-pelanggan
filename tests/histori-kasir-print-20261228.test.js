'use strict';
/* Histori Pembayaran APK: admin terbaca, kasir kosong hingga
   tidak bisa cetak ulang struk. Akar: filter kasir endpoint
   paid-invoices hanya cocok nama/username polos, padahal jalur
   bayar APK mencatat paid_by_name "Kasir Cindy (@cindy)".
   Kasir tetap hanya riwayatnya sendiri (kasir lain/admin/QRIS
   tidak bocor), definisi sama Laporan Kasir.
   Jalankan: node --test tests/histori-kasir-print-20261228.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const match = require('../utils/invoiceDisplay');

const root = path.join(__dirname, '..');
const kasir = [
  { id: 1, name: 'Cindy', username: 'cindy' },
  { id: 2, name: 'Budi', username: 'budi' }
];

function seedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount INTEGER,
    status TEXT, paid_by_name TEXT)`);
  const rows = [
    [1222, 180000, 'paid', 'Kasir Cindy (@cindy)'],
    [1206, 180000, 'paid', 'Kasir Cindy (@cindy)'],
    [3, 180000, 'lunas', 'Kasir Cindy'],
    [4, 180000, 'paid', 'Cindy'],
    [5, 180000, 'paid', 'Kasir Budi (@budi)'],
    [6, 180000, 'paid', 'Admin'],
    [7, 180000, 'paid', 'QRIS'],
    [8, 180000, 'unpaid', 'Kasir Cindy (@cindy)']
  ];
  const ins = db.prepare('INSERT INTO invoices VALUES (?,?,?,?)');
  for (const r of rows) ins.run(...r);
  return db;
}

test('kasir Cindy: label APK Kasir Cindy (@cindy) terbaca, punya kasir lain tidak', () => {
  const db = seedDb();
  const actor = match.cashierActorMatchSql('i.paid_by_name',
    match.cashierReportMatch(kasir, kasir[0]));
  const ids = db.prepare(`SELECT i.id FROM invoices i
    WHERE LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')
    AND ${actor.sql} ORDER BY i.id`).all(...actor.params)
    .map((r) => Number(r.id));
  assert.deepEqual(ids, [3, 4, 1206, 1222]);
  db.close();
});

test('endpoint paid-invoices memakai definisi Laporan Kasir, bukan nama polos', () => {
  const api = fs.readFileSync(
    path.join(root, 'routes', 'customerAPI.js'), 'utf8');
  const route = api.slice(api.indexOf("router.get('/app/admin/paid-invoices'"));
  const body = route.slice(0, route.indexOf('// Admin: Isolir'));
  assert.ok(body.includes('cashierReportMatch(allCashiers, selectedCashier)'));
  assert.ok(body.includes("cashierActorMatchSql(\n        'i.paid_by_name'"));
  assert.ok(!body.includes("IN (?, ?)"));
  // Daftar + total memakai where yang sama (angka tidak beda).
  assert.ok(body.includes('cashierWhere + searchWhere'));
});

test('APK kasir: tab Riwayat + tombol cetak ulang struk Bluetooth ada', () => {
  const main = fs.readFileSync(path.join(root, 'android-app', 'app',
    'src', 'main', 'java', 'net', 'gobes', 'billing', 'ui', 'main',
    'MainActivity.kt'), 'utf8');
  assert.ok(main.includes(
    'SessionManager.PORTAL_ADMIN, SessionManager.PORTAL_CASHIER'));
  assert.ok(main.includes('AdminPaidHistoryFragment()'));
  const hist = fs.readFileSync(path.join(root, 'android-app', 'app',
    'src', 'main', 'java', 'net', 'gobes', 'billing', 'ui', 'admin',
    'AdminPaidHistoryFragment.kt'), 'utf8');
  assert.ok(hist.includes('Cetak Ulang Struk (Bluetooth)'));
  assert.ok(hist.includes('/api/customer/app/admin/paid-invoices'));
  assert.ok(hist.includes('BluetoothPrinterHelper.printInvoiceReceipt'));
});

test('Bayar & Cetak: periode APK 1/2027 cocok struk server Januari 2027', () => {
  const jsonRows = fs.readFileSync(path.join(root, 'android-app', 'app',
    'src', 'main', 'java', 'net', 'gobes', 'billing', 'util',
    'JsonRows.kt'), 'utf8');
  // Akar: dulu teks periode dibandingkan persis ("1/2027" vs
  // "Januari 2027") sehingga hasil lunas selalu ditolak APK,
  // struk tidak dicetak, kunci idempotency tidak dilepas.
  assert.ok(jsonRows.includes('fun parsePeriod'));
  assert.ok(jsonRows.includes('"januari", "februari"'));
  assert.ok(jsonRows.includes('strictLong(receipt, "periodMonth")'));
  assert.ok(!jsonRows.includes(
    'norm(clean(receipt, "period")) != norm(period)'));
  // Server memang mengirim label nama bulan + numerik.
  const policy = fs.readFileSync(
    path.join(root, 'utils', 'moneyRolePolicy.js'), 'utf8');
  assert.ok(policy.includes("names[m - 1] + ' ' + y"));
  const api = fs.readFileSync(
    path.join(root, 'routes', 'customerAPI.js'), 'utf8');
  assert.ok(api.includes('period: moneyPolicy.periodLabel('));
  assert.ok(api.includes('periodMonth: inv.period_month'));
});

test('Bayar & Cetak + histori: printer belum terpilih bisa dipilih langsung', () => {
  for (const f of ['AdminBillingFragment.kt',
    'AdminPaidHistoryFragment.kt']) {
    const kt = fs.readFileSync(path.join(root, 'android-app', 'app',
      'src', 'main', 'java', 'net', 'gobes', 'billing', 'ui',
      'admin', f), 'utf8');
    assert.ok(kt.includes('BluetoothPrinterHelper.getPairedPrinters()'), f);
    assert.ok(kt.includes('session.setPrinter('), f);
    assert.ok(!kt.includes(
      'Pilih printer Bluetooth di menu Pengaturan terlebih dahulu'), f);
  }
});
