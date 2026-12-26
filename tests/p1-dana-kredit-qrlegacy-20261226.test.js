'use strict';
/* P1 DANA 26 Des 2026 — fixture saja, tanpa bayar/BC/isolir/WA live:
   1. Kredit gagal (invoice/topup pelanggan/topup seller/voucher/
      donasi/exception matching) tidak dijawab 200 processed kosong:
      Money Review + alert admin selalu; throw/maintenance = 503
      (APK retry antrean sama), penolakan pasti = 422 review.
   2. Retry sesudah gagal/restart bisa lunas: klaim event selesai
      'failed' dapat diklaim ulang; klaim 'processing' basi (restart
      di tengah) dapat diklaim ulang sesudah TTL.
   3. QR lama legacy tanpa snapshot: preserve gagal = sibling tidak
      di-clear + nominal karantina 45 hari + review; nominal tidak
      dialokasikan ke pelanggan lain.
   Jalankan: node tests/p1-dana-kredit-qrlegacy-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/* ---------- fixture DB ---------- */
const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-28 09:00:00');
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
db.exec(`
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
  status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, created_at TEXT DEFAULT '2026-12-01 09:00:00',
  paid_at TEXT, updated_at TEXT);
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, price INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT, updated_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT, updated_at TEXT);
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  created_at TEXT, updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT, updated_at TEXT);
INSERT INTO customers (id, name) VALUES (1, 'Budi'), (2, 'Sari'), (3, 'Tono');
-- Budi: Des + Jan (bayar dulu). QR legacy di Jan: total 250000
-- tidak terbukti (bukan Jan saja 100000, bukan Des+Jan 200000,
-- tanpa snapshot) = preserve wajib gagal.
INSERT INTO invoices (id, customer_id, period_month, period_year, amount)
  VALUES (11, 1, 12, 2026, 100000);
INSERT INTO invoices (id, customer_id, period_month, period_year, amount,
    qris_unique_code, qris_amount_unique)
  VALUES (12, 1, 1, 2027, 100000, 123, 250123);
-- Sari: basis 250000, kode pilihan 123 akan menabrak nominal legacy Budi.
INSERT INTO invoices (id, customer_id, period_month, period_year, amount)
  VALUES (21, 2, 1, 2027, 250000);
-- Tono: QR snapshot sah untuk preserve sukses.
INSERT INTO invoices (id, customer_id, period_month, period_year, amount,
    qris_unique_code, qris_amount_unique, qris_snapshot_ids, qris_snapshot_total)
  VALUES (31, 3, 1, 2027, 50000, 7, 50007, '[31]', 50000);
`);
const alerts = [];
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (/config\/settingsManager$/.test(request))
    return { getSetting: (k, fb) => fb, getSettingsWithCache: () => ({}) };
  if (/(^|\/)paymentNotifyService$/.test(request))
    return { notifyPaymentAdmin: (e) => { alerts.push(e); } };
  if (/(^|\/)auditTrailService$/.test(request))
    return { logAuditTrail: () => true };
  return origLoad.call(this, request, ...args);
};
const ucs = require(path.join(root, 'services/uniqueCodeService.js'));
const core = require(path.join(root, 'services/moneyAudit32Service.js'));
const m34 = require(path.join(root, 'services/moneyAudit34Service.js'));
const m35 = require(path.join(root, 'services/moneyAudit35Service.js'));
core.ensureMoneyAudit32Schema(db);

/* ---------- 1. wiring handler: bukan 200 diam ---------- */
const app = read('app-customer.js');
const handler = app.slice(app.indexOf("app.post('/api/webhook/v1/payment-notif'"),
  app.indexOf('// Audit35 S15'));
ok(handler.includes('const noteCreditFailure') &&
   handler.includes("kind: 'ewallet_credit_failed'") &&
   handler.includes('queueReviewAndAlert'),
  'satu pintu kredit gagal: Money Review + alert admin');
for (const [entity, label] of [
  ['invoice', 'invoice'], ['voucher_order', 'voucher'],
  ['donation_order', 'donasi'], ['customer_topup', 'topup pelanggan'],
  ['agent_topup', 'topup seller'], ['ewallet_event', 'exception matching']]) {
  ok(handler.includes("entityType: '" + entity + "'") &&
     handler.includes('noteCreditFailure({ entityType: \'' + entity + '\''),
    'kredit gagal ' + label + ' masuk noteCreditFailure');
}
ok(handler.includes('retryable: Boolean(invPaidError || invPaid?.maintenance)'),
  'markAsPaid throw/maintenance = retryable');
ok(handler.includes('retryable: Boolean(topupError)'),
  'topup pelanggan throw = retryable');
ok(!/logger\.info\([^)]*notif dobel diabaikan/.test(handler),
  'tidak ada lagi gagal kredit dibuang sebagai notif dobel');
