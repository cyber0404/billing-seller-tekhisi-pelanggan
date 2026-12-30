'use strict';
/* BC28 bulan depan + isolir 12.00 + auto payment: fixture saja.
   Tanpa WA/BC/isolir/bayar live, tanpa MikroTik asli (stub),
   nominal Januari fixture tidak diubah. Jalankan:
   node tests/bc28-isolir-autopayment-20261226.test.js */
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
  promo_cycles INTEGER DEFAULT 0, prorate_first_invoice INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
  package_id INTEGER, router_id INTEGER, olt_id INTEGER, odp_id INTEGER,
  pppoe_username TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
  status TEXT DEFAULT 'active', expired_at TEXT, auto_isolate INTEGER DEFAULT 1,
  isolate_day INTEGER DEFAULT 2, connection_type TEXT DEFAULT 'pppoe',
  static_ip TEXT DEFAULT '', mac_address TEXT DEFAULT '',
  hotspot_username TEXT DEFAULT '', hotspot_password TEXT DEFAULT '',
  hotspot_profile TEXT DEFAULT '', balance INTEGER DEFAULT 0,
  no_broadcast_tagihan INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, created_at TEXT DEFAULT '2026-12-01 09:00:00');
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
INSERT INTO packages (id, name, price) VALUES (1, 'Paket Asli 20 Mbps', 150000);
`);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};
db.saveAppSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
};

const mikrotikStub = {
  fail: false, calls: [],
  async setPppoeProfile(user, profile, routerId) {
    this.calls.push(['pppoe', user, profile, routerId]);
    if (this.fail) throw new Error('MikroTik fixture tidak terjangkau');
    return true;
  },
  async ensurePppoeIsolated(user, profile, routerId) {
    this.calls.push(['pppoe-isolir', user, profile, routerId]);
    if (this.fail) throw new Error('MikroTik fixture tidak terjangkau');
    return { verified: true, kicked: 1 };
  },
  async ensurePppProfileIsolirAddressListHook() { return { ok: true }; },
  async manageStaticIp() {
    this.calls.push(['static']);
    if (this.fail) throw new Error('MikroTik fixture tidak terjangkau');
    return true;
  },
  async setHotspotUserDisabled() {
    this.calls.push(['hotspot']);
    if (this.fail) throw new Error('MikroTik fixture tidak terjangkau');
    return true;
  },
  async upsertHotspotUser() {
    this.calls.push(['hotspot-upsert']);
    if (this.fail) throw new Error('MikroTik fixture tidak terjangkau');
    return true;
  },
};
let waEnabledFixture = false;
const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'whatsapp_enabled') return waEnabledFixture;
    if (key === 'wa_guard_quiet_disabled') return true;
    if (key === 'public_base_url') return 'https://www.gobes.my.id';
    if (key === 'qris_static_payload') return '';
    if (key === 'multi_router_mode') return 'disabled';
    if (key === 'isolir_day') return 2;
    return def;
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(2026, 11, 26, 12, 0, 0),
  getWibDateString: () => '2026-12-26',
  getWibNow: () => new Date(2026, 11, 26, 12, 0, 0),
  getBroadcastDelaySeconds: () => 15,
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/mikrotikService$/.test(request)) return mikrotikStub;
  if (/metaWhatsappService$|fonnteWhatsappService$/.test(request)) return {};
  if (/billingService$/.test(request)) {
    return {
      generateInvoiceForCustomer: () => ({ created: false }),
      getUnpaidInvoicesByCustomerId: (id) => db.prepare(
        "SELECT * FROM invoices WHERE customer_id=? AND status='unpaid'").all(id),
    };
  }
  return origLoad.apply(this, arguments);
};

const isolir = require('../utils/isolirSchedule');
const m33 = require('../services/moneyAudit33Service');
const m34 = require('../services/moneyAudit34Service');
const wa = require('../services/whatsappService');
const uniqueSvc = require('../services/uniqueCodeService');
const customerSvc = require('../services/customerService');

/* ---------- Dedupe nomor 812 -> 62812 ---------- */
for (const ejaan of ['81200000001', '081200000001', '6281200000001',
    '+62 812-0000-0001', '+62 0812 0000 0001']) {
  eq(isolir.broadcastPhoneKey(ejaan), '6281200000001',
    'dedupe nomor ejaan ' + ejaan + ' -> 62812…');
  eq(m33.normalizePhone(ejaan), '6281200000001',
    'normalizePhone ejaan ' + ejaan + ' -> 62812…');
}
{
  const grup = isolir.groupBroadcastRecipients([
    { id: 1, phone: '81200000001' },
    { id: 2, phone: '081200000001' },
    { id: 3, phone: '6281200000001' },
    { id: 4, phone: '081300000001' },
  ], new Set());
  eq(grup.targets.length, 2, 'grup BC: 3 ejaan nomor sama = 1 target');
  eq(grup.targets[0].ids.join(','), '1,2,3', 'grup BC: semua id satu nomor ditandai');
}

/* ---------- Kejar BC terbatas 14 hari + baseline ---------- */
const keyDes = isolir.broadcastKey(2026, 12);
const keyJan = isolir.broadcastKey(2027, 1);
const keyNov = isolir.broadcastKey(2026, 11);
// Tanpa baseline/progres (wrapper kompatibel): Nov basi tidak
// dikejar 26/27 Des; 28 Des campaign Des yang jalan.
eq(isolir.broadcastDue(new Date(2026, 11, 26, 9), new Set()).due,
  false, '26 Des: sisa Nov tidak dikejar');
eq(isolir.broadcastDue(new Date(2026, 11, 27, 9), new Set()).due,
  false, '27 Des: sisa Nov tidak dikejar');
eq(isolir.broadcastDue(new Date(2026, 11, 28, 9), new Set()).key,
  keyDes, 'BC28 Des jalan tanggal 28 (kunci Des)');
eq(isolir.broadcastDue(new Date(2026, 11, 28, 9),
  new Set([keyNov])).key,
  keyDes, 'Nov selesai pun kunci 28 Des tetap Des');
eq(isolir.broadcastDue(new Date(2026, 11, 29, 9), new Set()).key,
  keyDes, 'BC Des dikejar 29 Des, bukan Nov');
eq(isolir.broadcastDue(new Date(2027, 0, 1, 9), new Set()).key,
  keyDes, 'BC Des dikejar 1 Jan');
eq(isolir.broadcastDue(new Date(2027, 0, 5, 9), new Set()).key,
  keyDes, 'BC Des tetap dikejar lewat 1 Jan (5 Jan)');
eq(isolir.broadcastDue(new Date(2027, 0, 11, 9), new Set()).due,
  true, 'hari ke-14 sejak 28 Des masih dikejar');
eq(isolir.broadcastDue(new Date(2027, 0, 12, 9), new Set()).due,
  false, 'hari ke-15: Des kedaluwarsa, tidak dikirim basi');
eq(isolir.broadcastDue(new Date(2027, 0, 12, 9), new Set()).closeKeys.join(','),
  keyDes, '12 Jan: campaign Des masuk closeKeys expired');
eq(isolir.broadcastDue(new Date(2027, 0, 27, 9), new Set()).due,
  false, '27 Jan: Des basi tidak dikejar lagi');
eq(isolir.broadcastDue(new Date(2027, 0, 28, 9), new Set()).key,
  keyJan, 'server hidup 28 Jan: campaign Jan jalan, Des tidak memblokir');
eq(isolir.broadcastDue(new Date(2027, 0, 29, 9), new Set([keyDes])).key,
  keyJan, 'campaign Jan dikejar 29 Jan');
eq(isolir.broadcastDue(new Date(2027, 0, 29, 9), new Set([keyDes, keyJan])).due,
  false, 'campaign selesai tidak dikirim dobel');
eq(isolir.broadcastDue(new Date(2027, 1, 10, 9), new Set([keyDes])).key,
  keyJan, 'BC Jan dikejar 10 Feb bila belum selesai (dalam 14 hari)');
// Dengan baseline Des 2026: Nov sebagian tidak pernah due.
{
  const progNovSebagian = { [keyNov]: JSON.stringify({ sentIds: [1, 2], done: false }) };
  const dec27 = isolir.broadcastDecision(new Date(2026, 11, 27, 9),
    { baseline: '2026-12', progressByKey: progNovSebagian });
  eq(dec27.due, false, 'baseline Des: 27 Des Nov sebagian tidak due');
  eq(dec27.closeKeys.join(','), keyNov, 'Nov pra-baseline masuk closeKeys');
  const dec28 = isolir.broadcastDecision(new Date(2026, 11, 28, 9),
    { baseline: '2026-12', progressByKey: progNovSebagian });
  eq(dec28.due, true, 'baseline Des: 28 Des due walau Nov sebagian');
  eq(dec28.key, keyDes, 'baseline Des: kunci 28 Des = Des');
}

/* ---------- Masa isolir-ke-isolir bulan depan ---------- */
{
  const w = isolir.broadcastServiceWindow({
    isolateDay: 2, fallbackDay: 2, campaignYear: 2026, campaignMonth: 12 });
  eq(w.periodLabel, 'Januari 2027', 'BC Des: periode tagihan Januari 2027');
  eq(w.label, '2 Januari 2027 – 2 Februari 2027',
    'masa isolir tgl 2 ke isolir berikutnya');
  eq(w.nextIsolateLabel, '2 Februari 2027', 'isolir berikutnya 2 Feb');
  const w5 = isolir.broadcastServiceWindow({
    isolateDay: 5, fallbackDay: 2, campaignYear: 2026, campaignMonth: 12 });
  eq(w5.label, '5 Januari 2027 – 5 Februari 2027', 'masa isolir tgl 5 custom');
  const w31 = isolir.broadcastServiceWindow({
    isolateDay: 31, fallbackDay: 2, campaignYear: 2027, campaignMonth: 1 });
  eq(w31.startLabel, '28 Februari 2027', 'isolir tgl 31 di Feb pendek = 28');
  eq(w31.label, '28 Februari 2027 – 31 Maret 2027', 'masa tgl 31 Feb-Mar');
}

/* ---------- Ringkasan BC bulan depan ---------- */
{
  const cust = { id: 7, name: 'Fixture' };
  const invs = [
    { id: 1, customer_id: 7, period_month: 11, period_year: 2026, amount: 150000, status: 'unpaid' },
    { id: 2, customer_id: 7, period_month: 12, period_year: 2026, amount: 150000, status: 'unpaid' },
    { id: 3, customer_id: 7, period_month: 1, period_year: 2027, amount: 150000, status: 'unpaid' },
    { id: 4, customer_id: 7, period_month: 2, period_year: 2027, amount: 150000, status: 'unpaid' },
    { id: 5, customer_id: 8, period_month: 1, period_year: 2027, amount: 999000, status: 'unpaid' },
  ];
  const sum = m33.broadcastSummaryForCustomer(cust, invs, { year: 2026, month: 12 });
  eq(sum.total, 450000, 'BC Des: tunggakan Nov+Des+Januari, Februari tidak ikut');
  eq(sum.invoices.map((i) => i.id).join(','), '1,2,3', 'BC Des: invoice terpilih persis');
  const lunas = m33.broadcastSummaryForCustomer(cust,
    invs.map((i) => i.id === 3 ? { ...i, status: 'paid' } : i)
      .filter((i) => i.id >= 3),
    { year: 2026, month: 12 });
  eq(lunas.total, 0, 'Januari lunas: ringkasan BC nol (pesan lunas)');
}

/* ---------- Pesan sopan elegan + fakta + PDF OTP ---------- */
{
  const lama = 'Assalamualaikum, selamat pagi Kak Budi.\n\nTagihan Anda.\n\nSalam,\nTim Gobes Net';
  const pesan = wa.ensureBroadcast28Facts(lama, {
    paid: false, paket: 'Paket Asli 20 Mbps', periode: 'Januari 2027',
    masaLayanan: '2 Januari 2027 – 2 Februari 2027',
    total: 150000, qrisNominal: 150123 });
  for (const frag of ['Paket Asli 20 Mbps', 'Januari 2027',
      '2 Januari 2027 – 2 Februari 2027', 'Rp 150.000', 'Rp 150.123',
      'www.gobes.my.id', 'PDF', 'OTP']) {
    ok(pesan.includes(frag), 'pesan BC memuat: ' + frag);
  }
  eq(wa.ensureBroadcast28Facts(pesan, {
    paid: false, paket: 'Paket Asli 20 Mbps', periode: 'Januari 2027',
    masaLayanan: '2 Januari 2027 – 2 Februari 2027',
    total: 150000, qrisNominal: 150123 }), pesan,
    'fakta BC tidak didobel');
  const lunas = wa.ensureBroadcast28Facts(
    wa.renderBroadcastPaidTemplate('', {
      nama: 'Budi', greetingName: 'Budi', paket: 'Paket Asli 20 Mbps',
      periode: 'Januari 2027', company: 'GOBESNET',
      link: 'https://www.gobes.my.id/customer/login' }),
    { paid: true, paket: 'Paket Asli 20 Mbps', periode: 'Januari 2027',
      masaLayanan: '2 Januari 2027 – 2 Februari 2027', total: 0, qrisNominal: 0 });
  ok(/terima kasih/i.test(lunas) && /sudah lunas/i.test(lunas),
    'pesan lunas sopan + terima kasih');
  ok(!/qris|Rp 0/i.test(lunas), 'pesan lunas tanpa QRIS/Rp0');
  ok(lunas.includes('www.gobes.my.id') && lunas.includes('OTP'),
    'pesan lunas memuat baris PDF OTP');
  const isolirMsg = wa.renderIsolirTemplate('', {
    nama: 'Budi', paket: 'Paket Asli 20 Mbps', tagihan: '150.000',
    qrisNominal: '150.123', qrisAttached: true, periode: 'Januari 2027',
    link: 'https://www.gobes.my.id/customer/login', company: 'GOBESNET' });
  ok(/mohon maaf/i.test(isolirMsg) && /terima kasih/i.test(isolirMsg),
    'pesan isolir sopan (mohon maaf + terima kasih)');
  ok(isolirMsg.includes('www.gobes.my.id') && isolirMsg.includes('OTP'),
    'pesan isolir memuat baris PDF OTP');
}

/* ---------- QR snapshot + nominal Januari utuh ---------- */
db.exec(`
INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, isolate_day)
  VALUES (7, 'Fixture Tujuh', '81200000007', 1, 1, 'fixture7', 'aktif', 2);
INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status) VALUES
  (101, 7, 12, 2026, 100000, 'unpaid'),
  (102, 7, 1, 2027, 150000, 'unpaid'),
  (103, 7, 2, 2027, 150000, 'unpaid');
`);
{
  const ensured = uniqueSvc.ensureInvoiceQrisUnique(
    { id: 101 }, false, { campaign: { year: 2026, month: 12 } });
  eq(ensured.baseAmount, 250000, 'QR BC Des: basis Des+Januari');
  eq(ensured.snapshotIds.join(','), '101,102', 'snapshot QR = Des+Januari saja');
  eq(ensured.amountUnique - ensured.uniqueCode, 250000, 'nominal QR = basis + kode');
  eq(db.prepare('SELECT amount FROM invoices WHERE id=102').get().amount, 150000,
    'nominal Januari tidak diubah');
  const matched = db.prepare('SELECT * FROM invoices WHERE id=101').get();
  const others = db.prepare('SELECT * FROM invoices WHERE id IN (102,103)').all();
  const plan = uniqueSvc.planCombinedInvoiceSettlement({
    paidAmount: ensured.amountUnique, matchedInvoice: matched,
    otherUnpaidInvoices: others });
  eq(plan.ambiguous, false, 'bayar QR BC: tidak ambigu walau Februari ada');
  eq(plan.settleOtherIds.join(','), '102', 'bayar QR BC: Januari ikut lunas, Februari tidak');
  // QR lama komposisi berubah: Januari sudah dibayar tunai.
  const planBerubah = uniqueSvc.planCombinedInvoiceSettlement({
    paidAmount: ensured.amountUnique, matchedInvoice: matched,
    otherUnpaidInvoices: others.filter((o) => o.id === 103) });
  eq(planBerubah.ambiguous, true, 'QR lama komposisi berubah = review');
  eq(planBerubah.settleOtherIds.length, 0, 'QR lama berubah: invoice lain ditahan');
  // QR lama nominal berubah.
  const planNominal = uniqueSvc.planCombinedInvoiceSettlement({
    paidAmount: ensured.amountUnique + 50000, matchedInvoice: matched,
    otherUnpaidInvoices: others });
  eq(planNominal.ambiguous, true, 'QR lama nominal berubah = review');
}

/* ---------- Tabrakan nominal voucher/topup ---------- */
db.exec(`
INSERT INTO public_voucher_orders (id, price, status, qris_unique_code, qris_amount_unique)
  VALUES (201, 50000, 'pending', 123, 50123);
