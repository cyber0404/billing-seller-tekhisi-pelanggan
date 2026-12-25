'use strict';
/* v164: kasir tanpa bikin voucher + gerbang absen wajah/GPS,
 * teknisi penyelesaian simpel/scroll/notif/sering terputus,
 * Cindy admin tidak 403 menu + sapaan tidak dobel. */
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('OK', m); } else { fail++; console.log('FAIL', m); } };

const menus = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
ok(!/Voucher Hotspot.*cashierAllowed = true/.test(menus), 'menu voucher bukan kasir');
const home = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
ok(home.includes('binding.btnMenuVouchers'), 'tombol voucher beranda disembunyikan kasir');
const api = read('routes/customerAPI.js');
ok(api.includes("'/app/admin/vouchers/create-single', requireAdminApiAuth, requireAdminOnlyApiAuth"), 'server create-single admin saja');
ok(api.includes("'/app/admin/vouchers/send-wa', requireAdminApiAuth, requireAdminOnlyApiAuth"), 'server send-wa voucher admin saja');
ok(api.includes('seringTerputus'), 'API teknisi seringTerputus');

const face = read('android-app/app/src/main/java/net/gobes/billing/util/FaceGuard.kt');
ok(face.includes('FaceDetector') && face.includes('count > 1'), 'deteksi wajah tepat satu');
for (const f of ['ui/tech/TechAttendanceFragment.kt', 'ui/admin/CashierAttendanceFragment.kt', 'ui/collector/CollectorAttendanceFragment.kt']) {
  ok(read('android-app/app/src/main/java/net/gobes/billing/' + f).includes('FaceGuard.check'), 'absen wajah ' + f);
}
const gps = read('android-app/app/src/main/java/net/gobes/billing/util/GpsGuard.kt');
ok(gps.includes('isProviderEnabled(LocationManager.GPS_PROVIDER)'), 'GPS provider wajib aktif');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(main.includes('guardCashierAttendance') && main.includes('onCashierAttendanceChanged'), 'gerbang absen kasir');

const techHomeXml = read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
ok(techHomeXml.includes('tv_sering_terputus') && techHomeXml.includes('nestedScrollingEnabled="false"'), 'panel sering terputus + scroll tugas');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(ops.includes('showAllSteps = true') && ops.includes('for (formSection in 0..3)'), 'penyelesaian satu layar');
ok(ops.includes('Centang Semua Checklist'), 'centang semua checklist');

const matrix = require(path.join(root, 'utils/notificationMatrix.js'));
for (const t of ['ticket_new', 'stock_critical', 'customer_new', 'daily_report', 'user_offline']) {
  ok(matrix.roleCanSee('tech', t, { technicianId: 1 }, 1) === true, 'notif teknisi ' + t);
}
ok(matrix.roleCanSee('tech', 'payment', {}, 1) === false, 'notif teknisi tanpa nominal pembayaran');
ok(read('utils/notificationMatrix.js').includes("'laporan', 'stok', 'pendaftaran'"), 'kategori notif teknisi diperluas');

ok(read('routes/adminPortal.js').includes("['admin', 'tech', 'cashier'].includes(req.voiceRole)"), 'Cindy staf terbukti tidak 403 menu');
const voice = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVoiceAssistantFragment.kt');
ok(voice.includes('equals("Administrator", true)'), 'sapaan Cindy tidak dobel');
const ai = read('services/adminAiTools.js');
ok(ai.includes("'cashier', 'kasir', 'seller'"), 'tool Cindy kasir/seller dibatasi');

const gradle = read('android-app/app/build.gradle.kts');
ok(gradle.includes('versionCode = 46') && gradle.includes('versionName = "1.6.4"'), 'versi 46/1.6.4');
console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
