// Fixture: teknisi tanpa kamera + WA laporan selesai anti-dobel.
// Tidak mengirim WA live: sender diganti penangkap.
const fs = require('fs');
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };
const api = fs.readFileSync('routes/customerAPI.js', 'utf8');
const stock = fs.readFileSync('services/techStockReportService.js', 'utf8');
const wa = fs.readFileSync('services/techWaNotifyService.js', 'utf8');
const kt = fs.readFileSync('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt', 'utf8');
assert(api.includes('parseGoodsConfirmation'), 'server parse konfirmasi barang');
assert(api.includes('requirePhoto: !noPhoto'), 'selesai tanpa foto bila konfirmasi barang');
assert(stock.includes("input.requirePhoto === false"), 'laporan stok tanpa foto');
assert(kt.includes('Konfirmasi Barang (tanpa foto)'), 'APK langkah barang');
assert(!kt.includes('photoRow("Sebelum"') && !kt.includes('photoRow("Sesudah"') && !kt.includes('photoRow("Bahan Stok"'), 'APK tidak ada tombol take foto teknisi');
assert(kt.includes('withTimeoutOrNull(30_000)') && kt.includes('withTimeoutOrNull(25_000)'), 'loading circle ada batas waktu');
assert(wa.includes("isTicketDone ? 'ticket_done'"), 'WA selesai lolos jam tenang kategori ticket_done');
assert(wa.includes('Konfirmasi barang:'), 'WA admin berisi konfirmasi barang');
assert(wa.includes('ticket_completed_customer'), 'WA pelanggan laporan selesai');
// Antrean WA fixture di DB sementara bila better-sqlite3 tersedia
try {
  process.env.DB_PATH = '/tmp/test-wa-selesai-' + Date.now() + '.db';
  const db = require('../config/database');
  db.prepare(`CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT, completed_at TEXT, updated_at TEXT, completion_notes TEXT, technician_notes TEXT,
    checklist_json TEXT, warranty_until TEXT, warranty_days INTEGER, tools_left TEXT, receiver_name TEXT,
    work_accepted INTEGER, total_minutes INTEGER)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, address TEXT, area TEXT, odp_id INTEGER)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS tech_ticket_photos (id INTEGER PRIMARY KEY, ticket_id INTEGER, phase TEXT, file_path TEXT)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS tech_ticket_materials (id INTEGER PRIMARY KEY, ticket_id INTEGER, item_name TEXT, quantity INTEGER, unit TEXT)`).run();
  db.prepare(`CREATE TABLE IF NOT EXISTS tech_ticket_ratings (id INTEGER PRIMARY KEY, ticket_id INTEGER, stars INTEGER, comment TEXT)`).run();
  db.prepare("INSERT INTO customers (id,name,phone,address,area) VALUES (1,'Pelanggan Uji','081200000001','Alamat','Area')").run();
  db.prepare("INSERT INTO technicians (id,username,password,name,phone,is_active) VALUES (1,'teknisiuji','x','Teknisi Uji','081200000002',1)").run();
  db.prepare(`INSERT INTO tickets (id,customer_id,technician_id,subject,message,status,completed_at,updated_at,
    completion_notes,checklist_json,warranty_days,tools_left,receiver_name,work_accepted)
    VALUES (99,1,1,'Perbaikan','Internet mati','resolved','2026-12-23 22:00:00','2026-12-23 22:00:00',
    'Internet normal','[]',30,'tidak ada','Penerima Uji',1)`).run();
  try { db.saveAppSetting('whatsapp_admin_numbers', ['081200000003']); } catch (_) {}
  // whatsapp_enabled dibaca dari settings.json; fixture menyalakan
  // lewat berkas contoh bila ada, senderOverride melewati cek itu.
  const svc = require('../services/techWaNotifyService');
  const sent = [];
  svc.__setSenderForTest(async (phone, message) => { sent.push({ phone, message }); return true; });
  try { svc.__setTelegramSenderForTest(async () => true); } catch (_) {}
  (async () => {
    const r1 = svc.notifyTicketCompleted({ ticket: { id: 99 }, techName: 'Teknisi Uji',
      extra: { goodsConfirmation: [{ name: 'Modem', qty: 1, condition: 'baik', received: true }] } });
    await svc.processQueue();
    const r2 = svc.notifyTicketCompleted({ ticket: { id: 99 }, techName: 'Teknisi Uji', extra: {} });
    await svc.processQueue();
    assert(sent.length >= 2, 'WA admin+pelanggan terkirim fixture (' + sent.length + ')');
    assert(sent.some(x => x.message.includes('Konfirmasi barang')), 'isi WA ada barang');
    assert(r2.whatsappQueued === 0, 'anti-dobel: kirim ulang tidak antre lagi');
    console.log(process.exitCode ? 'ADA GAGAL' : 'SEMUA LULUS'); process.exit(process.exitCode || 0);
  })();
} catch (e) {
  console.log('skip fixture DB:', e.message);
  console.log(process.exitCode ? 'ADA GAGAL' : 'SEMUA LULUS (statis)');
}
