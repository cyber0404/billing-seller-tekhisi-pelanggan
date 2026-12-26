'use strict';
/* P1 audit manifest 2026.12.26.163833 (bagian web, fixture
   lokal saja; tanpa bayar/BC/isolir/WA live, nominal Januari
   tidak diubah):
   1 WA cektagihan/kirimqris satu basis bayar-dulu s.d. bulan
     depan (Des+Jan, Februari tidak ikut), caption = nominal
     QR persis, ensure gagal/hanya Februari tanpa QR polos.
   2 Nominal tampil dashboard/cek publik/API = nominal QR basis.
   3 BC cek ulang di dalam antrean waGuard: bayar/centang/
     nomor/status/setting berubah saat antre = batal nagih.
   4 Prabayar expired_at tanggal-saja = akhir hari WIB, Z
     dihormati persis, sama tafsir WA/customerService.
   Jalankan: node tests/p1-audit163833-web-20261226.test.js
   (juga TZ=UTC dan TZ=Asia/Jakarta) */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Periode relatif bulan berjalan WIB: cur, next (basis
   bayar-dulu), next2 (di luar basis, mis. Februari). */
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
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid');
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
  package_id INTEGER, router_id INTEGER, pppoe_username TEXT,
  genieacs_tag TEXT, status TEXT DEFAULT 'active', expired_at TEXT,
  isolate_day INTEGER DEFAULT 2, no_broadcast_tagihan INTEGER DEFAULT 0,
  balance INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, payment_payload TEXT, paid_at TEXT,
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
INSERT INTO packages (id, name, price, billing_type) VALUES
  (1, 'Paket 150', 150000, 'postpaid'),
  (2, 'Paket Prabayar', 100000, 'prepaid');
INSERT INTO customers (id, name, phone, package_id, pppoe_username, expired_at) VALUES
  (1, 'Budi', '081200000001', 1, 'budi', NULL),
  (2, 'FebOnly', '081200000002', 1, 'febonly', NULL),
  (3, 'Mahal', '081200000003', 1, 'mahal', NULL),
  (4, 'Prabayar', '081200000004', 2, 'prabayar', '2027-01-02');
