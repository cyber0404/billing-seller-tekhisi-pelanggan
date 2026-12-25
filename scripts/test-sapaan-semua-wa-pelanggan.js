'use strict';
/* Fixture sapaan sopan semua WA/chat pelanggan + briefing per
   peran + report 1 jam (Imam). Tanpa WA asli/nomor/secret. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) throw new Error('GAGAL: ' + label);
  console.log('ok -', label);
}
const count = (s, re) => (String(s).match(re) || []).length;
const g = require('../utils/ticketGreeting');
const matrix = require('../utils/notificationMatrix');
const techChat = require('../utils/techChatTemplates');
// Jam tetap 09.00 WIB = 02.00 UTC -> selamat pagi.
const pagi = new Date('2026-12-24T02:00:00Z');
const sore = new Date('2026-12-24T10:00:00Z'); // 17.00 WIB
const SAPAAN = /^Assalamualaikum, selamat (pagi|siang|sore|malam) Kak( [^.]+)?\./;

// --- Inventaris kelompok terdaftar ---
const groups = g.CUSTOMER_MESSAGE_GROUPS || [];
for (const key of ['broadcast_tagihan_tunggakan',
  'broadcast_tagihan_lunas', 'broadcast_gangguan_maintenance',
  'broadcast_isolir', 'pengingat_tagihan_jatuh_tempo',
  'pembayaran_lunas_struk', 'caption_qris', 'voucher_pembeli',
  'topup_saldo_pelanggan', 'pendaftaran_baru_pelanggan', 'otp',
  'ulang_tahun', 'tiket_keluhan', 'balasan_bot_wa',
  'live_chat_wa_manual', 'template_kasir_billing_isolir_success',
  'pesan_manual_template', 'pengingat_prabayar_expired',
  'promo_broadcast', 'wifi_ssid_password',
  'pembayaran_gagal_kedaluwarsa', 'donasi_ppob_pelanggan',
  'chat_template_teknisi_apk', 'briefing_admin',
  'briefing_teknisi', 'briefing_seller',
  'report_jam_admin_teknisi']) {
  ok(groups.includes(key), 'inventaris kelompok: ' + key);
}

// --- Render tiap kelompok ---
const bcTagihan = g.ensureCustomerMessage(
  'Tagihan Rp 150.123 periode Desember 2026. Portal https://www.gobes.my.id/customer/login',
  { name: 'Budi', context: 'billing', date: pagi });
ok(SAPAAN.test(bcTagihan) && bcTagihan.includes('Kak Budi.') &&
  /terima kasih/i.test(bcTagihan) && /mohon/i.test(bcTagihan) &&
  bcTagihan.includes('Rp 150.123') &&
  bcTagihan.includes('https://www.gobes.my.id/customer/login') &&
  count(bcTagihan, /Assalamualaikum/g) === 1,
  'BC tagihan tunggakan: sapaan+terima kasih+mohon, nominal/link utuh');
const bcLunas = g.ensureCustomerMessage(
  'Tagihan Desember 2026 sudah lunas.',
  { name: 'Budi', context: 'broadcast_paid', date: pagi });
ok(SAPAAN.test(bcLunas) && /terima kasih/i.test(bcLunas) &&
  !/Rp\s?0/.test(bcLunas), 'BC tagihan lunas: sapaan+terima kasih');
const gangguan = g.ensureCustomerMessage(
  'Ada pemeliharaan jaringan pukul 01.00-03.00 WIB.',
  { name: 'Budi', context: 'gangguan', date: pagi });
ok(SAPAAN.test(gangguan) && /mohon maaf atas ketidaknyamanan/i.test(gangguan),
  'BC gangguan: sapaan+mohon maaf');
const isolir = g.ensureCustomerMessage(
  'Layanan terisolir, tagihan Rp 150.000.',
  { name: 'Budi', context: 'isolir', date: pagi });
ok(SAPAAN.test(isolir) && /mohon maaf/i.test(isolir) &&
  isolir.includes('Rp 150.000'), 'BC/isolir otomatis: sapaan+mohon maaf');
const lunas = g.ensureCustomerMessage('Pembayaran Rp 150.000 lunas.',
  { name: 'Budi', context: 'payment_success', date: pagi });
ok(SAPAAN.test(lunas) && /terima kasih/i.test(lunas), 'lunas/struk');
const voucher = g.ensureCustomerMessage(
  'Voucher paket 1 hari, kode login contoh di aplikasi.',
  { name: '', context: 'voucher', date: pagi });
ok(/^Assalamualaikum, selamat pagi Kak\./.test(voucher) &&
  /terima kasih/i.test(voucher), 'voucher pembeli nama kosong cukup Kak');
const otp = g.ensureCustomerMessage(
  'Kode verifikasi Anda: 123456. Jangan berikan kode ini kepada siapa pun. Berlaku 5 menit.',
  { name: '', context: 'otp', date: pagi });
ok(SAPAAN.test(otp) && otp.includes('123456') &&
  /jangan berikan/i.test(otp) && !/Salam,\nTim Gobes Net/.test(otp),
  'OTP: sapaan+kode jelas+janga bagikan, tanpa penutup Salam');
const bot = g.ensureCustomerMessage(
  'Menu: 1 Cek tagihan 2 Lapor gangguan',
  { name: 'Budi', context: 'bot', date: pagi });
ok(SAPAAN.test(bot) && /terima kasih/i.test(bot), 'balasan bot pelanggan');
for (const [label, ctx] of [['kasir billing', 'billing'],
  ['kasir isolir', 'isolir'], ['kasir success', 'payment_success']]) {
  const t = g.ensureCustomerMessage('Isi template kasir Rp 10.000.',
    { name: 'Sari', context: ctx, date: pagi });
  ok(SAPAAN.test(t) && t.includes('Kak Sari.'), 'template ' + label);
}
const caption = g.ensureCustomerMessage(
  'Scan QRIS Rp 150.123 untuk pembayaran.',
  { name: 'Budi', context: 'billing', date: pagi });
ok(SAPAAN.test(caption) && caption.includes('Rp 150.123'),
  'caption QRIS diawali sapaan');

// --- Gabungan, lama, manual, idempoten ---
const gabungan = g.ensureCustomerMessage(
  'Halo Budi, Sari, tagihan Rp 300.000.',
  { name: '', context: 'billing', date: pagi });
ok(/^Assalamualaikum, selamat pagi Kak\./.test(gabungan) &&
  gabungan.includes('Budi, Sari') &&
  count(gabungan, /Assalamualaikum/g) === 1,
  'broadcast gabungan: sapaan Kak, nama dirinci di isi');
const lama = g.ensureCustomerTemplate(
  'Yth. Pelanggan {{nama}}, tagihan Rp {{tagihan}}.',
  'billing');
ok(lama.startsWith('{{sapaan}}') &&
  g.ensureCustomerTemplate(lama, 'billing') === lama,
  'template lama ditambah sapaan sekali, idempoten');
const manual = g.ensureCustomerMessage(
  'Assalamualaikum, selamat pagi Kak Budi. Mohon maaf, terima kasih.',
  { name: 'Budi', context: 'gangguan', date: pagi });
ok(count(manual, /Assalamualaikum/g) === 1 &&
  count(manual, /atas ketidaknyamanannya/gi) === 1,
  'sapaan manual tidak dobel');

// --- Corong: admin/teknisi/seller tidak diubah (statis) ---
const botSrc = read('services/whatsappBot.mjs');
const waSrc = read('services/whatsappService.js');
ok(botSrc.includes("['customer', 'payment_customer'].includes(role)") &&
  botSrc.includes('isSellerSender') &&
  waSrc.includes('payment_seller|seller_topup'),
  'corong hanya pelanggan/pembeli, seller topup dikecualikan');
ok(read('services/agentService.js').includes('payment_seller_topup'),
  'topup seller ditandai seller, tidak disapu pelanggan');
ok(read('services/cronService.js').includes("customerName: greetingName") &&
  read('services/cronService.js').includes('groupNames.length === 1'),
  'BC tgl 28 gabungan sapaan tidak salah nama');
ok(/return;\s*\n[^\n]*ulang tahun|ulang tahun[^\n]*\n[^\n]*return;/i
  .test(read('services/cronService.js')) ||
  read('services/cronService.js').includes('whatsapp_birthday_message'),
  'ulang tahun disapu template, jadwal tidak dihidupkan di fixture ini');

// --- Editor template semua kelompok + bantuan variabel ---
const editor = read('views/admin/whatsapp_templates.ejs');
for (const key of ['whatsapp_auto_billing_message',
  'whatsapp_billing_qris_message', 'whatsapp_payment_success_message',
  'whatsapp_broadcast_paid_message', 'whatsapp_isolir_message',
  'whatsapp_gangguan_message', 'whatsapp_broadcast_message',
  'whatsapp_voucher_message', 'whatsapp_topup_message',
  'whatsapp_registration_message', 'whatsapp_otp_message',
  'whatsapp_birthday_message', 'whatsapp_briefing_admin_message',
  'whatsapp_briefing_teknisi_message',
  'whatsapp_briefing_seller_message']) {
  ok(editor.includes(`name="${key}"`), 'editor template: ' + key);
}
ok(count(editor, /\{\{sapaan\}\}/g) >= 10 &&
  editor.includes('{{waktu_sapaan}}'),
  'bantuan variabel sapaan/waktu_sapaan di editor');
const bcView = read('views/admin/broadcast.ejs');
ok(bcView.includes('gangguanMsg') && bcView.includes('{{sapaan}}') &&
  !bcView.includes('{Halo|Selamat Pagi|Yth.}'),
  'preset broadcast gangguan/broadcast umum diawali sapaan');

// --- Chat teknisi + APK ---
ok(techChat.listTemplates({ customerName: 'Budi', now: pagi })
  .every((t) => SAPAAN.test(t.text)),
  'semua template chat teknisi diawali sapaan persis');
const apkUtil = read(
  'android-app/app/src/main/java/net/gobes/billing/util/SapaanPelanggan.kt');
ok(apkUtil.includes('Assalamualaikum') && apkUtil.includes('Asia/Jakarta'),
  'APK util sapaan WIB');
for (const f of ['AdminCustomersFragment', 'AdminVouchersFragment']) {
  ok(read(`android-app/app/src/main/java/net/gobes/billing/ui/admin/${f}.kt`)
    .includes('SapaanPelanggan'), 'APK admin sapaan: ' + f);
}
ok(!read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt')
  .includes('SapaanPelanggan'),
  'APK pelanggan ke admin tidak diubah');

// --- Briefing per peran (render template) ---
const briefAdmin = g.renderCustomerTemplate(
  '{{sapaan}}\n\nTerima kasih.\n\nOmzet Rp 1.000.000, tunggakan Rp 500.000.',
  { nama: 'Admin' }, 'briefing_admin', pagi);
ok(SAPAAN.test(briefAdmin) && briefAdmin.includes('Rp 1.000.000'),
  'briefing admin formal lengkap bernominal');
const briefTech = g.ensureCustomerMessage(
  'Tiket aktif 3. Absensi teknisi hari ini 2 masuk.',
  { name: 'Andi', context: 'briefing_teknisi', date: pagi });
ok(/^Assalamualaikum, selamat pagi Kak Andi\./.test(briefTech) &&
  /semangat/i.test(briefTech) && /jaga keselamatan/i.test(briefTech) &&
  !/Rp|omzet/i.test(briefTech),
  'briefing teknisi sapaan+semangat, nol nominal');
const briefTechSore = g.ensureCustomerMessage('Tiket aktif 1.',
  { name: 'Andi', context: 'briefing_teknisi', date: sore });
ok(/^Assalamualaikum, selamat sore Kak Andi\./.test(briefTechSore),
  'briefing sore sapaan mengikuti WIB');
const briefSeller = g.ensureCustomerMessage(
  'Penjualan voucher Kakak kemarin 5 voucher. Saldo Kakak tercatat.',
  { name: 'Rina', context: 'briefing_seller', date: pagi });
ok(SAPAAN.test(briefSeller) && /semangat berjualan/i.test(briefSeller) &&
  /terima kasih/i.test(briefSeller),
  'briefing seller penyemangat jualan+terima kasih');
const briefSrc = read('services/morningBriefingService.js');
ok(briefSrc.includes('WHERE agent_id=?') &&
  briefSrc.includes('briefing:seller:') &&
  briefSrc.includes('briefing:tech:') &&
  briefSrc.includes('briefing:admin:') &&
  briefSrc.includes(':whatsapp') && briefSrc.includes(':popup'),
  'briefing dedupe persisten per peran+pengguna+tanggal+slot+saluran, seller data sendiri');
ok(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 7 }, 7) &&
  !matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 7 }, 8) &&
  !matrix.roleCanSee('tech', 'briefing_admin_pagi', {}, 7) &&
  matrix.roleCanSee('seller', 'briefing_seller_sore',
    { agentId: 3 }, 3) &&
  !matrix.roleCanSee('seller', 'briefing_seller_sore',
    { agentId: 3 }, 4),
  'popup briefing hanya pemilik peran, admin bernominal tidak bocor');
const briefPopup = matrix.presentForRole('admin',
  { type: 'briefing_admin_pagi', title: 'Briefing', body: 'x',
    payload: {}, dedupeKey: 'b1' }, null, pagi.getTime());
ok(briefPopup.popup.show === true, 'popup briefing admin tampil');

// --- Report 1 jam ---
const hourly = require('../services/hourlyReportService');
ok(hourly.jakartaSlot(new Date('2026-12-24T00:00:00Z')).sound === true,
  'report slot 07.00 WIB bunyi');
ok(hourly.jakartaSlot(new Date('2026-12-24T13:00:00Z')).sound === true,
  'report slot 20.00 WIB bunyi');
ok(hourly.jakartaSlot(new Date('2026-12-24T14:00:00Z')).sound === false,
  'report slot 21.00 WIB senyap');
ok(hourly.jakartaSlot(new Date('2026-12-23T20:00:00Z')).sound === false,
  'report slot 03.00 WIB senyap');
const metrics = {
  network: { activePppoe: 100, acsAvailable: true, onlineAcs: 90,
    totalAcs: 95, criticalCount: 1,
    categories: { voucherUsersOnline: 40,
      pppoeSecrets: { online: 100 } } },
  customers: { active: 120, suspended: 5 },
  tickets: { openCount: 3, closedYesterday: 7 },
  invoices: { thisMonth: { total: 1000000, count: 10 },
    unpaid: { total: 500000, count: 4 } },
  vouchers: { today: { total: 200000, count: 20 } }
};
const slot20 = { date: '2026-12-24', hour: 20, label: '20.00', sound: true };
const repAdmin = hourly.buildHourlyReport(metrics, 'admin', slot20,
  { total: 150000, count: 1 });
const repTech = hourly.buildHourlyReport(metrics, 'teknisi', slot20);
ok(repAdmin.includes('Rp') && repAdmin.includes('PPPoE online: 100'),
  'report admin angka real + nominal');
ok(!/Rp|omzet/i.test(repTech) && repTech.includes('Tiket aktif: 3'),
  'report teknisi nol nominal');
const belum = hourly.buildHourlyReport(
  { ...metrics, network: { ...metrics.network, acsAvailable: false,
      categories: { voucherUsersOnline: null } } },
  'teknisi', slot20);
ok(belum.includes('belum terbaca'), 'report belum terbaca bukan 0 palsu');
for (const [hour, show] of [[7, true], [20, true], [21, false], [3, false]]) {
  // Audit akhir: report segar pada slotnya (basi memang senyap).
  const slotMs = Date.parse(
    `2026-12-24T${String(hour).padStart(2, '0')}:05:00+07:00`);
  const p = matrix.presentForRole('tech',
    { type: 'hourly_report_tech', title: 'Report', body: 'x',
      payload: { technicianId: 7, slotHour: hour,
        date: '2026-12-24' },
      dedupeKey: 'h' + hour, createdTs: slotMs }, 7, slotMs);
  ok(p.popup.show === show && p.popup.sound === show,
    `report slot ${hour}.00 popup+suara=${show}`);
}
const kritis = matrix.presentForRole('tech',
  { type: 'emergency_mass', title: 'Darurat', body: 'x',
    severity: 'critical', payload: {}, dedupeKey: 'k1' },
  7, new Date('2026-12-24T20:00:00Z').getTime()); // 03.00 WIB
ok(kritis.popup.critical === true,
  'darurat kritis malam tetap kritis existing');
ok(read('services/hourlyReportService.js')
    .includes('hourly-report:tech:') &&
  read('services/cronService.js').includes("'0 * * * *'"),
  'report dedupe slot persisten + cron tiap jam');
ok(matrix.waAllowed('briefing_sore').allowed === true,
  'WA briefing sore diizinkan matriks');

console.log(`\n${n} pemeriksaan sapaan semua WA + briefing + report jam lulus.`);
