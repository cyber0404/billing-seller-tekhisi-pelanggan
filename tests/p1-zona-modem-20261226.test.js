'use strict';
/* P1-3/P1-4 26 Des 2026:
   (1) expired_at jam dinding WIB diparse eksplisit Asia/Jakarta;
       hasil sama di TZ=UTC dan TZ=Asia/Jakarta (jalankan dua kali:
       TZ=UTC node tests/p1-zona-modem-20261226.test.js
       TZ=Asia/Jakarta node tests/p1-zona-modem-20261226.test.js).
   (2) Ganti SSID/password/reboot/tag modem tidak boleh mengenai
       modem pelanggan lain senomor WA / ID numerik; ambigu
       ditolak jujur, tidak ditebak LIMIT 1.
   Fixture fiktif lokal saja: DB in-memory + ACS palsu, tanpa
   live, WA asli, MikroTik, pembayaran, BC, isolir, atau upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };
console.log('TZ proses:', process.env.TZ || '(bawaan sistem)');

/* ---------- DB fixture ---------- */
const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-26 12:00:00');
db.exec(`
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT DEFAULT '');
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_price INTEGER, promo_cycles INTEGER DEFAULT 0,
  prorate_first_invoice INTEGER DEFAULT 0, use_ppn INTEGER DEFAULT 0,
  ppn_percentage INTEGER DEFAULT 0, use_uso INTEGER DEFAULT 0,
  uso_percentage INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
  phone TEXT DEFAULT '', package_id INTEGER, router_id INTEGER,
  olt_id INTEGER, odp_id INTEGER,
  genieacs_tag TEXT DEFAULT '', pppoe_username TEXT DEFAULT '',
  status TEXT DEFAULT 'active', expired_at TEXT,
  auto_isolate INTEGER DEFAULT 1, isolate_day INTEGER DEFAULT 2,
  connection_type TEXT DEFAULT 'pppoe', mac_address TEXT DEFAULT '',
  hotspot_username TEXT DEFAULT '', onu_sn TEXT DEFAULT '',
  wifi_ssid TEXT DEFAULT '');
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid');
INSERT INTO routers (id, name) VALUES (1, 'Router Fixture');
INSERT INTO packages (id, name, price, billing_type) VALUES
  (1, 'Paket Pascabayar Fixture', 150000, 'postpaid'),
  (2, 'Paket Prabayar Fixture', 100000, 'prepaid');
-- 1 & 2 senomor WA (ejaan 08 vs +628), PPPoE unik masing-masing.
-- 7 & 8 senomor WA tanpa PPPoE/tag/MAC/serial: benar-benar ambigu.
-- 5 tag modemnya '2' = ID numerik pelanggan 2.
INSERT INTO customers (id, name, phone, package_id, router_id,
    pppoe_username, genieacs_tag, status, expired_at) VALUES
  (1, 'Senomor A Fixture', '081200000001', 1, 1, 'user-a', '', 'active', NULL),
  (2, 'Senomor B Fixture', '+6281200000001', 1, 1, 'user-b', '', 'active', NULL),
  (3, 'Unik C Fixture', '081200000003', 1, 1, 'user-c', '', 'active', NULL),
  (4, 'Telepon Saja D Fixture', '81200000004', 1, 1, '', '', 'active', NULL),
  (5, 'Tag ID Orang E Fixture', '081200000005', 1, 1, 'user-e', '2', 'active', NULL),
  (7, 'Ambigu G Fixture', '081200000007', 1, 1, '', '', 'active', NULL),
  (8, 'Ambigu H Fixture', '6281200000007', 1, 1, '', '', 'active', NULL),
  (21, 'Prabayar Fixture', '081200000021', 2, 1, 'prabayar', '', 'suspended',
   '2027-01-02 12:00:00');
`);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};

