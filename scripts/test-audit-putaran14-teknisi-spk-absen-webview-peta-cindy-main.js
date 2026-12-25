'use strict';
/* Audit putaran 14 SPK/Absen/WebView/Peta/Cindy/Main.
   Fungsional server murni + statis Kotlin/EJS (tanpa build). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; }
function has(file, needle, msg) { ok(read(file).includes(needle), msg + ' [' + needle + ']'); }
function lacks(file, needle, msg) { ok(!read(file).includes(needle), msg + ' tanpa [' + needle + ']'); }
const throwsOk = fn => { try { fn(); return false; } catch (_) { return true; } };

const rules = require('../utils/attendanceRules');
const selfie = require('../utils/attendanceSelfie');
const money = require('../utils/moneyRolePolicy');
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// GPS strict + kontrak marker
ok(rules.validateAttendanceGps({ lat: -6.2, lng: 106.8, isMock: false }).lat === -6.2, 'GPS sah');
ok(throwsOk(() => rules.validateAttendanceGps({ lat: [1], lng: 106, isMock: false })), 'lat array ditolak');
ok(throwsOk(() => rules.validateAttendanceGps({ lat: -6, lng: 106, isMock: 'maybe' })), 'mock asing ditolak');
ok(throwsOk(() => rules.validateAttendanceGps({ lat: -6, lng: 106, isMock: false, attendanceClientVersion: 'x' })), 'marker rusak ditolak');
ok(throwsOk(() => rules.validateAttendanceGps({ lat: -6, lng: 106, isMock: false, attendanceClientVersion: 2 })), 'v2 tanpa meta ditolak');
ok(rules.validateAttendanceGps({ lat: -6, lng: 106, isMock: false, attendanceClientVersion: 2, gpsAgeMs: 1000, gpsAccuracyM: 5 }).lng === 106, 'v2 meta sah');
ok(selfie.parseCapturedAt('2026-12-24T10:00:00+99:99') === null, 'offset mustahil ditolak');
ok(selfie.parseCapturedAt(1.5) === null, 'capturedAt pecahan ditolak');

// Cindy dedupe scope akun
const a1 = money.claimAiQuestion({ clientRequestId: 'x14', scope: 'admin:1', question: 'halo' });
ok(a1.state === 'new', 'dedupe baru');
const a2 = money.claimAiQuestion({ clientRequestId: 'x14', scope: 'tech:2', question: 'halo' });
ok(a2.state === 'new', 'ID sama akun lain bukan conflict');
const a3 = money.claimAiQuestion({ clientRequestId: 'x14', scope: 'admin:1', question: 'beda' });
ok(a3.state === 'conflict', 'scope sama pertanyaan beda conflict');
a1.fail(); a2.fail();

// Server statis
has('routes/customerAPI.js', 'VOUCHER_ROUTER_CONFIRM_REQUIRED', 'batch 409 terstruktur');
has('routes/customerAPI.js', 'confirmPppoeRouterForRouterId', 'konfirmasi terikat router');
has('routes/customerAPI.js', 'payload_fingerprint', 'sync fingerprint');
has('config/database.js', 'uq_attendance_one_open_employee', 'unik record terbuka');
has('services/attendanceService.js', "check_out_time IS NULL", 'checkout bersyarat');
has('routes/adminPortal.js', 'voice_service', 'token voice bukan admin');
has('routes/adminPortal.js', "router.post('/api/voice-assistant/tts'", 'TTS POST');
has('views/admin/partials/app_map_bridge.ejs', "duplex:'half'", 'bridge stream duplex');
has('routes/customerAPI.js', "/app/tech/olts", 'OLT teknisi allowlist');
has('routes/customerAPI.js', "/app/tech/mikrotik/routers", 'router teknisi allowlist');

// Android statis per kelompok
for (const f of ['ui/tech/TechOpsFragment.kt','ui/tech/TechOpsSupport.kt','ui/tech/TechMonitorFragment.kt','ui/tech/TechTr069Fragment.kt'])
  lacks(KT + f, 'optString', 'optString bersih ' + f);
has(KT+'ui/tech/TechOpsSupport.kt', 'corrupt_queue', 'antrean korup dipertahankan');
has(KT+'ui/tech/TechOpsSupport.kt', 'fd.sync()', 'enqueue fsync');
has(KT+'ui/tech/TechOpsFragment.kt', 'PRIORITAS BELUM TERBACA', 'prioritas asing jujur');
has(KT+'util/GpsGuard.kt', 'Titik sah TERBAIK', 'GPS titik terbaik');
for (const f of ['ui/tech/TechAttendanceFragment.kt','ui/admin/CashierAttendanceFragment.kt','ui/collector/CollectorAttendanceFragment.kt']) {
  has(KT+f, 'pendingCaptureAtMs', 'snapshot capture ' + f);
  has(KT+f, 'Meta tanpa hash/scope cocok DITOLAK', 'hash wajib ' + f);
  has(KT+f, 'lastRestoreKey', 'throttle restore ' + f);
}
has(KT+'util/WebViewDownloads.kt', 'blobAllowed', 'blob origin');
has(KT+'util/WebViewDownloads.kt', 'HTTPS ke HTTP', 'downgrade ditolak');
has(KT+'util/WebViewPolicy.kt', 'canonicalHost', 'host kanonis');
has(KT+'ui/main/MainActivity.kt', 'OnBackPressedCallback', 'back gesture');
has(KT+'ui/main/MainActivity.kt', 'replayPendingDeepLink', 'deep link pending');
has(KT+'ui/main/MainActivity.kt', 'stopAllVoice', 'logout stop Cindy');
has(KT+'data/pref/SessionManager.kt', 'getCustomerIdLong', 'ID Long');
has(KT+'data/pref/SessionManager.kt', 'isIpv6', 'IPv6 server');
has(KT+'ui/tech/TechMonitorFragment.kt', 'tidak bisa dimatikan', 'jam tenang wajib');
has(KT+'ui/tech/TechMonitorFragment.kt', 'clientRequestId', 'tiket monitor idempoten');
has(KT+'ui/tech/TechHomeFragment.kt', 'assigned", "baru', 'status assigned aksi');
has(KT+'ui/tech/TechOdpFragment.kt', 'readablePairs', 'rasio ODP pasangan terbaca');
lacks(KT+'ui/tech/TechOltFragment.kt', 'Host: $host', 'host OLT tidak tampil');
has(KT+'ui/tech/TechTr069Fragment.kt', 'tag modem belum terbaca', 'tag kosong tombol mati');
lacks(KT+'ui/tech/TechMikrotikFragment.kt', 'inFlight.clear()', 'inFlight per key mikrotik');
lacks(KT+'ui/tech/TechTr069Fragment.kt', 'inFlight.clear()', 'inFlight per key tr069');
has(KT+'ui/admin/AdminVoiceAssistantFragment.kt', 'recognizerGeneration', 'recognizer generation');
has(KT+'ui/admin/AdminVoiceAssistantFragment.kt', 'silenceRestartCount', 'hening terbatas');
has(KT+'ui/map/NetworkMapFragment.kt', 'lastMainFrameMethod', 'peta POST jangan GET');
has(KT+'ui/tech/TechTvActivity.kt', 'lastMainFrameMethod', 'TV POST jangan GET');

console.log('OK audit14 teknisi spk/absen/webview/peta/cindy/main: ' + n + ' pemeriksaan');
