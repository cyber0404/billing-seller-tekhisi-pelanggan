'use strict';
/* Regresi pembayaran/QR bayar-dulu (fixture saja; tanpa
   bayar/BC/isolir/WA live, nominal Januari tidak diubah):
   1 QR dua bulan depan tidak terbit sendirian semua pintu
   2 QR lama sibling tetap lunas persis snapshot-nya
   3 kandidat riwayat ikut ambiguitas tepat-satu
   4 nominal akumulasi admin = QR terbit (Feb tidak ikut)
   5 satu pembayaran gabungan satu notif per kanal
   6 pembayaran identik kedua <15 menit event beda = review+log
   7 gateway per-invoice tidak melompati tunggakan lama
   Jalankan: node tests/qr-bayar-dulu-gabungan-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/* Periode relatif bulan berjalan WIB: cur, next (basis),
   next2 (di luar basis, mis. Februari saat basis Des+Jan). */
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
db.function('NOW_LOCAL', () => '2026-12-26 14:00:00');
db.exec(`
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
  status TEXT DEFAULT 'active', phone TEXT, package_id INTEGER);
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, payment_gateway TEXT, payment_method TEXT,
  payment_order_id TEXT, payment_link TEXT, payment_reference TEXT,
  payment_payload TEXT, notes TEXT, paid_at TEXT, paid_by_name TEXT,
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
INSERT INTO packages (id, name, price) VALUES (1, 'Paket 150', 150000);
INSERT INTO customers (id, name, phone, package_id) VALUES
  (1, 'Budi', '081200000001', 1), (2, 'Sari', '081200000002', 1),
  (3, 'Rina', '081200000003', 1), (4, 'Dedi', '081200000004', 1),
  (5, 'Eka', '081200000005', 1);
`);
const insInv = db.prepare(`INSERT INTO invoices
  (id, customer_id, period_month, period_year, amount) VALUES (?, ?, ?, ?, ?)`);
insInv.run(11, 1, CUR.m, CUR.y, 150000);
insInv.run(12, 1, NEXT.m, NEXT.y, 150000);
insInv.run(13, 1, NEXT2.m, NEXT2.y, 150000);
insInv.run(21, 2, NEXT.m, NEXT.y, 150000);
insInv.run(22, 2, NEXT2.m, NEXT2.y, 150000);
insInv.run(31, 3, CUR.m, CUR.y, 150000);
insInv.run(32, 3, NEXT.m, NEXT.y, 150000);
insInv.run(41, 4, CUR.m, CUR.y, 150000);
insInv.run(51, 5, NEXT2.m, NEXT2.y, 150000);

const gatewayCalls = [];
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (request === 'axios') {
    return { post: async (url, payload) => {
      gatewayCalls.push({ url, payload });
      return { data: { success: true, data: {
        checkout_url: 'https://gateway.example/checkout',
        reference: 'REF-1' },
        redirect_url: 'https://gateway.example/snap', token: 'tok',
        invoice_url: 'https://gateway.example/inv', id: 'x1',
        paymentUrl: 'https://gateway.example/pay', reference: 'REF-1' } };
    } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return { getSettingsWithCache: () => ({
      tripay_enabled: true, tripay_api_key: 'k', tripay_private_key: 'p',
      tripay_merchant_code: 'M', tripay_mode: 'sandbox',
      midtrans_enabled: true, midtrans_server_key: 's',
      xendit_enabled: true, xendit_api_key: 'x',
      xendit_callback_token: 't',
      duitku_enabled: true, duitku_merchant_code: 'D',
      duitku_api_key: 'd', app_url: 'https://example.test' }),
      getSetting: () => '' };
  }
  return origLoad.apply(this, arguments);
};
const ucs = require(path.join(root, 'services/uniqueCodeService.js'));
const soundbox = require(path.join(root, 'services/soundboxService.js'));
const m34 = require(path.join(root, 'services/moneyAudit34Service.js'));
const m35 = require(path.join(root, 'services/moneyAudit35Service.js'));
const paymentSvc = require(path.join(root, 'services/paymentService.js'));
// Intercept tetap aktif: wrapper gateway require config/database
// di dalam fungsi, wajib kena DB fixture yang sama.
const invRow = (id) => db.prepare('SELECT * FROM invoices WHERE id=?').get(id);

