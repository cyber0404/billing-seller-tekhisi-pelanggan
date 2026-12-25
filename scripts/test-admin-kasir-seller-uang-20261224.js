'use strict';
/* Fixture murni ADMIN/KASIR/SELLER UANG 2026-12-24.
   Tidak menyentuh DB live, MikroTik, WA, printer, atau gateway. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const policy = require(path.join(root, 'utils/moneyRolePolicy'));

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}
function throwsMsg(fn, re) {
  assert.throws(fn, re);
}

// Paket / tanggal isolir / kecepatan
ok('kecepatan 10250 kbps tepat 10,25 dan parse balik 10250', () => {
  assert.strictEqual(policy.formatMbps(10250), '10.25');
  assert.strictEqual(policy.parseMbpsToKbps('10,25'), 10250);
  assert.strictEqual(policy.parseMbpsToKbps('10.25'), 10250);
  assert.strictEqual(policy.parseMbpsToKbps('-1'), null);
  assert.strictEqual(policy.parseMbpsToKbps('abc'), null);
});
ok('edit pelanggan/paket mempertahankan field hilang (statis service)', () => {
  const s = read('services/customerService.js');
  assert.match(s, /package_id.*undefined|undefined.*package_id|old\.package_id/);
  assert.match(s, /isolate_day/);
  assert.match(s, /parseMbpsToKbps/);
  const web = read('views/admin/customers.ejs');
  assert.doesNotMatch(web, /e_isolate_day'\)\.value=\(c\.isolate_day \|\| 2\)/);
  assert.match(web, /paket saat ini/);
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt');
  assert.match(apk, /paket saat ini/);
  assert.doesNotMatch(apk, /else "2"/);
  const pkgApk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminPackagesFragment.kt');
  assert.match(pkgApk, /%\.3f/);
  assert.doesNotMatch(pkgApk, /"%\.(1)f"/);
});

// Kasir voucher / saldo / WA
ok('kasir voucher: seller/harga/custom/qty>1 ditolak', () => {
  assert.strictEqual(policy.validateCashierVoucherRequest({ sellerId: 1 }).ok, false);
  assert.strictEqual(policy.validateCashierVoucherRequest({ price: 0 }).ok, false);
  assert.strictEqual(policy.validateCashierVoucherRequest({ qty: 2000 }).ok, false);
  assert.strictEqual(policy.validateCashierVoucherRequest({ username: 'x' }).ok, false);
  assert.strictEqual(policy.validateCashierVoucherRequest({ profile: '7-Jam' }).ok, true);
});
ok('kasir saldo pelanggan hanya tambah maks Rp500.000', () => {
  assert.strictEqual(policy.CASHIER_CUSTOMER_BALANCE_MAX, 500000);
  assert.strictEqual(policy.validateCustomerBalanceAction(
    { role: 'cashier', action: 'add', amount: 500000 }).ok, true);
  assert.strictEqual(policy.validateCustomerBalanceAction(
    { role: 'cashier', action: 'add', amount: 500001 }).ok, false);
  assert.strictEqual(policy.validateCustomerBalanceAction(
    { role: 'cashier', action: 'deduct', amount: 1000 }).ok, false);
  assert.strictEqual(policy.validateCustomerBalanceAction(
    { role: 'cashier', action: 'add', amount: -1000 }).ok, false);
  assert.strictEqual(policy.validateSellerTopup(
    { role: 'cashier', amount: 1000 }).ok, false);
});
ok('kasir WA nomor bebas ditolak server, menu kasir jujur', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /customerId|customer_id/);
  assert.match(api, /nomor.*pelanggan|pelanggan.*nomor/i);
  const menu = read('services/sidebarMenuService.js');
  assert.doesNotMatch(menu, /whatsapp[^\n]*cashier|cashier[^\n]*whatsapp/);
  const portal = read('routes/adminPortal.js');
  assert.match(portal, /CASHIER_ADMIN_ONLY/);
  assert.match(read('routes/financePortal.js'), /restrictToAdmin/);
});

// Idempotency
ok('idempotency klik dobel: pending/done/conflict/release', () => {
  const store = policy.createIdempotencyStore();
  assert.strictEqual(store.claim('seller:1:buy:key-12345678', 'fp1').state, 'new');
  assert.strictEqual(store.claim('seller:1:buy:key-12345678', 'fp1').state, 'pending');
  store.complete('seller:1:buy:key-12345678', { receipt: 1 });
  const c = store.claim('seller:1:buy:key-12345678', 'fp1');
  assert.strictEqual(c.state, 'done');
  assert.deepStrictEqual(c.result, { receipt: 1 });
  assert.strictEqual(store.claim('seller:1:buy:key-12345678', 'fp-lain').state, 'conflict');
  assert.strictEqual(store.claim('seller:1:buy:key-87654321', 'fp1').state, 'new');
  store.release('seller:1:buy:key-87654321');
  assert.strictEqual(store.claim('seller:1:buy:key-87654321', 'fp1').state, 'new');
});
ok('UI uang mengirim idempotency_key', () => {
  assert.match(read('views/admin/customers.ejs'), /topupIdempotencyKey/);
  assert.match(read('views/admin/agents.ejs'), /topupIdempotencyKey/);
  assert.match(read('views/admin/vouchers.ejs'), /createBatchIdempotencyKey/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'),
    /apk-seller-voucher-/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentBillingFragment.kt'),
    /apk-seller-pay-/);
});

// Bayar tertua dulu
ok('kasir tidak melompati tagihan tertua', () => {
  const unpaid = [
    { id: 1, period_month: 11, period_year: 2026 },
    { id: 2, period_month: 12, period_year: 2026 }
  ];
  assert.ok(policy.oldestFirstViolation(unpaid, [2]));
  assert.strictEqual(policy.oldestFirstViolation(unpaid, [1]), null);
  assert.strictEqual(policy.oldestFirstViolation(unpaid, [1, 2]), null);
});

// Angka hilang jujur
ok('angka/status hilang bukan 0/aktif/lunas', () => {
  assert.match(policy.moneyLabel(null), /belum terbaca/);
  assert.match(policy.txStatusLabel(''), /belum terbaca/);
  assert.match(policy.txStatusLabel('paid'), /[Ll]unas/);
  const dash = read('views/admin/dashboard.ejs');
  assert.match(dash, /_isCashierOnly/);
  assert.match(read('views/agent/dashboard.ejs'), /Saldo belum terbaca/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'),
    /Saldo belum terbaca/);
});

// Voucher admin
ok('cetak batch hanya kode valid, token URL ditolak', () => {
  const rows = [
    { code: 'A', password: 'a1', status: 'created', used_at: null },
    { code: 'B', status: 'used', used_at: '2026-12-24' },
    { code: 'C', password: 'c1', status: 'ready', used_at: null },
    { code: '', password: 'x1', status: 'created', used_at: null },
    { code: 'D', password: 'd1', status: 'missing', used_at: null },
    { code: 'E', status: 'ready', used_at: null }
  ];
  const filtered = policy.filterPrintableVouchers(rows);
  assert.deepStrictEqual(filtered.printable.map(r => r.code), ['A', 'C']);
  assert.strictEqual(filtered.skipped, 4);
  const api = read('routes/customerAPI.js');
  assert.match(api, /token.*URL|URL.*token/i);
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  assert.doesNotMatch(apk, /print\?token=/);
  assert.match(apk, /addHeader\("Authorization", "Bearer \$\{getToken\(\)\}"\)/);
  assert.match(apk, /loadDataWithBaseURL/);
});
ok('profile voucher mengikuti router, isi tidak hilang, timeout kunci sama', () => {
  const web = read('views/admin/vouchers.ejs');
  assert.match(web, /Profil gagal dimuat/);
  assert.match(web, /Isian lain tidak dihapus|isian tidak dihapus/i);
  assert.match(web, /AbortController/);
  const api = read('routes/customerAPI.js');
  assert.match(api, /assertVoucherProfileOnRouter/);
});

// Tiket / gudang / absensi / pencarian / omzet / kolektor
ok('tiket status kosong ditolak, screenshot tidak mengunci', () => {
  const s = read('services/ticketService.js');
  assert.match(s, /TICKET_STATUSES/);
  assert.doesNotMatch(s, /screenshot.*wajib|wajib.*screenshot/i);
  const web = read('views/admin/tickets.ejs');
  assert.match(web, /tidak dikenal/);
});
ok('gudang kategori/opname/keluar-kembali/serial divalidasi service', () => {
  const s = read('services/inventoryService.js');
  assert.match(s, /opname/i);
  assert.match(s, /serial/i);
  assert.match(s, /kategori/i);
});
ok('absensi kasir hanya kasir sendiri, admin ditolak', () => {
  assert.strictEqual(policy.attendanceActorAllowed(
    { role: 'admin', actorCashierId: 1, targetCashierId: 1 }).ok, false);
  assert.strictEqual(policy.attendanceActorAllowed(
    { role: 'cashier', actorCashierId: 1, targetCashierId: 1 }).ok, true);
  assert.strictEqual(policy.attendanceActorAllowed(
    { role: 'cashier', actorCashierId: 1, targetCashierId: 2 }).ok, false);
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/CashierAttendanceFragment.kt');
  assert.doesNotMatch(apk, /Kasir Utama/);
});
ok('pencarian global menuju ID terpilih, gagal muat jujur', () => {
  assert.strictEqual(policy.globalSearchHref(42), '/admin/customers?customer_id=42');
  const js = read('public/js/gobes-ui.js');
  assert.match(js, /c\.href/);
  assert.match(js, /gagal dimuat/);
  assert.doesNotMatch(js, /customers\?search='/);
});
ok('omzet voucher pilih bulan APK mengirim month/year', () => {
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVoucherOmzetFragment.kt');
  assert.match(apk, /selectedMonth/);
  assert.match(apk, /month=\$selectedMonth/);
  assert.match(apk, /year=\$selectedYear/);
});
ok('approval kolektor konfirmasi web+APK, anti-dobel server', () => {
  assert.match(policy.collectorConfirmText({
    collectorName: 'A', customerName: 'B',
    periodMonth: 12, periodYear: 2026, amount: 100000
  }), /A.*B.*Desember 2026.*100/);
  assert.match(read('views/admin/collector_payments.ejs'), /confirm\(/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCollectorPaymentsFragment.kt'),
    /AlertDialog\.Builder/);
  assert.match(read('routes/adminPortal.js'), /LOWER\(TRIM\(COALESCE\(status, ''\)\)\) = 'pending'/);
});
ok('klik dobel form + scroll restore', () => {
  const js = read('public/js/gobes-ui.js');
  assert.match(js, /gobesSubmitting/);
  assert.match(js, /gobes-scroll:/);
});

// Seller
ok('seller price_key, pencarian aman, QR jujur, riwayat delta/status', () => {
  const safe = policy.sellerSearchSafe({
    invoice_id: 9, customer_id: 3, customer_name: 'Budi', package_name: '10M',
    period_month: 12, period_year: 2026, amount: 100000, status: 'unpaid',
    customer_address: 'Jl X', static_ip: '1.2.3.4', mac_address: 'AA',
    customer_phone: '0812', genieacs_tag: 'TAG', router_name: 'R1'
  });
  assert.deepStrictEqual(Object.keys(safe).sort(), [
    'amount', 'customer_id', 'customer_name', 'invoice_id',
    'package_name', 'period_month', 'period_year', 'status'
  ]);
  assert.match(read('views/agent/dashboard.ejs'), /p\.price_key/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'),
    /price_key/);
  assert.match(policy.qrTopupLabel(
    { qrString: 'x', amountEmbedded: false, total: 50000 }).warning, /manual|nominal/i);
  assert.match(policy.qrTopupLabel(
    { paymentLink: 'https://x' }).label, /[Ll]ink/);
  assert.strictEqual(policy.sellerTxDelta(
    { balance_before: 100000, balance_after: 150000 }).delta, 50000);
  assert.strictEqual(policy.sellerTxDelta(
    { balance_before: 150000, balance_after: 100000 }).delta, -50000);
  assert.strictEqual(policy.sellerTxDelta({}).delta, null);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt'),
    /status_label/);
});
ok('printer callback tidak mengklaim sukses sebelum hasil', () => {
  const helper = read('android-app/app/src/main/java/net/gobes/billing/util/BluetoothPrinterHelper.kt');
  assert.match(helper, /onResult/);
  assert.match(helper, /Bluetooth mati/);
  for (const f of [
    'ui/agent/AgentBillingFragment.kt',
    'ui/agent/AgentHistoryFragment.kt',
    'ui/agent/AgentHomeFragment.kt'
  ]) {
    const s = read('android-app/app/src/main/java/net/gobes/billing/' + f);
    assert.match(s, /printRawLines\((requireContext\(\)|appCtx), mac, lines\) \{ ok, msg ->/);
  }
});
ok('dashboard/menu kasir tanpa omzet/gangguan (web+APK statis)', () => {
  const menus = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
  assert.match(menus, /cashierAllowed = true/);
  assert.doesNotMatch(menus, /Seller Voucher[^\n]*cashierAllowed = true/);
  const vouchers = read('views/admin/vouchers.ejs');
  assert.match(vouchers, /Kasir hanya melihat stok/);
});

console.log(`\n${passed} tes fixture lulus.`);
