'use strict';
// Regresi Imam 2026-12-30: tombol Buat /admin/vouchers terlihat
// tidak berfungsi (abu-abu/nonaktif) untuk profil lama mode rem
// sesudah guard batch wajib remc + UI menonaktifkan tombol.
// Perbaikan: tombol tetap hidup, klik menawarkan perbaikan
// profil jadi remc sekali klik (harga/durasi/cost sama, voucher
// lama tidak diubah), terbukti baca ulang, lalu batch lanjut.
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

test('tombol Buat tidak dimatikan diam-diam untuk fondasi kurang', () => {
  const page = read('views/admin/vouchers.ejs');
  assert.ok(!page.includes('btnCreate.disabled = foundationMissing'),
    'tombol tidak boleh disabled karena fondasi');
  assert.ok(!page.includes("getElementById('btnCreate').disabled = true;\n      return;"),
    'profile gagal dimuat tidak mematikan tombol diam-diam');
  assert.ok(page.includes('/fix-foundation'),
    'klik Buat menawarkan perbaikan fondasi');
  assert.ok(page.includes('Perbaiki profil ini jadi remc sekarang?'));
  assert.ok(page.includes('savedInputs'),
    'isian manual dipertahankan melewati perbaikan');
});

test('endpoint fix-foundation: konfirmasi, hanya on-login, baca ulang', () => {
  const route = read('routes/adminPortal.js');
  const at = route.indexOf("/api/vouchers/profiles/:id/fix-foundation");
  assert.ok(at > 0, 'endpoint ada');
  const seg = route.slice(at, at + 6000);
  assert.ok(seg.includes('CONFIRM_REQUIRED'));
  assert.ok(seg.includes("updateHotspotUserProfile(\n      req.params.id, { 'on-login': script }, routerId)"),
    'hanya on-login diubah');
  assert.ok(seg.includes('getHotspotUserProfileById(req.params.id, routerId)'),
    'baca ulang verifikasi');
  assert.ok(seg.includes('MIKROTIK_HOTSPOT_PROFILE_FIX_FOUNDATION'),
    'audit tercatat');
  assert.ok(seg.includes('alreadyOk: true'),
    'profil sudah remc tidak diubah');
});
