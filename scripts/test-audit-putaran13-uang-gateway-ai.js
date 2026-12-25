'use strict';
/**
 * Fixture audit putaran 13 kelompok UANG/AI/WA/TELEGRAM/GATEWAY.
 * Hanya fungsi murni + pemeriksaan sumber; tidak membuka DB asli,
 * tidak mengirim WA/Telegram, tidak menyentuh MikroTik/gateway.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let passed = 0;
function ok(name, fn) { fn(); passed += 1; console.log('ok -', name); }

// Stub modul berat agar fixture tidak membuka DB/jaringan asli.
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') return { post: async () => { throw new Error('fixture: jaringan mati'); },
    get: async () => { throw new Error('fixture: jaringan mati'); } };
  if (request.endsWith('config/settingsManager')) {
    return { getSettingsWithCache: () => ({}), getSetting: (k, f) => f,
      getCurrentDateInTimezone: () => new Date(), getNowLocalISO: () => new Date().toISOString() };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.apply(this, arguments);
};
const money = require('../utils/moneyRolePolicy');
const vbc = require('../utils/voucherBatchCodes');
const pay = require('../services/paymentService');

// 4. Kontrak hasil kirim WA satu bentuk.
ok('normalizeWaSendResult boolean/objek/tak dikenal', () => {
  assert.strictEqual(money.normalizeWaSendResult(true).sent, true);
  assert.strictEqual(money.normalizeWaSendResult(false).provenFailed, true);
  assert.strictEqual(money.normalizeWaSendResult({ success: true }).sent, true);
  assert.strictEqual(money.normalizeWaSendResult({ sent: true, messageId: 'x' }).messageId, 'x');
  assert.strictEqual(money.normalizeWaSendResult({ success: false }).provenFailed, true);
  const unknown = money.normalizeWaSendResult({ ok: true });
  assert.strictEqual(unknown.sent, false);
  assert.strictEqual(unknown.provenFailed, false, 'bentuk tak dikenal bukan bukti gagal');
  assert.strictEqual(money.normalizeWaSendResult(null).unknownShape, true);
});

// 15. Log tersamar + redaksi.
ok('maskIdForLog + redactSensitiveText', () => {
  assert.ok(!money.maskIdForLog('6281234567890').includes('812345678'));
  const red = money.redactSensitiveText('token: abcdefghij Bearer xyz123 6281234567890@s.whatsapp.net');
  assert.ok(!red.includes('abcdefghij'));
  assert.ok(!red.includes('xyz123'));
  assert.ok(!red.includes('6281234567890'));
});

// 1. Briefing non-admin tanpa nominal.
ok('stripMoneyFromBriefing membuang baris uang', () => {
  const out = money.stripMoneyFromBriefing('Gangguan: 2\nOmzet hari ini Rp 1.000.000\nTunggakan 5 pelanggan');
  assert.ok(out.includes('Gangguan'));
  assert.ok(!out.includes('Rp'));
  assert.ok(!/tunggakan/i.test(out));
});

// Cindy dedupe clientRequestId.
ok('claimAiQuestion new/pending/done/conflict/fail', () => {
  const id = 'fixture-' + Date.now();
  const a = money.claimAiQuestion({ clientRequestId: id, scope: 'admin|A', question: 'halo?' });
  assert.strictEqual(a.state, 'new');
  assert.strictEqual(money.claimAiQuestion({ clientRequestId: id, scope: 'admin|A', question: 'halo?' }).state, 'pending');
  assert.strictEqual(money.claimAiQuestion({ clientRequestId: id, scope: 'admin|A', question: 'beda?' }).state, 'conflict');
  a.complete({ ok: true, text: 'jawaban' });
  const done = money.claimAiQuestion({ clientRequestId: id, scope: 'admin|A', question: 'halo?' });
  assert.strictEqual(done.state, 'done');
  assert.strictEqual(done.result.text, 'jawaban');
  const b = money.claimAiQuestion({ clientRequestId: id + '-2', scope: 'admin|A', question: 'gagal?' });
  b.fail();
  assert.strictEqual(money.claimAiQuestion({ clientRequestId: id + '-2', scope: 'admin|A', question: 'gagal?' }).state, 'new');
  assert.strictEqual(money.claimAiQuestion({ clientRequestId: '', scope: 'x', question: 'y' }).state, 'none');
});

// 18. Scrypt rentang sempit.
ok('scrypt sah lolos, parameter liar ditolak', () => {
  const stored = money.hashPasswordScrypt('rahasia-fixture');
  assert.strictEqual(money.verifyPasswordStored(stored, 'rahasia-fixture').ok, true);
  assert.strictEqual(money.verifyPasswordStored(stored, 'salah').ok, false);
  const parts = stored.split('$');
  // N bukan pangkat dua / di luar rentang / r,p liar: ditolak cepat.
  for (const bad of ['10000', '2048', '131072']) {
    const mutated = [...parts]; mutated[1] = bad;
    assert.strictEqual(money.verifyPasswordStored(mutated.join('$'), 'rahasia-fixture').ok, false, 'N=' + bad);
  }
  const badR = [...parts]; badR[2] = '64';
  assert.strictEqual(money.verifyPasswordStored(badR.join('$'), 'rahasia-fixture').ok, false);
  const badP = [...parts]; badP[3] = '99';
  assert.strictEqual(money.verifyPasswordStored(badP.join('$'), 'rahasia-fixture').ok, false);
  assert.strictEqual(money.scryptParamsAllowed(16384, 8, 1, 16, 64), true);
  assert.ok(money.scryptMaxmem(65536, 16, 4) <= 256 * 1024 * 1024);
});

// 8. Guard invoice portal.
ok('invoicePayableGuard unpaid/lunas/cancelled/nominal', () => {
  assert.strictEqual(money.invoicePayableGuard({ status: 'unpaid', amount: 100000, customer_id: 7 }, { expectedCustomerId: 7 }).ok, true);
  assert.strictEqual(money.invoicePayableGuard({ status: 'lunas', amount: 100000, customer_id: 7 }).alreadyPaid, true);
  assert.strictEqual(money.invoicePayableGuard({ status: 'paid', amount: 100000 }).alreadyPaid, true);
  assert.strictEqual(money.invoicePayableGuard({ status: 'cancelled', amount: 100000 }).ok, false);
  assert.strictEqual(money.invoicePayableGuard({ status: 'aneh', amount: 100000 }).ok, false);
  assert.strictEqual(money.invoicePayableGuard({ status: 'unpaid', amount: 0 }).ok, false);
  assert.strictEqual(money.invoicePayableGuard({ status: 'unpaid', amount: 100.5 }).ok, false);
  assert.strictEqual(money.isPaidInvoiceStatus('LUNAS '), true);
  assert.strictEqual(money.isPaidInvoiceStatus('cancelled'), false);
});

// 7. Inti kode voucher minimum.
ok('inti kode voucher minimum + weakCore', () => {
  assert.strictEqual(vbc.minRandomCore('numbers'), 6);
  assert.strictEqual(vbc.minRandomCore('mixed'), 5);
  const pkg = { prefix: '', code_length: 4, charset: 'numbers' };
  const weak = vbc.resolveVoucherCodeOptions({}, pkg);
  assert.strictEqual(weak.weakCore, true);
  assert.throws(() => vbc.resolveVoucherCodeOptions({}, pkg, { strongCore: true }), /minimum|inti/i);
  const strong = vbc.resolveVoucherCodeOptions({}, { prefix: '', code_length: 6, charset: 'numbers' }, { strongCore: true });
  assert.strictEqual(strong.weakCore, false);
  assert.strictEqual((strong.prefix + vbc.generateVoucherCode(strong.coreLength, strong.charset)).length, 6);
});

// 3. Gateway verify: kunci kosong gagal, signature sah lolos.
ok('gateway verify timing-safe + kunci kosong ditolak', () => {
  const body = JSON.stringify({ reference: 'INV-1', status: 'PAID' });
  const sig = crypto.createHmac('sha256', 'private-fixture').update(body).digest('hex');
  assert.strictEqual(pay.verifyTripayWebhook(body, sig, 'private-fixture'), true);
  assert.strictEqual(pay.verifyTripayWebhook(body, sig, ''), false);
  assert.strictEqual(pay.verifyTripayWebhook(body, '', 'private-fixture'), false);
  assert.strictEqual(pay.verifyTripayWebhook(body, '00'.repeat(32), 'private-fixture'), false);

  const mid = { order_id: 'INV-2', status_code: '200', gross_amount: '100000.00' };
  mid.signature_key = crypto.createHash('sha512')
    .update(mid.order_id + mid.status_code + mid.gross_amount + 'server-fixture').digest('hex');
  assert.strictEqual(pay.verifyMidtransWebhook(mid, 'server-fixture'), true);
  assert.strictEqual(pay.verifyMidtransWebhook(mid, ''), false);

  const dui = { merchantCode: 'M1', amount: '100000', merchantOrderId: 'INV-3' };
  dui.signature = crypto.createHash('md5')
    .update(dui.merchantCode + dui.amount + dui.merchantOrderId + 'api-fixture').digest('hex');
  assert.strictEqual(pay.verifyDuitkuWebhook(dui, 'api-fixture'), true);
  assert.strictEqual(pay.verifyDuitkuWebhook(dui, ''), false);

  assert.strictEqual(pay.isGatewayConfigured(null, 'tripay'), false);
  assert.strictEqual(pay.isGatewayConfigured({ tripay_enabled: false, tripay_api_key: 'a', tripay_private_key: 'b', tripay_merchant_code: 'c' }, 'tripay'), false);
});

// 12. Restore settings melindungi identitas/endpoint.
ok('restore settings mempertahankan identitas aktif', () => {
  const backup = require('../services/backupService');
  const current = {
    whatsapp_admin_numbers: '6281111111111', telegram_admin_id: '111',
    company_phone: '6281111111111', mikrotik_host: '192.168.4.1',
    acs_url: 'https://acs2.example', custom_ai_base_url: 'https://ai.example',
    hotspot_dns: 'gobes.net.wifi.id', default_router_id: '2',
    office_lat: '-7.1', office_lng: '108.1', company_name: 'Gobes Net'
  };
  const hostile = {
    whatsapp_admin_numbers: '6289999999999', telegram_admin_id: '999',
    company_phone: '6289999999999', mikrotik_host: '10.0.0.9',
    acs_url: 'https://jahat.example', custom_ai_base_url: 'https://jahat.example',
    hotspot_dns: 'jahat.example', default_router_id: '9',
    office_lat: '0', office_lng: '0', company_name: 'Jahat'
  };
  const { settings: merged, droppedProtected } = backup.mergeRestoredSettings(current, hostile);
  for (const k of Object.keys(current)) assert.strictEqual(merged[k], current[k], k);
  assert.ok(droppedProtected.includes('whatsapp_admin_numbers'));
  assert.ok(droppedProtected.includes('custom_ai_base_url'));
});

// Pemeriksaan sumber kelas defect yang sama.
ok('sumber: gerbang AI/CLI/log/briefing', () => {
  const ai = read('services/adminAiTools.js');
  assert.ok(ai.includes("'run_mikrotik_cli'") && ai.includes('DANGEROUS_ADMIN_TOOLS'));
  assert.ok(ai.includes('/system/resource/print') && ai.includes('/log/print'));
  assert.ok(!ai.includes('const blocked = ['), 'blacklist CLI lama harus hilang');
  assert.ok(ai.includes('ADMIN_ONLY_READ_TOOLS'));
  assert.ok(ai.includes('stripMoneyFromBriefing'));
  assert.ok(ai.includes('redactSensitiveText'));
  assert.ok(ai.includes('capturedReply'));
  assert.ok(ai.includes('strongCore: true'));
  assert.ok(!/1000 \+ Math\.random\(\) \* 9000/.test(ai), 'PIN 4 digit Math.random harus hilang');
});

ok('sumber: teknisi WA bukan admin, AI terbatas, log bersih', () => {
  const wa = read('services/whatsappBot.mjs');
  const adminFn = wa.slice(wa.indexOf('function getWhatsappAdminNumbers'),
    wa.indexOf('function getWhatsappTechnicianNumbers'));
  assert.ok(!adminFn.includes('technicians'), 'daftar admin tidak boleh memuat teknisi');
  assert.ok(wa.includes('getWhatsappTechnicianNumbers'));
  assert.ok(wa.includes("role: 'teknisi'") || wa.includes('whatsapp_teknisi'));
  assert.ok(!wa.includes('adminSet='), 'log tidak boleh dump adminSet');
  assert.ok(wa.includes('normalizeWaSendResult'));
  assert.ok(wa.includes('paidRes.changes !== 1'));
});

ok('sumber: telegram fromId saja, voucher crypto, generate jujur', () => {
  const tg = read('services/telegramBot.js');
  assert.ok(tg.includes('isTelegramAdminPerson'));
  assert.ok(tg.includes('telegramNotificationChatIds'));
  assert.ok(tg.includes('strongCore: true'));
  assert.ok(!/1000 \+ Math\.random/.test(tg));
  assert.ok(tg.includes('changes === 1') || tg.includes('changes!==1') || tg.includes('changes !== 1'));
  assert.ok(!tg.includes('generatedCount'));
  const tgAi = read('services/telegramAiService.js');
  assert.ok(tgAi.includes('TECHNICIAN_AI_TOOLS'));
  assert.ok(tgAi.includes('check_modem_status') && tgAi.includes('check_network_outages'));
});

ok('sumber: gateway 503 + atomik + cek tagihan POST', () => {
  const cp = read('routes/customerPortal.js');
  assert.ok(cp.includes("router.post('/check-billing'"));
  assert.ok(!cp.includes('findCustomerByAny(query)'));
  assert.ok(!cp.includes('getInvoicesByAny(query)'));
  assert.ok(cp.includes('invoicePayableGuard'));
  assert.ok(cp.includes("status='fulfilling'") || cp.includes('status = \'fulfilling\'') || cp.includes("status='paid'") );
  assert.ok(cp.includes('isGatewayConfigured'));
  assert.ok(cp.includes('503'));
  assert.ok(cp.includes('strongCore: true'));
  const app = read('app-customer.js');
  assert.ok(app.includes("status='pending'"));
  assert.ok(app.includes("status='fulfilling'"));
  assert.ok(app.includes("LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid'"));
  assert.ok(app.includes('strongCore: true'));
  assert.ok(app.includes('fonnte_webhook_secret'));
  assert.ok(!app.includes("getSetting('fonnte_token'"), 'webhook tidak boleh fallback fonnte_token');
  assert.ok(app.includes('claimAiQuestion'));
  assert.ok(app.includes('isLanTvRequest'));
});

ok('sumber: adminPortal batch lemah, TTS private, dedupe, print lunas', () => {
  const ap = read('routes/adminPortal.js');
  assert.ok(ap.includes('confirmWeakVoucherCode'));
  assert.ok(ap.includes('WEAK_VOUCHER_CODE_CONFIRM_REQUIRED'));
  assert.ok(ap.includes("'Cache-Control': 'private, no-store'"));
  assert.ok(!ap.includes("'Cache-Control': 'public, max-age=86400'"));
  assert.ok(ap.includes('claimAiQuestion'));
  assert.ok(ap.includes('ttsTextMax'));
  assert.ok(ap.includes('isPaidInvoice: moneyPolicy.isPaidInvoiceStatus'));
  const fonnteLine = ap.slice(ap.indexOf('fonnteWebhookSecretConfigured'),
    ap.indexOf('fonnteWebhookSecretConfigured') + 220);
  assert.ok(!fonnteLine.includes('fonnte_token'));
});

ok('sumber: NOC publik anonim + PDF lunas + collector idempotency', () => {
  const noc = read('services/nocService.js');
  assert.ok(noc.includes('publicClientAggregate'));
  assert.ok(noc.includes('publicTopPanels'));
  assert.ok(noc.includes('attendanceEvents: []'));
  assert.ok(!noc.includes('employeeName: e.employeeName'));
  const pdf = read('services/pdfInvoiceService.js');
  assert.ok(pdf.includes('isPaidInvoiceStatus'));
  const ejs = read('views/admin/print_invoice.ejs');
  assert.ok(ejs.includes('isPaidInvoice'));
  const col = read('routes/collectorPortal.js');
  assert.ok(col.includes('normalizeWaSendResult'));
  assert.ok(col.includes('provenFailed'));
  const meta = read('services/metaWhatsappService.js');
  assert.ok(meta.includes('sent: true'));
});

ok('sumber: generate validasi bulan/tahun', () => {
  const bs = read('services/billingService.js');
  assert.ok(bs.includes('assertValidMonthYear'));
  assert.ok(bs.includes('Number.isInteger'));
});

console.log(`\n${passed} kelompok fixture putaran13 uang lulus.`);
