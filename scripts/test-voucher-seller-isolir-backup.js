'use strict';
/* Regresi: comment voucher seller fisik+generate, broadcast nomor
   bersama, isolir per pelanggan, backup nextCronRun + guard.
   Murni lokal: tanpa DB live, tanpa jaringan, tanpa kirim apa pun.
   Harga/durasi voucher dan pembayaran tidak disentuh. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, name) { assert(cond, name); n++; console.log('ok -', name); }
function eq(a, b, name) { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); }

// ── Backup: nextCronRun cepat + benar ──
const backup = require('../utils/backupSchedule');
eq(backup.nextCronRun('0 2 * * *', 'Asia/Jakarta', new Date('2026-12-21T10:00:00Z')).toISOString(),
  '2026-12-21T19:00:00.000Z', 'backup harian 02.00 WIB');
eq(backup.nextCronRun('0 2 * * *', 'Asia/Jakarta', new Date('2026-12-21T19:00:00Z')).toISOString(),
  '2026-12-22T19:00:00.000Z', 'tepat jam jadwal -> berikutnya');
let t0 = Date.now();
eq(backup.nextCronRun('0 2 29 2 *', 'Asia/Jakarta', new Date('2027-03-01T00:00:00Z')).toISOString(),
  '2028-02-28T19:00:00.000Z', 'jadwal 29 Feb ketemu');
ok(Date.now() - t0 < 2000, 'nextCronRun 29 Feb tidak memblokir (dulu ±42 detik)');
eq(backup.nextCronRun('0 2 29 2 *', 'Asia/Jakarta', new Date('2028-03-01T00:00:00Z')).toISOString(),
  '2032-02-28T19:00:00.000Z', '29 Feb siklus berikutnya ketemu');
eq(backup.nextCronRun('30 3 * * 1', 'Asia/Jakarta', new Date('2026-12-21T00:00:00Z')).toISOString(),
  '2026-12-27T20:30:00.000Z', 'mingguan Senin 03.30 WIB');
eq(backup.nextCronRun('*/15 * * * *', 'Asia/Jakarta', new Date('2026-12-21T10:07:00Z')).toISOString(),
  '2026-12-21T10:15:00.000Z', 'langkah */15');
eq(backup.nextCronRun('tidak valid', 'Asia/Jakarta'), null, 'jadwal invalid null');
const backupSvc = read('services/backupService.js');
ok(backupSvc.includes('scheduledBackupRunning'), 'backup terjadwal ada guard anti-tumpang-tindih');
ok(backupSvc.includes("skipped: true"), 'jalan backup kedua dilewati, bukan gagal kritis');
ok(backupSvc.includes('backup_policy_telegram_20261225_v1'),
  'kebijakan Imam 00.00 Telegram diterapkan sekali berflag, sesudah itu pilihan admin dihormati');

// ── Isolir per pelanggan + broadcast keseluruhan ──
const s = require('../utils/isolirSchedule');
const d = (y, m, day, h = 12) => new Date(y, m - 1, day, h, 0, 0);
eq(s.postpaidIsolationDue({ now: d(2027, 1, 1), isolateDay: 2, unpaidCount: 1 }), false, 'tgl2 belum isolir tgl1');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 2), isolateDay: 2, unpaidCount: 1 }), true, 'tgl2 isolir tgl2');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 4), isolateDay: 5, unpaidCount: 1 }), false, 'tgl5 belum isolir tgl4');
eq(s.broadcastDue(d(2026, 12, 26, 9), new Set()).due, false, 'broadcast 26 Des belum, sisa Nov tidak dikejar');
eq(s.broadcastDue(d(2026, 12, 27, 9), new Set()).due, false, 'broadcast belum tgl27');
eq(s.broadcastDue(d(2026, 12, 28, 9), new Set()).due, true, 'broadcast tgl28 09.00');
eq(s.broadcastDue(d(2026, 12, 28, 9), new Set()).key, 'gobesnet_broadcast_2026-12', 'kunci tgl28 = campaign bulan berjalan');
eq(s.broadcastDue(d(2027, 1, 12, 9), new Set()).due, false, 'lewat 14 hari sejak 28 Des tidak dikejar basi');
eq(s.broadcastPhoneKey('0812-345'), '62812345', 'nomor 0 -> 62');
eq(s.broadcastPhoneKey('+62 812 345'), '62812345', 'nomor +62 sama');
// Nomor bersama: satu kiriman menandai semua id; yang sudah terkirim
// tidak dikirimi lagi lewat id kedua.
let g = s.groupBroadcastRecipients(
  [{ id: 1, phone: '08123' }, { id: 2, phone: '+628123' }, { id: 3, phone: '08555' }],
  new Set());
eq(g.targets.length, 2, 'nomor bersama jadi satu target');
assert.deepStrictEqual(g.targets[0].ids, [1, 2]); n++; console.log('ok - target nomor bersama membawa semua id');
g = s.groupBroadcastRecipients(
  [{ id: 1, phone: '08123' }, { id: 2, phone: '+628123' }], new Set([1]));
eq(g.targets.length, 0, 'nomor sudah terkirim tidak dikirim dobel via id kedua');
assert.deepStrictEqual(g.alreadyNotifiedIds, [2]); n++; console.log('ok - id kedua ditandai sudah ternotifikasi');
const cron = read('services/cronService.js');
ok(cron.includes('groupBroadcastRecipients'), 'cron broadcast memakai pengelompokan nomor');
ok(cron.includes("scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))"), 'isolir pascabayar 12.00');
const custSvc = read('services/customerService.js');
ok(custSvc.includes('prev.isolate_day'), 'update tanpa isolate_day mempertahankan tanggal lama');

