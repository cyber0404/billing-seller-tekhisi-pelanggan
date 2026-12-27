'use strict';
/**
 * Routing Imam 22-23 Des + anti-spam Telegram + Pause Darurat WA.
 * Tanpa kirim WA/Telegram asli: pengirim diganti fixture, chat uji.
 * - Telegram SEMUA notifikasi + aplikasi, termasuk darurat gangguan
 *   massal (satu gabungan, bukan WA) + offline/pulih.
 * - WA admin + Telegram + aplikasi: absen teknisi, tiket selain
 *   laporan selesai, laporan harian teknisi, pendaftaran baru,
 *   laporan selesai, pembayaran apa pun (kecuali laporan voucher
 *   terjual seller Telegram saja, WA pembeli tetap). WA lain hanya
 *   brute-force, briefing pagi, BC tgl 28, isolir, OTP/balasan/manual.
 * - Telegram: antrean serial jeda >=1,1 dtk/chat, dedupe kunci,
 *   rate per chat/global ditunda, baseline restart pulih lama,
 *   massal >5 diringkas 1, tanpa jam tenang/stale yang membuang.
 * - Pause Darurat WA: klik langsung (tanpa confirm), endpoint JSON,
 *   antrean otomatis langsung berhenti, status Pause/Lanjutkan.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }
const stamp = Date.now();
const db = require('../config/database');
const guard = require('../utils/telegramGuard');
const waGuard = require('../utils/waGuard');

const sent = [];
guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-1'] });
guard.__setBatchWindowForTest(10);
guard.__setSenderForTest(async (chatId, text) => {
  sent.push({ chatId, text, at: Date.now() });
  return true;
});
guard._state.lastSentByChat.clear();
guard._state.sentByChat.clear();
guard._state.sentGlobal.length = 0;

(async () => {
  try {
    // ── Matriks routing ──
    for (const t of ['ap_voucher_offline', 'ap_voucher_online', 'ont_offline',
      'user_offline', 'user_online', 'mass_offline', 'router_down',
      'emergency', 'monitoring_alert', 'backup_failed', 'wa_down', 'wa_up']) {
      ok(guard.routeFor(t) === 'telegram+aplikasi', `routing ${t} Telegram+aplikasi`);
      ok(!guard.waInternalAllowed(t), `${t} bukan WA internal (darurat/offline Telegram saja)`);
    }
    for (const t of ['attendance_checkin', 'attendance_checkout', 'ticket_new',
      'ticket_status', 'ticket_assigned', 'ticket_overdue', 'ticket_age_reminder',
      'daily_report', 'tech_daily_admin_report', 'customer_new', 'registration_admin']) {
      ok(guard.routeFor(t) === 'wa+telegram+aplikasi' && guard.waInternalAllowed(t),
        `routing ${t} WA admin + Telegram + aplikasi (Imam 23 Des)`);
    }
    ok(guard.waInternalAllowed('brute_force') && guard.waInternalAllowed('briefing_pagi'),
      'WA internal brute-force + briefing pagi');
    for (const t of ['payment', 'payment_failed', 'payment_proof_admin']) {
      ok(guard.routeFor(t) === 'wa+telegram+aplikasi' && guard.waInternalAllowed(t),
        `pembayaran ${t} WA admin + Telegram + aplikasi`);
    }
    ok(guard.routeFor('briefing_pagi') === 'wa+telegram+aplikasi',
      'briefing pagi WA + Telegram + aplikasi');
    // Audit akhir (Imam 24 Des): briefing sore WA+popup per peran.
    ok(guard.waInternalAllowed('briefing_sore') &&
      guard.routeFor('briefing_sore') === 'wa+telegram+aplikasi',
      'briefing sore WA + Telegram admin + aplikasi');
    for (const t of ['broadcast', 'isolir', 'bukti_bayar', 'otp', 'reply', 'manual',
      'ticket_completed_customer', 'ticket_new_customer', 'ticket_status_customer',
      'ticket_assigned_customer', 'registration_customer']) {
      ok(guard.routeFor(t) === 'wa-pelanggan', `pelanggan ${t} tetap WA`);
    }
    const briefing = require('../services/morningBriefingService');
    ok(briefing._internals.briefingChannel(new Date('2026-12-22T00:30:00Z')) === 'whatsapp',
      'briefing 07.30 WIB WhatsApp');
    ok(briefing._internals.briefingChannel(new Date('2026-12-22T10:00:00Z')) === 'telegram',
      'briefing 17.00 WIB Telegram');

    // ── Sweep jalur kode ──
    const techWaSrc = read('services/techWaNotifyService.js');
    ok(techWaSrc.includes("role !== 'customer'") && techWaSrc.includes('telegramEnqueue'),
      'techWaNotify internal Telegram, pelanggan WA');
    ok(read('services/securityWatchdogService.js').includes("category: 'alert'"),
      'brute-force WA tetap jalan');
    ok(read('services/morningBriefingService.js').includes("type: 'briefing_sore'") &&
       read('services/morningBriefingService.js').includes("category: 'briefing'"),
      'briefing pagi+sore kategori briefing waGuard');
    for (const f of ['routes/customerPortal.js', 'routes/adminPortal.js',
      'routes/techPortal.js', 'routes/customerAPI.js']) {
      const src = read(f);
      ok(!/sendWA\(digits, (waMsg|adminMsg|finalAdminMsg|finalTechMsg)\)/.test(src) &&
         !src.includes('sendWA(adminWaDigits'),
        f + ' tidak WA admin/teknisi internal');
      ok(src.includes('adminNotifyService') || src.includes('paymentNotifyService') || src.includes('techWaNotify'), f + ' internal lewat Telegram+aplikasi');
    }
    ok(!read('services/whatsappBot.mjs').includes("category: 'alert'"),
      'whatsappBot tidak ada WA alert internal (QR aktif ke Telegram)');
    ok(read('services/paymentNotifyService.js').includes('enqueuePaymentAdmins') &&
       read('services/billingService.js').includes('payment:invoice:') &&
       read('routes/customerPortal.js').includes('payment-proof:invoice:') &&
       read('routes/customerPortal.js').includes('payment-proof:voucher:') &&
       read('routes/customerPortal.js').includes('payment-proof:topup:') &&
       read('routes/customerPortal.js').includes('payment-failed:gateway:') &&
       read('services/uniqueCodeService.js').includes('payment-failed:voucher-expired:'),
      'pembayaran lunas/gagal/bukti QRIS invoice-voucher-topup WA+Telegram+aplikasi');
    ok(read('views/admin/settings.ejs').includes('Telegram semua notifikasi') &&
       read('views/admin/settings.ejs').includes('pembayaran apa pun'),
      'UI Pengaturan Telegram semua + pembayaran WA');
    ok(read('views/admin/settings.ejs').includes('briefing pagi 07.30') &&
       read('views/admin/settings.ejs').includes('Status Telegram'),
      'UI Pengaturan label routing + status Telegram');
    ok(read('views/admin/whatsapp.ejs').includes('Routing Notifikasi') &&
       read('views/admin/whatsapp.ejs').includes('Status Telegram'),
      'UI WhatsApp label routing + status Telegram');
    // ── Label audit 122443: sinkron & jujur ──
    const payLabel = 'pembayaran apa pun (lunas, gagal/kedaluwarsa, bukti bayar QRIS admin, top-up; laporan voucher terjual seller hanya Telegram)';
    const settingsUi = read('views/admin/settings.ejs');
    const whatsappUi = read('views/admin/whatsapp.ejs');
    const broadcastUi = read('views/admin/broadcast.ejs');
    ok(settingsUi.includes(payLabel) && whatsappUi.includes(payLabel),
      'rincian pembayaran sinkron Pengaturan/WhatsApp');
    ok(settingsUi.includes('briefing sore 17.00') &&
       !whatsappUi.includes('pendaftaran baru, bukti bayar,'),
      'briefing pagi+sore WA; bukti bayar bukan Telegram-saja');
    ok(!settingsUi.includes('menerima notifikasi monitoring sistem') &&
       settingsUi.includes('Monitoring/offline/pulih dan darurat gangguan massal (satu notifikasi gabungan, bukan per pelanggan) masuk Telegram + aplikasi, bukan WA'),
      'nomor admin WA bukan penerima monitoring');
    ok(broadcastUi.includes('Broadcast Tagihan Otomatis Tanggal 28') &&
       broadcastUi.includes('Bukan pengingat H-1 isolir') &&
       broadcastUi.includes('semua pelanggan PPPoE aktif bernomor WA') &&
       !broadcastUi.includes('H-1 sebelum tanggal isolir'),
      'banner broadcast tanggal 28 jujur, bukan H-1 isolir');
    const waSvc = require('../services/whatsappService');
    const fixedTpl = '• *Metode Bayar:* Bank Transfer\n• *Total Bayar:* *Rp {{total}}*';
    ok(waSvc.normalizePaymentSuccessTemplate(fixedTpl).includes('*Metode Bayar:* {{metode}}') &&
       !waSvc.normalizePaymentSuccessTemplate(fixedTpl).includes('Bank Transfer'),
      'template lunas Bank Transfer tetap diganti {{metode}}');
    const renderedPay = waSvc.formatPaymentSuccessMessage({
      customerName: 'Uji', invoiceId: 1, amount: 1000,
      paymentMethod: 'QRIS', customTemplate: fixedTpl
    });
    ok(renderedPay.includes('*Metode Bayar:* QRIS') && !renderedPay.includes('Bank Transfer'),
      'render lunas metode sebenarnya, bukan Bank Transfer tetap');
    const liveTpl = '• *Metode Bayar:* {{metode}} Bank Transfer';
    ok(waSvc.normalizePaymentSuccessTemplate(liveTpl) === '• *Metode Bayar:* {{metode}}',
      'format live {{metode}} Bank Transfer dinormalisasi');
    const paidRendered = waSvc.renderBroadcastPaidTemplate(
      'Halo {{nama}}\nAbaikan pesan ini bila sudah membayar\n' +
      'Tagihan Rp 0\nScan QRIS {{qris_qr}}\nNominal {{tagihan}}\n' +
      'Paket {{paket}} sudah lunas. Portal {{link_portal}}',
      { nama: 'Uji', paket: '10 Mbps', link: 'https://contoh.invalid/customer/login', company: 'Gobes Net' });
    ok(paidRendered.includes('Halo Uji') && paidRendered.includes('10 Mbps') &&
       paidRendered.includes('https://contoh.invalid/customer/login') &&
       !/abaikan|Rp\s*0|QRIS|\{\{/i.test(paidRendered),
      'kabar lunas broadcast tanpa abaikan/Rp0/QRIS/variabel mentah');
    const templatesUi = read('views/admin/whatsapp_templates.ejs');
    ok(templatesUi.includes('whatsapp_broadcast_paid_message') &&
       broadcastUi.includes('name="paid_message"') &&
       broadcastUi.includes('sinkron dengan Template Pesan') &&
       read('services/cronService.js').includes("whatsapp_broadcast_paid_message") &&
       read('routes/adminPortal.js').includes("whatsapp_broadcast_paid_message"),
      'template kabar lunas terpisah sinkron Broadcast/Template/cron');
    ok(templatesUi.includes('{{qris_qr}}') && templatesUi.includes('{{link_portal}}') &&
       templatesUi.includes('{{tunggakan_info}}') &&
       broadcastUi.includes('{{qris_qr}}') && broadcastUi.includes('{{link_portal}}') &&
       read('routes/adminPortal.js').includes('.replace(/{{link_portal}}/gi, loginLink)') &&
       read('services/cronService.js').includes('.replace(/{{link_portal}}/gi, loginLink)'),
      'daftar variabel qris_qr/link/link_portal akurat dan terisi');
    ok(!guard.status().label.includes('token') || guard.status().chatCount === 1,
      'status Telegram tanpa menampilkan token');

    // ── Dedupe kunci + pesan identik ──
    const r1 = guard.enqueue({ dedupeKey: `uji-tg-${stamp}-a`, type: 'ticket_new',
      text: `tiket uji ${stamp}`, immediate: true });
    const r2 = guard.enqueue({ dedupeKey: `uji-tg-${stamp}-a`, type: 'ticket_new',
      text: `tiket uji ${stamp}`, immediate: true });
    const r3 = guard.enqueue({ dedupeKey: `uji-tg-${stamp}-b`, type: 'ticket_new',
      text: `tiket uji ${stamp}`, immediate: true });
    ok(r1.queued && !r2.queued && r3.queued, 'dedupe hanya kunci persis, teks sama kunci beda tetap antre');
    await guard.processQueue();
    ok(sent.filter(m => m.text === `tiket uji ${stamp}`).length === 2,
      'kunci beda terkirim masing-masing, kunci sama sekali');

    // ── Jeda >=1,1 detik per chat ──
    sent.length = 0;
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-gap1`, type: 'ticket_new',
      text: `gap1 ${stamp}`, immediate: true });
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-gap2`, type: 'ticket_new',
      text: `gap2 ${stamp}`, immediate: true });
    await guard.processQueue();
    ok(sent.length === 2 && sent[1].at - sent[0].at >= 1050,
      `jeda antar pesan per chat >=1,1 dtk (${sent.length === 2 ? sent[1].at - sent[0].at : '?'}ms)`);

    // ── Massal >5 diringkas satu ──
    sent.length = 0;
    for (let i = 0; i < 7; i++) {
      guard.enqueue({ dedupeKey: `uji-tg-${stamp}-mass-${i}`, type: 'ap_voucher_online',
        title: `AP pulih uji ${i}`, text: `AP pulih uji ${i} ${stamp}` });
    }
    const flushed = guard.flushAllBatches();
    await guard.processQueue();
    ok(flushed.summarized === 7 && sent.length === 1 &&
       sent[0].text.includes('7 kejadian'),
      '7 kejadian massal diringkas 1 pesan Telegram');

    // ── Stale >15 menit + baseline restart pulih ──
    const now = Date.now();
    guard.enqueueNow({ dedupeKey: `uji-tg-${stamp}-stale`, type: 'ticket_new',
      text: `basi ${stamp}`, now: now - 20 * 60 * 1000 });
    guard.enqueueNow({ dedupeKey: `uji-tg-${stamp}-pulih-lama`, type: 'ap_voucher_online',
      text: `pulih lama ${stamp}`, now: now - 60 * 1000 });
    ok(guard.purgeStale(now) === 0, 'purgeStale tidak membuang antrean Telegram');
    const staleRow = db.prepare(
      'SELECT status FROM telegram_notifications WHERE dedupe_key=?')
      .get(`uji-tg-${stamp}-stale`);
    ok(staleRow && staleRow.status === 'pending', 'antrean lama tetap pending, tidak hilang');
    ok(guard.purgePreRestartRecovery(now) >= 1,
      'baseline restart kabar pulih lama dibuang');
    sent.length = 0;
    guard._state.lastSentByChat.clear();
    await guard.processQueue();
    ok(sent.some(m => m.text.includes('basi')) &&
       !sent.some(m => m.text.includes('pulih lama')),
      'antrean lama non-pulih tetap terkirim, baseline pulih pra-restart dibuang');

    // ── Jam tenang non-kritis, kritis tetap ──
    const quietNow = Date.parse('2026-12-22T16:00:00Z'); // 23.00 WIB
    ok(guard.isQuietHours(new Date(quietNow)), 'jam tenang 23.00 WIB terdeteksi');
    guard.__setNowForTest(quietNow);
    guard._state.lastSentByChat.clear();
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-quiet`, type: 'ticket_new',
      text: `quiet ${stamp}`, immediate: true });
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-critical`, type: 'emergency',
      severity: 'critical', text: `darurat ${stamp}`, immediate: true });
    sent.length = 0;
    await guard.processQueue();
    ok(sent.some(m => m.text.includes('darurat')) &&
       sent.some(m => m.text.includes('quiet')),
      'Telegram tanpa jam tenang: semua notifikasi tetap kirim');
    guard.__setNowForTest(null);


    // ── Rate per chat ──
    guard._state.sentByChat.set('uji-chat-1',
      Array.from({ length: 20 }, () => Date.now()));
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-rate`, type: 'ticket_new',
      text: `rate ${stamp}`, immediate: true });
    sent.length = 0;
    const rateRes = await guard.processQueue();
    ok(sent.length === 0 && rateRes.held >= 1, 'rate per chat 20/menit menunda kiriman');
    guard._state.sentByChat.clear();
    db.prepare("DELETE FROM telegram_notifications WHERE dedupe_key LIKE ?")
      .run(`uji-tg-${stamp}-rate`);

    // ── Gagal Telegram tanpa fallback WA ──
    guard.__setSenderForTest(async () => { throw new Error('telegram down uji'); });
    guard._state.lastSentByChat.clear();
    guard.enqueue({ dedupeKey: `uji-tg-${stamp}-fail`, type: 'ticket_new',
      text: `gagal ${stamp}`, immediate: true });
    await guard.processQueue();
    const failRow = db.prepare(
      'SELECT status, last_error FROM telegram_notifications WHERE dedupe_key=?')
      .get(`uji-tg-${stamp}-fail`);
    ok(failRow && /tanpa fallback WA/.test(failRow.last_error),
      'kegagalan Telegram tercatat tanpa fallback WA');
    ok(!read('utils/telegramGuard.js').includes('whatsappService') &&
       !read('utils/telegramGuard.js').includes('sendWhatsApp'),
      'telegramGuard tidak punya jalur WA');
    guard.__setSenderForTest(async (chatId, text) => {
      sent.push({ chatId, text, at: Date.now() }); return true;
    });

    // ── techWaNotify: absen/tiket WA+Telegram, darurat Telegram saja ──
    // Nomor admin fixture: tes tidak bergantung settings.json lokal.
    const smPath = require.resolve('../config/settingsManager');
    const realSm = require.cache[smPath] && require.cache[smPath].exports;
    require.cache[smPath] = { id: smPath, filename: smPath, loaded: true, exports: {
      ...(realSm || {}),
      getSetting: (key, fallback) => key === 'whatsapp_admin_numbers'
        ? ['081200000099'] : (realSm && realSm.getSetting ? realSm.getSetting(key, fallback) : fallback)
    } };
    const techWa = require('../services/techWaNotifyService');
    guard._state.lastSentByChat.clear();
    sent.length = 0;
    const att = techWa.notifyAttendance({
      attendanceId: 987000000 + (stamp % 100000), type: 'checkin',
      techName: 'Teknisi Uji ' + stamp, time: '07:00', lat: '', lng: '', note: '', photoPath: ''
    });
    ok(att.telegramQueued === 1 && att.whatsappQueued === 1,
      'absen teknisi WA admin + Telegram (Imam 23 Des)');
    const emerg = techWa.notifyEmergency({
      groupId: `uji-${stamp}`, title: 'Uji darurat ' + stamp, message: 'uji ' + stamp,
      created: 1, targetCustomers: 1, techName: 'Teknisi Uji'
    });
    ok(emerg.telegramQueued === 1 && emerg.whatsappQueued === 0,
      'darurat Telegram, WA 0');
    const ticketRes = techWa.notifyTicketCompleted({
      ticket: { id: 987000000 + (stamp % 100000), subject: 'Uji',
        customer_name: 'Pelanggan Uji', customer_phone: '081200000199',
        completion_notes: 'beres' },
      techName: 'Teknisi Uji'
    });
    ok(ticketRes.telegramQueued === 1 && ticketRes.whatsappQueued === 2,
      'tiket selesai WA admin + pelanggan + Telegram (Imam 23 Des)');
    const ticketWaRows = db.prepare(
      "SELECT recipient_role, event_type, status FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
      .all(`ticket-completed-%:${987000000 + (stamp % 100000)}:%`);
    ok(ticketWaRows.length === 2 &&
       ticketWaRows.some(r => r.recipient_role === 'admin_ticket' && r.event_type === 'ticket_completed_admin') &&
       ticketWaRows.some(r => r.recipient_role === 'customer' && r.event_type === 'ticket_completed_customer'),
      'antrean WA tiket selesai admin_ticket + customer');
    techWa.purgeStaleQueue();
    db.prepare("DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
      .run(`%:${987000000 + (stamp % 100000)}:%`);
    await guard.processQueue();

    // Pending internal WA sisa lama dibuang purge
    techWa.purgeStaleQueue();
    db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, status)
      VALUES (?, '081200000198', 'admin', 'attendance_checkin', 'absen lama', 'pending')`)
      .run(`uji-internal-wa-${stamp}`);
    const purged = techWa.purgeStaleQueue();
    const internalRow = db.prepare(
      'SELECT status FROM tech_wa_notifications WHERE dedupe_key=?')
      .get(`uji-internal-wa-${stamp}`);
    ok(purged.internal >= 1 && internalRow.status === 'failed',
      'pending WA internal lama dibuang, tidak terkirim');
    db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key=?')
      .run(`uji-internal-wa-${stamp}`);

    // ── adminNotify: aplikasi + Telegram semua, termasuk payment/login ──
    const adminNotify = require('../services/adminNotifyService');
    sent.length = 0;
    guard._state.lastSentByChat.clear();
    adminNotify.notify({ dedupeKey: `uji-ap-${stamp}`, type: 'ap_voucher_offline',
      severity: 'warning', title: `AP offline uji ${stamp}`, body: 'uji', ts: Date.now() });
    adminNotify.notify({ dedupeKey: `uji-pay-${stamp}`, type: 'payment',
      severity: 'info', title: `Bayar uji ${stamp}`, body: 'uji', ts: Date.now() });
    adminNotify.notify({ dedupeKey: `uji-login-${stamp}`, type: 'login_failed',
      severity: 'critical', title: `Brute uji ${stamp}`, body: 'uji', ts: Date.now() });
    guard.flushAllBatches();
    await guard.processQueue();
    ok(sent.some(m => m.text.includes('AP offline uji')),
      'AP offline aplikasi + Telegram');
    ok(sent.some(m => m.text.includes('Bayar uji')) &&
       sent.some(m => m.text.includes('Brute uji')),
      'payment + brute-force aplikasi + Telegram tidak hilang');
    db.prepare('DELETE FROM admin_notifications WHERE dedupe_key LIKE ?')
      .run(`uji-%-${stamp}`);

    // ── Pembayaran: WA admin antre persisten + Telegram + aplikasi ──
    const payNotify = require('../services/paymentNotifyService');
    sent.length = 0;
    guard._state.lastSentByChat.clear();
    const payRes = payNotify.notifyPaymentAdmin({
      dedupeKey: `payment:uji:${stamp}`, type: 'payment_proof_admin',
      title: `Bukti bayar uji ${stamp}`, body: 'uji',
      text: `Bukti bayar QRIS uji ${stamp}`
    });
    const payWaRows = db.prepare(
      "SELECT recipient_role, status FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
      .all(`payment-admin:payment:uji:${stamp}:wa:%`);
    ok(payRes.app && payWaRows.length >= 1 &&
       payWaRows.every(r => r.recipient_role === 'admin_payment' && r.status === 'pending'),
      'bukti bayar QRIS aplikasi + antre WA admin persisten');
    techWa.purgeStaleQueue();
    const payWaAfterPurge = db.prepare(
      "SELECT status FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
      .all(`payment-admin:payment:uji:${stamp}:wa:%`);
    ok(payWaAfterPurge.length >= 1 &&
       payWaAfterPurge.every(r => r.status === 'pending'),
      'antrean WA pembayaran tidak dibuang purge/reconnect');
    await guard.processQueue();
    ok(sent.some(m => m.text.includes('Bukti bayar QRIS uji')),
      'bukti bayar QRIS Telegram terkirim fixture');
    const payDup = payNotify.notifyPaymentAdmin({
      dedupeKey: `payment:uji:${stamp}`, type: 'payment_proof_admin',
      title: `Bukti bayar uji ${stamp}`, body: 'uji',
      text: `Bukti bayar QRIS uji ${stamp}`
    });
    ok(!payDup.app && payDup.whatsappQueued === 0,
      'pembayaran dedupe aplikasi+WA tidak dobel');
    db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?')
      .run(`%payment:uji:${stamp}%`);
    db.prepare('DELETE FROM admin_notifications WHERE dedupe_key=?')
      .run(`payment:uji:${stamp}`);

    // ── Voucher terjual seller: Telegram + aplikasi, TANPA WA admin ──
    sent.length = 0;
    guard._state.lastSentByChat.clear();
    const saleRes = payNotify.notifyPaymentAdmin({
      dedupeKey: `payment:agent-voucher-sale:uji-${stamp}`, type: 'payment',
      whatsapp: false,
      title: `Voucher terjual seller uji ${stamp}`, body: 'uji',
      text: `VOUCHER TERJUAL SELLER uji ${stamp}`
    });
    const saleWaRows = db.prepare(
      "SELECT id FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
      .all(`%agent-voucher-sale:uji-${stamp}%`);
    ok(saleRes.app && saleRes.whatsappQueued === 0 && saleWaRows.length === 0,
      'voucher terjual seller aplikasi tanpa antre WA admin');
    await guard.processQueue();
    ok(sent.some(m => m.text.includes('VOUCHER TERJUAL SELLER uji')),
      'voucher terjual seller Telegram terkirim fixture');
    ok(read('services/agentService.js').includes('whatsapp: false') &&
       read('views/admin/whatsapp.ejs').includes('laporan voucher terjual seller hanya Telegram'),
      'sumber + label routing voucher seller Telegram saja');
    db.prepare('DELETE FROM admin_notifications WHERE dedupe_key=?')
      .run(`payment:agent-voucher-sale:uji-${stamp}`);

    // ── Pause Darurat WA ──
    const waEjs = read('views/admin/whatsapp.ejs');
    ok(waEjs.includes('id="wa-guard-pause-btn"') &&
       waEjs.includes("fetch('/admin/whatsapp/guard-pause'") &&
       waEjs.includes('Lanjutkan Kiriman WA') &&
       waEjs.includes('PAUSE DARURAT AKTIF') &&
       !waEjs.includes("onsubmit=\"return confirm('Aktifkan PAUSE"),
      'tombol Pause klik langsung fetch, status Pause/Lanjutkan, tanpa confirm');
    const adminSrc = read('routes/adminPortal.js');
    ok(adminSrc.includes("wantsJson") &&
       adminSrc.includes('invalidatePendingAutomatic') &&
       adminSrc.includes('paused: pausedNow'),
      'endpoint pause JSON + gugurkan antrean + verifikasi baca-balik');

    const prevPaused = db.getAppSetting('wa_guard_paused', 0);
    try {
      db.saveAppSetting('wa_guard_paused', 1);
      ok(Boolean(waGuard.isPaused()) && Boolean(waGuard.holdReason('broadcast')) &&
         Boolean(waGuard.holdReason('notification')) &&
         !waGuard.holdReason('reply') && !waGuard.holdReason('manual') &&
         !waGuard.holdReason('payment'),
        'pause menghentikan otomatis, balasan/manual/bukti bayar tetap');
      waGuard._state.lastSentAt = 0;
      let autoSent = false;
      const held = await waGuard.run(
        { to: '081200000197', text: `pause uji ${stamp}`, category: 'broadcast' },
        async () => { autoSent = true; return true; });
      ok(held === false && !autoSent, 'antrean WA otomatis berhenti saat pause');
      // Antrean yang sudah mengantre sebelum pause digugurkan
      db.saveAppSetting('wa_guard_paused', 0);
      waGuard._state.lastSentAt = 0;
      let releaseBlock;
      const blocker = waGuard.run(
        { to: '081200000196', text: `blokir ${stamp}`, category: 'alert' },
        () => new Promise(r => { releaseBlock = () => r(true); }));
      await new Promise(r => setTimeout(r, 50));
      let queuedSent = false;
      const queued = waGuard.run(
        { to: '081200000195', text: `antre ${stamp}`, category: 'notification' },
        async () => { queuedSent = true; return true; });
      db.saveAppSetting('wa_guard_paused', 1);
      waGuard.invalidatePendingAutomatic('pause darurat WA');
      waGuard._state.lastSentAt = 0;
      releaseBlock();
      const queuedRes = await queued;
      await blocker;
      ok(queuedRes === false && !queuedSent,
        'antrean otomatis lama digugurkan saat pause ditekan');
    } finally {
      db.saveAppSetting('wa_guard_paused', prevPaused);
    }

    // ── Broadcast tgl 28 semua PPPoE aktif ──
    const isolirSchedule = require('../utils/isolirSchedule');
    const bcTargets = isolirSchedule.broadcastTargets([
      { id: 1, status: 'active', pppoe_username: 'a', phone: '081200000001', unpaid_count: 0 },
      { id: 2, status: 'active', pppoe_username: 'b', phone: '081200000001', unpaid_count: 2 },
      { id: 3, status: 'active', pppoe_username: 'c', phone: '081200000003', package_billing_type: 'prepaid' },
      { id: 4, status: 'suspended', pppoe_username: 'd', phone: '081200000004', unpaid_count: 1 },
      { id: 5, status: 'active', pppoe_username: '', phone: '081200000005' },
      { id: 6, status: 'active', pppoe_username: 'f', phone: '' },
      { id: 7, status: 'inactive', pppoe_username: 'g', phone: '081200000007' }
    ]);
    ok(bcTargets.map(c => c.id).join(',') === '1,2,3',
      'BC tgl 28 semua PPPoE aktif termasuk lunas/prabayar, bukan hanya penunggak');
    const bcGrouped = isolirSchedule.groupBroadcastRecipients(bcTargets, new Set());
    ok(bcGrouped.targets.length === 2 &&
       bcGrouped.targets[0].ids.join(',') === '1,2',
      'BC anti-dobel nomor bersama satu kiriman');
    ok(read('services/cronService.js').includes('broadcastTargets(customers)') &&
       read('services/cronService.js').includes("category: 'broadcast'") &&
       read('utils/waGuard.js').includes('Math.max(15000'),
      'BC cron target semua PPPoE + jeda anti-spam broadcast >=15 dtk');
    ok(read('services/cronService.js').includes("scheduleJob('0 7 * * *'") &&
       read('services/cronService.js').includes('runBirthdayGreetings'),
      'WA ulang tahun aktif 07.00 WIB anti-dobel tanpa promo');

    const upd = require('../services/gobesnetUpdateService');
    ok(upd.discoverPermanentFiles(root).includes('utils/telegramGuard.js') &&
       upd.discoverPermanentFiles(root).includes('scripts/test-telegram-routing-anti-spam.js'),
      'file baru masuk penemuan manifest permanen');
  } finally {
    guard.__setSenderForTest(null);
    guard.__setConfigForTest(null);
    guard.__setNowForTest(null);
    db.prepare("DELETE FROM telegram_notifications WHERE dedupe_key LIKE ?")
      .run(`%${stamp}%`);
    db.prepare("DELETE FROM telegram_notifications WHERE text LIKE ?")
      .run(`%${stamp}%`);
  }
  console.log('test-telegram-routing-anti-spam:', n, 'pemeriksaan',
    process.exitCode ? 'GAGAL' : 'lulus');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