/* ---------- ACS palsu ---------- */
function makeDevice(id, tags, pppoeUser) {
  const device = {
    _id: id,
    _tags: tags.slice(),
    _acs_server_id: 'fixture',
    _lastInform: new Date().toISOString(),
    InternetGatewayDevice: {
      LANDevice: { 1: { WLANConfiguration: { 1: {
        SSID: { _value: 'SSID-' + id },
        KeyPassphrase: { _value: 'sandi-lama-fixture' }
      } } } },
      WANDevice: { 1: { WANConnectionDevice: { 1: {
        WANPPPConnection: { 1: {
          Username: { _value: pppoeUser || '' }
        } }
      } } } }
    }
  };
  if (pppoeUser) {
    device.VirtualParameters = { pppoeUsername: { _value: pppoeUser } };
  }
  return device;
}
// Urutan sengaja: modem B lebih dulu, sama-sama bertag nomor
// bersama. Pencarian tag nomor lama akan mengembalikan B.
const devB = makeDevice('SN-B', ['081200000001'], 'user-b');
const devA = makeDevice('SN-A', ['081200000001'], 'user-a');
const devC = makeDevice('SN-C', ['081200000003'], 'user-c');
const devE = makeDevice('SN-E', ['2'], 'user-e');
const devG = makeDevice('SN-G', ['081200000007'], '');
const devH = makeDevice('SN-H', ['8'], 'user-c');
const devices = [devB, devA, devC, devE, devG, devH];
const acsPosts = [];
const acsPuts = [];
function deviceMatchesQuery(device, query) {
  const clauses = (query && query.$or) || [];
  return clauses.some((clause) => {
    const [key, value] = Object.entries(clause)[0] || [];
    if (key === '_id') return device._id === value;
    if (key === '_tags') return device._tags.includes(value);
    if (key === '_deviceId._SerialNumber' ||
        key === 'DeviceID.SerialNumber') return device._id === value;
    if (/pppoeUsername|pppUsername|PPPoEUser|Username$/.test(key)) {
      const user = device.VirtualParameters &&
        device.VirtualParameters.pppoeUsername &&
        device.VirtualParameters.pppoeUsername._value;
      return user === value;
    }
    return false;
  });
}
const genieacsStub = {
  getAllACSServers: () => [{ id: 'fixture', name: 'ACS Fixture' }],
  getACSServer: () => ({ id: 'fixture', name: 'ACS Fixture' }),
  dedupeAcsDevices: (list) => list,
  createAxiosInstance: () => ({
    get: async (url, opts) => {
      if (!opts.params.query) return { data: devices.slice() };
      const query = JSON.parse(opts.params.query);
      return { data: devices.filter((d) => deviceMatchesQuery(d, query)) };
    },
    post: async (url, body) => { acsPosts.push({ url, body }); return { data: {} }; },
    put: async (url, body) => { acsPuts.push({ url, body }); return { data: {} }; }
  })
};
const settingsStub = {
  getSetting: (key, def) => (key === 'isolir_day' ? 2 : def),
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(2026, 11, 26, 12, 0, 0),
  getWibNow: () => new Date(2026, 11, 26, 12, 0, 0)
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)config\/genieacs$/.test(request)) return genieacsStub;
  if (/mikrotikService$/.test(request)) {
    return { getActivePppoeSessionsMap: async () => new Map() };
  }
  if (/auditTrailService$/.test(request)) return { logAuditTrail() {} };
  if (request === 'axios') return {};
  return origLoad.apply(this, arguments);
};
const customerSvc = require('../services/customerService');
const customerDevice = require('../services/customerDeviceService');

/* ---------- P1-3: zona WIB kunci ---------- */
const jan2NoonWibMs = Date.UTC(2027, 0, 2, 5, 0, 0); // 12.00 WIB
eq(customerSvc.parseWibDateTimeMs('2027-01-02 12:00:00'), jan2NoonWibMs,
  'expired_at naif 12.00 = 12.00 WIB eksplisit, bukan zona server');
eq(customerSvc.parseWibDateTimeMs('2027-01-02T12:00:00+07:00'), jan2NoonWibMs,
  'ISO +07:00 momen yang sama');
