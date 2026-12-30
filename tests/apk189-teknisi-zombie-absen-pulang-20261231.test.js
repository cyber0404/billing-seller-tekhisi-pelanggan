'use strict';
/* APK v189 TEKNISI SAJA (31 Des 2026, screenshot AYUNG 03.02).
   Sesi zombie sejak 23 Des: server status="zombie", APK v188
   tidak memuat "zombie" di daftar status sah -> unknown ->
   tombol Absen Masuk. Yang benar tombol merah Absen Pulang
   Sesi Kemarin. Gerbang absen wajib mengunci TIDAK dilonggarkan.
   Jalankan: node --test tests/apk189-teknisi-zombie-absen-pulang-20261231.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const att = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
const api = read('routes/customerAPI.js');

test('status zombie diterima APK, bukan jatuh unknown/Absen Masuk', () => {
  assert.match(att, /"none", "checked_in", "checked_out", "zombie"/);
  assert.match(att, /if \(zombieSession && status != "unknown"\) status = "zombie"/);
  // Cabang tombol: zombie masuk cabang checkout, bukan checkin.
  assert.match(att, /\(status == "unknown" && !zombieSession\)/);
  assert.match(att, /Absen Pulang Sesi Kemarin/);
  assert.match(att, /submitAttendance\("checkout"/);
});

test('banner tanggal sesi lama + selfie dipakai + lanjut absen masuk', () => {
  assert.match(att, /SESI " \+ lastKnownSessionDate/);
  assert.match(att, /Anda masih tercatat absen masuk sejak/);
  assert.match(att, /selfie yang sudah diambil dipakai/);
  assert.match(att, /Sesi lama tertutup; ambil selfie baru lalu Absen Masuk hari ini/);
});

test('zombie belum laporan: laporan tidak mengunci absen pulang', () => {
  assert.match(att, /checkoutRequiresDailyReport = if \(zombieSession\) false/);
  assert.match(att, /status == "checked_in" &&\s*\n?\s*dailyReportSubmitted != true/);
  assert.match(api, /checkoutRequiresDailyReport: !isAdmin && !session\.zombieSession/);
  assert.match(api, /!dailyReport && !sessionOut\.zombieSession/);
});

test('offline: cache zombie + tanggal sesi, tombol pulang tetap tampil', () => {
  assert.match(att, /cachedAttendanceStatus\(\): Triple<String, Boolean\?, String>/);
  assert.match(att, /zombieSession = status == "zombie"/);
  assert.match(att, /cachedSessionDate/);
});

test('gerbang kunci tidak dilonggarkan; checkin saat zombie ditolak jelas', () => {
  assert.match(main, /checkedInField && !tasksLocked && !zombie/);
  assert.match(att, /type == "checkin" && zombieSession/);
  assert.match(api, /status: session\.status,/);
});

test('keadaan lain utuh: checked_in laporan dulu, checked_out/none masuk', () => {
  assert.match(att, /Langkah 1: Kirim Laporan Kegiatan Dulu/);
  assert.match(att, /Selesai Tugas \/ Absen Pulang/);
  assert.match(att, /Absen Masuk Sekarang/);
  assert.match(att, /proofStatus == "none"/);
});

test('versi APK 1.8.9 code 71', () => {
  const gradle = read('android-app/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 71/);
  assert.match(gradle, /versionName = "1\.8\.9"/);
});