// ── Voucher seller: comment fisik + generate ──
const vs = require('../utils/voucherSourceSummary');
eq(vs.normSellerKey('Budi-Santoso'), vs.normSellerKey('Budi Santoso'), 'strip/spasi nama seller sama');
eq(vs.parseVoucherCommentSource('vc-batch-21.12.26-Budi_Santoso').fisik, true, 'comment fisik batch');
eq(vs.parseVoucherCommentSource('vc-Budi_Santoso-21.12.26').name, 'Budi_Santoso', 'comment generate seller');

function fakeDb({ agents, batches, recordedCodes, recordedBySeller }) {
  return { prepare(sql) { return {
    all() {
      if (sql.includes('FROM agents')) return agents;
      if (sql.includes('FROM vouchers')) return batches || [];
      if (sql.includes('FROM voucher_packages')) return [];
      if (sql.includes('GROUP BY agent_id')) return recordedBySeller || [];
      if (sql.includes('voucher_code AS code')) return recordedCodes || [];
      return [];
    },
    get() { return { today_amount: 0, today_count: 0, yesterday_amount: 0, yesterday_count: 0, month_amount: 0, month_count: 0 }; }
  }; } };
}
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
const row = (u, c) => ({ comment: 'mikhmon', owner: 'x',
  name: [today.split('-').reverse().join('/'), '10:00:00', u, '18000', '1.1.1.1', 'AA', '7d', '7-Hari', c].join('-|-') });

// Generate tercatat (dedupe aktivasi) tetap terhitung generate;
// fisik comment batch terhitung fisik; nama berstrip cocok.
let db = fakeDb({
  agents: [{ id: 1, username: 'budi', name: 'Budi Santoso' }, { id: 2, username: 'sari', name: 'Sari' }],
  recordedCodes: [{ code: 'GEN1' }],
  recordedBySeller: [{ agent_id: 1, amount: 18000, count: 1 }]
});
let om = vs.mergeVoucherOmzet(db, [{ routerId: 2, ok: true, rows: [
  row('GEN1', 'vc-Budi_Santoso-21.12.26'),
  row('FIS1', 'vc-batch-20.12.26-Sari'),
  row('GEN2', 'vc-Budi-Santoso-21.12.26')
] }], { routerId: 2 });
const budi = om.bySeller.month.find((x) => x.name === 'Budi Santoso');
eq(budi.generateCount, 1, 'Buat Sendiri tercatat sama Riwayat Saldo');
eq(budi.generateActivationCount, 1, 'aktivasi generate belum tercatat dipisah');
eq(budi.generateTotalCount, 2, 'total generate tercatat+aktivasi');
eq(budi.recordedCount, 1, 'tercatat tidak dobel aktivasi');
eq(om.bySeller.month.find((x) => x.name === 'Sari').fisikCount, 1, 'fisik comment batch terhitung');

// Nama ambigu dua seller: tidak ditebak.
db = fakeDb({ agents: [
  { id: 1, username: 'sari1', name: 'Sari' },
  { id: 2, username: 'sari2', name: 'Sari' }
] });
om = vs.mergeVoucherOmzet(db, [{ routerId: 2, ok: true, rows: [
  row('FIS9', 'vc-batch-20.12.26-Sari')
] }], { routerId: 2 });
eq((om.bySeller.month || []).length, 0, 'nama seller ambigu tidak diatribusi');
eq(om.bySource.month['comment-belum-cocok'].count, 1, 'ambigu tercatat belum cocok, bukan hilang');

// Kode sama di dua batch: bukti batch tidak ditebak, comment tetap jalan.
db = fakeDb({
  agents: [{ id: 2, username: 'sari', name: 'Sari' }],
  batches: [
    { code: 'DUP1', comment: 'vc-admin-01.12.26', profile_name: '7-Hari', batch_id: 10, created_by: 'admin', prefix: '', batch_profile: '7-Hari' },
    { code: 'DUP1', comment: 'vc-batch-01.12.26-Sari', profile_name: '7-Hari', batch_id: 11, created_by: 'admin', prefix: '', batch_profile: '7-Hari' }
  ]
});
om = vs.mergeVoucherOmzet(db, [{ routerId: 2, ok: true, rows: [
  row('DUP1', 'vc-batch-01.12.26-Sari')
] }], { routerId: 2 });
eq(om.bySeller.month.find((x) => x.name === 'Sari').fisikCount, 1,
  'comment fisik tetap atribusi walau kode batch ganda');

// Jalur pembuatan batch fisik seller terjangkau dari web + API.
const adminRoute = read('routes/adminPortal.js');
ok(adminRoute.includes('buildMikhmonVoucherComment') && adminRoute.includes('owner: commentOwner'), 'web batch menulis comment Mikhmon seller');
ok(adminRoute.includes('voucherSellers'), 'halaman voucher membawa daftar seller');
const vouchersView = read('views/admin/vouchers.ejs');
ok(vouchersView.includes('id="sellerId"') && vouchersView.includes('Seller Fisik'),
  'form batch ada pilihan seller fisik');
ok(read('routes/customerAPI.js').includes('buildMikhmonVoucherComment'),
  'API batch menulis comment fisik seller');

console.log(`\n${n} pemeriksaan voucher seller + isolir/broadcast + backup lulus`);
