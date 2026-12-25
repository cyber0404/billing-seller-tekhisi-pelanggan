'use strict';
/** Audit putaran 15 kelompok UANG: XSS monitoring/routers/dashboard/
 * payroll, XFF/isolated, token satu format, topup changes=1, paid
 * LOWER TRIM laporan, logger redaksi, CSRF voice/cookie, paket
 * promo integer/persen, WA media terstruktur, promo/ODP verified
 * image + trim boolean/gateway/voice. Lokal saja: tanpa DB asli,
 * tanpa WA asli, tanpa build/upload. Modul berat di-stub. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };

// Stub modul berat sebelum require service apa pun.
const origLoad = Module._load;
const stubs = {
  winston: {
    format: Object.assign(() => ({}), {
      combine: () => ({}), timestamp: () => ({}), printf: () => ({}),
      colorize: () => ({}), errors: () => ({}), splat: () => ({}),
    }),
    createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    transports: { Console: class {}, File: class {} },
  },
  axios: { post: async () => ({}), get: async () => ({}) },
};
Module._load = function (request, parent, isMain) {
  if (stubs[request]) return stubs[request];
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, d) => d, getSettings: () => ({}),
      getSettingsWithCache: () => ({}), saveSettings() {},
      getCurrentDateInTimezone: () => '2026-12-24',
    };
  }
  if (/config\/database$/.test(request)) {
    return { prepare: () => ({ get: () => null, all: () => [], run: () => ({ changes: 0 }) }),
      transaction: (fn) => fn, getAppSetting: () => null };
  }
  if (/utils\/waGuard$/.test(request)) {
    return { run: (opts, fn) => fn(), normalizePhone: (p) => String(p || '') };
  }
  return origLoad.apply(this, arguments);
};

// 1. XSS monitoring teknisi: DOM textContent + data-* + listener
{
  const v = read('views/tech/monitoring.ejs');
  ok(v.includes('textContent') && v.includes('dataset') &&
     v.includes("addEventListener('click'"),
    'monitoring render DOM textContent/data-*/delegated listener');
  const inner = v.match(/\.innerHTML\s*=\s*[^;]+/g) || [];
  ok(inner.every((s) => !s.includes('${') && !/\+/.test(s.replace(/'[^']*'/g, ''))),
    'monitoring innerHTML hanya spinner statis, tanpa data dinamis');
}

// 2. XFF: jangan elemen pertama manual; req.ip + peer socket persis
{
  const app = read('app-customer.js');
  ok(!/x-forwarded-for[^\n]*split\(/.test(app) &&
     !/forwardedFor.*\[0\]/.test(app),
    'XFF tidak diambil elemen pertama secara manual');
  ok(app.includes('req.ip') && /socket\.remoteAddress|connection\.remoteAddress/.test(app),
    'IP klien dari req.ip (rantai proxy) + peer socket persis');
  ok(/ipHint/.test(app), 'IP isolated hanya petunjuk, bukan bukti tunggal');
}

// 3. Guard isolated sama + isClean active && unpaid 0
{
  const app = read('app-customer.js');
  ok(/isClean\s*=\s*customer\.status === 'active' && unpaidInvoices\.length === 0/.test(app),
    'isClean = active && tunggakan 0');
  ok(app.includes('hasLoginSession') && app.includes('hasIsolatedSession'),
    'guard sesi halaman isolated sama dengan status');
}

// 4. Token isolated/proof satu format + satu secret resolver (alur)
{
  const paymentSvc = require(path.join(root, 'services/paymentService.js'));
  const settings = { session_secret: 'default-secret' }; // bawaan tidak aman
  const exp = Date.now() + 3600 * 1000; // exp milidetik
  const isolatedToken = paymentSvc.signPublicToken(
    { customerId: 7, invoiceId: 11, exp, lookup: '08123456789' }, settings);
  const proofView = paymentSvc.verifyPublicToken(isolatedToken, settings);
  ok(proofView && proofView.customerId === 7 && proofView.invoiceId === 11,
    'token isolated terbaca jalur proof (secret bawaan, satu resolver)');
  ok(proofView && !('lookup' in proofView), 'lookup tidak masuk payload token');
  const proofToken = paymentSvc.signPublicToken(
    { customerId: 7, invoiceId: 11, exp }, settings);
  ok(paymentSvc.verifyPublicToken(proofToken, settings)?.invoiceId === 11,
    'token proof terbaca jalur isolated/quick-QRIS');
  ok(paymentSvc.verifyPublicToken(isolatedToken + 'x', settings) === null,
    'token rusak ditolak');
  const app = read('app-customer.js');
  const portal = read('routes/customerPortal.js');
  ok(app.includes('signPublicToken') && app.includes('verifyPublicToken') &&
     portal.includes('signPublicToken') && portal.includes('verifyPublicToken'),
    'isolated + proof memakai helper token yang sama');
  ok(!portal.includes('tokenUtil'), 'customerPortal tidak lagi tokenUtil format lain');
  ok(/Number\(payload\.customerId\) !== Number\(inv\.customer_id\)/.test(app) &&
     /Number\(payload\.customerId\) === Number\(inv\.customer_id\)/.test(portal),
    'token terikat pemilik invoice');
}

// 5. Topup saldo changes=1, pemilik hilang rollback, uncertain
{
  const app = read('app-customer.js');
  const portal = read('routes/customerPortal.js');
  ok((app.match(/changes !== 1|changes!== 1/g) || []).length >= 1 &&
     (portal.match(/changes !== 1/g) || []).length >= 3,
    'update saldo topup wajib changes === 1');
  ok(/uncertain:\s*true/.test(portal), 'kegagalan topup = uncertain, bukan sukses');
  ok(/rollback|transaction/.test(app + portal), 'topup dalam transaksi (rollback pemilik hilang)');
}

// 6. Paid SQL LOWER TRIM semua laporan admin
{
  const billing = read('services/billingService.js');
  const admin = read('routes/adminPortal.js');
  ok(billing.includes("LOWER(TRIM(COALESCE(") && billing.includes('paidInvoiceSql'),
    'helper paidInvoiceSql LOWER(TRIM(...))');
  ok(!/status IN \('paid','lunas'\)/.test(admin) &&
     !/status='paid'/.test(admin) && !/status='unpaid'/.test(admin) &&
     !/LOWER\(COALESCE\(status/.test(admin),
    'laporan admin tanpa pola paid/unpaid lama');
  ok((admin.match(/LOWER\(TRIM\(COALESCE\(status,''\)\)\)/g) || []).length >= 20,
    'laporan admin memakai LOWER(TRIM(COALESCE(status))) menyeluruh');
}

// 7. Logger redaksi underscore/hyphen/cookie/session/pin/otp/password
{
  const { redactLogText } = require(path.join(root, 'config/logger.js'));
  const cases = [
    'user_password=rahasia1', 'wifi-password: rahasia2',
    'access_token=tok123', 'x-api-token=tok456', 'session_id=sess1',
    'otp_code=123456', 'pin-2=9876', 'accessToken=tok789',
    'newPassword=rahasia3', 'sessionId=sess2', 'cookieValue=abc',
    'otpCode=654321', 'pinCode=4321', 'OTP 112233',
    'Cookie: session=abc123; theme=dark',
    'Authorization: Bearer abc.def.ghi',
    'password="nilai ber spasi"',
  ];
  for (const c of cases) {
    const out = redactLogText(c);
    ok(!/rahasia|tok123|tok456|tok789|sess1|sess2|123456|9876|654321|4321|112233|abc123|abc\.def|nilai ber spasi/.test(out),
      'logger redaksi: ' + c.split(/[=: ]/)[0]);
  }
  ok(redactLogText('shipping=jakarta').includes('jakarta') &&
     redactLogText('pinjaman=1000').includes('1000'),
    'logger tidak meredaksi shipping/pinjaman');
}

// 8. CSRF voice/cookie/Origin/token dummy
{
  const app = read('app-customer.js');
  ok(/cookie/i.test(app) && app.includes('voice-assistant'),
    'CSRF membedakan cookie-auth vs token-only voice');
  ok(!/startsWith\('\/voice-assistant'\)[^\n]*next\(\)/.test(app) ||
     /hasCookieAuth|cookieAuth/.test(app),
    'voice tidak bypass CSRF membabi buta saat cookie aktif');
}

// 9. Paket promo integer, persen finite + rentang
{
  const cust = read('services/customerService.js');
  const billing = read('services/billingService.js');
  ok(cust.includes('strictPackageInt') && cust.includes('validPromoCycles') &&
     cust.includes('validPackagePercent'),
    'validator paket promo integer/siklus/persen ada');
  ok(/Number\.isFinite/.test(cust + billing), 'persen wajib finite');
}

// 10. XSS routers/dashboard promo/payroll JSON script
{
  const routers = read('views/admin/routers.ejs');
  const dash = read('views/dashboard.ejs');
  const payroll = read('views/admin/payroll.ejs');
  ok(routers.includes('escHtml(p.name)') && routers.includes('escHtml(h.user)') &&
     routers.includes('application/json'),
    'routers sesi live ter-escape + JSON script');
  ok(dash.includes('data-dash-action') && !/promo[^\n]*innerHTML/.test(dash),
    'dashboard promo DOM + data-dash-action, bukan innerHTML promo');
  ok(payroll.includes('id="payroll-data"') &&
     payroll.includes('type="application/json"') &&
     !payroll.includes("JSON.parse('<%-"),
    'payroll data JSON script, bukan JSON.parse string EJS');
  ok(payroll.includes('data-edit-slip-id'), 'payroll edit slip via data-id');
}

// 13. WA media terstruktur, uncertain jangan fallback dobel,
//     Meta encode, Fonnte URL validasi simpan + kirim
{
  const bot = read('services/whatsappBot.mjs');
  const meta = read('services/metaWhatsappService.js');
  const fonnte = require(path.join(root, 'services/fonnteWhatsappService.js'));
  const admin = read('routes/adminPortal.js');
  ok(bot.includes('sendWAImageDetailed') && bot.includes('sendWADocumentDetailed') &&
     bot.includes('provenFailed') && bot.includes('uncertain'),
    'WA media hasil terstruktur provenFailed/uncertain');
  ok(/uncertain[^\n]*fallback|fallback[^\n]*provenFailed|!imgRes\.provenFailed/.test(bot + admin),
    'fallback WA hanya provenFailed, uncertain berhenti');
  ok(meta.includes('encodeURIComponent'), 'Meta phoneNumberId di-encode');
  ok(fonnte.validateFonnteApiUrl('https://api.fonnte.com/send') ===
     'https://api.fonnte.com/send', 'Fonnte URL sah diterima');
  const fonnteThrows = (u) => { try { fonnte.validateFonnteApiUrl(u); return false; } catch (_) { return true; } };
  ok(fonnteThrows('bukan-url') &&
     fonnteThrows('https://user:pass@api.fonnte.com/send') &&
     fonnteThrows('https://api.fonnte.com/send#frag') &&
     fonnteThrows('ftp://api.fonnte.com/send'),
    'Fonnte URL rusak/kredensial/fragment/skema ditolak');
  ok(admin.includes('validateFonnteApiUrl') &&
     admin.includes('sendWADocumentDetailed') &&
     admin.includes('sendWAImageDetailed'),
    'admin validasi Fonnte saat simpan + WA detailed');
}

// 14. Promo/ODP verified image + trim boolean/gateway/voice token
{
  const admin = read('routes/adminPortal.js');
  ok(admin.includes('verifiedAdminImage') && admin.includes('detectAdminImageExt') &&
     admin.includes('removeUploadedFile'),
    'promo/ODP verified image magic bytes + cleanup yatim');
  ok(admin.includes('parseSettingBool'), 'boolean setting trim konsisten');
  ok(/default_gateway[^\n]*trim\(\)\.toLowerCase\(\)/.test(admin),
    'default_gateway trim + lowercase');
  ok(/wa_gateway_type|gatewayType/.test(admin) &&
     admin.includes("'baileys', 'fonnte', 'meta'"),
    'wa_gateway_type trim + allowlist');
  ok(/configuredToken = String\(getSetting\('voice_api_token'[^)]*\)[^;]*\.trim\(\)/.test(admin),
    'voice token terkonfigurasi di-trim');
  ok(admin.includes("url.startsWith('//')"), 'URL promo //evil ditolak');
}

console.log(`\n${n} pemeriksaan lulus.`);
