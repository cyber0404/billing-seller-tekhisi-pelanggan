'use strict';
/**
 * Regresi kata kasar chat teknisi <-> pelanggan terdeteksi admin:
 * deteksi tahan akal-akalan ejaan, anti salah tuduh, pesan ditandai +
 * tersamar untuk lawan bicara, admin lihat asli + notifikasi sekali,
 * kasir tidak menerima notifikasi ini.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { detectProfanity, maskProfanity } = require('../utils/chatProfanity');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// ── Deteksi ──
ok(detectProfanity('dasar anjing kamu').flagged, 'kata kasar biasa terdeteksi');
ok(detectProfanity('a.n.j.i.n.g').flagged, 'ejaan dipisah titik terdeteksi');
ok(detectProfanity('a n j i n g').flagged, 'ejaan dipisah spasi terdeteksi');
ok(detectProfanity('4nj1ng').flagged, 'leetspeak terdeteksi');
ok(detectProfanity('anjiiing').flagged, 'huruf berulang terdeteksi');
ok(detectProfanity('dasar bangsat!').words.includes('bangsat'), 'tanda seru akhir tidak mengacaukan');
ok(detectProfanity('tolol banget').flagged && !detectProfanity('tolol banget').strong,
  'kata kasar ringan terdeteksi bukan strong');
ok(!detectProfanity('halo pak, internet mati sejak pagi').flagged, 'pesan normal tidak tertandai');
ok(!detectProfanity('masukkan password, detail tadi saya bantu').flagged,
  'kata mirip (masuk/detail/tadi/bantu) tidak salah tuduh');
ok(!detectProfanity('saya tunggu di rumah saja, kabel putus di tiang').flagged,
  'kalimat lapangan normal tidak salah tuduh');
ok(maskProfanity('dasar anjing') === 'dasar a****g', 'penyamaran untuk lawan bicara');

// ── Fungsional chat + notifikasi admin (database sementara sungguhan) ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-kata-kasar-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:15:00');
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open', created_at DATETIME, updated_at DATETIME
  );
  INSERT INTO customers VALUES (1, 'Jajang', '0812', 'Mendem');
  INSERT INTO technicians VALUES (7, 'Teknisi Uji');
  INSERT INTO tickets VALUES (10, 1, 7, 'Internet mati', 'in_progress',
    '2026-12-21 05:00:00', '2026-12-21 06:00:00');
`);
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', { getSetting: () => false });
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
const chat = require('../services/ticketChatService');
const adminNotify = require('../services/adminNotifyService');

const customer = { role: 'customer', id: 1, name: 'Jajang' };
const tech = { role: 'tech', id: 7, name: 'Teknisi Uji' };
const admin = { role: 'admin', id: 0, name: 'Admin' };

const normal = chat.postMessage(customer, 10, { message: 'Internet mati sejak pagi', clientMessageId: 'n-1' });
ok(!normal.message.profanityFlagged && !normal.profanityWarning, 'pesan normal tidak ditandai');

const rude = chat.postMessage(tech, 10, { message: 'dasar anjing, tunggu saja', clientMessageId: 'r-1' });
ok(rude.message.profanityFlagged, 'pesan kasar teknisi ditandai');
ok(Boolean(rude.profanityWarning), 'pengirim diberi peringatan kata kasar');
ok(!rude.message.message.includes('anjing'), 'pengirim/lawan bicara melihat versi tersamar');

const dup = chat.postMessage(tech, 10, { message: 'dasar anjing, tunggu saja', clientMessageId: 'r-1' });
ok(dup.duplicate, 'kirim ulang offline tetap idempotent');

const asCustomer = chat.listMessages(customer, 10);
const seenByCustomer = asCustomer.messages.find(m => m.id === rude.message.id);
ok(seenByCustomer && !seenByCustomer.message.includes('anjing'),
  'pelanggan tidak menerima kata kasar mentah teknisi');
const asAdmin = chat.listMessages(admin, 10);
const seenByAdmin = asAdmin.messages.find(m => m.id === rude.message.id);
ok(seenByAdmin && seenByAdmin.message.includes('anjing')
  && seenByAdmin.profanityWords.includes('anjing'),
  'admin melihat teks asli + kata yang terdeteksi (bukti utuh)');

const conv = chat.listConversationsForAdmin({});
ok(conv.conversations[0] && conv.conversations[0].profanity_count === 1,
  'daftar percakapan admin menghitung pesan kata kasar');

const notifs = adminNotify.listNotifications(0, 100, 'admin')
  .filter(x => x.type === 'chat_profanity');
ok(notifs.length === 1, 'notifikasi admin tepat sekali (anti-dobel kirim ulang)');
ok(notifs[0].severity === 'critical', 'kata kasar teknisi = kritis untuk admin');
ok(!/anjing/.test(notifs[0].speech), 'suara notifikasi tidak membacakan kata kasar');
ok(notifs[0].payload.ticketId === 10 && notifs[0].payload.words.includes('anjing'),
  'payload notifikasi memuat tiket + kata terdeteksi');
const cashierNotifs = adminNotify.listNotifications(0, 100, 'cashier')
  .filter(x => x.type === 'chat_profanity');
ok(cashierNotifs.length === 0, 'kasir tidak menerima notifikasi kata kasar (hanya pembayaran)');

const rudeCustomer = chat.postMessage(customer, 10, { message: 'tolol, lama sekali', clientMessageId: 'r-2' });
ok(rudeCustomer.message.profanityFlagged, 'kata kasar pelanggan juga ditandai');
const notifs2 = adminNotify.listNotifications(0, 100, 'admin')
  .filter(x => x.type === 'chat_profanity');
ok(notifs2.length === 2 && notifs2[1].severity === 'warning',
  'kata kasar pelanggan = peringatan admin');

// ── Permukaan ──
const view = read('views/admin/ticket_chats.ejs');
ok(view.includes('profanity_count') && view.includes('Kata kasar terdeteksi'),
  'halaman admin menampilkan lencana + tanda kata kasar');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/chatProfanity.js'"), 'util kata kasar terdaftar permanen updater');
ok(updater.includes("'scripts/test-kata-kasar-chat.js'"), 'tes kata kasar terdaftar permanen updater');
ok(!/alijaya/i.test(read('utils/chatProfanity.js')), 'tidak ada bau AliJaya di util baru');

console.log(`\n${n} pemeriksaan lulus`);
