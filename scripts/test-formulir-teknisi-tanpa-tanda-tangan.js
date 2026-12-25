'use strict';
/**
 * Regresi formulir teknisi APK (Imam 2026-12-23):
 * - Tanda tangan force close: kanvas SignatureView DIHAPUS total,
 *   diganti nama penerima + centang "Pekerjaan diterima".
 * - Teknisi TANPA take foto sama sekali (keputusan Imam): foto
 *   sesudah/sebelum/stok + kode kamera mati dihapus, diganti
 *   konfirmasi barang nama/jumlah/kondisi/centang.
 * - Formulir langkah Barang|Checklist|Stok|Selesai, satu layar satu
 *   langkah, tombol Lanjut ringkas (48dp) di bawah.
 * - Cap foto teks utuh tidak terpotong (word-wrap), screenshot RX/speed
 *   pratinjau lebih besar + ketuk perbesar, stok label satuan jelas,
 *   GPS/timer simpel.
 * - Server: tanda tangan opsional, terima receiverName + workAccepted;
 *   antrean aplikasi lama (signature+signatureName) tetap diterima.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const support = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsSupport.kt');
const api = read('routes/customerAPI.js');
const dbjs = read('config/database.js');

// ─── Tanda tangan hilang total dari APK ───
ok(!support.includes('class SignatureView') && !ops.includes('SignatureView'),
  'kanvas SignatureView dihapus total (akar force close)');
ok(!ops.includes('signatureNameDraft') && !ops.includes('"signature" to'),
  'tidak ada lagi kiriman berkas tanda tangan dari formulir');
ok(ops.includes('Nama penerima barang (wajib)') &&
   ops.includes('text = "Pekerjaan diterima"') &&
   !ops.includes('Foto sesudah') && !ops.includes('photoAfter') &&
   !ops.includes('launchCamera') && !ops.includes('capturePhoto'),
  'pengganti: nama penerima + centang; foto sesudah/kamera dihapus total');
ok(ops.includes('.put("receiverName", receiverNameDraft.trim())') &&
   ops.includes('.put("workAccepted", true)'),
  'payload selesai mengirim receiverName + workAccepted');
ok(ops.includes('if (!workAcceptedDraft) problems.add("centang Pekerjaan diterima")'),
  'selesai terkunci sampai centang Pekerjaan diterima');

// ─── Langkah Barang|Checklist|Stok|Selesai ───
ok(ops.includes('listOf("Barang", "Checklist", "Stok", "Selesai")') &&
   ops.includes('when (formStep)'),
  'formulir 4 langkah Barang|Checklist|Stok|Selesai, satu tampil');
ok(ops.includes('box.addView(formStepTabs())') &&
   ops.includes('box.addView(formStepBottomNav())'),
  'tab langkah di atas, navigasi Kembali/Lanjut di bawah');
ok(ops.includes('"Lanjut: ${formStepNames[formStep + 1]} ›"') &&
   ops.includes('minHeight = (48 * resources.displayMetrics.density).toInt()'),
  'tombol Lanjut ringkas 48dp, tidak terlalu besar');
ok(ops.includes('val missing = formStepMissing(formStep)') &&
   ops.includes('toast("Belum lengkap: "'),
  'Lanjut memeriksa kelengkapan langkah, memberi tahu yang kurang');

// ─── Cap foto utuh + screenshot terbaca ───
ok(support.includes('private fun wrapLine(') &&
   support.includes('paint.measureText(rest) > maxWidth'),
  'cap foto word-wrap: teks utuh, tidak terpotong tepi');
ok(support.includes('fun burnWatermark(original: Bitmap, lines: List<String>, maxSide: Int = 1280)') &&
   support.includes('val scaled = scaleDown(original, maxSide)'),
  'cap selfie absensi maks 1280 sisi terpanjang (HP RAM kecil aman)');
ok(!ops.includes('previewImage') && !ops.includes('screenshotRow'),
  'pratinjau foto/screenshot formulir ikut dihapus (kode mati)');
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt']) {
  const src = read('android-app/app/src/main/java/net/gobes/billing/' + f);
  ok(src.includes('TechPhotoUtil.burnWatermark') &&
     support.includes('paint.measureText(rest) > maxWidth'),
    `cap selfie absensi utuh tidak terpotong: ${f.split('/').pop()}`);
}

// ─── Stok label satuan + GPS/timer simpel ───
ok(ops.includes('"Stok tersedia: $available $unit"') &&
   ops.includes('tv(unit, 13f'),
  'stok: label satuan jelas di nama dan di samping kotak jumlah');
ok(ops.includes('else -> "📡 GPS terkunci"') &&
   !ops.includes('GPS live terkirim ke admin selama bertugas'),
  'GPS simpel: terkunci / belum terkunci');
ok(ops.includes('"⏱️ Pengerjaan " + fmtDuration(now - workStart)'),
  'timer simpel: Pengerjaan <durasi>');

// ─── Server: tanda tangan opsional ───
ok(api.includes('input.receiverName || input.recipientName') &&
   api.includes('Centang "Pekerjaan diterima" wajib diisi'),
  'server menerima receiverName + workAccepted');
ok(!api.includes("throw techErr(400, 'Tanda tangan pelanggan wajib dikirim"),
  'server tidak lagi mewajibkan tanda tangan');
ok(api.includes('if (!workAccepted && !sigBuffer)'),
  'antrean aplikasi lama bertanda tangan tetap diterima');
ok(api.includes('receiver_name = ?, work_accepted = ?, work_accepted_at = ?') &&
   dbjs.includes("addColumnIfMissing('tickets', 'receiver_name'") &&
   dbjs.includes("addColumnIfMissing('tickets', 'work_accepted'"),
  'nama penerima + status diterima tersimpan (kolom aditif)');

console.log(`\n${n} pemeriksaan lulus: formulir teknisi tanpa tanda tangan.`);
