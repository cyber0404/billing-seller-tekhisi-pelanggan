'use strict';
/* Tes QRIS donasi aktivasi premium Imam (2026-12-20).
   Membuktikan payload bawaan = QR pada gambar Imam, nominal dinamis
   lifetime Rp250.000 + kode unik benar, verifikasi manual kode sekali
   pakai 1 device, halaman donasi/sidebar/settings rapi,
   dan QRIS pembayaran pelanggan tidak disentuh. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; } else { fail++; console.log('FAIL:', name); }
}
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const { DONATION_QRIS, resolveDonationQrisConfig } = require(path.join(root, 'config/donationQris.js'));

/* Payload bawaan persis QR gambar Imam */
ok('merchant Mutiara Computer System', DONATION_QRIS.merchantName === 'Mutiara Computer System');
ok('NMID cocok gambar', DONATION_QRIS.nmid === 'ID1020048396748');
ok('kota Kab. Ciamis', DONATION_QRIS.merchantCity === 'Kab. Ciamis');
ok('minimal lifetime Rp250.000', DONATION_QRIS.minimumIdr === 250000);
ok('payload memuat NMID', DONATION_QRIS.payload.includes('ID1020048396748'));
ok('payload memuat merchant', DONATION_QRIS.payload.includes('Mutiara Computer System'));
ok('payload statis 010211', DONATION_QRIS.payload.startsWith('000201010211'));
ok('gambar QRIS asli ada', fs.existsSync(path.join(root, 'public/img/qris-donasi-gobesnet.jpg')));
ok('gambar QRIS asli tidak kosong', fs.statSync(path.join(root, 'public/img/qris-donasi-gobesnet.jpg')).size > 100000);

/* Resolver: bawaan aktif, legacy false+kosong tetap bawaan, disabled mati,
   payload khusus admin mengalahkan bawaan */
for (const [name, settings, source, configured] of [
  ['tanpa settings', {}, 'builtin', true],
  ['settings kosong', null, 'builtin', true],
  ['legacy false kosong', { donation_qris_enabled: false }, 'builtin', true],
  ['aktif', { donation_qris_enabled: true }, 'builtin', true],
  ['disabled eksplisit', { donation_qris_enabled: 'disabled' }, 'disabled', false],
  ['custom payload', { donation_qris_enabled: true, donation_qris_payload: DONATION_QRIS.payload }, 'custom', true],
  ['custom url', { donation_qris_qr_url: 'https://example.invalid/qr.png' }, 'custom', true],
  ['custom tapi false', { donation_qris_enabled: false, donation_qris_payload: DONATION_QRIS.payload }, 'disabled', false]
]) {
  const cfg = resolveDonationQrisConfig(settings);
  ok('resolver ' + name, cfg.source === source && cfg.configured === configured);
}
ok('resolver bawaan payload Imam', resolveDonationQrisConfig({}).payload === DONATION_QRIS.payload);

/* Payload dinamis: nominal + CRC benar, merchant/NMID utuh.
   qrisUtil butuh dependensi server; bila belum terpasang di mesin tes,
   lewati bagian ini dengan catatan jujur (bukan dianggap lulus). */
let dynamicChecked = false;
try {
  const qrisUtil = require(path.join(root, 'utils/qrisUtil.js'));
  const info = qrisUtil.extractMerchantInfo(DONATION_QRIS.payload);
  ok('extract merchant', info.merchantName === 'Mutiara Computer System');
  ok('extract kota', info.merchantCity === 'Kab. Ciamis');
  ok('extract NMID', info.nmid === 'ID1020048396748');
  for (const amount of [250000, 250123, 500000]) {
    const dyn = qrisUtil.convertStaticQrisToDynamic(DONATION_QRIS.payload, amount);
    ok('dinamis ' + amount + ' tipe 12', dyn.startsWith('000201010212'));
    ok('dinamis ' + amount + ' nominal', dyn.includes('54' + String(String(amount).length).padStart(2, '0') + amount));
    const crc = qrisUtil.crc16CcittFalse(dyn.slice(0, -4)).toString(16).toUpperCase().padStart(4, '0');
    ok('dinamis ' + amount + ' CRC', dyn.endsWith(crc));
    ok('dinamis ' + amount + ' NMID utuh', dyn.includes('ID1020048396748'));
  }
  dynamicChecked = true;
} catch (e) {
  console.log('CATATAN: tes payload dinamis dilewati, dependensi belum ada:', e.message);
}

