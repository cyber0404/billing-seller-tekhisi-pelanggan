'use strict';
/* Tombol Bagikan Seller APK v187 (Imam 2026-12-30), patokan
   AliJaya "💬 Kirim via WhatsApp (nomor pembeli)" di struk
   berhasil: WA seller sendiri ke nomor buyer_phone yang diisi
   sebelum jual. WA bot server Imam tetap jalan seperti semula
   (status dari respons); bila bot sudah terkirim labelnya
   "Kirim Ulang via WhatsApp". Nomor kosong -> isian nomor +
   konfirmasi nomor tujuan. Riwayat penjualan voucher milik
   seller sendiri ikut bisa dibagikan (nomor pembeli tidak
   tersimpan; status terpakai tidak ada di payload riwayat ->
   peringatan umum kode lama, tidak dikarang). Web seller
   disamakan. Cari Kode seller lain TANPA tombol bagikan.
   Isi pesan format AliJaya + SSID gobes.net.wifi.id + cara
   login singkat. Tes sumber + logika JS web; TANPA kirim WA
   asli / jual voucher asli / live.
   Jalankan: node --test tests/apk187-bagikan-seller-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const home = fs.readFileSync(path.join(ROOT,
  'android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'), 'utf8');
const hist = fs.readFileSync(path.join(ROOT,
  'android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt'), 'utf8');
const web = fs.readFileSync(path.join(ROOT, 'views/agent/dashboard.ejs'), 'utf8');
const shareKt = fs.readFileSync(path.join(ROOT,
  'android-app/app/src/main/java/net/gobes/billing/util/VoucherWaShare.kt'), 'utf8');

function slice(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, 'penanda awal tidak ditemukan: ' + from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, 'penanda akhir tidak ditemukan: ' + to);
  return src.slice(a, b);
}
const receiptKt = slice(home, 'private fun showVoucherReceiptDialog',
  'private fun printVoucherBluetooth');
const searchKt = slice(home, 'private fun showSearchVoucherCodeDialog',
  'private fun fetchAgentDashboard');
const detailKt = slice(hist, 'private fun showTransactionDetailDialog',
  'private fun reprintTransactionBluetooth');

test('APK struk berhasil: tombol WA nomor terisi, Kirim Ulang bila bot terkirim', () => {
  assert.match(receiptKt, /💬 Kirim via WhatsApp \(\$buyerPhone\)/);
  assert.match(receiptKt, /💬 Kirim Ulang via WhatsApp \(\$buyerPhone\)/);
  // Label Kirim Ulang hanya bila status WA bot server terbukti
  // terkirim ke pembeli, bukan sekadar nomor terisi.
  assert.match(receiptKt,
    /val waBotSent = waStatus\.contains\("terkirim ke pembeli"\)/);
  assert.match(receiptKt, /waBotSent -> "💬 Kirim Ulang via WhatsApp/);
  // Nomor terisi + valid langsung memakai openWhatsAppVoucher
  // yang sudah ada (sebelumnya tidak pernah dipanggil).
  assert.match(receiptKt, /isValidBuyerPhone\(normalized\)/);
  assert.match(receiptKt,
    /openWhatsAppVoucher\(normalized, code, pass, profile,/);
  const calls = home.match(/openWhatsAppVoucher\(/g) || [];
  assert.ok(calls.length >= 3,
    'openWhatsAppVoucher harus dipanggil, bukan hanya didefinisikan: ' + calls.length);
});

test('APK nomor kosong: isian nomor + konfirmasi tujuan + validasi Indonesia', () => {
  assert.match(receiptKt, /💬 Bagikan ke Nomor Pembeli/);
  assert.match(receiptKt, /showShareVoucherPhoneDialog\(code, pass, profile,/);
  for (const src of [home, hist]) {
    assert.match(src, /\.setTitle\("💬 Bagikan ke Nomor Pembeli"\)/);
    assert.match(src, /hint = "No\. WhatsApp pembeli \(misal: 0812\.\.\.\)"/);
    assert.match(src, /\.setTitle\("Kirim ke nomor ini\?"\)/);
    assert.match(src, /Voucher akan dibuka di WhatsApp nomor tujuan:/);
    assert.match(src, /\.setPositiveButton\("Buka WhatsApp"\)/);
    // Validasi: normalisasi 08->62 yang sudah ada + tolak
    // terlalu pendek/tidak masuk akal dengan pesan jelas.
    assert.match(src, /normalized\.length in 10\.\.15/);
    assert.match(src, /normalized\.startsWith\("628"\)/);
    assert.match(src, /Nomor WhatsApp tidak masuk akal \/ terlalu pendek/);
  }
  assert.match(home, /d\.startsWith\("0"\) -> "62" \+ d\.drop\(1\)/);
});

test('APK riwayat: bagikan hanya penjualan voucher sendiri, peringatan kode lama', () => {
  assert.match(detailKt, /type == "voucher_sale"/);
  assert.match(detailKt, /!isPending && !isFailed/);
  assert.match(detailKt, /💬 Bagikan ke Nomor Pembeli/);
  assert.match(detailKt, /showShareVoucherPhoneDialog\(vCode, vPass, profileName,/);
  // Status terpakai tidak ada di payload riwayat: peringatan
  // umum + arahkan Cari Kode, bukan klaim sudah/belum terpakai.
  assert.match(detailKt, /status sudah\/belum " \+\s*"terpakai tidak tercatat di riwayat/);
  assert.match(detailKt, /Cari Kode sebelum mengirim ke pembeli/);
  assert.match(hist, /status sudah\/belum terpakai " \+\s*"tidak tercatat di riwayat/);
  // Salin + Cetak ulang tetap ada.
  assert.match(detailKt, /📋 Salin Nama pengguna & Kata sandi/);
  assert.match(hist, /🖨️ Cetak Struk Ulang \(Bluetooth\)/);
});

test('isi pesan APK format AliJaya + SSID + cara login', () => {
  for (const src of [home, hist]) {
    assert.match(slice(src, 'private fun openWhatsAppVoucher',
      'private fun showShareVoucherPhoneDialog'), /VoucherWaShare\.share/);
  }
  {
    const msg = shareKt;
    assert.match(msg, /🎫 \*VOUCHER HOTSPOT INTERNET\*/);
    assert.match(msg, /📦 \*Paket:\*/);
    assert.match(msg, /⏱️ \*Masa Aktif:\*/);
    assert.match(msg, /🎫 \*Kode Voucher:\*/);
    assert.match(msg, /👤 \*Nama pengguna:\*/);
    assert.match(msg, /🔑 \*Kata sandi:\*/);
    assert.match(msg, /💰 \*Harga:\*/);
    assert.match(msg, /📶 \*WiFi \(SSID\):\* gobes\.net\.wifi\.id/);
    assert.match(msg, /Cara login: sambungkan HP ke WiFi \*gobes\.net\.wifi\.id\*/);
    assert.match(msg, /Terima kasih telah membeli di Agen /);
    assert.match(msg, /https:\/\/wa\.me\//);
  }
});

