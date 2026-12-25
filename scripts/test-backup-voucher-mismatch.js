#!/usr/bin/env node
'use strict';
/* Regresi: backup otomatis nonaktif/basi 132 jam (status, jadwal, Telegram
   tidak dipaksa) + paket voucher 7-Hari berdurasi 28 hari (ditandai di
   semua permukaan, harga/durasi/voucher aktif/pembayaran tidak diubah).
   Murni lokal: tanpa database, tanpa jaringan, tanpa kirim Telegram. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, name) { assert(cond, name); n++; console.log('ok -', name); }
function eq(actual, expected, name) {
  assert.strictEqual(actual, expected, `${name}: ${actual} !== ${expected}`);
  n++; console.log('ok -', name);
}

const backup = require('../utils/backupSchedule');
const voucher = require('../utils/mikhmonParser');

// ── Boolean pengaturan lama (string) tidak boleh terbaca terbalik ──
eq(backup.parseBooleanSetting('false', true), false, 'auto_backup "false" = nonaktif');
eq(backup.parseBooleanSetting('0', true), false, 'auto_backup "0" = nonaktif');
eq(backup.parseBooleanSetting(false, true), false, 'auto_backup false = nonaktif');
eq(backup.parseBooleanSetting(undefined, true), true, 'auto_backup belum diatur = aktif (bawaan)');
eq(backup.parseBooleanSetting('true', false), true, 'telegram "true" = aktif');
eq(backup.parseBooleanSetting('false', false), false, 'telegram "false" = nonaktif');
eq(backup.parseBooleanSetting(undefined, false), false, 'telegram belum diatur = nonaktif');

// ── Jadwal: validasi, label manusia, jadwal berikutnya WIB ──
ok(backup.isValidCronSchedule('0 2 * * *'), 'cron harian 02.00 valid');
ok(backup.isValidCronSchedule('30 3 * * 1'), 'cron mingguan valid');
ok(backup.isValidCronSchedule('*/15 * * * *'), 'cron langkah valid');
ok(!backup.isValidCronSchedule('99 2 * * *'), 'cron menit 99 ditolak');
ok(!backup.isValidCronSchedule('0 25 * * *'), 'cron jam 25 ditolak');
ok(!backup.isValidCronSchedule('besok pagi'), 'jadwal kata ditolak');
ok(!backup.isValidCronSchedule(''), 'jadwal kosong ditolak');
eq(backup.describeCronSchedule('0 2 * * *'), 'Setiap hari pukul 02.00', 'label jadwal harian');
eq(backup.describeCronSchedule('30 3 * * 1'), 'Setiap Senin pukul 03.30', 'label jadwal mingguan');
// 2026-12-21 17.00 WIB -> berikutnya 2026-12-22 02.00 WIB = 19.00 UTC hari sebelumnya
eq(backup.nextCronRun('0 2 * * *', 'Asia/Jakarta', new Date('2026-12-21T10:00:00Z')).toISOString(),
  '2026-12-21T19:00:00.000Z', 'jadwal berikutnya 02.00 WIB');
eq(backup.nextCronRun('0 2 * * *', 'Asia/Jakarta', new Date('2026-12-21T19:00:00Z')).toISOString(),
  '2026-12-22T19:00:00.000Z', 'tepat jam jadwal -> hari berikutnya');
eq(backup.nextCronRun('tidak valid', 'Asia/Jakarta'), null, 'jadwal invalid tidak mengarang waktu');

// ── Kesehatan backup: nonaktif + basi 132 jam = kritis, bukan aman ──
let health = backup.backupHealthStatus({ enabled: false, scheduled: false, ageHours: 132 });
eq(health.status, 'critical', 'nonaktif + basi 132 jam kritis');
ok(health.label.includes('nonaktif') && health.label.includes('132 jam'), 'label menyebut nonaktif + 132 jam');
eq(backup.backupHealthStatus({ enabled: false, scheduled: false, ageHours: 2 }).status,
  'warning', 'nonaktif tapi backup segar = peringatan');
eq(backup.backupHealthStatus({ enabled: true, scheduled: false, ageHours: 2 }).status,
  'critical', 'aktif tapi jadwal belum terpasang = kritis');
eq(backup.backupHealthStatus({ enabled: true, scheduled: true, ageHours: 132 }).status,
  'critical', 'terjadwal tapi basi 132 jam = kritis');
eq(backup.backupHealthStatus({ enabled: true, scheduled: true, ageHours: 30 }).status,
  'warning', 'umur 30 jam = mulai lama');