eq(customerSvc.parseWibDateTimeMs('2027-01-02T05:00:00Z'), jan2NoonWibMs,
  'ISO Z momen yang sama');
eq(customerSvc.parseExpiredAtWibMs('2027-01-02'),
  Date.UTC(2027, 0, 2, 16, 59, 59),
  'expired_at tanggal saja = akhir hari 23.59.59 WIB');
ok(Number.isNaN(customerSvc.parseWibDateTimeMs('2027-02-30 12:00:00')),
  'tanggal kalender tidak sah ditolak, tidak digeser diam-diam');
ok(Number.isNaN(customerSvc.parseWibDateTimeMs('bukan-tanggal')),
  'teks rusak = NaN, bukan tebakan zona server');
{
  const prepaid = customerSvc.getCustomerById(21);
  eq(customerSvc.isolirWaStillDue(prepaid, jan2NoonWibMs - 1), false,
    'prabayar 1 ms sebelum habis 12.00 WIB: WA isolir belum sah');
  eq(customerSvc.isolirWaStillDue(prepaid, jan2NoonWibMs), true,
    'prabayar tepat habis 12.00 WIB: WA isolir sah');
  eq(customerSvc.isolirWaStillDue(prepaid, jan2NoonWibMs + 6 * 3600000), true,
    'prabayar habis 6 jam lalu WIB: retry tidak membuka isolir (TZ=UTC lama salah)');
}
eq(customerSvc.calculateExpiredAt('2026-12-26', 30),
  '2027-01-25 23:59:59', 'hitung masa aktif dari tanggal kalender WIB');
eq(customerSvc.calculateExpiredAt('2028-02-10', 30),
  '2028-03-11 23:59:59', 'hitung masa aktif melewati Februari kabisat');
{
  const svc = read('services/customerService.js');
  ok(!svc.includes("new Date(String(customer.expired_at)"),
    'jalur isolirWaStillDue tidak parse expired_at zona server lagi');
  const portal = read('routes/customerPortal.js');
  const api = read('routes/customerAPI.js');
  ok((portal.match(/parseWibDateTimeMs\(inv\.payment_expires_at\)/g) || [])
      .length === 2 &&
     portal.includes('parseWibDateTimeMs(topup.payment_expires_at)'),
    'portal: payment_expires_at naif diparse WIB');
  ok(api.includes('parseWibDateTimeMs(inv.payment_expires_at)') &&
     api.includes('parseWibDateTimeMs(pr.payment_expires_at)'),
    'API: payment_expires_at naif diparse WIB');
}

/* ---------- P1-4: kepemilikan modem persis ---------- */
const rows = () => db.prepare(
  'SELECT id, phone, pppoe_username, genieacs_tag, mac_address, ' +
  'hotspot_username, onu_sn FROM customers').all();
for (const form of ['081200000001', '6281200000001', '+6281200000001',
    '81200000001', '+62 812-0000-0001']) {
  eq([...customerDevice.tokenOwnerIds(form, rows())].sort().join(','), '1,2',
    'normalisasi nomor sama ' + form + ' = pelanggan 1+2');
}
eq(customerDevice.assessDeviceOwnership(devB, 1, rows()).mismatch, true,
  'modem B (PPPoE user-b) terbukti bukan milik A walau tag nomor sama');
eq(customerDevice.assessDeviceOwnership(devA, 1, rows()).ok, true,
  'modem A terbukti milik A dari PPPoE unik walau tag nomor bersama');
eq(customerDevice.assessDeviceOwnership(devG, 7, rows()).ambiguous, true,
  'tag nomor bersama tanpa identitas unik = ambigu');

const actorOf = (id) => ({ type: 'customer', id, customerId: id });
const postsTo = (deviceId) =>
  acsPosts.filter((p) => p.url.includes('/devices/' + deviceId + '/'));

