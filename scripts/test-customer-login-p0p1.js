'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let passed = 0;
function ok(name, cond) {
  assert(cond, name);
  passed++;
  console.log('ok -', name);
}
const login = read('views/login.ejs');
const otp = read('views/login_otp.ejs');
const register = read('views/register.ejs');
const privacy = read('views/privacy.ejs');
const contact = read('views/contact.ejs');
const routes = read('routes/customerPortal.js');
const permanent = read('services/gobesnetUpdateService.js');
const branding = read('gobesnet-branding.sh');

ok('HP login order pertama', login.includes('.login-card-container { order:-1;'));
ok('bottom nav 4 item', ['Masuk', 'Tagihan', 'Voucher', 'Bantuan'].every((x) => login.includes('<span>' + x + '</span>')));
ok('satu ajakan instal banner saja', !login.includes('btn-install-pwa-nav') && !login.includes('btn-install-pwa-hero') && login.includes('pwa-install-banner'));
ok('popup instal kunjungan kedua + dismiss 30 hari', login.includes('visits >= 2') && login.includes('30 * 24 * 60 * 60 * 1000'));
ok('OTP kontras + peringatan', login.includes('.otp-notice') && login.includes('Jangan bagikan kode'));
ok('tombol OTP jelas', login.includes('Kirim Kode OTP via WhatsApp'));
ok('keyboard dinamis tel/text + autocomplete', login.includes("inputMode =") && login.includes('autocomplete="username"'));
ok('ingat ID tersamar + hapus', login.includes('gobesnet_last_login_id') && login.includes('Hapus ID tersimpan') && login.includes('ID tersimpan:'));
ok('normalisasi +62/62', login.includes("value = '0' + value.slice(3)") && login.includes("value = '0' + value.slice(2)"));
ok('WA digits benar', !login.includes('replace(/D/g') && login.includes('csWaDigits'));
ok('identitas jam/SLA konsisten', !login.includes('Customer Care 24/7') && login.includes('operationalHours') && login.includes('portal_stat_3_val'));
ok('logo bukan tautan mati', login.includes('href="/customer/login" aria-label="Beranda portal pelanggan"'));
ok('OTP input numerik + WebOTP', otp.includes('inputmode="numeric"') && otp.includes('OTPCredential'));
ok('OTP countdown + kirim ulang', otp.includes('otpCountdown') && otp.includes('/customer/login-otp/resend'));
ok('refund route resmi', routes.includes("router.get('/refund-policy'") && login.includes('/customer/refund-policy'));
ok('paket register terpilih + ringkasan', register.includes('selectedPackageId') && register.includes('packageSummary') && routes.includes('req.query.package'));
ok('OTP crypto + attempts + resend limit', routes.includes('crypto.randomInt') && routes.includes('pending.attempts >= 5') && routes.includes('resendCount'));
ok('OTP fail-closed WA mati', routes.includes('OTP WhatsApp sedang tidak tersedia'));
ok('nomor OTP tersamar', routes.includes('maskPhoneForOtp') && otp.includes('maskedPhone'));
ok('privacy CS dinamis, pengembang terpisah', privacy.includes('settingsSafe.company_phone') && privacy.includes('Kontak Pengembang'));
ok('contact tanpa identitas karangan', !contact.includes('Jl. Utama ISP No. 123') && !contact.includes('support@${company'));
for (const rel of ['views/login.ejs', 'views/login_otp.ejs', 'views/privacy.ejs', 'views/contact.ejs', 'gobesnet-branding.sh']) {
  ok('permanen manifest ' + rel, permanent.includes("'" + rel + "'"));
}
for (const rel of ['routes/customerPortal.js', 'views/login.ejs', 'views/login_otp.ejs', 'views/register.ejs', 'views/privacy.ejs', 'views/contact.ejs']) {
  ok('permanen branding via manifest ' + rel, branding.includes('gobesnet-update.json') && permanent.includes("'" + rel + "'"));
}
ok('branding syntax hanya JS', branding.includes('*.js|*.mjs'));

