'use strict';
/* Slice C 2026-12-29:
   1) Cari Kode seller: voucher seller lain yang sudah terpakai
      (comment MikroTik tinggal tanggal kedaluwarsa) tidak bocor
      IP/MAC/device ke seller bukan pemilik; pagar fallback batch
      DB created_by_agent_id/kode. Stok admin & fisik tanpa pemilik
      tetap bisa dicek.
   2) Piutang sesudah setor lunas: voucher yang jadi belakangan
      (buat ulang failed/sinkron sembuh/baru terpakai) menimbulkan
      piutang baru tercatat; missing tetap tidak ditagih.
   3) Satu sumber harga/validity Paket Voucher hasil sinkron
      Mikhmon; kiriman client tidak menang, validity majemuk
      diterima, nol ditolak, konflik Paket vs Mikhmon berlabel.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/voucher-carikode-piutang-20261229.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const v = require('../utils/voucherSourceSummary');
const { resolveVoucherProfileMetadata } =
  require('../utils/mikhmonParser');
const validateVoucherValidity = v.normalizeVoucherValidityInput;

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

/* ---------- 1) Kepemilikan Cari Kode ---------- */

test('seller lain terpakai: comment kedaluwarsa + agent terhapus tetap terblokir', () => {
  // Comment DB/MikroTik sudah tanggal kedaluwarsa, nama seller
  // hilang, seller_agent_name null (agent terhapus): bukti
  // created_by_agent_id batch DB yang memblokir.
  const rows = [{ id: 1, batch_id: 330, code: 'abc123',
    created_by_agent_id: 2, seller_agent_name: null,
    comment: 'jan/04/2027 12:00:00' }];
  const gate = v.voucherCodeOwnership(rows, 1, new Set(['adhar']));
  assert.equal(gate.blockedByOtherSeller, true);
  assert.equal(gate.visibleRow, null);
});

test('kode ganda stok admin + seller lain: tidak bocor lewat baris admin', () => {
  const rows = [
    { id: 1, batch_id: 10, code: 'dup1', created_by_agent_id: null,
      seller_agent_name: null, comment: 'vc-10-12.28.26-admin 7h' },
    { id: 2, batch_id: 11, code: 'dup1', created_by_agent_id: 2,
      seller_agent_name: 'Budi', comment: 'jan/04/2027 12:00:00' }
  ];
  const gate = v.voucherCodeOwnership(rows, 1, new Set(['adhar']));
  assert.equal(gate.blockedByOtherSeller, true);
  assert.equal(gate.visibleRow, null);
});

test('milik sendiri menang atas baris lain berkode sama', () => {
  const rows = [
    { id: 1, batch_id: 10, code: 'dup1', created_by_agent_id: 2,
      seller_agent_name: 'Budi', comment: 'vc-10-12.28.26-Budi 7h' },
    { id: 2, batch_id: 11, code: 'dup1', created_by_agent_id: 1,
      seller_agent_name: 'Adhar', comment: 'vc-11-12.28.26-Adhar 7h' }
  ];
  const gate = v.voucherCodeOwnership(rows, 1, new Set(['adhar']));
  assert.equal(gate.blockedByOtherSeller, false);
  assert.equal(gate.visibleRow.batch_id, 11);
});

test('stok admin & tanpa pemilik tetap bisa dicek; nama comment seller lain terblokir', () => {
  const admin = v.voucherCodeOwnership(
    [{ id: 1, batch_id: 10, created_by_agent_id: null,
      seller_agent_name: null, comment: 'vc-10-12.28.26-admin 7h' }],
    1, new Set(['adhar']));
  assert.equal(admin.blockedByOtherSeller, false);
  assert.ok(admin.visibleRow);
  const kosong = v.voucherCodeOwnership([], 1, new Set(['adhar']));
  assert.equal(kosong.blockedByOtherSeller, false);
  assert.equal(kosong.visibleRow, null);
  // Batch lama tanpa created_by_agent_id: nama seller di comment.
  const lain = v.voucherCodeOwnership(
    [{ id: 1, batch_id: 10, created_by_agent_id: null,
      seller_agent_name: null,
      comment: 'vc-10-12.28.26-Budi Santoso 7h' }],
    1, new Set(['adhar']));
  assert.equal(lain.blockedByOtherSeller, true);
  const sendiri = v.voucherCodeOwnership(
    [{ id: 1, batch_id: 10, created_by_agent_id: null,
      seller_agent_name: null,
      comment: 'vc-10-12.28.26-Budi Santoso 7h' }],
    2, new Set(['budi_santoso']));
  assert.equal(sendiri.blockedByOtherSeller, false);
  assert.ok(sendiri.visibleRow);
});

