'use strict';
/* Hapus Batch Voucher piutang seller (Imam 2026-12-28): dialog
   alasan "test" lalu alert mentah "Kirim confirm_receivable_writeoff=1
   + alasan..." untuk batch piutang Rp256.000 belum setor.
   Perbaikan: piutang tampil di daftar batch, centang persetujuan
   penghapusan piutang di dialog web/APK sejak awal, 409 server
   tampil lagi di dialog yang sama (alasan tetap), pesan server
   bahasa manusia tanpa nama field teknis.
   Fixture saja, tidak ada batch asli dihapus.
   Jalankan: node --test tests/hapus-batch-piutang-dialog-20261228.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const M = require('../services/moneyAudit35Service');

test('keputusan piutang Rp256.000: ditolak tanpa centang, pesan manusia', () => {
  const d = M.batchDeleteReceivableDecision({ receivableDue: 256000 });
  assert.equal(d.ok, false);
  assert.equal(d.needsConfirm, true);
  assert.match(d.message, /piutang seller Rp 256\.000 belum setor/);
  assert.match(d.message, /menghapus\/diikhlaskan piutang itu/);
  assert.match(d.message, /penghapusan piutang akan tercatat/);
  assert.match(d.message, /Centang persetujuan penghapusan piutang di dialog/);
  assert.doesNotMatch(d.message, /confirm_receivable_writeoff|Kirim .*=/);
});

test('centang persetujuan = boleh; tanpa piutang = boleh tanpa centang', () => {
  assert.equal(M.batchDeleteReceivableDecision(
    { receivableDue: 256000, confirmReceivableWriteOff: true }).ok, true);
  assert.equal(M.batchDeleteReceivableDecision(
    { receivableDue: 0 }).ok, true);
});

test('tidak ada pesan mentah confirm_*=1 di server/web/APK', () => {
  for (const p of ['services/moneyAudit35Service.js',
    'routes/adminPortal.js', 'routes/customerAPI.js',
    'views/admin/vouchers.ejs',
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt']) {
    assert.doesNotMatch(read(p), /Kirim confirm_|Konfirmasi confirm_/,
      p + ' masih pesan mentah');
  }
});

test('daftar batch web+APK membawa receivable_due untuk dialog', () => {
  const adm = read('routes/adminPortal.js');
  const api = read('routes/customerAPI.js');
  assert.match(adm, /receivable_due: isCashierOnlySession\(req\) \? 0/);
  assert.match(api, /receivable_due: isCashierApi\(req\) \? 0/);
  assert.match(api, /b\.settlement_status/);
});

test('409 piutang berkode jelas di kedua route hapus batch', () => {
  for (const p of ['routes/adminPortal.js', 'routes/customerAPI.js']) {
    assert.match(read(p),
      /code: 'BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED', needsConfirm: true/,
      p);
  }
});

test('dialog web: centang piutang, kirim persetujuan, 409 di dialog bukan alert', () => {
  const v = read('views/admin/vouchers.ejs');
  assert.match(v, /id="deleteBatchReceivableWrap"/);
  assert.match(v, /id="deleteBatchConfirmReceivable"/);
  assert.match(v, /Saya setuju piutang itu dihapus\/diikhlaskan/);
  assert.match(v, /penghapusan piutang akan tercatat/);
  assert.match(v, /Number\(b\.receivable_due \|\| 0\)/);
  assert.match(v, /confirm_receivable_writeoff: confirmReceivable \? '1' : ''/);
  assert.match(v, /data\.code === 'BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED'/);
  assert.match(v, /id="deleteBatchError"/);
  // Validasi dialog tidak lagi alert mentah.
  assert.doesNotMatch(v,
    /alert\('Alasan hapus batch|alert\('Batch punya voucher terpakai/);
});

test('dialog APK: alasan + centang piutang/terpakai, 409 buka dialog lagi', () => {
  const k = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  assert.match(k, /confirmReceivableBox/);
  assert.match(k, /Saya setuju " \+\s*"piutang itu dihapus\/diikhlaskan/);
  assert.match(k, /put\("confirm_receivable_writeoff"/);
  assert.match(k, /put\("reason", reason\)/);
  assert.match(k, /"BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED"/);
  assert.match(k, /presetReason = reason/);
});
