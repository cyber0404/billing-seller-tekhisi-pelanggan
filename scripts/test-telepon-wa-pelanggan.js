'use strict';
/** Regresi tombol Telepon WA pelanggan satu klik di APK teknisi. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const helper = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/WhatsAppCall.kt');
const manifest = read('android-app/app/src/main/AndroidManifest.xml');
const home = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
const layout = read('android-app/app/src/main/res/layout/item_tech_task.xml');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const monitor = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');

// Normalisasi yang sama persis dengan aturan di helper Kotlin.
function normalize(raw) {
  let d = String(raw || '').replace(/[^0-9]/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return /^628[0-9]{7,11}$/.test(d) ? d : null;
}
ok(normalize('0812-3456-7890') === '6281234567890', 'nomor 08 dinormalisasi ke 628');
ok(normalize('+62 812 3456 7890') === '6281234567890', 'nomor +62 diterima');
ok(normalize('81234567890') === '6281234567890', 'nomor tanpa 0/62 diterima');
ok(normalize('-') === null && normalize('021123456') === null && normalize('0812') === null,
  'nomor kosong/telepon rumah/terlalu pendek ditolak');
ok(helper.includes('Regex("628[0-9]{7,11}")'), 'helper Kotlin memakai validasi nomor yang sama');

ok(helper.includes('vnd.com.whatsapp.voip.call') &&
   helper.includes('vnd.com.whatsapp.w4b.voip.call'),
  'panggilan langsung memakai baris voip.call WhatsApp biasa + Business');
ok(helper.includes('ContactsContract.Data.CONTENT_URI') &&
   helper.includes('data1.startsWith("$phone@")'),
  'kontak dicocokkan nomor utuh, bukan awalan nomor lain');
ok(helper.includes('Manifest.permission.READ_CONTACTS') &&
   helper.includes('Manifest.permission.CALL_PHONE'),
  'izin Kontak + Telepon diminta untuk jalur panggilan langsung');
ok(manifest.includes('android.permission.READ_CONTACTS') &&
   manifest.includes('android.permission.CALL_PHONE') &&
   manifest.includes('<package android:name="com.whatsapp" />') &&
   manifest.includes('<package android:name="com.whatsapp.w4b" />'),
  'manifest mendeklarasikan izin + paket WhatsApp');
ok(helper.includes('Buka chat saja') && helper.includes('https://wa.me/') &&
   helper.includes('ketuk ikon telepon di WhatsApp'),
  'tanpa izin/kontak: cadangan chat jujur, tidak diklaim panggilan berjalan');
ok(!helper.includes('wa.me/call/'),
  'tidak memakai wa.me/call yang khusus nomor bisnis Calling API');

ok(layout.includes('@+id/btn_task_whatsapp_call') && layout.includes('📞 Telepon WA') &&
   layout.includes('💬 Chat WA'),
  'kartu tugas beranda punya Chat WA dan Telepon WA terpisah');
ok(home.includes('onWhatsAppCallClick') && home.includes('btnTaskWhatsappCall') &&
   home.includes('whatsAppCallPermissionLauncher'),
  'beranda teknisi menyambungkan tombol Telepon WA + launcher izin');
ok((ops.match(/Telepon WA/g) || []).length >= 4 && ops.includes('callWhatsApp(task)') &&
   ops.includes('callWhatsApp(customer)') && ops.includes('callWhatsApp(contactTarget)'),
  'ruang kerja teknisi: daftar tugas, cari pelanggan, kontak terpilih, chat semua Telepon WA');
ok(!ops.includes('Intent.ACTION_DIAL'),
  'tombol telepon ruang kerja tidak lagi membuka dialer biasa');
ok(monitor.includes('📞 Telepon WA pelanggan') && monitor.includes('callWhatsApp(u)') &&
   monitor.includes('☎️ Telepon biasa pelanggan'),
  'monitoring teknisi punya Telepon WA, telepon biasa tetap cadangan');
for (const [name, src] of [['beranda', home], ['ruang kerja', ops], ['monitoring', monitor]]) {
  ok(src.includes('RequestMultiplePermissions') && src.includes('WhatsAppCall.onPermissionResult(this)'),
    `${name}: sesudah izin diberikan panggilan dilanjutkan otomatis`);
}

const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'scripts/test-telepon-wa-pelanggan.js'"),
  'tes Telepon WA terdaftar permanen updater');

console.log(`\n${n} pemeriksaan Telepon WA pelanggan lulus.`);
