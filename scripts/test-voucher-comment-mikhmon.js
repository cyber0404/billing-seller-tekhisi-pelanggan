'use strict';
/* Regresi screenshot Imam 22 Des 2026: batch #9 seller ADHAR
   terbaca di Mikhmon "vc-Cyber 7h", bukan seller. Akar: worker
   async tidak mengambil kolom comment tersimpan sehingga jatuh
   ke nama admin. Comment wajib pola Mikhmon existing:
   vc-<batch>-MM.DD.YY-<Seller> <durasi>. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => {
  assert.strictEqual(a, b, `${name}: ${a} !== ${b}`);
  n++; console.log('ok -', name);
};

const vs = require('../utils/voucherSourceSummary');

// Persis kasus Imam: batch 9, 22 Des 2026, ADHAR, 7-Jam, 5 voucher.
eq(vs.buildMikhmonVoucherComment({
  batchId: 330, date: new Date('2026-11-29T10:00:00+07:00'),
  owner: 'ADHAR', validity: '7h'
}), 'vc-330-11.29.26-Adhar 7h', 'comment persis contoh Imam batch 330');
eq(vs.buildMikhmonVoucherComment({
  batchId: 9, date: new Date('2026-12-22T07:41:00+07:00'),
  owner: 'ADHAR', validity: '7h'
}), 'vc-9-12.22.26-Adhar 7h', 'comment batch 9 ADHAR format Mikhmon');

// Pola existing Mikhmon Imam terbaca seller + profil + jumlah.
let parsed = vs.parseVoucherCommentSource('vc-330-11.29.26-Adhar 7h');
eq(parsed.name, 'Adhar', 'comment user Mikhmon seller Adhar');
eq(parsed.validity, '7h', 'comment user durasi terbaca');
eq(parsed.fisik, true, 'comment user fisik seller');
parsed = vs.parseVoucherCommentSource('vc-330-11.29.26-Adhar 7-Jam [233]');
eq(parsed.name, 'Adhar', 'label filter Mikhmon seller Adhar');
eq(parsed.validity, '7-Jam', 'label filter durasi terbaca');
eq(parsed.qty, 233, 'label filter jumlah terbaca');
parsed = vs.parseVoucherCommentSource('vc-330-11.29.26-Adhar Paket Hemat [10]');
eq(parsed.profile, 'Paket Hemat', 'label filter profil non-durasi terbaca');
eq(parsed.qty, 10, 'label filter profil jumlah terbaca');
parsed = vs.parseVoucherCommentSource('vc-9-12.22.26-Adhar 7h');
eq(parsed.name, 'Adhar', 'comment baru seller Adhar, bukan Cyber');
eq(parsed.batchId, 9, 'comment baru nomor batch terbaca');
// Format lama tetap terbaca (batch tersimpan sebelum perbaikan).
eq(vs.parseVoucherCommentSource('vc-batch-22.12.26-ADHAR').name, 'ADHAR',
  'comment lama vc-batch tetap terbaca seller');
eq(vs.parseVoucherCommentSource('vc-Cyber 7h').name, 'Cyber',
  'comment salah vc-Cyber terbaca nama, classify tidak mengklaim seller');

// Omzet aktivasi comment Mikhmon teratribusi ke ADHAR fisik.
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
const row = (u, c) => ({ comment: 'mikhmon', owner: 'x',
  name: [today.split('-').reverse().join('/'), '10:00:00', u, '2500',
    '1.1.1.1', 'AA', '7h', '7-Jam', c].join('-|-') });
const db = { prepare(sql) { return {
  all() {
    if (sql.includes('FROM agents')) return [{ id: 1, username: 'adhar', name: 'ADHAR' }];
    return [];
  },
  get() { return { today_amount: 0, today_count: 0, yesterday_amount: 0,
    yesterday_count: 0, month_amount: 0, month_count: 0 }; }
}; } };
const om = vs.mergeVoucherOmzet(db, [{ routerId: 2, ok: true, rows: [
  row('7hrbu8', 'vc-9-12.22.26-Adhar 7h')
] }], { routerId: 2 });
eq(om.bySeller.month.find((x) => x.name === 'ADHAR')?.fisikCount, 1,
  'omzet aktivasi comment Mikhmon masuk seller ADHAR');

// Akar bug tidak terulang: worker async mengambil comment tersimpan.
const admin = read('routes/adminPortal.js');
const worker = read('utils/voucherBatchWorker.js');
ok('worker batch mengambil password + comment tersimpan',
  worker.includes('SELECT id, code, password, profile_name, comment, status'));
ok('worker tidak jatuh ke vc-<admin> polos',
  !admin.includes('`vc-${batch.created_by') && worker.includes('String(current.comment'));
ok('web batch comment format Mikhmon dari seller terpilih',
  admin.includes('owner: commentOwner, validity: meta.validity')
  && admin.includes('commentOwner = String(seller.name'));
ok('sinkron batch memperbaiki comment lama salah di MikroTik',
  admin.includes('commentRepaired') && admin.includes('updateHotspotUser(userId, { comment: desired }'));
const api = read('routes/customerAPI.js');
ok('API batch + single comment format Mikhmon',
  (api.match(/buildMikhmonVoucherComment\(/g) || []).length === 2
  && !api.includes('vc-batch-${dd}'));
ok('UI menjelaskan contoh comment Mikhmon seller',
  read('views/admin/vouchers.ejs').includes('vc-9-12.22.26-Seller 7h'));

console.log(`\n${n} pemeriksaan comment voucher Mikhmon lulus.`);