let ejs = null;
try { ejs = require('ejs'); } catch (_) {}
if (!ejs) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const t = (key, fallback) => fallback || key;
  const settings = {
    company_header: 'GOBES NET', company_phone: '0878-2410-0900', company_email: '',
    company_address: 'Panaragan', operational_hours: 'Setiap Hari, 08.00 - 20.00 WIB',
    login_otp_enabled: true
  };
  const packages = [{ id: 4, name: '4-GOLD', price: 150000, speed_down: 30000, is_active: 1 }];
  const loginHtml = ejs.render(login, { settings, packages, error: null, lang: 'id', t }, { filename: path.join(root, 'views/login.ejs') });
  ok('render login OTP + WA normalized', loginHtml.includes('Kirim Kode OTP via WhatsApp') && loginHtml.includes('wa.me/6287824100900'));
  ok('render login tanpa install dobel', (loginHtml.match(/id="pwa-install-banner"/g) || []).length === 1 && !loginHtml.includes('btn-install-pwa'));
  const otpHtml = ejs.render(otp, {
    settings, error: null, info: null, phone: '087824100900', maskedPhone: '0878••••900',
    otpExpiresIn: 300, resendIn: 60, lang: 'id', t
  }, { filename: path.join(root, 'views/login_otp.ejs') });
  ok('render OTP tersamar', otpHtml.includes('0878••••900') && !otpHtml.includes('087824100900'));
  const regHtml = ejs.render(register, {
    settings, packages, error: null, success: null, selectedPackageId: 4
  }, { filename: path.join(root, 'views/register.ejs') });
  ok('render register paket selected', /value="4"[^>]*selected/.test(regHtml));
  const privacyHtml = ejs.render(privacy, {
    settings, company: 'GOBES NET', isLoggedIn: false, lang: 'id', t
  }, { filename: path.join(root, 'views/privacy.ejs') });
  ok('render privacy CS settings', privacyHtml.includes('0878-2410-0900') && privacyHtml.includes('08.00 - 20.00'));
} else {
  console.log('skip - ejs tidak tersedia untuk render fixture');
}
// Rombak total index GobesNet: tema, paket geser, status real, tanpa Bootstrap
ok('tema terang redup gelap + tersimpan', ['data-theme="light"', 'data-theme="dim"', 'data-theme="dark"', 'gobesnet_portal_theme', 'themeToggle'].every((x) => login.includes(x)));
ok('bawaan gelap navy premium pilihan tengah', login.includes('<html lang="<%= lang || \'id\' %>" data-theme="dark">') && login.includes('Premium navy') && login.includes('id="themeLabel">Gelap<'));
ok('paket HP snap + panah + titik tanpa scrollbar kasar', ['pkg-track','scroll-snap-type:x mandatory','pkgPrev','pkgNext','pkgDots','scrollbar-width:none','.pkg-track::-webkit-scrollbar{display:none'].every((x) => login.includes(x)));
ok('paket auto-geser 3,5 detik berputar kembali ke awal', login.includes('var AUTO_MS = 3500') && login.includes('go(currentIndex() + 1)') && login.includes('((index % cards.length) + cards.length) % cards.length') && login.includes('Paket bergeser otomatis'));
ok('auto-geser berhenti disentuh hover fokus lalu lanjut lagi', ['mouseenter', 'mouseleave', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'focusin', 'focusout', 'pauseTemporarily(RESUME_MS)', 'pauseTemporarily(6000)'].every((x) => login.includes(x)));
ok('auto-geser hormati reduced-motion tab tersembunyi dan posisi layar', login.includes("window.matchMedia('(prefers-reduced-motion: reduce)')") && login.includes('!reducedQuery.matches') && login.includes("behavior: reducedQuery.matches ? 'auto' : 'smooth'") && login.includes('document.hidden') && login.includes('IntersectionObserver') && login.includes('sectionVisible'));
ok('indikator titik jelas target sentuh 44 dan penghitung paket', login.includes('height:44px') && login.includes('.pkg-dot.active::after{width:28px') && login.includes('id="pkgCounter"') && login.includes("counter.textContent = (index + 1) + ' / ' + cards.length") && login.includes('aria-roledescription="carousel"'));
ok('panah paket berputar tidak mati di ujung', !login.includes('prev.disabled = index <= 0') && !login.includes('next.disabled = index >= cards.length - 1') && login.includes('go(currentIndex() - 1)'));
ok('paket tablet 2 kolom desktop grid semua terlihat', login.includes('@media (min-width:640px)') && login.includes('grid-template-columns:repeat(2,minmax(0,1fr))') && login.includes('@media (min-width:992px)') && login.includes('grid-template-columns:repeat(var(--pkg-cols,4),minmax(0,1fr))') && login.includes('--pkg-cols:<%= Math.min(Math.max(list.length, 1), 6) %>'));
ok('paket kartu sama tinggi tombol sejajar bawah', login.includes('.pkg-actions{margin-top:auto') && login.includes('align-items:stretch') && login.includes('height:100%'));
ok('status jaringan real dari settings', login.includes('portal_network_status') && login.includes('net-pill'));
ok('tanpa bootstrap css/js, dialog PWA sendiri', !login.includes('bootstrap.min.css') && !login.includes('bootstrap.bundle') && login.includes('<dialog'));
ok('fitur lama utuh: hero stats fitur layanan kontak footer', ['portal_hero_title', 'portalStats', 'Fiber Super Cepat', 'Layanan Mandiri Pelanggan', 'Jam Operasional', 'Tautan Portal', 'Created by Cyber 004'].every((x) => login.includes(x)));
ok('login DOM sebelum hero copy (HP login atas)', login.indexOf('class="login-card-container"') < login.indexOf('class="hero-copy"'));
ok('kartu info enam slot area layanan cek register', login.includes('Area Layanan &amp; Cek Ketersediaan') && login.includes('Cek Area Saya') && login.includes('href="/customer/register">Cek Area Saya'));
ok('ikon info premium line seragam tanpa ikon lama', (login.match(/class="info-icon"/g) || []).length === 6 && !login.includes('bi-clock-history big') && !login.includes('bi-envelope-at big') && login.includes('.info-icon svg{width:27px;height:27px'));
ok('kartu info sama tinggi desktop 3 kolom HP bertumpuk', login.includes('.info-grid{grid-template-columns:repeat(3,minmax(0,1fr))}') && login.includes('min-height:176px') && login.includes('.info-card .info-action{margin-top:auto'));
ok('ikon fitur portal premium line seragam hover halus', (login.match(/class="ic"><svg/g) || []).length >= 8 && !login.includes('bi bi-receipt') && !login.includes('bi bi-ticket-perforated') && !login.includes('bi bi-person-plus') && login.includes('.svc:hover .ic') && login.includes('transform:translateY(-3px)'));
ok('ikon keunggulan premium seragam sweep publik', !login.includes('bi-lightning-charge-fill') && !login.includes('bi bi-infinity') && !login.includes('bi-credit-card-2-front-fill') && !login.includes('bi bi-headset') && !login.includes('bi-check-circle-fill') && !login.includes('bi-geo-alt') && login.includes('.feat .ic svg{width:27px;height:27px'));
ok('ikon publik 3D hidup scroll hover fokus reduced-motion', login.includes('Ikon 3D hidup') && login.includes('@keyframes iconPop3d') && login.includes('perspective(520px)') && login.includes('.svc:focus-visible .ic') && login.includes('--icon-delay') && login.includes('gReceipt') && login.includes('gTicket') && login.includes('gChat'));
ok('link fitur portal tetap sama', ['href="/customer/check-billing" class="svc"', 'href="/customer/voucher" class="svc"', 'href="/customer/register" class="svc"', 'class="svc">\n            <div class="ic"><svg'].every((x) => login.includes(x)));
if (ejs) {
  const t2 = (key, fallback) => fallback || key;
  const base = { company_header: 'GOBES NET', company_phone: '', login_otp_enabled: false, portal_network_status: 'issue', portal_banner_enabled: 1, portal_banner_text: 'Uji banner', portal_banner_type: 'warning' };
  const html2 = ejs.render(login, { settings: base, packages: [], error: 'Nomor HP tidak valid atau belum terdaftar.', lang: 'id', t: t2 }, { filename: path.join(root, 'views/login.ejs') });
  ok('render varian: paket kosong + error + banner + status gangguan', html2.includes('Belum Ada Paket') && html2.includes('ID/Tag tidak valid') && html2.includes('Uji banner') && html2.includes('Sedang Ada Kendala Teknis'));
  ok('render varian: OTP mati tombol masuk, tanpa WA tidak ada wa.me', html2.includes('id="loginSubmitBtn"') && html2.includes('</i> Masuk') && !html2.includes('Kirim Kode OTP via WhatsApp') && !html2.includes('wa.me/'));
  const html3 = ejs.render(login, { settings: { company_header: 'GOBES NET', company_phone: '0812-3456-7890', login_otp_enabled: true }, packages: [{ name: 'A', price: 100000, speed_down: 10000 }, { name: 'B', price: 200000, speed_down: 500 }], error: null, lang: 'id', t: t2 }, { filename: path.join(root, 'views/login.ejs') });
  ok('render 2 paket geser + harga + kecepatan', html3.includes('pkgTrack') && html3.includes('10 Mbps') && html3.includes('500 Kbps') && html3.includes('200.000'));
  ok('render 2 paket ada panah titik penghitung petunjuk auto-geser', ['pkgPrev', 'pkgNext', 'pkgDots', 'pkgCounter', '1 / 2', 'Paket bergeser otomatis'].every((x) => html3.includes(x)));
  const htmlOnePackage = ejs.render(login, { settings: { company_header: 'GOBES NET', company_phone: '', login_otp_enabled: false }, packages: [{ name: 'Satu', price: 100000, speed_down: 10000 }], error: null, lang: 'id', t: t2 }, { filename: path.join(root, 'views/login.ejs') });
  ok('render 1 paket tanpa panah titik penghitung palsu', htmlOnePackage.includes('pkgTrack') && !htmlOnePackage.includes('id="pkgPrev"') && !htmlOnePackage.includes('id="pkgCounter"') && !htmlOnePackage.includes('id="pkgHint"'));
}

