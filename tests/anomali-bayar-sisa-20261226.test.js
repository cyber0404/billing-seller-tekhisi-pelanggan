'use strict';
/* Anomali bayar sisa 2026-12-26 — fixture lokal saja, tanpa
   bayar/BC/WA/isolir live (semua gateway/WA/Telegram mock):
   1. Notif admin dobel fingerprint beda -> Telegram 1x.
   2. Refund mendahului lunas -> alert + pelunasan ditahan review.
   3. Karantina nominal unik semua jalur pembebasan 3 hari.
   4. Buka isolir hanya tunggakan jatuh tempo menahan;
      buka manual tidak jadi ditangguhkan lolos cron.
   5. WA isolir gagal -> retry terjadwal anti-dobel, batas
      percobaan, jam tenang dihormati.
   6. Kasir web tidak lihat target/omzet di billing.ejs.
   7. WA lunas gabungan hanya sebut yang lunas + total benar.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/anomali-bayar-sisa-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW_MS = Date.parse('2026-12-26T08:00:00+07:00');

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
db.inTransaction = false;
db.getAppSetting = (k, fb) => fb;
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0,
    package_id INTEGER, router_id INTEGER, area_id INTEGER, odp_id INTEGER, olt_id INTEGER,
    pppoe_username TEXT, connection_type TEXT DEFAULT 'pppoe',
    isolir_profile TEXT DEFAULT 'isolir', expired_at TEXT,
    address TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    promo_cycles_used INTEGER DEFAULT 0, auto_isolate INTEGER DEFAULT 1,
    isolate_day INTEGER DEFAULT 2, static_ip TEXT, hotspot_username TEXT,
    hotspot_profile TEXT DEFAULT '', updated_at TEXT);
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
    billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
    promo_cycles INTEGER DEFAULT 0, prorate_first_invoice INTEGER DEFAULT 0,
    speed_up INTEGER DEFAULT 0, speed_down INTEGER DEFAULT 0);
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, host TEXT,
    is_active INTEGER DEFAULT 1);
  CREATE TABLE areas (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT, olt_id INTEGER);
  CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, balance INTEGER DEFAULT 0);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid',
    period_month INTEGER, period_year INTEGER, notes TEXT DEFAULT '',
    paid_at TEXT, paid_by_name TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
    qris_paid_notif_id INTEGER,
    payment_order_id TEXT DEFAULT '', payment_gateway TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    proof_hash TEXT DEFAULT '', invoice_number TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-01 08:00:00',
    updated_at TEXT DEFAULT '2026-12-26 07:00:00');
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '', payment_payload TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    payment_expires_at TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    proof_hash TEXT DEFAULT '', paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-26 07:00:00',
    updated_at TEXT DEFAULT '2026-12-26 07:00:00');
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_payload TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    payment_expires_at TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    proof_hash TEXT DEFAULT '', paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-26 07:00:00',
    updated_at TEXT DEFAULT '2026-12-26 07:00:00');
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, payment_expires_at TEXT, voucher_code TEXT DEFAULT '',
    router_id INTEGER, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
    proof_hash TEXT DEFAULT '', paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-26 07:00:00',
    updated_at TEXT DEFAULT '2026-12-26 07:00:00');
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, donor_name TEXT,
    donor_phone TEXT DEFAULT '', amount INTEGER, qris_unique_code INTEGER,
    qris_amount_unique INTEGER, status TEXT DEFAULT 'pending', paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-26 07:00:00',
    updated_at TEXT DEFAULT '2026-12-26 07:00:00');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, router_id INTEGER, profile_name TEXT,
    voucher_code TEXT, amount_invoice INTEGER DEFAULT 0,
    amount_buy INTEGER DEFAULT 0, amount_sell INTEGER DEFAULT 0,
    fee INTEGER DEFAULT 0, balance_before INTEGER, balance_after INTEGER,
    note TEXT DEFAULT '', source TEXT DEFAULT '', created_at TEXT);
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  INSERT INTO packages (id, name, price) VALUES (1, 'Paket Uji', 100000);
  INSERT INTO routers (id, name, host) VALUES (1, 'Router Uji', '127.0.0.1');
  INSERT INTO agents (id, name, balance) VALUES (1, 'Seller Uji', 0);
`);

const tgEnqueued = [];
const tgSeenKeys = new Set();
const adminAlerts = [];
let waBehavior = { sent: true };
const waCalls = [];

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => {
        if (k === 'whatsapp_enabled') return true;
        if (k === 'qris_static_enabled') return false;
        if (k === 'multi_router_mode') return 'disabled';
        return fb;
      },
      getSettingsWithCache: () => ({}),
      getCurrentDateInTimezone: () => new Date(2026, 11, 26, 8, 0, 0),
      getWibNow: () => new Date(2026, 11, 26, 8, 0, 0)
    };
  }
  if (/utils\/telegramGuard$/.test(request)) {
    return { enqueueNow: (item) => {
      if (tgSeenKeys.has(item.dedupeKey)) return { duplicate: true };
      tgSeenKeys.add(item.dedupeKey);
      tgEnqueued.push(item);
      return { queued: true };
    } };
  }
  if (/(^|\/)paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (e) => { adminAlerts.push(e); },
      rupiah: (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID') };
  }
  if (/(^|\/)auditTrailService$/.test(request)) {
    return { logAuditTrail: () => true };
  }
  if (/(^|\/)soundboxService$/.test(request)) {
    return { queueSoundboxEvent: () => ({}) };
  }
  if (/(^|\/)mikrotikService$/.test(request)) {
    return {
      setPppoeProfile: async () => ({}),
      ensurePppProfileIsolirAddressListHook: async () => ({ ok: true }),
      unisolateCustomerPppoe: async () => ({}),
      checkConnection: async () => false,
      getPppoeSecrets: async () => []
    };
  }
  if (/(^|\/)customerDeviceService$/.test(request)) return {};
  if (/(^|\/)whatsappService$/.test(request)) {
    return {
      sendWhatsAppMessage: async (phone, message, opts) => {
        waCalls.push({ phone, message, opts });
        return waBehavior;
      },
      normalizeIsolirTemplate: (t) => t,
      renderIsolirTemplate: (t, v) => `Isolir ${v.nama} tagihan ${v.tagihan}`,
      DEFAULT_ISOLIR_TEMPLATE: 'Isolir {{nama}}',
      formatUnpaidInvoicesSummary: (rows) => ({
        totalAmount: (rows || []).reduce((s, r) => s + Number(r.amount || 0), 0),
        totalAmountStr: String((rows || []).reduce((s, r) => s + Number(r.amount || 0), 0)),
        periodText: 'Desember 2026', breakdownText: '', isMultiple: (rows || []).length > 1
      }),
      formatIndonesianPeriod: (m, y) => `${m}/${y}`
    };
  }
  return origLoad.call(this, request, ...args);
};

const core = require('../services/moneyAudit32Service');
core.ensureMoneyAudit32Schema(db);
try { require('../services/moneyAudit35Service').ensureSchema35(db); } catch (_) {}
try { require('../services/moneyAudit34Service').ensureSchema34(db); } catch (_) {}

function addCustomer(id, status = 'active') {
  db.prepare(`INSERT INTO customers (id, name, phone, status, package_id,
    router_id, pppoe_username) VALUES (?, ?, '0812000000', ?, 1, 1, ?)`)
    .run(id, 'Pelanggan ' + id, status, 'user' + id);
}
function addInvoice(id, customerId, amount, status, month, year, extra = {}) {
  db.prepare(`INSERT INTO invoices (id, customer_id, amount, status,
      period_month, period_year, qris_unique_code, qris_amount_unique,
      payment_order_id, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, customerId, amount, status, month, year,
      extra.code ?? null, extra.amountUnique ?? null,
      extra.orderId || '', extra.paidAt || null);
}

test('1 notif admin fingerprint beda dedupeKey sama: Telegram tepat 1x', () => {
  const adminNotify = require('../services/adminNotifyService');
  const ev = { dedupeKey: 'payment:invoice:9001', type: 'payment',
    title: 'Pembayaran lunas', body: 'Rp100.000', severity: 'info' };
  assert.equal(adminNotify.notify(ev), true);
  // Isi berbeda (fingerprint beda), kejadian sama: tidak dobel.
  assert.equal(adminNotify.notify({ ...ev, body: 'Rp100.000 via QRIS (detail lain)' }), false);
  assert.equal(adminNotify.notify({ ...ev, title: 'Lunas!', body: 'isi lain lagi' }), false);
  const tg = tgEnqueued.filter((x) => x.dedupeKey === 'admin-notify:payment:invoice:9001');
  assert.equal(tg.length, 1, 'enqueue Telegram tepat satu');
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM admin_notifications
    WHERE dedupe_key='payment:invoice:9001'`).get().c, 1, 'popup tepat satu');
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM admin_notify_telegram_outbox
    WHERE dedupe_key LIKE 'admin-notify:payment:invoice:9001%'`).get().c, 0,
    'tidak ada kunci outbox ber-fingerprint kedua');
});

test('2 refund mendahului lunas: alert admin + pelunasan ditahan review', () => {
  const reversal = require('../services/moneyReversalService');
  const m33 = require('../services/moneyAudit33Service');
  const billing = require('../services/billingService');
  addCustomer(21);
  db.prepare(`INSERT INTO agent_topup_requests
    (id, agent_id, amount, status, payment_gateway, payment_order_id)
    VALUES (21, 1, 50000, 'pending', 'tripay', 'AGTOP-21')`).run();
  const alertsBefore = adminAlerts.length;
  const early = reversal.reverseGatewayPayment(db, {
    kind: 'agent_topup', entityId: 21, orderId: 'AGTOP-21',
    amount: 50000, gateway: 'tripay', reason: 'refund fixture' });
  assert.equal(early.review, true);
  assert.equal(adminAlerts.length, alertsBefore + 1, 'alert admin saat refund-duluan');
  assert.match(adminAlerts[adminAlerts.length - 1].text, /SEBELUM entitas lunas/);
  // Callback lunas menyusul: TIDAK kredit bersih.
  const credit = m33.creditGatewayTopup(db, { kind: 'agent_topup',
    requestId: 21, creditAmount: 50000, gateway: 'tripay' });
  assert.equal(credit.claimed, false);
  assert.equal(credit.reversalReview, true);
  assert.equal(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance, 0);
  assert.equal(db.prepare('SELECT status FROM agent_topup_requests WHERE id=21').get().status,
    'pending');
  assert.ok(db.prepare(`SELECT id FROM money_review_queue
    WHERE kind='refund_pending_paid_blocked' AND entity_id='21'`).get(),
    'Money Review mendesak tercatat');
  // Invoice sama: refund-duluan lalu markAsPaid ditahan.
  addInvoice(22, 21, 100000, 'unpaid', 12, 2026, { orderId: 'INV-22' });
  const earlyInv = reversal.reverseGatewayPayment(db, {
    kind: 'invoice', entityId: 22, orderId: 'INV-22',
    amount: 100000, gateway: 'tripay', reason: 'refund fixture' });
  assert.equal(earlyInv.review, true);
  const paid = billing.markAsPaid(22, 'QRIS', 'callback fixture',
    { type: 'gateway', name: 'Gateway tripay', gatewayOrderId: 'INV-22' });
  assert.equal(paid.changes, 0);
  assert.equal(paid.reversalReview, true);
  assert.equal(db.prepare('SELECT status FROM invoices WHERE id=22').get().status, 'unpaid',
    'invoice tidak lunas di atas dana refund');
  // Approve manual voucher juga ditahan.
  db.prepare(`INSERT INTO public_voucher_orders
    (id, profile_name, price, status, payment_order_id, proof_url, proof_status)
    VALUES (23, 'Paket Uji', 20000, 'pending', 'VOUCHER-23', 'bukti.jpg', 'submitted')`).run();
  reversal.reverseGatewayPayment(db, { kind: 'voucher_order', entityId: 23,
    orderId: 'VOUCHER-23', amount: 20000, gateway: 'tripay', reason: 'refund fixture' });
  assert.throws(() => reversal.decideManualPayment(db, {
    entityType: 'voucher_order', entityId: 23, decision: 'approve',
    actor: { type: 'admin', name: 'Admin Uji' } }), /ditahan.*refund/i);
  assert.equal(db.prepare('SELECT status FROM public_voucher_orders WHERE id=23').get().status,
    'pending');
});

test('3 karantina nominal unik semua jalur pembebasan + alokasi lain tetap jalan', () => {
  const unique = require('../services/uniqueCodeService');
  const billing = require('../services/billingService');
  addCustomer(31);
  const rows = [
    ['voucher paid', 50123], ['voucher refunded', 50223],
    ['topup rejected', 50323], ['agent topup rejected payload', 50423],
    ['invoice paid', 50523], ['invoice cancelled', 50623],
    ['donation paid', 50723]
  ];
  db.prepare(`INSERT INTO public_voucher_orders (id, profile_name, price, status, qris_amount_unique, paid_at)
    VALUES (31, 'Paket', 50000, 'paid', 50123, '2026-12-26 07:00:00')`).run();
  db.prepare(`INSERT INTO public_voucher_orders (id, profile_name, price, status, qris_amount_unique)
    VALUES (32, 'Paket', 50000, 'refunded', 50223)`).run();
  db.prepare(`INSERT INTO customer_topup_requests (id, customer_id, amount, status, qris_amount_unique)
    VALUES (31, 31, 50000, 'rejected', 50323)`).run();
  db.prepare(`INSERT INTO agent_topup_requests (id, agent_id, amount, status, payment_payload)
    VALUES (31, 1, 50000, 'rejected', '{"total_amount":50423,"unique_code":423}')`).run();
  addInvoice(31, 31, 50000, 'paid', 12, 2026,
    { code: 523, amountUnique: 50523, paidAt: '2026-12-26 07:00:00' });
  addCustomer(32);
  addInvoice(32, 32, 50000, 'cancelled', 12, 2026, { code: 623, amountUnique: 50623 });
  db.prepare(`INSERT INTO public_donation_orders (id, donor_name, amount, status, qris_amount_unique, paid_at)
    VALUES (31, 'Donatur', 50000, 'paid', 50723, '2026-12-26 07:00:00')`).run();
  for (const [label, amt] of rows) {
    assert.equal(unique.isUniqueAmountQuarantined(amt, { nowMs: NOW_MS }), true, label);
    assert.equal(unique.isQrisAmountAvailable(amt, { nowMs: NOW_MS }), false, label);
  }
  const alloc = unique.allocateUniqueCode(50000,
    { preferredCode: 123, randomize: false, skipCleanup: true, nowMs: NOW_MS });
  assert.notEqual(alloc.amountUnique, 50123, 'alokasi baru menghindari QR lama');
  assert.ok(alloc.amountUnique > 50000 && alloc.amountUnique <= 50999,
    'alokasi kode lain tetap jalan');
  // Sesudah 3 hari nominal boleh dipakai lagi.
  assert.equal(unique.isUniqueAmountQuarantined(50123,
    { nowMs: NOW_MS + unique.UNIQUE_AMOUNT_QUARANTINE_MS + 3600000 }), false);
  // Ensure menimpa nominal lama: nominal lama karantina persisten.
  addCustomer(222);
  addInvoice(33, 222, 70000, 'unpaid', 12, 2026, { code: 111, amountUnique: 70111 });
  const ensured = unique.ensureInvoiceQrisUnique({ id: 33 }, true);
  assert.notEqual(ensured.amountUnique, 70111);
  assert.equal(unique.isUniqueAmountQuarantined(70111, { nowMs: NOW_MS }), true,
    'nominal lama hasil alokasi ulang karantina');
  assert.notEqual(unique.allocateUniqueCode(70000,
    { preferredCode: 111, randomize: false, skipCleanup: true, nowMs: NOW_MS }).amountUnique,
    70111);
  // Hapus kode (qris-clear) + hapus tagihan: nominal karantina.
  unique.quarantineUniqueAmount(80111, 'invoice-qris-clear:fixture', { nowMs: NOW_MS });
  assert.equal(unique.isQrisAmountAvailable(80111, { nowMs: NOW_MS }), false);
  addInvoice(34, 31, 80000, 'unpaid', 1, 2027, { code: 211, amountUnique: 80211 });
  const del = billing.deleteInvoice(34, { type: 'admin', name: 'Admin Uji' },
    'fixture hapus tagihan');
  assert.equal(del.changes, 1);
  assert.equal(unique.isUniqueAmountQuarantined(80211, { nowMs: NOW_MS }), true,
    'nominal tagihan terhapus karantina walau baris hilang');
});

test('4 buka isolir due-only + buka manual bukan ditangguhkan lolos cron', async () => {
  const selfHealing = require('../services/selfHealingService');
  const customerSvc = require('../services/customerService');
  addCustomer(41, 'suspended');
  addInvoice(41, 41, 100000, 'paid', 12, 2026, { paidAt: '2026-12-20 08:00:00' });
  addInvoice(42, 41, 100000, 'unpaid', 1, 2027); // bulan depan saja
  addCustomer(42, 'suspended');
  addInvoice(43, 42, 100000, 'unpaid', 12, 2026); // jatuh tempo
  addInvoice(44, 42, 100000, 'unpaid', 1, 2027);
  const result = { stats: { anomaliesFound: 0, anomaliesRepaired: 0, failedRepairs: 0 },
    issues: [], repairs: [], errors: [] };
  await selfHealing._healBillingCustomerStatus(result, true);
  assert.equal(db.prepare('SELECT status FROM customers WHERE id=41').get().status, 'active',
    'bulan depan saja tidak menahan buka isolir');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id=42').get().status, 'suspended',
    'tunggakan jatuh tempo tetap menahan');
  // Guard pusat: minta ditangguhkan padahal menunggak jatuh tempo -> active.
  addCustomer(43, 'suspended');
  addInvoice(45, 43, 100000, 'unpaid', 12, 2026);
  await customerSvc.activateCustomer(43, 'ditangguhkan');
  assert.equal(db.prepare('SELECT status FROM customers WHERE id=43').get().status, 'active',
    'buka manual tidak jadi ditangguhkan yang lolos cron berikutnya');
  // Jalur web admin bayar tunggal + unisolate + API: due-only, target active.
  const adminPortal = read('routes/adminPortal.js');
  assert.match(adminPortal, /Anomali 26 Des #4: hanya tunggakan JATUH TEMPO/);
  assert.doesNotMatch(adminPortal, /unpaid > 0 \? 'ditangguhkan'/);
  const customerAPI = read('routes/customerAPI.js');
  assert.match(customerAPI, /activateCustomer\(customerId, 'active'\)/);
  assert.doesNotMatch(customerAPI, /activateCustomer\(customerId, 'ditangguhkan'\)/);
});

test('5 WA isolir gagal: retry terjadwal anti-dobel, batas, jam tenang', async () => {
  const customerSvc = require('../services/customerService');
  const daytime = Date.parse('2026-12-26T10:00:00+07:00');
  // Susulan berhasil tepat sekali, penanda hilang.
  addCustomer(51, 'suspended');
  addInvoice(51, 51, 90000, 'unpaid', 12, 2026);
  customerSvc.scheduleIsolirWaRetry(51, { attempts: 1,
    campaignDate: '2026-12-26', error: 'WA putus', nowMs: daytime - 3600000 });
  db.prepare(`UPDATE app_settings SET value=json_set(value, '$.nextRetryTs', ?)
    WHERE key='isolir_wa_retry:51'`).run(Math.min(daytime, Date.now()) - 1000);
  assert.ok(customerSvc.listIsolirWaRetryIds(daytime).includes(51),
    'retry jatuh tempo terdaftar untuk jadwal per jam');
  assert.ok(customerSvc.listMikrotikRetryIds('isolir').includes(51) ||
    customerSvc.isIsolirWaQuietHours(Date.now()),
    'menumpang antre retry per jam yang sudah ada');
  waBehavior = { sent: true };
  const callsBefore = waCalls.length;
  const retry = await customerSvc.attemptIsolirWaRetry(51, null, true, daytime);
  assert.equal(retry.sent, true);
  assert.equal(waCalls.length, callsBefore + 1, 'WA susulan terkirim sekali');
  assert.equal(customerSvc.readIsolirWaRetry(51), null, 'penanda hilang sesudah terkirim');
  assert.equal(await customerSvc.attemptIsolirWaRetry(51, null, true, daytime), null);
  assert.equal(waCalls.length, callsBefore + 1, 'tidak ada WA dobel');
  // Anti-dobel klaim kampanye sama: sudah terklaim -> tidak kirim lagi.
  addCustomer(54, 'suspended');
  addInvoice(54, 54, 90000, 'unpaid', 12, 2026);
  const m34 = require('../services/moneyAudit34Service');
  m34.claimBroadcastRecipient(db, { campaign: 'isolir:2026-12-26',
    customerId: 54, phone: '0812000000' });
  customerSvc.scheduleIsolirWaRetry(54, { attempts: 1,
    campaignDate: '2026-12-26', error: 'uncertain', nowMs: daytime - 3600000 });
  db.prepare(`UPDATE app_settings SET value=json_set(value, '$.nextRetryTs', ?)
    WHERE key='isolir_wa_retry:54'`).run(daytime - 1000);
  const dup = await customerSvc.attemptIsolirWaRetry(54, null, true, daytime);
  assert.equal(dup.duplicate, true);
  assert.equal(waCalls.length, callsBefore + 1, 'klaim sama tidak dikirim dobel');
  assert.equal(customerSvc.readIsolirWaRetry(54), null);
  // Batas percobaan: gagal ke-5 -> berhenti + alert review admin.
  addCustomer(52, 'suspended');
  addInvoice(52, 52, 90000, 'unpaid', 12, 2026);
  customerSvc.scheduleIsolirWaRetry(52, { attempts: 4,
    campaignDate: '2026-12-26', error: 'WA putus', nowMs: daytime - 3600000 });
  db.prepare(`UPDATE app_settings SET value=json_set(value, '$.nextRetryTs', ?)
    WHERE key='isolir_wa_retry:52'`).run(daytime - 1000);
  waBehavior = { sent: false, message: 'Bot WhatsApp belum terhubung' };
  const exhausted = await customerSvc.attemptIsolirWaRetry(52, null, true, daytime);
  assert.equal(exhausted.exhausted, true);
  assert.equal(customerSvc.readIsolirWaRetry(52), null, 'retry berhenti di batas');
  assert.ok(db.prepare(`SELECT id FROM money_review_queue
    WHERE kind='wa_isolir_retry_habis' AND entity_id='52'`).get(),
    'admin dialert sesudah batas percobaan');
  // Jam tenang: tunda ke 06.05, percobaan tidak habis, tidak kirim.
  addCustomer(53, 'suspended');
  addInvoice(53, 53, 90000, 'unpaid', 12, 2026);
  const night = Date.parse('2026-12-26T22:00:00+07:00');
  customerSvc.scheduleIsolirWaRetry(53, { attempts: 1,
    campaignDate: '2026-12-26', error: 'WA putus', nowMs: night - 3600000 });
  db.prepare(`UPDATE app_settings SET value=json_set(value, '$.nextRetryTs', ?)
    WHERE key='isolir_wa_retry:53'`).run(night - 1000);
  waBehavior = { sent: true };
  const callsNight = waCalls.length;
  const held = await customerSvc.attemptIsolirWaRetry(53, null, true, night);
  assert.equal(held.heldQuiet, true);
  assert.equal(waCalls.length, callsNight, 'tidak kirim saat jam tenang');
  const marker = customerSvc.readIsolirWaRetry(53);
  assert.equal(marker.attempts, 1, 'percobaan tidak habis oleh jam tenang');
  assert.equal(marker.nextRetryTs, Date.parse('2026-12-27T06:05:00+07:00'));
  waBehavior = { sent: true };
});

test('6 kasir web tidak lihat target/omzet billing.ejs, admin tetap lihat', () => {
  const ejs = require('ejs');
  const src = read('views/admin/billing.ejs');
  const start = src.indexOf('<% if (!_isCashierOnly) { %>', src.indexOf('Summary Cards'));
  const end = src.indexOf('<!-- Filter -->');
  assert.ok(start > 0 && end > start, 'ringkasan terbungkus guard kasir');
  const fragment = src.slice(start, end);
  const locals = (session) => ({
    session, filterMonth: 12, filterYear: 2026,
    t: (k, d) => d,
    summary: { total: { count: 10, total: 1000000 },
      paid: { count: 8, total: 800000 }, unpaid: { count: 2, total: 200000 },
      collectionPercent: 80, collectionCountPercent: 80 }
  });
  const render = (session) => ejs.render(
    '<% const _isCashierOnly = session.isCashier && !session.isAdmin; %>' + fragment,
    locals(session));
  const adminHtml = render({ isCashier: false, isAdmin: true });
  assert.match(adminHtml, /1\.000\.000/);
  assert.match(adminHtml, /80%/);
  const cashierHtml = render({ isCashier: true, isAdmin: false });
  assert.doesNotMatch(cashierHtml, /1\.000\.000|800\.000|200\.000|80%/,
    'kasir tidak melihat nominal target/omzet/% terkumpul');
});

test('7 WA lunas gabungan hanya sebut yang lunas + total gabungan benar', () => {
  const src = read('app-customer.js');
  const start = src.indexOf('async function trySendWaPaymentSuccess');
  const segment = src.slice(start, start + 4000);
  assert.match(segment, /paidRows = rows\.filter\(isPaidRow\)/);
  assert.match(segment, /unpaidRows = rows\.filter/);
  assert.match(segment, /BELUM tercatat lunas dan sedang diperiksa admin/);
  assert.match(segment, /totalGabungan = Number\(inv\.amount/);
  assert.match(segment, /Total tagihan yang lunas dari pembayaran gabungan ini Rp/);
  assert.doesNotMatch(segment, /Semua periode tersebut sudah lunas/,
    'tidak lagi menyatakan semua lunas tanpa bukti status');
});
