'use strict';
/* Hapus pelanggan permanen (keputusan Imam 2026-12-25).
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/hapus-pelanggan-permanen.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const svc = require('../services/customerPermanentDeleteService');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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
      created_at TEXT, proof_url TEXT, proof_status TEXT);
    CREATE TABLE collector_payment_requests (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,
      status TEXT);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER
      REFERENCES customers(id) ON DELETE CASCADE, status TEXT);
    CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY,
      customer_id INTEGER, amount REAL, status TEXT, proof_url TEXT, proof_status TEXT);
    CREATE TABLE customer_usage (id INTEGER PRIMARY KEY, customer_id INTEGER);
    CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL);
    CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY,
      assigned_to_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE voucher_ap_profiles (id INTEGER PRIMARY KEY, secret_name TEXT);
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
const okMt = async () => ({ found: true, removed: true, sessionsRemoved: 1 });

test('nama salah / saldo / pending / stok / duplikat / AP memblokir sebelum MikroTik', async () => {
  const cases = [
    ['nama salah', (db) => {}, 'Budi Lain'],
    ['saldo bukan nol', (db) => db.prepare('UPDATE customers SET balance=5000').run(), 'Budi Santoso'],
    ['topup pending', (db) => db.prepare("INSERT INTO customer_topup_requests (id,customer_id,amount,status) VALUES (1,1,50000,'pending')").run(), 'Budi Santoso'],
    ['collector pending', (db) => db.prepare("INSERT INTO collector_payment_requests VALUES (1,1,NULL,'pending')").run(), 'Budi Santoso'],
    ['bukti bayar pending', (db) => db.prepare("INSERT INTO invoices (id,customer_id,amount,status,proof_url,proof_status) VALUES (1,1,100000,'unpaid','/uploads/payment_proofs/uji.jpg','pending')").run(), 'Budi Santoso'],
    ['bukti bayar pending spasi/kapital', (db) => db.prepare("INSERT INTO invoices (id,customer_id,amount,status,proof_url,proof_status) VALUES (1,1,100000,'unpaid','/uploads/payment_proofs/uji.jpg',' Submitted ')").run(), 'Budi Santoso'],
    ['bukti topup pending status berubah', (db) => db.prepare("INSERT INTO customer_topup_requests VALUES (1,1,50000,'cancelled','/uploads/payment_proofs/uji.jpg','pending')").run(), 'Budi Santoso'],
    ['stok terpasang', (db) => db.prepare('INSERT INTO inventory_stock VALUES (1,1)').run(), 'Budi Santoso'],
    ['username duplikat', (db) => addCustomer(db, { id: 2, name: 'Budi Dua' }), 'Budi Santoso'],
    ['secret AP voucher', (db) => db.prepare("INSERT INTO voucher_ap_profiles VALUES (1,'BUDI-PPPOE')").run(), 'Budi Santoso'],
    ['relasi tak dikenal', (db) => { db.exec('CREATE TABLE mystery_rel (id INTEGER PRIMARY KEY, customer_id INTEGER)'); db.prepare('INSERT INTO mystery_rel VALUES (1,1)').run(); }, 'Budi Santoso'],
  ];
  for (const [label, setup, confirmName] of cases) {
    const db = fixture(); addCustomer(db); setup(db);
    let mtCalls = 0;
    await assert.rejects(
      svc.deleteCustomerPermanent({ db, id: 1, confirmName,
        deleteSecretVerified: async () => { mtCalls += 1; return okMt(); } }),
      /.+/, label);
    assert.equal(mtCalls, 0, label + ': MikroTik tidak disentuh');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM customers WHERE id=1').get().n, 1, label + ': pelanggan utuh');
    db.close();
  }
});

test('sukses: secret dihapus, riwayat ikut terhapus, arsip snapshot utuh khusus admin', async () => {
  const db = fixture(); addCustomer(db);
  db.prepare("INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status) VALUES (1,1,12,2026,150000,'paid'),(2,1,1,2027,150000,'unpaid')").run();
  db.prepare("INSERT INTO collector_payment_requests VALUES (1,1,1,'approved')").run();
  db.prepare("INSERT INTO tickets VALUES (1,1,'closed')").run();
  db.prepare("INSERT INTO customer_topup_requests (id,customer_id,amount,status) VALUES (1,1,50000,'paid')").run();
  db.prepare('INSERT INTO customer_usage VALUES (1,1)').run();
  db.prepare('INSERT INTO agent_transactions VALUES (1,1,1)').run();
  let mtArgs = null; let auditInfo = null;
  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: '  budi   SANTOSO ', actor: 'Cyber',
    deleteSecretVerified: async (u, r) => { mtArgs = [u, r]; return okMt(); },
    audit: (txDb, info) => { auditInfo = info; } });
  assert.equal(out.deleted, true);
  assert.deepEqual(mtArgs, ['budi-pppoe', 7]);
  assert.equal(auditInfo.counts.invoices, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tickets').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customer_topup_requests').get().n, 0);
  const agent = db.prepare('SELECT customer_id, invoice_id FROM agent_transactions WHERE id=1').get();
  assert.equal(agent.customer_id, null); assert.equal(agent.invoice_id, null);
  const arch = db.prepare('SELECT * FROM deleted_customers_archive').get();
  assert.equal(arch.status, 'deleted');
  assert.ok(arch.deleted_at);
  const snap = arch.snapshot_json;
  assert.ok(snap.includes('Budi Santoso') && snap.includes('150000'));
  // Imam 2026-12-27: arsip khusus admin utuh.
  assert.ok(snap.includes('rahasia-pppoe'), 'password utuh di arsip admin');
  assert.ok(snap.includes('3201234567890001'), 'NIK utuh di arsip admin');
  assert.ok(snap.includes('1990-01-01'), 'tanggal lahir utuh di arsip admin');
  assert.ok(snap.includes('081234567890'), 'nomor penuh utuh di arsip admin');
  const snapObj = JSON.parse(snap);
  assert.equal(snapObj.customer.phone, '081234567890');
  assert.equal(snapObj.customer.nik, '3201234567890001');
  assert.equal(snapObj.customer.birth_date, '1990-01-01');
  assert.equal(snapObj.customer.password, 'rahasia-pppoe');
  // Klik dobel: sudah terhapus, bukan error membingungkan.
  const again = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt });
  assert.equal(again.alreadyDeleted, true);
  db.close();
});

test('MikroTik gagal: pelanggan + riwayat utuh, arsip mikrotik_failed', async () => {
  const db = fixture(); addCustomer(db);
  db.prepare("INSERT INTO invoices (id,customer_id,amount,status) VALUES (1,1,150000,'paid')").run();
  await assert.rejects(svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso',
    deleteSecretVerified: async () => { throw new Error('MikroTik tidak terhubung'); } }),
    /MikroTik tidak terhubung/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices').get().n, 1);
  assert.equal(db.prepare('SELECT status FROM deleted_customers_archive').get().status, 'mikrotik_failed');
  db.close();
});

test('audit gagal sesudah secret terhapus: DB batal jujur, ulangi bisa selesai', async () => {
  const db = fixture(); addCustomer(db);
  await assert.rejects(svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt,
    audit: () => { throw new Error('Audit gagal dicatat'); } }),
    /SUDAH terhapus/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 1);
  assert.equal(db.prepare('SELECT status FROM deleted_customers_archive').get().status,
    'secret_removed_db_pending');
  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso',
    deleteSecretVerified: async () => ({ found: false, removed: false, alreadyAbsent: true, sessionsRemoved: 0 }),
    audit: () => {} });
  assert.equal(out.deleted, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deleted_customers_archive').get().n, 1,
    'satu arsip, tidak dobel');
  db.close();
});

test('maintenance + username kosong + router tak jelas', async () => {
  let db = fixture(); addCustomer(db);
  await assert.rejects(svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt,
    assertMaintenance: () => { throw new Error('Maintenance aktif'); } }),
    /Maintenance/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 1);
  db.close();

  db = fixture(); addCustomer(db, { pppoe_username: '', router_id: null });
  let mtCalls = 0;
  const out = await svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso',
    deleteSecretVerified: async () => { mtCalls += 1; return okMt(); } });
  assert.equal(out.deleted, true); assert.equal(mtCalls, 0);
  assert.equal(out.mikrotik.skippedNoUsername, true);
  db.close();

  db = fixture(); addCustomer(db, { router_id: null });
  await assert.rejects(svc.deleteCustomerPermanent({ db, id: 1,
    confirmName: 'Budi Santoso', deleteSecretVerified: okMt,
    getEffectiveRouterId: () => null }), /Router pelanggan belum jelas/);
  db.close();
});

test('permukaan web/APK/route: admin saja, ketik nama, jalur lama tetap Nonaktifkan', () => {
  const web = read('views/admin/customers.ejs');
  assert.match(web, /aria-label="Hapus permanen pelanggan"[\s\S]{0,220}onclick="openDeletePermanent/);
  assert.match(web, /_isAdminLogin[\s\S]{0,200}Hapus permanen pelanggan/);
  assert.match(web, /id="deletePermanentConfirmName" name="confirm_name"/);
  assert.match(web, /Riwayat tagihan, tiket, dan top-up ikut terhapus dari laporan/);
  assert.match(web, /aria-label="Nonaktifkan pelanggan"/);

  const portal = read('routes/adminPortal.js');
  assert.match(portal, /customers\\\/\\d\+\\\/\(update\|delete\|delete-permanent\|/);
  assert.match(portal, /router\.post\('\/customers\/:id\/delete-permanent', requireAdminSession, restrictToAdmin/);
  assert.match(portal, /router\.post\('\/customers\/:id\/delete', requireAdminSession/);

  const api = read('routes/customerAPI.js');
  assert.match(api, /router\.post\('\/app\/admin\/customers\/delete-permanent', requireAdminApiAuth, requireAdminOnlyApiAuth/);
  assert.match(api, /router\.post\('\/app\/admin\/customers\/delete', requireAdminApiAuth, requireAdminOnlyApiAuth/);
  assert.match(api, /customerSvc\.deactivateCustomer\(cId\)/);

  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt');
  assert.match(apk, /if \(RoleGuard\.isAdmin\(\)\) \{[\s\S]{0,900}Hapus Permanen/);
  assert.match(apk, /customers\/delete-permanent/);
  assert.match(apk, /put\("confirm_name", confirmName\)/);
  assert.match(apk, /positive\.isEnabled = false/);
  assert.match(apk, /"🚫 Nonaktifkan"/);
  assert.match(apk, /customers\/delete"/);

  const mt = read('services/mikrotikService.js');
  assert.match(mt, /async function deletePppoeSecretVerified/);
  assert.match(mt, /secret PPPoE bernama sama/);
  assert.match(mt, /Sesi aktif PPPoE masih ada/);
  assert.match(mt, /Secret PPPoE masih ada di MikroTik sesudah dihapus/);
});
