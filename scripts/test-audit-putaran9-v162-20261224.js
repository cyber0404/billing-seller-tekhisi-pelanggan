'use strict';
/* Fixture audit putaran 9 v162: 15 item.
   Bukti fixture lokal + pemeriksaan statis, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

const api = read('routes/customerAPI.js');

// 1. QRIS tagihan autentikasi+cache privat+lunas/nominal jujur
{
  const img = api.slice(api.indexOf("/invoices/:id/qris-image"),
    api.indexOf("/invoices/:id/qris-image") + 3000);
  ok(/requireCustomerOrPublicInvoiceAuth/.test(img),
    '1 gambar QRIS wajib autentikasi');
  ok(/private, no-store/.test(img) && !/public, max-age/.test(img),
    '1 cache QRIS privat no-store, bukan public');
  ok(!/150000/.test(img), '1 tanpa nominal fallback karangan 150000');
  ok(/invoiceQrisState/.test(api) && /sudah_lunas/.test(api) &&
     /status_belum_terbaca/.test(api) && /nominal_belum_terbaca/.test(api) &&
     /qrisBaseAmount/.test(api),
    '1 state QRIS terpusat: lunas/status/nominal jujur + qrisBaseAmount');
  ok(/status = 'unpaid'|status='unpaid'/.test(api),
    '1 public-check-bill hanya status unpaid persis');
}

// 2. Struk paidAt
{
  ok((api.match(/paidAt/g) || []).length >= 4 && /paymentDate/.test(api),
    '2 server kirim paidAt + paymentDate (admin/kolektor)');
  for (const f of ['ui/agent/AgentBillingFragment.kt',
                   'ui/admin/AdminBillingFragment.kt',
                   'ui/collector/CollectorHomeFragment.kt']) {
    ok(/rc\("paidAt"\)\.ifBlank \{ rc\("paymentDate"\) \}/.test(kt(f)),
      '2 ' + f.split('/').pop() + ' baca paidAt fallback paymentDate');
  }
  ok(/Waktu Bayar/.test(kt('ui/agent/AgentBillingFragment.kt')),
    '2 struk seller menampilkan Waktu Bayar server');
}

// 3. Bayar admin/kolektor idempotency+guard
{
  ok(/api-admin-pay:/.test(api) && /api-collector-pay:/.test(api) &&
     /beginEffect/.test(api) && /uncertain: true/.test(api),
    '3 server idempotency bayar admin+kolektor dengan uncertain');
  const adm = kt('ui/admin/AdminBillingFragment.kt');
  ok(/payingInvoice/.test(adm) && /idempotency_key/.test(adm) &&
     /admin-pay/.test(adm) && /getPendingSubmit/.test(adm),
    '3 APK admin guard dobel + kunci persisten');
  const col = kt('ui/collector/CollectorHomeFragment.kt');
  ok(/collector-pay/.test(col) && /idempotency_key/.test(col) &&
     /SubmitOutcome\.UNKNOWN/.test(col),
    '3 APK kolektor kunci persisten, UNKNOWN mempertahankan kunci');
}

// 4. Topup pelanggan persisten
{
  const t = kt('ui/home/CustomerTopupFragment.kt');
  ok(/customer-topup/.test(t) && /persistPending\(\)/.test(t) &&
     /restorePending\(\)/.test(t) && /clearPending\(\)/.test(t),
    '4 topup pelanggan kunci+nominal+ID persisten dan dipulihkan');
  const sm = kt('data/pref/SessionManager.kt');
  ok(/savePendingSubmit/.test(sm) && /accountScopeKey/.test(sm) &&
     /commit\(\)/.test(sm),
    '4 pending submit per akun, commit sinkron');
}

// 5. Seller nominal/status/ID ketat
{
  const jr = kt('util/JsonRows.kt');
  ok(/fun strictMoney/.test(jr) && /fun strictId/.test(jr) &&
     /fun invoiceStatus/.test(jr),
    '5 helper ketat strictMoney/strictId/invoiceStatus ada');
  const ab = kt('ui/agent/AgentBillingFragment.kt');
  ok(/strictMoney\(inv, "amount"\)/.test(ab) &&
     /invoiceStatus\(inv\)/.test(ab) &&
     !/inv\.optLong\("amount"\)/.test(ab) &&
     /STATUS BELUM TERBACA/.test(ab),
    '5 seller billing nominal/status/ID ketat, status asing jujur');
  const ah = kt('ui/agent/AgentHistoryFragment.kt');
  ok(/strictMoney\(tx, "amount_sell"\)/.test(ah) &&
     !/tx\.optLong\("amount_sell"\)/.test(ah),
    '5 riwayat seller nominal ketat');
}

// 6. Kolektor nominal/status/nama periode
{
  const col = kt('ui/collector/CollectorHomeFragment.kt');
  ok(/strictMoney\(c, "invoice_amount"\)/.test(col) &&
     /invoiceStatus\(c, "invoice_status"\)/.test(col) &&
     /STATUS BELUM TERBACA/.test(col) &&
     /Desember/.test(col) && /strictCount\(summary/.test(col),
    '6 kolektor nominal/status/count ketat, periode nama bulan');
}

// 7. Admin tertua sepasang/status/saldo
{
  ok(/oldest_unpaid_invoice_id/.test(api) &&
     /oldest_unpaid_amount/.test(api) &&
     /oldest_unpaid_period/.test(api),
    '7 server kirim triplet tertua sepasang');
  const adm = kt('ui/admin/AdminBillingFragment.kt');
  ok(/oldest_unpaid_amount/.test(adm) &&
     !/latest_unpaid_amount/.test(adm.split('oldest_unpaid')[1] || '') &&
     /STATUS BELUM TERBACA/.test(adm) &&
     /strictBalance\(c, "balance"\)/.test(adm) &&
     /showTopup = knownCustomer && balance != null/.test(adm),
    '7 APK admin tertua tidak dicampur latest, status/saldo jujur');
}

// 8. Cetak ulang riwayat aman
{
  const ph = kt('ui/admin/AdminPaidHistoryFragment.kt');
  ok(/invStatus == "paid"/.test(ph) && /paidBy/.test(ph) &&
     !/"Admin \/ Kasir"/.test(ph),
    '8 riwayat lunas admin: hanya paid, penerima asli');
  const ch = kt('ui/collector/CollectorHistoryFragment.kt');
  ok(/invoiceStatus == "paid"/.test(ch) &&
     /amount\.toLong\(\) == invoiceAmount/.test(ch),
    '8 riwayat kolektor: approved+lunas+nominal cocok');
  const ah = kt('ui/agent/AgentHistoryFragment.kt');
  ok(/txStatus !in setOf\("success"/.test(ah) &&
     /tidak dicetak ulang/.test(ah),
    '8 riwayat seller: status sukses dikenal saja yang dicetak ulang');
}

// 9. Sheet topup seller total cocok+terminal sembunyi
{
  const home = kt('ui/agent/AgentHomeFragment.kt');
  ok(/totalMatches/.test(home) && /val payable = !terminal && totalMatches/.test(home) &&
     /if \(payable && vaNumber/.test(home) &&
     /if \(!payable\) "" else paymentLink/.test(home),
    '9 sheet seller: total wajib cocok sebelum cara bayar tampil');
  ok(/topupSheetDialog\?\.dismiss\(\)/.test(home) &&
     /dialog\.dismiss\(\)/.test(home),
    '9 terminal dari polling/cek status menutup sheet (QR/VA/link hilang)');
  ok(/Saldo Masuk: \$\{formatRupiah\(depositAmt\)\}/.test(home),
    '9 saldo masuk = deposit, bukan total termasuk kode unik');
}

// 10. PaymentActivity QR/status/total/dialog jujur
{
  const pa = kt('ui/invoices/PaymentActivity.kt');
  ok(/qrisImgUrl[\s\S]{0,600}Authorization/.test(pa) &&
     /x-invoice-token/.test(pa),
    '10 gambar QRIS kirim header Authorization/x-invoice-token');
  ok(/clean\(data, "qrisPayload"\)/.test(pa) &&
     /invoiceStatus\(data\)/.test(pa) && /pairOk/.test(pa) &&
     /qrisBaseAmount/.test(pa),
    '10 payload null/status asing/pasangan total jujur');
  ok(!/aktif kembali secara otomatis/.test(pa) &&
     /nominal belum terbaca/.test(pa) &&
     /Status belum terbaca \(jaringan\/server\)/.test(pa),
    '10 dialog sukses jujur, tanpa Rp0/klaim internet aktif');
  ok(/savedSuccessfully = stream != null/.test(pa),
    '10 simpan galeri cek stream+compress');
}

// 11. Voucher batch status/ID/profil/A4 error/host
{
  const v = kt('ui/admin/AdminVouchersFragment.kt');
  ok(/batchStatusLabel/.test(v) && /sedang sinkron ke MikroTik/.test(v) &&
     /batchPrintable/.test(v) && /strictId\(batch, "batch_id"\)/.test(v) &&
     /profil belum terbaca/.test(v),
    '11 daftar batch: status tampil, ID/profil ketat, aksi tergate');
  ok(/Periksa Status Batch/.test(v),
    '11 dialog batch baru: periksa status dulu, bukan cetak langsung');
  ok(/loadDataWithBaseURL/.test(v) && /Halaman error\/login tidak dicetak/.test(v) &&
     !/webView\.loadUrl\(printUrl/.test(v),
    '11 A4: HTML dicek HTTP dulu, halaman error tidak dicetak');
  ok(/statusSkipped/.test(v) &&
     /created", "ready", "seen", "unused"/.test(v) &&
     /Host hotspot belum terbaca/.test(v),
    '11 thermal/salin hanya printable, host kosong diperingatkan');
}

// 12. Kunci inventaris persisten+isian kunci
{
  const inv = kt('ui/admin/AdminInventoryFragment.kt');
  ok(/inventory-item/.test(inv) && /inventory-transfer/.test(inv) &&
     /persistItem\(\)/.test(inv) && /persistTransfer\(\)/.test(inv) &&
     /restorePending\(\)/.test(inv),
    '12 inventaris kunci+fingerprint persisten tambah barang+serah terima');
  ok(/Isian dikunci/.test(inv),
    '12 isian dipulihkan dan dikunci saat hasil belum pasti');
}

// 13. Bridge cetak null/tanggal/origin
{
  const b = kt('bridge/AndroidBluetoothBridge.kt');
  ok(/originAllowed\(\)/.test(b) &&
     (b.match(/if \(!originAllowed\(\)\)/g) || []).length >= 4,
    '13 semua method bridge cek origin server sendiri');
  ok(/waktu bayar belum terbaca/.test(b) &&
     /clean\(json\.optString\("paidAt"/.test(b) &&
     /cetak dibatalkan/.test(b),
    '13 bridge bersihkan null, paidAt fallback, field inti wajib');
  const main = kt('ui/main/MainActivity.kt');
  // Putaran 11/12: bridge AndroidPrinter DICABUT dari WebView
  // (addJavascriptInterface masuk semua frame, origin pemanggil
  // tidak diketahui). Asersi lama "bridge dipasok URL" usang;
  // yang wajib sekarang: bridge tidak disuntik + dicabut defensif,
  // currentWebUrl tetap dilacak untuk kebijakan unduhan/berkas.
  ok(/currentWebUrl/.test(main) &&
     /removeJavascriptInterface\("AndroidPrinter"\)/.test(main) &&
     !/addJavascriptInterface/.test(main.replace(/\/\/[^\n]*/g, '')),
    '13 bridge AndroidPrinter dicabut dari WebView, URL tetap dilacak');
}

