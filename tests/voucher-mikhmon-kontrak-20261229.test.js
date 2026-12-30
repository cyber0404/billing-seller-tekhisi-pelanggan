'use strict';
const assert = require('assert');
const fs = require('fs');
const { parseMikhmonOnLogin } = require('../utils/mikhmonParser');
const { classifyBatchSync } = require('../utils/voucherBatchSync');
const worker = require('../utils/voucherBatchWorker');

// Kontrak remc terbaca parser server sama rem.
assert.deepStrictEqual(
  parseMikhmonOnLogin(':put (",remc,0,7h,2500,,Disable,");'),
  { validity: '7h', price: 2500, cost: 0 });
assert.deepStrictEqual(
  parseMikhmonOnLogin(':put (",rem,0,7h,2500,,Disable,");'),
  { validity: '7h', price: 2500, cost: 0 });

// Owner record bulan+tahun untuk pembaca omzet.
const ejs = fs.readFileSync('views/admin/mikrotik.ejs', 'utf8');
assert(ejs.includes('comment=mikhmon owner=($mon.$yr)'), 'owner record');
assert(ejs.includes('"jan";"feb"'), 'owner ROS7');

// Profile tidak ada bukan duplikat.
assert.strictEqual(worker.isDuplicateVoucherError(new Error('profile does not exist')), false);
assert.strictEqual(worker.isDuplicateVoucherError(new Error('already have user with such name')), true);

// Sinkron: failed terbukti ada sembuh, password asing tidak disentuh,
// pending tidak jadi missing.
let r = classifyBatchSync(
  [{ id: 1, code: 'a1', password: 'a1', status: 'failed' },
   { id: 2, code: 'b2', password: 'b2', status: 'created' },
   { id: 3, code: 'c3', password: 'c3', status: 'pending' }],
  [{ name: 'a1', password: 'a1', profile: '7-Jam', comment: 'vc-1-12.29.26-Ube 7h', uptime: '0s' },
   { name: 'b2', password: 'asing', profile: '7-Jam', comment: 'vc-9-12.29.26-Lain 7h', uptime: '0s' }],
  '7-Jam');
assert.strictEqual(r.actions[0].action, 'healed');
assert.strictEqual(r.actions[1].action, 'blocked'); // password asing: tidak siap cetak
assert.strictEqual(r.counts.passwordMismatch, 1);
assert.strictEqual(r.actions[2].action, 'keep');
assert.strictEqual(r.counts.missing, 0);

// Worker buat ulang failed dalam batch sama (DB fixture minimal).
(async () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.function('NOW_LOCAL', () => '2026-12-29 20:00:00');
  db.exec(`CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INT,
    profile_name TEXT, qty_total INT, qty_created INT, qty_failed INT,
    price INT, validity TEXT, prefix TEXT, code_length INT, status TEXT,
    created_by TEXT, mode TEXT, charset TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INT, router_id INT,
    code TEXT, password TEXT, profile_name TEXT, comment TEXT, status TEXT,
    used_at TEXT);`);
  db.prepare(`INSERT INTO voucher_batches VALUES
    (1,1,'7-Jam',3,1,2,2500,'7h','',8,'partial','admin','voucher','alphanumeric','2026-12-29 10:00:00','')`).run();
  const ins = db.prepare('INSERT INTO vouchers VALUES (?,?,?,?,?,?,?,?,NULL)');
  ins.run(1, 1, 1, 'ok111111', 'ok111111', '7-Jam', 'vc-1-12.29.26-admin 7h', 'created');
  ins.run(2, 1, 1, 'fail1111', 'fail1111', '7-Jam', 'vc-1-12.29.26-admin 7h', 'failed');
  ins.run(3, 1, 1, 'miss1111', 'miss1111', '7-Jam', 'vc-1-12.29.26-admin 7h', 'missing');
  let added = 0;
  const out = await worker.processVoucherBatch({
    db, batchId: 1, includeFailed: true, retryDelayMs: 0,
    addHotspotUser: async () => { added++; },
  });
  // Buat Ulang Gagal mencakup failed + missing belum terpakai
  // (sama hitungan endpoint retry-failed), bukan failed saja.
  assert.strictEqual(added, 2, 'failed + missing dibuat ulang');
  assert.strictEqual(out.created, 3);
  assert.strictEqual(out.failed, 0);
  assert.strictEqual(out.status, 'ready');

  // CSV hanya siap, endpoint retry, resume startup, piutang creating.
  const admin = fs.readFileSync('routes/adminPortal.js', 'utf8');
  assert(admin.includes("IN ('created','ready','seen','unused')"), 'CSV siap');
  assert(admin.includes("'/api/vouchers/batches/:id/retry-failed'"), 'endpoint retry');
  assert(admin.includes("batch.router_id ?? req.query.routerId"), 'sinkron router batch');
  const app = fs.readFileSync('app-customer.js', 'utf8');
  assert(app.includes('resumeCreatingVoucherBatches()'), 'resume startup');
  const piutang = fs.readFileSync('services/moneyAudit33Service.js', 'utf8');
  assert(piutang.includes("batch.status || '').trim().toLowerCase() === 'creating'"), 'setor creating ditahan');
  assert(piutang.includes('batchBillableQty'), 'piutang voucher nyata');
  const api = fs.readFileSync('routes/customerAPI.js', 'utf8');
  assert(api.includes('Satu sumber patokan Mikhmon'), 'harga validity satu sumber');
  console.log('voucher mikhmon kontrak ok');
})().catch(e => { console.error(e); process.exit(1); });
