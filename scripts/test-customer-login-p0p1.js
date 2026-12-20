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
ok('privacy CS dinamis, pengembang terpisah', privacy.includes('settings.company_phone') && privacy.includes('Kontak Pengembang'));
ok('contact tanpa identitas karangan', !contact.includes('Jl. Utama ISP No. 123') && !contact.includes('support@${company'));
for (const rel of ['views/login.ejs', 'views/login_otp.ejs', 'views/privacy.ejs', 'views/contact.ejs', 'gobesnet-branding.sh']) {
  ok('permanen manifest ' + rel, permanent.includes("'" + rel + "'"));
}
for (const rel of ['routes/customerPortal.js', 'views/login.ejs', 'views/login_otp.ejs', 'views/register.ejs', 'views/privacy.ejs', 'views/contact.ejs']) {
  ok('permanen branding ' + rel, branding.includes('"' + rel + '"'));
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
console.log('SEMUA LULUS:', passed, 'pemeriksaan login pelanggan P0/P1');
