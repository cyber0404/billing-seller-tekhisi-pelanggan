'use strict';
/**
 * Regresi serah terima stok antar teknisi.
 * Database sementara sungguhan: cadangan pending, terima memindah pemegang
 * tepat sekali, tolak/batal tidak memindah, idempotent, serial, izin peran,
 * dan kaitan API/APK/admin/notifikasi.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const transfers = require('../services/techStockTransferService');
const holdings = require('../services/techStockHoldingService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function throwsWith(fn, text, msg) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  ok(Boolean(err && String(err.message).includes(text)), msg + (err ? ` (${err.message})` : ' (tidak error)'));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-transfer-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, name TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '',
    unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5
  );
  CREATE TABLE inventory_stock (
    id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, serial_number TEXT UNIQUE,
    quantity INTEGER NOT NULL DEFAULT 0, condition TEXT DEFAULT 'new',
    location TEXT DEFAULT 'Gudang Utama', status TEXT DEFAULT 'available',
    assigned_to_customer_id INTEGER, price INTEGER DEFAULT 0,
    supplier TEXT DEFAULT '', note TEXT DEFAULT '',
    updated_at DATETIME, created_at DATETIME DEFAULT (NOW_LOCAL())
  );
  CREATE TABLE inventory_logs (
    id INTEGER PRIMARY KEY, item_id INTEGER, stock_id INTEGER, type TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 0, remaining_stock INTEGER DEFAULT 0,
    actor TEXT DEFAULT 'Admin', recipient TEXT DEFAULT '',
    reference_no TEXT DEFAULT '', note TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );
  INSERT INTO technicians VALUES (1, 'Jajang', 1), (2, 'Budi', 1), (3, 'Nonaktif', 0);
  INSERT INTO inventory_items (id, name, unit) VALUES
    (1, 'Router', 'pcs'), (2, 'Dropcore', 'meter'), (3, 'Patchcore', 'pcs');
  INSERT INTO inventory_stock (id, item_id, serial_number, quantity) VALUES
    (1, 1, 'SN-ROUTER-1', 1), (2, 2, NULL, 500), (3, 3, NULL, 20);
`);
const svc = transfers._withDb(db);
const hold = holdings._withDb(db);
svc.ensureSchema();
hold.ensureSchema();
const holding = (tech, item) => Number(db.prepare(`
  SELECT COALESCE(SUM(quantity),0) s FROM inventory_stock
  WHERE item_id=? AND status='with_technician' AND holder_technician_id=?
`).get(item, tech).s);
const gudang = item => Number(db.prepare(
  "SELECT COALESCE(SUM(quantity),0) s FROM inventory_stock WHERE item_id=? AND status='available'"
).get(item).s);

// Bekal Jajang dari gudang lewat service bawaan yang sudah ada.
hold.issue({ technicianId: 1, itemId: 2, quantity: 500, actor: 'Admin' });
hold.issue({ technicianId: 1, itemId: 3, quantity: 10, actor: 'Admin' });
hold.issue({ technicianId: 1, serialNumber: 'SN-ROUTER-1', actor: 'Admin' });
ok(holding(1, 2) === 500 && holding(1, 3) === 10 && holding(1, 1) === 1,
  'bekal awal tercatat sebagai bawaan Jajang');
ok(gudang(2) === 0 && gudang(3) === 10, 'gudang berkurang saat dibekali');

throwsWith(() => svc.create({ fromTechnicianId: 1, toTechnicianId: 1,
  items: [{ itemId: 3, quantity: 1 }] }), 'diri sendiri', 'serah ke diri sendiri ditolak');
throwsWith(() => svc.create({ fromTechnicianId: 1, toTechnicianId: 3,
  items: [{ itemId: 3, quantity: 1 }] }), 'tidak aktif', 'penerima nonaktif ditolak');
throwsWith(() => svc.create({ fromTechnicianId: 1, toTechnicianId: 2,
  items: [{ itemId: 3, quantity: 11 }] }), 'hanya 10', 'melebihi bawaan ditolak');

const tr = svc.create({
  fromTechnicianId: 1, toTechnicianId: 2, note: 'buat pasang besok',
  clientTransferId: 'transfer-uji-1',
  items: [{ itemId: 2, quantity: 500 }, { itemId: 3, quantity: 3 }]
});
ok(tr.status === 'pending' && tr.items.length === 2, 'pengajuan pending tercatat');
ok(holding(1, 3) === 10 && holding(2, 3) === 0, 'pending belum memindah pemegang');
const dup = svc.create({
  fromTechnicianId: 1, toTechnicianId: 2, note: 'buat pasang besok',
  clientTransferId: 'transfer-uji-1',
  items: [{ itemId: 2, quantity: 500 }, { itemId: 3, quantity: 3 }]
});
ok(dup.duplicate && dup.id === tr.id, 'kirim ulang offline idempotent, tidak dobel');
throwsWith(() => svc.create({ fromTechnicianId: 1, toTechnicianId: 2,
  items: [{ itemId: 3, quantity: 8 }] }), 'hanya 7',
  'cadangan pending tidak bisa dijanjikan dua kali');
ok(svc.pendingIncoming(2) === 1, 'antrean masuk penerima terhitung');
const bal = svc.balances(1).find(b => b.item_id === 3);
ok(bal.quantity === 10 && bal.reserved_quantity === 3 && bal.free_quantity === 7,
  'saldo bawaan menampilkan cadangan dan bebas');

throwsWith(() => svc.decide(tr.id, { decision: 'accepted', actorTechnicianId: 1 }),
  'penerima', 'pengirim tidak bisa menerima pengajuannya sendiri');
throwsWith(() => svc.decide(tr.id, { decision: 'rejected', actorTechnicianId: 2 }),
  'Alasan penolakan', 'tolak tanpa alasan ditolak');
const accepted = svc.decide(tr.id, { decision: 'accepted', actorTechnicianId: 2 });
ok(accepted.status === 'accepted', 'penerima menerima serah terima');
ok(holding(1, 2) === 0 && holding(2, 2) === 500 &&
   holding(1, 3) === 7 && holding(2, 3) === 3,
  'pemegang berpindah tepat sejumlah serah terima');
ok(gudang(2) === 0 && gudang(3) === 10, 'gudang tidak berubah saat antar teknisi');
ok(db.prepare("SELECT COUNT(*) c FROM inventory_logs WHERE type='tech_transfer' AND reference_no=?")
  .get(`SERAH-TERIMA-${tr.id}`).c === 2, 'mutasi serah terima tercatat di log stok');
throwsWith(() => svc.decide(tr.id, { decision: 'accepted', actorTechnicianId: 2 }),
  'tidak bisa diproses ulang', 'keputusan kedua ditolak (tepat sekali)');

// Tolak: pemegang tetap.
const tr2 = svc.create({ fromTechnicianId: 2, toTechnicianId: 1,
  items: [{ itemId: 3, quantity: 2 }] });
const rejected = svc.decide(tr2.id, { decision: 'rejected', actorTechnicianId: 1,
  note: 'sudah cukup patchcore' });
ok(rejected.status === 'rejected' && holding(2, 3) === 3 && holding(1, 3) === 7,
  'ditolak = stok tetap bawaan pengirim');

// Batal oleh pengirim, lalu batal oleh admin.
const tr3 = svc.create({ fromTechnicianId: 2, toTechnicianId: 1,
  items: [{ itemId: 2, quantity: 100 }] });
throwsWith(() => svc.decide(tr3.id, { decision: 'cancelled', actorTechnicianId: 1 }),
  'pengirim atau admin', 'penerima tidak bisa membatalkan');
ok(svc.decide(tr3.id, { decision: 'cancelled', actorTechnicianId: 2 }).status === 'cancelled' &&
   holding(2, 2) === 500, 'pengirim membatalkan, pemegang tetap');
const tr4 = svc.create({ fromTechnicianId: 2, toTechnicianId: 1,
  items: [{ itemId: 2, quantity: 50 }] });
ok(svc.decide(tr4.id, { decision: 'cancelled', isAdmin: true }).status === 'cancelled',
  'admin bisa membatalkan pending');

// Serial berpindah pemegang utuh.
const routerStock = db.prepare("SELECT id FROM inventory_stock WHERE serial_number='SN-ROUTER-1'").get();
const tr5 = svc.create({ fromTechnicianId: 1, toTechnicianId: 2,
  items: [{ stockId: routerStock.id, quantity: 1 }] });
svc.decide(tr5.id, { decision: 'accepted', actorTechnicianId: 2 });
const routerAfter = db.prepare("SELECT * FROM inventory_stock WHERE serial_number='SN-ROUTER-1'").get();
ok(routerAfter.status === 'with_technician' && routerAfter.holder_technician_id === 2,
  'unit serial berpindah pemegang, status tetap bawaan teknisi');
ok(svc.list({ technicianId: 2 }).length === 5, 'riwayat serah terima per teknisi lengkap');

// Kaitan permukaan: API, sync offline, APK, admin, notifikasi, manifest.
const api = read('routes/customerAPI.js');
ok(api.includes("router.get('/app/tech/stock-transfers'"), 'API daftar serah terima ada');
ok(api.includes("router.post('/app/tech/stock-transfers'"), 'API ajukan serah terima ada');
ok(api.includes("router.post('/app/tech/stock-transfers/:id/decide'"), 'API keputusan penerima ada');
ok(api.includes("case 'stock_transfer'") && api.includes("case 'stock_transfer_decide'"),
  'antrean offline serah terima + keputusan dikenali server');
ok(api.includes("type: 'stock_transfer'"), 'notifikasi serah terima diterbitkan (bukan pembayaran)');
const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(kt.includes('Serah Terima Stok Antar Teknisi'), 'APK menampilkan serah terima');
ok(kt.includes('"stock_transfer"') && kt.includes('"stock_transfer_decide"'),
  'APK mengajukan dan memutuskan lewat antrean offline');
ok(kt.includes('✅ Terima') && kt.includes('↩️ Tolak') && kt.includes('Batalkan Pengajuan'),
  'APK ada Terima/Tolak/Batal');
const admin = read('views/admin/inventory.ejs');
ok(admin.includes('Serah Terima Antar Teknisi'), 'admin melihat riwayat serah terima');
ok(read('routes/adminPortal.js').includes('/inventory/tech-stock-transfers/:id/cancel'),
  'admin bisa membatalkan pending');
ok(read('config/database.js').includes('ensureTechStockTransferSchema'),
  'skema serah terima dibuat saat database dibuka');
const upd = read('services/gobesnetUpdateService.js');
ok(upd.includes("'services/techStockTransferService.js'") &&
   upd.includes("'scripts/test-tech-stock-transfer.js'"),
  'file serah terima permanen di updater');
ok(!/alijaya/i.test(read('services/techStockTransferService.js')), 'tanpa bau AliJaya di service baru');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan serah terima stok antar teknisi lulus.`);
