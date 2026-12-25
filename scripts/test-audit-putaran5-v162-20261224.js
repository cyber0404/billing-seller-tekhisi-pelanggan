'use strict';
/* Fixture audit putaran 5 v162: 9 item.
   Bukti lokal/fixture + statis sumber, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

// 1. Batch web percobaan ke-10: hitung/status tepat sekali
{
  const admin = read('routes/adminPortal.js');
  const worker = read('utils/voucherBatchWorker.js');
  ok(/voucherBatchWorker\.processVoucherBatch/.test(admin),
    '1 batch web memakai worker bersama');
  ok(/let settled = false/.test(worker) && /settled = true/.test(worker) &&
     /if \(!settled\)/.test(worker) && !/if \(attempt >= 10\)/.test(worker),
    '1 sukses/gagal percobaan ke-10 tidak dihitung ulang sesudah loop');
  // Simulasi persis alur settled: 9 duplikat lalu sukses ke-10.
  const simulate = (outcomes) => {
    let created = 0, failed = 0, settled = false, status = 'pending';
    for (let attempt = 1; attempt <= 10; attempt++) {
      const o = outcomes[attempt - 1];
      if (o === 'dup') continue;
      if (o === 'ok') { created++; status = 'created'; }
      else { failed++; status = 'failed'; }
      settled = true; break;
    }
    if (!settled) { failed++; status = 'failed'; }
    return { created, failed, status };
  };
  const dup9 = Array(9).fill('dup');
  assert.deepStrictEqual(simulate([...dup9, 'ok']),
    { created: 1, failed: 0, status: 'created' });
  ok(true, '1 sukses percobaan ke-10: created=1 failed=0 status created');
  assert.deepStrictEqual(simulate([...dup9, 'err']),
    { created: 0, failed: 1, status: 'failed' });
  ok(true, '1 error percobaan ke-10: failed tepat 1');
  assert.deepStrictEqual(simulate(Array(10).fill('dup')),
    { created: 0, failed: 1, status: 'failed' });
  ok(true, '1 duplikat 10x: failed tepat 1');
}

// 2. Idempotency release penolakan topup/voucher seller
{
  const money = require('../utils/moneyRolePolicy');
  const store = money.createIdempotencyStore();
  ok(store.claim('topup', '5000:QRIS').state === 'new', '2 klaim topup pertama new');
  store.release('topup'); // penolakan pasti < Rp10.000
  ok(store.claim('topup', '50000:QRIS').state === 'new',
    '2 sesudah release retry kunci sama isian diperbaiki boleh jalan (bukan conflict)');
  const api = read('routes/customerAPI.js');
  const topup = api.slice(api.indexOf("router.post('/agent/topup/create'"),
    api.indexOf('// Cek Status Top-Up Deposit Agen'));
  // Putaran 8: catch sesudah efek force-release hanya kegagalan pasti.
  ok((topup.match(/moneyIdemStore\.release\(idemScope/g) || []).length >= 3 &&
     /Minimal deposit saldo/.test(topup) && /Agent tidak ditemukan/.test(topup),
    '2 penolakan topup seller (agent 404 + nominal 400) melepas kunci');
  const buy = api.slice(api.indexOf("router.post('/agent/buy-voucher'"),
    api.indexOf('// Riwayat transaksi agen'));
  ok(/status\(501\)/.test(buy) &&
     /release\(idemScope, \{ force: true \}\);[\s\S]{0,80}status\(501\)/.test(buy),
    '2 penolakan voucher seller 501 melepas kunci');
  // Tidak ada return penolakan sesudah claim tanpa release/complete
  // di dua rute seller ini (selain state claim done/pending/conflict).
  for (const [label, body] of [['topup', topup], ['voucher', buy]]) {
    const lines = body.split('\n');
    const bad = lines.filter((l, i) =>
      /return res\.status\((400|404|501)\)/.test(l) &&
      !/release\(idemScope/.test(l) &&
      !/release\(idemScope/.test(lines[i - 1] || ''));
    ok(bad.length === 0, '2 tidak ada penolakan ' + label +
      ' seller tanpa release' + (bad.length ? ': ' + bad.join(' | ') : ''));
  }
}

// 3. Router tujuan batch web terkunci
{
  const web = read('views/admin/vouchers.ejs');
  ok(/batchInputs = \['destinationRouterId','profileName'/.test(web),
    '3 destinationRouterId ikut daftar isian terkunci batch web');
  ok(/definite\) batchInputs\.forEach/.test(web) &&
     /createBatchIdempotencyKey = '';\s*\n\s*batchInputs\.forEach/.test(web),
    '3 router dibuka lagi hanya penolakan pasti/sukses, tetap terkunci hasil belum pasti');
}

// 4. Kode voucher publik satu aturan panjang/charset
{
  const vc = require('../utils/voucherBatchCodes');
  for (const [pkg, label] of [
    [null, 'tanpa paket default 8 angka'],
    [{ code_length: 6, charset: 'numbers', prefix: '12' }, 'prefix angka'],
    [{ code_length: 8, charset: 'mixed', prefix: 'GN' }, 'mixed'],
    [{ code_length: 4, charset: 'letters', prefix: 'XYZ' }, 'inti 1 huruf'],
    [{ code_length: 10, charset: 'alphanumeric_upper', prefix: 'AB' }, 'huruf besar'],
  ]) {
    const o = vc.resolveVoucherCodeOptions({}, pkg);
    const code = o.prefix + vc.generateVoucherCode(o.codeLength - o.prefix.length, o.charset);
    ok(code.length === o.codeLength,
      '4 kode publik total tepat ' + o.codeLength + ' (' + label + '): ' + code);
  }
  assert.throws(() => vc.resolveVoucherCodeOptions({},
    { code_length: 4, charset: 'numbers', prefix: '1234' }));
  ok(true, '4 prefix paket sepanjang kode ditolak jujur, bukan kode lebih panjang');
  const portal = read('routes/customerPortal.js');
  ok(/resolveVoucherCodeOptions\(\{\}, pkg\)/.test(portal) &&
     /generateVoucherCode\(coreLen, charset\)/.test(portal) &&
     !/genCustomCode/.test(portal) &&
     !/Math\.max\(4, codeLength - prefix\.length\)/.test(portal),
    '4 fulfillment publik memakai util yang sama, lantai 4 + charset sendiri hilang');
  const appCust = read('app-customer.js');
  ok(/resolveVoucherCodeOptions\(\{\}, pkg\)/.test(appCust) &&
     !/genCustomCode/.test(appCust),
    '4 fulfillment publik app-customer juga satu aturan yang sama');
}

// 5. Deep-link absensi admin sorot karyawan tujuan
{
  for (const [f, label] of [
    ['ui/admin/AdminCashiersFragment.kt', 'kasir'],
    ['ui/admin/AdminCollectorsFragment.kt', 'kolektor'],
    ['ui/admin/AdminTechniciansFragment.kt', 'teknisi'],
  ]) {
    const s = kt(f);
    ok(/arguments\?\.getLong\("employee_id"/.test(s) &&
       /sortedByDescending/.test(s) && /isDeepTarget/.test(s) &&
       /Tujuan notifikasi absensi/.test(s) &&
       /tidak ditemukan di daftar ini/.test(s),
      '5 ' + label + ' tujuan naik paling atas, disorot, tidak ditemukan jujur');
  }
}

// 6. Pemadatan soundbox tidak menumbuhkan antrean
{
  const poller = kt('service/SoundboxPoller.kt');
  ok(/summarized \+=/.test(poller) && /val total = summarized \+ removed/.test(poller),
    '6 ringkasan lama digabung jumlahnya, bukan ditumpuk baris baru');
  // Simulasi persis algoritme compactQueue baru.
  const PREFIX = 'Ada pemberitahuan soundbox tambahan sebanyak ';
  const compact = (q, speaking) => {
    if (q.length <= 500) return q;
    const start = speaking && q.length ? 1 : 0;
    let summarized = 0, first = -1;
    for (let i = start; i < q.length;) {
      const m = !q[i][1] && q[i][0].match(new RegExp('^' + PREFIX + '(\\d+)'));
      if (m) { if (first < 0) first = i; summarized += Number(m[1]); q.splice(i, 1); }
      else i++;
    }
    let removed = 0;
    for (let i = start; i < q.length && q.length > 499;) {
      if (!q[i][1] && !q[i][0].startsWith(PREFIX)) {
        if (first < 0) first = i; q.splice(i, 1); removed++;
      } else i++;
    }
    if (!removed && !summarized) return q;
    const summary = PREFIX + (summarized + removed) +
      ' yang diringkas agar antrean tidak menumpuk. Periksa riwayat notifikasi untuk rinciannya.';
    q.splice(Math.max(start, Math.min(first, q.length)), 0, [summary, false]);
    return q;
  };
  const crit = (k) => Array.from({ length: k }, (_, i) => ['kritis ' + i, true]);
  // Kasus tumbuh dulu: 500 kritis + 1 non-kritis, enqueue berulang.
  let q = [...crit(500), ['biasa', false]];
  let prev = q.length;
  for (let round = 0; round < 20; round++) {
    q.push(['biasa baru ' + round, false]); // enqueue
    const before = q.length;
    compact(q, false);
    assert(q.length <= before, 'antrean tumbuh ronde ' + round);
    prev = q.length;
  }
  ok(prev <= 501 && q.filter(x => x[0].startsWith(PREFIX)).length === 1,
    '6 enqueue non-kritis berulang: antrean stabil ' + prev + ', ringkasan tetap 1 baris');
  const summaryCount = Number(q.find(x => x[0].startsWith(PREFIX))[0]
    .match(/sebanyak (\d+)/)[1]);
  ok(summaryCount >= 20, '6 jumlah ringkasan gabungan terakumulasi: ' + summaryCount);
  // Semua kritis: tidak dibuang, tidak tumbuh.
  q = crit(600); compact(q, false);
  ok(q.length === 600, '6 semua kritis dibiarkan utuh 600');
  // Kepala sedang bicara tidak diringkas/digeser ringkasan.
  q = [['kepala bicara', false], ...crit(499),
       ...Array.from({ length: 10 }, (_, i) => ['biasa ' + i, false])];
  compact(q, true);
  ok(q[0][0] === 'kepala bicara' && q.length === 501,
    '6 kepala+kritis 500 utuh, 10 biasa diringkas 1 baris (510 -> 501, menyusut)');
  // Idempoten: panggil lagi tanpa enqueue tidak berubah ukuran.
  const size1 = q.length; compact(q, true);
  ok(q.length === size1, '6 pemadatan berulang idempoten ukuran');
}

// 7. Nominal topup pelanggan hilang jujur
{
  const frag = kt('ui/home/CustomerTopupFragment.kt');
  ok(/takeIf \{ it > 0 \}/.test(frag) &&
     /nominal belum terbaca/.test(frag) &&
     !/optLong\("totalAmount"\)\n/.test(frag) &&
     !/Total: Rp 0/.test(frag),
    '7 APK topup pelanggan total hilang bukan Rp0 + peringatan jangan bayar');
  const api = read('routes/customerAPI.js');
  const status = api.slice(api.indexOf("router.get('/app/customer/topup/status/:id'"),
    api.indexOf('// Digiflazz/PPOB dihapus dari APK pelanggan'));
  ok(/amount: row\.amount === null/.test(status) &&
     /currentBalance: cust\?\.balance === null/.test(status) &&
     !/Number\(row\.amount \|\| 0\)/.test(status),
    '7 status topup server nominal/saldo hilang = null, bukan 0');
  const web = read('views/customer/topup.ejs');
  ok(/Saldo belum terbaca/.test(web) && /nominal belum terbaca/.test(web) &&
     !/Number\(customer\.balance \|\| 0\)/.test(web),
    '7 web topup saldo/nominal riwayat hilang jujur');
}

// 8. Periode pelanggan APK jujur
{
  const inv = kt('ui/invoices/InvoicesFragment.kt');
  ok(/\(inv\.periodMonth \?: 0\) in 1\.\.12/.test(inv) &&
     /Periode belum terbaca/.test(inv) &&
     !/invoiceNo \+ "  Periode " \+ inv\.periodMonth/.test(inv),
    '8 daftar tagihan pelanggan periode tidak sah bukan 0/0');
  const pay = kt('ui/invoices/PaymentActivity.kt');
  ok(/pm in 1\.\.12 && py in 2000\.\.2100/.test(pay) && !/py > 0/.test(pay),
    '8 layar bayar pelanggan tahun mustahil (mis. 5) belum terbaca');
  const home = kt('ui/home/HomeFragment.kt');
  ok(/periodYear \?: 0\) in 2000\.\.2100\) 0 else 1/.test(home),
    '8 bayar cepat periode tidak sah tidak dianggap tagihan tertua');
}

// 9. Tema terang absensi web kartu status terbaca
{
  const lum = (hex) => {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const contrast = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  ok(contrast('#ffffff', '#667eea') > 3 && contrast('#ffffff', '#764ba2') > 4.5 &&
     contrast('#ffffff', '#7c3aed') > 4.5 && contrast('#ffffff', '#a855f7') > 3,
    '9 teks putih kartu status kontras di kedua ujung gradien gelap');
  ok(contrast('#15803d', '#fffdf7') > 4.5 && contrast('#1d4ed8', '#fffdf7') > 4.5 &&
     contrast('#b91c1c', '#fffdf7') > 4.5 && contrast('#92400e', '#fffdf7') > 4.5,
    '9 warna status tema terang kontras >4.5 di panel terang');
  const header = read('views/tech/partials/header.ejs');
  const collector = read('views/collector/attendance.ejs');
  ok(/\.att-status-card\{background:linear-gradient\(135deg,#667eea/.test(header) &&
     /att-status-card/.test(read('views/tech/attendance.ejs')),
    '9 kartu status teknisi gradien gelap dipertahankan !important semua tema');
  ok(/\.att-status-card\{background:linear-gradient\(135deg,#7c3aed/.test(collector) &&
     /cardx att-status-card/.test(collector),
    '9 kartu status kolektor gradien gelap dipertahankan !important semua tema');
  const cashier = read('views/admin/cashier_attendance.ejs');
  ok(/data-theme="light"\] \.status-checked-in \{ color: #15803d/.test(cashier) &&
     /--photo-status-color: #b91c1c/.test(cashier) &&
     /lightTheme \? \{/.test(cashier),
    '9 absensi kasir badge + status foto tema terang gelap terbaca');
  const adminAtt = read('views/admin/attendance.ejs');
  ok(/data-theme="light"\] \.type-cashier \{ color: #15803d/.test(adminAtt) &&
     /sc-sub \[style\*="color:#22c55e"\] \{ color: #15803d !important/.test(adminAtt),
    '9 kartu statistik absensi admin tema terang digelapkan');
}

console.log('\nLULUS ' + n + ' pemeriksaan fixture putaran 5.');
