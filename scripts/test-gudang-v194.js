'use strict';
/**
 * Fixture lokal lingkup 2 gudang/tugas/pengeluaran v194.
 * DB sementara sungguhan, tanpa data asli/server live/pembayaran.
 * Jalankan: NODE_PATH=../../local-test/node_modules node scripts/test-gudang-v194.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const policy = require('../utils/gudangV194Policy');
const gudangSvc = require('../services/gudangV194Service');
const stockReports = require('../services/techStockReportService');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function throwsWith(fn, text, msg) {
  let err = null; try { fn(); } catch (e) { err = e; }
  ok(Boolean(err && String(err.message).toLowerCase().includes(String(text).toLowerCase())),
    msg + (err ? ` (${err.message})` : ' (tidak error)'));
}
const admin = { role: 'admin', name: 'Admin Uji' };
const tech = { role: 'technician', name: 'Teknisi Uji', id: 1, technicianId: 1 };

// ── Policy ──
ok(policy.WAREHOUSE_CATEGORIES.join('|') ===
  'Kabel|Modem/ONT|Router/AP|Splitter/ODP|Konektor/Patchcore|Tiang/Besi|Listrik/Adaptor|Alat Kerja|Lainnya',
  'kategori gudang lengkap Imam');
ok(policy.EXPENSE_CATEGORIES.includes('Beli Stok') &&
  policy.EXPENSE_CATEGORIES.includes('Internet/Uplink') &&
  policy.EXPENSE_CATEGORIES.length === 9, 'kategori pengeluaran lengkap');
ok(!policy.taskStockRequirement('cek-jalur').askStock &&
  !policy.taskStockRequirement('cek-gangguan').askStock,
  'Cek Jalur/Cek Gangguan tanpa stok tidak ditanya barang');
for (const c of ['perbaikan', 'pergantian', 'pemasangan', 'tarik-kabel', 'pindah-jalur']) {
  ok(policy.taskStockRequirement(c).askStock, `kategori ${c} wajib barang/Tidak Pakai+alasan`);
}
ok(policy.metersDisplay(3750).label.includes('3 roll utuh + sisa 750 meter'),
  'tampil roll utuh + sisa meter: ' + policy.metersDisplay(3750).label);
ok(policy.quantityToMeters({ rolls: 4 }).meters === 4000, '4 roll = 4000 meter');
ok(policy.quantityToMeters({ rolls: 1, meters: 250 }).meters === 1250, 'roll+meter gabungan');
ok(!policy.quantityToMeters({ meters: 1.5 }).ok, 'meter desimal ditolak tidak dipotong diam-diam');
ok(policy.INSTALL_TEMPLATE.map(t => t.key).join(',') === 'dropcore,modem,patchcore,ties',
  'template Pemasangan Baru dropcore/modem/patchcore/ties');
ok(policy.canSeeMoney('admin') && !policy.canSeeMoney('technician') &&
  !policy.canSeeMoney('cashier'), 'nilai uang admin saja');
ok(policy.editPermission({ role: 'admin', status: 'verified' }).ok,
  'admin bebas edit sesudah verifikasi');
ok(!policy.editPermission({ role: 'technician', status: 'verified', isOwner: true }).ok,
  'teknisi tidak edit sesudah verifikasi');
ok(policy.criticalTransition('ok', 3, 5).notify &&
  !policy.criticalTransition('critical', 2, 5).notify &&
  policy.criticalTransition('critical', 0, 5).notify &&
  policy.criticalTransition('empty', 10, 5).notify &&
  !policy.criticalTransition('unknown', 0, 5).notify,
  'stok kritis sekali anti-spam per episode');

// ── DB fixture ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-gudang-v194-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2027-01-01 08:00:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, subject TEXT, category TEXT,
    status TEXT DEFAULT 'in_progress', photos TEXT DEFAULT '[]',
    photo_metadata TEXT DEFAULT '[]', updated_at DATETIME);
  CREATE TABLE inventory_categories (id INTEGER PRIMARY KEY, name TEXT UNIQUE,
    description TEXT DEFAULT '', icon TEXT DEFAULT '', color TEXT DEFAULT '');
  CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, category_id INTEGER,
    name TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '',
    unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5,
    description TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME);
  CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL,
    serial_number TEXT UNIQUE, quantity INTEGER NOT NULL DEFAULT 0,
    condition TEXT DEFAULT 'new', location TEXT DEFAULT 'Gudang Utama',
    status TEXT DEFAULT 'available', assigned_to_customer_id INTEGER,
    price INTEGER DEFAULT 0, supplier TEXT DEFAULT '', note TEXT DEFAULT '',
    updated_at DATETIME, created_at DATETIME DEFAULT (NOW_LOCAL()));
  CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, item_id INTEGER,
    stock_id INTEGER, type TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 0,
    remaining_stock INTEGER DEFAULT 0, actor TEXT DEFAULT 'Admin',
    recipient TEXT DEFAULT '', reference_no TEXT DEFAULT '',
    note TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()));
  CREATE TABLE tech_ticket_materials (id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL, technician_id INTEGER, item_id INTEGER,
    stock_id INTEGER, quantity INTEGER NOT NULL DEFAULT 1,
    unit TEXT DEFAULT 'pcs', note TEXT DEFAULT '', client_item_id TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(technician_id, client_item_id));
  CREATE TABLE expense_categories (id INTEGER PRIMARY KEY, name TEXT UNIQUE,
    description TEXT DEFAULT '', icon TEXT DEFAULT '', color TEXT DEFAULT '');
  CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
    amount INTEGER, description TEXT, payment_method TEXT DEFAULT 'cash',
    receipt_number TEXT DEFAULT '', vendor TEXT DEFAULT '',
    recorded_by_name TEXT DEFAULT 'Admin',
    created_at DATETIME DEFAULT (NOW_LOCAL()));
  INSERT INTO technicians VALUES (1, 'Teknisi Uji'), (2, 'Teknisi Dua');
  INSERT INTO customers VALUES (1, 'Pelanggan Uji', 'Mendem');
  INSERT INTO tickets (id, customer_id, technician_id, subject, category)
    VALUES (10, 1, 1, 'Cek jalur', 'cek-jalur'),
           (11, 1, 1, 'Pasang baru', 'pemasangan'),
           (12, 1, 1, 'Ganti modem', 'pergantian');
`);
const backupDir = path.join(dir, 'backups');
const mig = gudangSvc._withDb(db).migrate({ backupDir });
ok(mig.migrated && fs.existsSync(mig.backupPath), 'migrasi pertama backup dibuat');
const mig2 = gudangSvc._withDb(db).migrate({ backupDir });
ok(!mig2.migrated && fs.readdirSync(backupDir)
  .filter(f => f.startsWith('billing-before-gudang-v194-')).length === 1,
  'migrasi idempotent, backup rotasi satu file');
const g = gudangSvc._withDb(db);
const cats = db.prepare('SELECT name FROM inventory_categories').all().map(r => r.name);
ok(policy.WAREHOUSE_CATEGORIES.every(c => cats.includes(c)), 'kategori gudang terseed lengkap');
const ecats = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
ok(policy.EXPENSE_CATEGORIES.every(c => ecats.includes(c)), 'kategori pengeluaran terseed lengkap');

// Beli stok dropcore 4 roll satu input masuk gudang
const buy = g.createExpense({ actor: admin, date: '2027-01-01',
  category: 'Beli Stok', description: 'Beli dropcore 4 roll',
  amount: 4000000, paid_to: 'Toko Kabel', cash_source: 'Kas utama',
  new_item_name: 'Dropcore 1 Core', new_item_category: 'Kabel',
  stock_rolls: 4, stock_unit_price: 1000000, clientRef: 'buy-dropcore-1' });
ok(buy.stock.quantity === 4000 && buy.expense.verification_status === 'verified',
  'beli stok 4 roll masuk gudang 4000 meter satu input');
const dropId = buy.stock.item_id;
const avail = id => db.prepare(`SELECT COALESCE(SUM(quantity),0) q
  FROM inventory_stock WHERE item_id=? AND status='available'`).get(id).q;
ok(avail(dropId) === 4000, 'sisa gudang dropcore 4000 meter');
const dupBuy = g.createExpense({ actor: admin, date: '2027-01-01',
  category: 'Beli Stok', description: 'Beli dropcore 4 roll',
  amount: 4000000, paid_to: 'Toko Kabel', cash_source: 'Kas utama',
  new_item_name: 'Dropcore 1 Core', new_item_category: 'Kabel',
  stock_rolls: 4, stock_unit_price: 1000000, clientRef: 'buy-dropcore-1' });
ok(dupBuy.duplicate && avail(dropId) === 4000, 'offline clientRef sama tidak dobel stok');
throwsWith(() => g.createExpense({ actor: admin, date: '2027-01-01',
  category: 'Beli Stok', description: 'Beda isi', amount: 1,
  paid_to: 'X', cash_source: 'Kas', clientRef: 'buy-dropcore-1' }),
  '', 'clientRef isi beda konflik ditolak');

// Modem + patchcore + ties untuk template/biaya
function buyItem(name, cat, qty, price, ref) {
  return g.createExpense({ actor: admin, date: '2027-01-01',
    category: 'Beli Stok', description: 'Beli ' + name,
    amount: qty * price, paid_to: 'Toko', cash_source: 'Kas utama',
    new_item_name: name, new_item_category: cat,
    stock_quantity: qty, stock_unit_price: price, clientRef: ref });
}
const modem = buyItem('Modem ONT ZTE', 'Modem/ONT', 10, 200000, 'buy-modem');
const patch = buyItem('Patchcore SC', 'Konektor/Patchcore', 20, 10000, 'buy-patch');
const ties = buyItem('Cable Ties', 'Lainnya', 100, 500, 'buy-ties');
const tpl = g.installTemplate();
ok(tpl.every(t => t.item_id), 'template menemukan barang nyata gudang');
ok(g.stockValue(admin).totalValue > 0, 'nilai stok admin dari harga beli');
throwsWith(() => g.stockValue(tech), '', 'nilai stok teknisi ditolak');

// Bawaan teknisi dipotong dulu: beri bawaan 300m, pakai 250m
db.prepare(`UPDATE inventory_stock SET quantity=3700 WHERE item_id=? AND status='available'`).run(dropId);
db.prepare(`INSERT INTO inventory_stock (item_id, quantity, status, holder_technician_id, price)
  VALUES (?, 300, 'with_technician', 1, 1000)`).run(dropId);
const reports = stockReports._withDb(db);
const rep = reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
  ticketId: 11, customerId: 1, usageStatus: 'used', taskCategory: 'pemasangan',
  items: [{ itemId: dropId, meters: 250 },
    { itemId: modem.stock.item_id, quantity: 1 }],
  note: 'Pemasangan baru', clientReportId: 'rep-install-1',
  requirePhoto: false });
const holdingQty = db.prepare(`SELECT COALESCE(SUM(quantity),0) q FROM inventory_stock
  WHERE item_id=? AND status='with_technician' AND holder_technician_id=1`).get(dropId).q;
ok(holdingQty === 50 && avail(dropId) === 3700,
  'pemakaian memotong bawaan teknisi dulu (300-250=50, gudang utuh)');
ok(rep.materials.some(m => m.display && m.display.includes('roll utuh')),
  'laporan tampil sisa roll+meter: ' + rep.materials.map(m => m.display).join(','));
const repDup = reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
  ticketId: 11, customerId: 1, usageStatus: 'used', taskCategory: 'pemasangan',
  items: [{ itemId: dropId, meters: 250 },
    { itemId: modem.stock.item_id, quantity: 1 }],
  note: 'Pemasangan baru', clientReportId: 'rep-install-1',
  requirePhoto: false });
ok(repDup.duplicate, 'laporan offline clientReportId sama tidak dobel');
const cost = g.taskCost(admin, { ticketId: 11 });
ok(cost.totalCost === 250 * 1000 + 200000,
  'biaya per tugas admin dari harga beli: ' + cost.totalCost);
throwsWith(() => g.taskCost(tech, { ticketId: 11 }), '', 'biaya tugas teknisi ditolak');

// Cek jalur tanpa stok; required tanpa barang/alasan ditolak
const cek = reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
  ticketId: 10, customerId: 1, taskCategory: 'cek-jalur',
  items: [], clientReportId: 'rep-cek-1', requirePhoto: false });
ok(cek.usage_status === 'none' || cek.usageStatus === 'none' || cek.id,
  'Cek Jalur selesai tanpa ditanya barang');
throwsWith(() => reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
  ticketId: 12, customerId: 1, taskCategory: 'pergantian',
  items: [], clientReportId: 'rep-req-1', requirePhoto: false }),
  '', 'Pergantian tanpa barang/alasan ditolak');
const noneOk = reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
  ticketId: 12, customerId: 1, taskCategory: 'pergantian',
  usageStatus: 'none', noMaterialReason: 'Hanya setting ulang, tidak ada barang diganti',
  items: [], clientReportId: 'rep-none-1', requirePhoto: false });
ok(Boolean(noneOk.id), 'Tidak Pakai Barang + alasan diterima');

// Barang lama: kembali gudang / rusak / ditinggal pelanggan + tolak balik sekali
for (const [disp, ticket] of [['return_warehouse', 21], ['broken', 22], ['left_customer', 23]]) {
  db.prepare(`INSERT INTO tickets (id, customer_id, technician_id, subject, category)
    VALUES (?, 1, 1, 'Ganti', 'pergantian')`).run(ticket);
  const r = reports.create({ technicianId: 1, technicianName: 'Teknisi Uji',
    ticketId: ticket, customerId: 1, usageStatus: 'used',
    taskCategory: 'pergantian',
    items: [{ itemId: patch.stock.item_id, quantity: 1 }],
    oldItems: [{ itemId: modem.stock.item_id, quantity: 1, disposition: disp }],
    note: 'Pergantian', clientReportId: 'rep-old-' + disp, requirePhoto: false });
  const status = disp === 'return_warehouse' ? 'available'
    : disp === 'broken' ? 'broken' : 'assigned';
  const q = db.prepare(`SELECT COALESCE(SUM(quantity),0) q FROM inventory_stock
    WHERE item_id=? AND status=?`).get(modem.stock.item_id, status).q;
  ok(q >= 1, `barang lama ${disp} tercatat status ${status}`);
  const patchBefore = avail(patch.stock.item_id);
  const rej = reports.verify(r.id, { decision: 'rejected',
    note: 'Uji penolakan', actor: 'Admin Uji' });
  ok(rej && rej.status === 'rejected' && avail(patch.stock.item_id) === patchBefore + 1,
    `penolakan laporan barang lama ${disp} stok kembali sekali`);
  const rej2 = reports.verify(r.id, { decision: 'rejected',
    note: 'Retry restore', actor: 'Admin Uji' });
  ok(avail(patch.stock.item_id) === patchBefore + 1 &&
    (!rej2.restored || rej2.restored.length === 0),
    'penolakan kedua tidak mengembalikan stok lagi');
}

// Pengeluaran teknisi: foto wajib, pending, verifikasi, tolak stok sekali
throwsWith(() => g.createExpense({ actor: tech, date: '2027-01-01',
  category: 'Bensin', description: 'Bensin lapangan', amount: 50000,
  paid_to: 'SPBU', cash_source: 'Kas teknisi', clientRef: 'exp-nophoto' }),
  'foto', 'pengeluaran teknisi tanpa foto ditolak');
const expTech = g.createExpense({ actor: tech, date: '2027-01-01',
  category: 'Bensin', description: 'Bensin lapangan', amount: 50000,
  paid_to: 'SPBU', cash_source: 'Kas teknisi', ticket_id: 11, customer_id: 1,
  photoPath: '/uploads/expenses/uji.jpg', clientRef: 'exp-tech-1' });
ok(expTech.expense.verification_status === 'pending', 'pengeluaran teknisi pending verifikasi');
throwsWith(() => g.verifyExpense(expTech.expense.id,
  { actor: tech, decision: 'verified' }), '', 'teknisi tidak verifikasi sendiri');
g.verifyExpense(expTech.expense.id, { actor: admin, decision: 'verified' });
throwsWith(() => g.updateExpense(expTech.expense.id,
  { actor: tech, description: 'Ubah sesudah verifikasi', reason: 'coba' }),
  '', 'teknisi tidak edit sesudah verifikasi');
const buyTech = g.createExpense({ actor: tech, date: '2027-01-01',
  category: 'Beli Stok', description: 'Beli ties darurat', amount: 5000,
  paid_to: 'Toko', cash_source: 'Kas teknisi',
  photoPath: '/uploads/expenses/uji2.jpg',
  stock_item_id: ties.stock.item_id, stock_quantity: 10,
  stock_unit_price: 500, clientRef: 'exp-buy-tech' });
const tiesBefore = avail(ties.stock.item_id);
throwsWith(() => g.verifyExpense(buyTech.expense.id,
  { actor: admin, decision: 'rejected' }), 'alasan', 'tolak wajib alasan');
const rejExp = g.verifyExpense(buyTech.expense.id,
  { actor: admin, decision: 'rejected', reason: 'Nota tidak sah' });
ok(avail(ties.stock.item_id) === tiesBefore - 10 && rejExp.restored.length >= 1,
  'tolak beli stok mengeluarkan stok tepat sekali');
throwsWith(() => g.verifyExpense(buyTech.expense.id,
  { actor: admin, decision: 'rejected', reason: 'Lagi' }),
  '', 'tolak kedua ditolak, stok tidak keluar lagi');

// Admin edit/hapus lama + riwayat + laporan hitung ulang
const edited = g.updateExpense(expTech.expense.id, { actor: admin,
  amount: 60000, reason: 'Koreksi nota asli' });
ok(edited.expense.amount === 60000, 'admin edit pengeluaran verified lama');
const report = g.expenseReport(admin, { from: '2027-01-01', to: '2027-01-31' });
ok(report.byCategory.length >= 2 && report.byTechnician.length >= 1 &&
  report.byDay.length >= 1 && report.byMonth.length >= 1,
  'laporan per kategori/teknisi/hari/bulan');
const csv = g.expenseReportCsv(admin, { from: '2027-01-01', to: '2027-01-31' });
ok(csv.csv.includes('Bensin') && csv.csv.charCodeAt(0) === 0xfeff,
  'CSV Excel BOM + isi laporan');
(async () => {
  const pdf = await g.expenseReportPdf(admin, { from: '2027-01-01', to: '2027-01-31' });
  ok(pdf.pdf.slice(0, 4).toString() === '%PDF', 'PDF laporan magic %PDF');
  const hist = g.listChangeHistory(admin, { limit: 50 });
  ok(hist.length >= 3 && hist.every(h => h.actor_name && h.created_at),
    'riwayat perubahan siapa/kapan khusus admin');
  throwsWith(() => g.listChangeHistory(tech), '', 'riwayat teknisi ditolak');
  // Edit/hapus baris stok admin + alasan
  const batch = db.prepare(`SELECT id FROM inventory_stock
    WHERE item_id=? AND status='available' ORDER BY id LIMIT 1`).get(ties.stock.item_id);
  throwsWith(() => g.deleteStockBatch(batch.id, { actor: admin }),
    'alasan', 'hapus stok wajib alasan');
  const upd = g.updateStockBatch(batch.id, { actor: admin,
    quantity: 5, reason: 'Opname koreksi uji' });
  ok(Boolean(upd), 'admin edit baris stok + alasan');
  // Statis web/APK wiring
  // Paket teknisi 2027-01-01: hanya stok/tugas teknisi +
  // web admin stok yang sama. View pengeluaran umum, APK
  // admin, dan laporan pengeluaran admin v194 TIDAK diambil.
  const statics = [
    ['views/admin/inventory.ejs', ['Nilai Stok', 'Template Pemasangan Baru', 'actual_rolls', 'Riwayat Perubahan']],
    ['views/tech/dashboard.ejs', ['Cek Jalur/Cek Gangguan', 'Barang Lama', 'Pengeluaran Lapangan', 'Template Pemasangan Baru']],
    ['routes/customerAPI.js', ['/app/admin/gudang/summary', '/app/tech/expenses', '/app/admin/expenses/:id/verify']],
  ];
  for (const [file, needles] of statics) {
    const src = read(file);
    for (const needle of needles) ok(src.includes(needle), `${file} memuat "${needle}"`);
  }
  // Hash pembayaran tidak berubah bila snapshot tersedia
  const snap = '/tmp/gudang-v194/hashes-before.txt';
  if (fs.existsSync(snap)) {
    for (const line of fs.readFileSync(snap, 'utf8').trim().split('\n')) {
      const [hash, file] = line.trim().split(/\s+/);
      if (!hash || !file || file.includes('customerAPI')) continue;
      const full = path.join(root, file);
      if (!fs.existsSync(full)) continue;
      const now = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      ok(now === hash, `file pembayaran tidak berubah: ${file}`);
    }
  } else {
    console.log('skip - snapshot hash pembayaran tidak tersedia');
  }
  console.log(`\n${n} pemeriksaan gudang v194 lulus. Belum terbukti HP fisik/live.`);
})().catch(e => { console.error(e); process.exit(1); });