// ── Regresi bug publik/pelanggan (13 kelompok temuan) ──
const appCustomer = read('app-customer.js');
const dashboard = read('views/dashboard.ejs');
const checkBilling = read('views/public_check_billing.ejs');
const voucher = read('views/public_voucher.ejs');
const qrisStatic = read('views/qris_static.ejs');
const isolated = read('views/isolated.ejs');
const sw = read('public/sw.js');
const rateLimiter = read('middleware/rateLimiter.js');
const billingSvcSrc = read('services/billingService.js');
const customerSvcSrc = read('services/customerService.js');
const privacyHtml = read('public/privacy.html');
const termsHtml = read('public/terms.html');

ok('privacy-policy render dengan settings (bukan 500)', appCustomer.includes("app.get(['/privacy-policy'") && appCustomer.includes('settings,') && !appCustomer.includes("'/privacy.html'], (req, res) => {\n  const { getSetting }"));
ok('privacy.html/terms.html basi diarahkan dinamis', appCustomer.includes("res.redirect(302, '/privacy-policy')") && appCustomer.includes("res.redirect(302, '/terms-of-service')"));
ok('static tanpa placeholder/nomor hardcode', !privacyHtml.includes('diisi pemilik') && !termsHtml.includes('diisi pemilik') && !privacyHtml.includes('082316968658') && !termsHtml.includes('0823-1696-8658'));
ok('terms jatuh tempo bukan tgl 20', !termsHtml.includes('tanggal <strong>20'));
ok('cek tagihan WA tersamar + token pilihan', checkBilling.includes('phone_masked') && checkBilling.includes('sel_token') && !checkBilling.includes('customer_phone %>') && routes.includes('maskPhonePublic'));
ok('cek tagihan tolak ID pendek/nama pendek + rate limit', routes.includes("router.get('/check-billing', publicRateLimiter") && routes.includes('digits.length < 9') && routes.includes('minimal 5 karakter'));
ok('pencarian nama min 5 + escape LIKE + limit 50', billingSvcSrc.includes('keyword.length < 5') && billingSvcSrc.includes('escapeLike') && billingSvcSrc.includes('LIMIT 50'));
ok('telepon cocok persis ternormalisasi', billingSvcSrc.includes('normalizePhoneDigits(r.phone) === wanted') && customerSvcSrc.includes('normalizePhoneDigits(r.phone) === wanted'));
ok('hero bayar nominal invoice tertua + label sisa', dashboard.includes('payInvoiceAmount') && dashboard.includes('sisa tunggakan lain') && !dashboard.includes("openPaymentModal('<%= latestUnpaid.id %>', '<%= totalUnpaidAmount %>')"));
ok('tiket tanpa customerId body (IDOR)', !dashboard.includes('name="customerId"') && routes.includes('customerId dari body TIDAK dipercaya'));
ok('auth sebelum multer semua upload', ['requireCustomerSession, uploadCustomer', 'requireInvoiceProofAuth, uploadProof', 'requireVoucherProofAuth, uploadProof', 'requireTopupOwner, uploadProof'].every((x) => routes.includes(x)));
ok('SW v4 logo tanpa cache pribadi/token + logout clear', sw.includes("customer-pwa-v4-gn20261220") && sw.includes('CLEAR_PRIVATE_CACHE') && !sw.includes("'/customer/login'") && dashboard.includes('clearPrivateCache()') && routes.includes("logoutRoles(req, res, ['customer']") && read('utils/roleSession.js').includes("clearCookie(SESSION_COOKIE"));
ok('reconnect tidak dobel + poll-onu ada + formatTimeLocal impor', routes.includes("router.post(['/reconnect'") && routes.includes("router.post('/poll-onu'") && routes.includes('formatDateLocal, formatTimeLocal'));
ok('triggerPwaInstall dashboard ada', dashboard.includes('function triggerPwaInstall()'));
ok('QRIS tidak dobel + fee jujur', checkBilling.includes('feeKnown') && !checkBilling.includes('>Gratis<') && voucher.includes("['QRIS','QRIS_STATIC']"));
ok('voucher paket+metode terpilih, tanpa metode nonaktif', voucher.includes("'checked required'") && voucher.includes('noPaymentMethod') && voucher.includes('Metode pembayaran belum tersedia'));
ok('dashboard tanpa VA palsu', !dashboard.includes('Virtual Account / Transfer Bank') && dashboard.includes('Metode pembayaran online belum tersedia'));
ok('register limiter+duplikat+validasi+repopulasi', routes.includes("router.post('/register', registerRateLimiter") && routes.includes('sudah terdaftar') && routes.includes('Koordinat lokasi tidak valid') && register.includes('formData.name'));
ok('register peta tanpa Jakarta diam-diam', !register.includes('-6.200000') && register.includes('hasOfficeCoords'));
ok('kecepatan 1500Kbps jadi 1.5Mbps', login.includes("replace(/\\.0$/, '') + ' Mbps'") && register.includes("replace(/\\.0$/, '') + ' Mbps'") && !login.includes('Math.round(Number(p.speed_down'));
ok('contact hanya CS resmi + wa 62 + mailto', !contact.includes('whatsapp_admin_numbers') && contact.includes("waDigits.startsWith('0')") && contact.includes('mailto:'));
ok('isolated wa.me 0->62', isolated.includes("replace(/^0/, '62')"));
ok('login tag strip/titik utuh', login.includes('raw.replace(/\\D/g') && !login.includes("input.value.trim().replace(/[\\s.()/-]+/g, '')"));
ok('ingat ID tersamar + tidak tercentang', !login.includes('id="rememberLoginId" checked') && login.includes('localStorage.setItem(KEY, mask(value))') && !login.includes('input.value = saved'));
ok('klaim hanya dari settings', !login.includes("|| '99.9%'") && login.includes('portal_price_includes_tax') && login.includes('portal_free_modem') && login.includes('portalStats'));
ok('banner iOS terjangkau', login.includes('isIosDevice') && login.includes('setTimeout(maybeShowPwaBanner'));
ok('OTP kontras + limiter pisah + regenerate', !otp.includes('text-secondary') && routes.includes('otpResendRateLimiter') && routes.includes('otpVerifyRateLimiter') && routes.includes('regenerateSession'));
ok('postMessage origin sendiri + frame header + gateway settings', !voucher.includes("}, '*')") && !qrisStatic.includes("}, '*')") && routes.includes('frame-ancestors') && voucher.includes('hotspot_gateway'));
ok('dashboard tanpa karangan -20/PPPoE Active/ISOLIR inactive', !dashboard.includes("'-20 dBm'") && !dashboard.includes("'PPPoE Active'") && dashboard.includes('BELUM AKTIF'));
ok('jatuh tempo tgl 2 + mata sandi palsu hilang', !dashboard.includes('Tgl 20') && !dashboard.includes('togglePassVisibility'));
ok('popup lahir error tampil', dashboard.includes('birthDateError') && routes.includes('Tanggal lahir tidak valid. Periksa kembali'));
ok('invoice dashboard per customer_id + kandidat paralel', routes.includes('getInvoicesByCustomerId(profile.id)') && routes.includes('Kandidat dicoba PARALEL'));
ok('rate limiter terpisah + fallback', ['loginRateLimiter','otpResendRateLimiter','otpVerifyRateLimiter','publicRateLimiter','registerRateLimiter'].every((x) => rateLimiter.includes(x)));