// 14. Daftar teknisi non-objek dilaporkan
{
  const t = kt('ui/admin/AdminTechniciansFragment.kt');
  ok(/liveSkipped/.test(t) && /warnSkipped\(context, liveSkipped \+ badId/.test(t) &&
     /Lokasi live teknisi belum terbaca/.test(t),
    '14 lokasi live: non-objek/ID buruk dilaporkan, array hilang jujur');
  const inv = kt('ui/admin/AdminInventoryFragment.kt');
  ok(/holdingsSkipped/.test(inv) && /data bawaan teknisi belum terbaca/.test(inv),
    '14 holdings inventaris non-objek dilaporkan');
}

// 15. Laporan keuangan hilang jujur
{
  const r = kt('ui/admin/AdminReportsFragment.kt');
  ok(/strictNonNeg\(data, "income"\)/.test(r) &&
     !/optDouble\("income", 0\.0\)/.test(r) &&
     !/optInt\("paidCount", 0\)/.test(r) &&
     /breakdownMismatch/.test(r) &&
     /Rincian tagihan periode ini belum terbaca/.test(r),
    '15 laporan: hilang/pecahan = belum terbaca, bukan Rp0/0');
  ok(/Nama belum terbaca/.test(r) && /waktu bayar belum terbaca/.test(r),
    '15 pembayaran terakhir nama/paket/waktu jujur');
}

// Fixture logika murni: pasangan total QRIS/sheet
{
  const pairOk = (base, unique, total) =>
    Number.isSafeInteger(base) && base > 0 &&
    Number.isSafeInteger(unique) && unique > 0 &&
    Number.isSafeInteger(total) && base + unique === total;
  ok(pairOk(150000, 123, 150123) && !pairOk(150000, 123, 150000) &&
     !pairOk(150000.5, 123, 150123) && !pairOk(0, 123, 123),
    'fixture pasangan total: cocok persis saja yang aman');
  const strict = (v) => typeof v === 'number' && Number.isSafeInteger(v) ? v
    : (typeof v === 'string' && /^-?\d+$/.test(v.trim()) ? Number(v) : null);
  ok(strict(50000) === 50000 && strict(50000.5) === null &&
     strict('50000') === 50000 && strict('50.000') === null &&
     strict(true) === null && strict(null) === null,
    'fixture angka ketat: pecahan/teks/boolean ditolak');
}

console.log('\nPUTARAN9 OK: ' + n + ' pemeriksaan fixture/statis lulus.');
console.log('Catatan: bukan bukti live/HP fisik; belum build/upload.');
