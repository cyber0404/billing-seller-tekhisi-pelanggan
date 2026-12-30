'use strict';
/* Regresi BC/isolir susulan 26 Des 2026 (fixture saja):
   1 isolir susulan pagi sesudah tanggalnya (termasuk ganti bulan),
     tidak pernah sebelum tanggal+pukul 12.00 WIB;
   2 suspended sebelum/saat BC tetap target QR Januari, campaign
     tidak done tanpanya (cek ulang akhir di cron);
   3 generate Januari 28 Des tidak mengaktifkan ditangguhkan dini;
   4 pesan BC memuat masa layanan + batas eksplisit
     'tanggal isolir pukul 12.00 WIB' + tanggalnya;
   5 buka isolir memakai setting isolir_day + WIB eksplisit;
   6 saklar/status berubah di tengah await MikroTik saat isolir:
     profil dikembalikan, tidak suspended, WA tidak dikirim.
   Tanpa WA/BC/isolir/bayar live: DB in-memory, MikroTik+WA stub.
   Jalankan: node tests/bc-isolir-susulan-20261226.test.js */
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

/* ---------- DB fixture + stub ---------- */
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
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT DEFAULT '');
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_price INTEGER, promo_cycles INTEGER DEFAULT 0,
  prorate_first_invoice INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
  package_id INTEGER, router_id INTEGER, olt_id INTEGER, odp_id INTEGER,
  pppoe_username TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
  status TEXT DEFAULT 'active', expired_at TEXT, auto_isolate INTEGER DEFAULT 1,
  isolate_day INTEGER DEFAULT 2, connection_type TEXT DEFAULT 'pppoe',
  static_ip TEXT DEFAULT '', mac_address TEXT DEFAULT '',
  hotspot_username TEXT DEFAULT '', hotspot_password TEXT DEFAULT '',
  hotspot_profile TEXT DEFAULT '', balance INTEGER DEFAULT 0,
  promo_cycles_used INTEGER DEFAULT 0, install_date TEXT,
  no_broadcast_tagihan INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  notes TEXT DEFAULT '', status TEXT DEFAULT 'unpaid',
  paid_at TEXT, paid_by_name TEXT DEFAULT '', invoice_number TEXT DEFAULT '',
  qris_unique_code INTEGER, qris_amount_unique INTEGER,
  qris_assigned_at TEXT, qris_snapshot_ids TEXT,
  qris_snapshot_total INTEGER, payment_expires_at TEXT,
  created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, price INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-28 09:00:00', updated_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-28 09:00:00', updated_at TEXT);
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
  status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  created_at TEXT DEFAULT '2026-12-28 09:00:00', updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, payment_expires_at TEXT,
  payment_payload TEXT, proof_url TEXT DEFAULT '', proof_status TEXT DEFAULT '',
  created_at TEXT DEFAULT '2026-12-28 09:00:00', updated_at TEXT);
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

