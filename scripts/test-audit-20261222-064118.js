'use strict';
/**
 * Regresi audit manifest 064118:
 * 1) Last Inform Invalid Date (label id-ID di-parse ulang)
 * 2) Layout NOC 1366x543 (panel bawah/Ringkasan/Chat AI/Node-Host)
 * 3) Label batch lama "Siap" vs siap terverifikasi 0
 * 4) Transaksi Voucher Online waktu dobel + paket dobel durasi
 * 5) Omzet voucher total vs rincian selisih cache Rp7.500
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { n++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { n++; assert.strictEqual(a, b, msg); };

// ── 1) Last Inform ──────────────────────────────────────────────
// Bukti akar: label terformat id-ID memang tidak bisa di-parse ulang.
const labelId = new Date('2026-12-22T06:51:55+07:00').toLocaleString('id-ID');
ok(isNaN(new Date(labelId).getTime()), `label id-ID "${labelId}" memang Invalid Date bila di-parse ulang`);
const acsDevice = read('views/admin/acs_device.ejs');
ok(!acsDevice.includes('new Date(device.lastInform)'), 'acs_device tidak parse ulang label lastInform');
ok(acsDevice.includes('device.lastInformRaw'), 'acs_device memakai lastInformRaw ISO');
ok(acsDevice.includes('Belum pernah inform'), 'acs_device jujur bila belum inform, bukan Never/Invalid Date');
const dashboard = read('views/admin/dashboard.ejs');
const showDetail = dashboard.slice(dashboard.indexOf('async function showDetail'));
ok(!showDetail.includes('new Date(d.lastInform)'), 'modal rincian Dashboard tidak parse ulang label lastInform');
ok(!showDetail.includes('new Date(d.lastSync)'), 'modal rincian Dashboard tidak parse ulang label lastSync');
ok(dashboard.includes('d.lastInformRaw') && dashboard.includes('d.lastSyncRaw'),
  'modal rincian Dashboard memakai nilai mentah ISO');
ok(read('routes/acsPortal.js').includes('lastInformRaw: lastInform'),
  'jalur ACS eksternal juga mengirim lastInformRaw');

// ── 2) Layout NOC layar pendek ──────────────────────────────────
const noc = read('views/admin/mikrotik_display.ejs');
const idx560 = noc.indexOf('@media (max-height: 560px)');
const idx620 = noc.indexOf('@media (max-height: 620px) and (min-width: 981px)');
ok(idx620 > idx560 && idx560 > 0, 'mode ringkas 620 sesudah aturan gulir 560 (menimpa di 543px)');
const shortBlock = noc.slice(idx620, noc.indexOf('</style>', idx620));
ok(/html, body \{[^}]*overflow: hidden/.test(shortBlock), 'halaman NOC pendek tidak menggulir');
ok(shortBlock.includes('.noc-main { gap: 6px; overflow: hidden; flex: 1 1 auto; min-height: 0; }'),
  'noc-main mengisi sisa tinggi, bukan min-height 540');
ok(shortBlock.includes('grid-template-columns: repeat(4, minmax(0, 1fr))'),
  'Ringkasan 4 panel sebaris + speedometer 4 kolom di layar pendek');
ok(shortBlock.includes('.interfaces-box { flex: 1 1 auto; min-height: 0;'),
  'Ringkasan Hari Ini selalu tampil mengisi sisa ruang tengah');
ok(shortBlock.includes('padding-bottom: 46px'), 'ruang tombol Chat AI direservasi di kolom kanan');
ok(shortBlock.includes('grid-template-rows: auto auto minmax(0, 1.15fr) minmax(0, 1fr)'),
  'daftar kanan menyusut/menggulir di dalam panel, bukan terpotong');
ok(shortBlock.includes('.hardware-host { flex: none;'), 'Node.js/Host RAM kaki hardware tidak terpotong');
ok(shortBlock.includes('.hardware-panel { flex: 1 1 0; min-height: 0;'),
  'panel hardware berbagi tinggi layar pendek');
ok(shortBlock.includes('.noc-chat-fab {') && shortBlock.includes('bottom: 34px'),
  'tombol Chat AI ringkas di atas ticker, di ruang reservasi');
ok(shortBlock.includes('.noc-main > .col-card:last-child > div:last-child { display: none; }'),
  'footer klaim tanpa gulir disembunyikan di layar pendek');

// ── 3) Label batch lama ─────────────────────────────────────────
const { voucherBatchStatusLabel } = require('../utils/voucherSourceSummary');
eq(voucherBatchStatusLabel({ status: 'ready', router_id: null, ready_count: 0 }),
  'Selesai dibuat — belum terverifikasi', 'batch lama #7/#8 bukan "Siap"');
eq(voucherBatchStatusLabel({ status: 'ready', legacy: true, router_id: 3, ready_count: 0 }),
  'Selesai dibuat — belum terverifikasi', 'legacy eksplisit belum terverifikasi');
eq(voucherBatchStatusLabel({ status: 'ready', router_id: 3, ready_count: 10 }),
  'Siap terverifikasi', 'stok terverifikasi berlabel siap terverifikasi');
eq(voucherBatchStatusLabel({ status: 'ready', router_id: 3, ready_count: 0 }),
  'Selesai dibuat — stok siap 0', 'selesai dibuat stok 0 tidak ambigu');
eq(voucherBatchStatusLabel({ status: 'failed', router_id: null, ready_count: 0 }),
  'Gagal', 'status lain tidak berubah');
const admin = read('routes/adminPortal.js');
eq((admin.match(/status_label: voucherBatchStatusLabel\(/g) || []).length, 2,
  'daftar + rincian batch memakai label batch yang sama');
const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes('Siap terverifikasi ${Number(b.ready_count || 0)}'),
  'kolom jumlah menyebut siap terverifikasi, bukan Siap ambigu');
ok(vouchers.includes('<th>Terbuat / Total</th>') && vouchers.includes('${qty} terbuat'),
  'kolom 10/10 jelas terbuat/total');
ok(vouchers.includes('const verifiedReady = status === \'ready\' && !b.legacy'),
  'badge hijau hanya stok siap terverifikasi');

// ── 4) Transaksi Voucher Online ─────────────────────────────────
const { voucherValidityLabelForProfile } = require('../utils/mikhmonParser');
eq(voucherValidityLabelForProfile('7-Jam', '7h'), '', '7-Jam tidak jadi 7-Jam (7 jam (7h))');
eq(voucherValidityLabelForProfile('7-Hari', '7d'), '', '7-Hari tidak diulang');
eq(voucherValidityLabelForProfile('Reguler', '7h'), '7 jam', 'nama tanpa durasi tampil durasi bersih');
eq(voucherValidityLabelForProfile('30-Hari', '4w'), '28 hari', 'nama beda durasi tetap jujur 28 hari');
eq(voucherValidityLabelForProfile('7-Jam', ''), '', 'validity kosong tidak dikarang');
ok(admin.includes('validity_label: voucherValidityLabelForProfile(r.profile_name, r.validity)'),
  'API transaksi online memakai label tanpa pengulangan');
ok(admin.includes('display_at:') && admin.includes('time_ago: relativeAgo(displayDate)'),
  'API satu waktu tampil + relatif sebenarnya');
ok(!admin.includes("formatDateLocal(displayDate, 'DD MMM YYYY, HH:mm')"),
  'time_ago bukan lagi tanggal yang sama');
const orders = read('views/admin/vouchers_orders.ejs');
ok(orders.includes('r.display_at') && orders.includes('r.display_label'),
  'kolom waktu satu tanggal berlabel Dibayar/Dibuat');
ok(!orders.includes('r.validity_label || r.validity'),
  'paket tidak fallback ke token mentah validity');

// ── 5) Omzet total vs rincian satu snapshot ─────────────────────
const { reconcileVoucherReportMonth } = require('../utils/voucherReportFinance');
// Cache terisi sebelum penjualan seller Rp7.500; query DB segar
// (rec) sudah memuatnya. Total wajib sama jumlah rincian snapshot.
const snapshotRecorded = {
  amount: 100000, count: 10,
  seller: { amount: 80000, count: 8 }, public: { amount: 20000, count: 2 }
};
const freshRecorded = {
  amount: 107500, count: 11,
  seller: { amount: 87500, count: 9 }, public: { amount: 20000, count: 2 }
};
const cur = reconcileVoucherReportMonth({
  recorded: freshRecorded, isCurrentMonth: true,
  currentOmzet: {
    partial: false, partialLabel: null, source: 'snapshot',
    month: {
      amount: 150000, count: 15, recorded: snapshotRecorded,
      activationUnrecorded: { amount: 50000, count: 5 }
    }
  }
});
eq(cur.sellerRecorded.amount, 80000, 'rincian seller dari snapshot cache yang sama');
eq(cur.amount,
  cur.sellerRecorded.amount + cur.publicRecorded.amount + cur.activationUnrecorded.amount,
  'total = seller + publik + aktivasi (tidak selisih Rp7.500)');
eq(cur.count,
  cur.sellerRecorded.count + cur.publicRecorded.count + cur.activationUnrecorded.count,
  'jumlah transaksi total = jumlah rincian');
// Aktivasi belum terbaca: total = tercatat snapshot saja.
const partial = reconcileVoucherReportMonth({
  recorded: freshRecorded, isCurrentMonth: true,
  currentOmzet: {
    partial: true, partialLabel: 'aktivasi Mikhmon belum terbaca', source: 'snapshot',
    month: {
      amount: 100000, count: 10, recorded: snapshotRecorded,
      activationUnrecorded: { amount: null, count: null }
    }
  }
});
eq(partial.amount, 100000, 'aktivasi belum terbaca: total tercatat snapshot');
eq(partial.activationUnrecorded.amount, null, 'aktivasi tetap belum terbaca, bukan Rp0');

console.log(`audit-20261222-064118 ok (${n} pemeriksaan)`);
