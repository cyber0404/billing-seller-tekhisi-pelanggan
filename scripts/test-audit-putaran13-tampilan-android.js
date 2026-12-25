'use strict';
/* Fixture audit putaran 13 kelompok TAMPILAN Android (bagian agen ini).
   Bukti statis lokal, BUKAN bukti live/HP fisik. Tanpa build/upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (c, m) => { assert(c, m); n++; console.log('ok -', m); };
const has = (s, re, m) => ok(re.test(s), m);
const lacks = (s, re, m) => ok(!re.test(s), m);

// 1 Peta kolektor: badge dari invoice_status, isolir terpisah
{
  const s = kt('ui/collector/CollectorMapFragment.kt');
  has(s, /invoiceStatus\(c, "invoice_status"\)/, 'peta badge dari invoice_status');
  has(s, /invoiceClass == "unpaid" -> "⚠️ TERTUNGGAK"/, 'menunggak = TERTUNGGAK');
  lacks(s, /"✅ TIDAK TERTUNGGAK"/, 'tidak ada hijau TIDAK TERTUNGGAK dari status pelanggan');
  has(s, /BELUM ADA TAGIHAN TERBACA/, 'tanpa tagihan terbaca dibedakan');
  has(s, /STATUS TAGIHAN BELUM TERBACA/, 'status tagihan asing belum terbaca');
  has(s, /ISOLIR \(layanan pelanggan terisolir\)/, 'isolir label terpisah');
  lacks(s, /\.optString\(/, 'peta tanpa optString');
}
// 2 Label kolektor terpisah
{
  const s = kt('ui/collector/CollectorHomeFragment.kt');
  has(s, /\$unpaidCnt belum bayar • \$noInvoiceCnt belum ada tagihan/,
    'label X belum bayar • Y belum ada tagihan');
  lacks(s, /termasuk \$noInvoiceCnt belum ada tagihan/, 'bukan "termasuk"');
  has(s, /BELUM ADA TAGIHAN TERBACA/, 'badge belum ada tagihan');
  has(s, /formatTanggalId\(rPaidAt\)/, 'struk kolektor tanggal Indonesia');
}
// 3 Voucher batch/stok/meta/skipped/fetchSeq/progress/status/optString/spacer
{
  const s = kt('ui/admin/AdminVouchersFragment.kt');
  has(s, /strictCountInt\(data, "sold"\)/, 'sold ringkasan dari server');
  lacks(s, /totalVouchersCount - unsoldVouchersCount/, 'sold bukan total-sisa');
  has(s, /Total Batch \(DB\)/, 'label sumber DB total');
  has(s, /Terpakai \(DB\)/, 'label sumber DB terpakai');
  has(s, /Sisa Siap \(DB\)/, 'label sumber DB sisa');
  has(s, /Stok MikroTik Voucher \(sumber terpisah\)/, 'label stok MikroTik terpisah');
  has(s, /batchPageNote = .*pageLabel\(/, 'meta pagination batch');
  has(s, /knownLimit = 50/, 'knownLimit batch 50');
  has(s, /batchSkipped = skipped/, 'skipped batch persisten');
  has(s, /Semua baris batch voucher belum terbaca/, 'semua rusak bukan belum ada batch');
  has(s, /val seq = \+\+loadSeq/, 'fetchSeq loadVouchers');
  has(s, /seq != loadSeq/, 'hasil lama dibuang');
  has(s, /optionsSeq/, 'fetchSeq options');
  has(s, /createProgressBar\(ctx, percent, colorGreen\)/, 'progress nullable');
  has(s, /Belum terbaca BUKAN 0%/, 'progress tak terbaca bukan 0%');
  has(s, /newBatchStatusLabel/, 'status dialog batch Indonesia');
  lacks(s, /statusnya \$newBatchStatus\./, 'status dialog bukan Inggris mentah');
  lacks(s, /\.optString\(/, 'voucher tanpa optString (27 titik ketat)');
  has(s, /cleanServer\(data, "companyName"\)/, 'companyName ketat');
  lacks(s, /ISP NETWORK/, 'companyName bukan karangan ISP NETWORK');
  lacks(s, /cachedDefaultComment = "vc-admin"/, 'defaultComment bukan karangan');
  has(s, /nama perusahaan belum terbaca/, 'companyName kosong jujur');
  has(s, /MATCH_PARENT, dpPx\(12\)\)/, 'spacer dp');
  lacks(s, /MATCH_PARENT,\s*\n\s*(88|80|14)\n/, 'tinggi tombol/progress bukan px mentah');
  has(s, /setMarginsDp\(marginLeft/, 'statbox margin dp');
}
// 4 AdminBilling meta/skipped/deep-link/paid_at
{
  const s = kt('ui/admin/AdminBillingFragment.kt');
  has(s, /customerPageNote = .*pageLabel\(/, 'meta pelanggan');
  has(s, /knownLimit = 150/, 'knownLimit pelanggan 150');
  has(s, /paidPageNote = .*pageLabel\(/, 'meta riwayat lunas');
  has(s, /knownLimit = 100/, 'knownLimit riwayat 100');
  has(s, /customerSkipped = skipped/, 'skipped pelanggan persisten');
  has(s, /paidSkipped = skipped/, 'skipped riwayat persisten');
  has(s, /showBillingNote/, 'banner label di atas daftar');
  has(s, /tarik ulang TIDAK akan/, 'deep-link sebagian dijelaskan jujur');
  has(s, /formatTanggalId\(paidAtRaw\)/, 'paid_at riwayat format Indonesia');
  has(s, /formatTanggalId\(rPaidAtRaw\)/, 'paid_at struk format Indonesia');
  lacks(s, /\.optString\(/, 'billing tanpa optString');
}
// 5 Pencarian global maks5 + ID belum terbaca
{
  const s = kt('ui/admin/AdminAllMenusFragment.kt');
  has(s, /maks 5 hasil pertama/, 'label sebagian pelanggan maks5');
  has(s, /maks 5 dari \$matched/, 'label sebagian seller maks5');
  has(s, /ID belum terbaca, tidak bisa dibuka/, 'ID belum terbaca peringatan');
  has(s, /isEnabled = provider != null/, 'ID belum terbaca tidak bisa klik');
  has(s, /compoundDrawablePadding = dpPx\(8\)/, 'compoundDrawablePadding dp');
  lacks(s, /compoundDrawablePadding = 18/, 'compoundDrawablePadding bukan px');
}
// 6 Tanggal router/reports
{
  has(kt('ui/admin/AdminRoutersFragment.kt'), /formatTanggalId\(createdAtRaw\)/,
    'router created_at format Indonesia');
  has(kt('ui/admin/AdminReportsFragment.kt'), /formatTanggalId\(paidAtRaw\)/,
    'reports paid_at format Indonesia');
}
// 10 Dialog Tes WA styleDialog; semua setView milik agen ber-styleDialog
{
  const files = [
    'ui/admin/AdminVouchersFragment.kt', 'ui/admin/AdminBillingFragment.kt',
    'ui/admin/AdminWhatsAppFragment.kt', 'ui/admin/AdminTicketsFragment.kt',
    'ui/admin/AdminCrud.kt'];
  for (const f of files) {
    const s = kt(f);
    const views = (s.match(/\.setView\(/g) || []).length;
    const styled = (s.match(/ThemeManager\.styleDialog/g) || []).length;
    ok(styled >= views, f + ' dialog custom styleDialog (' + styled + '>=' + views + ')');
  }
}
// 11 Dialog chat tiket + limit + deep-link luar 50
{
  const s = kt('ui/admin/AdminTicketsFragment.kt');
  has(s, /minOf\(dpPx\(420\)/, 'chat maks 420dp');
  has(s, /heightPixels \* 0\.55/, 'chat maks 55% layar');
  has(s, /200 pesan terbaru \(sebagian\)/, 'chat limit label sebagian');
  has(s, /tidak akan muncul walau ditarik ulang/, 'deep-link luar 50 jujur');
  has(s, /Buka Tiket #\$deepTicketId/, 'tombol muat tiket deep-link');
  has(s, /openAdminTicketChat\(deepTicketId\.toInt\(\)/, 'muat tiket itu via endpoint chat');
  has(s, /skippedTickets = skipped/, 'skipped tiket persisten');
}
// 12 Audit log aksi asing generik Indonesia (ekstrak fungsi murni)
{
  const s = read('services/auditTrailService.js');
  const start = s.indexOf('const AUDIT_ACTION_LABELS');
  const end = s.indexOf('// Pesan detail lama');
  assert(start >= 0 && end > start, 'blok label audit ditemukan');
  const fn = new Function(s.slice(start, end) +
    '; return { auditActionLabel, auditEntityLabel, auditActorLabel };')();
  ok(fn.auditActionLabel('FOO_BAR_BAZ') === 'Aktivitas lain (belum terbaca)',
    'aksi asing label generik Indonesia');
  ok(fn.auditActionLabel('DELETE_CUSTOMER') === 'Dihapus Pelanggan',
    'gabungan kata dikenal diterjemahkan');
  ok(fn.auditActionLabel('') === 'Aktivitas lain (belum terbaca)',
    'aksi kosong generik');
  ok(fn.auditEntityLabel('mystery_portal_login') === 'Login lain (belum terbaca)',
    'entity login asing generik');
  ok(fn.auditEntityLabel('customer_login') === 'Login Pelanggan',
    'entity dikenal tetap');
  ok(fn.auditActorLabel('weird_actor') === 'Pengguna lain (belum terbaca)',
    'actor asing generik');
  lacks(s, /w\.charAt\(0\)\.toUpperCase\(\)/, 'tidak humanize Inggris');
}
// 13 Omzet partial kosong + riwayat saldo batas 1000
{
  const s = kt('ui/admin/AdminVoucherOmzetFragment.kt');
  has(s, /reportPartial/, 'flag partial omzet');
  has(s, /Belum bisa dipastikan tidak ditemukan/, 'cari kode partial bukan tidak ditemukan');
  has(s, /BUKAN berarti belum ada transaksi/, 'rows kosong partial bukan belum ada');
  has(s, /membatasi riwayat saldo 1000/, 'riwayat saldo label batas 1000');
  has(s, /txs\.length\(\) >= 1000/, 'batas 1000 dicek');
}
// 15 JsonRows pageLabel meta tak lengkap
{
  const s = kt('util/JsonRows.kt');
  has(s, /provenComplete/, 'pageLabel bukti utuh eksplisit');
  has(s, /effectiveLimit = knownLimit\?\.toLong\(\) \?: meta\?\.limit/,
    'pageLabel pakai knownLimit/meta limit');
  lacks(s, /meta == null && knownLimit/, 'meta tak lengkap tetap label mungkin sebagian');
}
// AdminCrud CHOICE asing
{
  const s = kt('ui/admin/AdminCrud.kt');
  has(s, /Nilai lama belum terbaca \(dibiarkan = tidak diubah\)/,
    'CHOICE asing label Indonesia');
  lacks(s, /\$current \(nilai saat ini\)/, 'CHOICE asing bukan kode mentah');
}
// Kurung seimbang kasar semua file milik agen
{
  const files = [
    'ui/collector/CollectorMapFragment.kt', 'ui/collector/CollectorHomeFragment.kt',
    'ui/admin/AdminVouchersFragment.kt', 'ui/admin/AdminBillingFragment.kt',
    'ui/admin/AdminAllMenusFragment.kt', 'ui/admin/AdminRoutersFragment.kt',
    'ui/admin/AdminReportsFragment.kt', 'ui/admin/AdminWhatsAppFragment.kt',
    'ui/admin/AdminTicketsFragment.kt', 'ui/admin/AdminVoucherOmzetFragment.kt',
    'ui/admin/AdminCrud.kt', 'util/JsonRows.kt'];
  for (const f of files) {
    const s = kt(f).replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/\/\/.*$/gm, '');
    let bal = 0; let min = 0;
    for (const ch of s) {
      if (ch === '{') bal++;
      if (ch === '}') { bal--; min = Math.min(min, bal); }
    }
    ok(bal === 0 && min >= 0, f + ' kurung kurawal seimbang');
    let pb = 0; let pmin = 0;
    for (const ch of s) {
      if (ch === '(') pb++;
      if (ch === ')') { pb--; pmin = Math.min(pmin, pb); }
    }
    ok(pb === 0 && pmin >= 0, f + ' kurung biasa seimbang');
  }
}
console.log('\n' + n + ' pemeriksaan lulus');
