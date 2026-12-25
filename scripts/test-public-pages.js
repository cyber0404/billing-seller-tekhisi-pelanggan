'use strict';
/* Regresi halaman publik/pelanggan (audit 2026-12-21):
   login, register, cek tagihan, voucher, donasi, privacy/tos/contact/about,
   error, OTP, isolir, app-connect, QRIS statis + HTML legal statis.
   - rapi HP/desktop: viewport, dvh, overflow-wrap, target sentuh, label input
   - tema gelap navy konsisten, anti blank putih, alert tidak pastel terang
   - logo Gobes.Net + favicon + manifest + theme-color di semua halaman
   - tanpa bau AliJaya/Mikhmon/RTRWNet/Portal ISP di permukaan publik;
     atribusi lisensi LICENSE/NOTICE wajib tetap utuh. */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const PUBLIC_VIEWS = [
  'views/login.ejs', 'views/register.ejs', 'views/public_check_billing.ejs',
  'views/public_voucher.ejs', 'views/donate.ejs', 'views/privacy.ejs',
  'views/tos.ejs', 'views/contact.ejs', 'views/about.ejs', 'views/error.ejs',
  'views/login_otp.ejs', 'views/otp.ejs', 'views/isolated.ejs',
  'views/app_connect.ejs', 'views/qris_static.ejs'
];
const STATIC_HTML = [
  'public/privacy-policy.html', 'public/kebijakan-privasi.html',
  'public/privacy.html', 'public/terms-of-service.html', 'public/terms.html'
];

/* --- Bau lama hilang dari permukaan publik, atribusi lisensi tetap --- */
const publicLocaleText = ['locales/id.json', 'locales/en.json']
  .map((rel) => Object.entries(JSON.parse(read(rel)))
    .filter(([k]) => !k.startsWith('admin.'))
    .map(([, v]) => v).join('\n')).join('\n');
const publicText = [...PUBLIC_VIEWS, ...STATIC_HTML,
  'public/css/style.css', 'public/manifest.webmanifest', 'public/sw.js']
  .map(read).join('\n') + '\n' + publicLocaleText;
for (const bau of ['AliJaya', 'Alijaya', 'Mikhmon', 'RTRWNet', 'Portal ISP',
  'ISP Portal', 'ISP Monitor', 'diisi pemilik di pengaturan'])
  ok('publik tanpa "' + bau + '"', !publicText.includes(bau));
ok('LICENSE atribusi upstream tetap', read('LICENSE').includes('Copyright (c) 2026, Alijaya Net') &&
  read('LICENSE').includes('ISC License'));
ok('NOTICE atribusi upstream tetap', read('NOTICE').includes('Alijaya Net') &&
  read('NOTICE').includes('Created by Cyber 004'));

