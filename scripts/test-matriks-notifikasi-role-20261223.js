'use strict';
/**
 * Matriks notifikasi per role (Imam 23 Des 2026) — fixture
 * DATA DUMMY TERPISAH di folder tmp, tanpa WA/Telegram asli,
 * tanpa menyentuh database/pembayaran/MikroTik/setting live.
 * - Web/aplikasi + Telegram: semua kejadian termasuk monitoring.
 * - WA hanya daftar pilihan Imam; monitoring ditolak di pintu.
 * - Admin semua, popup+bunyi hanya kritis gangguan, info lain
 *   badge/riwayat. Teknisi tugas/tiket/absen/darurat/gangguan
 *   tanpa nominal. Kasir pembayaran/tagihan/setoran/top-up
 *   tanpa gangguan. Seller hanya miliknya, tanpa seller lain.
 * - Deep link, dedupe/collapse, jam tenang, badge, riwayat, read.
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

// ── Data dummy terpisah ─────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-matriks-notif-'));
ok(dir.startsWith(os.tmpdir()), 'fixture memakai folder tmp terpisah dari data asli');
const db = new Database(path.join(dir, 'dummy.db'));
db.function('NOW_LOCAL', () => '2026-12-23 10:00:00');
db.getAppSetting = () => 0;
db.saveAppSetting = () => {};
const settings = {
  whatsapp_admin_numbers: ['081200000099'],
  whatsapp_enabled: true,
  timezone: 'Asia/Jakarta'
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key, fallback) => (key in settings ? settings[key] : fallback),
  getBroadcastDelaySeconds: () => 15
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

const matrix = require('../utils/notificationMatrix');
const guard = require('../utils/telegramGuard');
const tgSent = [];
guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-matriks'] });
guard.__setBatchWindowForTest(0);
guard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });
guard._state.lastSentByChat.clear();

const adminNotify = require('../services/adminNotifyService');
const techWa = require('../services/techWaNotifyService');
const waSent = [];
techWa.__setSenderForTest(async (phone, message) => { waSent.push({ phone, message }); return true; });

// ── Kejadian dummy semua kategori ───────────────────────────────────
const events = [
  // gangguan/darurat/monitoring
  { type: 'mass_offline', severity: 'critical', title: 'Gangguan massal', body: 'Banyak offline' },
  { type: 'router_down', severity: 'critical', title: 'Router mati', body: 'PPPoE tidak terjangkau' },
  { type: 'ap_voucher_offline', severity: 'warning', title: 'AP offline', body: 'AP voucher mati' },
  { type: 'emergency_mass', severity: 'critical', title: 'Darurat massal', body: 'Satu gabungan' },
  // tiket/tugas/absen
  { type: 'ticket_new', severity: 'warning', title: 'Tiket #7', body: 'Pelanggan Uji: internet mati, harga paket Rp150.000', payload: { ticketId: 7, price: 150000 } },
  { type: 'ticket_assigned', severity: 'info', title: 'Tugas tiket #7', body: 'Ditugaskan ke teknisi 1', payload: { ticketId: 7, technicianId: 1 } },
  { type: 'ticket_assigned', severity: 'info', title: 'Tugas tiket #8', body: 'Ditugaskan ke teknisi 2', payload: { ticketId: 8, technicianId: 2 } },
  { type: 'attendance_in', severity: 'info', title: 'Absen masuk', body: 'Teknisi 1 masuk', payload: { employeeId: 1 } },
  { type: 'attendance_in', severity: 'info', title: 'Absen masuk lain', body: 'Teknisi 2 masuk', payload: { employeeId: 2 } },
  { type: 'report_done', severity: 'info', title: 'Laporan selesai #7', body: 'Selesai', payload: { ticketId: 7, technicianId: 1 } },
  // keuangan kasir/seller
  { type: 'payment', severity: 'info', title: 'Pembayaran masuk', body: 'Lunas Rp150.000', payload: { invoiceId: 11, amount: 150000 } },
  { type: 'invoice_new', severity: 'info', title: 'Tagihan baru', body: 'Tagihan Rp150.000', payload: { invoiceId: 12, amount: 150000 } },
  { type: 'collector_deposit', severity: 'info', title: 'Setoran kolektor', body: 'Setoran Rp300.000', payload: { amount: 300000, collectorId: 7 } },
  { type: 'collector_deposit', severity: 'info', title: 'Setoran kolektor lain', body: 'Setoran Rp888.000', payload: { amount: 888000, collectorId: 8 } },
  { type: 'seller_topup', severity: 'info', title: 'Top-up seller 5', body: 'Top-up Rp100.000 saldo Rp250.000', payload: { agentId: 5, amount: 100000, balanceAfter: 250000 } },
  { type: 'seller_topup', severity: 'info', title: 'Top-up seller 6', body: 'Top-up Rp999.000', payload: { agentId: 6, amount: 999000 } },
  { type: 'seller_voucher_sale', severity: 'info', title: 'Voucher terjual', body: 'Penjualan Rp10.000', payload: { agentId: 5, amount: 10000, voucherCode: 'RAHASIA1' } },
  { type: 'seller_voucher_sale', severity: 'info', title: 'Voucher seller lain', body: 'Penjualan Rp777.000', payload: { agentId: 6, amount: 777000 } },
  { type: 'seller_pppoe_payment', severity: 'info', title: 'PPPoE ditangani', body: 'Lunas Rp150.000', payload: { agentId: 5, invoiceId: 11, amount: 150000 } },
  { type: 'seller_balance_adjust', severity: 'info', title: 'Saldo berubah', body: 'Saldo Rp250.000', payload: { agentId: 5, balanceAfter: 250000 } },
  { type: 'seller_stock_added', severity: 'info', title: 'Stok voucher bertambah', body: '50 voucher', payload: { agentId: 5 } },
  // admin saja
  { type: 'briefing_pagi', severity: 'info', title: 'Briefing pagi', body: 'Omzet Rp5.000.000' },
  { type: 'backup_failed', severity: 'critical', title: 'Backup gagal', body: 'Periksa backup' },
  { type: 'login_failed', severity: 'critical', title: 'Brute force', body: 'Login gagal berulang' },
  { type: 'stock_critical', severity: 'warning', title: 'Stok kritis', body: 'Sisa 1', payload: { itemId: 3 } },
  { type: 'customer_new', severity: 'info', title: 'Pelanggan baru', body: 'Pendaftar uji', payload: { customerId: 9 } },
  { type: 'daily_report', severity: 'info', title: 'Laporan harian', body: 'Laporan teknisi' },
  { type: 'tipe_baru_belum_dikenal', severity: 'info', title: 'Kejadian baru', body: 'Tetap masuk admin' }
];
let seq = 0;
for (const ev of events) {
  seq++;
  const created = adminNotify.notify({
    dedupeKey: `dummy:${seq}:${ev.type}`, ts: Date.now(), ...ev
  });
  ok(created, `dummy ${ev.type} masuk aplikasi`);
}
// Dedupe: kunci sama tidak dobel aplikasi/Telegram.
ok(!adminNotify.notify({ dedupeKey: 'dummy:1:mass_offline', type: 'mass_offline', title: 'dobel' }),
  'dedupe kunci sama ditolak');

const typesOf = (rows) => rows.map(r => r.type);
const admin = adminNotify.listNotifications(0, 200, 'admin', 0);
ok(admin.length === events.length, `admin melihat semua ${events.length} kejadian`);
ok(typesOf(admin).includes('tipe_baru_belum_dikenal'), 'tipe tak dikenal tetap admin (gagal tertutup)');

// Admin popup+bunyi hanya kritis gangguan; info badge/riwayat.
const adminByType = Object.fromEntries(admin.map(r => [r.type + ':' + r.title, r]));
ok(admin.find(r => r.type === 'mass_offline').popup.show === true &&
   admin.find(r => r.type === 'mass_offline').popup.sound === true,
  'admin popup+bunyi kritis gangguan');
for (const t of ['payment', 'ticket_new', 'briefing_pagi']) {
  const r = admin.find(x => x.type === t);
  ok(r.popup.show === false && r.popup.sound === false && r.popup.badgeOnly === true,
    `admin ${t} badge/riwayat saja, tanpa popup/bunyi`);
}
// Kritis asli admin (brute-force/backup) = popup layar peringatan.
for (const t of ['backup_failed', 'login_failed']) {
  const r = admin.find(x => x.type === t);
  ok(r.popup.show === true && r.popup.sound === true && r.popup.critical === true,
    `admin ${t} popup kritis berbunyi`);
}

// Teknisi 1: tugas/tiket/absen/darurat/gangguan, tanpa nominal.
const tech = adminNotify.listNotifications(0, 200, 'tech', 1);
const techTypes = typesOf(tech);
for (const t of ['mass_offline', 'router_down', 'ap_voucher_offline', 'emergency_mass',
  'ticket_new', 'ticket_assigned', 'attendance_in', 'report_done']) {
  ok(techTypes.includes(t), `teknisi melihat ${t}`);
}
for (const t of ['payment', 'invoice_new', 'collector_deposit', 'seller_topup',
  'briefing_pagi', 'backup_failed', 'login_failed', 'stock_critical',
  'customer_new', 'daily_report', 'tipe_baru_belum_dikenal']) {
  ok(!techTypes.includes(t), `teknisi TIDAK melihat ${t} (nominal/sistem)`);
}
ok(tech.filter(r => r.type === 'ticket_assigned').length === 1 &&
   tech.filter(r => r.type === 'attendance_in').length === 1,
  'teknisi hanya tugas/absen miliknya');
const techTicket = tech.find(r => r.type === 'ticket_new');
ok(!/150\.000|150000/.test(JSON.stringify(techTicket)), 'nominal harga dibersihkan dari tiket teknisi');
ok(tech.find(r => r.type === 'mass_offline').popup.critical === true &&
   tech.find(r => r.type === 'mass_offline').popup.sound === true,
  'teknisi popup kritis gangguan berbunyi');
ok(techTicket.popup.critical === false && techTicket.popup.sound === false,
  'teknisi popup tiket normal senyap');

// Kasir: pembayaran/tagihan/setoran/top-up, tanpa gangguan.
const cashier = adminNotify.listNotifications(0, 200, 'cashier', 3);
const cashierTypes = typesOf(cashier);
for (const t of ['payment', 'invoice_new', 'collector_deposit', 'seller_topup', 'seller_pppoe_payment']) {
  ok(cashierTypes.includes(t), `kasir melihat ${t}`);
}
for (const t of ['mass_offline', 'router_down', 'ap_voucher_offline', 'emergency_mass',
  'ticket_new', 'attendance_in', 'briefing_pagi', 'backup_failed', 'login_failed',
  'seller_voucher_sale', 'seller_balance_adjust', 'seller_stock_added']) {
  ok(!cashierTypes.includes(t), `kasir TIDAK melihat ${t}`);
}
ok(cashier.every(r => r.popup.critical === false),
  'kasir tidak pernah popup kritis');
ok(cashier.find(r => r.type === 'payment').popup.sound === true,
  'kasir pembayaran berbunyi satu jalur (saklar pengguna di APK)');

// Seller 5: hanya miliknya.
const seller = adminNotify.listNotifications(0, 200, 'seller', 5);
const sellerTypes = typesOf(seller);
for (const t of ['seller_topup', 'seller_voucher_sale', 'seller_pppoe_payment',
  'seller_balance_adjust', 'seller_stock_added']) {
  ok(sellerTypes.includes(t), `seller melihat ${t} miliknya`);
}
ok(seller.every(r => Number(r.payload.agentId) === 5), 'seller tanpa data seller lain');
ok(!JSON.stringify(seller).includes('999.000') && !JSON.stringify(seller).includes('777.000'),
  'nominal seller lain tidak bocor');
ok(!JSON.stringify(seller).includes('RAHASIA1'), 'kode voucher tidak ikut popup seller');
for (const t of ['mass_offline', 'ticket_new', 'payment', 'briefing_pagi']) {
  ok(!sellerTypes.includes(t), `seller TIDAK melihat ${t}`);
}
ok(seller.every(r => r.popup.critical === false),
  'seller tidak pernah popup kritis');
ok(seller.find(r => r.type === 'seller_voucher_sale').popup.sound === true &&
   seller.find(r => r.type === 'seller_pppoe_payment').popup.sound === true,
  'seller voucher+PPPoE berbunyi satu jalur (saklar pengguna di APK)');

// Kolektor 7: hanya setoran miliknya.
const collector = adminNotify.listNotifications(0, 200, 'collector', 7);
ok(collector.length === 1 && collector[0].type === 'collector_deposit' &&
   Number(collector[0].payload.collectorId) === 7,
  'kolektor hanya setoran miliknya');
ok(!JSON.stringify(collector).includes('888.000'),
  'nominal kolektor lain tidak bocor');
ok(collector[0].popup.critical === false && collector[0].popup.sound === true,
  'kolektor popup setoran berbunyi satu jalur');

// Deep link ketuk popup + dedupe/collapse payload.
ok(techTicket.deepLink.route === 'ticket_detail' &&
   techTicket.deepLink.webPath === '/admin/tickets?ticket=7' &&
   techTicket.payload.deepLink.route === 'ticket_detail',
  'deep link tiket di payload');
ok(cashier.find(r => r.type === 'payment').deepLink.webPath === '/admin/billing?invoice=11',
  'deep link pembayaran ke tagihan');
ok(seller.find(r => r.type === 'seller_topup').deepLink.route === 'agent_topup',
  'deep link top-up seller');
ok(admin.every(r => r.popup.dedupeKey && r.popup.collapseKey && r.deepLink.route),
  'semua notifikasi punya dedupe/collapse/deepLink');

// Badge + riwayat + read per role/aktor.
ok(adminNotify.badgeCount('admin', 0) === events.length, 'badge admin semua belum dibaca');
ok(adminNotify.badgeCount('seller', 5) === seller.length, 'badge seller hanya miliknya');
ok(adminNotify.badgeCount('tech', 1) === tech.length, 'badge teknisi sesuai matriks');
const history = adminNotify.listNotificationHistory(5, 'cashier', 3);
ok(history.length === 5 && history[0].id > history[4].id, 'riwayat kasir terbaru dulu');
const readResult = adminNotify.markNotificationsRead('seller', 5, 0);
ok(readResult.badge === 0 && adminNotify.badgeCount('seller', 5) === 0,
  'tandai dibaca seller badge nol');
ok(adminNotify.badgeCount('seller', 6) > 0, 'badge seller lain tidak ikut terhapus');

// Jam tenang: popup normal ditunda, kritis gangguan tembus.
const night = Date.parse('2026-12-23T14:30:00Z'); // 21.30 WIB (jam tenang mulai 21.00)
const normalNight = matrix.presentForRole('cashier',
  { id: 1, type: 'payment', title: 'x', body: '', speech: '', severity: 'info', payload: {} }, 3, night);
ok(normalNight.popup.quietHours === true && normalNight.popup.holdUntil > night,
  'jam tenang popup normal ditunda sampai pagi');
const criticalNight = matrix.presentForRole('tech',
  { id: 2, type: 'mass_offline', title: 'x', body: '', speech: '', severity: 'critical', payload: {} }, 1, night);
ok(criticalNight.popup.critical === true && criticalNight.popup.holdUntil === null,
  'kritis gangguan tembus jam tenang');

// WA hanya daftar Imam.
for (const t of ['attendance_checkin', 'ticket_new_admin', 'daily_report',
  'registration_admin', 'stock_critical', 'stock_report_new',
  'ewallet_unmatched_summary', 'payment', 'brute_force', 'briefing_pagi',
  'broadcast_tagihan', 'isolir', 'otp', 'reply', 'manual',
  'briefing_sore', 'briefing_tech_pagi', 'briefing_seller_sore']) {
  ok(matrix.waAllowed(t).allowed, `WA boleh ${t}`);
}
ok(matrix.waAllowed('ticket_age_reminder', { tierHours: 24 }).allowed,
  'WA tiket >1 hari boleh (darurat-4)');
for (const t of ['mass_offline', 'router_down', 'ap_voucher_offline', 'emergency_mass',
  'backup_failed', 'wa_down', 'stock_recovered', 'customer_new']) {
  ok(!matrix.waAllowed(t).allowed, `WA TIDAK boleh ${t}`);
}
ok(!matrix.waAllowed('ticket_age_reminder', { tierHours: 4 }).allowed,
  'WA pengingat tiket 4 jam tidak boleh');

// Pintu antrean WA menolak monitoring, menerima absen.
const rejected = techWa.enqueueWhatsAppAdmins({
  dedupeBase: 'dummy:wa:mass', type: 'mass_offline', message: 'gangguan dummy' });
ok(rejected.rejected === true && rejected.whatsappQueued === 0,
  'antrean WA menolak monitoring/gangguan');
const accepted = techWa.enqueueWhatsAppAdmins({
  dedupeBase: 'dummy:wa:absen', type: 'attendance_checkin', message: 'absen dummy' });
ok(accepted.whatsappQueued === 1, 'antrean WA menerima absen');

// Soundbox web kasir: briefing/gangguan/security tidak bocor.
const soundbox = require('../services/soundboxService');
for (const t of ['invoice', 'morning_briefing', 'network_recovery', 'security_alert']) {
  soundbox.queueSoundboxEvent({ type: t, title: 'dummy ' + t, speechText: 'dummy', amount: 1000 });
}
const cashierSound = soundbox.getLatestEvents(0, 20, 'cashier').map(r => r.type);
ok(cashierSound.includes('invoice') && !cashierSound.includes('morning_briefing') &&
   !cashierSound.includes('network_recovery') && !cashierSound.includes('security_alert'),
  'soundbox web kasir hanya pembayaran');
ok(soundbox.getLatestEvents(0, 20, 'admin').length >= 4, 'soundbox web admin semua');

// Endpoint server memakai role+aktor (seller token ikut).
const api = read('routes/customerAPI.js');
ok(api.includes("payload.role === 'agent'") && api.includes('notifyActor(req)') &&
   api.includes("'/app/admin/notifications/read'"),
  'endpoint notifikasi role+aktor+badge/read, seller ikut');
ok(api.includes('listNotificationsPage(') && api.includes('badge: page.badge'),
  'endpoint mengembalikan cursor+badge');

// Telegram semua kejadian dummy masuk antrean guard.
(async () => {
  await guard.flushAllBatches();
  await new Promise(r => setTimeout(r, 50));
  const tgRows = db.prepare('SELECT COUNT(*) c FROM telegram_notifications').get().c;
  ok(tgRows >= events.length, `Telegram menerima semua ${events.length} kejadian dummy (${tgRows} antrean)`);
  ok(waSent.every(m => !/gangguan dummy/.test(m.message)), 'WA monitoring tidak pernah terkirim');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  ok(!fs.existsSync(dir), 'data dummy terpisah dibersihkan sesudah tes');
  console.log(`\n${n} pemeriksaan matriks notifikasi lulus.`);
})().catch(e => { console.error(e); process.exitCode = 1; });
