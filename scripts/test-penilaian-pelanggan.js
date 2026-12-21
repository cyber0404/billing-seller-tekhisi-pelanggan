'use strict';
/**
 * Regresi penilaian pelanggan sesudah tiket selesai.
 * Fungsional memakai database sementara sungguhan; jalur portal/API/WA/APK
 * diperiksa statis agar teknisi tidak bisa mengisi penilaian sendiri.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-rating-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:10:00');
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open', completed_at DATETIME,
    updated_at DATETIME, created_at DATETIME
  );
  INSERT INTO customers VALUES (1, 'Jajang'), (2, 'Pelanggan Lain');
  INSERT INTO technicians VALUES (7, 'Teknisi Uji');
  INSERT INTO tickets VALUES
    (10, 1, 7, 'Internet mati', 'in_progress', NULL, '2026-12-21 06:00:00', '2026-12-21 05:00:00'),
    (11, 1, 7, 'Pasang baru', 'resolved', '2026-12-21 06:30:00', '2026-12-21 06:30:00', '2026-12-21 05:30:00'),
    (12, 2, 7, 'Milik orang lain', 'closed', '2026-12-21 06:40:00', '2026-12-21 06:40:00', '2026-12-21 05:40:00'),
    (13, 1, 7, 'Perbaikan lambat', 'closed', '2026-12-21 06:50:00', '2026-12-21 06:50:00', '2026-12-21 05:50:00');
`);

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
const ratings = require('../services/customerTicketRatingService');

function throws(fn, pattern, msg) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  ok(err && pattern.test(err.message), msg);
}

throws(
  () => ratings.submitCustomerRating({ customerId: 1, ticketId: 10, stars: 5 }),
  /sesudah tiket selesai/,
  'tiket belum selesai tidak bisa dinilai'
);
throws(
  () => ratings.submitCustomerRating({ customerId: 1, ticketId: 12, stars: 5 }),
  /tidak ditemukan untuk akun Anda/,
  'tiket pelanggan lain tidak bisa dinilai/dibocorkan'
);
throws(
  () => ratings.submitCustomerRating({ customerId: 1, ticketId: 11, stars: 6 }),
  /1 sampai 5/,
  'bintang di luar 1-5 ditolak'
);
throws(
  () => ratings.submitCustomerRating({ customerId: 1, ticketId: 13, stars: 2, comment: '' }),
  /wajib.*alasan|tulis alasannya/i,
  'nilai rendah tanpa alasan ditolak'
);

const first = ratings.submitCustomerRating({
  customerId: 1, ticketId: 11, stars: 5,
  comment: 'Cepat dan rapi', source: 'customer_portal'
});
ok(!first.duplicate && first.rating.stars === 5 && first.rating.technician_id === 7,
  'pelanggan pemilik menilai tiket selesai, teknisi tercatat');
const ticket11 = db.prepare('SELECT rating_stars, rating_comment, rated_at FROM tickets WHERE id = 11').get();
ok(ticket11.rating_stars === 5 && ticket11.rating_comment === 'Cepat dan rapi' && ticket11.rated_at,
  'kolom ringkas tiket ikut sinkron');

const again = ratings.submitCustomerRating({
  customerId: 1, ticketId: 11, stars: 1, comment: 'Mau mengubah nilai'
});
ok(again.duplicate && again.rating.stars === 5,
  'kiriman ulang tidak mengubah penilaian pertama');
ok(db.prepare('SELECT COUNT(*) c FROM tech_ticket_ratings WHERE ticket_id = 11').get().c === 1,
  'satu tiket hanya satu baris penilaian');

const latest = ratings.latestRateableTicket(1);
ok(latest && latest.id === 13, 'WA tanpa nomor tiket mengambil tiket selesai terbaru belum dinilai');
const low = ratings.submitCustomerRating({
  customerId: 1, ticketId: latest.id, stars: 2,
  comment: 'Masih lambat sesudah perbaikan', source: 'customer_whatsapp'
});
ok(low.needsFollowUp && low.rating.rated_by === 'customer_whatsapp',
  'nilai rendah beralasan tercatat dan ditandai tindak lanjut admin');
ok(ratings.latestRateableTicket(1) === null,
  'sesudah semua dinilai tidak ada tiket menunggu penilaian');

const api = read('routes/customerAPI.js');
ok(api.includes("router.post('/tickets/:id/rating', requireCustomerApiAuth"),
  'API penilaian khusus token pelanggan');
ok(api.includes('canRate: completed && stars === null'),
  'API daftar tiket memberi status bisa dinilai');
ok(api.includes('Penilaian hanya bisa diberikan pelanggan pemilik tiket'),
  'endpoint/sync teknisi menolak mengisi penilaian');
ok(api.includes('Bintang dari APK teknisi lama sengaja diabaikan'),
  'bintang kiriman APK teknisi lama diabaikan, tiket tetap bisa selesai');
ok(api.includes("type: low ? 'ticket_rating_low' : 'ticket_rating'"),
  'penilaian masuk notifikasi admin, nilai rendah dibedakan');

const portal = read('routes/customerPortal.js');
const dashboard = read('views/dashboard.ejs');
ok(portal.includes("router.post('/tickets/:id/rating', requireCustomerSession"),
  'portal penilaian khusus sesi pelanggan');
ok(dashboard.includes('Beri penilaian hasil pengerjaan') &&
   dashboard.includes('name="stars"') && dashboard.includes('name="comment"'),
  'dashboard pelanggan menampilkan form bintang + komentar');
ok(dashboard.includes('Penilaian Anda:'),
  'dashboard pelanggan menampilkan penilaian yang sudah terkirim');

const wa = read('services/whatsappBot.mjs');
ok(wa.includes("cmd === 'survei' || cmd === 'nilai'") &&
   wa.includes('latestRateableTicket(cust.id)'),
  'WhatsApp pelanggan bisa menilai tiket selesai');
ok(!wa.includes("waTicket(cust, 'Survei kepuasan '"),
  'survei WA lama tidak lagi membuat tiket survei terpisah');
const waNotify = read('services/techWaNotifyService.js');
ok(waNotify.includes('nilai #${ticket.id} 5 komentar'),
  'WA selesai memberi format penilaian persis nomor tiket');

const tech = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(!tech.includes('Simpan Penilaian Pelanggan') && !tech.includes('etStars'),
  'APK teknisi tidak punya form penilaian pelanggan');
ok(tech.includes('Penilaian hasil pengerjaan hanya diisi pelanggan sendiri'),
  'APK teknisi menjelaskan penilaian hanya oleh pelanggan');

const admin = read('views/admin/tickets.ejs');
ok(admin.includes('Menunggu penilaian pelanggan') && admin.includes('ticket.rating_stars'),
  'admin melihat bintang/komentar atau status menunggu penilaian');

const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/customerTicketRatingService.js'") &&
   updater.includes("'scripts/test-penilaian-pelanggan.js'"),
  'service + tes penilaian terdaftar permanen updater');

console.log(`\n${n} pemeriksaan lulus.`);