eq(backup.backupHealthStatus({ enabled: true, scheduled: true, ageHours: 5 }).status,
  'ok', 'aktif + terjadwal + segar = sehat');
eq(backup.backupHealthStatus({ enabled: true, scheduled: true, ageHours: null }).status,
  'critical', 'belum ada backup = kritis');

// ── Telegram: hanya ready bila aktif DAN terkonfigurasi ──
eq(backup.telegramBackupState({ telegram_enabled: false, telegram_bot_token: 'x', telegram_admin_id: '1' }).state,
  'disabled', 'telegram nonaktif walau token lama ada');
eq(backup.telegramBackupState({ telegram_enabled: 'false', telegram_bot_token: 'x', telegram_admin_id: '1' }).state,
  'disabled', 'telegram "false" tidak dikirim');
eq(backup.telegramBackupState({ telegram_enabled: true, telegram_bot_token: '', telegram_admin_id: '1' }).state,
  'not_configured', 'telegram aktif tanpa token = dilewati');
eq(backup.telegramBackupState({ telegram_enabled: true, telegram_bot_token: 'x', telegram_admin_id: '' }).state,
  'not_configured', 'telegram aktif tanpa admin ID = dilewati');
eq(backup.telegramBackupState({ telegram_enabled: true, telegram_bot_token: 'x', telegram_admin_id: '1' }).state,
  'ready', 'telegram aktif + lengkap = siap');
ok(backup.telegramBackupState({ telegram_enabled: false }).reason.includes('backup lokal singkat tetap jalan'),
  'alasan telegram nonaktif menegaskan backup lokal jalan');

// ── Layanan backup: gerbang Telegram + status jujur (statis) ──
const backupSvc = read('services/backupService.js');
ok(backupSvc.includes("telegram.state !== 'ready'"), 'backup terjadwal melewati Telegram bila tidak ready');
ok(backupSvc.includes("recordTelegramBackup(null, reason, 'skipped')"), 'lewat Telegram dicatat skipped, bukan gagal');
ok(!backupSvc.includes('sendAdminMessage'), 'gagal Telegram tidak memaksa pesan Telegram lain');
ok(backupSvc.includes('catchUp') && backupSvc.includes('skipTelegram: true'),
  'kejar ketertinggalan lokal saja, Telegram tidak dipaksa');
ok(backupSvc.includes('nextRunAt') && backupSvc.includes('healthLabel') && backupSvc.includes('telegramReason'),
  'status memuat jadwal berikutnya + kesehatan + alasan Telegram');
ok(backupSvc.includes('installedSchedule'), 'status membedakan pengaturan vs jadwal terpasang');
const telegramBot = read('services/telegramBot.js');
ok(/async function sendAdminDocument[\s\S]{0,400}if \(!telegramEnabled\(\)\) return false;/.test(telegramBot),
  'sendAdminDocument menolak saat Telegram nonaktif');
ok(telegramBot.includes('parseBooleanSetting'), 'bot Telegram membaca boolean string dengan benar');

// ── UI/status/jadwal backup ──
const backupView = read('views/admin/backup.ejs');
ok(backupView.includes('healthLabel') && backupView.includes('lastBackupAgeHours'),
  'halaman backup menampilkan kesehatan + umur jam');
ok(backupView.includes('/admin/backup/auto-enable'), 'halaman backup ada tombol aktifkan sekali klik');
ok(backupView.includes('nextRunAt') && backupView.includes('scheduleLabel'),
  'halaman backup menampilkan jadwal berikutnya yang terbaca manusia');
ok(backupView.includes('telegramReason'), 'halaman backup menjelaskan keadaan Telegram');
const settingsView = read('views/admin/settings.ejs');
ok(settingsView.includes('name="auto_backup_schedule"'), 'pengaturan bisa melihat/mengubah jadwal backup');
ok(settingsView.includes('Cadangan Otomatis ke Telegram (00.00)'), 'label pengaturan backup utama Telegram 00.00');
ok(!settingsView.includes('Perubahan jadwal berlaku sesudah aplikasi restart'),
  'hint restart usang dihapus');
const adminRoute = read('routes/adminPortal.js');
ok(adminRoute.includes("router.post('/backup/auto-enable'"), 'endpoint aktifkan backup otomatis ada');
ok(adminRoute.includes('Telegram tidak dikirim pada langkah ini'),
  'aktifkan + backup lokal tidak memaksa kirim Telegram');
ok(adminRoute.includes('isValidCronSchedule(wantedSchedule)'),
  'simpan pengaturan memvalidasi jadwal, invalid tidak menimpa jadwal lama');
