'use strict';
/* Anomali bayar B 2026-12-26 — fixture saja, tanpa bayar live:
   1. Refund gateway mendahului lunas tidak terkunci duplicate.
   2. Parser DANA 'saldo bertambah/masuk Rp...' terbaca; gagal
      parse yang tampak uang masuk -> Money Review/alert.
   3. Xendit callback token kosong -> gateway belum terkonfigurasi
      (link tidak dibuat).
   4. QRIS statis sah bisa diganti panel/upload/API (validasi
      payload/CRC satu validator); CRC rusak ditolak.
   5. Nominal unik karantina 3 hari sesudah kedaluwarsa agar QR
      lama tidak mengkredit orang lain.
   6. Dedupe sidik jari 24 jam: pembayaran sah kedua yang identik
      masuk Money Review, bukan blokir diam-diam.
   7. Topup seller auto-approve notifikasi: label/log jujur.
   8. ID ketat jalur uang menolak '1e2'/true/[1].
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/anomali-bayar-b-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function freshDb() {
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
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, balance INTEGER DEFAULT 0);
    CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, balance INTEGER DEFAULT 0);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER, amount INTEGER,
      status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER, qris_amount_unique INTEGER,
      qris_assigned_at TEXT, payment_expires_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
      amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
      payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
      payment_reference TEXT DEFAULT '', payment_payload TEXT,
      qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
      payment_expires_at TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
      proof_hash TEXT DEFAULT '', paid_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
      amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
      payment_order_id TEXT DEFAULT '', payment_payload TEXT,
      qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
      payment_expires_at TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
      proof_hash TEXT DEFAULT '', paid_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, profile_name TEXT,
      price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
      payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
      payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
      qris_assigned_at TEXT, payment_expires_at TEXT, voucher_code TEXT DEFAULT '',
      router_id INTEGER, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
      proof_hash TEXT DEFAULT '', paid_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, donor_name TEXT,
      donor_phone TEXT DEFAULT '', amount INTEGER, qris_unique_code INTEGER,
      qris_amount_unique INTEGER, status TEXT DEFAULT 'pending',
      created_at TEXT, updated_at TEXT);
    CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER, type TEXT, router_id INTEGER, profile_name TEXT,
      voucher_code TEXT, amount_invoice INTEGER DEFAULT 0,
      amount_buy INTEGER DEFAULT 0, amount_sell INTEGER DEFAULT 0,
      fee INTEGER DEFAULT 0, balance_before INTEGER, balance_after INTEGER,
      note TEXT DEFAULT '', source TEXT DEFAULT '', created_at TEXT);
    INSERT INTO agents (id, name, balance) VALUES (1, 'Seller Uji', 0);
    INSERT INTO customers (id, name, balance) VALUES (1, 'Pelanggan Uji', 0);
  `);
  return db;
}
const db = freshDb();
const auditLog = [];
const alerts = [];

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return { getSetting: (k, fb) => fb, getSettingsWithCache: () => ({}) };
  }
  if (/(^|\/)billingService$/.test(request)) {
    return { withDeferredPaidEffects: (fn) => fn(),
      markAsPaid: () => ({ changes: 1 }), markAsUnpaid: () => ({ changes: 1 }) };
  }
  if (/(^|\/)auditTrailService$/.test(request)) {
    return { logAuditTrail: (e) => { auditLog.push(e); return true; } };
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

test('1 refund mendahului lunas: review dulu, sesudah lunas reversal jalan, lalu duplicate', () => {
  const reversal = require('../services/moneyReversalService');
  db.prepare(`INSERT INTO agent_topup_requests
    (id, agent_id, amount, status, payment_gateway, payment_order_id)
    VALUES (1, 1, 50000, 'pending', 'tripay', 'AGTOP-1')`).run();
  const early = reversal.reverseGatewayPayment(db, {
    kind: 'agent_topup', entityId: 1, orderId: 'AGTOP-1',
    amount: 50000, gateway: 'tripay', reason: 'refund fixture' });
  assert.equal(early.review, true);
  assert.equal(early.changes, 0);
  assert.equal(db.prepare('SELECT status FROM money_reversals').get().status, 'review');
  // Callback lunas menyusul: saldo terkredit.
  db.prepare("UPDATE agent_topup_requests SET status='paid' WHERE id=1").run();
  db.prepare('UPDATE agents SET balance=50000 WHERE id=1').run();
  // Refund dikirim ulang: TIDAK terkunci duplicate.
  const again = reversal.reverseGatewayPayment(db, {
    kind: 'agent_topup', entityId: 1, orderId: 'AGTOP-1',
    amount: 50000, gateway: 'tripay', reason: 'refund fixture' });
  assert.equal(again.duplicate, false);
  assert.equal(again.changes, 1);
  assert.equal(db.prepare('SELECT status FROM agent_topup_requests WHERE id=1').get().status,
    'refunded');
  assert.equal(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance, 0);
  assert.equal(db.prepare('SELECT status FROM money_reversals').get().status, 'done');
  // Antrean review mendahului-lunas ikut selesai.
  assert.equal(db.prepare(`SELECT status FROM money_review_queue
    WHERE dedupe_key='refund-review:agent_topup:1:not-paid'`).get().status, 'resolved');
  const third = reversal.reverseGatewayPayment(db, {
    kind: 'agent_topup', entityId: 1, orderId: 'AGTOP-1',
    amount: 50000, gateway: 'tripay', reason: 'refund fixture' });
  assert.equal(third.duplicate, true, 'sesudah done barulah duplicate');
  assert.equal(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance, 0);
});

test('2 parser DANA saldo bertambah/masuk terbaca; gagal parse masuk review+alert', () => {
  assert.equal(core.parseIncomingEwalletAmount(
    'DANA: Saldo bertambah Rp50.123 dari QRIS. Saldo akhir Rp200.000'), 50123);
  assert.equal(core.parseIncomingEwalletAmount(
    'Saldo DANA kamu masuk Rp 75.500'), 75500);
  assert.equal(core.parseIncomingEwalletAmount(
    'Saldo masuk sebesar Rp100.000,00. Sisa saldo Rp300.000'), 100000);
  assert.equal(core.parseIncomingEwalletAmount('Saldo akhir Rp200.000'), null,
    'saldo akhir saja bukan nominal masuk');
  // Format tampak masuk tetapi nominal rusak -> review, bukan diam.
  const rusak = 'DANA: Saldo bertambah Rp50.123,75 dari QRIS';
  assert.equal(core.parseIncomingEwalletAmount(rusak), null);
  assert.equal(core.looksLikeIncomingEwalletNotification(rusak), true);
  assert.equal(core.looksLikeIncomingEwalletNotification(
    'Promo: saldo bertambah Rp50.000 bila klaim voucher'), true,
    'promo disaring pemanggil sebelum titik ini');
  assert.equal(core.looksLikeIncomingEwalletNotification(
    'Pembayaran gagal, saldo tidak cukup Rp50.000'), false);
  const before = alerts.length;
  const q = core.queueReviewAndAlert(db, {
    kind: 'ewallet_unparsed_incoming',
    reason: 'fixture gagal parse tampak uang masuk',
    dedupeKey: 'ewallet-unparsed:' + core.fingerprint(['DANA', rusak]) });
  assert.equal(q.queued, true);
  assert.equal(alerts.length, before + 1, 'alert admin terkirim');
  assert.match(read('app-customer.js'),
    /looksLikeIncomingEwalletNotification\(rawText\)[\s\S]{0,400}ewallet_unparsed_incoming/,
    'webhook mengantre review saat gagal parse uang masuk');
});

test('3 Xendit callback token kosong: belum terkonfigurasi, link tidak dibuat', () => {
  const paymentSvc = require('../services/paymentService');
  const base = { xendit_enabled: true, xendit_api_key: 'xnd_public_fixture' };
  assert.equal(paymentSvc.isGatewayConfigured(base, 'xendit'), false,
    'tanpa callback token = belum terkonfigurasi');
  assert.equal(paymentSvc.isGatewayConfigured(
    { ...base, xendit_callback_token: '   ' }, 'xendit'), false);
  assert.equal(paymentSvc.isGatewayConfigured(
    { ...base, xendit_callback_token: 'token-fixture' }, 'xendit'), true);
  assert.equal(paymentSvc.resolveConfiguredGateway(
    { ...base, default_gateway: 'xendit' }), null,
    'resolver tidak memilih Xendit tanpa callback token');
  for (const rel of ['routes/customerPortal.js', 'routes/agentPortal.js']) {
    assert.match(read(rel),
      /xendit_api_key \|\| ''\)\.trim\(\) &&\s*\n?\s*String\(settings\.xendit_callback_token/,
      rel + ' salinan lokal ikut mensyaratkan callback token');
  }
});

test('4 QRIS statis sah lolos validator panel/upload/API; CRC rusak ditolak', () => {
  const qrisUtil = require('../utils/qrisUtil');
  const tlv = (tag, val) => tag + String(val.length).padStart(2, '0') + val;
  const merchant = tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', 'ID1020048396748');
  const body = tlv('00', '01') + tlv('01', '11') + tlv('26', merchant) +
    tlv('52', '5411') + tlv('53', '360') + tlv('58', 'ID') +
    tlv('59', 'GOBES NET') + tlv('60', 'TASIKMALAYA') + '6304';
  const crc = qrisUtil.crc16CcittFalse(body).toString(16).toUpperCase().padStart(4, '0');
  const payload = body + crc;
  assert.equal(qrisUtil.validateQrisPayload(payload), payload);
  assert.equal(qrisUtil.validateQrisPayload('  ' + payload + '\n'), payload);
  const rusak = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
  assert.equal(qrisUtil.validateQrisPayload(rusak), '', 'CRC rusak ditolak');
  const tanpaMerchant = tlv('00', '01') + tlv('01', '11') +
    tlv('53', '360') + tlv('58', 'ID') + '6304';
  const crc2 = qrisUtil.crc16CcittFalse(tanpaMerchant)
    .toString(16).toUpperCase().padStart(4, '0');
  assert.equal(qrisUtil.validateQrisPayload(tanpaMerchant + crc2), '',
    'tanpa akun merchant ditolak walau CRC cocok');
  assert.equal(qrisUtil.validateQrisPayload('bukan qris'), '');
  // Panel + upload memakai validQrisPayload->validator bersama;
  // API memakai validator yang sama (bukan perbandingan rusak).
  assert.match(read('routes/adminPortal.js'),
    /function validQrisPayload\(raw\) \{[\s\S]{0,300}qrisUtil\.validateQrisPayload\(raw\)/);
  assert.match(read('routes/customerAPI.js'),
    /qrisUtil\.validateQrisPayload\(updates\.qris_static_payload\)/);
  assert.doesNotMatch(read('routes/adminPortal.js'), /tlv\['00'\]/);
  assert.doesNotMatch(read('routes/customerAPI.js'), /tlv\['00'\]/);
});

test('5 nominal unik karantina sesudah kedaluwarsa: QR lama tidak kredit orang lain', () => {
  const unique = require('../services/uniqueCodeService');
  const nowMs = Date.parse('2026-12-26T08:00:00+07:00');
  db.prepare(`INSERT INTO public_voucher_orders
    (id, profile_name, price, status, qris_unique_code, qris_amount_unique,
     created_at, updated_at)
    VALUES (10, 'Paket Uji', 50000, 'expired', 123, 50123,
     '2026-12-25 05:00:00', '2026-12-25 08:00:00')`).run();
  assert.equal(unique.isUniqueAmountQuarantined(50123, { nowMs }), true);
  assert.equal(unique.isQrisAmountAvailable(50123, { nowMs }), false,
    'nominal karantina tidak tersedia untuk orang lain');
  const alloc = unique.allocateUniqueCode(50000, {
    preferredCode: 123, randomize: false, skipCleanup: true, nowMs });
  assert.notEqual(alloc.amountUnique, 50123,
    'alokasi baru menghindari nominal QR lama');
  const lewat = nowMs + unique.UNIQUE_AMOUNT_QUARANTINE_MS + 3600000;
  assert.equal(unique.isUniqueAmountQuarantined(50123, { nowMs: lewat }), false,
    'sesudah karantina nominal boleh dipakai lagi');
  assert.equal(unique.isQrisAmountAvailable(50123, { nowMs: lewat }), true);
});

test('6 dedupe 24 jam: identik kedua masuk Money Review, bukan blokir diam', () => {
  const t0 = Date.parse('2026-12-26T08:00:00+07:00');
  const c1 = m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-identik', amount: 50123, service: 'DANA', nowMs: t0 });
  assert.equal(c1.claimed, true);
  m34.finishEwalletEvent(db, c1.key, 'credited',
    { entityType: 'invoice', entityId: 7, nowMs: t0 });
  const c2 = m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-identik', amount: 50123, service: 'DANA',
    nowMs: t0 + 3600000 });
  assert.equal(c2.claimed, false, 'tidak dikredit otomatis dua kali');
  assert.equal(c2.review, true, 'tetapi masuk review, bukan duplicate diam');
  assert.equal(c2.duplicate, false);
  const rows = db.prepare(`SELECT * FROM money_review_queue
    WHERE kind='ewallet_duplicate_possible_second_payment'`).all();
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].amount), 50123);
  // Kirim ulang lagi tidak menumpuk review/alert.
  const alertCount = alerts.length;
  m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-identik', amount: 50123, service: 'DANA',
    nowMs: t0 + 7200000 });
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM money_review_queue
    WHERE kind='ewallet_duplicate_possible_second_payment'`).get().c, 1);
  assert.equal(alerts.length, alertCount);
  // Sesudah jendela 24 jam, teks identik sah boleh diproses lagi.
  const c3 = m35.claimEwalletEvent35(db, {
    fingerprintValue: 'fp-identik', amount: 50123, service: 'DANA',
    nowMs: t0 + 25 * 3600000 });
  assert.equal(c3.claimed, true);
});

test('7 topup seller auto-approve notifikasi: label dan log jujur', () => {
  const reversal = require('../services/moneyReversalService');
  db.prepare(`INSERT INTO agent_topup_requests
    (id, agent_id, amount, status, payment_gateway, payment_payload,
     qris_unique_code, qris_amount_unique)
    VALUES (2, 1, 50000, 'pending', 'manual',
     '{"unique_code":123,"total_amount":50123,"manual_verification":true}',
     123, 50123)`).run();
  const out = reversal.decideManualPayment(db, {
    entityType: 'agent_topup', entityId: 2, decision: 'approve',
    actor: { type: 'ewallet', name: 'E-Wallet DANA' } });
  assert.equal(out.ewalletAuto, true);
  assert.match(out.approvalLabel, /otomatis/i);
  assert.equal(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance, 50123);
  const tx = db.prepare(`SELECT note, source FROM agent_transactions
    WHERE agent_id=1 ORDER BY id DESC LIMIT 1`).get();
  assert.match(tx.note, /disetujui otomatis dari notifikasi e-wallet/i);
  assert.doesNotMatch(tx.note, /manual terverifikasi/i);
  assert.equal(tx.source, 'ewallet_auto');
  assert.ok(auditLog.some((e) => e.action === 'EWALLET_AUTO_TOPUP_APPROVE'),
    'audit log menyebut auto-approve, bukan manual');
  for (const rel of ['routes/agentPortal.js', 'routes/customerAPI.js']) {
    const src = read(rel);
    assert.match(src, /saldo masuk OTOMATIS bila notifikasi e-wallet cocok persis/,
      rel + ' label pembuatan jujur');
    assert.doesNotMatch(src, /tidak otomatis|tidak masuk otomatis/,
      rel + ' tidak lagi mengklaim manual saja');
  }
});

test('8 ID ketat jalur uang menolak 1e2/true/[1]', () => {
  const { strictPositiveId44 } = require('../utils/moneyStatus');
  for (const bad of ['1e2', true, [1], ' 1e2 ', 1.5, '01', '', null]) {
    assert.equal(strictPositiveId44(bad), null, JSON.stringify(bad));
  }
  assert.equal(strictPositiveId44(100), 100);
  assert.equal(strictPositiveId44('100'), 100);
  const m33 = require('../services/moneyAudit33Service');
  const unique = require('../services/uniqueCodeService');
  const balBefore = db.prepare('SELECT balance FROM agents WHERE id=1').get().balance;
  for (const bad of ['1e2', true, [1]]) {
    assert.throws(() => m33.creditGatewayTopup(db, {
      kind: 'agent_topup', requestId: bad, creditAmount: 50000 }),
      /ID topup tidak valid/);
    assert.throws(() => m34.creditBalanceWithDebtOffset(db, {
      ownerType: 'agent', ownerId: bad, amount: 50000 }),
      /ID pemilik saldo tidak valid/);
    assert.throws(() => m33.settleDebt(db, { debtId: bad, actor: 'Admin' }),
      /ID hutang tidak valid/);
    assert.throws(() => unique.ensureVoucherOrderQrisUnique({ id: bad }),
      /Order ID tidak valid/);
    assert.throws(() => unique.ensureInvoiceQrisUnique({ id: bad }),
      /Invoice ID tidak valid/);
    assert.throws(() => unique.ensureTopupQrisUnique({ id: bad }),
      /Top-up ID tidak valid/);
  }
  assert.equal(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance,
    balBefore, 'ID rusak tidak mengubah saldo');
});
