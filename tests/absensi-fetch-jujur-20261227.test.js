'use strict';
// Absensi kasir/teknisi/kolektor: fetch today tidak menelan sebab.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

const helper = read('android-app/app/src/main/java/net/gobes/billing/util/AttendanceFetch.kt');
ok(helper.includes('DashboardFetchPolicy.retryBase'), 'fallback kebijakan dasbor');
ok(helper.includes('Kind.SESSION'), '401 sesi berakhir');
ok(helper.includes('login ulang'), '401 arahkan login ulang');
ok(helper.includes('resp.code'), 'HTTP code dibaca');
ok(!helper.includes('server tidak menjawab. Tarik'), 'tidak generik');

for (const f of [
  'android-app/app/src/main/java/net/gobes/billing/ui/admin/CashierAttendanceFragment.kt',
  'android-app/app/src/main/java/net/gobes/billing/ui/collector/CollectorAttendanceFragment.kt',
  'android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt',
]) {
  const s = read(f);
  ok(s.includes('AttendanceFetch.fetch'), f + ' pakai helper');
  ok(!s.includes('if (resp.isSuccessful) resp.body?.string()?.let { JSONObject(it) } else null'),
    f + ' tidak menelan error fetch today');
}
for (const f of [
  'android-app/app/src/main/java/net/gobes/billing/ui/admin/CashierAttendanceFragment.kt',
  'android-app/app/src/main/java/net/gobes/billing/ui/collector/CollectorAttendanceFragment.kt',
]) {
  ok(read(f).includes('Coba Muat Lagi'), f + ' tombol coba lagi');
}
const api = read('routes/customerAPI.js');
for (const label of ['today kasir gagal', 'today kolektor gagal', 'today teknisi gagal']) {
  ok(api.includes(label), 'log server ' + label);
}
// GPS/selfie wajib tidak dilonggarkan.
ok(api.includes('staffAttendanceInput'), 'validasi selfie GPS server tetap');
console.log(`absensi-fetch-jujur: ${n} pemeriksaan lulus`);
