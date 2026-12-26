'use strict';
/* Portal ACS semua pelanggan: username PPPoE di jalur WAN lain,
   RX/SSID jalur lain, daftar ACS kosong -> pencarian langsung
   identitas sendiri. Guard tulis tidak dilonggarkan. Fixture saja. */
const assert = require('assert');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, l) => { assert.ok(c, l); n++; console.log('ok -', l); };
const eq = (a, b, l) => { assert.strictEqual(a, b, l); n++; console.log('ok -', l); };

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, phone TEXT,
  pppoe_username TEXT, genieacs_tag TEXT, mac_address TEXT,
  hotspot_username TEXT, onu_sn TEXT, wifi_ssid TEXT DEFAULT '');
INSERT INTO customers VALUES
 (1,'081200000011','user-wan2','','','','',''),
 (2,'081200000012','user-lain','','','','',''),
 (3,'081200000013','user-direct','','','','','');`);
db.getAppSetting = (k, d = null) => d;

// Modem 1: PPPoE hanya WANDevice.2, RX jalur ZTE, SSID Device.WiFi.
const dev1 = { _id: 'SN-WAN2', _tags: [],
  _lastInform: new Date().toISOString(),
  InternetGatewayDevice: {
    WANDevice: { 2: { WANConnectionDevice: { 1: {
      WANPPPConnection: { 1: { Username: { _value: 'user-wan2' } } } } },
      X_ZTE_GponInterfaceConfig: { RXPower: { _value: '-21.50' } } } },
    LANDevice: { 1: { WLANConfiguration: { 1: {} } } } },
  Device: { WiFi: { SSID: { 1: { SSID: { _value: 'WiFi-WAN2' } } } } } };
// Modem 3 hanya ketemu query langsung (tidak di daftar).
const dev3 = { _id: 'SN-DIRECT', _tags: [],
  _lastInform: new Date().toISOString(),
  VirtualParameters: { pppoeUsername: { _value: 'user-direct' },
    RXPower: { _value: '-19.25' }, WlanSSID: { _value: 'WiFi-Direct' } },
  InternetGatewayDevice: { LANDevice: { 1: { WLANConfiguration:
    { 1: { SSID: { _value: 'WiFi-Direct' } } } } } } };
const listDevices = [dev1];
let lastProjection = '';
const posts = [];
function matches(device, query) {
  return ((query && query.$or) || []).some((clause) => {
    const [key, value] = Object.entries(clause)[0] || [];
    if (key === '_id') return device._id === value;
    if (key === '_tags') return device._tags.includes(value);
    const user = device.VirtualParameters?.pppoeUsername?._value ||
      device.InternetGatewayDevice?.WANDevice?.[2]
        ?.WANConnectionDevice?.[1]?.WANPPPConnection?.[1]
        ?.Username?._value;
    return /Username$|pppoeUsername/.test(key) && user === value;
  });
}
const genieacsStub = {
  getAllACSServers: () => [{ id: 'fixture', name: 'ACS Fixture' }],
  getACSServer: () => ({ id: 'fixture', name: 'ACS Fixture' }),
  dedupeAcsDevices: (l) => l,
  createAxiosInstance: () => ({
    get: async (url, opts) => {
      if (!opts.params.query) {
        lastProjection = opts.params.projection || '';
        return { data: listDevices.slice() };
      }
      const q = JSON.parse(opts.params.query);
      return { data: [dev1, dev3].filter((d) => matches(d, q)) };
    },
    post: async (url, body) => { posts.push({ url, body }); return { data: {} }; },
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
const customerDevice = require('../services/customerDeviceService');

(async () => {
  const p1 = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 1, pppoe_username: 'user-wan2', phone: '081200000011' });
  eq(p1.reason, 'ok', 'pelanggan PPPoE WANDevice.2 ketemu modem sendiri');
  eq(p1.deviceData.pppoeUsername, 'user-wan2', 'username tampil');
  eq(p1.deviceData.rxPower, '-21.50', 'RX jalur ZTE tampil');
  eq(p1.deviceData.ssid, 'WiFi-WAN2', 'SSID Device.WiFi tampil');
  eq(p1.deviceData.status, 'Online', 'status Online tampil');
  for (const path of [
    'InternetGatewayDevice.WANDevice.2.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'Device.PPP.Interface.2.Username',
    'InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RXPower',
    'Device.WiFi.SSID.1.SSID']) {
    ok(lastProjection.includes(path), 'projection daftar ACS memuat ' + path);
  }
  const p3 = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 3, pppoe_username: 'user-direct', phone: '081200000013' });
  eq(p3.reason, 'ok', 'daftar kosong: pencarian langsung identitas sendiri ketemu');
  eq(p3.deviceData.rxPower, '-19.25', 'RX modem direct tampil');
  eq(p3.deviceData.ssid, 'WiFi-Direct', 'SSID modem direct tampil');
  const p2 = await customerDevice.getCustomerDeviceDataForProfile(
    { id: 2, pppoe_username: 'user-lain', phone: '081200000012' });
  eq(p2.deviceData, null, 'pelanggan tanpa modem tidak dapat modem orang lain');
  eq(p2.reason, 'not_found', 'alasan not_found jujur');
  const before = posts.length;
  const ssid = await customerDevice.updateSSID('user-wan2', 'Baru',
    { type: 'customer', id: 2, customerId: 2 });
  eq(ssid.ok, false, 'guard tulis: pelanggan lain tetap ditolak');
  eq(posts.length, before, 'guard tulis: tidak ada tulis ke modem orang lain');
  console.log(`\n${n} pemeriksaan portal ACS semua pelanggan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