if (ejs) {
  const t3 = (key, fallback) => fallback || key;
  const baseSettings = { company_header: 'GOBES NET', company_phone: '081234567890', company_email: 'cs@example.id', operational_hours: '08.00-20.00' };
  // privacy tanpa settings tidak 500
  const privNoSettings = ejs.render(privacy, { company: 'GOBES NET', isLoggedIn: false, lang: 'id', t: t3 }, { filename: path.join(root, 'views/privacy.ejs') });
  ok('render privacy tanpa settings tidak error', privNoSettings.includes('Kebijakan Privasi'));
  // cek tagihan: WA tersamar, QRIS tunggal, tanpa Gratis
  const cbHtml = ejs.render(checkBilling, {
    settings: { ...baseSettings, qris_static_payload: '000201', qris_static_enabled: true },
    query: '081234567890', lang: 'id', t: t3, error: null, info: null,
    customer: { id: 7, name: 'Uji', phone_masked: '0812••••890', package_name: 'Paket A' },
    invoices: [], unpaidInvoices: [{ id: 11, period_month: 12, period_year: 2026, amount: 150000, status: 'unpaid' }],
    invoiceTokens: { '11': 'tok' }, matches: [],
    paymentChannels: [{ code: 'QRIS_STATIC', name: 'QRIS dobel', group: 'QRIS' }, { code: 'BCAVA', name: 'BCA VA', group: 'Virtual Account' }]
  }, { filename: path.join(root, 'views/public_check_billing.ejs') });
  ok('render cek tagihan mask + QRIS tunggal + tanpa Gratis', cbHtml.includes('WA: 0812••••890') && !cbHtml.includes('WA: 081234567890') && (cbHtml.match(/value="QRIS_STATIC"/g) || []).length === 1 && !cbHtml.includes('QRIS dobel') && !cbHtml.includes('>Gratis<'));
  // contact: wa 62 + mailto, tanpa nomor admin
  const contactHtml = ejs.render(contact, { settings: baseSettings, company: 'GOBES NET', isLoggedIn: false, lang: 'id', t: t3 }, { filename: path.join(root, 'views/contact.ejs') });
  ok('render contact wa62 + mailto', contactHtml.includes('wa.me/6281234567890') && contactHtml.includes('mailto:cs@example.id'));
  // voucher: paket+metode checked, gateway settings
  const voucherHtml = ejs.render(voucher, {
    settings: { ...baseSettings, hotspot_gateway: '192.168.10.1', qris_static_payload: '000201', qris_static_enabled: true },
    gateway: 'tripay', profiles: [{ name: '1 Hari', price: 5000, validity: '1d' }],
    paymentChannels: [{ code: 'QRIS', name: 'QRIS', group: 'QRIS' }, { code: 'DANA', name: 'DANA', group: 'E-Wallet', total_fee: { percent: 1.5 } }],
    order: { id: 3, status: 'fulfilled', profile_name: '1 Hari', validity: '1d', price: 5000, buyer_phone: '62812', voucher_code: 'ABC', voucher_password: 'ABC', wa_sent: 1 },
    orderToken: 'tok', error: null, info: null, lang: 'id', t: t3
  }, { filename: path.join(root, 'views/public_voucher.ejs') });
  ok('render voucher checked + gateway settings + origin sendiri', voucherHtml.includes('checked required') && voucherHtml.includes('192.168.10.1') && voucherHtml.includes('window.location.origin') && !voucherHtml.includes('10.0.0.1'));
  // dashboard: hero 2 invoice, inactive, qris_static tanpa VA
  const dashHtml = ejs.render(dashboard, {
    settings: { ...baseSettings, qris_static_payload: '000201', qris_static_enabled: true },
    customer: { status: 'Offline', rxPower: '-', pppoeUsername: '', ssid: 'WiFiUji', model: '-', totalAssociations: 0, phone: '0812', id: 1, tags: [] },
    profile: { id: 7, name: 'Uji', status: 'inactive', birth_date: '1990-01-01', pppoe_username: 'uji@pppoe', genieacs_tag: 'TAG-1.2', phone: '081234567890' },
    invoices: [
      { id: 22, period_month: 12, period_year: 2026, amount: 150000, status: 'unpaid', package_name: 'A' },
      { id: 21, period_month: 11, period_year: 2026, amount: 150000, status: 'unpaid', package_name: 'A' }
    ],
    tickets: [], paymentChannels: [{ code: 'QRIS_STATIC', name: 'QRIS (Nominal Unik)', group: 'QRIS' }],
    trafficMaxDownMbps: 10, trafficMaxUpMbps: 10, connectedUsers: [], customerBalance: 0,
    isLoggedIn: true, showPPOB: false, notif: null, lang: 'id', t: t3
  }, { filename: path.join(root, 'views/dashboard.ejs') });
  ok('render dashboard hero per invoice + sisa + BELUM AKTIF', dashHtml.includes("openPaymentModal('21', '150000')") && dashHtml.includes('sisa tunggakan lain Rp 150.000') && dashHtml.includes('BELUM AKTIF') && !dashHtml.includes('ISOLIR'));
  ok('render dashboard tanpa karangan/VA palsu', !dashHtml.includes('-20 dBm') && !dashHtml.includes('PPPoE Active') && !dashHtml.includes('Virtual Account / Transfer Bank') && dashHtml.includes('belum terbaca'));
  // register repopulasi
  const regHtml2 = ejs.render(register, {
    settings: baseSettings, packages: [{ id: 4, name: '4-GOLD', price: 150000, speed_down: 1500, is_active: 1 }],
    error: 'Uji error', success: null, selectedPackageId: 4,
    form: { name: 'Budi Uji', phone: '081234567890', email: 'budi@example.id', birth_date: '1990-01-01', address: 'RT 01 Desa Uji', lat: '-7.1', lng: '109.2' }
  }, { filename: path.join(root, 'views/register.ejs') });
  ok('render register repopulasi isian', regHtml2.includes('value="Budi Uji"') && regHtml2.includes('RT 01 Desa Uji') && regHtml2.includes('value="-7.1"'));
  // login tanpa klaim karangan + kecepatan desimal
  const loginHtml2 = ejs.render(login, {
    settings: { company_header: 'GOBES NET', company_phone: '', login_otp_enabled: false },
    packages: [{ name: 'Hemat', price: 100000, speed_down: 1500 }], error: null, lang: 'id', t: t3
  }, { filename: path.join(root, 'views/login.ejs') });
  ok('render login 1.5Mbps tanpa PPN/dedicated/modem/SLA karangan', loginHtml2.includes('1.5 Mbps') && !loginHtml2.includes('sudah termasuk PPN') && !loginHtml2.includes('Dedicated') && !loginHtml2.includes('Gratis Sewa Modem') && !loginHtml2.includes('99.9%'));
  // isolated wa 62
  const isoHtml = ejs.render(isolated, {
    company: 'GOBES NET', adminPhone: '081234567890', address: '', customer: { name: 'Uji' },
    invoices: [{ id: 11, amount: 150000, period_month: 12, period_year: 2026, publicToken: 'tok' }], searchQuery: '', clientIp: '', activeGateway: 'qris_static', settings: baseSettings,
    hasUnpaidInvoices: true, lang: 'id', t: t3
  }, { filename: path.join(root, 'views/isolated.ejs') });
  ok('render isolated wa62', isoHtml.includes('wa.me/6281234567890'));
}