test('Cari Kode seller lain TANPA tombol bagikan', () => {
  assert.doesNotMatch(searchKt, /Bagikan|Kirim via WhatsApp|Kirim Ulang|openWhatsAppVoucher|wa\.me/);
});

test('web seller: tombol bagikan struk voucher sama dengan APK', () => {
  const voucherBlock = slice(web, "receipt.type === 'voucher'",
    "receipt.type === 'pulsa'");
  assert.match(voucherBlock, /data-wa-share/);
  assert.match(voucherBlock, /receipt\.buyer_phone/);
  assert.match(voucherBlock,
    /receipt\.waSent \? '💬 Kirim Ulang via WhatsApp \(' \+ receipt\.buyer_phone \+ '\)'/);
  assert.match(voucherBlock,
    /'💬 Kirim via WhatsApp \(' \+ receipt\.buyer_phone \+ '\)'/);
  assert.match(voucherBlock, /💬 Bagikan ke Nomor Pembeli/);
  // Salin Semua + status WA bot tetap.
  assert.match(voucherBlock, /Salin Semua/);
  assert.match(voucherBlock, /receipt\.waStatusLabel/);
  // JS: nomor terisi valid -> WA langsung; kosong -> isian
  // nomor (prompt) + konfirmasi tujuan (confirm) + validasi.
  assert.match(web, /function normalizeBuyerPhone\(raw\)/);
  assert.match(web, /d\.startsWith\('0'\)\) return '62' \+ d\.slice\(1\)/);
  assert.match(web, /function isValidBuyerPhone\(p\) \{ return \/\^628\\d\{7,12\}\$\/\.test\(p\); \}/);
  assert.match(web, /window\.prompt\('Masukkan nomor WhatsApp pembeli/);
  assert.match(web, /window\.confirm\('Kirim voucher ke WhatsApp nomor tujuan:/);
  assert.match(web, /Nomor WhatsApp tidak masuk akal \/ terlalu pendek/);
  assert.match(web, /https:\/\/wa\.me\/' \+ phone/);
});

test('web: pesan _waMsg terbangun benar (fixture, tanpa kirim WA)', () => {
  const block = slice(web, 'const _waMsg = [', "].filter(function (l) { return l !== null; }).join('\\n');") +
    "].filter(function (l) { return l !== null; }).join('\\n');";
  const build = new Function('receipt', 'agent', block + '\nreturn _waMsg;');
  const msg = build({
    profile: '7-Hari', validity_label: '7 hari', code: 'abc123',
    password: 'xyz789', sell_price: 15000,
  }, { name: 'Seller Uji' });
  for (const part of ['🎫 *VOUCHER HOTSPOT INTERNET*', '📦 *Paket:* 7-Hari',
    '⏱️ *Masa Aktif:* 7 hari', '👤 *Nama pengguna:* `abc123`',
    '🔑 *Kata sandi:* `xyz789`', '💰 *Harga:* Rp 15.000',
    '📶 *WiFi (SSID):* gobes.net.wifi.id', 'Cara login: sambungkan HP ke WiFi',
    'Terima kasih telah membeli di Agen Seller Uji.']) {
    assert.ok(msg.includes(part), 'pesan web kurang: ' + part + '\n' + msg);
  }
  // Masa aktif kosong tidak dikarang.
  const msg2 = build({ profile: 'P', code: 'c', password: 'p', sell_price: 1000 },
    { name: '' });
  assert.doesNotMatch(msg2, /Masa Aktif/);
  assert.match(msg2, /di Agen Resmi\./);
});

test('web: normalisasi + validasi nomor benar (fixture)', () => {
  const fns = slice(web, 'function normalizeBuyerPhone(raw) {',
    'function openWhatsAppVoucher(phone, msg) {');
  const { normalizeBuyerPhone, isValidBuyerPhone } = new Function(
    fns + '\nreturn { normalizeBuyerPhone, isValidBuyerPhone };')();
  assert.equal(normalizeBuyerPhone('0812-3456-7890'), '6281234567890');
  assert.equal(normalizeBuyerPhone('+62 812 3456 7890'), '6281234567890');
  assert.equal(normalizeBuyerPhone('81234567890'), '6281234567890');
  assert.equal(isValidBuyerPhone('6281234567890'), true);
  assert.equal(isValidBuyerPhone(normalizeBuyerPhone('08123')), false);
  assert.equal(isValidBuyerPhone(normalizeBuyerPhone('0215551234')), false);
  assert.equal(isValidBuyerPhone(''), false);
});