/* --- Kepala halaman: anti blank, favicon, logo, manifest, tema --- */
for (const rel of PUBLIC_VIEWS) {
  const s = read(rel);
  ok(rel + ' viewport', /name="viewport" content="width=device-width, initial-scale=1/.test(s));
  ok(rel + ' tanpa larangan zoom', !/user-scalable=no|maximum-scale/.test(s));
  const crit = s.indexOf('id="gobes-critical-bg"');
  const firstCss = s.search(/<link[^>]+rel="stylesheet"/);
  ok(rel + ' background kritis sebelum CSS eksternal', crit > 0 && (firstCss === -1 || crit < firstCss));
  ok(rel + ' favicon ico+png+apple', s.includes('/favicon.ico?v=gn20261220') &&
    s.includes('/img/logo-gn.png?v=gn20261220') && s.includes('/img/pwa-192.png?v=gn20261220'));
  ok(rel + ' manifest + theme-color', s.includes('rel="manifest"') && s.includes('name="theme-color"'));
  ok(rel + ' logo Gobes.Net ber-alt', /<img[\s\S]{0,220}?alt="Logo Gobes\.Net"/.test(s) ||
    rel === 'views/login.ejs' || rel === 'views/isolated.ejs'); // login/isolir: alt "Logo <company>" dinamis
  ok(rel + ' ada h1', /<h1[\s>]/.test(s));
  ok(rel + ' kredit Cyber 004', s.includes('Created by Cyber 004'));
  ok(rel + ' min-height dvh (HP)', s.includes('100dvh') || rel === 'views/login.ejs');
}
for (const rel of STATIC_HTML) {
  const s = read(rel);
  ok(rel + ' background kritis + favicon seragam', s.includes('id="gobes-critical-bg"') &&
    s.includes('/favicon.ico?v=gn20261220') && s.includes('/img/pwa-192.png?v=gn20261220'));
}
const app = read('app-customer.js');
ok('.html legal diarahkan ke versi dinamis',
  app.includes("'/privacy-policy.html'") && app.includes("'/kebijakan-privasi.html'") &&
  app.includes("'/terms-of-service.html'"));
ok('default brand Gobes Net', app.includes("getSetting('company_header', 'Gobes Net')"));

/* --- style.css bersama: tidak ada latar/logo putih --- */
const style = read('public/css/style.css');
ok('style.css body navy + color-scheme dark',
  style.includes('background: #0f172a') && style.includes('color-scheme: dark'));
ok('style.css logo tanpa cakram putih', !/img\[alt="Logo"\][^}]*background:\s*#fff/.test(style));
ok('style.css tanpa gradien terang lama', !style.includes('#e0e7ff') && !style.includes('#f8fafc 100%'));

/* --- Alert gelap + label + fokus + overflow per halaman form --- */
for (const rel of ['views/public_check_billing.ejs', 'views/public_voucher.ejs', 'views/qris_static.ejs']) {
  const s = read(rel);
  ok(rel + ' alert gelap selaras tema', s.includes('.alert-danger{background:rgba(239,68,68,.14)') &&
    s.includes('.alert-success{background:rgba(16,185,129,.14)'));
  ok(rel + ' footer legal + kredit', s.includes('pub-foot') && s.includes('/customer/privacy'));
  ok(rel + ' target sentuh tombol/input', s.includes('.btnx,.btn{min-height:44px}') &&
    s.includes('.form-control,.form-select{min-height:48px;font-size:16px}'));
}
ok('cek tagihan label pencarian', read('views/public_check_billing.ejs')
  .includes('for="checkBillingQuery"'));
ok('cek tagihan fokus radio metode terlihat', read('views/public_check_billing.ejs')
  .includes('.pm-radio:focus-visible + .pay-method-item'));
ok('voucher label WA + fokus radio', read('views/public_voucher.ejs').includes('for="buyerPhone"') &&
  read('views/public_voucher.ejs').includes('.voucher-radio:focus-visible + .voucher-card'));
ok('voucher kosong pesan ramah publik', read('views/public_voucher.ejs')
  .includes('Paket voucher belum tersedia saat ini'));
ok('qris label bukti bayar', read('views/qris_static.ejs').includes('for="proofFile"'));

const reg = read('views/register.ejs');
for (const id of ['regName', 'regPhone', 'regEmail', 'regBirthDate', 'regAddress', 'packageSelect'])
  ok('register label for=' + id, reg.includes('for="' + id + '"') && reg.includes('id="' + id + '"'));
ok('register leaflet JS tidak memblokir head',
  reg.indexOf('leaflet.js') > reg.indexOf('</head>') && reg.indexOf('leaflet.js') > reg.indexOf('mapPickerModal'));
ok('register alert-info gelap', reg.includes('.alert-info {') && reg.includes('rgba(56, 189, 248, 0.13)'));
ok('register modal berlabel', reg.includes('aria-labelledby="mapPickerTitle"') &&
  reg.includes('aria-label="Tutup peta"'));

const don = read('views/donate.ejs');
for (const id of ['inputAmount', 'inputName', 'inputPhone', 'inputInstallId', 'inputNotes'])
  ok('donasi label for=' + id, don.includes('for="' + id + '"'));
ok('donasi input 16px anti zoom iOS', don.includes('.form-control-custom { font-size: 16px;'));
ok('donasi preset aria-pressed', (don.match(/aria-pressed=/g) || []).length >= 4);
ok('donasi kode aktivasi tidak meluber HP', don.includes('.code-text { font-size: 15px;'));

for (const rel of ['views/privacy.ejs', 'views/tos.ejs', 'views/about.ejs', 'views/contact.ejs']) {
  const s = read(rel);
  ok(rel + ' logo hero + code terbaca', s.includes('hero-logo') && s.includes('code { color: var(--role-accent)'));
  ok(rel + ' padding HP tidak dobel', s.includes('padding: 24px 18px'));
}
ok('contact info tidak meluber email panjang', read('views/contact.ejs')
  .includes('.contact-info { min-width: 0; overflow-wrap: anywhere; }'));
ok('error tombol membungkus di HP sempit', read('views/error.ejs').includes('.error-actions'));
ok('isolir label pencarian + nilai pelanggan membungkus',
  read('views/isolated.ejs').includes('for="isolatedQuery"') &&
  /overflow-wrap:\s*anywhere/.test(read('views/isolated.ejs')));
ok('app-connect logo bawaan Gobes.Net', read('views/app_connect.ejs')
  .includes("settings.company_logo || '/img/logo-gn.png?v=gn20261220'"));

/* --- Render nyata semua halaman publik + label input hasil render --- */
let ejs; try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const t = (k, d) => d || k;
  const settings = { company_header: 'Gobes Net', company_phone: '082316968658',
    company_email: 'cs@gobes.my.id', company_address: 'Dusun Mendem',
    operational_hours: 'Setiap Hari: 08.00 - 22.00 WIB', company_logo: '',
    qris_static_payload: 'x', qris_static_enabled: true };
  const base = { t, lang: 'id', settings, company: 'Gobes Net', isLoggedIn: false,
    error: null, info: null, success: null, assetVersion: 'gn20261220' };
  const pkgs = [{ id: 1, name: 'Paket Keluarga', price: 150000, speed_down: 20000, description: '' }];
  const cases = {
    login: { ...base, packages: pkgs },
    register: { ...base, packages: pkgs, selectedPackageId: 1, form: {} },
    public_check_billing: { ...base, query: '0812', customer: { id: 1, name: 'Budi', phone_masked: '0812****', package_name: 'Keluarga' },
      invoices: [], unpaidInvoices: [{ id: 11, period_month: 12, period_year: 2026, amount: 150000 }],
      invoiceTokens: { 11: 'tok' }, matches: [], paymentChannels: [] },
    public_voucher: { ...base, gateway: 'qris_static', profiles: [{ name: 'Voucher 1 Hari', price: 5000, validity: '1 Hari' }],
      paymentChannels: [], order: null, orderToken: null },
    donate: { ...base, donationQrisConfigured: true, donationQris: { configured: true, merchantName: 'MUTIARA COMPUTER SYSTEM' } },
    privacy: { ...base }, tos: { ...base }, contact: { ...base }, about: { ...base },
    error: { ...base, title: 'Halaman Tidak Ditemukan', statusCode: 404, error: 'Tidak ditemukan.' },
    login_otp: { ...base, phone: '0812', maskedPhone: '0812****', otpExpiresIn: 240, resendIn: 30 },
    otp: { ...base, phone: '0812', otp_length: 4 },
    isolated: { ...base, searchQuery: '', customer: null, hasUnpaidInvoices: false, unpaidInvoices: [], adminPhone: '082316968658' },
    app_connect: { ...base, companyName: 'Gobes Net', companyPhone: '082316968658', serverUrl: 'https://www.gobes.my.id', cid: 'GBN-1' },
    qris_static: { ...base, backUrl: '/customer/voucher', kind: 'voucher', invoiceId: 7, periodText: '1 Hari',
      customerName: 'Pembeli', amountUnique: 50123, uniqueCode: 123, qrisQrUrl: '/img/logo-gn.png',
      helpText: '', adminWaDigits: '6282316968658', publicToken: 'tok', proofUrl: '', proofActionUrl: '/customer/voucher/proof/7' }
  };
  for (const [view, locals] of Object.entries(cases)) {
    const file = path.join(root, 'views', view + '.ejs');
    const html = ejs.render(fs.readFileSync(file, 'utf8'), locals, { filename: file });
    ok('render ' + view + ' utuh', html.includes('</html>') && html.length > 1000);
    ok('render ' + view + ' tanpa null/undefined tampil', !/>\s*(null|undefined)\s*</.test(html));
    ok('render ' + view + ' tanpa bau lama', !/AliJaya|Mikhmon|RTRWNet|Portal ISP/.test(html));
    // tiap input terlihat punya label terhubung atau aria-label
    const labelFors = new Set([...html.matchAll(/<label[^>]+for="([^"]+)"/g)].map(m => m[1]));
    const inputs = [...html.matchAll(/<input[^>]*>/g)].map(m => m[0])
      .filter(tag => !/type="(hidden|radio|checkbox)"/.test(tag));
    for (const tag of inputs) {
      const id = (tag.match(/id="([^"]+)"/) || [])[1];
      ok('render ' + view + ' input berlabel ' + (id || tag.slice(0, 40)),
        (id && labelFors.has(id)) || /aria-label=/.test(tag));
    }
  }
} else console.log('skip - ejs tidak tersedia');

console.log('\nHALAMAN PUBLIK OK (' + n + ' pemeriksaan)');
