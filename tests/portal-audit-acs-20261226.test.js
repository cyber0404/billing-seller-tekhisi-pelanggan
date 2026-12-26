'use strict';
/* Audit ACS portal pelanggan 26 Des 2026: konflik data penuh,
   hitungan pengguna tidak dobel, cache gagal/partial, Poll
   ONU 0 jalur + dedupe modem sama, SSID slot 5/lain, RX
   -51, token serial/hotspot, dashboard tanpa modem tidak
   menggantung. Fixture fiktif saja: DB in-memory + ACS
   palsu, tanpa live/WA/BC/isolir/pembayaran/upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, l) => { assert.ok(c, l); n++; console.log('ok -', l); };
const eq = (a, b, l) => { assert.strictEqual(a, b, l); n++; console.log('ok -', l); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, phone TEXT,
  pppoe_username TEXT, genieacs_tag TEXT, mac_address TEXT,
  hotspot_username TEXT, onu_sn TEXT, wifi_ssid TEXT DEFAULT '');
INSERT INTO customers VALUES
 (1,'081200000101','user-a','tag-a','AA:BB:CC:DD:EE:01','hot-a','SN-A',''),
 (2,'081200000102','user-b','tag-b','','hot-b','SN-B',''),
 (3,'081200000103','user-c','tag-c','AA:BB:CC:DD:EE:03','hot-c','SN-C',''),
 (4,'081200000104','user-d','','','','SN-D',''),
 (5,'081200000105','user-e','','','','SN-E',''),
 (6,'081200000106','user-f','tag-f','','hot-f','SN-F',''),
 (7,'081200000107','user-g','','','','SN-G','');`);
db.getAppSetting = (k, d = null) => d;

const V = (v) => ({ _value: v });
function makeDevice(id, pppoe, extra = {}) {
  return {
    _id: id, _tags: extra.tags || [],
    _lastInform: new Date().toISOString(),
    VirtualParameters: { pppoeUsername: V(pppoe) },
    InternetGatewayDevice: {
      DeviceInfo: { SerialNumber: V(id) },
      LANDevice: { 1: { WLANConfiguration: { 1: {
        SSID: V('WiFi-' + id), Enable: V(true),
        AssociatedDevice: {}
      } } } },
      WANDevice: { 1: { WANConnectionDevice: { 1: {
        WANPPPConnection: { 1: { Username: V(pppoe) } } } } } }
    },
    ...extra.rest
  };
}
const devA = makeDevice('SN-A', 'user-a', { tags: ['tag-a'] });
const devB = makeDevice('SN-B', 'user-b', { tags: ['SN-A'] });
const devF = makeDevice('SN-F', 'user-f', { tags: ['tag-f'] });
const devG = makeDevice('SN-G', 'user-g');
const devE = { _id: 'SN-E', _tags: [],
  _lastInform: new Date().toISOString(),
  VirtualParameters: { pppoeUsername: V('user-e') } };

const state = {
  servers: [{ id: 'fixture', name: 'ACS Fixture' }],
  listDevices: [],
  listMode: 'ok', // ok | fail | partial (server ke-2 gagal)
  listCalls: 0,
  lastProjection: '',
  pool: [devA, devB, devF, devG, devE],
  queryHandler: null,
  queries: [],
  posts: []
};
function clauseValues(query) {
  return ((query && query.$or) || []).flatMap((c) => Object.values(c));
}
function defaultMatch(device, query) {
  const clauses = (query && query.$or) || [];
  if (!query.$or) return device._id === query._id;
  return clauses.some((clause) => {
    const [key, value] = Object.entries(clause)[0] || [];
    if (key === '_id') return device._id === value;
    if (key === '_tags') return (device._tags || []).includes(value);
    if (/SerialNumber$/.test(key)) return device._id === value;
    if (/pppoeUsername|pppUsername|PPPoEUser|Username$/.test(key)) {
      return device.VirtualParameters?.pppoeUsername?._value === value;
    }
    return false;
  });
}
const genieacsStub = {
  getAllACSServers: () => state.servers,
  getACSServer: () => ({ id: 'fixture', name: 'ACS Fixture' }),
  dedupeAcsDevices: (l) => l,
  createAxiosInstance: (server) => ({
    get: async (url, opts) => {
      if (!opts.params.query) {
        state.listCalls++;
        state.lastProjection = opts.params.projection || '';
        if (state.listMode === 'fail') throw new Error('ACS fixture mati');
        if (state.listMode === 'partial' && server.id === 'fixture2') {
          throw new Error('ACS fixture 2 mati');
        }
        return { data: state.listDevices.slice() };
      }
      const q = JSON.parse(opts.params.query);
      state.queries.push(q);
      if (state.queryHandler) return { data: await state.queryHandler(q) };
      return { data: state.pool.filter((d) => defaultMatch(d, q)) };
    },
    post: async (url, body) => {
      state.posts.push({ url, body }); return { data: {} };
    },
    put: async () => ({ data: {} })
  })
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) {
    return { getSettingsWithCache: () => ({}) };
  }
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
const svc = require('../services/customerDeviceService');
const actor = (id) => ({ type: 'customer', id, customerId: id });
function resetList(devices, mode = 'ok') {
  svc.invalidateAcsListCache();
  state.listDevices = devices;
  state.listMode = mode;
  state.listCalls = 0;
  state.queryHandler = null;
  state.queries = [];
}

(async () => {
  /* 1) fetchFullDevice hanya _id persis, bukan tag */
  state.queries = [];
  const fullA = await svc.fetchFullDevice('SN-A');
  eq(fullA && fullA._id, 'SN-A',
    'fetchFullDevice _id persis, bukan modem bertag SN-A');
  eq(JSON.stringify(state.queries[state.queries.length - 1]),
    JSON.stringify({ _id: 'SN-A' }),
    'query data penuh hanya {_id}, tanpa _tags');
  eq(await svc.fetchFullDevice('tag-a'), null,
    'fetchFullDevice tag bukan _id = tidak ditemukan');

  /* 1) finishOwn: data penuh konflik tidak tampil dari projection */
  const projectionA = makeDevice('SN-A', 'user-a', { tags: ['tag-a'] });
  projectionA.InternetGatewayDevice.LANDevice[1]
    .WLANConfiguration[1].SSID = V('SSID-Projection');
  const conflictFull = makeDevice('SN-A', 'user-b');
  resetList([projectionA]);
  state.queryHandler = async (q) =>
    q._id === 'SN-A' ? [conflictFull] : [];
  const profConflict = await svc.getCustomerDeviceDataForProfile(
    { id: 1, pppoe_username: 'user-a', phone: '081200000101' });
  eq(profConflict.deviceData, null,
    'data penuh milik pelanggan lain: projection tidak ditampilkan');
  eq(profConflict.reason, 'mismatch', 'konflik data penuh alasan mismatch');

  /* 1) jalur getCustomerDeviceData: base projection + full konflik */
  state.queryHandler = async (q) => {
    if (q._id === 'SN-A') return [conflictFull];
    return [{ _id: 'SN-A', _tags: ['tag-a'] }];
  };
  eq(await svc.getCustomerDeviceData('tag-a', { expectedCustomerId: 1 }),
    null, 'getCustomerDeviceData full konflik = null, bukan base');

  /* 2) Jumlah pengguna tidak dobel */
  const counted = makeDevice('SN-D', 'user-d');
  const wlan = counted.InternetGatewayDevice.LANDevice[1].WLANConfiguration;
  wlan[1] = { SSID: V('Dua'), Enable: V(true),
    TotalAssociations: V(3), AssociatedDeviceNumberOfEntries: V(3),
    Associations: V(3) };
  wlan[5] = { SSID: V('Lima'), Enable: V(true),
    TotalAssociations: V(2), AssociatedDeviceNumberOfEntries: V(2),
    Associations: V(2) };
  counted.InternetGatewayDevice.LANDevice[1].Hosts =
    { HostNumberOfEntries: V(5) };
  eq(svc.mapDeviceData(counted, 'user-d').totalAssociations, 5,
    'hitungan per band satu sumber: 3+2=5, bukan jumlah semua parameter');
  counted.VirtualParameters.activedevices = V(7);
  eq(svc.mapDeviceData(counted, 'user-d').totalAssociations, 7,
    'VirtualParameter total satu sumber, tidak ditambah band/host');
  delete counted.VirtualParameters.activedevices;
  const hostOnly = makeDevice('SN-D', 'user-d');
  hostOnly.InternetGatewayDevice.LANDevice[1].WLANConfiguration = {};
  hostOnly.InternetGatewayDevice.LANDevice[1].Hosts = {
    HostNumberOfEntries: V(4),
    Host: {
      1: { HostName: V('hp'), IPAddress: V('192.168.1.2'),
        MACAddress: V('AA:BB:CC:DD:EE:09'), Active: V(true) },
      2: { HostName: V('hp'), IPAddress: V('192.168.1.3'),
        MACAddress: V('aa-bb-cc-dd-ee-09'), Active: V(true) }
    }
  };
  const hostMapped = svc.mapDeviceData(hostOnly, 'user-d');
  eq(hostMapped.connectedUsers.length, 1,
    'pengguna MAC sama dari tabel host tidak dobel di daftar');
  eq(hostMapped.totalAssociations, 4,
    'tanpa hitungan band, HostNumberOfEntries satu sumber');

  /* 5) SSID slot 5/lain + RX -51 */
  const slot5 = makeDevice('SN-D', 'user-d');
  const w5 = slot5.InternetGatewayDevice.LANDevice[1].WLANConfiguration;
  w5[1] = { SSID: V('Lama-Mati'), Enable: V(false) };
  w5[5] = { SSID: V('WiFi-Lima'), Enable: V(true) };
  slot5.VirtualParameters.RXPower = V('-51');
  const mapped5 = svc.mapDeviceData(slot5, 'user-d');
  eq(mapped5.ssid, 'WiFi-Lima', 'SSID slot 5 menyala dibaca');
  eq(mapped5.rxPower, '-51.00', 'RX -51 dBm tidak menjadi -0,51');
  const slot3 = makeDevice('SN-D', 'user-d');
  slot3.InternetGatewayDevice.LANDevice[1].WLANConfiguration =
    { 3: { SSID: V('WiFi-Tiga'), Enable: V(true) } };
  slot3.VirtualParameters.RXPower = V('-2150');
  const mapped3 = svc.mapDeviceData(slot3, 'user-d');
  eq(mapped3.ssid, 'WiFi-Tiga', 'SSID slot lain yang ada dibaca');
  eq(mapped3.rxPower, '-21.50', 'RX centi-dBm -2150 tetap -21,50');
  eq(svc.normalizeRxPowerValue('-50'), '-50.00', 'RX -50 dBm langsung');

  /* 3) Cache gagal tidak disimpan 30 dtk, lalu pulih */
  resetList([], 'fail');
  state.queryHandler = async () => [];
  const fail1 = await svc.getCustomerDeviceDataForProfile(
    { id: 7, pppoe_username: 'user-g', phone: '081200000107' });
  eq(fail1.reason, 'acs_unavailable', 'daftar ACS gagal = tidak terjangkau');
  const callsAfterFail = state.listCalls;
  await svc.getCustomerDeviceDataForProfile(
    { id: 7, pppoe_username: 'user-g', phone: '081200000107' });
  ok(state.listCalls > callsAfterFail,
    'kegagalan daftar tidak disimpan cache 30 detik');
  state.listMode = 'ok';
  state.listDevices = [devG];
  const recovered = await svc.getCustomerDeviceDataForProfile(
    { id: 7, pppoe_username: 'user-g', phone: '081200000107' });
  eq(recovered.reason, 'ok', 'ACS pulih langsung terbaca tanpa tunggu cache');

  /* 3) Partial/failedServers = ACS tidak terjangkau, bukan not_found */
  state.servers = [{ id: 'fixture', name: 'ACS Fixture' },
    { id: 'fixture2', name: 'ACS Fixture 2' }];
  resetList([], 'partial');
  state.queryHandler = async () => [];
  const partial = await svc.getCustomerDeviceDataForProfile(
    { id: 7, pppoe_username: 'user-g', phone: '081200000107' });
  eq(partial.reason, 'acs_unavailable',
    'partial ACS alasan tidak terjangkau, bukan not_found');
  eq(partial.partial, true, 'partial diteruskan ke pemanggil');
  eq(partial.failedServers.length, 1, 'failedServers diteruskan');
  const callsPartial = state.listCalls;
  await svc.getCustomerDeviceDataForProfile(
    { id: 7, pppoe_username: 'user-g', phone: '081200000107' });
  ok(state.listCalls > callsPartial, 'hasil partial tidak disimpan cache');
  state.servers = [{ id: 'fixture', name: 'ACS Fixture' }];

  /* 3+4) Poll membatalkan cache + dedupe modem sama */
  resetList([devF]);
  const profF1 = await svc.getCustomerDeviceDataForProfile(
    { id: 6, pppoe_username: 'user-f', phone: '081200000106' });
  eq(profF1.reason, 'ok', 'profil F modem tampil');
  ok(state.lastProjection.includes(
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID'),
    'projection daftar memuat SSID slot 5');
  ok(state.lastProjection.includes(
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.3.SSID'),
    'projection daftar memuat SSID slot lain');
  const callsCached = state.listCalls;
  await svc.getCustomerDeviceDataForProfile(
    { id: 6, pppoe_username: 'user-f', phone: '081200000106' });
  eq(state.listCalls, callsCached, 'hasil utuh tetap cache 30 detik');
  state.posts = [];
  const polls = await Promise.all([
    svc.requestRefresh('user-f', actor(6)),
    svc.requestRefresh('tag-f', actor(6)),
    svc.requestRefresh('SN-F', actor(6))
  ]);
  ok(polls.every((r) => r.ok), 'Poll token kandidat semua ok');
  eq(state.posts.length, 2,
    'token kandidat modem sama hanya memoll sekali (2 jalur)');
  ok(polls.filter((r) => r.deduped).length >= 2,
    'Poll duplikat modem sama ditandai deduped');
  const pollAgain = await svc.requestRefresh('hot-f', actor(6));
  eq(pollAgain.deduped, true, 'Poll ulang modem sama deduped');
  eq(state.posts.length, 2, 'Poll deduped tidak menambah task ACS');
  await svc.getCustomerDeviceDataForProfile(
    { id: 6, pppoe_username: 'user-f', phone: '081200000106' });
  ok(state.listCalls > callsCached,
    'Poll ONU membatalkan cache daftar ACS');

  /* 4) Poll 0 jalur = gagal jujur */
  state.posts = [];
  const zero = await svc.requestRefresh('user-e', actor(5));
  eq(zero.ok, false, 'Poll 0 jalur bukan sukses');
  ok(/tidak ada jalur/.test(zero.message), 'pesan 0 jalur jujur');
  eq(state.posts.length, 0, 'Poll 0 jalur tidak mengirim task');

  /* Guard tulis tidak dilonggarkan */
  state.posts = [];
  const guard = await svc.updateSSID('user-a', 'Baru', actor(2));
  eq(guard.ok, false, 'guard tulis modem orang lain tetap ditolak');
  eq(state.posts.length, 0, 'guard tulis tidak menulis ke modem lain');

  /* 6) Token serial ONU + hotspot tercatat */
  const portal = fs.readFileSync(path.join(__dirname, '..',
    'routes/customerPortal.js'), 'utf8');
  const fnStart = portal.indexOf('function buildCustomerDeviceTokens');
  const fnEnd = portal.indexOf('\n}\n', fnStart);
  const fn = portal.slice(fnStart, fnEnd);
  ok(fn.includes('profile?.onu_sn'), 'token kandidat memuat serial ONU');
  ok(fn.includes('profile?.hotspot_username'),
    'token kandidat memuat hotspot username tercatat');
  ok(fn.indexOf('pppoe_username') < fn.indexOf('onu_sn') &&
     fn.indexOf('onu_sn') < fn.indexOf('hotspot_username') &&
     fn.indexOf('hotspot_username') < fn.indexOf('profile?.phone'),
    'urutan token: PPPoE/tag, serial, hotspot, MAC, nomor terakhir');

  /* 7) Dashboard tanpa modem: sejajar terbatas + batas waktu */
  resetList([]);
  let concurrent = 0; let maxConcurrent = 0; let started = 0;
  state.queryHandler = async () => {
    started++; concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await sleep(400);
    concurrent--;
    return [];
  };
  const t0 = Date.now();
  const slow = await svc.getCustomerDeviceDataForProfile({
    id: 3, pppoe_username: 'user-c', genieacs_tag: 'tag-c',
    onu_sn: 'SN-C', mac_address: 'AA:BB:CC:DD:EE:03',
    hotspot_username: 'hot-c', phone: '081200000103'
  }, { directDeadlineMs: 120, directConcurrency: 3 });
  const elapsed = Date.now() - t0;
  ok(elapsed < 350, `pencarian langsung berhenti di batas waktu (${elapsed}ms)`);
  eq(slow.reason, 'acs_unavailable', 'timeout jujur ACS tidak terjangkau');
  eq(slow.timedOut, true, 'timeout ditandai');
  eq(maxConcurrent, 3, 'identitas dicoba sejajar terbatas 3');
  eq(started, 3, 'batch berikutnya tidak dimulai sesudah timeout');

  /* 7+6) Pencarian langsung hotspot ketemu modem sendiri */
  resetList([]);
  const devC = makeDevice('SN-C', 'user-c');
  state.queryHandler = async (q) => {
    if (q._id === 'SN-C') return [devC];
    return clauseValues(q).includes('hot-c') ? [devC] : [];
  };
  const directHot = await svc.getCustomerDeviceDataForProfile({
    id: 3, pppoe_username: 'user-c', genieacs_tag: 'tag-c',
    onu_sn: 'SN-C', mac_address: 'AA:BB:CC:DD:EE:03',
    hotspot_username: 'hot-c', phone: '081200000103'
  });
  eq(directHot.reason, 'ok', 'pencarian langsung hotspot ketemu modem sendiri');
  eq(directHot.deviceData.pppoeUsername, 'user-c',
    'modem hasil pencarian langsung tampil');

  console.log(`\n${n} pemeriksaan audit ACS portal lulus.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
