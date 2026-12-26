'use strict';
/* Anomali bayar QRIS 2026-12-26 — fixture lokal saja:
   A. Listener APK menerima frasa generik saldo+layanan+
      bertambah/masuk (uji pola regex dari sumber Kotlin;
      APK baru tetap wajib dibangun terpisah).
   B. Wrapper server satu sumber dengan parser inti:
      "Saldo DANA bertambah Rp..." terbaca, uang keluar tidak.
   C. Saringan promo/chat: masuk kuat+nominal+promo embel
      lanjut proses; promo bersyarat/chat meniru pembayaran
      masuk log+Money Review; promo murni 422 tercatat log;
      BC/tagihan/chat tidak mengkredit palsu.
   D. Pembayaran kedua identik dari APK (event_id hash
      isi+nominal sama): retry <24 jam duplicate tanpa
      review; lewat 24 jam Money Review
      ewallet_duplicate_possible_second_payment + log,
      dedupe review per event+hari, tidak auto-kredit.
   E. Secret efektif settings-atau-env ke APK admin utama;
      MacroDroid tanpa secret di URL/query (header/body).
   Jalankan: node --test tests/anomali-bayar-qris-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-26 08:00:00');
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++depth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) {
    try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {}
    throw e;
  }
};
const alerts = [];
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/(^|\/)paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (e) => { alerts.push(e); } };
  }
  return origLoad.call(this, request, ...args);
};
const core = require('../services/moneyAudit32Service');
const m34 = require('../services/moneyAudit34Service');
const m35 = require('../services/moneyAudit35Service');
core.ensureMoneyAudit32Schema(db);
m35.ensureSchema35(db);
const cls = (text, opts) => core.classifyEwalletNotification(text, opts);

test('A listener APK: pola saldo+layanan generik, keluar tetap ditolak', () => {
  const kt = read('android-app/app/src/main/java/net/gobes/billing/service/PaymentNotificationListenerService.kt');
  const m = kt.match(/val saldoServiceIncoming = Regex\(\s*"([^"]+)"/);
  assert.ok(m, 'pola generik saldo+layanan ada di listener');
  const re = new RegExp(m[1].replace(/\\\\/g, '\\'));
  for (const okText of [
    'saldo dana bertambah rp50.123',
    'saldo dana kamu bertambah rp50.123 dari qris',
    'saldo ovo kamu masuk rp50.123',
    'saldo e-wallet linkaja ditambahkan rp50.123',
    'saldo shopeepay bertambah rp50.123'
  ]) assert.equal(re.test(okText), true, okText);
  for (const noText of [
    'saldo dana berkurang rp50.123',
    'saldo kamu tidak cukup rp50.123',
    'promo saldo gratis untuk kamu'
  ]) assert.equal(re.test(noText), false, noText);
  // Nominal wajib + arah keluar kuat menang + chat dibuang di APK.
  assert.match(kt, /if \(!hasAmount && !hasCreditMarker\) return false/);
  assert.ok(kt.includes('[a-z0-9-]+){0,3}?\\\\s+berkurang'), 'pola saldo layanan berkurang');
  assert.match(kt, /if \(strongOutgoing\) return false/);
  assert.match(kt, /chatOrInvoiceHints\.any \{ lower\.contains\(it\) \}\) return false/);
  assert.match(kt, /saldoServiceIncoming \|\|/);
});

test('B wrapper satu sumber: saldo+layanan terbaca, keluar/gagal tidak', () => {
  for (const [text, amount] of [
    ['Saldo DANA bertambah Rp50.123', 50123],
    ['Saldo DANA kamu bertambah Rp50.123 dari QRIS', 50123],
    ['Saldo OVO masuk Rp50.123', 50123],
    ['Saldo kamu bertambah Rp50.123', 50123],
    ['Transfer masuk Rp50.123 biaya admin Rp2.500', 50123]
  ]) {
    const r = cls(text);
    assert.equal(r.action, 'process', text);
    assert.equal(r.amount, amount, text);
  }
  for (const text of [
    'Kamu membayar Rp50.123 ke GobesNet. Saldo DANA berkurang',
    'Saldo DANA berkurang Rp50.123 untuk pembelian',
    'Pembayaran gagal Rp50.123, saldo tidak cukup',
    'Transfer ke Budi Rp50.123 berhasil dikirim'
  ]) assert.notEqual(cls(text).action, 'process', text);
  // Wrapper app-customer tidak punya daftar frasa sendiri lagi.
  const app = read('app-customer.js');
  assert.match(app, /function parseRupiahAmountFromNotification\(content\) \{\s*\n\s*const cls = classifyPaymentNotification\(content\);\s*\n\s*return cls\.action === 'process' \? cls\.amount : null;/);
  assert.doesNotMatch(app, /const incomingHints = \[/);
});

test('C promo embel lanjut; promo bersyarat/chat review; promo murni log', () => {
  // Masuk kuat + nominal jelas, promo hanya embel-embel.
  for (const text of [
    'Saldo OVO bertambah Rp50.123. Promo cashback bonus bebas biaya admin!',
    'Bebas biaya admin! Saldo DANA bertambah Rp50.123',
    'Saldo bertambah Rp50.123, cashback Rp1.000',
    'Saldo DANA bertambah Rp50.123. Klaim cashback sekarang!'
  ]) {
    const r = cls(text, { promo: true });
    assert.equal(r.action, 'process', text);
    assert.equal(r.amount, 50123, text);
  }
  // Promo bersyarat meniru masuk: review, bukan kredit palsu.
  const cond = cls('Promo cashback: saldo bertambah hingga Rp50.000 bila klaim voucher',
    { promo: true });
  assert.equal(cond.action, 'review');
  assert.equal(cls('Promo: Saldo DANA bertambah Rp50.000 bila klaim voucher',
    { promo: true }).action, 'review', 'bersyarat sesudah nominal tetap review');
  // Promo murni tanpa petunjuk masuk: 422 tercatat log.
  assert.equal(cls('Promo diskon Rp10.000 untuk kamu', { promo: true }).action,
    'ignore_log');
  // Chat/BC meniru pembayaran: review, tidak pernah process.
  assert.equal(cls('Pembayaran diterima Rp50.123, silakan scan kode bayar QRIS',
    { chat: true }).action, 'review');
  assert.equal(cls('Saldo DANA bertambah Rp50.123', { chat: true }).action,
    'review');
  assert.equal(cls('Halo pelanggan, tagihan Rp50.123 sebelum tanggal jatuh tempo',
    { chat: true }).action, 'ignore_log');
  // Handler: saringan menulis log + review dedupe isi+hari,
  // promo murni tetap 422 berlog, maintenance menahan dulu.
  const app = read('app-customer.js');
  assert.match(app, /assertNotMaintenance\(db, 'callback e-wallet'\)[\s\S]{0,300}classifyPaymentNotification\(rawText/);
  assert.match(app, /filteredByPromoOrChat && notifCls\.action !== 'process'/);
  assert.match(app, /insertAuxWebhookPaymentLog\(\{ service, content: rawText,/);
  assert.match(app, /kind: 'ewallet_filtered_incoming_review'/);
  assert.match(app, /ewallet-filtered-review:' \+ coreF\.fingerprint\(\s*\n?\s*\[service \|\| '', rawText, notifCls\.amount, jakartaDayKey\(\)\]\)/);
  assert.match(app, /reason: isChatService \? 'chat_service_ignored'/);
  assert.match(app, /'ad_or_promo_filtered'/);
  // Log tambahan dedupe layanan+isi+hari (retry tidak spam).
  assert.match(app, /substr\(created_at, 1, 10\) = substr\(NOW_LOCAL\(\), 1, 10\)/);
  // Hanya process yang nominalnya dipakai matching/kredit.
  assert.match(app, /const amount = notifCls\.action === 'process' \? notifCls\.amount : null;/);
});

test('D event identik: retry <15 menit duplicate, sesudahnya review+log', () => {
  const t0 = Date.parse('2026-12-26T08:00:00+07:00');
  const fp = core.fingerprint(['DANA', 'Saldo DANA bertambah Rp50.123', 50123]);
  const c1 = m35.claimEwalletEvent35(db, {
    eventId: 'hash-identik', fingerprintValue: fp, amount: 50123,
    service: 'DANA', nowMs: t0 });
  assert.equal(c1.claimed, true);
  m34.finishEwalletEvent(db, c1.key, 'credited',
    { entityType: 'invoice', entityId: 7, nowMs: t0 });
  const reviews = () => db.prepare(`SELECT * FROM money_review_queue
    WHERE kind='ewallet_duplicate_possible_second_payment'`).all();
  // Retry antrean APK wajar: duplicate, tanpa review/log baru.
  const retry = m35.claimEwalletEvent35(db, {
    eventId: 'hash-identik', fingerprintValue: fp, amount: 50123,
    service: 'DANA', nowMs: t0 + 10 * 60000 });
  assert.equal(retry.claimed, false);
  assert.equal(retry.duplicate, true);
  assert.ok(!retry.review);
  assert.equal(reviews().length, 0);
  // Pembayaran kedua identik lewat jendela retry: review + log,
  // tidak dikredit otomatis (claimed tetap false).
  const second = m35.claimEwalletEvent35(db, {
    eventId: 'hash-identik', fingerprintValue: fp, amount: 50123,
    service: 'DANA', nowMs: t0 + 25 * 3600000 });
  assert.equal(second.claimed, false, 'tidak auto-kredit');
  assert.equal(second.review, true);
  assert.equal(second.duplicate, false);
  assert.equal(second.logDuplicate, true, 'handler wajib menulis baris log');
  assert.equal(reviews().length, 1);
  assert.equal(Number(reviews()[0].amount), 50123);
  // Retry hari yang sama tidak spam review/alert.
  const alertCount = alerts.length;
  m35.claimEwalletEvent35(db, {
    eventId: 'hash-identik', fingerprintValue: fp, amount: 50123,
    service: 'DANA', nowMs: t0 + 26 * 3600000 });
  assert.equal(reviews().length, 1);
  assert.equal(alerts.length, alertCount);
  // Hari berikutnya kejadian sama terangkat lagi (per hari).
  m35.claimEwalletEvent35(db, {
    eventId: 'hash-identik', fingerprintValue: fp, amount: 50123,
    service: 'DANA', nowMs: t0 + 49 * 3600000 });
  assert.equal(reviews().length, 2);
  // Handler menulis log duplicate-review sebelum menjawab.
  const app = read('app-customer.js');
  assert.match(app, /claim34\.review && claim34\.logDuplicate[\s\S]{0,300}insertAuxWebhookPaymentLog/);
  // Tanpa event_id: jalur sidik jari lama tetap review + log.
  const f1 = m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-tanpa-event', amount: 50123, service: 'DANA', nowMs: t0 });
  assert.equal(f1.claimed, true);
  m34.finishEwalletEvent(db, f1.key, 'credited',
    { entityType: 'invoice', entityId: 8, nowMs: t0 });
  const f2 = m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-tanpa-event', amount: 50123, service: 'DANA',
    nowMs: t0 + 3600000 });
  assert.equal(f2.review, true);
  assert.equal(f2.logDuplicate, true);
});

test('E secret efektif ke admin utama; MacroDroid tanpa secret query', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /function effectiveWebhookSecret\(settings\) \{[\s\S]{0,300}process\.env\.MY_WEBHOOK_SECRET/);
  assert.match(api, /webhook_configured: Boolean\(webhookSecret\)/);
  assert.match(api, /webhook_secret: webhookSecret,/);
  // Payload hanya endpoint admin utama; uji webhook sama.
  assert.match(api, /router\.get\('\/app\/admin\/settings', requireAdminApiAuth, requireAdminOnlyApiAuth/);
  assert.match(api, /router\.post\('\/app\/admin\/webhook\/test', requireAdminApiAuth, requireAdminOnlyApiAuth/);
  assert.match(api, /const secret = effectiveWebhookSecret\(s\);/);
  const admin = read('routes/adminPortal.js');
  const macro = admin.slice(admin.indexOf("router.get('/api/settings/macro-webhook-url'"),
    admin.indexOf("router.get('/ewallet-logs'"));
  assert.doesNotMatch(macro, /secret_key=/);
  assert.doesNotMatch(macro, /\?secret/);
  assert.match(macro, /const url = base \+ '\/api\/webhook\/v1\/payment-notif';/);
  assert.match(macro, /headers: \{ 'x-webhook-token': secret/);
  assert.match(macro, /bodyTemplate/);
  assert.match(macro, /JANGAN taruh secret di URL\/query/);
  assert.match(macro, /Cache-Control', 'no-store'/);
  const view = read('views/admin/settings.ejs');
  assert.doesNotMatch(view, /secret_key=/);
  assert.match(view, /x-webhook-token/);
  assert.match(view, /data\.clipboardText \|\| data\.instructions \|\| data\.url/);
});
