'use strict';
/**
 * Regresi chat teknisi <-> pelanggan per tiket, admin melihat semua.
 * Fungsional memakai database sementara sungguhan; jalur API/portal/APK
 * diperiksa statis (kasir ditolak, offline sync, halaman admin).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-ticket-chat-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:10:00');
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open', created_at DATETIME, updated_at DATETIME
  );
  INSERT INTO customers VALUES (1, 'Jajang', '0812', 'Mendem'), (2, 'Pelanggan Lain', '0813', 'Lain');
  INSERT INTO technicians VALUES (7, 'Teknisi Uji'), (8, 'Teknisi Lain');
  INSERT INTO tickets VALUES
    (10, 1, 7, 'Internet mati', 'in_progress', '2026-12-21 05:00:00', '2026-12-21 06:00:00'),
    (11, 1, NULL, 'Belum diambil', 'open', '2026-12-21 05:10:00', '2026-12-21 05:10:00'),
    (12, 2, 7, 'Milik orang lain', 'in_progress', '2026-12-21 05:20:00', '2026-12-21 05:20:00'),
    (13, 1, 7, 'Sudah ditutup', 'closed', '2026-12-21 05:30:00', '2026-12-21 06:30:00');
`);

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
const chat = require('../services/ticketChatService');

const customer = { role: 'customer', id: 1, name: 'Jajang' };
const otherCustomer = { role: 'customer', id: 2, name: 'Pelanggan Lain' };
const tech = { role: 'tech', id: 7, name: 'Teknisi Uji' };
const otherTech = { role: 'tech', id: 8, name: 'Teknisi Lain' };
const admin = { role: 'admin', id: 0, name: 'Admin' };

function throws(fn, pattern, msg) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  ok(err && pattern.test(err.message), msg);
}

const first = chat.postMessage(customer, 10, { message: 'Internet mati sejak pagi', clientMessageId: 'c-1' });
ok(!first.duplicate && first.message.senderRole === 'customer', 'pelanggan pemilik bisa chat di tiketnya');
const dup = chat.postMessage(customer, 10, { message: 'Internet mati sejak pagi', clientMessageId: 'c-1' });
ok(dup.duplicate && dup.message.id === first.message.id, 'kirim ulang offline tidak dobel');
throws(() => chat.postMessage(customer, 11, { message: 'x', clientMessageId: 'c-1' }),
  /tiket lain/, 'clientMessageId sama untuk tiket lain ditolak');

const reply = chat.postMessage(tech, 10, { message: 'Saya meluncur sekarang', clientMessageId: 't-1' });
ok(reply.message.senderRole === 'tech' && reply.message.technicianId === 7, 'teknisi ditugaskan bisa membalas');
const adminMsg = chat.postMessage(admin, 10, { message: 'Admin memantau, mohon kabari hasilnya' });
ok(adminMsg.message.senderRole === 'admin', 'admin bisa ikut membalas sebagai Admin');

const asCustomer = chat.listMessages(customer, 10);
ok(asCustomer.messages.length === 3 && asCustomer.unread === 2,
  'pelanggan melihat teknisi+admin, unread benar');
const asTech = chat.listMessages(tech, 10);
ok(asTech.messages.length === 3 && asTech.unread === 2, 'teknisi melihat pelanggan+admin, unread benar');
const asAdmin = chat.listMessages(admin, 10);
ok(asAdmin.messages.length === 3 && asAdmin.unread === 2, 'admin melihat semua pesan tiket');

throws(() => chat.listMessages(otherCustomer, 10), /bukan milik Anda/,
  'pelanggan lain tidak bisa membaca chat');
throws(() => chat.postMessage(otherCustomer, 10, { message: 'intip' }), /bukan milik Anda/,
  'pelanggan lain tidak bisa mengirim chat');
throws(() => chat.listMessages(otherTech, 10), /ditugaskan|Ambil tiket/,
  'teknisi lain tidak bisa membaca chat tiket bukan miliknya');
throws(() => chat.listMessages(tech, 11), /Ambil tiket/,
  'tiket pool belum diambil tidak terbuka ke teknisi mana pun');
const poolMsg = chat.postMessage(customer, 11, { message: 'Mohon segera ditangani' });
ok(poolMsg.message.id > 0, 'pelanggan tetap bisa menulis sebelum teknisi ditugaskan');
ok(chat.listMessages(admin, 11).messages.length === 1, 'admin tetap melihat chat tiket belum ditugaskan');

throws(() => chat.postMessage(customer, 13, { message: 'halo' }), /ditutup/,
  'tiket closed hanya bisa dibaca');
throws(() => chat.postMessage(customer, 10, { message: '   ' }), /kosong/,
  'pesan kosong ditolak');
throws(() => chat.listMessages({ role: 'cashier', id: 3 }, 10), /tidak dapat mengakses/,
  'kasir ditolak dari chat teknisi-pelanggan');

chat.markRead(customer, 10);
ok(chat.unreadFor(customer, 10) === 0, 'tandai terbaca pelanggan bekerja');
chat.markRead(admin, 10);
ok(chat.unreadFor(admin, 10) === 0, 'tandai terbaca admin bekerja');
ok(chat.unreadTotalForTech(7) === 2, 'total unread teknisi menghitung pelanggan+admin');

const conv = chat.listConversationsForAdmin({});
ok(conv.conversations.length === 2 && conv.totalUnread === 1,
  'daftar semua percakapan admin + total unread benar');
ok(conv.conversations.some(c => c.ticket_id === 10 && c.customer_name === 'Jajang' && c.technician_name === 'Teknisi Uji'),
  'percakapan admin memuat nama pelanggan dan teknisi');
ok(chat.listConversationsForAdmin({ q: 'Jajang' }).conversations.length === 2,
  'pencarian percakapan admin bekerja');

// ── Jalur permukaan (statis) ──
const api = read('routes/customerAPI.js');
ok(api.includes("router.get('/tickets/:id/chat', requireCustomerApiAuth"),
  'API pelanggan membaca chat tiket sendiri');
ok(api.includes("router.post('/tickets/:id/chat', requireCustomerApiAuth"),
  'API pelanggan mengirim chat');
ok(api.includes("router.get('/app/tech/tickets/:id/customer-chat', requireTechApiAuth"),
  'API teknisi membaca chat pelanggan');
ok(api.includes("case 'ticket_customer_chat'"), 'chat teknisi masuk antrean offline sync');
ok(api.includes("router.get('/app/admin/ticket-chats', requireAdminApiAuth, requireAdminOnlyApiAuth"),
  'API admin semua percakapan khusus admin utama (kasir ditolak)');
ok(api.includes("Kasir tidak dapat mengakses chat teknisi-pelanggan"),
  'endpoint teknisi menolak kasir tegas');
ok(api.includes("type: 'ticket_chat'"), 'pesan baru jadi notifikasi admin');

const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes("router.get('/ticket-chats', requireAdminSession, restrictToAdmin"),
  'halaman admin semua chat khusus admin utama');
ok(fs.existsSync(path.join(root, 'views/admin/ticket_chats.ejs')), 'view admin chat ada');
ok(read('services/sidebarMenuService.js').includes("key: 'ticket_chats'"),
  'menu sidebar Chat Teknisi–Pelanggan ada');

const portal = read('routes/customerPortal.js');
ok(portal.includes("router.get('/tickets/:id/chat', requireCustomerSession"),
  'portal pelanggan membuka chat tiket sendiri');
ok(read('views/dashboard.ejs').includes('/chat" class="btn btn-info'),
  'dashboard pelanggan ada tombol Chat Teknisi');
ok(fs.existsSync(path.join(root, 'views/customer/ticket_chat.ejs')), 'view chat pelanggan ada');

const techKotlin = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(techKotlin.includes('Chat Pelanggan (admin bisa melihat)') &&
   techKotlin.includes('"ticket_customer_chat"'),
  'APK teknisi chat pelanggan + antrean offline');
const custKotlin = read('android-app/app/src/main/java/net/gobes/billing/ui/tickets/TicketsFragment.kt');
ok(custKotlin.includes('Chat Teknisi') && custKotlin.includes('getTicketChat'),
  'APK pelanggan tombol + dialog chat teknisi');
const adminKotlin = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminTicketsFragment.kt');
ok(adminKotlin.includes('Lihat Chat Teknisi–Pelanggan') &&
   adminKotlin.includes('/api/customer/app/admin/tickets/$ticketId/chat'),
  'APK admin melihat chat per tiket');
ok(read('config/database.js').includes('CREATE TABLE IF NOT EXISTS ticket_chat_messages'),
  'skema tabel chat dibuat saat database dibuka');

console.log(`\n${n} pemeriksaan lulus.`);