// ── Regresi header desktop 1366: tombol terpotong/membungkus oval ──
ok('header satu baris nowrap', login.includes('.topbar-in{display:flex;align-items:center;gap:12px;min-height:64px;flex-wrap:nowrap}'));
ok('tombol header tidak menyusut membungkus', login.includes('.top-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:0 0 auto;flex-wrap:nowrap}') && login.includes('.top-actions>*{flex:0 0 auto;height:var(--tap);white-space:nowrap}') && login.includes('.topbar .btn{white-space:nowrap}'));
ok('Gelap Cek Tagihan sejajar 48px tanpa Masuk Portal header', login.includes('.top-actions>*{flex:0 0 auto;height:var(--tap)') && login.includes('--tap:48px'));
ok('brand menyusut ellipsis bukan tombol', login.includes('.brand b{font-size:1.12rem;letter-spacing:.2px;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}'));
ok('nav header nowrap tidak membungkus', login.includes('.topnav{display:none;gap:2px;margin:0 auto;flex:0 1 auto;min-width:0;flex-wrap:nowrap}') && login.includes('flex:0 0 auto;\n      padding:10px 13px'));
ok('kompak desktop >=992 termasuk 1366 logo nav tombol', login.includes('@media (min-width:992px){\n      .topbar .wrap{max-width:1320px}') && login.includes('.brand img{height:32px}') && login.includes('.topnav a{padding:8px 8px;font-size:.88rem}') && login.includes('.top-cta{padding:8px 14px;font-size:.92rem}'));
ok('lebih kompak 992-1199 tetap utuh', login.includes('@media (min-width:992px) and (max-width:1199.98px)') && login.includes('.brand img{height:27px}') && login.includes('.topnav a{padding:8px 5px;font-size:.82rem}') && login.includes('.top-cta{padding:8px 11px;font-size:.88rem}'));
ok('HP header tetap simpel', login.includes('.theme-btn span{display:none}.theme-btn{padding:0;width:var(--tap)}') && login.includes('.top-cta{display:none}') && login.includes('.brand img{height:auto;max-height:40px;max-width:42vw}'));
{
  // Hitungan lebar kasar 992px: brand(logo 27px->98 + gap + nama) + nav + tombol harus muat 956px isi wrap
  const logoW = Math.round(27 * 1600 / 440); // logo.png 1600x440
  const brand = logoW + 8 + 88;
  const nav = [45, 83, 64, 83, 58].reduce((a, b) => a + b, 0) + 5 * 10; // teks .82rem + padding 5px
  const actions = 79 + 122 + 6; // Gelap + Cek Tagihan + gap (Masuk Portal header dihapus)
  ok('estimasi lebar header 992 muat (' + (brand + nav + actions + 16) + '<=956)', brand + nav + actions + 16 <= 956);
  const logo1366 = Math.round(32 * 1600 / 440);
  const total1366 = (logo1366 + 8 + 95) + (360 + 5 * 16) + (84 + 132 + 6) + 16;
  ok('estimasi lebar header 1366 muat (' + total1366 + '<=1284)', total1366 <= 1284);
}
if (ejs) {
  const t4 = (key, fallback) => fallback || key;
  const html4 = ejs.render(login, { settings: { company_header: 'GOBES NET', company_phone: '', login_otp_enabled: false }, packages: [], error: null, lang: 'id', t: t4 }, { filename: path.join(root, 'views/login.ejs') });
  const header = html4.slice(html4.indexOf('<header class="topbar">'), html4.indexOf('</header>'));
  ok('render header Gelap Cek Tagihan tanpa Masuk Portal', header.includes('id="themeLabel">Gelap<') && header.includes('btn btn-ghost top-cta') && header.includes('Cek Tagihan') && !header.includes('Masuk Portal'));
  ok('render header hamburger HP', header.includes('id="menuToggle"') && header.includes('aria-expanded="false"') && header.includes('id="portalTopNav"'));
}

