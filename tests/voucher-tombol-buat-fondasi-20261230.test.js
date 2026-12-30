'use strict';
// Regresi Imam 2026-12-30: tombol Buat /admin/vouchers terlihat
// tidak berfungsi (abu-abu/nonaktif) untuk profil lama mode rem
// sesudah guard batch wajib remc + UI menonaktifkan tombol.
// Perbaikan awal: tombol tetap hidup + dialog perbaikan sekali
// klik. Imam 2026-12-30 lalu meminta otomatis tanpa konfirmasi:
// server memperbaiki fondasi saat Buat (harga/durasi/cost sama,
// voucher lama tidak diubah), terbukti baca ulang, batch lanjut.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { buildMikhmonOnLoginScript } =
  require('../utils/mikhmonOnLoginTemplate');
const { guardVoucherBatchProfileFoundation, parseMikhmonOnLogin } =
  require('../utils/mikhmonParser');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Script profil lama mode rem gaya Mikhmon asli (scheduler ada,
// record tidak ada) — bentuk yang membuat tombol Buat mati.
const REM_7JAM = ':put (",rem,2000,7h,2500,,Disable,");'
  + ' {:local comment [/ip hotspot user get [find where name="$user"] comment];'
  + ' :local ucode [:pick $comment 0 2];'
  + ' :if ($ucode="vc" or $ucode="up" or $comment="") do={'
  + ' :local date [/system clock get date]; :local time [/system clock get time];'
  + ' /system scheduler add name="$user" disabled=no start-date=$date'
  + ' start-time=$time interval="7h"'
  + ' on-event="/ip hotspot user remove [find where name=\\"$user\\"]"'
  + ' comment="Monitor Profile 7-Jam"; } }';

test('profil lama rem ditolak guard batch (akar tombol mati)', () => {
  const g = guardVoucherBatchProfileFoundation(
    { name: '7-Jam', onLogin: REM_7JAM });
  assert.equal(g.ok, false);
  assert.equal(g.mode, 'rem');
});

test('perbaikan rem -> remc harga/durasi/cost sama persis', () => {
  const meta = parseMikhmonOnLogin(REM_7JAM, { allowZeroPrice: true });
  assert.deepEqual(
    { price: meta.price, validity: meta.validity, cost: meta.cost },
    { price: 2500, validity: '7h', cost: 2000 });
  const script = buildMikhmonOnLoginScript({
    price: meta.price, validity: meta.validity,
    cost: meta.cost, profileName: '7-Jam' });
  assert.ok(script.startsWith(':put (",remc,2000,7h,2500,,Disable,");'));
  const g = guardVoucherBatchProfileFoundation(
    { name: '7-Jam', onLogin: script });
  assert.equal(g.ok, true);
  assert.equal(g.scheduler, true);
  assert.equal(g.record, true);
});

test('builder menolak nilai suntik / harga nol', () => {
  assert.equal(buildMikhmonOnLoginScript(
    { price: 2500, validity: '7h";evil', cost: 0, profileName: '7-Jam' }), '');
  assert.equal(buildMikhmonOnLoginScript(
    { price: 0, validity: '7h', cost: 0, profileName: '7-Jam' }), '');
  assert.equal(buildMikhmonOnLoginScript(
    { price: 2500, validity: '7h', cost: 0, profileName: 'a";evil' }), '');
});

test('tombol Buat hidup, fondasi otomatis tanpa dialog konfirmasi', () => {
  const page = read('views/admin/vouchers.ejs');
  assert.ok(!page.includes('btnCreate.disabled = foundationMissing'),
    'tombol tidak boleh disabled karena fondasi');
  assert.ok(!page.includes("getElementById('btnCreate').disabled = true;\n      return;"),
    'profile gagal dimuat tidak mematikan tombol diam-diam');
  assert.ok(!page.includes('/fix-foundation'),
    'halaman tidak lagi memanggil endpoint perbaikan terpisah');
  assert.ok(!page.includes('Perbaiki profil ini jadi remc sekarang?'),
    'tidak ada dialog konfirmasi perbaikan fondasi');
  assert.ok(page.includes('diperbaiki otomatis saat Buat'),
    'label profil menjelaskan perbaikan otomatis');
  assert.ok(page.includes('foundationFixed'),
    'hasil batch menyebut fondasi yang diperbaiki otomatis');
});

test('endpoint batch auto-fix fondasi sebelum batch dibuat', () => {
  const route = read('routes/adminPortal.js');
  const at = route.indexOf("router.post('/api/vouchers/batches'");
  assert.ok(at > 0, 'endpoint batch ada');
  const seg = route.slice(at, route.indexOf("router.post('/api/vouchers/batches/:id/retry-failed'", at));
  const fixAt = seg.indexOf('ensureFoundationForAdmin');
  const beginAt = seg.indexOf('moneyIdemStore.beginEffect');
  const insertAt = seg.indexOf('INSERT INTO voucher_batches');
  assert.ok(fixAt > 0 && fixAt < beginAt && beginAt < insertAt,
    'auto-fix sesudah validasi, sebelum efek/batch');
  assert.ok(seg.includes('releaseProvenNoEffect'),
    'gagal auto-fix melepas kunci, batch tidak setengah');
  assert.ok(!seg.includes('VOUCHER_PROFILE_FOUNDATION_REQUIRED'),
    'profil lama tidak ditolak lagi');
});

test('endpoint fix-foundation: tanpa konfirmasi, helper bersama', () => {
  const route = read('routes/adminPortal.js');
  const at = route.indexOf("/api/vouchers/profiles/:id/fix-foundation");
  assert.ok(at > 0, 'endpoint ada');
  const seg = route.slice(at, at + 4000);
  assert.ok(!seg.includes('CONFIRM_REQUIRED'),
    'tidak wajib konfirmasi lagi');
  assert.ok(seg.includes('ensureFoundationForAdmin'),
    'memakai helper auto-fix bersama');
  assert.ok(seg.includes('alreadyOk: true'),
    'profil sudah remc tidak diubah');
  const helper = read('utils/voucherProfileFoundation.js');
  assert.ok(helper.includes("{ 'on-login': script }"),
    'hanya on-login diubah');
  assert.ok(helper.includes('getHotspotUserProfileById'),
    'baca ulang verifikasi');
  assert.ok(helper.includes('MIKROTIK_HOTSPOT_PROFILE_FIX_FOUNDATION'),
    'audit tercatat');
  assert.ok(!helper.includes('rate-limit') || helper.includes('tidak disentuh'),
    'rate-limit/shared-users/session-timeout tidak dikirim');
});
