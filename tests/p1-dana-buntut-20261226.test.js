'use strict';
/**
 * Insiden 26 Des 2026 21.03 WIB: QR Rp10.001 (payload tag54
 * 10001) masuk review ewallet_no_candidate nominal Rp10.000.
 * Parser tunggal Rp10.001 memang benar; celahnya teks detail
 * multi-nominal: nominal neto/basis Rp10.000 kuat dipilih
 * diam-diam mengalahkan bruto berkode buntut 10001 polos/
 * berlabel total. Fixture ini mengunci: semua kode buntut
 * 1-999 terbaca persis, label total menang, multi-nominal
 * ambigu masuk review (amount null), bukan memilih basis.
 */
const assert = require('assert');
const core = require('../services/moneyAudit32Service');
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
const fmt = (v) => 'Rp' + v.toLocaleString('id-ID');
const cls = (t) => core.classifyEwalletNotification(t);

// Semua kode buntut 1-999, format DANA Bisnis + saldo bertambah.
for (let code = 1; code <= 999; code++) {
  const amt = 10000 + code;
  const a = cls(`Pembayaran Masuk ${fmt(amt)} diterima DANA Bisnis`);
  ok(a.action === 'process' && a.amount === amt,
    `DANA Bisnis buntut ${code}: ${JSON.stringify(a)}`);
  const b = cls(`Saldo DANA bertambah ${fmt(amt)}`);
  ok(b.action === 'process' && b.amount === amt,
    `Saldo bertambah buntut ${code}: ${JSON.stringify(b)}`);
}
// Basis lain + format tulisan nominal.
for (const amt of [5001, 10001, 50123, 150038, 180166, 250999, 1000001]) {
  for (const text of [
    `Pembayaran Masuk ${fmt(amt)} diterima DANA Bisnis`,
    `Saldo DANA bertambah Rp${amt}`,
    `Saldo DANA bertambah Rp${amt.toLocaleString('en-US')}`,
    `Saldo DANA bertambah ${fmt(amt)},00`,
    `Pembayaran QRIS diterima ${fmt(amt)}`,
    `Kamu menerima pembayaran ${fmt(amt)} dari pelanggan`,
    `CR ${fmt(amt)}`,
  ]) {
    const r = cls(text);
    ok(r.action === 'process' && r.amount === amt,
      `${text} -> ${JSON.stringify(r)}`);
  }
}
// Spasi ribuan + unicode tidak memotong buntut.
for (const text of [
  'Pembayaran Masuk Rp10 001 diterima DANA Bisnis',
  'Pembayaran Masuk Rp10\u00A0001 diterima DANA Bisnis',
  'Pembayaran Masuk Rp10.00\u200B1 diterima DANA Bisnis',
  'Pembayaran Masuk Rp\uff11\uff10.\uff10\uff10\uff11 diterima DANA Bisnis',
]) {
  const r = cls(text);
  ok(r.action === 'process' && r.amount === 10001,
    `${JSON.stringify(text)} -> ${JSON.stringify(r)}`);
}
// Detail multi-nominal: label total/nominal QRIS = bruto buntut.
for (const text of [
  'Saldo DANA bertambah Rp10.000 total 10001',
  'DANA Bisnis pembayaran diterima Rp10.000 nominal QRIS 10001',
  'Pembayaran Masuk Rp10.000 diterima DANA Bisnis. Total pembayaran Rp10.001',
  'Saldo masuk Rp10.000, total transaksi 10001',
]) {
  const r = cls(text);
  ok(r.action === 'process' && r.amount === 10001,
    `label total menang: ${text} -> ${JSON.stringify(r)}`);
}
// Multi-nominal tanpa label total: ambigu -> review, bukan basis.
for (const text of [
  'Saldo bertambah Rp10.000 dari QRIS sebesar 10001',
  'Pembayaran diterima Rp10.000 QRIS 10001',
]) {
  const r = cls(text);
  ok(r.action === 'review' && r.amount === null,
    `ambigu review bukan basis: ${text} -> ${JSON.stringify(r)}`);
}
// Saldo akhir/biaya/cashback tetap tidak mengalahkan nominal masuk.
for (const [text, amt] of [
  ['Saldo DANA bertambah Rp10.001. Saldo akhir Rp200.000', 10001],
  ['Bebas biaya admin! Saldo DANA bertambah Rp50.123', 50123],
  ['Saldo DANA bertambah Rp50.123. Klaim cashback Rp5.000', 50123],
  ['Pembayaran masuk Rp50.123 dari Budi', 50123],
]) {
  const r = cls(text);
  ok(r.action === 'process' && r.amount === amt,
    `${text} -> ${JSON.stringify(r)}`);
}
// Payload APK persis: title + content gabungan DANA Bisnis.
const raw = core.extractEwalletNotificationText([{
  service: 'DANA', packageName: 'id.dana', app: 'DANA',
  secret_key: 'rahasia-fixture', title: 'Pembayaran Masuk',
  content: 'Pembayaran Masuk • Rp10.001 diterima DANA Bisnis',
  timestamp: 1766762580000, event_id: 'evt-buntut-1',
}]);
const rp = cls(raw);
ok(rp.action === 'process' && rp.amount === 10001,
  `payload APK DANA Bisnis -> ${raw} ${JSON.stringify(rp)}`);

console.log(`p1-dana-buntut-20261226: ${n} pemeriksaan lulus`);