ok(adminRoute.includes('settings.auto_backup_enabled = backupSvc.parseBooleanSetting'),
  'form pengaturan menormalkan boolean lama');
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes('Backup otomatis nonaktif, backup terakhir basi'),
  'notifikasi admin berbunyi juga saat nonaktif + basi');
const customerApi = read('routes/customerAPI.js');
ok(customerApi.includes('nonaktif_basi') && customerApi.includes('nextRunAt'),
  'API dashboard APK membedakan nonaktif+basi dan memuat jadwal berikutnya');
const example = JSON.parse(read('settings.example.json'));
eq(example.auto_backup_schedule, '0 0 * * *', 'contoh pengaturan memuat jadwal bawaan');

// ── Paket voucher 7-Hari berdurasi 28 hari ──
const mismatch = voucher.voucherNameDurationMismatch('7-Hari', '4w');
ok(mismatch, '7-Hari/4w terdeteksi mismatch');
eq(mismatch.expectedLabel, '7 hari', 'nama menjanjikan 7 hari');
eq(mismatch.actualLabel, '28 hari (4w)', 'durasi nyata 28 hari');
eq(voucher.voucherMismatchLabel('7-Hari', '4w'),
  'Nama paket menjanjikan 7 hari, masa aktif nyata 28 hari (4w)', 'label mismatch eksplisit');
eq(voucher.voucherNameDurationMismatch('7-Hari', '7d'), null, '7-Hari/7d cocok, tidak ditandai');
eq(voucher.voucherNameDurationMismatch('28-Hari', '4w'), null, '28-Hari/4w cocok, tidak ditandai');
eq(voucher.formatVoucherValidity('4w'), '28 hari (4w)', 'label durasi tidak menyembunyikan 28 hari');

// Ditandai di semua permukaan penawaran/pengelolaan, tanpa ubah data.
ok(read('views/public_voucher.ejs').includes('duration_mismatch')
  && read('views/public_voucher.ejs').includes('Masa aktif nyata'),
  'portal publik menandai mismatch + masa aktif nyata');
ok(read('routes/customerPortal.js').includes('duration_mismatch: voucherNameDurationMismatch(p.name, p.validity)'),
  'data portal publik membawa duration_mismatch');
ok(read('views/agent/dashboard.ejs').includes('duration_mismatch'),
  'dashboard seller menandai mismatch');
ok(read('services/agentService.js').includes('duration_mismatch: voucherNameDurationMismatch(mp.profile_name, mp.validity)'),
  'harga seller membawa duration_mismatch dari paket master');
ok(customerApi.includes('duration_mismatch: voucherNameDurationMismatch(v.profile_name, v.validity)'),
  'API seller APK membawa duration_mismatch');
ok(read('views/admin/vouchers_packages.ejs').includes('nama ${esc(p.duration_mismatch.expectedLabel)} ≠ nyata'),
  'daftar paket admin badge terbaca tanpa hover');
ok(read('views/admin/vouchers_packages.ejs').includes('checkDurationMismatch')
  && read('views/admin/vouchers_packages.ejs').includes('Tetap simpan paket apa adanya?'),
  'form paket admin peringatan langsung + konfirmasi simpan');
ok(read('views/admin/mikrotik.ejs').includes('duration_mismatch'),
  'profile hotspot MikroTik menandai mismatch');
ok(read('views/admin/agents.ejs').includes('duration_mismatch'),
  'harga seller di admin menandai mismatch');
ok(adminRoute.includes('duration_mismatch: durationMismatch, warning'),
  'simpan paket mengembalikan peringatan mismatch');
ok(adminRoute.includes('tidak diubah otomatis'),
  'simpan paket menegaskan tidak ada perubahan otomatis');
const anomaly = read('services/anomalyHealthService.js');
ok(anomaly.includes('voucherMismatchLabel') && anomaly.includes('Keputusan pemilik'),
  'anomali menyebut 7 vs 28 hari + keputusan pemilik');
ok(/Backup otomatis tetap Nonaktif sesuai pengaturan Imam/.test(anomaly) &&
   /tidak mengubahnya/.test(anomaly),
  'anomali backup menyebut nonaktif eksplisit + tidak diubah aplikasi');

// Perbaikan tidak menyentuh pembayaran / voucher aktif: tidak ada jalur
// baru yang menulis public_voucher_orders atau mengubah validity paket.
ok(!backupSvc.includes('public_voucher_orders'), 'perbaikan backup tidak menyentuh pembayaran voucher');
ok(!read('utils/mikhmonParser.js').includes('UPDATE '), 'penanda mismatch murni baca, tanpa tulis database');

console.log(`\n${n} pemeriksaan backup + voucher mismatch lulus`);
