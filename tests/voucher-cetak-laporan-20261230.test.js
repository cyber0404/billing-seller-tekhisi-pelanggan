'use strict';
/* Cetak/CSV batch anti-dobel + laporan voucher legacy/profil ganti
   nama/label sebagian (2026-12-30). Fixture fiktif lokal; tanpa
   live/pembayaran/MikroTik asli, voucher lama tidak diubah.
   Jalankan: node --test tests/voucher-cetak-laporan-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const v = require('../utils/voucherSourceSummary');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

function jakartaNow() {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date())
    .reduce((o, x) => (o[x.type] = x.value, o), {});
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}
const NOW = jakartaNow();
const DAY = Math.min(NOW.day, 28);
const YM = `${NOW.year}-${String(NOW.month).padStart(2, '0')}`;
const at = (time = '10:00:00') =>
  `${YM}-${String(DAY).padStart(2, '0')} ${time}`;
const MONTH_ABBR = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul',
  'aug', 'sep', 'oct', 'nov', 'dec'][NOW.month];
// Script laporan Mikhmon: tanggal-|-jam-|-user-|-harga-|-ip-|-mac-|-
// validity-|-profil-|-comment
const script = (user, amount, profile, comment, time = '11:00:00') => ({
  comment: 'mikhmon', owner: `${MONTH_ABBR}${NOW.year}`,
  name: `${MONTH_ABBR}/${String(DAY).padStart(2, '0')}/${NOW.year}` +
    `-|-${time}-|-${user}-|-${amount}-|-10.0.0.2-|-AA:BB-|-7h-|-${profile}-|-${comment}`
});
const stamp = `${String(DAY).padStart(2, '0')}.` +
  `${String(NOW.month).padStart(2, '0')}.${String(NOW.year).slice(-2)}`;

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
const sale = (db, id, agentId, code, amount, profile, routerId) =>
  db.prepare(`INSERT INTO agent_transactions
    (id,agent_id,type,voucher_code,amount_sell,profile_name,router_id,created_at)
    VALUES (?,?, 'voucher_sale',?,?,?,?,?)`)
    .run(id, agentId, code, amount, profile, routerId, at());
const report = (db, rows) => v.buildVoucherSalesReport(db,
  [{ routerId: 7, ok: true, rows }],
  { routerId: 7, year: NOW.year, month: NOW.month, pageSize: 100 });

test('legacy router_id NULL tidak hilang dari report seller/dashboard, sekali saja', () => {
  const db = mkdb();
  sale(db, 1, 1, 'LEGACY1', 18000, '7-Hari', null);      // legacy seller
  sale(db, 2, 1, 'ROUTER7', 18000, '7-Hari', 7);          // router laporan
  sale(db, 3, 1, 'ROUTER99', 18000, '7-Hari', 99);        // router lain
  db.prepare(`INSERT INTO public_voucher_orders
    (id,voucher_code,price,status,paid_at,created_at,profile_name,router_id,voucher_comment)
    VALUES (1,'PUBLEGACY',5000,'paid',?,?, '1-Hari',NULL,'vc-online')`)
    .run(at(), at());
  // Tanpa kode + legacy juga tetap omzet periode.
  sale(db, 4, 2, '', 3500, '13-Jam', null);

  const recorded = v.recordedVoucherSales(db, 7);
  assert.equal(recorded.month.amount, 18000 + 18000 + 5000 + 3500);
  assert.equal(recorded.month.count, 4);

  const rep = report(db, []);
  assert.equal(rep.total.amount, 44500);
  assert.equal(rep.total.count, 4);
  const legacyRow = rep.allFilteredRows.find(r => r.username === 'LEGACY1');
  assert.ok(legacyRow, 'baris legacy tampil di report');
  assert.equal(legacyRow.legacyRouter, true);
  assert.match(legacyRow.comment, /legacy: router tidak tercatat/);
  assert.ok(!rep.allFilteredRows.some(r => r.username === 'ROUTER99'),
    'router lain yang terbaca tetap dikeluarkan');
  const adhar = rep.bySeller.find(r => r.agentId === 1);
  assert.equal(adhar.amount, 36000, 'legacy + router7 seller sama, tidak dobel');
  assert.equal(rep.attribution.residual, 0);

  const omzet = v.mergeVoucherOmzet(db,
    [{ routerId: 7, ok: true, rows: [] }], { routerId: 7 });
  assert.equal(omzet.month.amount, 44500);
  const dashAdhar = omzet.bySeller.month.find(r => r.agentId === 1);
  assert.equal(dashAdhar.amount, 36000);
  assert.equal(omzet.attribution.month.residual, 0);
});

test('reversal legacy mengurangi sekali di lingkup router voucher', () => {
  const db = mkdb();
  sale(db, 1, 1, 'LEGACY1', 18000, '7-Hari', null);
  db.prepare(`INSERT INTO agent_transactions
    (id,agent_id,type,voucher_code,amount_sell,profile_name,router_id,created_at,note)
    VALUES (2,1,'voucher_sale_reversal','LEGACY1',18000,'7-Hari',NULL,?,?)`)
    .run(at('12:00:00'), '[reversal-tx:1]');
  const rep = report(db, []);
  assert.equal(rep.total.amount, 0);
  assert.equal(rep.total.count, 0);
  assert.equal(rep.reversals.count, 1);
  const rev = rep.allFilteredRows.find(r => r.reversal);
  assert.equal(rev.legacyRouter, true);
  assert.match(rev.comment, /legacy: router tidak tercatat/);
});

test('profil ganti nama: kode/seller/nominal sama tetap anti-dobel', () => {
  const db = mkdb();
  sale(db, 1, 1, 'RENAME1', 18000, '7-Hari', 7);
  const rep = report(db, [
    script('RENAME1', 18000, '7-Hari-Baru', `vc-ADHAR-${stamp}`)
  ]);
  assert.equal(rep.duplicatesRecorded, 1, 'aktivasi berpasangan, bukan omzet baru');
  assert.equal(rep.total.amount, 18000);
  assert.equal(rep.total.count, 1);
});

test('profil beda + nominal beda atau seller beda tetap bukan pasangan', () => {
  const db = mkdb();
  sale(db, 1, 1, 'BEDA1', 18000, '7-Hari', 7);
  sale(db, 2, 1, 'BEDA2', 18000, '7-Hari', 7);
  const rep = report(db, [
    script('BEDA1', 25000, '30-Hari', `vc-ADHAR-${stamp}`, '11:00:00'),
    script('BEDA2', 18000, '7-Hari-Baru', `vc-Budi-${stamp}`, '11:05:00')
  ]);
  assert.equal(rep.duplicatesRecorded, 0);
  // 2 tercatat + 2 aktivasi belum tercatat.
  assert.equal(rep.total.amount, 18000 + 18000 + 25000 + 18000);
  assert.equal(rep.total.count, 4);
});

test('kandidat profil persis didahulukan dari profil ganti nama', () => {
  const pairs = v.pairActivationsToRecorded(
    [{ user: 'SAMA1', date: at().slice(0, 10), time: '11:00:00',
       amount: 18000, amountKnown: true, profile: '7-Hari-Baru',
       comment: `vc-ADHAR-${stamp}`, routerId: 7 }],
    [{ code: 'SAMA1', date: at().slice(0, 10), amount: 18000,
       amountKnown: true, profile: '7-Hari', routerId: 7,
       agentName: 'ADHAR', comment: `vc-ADHAR-${stamp}` },
     { code: 'SAMA1', date: at().slice(0, 10), amount: 18000,
       amountKnown: true, profile: '7-Hari-Baru', routerId: 7,
       agentName: 'ADHAR', comment: `vc-ADHAR-${stamp}` }]);
  assert.equal(pairs.get(0).profile, '7-Hari-Baru');
});

test('label sebagian + harga belum terbaca bukan Rp0; Rp0 eksplisit tetap Rp0', () => {
  const db = mkdb();
  const rep = report(db, [
    script('UNKNOWN1', '', '7-Hari', `vc-ADHAR-${stamp}`, '11:00:00'),
    script('GRATIS1', 0, 'Promo', `vc-ADHAR-${stamp}`, '11:05:00')
  ]);
  const unknown = rep.allFilteredRows.find(r => r.username === 'UNKNOWN1');
  assert.equal(unknown.amount, null);
  assert.equal(unknown.amountKnown, false);
  const gratis = rep.allFilteredRows.find(r => r.username === 'GRATIS1');
  assert.equal(gratis.amount, 0);
  assert.equal(gratis.amountKnown, true);
  assert.equal(rep.partial, true);
  assert.match(rep.partialLabel, /harga belum terbaca/);
  assert.equal(rep.unknownAmountCount, 1);
  assert.match(rep.csvNotice, /BELUM LENGKAP/);
  assert.match(rep.csvNotice, /bukan Rp0/);
  assert.equal(rep.filteredTotal.unknownAmount, 1);

  const unread = v.buildVoucherSalesReport(db,
    [{ routerId: 7, ok: false, rows: null }],
    { routerId: 7, year: NOW.year, month: NOW.month });
  assert.equal(unread.partial, true);
  assert.match(unread.csvNotice, /aktivasi Mikhmon belum terbaca/);
});

test('cetak/CSV batch: creating ditolak, partial konfirmasi, CSV sama cetak', () => {
  const src = read('routes/adminPortal.js');
  const start = src.indexOf('// Guard anti cetak/CSV dobel batch voucher');
  const end = src.indexOf("router.get('/api/vouchers/batches'");
  assert.ok(start > 0 && end > start, 'seksi cetak/CSV batch ditemukan');
  const section = src.slice(start, end);

  // Batch masih dibuat: penolakan jelas siap vs total, tanpa jalan
  // pintas konfirmasi (itulah skenario dobel 200 dari 500).
  assert.match(section, /status === 'creating' \|\| status === 'pending'/);
  assert.match(section, /masih dibuat/);
  assert.match(section, /siap \$\{ready\} dari \$\{qtyTotal\}/);
  assert.match(section, /tercetak dua kali/);
  assert.match(section, /res\.status\(409\)/);

  // Partial: peringatan + hanya lanjut dengan confirm_partial=1.
  assert.match(section, /status === 'partial' && !confirmed/);
  assert.match(section, /confirm_partial=1/);
  assert.match(section, /baru selesai sebagian/);
  assert.match(section, /buat ulang yang gagal dulu/i);

  // Cetak dan CSV memakai guard + filter siap yang sama.
  assert.match(section,
    /voucherBatchPrintGuard\(req, res, batch, allVouchers, 'Cetak'\)/);
  assert.match(section,
    /voucherBatchPrintGuard\(req, res, batch, allVouchers, 'CSV'\)/);
  assert.match(section, /filterPrintableVouchers/);
  assert.match(section, /voucherPrintMark/);

  // CSV: jumlah disaring di header + ringkasan berkas, harga Rp0
  // ditolak konsisten cetak (bukan kolom harga kosong).
  assert.match(section, /X-Voucher-Csv-Skipped/);
  assert.match(section, /Ringkasan ekspor batch/);
  assert.match(section, /\$\{csvGuard\.skipped\} disaring/);
  assert.match(section, /Harga batch belum terbaca atau Rp0; CSV ditolak/);
  assert.match(section, /Harga batch belum terbaca atau Rp0; cetak ditolak/);
  assert.ok(!section.includes("parsePositiveIntMoney(batch.price) ?? ''"),
    'CSV tidak lagi mengosongkan harga Rp0/hilang');

  // Penanda printed mulai sekarang; voucher lama tanpa penanda
  // tidak diblokir, cetak ulang wajib konfirmasi eksplisit.
  assert.match(section, /printed_at|print_count/);
  assert.match(section, /confirm_reprint|only_unprinted/);
});