`);
const insInv = db.prepare(`INSERT INTO invoices
  (id, customer_id, period_month, period_year, amount) VALUES (?, ?, ?, ?, ?)`);
insInv.run(11, 1, CUR.m, CUR.y, 150000);
insInv.run(12, 1, NEXT.m, NEXT.y, 150000);
insInv.run(13, 1, NEXT2.m, NEXT2.y, 150000);
insInv.run(21, 2, NEXT2.m, NEXT2.y, 150000);
insInv.run(31, 3, CUR.m, CUR.y, 200000000);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};
db.saveAppSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
};

const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'whatsapp_enabled') return true;
    if (key === 'wa_guard_quiet_disabled') return true;
    if (key === 'isolir_day') return 2;
    if (key === 'qris_static_payload') return 'payload-fixture';
    if (key === 'qris_static_enabled') return true;
    return def;
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(2026, 11, 26, 12, 0, 0),
  getWibNow: () => new Date(2026, 11, 26, 12, 0, 0),
  getWibDateString: () => '2026-12-26',
  getNowLocal: () => '2026-12-26 12:00:00',
  formatDateLocal: () => '26-12-2026',
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/mikrotikService$/.test(request)) return {};
  return origLoad.apply(this, arguments);
};

const ucs = require(path.join(root, 'services/uniqueCodeService.js'));
const isolir = require(path.join(root, 'utils/isolirSchedule.js'));
const waGuard = require(path.join(root, 'utils/waGuard.js'));
const customerSvc = require(path.join(root, 'services/customerService.js'));
const invRow = (id) => db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
const custRow = (id) => db.prepare('SELECT * FROM customers WHERE id=?').get(id);
const custInvoices = (id) => db.prepare(
  'SELECT * FROM invoices WHERE customer_id=? ORDER BY period_year DESC, period_month DESC').all(id);

(async () => {
/* ---------- 1+2. basisPayableSummary: Des+Jan, bukan Feb ---------- */
const budi = ucs.basisPayableSummary(1, { ensure: true });
eq(budi.basisIds.join(','), '11,12', '1 basis Budi cur+next (Des+Jan)');
eq(budi.basisTotal, 300000, '1 total basis 300000, Februari tidak ikut');
eq(budi.outsideIds.join(','), '13', '1 Februari terpisah sebagai outsideBasis');
eq(budi.outsideTotal, 150000, '1 total luar basis dilaporkan terpisah');
ok(budi.qrisAvailable && budi.qrisAmountUnique - budi.uniqueCode === 300000,
  '1 nominal QR = total basis + kode unik');
eq(invRow(12).amount, 150000, '1 nominal tagihan bulan depan tidak diubah');
ok(!invRow(13).qris_amount_unique, '1 QR Februari tidak diterbitkan');

const febOnly = ucs.basisPayableSummary(2, { ensure: true });
eq(febOnly.basisIds.length, 0, '1 hanya Februari: basis kosong');
eq(febOnly.qrisAmountUnique, null, '1 hanya Februari: tanpa QR polos');
eq(febOnly.qrisReason, 'belum_masuk_basis_bayar_dulu',
  '1 hanya Februari: alasan jujur belum masuk basis');
ok(!invRow(21).qris_amount_unique, '1 QR Februari sendirian tidak terbit');

const mahal = ucs.basisPayableSummary(3, { ensure: true });
eq(mahal.qrisAvailable, false, '1 ensure gagal (melewati batas QRIS): QR tidak tersedia');
eq(mahal.qrisAmountUnique, null, '1 ensure gagal: tanpa fallback nominal polos');
eq(mahal.qrisReason, 'qris_gagal_diterbitkan', '1 ensure gagal: alasan jujur');

/* ---------- 1. WA waSendQris + caption (ekstrak fungsi asli) ---------- */
const waSrc = read('services/whatsappBot.mjs');
ok(!waSrc.includes('amt = total'),
  '1 fallback QR polos amt=total sudah hilang dari whatsappBot');
const sliceWa = (from, to) => waSrc.slice(waSrc.indexOf(from), waSrc.indexOf(to));
const waCode = sliceWa('/**\n * Pisah tunggakan WA', 'function formatActiveMikrotik') +
  '\n' + sliceWa('/**\n * Kirim QRIS tagihan WA', 'function waCustMenu');
const sentImages = [];
const imgAmounts = [];
const waDeps = {
  require: (name) => {
    if (name === './uniqueCodeService') return ucs;
    if (name.includes('backupSchedule')) {
      return { parseBooleanSetting: (v, d) => (v === undefined ? d : !!v) };
    }
    if (name.includes('qrisUtil')) {
      return { buildDynamicQrisJpgBuffer: async (payload, amt) => {
        imgAmounts.push(amt); return Buffer.from('jpg-fixture'); } };
    }
    throw new Error('require tak terduga di fixture WA: ' + name);
  },
  billingSvc: { getInvoicesByCustomerId: custInvoices },
  getSetting: settingsStub.getSetting,
  sendWAImageDetailed: async (phone, img, caption, opts) => {
    sentImages.push({ phone, caption, opts });
    return { sent: true, success: true, provenFailed: false };
  },
  waSendResult: (sent, provenFailed, extra = {}) => ({
    sent: sent === true, success: sent === true,
    provenFailed: sent !== true && provenFailed === true,
    uncertain: sent !== true && provenFailed !== true, ...extra }),
  waResultFromError: (e) => ({ sent: false, provenFailed: false,
    uncertain: true, message: e.message }),
  logger: { info() {}, warn() {}, error() {} },
  rpWa: (n2) => 'Rp ' + Number(n2 || 0).toLocaleString('id-ID'),
  waWrap: (title, body) => title + '\n' + body,
  formatIndonesianPeriod: (m, y) => m + '/' + y,
  formatUnpaidInvoicesSummary: (rows) => {
    const total = rows.reduce((s, i) => s + Number(i.amount || 0), 0);
    return { totalAmount: total,
      totalAmountStr: total.toLocaleString('id-ID'),
      periodText: rows.map((i) => i.period_month + '/' + i.period_year).join(', '),
      isMultiple: rows.length > 1, breakdownText: '' };
  },
  moneyPolicy: { isPaidInvoiceStatus: (st) =>
    ['paid', 'lunas'].includes(String(st || '').trim().toLowerCase()) },
};
const waFns = new Function(...Object.keys(waDeps),
  waCode + '\nreturn { waBasisSplit, formatCustomerInvoices, waSendQris };'
)(...Object.values(waDeps));

const waBudi = await waFns.waSendQris('081200000001', custRow(1));
eq(waBudi.sent, true, '1 WA cektagihan/kirimqris Budi terkirim');
eq(imgAmounts[0], budi.qrisAmountUnique,
  '1 gambar QR WA nominal persis QR basis Des+Jan+kode');
eq(sentImages.length, 1, '1 satu gambar QR terkirim');
ok(sentImages[0].caption.includes(
    'Rp ' + budi.qrisAmountUnique.toLocaleString('id-ID')),
  '1 caption memuat nominal QR persis');
ok(sentImages[0].caption.includes('TOTAL BAYAR-DULU') &&
   sentImages[0].caption.includes('300.000'),
  '1 caption total basis 300.000');
ok(!sentImages[0].caption.includes('450.000'),
  '1 caption tidak memuat total termasuk Februari 450.000');
ok(sentImages[0].caption.includes('belum masuk basis bayar-dulu'),
  '1 Februari disebut terpisah belum masuk basis di caption');

const waFeb = await waFns.waSendQris('081200000002', custRow(2));
eq(waFeb.sent, false, '1 hanya Februari: WA QR tidak terkirim');
eq(waFeb.provenFailed, true, '1 hanya Februari: gagal terbukti, fallback aman');
eq(sentImages.length, 1, '1 hanya Februari: tidak ada gambar QR polos');
ok(waFeb.fallbackText.includes('belum masuk basis bayar-dulu'),
  '1 hanya Februari: pesan jujur belum masuk basis');

const waMahal = await waFns.waSendQris('081200000003', custRow(3));
eq(waMahal.sent, false, '1 ensure gagal: WA QR tidak terkirim');
eq(sentImages.length, 1, '1 ensure gagal: tidak ada QR polos tanpa kode');
ok(waMahal.fallbackText.includes('gambar QR tidak dikirim'),
  '1 ensure gagal: pesan jujur tanpa QR salah');

/* ---------- 2. Wiring nominal tampil dashboard/publik/API ---------- */
const dash = read('views/dashboard.ejs');
ok(dash.includes('data-amount="<%= payInvoiceAmount %>"') &&
   dash.includes('basisIdSet.has(Number(inv.id))'),
  '2 dashboard hero/baris bayar memakai nominal QR basis, Feb tanpa tombol bayar');
ok(dash.includes('Nominal QRIS persis') &&
   dash.includes('belum masuk basis bayar-dulu'),
  '2 dashboard label QR persis + Februari terpisah');
ok(!dash.includes('Total semua tunggakan') &&
   !dash.includes('melunasi tagihan tertua'),
  '2 dashboard teks total-semua/satu-bulan lama hilang');
const pub = read('views/public_check_billing.ejs');
ok(pub.includes('data-amount="<%= basisIdSet.has(Number(inv.id)) ? payAmountDisplay : 0 %>"') &&
   pub.includes("'disabled'") && pub.includes('basisAnchorId'),
  '2 cek publik radio basis nominal QR, Februari nonaktif, anchor terpilih');
ok(pub.includes('Total bayar-dulu s.d. bulan depan'),
  '2 cek publik banner total basis');
const api = read('routes/customerAPI.js');
ok(api.includes('basisPayableSummary(customer.id') &&
   api.includes('qrisPayable.qrisAmountUnique') &&
   api.includes('anchorUnpaidInvoice') &&
   api.includes('outsideBasis'),
  '2 API dashboard total=QR basis, latest=anchor basis, Feb terpisah');
const portal = read('routes/customerPortal.js');
ok((portal.match(/qrisPayableForCustomer\(/g) || []).length >= 5,
  '2 portal melewatkan qrisPayable ke dashboard + cek publik');

/* ---------- 3. BC cek ulang di dalam antrean waGuard ---------- */
const cronSrc = read('services/cronService.js');
const cronCode = cronSrc.slice(
  cronSrc.indexOf('/**\n * Keputusan cek ulang penerima BC28'),
  cronSrc.indexOf('function notifyBroadcastClosed'));
const cronDeps = {
  isolirSchedule: isolir,
  require: (name) => {
    if (name.includes('waGuard')) return waGuard;
    if (name.includes('moneyStatus')) {
      return require(path.join(root, 'utils/moneyStatus.js'));
    }
    throw new Error('require tak terduga di fixture BC: ' + name);
  },
};
const bcFns = new Function(...Object.keys(cronDeps),
  cronCode + '\nreturn { broadcastRecheckDecision, runBroadcastSendGuarded };'
)(...Object.values(cronDeps));

const bcCust = { id: 1, name: 'Budi', phone: '081200000001',
  pppoe_username: 'budi', status: 'active', no_broadcast_tagihan: 0 };
const due = [{ customerId: 1, total: 300000,
  invoices: [{ id: 11 }, { id: 12 }] }];
const decide = (over) => bcFns.broadcastRecheckDecision({
  freshCustomers: [bcCust], groupCustomers: [bcCust],
  phone: bcCust.phone, settingsOff: false,
  freshDue: due, dueByCustomer: due, heldFresh: false, ...over });
eq(decide({}).action, 'send', '3 masih menunggak basis: BC boleh kirim');
eq(decide({ freshDue: [{ customerId: 1, total: 0, invoices: [] }] }).action,
  'retry', '3 sudah bayar saat antre: batal nagih, campaign tidak done (retry)');
eq(decide({ freshCustomers: [{ ...bcCust, no_broadcast_tagihan: 1 }] }).action,
  'permanent-out', '3 centang Jangan-di-BC saat antre: batal permanen pola lama');
eq(decide({ freshCustomers: [{ ...bcCust, phone: '081299999999' }] }).action,
  'retry', '3 nomor berubah saat antre: batal, dinilai ulang sesi berikut');
eq(decide({ freshCustomers: [{ ...bcCust, status: 'inactive' }] }).action,
  'permanent-out', '3 status nonaktif saat antre: batal permanen');
eq(decide({ settingsOff: true }).action, 'settings-off',
  '3 setting mati saat antre: berhenti sesi');
ok(cronSrc.includes('recheck: bcRecheck') &&
   (cronSrc.match(/runBroadcastSendGuarded\(/g) || []).length >= 3,
  '3 QR grup + pesan utama BC lewat antrean bercek-ulang');
ok(cronSrc.includes('handleBcCancelled(ok.bcCancelled)') &&
   cronSrc.includes("status='failed_proven'"),
  '3 batal BC: claim dilepas/log failed_proven, tidak ditandai terkirim');

// Antrean waGuard asli ditahan penghalang; bayar saat antre.
waGuard._state.lastSentAt = 0;
let releaseBlocker;
const blockerPromise = new Promise((_, reject) => {
  releaseBlocker = () => reject(new Error('penghalang fixture selesai'));
});
const blockerRun = waGuard.run(
  { to: '081200000099', text: 'penghalang fixture',
    category: 'manual', dedupeKey: 'fixture-blocker-p1-audit' },
  () => blockerPromise);
await sleep(30);
let paidWhileQueued = false;
let bcSendCalls = 0;
const guardedPromise = bcFns.runBroadcastSendGuarded({
  guardOpts: { to: bcCust.phone, text: 'BC fixture',
    category: 'broadcast', dedupeKey: 'bc-fixture-bayar-antre',
    recipientRole: 'customer' },
  recheck: () => decide(paidWhileQueued
    ? { freshDue: [{ customerId: 1, total: 0, invoices: [] }] } : {}),
  send: async () => { bcSendCalls++; return { sent: true }; },
});
await sleep(80);
eq(bcSendCalls, 0, '3 BC masih antre waGuard, belum keluar');
paidWhileQueued = true; // pelanggan bayar Des+Jan saat antre
waGuard._state.lastSentAt = 0;
releaseBlocker();
await blockerRun.catch(() => {});
const cancelled = await guardedPromise;
eq(cancelled.bcCancelled.action, 'retry',
  '3 bayar saat BC antre: kirim dibatalkan tepat sebelum keluar');
eq(bcSendCalls, 0, '3 pesan nagih BC tidak terkirim sesudah bayar');

waGuard._state.lastSentAt = 0;
const sentBc = await bcFns.runBroadcastSendGuarded({
  guardOpts: { to: bcCust.phone, text: 'BC fixture 2',
    category: 'broadcast', dedupeKey: 'bc-fixture-masih-sah',
    recipientRole: 'customer' },
  recheck: () => decide({}),
  send: async () => { bcSendCalls++; return { sent: true }; },
});
eq(sentBc.sent, true, '3 masih sah: BC tetap terkirim sekali');
eq(bcSendCalls, 1, '3 kirim asli hanya sekali');

/* ---------- 4. Prabayar tanggal-saja/Z tidak dini ---------- */
const wall = (y, mo, d, h = 0, mi = 0, s2 = 0) => new Date(y, mo - 1, d, h, mi, s2);
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 0, 30), expiredAt: '2027-01-02' }),
  false, '4 tanggal-saja: pagi tanggal berakhir belum isolir (akhir hari WIB)');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 23, 59, 58), expiredAt: '2027-01-02' }),
  false, '4 tanggal-saja: sebelum 23.59.59 WIB belum isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 3, 0, 0), expiredAt: '2027-01-02' }),
  true, '4 tanggal-saja: hari berikutnya isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 6, 59), expiredAt: '2027-01-02T00:00:00Z' }),
  false, '4 Z dihormati persis: 00.00Z=07.00 WIB, 06.59 WIB belum isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 7, 0), expiredAt: '2027-01-02T00:00:00Z' }),
  true, '4 Z: tepat 07.00 WIB isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 11, 59), expiredAt: '2027-01-02 12:00:00' }),
  false, '4 naif jam dinding WIB: sebelum jam berakhir belum isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 1, 2, 12, 0), expiredAt: '2027-01-02 12:00:00' }),
  true, '4 naif: tepat jam berakhir isolir');
eq(isolir.prepaidIsolationDue({ now: wall(2027, 3, 1), expiredAt: '2027-02-30' }),
  false, '4 tanggal tidak sah tidak mengisolir');
// Sama tafsir WA/customerService.
eq(customerSvc.parseExpiredAtWibMs('2027-01-02'),
  Date.UTC(2027, 0, 2, 16, 59, 59),
  '4 customerService tanggal-saja = 23.59.59 WIB (epoch sama)');
eq(customerSvc.isolirWaStillDue(custRow(4), Date.UTC(2027, 0, 2, 3, 0, 0)),
  false, '4 WA isolir prabayar tanggal-saja pagi hari dibatalkan (sama cron)');
eq(customerSvc.isolirWaStillDue(custRow(4), Date.UTC(2027, 0, 2, 17, 0, 0)),
  true, '4 WA isolir prabayar sesudah akhir hari sah (sama cron)');
// Hold BC prabayar tanggal-saja akhir masa Januari.
const holdBase = { campaignYear: 2026, campaignMonth: 12, fallbackDay: 2 };
const prepaidCust = { ...custRow(4), package_id: 2, package_billing_type: 'prepaid',
  billing_type: 'prepaid', isolate_day: 2 };
eq(isolir.broadcastNextInvoiceHold({ customer: { ...prepaidCust, expired_at: '2027-02-02' },
    nextInvoice: null, ...holdBase }), null,
  '4 hold BC: berakhir tanggal-saja 2 Feb = akhir hari, masa Januari lunas');
eq(isolir.broadcastNextInvoiceHold({ customer: { ...prepaidCust, expired_at: '2027-02-01' },
    nextInvoice: null, ...holdBase }).reason, 'prabayar-habis',
  '4 hold BC: berakhir 1 Feb sebelum akhir masa Januari ditahan');

console.log(`\n${n} pemeriksaan P1 audit163833 web lulus (TZ=${process.env.TZ || 'server'}).`);
})().catch((e) => { console.error(e); process.exit(1); });