const state = {
  nowWib: new Date(2026, 11, 28, 9, 0, 0), // 28 Des 2026 09.00 WIB
  isolirDaySetting: 2,
  autoIsolateEnabled: true,
};
const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'isolir_day') return state.isolirDaySetting;
    if (key === 'auto_isolate_enabled') return state.autoIsolateEnabled;
    if (key === 'whatsapp_enabled') return true;
    if (key === 'qris_static_enabled') return false;
    if (key === 'multi_router_mode') return 'disabled';
    if (key === 'public_base_url') return 'https://www.gobes.my.id';
    return def;
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(state.nowWib),
  getWibDateString: () => '2026-12-28',
  getWibNow: (instant) => instant instanceof Date
    ? new Date(instant) : new Date(state.nowWib),
  getBroadcastDelaySeconds: () => 15,
};
const mikrotikStub = {
  calls: [], onSetProfile: null,
  async setPppoeProfile(user, profile, routerId) {
    this.calls.push([user, profile, routerId]);
    if (this.onSetProfile) { const f = this.onSetProfile; this.onSetProfile = null; f(user, profile); }
    return true;
  },
  async ensurePppProfileIsolirAddressListHook() { return { ok: true }; },
  async ensurePppoeIsolated(user, profile, routerId) {
    this.calls.push([user, profile, routerId]);
    if (this.onSetProfile) { const f = this.onSetProfile; this.onSetProfile = null; f(user, profile); }
    return { verified: true, kicked: 1 };
  },
  async manageStaticIp() { return true; },
  async setHotspotUserDisabled() { return true; },
  async upsertHotspotUser() { return true; },
};
const waStub = {
  sent: [],
  async sendWhatsAppMessage(phone, msg) {
    this.sent.push([phone, msg]); return { sent: true };
  },
  normalizeIsolirTemplate: (t) => t,
  renderIsolirTemplate: () => 'pesan isolir fixture',
  DEFAULT_ISOLIR_TEMPLATE: 'pesan isolir fixture',
  formatUnpaidInvoicesSummary: (invs) => ({
    totalAmount: invs.reduce((s, i) => s + Number(i.amount || 0), 0),
    totalAmountStr: '150.000', periodText: 'Januari 2027',
    isMultiple: false, breakdownText: '' }),
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/mikrotikService$/.test(request)) return mikrotikStub;
  if (/metaWhatsappService$|fonnteWhatsappService$/.test(request)) return {};
  return origLoad.apply(this, arguments);
};

const isolir = require('../utils/isolirSchedule');
const waReal = require('../services/whatsappService');
// Modul WA asli sudah ter-cache: ganti fungsi kirim/template-nya
// dengan stub agar WA isolir fixture tidak pernah keluar.
waReal.sendWhatsAppMessage = waStub.sendWhatsAppMessage.bind(waStub);
waReal.normalizeIsolirTemplate = waStub.normalizeIsolirTemplate;
waReal.renderIsolirTemplate = waStub.renderIsolirTemplate;
waReal.formatUnpaidInvoicesSummary = waStub.formatUnpaidInvoicesSummary;
const m34 = require('../services/moneyAudit34Service');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');

/* ---------- 1) Isolir susulan pagi, tidak pernah dini ---------- */
const due = (now, extra = {}) => isolir.postpaidIsolationDue(
  { now, isolateDay: 2, fallbackDay: 2, unpaidCount: 1, ...extra });
eq(due(new Date(2027, 0, 2, 11, 59)), false, '2 Jan 11.59 belum isolir');
eq(due(new Date(2027, 0, 2, 12, 0)), true, '2 Jan 12.00 tepat isolir');
eq(due(new Date(2027, 0, 3, 7, 0)), true,
  'server mati lewat 12.00, hidup 3 Jan pagi: langsung dikejar');
eq(due(new Date(2027, 0, 1, 23, 0)), false, '1 Jan malam belum isolir');
eq(due(new Date(2027, 1, 1, 7, 0),
  { oldestUnpaidPeriodIndex: 2027 * 12 + 1 }), true,
  'tunggakan Januari, 1 Feb pagi dikejar (tidak menunggu 2 Feb)');
eq(isolir.postpaidIsolationDue({ now: new Date(2027, 1, 1, 7),
  isolateDay: 31, fallbackDay: 2, unpaidCount: 1,
  unpaidPeriods: [{ period_year: 2027, period_month: 1 }] }), true,
  'isolir tgl 31 Jan terlewat, 1 Feb pagi dikejar (bukan 28 Feb)');
eq(due(new Date(2026, 11, 28, 9),
  { oldestUnpaidPeriodIndex: 2027 * 12 + 1, unpaidCount: 1 }), false,
  'hanya tagihan Januari (depan) pada 28 Des: tidak isolir dini');