/* Halaman donasi selaras premium lifetime Rp250.000, tanpa preset di bawahnya */
const donate = read('views/donate.ejs');
ok('donasi judul premium lifetime', donate.includes('Donasi Aktivasi Premium Lifetime'));
ok('donasi minimal lifetime jelas', donate.includes('Minimal donasi aktivasi premium lifetime Rp250.000'));
ok('donasi 1 device manual', donate.includes('lifetime 1 device') && donate.includes('verifikasi manual') && donate.includes('tidak terbuka otomatis'));
ok('donasi preset 250rb aktif', donate.includes('preset-btn active" aria-pressed="true" onclick="selectPreset(250000)"'));
ok('donasi tanpa preset 50rb', !donate.includes('selectPreset(50000)'));
ok('donasi tanpa preset 100rb', !donate.includes('selectPreset(100000)'));
ok('donasi tanpa preset 25rb', !donate.includes('selectPreset(25000)'));
ok('donasi input min 250000', donate.includes('min="250000"'));
ok('donasi kolom ID instalasi', donate.includes('inputInstallId') && donate.includes('ID Instalasi Device'));
ok('donasi merchant tampil', donate.includes('donationQris.merchantName') && donate.includes('donationQris.nmid'));
ok('donasi WA kode manual jujur', donate.includes('kode aktivasi sekali pakai khusus ID instalasi') && donate.includes('WhatsApp'));
ok('donasi tanpa kode otomatis palsu', !donate.includes('copyActivationCode') && donate.includes('Kode aktivasi tidak dibuat otomatis'));
ok('donasi QR endpoint', donate.includes('/donasi/qris.jpg?amount=250000'));

/* Sidebar settings: QR tampil rapi + merchant + tautan */
const sidebar = read('views/admin/sidebar_settings.ejs');
ok('sidebar QR donasi', sidebar.includes('/donasi/qris.jpg?amount=250000'));
ok('sidebar ID instalasi tampil', sidebar.includes('ID Instalasi Device Ini') && sidebar.includes('premiumLock.installId'));
ok('sidebar merchant+NMID', sidebar.includes('Mutiara Computer System') && sidebar.includes('ID1020048396748'));
ok('sidebar QRIS asli', sidebar.includes('/img/qris-donasi-gobesnet.jpg'));
ok('sidebar responsif', sidebar.includes('minmax(min(260px,100%),1fr)') && sidebar.includes('width:min(300px,100%)'));
ok('sidebar lifetime Rp250.000', sidebar.includes('Donasi lifetime Rp250.000 sekali donasi') && sidebar.includes('sekali pakai khusus device ini'));

/* Settings: bawaan aktif, preview, disabled eksplisit */
const settingsView = read('views/admin/settings.ejs');
ok('settings bawaan aktif', settingsView.includes('Aktif (QRIS bawaan Gobes Net)'));
ok('settings nonaktif disabled', settingsView.includes('value="disabled"'));
ok('settings preview QRIS', settingsView.includes('/img/qris-donasi-gobesnet.jpg'));
ok('settings terpisah billing', settingsView.includes('Terpisah dari QRIS billing/pelanggan'));
const adminPortal = read('routes/adminPortal.js');
ok('route simpan disabled', adminPortal.includes("donation_qris_enabled = 'disabled'"));
ok('contoh settings aktif', JSON.parse(read('settings.example.json')).donation_qris_enabled === true);

