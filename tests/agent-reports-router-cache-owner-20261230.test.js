'use strict';
/* Laporan /admin/agents/reports: label nama router sumber, cache
   Mikhmon basi berlabel umur/sebagian, CSV/Cetak mengikuti
   filter/Cari Kode layar, owner non-standar tidak hilang
   diam-diam (2026-12-30). Fixture fiktif lokal; tanpa
   live/pembayaran/MikroTik asli, voucher lama tidak diubah.
   Jalankan: node --test tests/agent-reports-router-cache-owner-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const v = require('../utils/voucherSourceSummary');
const { buildAgentReportCsv, agentReportFilterLabel } =
  require('../utils/voucherReportExport');
const omzetSvc = require('../services/voucherOmzetService');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

const YEAR = 2026, MONTH = 12, DAY = 5;
const script = (user, amount, profile, comment, owner = 'dec2026',
  time = '11:00:00') => ({
  comment: 'mikhmon', owner,
  name: `dec/${String(DAY).padStart(2, '0')}/${YEAR}` +
    `-|-${time}-|-${user}-|-${amount}-|-10.0.0.2-|-AA:BB-|-7h-|-${profile}-|-${comment}`
});
const stamp = '05.12.26';

function mkdb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE agents(id INTEGER PRIMARY KEY, username TEXT, name TEXT,
      balance REAL);
    CREATE TABLE agent_transactions(id INTEGER PRIMARY KEY, agent_id INT,
      type TEXT, voucher_code TEXT, amount_sell REAL, amount_buy REAL,
      fee REAL, balance_before REAL, balance_after REAL,
      profile_name TEXT, router_id INT, created_at TEXT, note TEXT);
    CREATE TABLE public_voucher_orders(id INTEGER PRIMARY KEY,
      voucher_code TEXT, price REAL, status TEXT, paid_at TEXT,
      fulfilled_at TEXT, created_at TEXT, profile_name TEXT,
      router_id INT, voucher_comment TEXT);
    CREATE TABLE vouchers(id INTEGER PRIMARY KEY, batch_id INT,
      router_id INT, code TEXT, comment TEXT, profile_name TEXT);
    CREATE TABLE voucher_batches(id INTEGER PRIMARY KEY, created_by TEXT,
      created_by_agent_id INT, prefix TEXT, profile_name TEXT,
      router_id INT);
    CREATE TABLE voucher_packages(id INTEGER PRIMARY KEY, prefix TEXT,
      profile_name TEXT, is_active INT, router_id INT);
    CREATE TABLE money_reversals(id INTEGER PRIMARY KEY, entity_id TEXT,
      amount REAL, created_at TEXT, kind TEXT, entity_type TEXT,
      status TEXT);
    INSERT INTO agents VALUES (1,'adhar','ADHAR',0),(2,'budi','Budi',0);`);
  return db;
}
const sale = (db, id, agentId, code, amount, profile, routerId = 7) =>
  db.prepare(`INSERT INTO agent_transactions
    (id,agent_id,type,voucher_code,amount_sell,profile_name,router_id,created_at)
    VALUES (?,?, 'voucher_sale',?,?,?,?,?)`)
    .run(id, agentId, code, amount, profile, routerId,
      `${YEAR}-12-0${DAY} 10:00:00`);
const baseReport = (db, reports, opts = {}) =>
  v.buildVoucherSalesReport(db, reports,
    { routerId: 7, year: YEAR, month: MONTH, pageSize: 100, ...opts });
const okReport = (rows, extra = {}) => [{
  routerId: 7, routerName: 'MikroTik Voucher Utama', ok: true, rows,
  ownersRequested: ['dec2026'], cacheAgeMs: 0, stale: false,
  fetchedAt: '2026-12-30T02:00:00.000Z', ...extra
}];

test('router sumber bernama jelas; nama kosong dinyatakan belum terbaca', () => {
  const db = mkdb();
  const named = baseReport(db, okReport([]));
  assert.equal(named.sourceRouterLabel, 'MikroTik Voucher Utama (ID 7)');
  assert.match(named.reportScopeLabel, /Router sumber: MikroTik Voucher Utama \(ID 7\)/);
  assert.match(named.csvNotice, /Router sumber: MikroTik Voucher Utama/);

  const unnamed = baseReport(db, [{
    routerId: 9, routerName: null, ok: true, rows: [],
    ownersRequested: ['dec2026']
  }], { routerId: 9 });
  assert.equal(unnamed.sourceRouterLabel,
    'Router Voucher ID 9 (nama belum terbaca)');

  const none = baseReport(db, [{
    routerId: null, routerName: null, ok: false, rows: null,
    ownersRequested: ['dec2026'], error: 'Router Voucher belum terdeteksi'
  }], { routerId: null });
  assert.match(none.sourceRouterLabel, /belum terdeteksi/);
  assert.equal(none.partial, true);
});

test('cache basi = sebagian + umur; cache segar berumur tanpa alarm basi', () => {
  const db = mkdb();
  const stale = baseReport(db, okReport([], {
    stale: true, cacheAgeMs: 5 * 60 * 1000 + 12000
  }));
  assert.equal(stale.mikhmonStale, true);
  assert.equal(stale.mikhmonCacheAgeLabel, '5 menit 12 detik');
  assert.equal(stale.partial, true);
  assert.match(stale.partialLabel, /cache Mikhmon basi umur 5 menit 12 detik/);
  assert.match(stale.partialLabel, /sebagian|bisa belum ikut/);
  assert.match(stale.csvNotice, /BELUM LENGKAP: cache Mikhmon basi/);
  assert.equal(stale.mikhmonFetchedAt, '2026-12-30T02:00:00.000Z');

  const fresh = baseReport(db, okReport([], { cacheAgeMs: 30000 }));
  assert.equal(fresh.mikhmonStale, false);
  assert.equal(fresh.partial, false);
  assert.equal(fresh.partialLabel, null);
  assert.match(fresh.reportScopeLabel, /umur cache 30 detik/);
  // Cakupan owner tetap dinyatakan walau laporan segar/lengkap.
  assert.match(fresh.ownerCoverageLabel,
    /Owner Mikhmon yang dibaca: dec2026/);
  assert.match(fresh.ownerCoverageLabel, /owner non-standar/);
  assert.match(fresh.ownerCoverageLabel, /bisa sebagian/);
  assert.match(fresh.csvNotice, /owner non-standar/);

  // Umur lewat jendela segar 60 detik = basi walau flag lupa diisi.
  const aged = baseReport(db, okReport([], { cacheAgeMs: 61000 }));
  assert.equal(aged.mikhmonStale, true);
  assert.equal(aged.partial, true);
});

test('owner non-standar terbaca ikut dihitung + label sebagian; varian kapital standar bukan non-standar', () => {
  const db = mkdb();
  const rep = baseReport(db, okReport([
    script('FISIK1', 5000, '1-Hari', `vc-330-${stamp}-ADHAR 1d`,
      'admin-lama', '11:00:00'),
    script('FISIK2', 5000, '1-Hari', `vc-330-${stamp}-ADHAR 1d`,
      'Dec2026', '11:05:00'),
    script('FISIK3', 5000, '1-Hari', `vc-330-${stamp}-ADHAR 1d`,
      'DEC2026', '11:10:00')
  ]));
  assert.equal(rep.total.count, 3, 'ketiga aktivasi ikut omzet');
  assert.equal(rep.total.amount, 15000);
  assert.equal(rep.nonStandardOwnerCount, 1);
  assert.deepEqual(rep.nonStandardOwners,
    [{ owner: 'admin-lama', count: 1 }]);
  assert.equal(rep.partial, true);
  assert.match(rep.partialLabel, /1 aktivasi owner non-standar \(admin-lama x1\)/);
  assert.match(rep.partialLabel, /ikut dihitung/);
  const row = rep.allFilteredRows.find(r => r.username === 'FISIK1');
  assert.equal(row.owner, 'admin-lama');
  assert.equal(row.routerName, 'MikroTik Voucher Utama');
});

test('service: array cache yang sama sesudah jendela segar = basi, fetchedAt lama', async () => {
  const db = mkdb();
  const rows = [script('FISIK1', 5000, '1-Hari',
    `vc-330-${stamp}-ADHAR 1d`)];
  const t0 = Date.parse('2026-12-30T02:00:00.000Z');
  const opts = {
    year: YEAR, month: MONTH, _db: db,
    _routers: [{ id: 71, name: 'Router Voucher A' }],
    _fetchMikhmonReportScripts: async () => rows
  };
  const first = await omzetSvc.getVoucherSalesReport({ ...opts, _now: t0 });
  assert.equal(first.mikhmonStale, false);
  assert.equal(first.fetchedAt, '2026-12-30T02:00:00.000Z');
  assert.equal(first.sourceRouterLabel, 'Router Voucher A (ID 71)');

  const again = await omzetSvc.getVoucherSalesReport(
    { ...opts, _now: t0 + 5 * 60 * 1000 });
  assert.equal(again.mikhmonStale, true);
  assert.equal(again.partial, true);
  assert.match(again.partialLabel, /cache Mikhmon basi umur 5 menit/);
  assert.equal(again.fetchedAt, '2026-12-30T02:00:00.000Z',
    'fetchedAt waktu bacaan asli, bukan waktu halaman dibuka');
  assert.equal(again.generatedAt, '2026-12-30T02:05:00.000Z');

  // Bacaan baru (array baru) segar lagi.
  const freshRows = [...rows];
  const fresh = await omzetSvc.getVoucherSalesReport({
    ...opts, _now: t0 + 6 * 60 * 1000,
    _fetchMikhmonReportScripts: async () => freshRows
  });
  assert.equal(fresh.mikhmonStale, false);
  assert.equal(fresh.mikhmonCacheAgeMs, 0);
});

test('service: gagal baca memakai bacaan terakhir berlabel basi; tanpa bacaan = belum terbaca', async () => {
  const db = mkdb();
  const rows = [script('FISIK1', 5000, '1-Hari',
    `vc-330-${stamp}-ADHAR 1d`)];
  const t0 = Date.parse('2026-12-30T03:00:00.000Z');
  const base = {
    year: YEAR, month: MONTH, _db: db,
    _routers: [{ id: 72, name: 'Router Voucher B' }]
  };
  await omzetSvc.getVoucherSalesReport({
    ...base, _now: t0,
    _fetchMikhmonReportScripts: async () => rows
  });
  const fallback = await omzetSvc.getVoucherSalesReport({
    ...base, _now: t0 + 10 * 60 * 1000,
    _fetchMikhmonReportScripts: async () => {
      throw new Error('timeout MikroTik');
    }
  });
  assert.equal(fallback.reportAvailable, true);
  assert.equal(fallback.mikhmonStale, true);
  assert.equal(fallback.partial, true);
  assert.match(fallback.partialLabel, /cache Mikhmon basi umur 10 menit/);
  assert.equal(fallback.total.amount, 5000);

  const unread = await omzetSvc.getVoucherSalesReport({
    year: YEAR, month: MONTH, _db: db, _now: t0,
    _routers: [{ id: 73, name: 'Router Voucher C' }],
    _fetchMikhmonReportScripts: async () => {
      throw new Error('timeout MikroTik');
    }
  });
  assert.equal(unread.reportAvailable, false);
  assert.equal(unread.partial, true);
  assert.match(unread.partialLabel, /aktivasi Mikhmon belum terbaca/);
  assert.equal(unread.sourceRouterLabel, 'Router Voucher C (ID 73)');
  assert.equal(unread.fetchedAt, null);
});

test('CSV helper mengikuti filter/Cari Kode yang sama, total subtotal, keterangan lingkup ikut', () => {
  const db = mkdb();
  sale(db, 1, 1, 'KODE1', 18000, '7-Hari');
  sale(db, 2, 2, 'KODE2', 18000, '7-Hari');
  const rep = baseReport(db, okReport([
    script('FISIK9', 5000, '1-Hari', `vc-330-${stamp}-ADHAR 1d`)
  ], { stale: true, cacheAgeMs: 3 * 60 * 1000 }),
  { day: DAY, q: 'kode1' });
  assert.deepEqual(rep.allFilteredRows.map(r => r.username), ['KODE1']);
  const csv = buildAgentReportCsv(rep, { sellerName: null });
  assert.match(csv, /# Filter: Seller: semua seller • Periode: 5\/12\/2026/);
  assert.match(csv, /Cari Kode: kode1/);
  assert.match(csv, /Router sumber: MikroTik Voucher Utama \(ID 7\)/);
  assert.match(csv, /cache basi umur 3 menit/);
  assert.match(csv, /owner non-standar/);
  assert.match(csv, /BELUM LENGKAP: cache Mikhmon basi/);
  assert.ok(csv.includes('"KODE1"'));
  assert.ok(!csv.includes('"KODE2"'), 'baris di luar Cari Kode tidak ikut CSV');
  assert.ok(!csv.includes('"FISIK9"'));
  assert.match(csv, /SUBTOTAL SESUAI FILTER/);
  assert.match(csv, /"18000"/);

  const sellerRep = baseReport(db, okReport([]),
    { agentId: 1, q: 'KODE' });
  assert.equal(agentReportFilterLabel(sellerRep, { sellerName: 'ADHAR' }),
    'Seller: ADHAR • Periode: 12/2026 • Cari Kode: KODE');
  const sellerCsv = buildAgentReportCsv(sellerRep, { sellerName: 'ADHAR' });
  assert.match(sellerCsv, /SUBTOTAL SESUAI FILTER/);
  assert.ok(sellerCsv.includes('"KODE1"'));
  assert.ok(!sellerCsv.includes('"KODE2"'));
});

test('CSV helper: harga belum terbaca kosong bukan Rp0, formula disaring', () => {
  const db = mkdb();
  const rep = baseReport(db, okReport([
    script('=JAHAT', '', '7-Hari', `vc-ADHAR-${stamp}`)
  ]));
  const csv = buildAgentReportCsv(rep);
  assert.match(csv, /BELUM LENGKAP: 1 aktivasi harga belum terbaca/);
  assert.ok(csv.includes(`"'=JAHAT"`), 'sel formula diawali tanda kutip');
  const rowLine = csv.split('\n').find(l => l.includes('JAHAT'));
  assert.ok(rowLine.endsWith(',""'), 'harga kosong, bukan 0: ' + rowLine);
});

test('view layar: CSV/Cetak dibangun dari filter + Cari Kode saat klik; sumber tampil', () => {
  const view = read('views/admin/agent_reports.ejs');
  assert.match(view, /id="reportCsvLink"/);
  assert.match(view, /id="reportPrintLink"/);
  assert.match(view, /function currentFilterParams\(\)/);
  for (const id of ['fDay', 'fMonth', 'fYear', 'fSource', 'fQ']) {
    assert.ok(view.includes(`getElementById('${id}')`),
      'filter ' + id + ' ikut parameter ekspor');
  }
  assert.match(view, /params\.set\('q',q\.value\.trim\(\)\)/);
  assert.match(view, /params\.set\('agentId',sellerId\)/);
  assert.match(view, /refreshExportLinks\(\)/);
  assert.match(view, /sellerSelect\.addEventListener\('change'/);
  assert.match(view, /Router sumber:/);
  assert.match(view, /R\.sourceRouterLabel/);
  assert.match(view, /cache basi umur/);
  assert.match(view, /R\.ownerCoverageLabel/);
  assert.match(view, /Belum lengkap\/sebagian:/);
});

test('view cetak: router/cache/owner/filter sama dengan layar, baris seluruh filter', () => {
  const print = read('views/admin/agent_reports_print.ejs');
  assert.match(print, /Router sumber: <%= R\.sourceRouterLabel/);
  assert.match(print, /cache basi umur/);
  assert.match(print, /R\.ownerCoverageLabel/);
  assert.match(print, /Cari Kode: <%= R\.q %>/);
  assert.match(print, /const rows = R\.allFilteredRows \|\| \[\]/);
  assert.match(print, /SUBTOTAL SESUAI FILTER/);
  assert.match(print, /Belum lengkap\/sebagian:/);
});
