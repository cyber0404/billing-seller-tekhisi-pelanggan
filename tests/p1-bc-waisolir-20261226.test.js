'use strict';
/* P1 26 Des 2026: (1) generate bulan depan gagal/dilewati tidak
   boleh jadi pesan BC28 "sudah lunas" palsu; (2) WA isolir
   dibatalkan bila tunggakan jatuh tempo lunas saat WA antre
   waGuard. Fixture fiktif lokal saja: tanpa live, WA asli,
   MikroTik, pembayaran, atau upload. Jalankan:
   node tests/p1-bc-waisolir-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- DB fixture + stub modul ---------- */
const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-26 12:00:00');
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
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT DEFAULT '');
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_price INTEGER, promo_cycles INTEGER DEFAULT 0,
  prorate_first_invoice INTEGER DEFAULT 0, use_ppn INTEGER DEFAULT 0,
  ppn_percentage INTEGER DEFAULT 0, use_uso INTEGER DEFAULT 0,
  uso_percentage INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, nik TEXT DEFAULT '', name TEXT,
  phone TEXT DEFAULT '', email TEXT DEFAULT '', birth_date TEXT DEFAULT '',
  address TEXT DEFAULT '', area TEXT DEFAULT '', package_id INTEGER,
  router_id INTEGER, olt_id INTEGER, odp_id INTEGER, pon_port TEXT DEFAULT '',
  lat TEXT DEFAULT '', lng TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
  pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
  pppoe_remote_address TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
  status TEXT DEFAULT 'active', install_date TEXT, expired_at TEXT,
  notes TEXT DEFAULT '', auto_isolate INTEGER DEFAULT 1,
  isolate_day INTEGER DEFAULT 2, cable_path TEXT,
  connection_type TEXT DEFAULT 'pppoe', static_ip TEXT DEFAULT '',
  mac_address TEXT DEFAULT '', hotspot_username TEXT DEFAULT '',
  hotspot_password TEXT DEFAULT '', hotspot_profile TEXT DEFAULT '',
  collector_id INTEGER, is_radius INTEGER DEFAULT 0,
  balance INTEGER DEFAULT 0, promo_cycles_used INTEGER DEFAULT 0,
  no_broadcast_tagihan INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  notes TEXT DEFAULT '', status TEXT DEFAULT 'unpaid',
  paid_at TEXT, paid_by_name TEXT DEFAULT '',
  qris_unique_code INTEGER, qris_amount_unique INTEGER,
  qris_assigned_at TEXT, qris_snapshot_ids TEXT,
  qris_snapshot_total INTEGER, payment_expires_at TEXT,
  created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, price INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-26 09:00:00', updated_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-26 09:00:00', updated_at TEXT);
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  created_at TEXT DEFAULT '2026-12-26 09:00:00', updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-26 09:00:00', updated_at TEXT);
INSERT INTO routers (id, name) VALUES (1, 'Router Fixture');
INSERT INTO packages (id, name, price, billing_type) VALUES
  (1, 'Paket Asli 20 Mbps', 150000, 'postpaid'),
  (2, 'Paket Prabayar Fixture', 100000, 'prepaid'),
  (3, 'Paket Rusak Fixture', -5000, 'postpaid');
INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, expired_at) VALUES
  (1, 'Sehat Fixture', '081200000001', 1, 1, 'sehat', 'active', NULL),
  (2, 'Tanpa Paket Fixture', '081200000002', NULL, 1, 'tanpapaket', 'active', NULL),
  (3, 'Paket Rusak Fixture', '081200000003', 3, 1, 'paketrusak', 'active', NULL),
  (4, 'Paket Hilang Fixture', '081200000004', 999, 1, 'pakethilang', 'active', NULL),
  (5, 'Prabayar Habis Fixture', '081200000005', 2, 1, 'prabayarhabis', 'active', '2027-01-20 00:00:00'),
  (6, 'Prabayar Aktif Fixture', '081200000006', 2, 1, 'prabayaraktif', 'active', '2027-03-01 00:00:00'),
  (7, 'Januari Lunas Fixture', '081200000007', 1, 1, 'januarilunas', 'active', NULL),
  (8, 'Januari Tagihan Fixture', '081200000008', 1, 1, 'januaritagihan', 'active', NULL);
INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
  VALUES (701, 7, 1, 2027, 150000, 'paid');