/* App: resolver bawaan, batas lifetime Rp250.000, QRIS pelanggan utuh */
const app = read('app-customer.js');
ok('app pakai config donasi', app.includes("require('./config/donationQris')"));
ok('app batas donasi 250rb', (app.match(/DONATION_QRIS\.minimumIdr/g) || []).length >= 5);
ok('app tolak donasi di bawah lifetime', app.includes('Donasi aktivasi premium lifetime minimal Rp250.000'));
ok('app kode tidak otomatis', app.includes('activationCode: null') && app.includes('manual_whatsapp_lifetime_1_device'));
ok('app merchant donasi benar', app.includes('merchantName: merchant.merchantName'));
ok('QRIS pelanggan tetap settings sendiri', app.includes('settings?.qris_static_payload'));
ok('donasi tidak memakai payload pelanggan', !/donation_qris_payload[^\n]*qris_static/.test(app));

/* WA verifikasi donasi seragam 082316968658 di semua halaman:
   tidak boleh tertimpa feature_contact_phone/company_phone instalasi lain */
const svcWa = read('services/sidebarMenuService.js');
ok('WA donasi konstanta Imam', svcWa.includes("const FEATURE_CONTACT_PHONE = '082316968658'"));
ok('WA donasi tidak membaca settings perusahaan',
  !/getFeatureContactPhone\(\) \{[\s\S]{0,400}getSetting\('(?:feature_contact_phone|company_phone)'/.test(svcWa));
for (const [name, rel] of [
  ['donasi', 'views/donate.ejs'],
  ['sidebar settings', 'views/admin/sidebar_settings.ejs'],
  ['settings admin', 'views/admin/settings.ejs'],
  ['modal menu terkunci', 'views/admin/partials/sidebar.ejs'],
  ['app pesan donasi', 'app-customer.js']
]) {
  const s = read(rel);
  ok('WA verifikasi donasi tampil seragam: ' + name,
    s.includes('082316968658') || s.includes('featureContactPhone'));
}
ok('modal terkunci nomor eksplisit', read('views/admin/partials/sidebar.ejs').includes('WhatsApp <strong>082316968658</strong>'));
ok('settings admin nomor eksplisit', settingsView.includes('verifikasi manual lewat WhatsApp <strong>082316968658</strong>'));
ok('donasi tanpa nomor WA verifikasi lain',
  ![...donate.matchAll(/WhatsApp\s+(?:<[^>]+>)?(0\d{9,14})/g)].some((m) => m[1] !== '082316968658'));

/* QRIS donasi vs QRIS pembayaran WiFi: BEDA, jangan tertukar */
{
  const customerPayload = '00020101021126570011ID.DANA.WWW011893600915300000000002090000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204737253033605802ID5912TOKO WIFI KU6011Kab. Contoh6105462616304AAAA';
  const swapped = resolveDonationQrisConfig({
    donation_qris_enabled: true,
    donation_qris_payload: customerPayload,
    qris_static_payload: customerPayload
  });
  ok('payload pelanggan tertukar ke donasi ditolak, pakai bawaan Imam',
    swapped.source === 'builtin' && swapped.payload === DONATION_QRIS.payload && swapped.nmid === 'ID1020048396748');
  const swappedUrl = resolveDonationQrisConfig({
    donation_qris_qr_url: 'https://example.invalid/qris-wifi.png',
    qris_static_qr_url: 'https://example.invalid/qris-wifi.png'
  });
  ok('URL QR pelanggan tertukar ke donasi ditolak, pakai bawaan Imam',
    swappedUrl.source === 'builtin' && swappedUrl.payload === DONATION_QRIS.payload);
  const distinct = resolveDonationQrisConfig({
    donation_qris_enabled: true, qris_static_payload: customerPayload
  });
  ok('payload pelanggan beda tidak mengubah donasi bawaan',
    distinct.payload === DONATION_QRIS.payload && distinct.merchantName === 'Mutiara Computer System');
  ok('payload donasi bukan payload pelanggan contoh', DONATION_QRIS.payload !== customerPayload);
  ok('NMID donasi tidak ada di payload pelanggan contoh', !customerPayload.includes(DONATION_QRIS.nmid));

  const staticStart = app.indexOf("app.get('/qris/static.jpg'");
  const donasiStart = app.indexOf("app.get('/donasi/qris.jpg'");
  ok('endpoint pembayaran dan donasi terpisah', staticStart >= 0 && donasiStart > staticStart);
  const staticRoute = app.slice(staticStart, app.indexOf("app.get('/broadcast'", staticStart));
  const donasiRoute = app.slice(donasiStart, app.indexOf('// Helper: Ensure unique nominal', donasiStart));
  ok('jalur pembayaran WiFi hanya qris_static_payload', staticRoute.includes('settings?.qris_static_payload'));
  ok('jalur pembayaran WiFi tanpa batas minimum donasi', !staticRoute.includes('DONATION_QRIS'));
  ok('jalur pembayaran WiFi tanpa payload/NMID donasi',
    !staticRoute.includes('donationQris') && !staticRoute.includes('ID1020048396748'));
  ok('jalur donasi hanya config donasi', donasiRoute.includes('getDonationQrisConfig(settings)') && donasiRoute.includes('cfg.payload'));
  ok('jalur donasi tanpa qris_static pelanggan', !donasiRoute.includes('qris_static'));
  ok('label kartu donasi jelas', donasiRoute.includes("amountLabel: 'TOTAL DONASI PREMIUM LIFETIME'"));

  ok('label settings pembayaran WiFi bukan donasi',
    settingsView.includes('QRIS Pembayaran WiFi Pelanggan') && settingsView.includes('bukan QRIS donasi'));
  ok('label settings donasi bukan pembayaran WiFi',
    settingsView.includes('QRIS Donasi Aktivasi Premium') && settingsView.includes('bukan pembayaran WiFi'));
  ok('field settings donasi dan pelanggan beda nama',
    settingsView.includes('name="donation_qris_payload"') && settingsView.includes('name="qris_static_payload"') &&
    settingsView.includes('name="donation_qris_qr_url"') && settingsView.includes('name="qris_static_qr_url"'));
  ok('halaman donasi label bukan pembayaran WiFi', donate.includes('Scan QRIS Donasi Aktivasi') && donate.includes('bukan pembayaran WiFi'));
  const qrisStaticView = read('views/qris_static.ejs');
  ok('halaman pembayaran label QRIS Pembayaran WiFi', qrisStaticView.includes('QRIS Pembayaran WiFi'));
  ok('halaman pembayaran tanpa merchant/NMID donasi',
    !qrisStaticView.includes('Mutiara Computer System') && !qrisStaticView.includes('ID1020048396748'));
  for (const rel of ['routes/customerPortal.js', 'routes/customerAPI.js', 'services/paymentService.js']) {
    const s = read(rel);
    ok(rel + ' tanpa payload/NMID donasi', !s.includes('ID1020048396748') && !s.includes('donationQris'));
  }
}

/* Permanen update: config, gambar, tes ini ikut manifest */
const upd = read('services/gobesnetUpdateService.js');
for (const rel of ['config/donationQris.js', 'public/img/qris-donasi-gobesnet.jpg', 'scripts/test-donation-qris.js'])
  ok('permanen ' + rel, upd.includes("'" + rel + "'"));

console.log('test-donation-qris: ' + pass + ' lulus, ' + fail + ' gagal' +
  (dynamicChecked ? ' (payload dinamis terverifikasi)' : ' (payload dinamis belum terverifikasi di mesin ini)'));
process.exit(fail ? 1 : 0);
