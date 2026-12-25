#!/usr/bin/env node
'use strict';
/**
 * Tes fixture/statis audit putaran 12 TEKNISI/ABSEN/NOTIFIKASI/
 * WEBVIEW/PETA/CINDY. Server cookie diuji fungsional; Kotlin
 * diperiksa statis (tanpa build sesuai tugas).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const has = (rel, needle, label) => {
  assert.ok(read(rel).includes(needle), `${label}: tidak ditemukan ${needle} di ${rel}`);
};
const K = 'android-app/app/src/main/java/net/gobes/billing/';

// --- 16 cookie Secure LAN (fungsional) ---
const cookie = require(path.join(root, 'utils/appMapCookie.js'));
const lan = cookie.appMapCookieDecision(
  { headers: { host: '192.168.4.53:3001' }, socket: { remoteAddress: '192.168.4.10' } },
  { forceSecure: true });
assert.strictEqual(lan.secure, false, 'LAN HTTP + cookie_secure tidak boleh Secure');
assert.match(lan.reason, /LAN/, 'alasan LAN jelas');
const pubFwd = cookie.appMapCookieDecision(
  { headers: { host: 'www.gobes.my.id', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '8.8.8.8' } }, {});
assert.strictEqual(pubFwd.secure, false, 'forwarded dari peer publik tidak dipercaya');
const localFwd = cookie.appMapCookieDecision(
  { headers: { host: 'www.gobes.my.id', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '127.0.0.1' } }, {});
assert.strictEqual(localFwd.secure, true, 'forwarded dari loopback = HTTPS nyata');
const pubHttp = cookie.appMapCookieDecision(
  { headers: { host: 'www.gobes.my.id' }, socket: { remoteAddress: '8.8.8.8' } },
  { forceSecure: true });
assert.strictEqual(pubHttp.secure, true, 'publik HTTP + cookie_secure tetap Secure');

// --- 1 deferredQuiet server + APK senyap/ringkasan ---
has('services/adminNotifyService.js', 'deferredQuiet', 'server deferred');
has('services/adminNotifyService.js', 'originalCreatedTs', 'waktu asli');
has('services/adminNotifyService.js', 'heldUntil', 'heldUntil');
has('services/adminNotifyService.js', 'monitorEventId', 'monitor id');
has(K + 'service/AdminNotifyPoller.kt', 'isDeferredEvent', 'APK deferred');
has(K + 'service/AdminNotifyPoller.kt', 'showMorningSummary', 'ringkasan pagi');
has(K + 'service/AdminNotifyPoller.kt', 'morningSummaryClaimKey', 'ringkasan pagi klaim anti-dobel');
has(K + 'service/AdminNotifyPoller.kt', 'claimSound(context, trayKey', 'ringkasan pagi tepat sekali');
has(K + 'service/AdminNotifyPoller.kt', 'held_trimmed_count', 'held terpotong disebut');
has(K + 'service/TechMonitorPoller.kt', 'held_trimmed_count', 'monitor held terpotong');

// --- 2 kritis teknisi belum absen satu jalur ---
has(K + 'service/AdminNotifyPoller.kt', '"mass_offline", "router_down", "pon_full"', 'kritis teknisi');
has(K + 'service/TechMonitorPoller.kt', 'AdminNotifyPoller.pollOnceNow', '403 tidak diam');

// --- 3 baseline terbaru ---
has('services/techMonitoringService.js', "opts.order === 'latest'", 'server latest');
has(K + 'service/TechMonitorPoller.kt', 'afterId=0&limit=1', 'client baseline minta latest');
has(K + 'service/TechMonitorPoller.kt', 'strictCount(json, "latestEventId")', 'client latest ketat');
has(K + 'service/TechMonitorPoller.kt', 'if (afterId < 0)', 'client baseline pertama diam');

// --- 4 klaim suara bersama ---
has(K + 'service/NotificationPolicy.kt', 'fun incidentVoiceKey', 'kunci insiden');
has(K + 'service/AdminNotifyPoller.kt', 'incidentVoiceKey(speech)', 'admin klaim');
has(K + 'service/SoundboxPoller.kt', 'incidentVoiceKey(it.speech)', 'soundbox klaim');
has(K + 'service/SoundboxPoller.kt', 'voice:emergency-group:', 'grup darurat');
has('services/securityWatchdogService.js', 'incidentKey: dedupeKey', 'server incidentKey');
has('services/outageWatchdogService.js', 'incidentKey', 'outage incidentKey');

// --- 5/17/23 bridge peta ---
const bridge = read('views/admin/partials/app_map_bridge.ejs');
assert.ok(bridge.includes('/api/customer/app/map/ap-voucher/summary'), 'summary scope peta');
assert.ok(bridge.includes("u.pathname.indexOf('/admin/') === 0") &&
  bridge.includes("a.style.display = 'none'") &&
  bridge.includes("a.removeAttribute('href')"),
  'link admin disembunyikan (parse URL + href dicabut)');
assert.ok(bridge.includes('rewriteRuns > 60'), 'observer dibatasi');
assert.ok(bridge.includes('180'), 'observer debounce');
has(K + 'ui/map/NetworkMapFragment.kt', 'Memuat ulang peta', 'refresh reload jujur');
has(K + 'ui/main/MainActivity.kt', 'WebViewDownloads.handle', 'unduhan lewat WebViewDownloads');
has(K + 'ui/main/MainActivity.kt', 'Halaman gagal dimuat', 'error Indonesia');

// --- 6/10/22/24 absensi ---
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt']) {
  has(K + f, 'restoreSelfieAsync', f + ' restore IO');
  has(K + f, 'Memulihkan foto selfie', f + ' placeholder');
  has(K + f, 'fetchStatusProof', f + ' bukti echo');
  has(K + f, 'echoStatus.isBlank() && fetchStatusProof', f + ' toast sesudah bukti');
  has(K + f, 'gpsAgeMs', f + ' umur GPS');
  has(K + f, 'gpsAccuracyM', f + ' akurasi GPS');
}
has(K + 'ui/admin/CashierAttendanceFragment.kt', 'cashier_attendance_selfie', 'persist kasir');
has(K + 'ui/collector/CollectorAttendanceFragment.kt', 'collector_attendance_selfie', 'persist kolektor');
has(K + 'ui/collector/CollectorAttendanceFragment.kt', 'currentCollectorId > 0', 'kunci capture kolektor');
has(K + 'ui/tech/TechAttendanceFragment.kt', 'dailyReportSubmitted', 'laporan harian');
has(K + 'ui/tech/TechAttendanceFragment.kt', 'Foto selfie kedaluwarsa', 'kedaluwarsa');

// --- 7/8/9/22 antrean ---
has(K + 'ui/tech/TechOpsSupport.kt', 'corrupt_queue', 'JSON rusak tampil');
has(K + 'ui/tech/TechOpsSupport.kt', '_corrupt_backup_', 'salinan rusak unik');
has(K + 'ui/tech/TechOpsSupport.kt', 'accountScopeKey()', 'saveQueue scope akun');
has(K + 'ui/tech/TechOpsSupport.kt', 'queueKey(scope)', 'saveQueue kunci per scope');
has(K + 'ui/tech/TechOpsSupport.kt', '.commit()', 'saveQueue commit');
has(K + 'ui/tech/TechOpsSupport.kt', 'GAGAL disimpan di HP', 'pesan jujur');
has(K + 'ui/tech/TechOpsSupport.kt', 'files[$fileHash]', 'dedupe hash berkas');
has(K + 'ui/tech/TechOpsSupport.kt', 'ORIENTATION_TRANSPOSE', 'EXIF 5');
has(K + 'ui/tech/TechOpsSupport.kt', 'ORIENTATION_TRANSVERSE', 'EXIF 7');
has(K + 'ui/tech/TechOpsFragment.kt', 'put("noGoods"', 'noGoods eksplisit');
has(K + 'ui/tech/TechOpsFragment.kt', 'angka bulat positif', 'qty bulat positif');
has(K + 'service/NotificationSyncWorker.kt', 'syncQueue', 'job sync antrean');
has(K + 'service/NotificationForegroundService.kt', 'gobes-queue-sync', 'FGS sync antrean');

// --- 11 GPS ---
has(K + 'util/GpsGuard.kt', 'FUTURE_TOLERANCE_MS', 'GPS masa depan');
has(K + 'util/GpsGuard.kt', 'lokasi presisi', 'coarse diarahkan presisi');

// --- 12/13 WebView ---
has(K + 'ui/main/MainActivity.kt', 'onRenderProcessGone', 'main renderer gone');
has(K + 'ui/map/NetworkMapFragment.kt', 'recreateMapWebView', 'peta renderer gone');
has(K + 'ui/tech/TechTvActivity.kt', 'onRenderProcessGone', 'TV renderer gone');
has(K + 'util/WebViewPolicy.kt', 'interceptAction', 'intercept skema luar');

// --- 14/15 Cindy ---
has(K + 'ui/admin/AdminVoiceAssistantFragment.kt', 'wakeTimeoutRunnable', 'wake timeout');
has(K + 'ui/admin/AdminVoiceAssistantFragment.kt', '12_000L', 'timeout 12 dtk');
has(K + 'ui/admin/AdminVoiceAssistantFragment.kt', 'wakeRestartCount > 20', 'batas restart');
has(K + 'ui/admin/AdminVoiceAssistantFragment.kt', 'questionActive', 'satu pertanyaan');
has(K + 'ui/main/MainActivity.kt', 'prevTabWasNative', 'back Cindy prev tab');

// --- 18/19/20/21 tepat-sekali/channel/job/widget/sanitasi ---
has(K + 'service/AdminNotifyPoller.kt', 'claimDedupe', 'dedupe sesudah riwayat');
has(K + 'service/NotificationPolicy.kt', 'criticalSilentChannelId', 'channel generasi DND');
has(K + 'service/NotificationPolicy.kt', 'critical_silent_generation', 'generasi tersimpan');
has(K + 'service/NotificationSyncWorker.kt', 'getPendingJob(JOB_ID)', 'job tidak reset');
has(K + 'widget/TechMonitorWidgetProvider.kt', 'Monitoring belum tersedia', 'widget 403/role');
has(K + 'service/NotificationPolicy.kt', 'fun protect(pattern: Regex', 'sanitasi lindungi HP/tanggal');

// --- 25 AdminTickets ---
has(K + 'ui/admin/AdminTicketsFragment.kt', 'formatTanggalId', 'tanggal Indonesia');
has(K + 'ui/admin/AdminTicketsFragment.kt', 'dpPx(420)', 'dialog dp');
has(K + 'ui/admin/AdminTicketsFragment.kt', 'totalCount', 'meta total');
has(K + 'ui/admin/AdminTicketsFragment.kt', 'Menampilkan ${allTickets.size} dari $total', 'total tampil');

console.log('OK audit putaran 12 teknisi: cookie fungsional + statis Android/server lulus');
