'use strict';
/* P1 pembayaran DANA 26 Des 2026 (live 172008) — fixture saja,
   tanpa bayar/BC/isolir/WA live, tanpa ubah APK/manifest:
   1. Timestamp APK tidak masuk teks/sidik jari: pembayaran
      identik kedua (event beda) masuk Money Review 24 jam,
      tidak auto-kredit kandidat lain; retry notifikasi sama
      <15 menit duplicate biasa. Kredit lama ber-sidik
      timestamp (sebelum update) tetap dikenali transisi.
   2. Frasa keluar varian urutan kata ("Pembayaran berhasil
      Rp50.123 ke Toko X") review, bukan process; frasa masuk
      sah tetap process.
   3. Nominal QRIS akumulasi admin = QR terbit basis bayar-dulu
      (cur+next, mis. Des+Jan) atau null/belum terbit; QR basi
      tidak jatuh ke total+kode lama.
   Jalankan: node tests/p1-dana-identik-frasa-qradmin-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/* Periode relatif WIB: cur, next (basis), next2 (luar basis). */
const pp = {};
for (const x of new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit'
}).formatToParts(new Date())) pp[x.type] = x.value;
const per = (add) => {
  const idx = Number(pp.year) * 12 + Number(pp.month) + add;
  return { m: ((idx - 1) % 12) + 1, y: Math.floor((idx - 1) / 12) };
};
const CUR = per(0), NEXT = per(1), NEXT2 = per(2);

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-26 18:00:00');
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
  status TEXT DEFAULT 'active', phone TEXT, package_id INTEGER,
  genieacs_tag TEXT, balance INTEGER DEFAULT 0);
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, payment_gateway TEXT, payment_method TEXT,
  payment_order_id TEXT, payment_link TEXT, payment_payload TEXT,
  notes TEXT, paid_at TEXT, paid_by_name TEXT,
  created_at TEXT DEFAULT '2026-12-01 09:00:00', updated_at TEXT);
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
CREATE TABLE webhook_payment_notifs (id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT, content TEXT, parsed_amount INTEGER, parsed_ok INTEGER,
  ip TEXT, user_agent TEXT, event_id TEXT,
  created_at TEXT DEFAULT '2026-12-26 18:00:00');
INSERT INTO packages (id, name, price) VALUES (1, 'Paket 150', 150000);
INSERT INTO customers (id, name, phone, package_id) VALUES
  (1, 'Budi', '081200000001', 1), (2, 'Sari', '081200000002', 1),
  (3, 'Tono', '081200000003', 1), (4, 'Dedi', '081200000004', 1);
