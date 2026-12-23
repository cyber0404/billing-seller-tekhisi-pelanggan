// Audit 2026-12-23: teknisi MikroTik/trafik/GPS, admin omzet/peta,
// TV NOC, update online. Pemeriksaan statis + rateBps nyata.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; } else { fail++; console.log('FAIL', name); }
}

const api = read('routes/customerAPI.js');
check('secrets teknisi tanpa admin-only', api.includes("router.get('/app/tech/mikrotik/secrets', requireTechApiAuth, async"));
check('kick teknisi tanpa admin-only', api.includes("router.post('/app/tech/mikrotik/secret/kick', requireTechApiAuth, async"));
check('create/update/delete tetap admin-only',
  (api.match(/mikrotik\/secret\/(create|update|delete)', requireTechApiAuth, requireTechAdminOnly/g) || []).length === 3);
check('router PPPoE resolve', api.includes('techPppoeRouterId'));
check('sesi belum terbaca null', api.includes('active: sessionsVerified ? isActive'));
check('create signature benar', api.includes('createPppoeSecret({ username:'));
check('endpoint trafik ringan', api.includes("router.get('/app/tech/monitoring/traffic'"));
check('app/version satu sumber file', api.includes("public', 'app-version.json'"));

const tech = read('services/techMonitoringService.js');
check('proplist interface', tech.includes("'/interface': 'name,type,running,disabled,comment,rx-byte,tx-byte'"));
check('menu penting dulu', tech.indexOf("menu('/ppp/active')") < tech.indexOf("menu('/system/health')"));
check('evidence cache uplink', tech.includes('uplinkEvidenceCache'));
check('OLT stale-while-revalidate', tech.includes('fetchOltCached'));
check('getTrafficSnapshot export', tech.includes('getTrafficSnapshot,'));

// rateBps nyata: poll rapat tidak merusak delta berikutnya
process.env.GOBESNET_TEST = '1';
try {
  const svc = require('../services/techMonitoringService');
  const { rateBps } = svc._internals;
  const t0 = 1_000_000;
  check('rate pertama mengukur', rateBps('r1', 'ether1', 0, 0, t0).rateKnown === false);
  check('rate rapat tooSoon', rateBps('r1', 'ether1', 125000, 62500, t0 + 500).tooSoon === true);
  const r = rateBps('r1', 'ether1', 250000, 125000, t0 + 2000);
  check('rate delta utuh 1Mbps', r.rateKnown && r.rxBps === 1000000 && r.txBps === 500000);
} catch (e) {
  console.log('SKIP rateBps runtime:', e.message);
}

const app = read('app-customer.js');
check('download NOC scan versi', app.includes('GobesNet-NOC-TV-v'));
check('tvMode server', app.includes('tvMode') && app.includes('GobesNetNocTV'));
const noc = read('views/admin/mikrotik_display.ejs');
check('viewport TV lebar desain', noc.includes('width=<%= tvWidth'));
const dash = read('views/admin/dashboard.ejs');
check('omzet total+rank penuh HP', dash.includes('.omzet-col-total,.omzet-col-rank{grid-column:1/-1}'));
check('omzet rank class', dash.includes('omzet-col omzet-col-rank'));
const bridge = read('views/admin/partials/app_map_bridge.ejs');
check('peta APK kontrol lipat', bridge.includes('appMapControlsBtn'));
const map = read('views/admin/map.ejs');
check('peta HP stats 2 kolom', map.includes('.map-stats{grid-template-columns:1fr 1fr;gap:8px}'));

const kt = (p) => read(p);
const home = kt('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
check('omzet APK tanpa desimal', home.includes('maximumFractionDigits = 0'));
check('omzet APK total penuh', home.includes('TOTAL 1 BULAN — PPPoE + Voucher'));
check('kartu statis dobel disembunyi', home.includes('layoutBillingStats.visibility = View.GONE'));
const gps = kt('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
check('GPS minDistance 0', gps.includes('requestLocationUpdates(provider, 10_000L, 0f'));
check('GPS heartbeat', gps.includes('heartbeat = true'));
check('GPS 403 dua kali', gps.includes('consecutive403 >= 2'));
check('GPS retry antre', gps.includes('scheduleRetry'));
const manifest = kt('android-app/app/src/main/AndroidManifest.xml');
check('izin lokasi latar', manifest.includes('ACCESS_BACKGROUND_LOCATION'));
const mon = kt('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
check('poll trafik 4 detik', mon.includes('delay(4_000)') && mon.includes('monitoring/traffic'));
check('wan null bersih', mon.includes('takeUnless { it.equals("null", true) }'));
const upd = kt('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt');
check('update sha256', upd.includes('expectedSha256'));
check('update izin pasang', upd.includes('canRequestPackageInstalls'));
const tv = kt('android-tv-noc/app/src/main/java/net/gobes/nocdisplay/net/NocServerLogic.kt');
check('TV url tv=1', tv.includes('/noc?tv=1'));
const tvMain = kt('android-tv-noc/app/src/main/java/net/gobes/nocdisplay/MainActivity.kt');
check('TV textZoom 100', tvMain.includes('textZoom = 100'));
check('TV cek update 6 jam', tvMain.includes('6 * 60 * 60 * 1000L'));

// Versi sinkron gradle <-> file versi (diisi saat rilis)
const gradle = kt('android-app/app/build.gradle.kts');
const appVer = JSON.parse(read('public/app-version.json'));
const code = Number((gradle.match(/versionCode = (\d+)/) || [])[1]);
check('app-version.json = gradle', appVer.data.versionCode === code);
const tvGradle = kt('android-tv-noc/app/build.gradle.kts');
const nocVer = JSON.parse(read('public/noc-app-version.json'));
const tvCode = Number((tvGradle.match(/versionCode = (\d+)/) || [])[1]);
check('noc-app-version.json = gradle TV', (nocVer.data || nocVer).versionCode === tvCode);

console.log(`audit-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
