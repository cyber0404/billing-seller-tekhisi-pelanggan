'use strict';
// Audit APK v178 (Imam 2026-12-27, pembayaran dikecualikan):
// 1 kasir bypass absen lewat notifikasi/Cindy, 2 teknisi tema/
// tulisan/update manual, 3 dialog update gagal tampil tetap
// disembunyikan 24 jam, 4 mic Cindy kasir/seller hilang sesudah
// ganti tema, 5 status absen kasir hilang saat layar dibuat
// ulang, 6 preset server belum tersimpan tanpa tulisan jelas.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
// 1. Gerbang kasir di notifikasi, dashboard intent, Cindy, Back.
ok(main.includes('role == SessionManager.PORTAL_CASHIER &&\n                !(cashierCheckedIn'),
  'notifikasi kasir digerbang absen');
ok(main.includes('route != "attendance") {\n                pendingDeepRoute = route'),
  'route notifikasi kasir disimpan untuk diputar ulang');
ok(main.includes('guardAttendanceForVoice()'),
  'mic Cindy memakai gerbang gabungan');
ok(main.includes('guardTechAttendance() && guardCashierAttendance()'),
  'gerbang Cindy teknisi + kasir');
ok(!/fab\.setOnClickListener \{\s*\n\s*if \(guardTechAttendance\(\)\)/.test(main),
  'mic tidak lagi hanya gerbang teknisi');
ok(main.includes('sess.isCashier() ->\n                                if (guardCashierAttendance())'),
  'Back dari Cindy kasir digerbang');
ok(main.includes('role == SessionManager.PORTAL_CASHIER &&\n                guardCashierAttendance())'),
  'intent dashboard kasir digerbang');
// 4. Satu aturan mic untuk semua jalan (ganti tema tidak menghilangkan).
ok(main.includes('val voiceAllowed = voiceAllowedNow()'),
  'setupTopBar memakai voiceAllowedNow');
ok(!main.includes('val voiceAllowed = session.isAdmin() || session.isTech()'),
  'aturan mic lama admin/teknisi saja hilang');
ok(main.includes('voiceAllowedNow() &&\n                    !micHiddenForCurrentFragment()'),
  'mic muncul lagi sesudah scroll hanya bila peran boleh');
// 5. Status absen kasir tersimpan + tanggal WIB + generasi.
ok(main.includes('outState.putBoolean("cashier_checked_in", cashierCheckedIn)'),
  'status absen kasir disimpan');
ok(main.includes('savedInstanceState.getBoolean("cashier_checked_in", false)'),
  'status absen kasir dipulihkan');
ok(main.includes('cashierVerifiedDate != todayWib()'),
  'status pulihan hanya hari WIB sama');
ok(main.includes('checkCashierAttendance(navigateHomeIfCheckedIn = false)'),
  'recreate verifikasi tanpa mengganti layar');
ok(main.includes('cashierGateGeneration'),
  'generasi gerbang kasir anti hasil cek lama');

// 2. Teknisi: tombol Pengaturan jelas di Dasbor SPK -> Profil
// (tema, tulisan, cek update manual ada di ProfileFragment).
const techHome = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
const techLayout = read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
const profile = read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt');
ok(techLayout.includes('@+id/btn_tech_settings'), 'tombol pengaturan teknisi ada');
ok(techLayout.includes('Tema, Tulisan, Update'), 'label tombol menyebut tema/tulisan/update');
ok(techHome.includes('binding.btnTechSettings.setOnClickListener'),
  'tombol pengaturan teknisi berfungsi');
ok(profile.includes('ThemeManager.buildPicker'), 'profil punya pemilih tema+tulisan');
ok(profile.includes('AppUpdateHelper.checkForUpdate(act, showToastIfLatest = true)'),
  'profil punya cek update manual');

// 3. Dialog update: shown hanya dicatat di onShow (sideload+play).
for (const variant of ['sideload', 'play']) {
  const helper = read(`android-app/app/src/${variant}/java/net/gobes/billing/util/AppUpdateHelper.kt`);
  const onShow = helper.indexOf('setOnShowListener');
  const shownWrite = helper.indexOf('putInt("shown_code"');
  ok(onShow >= 0 && shownWrite > onShow,
    variant + ': shown_code ditulis sesudah onShow');
  ok(helper.includes('Dialog pembaruan gagal tampil'),
    variant + ': gagal tampil diberitahu jujur (manual)');
  ok(helper.includes('shownOk = dlg.isShowing'),
    variant + ': keberhasilan tampil diverifikasi');
}

// 6. Preset server: status belum tersimpan tertulis di layar.
const server = read('android-app/app/src/main/java/net/gobes/billing/ui/server/ServerConfigActivity.kt');
const serverLayout = read('android-app/app/src/main/res/layout/activity_server_config.xml');
ok(serverLayout.includes('@+id/tv_unsaved_status'), 'label status tersimpan ada');
ok(server.includes('BELUM TERSIMPAN'), 'tulisan belum tersimpan jelas');
ok(server.includes('updateUnsavedStatus()'), 'status diperbarui tiap perubahan');
ok(server.includes('addTextChangedListener'), 'ketik manual memperbarui status');
ok(server.includes('Simpan Perubahan (belum tersimpan)'),
  'tombol simpan ikut menandai belum tersimpan');

// 7. Teknisi: menu kerja tidak terbuka sebelum check-in foto
// (Imam 2026-12-27), tombol foto/absen tidak mati diam.
ok(main.includes('Satu pintu gerbang teknisi'), 'gerbang teknisi satu pintu navigasi');
ok(main.includes('fragment is TechHomeFragment'), 'layar kerja teknisi digerbang pusat');
ok(main.includes('forcedAttendance'), 'restore layar tugas dipaksa ke absensi');
ok(main.includes('techVerifiedDate != todayWib()'), 'status absen teknisi pulihan hanya hari sama');
ok(main.includes('sess.isTech() ->\n                                if (guardTechAttendance())'),
  'Back Cindy teknisi digerbang');
const techAtt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
ok(techAtt.includes('btnCapturePhoto?.isEnabled = !submitting'),
  'tombol foto teknisi tidak mati diam');
ok(techAtt.includes('btn.isEnabled = !submitting'),
  'tombol absen teknisi selalu bisa diketuk untuk sebab pasti');
ok(techAtt.includes('Ambil Foto Dulu untuk Absen Masuk'),
  'label absen menyebut foto yang kurang');
ok(techAtt.includes('GPS Belum Sah — Ketuk untuk Periksa GPS'),
  'label absen menyebut GPS yang kurang');
ok(techAtt.includes('Kamera dibuka sekarang'), 'absen tanpa foto membuka kamera');
ok(techAtt.includes('if (getCurrentLocation() == null) requestFreshFix()'),
  'GPS segar dicari otomatis saat absensi dibuka');
const face = read('android-app/app/src/main/java/net/gobes/billing/util/FaceGuard.kt');
ok(face.includes('conf < 0.30f') && face.includes('count > 1'),
  'wajah tepat satu, ambang tidak terlalu ketat');

// Versi naik dari v178 (code 60).
const gradle = read('android-app/app/build.gradle.kts');
ok(/versionCode = 61/.test(gradle), 'versionCode 61');
ok(/versionName = "1\.7\.9"/.test(gradle), 'versionName 1.7.9');
console.log(`apk-audit-20261227: ${n} pemeriksaan lulus`);
