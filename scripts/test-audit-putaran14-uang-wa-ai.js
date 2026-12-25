'use strict';
/**
 * Fixture audit putaran 14 kelompok UANG/WA/AI (uang1-12 + catatan).
 * Fungsi murni + pemeriksaan sumber + restore tar folder sementara.
 * Tidak membuka DB asli, tidak mengirim WA, tidak menyentuh gateway.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let passed = 0;
function ok(name, fn) { fn(); passed += 1; console.log('ok -', name); }

// Stub modul berat sebelum memuat backupService.
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request.endsWith('config/settingsManager')) {
    return { getSettingsWithCache: () => ({}), getSetting: (k, f) => f,
      getCurrentDateInTimezone: () => new Date(),
      getNowLocalISO: () => new Date().toISOString() };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.apply(this, arguments);
};
const money = require('../utils/moneyRolePolicy');
const waBot = read('services/whatsappBot.mjs');
const fonnte = read('services/fonnteWhatsappService.js');
const app = read('app-customer.js');
const portal = read('routes/customerPortal.js');

// 1. Baileys sukses hanya key.id valid + gateway allowlist.
ok('1 baileys key.id + gateway allowlist semua jalur kirim', () => {
  assert.ok(waBot.includes('function assertBaileysSent(result)'));
  assert.ok((waBot.match(/assertBaileysSent\(/g) || []).length >= 5,
    'teks/gambar/dokumen/LID/reply');
  assert.ok(waBot.includes("const WA_GATEWAYS = new Set(['baileys', 'fonnte', 'meta'])"));
  assert.ok((waBot.match(/waGatewayKnown\(gatewayType\)/g) || []).length >= 3);
  assert.ok(read('services/cronService.js').includes(
    "['baileys', 'fonnte', 'meta'].includes(gatewayType)"));
  // dedupe waGuard hanya terbukti (kontrak hasil)
  assert.strictEqual(money.normalizeWaSendResult(true).sent, true);
  assert.strictEqual(money.normalizeWaSendResult({}).sent, false);
});

// 2. Media Fonnte/Meta sungguhan atau gagal jujur.
ok('2 media fonnte url / meta upload, bukan caption saja', () => {
  assert.ok(!waBot.includes('sendMetaTextMessage(to, finalCaption)'),
    'meta gambar/dokumen tidak lagi teks caption');
  assert.ok(waBot.includes('/media`') && waBot.includes("type: kind, [kind]: mediaObj"));
  assert.ok(waBot.includes('Gambar buffer tanpa URL publik'));
  assert.ok(waBot.includes('Dokumen buffer tanpa URL publik'));
  assert.ok(fonnte.includes("['http:', 'https:'].includes(mediaUrl.protocol)"));
  assert.ok(waBot.includes('fallback kirim teks biasa'));
});

// 3. paid/lunas kanonis, tunggakan hanya unpaid.
ok('3 paid/lunas kanonis di semua pemakai', () => {
  for (const f of ['services/telegramAiService.js', 'services/adminAiTools.js',
    'services/selfHealingService.js', 'services/whatsappBot.mjs']) {
    assert.ok(!read(f).includes("status != 'paid'"), f);
    assert.ok(!read(f).includes("status !== 'paid'"), f);
  }
  assert.ok(read('services/telegramAiService.js')
    .includes("LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid'"));
  assert.ok(read('services/morningBriefingService.js')
    .includes("IN ('paid','lunas')"));
  const anomaly = read('services/anomalyHealthService.js');
  assert.ok(anomaly.includes("FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')"));
  assert.ok(read('routes/collectorPortal.js')
    .includes("scope === 'paid') {\n    q += \" AND LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')\""));
  assert.ok(waBot.includes("IN ('paid','lunas') ORDER BY paid_at"), 'riwayat WA');
  assert.strictEqual(money.isPaidInvoiceStatus(' LUNAS '), true);
  assert.strictEqual(money.isPaidInvoiceStatus('unpaid'), false);
});

// 4. Log AI redaksi webhook/error/app + portal/cron tersamar.
ok('4 log AI redaksi semua cabang + nomor tersamar', () => {
  const tools = read('services/adminAiTools.js');
  assert.ok(tools.includes('redactSensitiveText(r.content_display || r.content || \'\')'),
    'cabang webhook');
  assert.ok(tools.includes('redactSensitiveText(linesArr.slice(-maxLines)'),
    'cabang error/app');
  assert.ok(tools.includes('redactSensitiveText(String(stdout'), 'cabang pm2');
  assert.ok(!portal.includes('req.sessionID'), 'tanpa sessionID');
  assert.ok(portal.includes('maskPhoneNormalized(req.session.phone)'));
  const cron = read('services/cronService.js');
  assert.ok(cron.includes('maskPhoneNormalized(c.phone)'));
  assert.ok(!/logger\.\w+\(`[^`]*\$\{c\.phone\}/.test(cron), 'broadcast tanpa nomor polos');
  const tg = read('services/telegramAiService.js');
  assert.ok(!/\$\{(err|geminiErr|providerErr)\.message\}/.test(tg));
  assert.ok(app.includes('[NOC AI] ask error: ${moneyPolicy.redactSensitiveText(err.message)}'));
  const red = money.redactSensitiveText('token: rahasia123 6281234567890');
  assert.ok(!red.includes('rahasia123') && !red.includes('6281234567890'));
});

// 6. Stored XSS acs/inventory.
ok('6 XSS ssid/serial/condition/location DOM textContent', () => {
  const acs = read('views/admin/acs.ejs');
  const inv = read('views/admin/inventory.ejs');
  assert.ok(!acs.includes('${b.ssid}'));
  assert.ok(acs.includes("document.createTextNode(' ' + text)"));
  assert.ok(!inv.includes('${s.serial_number}'));
  assert.ok(!inv.includes('${s.condition'));
  assert.ok(!inv.includes('${s.location'));
  assert.ok(!inv.includes('${err.message}</td>'));
  assert.ok(inv.includes('new Option('));
  assert.ok(inv.includes('td.textContent = String(text'));
  // JSON di script tidak bisa menutup </script>
  assert.ok(acs.includes('.replace(/</g, "\\\\u003c")'));
  assert.ok(inv.includes(".replace(/</g, '\\\\u003c')"));
  // innerHTML tersisa hanya statis/kosong
  for (const src of [acs, inv]) {
    for (const line of src.split('\n')) {
      if (line.includes('innerHTML') && line.includes('${')) {
        assert.fail('innerHTML dinamis: ' + line.trim());
      }
    }
  }
});

// 7. /isolated/status tidak mengidentifikasi dari IP sama sekali
// (audit15: IP hanya petunjuk, bukan bukti; sesi login/isolir saja).
ok('7 isolated status tanpa lookup IP', () => {
  const seg = app.slice(app.indexOf("app.get('/isolated/status'"),
    app.indexOf('// POST /isolated/quick-qris'));
  assert.ok(!seg.includes('effectiveClientIp'),
    'status tidak memakai IP klien');
  assert.ok(!/getCustomerByIp|findCustomerByIp|byIp\(/.test(seg),
    'status tidak lookup pelanggan dari IP');
  assert.ok(seg.includes("status: 'unknown'"),
    'tanpa sesi jawab unknown tanpa identitas');
});

// 8. GET payment/create konfirmasi, POST+rate limit, force body.
ok('8 payment create GET konfirmasi POST transaksi', () => {
  assert.ok(portal.includes("router.get('/payment/create/:invoiceId'"));
  assert.ok(portal.includes('Konfirmasi Pembayaran'));
  assert.ok(portal.includes('Bayar Sekarang'));
  assert.ok(portal.includes(
    "router.post('/payment/create/:invoiceId', publicRateLimiter"));
  assert.ok(!portal.includes('req.query.force'));
  assert.ok(portal.includes("String(req.body?.force || '')"));
  const getSeg = portal.slice(portal.indexOf("router.get('/payment/create"),
    portal.indexOf("router.post('/payment/create"));
  assert.ok(!getSeg.includes('createTripayTransaction'));
  assert.ok(!getSeg.includes('ensureInvoiceQrisUnique'));
});

// 9. markTopupPaid guard pending.
ok('9 markTopupPaid hanya pending', () => {
  const seg = app.slice(app.indexOf('markTopupPaid = db.prepare'),
    app.indexOf('updateWebhookPaymentNotifMatchTopup = db.prepare'));
  assert.ok(seg.includes("WHERE id=? AND status='pending'"));
  assert.ok(app.includes("if (claim.changes !== 1) return { ok: false, reason: 'already_claimed' };"));
});

// 10. Restore allowlist + SVG sandbox + donasi batas/pending/rate.
ok('10 restore allowlist ekstensi fungsional (tar sementara)', () => {
  const backup = require('../services/backupService');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit14-'));
  try {
    const src = path.join(tmp, 'src', 'public', 'uploads');
    fs.mkdirSync(path.join(src, 'logo'), { recursive: true });
    fs.writeFileSync(path.join(src, 'logo', 'a.png'), 'png');
    fs.writeFileSync(path.join(src, 'logo', 'b.svg'), '<svg/>');
    fs.writeFileSync(path.join(src, 'evil.html'), '<script>1</script>');
    fs.writeFileSync(path.join(src, 'evil.php'), '<?php');
    fs.writeFileSync(path.join(src, '.htaccess'), 'x');
    const backupDir = path.join(tmp, 'backups');
    fs.mkdirSync(backupDir);
    execFileSync('tar', ['-czf', path.join(backupDir, 'up.tar.gz'),
      '-C', path.join(tmp, 'src'), 'public/uploads']);
    const uploadsRoot = path.join(tmp, 'live-uploads');
    const res = backup.restoreUploadsFromTar('up.tar.gz',
      { backupDir, uploadsRoot });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.strictEqual(res.restored, 2);
    assert.strictEqual(res.skippedExtension, 3);
    assert.ok(fs.existsSync(path.join(uploadsRoot, 'logo', 'a.png')));
    assert.ok(!fs.existsSync(path.join(uploadsRoot, 'evil.html')));
    assert.ok(!fs.existsSync(path.join(uploadsRoot, 'evil.php')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
ok('10 svg sandbox + donasi rate/batas/pending', () => {
  assert.ok(app.includes("default-src 'none'; sandbox"));
  assert.ok(app.includes('Content-Disposition'));
  assert.ok(app.includes('donationRateLimiter'));
  assert.ok(app.includes('DONATION_MAX_IDR = 10000000'));
  assert.ok(app.includes('DONATION_PENDING_MAX_PER_PHONE = 3'));
  assert.ok(app.includes('parseDonationAmount'));
  assert.ok(app.includes("status='pending' AND donor_phone=?"));
});

// 11. Generate parseInt ketat + paket Rp0 lunas jujur.
ok('11 generate ketat web/WA + Rp0 tidak macet', () => {
  const billing = read('services/billingService.js');
  const fnText = billing.slice(billing.indexOf('function parseStrictGenerateInt'),
    billing.indexOf('function assertValidMonthYear'));
  const parseStrict = eval(fnText + '; parseStrictGenerateInt');
  assert.strictEqual(parseStrict('12'), 12);
  assert.ok(Number.isNaN(parseStrict('12abc')));
  assert.ok(Number.isNaN(parseStrict('12.0')));
  assert.ok(Number.isNaN(parseStrict('0xC')));
  assert.ok(Number.isNaN(parseStrict('+12')));
  assert.strictEqual(parseStrict(2026), 2026);
  assert.ok(!waBot.includes('generateMonthlyInvoices(parseInt'));
  const admin = read('routes/adminPortal.js');
  const genSeg = admin.slice(admin.indexOf("router.post('/customers/:id/billing/generate'"),
    admin.indexOf("router.post('/customers/:id/billing/reset-promo-cycles'"));
  assert.ok(!genSeg.includes('parseInt(month)'));
  assert.ok(billing.includes("zeroPaid ? 'paid' : 'unpaid'"));
  assert.ok(billing.includes('nominal Rp0, ditandai lunas agar tidak macet'));
  assert.ok(billing.includes('repairZero'));
});

// 12. voucherPaymentAPI terhapus tanpa referensi kode.
ok('12 voucherPaymentAPI dihapus, tidak ter-mount', () => {
  assert.ok(!fs.existsSync(path.join(root, 'routes/voucherPaymentAPI.js')));
  assert.ok(!app.includes('voucherPaymentAPI'));
});

// Catatan: isRealAdminActor role kosong, CSRF, secret trim.
ok('catatan isRealAdminActor role kosong bukan admin', () => {
  const tools = read('services/adminAiTools.js');
  const seg = tools.slice(tools.indexOf('function toolActorRole'),
    tools.indexOf('const CONFIRM_TTL_MS'));
  const isReal = eval(seg + '; isRealAdminActor');
  assert.strictEqual(isReal({}), false);
  assert.strictEqual(isReal({ role: '' }), false);
  assert.strictEqual(isReal({ role: 'asing' }), false);
  assert.strictEqual(isReal({ role: 'admin' }), true);
  assert.strictEqual(isReal({ role: 'owner' }), true);
  assert.strictEqual(isReal({ role: 'teknisi' }), false);
  assert.strictEqual(isReal({ req: { session: { isAdmin: true } } }), true);
  assert.strictEqual(isReal({ role: 'admin', restrictDangerousTools: true }), false);
  // telegram admin tanpa role eksplisit diteruskan sebagai admin
  assert.ok(read('services/telegramAiService.js').includes("role: actorRole || 'admin'"));
});
ok('catatan CSRF tanpa Origin/Referer cookie-auth ditolak', () => {
  assert.ok(app.includes('Missing Origin/Referer (CSRF Protection)'));
  // Audit15: token dummy tidak membypass saat cookie-auth aktif;
  // pengecualian token hanya token-only tanpa sesi cookie.
  assert.ok(app.includes('if (!cookieAuth0 && isVoiceAi && hasApiToken)'));
  assert.ok(app.includes('if (!cookieAuth0 && hasApiToken &&'));
  assert.ok(app.includes('if (cookieAuth) {'));
  assert.ok(app.includes("req.path === '/customer/payment/callback'"));
});
ok('catatan secret gateway trim verify', () => {
  assert.ok(portal.includes("String(settings.tripay_private_key || '').trim()"));
  assert.ok(portal.includes("String(settings.midtrans_server_key || '').trim()"));
  assert.ok(portal.includes("String(settings.duitku_api_key || '').trim()"));
  assert.ok(portal.includes("String(xenditToken || '').trim()"));
  assert.ok(fonnte.includes("String(getSetting('fonnte_token', '') || '').trim()"));
});

console.log(`\n${passed} tes lulus`);
