'use strict';
/**
 * WA laporan teknisi selesai (Imam 23 Des): admin + pelanggan/user
 * + Telegram tetap, anti-spam satu pintu. Tanpa WA/Telegram asli:
 * pengirim fixture. Akar lama: routing Telegram saja, WA pelanggan
 * dihapus, jalur web admin/teknisi bypass notifyTicketCompleted.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }
const stamp = Date.now();
const ticketId = 988000000 + (stamp % 100000);

const smPath = require.resolve('../config/settingsManager');
const realSm = require.cache[smPath] && require.cache[smPath].exports;
require.cache[smPath] = { id: smPath, filename: smPath, loaded: true, exports: {
  ...(realSm || {}),
  getSetting: (key, fallback) => key === 'whatsapp_admin_numbers'
    ? ['081200000099', '081200000098']
    : (realSm && realSm.getSetting ? realSm.getSetting(key, fallback) : fallback)
} };
const db = require('../config/database');
const guard = require('../utils/telegramGuard');
const tgSent = [];
guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-wa-tiket'] });
guard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });
guard._state.lastSentByChat.clear();

(async () => {
  try {
    ok(guard.routeFor('ticket_completed_admin') === 'wa+telegram+aplikasi' &&
       guard.waInternalAllowed('ticket_completed_admin'),
      'matriks ticket_completed_admin WA+Telegram+aplikasi');
    ok(guard.routeFor('ticket_completed_customer') === 'wa-pelanggan',
      'matriks ticket_completed_customer WA pelanggan');
    ok(guard.routeFor('attendance_checkin') === 'wa+telegram+aplikasi' &&
       guard.waInternalAllowed('attendance_checkin'),
      'absen WA admin + Telegram + aplikasi (Imam 23 Des)');
    for (const f of ['routes/techPortal.js', 'routes/adminPortal.js', 'services/whatsappBot.mjs']) {
      ok(read(f).includes('notifyTicketCompleted'), f + ' lewat notifyTicketCompleted satu pintu');
    }
    const svc = read('services/techWaNotifyService.js');
    ok(svc.includes("recipient_role IN ('customer','admin_payment','payment_customer','admin_ticket','admin_notify')") &&
       svc.includes("category: isPayment ? 'payment' : 'notification'"),
      'antrean admin_ticket diproses, kategori notification waGuard');

    const techWa = require('../services/techWaNotifyService');
    const waSent = [];
    techWa.__setSenderForTest(async (phone, message, imagePath, row) => {
      waSent.push({ phone, message, role: row.recipient_role, type: row.event_type });
      return true;
    });
    const ticket = { id: ticketId, subject: 'Internet mati uji',
      customer_name: 'Pelanggan Uji', customer_phone: '081200000199',
      completion_notes: 'konektor diganti, internet normal',
      receiver_name: 'Pelanggan Uji', work_accepted: 1,
      completed_at: '2026-12-23 10:00:00' };
    const res = techWa.notifyTicketCompleted({ ticket, techName: 'Teknisi Uji' });
    ok(res.telegramQueued === 1, 'Telegram tetap antre');
    ok(res.whatsappQueued === 3, 'WA antre 2 admin + 1 pelanggan');
    const rows = db.prepare(
      'SELECT recipient_phone, recipient_role, event_type, message, status FROM tech_wa_notifications WHERE dedupe_key LIKE ? ORDER BY id')
      .all(`ticket-completed-%:${ticketId}:%`);
    ok(rows.length === 3 && rows.every(r => r.status === 'pending'),
      '3 baris antrean persisten pending');
    ok(rows.filter(r => r.recipient_role === 'admin_ticket').length === 2 &&
       rows.some(r => r.recipient_role === 'customer' && r.recipient_phone === '6281200000199'),
      'peran admin_ticket x2 + customer');
    ok(rows.find(r => r.recipient_role === 'customer').message.includes('nilai #' + ticketId),
      'pesan pelanggan ada ajakan penilaian');
    ok(rows.find(r => r.recipient_role === 'admin_ticket').message.includes('LAPORAN PENGERJAAN SELESAI'),
      'pesan admin laporan lengkap');

    // Dedupe: panggil lagi tiket sama = tidak dobel.
    const dup = techWa.notifyTicketCompleted({ ticket, techName: 'Teknisi Uji' });
    ok(dup.whatsappQueued === 0, 'dedupe WA tiket sama tidak dobel');

    // Purge tidak membuang laporan selesai walau basi >60 menit
    // (selesai malam/jam tenang menunggu pagi, bukan spam lama).
    db.prepare("UPDATE tech_wa_notifications SET created_at=datetime(NOW_LOCAL(),'-3 hours') WHERE dedupe_key LIKE ?")
      .run(`ticket-completed-%:${ticketId}:%`);
    techWa.purgeStaleQueue();
    const afterPurge = db.prepare(
      "SELECT COUNT(*) c FROM tech_wa_notifications WHERE dedupe_key LIKE ? AND status='pending'")
      .get(`ticket-completed-%:${ticketId}:%`).c;
    ok(afterPurge === 3, 'purge basi tidak membuang WA tiket selesai');

    // Proses antrean fixture: terkirim serial, status sent.
    const sentMine = () => waSent.filter(m => m.message.includes('#' + ticketId)).length;
    for (let i = 0; i < 40 && sentMine() < 3; i++) {
      await techWa.processQueue();
      if (sentMine() < 3) await new Promise(r => setTimeout(r, 500));
    }
    ok(sentMine() === 3, 'fixture WA terkirim 3');
    const sentRows = db.prepare(
      "SELECT COUNT(*) c FROM tech_wa_notifications WHERE dedupe_key LIKE ? AND status='sent'")
      .get(`ticket-completed-%:${ticketId}:%`).c;
    ok(sentRows === 3, 'status antrean sent sesudah proses');
    await guard.processQueue();
    ok(tgSent.some(m => m.text.includes('LAPORAN PENGERJAAN SELESAI')),
      'Telegram laporan selesai terkirim fixture');

    // Tanpa nomor pelanggan: admin tetap WA, pelanggan dilewati jujur.
    const ticket2 = { ...ticket, id: ticketId + 1, customer_phone: '' };
    const res2 = techWa.notifyTicketCompleted({ ticket: ticket2, techName: 'Teknisi Uji' });
    ok(res2.whatsappQueued === 2, 'tanpa nomor pelanggan hanya WA admin');
  } finally {
    try {
      const techWa = require('../services/techWaNotifyService');
      techWa.__setSenderForTest(null);
      db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?')
        .run(`ticket-completed-%:${ticketId}%`);
      db.prepare('DELETE FROM telegram_notifications WHERE dedupe_key LIKE ?')
        .run(`%ticket:${ticketId}%`);
      db.prepare('DELETE FROM admin_notifications WHERE dedupe_key LIKE ?')
        .run(`report_done:ticket:${ticketId}%`);
    } catch (_) {}
  }
  console.log(`test-wa-tiket-selesai-20261223: ${n} pemeriksaan, ${process.exitCode ? 'ADA GAGAL' : 'semua lulus'}`);
  process.exit(process.exitCode || 0);
})();
