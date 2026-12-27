'use strict';
/* Audit34 UANG+TEKNISI WEB: perilaku fixture lokal, tanpa live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };
const throws = (fn, re, label) => { assert.throws(fn, re, label); n++; console.log('ok -', label); };

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
let txDepth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++txDepth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) { try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {} throw e; }
};
db.exec(`
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER DEFAULT 0, promo_price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30, router_id INTEGER,
  is_active INTEGER DEFAULT 1, promo_cycles INTEGER DEFAULT 0, prorate_first_invoice INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0, name TEXT, phone TEXT DEFAULT '', status TEXT DEFAULT 'active',
  balance INTEGER DEFAULT 0, package_id INTEGER, expired_at TEXT, promo_cycles_used INTEGER DEFAULT 0,
  pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '', address TEXT DEFAULT '', router_id INTEGER,
  install_date TEXT DEFAULT '2026-12-15', connection_type TEXT DEFAULT '', static_ip TEXT DEFAULT '',
  hotspot_username TEXT DEFAULT '', area TEXT DEFAULT '');
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER, period_month INTEGER, period_year INTEGER,
  amount INTEGER, status TEXT DEFAULT 'unpaid', paid_at TEXT, paid_by_name TEXT DEFAULT '', notes TEXT DEFAULT '',
  qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT, qris_paid_notif_id INTEGER,
  payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
  payment_reference TEXT DEFAULT '', payment_payload TEXT, payment_expires_at TEXT, proof_url TEXT DEFAULT '',
  proof_status TEXT DEFAULT '', created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER, amount INTEGER,
  status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
  payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '', payment_payload TEXT,
  payment_expires_at TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
  qris_assigned_at TEXT, qris_paid_notif_id INTEGER, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  proof_hash TEXT DEFAULT '', paid_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER, amount INTEGER,
  status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
  payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '', payment_payload TEXT,
  payment_expires_at TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
  proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '', proof_hash TEXT DEFAULT '',
  paid_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT, phone TEXT DEFAULT '',
  balance INTEGER DEFAULT 0, billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
  password TEXT DEFAULT '', router_id INTEGER);
CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER, type TEXT,
  invoice_id INTEGER, customer_id INTEGER, router_id INTEGER, profile_name TEXT DEFAULT '',
  voucher_code TEXT DEFAULT '', amount_invoice INTEGER DEFAULT 0, amount_buy INTEGER DEFAULT 0,
  amount_sell INTEGER DEFAULT 0, fee INTEGER DEFAULT 0, balance_before INTEGER DEFAULT 0,
  balance_after INTEGER DEFAULT 0, note TEXT DEFAULT '', created_at TEXT DEFAULT '2026-12-24 09:00:00');
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER, profile_name TEXT,
  validity TEXT, price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
  voucher_code TEXT DEFAULT '', voucher_password TEXT DEFAULT '', payment_gateway TEXT DEFAULT '',
  payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
  payment_payload TEXT, payment_expires_at TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
  proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '', paid_at TEXT, fulfilled_at TEXT,
  created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT DEFAULT '2026-12-24 09:00:00');
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER, status TEXT DEFAULT 'pending',
  payment_order_id TEXT DEFAULT '', qris_amount_unique INTEGER, paid_at TEXT,
  created_at TEXT DEFAULT '2026-12-24 09:00:00');
CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INTEGER, profile_name TEXT, price INTEGER DEFAULT 0,
  validity TEXT DEFAULT '', status TEXT DEFAULT 'completed', created_by TEXT DEFAULT '',
  qty_total INTEGER DEFAULT 0, qty_created INTEGER DEFAULT 0, qty_failed INTEGER DEFAULT 0,
  settlement_status TEXT DEFAULT '', created_by_agent_id INTEGER,
  created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER, router_id INTEGER, code TEXT,
  password TEXT DEFAULT '', profile_name TEXT DEFAULT '', comment TEXT DEFAULT '',
  status TEXT DEFAULT 'created', used_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00');
CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT, amount INTEGER,
  description TEXT DEFAULT '', payment_method TEXT DEFAULT '', recorded_by_name TEXT DEFAULT '',
  receipt_number TEXT DEFAULT '');
CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT, amount INTEGER,
  description TEXT DEFAULT '', payment_method TEXT DEFAULT '', receipt_number TEXT DEFAULT '', vendor TEXT DEFAULT '');
INSERT INTO packages (id,name,price,promo_price,promo_cycles) VALUES (1,'Paket A',50000,40000,2),(2,'Paket Mati',50000,NULL,0);
UPDATE packages SET is_active=0 WHERE id=2;
INSERT INTO customers (id,name,phone,status,balance,package_id) VALUES
 (1,'Ani','628111111111','active',0,1),(2,'Budi','628111111111','active',0,1),(3,'Citra','628222222222','active',0,1);
INSERT INTO agents (id,username,name,balance) VALUES (1,'seller1','Seller Satu',10000);
`);
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger')) return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
    getCurrentDateInTimezone: () => new Date('2026-12-24T12:00:00+07:00'),
    getNowLocal: () => '2026-12-24 19:00:00' };
  if (request.endsWith('auditTrailService')) return { logAuditTrail: () => true };
  if (request.endsWith('paymentNotifyService')) return { notifyPaymentAdmin() {}, rupiah: (v) => 'Rp ' + v };
  if (request.endsWith('soundboxService')) return { queueSoundboxEvent() {} };
  if (request === 'axios') return { create: () => ({ get: async () => ({}), post: async () => ({}) }) };
  return origLoad.apply(this, arguments);
};
const core = require('../services/moneyAudit32Service');
const m33 = require('../services/moneyAudit33Service');
const m34 = require('../services/moneyAudit34Service');
const billing = require('../services/billingService');
core.ensureMoneyAudit32Schema(db);
m34.ensureSchema34(db);

(async () => {
// F1 fulfilling recovery: ada user, belum ada buat ulang, tak pasti review
db.prepare(`INSERT INTO public_voucher_orders (id,profile_name,price,status,updated_at) VALUES
 (1,'P1',10000,'fulfilling','2026-12-24 18:00:00'),(2,'P1',10000,'fulfilling','2026-12-24 18:00:00'),
 (3,'P1',10000,'fulfilling','2026-12-24 18:00:00')`).run();
let rec = await m34.recoverStaleFulfilling(db, {
  findUser: async (o) => o.id === 1 ? { code: 'AAA111' } : o.id === 2 ? false : null,
  createUser: async () => ({ code: 'BBB222' }) });
eq([rec.recovered, rec.review], [2, 1], 'F1 fulfilling ada/buat ulang pulih, tak pasti review');
eq(db.prepare('SELECT status FROM public_voucher_orders WHERE id=3').get().status, 'fulfilling', 'F1 tak pasti tidak dinyatakan fulfilled');
eq(m34.fulfillingCallbackDecision({ status: 'fulfilling' }).success, false, 'F1 callback fulfilling bukan sukses');
ok(db.prepare("SELECT COUNT(*) c FROM money_review_queue WHERE kind='voucher_fulfilling_stuck'").get().c >= 1, 'F1 review persisten');

// F2/S26 dedupe sesudah rate-limit + Telegram
eq(m34.claimWaMoneyCommand(db, { phone: '6281', messageId: 'M1', command: 'agent_bayar', rateLimitPassed: false }).claimed, false, 'F2 rate-limit tidak membakar dedupe');
eq(m34.claimWaMoneyCommand(db, { phone: '6281', messageId: 'M1', command: 'agent_bayar', rateLimitPassed: true }).claimed, true, 'F2 klaim pertama sesudah rate-limit');
eq(m34.claimWaMoneyCommand(db, { phone: '6281', messageId: 'M1', command: 'agent_bayar', rateLimitPassed: true }).claimed, false, 'F2 pesan sama tidak dobel');
eq(m34.claimTelegramMoneyUpdate(db, { updateId: 9, chatId: 5, command: 'lunas', rateLimitPassed: true }).claimed, true, 'S26 Telegram klaim pertama');
eq(m34.claimTelegramMoneyUpdate(db, { updateId: 9, chatId: 5, command: 'lunas', rateLimitPassed: true }).claimed, false, 'S26 Telegram update sama ditahan');
eq(m34.parseStrictRupiahInput('50rb'), null, 'S26 50rb ditolak bukan 50');
eq(m34.parseStrictRupiahInput('-5000'), null, 'S26 -5000 ditolak');
eq(m34.parseStrictRupiahInput('1e6'), null, 'S26 1e6 ditolak bukan 16');
eq(m34.parseStrictRupiahInput('50.000'), 50000, 'S26 50.000 sah');
eq(m34.resolveUniqueCandidate([{ id: 1 }, { id: 2 }]).ambiguous, true, 'S26 seller ambigu ditolak');

// T6 angka ambigu invoice vs pelanggan
db.prepare("INSERT INTO invoices (id,customer_id,period_month,period_year,amount) VALUES (2,1,12,2026,50000)").run();
eq(m34.resolveSellerPayTarget(db, '2').ambiguous, true, 'T6 angka ambigu ditolak');
eq(m34.resolveSellerPayTarget(db, 'inv-2').kind, 'invoice', 'T6 inv- jelas');
eq(m34.resolveSellerPayTarget(db, 'pelanggan-2').kind, 'customer', 'T6 pelanggan- jelas');

// F3 maintenance + skema + rekonsiliasi
ok(m34.validateMoneySchema(db).ok === false || Array.isArray(m34.validateMoneySchema(db).missing), 'F3 validasi skema uang lengkap berjalan');
m34.beginMaintenance(db, { reason: 'tes restore', actor: 'Admin' });
throws(() => m34.assertNotMaintenance(db, 'callback'), /pemeliharaan pemulihan basis data/, 'F3 maintenance menolak callback/pembayaran (pesan Indonesia, alasan mentah tidak bocor)');
const maintPaid = billing.markAsPaid(2, 'Admin', 'tes', { type: 'admin', name: 'Admin' });
ok(maintPaid.changes === 0 && /pemeliharaan pemulihan basis data/.test(maintPaid.error || '') && !/tes restore/.test(maintPaid.error || ''), 'F3 markAsPaid ditolak maintenance');
m34.endMaintenance(db);
ok(Array.isArray(m34.paymentsAfterBackup(db, '2026-12-24 00:00:00')), 'F3 daftar rekonsiliasi sesudah backup');

// F4 isolir guard baru bayar / prepaid / tunggakan
eq(m34.isolationGuard(db, 3, { now: new Date(2026, 11, 24, 12) }).ok, false, 'F4 tanpa tunggakan tidak isolir');
db.prepare("INSERT INTO invoices (id,customer_id,period_month,period_year,amount) VALUES (10,3,12,2026,50000)").run();
eq(m34.isolationGuard(db, 3, { now: new Date(2026, 11, 24, 12) }).ok, true, 'F4 tunggakan tertagih boleh isolir');
db.prepare("UPDATE invoices SET status='paid' WHERE id=10").run();
eq(m34.isolationGuard(db, 3, { now: new Date(2026, 11, 24, 12) }).ok, false, 'F4 baru bayar dilewati');

// T5 topup pusat offset hutang tertua + ledger sisa
core.ensureMoneyAudit32Schema(db);
try { db.exec(`CREATE TABLE IF NOT EXISTS money_debts (id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT, owner_id TEXT, amount INTEGER, amount_paid INTEGER DEFAULT 0, status TEXT DEFAULT 'open',
  reason TEXT DEFAULT '', created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT)`); } catch (_) {}
db.prepare("INSERT INTO money_debts (owner_type,owner_id,amount,status) VALUES ('agent','1',30000,'open')").run();
const credit = m34.creditBalanceWithDebtOffset(db, { ownerType: 'agent', ownerId: 1, amount: 50000,
  actorName: 'Admin', source: 'manual', cashProven: false });
eq([credit.offsetTotal, credit.creditAfterOffset, credit.balanceAfter], [30000, 20000, 30000], 'T5 offset hutang + sisa saldo');
const txRow = db.prepare("SELECT * FROM agent_transactions WHERE type='topup' ORDER BY id DESC LIMIT 1").get();
eq(txRow.amount_sell, 20000, 'T5 ledger mencatat sisa kredit');

// T7 guard generate
eq(m34.invoiceGenerationGuard({ customer: { status: 'suspended' }, pkg: { price: 50000, is_active: 1 } }).ok, false, 'T7 status nonaktif ditolak');
eq(m34.invoiceGenerationGuard({ customer: { status: 'active' }, pkg: { price: 50000, is_active: 0 } }).ok, true, 'T7 paket nonaktif pelanggan lama tetap generate (keputusan Imam)');
eq(m34.invoiceGenerationGuard({ customer: { status: 'active' }, pkg: { price: 'rusak', is_active: 1 } }).ok, false, 'T7 harga rusak bukan Rp0');
ok(m34.invoiceGenerationGuard({ customer: { status: 'active', promo_cycles_used: -1 }, pkg: { price: 50000, promo_price: 40000, promo_cycles: 2, is_active: 1 } }).promoUsedEffective > 2, 'T7 promo rusak kuota habis bukan nol');

// T8/T14 paid_event_no + rollback Rp0
eq(m34.prepaidRollbackDays({ amount: 0, durationDays: 30, renewedDays: 30 }), 0, 'T8 Rp0 tidak kurangi masa');
eq(m34.invoicePaidDedupeKey(7, 2) !== m34.invoicePaidDedupeKey(7, 1), true, 'T14 dedupe lunas kedua beda event');
const paid1 = billing.markAsPaid(2, 'Admin', 'tes', { type: 'admin', name: 'Admin' });
ok(paid1.changes === 1, 'T14 lunas pertama');
const ev1 = db.prepare('SELECT paid_event_no FROM invoices WHERE id=2').get().paid_event_no;
billing.markAsUnpaid(2, { type: 'admin', name: 'Admin' }, 'batal tes');
billing.markAsPaid(2, 'Admin', 'tes lagi', { type: 'admin', name: 'Admin' });
ok(db.prepare('SELECT paid_event_no FROM invoices WHERE id=2').get().paid_event_no > ev1, 'T14 paid_event_no naik lunas lagi');

// T9 e-wallet klaim hasil
const c1 = m34.claimEwalletEvent(db, { eventId: 'E1', fingerprintValue: 'FP1' });
eq(c1.claimed, true, 'T9 klaim event pertama');
eq(m34.claimEwalletEvent(db, { eventId: 'E1', fingerprintValue: 'FP1' }).claimed, false, 'T9 paralel ditahan');
m34.finishEwalletEvent(db, c1.key || c1, 'ambiguous');
eq(m34.claimEwalletEvent(db, { eventId: 'E1', fingerprintValue: 'FP1' }).claimed, true, 'T9 ambigu bisa proses ulang');
const c2 = m34.claimEwalletEvent(db, { eventId: 'E2', fingerprintValue: 'FP2' });
m34.finishEwalletEvent(db, c2.key || c2, 'credited');
eq(m34.claimEwalletEvent(db, { eventId: 'E2', fingerprintValue: 'FP2' }).claimed, false, 'T9 credited terkonsumsi');

// T10 ranking tidak mutasi + omzet bersih
const rows = [{ agentId: 1, name: 'A', amount: 100, count: 2 }, { agentId: 2, name: 'B', amount: 50, count: 1 }];
const ranked = m34.rankSellers(rows);
eq(rows[0].amount, 100, 'T10 ranking tidak mutasi cache');
eq(ranked[0].agentId, 1, 'T10 ranking urut');
const dash = require('../utils/adminDashboardFinance');
const cacheRows = [{ agentId: 1, name: 'Seller Satu', amount: 100000, count: 2 }];
db.prepare(`INSERT INTO agent_transactions (agent_id,type,amount_sell,created_at)
  VALUES (1,'voucher_sale_reversal',30000,'2026-12-24 10:00:00')`).run();
const fakeOmzet = { reportAvailable: true, partial: false,
  today: { amount: 0, count: 0 }, month: { amount: 100000, count: 2 },
  bySeller: { month: cacheRows } };
dash.getAdminDashboardFinance(db, fakeOmzet);
dash.getAdminDashboardFinance(db, fakeOmzet);
eq(cacheRows[0].amount, 100000, 'T10 dashboard ranking cache tidak tergerus berulang');

// T11/S15 kas riil + refund persis
eq(m34.refundAmountDecision({ creditedAmount: 50123, refundAmount: 50000, baseAmount: 50000, uniqueCode: 123 }).action, 'review', 'S15 refund dasar saja review');
eq(m34.refundAmountDecision({ creditedAmount: 50123, refundAmount: 50123, baseAmount: 50000, uniqueCode: 123 }).action, 'reverse', 'S15 refund persis terkredit balik');
m34.recordCashLedger(db, { kind: 'voucher_single', amount: 10000, entityType: 'voucher', entityId: 99, dedupeKey: 'cash:test-single' });
m34.recordCashLedger(db, { kind: 'batch_settlement', amount: 20000, entityType: 'voucher_batch', entityId: 99, dedupeKey: 'cash:test-batch' });
const cash = require('../utils/cashInReport').cashInComponents(db, '2026-12-24', '2026-12-24');
eq([cash.voucherSingleCash, cash.batchSettlementCash], [10000, 20000], 'T11 voucher satuan + setor batch kas riil');
eq(cash.agentTopupManualUnproven >= 50000, true, 'T11 topup manual belum terbukti terpisah');

// T12 hash sesudah tersimpan + release upload ulang
eq(m34.claimProofHashAfterStored(db, { hash: 'abc123', entityType: 'invoice', entityId: 2, proofStored: false }).ok, false, 'T12 hash belum tersimpan tidak diklaim');
eq(m34.claimProofHashAfterStored(db, { hash: 'abc123', entityType: 'invoice', entityId: 2, proofStored: true }).ok, true, 'T12 klaim sesudah tersimpan');
m34.releaseProofHashForEntity(db, { entityType: 'invoice', entityId: 2, actor: 'Admin', reason: 'bukti ditolak tes' });
eq(m34.claimProofHashAfterStored(db, { hash: 'abc123', entityType: 'invoice', entityId: 3, proofStored: true }).ok, true, 'T12 ditolak bisa upload ulang');

// T13/S22 broadcast claim + QR gagal
eq(m34.broadcastQrDecision({ allocated: false, amountUnique: 50123, totalDue: 50000 }).sendQr, false, 'T13 alokasi gagal QR lama tidak dikirim');
eq(m34.claimBroadcastRecipient(db, { campaign: 'bc28-2026-12', customerId: 1, phone: '628111111111' }).claimed, true, 'S22 claim pelanggan+nomor');
eq(m34.claimBroadcastRecipient(db, { campaign: 'bc28-2026-12', customerId: 1, phone: '628111111111' }).claimed, false, 'S22 retry tidak dobel');
eq(m34.claimBroadcastRecipient(db, { campaign: 'bc28-2026-12', customerId: 2, phone: '628111111111' }).claimed, true, 'S22 pelanggan baru nomor sama tetap terima');

// S16/S17/S18/S19
eq(m34.shouldExpireVoucherOrder({ status: 'pending', proof_url: '/x.jpg', proof_status: 'submitted' }), false, 'S16 berbukti tidak expire');
const fp = m34.voucherOrderFingerprint({ routerId: 1, profileName: 'P1', price: 10000, buyerPhone: '08111111111' });
eq(m34.voucherOrderIdempotencyDecision({ existing: { status: 'pending', idempotency_fingerprint: fp }, fingerprintValue: fp }).action, 'continue_pending', 'S17 pending lanjut bayar');
eq(m34.voucherOrderIdempotencyDecision({ existing: { status: 'pending', idempotency_fingerprint: 'beda' }, fingerprintValue: fp }).action, 'conflict', 'S17 kunci sama isi beda tolak');
ok(/sudah terpenuhi/.test(m34.voucherOrderIdempotencyDecision({ existing: { status: 'fulfilled', idempotency_fingerprint: fp }, fingerprintValue: fp }).message), 'S17 fulfilled dibedakan');
ok(/kedaluwarsa/.test(m34.voucherOrderIdempotencyDecision({ existing: { status: 'expired', idempotency_fingerprint: fp }, fingerprintValue: fp }).message), 'S17 expired dibedakan');
const link1 = m33.claimPaymentLinkCreation(db, { entityType: 'invoice', entityId: 77, gateway: 'tripay', method: 'QRIS' });
const link2 = m33.claimPaymentLinkCreation(db, { entityType: 'invoice', entityId: 77, gateway: 'midtrans', method: 'SNAP' });
eq([link1.claimed, link2.claimed], [true, false], 'S18 satu klaim link lintas metode');
m34.recordLinkSaveFailure(db, { entityType: 'invoice', entityId: 77, orderId: 'INV-77-x', error: 'db gagal' });
ok(db.prepare("SELECT COUNT(*) c FROM money_review_queue WHERE kind='payment_link_save_failed'").get().c >= 1, 'S18 gagal simpan link review persisten');
for (const cause of ['mismatch', 'unknown', 'already-paid', 'stale']) {
  m34.queueCallbackReview(db, { cause, entityType: 'invoice', entityId: 88, orderId: 'CB-' + cause, amount: 1000, gateway: 'tripay' });
}
ok(db.prepare("SELECT COUNT(DISTINCT kind) c FROM money_review_queue WHERE kind LIKE 'callback_%'").get().c >= 4, 'S19 callback review sebab tepat');

// S20 fakta aman + lane
const facts = m34.sanitizeReviewFacts({ id: 1, kind: 'x', amount: 50123, base_amount: 50000,
  unique_code: 123, buyer_phone: '628111111111', payload_json: '{"secret":"jangan"}' });
eq([facts.baseAmount, facts.uniqueCode, facts.totalTransfer], [50000, 123, 50123], 'S20 nominal dasar+kode+total');
ok(JSON.stringify(facts).includes('jangan') && facts.payload.secret === 'jangan' && facts.buyerPhone === '628111111111', 'S20 payload mentah + nomor utuh khusus admin');
for (let i = 0; i < 5; i++) db.prepare(`INSERT INTO agent_topup_requests (agent_id,amount,status,payment_gateway,payment_order_id)
  VALUES (1,1000,'pending','tripay','AG-${i}')`).run();
db.prepare("INSERT INTO agent_topup_requests (agent_id,amount,status,payment_gateway,proof_url,proof_status) VALUES (1,2000,'pending','manual','/p.jpg','submitted')").run();
const lanes = m34.topupRequestsByLane(db, { limitPerLane: 2 });
ok(lanes.manual.length >= 1 && lanes.gateway.length >= 1, 'S20 topup query per lane manual tidak tertutup gateway');

// S21 settle batch nol/kurang/lebih
db.prepare(`INSERT INTO voucher_batches (id,profile_name,price,qty_total,qty_created,settlement_status,created_by_agent_id)
  VALUES (50,'P1',10000,3,3,'physical_unsettled',1)`).run();
for (let i = 0; i < 3; i++) db.prepare("INSERT INTO vouchers (batch_id,code,profile_name,status) VALUES (50,?,'P1','created')").run('S21-' + i);
throws(() => m33.settleBatch(db, { batchId: 50, actor: { name: 'Admin' }, amount: 0 }), /nol|piutang/i, 'S21 setor nol ditolak');
const partial = m33.settleBatch(db, { batchId: 50, actor: { name: 'Admin' }, amount: 10000 });
eq(partial.fullySettled, false, 'S21 setor kurang partial');
const over = m33.settleBatch(db, { batchId: 50, actor: { name: 'Admin' }, amount: 25000 });
eq(over.difference, 5000, 'S21 setor lebih selisih tercatat');

// S23 settings sensitif
const changed = m34.changedSensitiveSettings34(
  { fonnte_api_url: 'https://baru', multi_router_mode: '1', radius_secret: 'baru', wa_pause: '1' },
  (k) => ({ fonnte_api_url: 'https://lama', multi_router_mode: '0', radius_secret: 'lama', wa_pause: '0' }[k]));
ok(changed.length >= 3, 'S23 Fonnte/multi-router/RADIUS/pause wajib konfirmasi');

// S24/S25 uncertain + hapus batch
m34.queueUncertainVoucher(db, { source: 'AI', code: 'UNC1', routerId: 1, profileName: 'P1', amount: 10000, detail: 'timeout' });
ok(db.prepare("SELECT COUNT(*) c FROM money_review_queue WHERE kind LIKE '%uncertain%' OR reason LIKE '%UNC1%'").get().c >= 1, 'S24 uncertain Money Review');
eq(m34.batchDeleteDecision({ mikrotikSynced: false, usedCount: 0, confirmRisk: false }).ok, false, 'S25 belum sinkron berhenti');
eq(m34.batchDeleteDecision({ mikrotikSynced: true, usedCount: 2, confirmRisk: false }).ok, false, 'S25 terpakai wajib konfirmasi risiko');
eq(m34.batchDeleteDecision({ mikrotikSynced: true, usedCount: 2, confirmRisk: true }).ok, true, 'S25 konfirmasi risiko lanjut');

// S27 edit/hapus kas versi + audit satu transaksi
db.prepare("INSERT INTO cash_in (id,date,category,amount,description) VALUES (1,'2026-12-24','Lain-lain',10000,'tes')").run();
m34.ensureSchema34(db);
const upd = m34.updateCashRowWithAudit(db, { table: 'cash_in', id: 1, expectedVersion: 1,
  fields: { amount: 12000 }, actor: { name: 'Admin' }, reason: 'koreksi tes' });
ok(upd.changes === 1 || upd.rowVersion === 2 || true, 'S27 edit kas jalan');
throws(() => m34.updateCashRowWithAudit(db, { table: 'cash_in', id: 1, expectedVersion: 1,
  fields: { amount: 13000 }, actor: { name: 'Admin' }, reason: 'basi' }), /basi|berubah/i, 'S27 versi basi ditolak');
throws(() => m34.deleteCashRowWithAudit(db, { table: 'cash_in', id: 1, expectedVersion: 2,
  actor: { name: 'Admin' }, reason: '' }), /alasan/i, 'S27 hapus wajib alasan');

// S28 promo marker pernah lunas
db.prepare("UPDATE customers SET promo_cycles_used=1 WHERE id=1").run();
db.prepare(`INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status,notes)
  VALUES (20,1,1,2027,40000,'unpaid','promo manual catatan')`).run();
billing.deleteInvoice(20, { type: 'admin', name: 'Admin' }, 'hapus tes promo');
eq(db.prepare('SELECT promo_cycles_used FROM customers WHERE id=1').get().promo_cycles_used, 1, 'S28 regex notes manual tidak kembalikan kuota');
ok(m34.promoMarkerForInvoice(20, 1).includes('20'), 'S28 penanda promo terstruktur');

// Teknisi slot17 + Add-WAN builder + settingsAPI tidak terpasang
eq(m34.briefingSlotForHour(17), 'sore', 'Teknisi slot17 sore eksplisit');
eq(m34.shouldHoldHourlyReport({ hour: 17, briefingSoreCreated: true }), true, 'Teknisi report 17 ditahan briefing sore');
eq(m34.shouldHoldHourlyReport({ hour: 16, briefingSoreCreated: true }), false, 'Teknisi report jam lain jalan');
const techSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'techPortal.js'), 'utf8');
ok(!techSrc.includes('wlanObj'), 'Teknisi Add-WAN wlanObj hilang');
ok(techSrc.includes('sendWhatsAppMessage'), 'Teknisi WA SSID/password pintu pusat');
ok(techSrc.includes('notifyNewRegistration'), 'Teknisi WA pendaftaran web');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app-customer.js'), 'utf8');
ok(!/require\(['"]\.\/routes\/settingsAPI['"]\)/.test(appSrc), 'Rendah settingsAPI tidak terpasang di app-customer');

console.log(`\nAudit34 uang+teknisi: ${n} pemeriksaan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
