'use strict';
/* P1 2026-12-26 — fixture lokal saja, tanpa bayar/BC/isolir/WA live:
   1. Frasa merchant (pembayaran sukses/berhasil, menerima
      pembayaran, top up saldo berhasil, CR tanpa spasi) harus
      process + nominal persis, bukan ignore hanya log.
      Frasa lama tetap process; bertujuan/ambigu/promo/chat
      tidak auto-kredit (review/ignore_log); keluar/gagal jelas
      tetap ignore.
   2. OTP portal default AKTIF: settings.example true, setting
      belum ada = aktif (migrasi lama), eksplisit mati tetap mati.
   Jalankan: node --test tests/p1-frasa-otp-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const core = require('../services/moneyAudit32Service');
const cls = (text, opts) => core.classifyEwalletNotification(text, opts);

test('P1 frasa merchant baru: process nominal persis 50123', () => {
  for (const text of [
    'Pembayaran sukses Rp50.123',
    'Pembayaran berhasil Rp50.123',
    'Kamu baru saja menerima pembayaran Rp50.123',
    'Top Up Saldo Berhasil Rp50.123',
    'CR Rp50.123', // tanpa spasi sesudah Rp
    'CR Rp 50.123',
    'CR:Rp50.123',
    'Top up saldo DANA berhasil Rp50.123',
    'Baru saja menerima pembayaran Rp50.123'
  ]) {
    const r = cls(text);
    assert.equal(r.action, 'process', text);
    assert.equal(r.amount, 50123, text);
    assert.equal(core.parseIncomingEwalletAmount(text), 50123, text);
    assert.equal(core.looksLikeIncomingEwalletNotification(text), true, text);
  }
});

test('P1 frasa lama tetap process nominal persis', () => {
  for (const text of [
    'Saldo DANA bertambah Rp50.123',
    'Pembayaran QRIS diterima Rp50.123',
    'Uang masuk Rp50.123',
    'Transfer masuk Rp50.123'
  ]) {
    const r = cls(text);
    assert.equal(r.action, 'process', text);
    assert.equal(r.amount, 50123, text);
  }
});

test('P1 arah ragu/keluar: tidak auto-kredit, tidak hilang', () => {
  // Bertujuan = ragu/keluar sisi pembayar -> review + nominal.
  for (const text of [
    'Pembayaran ke Toko X berhasil Rp50.123',
    'Pembayaran berhasil ke Toko X Rp50.123',
    'Pembayaran sukses ke GobesNet Rp50.123',
    // Nominal di tengah tidak meloloskan tujuan keluar.
    'Pembayaran berhasil Rp50.123 ke Toko X',
    'Pembayaran sukses Rp50.123 ke Toko X',
    'Pembayaran berhasil sebesar Rp50.123 kepada Toko X',
    'Pembayaran Rp50.123 berhasil ke Toko X'
  ]) {
    const r = cls(text);
    assert.equal(r.action, 'review', text);
    assert.equal(r.amount, 50123, text);
    assert.equal(r.reason, 'pembayaran_bertujuan_arah_ragu', text);
  }
  // Tujuan saldo sendiri = masuk jelas.
  const own = cls('Pembayaran berhasil ke saldo kamu Rp50.123');
  assert.equal(own.action, 'process');
  assert.equal(own.amount, 50123);
  const own2 = cls('Pembayaran berhasil Rp50.123 ke saldo kamu');
  assert.equal(own2.action, 'process');
  assert.equal(own2.amount, 50123);
  // Nominal masuk akal tanpa arah -> review, bukan ignore.
  const unknown = cls('Transaksi Rp50.123');
  assert.equal(unknown.action, 'review');
  assert.equal(unknown.amount, 50123);
  // Keluar/gagal jelas -> ignore (log handler), bukan kredit.
  for (const text of [
    'Kamu membayar Rp50.123',
    'Saldo DANA berkurang Rp50.123',
    'Pembayaran gagal Rp50.123',
    'Transfer ke Budi Rp50.123 berhasil dikirim',
    'Saldo kamu Rp1.000.000'
  ]) assert.equal(cls(text).action, 'ignore', text);
  // Top up game = pembelian keluar, bertentangan -> review.
  assert.equal(cls('Top up game berhasil Rp50.123').action, 'review');
});

test('P1 promo/chat tidak auto-kredit', () => {
  // Promo bersyarat meniru masuk -> review.
  assert.equal(cls(
    'Promo cashback: saldo bertambah hingga Rp50.000 bila klaim voucher',
    { promo: true }).action, 'review');
  assert.equal(cls('Promo: pembayaran sukses Rp50.123 bila klaim sekarang',
    { promo: true }).action, 'review');
  // Promo murni -> ignore_log (422 tercatat log handler).
  assert.equal(cls('Promo diskon Rp10.000 untuk kamu',
    { promo: true }).action, 'ignore_log');
  // Chat/BC meniru notifikasi -> review, tidak pernah process.
  for (const text of [
    'Saldo DANA bertambah Rp50.123',
    'Pembayaran sukses Rp50.123',
    'Halo pelanggan, tagihan Rp50.123 sebelum tanggal jatuh tempo'
  ]) assert.notEqual(cls(text, { chat: true }).action, 'process', text);
  assert.equal(cls('Pembayaran sukses Rp50.123', { chat: true }).action,
    'review');
  // Promo hanya embel sesudah masuk kuat tetap process.
  const embel = cls('Pembayaran sukses Rp50.123. Promo cashback!',
    { promo: true });
  assert.equal(embel.action, 'process');
  assert.equal(embel.amount, 50123);
  // Handler: review klasifikasi benar-benar antre Money Review
  // (bukan hanya log), nominal ikut tercatat.
  const app = read('app-customer.js');
  assert.match(app,
    /notifCls\.action === 'review' \|\|\s*\n\s*core32\.looksLikeIncomingEwalletNotification\(rawText\)/);
  assert.match(app, /kind: 'ewallet_unparsed_incoming',\s*\n\s*amount: notifCls\.amount,/);
  // Hanya process yang nominalnya dipakai matching/kredit.
  assert.match(app,
    /const amount = notifCls\.action === 'process' \? notifCls\.amount : null;/);
});

test('P1 OTP portal default aktif, eksplisit mati dihormati', () => {
  // Instalasi baru dari contoh settings: aktif.
  const example = JSON.parse(read('settings.example.json'));
  assert.equal(example.login_otp_enabled, true);
  // Semantik default helper portal: belum ada/kosong = aktif,
  // eksplisit mati (bool/string/0) tetap mati.
  const { parseBooleanSetting } = require('../utils/backupSchedule');
  for (const v of [undefined, null, ''])
    assert.equal(parseBooleanSetting(v, true), true, String(v));
  for (const v of [false, 'false', 0, '0', 'tidak'])
    assert.equal(parseBooleanSetting(v, true), false, String(v));
  for (const v of [true, 'true', 1, '1', 'ya', 'aktif'])
    assert.equal(parseBooleanSetting(v, true), true, String(v));
  // Jalur portal memakai default aktif itu (bukan false lagi),
  // halaman login + POST login dinormalkan sama.
  const portal = read('routes/customerPortal.js');
  assert.match(portal,
    /function loginOtpEnabled\(settings\) \{\s*\n\s*return require\('\.\.\/utils\/backupSchedule'\)\s*\n\s*\.parseBooleanSetting\(settings\.login_otp_enabled, true\);/);
  assert.match(portal, /if \(loginOtpEnabled\(settings\)\) \{/);
  assert.doesNotMatch(portal,
    /parseBooleanSetting\(settings\.login_otp_enabled, false\)/);
  assert.ok((portal.match(/settingsWithLoginOtpDefault\(getSettingsWithCache\(\)\)/g) || [])
    .length >= 2, 'GET + POST login dinormalkan');
  // Form admin menampilkan Aktif bila belum disetel.
  const admin = read('routes/adminPortal.js');
  assert.match(admin, /\['login_otp_enabled', true\]/);
  assert.doesNotMatch(admin, /\['login_otp_enabled', false\]/);
  // WA mati: tidak ada bypass login langsung; pesan jujur CS.
  assert.match(portal,
    /OTP WhatsApp sedang tidak tersedia\. Silakan hubungi CS resmi\./);
});
