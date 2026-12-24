'use strict';
/**
 * WA/popup seller + laporan selesai (24 Des 2026) — fixture sender
 * penangkap, DB dummy tmp, TANPA WA/Telegram live, tanpa menyentuh
 * pembayaran/MikroTik/data asli.
 * 1 kategori seller web payment + struk jujur
 * 2 prioritas laporan selesai + batas alert tidak menahan
 * 3 popup jam tenang ditunda pagi, dedupe satu penjualan, $1
 * 4 konfirmasi/idempotency klik-dobel seller web
 * 5 pengecualian voucher seller ditegakkan di pintu, matriks kasir
 * 6 Telegram semua, gagal Telegram tanpa fallback WA
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-wa-popup-seller-'));
const db = new Database(path.join(dir, 'dummy.db'));
db.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
db.getAppSetting = () => 0;
db.saveAppSetting = () => {};
const settings = {
  whatsapp_admin_numbers: ['081200000099'],
  whatsapp_enabled: true,
  timezone: 'Asia/Jakarta',
  wa_guard_quiet_start: 21,
  wa_guard_quiet_end: 6
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key, fallback) => (key in settings ? settings[key] : fallback),
  getSettings: () => settings,
  formatDateLocal: (v) => String(v || ''),
  getNowLocal: () => new Date(),
  getBroadcastDelaySeconds: () => 15
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
for (const svc of ['agentService', 'billingService', 'customerService',
  'paymentService', 'whatsappService', 'mikrotikService', 'securityWatchdogService']) {
  stub(`services/${svc}.js`, {
    authenticate: () => null, getAgentById: () => null,
    isIpBlocked: () => false, recordAppLoginAttempt: async () => {}
  });
}

const matrix = require('../utils/notificationMatrix');
const guard = require('../utils/waGuard');
const tgGuard = require('../utils/telegramGuard');
const tgSent = [];
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat'] });
tgGuard.__setBatchWindowForTest(0);
tgGuard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });
tgGuard._state.lastSentByChat.clear();

const adminNotify = require('../services/adminNotifyService');
const techWa = require('../services/techWaNotifyService');
const waSent = [];
techWa.__setSenderForTest(async (phone, message, imagePath, row) => {
  waSent.push({ phone, message, type: row && row.event_type });
  return true;
});
const paymentNotify = require('../services/paymentNotifyService');
const agentPortal = require('../routes/agentPortal');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitTelegram(substr) {
  for (let i = 0; i < 60; i++) {
    tgGuard.flushAllBatches();
    if (tgSent.some(m => m.text.includes(substr))) return true;
    await sleep(100);
  }
  return tgSent.some(m => m.text.includes(substr));
}

(async () => {
  // ── 1. Seller web kategori payment + struk jujur ──────────────────
  const portal = read('routes/agentPortal.js');
  ok(portal.includes("category: 'payment', eventType, recipientRole: 'customer'"),
    'WA pembeli seller web kategori payment seperti APK');
  ok(!/await sendWA\((customer\.phone|buyerPhone), msg\);/.test(portal),
    'tidak ada sendWA seller web tanpa kategori (kena jam tenang)');
  ok(portal.includes("'Antre jam tenang (dikirim pagi)'") &&
     portal.includes("'Gagal terkirim'") && portal.includes("waStatus: 'sent'"),
    'struk jujur terkirim/antre jam tenang/gagal');
  const view = read('views/agent/dashboard.ejs');
  ok((view.match(/receipt\.waStatusLabel/g) || []).length === 3,
    'struk invoice+voucher menampilkan label WA jujur');
  ok(guard.holdReason('payment') === null, 'kategori payment lolos jam tenang/pause');

  // ── 4. Idempotency + konfirmasi klik-dobel ────────────────────────
  const { sellerIdemClaim } = agentPortal._internals;
  const first = sellerIdemClaim(5, 'sell-voucher', 'token-uji-1');
  const dup = sellerIdemClaim(5, 'sell-voucher', 'token-uji-1');
  ok(!first.duplicate && dup.duplicate, 'klik dobel token sama ditahan idempotency');
  first.finish({ type: 'voucher', code: '123456' }, { type: 'success', text: 'ok' });
  const done = await dup.wait;
  ok(done.receipt && done.receipt.code === '123456', 'klik dobel menerima struk transaksi pertama');
  ok(!sellerIdemClaim(5, 'sell-voucher', 'token-uji-2').duplicate,
    'penjualan baru token baru tetap boleh');
  ok(view.includes('js-confirm-submit') && view.includes('window.confirm') &&
     view.includes('b.disabled = true'), 'konfirmasi + tombol mati sesudah submit');
  ok((view.match(/name="idempotency_key"/g) || []).length === 2,
    'form bayar tagihan + jual voucher membawa token idempotency');

  // ── 2. waGuard: prioritas selesai + batas alert ───────────────────
  const order = [];
  let release;
  const blocker = guard.run({ to: '081200000010', text: 'penahan', category: 'reply' },
    async () => { order.push('penahan'); await new Promise(r => { release = r; }); return true; });
  await sleep(50);
  const notif = guard.run({ to: '081200000011', text: 'notif lama', category: 'notification' },
    async () => { order.push('notifikasi'); return true; });
  const doneJob = guard.run({ to: '081200000012', text: 'laporan selesai', category: 'ticket_done',
    dedupeKey: 'ticket-completed-admin:7:uji:6281200000012' },
    async () => { order.push('selesai'); return true; });
  release();
  await Promise.all([blocker, notif, doneJob]);
  ok(order.join(',') === 'penahan,selesai,notifikasi',
    'laporan selesai melompati antrean lama: ' + order.join(','));

  // Batas alert 3/jam/nomor: alert ke-4 ditahan, laporan selesai sah jalan.
  const phone = '6281200000020';
  guard._state.perPhone.set(phone, [Date.now(), Date.now(), Date.now()]);
  guard._state.lastSentAt = 0;
  let alertCalls = 0;
  const alertHeld = await guard.run({ to: phone, text: 'alert keempat', category: 'alert' },
    async () => { alertCalls++; return true; });
  ok(alertHeld === false && alertCalls === 0, 'batas alert 3/jam/nomor tetap menahan alert');
  guard._state.lastSentAt = 0;
  let doneCalls = 0;
  const doneSent = await guard.run({ to: phone, text: 'selesai tiket 8', category: 'ticket_done',
    dedupeKey: 'ticket-completed-admin:8:uji:' + phone },
    async () => { doneCalls++; return true; });
  ok(doneSent === true && doneCalls === 1, 'laporan selesai tidak ditahan batas alert 3/jam');
  guard._state.lastSentAt = 0;
  const doneDup = await guard.run({ to: phone, text: 'selesai tiket 8', category: 'ticket_done',
    dedupeKey: 'ticket-completed-admin:8:uji:' + phone },
    async () => { doneCalls++; return true; });
  ok(doneDup === false && doneCalls === 1, 'anti-dobel laporan selesai per tiket+nomor');
  guard._state.lastSentAt = 0;
  const doneNext = await guard.run({ to: phone, text: 'selesai tiket 9', category: 'ticket_done',
    dedupeKey: 'ticket-completed-admin:9:uji:' + phone },
    async () => { doneCalls++; return true; });
  ok(doneNext === true && doneCalls === 2, 'laporan selesai tiket berikutnya tetap terkirim');
  ok(guard.gapMsFor('ticket_done') >= 4000, 'jeda anti-banned laporan selesai tetap >=4 detik');
  ok(guard.holdReason('ticket_done') === null || /pause|pemutus/.test(guard.holdReason('ticket_done')),
    'laporan selesai lolos jam tenang, pause darurat tetap menahan');

  // Antrean persisten: baris selesai di belakang notif lama dikirim dulu.
  techWa.ensureTable();
  const ins = db.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key, recipient_phone, recipient_role, event_type, message)
    VALUES (?, ?, ?, ?, ?)`);
  ins.run('uji-notif-lama', '6281200000030', 'admin_notify', 'attendance_checkin', 'absen lama');
  ins.run('ticket-completed-admin:21:uji:6281200000031', '6281200000031',
    'admin_ticket', 'ticket_completed_admin', 'laporan selesai 21');
  waSent.length = 0;
  await techWa.processQueue(20);
  ok(waSent.length === 2 && waSent[0].type === 'ticket_completed_admin',
    'antrean persisten mengirim laporan selesai lebih dulu');

  // ── 5. Pengecualian voucher seller di pintu ───────────────────────
  guard._state.lastSentAt = 0;
  let doorCalls = 0;
  const doorHeld = await guard.run({ to: '081200000099', category: 'payment',
    eventType: 'seller_voucher_sale', recipientRole: 'admin_payment',
    text: '✅ *VOUCHER TERJUAL SELLER*\nSeller Uji' },
    async () => { doorCalls++; return true; });
  ok(doorHeld === false && doorCalls === 0, 'waGuard menolak WA admin voucher terjual seller');
  guard._state.lastSentAt = 0;
  const buyerOk = await guard.run({ to: '081200000040', category: 'payment',
    eventType: 'seller_voucher_buyer', recipientRole: 'customer',
    text: '🎫 *VOUCHER HOTSPOT*\nUser: 123456' },
    async () => { doorCalls++; return true; });
  ok(buyerOk === true && doorCalls === 1, 'WA pembeli voucher tetap terkirim');

  const waRowsBefore = db.prepare('SELECT COUNT(*) c FROM tech_wa_notifications').get().c;
  const rejected = techWa.enqueuePaymentAdmins({
    dedupeBase: 'payment:agent-voucher-sale:77', type: 'payment',
    message: '✅ *VOUCHER TERJUAL SELLER*\nSeller Uji' });
  ok(rejected.rejected === true &&
     db.prepare('SELECT COUNT(*) c FROM tech_wa_notifications').get().c === waRowsBefore,
    'pintu antrean menolak WA admin voucher seller walau tipe payment');
  ok(matrix.waAllowed('seller_voucher_sale', {}).allowed === false &&
     matrix.waAllowed('seller_voucher_sale', { recipient: 'customer' }).allowed === true,
    'matriks WA: admin ditolak, pembeli boleh');

  // paymentNotify tanpa whatsapp:false pun tidak WA admin, Telegram jalan.
  tgSent.length = 0;
  const sale = paymentNotify.notifyPaymentAdmin({
    dedupeKey: 'payment:agent-voucher-sale:99', type: 'payment',
    title: '💰 Voucher terjual seller #99',
    body: 'Seller Uji menjual voucher 1 Hari. Harga jual Rp10.000, potong saldo Rp8.500, saldo tersisa Rp41.500.',
    payload: { agentId: 5, txId: 99, amount: 10000, sellPrice: 10000, buyPrice: 8500,
      balanceAfter: 41500, profile: '1 Hari', sellerVoucherSale: true },
    text: '✅ *VOUCHER TERJUAL SELLER*\n👤 *Seller:* Seller Uji\n💰 *Harga jual:* Rp 10.000\n💳 *Potong saldo:* Rp 8.500\n🏦 *Saldo tersisa:* Rp 41.500'
  });
  ok(sale.app === true && sale.whatsappQueued === 0 && sale.whatsappBlocked,
    'paymentNotify menegakkan pengecualian voucher seller di pintu');
  ok(await waitTelegram('VOUCHER TERJUAL SELLER'),
    'Telegram voucher terjual seller tetap terkirim');
  ok(db.prepare("SELECT COUNT(*) c FROM tech_wa_notifications WHERE dedupe_key LIKE '%agent-voucher-sale:99%'").get().c === 0,
    'tidak ada antrean WA admin untuk penjualan voucher seller');

  // Pembayaran biasa tetap WA admin + Telegram + aplikasi.
  tgSent.length = 0;
  const pay = paymentNotify.notifyPaymentAdmin({
    dedupeKey: 'payment:invoice:501', type: 'payment',
    title: '💰 Pembayaran lunas INV-501', body: 'Pelanggan Uji Rp150.000 lunas.',
    payload: { invoiceId: 501, customerId: 1, amount: 150000 },
    text: '✅ *PEMBAYARAN LUNAS*\n💰 *Nominal:* Rp 150.000'
  });
  ok(pay.app === true && pay.whatsappQueued === 1 &&
     await waitTelegram('PEMBAYARAN LUNAS'),
    'pembayaran biasa tetap WA admin + Telegram + aplikasi');

  // ── 3. Popup: dedupe satu penjualan, label saldo, $1, jam tenang ──
  const dupRow = adminNotify.notify({
    dedupeKey: 'kunci-lain-penjualan-99', type: 'payment',
    title: '💰 Voucher terjual seller #99', body: 'salinan jalur lain',
    payload: { agentId: 5, txId: 99, amount: 10000, sellerVoucherSale: true }
  });
  ok(dupRow === false &&
     db.prepare("SELECT COUNT(*) c FROM admin_notifications WHERE dedupe_key='payment:agent-voucher-sale:99'").get().c === 1,
    'satu penjualan voucher seller = satu baris popup (dedupe server)');
  const sellerList = adminNotify.listNotifications(0, 200, 'seller', 5);
  const saleRows = sellerList.filter(r => r.payload && r.payload.txId === 99);
  ok(saleRows.length === 1 && saleRows[0].popup.dedupeKey === 'seller-voucher-sale:99',
    'popup seller satu, dedupeKey stabil per tx');
  ok(saleRows[0].payload.balanceAfter === 41500 &&
     saleRows[0].body.includes('saldo tersisa Rp41.500'),
    'label saldo tersisa angka nyata, bukan tebakan harga jual');
  ok(!adminNotify.listNotifications(0, 200, 'cashier', 3)
      .some(r => r.payload && r.payload.txId === 99),
    'kasir tidak menerima popup penjualan voucher seller + nominal');
  ok(adminNotify.listNotifications(0, 200, 'admin')
      .some(r => r.payload && r.payload.txId === 99),
    'admin menerima popup penjualan voucher seller');
  ok(!adminNotify.listNotifications(0, 200, 'tech', 1)
      .some(r => r.payload && r.payload.txId === 99),
    'teknisi tidak menerima popup penjualan voucher seller');

  const scrubbed = matrix.scrubMoneyText(
    'nominal: 150000 saldo 200.000 harga Rp10.000 omzet 5.000.000 total tagihan 75000');
  ok(!scrubbed.includes('$1') && !/150000|200\.000|10\.000|5\.000\.000|75000/.test(scrubbed),
    'pembersih nominal teknisi tanpa $1 mentah: ' + scrubbed);
  const techView = matrix.presentForRole('tech', {
    id: 1, type: 'ticket_new', title: 'Tiket nominal 150000',
    body: 'saldo 200.000', speech: 'harga 10000', payload: { ticketId: 7, amount: 150000 }
  }, 1, Date.parse('2026-12-24T03:00:00Z'));
  ok(!JSON.stringify(techView).includes('$1') && techView.payload.amount === undefined,
    'popup teknisi tanpa nominal dan tanpa $1');

  // Jam tenang popup: ditahan polling malam, tampil pagi, riwayat tetap.
  adminNotify.notify({
    dedupeKey: 'uji-popup-malam-seller', type: 'seller_topup',
    title: 'Top-up seller', body: 'Top-up Rp100.000',
    payload: { agentId: 5, amount: 100000 }
  });
  const night = Date.parse('2026-12-24T15:30:00Z'); // 22.30 WIB
  const morning = Date.parse('2026-12-24T23:05:00Z'); // 06.05 WIB
  const nightPage = adminNotify.listNotificationsPage(0, 200, 'seller', 5, night);
  ok(!nightPage.data.some(r => r.dedupeKey === 'uji-popup-malam-seller'),
    'popup normal tidak tampil jam tenang');
  const nightRowId = db.prepare(
    "SELECT id FROM admin_notifications WHERE dedupe_key='uji-popup-malam-seller'").get().id;
  ok(nightPage.cursor < nightRowId, 'cursor polling tertahan sebelum popup ditunda (tidak hilang)');
  ok(adminNotify.listNotificationHistory(200, 'seller', 5)
      .some(r => r.dedupeKey === 'uji-popup-malam-seller'),
    'riwayat tetap menampilkan popup yang ditunda');
  const morningPage = adminNotify.listNotificationsPage(nightPage.cursor, 200, 'seller', 5, morning);
  const morningRow = morningPage.data.find(r => r.dedupeKey === 'uji-popup-malam-seller');
  ok(Boolean(morningRow) && morningRow.popup.show === true && !morningRow.popup.deferred,
    'popup ditunda tampil pagi sesudah jam tenang');
  const presentedNight = matrix.presentForRole('seller', {
    id: 2, type: 'seller_topup', title: 'Top-up', body: '', speech: '',
    payload: { agentId: 5 }
  }, 5, night);
  ok(presentedNight.popup.show === false && presentedNight.popup.deferred === true &&
     presentedNight.popup.holdUntil > night,
    'presentForRole: show=false deferred holdUntil pagi');

  // ── 6. Telegram semua + gagal tanpa fallback WA ───────────────────
  tgSent.length = 0;
  adminNotify.notify({
    dedupeKey: 'uji-monitor-telegram', type: 'mass_offline', severity: 'critical',
    title: 'Gangguan massal', body: 'Banyak offline', payload: {}
  });
  ok(await waitTelegram('Gangguan massal'),
    'monitoring tetap masuk Telegram tanpa kecuali');
  const waBeforeTgFail = db.prepare('SELECT COUNT(*) c FROM tech_wa_notifications').get().c;
  tgGuard.__setSenderForTest(async () => { throw new Error('telegram putus uji'); });
  adminNotify.notify({
    dedupeKey: 'uji-monitor-telegram-gagal', type: 'router_down', severity: 'critical',
    title: 'Router mati', body: 'PPPoE tidak terjangkau', payload: {}
  });
  await sleep(100);
  ok(db.prepare('SELECT COUNT(*) c FROM tech_wa_notifications').get().c === waBeforeTgFail,
    'gagal Telegram tidak fallback WA');
  tgGuard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });

  console.log('test-wa-popup-seller-20261224:', n, 'pemeriksaan',
    process.exitCode ? 'GAGAL' : 'lulus');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
