'use strict';
/* APK v188 TEKNISI SAJA (31 Des 2026, screenshot AYUNG 00.44).
   1. Absensi tidak bisa di-skip: sesi kemarin belum pulang
      (zombie) tidak membuka SPK; chat/Cindy/web terkunci.
   2. Dasbor statistik "—": fallback www + sebab error jujur,
      area kosong = semua area, bukan error.
   3. Absen pulang: Langkah 1 form laporan di layar Absensi
      (termasuk tidak ada tugas), Langkah 2 selfie, satu toast.
   Jalankan: node --test tests/apk188-teknisi-absen-spk-20261231.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const api = read('routes/customerAPI.js');
const guard = require('../utils/techAudit32Guard');
const sop = require('../utils/techTaskSop');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
const att = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
const home = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const homeXml = read('android-app/app/src/main/res/layout/fragment_tech_home.xml');

test('server attendance/today: status sesi menimpa status baris zombie', () => {
  assert.match(api, /status: session\.status,/);
  assert.doesNotMatch(api, /\.\.\.\(today \|\| \{ status: 'none' \}\)/);
});

test('APK gerbang: checkedIn ketat DAN tidak terkunci DAN bukan zombie', () => {
  assert.match(main, /checkedInField && !tasksLocked && !zombie/);
  assert.match(main, /fun techGateOpen\(\)/);
  assert.match(main, /default-deny: portal teknisi hanya Absensi/);
  assert.doesNotMatch(main,
    /strictBoolean\(data, "checkedIn"\) == true\) \|\|/);
});

test('gerbang server: chat terkunci, laporan sesi bebas gerbang global', () => {
  const gate = (p, m = 'GET') => guard.techPathGate(p, m);
  // Bentuk hasil: {authOnly} bebas absen / {gated} wajib absen.
  const isExempt = (p, m) => {
    const r = gate(p, m);
    return r && (r.authOnly === true || r.exempt === true ||
      r.attendanceExempt === true);
  };
  assert.equal(isExempt('/app/tech/chat'), false);
  assert.equal(isExempt('/app/tech/chat', 'POST'), false);
  assert.equal(isExempt('/app/tech/chat-templates'), false);
  assert.equal(isExempt('/app/tech/tickets/9/customer-chat'), false);
  assert.equal(isExempt('/app/tech/dashboard'), false);
  assert.equal(isExempt('/app/tech/daily-report', 'POST'), true);
  assert.equal(isExempt('/app/tech/emergency', 'POST'), true);
  assert.equal(isExempt('/app/tech/sync', 'POST'), true);
});

test('laporan harian hanya sesi absen hari ini / zombie', () => {
  assert.match(api, /function assertTechCanDailyReport/);
  assert.match(api, /session\.checkedIn \|\| session\.zombieSession/);
  assert.match(api, /type === 'daily_report'/);
  // Chat sync tidak lagi bebas absen.
  assert.doesNotMatch(api,
    /SYNC_ATTENDANCE_EXEMPT[\s\S]{0,200}'chat_message'/);
});

test('Cindy + web teknisi terkunci sebelum absen', () => {
  const portal = read('routes/adminPortal.js');
  assert.match(portal, /requireTechVoiceCheckedIn/);
  const web = read('routes/techPortal.js');
  assert.doesNotMatch(web, /pathOnly === '\/chat'/);
  assert.doesNotMatch(web, /pathOnly === '\/monitoring'/);
  assert.match(web, /!dailyReport && !sessionOut\.zombieSession/);
});

test('layar Absensi: Langkah 1 laporan ada + tidak ada tugas + Langkah 2 selfie', () => {
  assert.match(att, /Langkah 1 — Laporan Kegiatan \(SPK Harian\)/);
  assert.match(att, /Tidak Ada Tugas Hari Ini — Kirim Laporan Kosong/);
  assert.match(att, /Kirim Laporan Kegiatan \(Langkah 1\)/);
  assert.match(att, /dailyReportQueued\(\)/);
  assert.match(att, /checkoutRequiresDailyReport/);
  assert.match(att, /BELUM ABSEN PULANG — TUGAS TERKUNCI/);
  assert.match(att, /Muat Ulang Status Absensi & Laporan/);
  assert.doesNotMatch(att, /Kirim laporan kegiatan hari ini dulu di SPK Tugas/);
  // Laporan dicek sebelum selfie di submit (satu toast jujur).
  const submit = att.slice(att.indexOf('private fun submitAttendance'));
  assert.ok(submit.indexOf('Langkah 1 dulu') <
    submit.indexOf('Kamera dibuka sekarang'));
});

test('dasbor: fallback www GET, error jujur, area kosong semua area', () => {
  assert.match(home, /WwwFallback\s*\n?\s*\.interceptor \{ req -> req\.method == "GET" \}/);
  assert.match(home, /ATTENDANCE/);
  assert.match(home, /Server tidak terjangkau/);
  assert.match(home, /belum diatur — semua area/);
  assert.match(homeXml, /LAPORAN HARIAN \(SPK\)/);
  assert.match(home, /open_section", "daily"/);
  assert.match(ops, /open_section"\) == "daily"/);
});

test('tiket pool tidak bisa langsung selesai; batal tampil; selesai read-only', () => {
  const svc = read('services/techService.js');
  assert.match(svc, /Ambil tiket ini dulu dari antrean/);
  assert.match(svc, /statusInSql46\('t\.status', \['cancelled'\]\)/);
  assert.match(ops, /TUGAS SUDAH SELESAI/);
});

test('definisi umum/keluhan satu: berpelanggan keluhan, tanpa pelanggan umum', () => {
  assert.equal(sop.isConsumerTicket(
    { customer_id: 5, category: 'perbaikan' }), true);
  assert.equal(sop.isConsumerTicket(
    { customer_id: 5, category: 'kunjungan' }), true);
  assert.equal(sop.isConsumerTicket(
    { customer_id: null, category: 'keluhan' }), false);
  assert.equal(sop.isConsumerTicket(
    { customer_id: 5, category: 'umum' }), false);
});

test('logout teknisi alamat penuh; versi APK minimal 1.8.8 code 70', () => {
  const session = read(
    'android-app/app/src/main/java/net/gobes/billing/data/pref/SessionManager.kt');
  assert.match(session, /\/api\/customer\/app\/tech\/logout/);
  const gradle = read('android-app/app/build.gradle.kts');
  const vc = Number((gradle.match(/versionCode = (\d+)/) || [])[1]);
  assert.ok(vc >= 70, 'versionCode >= 70');
});