`);
const insInv = db.prepare(`INSERT INTO invoices
  (id, customer_id, period_month, period_year, amount) VALUES (?, ?, ?, ?, ?)`);
insInv.run(11, 1, CUR.m, CUR.y, 150000);
insInv.run(12, 1, NEXT.m, NEXT.y, 150000);
insInv.run(13, 1, NEXT2.m, NEXT2.y, 150000);
insInv.run(21, 2, CUR.m, CUR.y, 150000);
insInv.run(22, 2, NEXT.m, NEXT.y, 150000);
insInv.run(31, 3, NEXT.m, NEXT.y, 150000);
/* Kandidat lain bernominal sama dengan pembayaran identik. */
insInv.run(41, 4, NEXT.m, NEXT.y, 50000);
db.prepare(`UPDATE invoices SET qris_unique_code=123,
  qris_amount_unique=50123, qris_snapshot_ids='[41]',
  qris_snapshot_total=50000 WHERE id=41`).run();
/* Budi: QR basi cur saja (snapshot [11]) padahal basis cur+next. */
db.prepare(`UPDATE invoices SET qris_unique_code=123,
  qris_amount_unique=150123, qris_snapshot_ids='[11]',
  qris_snapshot_total=150000 WHERE id=11`).run();
/* Tono: QR terbit persis basisnya (next saja). */
db.prepare(`UPDATE invoices SET qris_unique_code=77,
  qris_amount_unique=150077, qris_snapshot_ids='[31]',
  qris_snapshot_total=150000 WHERE id=31`).run();

const alerts = [];
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (/config\/settingsManager$/.test(request))
    return { getSetting: (k, fb) => fb, getSettingsWithCache: () => ({}),
      getCurrentDateInTimezone: () => new Date(), getWibNow: () => new Date() };
  if (/(^|\/)paymentNotifyService$/.test(request))
    return { notifyPaymentAdmin: (e) => { alerts.push(e); } };
  if (/(^|\/)auditTrailService$/.test(request))
    return { logAuditTrail: () => true };
  return origLoad.call(this, request, ...args);
};
const core = require(path.join(root, 'services/moneyAudit32Service.js'));
const m34 = require(path.join(root, 'services/moneyAudit34Service.js'));
const m35 = require(path.join(root, 'services/moneyAudit35Service.js'));
const ucs = require(path.join(root, 'services/uniqueCodeService.js'));
const billing = require(path.join(root, 'services/billingService.js'));
core.ensureMoneyAudit32Schema(db);

/* ---------- 3. Nominal admin = QR terbit / belum terbit ---------- */
const rowOf = (rows, id) => rows.find((r) => Number(r.id) === id);
let rows = billing.getAllInvoices({ limit: 50 });
const budiCur = rowOf(rows, 11), budiNext = rowOf(rows, 12);
const budiFeb = rowOf(rows, 13), sariCur = rowOf(rows, 21);
const tono = rowOf(rows, 31);
ok(budiCur.totalUnpaidAmount === 300000 && budiCur.unpaidCount === 2,
  '3 basis Budi cur+next 300000 (next2 tidak ikut)');
ok(budiCur.accumulatedQrisAmount === null &&
   budiCur.accumulatedQrisAmount !== 300123 &&
   budiCur.accumulatedQrisIssued === false &&
   budiCur.accumulatedQrisReason === 'qris_belum_diterbitkan' &&
   budiCur.accumulatedQrisCode === null,
  '3 QR basi Budi: tampil belum terbit, bukan total+kode lama 300123');
ok(budiNext.accumulatedQrisAmount === null,
  '3 baris next Budi sama jujur belum terbit');
ok(budiFeb.qrisBasisIncluded === false &&
   budiFeb.accumulatedQrisAmount === null,
  '3 baris luar basis tidak membawa nominal QRIS basis');
ok(sariCur.accumulatedQrisAmount === null &&
   sariCur.accumulatedQrisAmount !== 300000,
  '3 tanpa QR: bukan total polos tanpa kode');
ok(tono.accumulatedQrisAmount === 150077 &&
   tono.accumulatedQrisCode === 77 &&
   tono.accumulatedQrisIssued === true,
  '3 QR terbit persis basis tampil sama persis + kodenya');
/* QR gabungan Budi diterbitkan pintu sah, admin mengikuti. */
const issued = ucs.ensureInvoiceQrisUnique(
  db.prepare('SELECT * FROM invoices WHERE id=12').get(), false);
ok(issued.baseAmount === 300000 &&
   issued.snapshotIds.join(',') === '11,12',
  '3 QR gabungan terbit basis cur+next snapshot 11,12');
rows = billing.getAllInvoices({ limit: 50 });
ok(rowOf(rows, 11).accumulatedQrisAmount === issued.amountUnique &&
   rowOf(rows, 12).accumulatedQrisAmount === issued.amountUnique &&
   rowOf(rows, 11).accumulatedQrisCode === issued.uniqueCode,
  '3 sesudah terbit nominal+kode admin sama persis QR terbit');
const ejs = read('views/admin/billing.ejs');
ok(ejs.includes('belum terbit') &&
   ejs.includes('inv.accumulatedQrisCode') &&
   !ejs.includes('String(inv.qris_unique_code)'),
  '3 ejs: belum terbit jujur, kode hanya dari QR terbit');
const billingSrc = read('services/billingService.js');
ok(billingSrc.includes('basisPayableSummary(cid)') &&
   !billingSrc.includes('totalUnpaidAmount + code'),
  '3 billingService satu sumber basisPayableSummary, tanpa fallback total+kode');

/* ---------- 2. Frasa keluar varian urutan kata ---------- */
for (const text of [
  'Pembayaran berhasil Rp50.123 ke Toko X',
  'Pembayaran sukses Rp50.123 ke Toko X',
  'Pembayaran berhasil sebesar Rp50.123 kepada Toko X',
  'Pembayaran Rp50.123 berhasil ke Toko X',
  'Pembayaran QRIS diterima Rp50.123 ke Toko X',
  'Pembayaran berhasil ke Toko X Rp50.123',
  'Transfer berhasil Rp50.123 ke Budi',
]) {
  const r = core.classifyEwalletNotification(text);
  ok(r.action === 'review' && r.amount === 50123 &&
     r.reason === 'pembayaran_bertujuan_arah_ragu',
    '2 review bukan auto-kredit: ' + text);
}
for (const text of [
  'Saldo DANA bertambah Rp50.123',
  'Pembayaran QRIS diterima Rp50.123',
  'Pembayaran sukses Rp50.123',
  'Pembayaran berhasil Rp50.123',
  'Pembayaran berhasil Rp50.123 ke saldo kamu',
  'Pembayaran diterima Rp50.123 ke rekening kamu',
]) {
  const r = core.classifyEwalletNotification(text);
  ok(r.action === 'process' && r.amount === 50123,
    '2 frasa masuk sah tetap process: ' + text);
}

/* ---------- 1. Identik kedua: timestamp tidak masuk sidik ---------- */
const payload = (ts, eventId) => ({
  service: 'DANA', packageName: 'id.dana', app: 'DANA',
  secret_key: 'rahasia-fixture', title: 'DANA',
  content: 'Saldo DANA bertambah Rp50.123',
  timestamp: ts, event_id: eventId });
const text1 = core.extractEwalletNotificationText([payload(1766700000000, 'evt-1')]);
const text2 = core.extractEwalletNotificationText([payload(1766700060000, 'evt-2')]);
ok(text1 === text2 && !/\d{10,}/.test(text1),
  '1 teks bersih sama walau timestamp/event beda: ' + text1);
const fp1 = core.fingerprint(['DANA', text1, 50123]);
const fp2 = core.fingerprint(['DANA', text2, 50123]);
ok(fp1 === fp2, '1 sidik jari identik kedua sama');
const app = read('app-customer.js');
ok(app.includes('extractEwalletNotificationText([body, req.query, rawBodyText])') &&
   app.includes('contentText: rawText'),
  '1 handler memakai ekstraksi bersih + contentText transisi');

const t0 = Date.parse('2026-12-26T18:00:00+07:00');
const c1 = m35.claimEwalletEvent35(db, { eventId: 'evt-1',
  fingerprintValue: fp1, amount: 50123, service: 'DANA',
  contentText: text1, nowMs: t0 });
ok(c1.claimed === true, '1 pembayaran pertama terklaim');
m34.finishEwalletEvent(db, c1.key, 'credited',
  { entityType: 'invoice', entityId: 11, nowMs: t0 });
const reviews = () => db.prepare(`SELECT * FROM money_review_queue
  WHERE kind='ewallet_duplicate_possible_second_payment'`).all();
const retrySame = m35.claimEwalletEvent35(db, { eventId: 'evt-1',
  fingerprintValue: fp1, amount: 50123, service: 'DANA',
  contentText: text1, nowMs: t0 + 5 * 60000 });
ok(retrySame.claimed === false && retrySame.duplicate === true &&
   !retrySame.review && reviews().length === 0,
  '1 retry notifikasi sama <15 menit duplicate biasa, tanpa review');
const second = m35.claimEwalletEvent35(db, { eventId: 'evt-2',
  fingerprintValue: fp2, amount: 50123, service: 'DANA',
  contentText: text2, nowMs: t0 + 6 * 60000 });
ok(second.claimed === false && second.review === true &&
   second.logDuplicate === true && reviews().length === 1,
  '1 identik kedua event beda masuk Money Review + log');
ok(db.prepare('SELECT status FROM invoices WHERE id=41').get()
    .status === 'unpaid',
  '1 kandidat lain bernominal sama tidak auto-lunas');
ok(alerts.some((a) => String(a.text || '').includes('PERLU REVIEW')),
  '1 identik kedua alert admin review');
const afterWindow = m35.claimEwalletEvent35(db, { eventId: 'evt-3',
  fingerprintValue: fp1, amount: 50123, service: 'DANA',
  contentText: text1, nowMs: t0 + 25 * 3600000 });
ok(afterWindow.claimed === true,
  '1 sesudah jendela 24 jam teks identik boleh diproses lagi');

/* Transisi: kredit lama sidiknya masih ber-timestamp. */
const legacyText = 'DANA Saldo DANA bertambah Rp60.123';
const legacyContent = legacyText + ' 1766700000000';
const legacyFp = core.fingerprint(['DANA', legacyContent, 60123]);
const lc1 = m35.claimEwalletEvent35(db, { eventId: 'evt-old',
  fingerprintValue: legacyFp, amount: 60123, service: 'DANA',
  nowMs: t0 });
ok(lc1.claimed === true, '1 transisi: kredit lama fixture terklaim');
m34.finishEwalletEvent(db, lc1.key, 'credited',
  { entityType: 'invoice', entityId: 21, nowMs: t0 });
db.prepare(`INSERT INTO webhook_payment_notifs
  (service, content, parsed_amount, parsed_ok, ip, user_agent, event_id)
  VALUES ('DANA', ?, 60123, 1, '', '', 'evt-old')`).run(legacyContent);
const cleanFp = core.fingerprint(['DANA', legacyText, 60123]);
ok(cleanFp !== legacyFp, '1 transisi: sidik bersih memang beda sidik lama');
const legacyRetry = m35.claimEwalletEvent35(db, { eventId: 'evt-old',
  fingerprintValue: cleanFp, amount: 60123, service: 'DANA',
  contentText: legacyText, nowMs: t0 + 5 * 60000 });
ok(legacyRetry.claimed === false && !legacyRetry.review,
  '1 transisi: retry event lama sama tidak jadi review kedua');
const legacySecond = m35.claimEwalletEvent35(db, { eventId: 'evt-new',
  fingerprintValue: cleanFp, amount: 60123, service: 'DANA',
  contentText: legacyText, nowMs: t0 + 10 * 60000 });
ok(legacySecond.claimed === false && legacySecond.review === true &&
   legacySecond.logDuplicate === true,
  '1 transisi: identik kedua sesudah update tetap Money Review');

Module._load = origLoad;
console.log(`p1-dana-identik-frasa-qradmin ${n} lulus`);