const i503 = handler.indexOf("reason: 'credit_failed_retry'");
const i422 = handler.indexOf("reason: 'credit_failed_review'");
const i200 = handler.indexOf("status: 'processed'");
ok(handler.includes('res.status(503)') && i503 > -1 && i503 < i200,
  'kredit gagal retryable dijawab 503 sebelum 200 processed');
ok(handler.includes('res.status(422)') && i422 > -1 && i422 < i200,
  'kredit gagal pasti dijawab 422 review sebelum 200 processed');
ok(handler.includes("else if (creditFailure) ewalletOutcome = 'failed'") &&
   handler.indexOf('finishEwalletEvent') < i503,
  "klaim event diselesaikan 'failed' sebelum respons 503/422");
ok(handler.includes('ewalletSingleCandidate'),
  'kandidat tepat-satu tanpa kredit tetap review (jaring pengaman)');
/* APK yang ada sudah benar: 503 = retry, 422 review = terminal. */
const policyTest = read(
  'android-app/app/src/test/java/net/gobes/billing/PaymentGatewayPolicyTest.kt');
ok(policyTest.includes('classify(503)') &&
   policyTest.includes('Outcome.RETRY_STOP'),
  'APK v173: 503 = retry antrean (tanpa ubah APK)');
ok(policyTest.includes('Outcome.REVIEW'),
  'APK v173: 422 review = selesai di HP, review di server');

/* ---------- 2. review+alert nyata, dedupe retry ---------- */
const q1 = core.queueReviewAndAlert(db, {
  kind: 'ewallet_credit_failed', entityType: 'invoice', entityId: 11,
  amount: 200123, reason: 'fixture kredit gagal',
  dedupeKey: 'ewallet-credit-failed:fixture-fp:invoice:11' });
ok(q1.queued === true, 'Money Review kredit gagal terantre');
ok(db.prepare(`SELECT status FROM money_review_queue
  WHERE dedupe_key='ewallet-credit-failed:fixture-fp:invoice:11'`)
  .get().status === 'pending', 'review kredit gagal pending');
ok(alerts.some((a) => String(a.text || '').includes('PERLU REVIEW')),
  'alert admin kredit gagal terkirim (fixture)');
const alertsBefore = alerts.length;
const q2 = core.queueReviewAndAlert(db, {
  kind: 'ewallet_credit_failed', entityType: 'invoice', entityId: 11,
  amount: 200123, reason: 'fixture kredit gagal retry',
  dedupeKey: 'ewallet-credit-failed:fixture-fp:invoice:11' });
ok(q2.queued === false && alerts.length === alertsBefore,
  'retry notifikasi sama tidak spam review/alert');

/* ---------- 3. retry sesudah gagal/restart bisa lunas ---------- */
const t0 = Date.now();
const fp = core.fingerprint(['DANA', 'fixture saldo bertambah', 200123]);
const claim1 = m35.claimEwalletEvent35(db, {
  eventId: 'evt-p1-fixture', fingerprintValue: fp, amount: 200123,
  service: 'DANA', nowMs: t0 });
ok(claim1.claimed === true, 'klaim event pertama berhasil');
const claimRestart = m35.claimEwalletEvent35(db, {
  eventId: 'evt-p1-fixture', fingerprintValue: fp, amount: 200123,
  service: 'DANA', nowMs: t0 + 60 * 1000 });
ok(claimRestart.claimed === false && claimRestart.status === 'processing',
  'restart di tengah: retry sesaat = duplicate processing (APK coba lagi)');
const claimStale = m35.claimEwalletEvent35(db, {
  eventId: 'evt-p1-fixture', fingerprintValue: fp, amount: 200123,
  service: 'DANA', nowMs: t0 + 6 * 60 * 1000 });
ok(claimStale.claimed === true,
  'klaim processing basi lewat TTL dapat diklaim ulang sesudah restart');
m34.finishEwalletEvent(db, claimStale.key, 'failed',
  { entityType: 'invoice', entityId: 11, nowMs: t0 + 6 * 60 * 1000 });
ok(db.prepare('SELECT status FROM ewallet_event_claims WHERE claim_key=?')
  .get(claimStale.key).status === 'failed',
  "kredit gagal selesai 'failed', bukan credited");
const claimRetry = m35.claimEwalletEvent35(db, {
  eventId: 'evt-p1-fixture', fingerprintValue: fp, amount: 200123,
  service: 'DANA', nowMs: t0 + 7 * 60 * 1000 });
ok(claimRetry.claimed === true,
  'retry sesudah kredit gagal tidak terblokir dedupe permanen');
const creditRetry = db.prepare(
  "UPDATE invoices SET status='paid' WHERE id=11 AND status='unpaid'").run();
