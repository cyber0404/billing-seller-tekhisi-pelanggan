'use strict';
/**
 * Regresi APK teknisi sederhana (permintaan Imam 2026-12-21):
 * tombol besar, satu layar satu tugas, langkah berurutan.
 * - Beranda: 3 tombol raksasa 72dp berurutan 1 Absensi, 2 Tugas Saya,
 *   3 Kerjakan Tugas; menu lain lebih kecil di bawahnya.
 * - Teknisi Lengkap: mode langkah 1-2-3-4, hanya satu langkah tampil,
 *   navigasi besar atas+bawah, pilih tugas langsung pindah Langkah 2,
 *   mode Lihat Semua tetap tersedia (tidak ada fitur yang hilang).
 * - Semua tombol/input/checkbox teknisi target sentuh besar (>=56dp).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const homeXml = read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
const homeKt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
const taskXml = read('android-app/app/src/main/res/layout/item_tech_task.xml');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const attendance = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
const monitor = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');

// ─── Beranda: 3 tombol raksasa berurutan ───
const iAbsen = homeXml.indexOf('@+id/btn_tech_attendance');
const iTugas = homeXml.indexOf('@+id/btn_tech_my_tasks');
const iKerja = homeXml.indexOf('@+id/btn_tech_ops');
const iLain = homeXml.indexOf('Menu lain (jarang dipakai)');
ok(iAbsen > 0 && iAbsen < iTugas && iTugas < iKerja && iKerja < iLain,
  'beranda berurutan: 1 Absensi, 2 Tugas Saya, 3 Kerjakan Tugas, baru menu lain');
// v155+: tombol ringkas 54dp (tetap di atas standar sentuh 48dp).
ok((homeXml.match(/android:layout_height="54dp"/g) || []).length >= 3,
  'tiga tombol utama beranda setinggi 54dp (>=48dp)');
ok(homeXml.includes('1️⃣  ABSENSI DULU') && homeXml.includes('2️⃣  LIHAT TUGAS SAYA') &&
   homeXml.includes('3️⃣  KERJAKAN TUGAS'),
  'tombol utama bernomor urut dan berbahasa sederhana');
ok(homeKt.includes('binding.btnTechMyTasks.setOnClickListener') &&
   homeKt.includes('currentFilterMode = 0'),
  'tombol Tugas Saya tersambung ke daftar Tugas Saya');
ok(!/android:layout_height="(?:[0-3]\d|4[0-7])dp"/.test(
     homeXml.replace(/android:layout_height="1dp"/g, '')),
  'tidak ada tombol/input beranda di bawah 48dp');

// ─── Kartu tugas: aksi utama paling besar ───
ok(taskXml.includes('@+id/btn_task_action') && taskXml.includes('android:layout_height="68dp"'),
  'tombol aksi utama kartu tugas 68dp');
ok((taskXml.match(/android:layout_height="56dp"/g) || []).length >= 3,
  'tombol Chat WA/Telepon WA/Rute kartu tugas 56dp');

// ─── Teknisi Lengkap: mode langkah ───
ok(ops.includes('"1️⃣ LANGKAH 1 — Pilih Tugas"') &&
   ops.includes('"2️⃣ LANGKAH 2 — Kerjakan Tugas"') &&
   ops.includes('"3️⃣ LANGKAH 3 — Cek Teknis"') &&
   ops.includes('"4️⃣ LANGKAH 4 — Stok, Chat & Laporan"'),
  'empat langkah berurutan bernama sederhana');
ok(ops.includes('box.visibility = if (showAllSteps || index == currentStep) View.VISIBLE else View.GONE'),
  'hanya satu langkah tampil pada satu waktu');
ok(ops.includes('buildStepNav(top = true)') && ops.includes('buildStepNav(top = false)'),
  'navigasi langkah ada di atas dan di bawah');
ok(ops.includes('"Langkah ${currentStep + 1} dari ${stepBoxes.size}: ${stepNames[currentStep]}"'),
  'judul menunjukkan posisi langkah saat ini');
ok(ops.includes('Lihat Semua Sekaligus') && ops.includes('Kembali ke Mode Langkah'),
  'mode Lihat Semua tetap ada, tidak ada fitur yang disembunyikan permanen');
ok((ops.match(/showStep\(1\)/g) || []).length >= 2,
  'pilih tugas/pelanggan langsung pindah ke Langkah 2');
ok(ops.includes('btn("⬅️ Ke Langkah 1: Pilih Tugas"'),
  'ruang kerja kosong memberi jalan kembali besar ke Langkah 1');
// Darurat tetap di luar langkah (selalu tampil, krusial).
ok(ops.indexOf('LAPOR DARURAT GANGGUAN MASSAL') < ops.indexOf('buildStepNav(top = true)'),
  'tombol darurat tetap paling atas, di luar mode langkah');

// ─── Tombol/input/checkbox besar dari helper pusat ───
ok(ops.includes('minHeight = (60 * resources.displayMetrics.density).toInt()') &&
   ops.includes('textSize = 15.5f'),
  'semua tombol Teknisi Lengkap minimum 60dp teks 15.5sp');
ok(ops.includes('textSize = 16f') && ops.includes('minHeight = (56 * resources.displayMetrics.density).toInt()'),
  'input 16sp dan checkbox SOP minimum 56dp');
ok(attendance.includes('(72 * resources.displayMetrics.density).toInt()') &&
   !attendance.includes('MATCH_PARENT, 110)'),
  'tombol absensi masuk/pulang 72dp, bukan 110px kecil');
ok(monitor.includes('dp(48)') && !monitor.includes('dp(44)'),
  'tombol monitoring minimal 48dp');

// ─── Sapu layout teknisi: tidak ada Button/EditText kecil ───
const layoutDir = path.join(root, 'android-app/app/src/main/res/layout');
const techLayouts = fs.readdirSync(layoutDir)
  .filter(f => /^(fragment|item)_tech_.*\.xml$/.test(f));
let small = [];
for (const f of techLayouts) {
  const xml = fs.readFileSync(path.join(layoutDir, f), 'utf8');
  for (const m of xml.matchAll(/<(?:Button|EditText)\b[^>]*?\/>/gs)) {
    const h = m[0].match(/android:layout_height="(\d+)dp"/);
    if (h && parseInt(h[1], 10) < 48) small.push(`${f}:${h[1]}dp`);
  }
}
ok(small.length === 0,
  `semua Button/EditText layout teknisi >=48dp (${techLayouts.length} layout${small.length ? ', kecil: ' + small.join(',') : ''})`);

console.log(`\n${n} pemeriksaan lulus: APK sederhana tombol besar langkah berurutan.`);
