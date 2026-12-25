'use strict';
/* v163: dasbor Admin APK tidak menelan error.
 * Akar strip v162: AdminHomeFragment mengubah 401/timeout/HTTP/
 * jaringan menjadi null -> strip tanpa sebab. Tes ini mengunci:
 * sebab jujur tampil, fallback LAN->publik, timeout 30 dtk,
 * retry maksimal sekali, versi 45/1.6.3, chunk+app-version cocok. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, m) => { if (!c) throw new Error(m); n++; console.log('ok', m); };
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

const frag = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
const policy = read('android-app/app/src/main/java/net/gobes/billing/util/DashboardFetchPolicy.kt');
const layout = read('android-app/app/src/main/res/layout/fragment_admin_home.xml');
const gradle = read('android-app/app/build.gradle.kts');

ok(!frag.includes('catch (_: Exception) { null }'),
  'AdminHome tidak menelan error jadi null');
ok(frag.includes('fetchDashboardPath("/api/customer/app/admin/dashboard")') &&
   frag.includes('fetchDashboardPath("/api/customer/app/admin/dashboard/full")'),
  'kedua endpoint dasbor lewat jalur error-jujur yang sama');
ok(frag.includes('tvDashboardNotice') && layout.includes('@+id/tv_dashboard_notice'),
  'banner sebab terlihat di atas kartu angka');
ok(policy.includes('Sesi berakhir (HTTP 401)') && policy.includes('login ulang'),
  '401 tampil sebagai sesi berakhir + login ulang');
ok(policy.includes('tidak menjawab dalam $TIMEOUT_SECONDS detik (timeout)'),
  'timeout tampil dengan sebabnya');
ok(policy.includes('"⚠️ Server menjawab HTTP ${failure.httpCode'),
  'HTTP code tampil apa adanya');
ok(policy.includes('const val PUBLIC_BASE = "https://www.gobes.my.id"') &&
   policy.includes('isLanBase(primary) -> PUBLIC_BASE'),
  'base LAN gagal jaringan fallback ke base publik');
ok(policy.includes('const val TIMEOUT_SECONDS = 30L') &&
   frag.includes('.callTimeout(DashboardFetchPolicy.TIMEOUT_SECONDS'),
  'timeout 30 detik per percobaan');
ok(policy.includes('const val MAX_ATTEMPTS = 2') &&
   frag.includes('attempt < DashboardFetchPolicy.MAX_ATTEMPTS'),
  'retry maksimal sekali (total 2 percobaan)');
ok(!frag.includes('connectTimeout(15') && !frag.includes('readTimeout(15'),
  'timeout lama 15 detik sudah tidak ada');
ok(gradle.includes('versionCode = 45') && gradle.includes('versionName = "1.6.3"'),
  'versi APK 45 / 1.6.3 (v163)');

const av = JSON.parse(read('public/app-version.json'));
ok(av.data.versionCode === 45 && av.data.versionName === '1.6.3' &&
   av.data.apkFileName === 'GobesNet-Billing-v163.apk',
  'app-version.json v163');
ok(av.data.releaseNotes.length <= 280, 'release notes ringkas <=280');
const meta = JSON.parse(read('docs/apk/gobesnet-billing-v163.json'));
ok(meta.file === av.data.apkFileName && meta.sha256 === av.data.sha256,
  'meta chunk v163 == app-version');
let b64 = '';
for (let i = 1; i <= meta.parts; i++) {
  b64 += read(`docs/apk/gobesnet-billing-v163.b64.${String(i).padStart(2, '0')}.txt`).trim();
}
const buf = Buffer.from(b64, 'base64');
ok(buf.length === meta.size, 'ukuran rakitan chunk == meta.size');
ok(crypto.createHash('sha256').update(buf).digest('hex') === av.data.sha256,
  'sha256 rakitan chunk == app-version');
ok(buf.slice(0, 2).toString() === 'PK', 'rakitan chunk APK zip valid');

console.log(`\nPASS dashboard APK v163: ${n} pemeriksaan`);
