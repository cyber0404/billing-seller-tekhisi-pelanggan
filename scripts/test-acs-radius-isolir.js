'use strict';
/* Regresi fokus: (1) ACS dashboard/monitoring selaras 227 vs 0/4 —
   sumber legacy fiktif, dedupe antar-server, listing sebagian gagal,
   diagnostik WARNING, briefing ONT/OLT; (2) RADIUS sempit/HP, label,
   IP pool, secret mask; (3) template isolir {{qris_nominal}}/{{qris_qr}}
   benar-benar terisi. Pembayaran/QRIS tidak disentuh.
   Jalankan: node scripts/test-acs-radius-isolir.js */
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const Module = require('module');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (name, a, b) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };

const origLoad = Module._load;
function stubLoad(map) {
  Module._load = function (request, ...args) {
    for (const [suffix, value] of Object.entries(map)) {
      if (request === suffix || request.endsWith(suffix)) return value;
    }
    return origLoad.call(this, request, ...args);
  };
}
function fresh(rel) {
  const p = require.resolve(path.join(root, rel));
  delete require.cache[p];
  return require(p);
}
const loggerStub = { info() {}, warn() {}, error() {}, debug() {} };

async function main() {
  // ── 1a. getAllACSServers: tidak mengarang localhost, dedupe URL ──────
  let settings = { genieacs_url: '', use_builtin_acs: false };
  let dbServers = [
    { id: 7, name: 'GobesNet ACS', url: 'http://acs.local:7557/', status: 'active' },
    { id: 8, name: 'Duplikat', url: 'http://acs.local:7557', status: 'active' },
    { id: 9, name: 'Kosong', url: '', status: 'active' }
  ];
  stubLoad({
    axios: { create: () => ({ get: async () => ({ data: [] }) }), get: async () => ({ data: [] }) },
    dotenv: { config() {} },
    '/logger': { logger: loggerStub },
    '/database': { prepare: () => ({ all: () => dbServers, get: (id) => dbServers.find(s => String(s.id) === String(id)) }) },
    '/settingsManager': { getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d) }
  });
  delete process.env.GENIEACS_URL;
  let genieacs = fresh('config/genieacs.js');
  let servers = genieacs.getAllACSServers();
  eq('ACS: hanya server nyata, duplikat/kosong dibuang', servers.length, 1);
  eq('ACS: server nyata yang dipakai', servers[0].name, 'GobesNet ACS');
  settings = {}; // genieacs_url tidak ada sama sekali di settings
  servers = genieacs.getAllACSServers();
  ok('ACS: tanpa konfigurasi legacy tidak ada localhost:7557 karangan',
    !servers.some(s => String(s.url).includes('localhost:7557')));
  settings = { genieacs_url: 'http://acs.local:7557' }; // sama dengan server DB
  servers = genieacs.getAllACSServers();
  eq('ACS: URL legacy = URL server tambahan dihitung satu', servers.length, 1);
  eq('ACS: getACSServer(legacy) tanpa legacy -> server nyata',
    (() => { settings = { genieacs_url: '' }; return genieacs.getACSServer('legacy').name; })(),
    'GobesNet ACS');

  // Dedupe perangkat: 227 eksternal + 4 baris lama serial sama = tetap 227
  const ext = Array.from({ length: 227 }, (_, i) => ({
    _id: 'ext-' + i, _deviceId: { _SerialNumber: 'SN' + i }, _lastInform: '2026-12-20T00:00:00Z'
  }));
  const stale = Array.from({ length: 4 }, (_, i) => ({
    _id: 'old-' + i, _deviceId: { _SerialNumber: 'SN' + i }, _lastInform: '2026-01-01T00:00:00Z'
  }));
  const deduped = genieacs.dedupeAcsDevices([...stale, ...ext]);
  eq('ACS: 227 + 4 duplikat lama = 227, bukan 231', deduped.length, 227);
  eq('ACS: entri inform terbaru yang dipertahankan', deduped.find(d => d._deviceId._SerialNumber === 'SN0')._id, 'ext-0');
  Module._load = origLoad;

  // ── 1b. listAllDevices: sebagian gagal = partial, bukan gagal total ──
  let fakeServers = [
    { id: 'legacy', name: 'ACS Lama', url: 'http://lama.local:7557' },
    { id: 7, name: 'GobesNet ACS', url: 'http://acs.local:7557' }
  ];
  stubLoad({
    axios: {},
    '/database': { prepare: () => ({ all: () => [], get: () => null }) },
    '/settingsManager': { getSettingsWithCache: () => ({}) },
    '/logger': { logger: loggerStub },
    'auditTrailService': {},
    'mikrotikService': {},
    '/genieacs': {
      getAllACSServers: () => fakeServers,
      dedupeAcsDevices: genieacs.dedupeAcsDevices,
      createAxiosInstance: (server) => ({
        get: async () => {
          if (server.id === 'legacy') { const e = new Error('Request failed with status code 404'); throw e; }
          return { data: ext.map(d => ({ ...d })) };
        }
      })
    }
  });
  const customerDevice = fresh('services/customerDeviceService.js');
  let res = await customerDevice.listAllDevices(999999);
  eq('listing: ACS nyata menjawab walau sumber lama 404', res.ok, true);
  eq('listing: total selaras 227', res.devices.length, 227);
  eq('listing: ditandai partial', res.partial, true);
  eq('listing: sumber gagal disebut namanya', res.failedServers.join(','), 'ACS Lama');
  fakeServers = [{ id: 'legacy', name: 'ACS Lama', url: 'http://lama.local:7557' }];
  res = await customerDevice.listAllDevices(999999);
  eq('listing: semua sumber gagal = tidak ok (bukan 0 perangkat)', res.ok, false);
  fakeServers = [];
  res = await customerDevice.listAllDevices(999999);
  eq('listing: belum dikonfigurasi dibedakan dari 0', res.configured, false);
  ok('listing: pesan belum dikonfigurasi jujur', /belum dikonfigurasi/.test(res.message));
  Module._load = origLoad;

  // ── 1c. Diagnostik: builtin 4 tidak menutupi eksternal 227 ──────────
  let axiosBehavior = async () => ({ status: 200, data: ext });
  stubLoad({
    axios: { get: (...a) => axiosBehavior(...a) },
    '/logger': { logger: loggerStub },
    '/database': { prepare: () => ({ all: () => [], get: () => null }) },
    'mikrotikService': {}
  });
  const diag = fresh('services/diagnosticsService.js');
  let acs = await diag.checkAcsStatus({
    builtinEnabled: true, builtinCount: 4,
    sources: [{ name: 'GobesNet ACS', url: 'http://acs.local:7557' }]
  });
  eq('diagnostik: online dari ACS eksternal', acs.status, 'online');
  ok('diagnostik: menyebut 227, bukan 4', acs.message.includes('227') && !acs.message.includes('(4 perangkat)'));
  axiosBehavior = async () => { throw new Error('refused'); };
  acs = await diag.checkAcsStatus({
    builtinEnabled: true, builtinCount: 4,
    sources: [{ name: 'GobesNet ACS', url: 'http://acs.local:7557' }]
  });
  eq('diagnostik: eksternal mati + bawaan hidup = online jujur', acs.status, 'online');
  ok('diagnostik: catatan eksternal tidak terjangkau', acs.message.includes('eksternal tidak terjangkau'));
  Module._load = origLoad;

  // ── 1d. Briefing ONT 227 + OLT 229 tampil & selisih dijelaskan ──────
  const briefingSrc = read('services/morningBriefingService.js');
  ok('briefing: bentuk data OLT objek, bukan all[0]', !briefingSrc.includes('if (all && all[0])') && briefingSrc.includes('Array.isArray(all)'));
  stubLoad({
    '/database': { prepare: () => ({ get: () => ({}), all: () => [] }) },
    '/logger': { logger: loggerStub },
    '/settingsManager': { getSetting: (k, d) => d }
  });
  const briefing = fresh('services/morningBriefingService.js');
  Module._load = origLoad;
  const msg = briefing.formatBriefingMessage({
    network: { activePppoe: 229, totalAcs: 227, onlineAcs: 227, offlineAcs: 0, criticalOptical: [], criticalCount: 0, staleCritical: 0, rxUnknown: 0, acsConfigured: true, acsAvailable: true, acsPartial: false },
    olt: { total: 229, online: 229, offline: 0, weak: 5 },
    customers: { total: 157, active: 156, suspended: 1 }, newYesterday: 0, birthdays: [],
    tickets: { openCount: 0, closedYesterday: 0, sampleTickets: [] },
    system: { cpuLoad: '0.10', ramUsed: '40%', diskUsed: '30%' },
    security: { autoBlock: true, attacksLast24h: 0, blockedIps: 0, blockedMacs: 0 }
  });
  ok('briefing: ONT 227/227', msg.includes('ONT Online (ACS, inform TR-069): *227 / 227*'));
  ok('briefing: ONU OLT 229/229 tampil', msg.includes('ONU OLT Online: *229 / 229*'));
  ok('briefing: selisih ACS vs OLT dijelaskan', msg.includes('Selisih ACS vs OLT wajar'));

  // Dashboard/tes koneksi memakai sumber yang sama
  const portal = read('routes/adminPortal.js');
  const testSeg = portal.slice(portal.indexOf("router.get('/api/genieacs/test'"), portal.indexOf('// ─── API ROUTES'));
  ok('tes koneksi ACS: semua sumber, bukan genieacs_url saja', testSeg.includes('listAllDevices'));
  ok('stats dashboard: partial diteruskan', portal.includes('acsPartial: !!result.partial'));
  const dash = read('views/admin/dashboard.ejs');
  ok('dashboard: label sumber menyebut sebagian ACS gagal', dash.includes('sebagian sumber ACS tidak terjangkau'));
  ok('dashboard: label tombol ACS, bukan GenieACS', dash.includes('title="Pengaturan ACS"') && !dash.includes('Pengaturan GenieACS'));

  const acsPortal = read('routes/acsPortal.js');
  ok('monitoring ACS: server URL sama & perangkat serial sama dedupe',
    acsPortal.includes('seenUrls') && acsPortal.includes('Dedupe antar-server per serial'));
  ok('monitoring ACS: hanya server aktif yang diambil perangkatnya',
    acsPortal.includes("String(srv.status).toLowerCase() === 'active'"));
  ok('tidak ada localhost:7557 karangan di kode jalan',
    !/getSetting\('genieacs_url', 'http:\/\/localhost:7557'\)/.test(read('app-customer.js')));

  // ── 2. RADIUS sempit/HP, label, IP pool, secret mask ─────────────────
  const radius = read('views/admin/radius-settings.ejs');
  ok('RADIUS: grid tidak meluber di layar sempit', radius.includes('minmax(min(290px, 100%), 1fr)'));
  ok('RADIUS: anak grid boleh menyusut (min-width:0)', radius.includes('.settings-form-grid > .card { min-width: 0;'));
  ok('RADIUS: IP pool bertumpuk saat kartu sempit',
    radius.includes('@media (max-width: 1200px)') && radius.includes('.settings-form-grid .form-row { grid-template-columns: 1fr; }'));
  ok('RADIUS: header kartu & baris IP script membungkus',
    radius.includes('radius-card-hd') && radius.includes('.script-ip-row'));
  ok('RADIUS: modal tidak lebih lebar dari layar', radius.includes('width: min(560px, calc(100vw - 20px))'));
  ok('RADIUS: label Bahasa Indonesia benar',
    radius.includes('Sesi Aktif RADIUS') && radius.includes('> Berjalan</span>') &&
    radius.includes('Upload Pelanggan') && !radius.includes('Sesi Active'));
  ok('RADIUS: petunjuk IP pool satu subnet + tidak bentrok',
    radius.includes('harus satu subnet') && radius.includes('tidak bentrok dengan pool isolir'));
  ok('RADIUS: secret global tampil penuh khusus halaman admin',
    radius.includes('radiusStatus.secret'));
  ok('RADIUS: secret NAS tampil penuh di tabel & form edit admin',
    radius.includes('nas.secret') && radius.includes("getElementById('edit_nas_secret').value = nas.secret"));
  ok('RADIUS: data NAS edit ter-encode aman', radius.includes('encodeURIComponent(JSON.stringify(nas))'));
  ok('RADIUS: IP server tidak dikarang', !radius.includes('192.168.8.88') && radius.includes('GANTI_IP_SERVER_BILLING'));
  ok('RADIUS: route tidak mengarang IP server', !portal.includes("detectedServerIp = '192.168.8.88'"));
  ok('RADIUS: secret NAS dipilih untuk halaman admin saja',
    portal.includes('SELECT id, nasname, shortname, secret, description, is_active, created_at, updated_at FROM radius_nas'));

  // ── 3. Template isolir qris benar-benar terisi ───────────────────────
  const custApi = read('routes/customerAPI.js');
  const fnText = custApi.slice(custApi.indexOf('function renderTemplateMessage'),
    custApi.indexOf('\n}\n', custApi.indexOf('function renderTemplateMessage')) + 3);
  const ctx = { getSettingsWithCache: () => ({ company_header: 'GOBESNET', public_base_url: 'https://www.gobes.my.id', port: 3001 }) };
  vm.createContext(ctx);
  vm.runInContext(fnText + '\nthis.f = renderTemplateMessage;', ctx);
  const rendered = ctx.f(
    'Halo {{nama}}, tagihan Rp {{qris_nominal}}. {{qris_qr}}',
    { name: 'Budi', package_name: 'Paket 10M', pppoe_username: 'budi', phone: '0812' },
    { amount: 150000, period_month: 12, period_year: 2026 });
  ok('isolir: qris_nominal terisi nominal tagihan', rendered.includes('Rp 150.000'));
  ok('isolir: qris_qr terisi keterangan gambar terlampir + link', rendered.includes('QRIS terlampir (gambar) pada pesan isolir') && rendered.includes('https://www.gobes.my.id/customer/login?u=budi'));
  ok('isolir: tidak ada variabel mentah tersisa', !rendered.includes('{{'));
  const custSvc = read('services/customerService.js');
  ok('isolir otomatis: qris_nominal/qris_qr + gambar QRIS di jalur suspend',
    custSvc.includes('.replace(/{{qris_nominal}}/gi, nominalStr)') &&
    custSvc.includes('QRIS terlampir (gambar)') &&
    custSvc.includes('sendOptions.image = qrisImageBuffer'));
  const tmpl = read('views/admin/whatsapp_templates.ejs');
  ok('isolir: daftar variabel memuat qris_nominal & qris_qr sebagai terisi',
    tmpl.includes('Variabel yang terisi di template isolir:') &&
    tmpl.includes('<b>{{qris_nominal}}</b>, <b>{{qris_kode}}</b>, <b>{{qris_qr}}</b>') &&
    !tmpl.includes('tidak terisi otomatis pada template isolir'));

  console.log(`\nSEMUA LULUS (${n} pemeriksaan)`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