test('endpoint Cari Kode: terblokir sebelum query MikroTik fisik', () => {
  const api = read('routes/customerAPI.js');
  const block = api.slice(api.indexOf('/agent/voucher-code/search'),
    api.indexOf('/agent/pay-invoice'));
  assert.match(block, /voucherCodeOwnership/);
  assert.match(block, /blockedByOtherSeller/);
  assert.match(block, /seller lain disembunyikan/);
  // Pagar DB berjalan sebelum jalur fisik getHotspotUserByName(code).
  assert.ok(block.indexOf('blockedByOtherSeller') <
    block.indexOf('getHotspotUserByName(code, null)'),
    'blokir kepemilikan mendahului query fisik/IP-MAC-device');
  // Jalur fisik: batch dari comment dicek ke batch DB.
  assert.match(block, /src\.batchId/);
  // Sembuh missing + piutang baru di jalur yang sama.
  assert.match(block, /action === 'healed'/);
  assert.match(block, /reopenSettledBatchReceivable\(db, row\.batch_id\)/);
});

/* ---------- 2) Piutang sesudah setor lunas ---------- */

function mkdb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE voucher_batches(id INTEGER PRIMARY KEY,
      profile_name TEXT, price INT, qty_total INT, qty_created INT,
      qty_failed INT, status TEXT, created_by_agent_id INT,
      settlement_status TEXT, settled_amount INT DEFAULT 0,
      settlement_note TEXT DEFAULT '');
    CREATE TABLE vouchers(id INTEGER PRIMARY KEY, batch_id INT,
      code TEXT, status TEXT, used_at TEXT);
    CREATE TABLE batch_settlements(id INTEGER PRIMARY KEY,
      batch_id INT, agent_id INT, amount INT);`);
  return db;
}
function settledBatch(db, { id = 1, price = 2500, created = 8,
  missing = 2, failed = 0, settled = null, agentId = 2 } = {}) {
  const total = created + missing + failed;
  const paid = settled === null ? created * price : settled;
  db.prepare(`INSERT INTO voucher_batches VALUES
    (?, '7-Jam', ?, ?, ?, ?, 'partial', ?, 'physical_settled', ?, '')`)
    .run(id, price, total, created, failed, agentId, paid);
  db.prepare('INSERT INTO batch_settlements VALUES (?,?,?,?)')
    .run(id, id, agentId, paid);
  let vid = id * 100;
  const ins = db.prepare('INSERT INTO vouchers VALUES (?,?,?,?,NULL)');
  for (let i = 0; i < created; i++) ins.run(vid++, id, 'ok' + vid, 'created');
  for (let i = 0; i < missing; i++) ins.run(vid++, id, 'ms' + vid, 'missing');
  for (let i = 0; i < failed; i++) ins.run(vid++, id, 'fl' + vid, 'failed');
  return db;
}

test('missing tetap tidak ditagih sesudah lunas', { skip: !DatabaseSync }, () => {
  const db = settledBatch(mkdb(), {});
  const rec = v.reopenSettledBatchReceivable(db, 1);
  assert.equal(rec.reopened, false);
  assert.equal(rec.amountDue, 0);
  assert.equal(db.prepare(
    'SELECT settlement_status s FROM voucher_batches WHERE id=1')
    .get().s, 'physical_settled');
});

test('missing sembuh sesudah lunas: piutang baru tercatat, tidak dobel',
  { skip: !DatabaseSync }, () => {
    const db = settledBatch(mkdb(), {});
    db.prepare(`UPDATE vouchers SET status='created'
      WHERE batch_id=1 AND status='missing' AND id=
        (SELECT MIN(id) FROM vouchers WHERE batch_id=1 AND status='missing')`)
      .run();
    const rec = v.reopenSettledBatchReceivable(db, 1);
    assert.equal(rec.reopened, true);
    assert.equal(rec.amountDue, 2500);
    assert.equal(rec.billableQty, 9);
    const batch = db.prepare(
      'SELECT settlement_status s, settlement_note n FROM voucher_batches WHERE id=1')
      .get();
    assert.equal(batch.s, 'physical_unsettled');
    assert.match(batch.n, /piutang baru/);
    assert.match(batch.n, /2\.500/);
    // Panggilan ulang: sudah belum setor, tidak membuka/dobel lagi.
    const again = v.reopenSettledBatchReceivable(db, 1);
    assert.equal(again.reopened, false);
    // Piutang daftar = qty tertagih x harga - sudah setor = 2500.
    assert.equal(v.batchBillableVoucherQty(db, { id: 1 }) * 2500 - 20000,
      2500);
  });

test('buat ulang failed + baru terpakai sesudah lunas jadi piutang',
  { skip: !DatabaseSync }, () => {
    const db = settledBatch(mkdb(), { created: 5, missing: 0, failed: 1 });
    db.prepare(`UPDATE vouchers SET status='created'
      WHERE batch_id=1 AND status='failed'`).run();
    let rec = v.reopenSettledBatchReceivable(db, 1);
    assert.equal(rec.reopened, true);
    assert.equal(rec.amountDue, 2500);

    const db2 = settledBatch(mkdb(), { created: 5, missing: 1, failed: 0 });
    db2.prepare(`UPDATE vouchers SET status='used',
      used_at='2026-12-29 10:00:00'
      WHERE batch_id=1 AND status='missing'`).run();
    rec = v.reopenSettledBatchReceivable(db2, 1);
    assert.equal(rec.reopened, true);
    assert.equal(rec.amountDue, 2500);
  });

test('kelebihan setor menutup voucher belakangan; stok admin bukan piutang',
  { skip: !DatabaseSync }, () => {
    const db = settledBatch(mkdb(),
      { created: 8, missing: 1, settled: 22500 });
    db.prepare(`UPDATE vouchers SET status='created'
      WHERE batch_id=1 AND status='missing'`).run();
    assert.equal(v.reopenSettledBatchReceivable(db, 1).reopened, false);

    const db2 = settledBatch(mkdb(), { agentId: null });
    db2.prepare(`UPDATE vouchers SET status='created'
      WHERE batch_id=1 AND status='missing'`).run();
    assert.equal(v.reopenSettledBatchReceivable(db2, 1).reopened, false);
  });

test('jalur piutang baru terpasang di daftar + hapus batch API', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /reopenSettledBatchReceivable\(db, b\.id\)/);
  assert.match(api, /reopenSettledBatchReceivable\(db, batchId\)/);
  assert.match(api, /receivable_due: isCashierApi\(req\) \? 0/);
});

/* ---------- 3) Satu sumber harga/validity ---------- */

test('validity majemuk diterima, nol ditolak', () => {
  for (const ok of ['7h', '1d12h', '4w2d', '1w2d03:04:05', '7 hari']) {
    assert.equal(validateVoucherValidity(ok).ok, true, ok);
  }
  assert.equal(validateVoucherValidity('1d12h').validity, '1d12h');
  for (const bad of ['0', '0d', '0h0m', '0d0h', '', '1x']) {
    assert.equal(validateVoucherValidity(bad).ok, false, bad);
  }
  const api = read('routes/customerAPI.js');
  // Satuan tidak lagi regex satu token yang menolak 1d12h.
  assert.doesNotMatch(api, /\/\^\\d\+\[smhdw\]\$\/i\.test\(validity\)/);
  assert.match(api, /normalizeVoucherValidityInput\(validity\)/);
});

test('konflik Paket vs Mikhmon berlabel; durasi sama beda token bukan konflik', () => {
  const conflict = v.voucherMetadataConflict(
    resolveVoucherProfileMetadata(
      { 'on-login': ':put (",remc,0,1d,3000,,Disable,");' },
      { price: 2500, validity: '7h' }));
  assert.ok(conflict);
  assert.equal(conflict.priceConflict, true);
  assert.equal(conflict.validityConflict, true);
  assert.match(conflict.label, /Konflik Mikhmon vs Paket Voucher/);
  assert.match(conflict.label, /Rp3\.000/);
  assert.match(conflict.label, /Rp2\.500/);
  assert.match(conflict.label, /yang dipakai Paket Voucher/);

  const sama = v.voucherMetadataConflict(
    resolveVoucherProfileMetadata(
      { 'on-login': ':put (",remc,0,1w,2500,,Disable,");' },
      { price: 2500, validity: '7d' }));
  assert.equal(sama, null);
});

test('kiriman client tidak menang atas Paket; seller validity dari Paket', () => {
  const api = read('routes/customerAPI.js');
  const fill = api.slice(api.indexOf('function fillVoucherMetadataFromPackage'),
    api.indexOf('// Charset/panjang/prefix kode'));
  assert.match(fill, /Satu sumber patokan Mikhmon/);
  assert.match(fill, /if \(pkg\) \{/);
  assert.match(fill, /metadata_conflict_label/);
  // Di cabang Paket, harga/validity client tidak dipakai.
  const pkgBranch = fill.slice(fill.indexOf('if (pkg) {'),
    fill.indexOf('if (meta'));
  assert.doesNotMatch(pkgBranch, /Number\(price\)|String\(validity/);
  assert.match(api, /metadata_conflict_label: conflict \? conflict\.label : null/);

  const svc = read('services/agentService.js');
  assert.match(svc, /validity: masterPkg\.validity/);
  assert.match(svc, /metadata_conflict_label: metadataConflictLabel/);
  const portal = read('routes/agentPortal.js');
  assert.match(portal, /metadata_conflict_label/);
});
