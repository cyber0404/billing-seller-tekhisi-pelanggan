'use strict';
/* Rombak metode pembayaran AliJaya: fixture saja, tanpa
   bayar/BC/isolir/WA live. Jalankan:
   node tests/rombak-alijaya-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-28 09:00:00');
db.exec(`
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT DEFAULT 'active');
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
INSERT INTO customers (id, name) VALUES (1, 'Budi'), (2, 'Sari');
-- Budi: Des + Jan belum bayar (bayar dulu, BC28 Des menagih Jan)
INSERT INTO invoices (id, customer_id, period_month, period_year, amount)
  VALUES (11, 1, 12, 2026, 150000), (12, 1, 1, 2027, 150000);
-- Sari: Jan saja
INSERT INTO invoices (id, customer_id, period_month, period_year, amount)
  VALUES (21, 2, 1, 2027, 150000);
`);
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  return origLoad.apply(this, arguments);
};
const ucs = require(path.join(root, 'services/uniqueCodeService.js'));
Module._load = origLoad;

/* BC28 Des: QR gabungan Des+Jan diterbitkan (campaign Des). */
const invDes = db.prepare('SELECT * FROM invoices WHERE id=11').get();
const bcQr = ucs.ensureInvoiceQrisUnique(invDes, false,
  { campaign: { year: 2026, month: 12 } });
ok(bcQr.baseAmount === 300000, 'BC28 basis Des+Jan 300000');
ok(bcQr.snapshotIds.join(',') === '11,12', 'snapshot BC 11,12');

/* Portal dibuka sesudah BC: nominal aktif boleh berubah,
   tetapi QR BC lama tetap tercatat riwayat dan cocok. */
const invJan = db.prepare('SELECT * FROM invoices WHERE id=12').get();
// Paksa alokasi ulang basis portal (Des saja terbukti beda):
db.prepare("UPDATE invoices SET status='paid' WHERE id=11").run();
const histAfterPartial = ucs.findQrisHistoryCandidates(bcQr.amountUnique);
ok(histAfterPartial.length === 0,
  'snapshot sebagian lunas = bukan kandidat (review, tidak ditebak)');
db.prepare("UPDATE invoices SET status='unpaid' WHERE id=11").run();
const hist = ucs.findQrisHistoryCandidates(bcQr.amountUnique);
ok(hist.length === 1 && hist[0].snapshotIds.join(',') === '11,12',
  'QR BC lama tetap kandidat snapshot utuh');

/* Nominal riwayat tidak diberikan ke pelanggan lain. */
ok(ucs.isQrisAmountAvailable(bcQr.amountUnique,
  { excludeInvoiceId: 21 }) === false,
  'nominal QR lama Budi tidak bebas untuk Sari');
const sariQr = ucs.ensureInvoiceQrisUnique(
  db.prepare('SELECT * FROM invoices WHERE id=21').get(), false,
  { campaign: { year: 2026, month: 12 } });
ok(sariQr.amountUnique !== bcQr.amountUnique,
  'QR Sari nominal beda dari QR Budi');

/* Riwayat kedaluwarsa tidak jadi kandidat. */
ok(ucs.findQrisHistoryCandidates(bcQr.amountUnique,
  { nowMs: Date.now() + 46 * 24 * 3600 * 1000 }).length === 0,
  'riwayat lewat 45 hari kedaluwarsa');

/* APK AliJaya: whitelist tanpa kata kunci, identitas per waktu. */
const kt = fs.readFileSync(path.join(root,
  'android-app/app/src/main/java/net/gobes/billing/service/PaymentNotificationListenerService.kt'), 'utf8');
ok(kt.includes('if (!isWhitelisted && !containsFinancialKeywords) return'),
  'APK whitelist diteruskan tanpa cek kata kunci');
ok(!kt.includes('Keyword pembayaran masuk wajib untuk semua jalur'),
  'gerbang kata kunci semua jalur dibuang');
const policy = fs.readFileSync(path.join(root,
  'android-app/app/src/main/java/net/gobes/billing/service/PaymentGatewayPolicy.kt'), 'utf8');
ok(kt.includes('PaymentGatewayPolicy.eventId(') &&
   kt.includes('pkgName, normalizedContent, amountValue, postTime0,') &&
   kt.includes('sbn.key'),
  'event_id APK per postTime+key notifikasi (pembayaran identik kedua berangkat)');
ok(policy.includes('amountValue + "|" + postTime + "|" + notificationKey'),
  'eventId policy gabung nominal+postTime+notificationKey');

/* Server: QR lama dicek riwayat, dedupe satu jendela pendek. */
const app = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
ok(app.includes('findQrisHistoryCandidates(amount)'),
  'webhook mencocokkan QR lama riwayat');
const m35 = fs.readFileSync(path.join(root, 'services/moneyAudit35Service.js'), 'utf8');
ok(m35.includes('nowMs - creditedAt < 15 * 60 * 1000'),
  'dedupe retry pendek 15 menit, sesudahnya review');
ok(m35.includes('fingerprint = ? AND claim_key != ?'),
  'pembayaran identik kunci lain masuk review');

/* BC tidak sebelum waktunya: 26/27 Des tidak due, 28 due. */
const sched = require(path.join(root, 'utils/isolirSchedule.js'));
const at = (d) => new Date(2026, 11, d, 9, 0, 0);
ok(sched.broadcastDue(at(26), new Set()).due === false, '26 Des BC tidak jalan');
ok(sched.broadcastDue(at(27), new Set()).due === false, '27 Des BC tidak jalan');
const d28 = sched.broadcastDue(at(28), new Set());
ok(d28.due === true && d28.key === 'gobesnet_broadcast_2026-12',
  '28 Des BC campaign Des (isi Januari) jalan');
ok(sched.postpaidIsolationDue({ now: new Date(2027, 0, 1, 12),
  isolateDay: 2, fallbackDay: 2, unpaidCount: 1 }) === false,
  'isolir tidak sebelum tanggal pelanggan');
ok(sched.postpaidIsolationDue({ now: new Date(2027, 0, 2, 12),
  isolateDay: 2, fallbackDay: 2, unpaidCount: 1 }) === true,
  'isolir tepat tanggal pelanggan');

ok(sched.blockingUnpaidInvoices({ now: new Date(2027, 0, 5, 12),
  isolateDay: 20, fallbackDay: 2,
  invoices: [{ period_month: 1, period_year: 2027 }] }).length === 0,
  'buka isolir tidak tertahan bulan berjalan sebelum tanggal isolir');
ok(sched.blockingUnpaidInvoices({ now: new Date(2027, 0, 20, 12),
  isolateDay: 20, fallbackDay: 2,
  invoices: [{ period_month: 1, period_year: 2027 }] }).length === 1,
  'buka isolir tertahan tepat tanggal isolir');
ok(sched.blockingUnpaidInvoices({ now: new Date(2026, 11, 28, 9),
  isolateDay: 2, fallbackDay: 2,
  invoices: [{ period_month: 1, period_year: 2027 }] }).length === 0,
  'tagihan bulan depan tidak menahan buka isolir');

console.log(`\n${n} lulus`);