ok(creditRetry.changes === 1, 'retry sesudah gagal bisa lunas');
m34.finishEwalletEvent(db, claimRetry.key, 'credited',
  { entityType: 'invoice', entityId: 11, nowMs: t0 + 7 * 60 * 1000 });
const claimAfterPaid = m35.claimEwalletEvent35(db, {
  eventId: 'evt-p1-fixture', fingerprintValue: fp, amount: 200123,
  service: 'DANA', nowMs: t0 + 8 * 60 * 1000 });
ok(claimAfterPaid.claimed === false,
  'sesudah terbukti lunas, kirim ulang tidak kredit dobel');
db.prepare("UPDATE invoices SET status='unpaid' WHERE id=11").run();

/* ---------- 4. QR legacy preserve gagal ---------- */
const legacyRow = db.prepare('SELECT * FROM invoices WHERE id=12').get();
ok(ucs.preserveIssuedInvoiceQr(legacyRow, 1) === false,
  'preserve QR legacy tanpa snapshot terbukti memang gagal');
const bcQr = ucs.ensureInvoiceQrisUnique(
  db.prepare('SELECT * FROM invoices WHERE id=11').get(), false,
  { campaign: { year: 2026, month: 12 } });
ok(bcQr.baseAmount === 200000 && bcQr.amountUnique !== 250123,
  'QR gabungan basis Des+Jan diterbitkan nominal lain');
const sibling = db.prepare('SELECT * FROM invoices WHERE id=12').get();
ok(sibling.qris_amount_unique === 250123,
  'preserve gagal: kolom QR legacy sibling TIDAK di-clear');
const quarantine = db.prepare(
  'SELECT * FROM unique_amount_quarantine WHERE amount=250123').get();
ok(quarantine && quarantine.quarantined_until_ms > Date.now() + 44 * 24 * 3600 * 1000,
  'nominal QR legacy dikarantina 45 hari, bukan 3 hari');
ok(ucs.isUniqueAmountQuarantined(250123,
  { nowMs: Date.now() + 4 * 24 * 3600 * 1000 }) === true,
  'lewat 3 hari nominal legacy masih karantina');
ok(db.prepare(`SELECT status FROM money_review_queue
  WHERE kind='qris_legacy_preserve_failed' AND amount=250123`)
  .get()?.status === 'pending',
  'preserve gagal masuk Money Review pending');
ok(alerts.some((a) => String(a.text || '').includes('250.123')),
  'preserve gagal alert admin menyebut nominalnya');
ok(ucs.isQrisAmountAvailable(250123, { excludeInvoiceId: 21 }) === false,
  'nominal QR legacy Budi tidak bebas untuk Sari');
const allocSari = ucs.allocateUniqueCode(250000, {
  preferredCode: 123, randomize: false, excludeInvoiceId: 21,
  skipCleanup: true });
ok(allocSari.amountUnique !== 250123,
  'alokasi pelanggan lain tidak mendapat nominal QR legacy');
const sariQr = ucs.ensureInvoiceQrisUnique(
  db.prepare('SELECT * FROM invoices WHERE id=21').get(), false,
  { campaign: { year: 2026, month: 12 } });
ok(sariQr.amountUnique !== 250123,
  'QR Sari nominal beda dari QR legacy Budi');

/* Preserve sukses tidak ikut dikarantina/review. */
const keptOk = ucs.preserveOrQuarantineIssuedQr(
  db.prepare('SELECT * FROM invoices WHERE id=31').get(), 3, 'fixture');
ok(keptOk.preserved === true && keptOk.quarantined === false,
  'preserve snapshot sah tetap sukses tanpa karantina');
ok(!db.prepare(
  'SELECT amount FROM unique_amount_quarantine WHERE amount=50007').get(),
  'nominal preserve sukses tidak masuk karantina 45 hari');
ok(ucs.findQrisHistoryCandidates(50007).length === 1,
  'QR preserve sukses tetap kandidat riwayat pemiliknya');

/* Wiring pemanggil preserve: anchor/admin tidak menimpa diam-diam. */
const ucsSrc = read('services/uniqueCodeService.js');
ok(ucsSrc.includes('if (!kept.preserved) continue;'),
  'clearSibling: preserve gagal = tidak clear');
ok(ucsSrc.includes('!keptAnchor.preserved && !keptAnchor.quarantined'),
  'anchor realloc: preserve+karantina gagal = QR baru tidak diterbitkan');
const admin = read('routes/adminPortal.js');
ok(admin.includes('preserveOrQuarantineIssuedQr') &&
   admin.includes('dikarantina 45 hari'),
  'admin qris-clear: preserve gagal = karantina 45 hari + pesan jujur');

Module._load = origLoad;
console.log(`p1-dana-kredit-qrlegacy ${n} lulus`);
