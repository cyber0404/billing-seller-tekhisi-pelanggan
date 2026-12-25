'use strict';
/**
 * Audit putaran 14 — kelompok TAMPILAN (APK), statis tanpa build.
 * Poin 1 dialog styleDialog, 3 race seq/tvEmpty, 6 label pagination,
 * 8 optString tampil, 9 skipped persisten/activeFlag, 10 error
 * pengguna Indonesia, 12 progress/autosize/mic, 13 tombol ID mati.
 * Hanya berkas kepemilikan kelompok tampilan yang diperiksa.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);
const layout = f => read('android-app/app/src/main/res/layout/' + f);

const OWNED = [
  'ui/admin/AdminCustomersFragment.kt',
  'ui/agent/AgentHistoryFragment.kt',
  'ui/agent/AgentHomeFragment.kt',
  'ui/home/HomeFragment.kt',
  'ui/invoices/PaymentActivity.kt',
  'ui/login/LoginActivity.kt',
  'ui/tickets/TicketsFragment.kt',
  'ui/invoices/InvoicesFragment.kt',
  'ui/admin/AdminTechniciansFragment.kt',
  'ui/admin/AdminAreasFragment.kt',
  'ui/admin/AdminCashiersFragment.kt',
  'ui/admin/AdminCollectorsFragment.kt',
  'ui/admin/AdminBackupFragment.kt',
  'ui/admin/AdminHomeFragment.kt',
  'ui/admin/AdminMonitoringFragment.kt',
  'ui/admin/AdminVouchersFragment.kt',
  'ui/admin/AdminWebhookGatewayFragment.kt',
  'ui/home/CustomerTopupFragment.kt',
  'bridge/AndroidBluetoothBridge.kt',
  'util/BluetoothPrinterHelper.kt',
  'ui/collector/CollectorMapFragment.kt',
];
const src = Object.fromEntries(OWNED.map(f => [f, kt(f)]));
const count = (s, re) => (s.match(re) || []).length;

// ── 1. Dialog custom: setView <= styleDialog per berkas ────────────
for (const f of OWNED) {
  const setView = count(src[f], /\.setView\(/g);
  const styled = count(src[f], /styleDialog/g);
  ok(setView <= styled,
    `1 ${path.basename(f)} setView(${setView}) <= styleDialog(${styled})`);
}
// Tema Terang: styleDialog memetakan putih/kartu gelap ke palet.
const theme = kt('util/ThemeManager.kt');
ok(theme.includes('c("#FFFFFF") to p.text') &&
   theme.includes('c("#1C2541") to p.bg2'),
  '1 styleDialog teks putih + kartu gelap terbaca di tema Terang');

// ── 3. Race seq catch/finally + reset tvEmpty ──────────────────────
const home = src['ui/home/HomeFragment.kt'];
ok(home.includes('if (_binding != null && seq == dashSeq) fallbackDefaultValues()') &&
   home.includes('seq == dashSeq)\n                    binding.swipeRefresh.isRefreshing = false'),
  '3 Home catch+finally dijaga seq');
const inv = src['ui/invoices/InvoicesFragment.kt'];
ok(inv.includes('binding.tvEmpty.text = "Belum ada tagihan."'),
  '3 Invoices tvEmpty direset saat sukses (tidak kontradiktif)');
ok(inv.includes('seq == loadSeq') &&
   count(inv, /seq == loadSeq/g) >= 2 &&
   inv.includes('binding.layoutInvoiceList.removeAllViews()\n                    binding.tvEmpty.text = "Daftar tagihan gagal'),
  '3 Invoices catch+finally dijaga seq, daftar lama dibersihkan saat gagal');
for (const [f, label] of [
  ['ui/agent/AgentHistoryFragment.kt', 'AgentHistory'],
  ['ui/agent/AgentHomeFragment.kt', 'AgentHome'],
  ['ui/admin/AdminCustomersFragment.kt', 'AdminCustomers'],
  ['ui/admin/AdminTechniciansFragment.kt', 'AdminTechnicians'],
  ['ui/admin/AdminBackupFragment.kt', 'AdminBackup'],
  ['ui/collector/CollectorMapFragment.kt', 'CollectorMap'],
]) {
  ok(/data lama\/basi/.test(src[f]),
    `3 ${label} gagal + daftar lama berlabel basi`);
}

// ── 6. Label pagination ─────────────────────────────────────────────
const adminHome = src['ui/admin/AdminHomeFragment.kt'];
ok(adminHome.includes('lowRows.take(10)') &&
   adminHome.includes('Menampilkan 10 dari ${lowRows.size} barang menipis (sebagian)'),
  '6 AdminHome stok take(10) berlabel sebagian');
ok(adminHome.includes('Menampilkan $shown dari ${rankRows.size} seller'),
  '6 AdminHome rank take(5) berlabel sebagian');
const webhook = src['ui/admin/AdminWebhookGatewayFragment.kt'];
ok(webhook.includes('liveEvents.take(5)') &&
   webhook.includes('menampilkan ${minOf(5, liveEvents.size)} dari ${liveEvents.size}'),
  '6 Webhook take(5) berlabel sebagian');
const cmap = src['ui/collector/CollectorMapFragment.kt'];
ok(cmap.includes('list.take(visibleCount)') &&
   cmap.includes('Tampilkan Berikutnya ($visibleCount dari ${list.size})') &&
   cmap.includes('visibleCount += 30'),
  '6 CollectorMap pagination UI tampil-bertahap');
ok(cmap.includes('staleNote') && cmap.includes('renderView(ctx, currentQuery)'),
  '6 CollectorMap gagal mempertahankan daftar lama berlabel basi');
ok(cmap.includes('.strictMoney(c, "invoice_amount")') &&
   !cmap.includes('strictMoney(c, "invoice_amount")?.toDouble()'),
  '6 CollectorMap nominal Long utuh (bukan Double)');

// ── 8. optString tampil ketat ───────────────────────────────────────
for (const f of OWNED) {
  ok(!src[f].includes('.optString('),
    `8 ${path.basename(f)} tanpa optString tampil`);
}
const bridge = src['bridge/AndroidBluetoothBridge.kt'];
ok(bridge.includes('JsonRows.clean(json, key)') &&
   bridge.includes('amountOk(amountFormatted)') &&
   bridge.includes('amountOk(priceRaw)'),
  '8 Bluetooth struk teks String asli + nominal pola rupiah');
const helper = src['util/BluetoothPrinterHelper.kt'];
ok(helper.includes('badText(invoiceNumber)') &&
   helper.includes('cetak dibatalkan'),
  '8 BluetoothPrinterHelper menolak struk inti belum terbaca');
ok(src['ui/admin/AdminAreasFragment.kt']
     .includes('AdminCrud.clean(item, "description")'),
  '8 AdminAreas deskripsi clean ketat');
const pay = src['ui/invoices/PaymentActivity.kt'];
ok(!pay.includes('#INV-') &&
   pay.includes('invoiceNoLabel') &&
   pay.includes('"Nomor tagihan belum terbaca"'),
  '8 PaymentActivity nomor invoice tidak dikarang #INV-<id>');
ok(src['ui/home/CustomerTopupFragment.kt'].includes('JsonRows.clean(obj, key)'),
  '8 CustomerTopup status/QR/pesan clean ketat');
ok(src['ui/admin/AdminTechniciansFragment.kt']
     .includes('JsonRows.clean(nearest, "customer_name")'),
  '8 AdminTechnicians tugas terdekat clean ketat');

// ── 9. Skipped persisten, semua rusak != kosong, activeFlag ────────
for (const [f, label] of [
  ['ui/admin/AdminTechniciansFragment.kt', 'Technicians'],
  ['ui/admin/AdminAreasFragment.kt', 'Areas'],
  ['ui/admin/AdminCashiersFragment.kt', 'Cashiers'],
  ['ui/admin/AdminCollectorsFragment.kt', 'Collectors'],
  ['ui/admin/AdminBackupFragment.kt', 'Backup'],
]) {
  ok(!src[f].includes('warnSkipped'),
    `9 ${label} skipped bukan toast sesaat`);
  ok(/belum terbaca dari server dan tidak ditampilkan|baris backup belum terbaca tidak ditampilkan/.test(src[f]),
    `9 ${label} skipped persisten di layar`);
  ok(/Semua baris .* belum terbaca|semua baris .* belum terbaca/i.test(src[f]) ||
     src[f].includes('ini bukan berarti'),
    `9 ${label} semua rusak != kosong`);
}
const tech = src['ui/admin/AdminTechniciansFragment.kt'];
ok(count(tech, /JsonRows\.activeFlag\(/g) >= 3 &&
   !tech.includes('strictLong(tech, "is_active")'),
  '9 Technicians activeFlag konsisten header+lencana');
for (const f of ['ui/admin/AdminCashiersFragment.kt',
                 'ui/admin/AdminCollectorsFragment.kt']) {
  ok(src[f].includes('JsonRows.activeFlag(item)'),
    `9 ${path.basename(f)} activeFlag`);
}

// ── 10. Error pengguna Indonesia, tanpa e.message/host/URL ─────────
for (const f of OWNED) {
  ok(!/e\.message|exceptionOrNull\(\)\?\.message/.test(src[f]),
    `10 ${path.basename(f)} tanpa e.message`);
  ok(!/"Error: /.test(src[f]),
    `10 ${path.basename(f)} tanpa teks Error Inggris`);
}
ok(!/Toast\.makeText\([^)]*\$(cleanUrl|okUrl|current|baseUrl)/.test(
     src['ui/login/LoginActivity.kt']),
  '10 Login toast tanpa host/URL (URL hanya panel admin + konfirmasi QR)');

// ── 12. Progress netral, autosize, mic >= 48dp ─────────────────────
for (const [f, label] of [
  ['ui/admin/AdminMonitoringFragment.kt', 'Monitoring'],
  ['ui/admin/AdminVouchersFragment.kt', 'Vouchers'],
]) {
  ok(src[f].includes('percent?.coerceIn(0, 100) ?: 0') &&
     !src[f].includes('percent?.coerceIn(0, 100) ?: 100'),
    `12 ${label} progress belum terbaca tanpa fill penuh`);
  ok(src[f].includes('contentDescription = percent?.let'),
    `12 ${label} progress belum terbaca berlabel aksesibilitas`);
}
const main = layout('activity_main.xml');
const mic = main.match(/fab_voice_ai[\s\S]{0,600}/)[0];
ok(mic.includes('app:fabCustomSize="48dp"') &&
   mic.includes('android:minWidth="48dp"') &&
   mic.includes('android:minHeight="48dp"'),
  '12 mic layout >= 48dp');
for (const [f, ids] of [
  ['fragment_admin_home.xml',
   ['tv_omset_month', 'tv_unpaid_amount', 'tv_cust_active',
    'tv_cust_isolated', 'tv_cust_deferred', 'tv_cust_total']],
  ['fragment_tech_home.xml',
   ['tv_count_assigned', 'tv_count_open', 'tv_count_resolved']],
]) {
  const xml = layout(f);
  for (const id of ids) {
    const block = xml.match(new RegExp(
      '<TextView[^>]*android:id="@\\+id/' + id + '"[^>]*?/>', 's'));
    ok(!!block && block[0].includes('autoSizeTextType="uniform"'),
      `12 ${f} ${id} autosize angka besar`);
  }
}

// ── 13. Tombol edit/hapus ID belum terbaca mati + label ────────────
for (const [f, label] of [
  ['ui/admin/AdminAreasFragment.kt', 'Areas'],
  ['ui/admin/AdminCashiersFragment.kt', 'Cashiers'],
  ['ui/admin/AdminCollectorsFragment.kt', 'Collectors'],
  ['ui/admin/AdminTechniciansFragment.kt', 'Technicians'],
]) {
  ok(src[f].includes('Edit (ID belum terbaca)') &&
     src[f].includes('Hapus (ID belum terbaca)') &&
     src[f].includes('isEnabled = false'),
    `13 ${label} edit/hapus mati+label saat ID belum terbaca`);
  ok(!/entity\/[a-z]+\/\$\{[^}]*\?: 0\}/.test(src[f]),
    `13 ${label} tidak menembak endpoint /0/`);
}
ok(src['ui/admin/AdminCustomersFragment.kt']
     .includes('Edit (ID belum terbaca)') &&
   src['ui/admin/AdminCustomersFragment.kt'].includes('isEnabled = cId > 0'),
  '13 AdminCustomers edit/hapus mati+label saat ID belum terbaca');
ok(src['ui/admin/AdminVouchersFragment.kt']
     .includes('Hapus (ID belum terbaca)'),
  '13 AdminVouchers hapus mati+label saat ID belum terbaca');

// ── Kurung seimbang (abaikan string/komentar/char) ─────────────────
function stripKotlin(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const c = s[i], d = s[i + 1] || '';
    if (c === '/' && d === '/') { while (i < s.length && s[i] !== '\n') i++; }
    else if (c === '/' && d === '*') {
      i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      i++;
    } else { out += c; i++; }
  }
  return out;
}
for (const f of OWNED) {
  const s = stripKotlin(src[f]);
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const stack = []; let balanced = true;
  for (const c of s) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === '}' || c === ')' || c === ']') {
      if (stack.pop() !== c) { balanced = false; break; }
    }
  }
  ok(balanced && stack.length === 0,
    `kurung ${path.basename(f)} seimbang`);
}

console.log(`\n${n} pemeriksaan audit14 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
