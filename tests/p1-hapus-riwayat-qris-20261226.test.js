'use strict';
/* P1 2026-12-26: hapus permanen pelanggan yang pernah diterbitkan QRIS
   (penerima BC28) selalu ditolak karena qris_amount_history.customer_id
   tidak dikenal jalur hapus. Riwayat itu harus ikut dibersihkan dalam
   transaksi yang sama dan nominalnya masuk karantina
   unique_amount_quarantine (mekanisme uniqueCodeService) agar QR lama
   yang dibayar terlambat tidak mengkredit pelanggan lain. Penahan lain
   (saldo, bukti bayar pending, relasi tak dikenal) tetap memblokir.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/p1-hapus-riwayat-qris-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const svc = require('../services/customerPermanentDeleteService');

const DAY = 24 * 60 * 60 * 1000;

function fixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
      pppoe_username TEXT, hotspot_username TEXT, router_id INTEGER,
      package_id INTEGER, status TEXT, area TEXT, address TEXT,
      balance REAL DEFAULT 0, password TEXT, nik TEXT, birth_date TEXT,
      created_at TEXT);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER
      REFERENCES customers(id) ON DELETE CASCADE, period_month INT,
      period_year INT, amount REAL, status TEXT, paid_at TEXT,
      created_at TEXT, proof_url TEXT, proof_status TEXT,
      qris_unique_code INTEGER, qris_amount_unique INTEGER);
    CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY,
      customer_id INTEGER, amount REAL, status TEXT, proof_url TEXT,
      proof_status TEXT);
    -- Skema persis uniqueCodeService.ensureQrisHistoryTable.
    CREATE TABLE qris_amount_history (
      amount INTEGER NOT NULL,
      invoice_id INTEGER NOT NULL,
      customer_id INTEGER NOT NULL DEFAULT 0,
      unique_code INTEGER NOT NULL,
      snapshot_ids TEXT NOT NULL DEFAULT '[]',
      snapshot_total INTEGER NOT NULL,
      issued_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY (amount, invoice_id)
    );
  `);
  return db;
}
function addCustomer(db, over = {}) {
  const c = { id: 1, name: 'Budi Santoso', phone: '081234567890',
    pppoe_username: 'budi-pppoe', router_id: 7, package_id: 2,
    status: 'inactive', balance: 0, password: 'rahasia-pppoe',
    nik: '3201234567890001', birth_date: '1990-01-01', ...over };
  db.prepare(`INSERT INTO customers (id,name,phone,pppoe_username,router_id,
    package_id,status,balance,password,nik,birth_date)
    VALUES (@id,@name,@phone,@pppoe_username,@router_id,@package_id,
    @status,@balance,@password,@nik,@birth_date)`).run(c);
  return c;
}
function addHistory(db, { amount, invoiceId, customerId, expiresAtMs }) {
  db.prepare(`INSERT INTO qris_amount_history
    (amount, invoice_id, customer_id, unique_code, snapshot_ids,
     snapshot_total, issued_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(amount, invoiceId, customerId, amount - 150000,
      JSON.stringify([invoiceId]), 150000, Date.now(), expiresAtMs);
}
const okMt = async () => ({ found: true, removed: true, sessionsRemoved: 1 });
function quarantineUntil(db, amount) {
  const t = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='unique_amount_quarantine'").get();
  if (!t) return null;
  const row = db.prepare(
    'SELECT quarantined_until_ms FROM unique_amount_quarantine WHERE amount = ?').get(amount);
  return row ? Number(row.quarantined_until_ms) : null;
}

test('pelanggan berriwayat QRIS bisa dihapus, nominal masuk karantina s.d. akhir masa riwayat', async () => {
  const db = fixture(); addCustomer(db);
  addCustomer(db, { id: 2, name: 'Siti Lain', pppoe_username: 'siti-pppoe' });
  const now = Date.now();
  // Tagihan BC28 + QR aktifnya, riwayat nominalnya berlaku 40 hari lagi.
  db.prepare(`INSERT INTO invoices (id,customer_id,period_month,period_year,
    amount,status,qris_unique_code,qris_amount_unique)
    VALUES (10,1,1,2027,150000,'unpaid',123,150123)`).run();
  addHistory(db, { amount: 150123, invoiceId: 10, customerId: 1, expiresAtMs: now + 40 * DAY });
  // Baris riwayat lama customer_id=0 yang anchor-nya tagihan pelanggan ini.
  addHistory(db, { amount: 150124, invoiceId: 10, customerId: 0, expiresAtMs: now + 20 * DAY });
  // Riwayat pelanggan lain tidak boleh disentuh.
  db.prepare(`INSERT INTO invoices (id,customer_id,amount,status) VALUES (20,2,150000,'unpaid')`).run();
  addHistory(db, { amount: 150125, invoiceId: 20, customerId: 2, expiresAtMs: now + 40 * DAY });

  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', actor: 'Cyber', deleteSecretVerified: okMt });
  assert.equal(out.deleted, true);
  assert.equal(out.counts.qris_amount_history, 1);
  assert.equal(out.counts.qris_amounts_quarantined, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers WHERE id=1').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers WHERE id=2').get().n, 1);
  // Riwayat pelanggan terhapus bersih (termasuk baris customer_id=0
  // miliknya), riwayat pelanggan lain utuh.
  assert.deepEqual(
    db.prepare('SELECT amount, customer_id FROM qris_amount_history ORDER BY amount').all(),
    [{ amount: 150125, customer_id: 2 }]);
  // Nominal tidak bebas dipakai ulang seketika: karantina allocator
  // (unique_amount_quarantine) berlaku sampai akhir masa riwayat,
  // bukan cuma karantina pembebasan 3 hari.
  const until123 = quarantineUntil(db, 150123);
  assert.ok(until123 >= now + 40 * DAY - 5000, 'karantina 150123 s.d. akhir riwayat');
  assert.ok(until123 > Date.now() + 3 * DAY, 'lebih lama dari karantina 3 hari');
  const until124 = quarantineUntil(db, 150124);
  assert.ok(until124 >= now + 20 * DAY - 5000, 'karantina 150124 s.d. akhir riwayat');
  assert.equal(quarantineUntil(db, 150125), null, 'nominal pelanggan lain tidak dikarantina');
  // Arsip khusus admin utuh (Imam 2026-12-27).
  const arch = db.prepare('SELECT * FROM deleted_customers_archive').get();
  assert.equal(arch.status, 'deleted');
  assert.ok(arch.snapshot_json.includes('rahasia-pppoe'));
  assert.ok(arch.snapshot_json.includes('3201234567890001'));
  assert.ok(arch.snapshot_json.includes('081234567890'));
  db.close();
});

test('riwayat QRIS sudah kedaluwarsa: tetap karantina pembebasan 3 hari', async () => {
  const db = fixture(); addCustomer(db);
  const now = Date.now();
  db.prepare(`INSERT INTO invoices (id,customer_id,amount,status) VALUES (10,1,150000,'paid')`).run();
  addHistory(db, { amount: 150123, invoiceId: 10, customerId: 1, expiresAtMs: now - DAY });
  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt });
  assert.equal(out.deleted, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM qris_amount_history').get().n, 0);
  const until = quarantineUntil(db, 150123);
  assert.ok(until > Date.now() + 2 * DAY && until < Date.now() + 4 * DAY,
    'karantina pembebasan ±3 hari');
  db.close();
});

test('transaksi final gagal: riwayat + karantina ikut batal, ulangi bisa selesai', async () => {
  const db = fixture(); addCustomer(db);
  db.prepare(`INSERT INTO invoices (id,customer_id,amount,status,
    qris_unique_code,qris_amount_unique) VALUES (10,1,150000,'unpaid',123,150123)`).run();
  addHistory(db, { amount: 150123, invoiceId: 10, customerId: 1,
    expiresAtMs: Date.now() + 40 * DAY });
  await assert.rejects(svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt,
    audit: () => { throw new Error('Audit gagal dicatat'); } }),
    /SUDAH terhapus/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers WHERE id=1').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM qris_amount_history').get().n, 1,
    'riwayat tidak terhapus saat transaksi batal');
  assert.equal(quarantineUntil(db, 150123), null,
    'karantina tidak tertinggal saat transaksi batal');
  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso',
    deleteSecretVerified: async () => ({ found: false, removed: false, alreadyAbsent: true, sessionsRemoved: 0 }),
    audit: () => {} });
  assert.equal(out.deleted, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM qris_amount_history').get().n, 0);
  assert.ok(quarantineUntil(db, 150123) > Date.now() + 3 * DAY);
  db.close();
});

test('penahan saldo / bukti pending / relasi tak dikenal tetap memblokir walau ada riwayat QRIS', async () => {
  const cases = [
    ['saldo bukan nol', (db) => db.prepare('UPDATE customers SET balance=5000').run()],
    ['bukti bayar pending', (db) => db.prepare(
      "UPDATE invoices SET proof_url='/uploads/payment_proofs/uji.jpg', proof_status='pending' WHERE id=10").run()],
    ['topup pending', (db) => db.prepare(
      "INSERT INTO customer_topup_requests (id,customer_id,amount,status) VALUES (1,1,50000,'pending')").run()],
    ['relasi tak dikenal sungguhan', (db) => {
      db.exec('CREATE TABLE mystery_rel (id INTEGER PRIMARY KEY, customer_id INTEGER)');
      db.prepare('INSERT INTO mystery_rel VALUES (1,1)').run();
    }],
  ];
  for (const [label, setup] of cases) {
    const db = fixture(); addCustomer(db);
    db.prepare(`INSERT INTO invoices (id,customer_id,amount,status,
      qris_unique_code,qris_amount_unique) VALUES (10,1,150000,'unpaid',123,150123)`).run();
    addHistory(db, { amount: 150123, invoiceId: 10, customerId: 1,
      expiresAtMs: Date.now() + 40 * DAY });
    setup(db);
    let mtCalls = 0;
    await assert.rejects(
      svc.deleteCustomerPermanent({ db, id: 1, confirmName: 'Budi Santoso',
        deleteSecretVerified: async () => { mtCalls += 1; return okMt(); } }),
      /.+/, label);
    assert.equal(mtCalls, 0, label + ': MikroTik tidak disentuh');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM customers WHERE id=1').get().n, 1,
      label + ': pelanggan utuh');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM qris_amount_history').get().n, 1,
      label + ': riwayat QRIS utuh');
    assert.equal(quarantineUntil(db, 150123), null,
      label + ': nominal tidak dikarantina saat hapus ditolak');
    db.close();
  }
});
