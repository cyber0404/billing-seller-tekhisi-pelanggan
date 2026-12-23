'use strict';
/**
 * Regresi: Dashboard ONU 227 vs NOC/Monitoring ACS offline/RX tidak
 * terbaca, publik "Semua Normal" padahal NOC DEGRADED/ACS offline/AP
 * offline, dan daftar ONU offline Dashboard tampil N/A/nama kosong.
 * Fixture murni + stub: tidak menyentuh server live/pembayaran/manifest.
 * Jalankan: node scripts/test-acs-noc-public-status.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let checks = 0;
const eq = (a, b, m) => { checks++; assert.strictEqual(a, b, `${m}: ${a} !== ${b}`); };
const ok = (c, m) => { checks++; assert.ok(c, m); };

// ── 1. Satu daftar sumber ACS ─────────────────────────────────────────────
const { resolveAcsSources, normalizeRxDbm, extractRxFromDevice, ACS_DEVICE_PROJECTION } =
  require(path.join(root, 'utils/acsSources'));

let src = resolveAcsSources({
  settings: {}, env: { GENIEACS_URL: 'http://acs.env:7557/', GENIEACS_USERNAME: 'u', GENIEACS_PASSWORD: 'p' },
  extraServers: []
});
eq(src.length, 1, 'env GENIEACS_URL terbaca (dulu NOC/Monitoring melewatkan)');
eq(src[0].url, 'http://acs.env:7557', 'URL env ternormalisasi');
eq(src[0].username, 'u', 'kredensial env terbaca');

src = resolveAcsSources({
  settings: { genieacs_url: 'http://ACS.local:7557/' }, env: {},
  extraServers: [
    { id: 1, name: 'Duplikat', url: 'http://acs.local:7557' },
    { id: 2, name: 'Lokal', url: 'local' },
    { id: 3, name: 'Tambahan', url: 'http://acs2.local:7557/' }
  ]
});
eq(src.map(x => x.source).join(','), 'builtin,external,multi',
  'baris local = builtin eksplisit, duplikat URL beda kapital/slash dibuang');
eq(src[1].name, 'ACS Eksternal (NBI)', 'label eksternal netral');

src = resolveAcsSources({ settings: { use_builtin_acs: 'true' }, env: {}, extraServers: [{ url: 'local' }] });
eq(src.length, 1, 'builtin flag + baris local tidak dobel');
eq(resolveAcsSources({ settings: {}, env: {}, extraServers: [] }).length, 0,
  'tanpa konfigurasi = kosong jujur, bukan localhost karangan');

// ── 2. RX skala Dashboard terbaca NOC ─────────────────────────────────────
eq(normalizeRxDbm(-24.5), -24.5, 'RX dBm biasa');
eq(normalizeRxDbm(-2450), -24.5, 'RX x100 Huawei/ZTE (dulu NOC: tidak terbaca)');
eq(normalizeRxDbm({ _value: '-28.25 dBm' }), -28.25, 'RX _value bersatuan');
eq(normalizeRxDbm(0), null, 'LOS 0 bukan 0 dBm sehat');
eq(normalizeRxDbm(65535), null, 'LOS 65535 tidak terbaca');
eq(normalizeRxDbm('N/A'), null, 'N/A tidak terbaca');
ok(normalizeRxDbm(100) !== null && normalizeRxDbm(100) < 0, 'RX daya mentah positif dikonversi');
eq(extractRxFromDevice({
  InternetGatewayDevice: { WANDevice: { 1: { WANPONInterfaceConfig: { RXPower: { _value: -2610 } } } } }
}), -26.1, 'RX jalur PON bersarang terbaca');
eq(extractRxFromDevice({ params: { 'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RXPower': -2700 } }),
  -27, 'RX params datar ACS bawaan terbaca');
eq(extractRxFromDevice({ VirtualParameters: { redaman: { _value: '-23.5' } } }), -23.5,
  'RX VirtualParameters.redaman terbaca');
ok(ACS_DEVICE_PROJECTION.includes('WANPONInterfaceConfig.RXPower') &&
   ACS_DEVICE_PROJECTION.includes('VirtualParameters'),
  'proyeksi NBI memuat jalur RX, bukan VirtualParameters saja');

// ── 3. Status publik jujur ────────────────────────────────────────────────
const { derivePublicNetworkStatus } = require(path.join(root, 'utils/networkHealthStatus'));
const now = 1_700_000_000_000;
const healthy = {
  timestamp: now - 30000, offline: false, warning: null,
  acs: { configured: true, available: true, partial: false, pending: false, stale: false,
    total: 227, online: 227, rxKnown: 227, lastSuccessAt: now - 30000 },
  clients: { apVoucher: { available: true, offline: 0, total: 76 } }
};
let st = derivePublicNetworkStatus({ manualStatus: 'normal', noc: healthy, now });
eq(st.status, 'normal', 'live sehat segar = normal');
eq(st.text, 'Semua Layanan Jaringan Normal', 'teks normal hanya bila terbukti sehat');

const degradedAcs = { ...healthy, warning: 'ACS TR-069 belum terhubung',
  clients: { pppoe: { configured: true, connected: true },
    hotspot: { configured: true, connected: true },
    apVoucher: { available: true, offline: 0, total: 76 } },
  acs: { ...healthy.acs, available: false, rxKnown: 0 } };
st = derivePublicNetworkStatus({ manualStatus: 'normal', manualText: 'Semua Normal', noc: degradedAcs, now });
eq(st.status, 'normal', 'ACS offline saja + MikroTik online = publik normal, bukan belum pasti/kendala');
eq(st.reasons.length, 0, 'ACS offline sendirian bukan alasan publik');
st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...degradedAcs, warning: 'Port ether6 ditandai kosong, tetapi sekarang aktif',
    acs: { ...healthy.acs, stale: true, rxKnown: 0 } } });
eq(st.status, 'normal', 'ACS basi/RX belum terbaca + warning interface internal tidak menurunkan publik');
st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...healthy, clients: { pppoe: { configured: true, connected: false },
    hotspot: { configured: true, connected: true },
    apVoucher: { available: true, offline: 0 } } } });
eq(st.status, 'issue', 'MikroTik PPPoE putus = publik kendala');
ok(st.reasons.includes('pppoe-router-offline'), 'alasan router PPPoE putus');

st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...healthy, clients: { apVoucher: { available: true, offline: 2, total: 76 } } } });
eq(st.status, 'issue', 'AP voucher offline = publik kendala sebagian');
ok(st.reasons.includes('ap-offline'), 'alasan ap-offline');

st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...healthy, acs: { ...healthy.acs, rxKnown: 0 } } });
eq(st.status, 'normal', 'RX belum terbaca sendirian urusan pemantauan, bukan kendala publik');
st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...healthy, acs: { ...healthy.acs, online: 100 } } });
eq(st.status, 'issue', 'ONT online <90% terbaca ACS = publik kendala sebagian');
ok(st.reasons.includes('ont-many-offline'), 'alasan ONT banyak offline');

st = derivePublicNetworkStatus({ manualStatus: 'normal', now,
  noc: { ...healthy, timestamp: now - 30 * 60000 } });
eq(st.status, 'unknown', 'snapshot basi tidak diklaim normal');
ok(st.ageMs >= 30 * 60000, 'umur data eksplisit');

st = derivePublicNetworkStatus({ manualStatus: 'normal', noc: null, now });
eq(st.status, 'unknown', 'tanpa snapshot tidak diklaim normal');

st = derivePublicNetworkStatus({ manualStatus: 'maintenance', noc: healthy, now });
eq(st.status, 'maintenance', 'pengumuman maintenance admin menang');
st = derivePublicNetworkStatus({ manualStatus: 'issue', noc: healthy, now });
eq(st.status, 'issue', 'pengumuman issue admin menang');
eq(st.text, 'Sedang Ada Kendala Teknis', 'teks issue manual');

// ── 4. Label ONT offline: secret / belum cocok, bukan N/A ─────────────────
const { buildOntIdentityIndex, enrichOntAlert } = require(path.join(root, 'utils/nocOntIdentity'));
const idx = buildOntIdentityIndex({
  customers: [{ id: 1, name: 'Budi', pppoe_username: 'budi01' }],
  apProfiles: [], secretNames: []
});
eq(enrichOntAlert({ label: 'SN1', pppoeUsername: 'budi01' }, idx).displayLabel,
  'Budi • budi01', 'pelanggan cocok tampil nama + secret');
eq(enrichOntAlert({ label: 'SN2', pppoeUsername: 'secret-ap-07' }, idx).displayLabel,
  'secret-ap-07', 'belum cocok pelanggan tetap tampil nama secret');
eq(enrichOntAlert({ label: 'N/A', pppoeUsername: 'N/A' }, idx).displayLabel,
  'Belum cocok akun PPPoE', 'N/A tampil Belum cocok akun PPPoE');
eq(enrichOntAlert({ label: '', pppoeUsername: '' }, idx).displayLabel,
  'Belum cocok akun PPPoE', 'nama kosong tampil Belum cocok akun PPPoE');

// ── 5. Diagnostik Monitoring: fallback endpoint + dedupe hitungan ─────────
async function diagTests() {
  const origLoad = Module._load;
  let behavior = async () => ({ status: 500, data: null });
  Module._load = function (request, ...rest) {
    if (request === 'axios') return { get: (...a) => behavior(...a) };
    if (request.endsWith('/logger')) return { logger: { error() {}, warn() {}, info() {}, debug() {} } };
    if (request.endsWith('/database')) return { prepare: () => ({ all: () => [], get: () => null }) };
    if (request.endsWith('mikrotikService')) return {};
    return origLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[path.join(root, 'services/diagnosticsService.js')];
    const diag = require(path.join(root, 'services/diagnosticsService.js'));
    // /devices gagal, /api/devices menjawab (jalur Dashboard); dua sumber
    // memuat serial sama -> dihitung sekali.
    behavior = async (url) => String(url).endsWith('/api/devices')
      ? { status: 200, data: [{ _id: 'a', _deviceId: { _SerialNumber: 'SN1' } }, { _id: 'b' }] }
      : { status: 404, data: 'not found' };
    let acs = await diag.checkAcsStatus({
      builtinEnabled: false,
      sources: [
        { name: 'ACS A', url: 'http://a.local:7557' },
        { name: 'ACS B', url: 'http://b.local:7557' }
      ]
    });
    eq(acs.status, 'online', 'diagnostik fallback /api/devices seperti Dashboard');
    eq(acs.total, 2, 'diagnostik dedupe serial antar-sumber, bukan jumlah mentah');
    ok(acs.checkedAt > 0 && Array.isArray(acs.sources), 'diagnostik umur/sumber eksplisit');
    acs = await diag.checkAcsStatus({
      builtinEnabled: false, builtinCount: 227,
      sources: [{ name: 'Lokal', url: 'local' }]
    });
    eq(acs.status, 'online', 'baris local diagnostik = builtin online');
    ok(acs.message.includes('227'), 'pesan builtin menyebut jumlah');
  } finally {
    Module._load = origLoad;
  }
}

// ── 6. Wiring permukaan ───────────────────────────────────────────────────
const nocSvc = read('services/nocService.js');
ok(nocSvc.includes('resolveAcsSources') && nocSvc.includes("'/api/devices'") &&
   nocSvc.includes('ACS_DEVICE_PROJECTION') && nocSvc.includes('timeout: 8000'),
  'NOC memakai sumber/endpoint/timeout/proyeksi bersama Dashboard');
ok(nocSvc.includes('getCachedNocSnapshot') && nocSvc.includes('getAcsStatsCachedEnriched') &&
   nocSvc.includes('nocHealth') && nocSvc.includes('ageMs'),
  'NOC snapshot cache + enriched + health + umur data');
const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes('getAcsSnapshot') && adminPortal.includes('Belum cocok akun PPPoE') &&
   adminPortal.includes('acsHealth') &&
   read('services/dashboardSnapshotService.js').includes('getAcsStatsCachedEnriched'),
  'Dashboard offline diperkaya + health ACS (snapshot bersama)');
const dashboard = read('views/admin/dashboard.ejs');
ok(dashboard.includes('cleanName') && dashboard.includes('Belum cocok akun PPPoE'),
  'Dashboard view tidak menampilkan N/A/kosong sebagai nama');
const display = read('views/admin/mikrotik_display.ejs');
ok(display.includes('data.health') && display.includes('DEGRADED'),
  'Pulse NOC memakai health bersama');
const customerPortal = read('routes/customerPortal.js');
eq((customerPortal.match(/publicNetworkStatus: publicNetworkStatus\(settings\)/g) || []).length, 6,
  'semua render login membawa status publik jujur');
ok(customerPortal.includes('getCachedNocSnapshot'),
  'status publik dari snapshot cache, tanpa probe pengunjung');
const login = read('views/login.ejs');
ok(login.includes('publicNetworkStatus') && login.includes('belum dapat dipastikan'),
  'login publik tidak mengklaim normal tanpa bukti');
const customerApi = read('routes/customerAPI.js');
ok(customerApi.includes('getAcsStatsCached') && !customerApi.includes('acsTotal > 0 ? acsTotal'),
  'onuStats APK dari ACS bersama, online tidak dikarang');
const settingsView = read('views/admin/settings.ejs');
ok(settingsView.includes('Ikut Status Live') && !settingsView.includes('Semua Server Stabil'),
  'label pengaturan status publik jujur');

(async () => {
  await diagTests();

  // Render login: degraded live tidak boleh memuat klaim normal.
  let ejs = null;
  try { ejs = require('ejs'); } catch (_) {}
  if (ejs) {
    const t = (k, f) => f || k;
    const degraded = derivePublicNetworkStatus({ manualStatus: 'normal', noc: { ...healthy, clients: { apVoucher: { available: true, offline: 2, total: 76 } } }, now });
    const html = ejs.render(login, {
      settings: { company_header: 'GOBES NET', portal_network_status: 'normal' },
      packages: [], error: null, lang: 'id', t, publicNetworkStatus: degraded
    }, { filename: path.join(root, 'views/login.ejs') });
    ok(html.includes('Sebagian layanan sedang mengalami kendala'),
      'render publik degraded tampil kendala sebagian');
    ok(!html.includes('Semua Layanan Jaringan Normal'),
      'render publik degraded tanpa klaim semua normal');
    const htmlUnknown = ejs.render(login, {
      settings: { company_header: 'GOBES NET', portal_network_status: 'normal' },
      packages: [], error: null, lang: 'id', t
    }, { filename: path.join(root, 'views/login.ejs') });
    ok(htmlUnknown.includes('belum dapat dipastikan') &&
       !htmlUnknown.includes('Semua Layanan Jaringan Normal'),
      'render tanpa bukti live tidak mengklaim normal');
  }
  console.log(`OK test-acs-noc-public-status: ${checks} checks`);
})().catch((e) => { console.error(e); process.exit(1); });