eq(due(new Date(2027, 0, 3, 7), { unpaidCount: 0 }), false,
  'sudah bayar: susulan tidak mengisolir');
{
  const cron = read('services/cronService.js');
  ok(cron.includes("scheduleJob('15 * * * *', () => runAutoIsolate('catchup'))") &&
     !cron.includes("if (getWibNow().getHours() >= 12) await runAutoIsolateInner('postpaid')"),
    'cron catchup isolir tidak lagi terhalang gerbang jam 12');
  ok(cron.includes('oldestUnpaidPeriodIndex: unpaidRow?.oldest_idx'),
    'cron isolir menilai periode tunggakan tertua');
}

/* ---------- 2) Suspended tetap target BC + done menahan ---------- */
{
  const cust = (id, status, extra = {}) => ({ id, status,
    pppoe_username: 'user' + id, phone: '0812000000' + id,
    no_broadcast_tagihan: 0, ...extra });
  const targets = isolir.broadcastTargets(
    [cust(1, 'active'), cust(2, 'suspended'), cust(3, 'ditangguhkan'),
     cust(4, 'inactive'), cust(5, 'suspended', { no_broadcast_tagihan: 1 })],
    { includeSuspended: true });
  eq(targets.map((c) => c.id).join(','), '1,2',
    'target BC: aktif + terisolir; ditangguhkan/nonaktif/centang tidak');
  const cron = read('services/cronService.js');
  ok(cron.includes('isolirSchedule.broadcastTargets(list, { includeSuspended: true })'),
    'cron BC includeSuspended selalu (bukan hanya catch-up)');
  ok(cron.includes('remainingNewEligibleBc') &&
     cron.includes("lastBlockedReason = 'new-eligible-pending'"),
    'cron BC cek ulang eligible baru sebelum done');
  ok(!cron.includes('includeSuspended: _bc.catchUp'),
    'cron BC tidak lagi membuang suspended di hari sama');
}

/* ---------- 3) Generate Januari 28 Des: tidak aktif dini ---------- */
db.exec(`
INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, isolate_day)
  VALUES (21, 'Aktif Fixture', '081200000021', 1, 1, 'fix21', 'active', 2),
         (22, 'Ditangguhkan Fixture', '081200000022', 1, 1, 'fix22', 'ditangguhkan', 2),
         (23, 'Terisolir Fixture', '081200000023', 1, 1, 'fix23', 'suspended', 2),
         (24, 'Nonaktif Fixture', '081200000024', 1, 1, 'fix24', 'inactive', 2);
INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
  VALUES (231, 23, 12, 2026, 150000, 'unpaid');
`);
{
  state.nowWib = new Date(2026, 11, 28, 9, 0, 0);
  const made = billingSvc.generateMonthlyInvoices(1, 2027,
    { includeSuspended: true });
  eq(made, 3, 'BC28 generate Januari: aktif+ditangguhkan+terisolir');
  eq(db.prepare('SELECT status FROM customers WHERE id=22').get().status,
    'ditangguhkan', 'generate Januari 28 Des TIDAK mengaktifkan ditangguhkan');
  eq(db.prepare('SELECT status FROM customers WHERE id=23').get().status,
    'suspended', 'generate Januari tidak mengaktifkan terisolir');
  eq(db.prepare(`SELECT COUNT(*) c FROM invoices
    WHERE customer_id=23 AND period_month=1 AND period_year=2027`).get().c, 1,
    'terisolir sebelum 28 punya tagihan Januari untuk QR BC');
  eq(db.prepare(`SELECT COUNT(*) c FROM invoices
    WHERE customer_id=24 AND period_month=1 AND period_year=2027`).get().c, 0,
    'nonaktif tidak di-generate');
  // Periode tiba: generate Januari ulang mengaktifkan ditangguhkan.
  state.nowWib = new Date(2027, 0, 1, 1, 5, 0);
  billingSvc.generateMonthlyInvoices(1, 2027);
  eq(db.prepare('SELECT status FROM customers WHERE id=22').get().status,
    'active', '1 Jan generate periode berjalan: ditangguhkan aktif');
  eq(db.prepare('SELECT status FROM customers WHERE id=23').get().status,
    'suspended', 'terisolir tetap terisolir sesudah generate Januari');
  state.nowWib = new Date(2026, 11, 28, 9, 0, 0);
}

