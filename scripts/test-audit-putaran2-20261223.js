'use strict';
// Regresi audit putaran 2 (2026-12-23): batas kasir, absensi staf,
// voice auth token basi, backup APK, lifecycle fragment, soundbox.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const api = read('routes/customerAPI.js');
// Kasir ditolak endpoint admin-only di server, bukan hanya menu disembunyikan.
for (const ep of ['/app/admin-summary', '/app/admin/cash-report', '/app/admin/reports',
  '/app/admin/expenses', '/app/admin/cash-in', '/app/admin/collector-payments',
  '/app/admin/areas', '/app/admin/inventory', '/app/admin/tickets',
  '/app/admin/whatsapp/status']) {
  const line = api.split('\n').find(l => l.includes(`'${ep}'`) && l.includes('router.'));
  ok(line && line.includes('requireAdminOnlyApiAuth'), `kasir ditolak ${ep}`);
}
// Tombol WA pelanggan memang tampil untuk kasir: jangan admin-only.
const waSend = api.split('\n').find(l => l.includes("'/app/admin/whatsapp/send'"));
ok(waSend && !waSend.includes('requireAdminOnlyApiAuth'), 'kasir tetap bisa WA pelanggan');
// Daftar seller untuk kasir tanpa telepon/saldo.
ok(api.includes('rows.map(({ phone, balance, ...rest }) => rest)'),
  'seller untuk kasir tanpa phone/balance');
// Absensi kolektor/kasir: GPS+foto terverifikasi, tanpa fallback kantor/SVG.
ok(api.includes('function staffAttendanceInput'), 'helper absensi staf ketat ada');
ok(!api.includes('saveAttendancePhoto'), 'foto SVG/path bebas tidak lagi disimpan');
ok(!/officeLat/.test(api.slice(api.indexOf('/app/collector/attendance/checkin'),
  api.indexOf('/app/collector/customers/map'))), 'absensi staf tanpa fallback koordinat kantor');
ok(api.includes("today.status !== 'checked_out'"), 'check-in lagi sesudah check-out boleh');
ok(api.includes("req.collector?.role !== 'collector'"), 'absensi kolektor hanya akun kolektor');

// Voice: token settings basi tidak menutupi Bearer staf sah.
const app = read('app-customer.js');
ok(app.includes('const candidates = [req.headers.authorization'), 'voice mencoba semua kandidat token');
ok(app.includes('candidates.some(c =>'), 'voice token layanan dicek dari semua kandidat');

const kt = rel => read('android-app/app/src/main/java/net/gobes/billing/' + rel);
// Backup APK membaca metadata level atas + folder update bukan backup.
const backup = kt('ui/admin/AdminBackupFragment.kt');
ok(backup.includes('json.optJSONObject("autoBackup")'), 'backup autoBackup level atas dibaca');
ok(backup.includes('Rollback update (bukan backup)'), 'folder update dilabeli bukan backup');
ok(backup.includes('val restorable = backupList.filter'), 'ringkasan backup hanya yang bisa dipulihkan');
// Soundbox tiket hanya admin.
const soundbox = kt('service/SoundboxPoller.kt');
ok(!soundbox.includes('PORTAL_TECH) && base.isNotBlank()) {\n                        pollTickets'),
  'teknisi tidak polling endpoint tiket admin');
// Dead code endpoint tidak ada dihapus.
ok(!kt('data/api/ApiService.kt').includes('api/customer/vouchers'), 'getVouchers mati dihapus');
// Lifecycle: fungsi baca memakai viewLifecycleOwner + guard view null.
for (const [file, fn] of [
  ['ui/admin/AdminHomeFragment.kt', 'fetchDashboardData'],
  ['ui/admin/AdminBackupFragment.kt', 'loadBackups'],
  ['ui/agent/AgentHomeFragment.kt', 'fetchAgentDashboard'],
  ['ui/collector/CollectorHomeFragment.kt', 'loadData'],
  ['ui/admin/CashierAttendanceFragment.kt', 'fetchAttendance'],
  ['ui/collector/CollectorAttendanceFragment.kt', 'fetchAttendance'],
]) {
  const src = kt(file);
  ok(src.includes('viewLifecycleOwner.lifecycleScope.launch'), `${file} viewLifecycleOwner`);
  ok(src.includes('if (view == null) return'), `${file} guard view null (${fn})`);
}
// Gerbang absensi teknisi: gagal jaringan sesaat tidak membuang layar.
const main = kt('ui/main/MainActivity.kt');
ok(main.includes('techVerifiedDate == todayWib()'), 'gerbang absen ingat verifikasi hari ini');
ok(main.includes('Layar tidak diganti'), 'gagal verifikasi ulang tidak mengganti layar');

console.log('test-audit-putaran2-20261223:', n, 'pemeriksaan',
  process.exitCode ? 'GAGAL' : 'lulus');
