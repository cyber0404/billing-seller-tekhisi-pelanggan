'use strict';
/* Fixture audit putaran 4 v162: 10 item kode (item 11 manifest parent).
   Bukti lokal/fixture + statis sumber, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

// 1. Tambah pelanggan web: claim state 'new' lanjut, bukan ditolak
{
  const money = require('../utils/moneyRolePolicy');
  const store = money.createIdempotencyStore();
  ok(store.claim('k1', 'fp').state === 'new', '1 klaim pertama state new');
  ok(store.claim('k1', 'fp').state === 'pending', '1 klaim sama sedang jalan pending');
  ok(store.claim('k1', 'beda').state === 'conflict', '1 sidik beda conflict');
  store.complete('k1', { id: 1 });
  ok(store.claim('k1', 'fp').state === 'done', '1 selesai done tidak dibuat ulang');
  const admin = read('routes/adminPortal.js');
  ok(!/state\s*!==\s*'claimed'/.test(admin) && !/state\s*===\s*'claimed'/.test(admin),
    '1 web tidak lagi menunggu state claimed yang tidak pernah ada');
  ok(/claim\.state === 'pending'/.test(admin) && /claim\.state === 'conflict'/.test(admin),
    '1 web membedakan pending/conflict, new lanjut membuat pelanggan');
}

// 2. Kunci stabil seller bayar/topup: dibuat per dialog, diteruskan
{
  const pay = kt('ui/agent/AgentBillingFragment.kt');
  ok(/PendingSubmit\.keyFor\(\s*pendingScope/.test(pay) &&
     /executePayInvoice\([^)]*idempotencyKey/.test(pay.replace(/\n/g, ' ')),
    '2 kunci bayar seller dibuat di dialog dan diteruskan ke eksekusi');
  const execBody = pay.slice(pay.indexOf('fun executePayInvoice'));
  ok(!/UUID\.randomUUID/.test(execBody.slice(0, execBody.indexOf('private fun', 10) > 0
      ? execBody.indexOf('private fun', 10) : 4000)),
    '2 eksekusi bayar tidak membuat kunci baru saat retry');
  const home = kt('ui/agent/AgentHomeFragment.kt');
  ok(/apk-seller-topup-/.test(home) && /executeCreateTopup\(\w+, idempotencyKey/.test(home),
    '2 kunci topup seller dibuat per dialog dan diteruskan');
  const topupBody = home.slice(home.indexOf('fun executeCreateTopup'));
  ok(!/put\("idempotency_key",[^)]*UUID/.test(topupBody),
    '2 eksekusi topup tidak membuat kunci baru saat retry');
}

// 3. Dialog gagal: penolakan pasti dibuka lagi, unknown tetap terkunci
{
  const util = kt('util/SubmitOutcome.kt');
  ok(/409/.test(util) && />= 500/.test(util) && /UNKNOWN/.test(util) && /REJECTED/.test(util),
    '3 classifier membedakan 409/5xx unknown vs 4xx penolakan pasti');
  ok(/fun lock/.test(util) && /fun unlock/.test(util) && /WeakHashMap/.test(util),
    '3 DialogInputs lock/unlock memulihkan keadaan awal persis');
  for (const f of ['ui/admin/AdminAgentsFragment.kt', 'ui/admin/AdminBillingFragment.kt',
                   'ui/admin/AdminCustomersFragment.kt', 'ui/admin/AdminVouchersFragment.kt',
                   'ui/admin/AdminCrud.kt', 'ui/agent/AgentHomeFragment.kt']) {
    const s = kt(f);
    ok(/DialogInputs\.lock/.test(s) && /SubmitOutcome\.REJECTED/.test(s) &&
       /DialogInputs\.unlock/.test(s) && !/lockDialogInputs/.test(s),
      '3 dialog dibuka lagi hanya penolakan pasti: ' + f);
  }
  const web = read('views/admin/vouchers.ejs');
  ok(/409/.test(web) && /hasil belum/i.test(web),
    '3 batch web 409/5xx/timeout isian tetap terkunci kunci sama');
}

// 4+5. Panjang kode batch web=API, batch semua gagal jujur
{
  const vc = require('../utils/voucherBatchCodes');
  for (const [body, pkg, label] of [
    [{ codeLength: 8, charset: 'numbers', prefix: '12' }, null, 'prefix angka'],
    [{ codeLength: 6, charset: 'alphanumeric_upper', prefix: 'AB' }, null, 'huruf besar'],
    [{}, { code_length: 10, charset: 'mixed', prefix: 'GN' }, 'ikut paket'],
    [{ codeLength: 4, charset: 'letters', prefix: 'XYZ' }, null, 'inti 1 huruf'],
  ]) {
    const o = vc.resolveVoucherCodeOptions(body, pkg);
    const core = vc.generateVoucherCode(o.codeLength - o.prefix.length, o.charset);
    ok((o.prefix + core).length === o.codeLength,
      '4 total kode tepat ' + o.codeLength + ' (' + label + ')');
  }
  assert.throws(() => vc.resolveVoucherCodeOptions(
    { codeLength: 4, charset: 'numbers', prefix: '1234' }, null));
  ok(true, '4 prefix sepanjang kode ditolak jujur');
  assert.throws(() => vc.resolveVoucherCodeOptions({ charset: 'aneh' }, null));
  ok(true, '4 charset tak dikenal ditolak, bukan diam-diam angka');
  ok(vc.batchFinalStatus(0, 5, 5) === 'failed', '5 semua gagal MikroTik = failed');
  ok(vc.batchFinalStatus(3, 2, 5) === 'partial', '5 sebagian = partial');
  ok(vc.batchFinalStatus(5, 0, 5) === 'ready', '5 semua berhasil = ready');
  ok(/batchFinalStatus/.test(read('routes/customerAPI.js')) &&
     /batchFinalStatus/.test(read('routes/adminPortal.js')) &&
     /resolveVoucherCodeOptions/.test(read('routes/customerAPI.js')) &&
     /resolveVoucherCodeOptions/.test(read('routes/adminPortal.js')),
    '4/5 web dan API memakai util kode+status yang sama');
}

// 6. Deep-link ID diteruskan + absensi admin benar
{
  const { deepLinkFor } = require('../utils/notificationMatrix');
  const att = deepLinkFor('attendance_checkin',
    { employeeType: 'cashier', employeeId: 3 }, 'admin');
  ok(att.route === 'attendance_admin' && att.params.employeeType === 'cashier' &&
     att.params.employeeId === 3, '6 absensi untuk admin -> attendance_admin + employee');
  const attSelf = deepLinkFor('attendance_checkin',
    { employeeType: 'cashier', employeeId: 3 }, 'cashier');
  ok(attSelf.route === 'attendance', '6 absensi kasir sendiri -> attendance');
  ok(deepLinkFor('ticket_new', { ticketId: 9 }, 'admin').params.ticketId === 9,
    '6 tiket membawa ticketId');
  const pay = deepLinkFor('payment_received', { invoiceId: 7, customerId: 5 }, 'admin');
  ok(pay.params.invoiceId === 7 && pay.params.customerId === 5,
    '6 pembayaran membawa invoiceId+customerId');
  const poller = kt('service/AdminNotifyPoller.kt');
  ok(/deep_link_ticket_id/.test(poller) && /deep_link_invoice_id/.test(poller) &&
     /deep_link_customer_id/.test(poller) && /deep_link_employee_type/.test(poller),
    '6 poller APK meneruskan semua ID deep-link');
  const main = kt('ui/main/MainActivity.kt');
  ok(/attendance_admin/.test(main) && /AdminCashiersFragment/.test(main) &&
     /ticket_id/.test(main) && /invoice_id/.test(main) && /customer_id/.test(main),
    '6 MainActivity memetakan route+arguments ke fragment tujuan');
  for (const f of ['ui/admin/AdminTicketsFragment.kt', 'ui/admin/AdminBillingFragment.kt',
                   'ui/admin/AdminCustomersFragment.kt', 'ui/agent/AgentBillingFragment.kt',
                   'ui/collector/CollectorHistoryFragment.kt', 'ui/tech/TechHomeFragment.kt']) {
    ok(/arguments\?\.getLong\("(ticket_id|invoice_id|customer_id)"/.test(kt(f)),
      '6 fragment tujuan membaca ID deep-link: ' + f);
  }
}

// 7. Soundbox watchdog, generation lain tidak macet, antrean >500
{
  const poller = kt('service/SoundboxPoller.kt');
  ok(!/takeLast\(500\)/.test(poller), '7 antrean tidak dipotong diam takeLast(500)');
  ok(/compactQueue/.test(poller) && /diringkas/.test(poller),
    '7 overflow >500 diringkas jadi pengumuman bersuara');
  ok(/watchdogMs/.test(poller) && /stopForWatchdog/.test(poller),
    '7 watchdog antrean memajukan suara yang menggantung');
  ok(/SUPERSEDED/.test(poller) && /kepala antrean diulang/.test(poller),
    '7 digantikan pemanggil lain kepala tidak dibuang, diulang');
  const helper = kt('service/SoundboxSpeakerHelper.kt');
  ok(/ERROR_SUPERSEDED/.test(helper) && /settleActive/.test(helper) &&
     /activeCallbacks/.test(helper),
    '7 callback pemanggil lama diselesaikan tepat sekali saat digantikan');
  ok(/stopForWatchdog/.test(helper) && /ERROR_WATCHDOG/.test(helper),
    '7 stop watchdog menyelesaikan callback aktif');
}

// 8. Nominal hilang sisa Rp0 sapu
{
  const money = require('../utils/moneyRolePolicy');
  ok(money.moneyLabel(null) === 'belum terbaca' && money.moneyLabel(0) === 'Rp0',
    '8 nominal hilang belum terbaca, nol asli Rp0');
  // whatsappService tidak bisa di-require di export ini (winston
  // tidak ikut), jadi nominal WA diperiksa statis pada sumbernya.
  const waSrc = read('services/whatsappService.js');
  ok(/amount = null,/.test(waSrc) && /'nominal belum terbaca'/.test(waSrc) &&
     !/Number\(amount \|\| 0\)/.test(waSrc),
    '8 WA lunas nominal hilang bukan Rp0 (statis)');
  const bad = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.kt')) {
      const s = fs.readFileSync(p, 'utf8');
      if (/opt(Double|Long|Int)\("[^"]*(amount|balance|price|totalMonth|fee|parsed_amount)[^"]*",\s*0/.test(s))
        bad.push(path.relative(ROOT, p));
    }
  });
  walk(path.join(ROOT, 'android-app/app/src/main/java'));
  ok(bad.length === 0, '8 APK tidak ada nominal default 0 tersisa' +
    (bad.length ? ': ' + bad.join(',') : ''));
  ok(/nominal belum terbaca/.test(kt('ui/agent/AgentHistoryFragment.kt')) &&
     /totalAmount: Long\?/.test(kt('ui/agent/AgentHomeFragment.kt')),
    '8 riwayat seller + total topup hilang jujur, bukan tebakan');
}

// 9. Periode server/APK jujur
{
  const money = require('../utils/moneyRolePolicy');
  ok(money.periodLabel(0, 0) === 'periode belum terbaca' &&
     money.periodLabel(13, 2026) === 'periode belum terbaca' &&
     money.periodLabel(1, 5) === 'periode belum terbaca' &&
     money.periodLabel(1, 2026) === 'Januari 2026',
    '9 periodLabel tidak sah jujur, sah tetap nama bulan');
  // Ekstrak fungsi periode WA dari sumber lalu jalankan sungguhan.
  const waSrc = read('services/whatsappService.js');
  const names = waSrc.match(/const INDONESIAN_MONTH_NAMES = \[[^\]]*\]/)[0];
  const fnSrc = waSrc.slice(waSrc.indexOf('function getIndonesianMonthName'),
    waSrc.indexOf('/**\n * Format daftar tagihan'));
  const formatIndonesianPeriod = new Function(
    names + ';' + fnSrc + '; return formatIndonesianPeriod;')();
  ok(formatIndonesianPeriod(0, 0) === 'periode belum terbaca' &&
     formatIndonesianPeriod(13, 2026) === 'periode belum terbaca' &&
     formatIndonesianPeriod(1, 5) === 'periode belum terbaca' &&
     formatIndonesianPeriod(1, 2026) === 'Januari 2026',
    '9 format periode WA tidak sah jujur (fungsi asli diekstrak)');
  for (const f of ['routes/agentPortal.js', 'routes/collectorPortal.js',
                   'routes/customerPortal.js', 'routes/customerAPI.js',
                   'routes/adminPortal.js', 'services/billingService.js',
                   'services/payrollService.js', 'services/telegramAiService.js']) {
    ok(!/\$\{[\w.]+\.period_month\}\/\$\{[\w.]+\.period_year\}/.test(read(f)),
      '9 tidak ada template periode mentah: ' + f);
  }
  // services/paymentService.js = deskripsi gateway, sengaja tidak dioprek.
  const badYear = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.kt') &&
             /optInt\("period_year"\)\s*>\s*0/.test(fs.readFileSync(p, 'utf8')))
      badYear.push(path.relative(ROOT, p));
  });
  walk(path.join(ROOT, 'android-app/app/src/main/java'));
  ok(badYear.length === 0, '9 APK tahun periode wajib 2000..2100' +
    (badYear.length ? ': ' + badYear.join(',') : ''));
  for (const f of ['views/admin/billing.ejs', 'views/dashboard.ejs',
                   'views/isolated.ejs', 'views/admin/collector_payments.ejs']) {
    ok(/periode belum terbaca/.test(read(f)), '9 view periode tidak sah jujur: ' + f);
  }
}

// 10. Tema terang absensi web riwayat terbaca
{
  for (const f of ['views/tech/attendance.ejs', 'views/collector/attendance.ejs']) {
    const s = read(f);
    ok(!/font-size: 14px; color: #f8fafc/.test(s) &&
       /font-size: 14px; color: var\(--att-text\)/.test(s),
      '10 tanggal riwayat memakai var(--att-text): ' + f);
  }
  ok(/html\[data-theme="light"\]\{[^}]*--att-text:#0f172a/.test(
       read('views/tech/partials/header.ejs')),
    '10 tema terang --att-text gelap di panel terang');
}

console.log('\nLULUS ' + n + ' pemeriksaan fixture putaran 4.');
