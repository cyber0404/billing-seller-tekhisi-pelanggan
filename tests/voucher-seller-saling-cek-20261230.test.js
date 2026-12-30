'use strict';
/* Seller saling cek voucher (keputusan Imam 2026-12-30):
   pembeli seller A komplain ke seller B, seller B BOLEH cek
   detail voucher seller A — batch seller lain, fisik comment
   seller lain, termasuk sudah terpakai (IP/MAC/nama device +
   seller_name pemilik). Password TIDAK pernah dikirim.
   Pencarian voucher bukan milik pencari BACA SAJA: tidak
   mengubah status/piutang pemilik (tanpa UPDATE vouchers,
   tanpa reopen receivable); voucher lama tidak diganggu.
   Sekalian bug idemOwned create-batch API tidak dideklarasikan.
   Fixture fiktif lokal; tanpa live/MikroTik/pembayaran.
   Jalankan: node --test tests/voucher-seller-saling-cek-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const api = fs.readFileSync(path.join(ROOT, 'routes/customerAPI.js'), 'utf8');
const searchBlock = api.slice(api.indexOf('/agent/voucher-code/search'),
  api.indexOf('/agent/pay-invoice'));
const physicalBlock = searchBlock.slice(
  searchBlock.indexOf('Tidak ada di batch Billing'));
const { buildVoucherCodeDetail } = require('../utils/voucherCodeDetail');
const { parseVoucherCommentSource } =
  require('../utils/voucherSourceSummary');

test('batch seller lain tampil detail, tidak lagi tidak-ditemukan', () => {
  // Pagar lama yang menyembunyikan batch seller lain sudah dicabut.
  assert.doesNotMatch(searchBlock, /blockedByOtherSeller/);
  assert.doesNotMatch(searchBlock, /seller lain disembunyikan/);
  // Baris seller lain dipilih bila tidak ada milik pencari;
  // milik pencari tetap didahulukan bila kode ganda.
  assert.match(searchBlock,
    /const otherSellerRow = rows\.find\(r => rowOwnerKind\(r\) === 'other'\)/);
  assert.match(searchBlock,
    /const row = ownRowDirect \|\| ownership\.visibleRow \|\| otherSellerRow/);
  // Detail MikroTik tetap diambil untuk baris terpilih itu:
  // sesi aktif (IP/MAC) + nama device DHCP + seller_name pemilik.
  assert.match(searchBlock, /getHotspotActiveByUser/);
  assert.match(searchBlock, /getDhcpLeaseByMac/);
  assert.match(searchBlock, /buildVoucherCodeDetail/);
  assert.match(searchBlock, /seller_name: batchSellerName/);
  assert.match(searchBlock, /row\.seller_username/);
  // Router voucher lama yang hanya tercatat di batch tetap ditanya.
  assert.match(searchBlock, /b\.router_id AS batch_router_id/);
  assert.match(searchBlock,
    /const routerId = row\.router_id \|\| row\.batch_router_id \|\| null/);
});

test('detail voucher seller lain sudah terpakai: IP/MAC/device tampil', () => {
  const d = buildVoucherCodeDetail({
    user: { name: 'kodeA1', profile: '7-Hari',
      comment: 'jan/04/2027 12:00:00', uptime: '1d01:00:00',
      macAddress: 'AA:BB:CC:DD:EE:FF' },
    active: { user: 'kodeA1', address: '192.168.200.10',
      macAddress: 'AA:BB:CC:DD:EE:FF', uptime: '02:00:00',
      sessionTimeLeft: '6d23:00:00', profile: '7-Hari' },
    validity: '7d', deviceName: 'Galaxy-A15',
    checkedAt: new Date('2026-12-30T06:00:00+07:00')
  });
  assert.equal(d.used, true);
  assert.equal(d.online, true);
  assert.equal(d.ip, '192.168.200.10');
  assert.equal(d.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(d.device_name, 'Galaxy-A15');
});

test('bukan milik pencari baca saja: tanpa UPDATE/piutang pemilik', () => {
  const guard = searchBlock.indexOf('if (!rowIsOwn) {');
  assert.ok(guard > 0, 'cabang baca saja bukan-milik ada');
  // Semua UPDATE vouchers di handler ini berada SESUDAH cabang
  // baca saja, di rantai else-if sinkron milik sendiri.
  const updates = [...searchBlock.matchAll(/UPDATE vouchers/g)]
    .map(m => m.index);
  assert.equal(updates.length, 5, 'used/seen/healed/blocked/missing saja');
  for (const idx of updates) assert.ok(idx > guard);
  for (const action of ['used', 'seen', 'healed', 'blocked', 'missing']) {
    assert.match(searchBlock,
      new RegExp(`else if \\(action === '${action}'\\)`));
  }
  // Tidak ada tulis DB lain di seluruh handler cari kode.
  assert.doesNotMatch(searchBlock,
    /INSERT INTO|DELETE FROM|UPDATE voucher_batches/);
  // Piutang batch seller lain tidak dibuka lagi oleh pengecek.
  assert.match(searchBlock,
    /const rec = rowIsOwn\s*\n\s*\? reopenSettledBatchReceivable\(db, row\.batch_id\) : null/);
  assert.equal(
    [...searchBlock.matchAll(/reopenSettledBatchReceivable\(/g)].length, 1);
  // Klasifikasi pemilik: agent id bukti terkuat, comment lama
  // tanpa agent id dibaca namanya; hanya 'own' yang boleh tulis.
  assert.match(searchBlock, /const rowIsOwn = !!row && rowOwnerKind\(row\) === 'own'/);
  assert.match(searchBlock, /ownerId === Number\(req\.agent\.agentId\) \? 'own' : 'other'/);
});

test('label tampil baca saja mengikuti bukti MikroTik tanpa menulis', () => {
  // Seller lain sudah terpakai di MikroTik tetapi baris Billing
  // pemilik belum used: label tampil Sudah terpakai, DB utuh.
  assert.match(searchBlock,
    /const usageLabel = \(used \|\| detail\.used\) \? 'Sudah terpakai'/);
  assert.match(searchBlock, /usage_label: usageLabel/);
  assert.match(searchBlock,
    /!rowIsOwn && syncAction === 'missing'\s*\n\s*\? 'Tidak ditemukan di MikroTik'/);
});

test('fisik comment seller lain tampil, seller_name pemilik tampil', () => {
  // Comment fisik seller lain terbaca namanya (pemilik).
  const src = parseVoucherCommentSource('vc-330-12.29.26-Budi 7h');
  assert.equal(src.name, 'Budi');
  assert.equal(src.batchId, 330);
  // Jalur fisik tidak lagi memblokir nama seller lain / batch
  // seller lain sebelum mengambil detail IP/MAC/device.
  const detailAt = physicalBlock.indexOf('fetchDetail');
  assert.ok(detailAt > 0);
  assert.doesNotMatch(physicalBlock.slice(0, detailAt), /found: false/);
  assert.doesNotMatch(physicalBlock, /agentKeys\.has/);
  assert.doesNotMatch(physicalBlock, /blockedByOtherSeller/);
  // seller_name: batch DB pemilik bila tercatat, selain itu
  // nama seller di comment fisik; validity comment ikut tampil.
  assert.match(physicalBlock, /let physicalSellerName = src && src\.name/);
  assert.match(physicalBlock, /seller_name: physicalSellerName/);
  assert.match(physicalBlock, /batchSellerName\(\{\s*\n\s*id: batchRow\.batch_id/);
  assert.match(physicalBlock, /validity: \(src && src\.validity\) \|\| null/);
});

test('password tidak pernah dikirim di kedua jalur cari kode', () => {
  // Password hanya dibaca internal untuk klasifikasi sinkron;
  // tidak ada kunci password di payload, tidak ada spread baris.
  assert.doesNotMatch(searchBlock, /password\s*:/);
  assert.doesNotMatch(searchBlock, /\.\.\.row\b|\.\.\.u\b|\.\.\.mtUser\b/);
  assert.match(searchBlock, /found: true, code: row\.code/);
  assert.match(searchBlock, /found: true, code: u\.name \|\| code/);
});

test('idemOwned create-batch API dideklarasikan sebelum dipakai', () => {
  const batchBlock = api.slice(
    api.indexOf("router.post('/app/admin/vouchers/create-batch'"),
    api.indexOf("router.get('/app/admin/vouchers/batch/:id/vouchers'"));
  const decl = batchBlock.indexOf('let idemOwned = false;');
  const assign = batchBlock.indexOf('idemOwned = true');
  const fin = batchBlock.indexOf('if (idemOwned && idemScope)');
  assert.ok(decl > 0, 'deklarasi idemOwned ada di create-batch');
  assert.ok(decl < assign && assign < fin,
    'deklarasi mendahului penugasan dan finally');
  // Deklarasi create-single yang lama tetap utuh.
  const singleBlock = api.slice(
    api.indexOf("router.post('/app/admin/vouchers/create-single'"),
    api.indexOf("router.post('/app/admin/vouchers/create-batch'"));
  assert.match(singleBlock, /let idemOwned = false;/);
});
