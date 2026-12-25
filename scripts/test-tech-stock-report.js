'use strict';
/**
 * Regresi laporan stok teknisi wajib.
 * Database sementara sungguhan: potong stok, idempotent, verifikasi,
 * penolakan mengembalikan stok tepat sekali, serial, dan deklarasi none.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-stock-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'in_progress',
    photos TEXT DEFAULT '[]', photo_metadata TEXT DEFAULT '[]',
    updated_at DATETIME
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
  INSERT INTO technicians VALUES (1, 'Teknisi Uji');
  INSERT INTO customers VALUES (1, 'Pelanggan Uji', 'Mendem');
  INSERT INTO tickets (id, customer_id, technician_id, subject) VALUES (10, 1, 1, 'Pasang baru');
  INSERT INTO tickets (id, customer_id, technician_id, subject) VALUES (11, 1, 1, 'Perbaikan');
  INSERT INTO inventory_items (id, name, unit, min_stock) VALUES
    (1, 'Router', 'pcs', 1),
    (2, 'Dropcore', 'meter', 50),
    (3, 'Patchcore', 'pcs', 5),
    (4, 'Ties', 'pcs', 10);
  INSERT INTO inventory_stock (id, item_id, serial_number, quantity) VALUES
    (1, 1, 'SN-ROUTER-1', 1),
    (2, 2, NULL, 300),
    (3, 2, NULL, 400),
    (4, 3, NULL, 20),
    (5, 4, NULL, 50);
`);
const svc = stockReports._withDb(db);
const pad2 = n => String(n).padStart(2, '0');
const nowDate = new Date();
const capturedAt = `${nowDate.getFullYear()}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())} ` +
  `${pad2(nowDate.getHours())}:${pad2(nowDate.getMinutes())}:${pad2(nowDate.getSeconds())}`;
const photoMeta = {
  stockPhotoMeta: {
    source: 'camera', isLiveCamera: true, capturedAt,
    lat: -7.123456, lng: 108.654321, accuracy: 5
  }
};
svc.ensureSchema();
const available = itemId => Number(db.prepare(
  "SELECT COALESCE(SUM(quantity),0) s FROM inventory_stock WHERE item_id=? AND status='available'"
).get(itemId).s);

throwsWith(() => svc.create({
  technicianId: 1, ticketId: 10, customerId: 1, ...photoMeta, photoPath: '/uploads/x.jpg'
}), 'Laporan stok wajib', 'tanpa deklarasi stok ditolak');
throwsWith(() => svc.create({
  technicianId: 1, ticketId: 10, customerId: 1, usageStatus: 'used', items: [],
  ...photoMeta, photoPath: '/uploads/x.jpg'
}), 'minimal satu barang', 'used tanpa barang ditolak');
throwsWith(() => svc.create({
  technicianId: 1, usageStatus: 'used', items: [{ itemId: 3, quantity: 1 }],
  note: 'uji', requirePhoto: true, requireNote: true
}), 'Foto barang/pekerjaan wajib', 'laporan mandiri tanpa foto ditolak');
ok(available(2) === 700 && available(3) === 20, 'penolakan validasi tidak memotong stok');
throwsWith(() => svc.create({
  technicianId: 1, usageStatus: 'used', items: [{ itemId: 3, quantity: 1 }],
  note: 'uji galeri', photoPath: '/uploads/x.jpg',
  stockPhotoMeta: { source: 'gallery', capturedAt, lat: -7.1, lng: 108.6 }
}), 'bukan galeri', 'foto barang dari galeri ditolak');
throwsWith(() => svc.create({
  technicianId: 1, usageStatus: 'used', items: [{ itemId: 3, quantity: 1 }],
  note: 'uji tanpa gps', photoPath: '/uploads/x.jpg',
  stockPhotoMeta: { source: 'camera', isLiveCamera: true, capturedAt }
}), 'GPS valid', 'foto barang tanpa GPS ditolak');
throwsWith(() => svc.create({
  technicianId: 1, usageStatus: 'used', items: [{ itemId: 3, quantity: 1 }],
  note: 'uji tanpa waktu', photoPath: '/uploads/x.jpg',
  stockPhotoMeta: { source: 'camera', isLiveCamera: true, lat: -7.1, lng: 108.6 }
}), 'cap waktu', 'foto barang tanpa cap waktu ditolak');
throwsWith(() => svc.create({
  technicianId: 1, ticketId: 11, usageStatus: 'none', items: [],
  ...photoMeta, photoPath: '/uploads/x.jpg'
}), 'wajib alasan', 'tidak pakai bahan tanpa alasan ditolak');
ok(available(3) === 20, 'penolakan bukti foto/alasan tidak memotong stok');

const report = svc.create({
  technicianId: 1,
  technicianName: 'Teknisi Uji',
  ticketId: 10,
  customerId: 1,
  customerName: 'Pelanggan Uji',
  usageStatus: 'used',
  source: 'ticket_complete',
  ...photoMeta, photoPath: '/uploads/tickets/after.jpg',
  clientReportId: 'report-uji-1',
  requirePhoto: true,
  items: [
    { itemId: 1, serialNumber: 'SN-ROUTER-1', quantity: 1, clientItemId: 'report-uji-1-1' },
    { itemId: 2, quantity: 500, clientItemId: 'report-uji-1-2' },
    { itemId: 3, quantity: 10, clientItemId: 'report-uji-1-3' },
    { itemId: 4, quantity: 10, clientItemId: 'report-uji-1-4' }
  ]
});
ok(report.status === 'pending' && report.items.length === 4, 'laporan contoh Imam masuk pending dengan 4 barang');
ok(report.photo_source === 'camera' && report.photo_is_live_camera === 1 &&
   report.photo_captured_at === capturedAt && report.photo_lat === -7.123456 &&
   report.photo_lng === 108.654321,
  'cap waktu dan GPS foto barang tersimpan di laporan');
ok(available(1) === 0 && available(2) === 200 && available(3) === 10 && available(4) === 40,
  'router/dropcore 500/patchcore 10/ties 10 langsung mengurangi stok');
ok(db.prepare("SELECT status FROM inventory_stock WHERE serial_number='SN-ROUTER-1'").get().status === 'assigned',
  'router berserial menjadi assigned ke pelanggan');
ok(db.prepare('SELECT COUNT(*) c FROM tech_ticket_materials WHERE report_id=?').get(report.id).c === 4,
  'bahan tiket terhubung ke laporan');
ok(db.prepare('SELECT COUNT(*) c FROM inventory_logs WHERE stock_report_id=? AND type=\'out\'').get(report.id).c === 4,
  'mutasi keluar tercatat per barang');
ok(db.prepare('SELECT stock_usage_status, stock_report_id FROM tickets WHERE id=10').get().stock_usage_status === 'used',
  'tiket ditandai laporan stok used');

const duplicate = svc.create({
  technicianId: 1, ticketId: 10, customerId: 1, usageStatus: 'used',
  source: 'ticket_complete',
  ...photoMeta, photoPath: '/uploads/tickets/after.jpg', clientReportId: 'report-uji-1',
  items: [
    { itemId: 1, serialNumber: 'SN-ROUTER-1', quantity: 1, clientItemId: 'report-uji-1-1' },
    { itemId: 2, quantity: 500, clientItemId: 'report-uji-1-2' },
    { itemId: 3, quantity: 10, clientItemId: 'report-uji-1-3' },
    { itemId: 4, quantity: 10, clientItemId: 'report-uji-1-4' }
  ]
});
ok(duplicate.duplicate === true && duplicate.id === report.id && available(2) === 200,
  'kirim ulang clientReportId tidak memotong stok lagi');
throwsWith(() => svc.create({
  technicianId: 1, ticketId: 11, customerId: 1, usageStatus: 'used',
  ...photoMeta, photoPath: '/uploads/x.jpg', clientReportId: 'report-uji-1',
  items: [{ itemId: 3, quantity: 1 }]
}), 'sudah dipakai', 'clientReportId tidak bisa dipakai laporan lain');

const verified = svc.verify(report.id, { decision: 'verified', actor: 'Admin Uji', note: 'Foto dan jumlah cocok' });
ok(verified.status === 'verified' && available(2) === 200, 'verifikasi admin tidak mengubah stok lagi');
throwsWith(() => svc.verify(report.id, { decision: 'rejected', actor: 'Admin Uji', note: 'coba lagi' }),
  'tidak bisa diproses ulang', 'laporan terverifikasi tidak bisa ditolak ulang');

const noneReport = svc.create({
  technicianId: 1, ticketId: 11, customerId: 1, usageStatus: 'none',
  noMaterialReason: 'Hanya setting ulang modem, tidak ada barang diganti',
  ...photoMeta, photoPath: '/uploads/tickets/after-none.jpg', clientReportId: 'report-none-1',
  requirePhoto: true, items: []
});
ok(noneReport.usage_status === 'none' && noneReport.items.length === 0,
  'deklarasi tidak pakai bahan tercatat tanpa potong stok');
ok(noneReport.no_material_reason.includes('setting ulang modem'),
  'alasan tidak pakai bahan tersimpan terpisah');
ok(svc.validForTicket(11)?.id === noneReport.id,
  'laporan none berfoto GPS dan beralasan sah membuka penyelesaian');
ok(db.prepare('SELECT stock_usage_status FROM tickets WHERE id=11').get().stock_usage_status === 'none',
  'tiket ditandai laporan stok none');

const rejectReport = svc.create({
  technicianId: 1, usageStatus: 'used', source: 'standalone',
  note: 'Perbaikan ODP', ...photoMeta, photoPath: '/uploads/stock-reports/bukti.jpg',
  clientReportId: 'report-reject-1', requirePhoto: true, requireNote: true,
  items: [
    { itemId: 2, quantity: 150, clientItemId: 'report-reject-1-2' },
    { itemId: 3, quantity: 5, clientItemId: 'report-reject-1-3' }
  ]
});
ok(available(2) === 50 && available(3) === 5, 'laporan mandiri memotong stok lintas batch FIFO');
throwsWith(() => svc.verify(rejectReport.id, { decision: 'rejected', actor: 'Admin Uji', note: '' }),
  'Alasan penolakan', 'tolak tanpa alasan ditolak');
const rejected = svc.verify(rejectReport.id, {
  decision: 'rejected', actor: 'Admin Uji', note: 'Jumlah tidak cocok dengan foto'
});
ok(rejected.status === 'rejected' && available(2) === 200 && available(3) === 10,
  'penolakan admin mengembalikan stok tepat seperti sebelum laporan');
ok(db.prepare("SELECT COUNT(*) c FROM inventory_logs WHERE stock_report_id=? AND type='return'").get(rejectReport.id).c === 2,
  'mutasi pengembalian tercatat');
throwsWith(() => svc.verify(rejectReport.id, { decision: 'rejected', actor: 'Admin Uji', note: 'lagi' }),
  'tidak bisa diproses ulang', 'penolakan tidak mengembalikan stok dua kali');
ok(available(2) === 200, 'stok tetap sesudah percobaan proses ulang');
const corrected = svc.create({
  technicianId: 1, usageStatus: 'used', source: 'standalone',
  note: 'Koreksi perbaikan ODP', ...photoMeta, photoPath: '/uploads/stock-reports/koreksi.jpg',
  clientReportId: 'report-reject-1', requirePhoto: true, requireNote: true,
  items: [{ itemId: 3, quantity: 2, clientItemId: 'report-reject-1-3' }]
});
ok(corrected.id !== rejectReport.id && corrected.status === 'pending' && available(3) === 8,
  'laporan koreksi sesudah ditolak masuk sebagai laporan baru');
const correctedDuplicate = svc.create({
  technicianId: 1, usageStatus: 'used', source: 'standalone',
  note: 'Koreksi perbaikan ODP', ...photoMeta, photoPath: '/uploads/stock-reports/koreksi.jpg',
  clientReportId: 'report-reject-1', requirePhoto: true, requireNote: true,
  items: [{ itemId: 3, quantity: 2, clientItemId: 'report-reject-1-3' }]
});
ok(correctedDuplicate.duplicate === true && correctedDuplicate.id === corrected.id && available(3) === 8,
  'retry laporan koreksi tetap idempotent');

throwsWith(() => svc.create({
  technicianId: 1, usageStatus: 'used', note: 'uji stok kurang',
  ...photoMeta, photoPath: '/uploads/x.jpg', requirePhoto: true, requireNote: true,
  items: [{ itemId: 3, quantity: 999 }]
}), 'tidak cukup', 'stok tidak cukup ditolak');
ok(available(3) === 8, 'transaksi gagal tidak mengubah stok sebagian');
ok(svc.pendingCount() === 2, 'antrean pending deklarasi none + laporan koreksi');

ok(svc.validForTicket(10)?.status === 'verified', 'laporan terverifikasi sah membuka penyelesaian tiket');
ok(svc.validForTicket(11)?.usage_status === 'none', 'deklarasi none berfoto sah membuka penyelesaian tiket');
db.prepare("INSERT INTO tickets (id, customer_id, technician_id, subject) VALUES (12, 1, 1, 'Perbaikan ditolak')").run();
const ticketReject = svc.create({
  technicianId: 1, ticketId: 12, customerId: 1, usageStatus: 'used',
  ...photoMeta, photoPath: '/uploads/stock-reports/ditolak.jpg', clientReportId: 'report-ticket-reject',
  requirePhoto: true, items: [{ itemId: 3, quantity: 1, clientItemId: 'report-ticket-reject-1' }]
});
ok(svc.validForTicket(12)?.id === ticketReject.id, 'laporan pending sah sebelum verifikasi admin');
svc.verify(ticketReject.id, { decision: 'rejected', actor: 'Admin Uji', note: 'Foto tidak sesuai jumlah' });
ok(svc.validForTicket(12) === null, 'laporan ditolak tidak lagi membuka penyelesaian tiket');
ok(db.prepare('SELECT stock_usage_status, stock_report_id FROM tickets WHERE id=12').get().stock_usage_status === '',
  'penanda stok tiket dikosongkan sesudah laporan ditolak');
ok(available(3) === 8, 'penolakan laporan tiket mengembalikan stok tepat sekali');

// Jalur aplikasi: semua pintu penyelesaian teknisi memakai kewajiban yang sama.
const api = read('routes/customerAPI.js');
ok(api.includes("router.post('/app/tech/stock-usage'"), 'endpoint laporan stok mandiri ada');
ok(api.includes("case 'stock_usage'"), 'offline sync laporan stok mandiri ada');
ok(api.includes('Laporan stok wajib sebelum tiket selesai'), 'complete tiket wajib deklarasi stok');
ok(api.includes('assertLegacyTicketStockDeclaration(req, ticketId'), 'API tiket lama pertama tidak bisa bypass');
ok(api.includes('assertLegacyTicketStockDeclaration(req, req.params.id'), 'API tiket lama kedua tidak bisa bypass');
ok(api.includes("techUpload.single('photo')") && api.includes('Foto bukti laporan stok wajib'),
  'bahan langsung wajib foto bukti');
const admin = read('routes/adminPortal.js');
ok(admin.includes("/inventory/tech-stock-reports/:id/verify") && admin.includes('restrictToAdmin'),
  'verifikasi admin khusus admin utama');
const inventoryView = read('views/admin/inventory.ejs');
ok(inventoryView.includes('Laporan Pengeluaran / Penggunaan Stok Teknisi') &&
   inventoryView.includes('Tolak &amp; Kembalikan Stok'),
  'tab admin laporan stok + tolak kembali stok tampil');
const techWeb = read('routes/techPortal.js') + read('views/tech/dashboard.ejs');
ok(techWeb.includes("router.post('/stock-usage'") && techWeb.includes('Tidak pakai bahan'),
  'portal web teknisi punya laporan mandiri + deklarasi none');
const android = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
// Keputusan Imam: teknisi APK tanpa take foto sama sekali; bukti
// diganti konfirmasi barang simpel tanpa kamera. Fitur alasan
// none tidak hilang; padanan sekarang confirmationMode barang +
// noPhoto + goodsConfirmation + clientStockReportId.
ok(android.includes('noMaterialReasonDraft') && android.includes('payload.put("noMaterialReason"') &&
   android.includes('.put("confirmationMode", "barang")') &&
   android.includes('.put("noPhoto", true)') &&
   android.includes('"goodsConfirmation"') &&
   android.includes('payload.put("clientStockReportId"'),
  'Android mewajibkan alasan none dan mengirim konfirmasi barang tanpa foto');
ok(techWeb.includes('name="no_material_reason"') && techWeb.includes('stock-photo-captured-at') &&
   techWeb.includes('stampStockPhoto'),
  'portal web teknisi mewajibkan alasan dan mencatat cap waktu GPS foto');
ok(inventoryView.includes('Alasan tidak pakai bahan') && inventoryView.includes('Foto barang:'),
  'admin melihat alasan none serta cap waktu GPS foto barang');
ok(android.includes('Laporan Stok Barang (wajib dipilih)') &&
   android.includes('payload.put("stockUsage"') &&
   android.includes('"stock_usage"'),
  'Android wajib pilih stok dan bisa laporan mandiri offline');
ok(read('services/anomalyHealthService.js').includes('Laporan stok teknisi menunggu verifikasi'),
  'pending verifikasi muncul sebagai peringatan admin');
ok(api.includes('Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu') &&
   admin.includes('Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu') &&
   read('services/whatsappBot.mjs').includes('Teknisi wajib mengirim konfirmasi barang/laporan stok dulu'),
  'admin API/web dan WhatsApp tidak bisa bypass laporan stok tiket teknisi');

ok(api.includes('validTicketStockReport(Number(ticketId))') &&
   admin.includes('validTicketStockReport(Number(ticketId))') &&
   read('services/whatsappBot.mjs').includes('validTicketStockReport(id)'),
  'admin API/web dan WhatsApp hanya menerima laporan stok sah');
ok(read('routes/techPortal.js').includes("['resolved', 'closed'].includes(status)"),
  'portal web teknisi status closed juga wajib laporan stok');
ok(admin.includes('Tiket baru tidak bisa langsung selesai'),
  'admin tidak bisa membuat tiket langsung selesai tanpa laporan stok');
const techHome = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
ok(techHome.includes('Buka Formulir Pengerjaan') && !techHome.includes('updateTicketStatus(task.id, "resolved"'),
  'beranda APK tidak punya selesai cepat tanpa laporan stok');
ok(read('services/anomalyHealthService.js').includes('Laporan stok ditolak perlu koreksi'),
  'tiket selesai dengan laporan ditolak muncul sebagai anomali koreksi');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`test-tech-stock-report: ${n} lulus`);
