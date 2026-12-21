'use strict';
/** Regresi arsip chat per tiket: gabung sumber, cari, snapshot, ekspor, awet sesudah tiket dihapus. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const archives = require('../services/ticketChatArchiveService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-arsip-chat-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-21 07:10:00');
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open',
    created_at TEXT DEFAULT '2026-12-21 06:00:00',
    updated_at TEXT DEFAULT '2026-12-21 06:30:00'
  );
  CREATE TABLE tech_chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    technician_id INTEGER, ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    sender_role TEXT, sender_id INTEGER DEFAULT 0, sender_name TEXT DEFAULT '',
    message TEXT DEFAULT '', attachment_path TEXT DEFAULT '',
    client_message_id TEXT, created_at TEXT
  );
  CREATE TABLE ticket_chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    customer_id INTEGER, technician_id INTEGER,
    sender_role TEXT, sender_id INTEGER DEFAULT 0, sender_name TEXT DEFAULT '',
    message TEXT DEFAULT '', client_message_id TEXT, created_at TEXT
  );
  INSERT INTO customers VALUES (1, 'Jajang');
  INSERT INTO technicians VALUES (1, 'Teknisi Satu');
  INSERT INTO tickets VALUES (10, 1, 1, 'Internet mati', 'resolved',
    '2026-12-21 06:00:00', '2026-12-21 06:30:00');
  INSERT INTO tickets VALUES (11, 1, 1, 'Tiket lain', 'open',
    '2026-12-21 06:00:00', '2026-12-21 06:30:00');
  INSERT INTO ticket_chat_messages
    (ticket_id, customer_id, technician_id, sender_role, sender_id, sender_name, message, created_at)
    VALUES (10, 1, 1, 'customer', 1, 'Jajang', 'Internet mati sejak pagi', '2026-12-21 06:05:00');
  INSERT INTO ticket_chat_messages
    (ticket_id, customer_id, technician_id, sender_role, sender_id, sender_name, message, created_at)
    VALUES (10, 1, 1, 'tech', 1, 'Teknisi Satu', 'Saya meluncur, RX dicek di lokasi', '2026-12-21 06:10:00');
  INSERT INTO tech_chat_messages
    (technician_id, ticket_id, sender_role, sender_id, sender_name, message, created_at)
    VALUES (1, 10, 'admin', 0, 'Cyber', 'Pantau sampai online lagi', '2026-12-21 06:12:00');
  INSERT INTO ticket_chat_messages
    (ticket_id, customer_id, technician_id, sender_role, sender_id, sender_name, message, created_at)
    VALUES (11, 1, 1, 'customer', 1, 'Jajang', 'Pesan tiket lain jangan ikut', '2026-12-21 06:13:00');
`);

const live = archives.getTicketChatArchive(db, 10);
ok(live.total_messages === 3, 'arsip menggabungkan chat pelanggan-teknisi dan chat admin-teknisi');
ok(live.messages[0].sender_role === 'customer' && live.messages[2].sender_role === 'admin',
  'urutan arsip kronologis');
ok(!live.messages.some(m => m.message.includes('tiket lain')), 'chat tiket lain tidak tercampur');
ok(live.ticket.customer_name === 'Jajang' && live.ticket.technician_name === 'Teknisi Satu',
  'identitas tiket ikut di arsip');

const found = archives.getTicketChatArchive(db, 10, { search: 'RX dicek' });
ok(found.filtered_messages === 1 && found.messages[0].sender_name === 'Teknisi Satu',
  'pencarian kata di arsip bekerja');

const list = archives.listTicketChatArchives(db, {});
ok(list.length === 2 && list.find(r => r.ticket_id === 10).message_count === 3,
  'daftar arsip menghitung semua sumber chat per tiket');
ok(archives.listTicketChatArchives(db, { search: 'jajang' }).length === 2,
  'daftar arsip bisa dicari nama pelanggan');

const saved = archives.archiveTicketChat(db, 10, { archivedBy: 'Cyber' });
ok(saved.archived && saved.archived_by === 'Cyber' && saved.total_messages === 3,
  'snapshot arsip tersimpan');
const again = archives.archiveTicketChat(db, 10, { archivedBy: 'Cyber' });
ok(again.transcript_hash === saved.transcript_hash, 'snapshot ulang idempotent, hash sama');
ok(db.prepare('SELECT COUNT(*) c FROM ticket_chat_archives').get().c === 1,
  'satu tiket satu baris arsip');

const transcript = archives.formatTranscript(saved);
ok(transcript.includes('ARSIP CHAT PER TIKET') && transcript.includes('Jajang (Pelanggan)'),
  'ekspor transkrip memuat kepala dan pengirim');
ok(transcript.includes('Created by Cyber 004'), 'ekspor memuat kredit Cyber 004');

// Tiket dihapus: chat pelanggan cascade hilang, chat teknisi SET NULL,
// tetapi snapshot arsip harus tetap bisa dibuka admin.
db.prepare('DELETE FROM tickets WHERE id = 10').run();
const afterDelete = archives.getTicketChatArchive(db, 10);
ok(afterDelete.total_messages === 3 && afterDelete.ticket.subject === 'Internet mati',
  'arsip tetap utuh sesudah tiket dihapus');
const rearchive = archives.archiveTicketChat(db, 10, { archivedBy: 'Cyber' });
ok(rearchive.total_messages === 3, 'arsip ulang sesudah tiket dihapus tidak menimpa kosong');
ok(archives.listTicketChatArchives(db, {}).some(r => r.ticket_id === 10 && r.archived),
  'daftar arsip tetap menampilkan tiket terhapus yang sudah diarsipkan');

let threw = false;
try { archives.getTicketChatArchive(db, 999); } catch (e) { threw = /tidak ditemukan/.test(e.message); }
ok(threw, 'tiket tidak ada ditolak jelas');

// Permukaan aplikasi.
const admin = read('routes/adminPortal.js');
ok(admin.includes("'/tickets/:id/chat-archive'") && admin.includes("chat-archive/export"),
  'route web admin arsip + ekspor ada');
ok(admin.includes('requireTicketChatArchiveAdmin') && admin.includes('isCashier'),
  'kasir ditolak membuka arsip chat tiket');
const api = read('routes/customerAPI.js');
ok(api.includes("'/app/admin/ticket-chat-archives'")
  && api.includes("'/app/admin/tickets/:id/chat-archive'"),
  'API admin APK arsip chat ada');
const ui = read('views/admin/tickets.ejs');
ok(ui.includes('chat-archive-btn') && ui.includes('chatArchiveModal')
  && ui.includes('Simpan Arsip') && ui.includes('Ekspor .txt'),
  'tombol dan modal arsip tampil di daftar tiket');
ok(ui.includes('body.textContent = m.message'), 'isi chat dirender aman textContent');
const schema = read('config/database.js');
ok(schema.includes('CREATE TABLE IF NOT EXISTS ticket_chat_archives'),
  'tabel arsip masuk skema database permanen');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/ticketChatArchiveService.js'")
  && updater.includes("'scripts/test-arsip-chat-tiket.js'"),
  'service dan tes arsip terdaftar permanen updater');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan arsip chat tiket lulus.`);