(async () => {
  // Resolver fallback database: nomor bersama tanpa pelanggan
  // tertentu tidak boleh LIMIT 1 menebak baris pertama.
  devA._tags = []; devB._tags = [];
  eq(await customerDevice.resolveDeviceToken('081200000001'), null,
    'resolver nomor bersama tanpa pemilik tertentu: ambigu, tidak menebak');
  eq((await customerDevice.resolveDeviceToken('081200000001',
    { expectedCustomerId: 1 }))._id, 'SN-A',
    'resolver nomor bersama untuk A menemukan modem A via PPPoE unik');
  devA._tags = ['081200000001']; devB._tags = ['081200000001'];

  // Ganti SSID memakai token nomor bersama: hanya modem sendiri.
  let before = acsPosts.length;
  const ssidA = await customerDevice.updateSSID(
    '081200000001', 'WiFi-A-Baru', actorOf(1));
  eq(ssidA.ok, true, 'SSID A via nomor bersama berhasil ke modem A');
  ok(postsTo('SN-A').length > 0 && postsTo('SN-B').length === 0,
    'tulis SSID A hanya ke SN-A, SN-B tidak disentuh');
  eq(db.prepare('SELECT wifi_ssid FROM customers WHERE id=1').get().wifi_ssid,
    'WiFi-A-Baru', 'sinkron wifi_ssid hanya baris A');
  eq(db.prepare('SELECT wifi_ssid FROM customers WHERE id=2').get().wifi_ssid,
    '', 'baris B senomor tidak ikut berubah');

  // Admin tanpa pelanggan tertentu + nomor bersama = tolak ambigu.
  before = acsPosts.length;
  const ssidAdmin = await customerDevice.updateSSID(
    '081200000001', 'WiFi-Tebakan');
  eq(ssidAdmin.ok, false, 'SSID nomor bersama tanpa pemilik tertentu ditolak');
  eq(ssidAdmin.ambiguous, true, 'penolakan admin dinyatakan ambigu jujur');
  eq(acsPosts.length, before, 'penolakan ambigu tidak menulis ke modem mana pun');

  // Ambigu murni (tanpa PPPoE unik): password ditolak, tanpa tulis.
  before = acsPosts.length;
  const pwG = await customerDevice.updatePassword(
    '081200000007', 'sandi-baru-fixture', actorOf(7));
  eq(pwG.ok, false, 'password ambigu senomor tanpa identitas unik ditolak');
  eq(pwG.ambiguous, true, 'password ambigu dinyatakan jujur');
  ok(/lebih dari satu pelanggan/.test(pwG.message),
    'pesan ambigu menjelaskan nomor dipakai bersama');
  eq(acsPosts.length, before, 'password ambigu tidak menulis ke modem mana pun');

  // ID numerik '2' yang juga tag modem E: password B hanya ke SN-B.
  const pwB = await customerDevice.updatePassword(
    '2', 'sandi-b-fixture', actorOf(2));
  eq(pwB.ok, true, 'password B via ID numerik berhasil ke modem B sendiri');
  ok(postsTo('SN-B').length > 0 && postsTo('SN-E').length === 0,
    'ID numerik tidak mengenai modem E bertag ID itu');

  // ID numerik H, modem bertag '8' PPPoE orang lain: tolak.
  before = acsPosts.length;
  const pwH = await customerDevice.updatePassword(
    '8', 'sandi-h-fixture', actorOf(8));
  eq(pwH.ok, false, 'password ID numerik modem orang lain ditolak');
  eq(pwH.ownershipRejected, true, 'penolakan kepemilikan ditandai untuk rute');
  eq(acsPosts.length, before, 'penolakan ID numerik tidak menulis');

  // Reboot: ambigu ditolak, milik sendiri jalan.
  before = acsPosts.length;
  const rebootG = await customerDevice.requestReboot(
    '081200000007', actorOf(7));
  eq(rebootG.ok, false, 'reboot ambigu senomor ditolak');
  eq(acsPosts.length, before, 'reboot ambigu tidak terkirim');
  const rebootA = await customerDevice.requestReboot('user-a', actorOf(1));
  eq(rebootA.ok, true, 'reboot modem sendiri via PPPoE unik jalan');
  ok(postsTo('SN-A').some((p) => p.body && p.body.name === 'reboot'),
    'reboot terkirim ke SN-A');

  // Baca data: hanya modem sendiri yang ditampilkan.
  const dataA = await customerDevice.getCustomerDeviceData(
    '081200000001', { expectedCustomerId: 1 });
  eq(dataA && dataA.pppoeUsername, 'user-a',
    'data modem A yang tampil, bukan modem B senomor');
  eq(await customerDevice.getCustomerDeviceData(
    '081200000007', { expectedCustomerId: 7 }), null,
    'data modem ambigu tidak ditampilkan sebagai milik sendiri');

  // Ganti tag: ambigu ditolak tanpa PUT, milik sendiri jalan.
  const tagG = await customerDevice.updateCustomerTag(
    '081200000007', 'tag-baru-g', { expectedCustomerId: 7 });
  eq(tagG.ok, false, 'ganti tag ambigu senomor ditolak');
  eq(acsPuts.length, 0, 'ganti tag ambigu tidak menulis ACS');
  const tagC = await customerDevice.updateCustomerTag(
    '081200000003', 'tag-baru-c', { expectedCustomerId: 3 });
  eq(tagC.ok, true, 'ganti tag modem sendiri jalan');
  ok(acsPuts.length === 1 && acsPuts[0].url.includes('SN-C'),
    'ganti tag hanya menulis SN-C');

  // Portal: satu daftar ACS, modem sendiri walau hasil pertama
  // modem orang lain bertag sama; alasan gagal dibedakan.
  const profA = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 1, pppoe_username: 'user-a', phone: '081200000001' });
  eq(profA.reason, 'ok', 'portal profil A alasan ok');
  eq(profA.deviceData && profA.deviceData.pppoeUsername, 'user-a',
    'portal profil A menampilkan modem A, bukan hasil pertama B');
  const profG = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 7, phone: '081200000007' });
  eq(profG.deviceData, null, 'portal profil ambigu tidak menampilkan modem');
  eq(profG.reason, 'ambiguous', 'portal profil ambigu alasan jujur');
  const profNone = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 4, phone: '81200000004' });
  eq(profNone.reason, 'not_found', 'portal tanpa modem alasan not_found');
  const dash = read('views/dashboard.ejs');
  ok(dash.includes('viewport-fit=cover') &&
     dash.includes('grid-template-columns:repeat(6,1fr)') &&
     dash.includes("valEl.innerText = '0'"),
    'portal HP: viewport cover, grid aksi penuh, gauge 0 Mbps');
  ok(read('routes/customerPortal.js')
      .includes('getCustomerDeviceDataForProfile(profile)'),
    'dashboard portal satu resolusi profil, bukan query paralel');

  // Wiring rute pelanggan: actor persis + pesan kepemilikan.
  const portal = read('routes/customerPortal.js');
  const api = read('routes/customerAPI.js');
  ok(portal.includes("updateSSID(token, ssid,\n      { type: 'customer', id: profile.id, customerId: profile.id })") &&
     portal.includes('ownershipResult'),
    'portal SSID/password/reboot memakai actor pelanggan persis');
  ok(api.includes("updateSSID(token, newSsid,\n        { type: 'customer', id: customer.id, customerId: customer.id })") &&
     api.includes('ownershipResult'),
    'API SSID/password/reboot memakai actor pelanggan persis');
  const deviceSvc = read('services/customerDeviceService.js');
  ok(!/WHERE phone = \? OR id = \?[\s\S]{0,200}LIMIT 1/.test(deviceSvc),
    'resolver tidak ada lagi fallback LIMIT 1 tebakan');

  console.log(`\n${n} pemeriksaan P1 zona WIB + kepemilikan modem lulus.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
