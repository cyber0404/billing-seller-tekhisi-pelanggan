'use strict';
/* Batch voucher (Imam 2026-12-28): daftar tidak ada nama seller,
   detail seller nyempil di comment mentah, tidak terlihat sudah
   dipakai/belum. Semua usulan audit dikerjakan + default generate
   Karakter Huruf & Angka, Jumlah 32. Fixture saja.
   Jalankan: node --test tests/batch-seller-terpakai-default-20261228.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { voucherUsageLabel, batchSellerName } =
  require('../utils/voucherSourceSummary');

test('status per voucher bahasa jelas sudah/belum terpakai', () => {
  assert.equal(voucherUsageLabel({ status: 'created' }), 'Belum terpakai');
  assert.equal(voucherUsageLabel({ status: 'ready' }), 'Belum terpakai');
  assert.equal(voucherUsageLabel({ status: 'seen' }), 'Belum terpakai');
  assert.equal(voucherUsageLabel({ status: 'used' }), 'Sudah terpakai');
  // used_at menang atas status lama yang belum berubah.
  assert.equal(voucherUsageLabel(
    { status: 'created', used_at: '2026-12-28 10:00:00' }), 'Sudah terpakai');
  assert.equal(voucherUsageLabel({ status: 'missing' }),
    'Tidak ditemukan di MikroTik');
});

test('seller batch: agent id menang, comment lama terbaca, admin bukan seller', () => {
  // Batch #17 Imam: comment vc-17-12.28.26-Ube 7d -> Seller Ube.
  assert.equal(batchSellerName(
    { id: 17, sample_comment: 'vc-17-12.28.26-Ube 7d' }), 'Ube');
  // Agent id bukti terkuat walau comment sudah kedaluwarsa (terpakai).
  assert.equal(batchSellerName({ id: 15, seller_agent_name: 'UBE',
    sample_comment: 'dec/28/2026 17:00:00' }), 'UBE');
  // Comment batch lain tidak diakui milik batch ini.
  assert.equal(batchSellerName(
    { id: 17, sample_comment: 'vc-99-12.28.26-Ube 7d' }), null);
  // Tanpa bukti seller = Stok admin (null), nama admin tidak ditebak.
  assert.equal(batchSellerName({ id: 43, created_by: 'Cyber' }), null);
  assert.equal(batchSellerName(
    { id: 43, sample_comment: 'vc-43-12.28.26-admin 7h' }), null);
});

test('API web: kolom seller, pencarian seller, detail pill + status jelas', () => {
  const api = read('routes/adminPortal.js');
  assert.match(api, /LEFT JOIN agents a ON a\.id = b\.created_by_agent_id/);
  assert.match(api, /COALESCE\(a\.name,''\) LIKE \?/);
  assert.match(api, /seller_name: isCashierOnlySession\(req\) \? null : batchSellerName\(r\)/);
  assert.match(api, /remaining_count: Math\.max\(0,/);
  assert.match(api, /last_sync_at_display/);
  assert.match(api, /status_label: voucherUsageLabel\(v\)/);
  assert.match(api, /used_at_display: v\.used_at \? formatDateWib\(v\.used_at\) : 'Belum terpakai'/);
  const web = read('views/admin/vouchers.ejs');
  assert.match(web, /<th>Seller<\/th>/);
  assert.match(web, /Cari ID \/ profil \/ seller \/ router/);
  assert.match(web, /terpakai • \$\{sisaN\} sisa/);
  assert.match(web, /terakhir sinkron/);
  assert.match(web, /Seller <b>\$\{esc\(detailSeller \|\| 'Stok admin'\)\}<\/b>/);
  assert.match(web, /Terpakai <b>\$\{detailUsed\} dari \$\{detailTotal\}<\/b> • Sisa/);
  assert.match(web, /Stok admin/);
});

test('API + kartu APK: seller tampil, terpakai/sisa jelas, kasir tersamar', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /LEFT JOIN agents a ON a\.id = b\.created_by_agent_id/);
  assert.match(api, /sellerName: isCashierApi\(req\) \? null : batchSellerName\(b\)/);
  assert.match(api, /status_label: voucherUsageLabel\(v\)/);
  const kt = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  assert.match(kt, /"Seller: " \+ batchSeller\.ifBlank \{ "Stok admin" \}/);
  assert.match(kt, /Terpakai: \$batchSoldCount dari \$totalCount voucher • Sisa/);
});

test('APK seller Cari Kode Voucher: sinkron satu kode, batch seller lain disembunyikan', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /router\.post\('\/agent\/voucher-code\/search', requireAgentApiAuth/);
  assert.match(api, /getHotspotUserByName\(row\.code, routerId\)/);
  assert.match(api, /classifyBatchSync\(/);
  assert.match(api, /usage_label: voucherUsageLabel\(fresh\)/);
  assert.match(api, /used_at_display: fresh\.used_at \? fmtWib\(fresh\.used_at\) : null/);
  assert.match(api, /batch_id: row\.batch_id/);
  // Batch seller lain tidak dibocorkan; password tidak dikirim.
  assert.match(api, /created_by_agent_id \|\| 0\) === Number\(req\.agent\.agentId\)/);
  const searchBlock = api.slice(api.indexOf('/agent/voucher-code/search'),
    api.indexOf('/agent/pay-invoice'));
  assert.doesNotMatch(searchBlock, /password:/);
  const kt = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  assert.match(kt, /btnSearchVoucherCode\.setOnClickListener/);
  assert.match(kt, /Cari Kode Voucher/);
  assert.match(kt, /\/api\/customer\/agent\/voucher-code\/search/);
  assert.match(kt, /SUDAH TERPAKAI/);
  assert.match(kt, /BELUM TERPAKAI/);
  assert.match(kt, /line\("Tercatat terpakai", "used_at_display"\)/);
  const layout = read(
    'android-app/app/src/main/res/layout/fragment_agent_home.xml');
  assert.match(layout, /btn_search_voucher_code/);
  assert.match(layout, /Cari Kode Voucher/);
});

test('default generate: Huruf & Angka, Jumlah 32 (web + APK + API)', () => {
  const web = read('views/admin/vouchers.ejs');
  assert.match(web, /id="qty" type="number" min="1" max="5000" value="32"/);
  assert.match(web, /<option value="mixed" selected>/);
  const kt = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  assert.match(kt, /setText\("32"\)/);
  assert.match(kt, /setSelection\(1\) \/\/ Default Imam: Huruf & Angka/);
  const api = read('routes/customerAPI.js');
  assert.match(api, /charset: 'mixed', qty: 32/);
});