/* ---------- 4) Pesan BC: masa + batas eksplisit ---------- */
{
  const w = isolir.broadcastServiceWindow({ isolateDay: 2, fallbackDay: 2,
    campaignYear: 2026, campaignMonth: 12 });
  const lama = 'Assalamualaikum, selamat pagi Kak Budi.\n\n' +
    'Mohon pembayaran sebelum tanggal isolir agar layanan lancar.\n\n' +
    'Salam hormat,\nTim Gobes Net';
  const pesan = waReal.ensureBroadcast28Facts(lama, {
    paid: false, paket: 'Paket Asli 20 Mbps', periode: w.periodLabel,
    masaLayanan: w.label, batasIsolir: w.startLabel,
    total: 150000, qrisNominal: 150123 });
  ok(pesan.includes('Masa layanan:* 2 Januari 2027 – 2 Februari 2027'),
    'pesan BC memuat masa layanan isolir-ke-isolir');
  ok(pesan.includes('sebelum tanggal isolir pukul 12.00 WIB (2 Januari 2027)'),
    'pesan BC memuat batas eksplisit tanggal isolir pukul 12.00 WIB + tanggal');
  eq(waReal.ensureBroadcast28Facts(pesan, {
    paid: false, paket: 'Paket Asli 20 Mbps', periode: w.periodLabel,
    masaLayanan: w.label, batasIsolir: w.startLabel,
    total: 150000, qrisNominal: 150123 }), pesan,
    'fakta masa+batas tidak didobel');
  const lunas = waReal.ensureBroadcast28Facts('Terima kasih, sudah lunas.', {
    paid: true, paket: 'Paket Asli 20 Mbps', periode: w.periodLabel,
    masaLayanan: w.label, batasIsolir: w.startLabel, total: 0, qrisNominal: 0 });
  ok(!lunas.includes('Batas pembayaran'), 'pesan lunas tanpa batas pembayaran');
  const cron = read('services/cronService.js');
  ok(cron.includes('{{batas_isolir}}') && cron.includes('batasIsolir: bcBatas'),
    'cron BC mengisi placeholder + fakta batas isolir');
}

/* ---------- 5) Buka isolir: setting isolir_day + WIB ---------- */
{
  const invJan = [{ period_year: 2027, period_month: 1 }];
  // isolate_day pelanggan kosong, setting isolir_day=5:
  eq(isolir.blockingUnpaidInvoices({ now: new Date(2027, 0, 3, 12),
    isolateDay: null, fallbackDay: 5, invoices: invJan }).length, 0,
    'setting isolir_day=5: 3 Jan tagihan Januari belum menahan buka');
  eq(isolir.blockingUnpaidInvoices({ now: new Date(2027, 0, 5, 11),
    isolateDay: null, fallbackDay: 5, invoices: invJan }).length, 0,
    '5 Jan sebelum 12.00 WIB belum menahan buka');
  eq(isolir.blockingUnpaidInvoices({ now: new Date(2027, 0, 5, 12),
    isolateDay: null, fallbackDay: 5, invoices: invJan }).length, 1,
    '5 Jan 12.00 WIB menahan buka');
  for (const f of ['services/billingService.js', 'app-customer.js',
      'services/customerService.js']) {
    const src = read(f);
    ok(src.includes("getSetting('isolir_day', 2)") &&
       src.includes('getWibNow()') &&
       !src.includes('fallbackDay: 2'),
      f + ': buka isolir pakai setting isolir_day + getWibNow, bukan hardcoded 2');
  }
}