`);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};
db.saveAppSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
};

const waSent = [];
const whatsappStub = {
  DEFAULT_ISOLIR_TEMPLATE: 'template-isolir-fixture',
  normalizeIsolirTemplate: (t) => t,
  renderIsolirTemplate: (t, v) =>
    `Assalamualaikum Kak ${v.nama}, mohon maaf layanan terisolir. ` +
    `Tagihan Rp ${v.tagihan} periode ${v.periode}. Terima kasih.`,
  formatUnpaidInvoicesSummary: (invs) => {
    const total = (invs || []).reduce((s, i) => s + Number(i.amount || 0), 0);
    return { totalAmount: total,
      totalAmountStr: total.toLocaleString('id-ID'),
      periodText: (invs || []).map((i) => i.period_month + '/' + i.period_year).join(', '),
      isMultiple: (invs || []).length > 1,
      breakdownText: (invs || []).map((i) =>
        `• ${i.period_month}/${i.period_year}: Rp ${Number(i.amount).toLocaleString('id-ID')}`).join('\n') };
  },
  sendWhatsAppMessage: async (phone, text, options) => {
    waSent.push({ phone, text, options });
    return { sent: true, success: true };
  },
};
const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'whatsapp_enabled') return true;
    if (key === 'wa_guard_quiet_disabled') return true; // fixture jalan jam berapa pun
    if (key === 'isolir_day') return 2;
    if (key === 'public_base_url') return 'https://www.gobes.my.id';
    if (key === 'qris_static_payload') return '';
    if (key === 'company_header') return 'GOBESNET';
    if (key === 'multi_router_mode') return 'disabled';
    return def;
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(2026, 11, 26, 12, 0, 0),
  getWibDateString: () => '2026-12-26',
  getWibNow: () => new Date(2026, 11, 26, 12, 0, 0),
  getBroadcastDelaySeconds: () => 15,
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/services\/whatsappService$/.test(request) ||
      request === './whatsappService') return whatsappStub;
  if (/mikrotikService$/.test(request)) return {};
  return origLoad.apply(this, arguments);
};

const isolir = require('../utils/isolirSchedule');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');
const waGuard = require('../utils/waGuard');
const m34 = require('../services/moneyAudit34Service');

/* ---------- Regresi jadwal/target/dedupe BC28 ---------- */
eq(isolir.broadcastDue(new Date(2026, 11, 26, 9), new Set()).due, false,
  '26 Des tidak kirim BC (sisa Nov tidak dikejar)');
eq(isolir.broadcastDue(new Date(2026, 11, 27, 9), new Set()).due, false,
  '27 Des tidak kirim BC');
eq(isolir.broadcastDue(new Date(2026, 11, 28, 9), new Set()).key,
  isolir.broadcastKey(2026, 12), '28 Des campaign Des jalan');
{
  const w = isolir.broadcastServiceWindow({
    isolateDay: 2, fallbackDay: 2, campaignYear: 2026, campaignMonth: 12 });
  eq(w.periodLabel, 'Januari 2027', 'BC 28 Des isi tagihan Januari 2027');
  eq(w.label, '2 Januari 2027 – 2 Februari 2027', 'masa isolir-ke-isolir Januari');
  const targets = isolir.broadcastTargets([
    { id: 11, status: 'active', pppoe_username: 'a', phone: '081234567890', no_broadcast_tagihan: 1 },
    { id: 12, status: 'active', pppoe_username: 'b', phone: '+6281234567890', no_broadcast_tagihan: 0 },
    { id: 13, status: 'active', pppoe_username: 'c', phone: '81234567891', no_broadcast_tagihan: 0 },
  ], { includeSuspended: true });
  eq(targets.map((c) => c.id).join(','), '12,13',
    'centang Jangan-di-BC dilewati, senomor lain tetap target');
  const grup = isolir.groupBroadcastRecipients([
    { id: 21, phone: '81200000001' }, { id: 22, phone: '+62 0812 0000 0001' },
    { id: 23, phone: '081300000001' }], new Set());
  eq(grup.targets.length, 2, 'dedupe nomor: ejaan sama satu target');
  eq(grup.targets[0].ids.join(','), '21,22', 'dedupe nomor: semua id satu grup');
}

/* ---------- P1-1: generate melaporkan yang dilewati ---------- */
const skipped = new Map();
const created = billingSvc.generateMonthlyInvoices(1, 2027, {
  includeSuspended: true,
  onSkipped: (cust, reason, message) =>
    skipped.set(Number(cust.id), { reason, message }),
});
eq(created, 2, 'generate Januari: hanya 2 tagihan sehat terbit (nilai kembali tetap angka)');
eq(skipped.get(2).reason, 'tanpa-paket', 'generate: tanpa paket dilaporkan dilewati');
eq(skipped.get(3).reason, 'harga-rusak', 'generate: paket rusak dilaporkan dilewati');
eq(skipped.get(4).reason, 'paket-tidak-ada', 'generate: paket hilang dilaporkan dilewati');
eq(skipped.get(5).reason, 'prepaid', 'generate: prabayar habis dilaporkan dilewati');
eq(skipped.get(6).reason, 'prepaid', 'generate: prabayar aktif dilaporkan dilewati');
ok(!skipped.has(1) && !skipped.has(7) && !skipped.has(8),
  'generate: sehat + Januari sudah lunas tidak dilaporkan dilewati');
const janInv = (id) => db.prepare(
  'SELECT * FROM invoices WHERE customer_id=? AND period_month=1 AND period_year=2027').get(id);
eq(janInv(1).status, 'unpaid', 'tagihan Januari sehat terbit unpaid');
eq(janInv(1).amount, 150000, 'nominal Januari sehat utuh');
eq(janInv(7).status, 'paid', 'tagihan Januari yang sudah lunas tetap lunas');
for (const id of [2, 3, 4, 5, 6]) {
  ok(!janInv(id), 'tagihan Januari pelanggan #' + id + ' memang tidak terbit');
}
eq(billingSvc.generateMonthlyInvoices(1, 2027, { includeSuspended: true }), 0,
  'generate ulang tanpa onSkipped: perilaku lama, tidak dobel');

/* ---------- P1-1: keputusan tahan pesan lunas ---------- */
const holdOf = (id) => isolir.broadcastNextInvoiceHold({
  customer: customerSvc.getCustomerById(id),
  nextInvoice: janInv(id) || null,
  campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 });
eq(holdOf(2).reason, 'tanpa-paket', 'tahan: tanpa paket tidak dapat pesan lunas');
eq(holdOf(3).reason, 'tagihan-bulan-depan-belum-terbit',
  'tahan: paket rusak/tagihan belum terbit tidak dapat pesan lunas');
eq(holdOf(4).reason, 'paket-tidak-ditemukan',
  'tahan: paket hilang tidak dapat pesan lunas');
eq(holdOf(5).reason, 'prabayar-habis',
  'tahan: prabayar habis di tengah masa Januari tidak dapat pesan lunas');
eq(holdOf(6), null,
  'prabayar masa aktif melewati masa Januari: memang tidak ada kewajiban, pesan lunas boleh');
eq(holdOf(7), null, 'tagihan Januari ada dan lunas: pesan lunas sopan boleh');
eq(holdOf(1), null, 'tagihan Januari unpaid: pesan tagihan+QR, bukan ditahan');
eq(holdOf(8), null, 'tagihan Januari unpaid kedua: tidak ditahan');
eq(isolir.broadcastNextInvoiceHold({
  customer: customerSvc.getCustomerById(1),
  nextInvoice: { status: 'pending', amount: 150000 },
  campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 }).reason,
  'status-tagihan-bulan-depan-asing',
  'tahan: status tagihan bulan depan asing belum terbukti lunas');
eq(isolir.broadcastNextInvoiceHold({
  customer: { ...customerSvc.getCustomerById(6),
    expired_at: '2027-02-02 12:00:00' },
  nextInvoice: null,
  campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 }), null,
  'prabayar habis tepat akhir masa Januari (2 Feb 12.00): lunas masa itu');
eq(isolir.broadcastNextInvoiceHold({
  customer: { ...customerSvc.getCustomerById(6),
    expired_at: '2027-02-02 11:59:00' },
  nextInvoice: null,
  campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 }).reason,
  'prabayar-habis', 'prabayar habis sebelum akhir masa Januari: ditahan');
eq(isolir.broadcastNextInvoiceHold({
  customer: customerSvc.getCustomerById(1),
  nextInvoice: { status: 'pending', amount: 0 },
  campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 }), null,
  'tagihan bulan depan Rp0: tidak ada kewajiban, tidak ditahan');

/* ---------- P1-1: wiring campaign (statik, cron tidak dijalankan) ---------- */
{
  const cron = read('services/cronService.js');
  ok(cron.includes('onSkipped: (cust, reason, message)'),
    'cron BC28 menerima laporan generate dilewati');
  ok(cron.includes('isolirSchedule.broadcastNextInvoiceHold({'),
    'cron BC28 memakai keputusan tahan sebelum kirim');
  const heldBlock = cron.slice(cron.indexOf('const heldBcGroups = []'),
    cron.indexOf('// Preflight QRIS'));
  ok(heldBlock.includes('heldSet') && heldBlock.includes('keptTargets'),
    'grup tertahan dikeluarkan dari target kirim sesi ini');
  ok(!heldBlock.includes('sentIds.add') &&
     !heldBlock.includes('terminalFailedIds.add'),
    'grup tertahan tidak ditandai terkirim/terminal');
  ok(heldBlock.includes("_bcNotify('held-generate'") &&
     heldBlock.includes('TIDAK ditandai selesai'),
    'grup tertahan dialert ke admin');
  ok(cron.includes('retryableFailed += heldBcGroups.length'),
    'campaign tidak selesai selama ada grup tertahan');
  const emptyIdx = cron.indexOf('if (heldBcGroups.length) {',
    cron.indexOf('targetCustomers.length === 0'));
  const doneEmptyIdx = cron.indexOf("_bcNotify('done-empty'");
  ok(emptyIdx > 0 && emptyIdx < doneEmptyIdx,
    'semua target tertahan: kembali sebelum done-empty');
  ok(cron.includes('heldFresh') &&
     cron.includes("lastBlockedReason = 'generate-next-invoice-held'"),
    'cek ulang bukti tagihan bulan depan tepat sebelum claim/kirim');
}

/* ---------- P1-2: WA isolir vs pembayaran saat antre ---------- */
db.exec(`
INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, expired_at) VALUES
  (21, 'Antre Bayar Fixture', '081200000021', 1, 1, 'antrebayar', 'suspended', NULL),
  (22, 'Masih Menunggak Fixture', '081200000022', 1, 1, 'masihtunggak', 'suspended', NULL),
  (23, 'Sudah Lunas Fixture', '081200000023', 1, 1, 'sudahlunas', 'suspended', NULL),
  (24, 'Prabayar Habis WA Fixture', '081200000024', 2, 1, 'prabayarhabiswa', 'suspended', '2020-01-01 00:00:00'),
  (25, 'Prabayar Aktif WA Fixture', '081200000025', 2, 1, 'prabayaraktifwa', 'suspended', '2099-01-01 00:00:00'),
  (26, 'Retry Lunas Fixture', '081200000026', 1, 1, 'retrylunas', 'suspended', NULL),
  (27, 'Retry Tunggak Fixture', '081200000027', 1, 1, 'retrytunggak', 'suspended', NULL);
INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status) VALUES
  (2101, 21, 12, 2026, 150000, 'unpaid'),
  (2201, 22, 12, 2026, 150000, 'unpaid'),
  (2301, 23, 12, 2026, 150000, 'paid'),
  (2601, 26, 12, 2026, 150000, 'unpaid'),
  (2701, 27, 12, 2026, 150000, 'unpaid');
`);
const resetGuardClock = () => { waGuard._state.lastSentAt = 0; };

(async () => {
  eq(customerSvc.isolirWaStillDue(customerSvc.getCustomerById(21)), true,
    'tunggakan Des jatuh tempo (isolir tgl 2, hari ini 26 Des): WA isolir sah');
  eq(customerSvc.isolirWaStillDue(customerSvc.getCustomerById(23)), false,
    'sudah lunas walau status suspended: WA isolir tidak sah');
  eq(customerSvc.isolirWaStillDue(customerSvc.getCustomerById(24)), true,
    'prabayar habis: WA isolir sah');
  eq(customerSvc.isolirWaStillDue(customerSvc.getCustomerById(25)), false,
    'prabayar masih aktif: WA isolir tidak sah');

  // Antrean waGuard asli ditahan satu kiriman penghalang;
  // WA isolir masuk antre di belakangnya, lalu pelanggan bayar.
  resetGuardClock();
  let releaseBlocker;
  // Penghalang berakhir gagal terbukti agar lastSentAt waGuard
  // tidak memaksa fixture menunggu jeda isolir 15 detik.
  const blockerPromise = new Promise((_, reject) => {
    releaseBlocker = () => reject(new Error('penghalang fixture selesai'));
  });
  const blockerRun = waGuard.run(
    { to: '081200000099', text: 'penghalang fixture',
      category: 'manual', dedupeKey: 'fixture-blocker-p1' },
    () => blockerPromise);
  await sleep(30);
  const sendPromise = customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(21), true, { campaignDate: '2026-12-26' });
  await sleep(80);
  eq(waSent.length, 0, 'WA isolir masih antre waGuard, belum keluar');
  db.prepare("UPDATE invoices SET status='paid' WHERE id=2101").run();
  eq(db.prepare('SELECT status FROM customers WHERE id=21').get().status,
    'suspended', 'bayar saat antre: status masih suspended (bukan status yang dicek)');
  resetGuardClock();
  releaseBlocker();
  await blockerRun.catch(() => {});
  const cancelled = await sendPromise;
  eq(cancelled.cancelledPaid, true,
    'bayar saat WA antre waGuard: kirim dibatalkan tepat sebelum keluar');
  eq(waSent.length, 0, 'WA isolir QR lama tidak terkirim sesudah bayar');
  eq(m34.peekBroadcastRecipient(db, {
    campaign: 'isolir:2026-12-26', customerId: 21,
    phone: '081200000021' }).claimed, false,
    'klaim WA isolir yang dibatalkan dilepas');

  resetGuardClock();
  const sent22 = await customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(22), true, { campaignDate: '2026-12-26' });
  eq(sent22.sent, true, 'masih menunggak jatuh tempo: WA isolir tetap terkirim');
  eq(waSent.length, 1, 'satu WA isolir terkirim untuk penunggak');
  ok(waSent[0].text.includes('Masih Menunggak Fixture') &&
     waSent[0].text.includes('150.000'),
    'isi pesan isolir sopan + nominal tidak berubah');
  resetGuardClock();
  const dup22 = await customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(22), true, { campaignDate: '2026-12-26' });
  eq(dup22.duplicate, true, 'WA isolir hari yang sama tidak dobel');
  eq(waSent.length, 1, 'duplikat tidak mengirim lagi');

  resetGuardClock();
  const lunas23 = await customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(23), true, { campaignDate: '2026-12-26' });
  eq(lunas23.cancelledPaid, true, 'sudah lunas sebelum antre: WA isolir dibatalkan');
  eq(waSent.length, 1, 'pelanggan lunas tidak menerima WA isolir');

  resetGuardClock();
  const aktif25 = await customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(25), true, { campaignDate: '2026-12-26' });
  eq(aktif25.cancelledPaid, true, 'prabayar masih aktif: WA isolir dibatalkan');
  resetGuardClock();
  const habis24 = await customerSvc.sendIsolirWhatsApp(
    customerSvc.getCustomerById(24), true, { campaignDate: '2026-12-26' });
  eq(habis24.sent, true, 'prabayar habis: WA isolir tetap terkirim');
  eq(waSent.length, 2, 'hanya penunggak + prabayar habis yang menerima WA');

  // Jalur susulan/retry: penanda jatuh tempo, lalu bayar.
  const middayWibMs = Date.UTC(2026, 11, 26, 5, 0, 0); // 12.00 WIB
  for (const id of [26, 27]) {
    customerSvc.scheduleIsolirWaRetry(id, {
      attempts: 1, campaignDate: '2026-12-26',
      error: 'fixture', mikrotikOk: true, nowMs: middayWibMs });
    const marker = customerSvc.readIsolirWaRetry(id);
    db.saveAppSetting('isolir_wa_retry:' + id, JSON.stringify({
      ...marker, nextRetryTs: middayWibMs - 1000 }));
  }
  db.prepare("UPDATE invoices SET status='paid' WHERE id=2601").run();
  resetGuardClock();
  const retryLunas = await customerSvc.attemptIsolirWaRetry(
    26, customerSvc.getCustomerById(26), true, middayWibMs);
  eq(retryLunas.cancelledPaid, true,
    'WA susulan: sudah lunas dibatalkan, bukan dikirim');
  eq(customerSvc.readIsolirWaRetry(26), null,
    'WA susulan lunas: penanda retry dibersihkan, tidak dikejar lagi');
  eq(waSent.length, 2, 'WA susulan lunas tidak terkirim');
  resetGuardClock();
  const retryTunggak = await customerSvc.attemptIsolirWaRetry(
    27, customerSvc.getCustomerById(27), true, middayWibMs);
  eq(retryTunggak.sent, true, 'WA susulan masih menunggak: tetap terkirim');
  eq(customerSvc.readIsolirWaRetry(27), null,
    'WA susulan terkirim: penanda retry dibersihkan');
  eq(waSent.length, 3, 'WA susulan penunggak terkirim sekali');

  const custSrc = read('services/customerService.js');
  ok(custSrc.includes("require('../utils/waGuard').run({") &&
     custSrc.includes('isolirWaStillDue(getCustomerById(customer.id)'),
    'cek tunggakan di dalam antrean waGuard tepat sebelum kirim asli');
  ok((custSrc.match(/cancelledPaid/g) || []).length >= 6,
    'jalur utama + susulan menangani cancelledPaid tanpa retry');

  console.log(`\n${n} pemeriksaan P1 BC/WA isolir lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