INSERT INTO agent_topup_requests (id, agent_id, amount, status, qris_unique_code, qris_amount_unique, payment_payload)
  VALUES (301, 1, 50000, 'pending', 124, 50124, '{"total_amount":99999}');
`);
{
  eq(uniqueSvc.isQrisAmountAvailable(50123), false,
    'nominal voucher pending tidak tersedia untuk topup/invoice');
  eq(uniqueSvc.isQrisAmountAvailable(50124), false,
    'nominal kolom topup seller tidak tersedia walau payload beda');
  const alloc = uniqueSvc.allocateUniqueCode(50000,
    { randomize: false, skipCleanup: true });
  ok(![50123, 50124].includes(alloc.amountUnique),
    'alokasi baru menghindari tabrakan voucher+topup seller');
  // Pagar trigger lintas tabel.
  require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db, { force: true });
  let clash = null;
  try {
    db.prepare(`INSERT INTO customer_topup_requests
      (id, customer_id, amount, status, qris_amount_unique)
      VALUES (401, 7, 50000, 'pending', 50123)`).run();
  } catch (e) { clash = e; }
  ok(clash && /tabrakan/.test(clash.message),
    'trigger: topup nominal sama voucher pending ditolak');
  eq(uniqueSvc.isExpiredRow(
    { payment_expires_at: '2026-12-26T10:00:00.000Z' },
    Date.parse('2026-12-26T12:00:00.000Z')), true,
    'kandidat voucher/topup kedaluwarsa terdeteksi');
  eq(uniqueSvc.isExpiredRow(
    { payment_expires_at: '2026-12-26 20:00:00' },
    Date.parse('2026-12-26T05:00:00.000Z')), false,
    'kandidat belum kedaluwarsa (WIB lokal) tetap sah');
}

/* ---------- Sidik jari tidak permanen ---------- */
{
  const t0 = Date.parse('2026-12-26T02:00:00.000Z');
  const c1 = m34.claimEwalletEvent(db, { fingerprintValue: 'fp-fixture', nowMs: t0 });
  eq(c1.claimed, true, 'sidik jari pertama diklaim');
  m34.finishEwalletEvent(db, c1.key, 'credited', { nowMs: t0 });
  eq(m34.claimEwalletEvent(db, { fingerprintValue: 'fp-fixture', nowMs: t0 + 3600000 }).claimed,
    false, 'sidik jari terkredit: redelivery 1 jam ditahan');
  eq(m34.claimEwalletEvent(db, {
    fingerprintValue: 'fp-fixture',
    nowMs: t0 + m34.EWALLET_FINGERPRINT_CREDIT_WINDOW_MS + 1000 }).claimed,
    true, 'sidik jari tidak permanen: lewat jendela boleh proses lagi');
  const e1 = m34.claimEwalletEvent(db, { eventId: 'ev-fixture', nowMs: t0 });
  m34.finishEwalletEvent(db, e1.key, 'credited', { nowMs: t0 });
  eq(m34.claimEwalletEvent(db, {
    eventId: 'ev-fixture', nowMs: t0 + 30 * 24 * 3600000 }).claimed,
    false, 'event ID terkredit tetap permanen');
}

/* ---------- Auto isolir status aktif + retry MikroTik ---------- */
(async () => {
  db.exec(`
  INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, isolate_day)
    VALUES (11, 'Fixture Sebelas', '081200000011', 1, 1, 'fixture11', 'aktif', 2),
           (12, 'Fixture Duabelas', '081200000012', 1, 1, 'fixture12', 'suspended', 2),
           (13, 'Fixture Tigabelas', '081200000013', 1, 1, 'fixture13', 'suspended', 2);
  INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
    VALUES (111, 11, 12, 2026, 150000, 'unpaid');
  `);
  const guard = m34.isolationGuard(db, 11, { now: new Date(2026, 11, 26, 12) });
  eq(guard.ok, true, "isolationGuard menerima status 'aktif'");

  // Imam 30 Des no.1: WA wajib terbukti terkirim sebelum isolir;
  // fixture ini menguji retry MikroTik, jadi WA stub sukses.
  waEnabledFixture = true;
  wa.sendWhatsAppMessage = async () => ({ sent: true, success: true });
  mikrotikStub.fail = true;
  const calls0 = mikrotikStub.calls.length;
  const r1 = await customerSvc.suspendCustomer(11);
  eq(r1.isolated, false, 'isolir MikroTik gagal tidak dinyatakan terisolir');
  eq(db.prepare('SELECT status FROM customers WHERE id=11').get().status,
    'suspended', "status 'aktif' berubah suspended walau MikroTik gagal");
  eq(customerSvc.hasMikrotikRetry('isolir', 11), true,
    'kegagalan MikroTik tercatat penanda retry');
  const r2 = await customerSvc.retrySuspendMikrotik(11);
  eq(r2.retryPending, true, 'retry saat MikroTik masih mati tetap pending');
  mikrotikStub.fail = false;
  const r3 = await customerSvc.retrySuspendMikrotik(11);
  eq(r3.isolated, true, 'retry MikroTik pulih: terisolir');
  eq(customerSvc.hasMikrotikRetry('isolir', 11), false, 'penanda retry bersih');
  const callsAfterRetry = mikrotikStub.calls.length;
  ok(callsAfterRetry > calls0, 'MikroTik stub benar-benar dipanggil retry');
  const r4 = await customerSvc.suspendCustomer(11);
  eq(r4.alreadyIsolated, true, 'isolir ulang: sudah terisolir, tidak dobel');
  eq(mikrotikStub.calls.length, callsAfterRetry,
    'isolir ulang tidak menyentuh MikroTik lagi');

  /* ---------- Buka isolir tidak dobel ---------- */
  const callsBuka0 = mikrotikStub.calls.length;
  const [a1, a2] = await Promise.all([
    customerSvc.activateCustomer(12),
    customerSvc.activateCustomer(12),
  ]);
  // 31 Des: yang kedua tidak percaya status database, ia
  // memverifikasi MikroTik terbuka (1 buka + 1 verifikasi).
  eq(mikrotikStub.calls.length, callsBuka0 + 2,
    'buka isolir paralel: sekali buka + sekali verifikasi MikroTik');
  ok(a1.activated && (a2.activated || a2.alreadyActive),
    'buka isolir paralel: keduanya hasil aktif jujur');
  const a3 = await customerSvc.activateCustomer(12);
  eq(a3.alreadyActive, true, 'buka isolir kedua: sudah aktif');
  eq(mikrotikStub.calls.length, callsBuka0 + 3,
    'buka isolir kedua memverifikasi MikroTik, bukan percaya database');

  mikrotikStub.fail = true;
  const b1 = await customerSvc.activateCustomer(13);
  eq(b1.activated, false, 'buka MikroTik gagal tidak dinyatakan aktif jaringan');
  eq(customerSvc.hasMikrotikRetry('aktivasi', 13), true,
    'buka gagal tercatat penanda retry');
  mikrotikStub.fail = false;
  const b2 = await customerSvc.activateCustomer(13);
  eq(b2.activated, true, 'buka ulang sesudah gagal = retry, bukan alreadyActive palsu');
  eq(customerSvc.hasMikrotikRetry('aktivasi', 13), false,
    'penanda retry buka bersih');

  /* ---------- Jadwal cron (statik, tanpa menjalankan cron) ---------- */
  const cron = read('services/cronService.js');
  ok(cron.includes("scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))"),
    'cron auto isolir pascabayar jam 12.00');
  ok(cron.includes("scheduleJob('15 * * * *', () => runAutoIsolate('catchup'))"),
    'cron retry MikroTik tiap jam');
  ok(cron.includes('broadcastSummaryForCustomer') &&
     cron.includes('generateMonthlyInvoices(_nextBc.m, _nextBc.y,'),
    'cron BC28 basis bulan depan + generate bulan depan');
  ok(cron.includes('ensureBroadcast28Facts') &&
     cron.includes('broadcastPhoneKey(c.phone)'),
    'cron BC28 fakta pesan + dedupe nomor ternormalisasi');
  const app = read('app-customer.js');
  ok(app.includes('notExpiredCand') && app.includes('qris_snapshot_ids'),
    'auto payment: kandidat kedaluwarsa disaring + snapshot terbaca');

  console.log(`\n${n} pemeriksaan BC28/isolir/auto-payment lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