/* ---------- 6) Balapan saklar/status di tengah await MikroTik ---------- */
(async () => {
  db.exec(`
  INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, isolate_day)
    VALUES (31, 'Balapan Saklar', '081200000031', 1, 1, 'fix31', 'active', 2),
           (32, 'Balapan Status', '081200000032', 1, 1, 'fix32', 'active', 2),
           (33, 'Isolir Normal', '081200000033', 1, 1, 'fix33', 'active', 2);
  INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
    VALUES (311, 31, 12, 2026, 150000, 'unpaid'),
           (321, 32, 12, 2026, 150000, 'unpaid'),
           (331, 33, 12, 2026, 150000, 'unpaid');
  `);
  state.nowWib = new Date(2026, 11, 28, 12, 0, 0);
  state.autoIsolateEnabled = true;

  // Saklar global dimatikan DI TENGAH await MikroTik.
  mikrotikStub.calls.length = 0; waStub.sent.length = 0;
  mikrotikStub.onSetProfile = () => { state.autoIsolateEnabled = false; };
  const rSaklar = await customerSvc.suspendCustomer(31);
  eq(rSaklar.isolated, false, 'saklar mati di tengah await: tidak terisolir');
  eq(rSaklar.reason, 'saklar-isolir-mati', 'alasan saklar mati jujur');
  eq(db.prepare('SELECT status FROM customers WHERE id=31').get().status,
    'active', 'saklar mati: status tidak jadi suspended');
  eq(mikrotikStub.calls.map((c) => c[1]).join(','),
    'isolir,Paket Asli 20 Mbps', 'saklar mati: profil MikroTik dikembalikan');
  eq(waStub.sent.length, 1, 'saklar mati di tengah MikroTik: WA sudah dikirim duluan (no.3), profil dikembalikan');
  state.autoIsolateEnabled = true;

  // Status diubah admin DI TENGAH await MikroTik.
  mikrotikStub.calls.length = 0; waStub.sent.length = 0;
  mikrotikStub.onSetProfile = () => {
    db.prepare("UPDATE customers SET status='inactive' WHERE id=32").run();
  };
  const rStatus = await customerSvc.suspendCustomer(32);
  eq(rStatus.isolated, false, 'status berubah di tengah await: tidak terisolir');
  eq(rStatus.reason, 'status-berubah', 'alasan status berubah jujur');
  eq(db.prepare('SELECT status FROM customers WHERE id=32').get().status,
    'inactive', 'status terbaru admin dipertahankan, tidak ditimpa suspended');
  eq(mikrotikStub.calls.map((c) => c[1]).join(','),
    'isolir,Paket Asli 20 Mbps', 'status berubah: profil MikroTik dikembalikan');
  eq(waStub.sent.length, 1, 'status berubah di tengah MikroTik: WA sudah dikirim duluan (no.3), profil dikembalikan');

  // Kontrol: isolir normal tetap jalan + WA sekali.
  mikrotikStub.calls.length = 0; waStub.sent.length = 0;
  const rNormal = await customerSvc.suspendCustomer(33);
  eq(rNormal.isolated, true, 'kontrol isolir normal tetap terisolir');
  eq(db.prepare('SELECT status FROM customers WHERE id=33').get().status,
    'suspended', 'kontrol status suspended');
  eq(waStub.sent.length, 1, 'kontrol WA isolir terkirim sekali (stub)');

  // Guard susulan ganti bulan lewat isolationGuard (DB fixture).
  db.exec(`
  INSERT INTO customers (id, name, phone, package_id, router_id, pppoe_username, status, isolate_day)
    VALUES (34, 'Susulan Feb', '081200000034', 1, 1, 'fix34', 'active', 31);
  INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
    VALUES (341, 34, 1, 2027, 150000, 'unpaid');
  `);
  const guardFeb = m34.isolationGuard(db, 34,
    { now: new Date(2027, 1, 1, 7, 0, 0) });
  // getWibNow stub meneruskan instant apa adanya (sudah WIB fixture).
  eq(guardFeb.ok, true, 'guard: tunggakan Jan isolir tgl 31, 1 Feb pagi boleh isolir');

  console.log(`\n${n} pemeriksaan BC/isolir susulan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