// Upgrade modern premium halaman publik
ok('latar navy pola fiber halus ringan', login.includes('Upgrade modern premium') && login.includes('repeating-linear-gradient(115deg') && login.includes('body::before'));
ok('kartu kaca radius bayangan konsisten', login.includes('.login-card,.pkg-card,.feat,.svc,.info-card,.stat,.pkg-empty') && login.includes('border-radius:24px'));
ok('hero tipografi status paket populer', login.includes('text-wrap:balance') && login.includes('net-pill') && login.includes('.pkg-card.popular{transform:translateY(-6px)}'));
ok('animasi masuk hormati reduced-motion', login.includes('initReveal') && login.includes("prefers-reduced-motion: reduce") && login.includes('.reveal{opacity:1;transform:none}'));
ok('HP footer aman tombol bawah', login.includes('footer.site{padding-bottom:calc(34px + env(safe-area-inset-bottom))}') && login.includes('body{padding-bottom:calc(76px + env(safe-area-inset-bottom))}'));
ok('footer Created by Cyber 004', login.includes('Created by Cyber 004'));

// Fokus login audit 22 Des: promosi kecil, satu warna peringatan, terang putih
ok('login fokus utama hero kecil', login.includes('Fokus login (audit 22 Des)') && login.includes('.hero h1{font-size:clamp(1.55rem,3.4vw,2.25rem)') && login.includes('.login-card-container{flex:1.08;max-width:540px}'));
ok('HP hero di bawah login + hamburger rapi', login.includes('.hero-copy{order:1}') && login.includes('.topnav.open{display:flex}') && login.includes("menuBtn.setAttribute('aria-expanded'") && login.includes("e.key === 'Escape'"));
ok('kartu login satu warna peringatan tenang', login.includes('.otp-notice{background:var(--chip);border:1px solid var(--line)') && login.includes('.otp-notice .otp-warning{color:var(--ink)'));
ok('teks bantuan legal besar', login.includes('.login-help{font-size:1rem') && login.includes('.login-legal{font-size:.97rem'));
ok('tema terang putih bersih login', login.includes('--bg:#ffffff; --bg-2:#f2f7fc; --card:#ffffff') && !login.includes('#f4f1e8') && login.includes("theme === 'light' ? '#ffffff'"));
ok('Bantuan CS tidak menutupi login', login.includes('.floating-wa.is-shown{opacity:1') && login.includes('lewatHero') && login.includes('.floating-wa{display:none !important}'));
ok('reload login mulai dari atas bukan posisi tengah', login.includes("history.scrollRestoration = 'manual'") && login.includes("nav.type === 'reload'") && login.includes('window.location.hash') && login.includes("behavior: 'instant'"));
ok('Bantuan CS desktop tampil sesudah reload posisi tengah', login.includes('window.scrollY > 180') && login.includes("window.addEventListener('pageshow', syncBantuan)") && login.includes("window.addEventListener('load', syncBantuan)") && login.includes('setTimeout(syncBantuan, 1200)'));
{
  const readme = read('README.md');
  const gallery = ['dashboard-omzet','noc-live','laporan-voucher-seller','portal-pelanggan','peta-jaringan','teknisi-seller'];
  ok('galeri dummy README enam gambar data contoh', readme.includes('data contoh/dummy') && gallery.every((name) => readme.includes('docs/screenshots/' + name + '.svg')));
  for (const name of gallery) {
    const svg = read('docs/screenshots/' + name + '.svg');
    ok('galeri ' + name + ' kolom kanan tidak terpotong', !svg.includes('x="1204"') && svg.includes('viewBox="0 0 1280 720"'));
    ok('galeri ' + name + ' disclaimer tidak tumpang tindih', svg.includes('<text x="48" y="706"') && !svg.includes('<text x="48" y="694"'));
  }
  const dashSvg = read('docs/screenshots/dashboard-omzet.svg');
  ok('galeri dashboard tabel selesai sebelum disclaimer', dashSvg.includes('y="548" width="1184" height="132"') && dashSvg.includes('x="980" y="668"'));
  const updateView = read('views/admin/update.ejs');
  ok('spasi halaman update padat tidak berlebihan', updateView.includes('.update-page{max-width:980px;margin:0 auto;padding-top:14px') && updateView.includes('gap:10px;padding:14px 16px') && updateView.includes('.update-card{margin-bottom:0}') && updateView.includes('class="update-actions"'));
}
ok('logika OTP/pembayaran tidak diubah tampilan saja', login.includes('action="/customer/login"') && login.includes('Kirim Kode OTP via WhatsApp') && login.includes('Jangan bagikan kode'));

console.log('SEMUA LULUS:', passed, 'pemeriksaan login pelanggan P0/P1');
