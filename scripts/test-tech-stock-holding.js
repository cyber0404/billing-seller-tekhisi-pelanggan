'use strict';
/**
 * Regresi stok per teknisi (barang bawaan).
 * Database sementara sungguhan: serah terima gudang<->teknisi, laporan
 * pemakaian memotong bawaan dulu, penolakan admin mengembalikan ke asal,
 * idempotent clientRef, serial per teknisi, dan permukaan APK/web/API.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const holdings = require('../services/techStockHoldingService');
const stockReports = require('../services/techStockReportService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}
function throwsWith(fn, text, msg) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  ok(Boolean(err && String(err.message).includes(text)), msg + (err ? ` (${err.message})` : ' (tidak error)'));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-holding-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'in_progress', updated_at DATETIME
  );
  CREATE TABLE inventory_categories (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, category_id INTEGER, name TEXT, brand TEXT DEFAULT '',
    model TEXT DEFAULT '', unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5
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
  CREATE TABLE tech_ticket_materials (
    id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, technician_id INTEGER,
    item_id INTEGER, stock_id INTEGER, quantity INTEGER NOT NULL DEFAULT 1,
    unit TEXT DEFAULT 'pcs', note TEXT DEFAULT '', client_item_id TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(technician_id, client_item_id)
  );
  INSERT INTO technicians VALUES (1, 'Jajang', 1), (2, 'Teknisi Dua', 1), (3, 'Nonaktif', 0);
  INSERT INTO customers VALUES (1, 'Pelanggan Uji', 'Mendem');
  INSERT INTO tickets (id, customer_id, technician_id, subject) VALUES (10, 1, 1, 'Pasang baru');
  INSERT INTO inventory_items (id, name, unit, min_stock) VALUES
    (1, 'Router', 'pcs', 1),
    (2, 'Dropcore', 'meter', 50),
    (3, 'Patchcore', 'pcs', 5),
    (4, 'Ties', 'pcs', 10);
  INSERT INTO inventory_stock (id, item_id, serial_number, quantity) VALUES
    (1, 1, 'SN-ROUTER-1', 1),
    (2, 1, 'SN-ROUTER-2', 1),
    (3, 2, NULL, 700),
    (4, 3, NULL, 20),
    (5, 4, NULL, 50);
`);
const hold = holdings._withDb(db);
const photoMeta = {
  source: 'camera', isLiveCamera: true,
  capturedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  lat: -7.7, lng: 108.5, accuracy: 5
};
const reports = stockReports._withDb(db);
hold.ensureSchema();
reports.ensureSchema();
const gudang = itemId => hold.gudangStock(itemId);
const bawaan = (techId, itemId) => hold.holdingStock(techId, itemId);

// Serahkan contoh Imam: 1 router (serial), 500 dropcore, 3 patchcore, 10 ties.
const issueRouter = hold.issue({
  technicianId: 1, itemId: 1, serialNumber: 'SN-ROUTER-1', quantity: 1,
  actor: 'Admin Uji', clientRef: 'serah-1'
});
ok(issueRouter.holding_quantity === 1 && issueRouter.gudang_available === 1,
  'router serial diserahkan: bawaan Jajang 1, gudang sisa 1');
hold.issue({ technicianId: 1, itemId: 2, quantity: 500, actor: 'Admin Uji', clientRef: 'serah-2' });
hold.issue({ technicianId: 1, itemId: 3, quantity: 3, actor: 'Admin Uji', clientRef: 'serah-3' });
hold.issue({ technicianId: 1, itemId: 4, quantity: 10, actor: 'Admin Uji', clientRef: 'serah-4' });
ok(gudang(2) === 200 && bawaan(1, 2) === 500, 'dropcore 500 pindah gudang -> bawaan, total tetap 700');
ok(gudang(3) === 17 && bawaan(1, 3) === 3 && gudang(4) === 40 && bawaan(1, 4) === 10,
  'patchcore 3 dan ties 10 tercatat bawaan Jajang');

const duplicate = hold.issue({
  technicianId: 1, itemId: 2, quantity: 500, actor: 'Admin Uji', clientRef: 'serah-2'
});
ok(duplicate.duplicate === true && gudang(2) === 200 && bawaan(1, 2) === 500,
  'kirim ulang clientRef tidak memindah stok lagi');
throwsWith(() => hold.issue({
  technicianId: 1, itemId: 2, quantity: 100, clientRef: 'serah-2'
}), 'sudah dipakai', 'clientRef tidak bisa dipakai transaksi lain');
throwsWith(() => hold.issue({ technicianId: 1, itemId: 2, quantity: 9999 }),
  'tidak cukup', 'serahkan melebihi gudang ditolak');
throwsWith(() => hold.issue({ technicianId: 1, itemId: 1, quantity: 1 }),
  'berserial', 'router berserial wajib pilih serial');
throwsWith(() => hold.issue({ technicianId: 3, itemId: 3, quantity: 1 }),
  'nonaktif', 'teknisi nonaktif tidak bisa menerima bawaan');
throwsWith(() => hold.returnToGudang({ technicianId: 2, itemId: 3, quantity: 1 }),
  'tidak cukup', 'teknisi lain tidak bisa mengembalikan bawaan Jajang');

const summary = hold.summary();
ok(summary.length === 1 && summary[0].technician_name === 'Jajang' &&
   summary[0].item_kinds === 4 && summary[0].total_quantity === 514,
  'ringkasan admin: Jajang membawa 4 macam, total 514');
const mine = hold.list({ technicianId: 1 });
ok(mine.find(h => h.item_id === 1).serial_numbers.join() === 'SN-ROUTER-1',
  'serial bawaan tercatat atas nama Jajang');

// Laporan pemakaian: pakai router bawaan + dropcore 550 (500 bawaan + 50 gudang)
// + patchcore 3 bawaan. Gudang dropcore hanya berkurang 50, bukan 550.
const report = reports.create({
  technicianId: 1, technicianName: 'Jajang', ticketId: 10, customerId: 1,
  customerName: 'Pelanggan Uji', usageStatus: 'used', source: 'ticket_complete',
  photoPath: '/uploads/tickets/after.jpg', photoMeta, clientReportId: 'holding-report-1',
  requirePhoto: true,
  items: [
    { itemId: 1, serialNumber: 'SN-ROUTER-1', quantity: 1, clientItemId: 'holding-report-1-1' },
    { itemId: 2, quantity: 550, clientItemId: 'holding-report-1-2' },
    { itemId: 3, quantity: 3, clientItemId: 'holding-report-1-3' }
  ]
});
const dropcoreResult = report.materials.find(m => m.item_id === 2);
ok(dropcoreResult.from_holding === 500 && dropcoreResult.from_gudang === 50,
  'pemakaian dropcore 550 = 500 bawaan + 50 gudang');
ok(bawaan(1, 2) === 0 && gudang(2) === 150, 'bawaan dropcore habis, gudang sisa 150');
ok(bawaan(1, 1) === 0 && gudang(1) === 1, 'router bawaan terpasang, router gudang tidak tersentuh');
ok(bawaan(1, 3) === 0 && gudang(3) === 17, 'patchcore bawaan terpakai, gudang tetap 17');
ok(db.prepare("SELECT status, holder_technician_id FROM inventory_stock WHERE serial_number='SN-ROUTER-1'").get().status === 'assigned',
  'router serial menjadi assigned pelanggan, holder bersih');

// Teknisi lain tidak bisa melaporkan serial bawaan/gudang milik proses lain:
// SN-ROUTER-2 masih di gudang; serahkan ke teknisi 2 lalu Jajang coba pakai.
hold.issue({ technicianId: 2, itemId: 1, serialNumber: 'SN-ROUTER-2', quantity: 1, clientRef: 'serah-5' });
throwsWith(() => reports.create({
  technicianId: 1, usageStatus: 'used', note: 'uji', photoPath: '/uploads/x.jpg', photoMeta,
  requirePhoto: true, requireNote: true, clientReportId: 'holding-report-x',
  items: [{ itemId: 1, serialNumber: 'SN-ROUTER-2', quantity: 1 }]
}), 'dibawa teknisi lain', 'serial bawaan teknisi lain tidak bisa dilaporkan Jajang');
ok(bawaan(2, 1) === 1, 'penolakan tidak mengubah bawaan teknisi dua');

// Admin menolak laporan: stok kembali ke ASAL (bawaan Jajang), bukan gudang.
const rejected = reports.verify(report.id, {
  decision: 'rejected', actor: 'Admin Uji', note: 'Foto tidak cocok, perbaiki laporan'
});
ok(rejected.status === 'rejected', 'laporan ditolak admin');
ok(bawaan(1, 2) === 500 && gudang(2) === 200,
  'penolakan mengembalikan dropcore 500 ke bawaan + 50 ke gudang');
ok(bawaan(1, 1) === 1 && gudang(1) === 0, 'router kembali jadi bawaan Jajang');
ok(bawaan(1, 3) === 3 && gudang(3) === 17, 'patchcore kembali jadi bawaan Jajang');
ok(rejected.restored.every(r => r.restored_to === 'technician_holding' || r.item_id === 2),
  'alokasi pemulihan menandai asal bawaan teknisi');

// Kembalikan sisa ties ke gudang, idempotent.
const ret = hold.returnToGudang({
  technicianId: 1, itemId: 4, quantity: 10, actor: 'Jajang', clientRef: 'kembali-1'
});
ok(ret.holding_quantity === 0 && ret.gudang_available === 50, 'ties 10 kembali ke gudang');
const retDup = hold.returnToGudang({
  technicianId: 1, itemId: 4, quantity: 10, actor: 'Jajang', clientRef: 'kembali-1'
});
ok(retDup.duplicate === true && gudang(4) === 50, 'kembalikan ulang clientRef tidak dobel');
ok(db.prepare("SELECT COUNT(*) c FROM inventory_logs WHERE type IN ('tech_issue','tech_return')").get().c === 6,
  'mutasi serah terima tercatat di inventory_logs');

// Permukaan API/web/APK.
const api = read('routes/customerAPI.js');
ok(api.includes("/app/tech/stock-holdings/take") && api.includes("/app/tech/stock-holdings/return") &&
   api.includes("/app/admin/stock-holdings/issue") && api.includes('stock_mine') &&
   api.includes('my_holdings') && api.includes('holdingsByTechnician'),
  'API teknisi/admin stok per teknisi tersedia');
ok(api.includes("case 'stock_holding_take'") && api.includes("case 'stock_holding_return'"),
  'serah terima bawaan bisa antre offline lewat sync');
ok(/stock-holdings\/issue', requireAdminApiAuth, requireAdminOnlyApiAuth/.test(api),
  'serah terima admin khusus admin utama, kasir tidak bisa');
const web = read('views/admin/inventory.ejs');
ok(web.includes('Stok per Teknisi') && web.includes('Dibawa Teknisi') &&
   web.includes('/admin/inventory/tech-holdings/issue'),
  'web inventaris punya tab stok per teknisi + form serah terima');
const techApk = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(techApk.includes('Stok Saya (dibawa Anda)') && techApk.includes('stock_holding_take') &&
   techApk.includes('stock_mine'),
  'APK teknisi menampilkan stok saya + ambil/kembalikan');
const adminApk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminInventoryFragment.kt');
ok(adminApk.includes('Stok per Teknisi') && adminApk.includes('stock_available') &&
   adminApk.includes('/api/customer/app/admin/stock-holdings/issue'),
  'APK admin menampilkan stok per teknisi + serah terima, angka gudang benar');
const notify = read('services/adminNotifyService.js');
ok(notify.includes('stock_holding') && notify.includes('tech_issue'),
  'admin dapat notifikasi serah terima bawaan teknisi');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`test-tech-stock-holding: ${n} lulus`);