(async () => {
/* ---- 1. QR dua bulan depan tidak terbit sendirian ---- */
assert.throws(() => ucs.ensureInvoiceQrisUnique(invRow(13), false),
  /belum masuk basis bayar-dulu/, 'Feb ditolak');
ok(true, '1 QR Februari sendirian ditolak (ensure semua pintu)');
assert.throws(() => ucs.ensureInvoiceQrisUnique(invRow(51), false),
  /belum masuk basis bayar-dulu/);
ok(true, '1 pelanggan hanya Feb: QR Feb tetap ditolak');
ok(!invRow(13).qris_amount_unique && !invRow(51).qris_amount_unique,
  '1 tidak ada nominal QR Feb yang diterbitkan');
const budiQr = ucs.ensureInvoiceQrisUnique(invRow(12), false);
ok(budiQr.baseAmount === 300000 &&
   budiQr.snapshotIds.join(',') === '11,12' &&
   budiQr.anchorInvoiceId === 11,
  '1 pintu Januari menerbitkan QR gabungan basis cur+next');
const budiQrAgain = ucs.ensureInvoiceQrisUnique(invRow(11), false);
ok(budiQrAgain.amountUnique === budiQr.amountUnique,
  '1 QR gabungan stabil antar pintu (nominal tidak berubah)');
const api = read('routes/customerAPI.js');
ok(api.includes("basisReason: e && e.qrisBasisBayarDulu") &&
   api.includes("'belum_masuk_basis_bayar_dulu'"),
  '1 cek publik/API alasan Feb jujur belum masuk basis');
ok(api.includes('uniqueCodeService.invoiceQrisBasis(cust.id)'),
  '1 totalUnpaid cek publik = basis, Feb tidak ikut');

/* ---- 2. QR lama sibling tetap lunas persis snapshot ---- */
// Rina: QR Januari sendirian sudah tersebar (snapshot [32]).
db.prepare(`UPDATE invoices SET qris_unique_code=77,
  qris_amount_unique=150077, qris_snapshot_ids='[32]',
  qris_snapshot_total=150000 WHERE id=32`).run();
const rinaQr = ucs.ensureInvoiceQrisUnique(invRow(31), false);
ok(rinaQr.baseAmount === 300000 && rinaQr.snapshotIds.join(',') === '31,32',
  '2 QR gabungan Rina terbit basis cur+next');
ok(!invRow(32).qris_amount_unique,
  '2 kolom QR sibling dibersihkan (aktif hanya anchor)');
const sibHist = ucs.findQrisHistoryCandidates(150077);
ok(sibHist.length === 1 && sibHist[0].snapshotIds.join(',') === '32' &&
   sibHist[0].snapshotTotal === 150000,
  '2 QR lama sibling tetap kandidat persis snapshot [32], bukan snapshot gabungan');
const planSib = ucs.planCombinedInvoiceSettlement({
  paidAmount: 150077,
  matchedInvoice: { id: 32, amount: 150000, qris_unique_code: 77,
    qris_snapshot_ids: '[32]', qris_snapshot_total: 150000 },
  otherUnpaidInvoices: [{ id: 31, amount: 150000 }] });
ok(planSib.settleOtherIds.length === 0 && !planSib.ambiguous,
  '2 bayar QR lama sibling melunasi Januari saja, cur tidak ikut');
// Anchor lama ditimpa komposisi baru juga tetap hidup.
const oldAnchorAmt = rinaQr.amountUnique;
db.prepare("UPDATE invoices SET status='paid' WHERE id=31").run();
const rinaQr2 = ucs.ensureInvoiceQrisUnique(invRow(32), false);
ok(rinaQr2.baseAmount === 150000 &&
   rinaQr2.amountUnique !== oldAnchorAmt,
  '2 komposisi berubah: nominal QR baru beda dari QR lama');
ok(ucs.findQrisHistoryCandidates(oldAnchorAmt).length === 0,
  '2 snapshot gabungan sebagian lunas bukan kandidat (review)');
db.prepare("UPDATE invoices SET status='unpaid' WHERE id=31").run();
ok(ucs.findQrisHistoryCandidates(oldAnchorAmt).length === 1,
  '2 QR gabungan lama hidup lagi saat snapshot utuh');

/* ---- 3. Kandidat riwayat ikut ambiguitas tepat-satu ---- */
const mergedSame = ucs.mergeQrisHistoryCandidates({
  activeInvoiceCandidates: [{ id: 11, qris_snapshot_ids: '[11,12]' }],
  otherActiveCount: 0,
  historyCandidates: [{ invoiceId: 11, snapshotIds: [11, 12] }] });
ok(mergedSame.totalCandidates === 1,
  '3 riwayat snapshot sama kandidat aktif = satu kandidat');
const mergedAmbig = ucs.mergeQrisHistoryCandidates({
  activeInvoiceCandidates: [{ id: 11, qris_snapshot_ids: '[11,12]' }],
  otherActiveCount: 0,
  historyCandidates: [{ invoiceId: 32, snapshotIds: [32] }] });
ok(mergedAmbig.totalCandidates === 2 && !mergedAmbig.historyOnlyCandidate,
  '3 satu aktif + satu riwayat beda = ambigu, tidak ditebak');
const mergedHistOnly = ucs.mergeQrisHistoryCandidates({
  activeInvoiceCandidates: [], otherActiveCount: 0,
  historyCandidates: [{ invoiceId: 32, snapshotIds: [32] }] });
ok(mergedHistOnly.totalCandidates === 1 &&
   mergedHistOnly.historyOnlyCandidate.invoiceId === 32,
  '3 riwayat saja tepat satu = kandidat QR lama');
const mergedVoucher = ucs.mergeQrisHistoryCandidates({
  activeInvoiceCandidates: [], otherActiveCount: 1,
  historyCandidates: [{ invoiceId: 32, snapshotIds: [32] }] });
ok(mergedVoucher.totalCandidates === 2,
  '3 voucher aktif + riwayat invoice = ambigu');
const app = read('app-customer.js');
ok(!app.includes('if (totalCandidates === 0 &&') &&
   app.includes('mergeQrisHistoryCandidates({'),
  '3 webhook selalu menghitung riwayat, bukan hanya saat 0 kandidat');

/* ---- 4. Nominal akumulasi admin = QR terbit ---- */
const billingSrc = read('services/billingService.js');
ok(billingSrc.includes('uniqueCodeService.qrisBasisMaxIdx()') &&
   billingSrc.includes('qrisBasisIncluded'),
  '4 tampilan admin basis sama QR, baris Feb tidak menampilkan akumulasi');
const basisBudi = ucs.invoiceQrisBasis(1);
ok(basisBudi.total === 300000 && basisBudi.ids.join(',') === '11,12',
  '4 basis Budi cur+next 300000, Feb tidak ikut');
ok(budiQr.amountUnique - budiQr.uniqueCode === basisBudi.total,
  '4 nominal QR terbit = total akumulasi basis + kode');
const ejs = read('views/admin/billing.ejs');
ok(ejs.includes('inv.qrisBasisIncluded !== false') &&
   ejs.includes('inv.accumulatedQrisAmount') &&
   ejs.includes('belum terbit') &&
   ejs.includes('inv.accumulatedQrisCode') &&
   !ejs.includes('inv.accumulatedQrisAmount || inv.qris_amount_unique') &&
   !ejs.includes('String(inv.qris_unique_code)'),
  '4 ejs QRIS hanya nominal QR terbit basis / belum terbit, bukan nominal Feb basi');

/* ---- 5. Satu pembayaran gabungan satu notif per kanal ---- */
const sb1 = soundbox.queueSoundboxEvent({ type: 'invoice',
  title: 'Tagihan gabungan #11', amount: 300001,
  customerName: 'Budi', dedupeKey: 'payment:combined:notif:9001' });
const sb2 = soundbox.queueSoundboxEvent({ type: 'invoice',
  title: 'Tagihan gabungan #11', amount: 300001,
  customerName: 'Budi', dedupeKey: 'payment:combined:notif:9001' });
const sbRows = db.prepare(`SELECT COUNT(*) AS c FROM soundbox_events
  WHERE dedupe_key='payment:combined:notif:9001'`).get();
ok(sb1 === sb2 && Number(sbRows.c) === 1,
  '5 dedupe soundbox ditegakkan: kunci sama satu baris kasir');
ok(app.includes('deferNotify: isCombinedPayment') &&
   app.includes('deferNotify: true') &&
   app.includes('payNotify.notifyPaymentAdmin({') &&
   app.includes('combinedDedupeKey'),
  '5 webhook gabungan: per-invoice ditahan, satu notif admin gabungan');
ok(billingSrc.includes("'payment:combined:' + paidRows") &&
   !billingSrc.includes('for (const pi of summary.paidInvoices) {\n        payNotify.notifyPaymentAdmin'),
  '5 multi-bulan manual: satu notif admin, bukan per bulan');

/* ---- 6. Identik kedua <15 menit event beda = review+log ---- */
const t0 = Date.parse('2026-12-26T08:00:00+07:00');
const fp = require(path.join(root, 'services/moneyAudit32Service.js'))
  .fingerprint(['DANA', 'Saldo DANA bertambah Rp300.001', 300001]);
const c1 = m35.claimEwalletEvent35(db, { eventId: 'evt-1',
  fingerprintValue: fp, amount: 300001, service: 'DANA', nowMs: t0 });
ok(c1.claimed === true, '6 pembayaran pertama terklaim');
m34.finishEwalletEvent(db, c1.key, 'credited',
  { entityType: 'invoice', entityId: 11, nowMs: t0 });
const reviews = () => db.prepare(`SELECT * FROM money_review_queue
  WHERE kind='ewallet_duplicate_possible_second_payment'`).all();
const retrySame = m35.claimEwalletEvent35(db, { eventId: 'evt-1',
  fingerprintValue: fp, amount: 300001, service: 'DANA',
  nowMs: t0 + 5 * 60000 });
ok(retrySame.duplicate === true && !retrySame.review &&
   reviews().length === 0,
  '6 twin retry event sama <15 menit duplicate biasa');
const secondDistinct = m35.claimEwalletEvent35(db, { eventId: 'evt-2',
  fingerprintValue: fp, amount: 300001, service: 'DANA',
  nowMs: t0 + 6 * 60000 });
ok(secondDistinct.claimed === false && secondDistinct.review === true &&
   secondDistinct.logDuplicate === true && reviews().length === 1,
  '6 identik kedua <15 menit event beda masuk review+log, tidak auto-kredit');
ok(app.includes('VALUES (?, ?, ?, 1, ?, ?, ?)') &&
   app.includes('event_id baru = baris log sendiri') ||
   app.includes('Event_id baru = baris log sendiri'),
  '6 handler menulis baris log ber-event_id baru');

/* ---- 7. Gateway per-invoice tidak melompati tunggakan ---- */
const cust = { name: 'Budi', phone: '081200000001' };
for (const [label, fn] of [
  ['Tripay', paymentSvc.createTripayTransaction],
  ['Midtrans', paymentSvc.createMidtransTransaction],
  ['Xendit', paymentSvc.createXenditTransaction],
  ['Duitku', paymentSvc.createDuitkuTransaction]]) {
  const before = gatewayCalls.length;
  await assert.rejects(
    fn(invRow(12), cust, 'QRIS', 'https://example.test',
      { orderPrefix: 'INV' }),
    /gabungan|melompati/, label + ' Januari sendirian ditolak');
  ok(gatewayCalls.length === before,
    '7 ' + label + ' Januari melompati cur: order tidak dibuat');
  await assert.rejects(
    fn(invRow(13), cust, 'QRIS', 'https://example.test',
      { orderPrefix: 'INV' }),
    (e) => { assert.match(e.message, /belum masuk basis bayar-dulu/); return true; },
    label + ' Feb ditolak');
  ok(gatewayCalls.length === before,
    '7 ' + label + ' Februari sendirian: order tidak dibuat');
}
// Basis tunggal sah tetap jalan (Dedi cur saja, Sari next saja
// sesudah Feb-nya tidak ikut basis).
const dedi = await paymentSvc.createTripayTransaction(
  invRow(41), { name: 'Dedi', phone: '081200000004' }, 'QRIS',
  'https://example.test', { orderPrefix: 'INV' });
ok(dedi.success === true && gatewayCalls.length > 0,
  '7 gateway basis tunggal tetap bisa dibuat');
// Voucher/topup prefix lain tidak disentuh guard invoice.
const voc = await paymentSvc.createTripayTransaction(
  { id: 99, amount: 10000, item_name: 'Voucher' },
  { name: 'Pembeli', phone: '081200000009' }, 'QRIS',
  'https://example.test', { orderPrefix: 'VOUCHER' });
ok(voc.success === true, '7 gateway voucher tidak kena guard tagihan');
const portal = read('routes/customerPortal.js');
ok((portal.match(/gatewayInvoiceBasisGuard\(inv\.id\)/g) || []).length >= 2 &&
   api.includes('gatewayInvoiceBasisGuard(inv.id)') &&
   app.includes('gatewayInvoiceBasisGuard(inv.id)'),
  '7 reuse link aktif portal/API/quick-qris kena guard basis');

console.log(`\n${n} lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
