'use strict';
/* Portal ringan 27 Des 2026: refresh tidak menunggu ACS,
   fallback endpoint tidak dobel timeout, server sejajar,
   cache basi dilayani + refresh latar, logo kecil, polling
   trafik sopan. Fixture fiktif, tanpa live/pembayaran. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, l) => { assert.ok(c, l); n++; console.log('ok -', l); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.join(__dirname, '..');

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, phone TEXT,
  pppoe_username TEXT, genieacs_tag TEXT, mac_address TEXT,
  hotspot_username TEXT, onu_sn TEXT, wifi_ssid TEXT DEFAULT '');
INSERT INTO customers VALUES
 (1,'081200000101','user-a','tag-a','','hot-a','SN-A','');`);
db.getAppSetting = (k, d = null) => d;
const V = (v) => ({ _value: v });
const devA = { _id: 'SN-A', _tags: ['tag-a'],
  _lastInform: new Date().toISOString(),
  VirtualParameters: { pppoeUsername: V('user-a') },
  InternetGatewayDevice: { DeviceInfo: { SerialNumber: V('SN-A') },
    LANDevice: { 1: { WLANConfiguration: { 1: {
      SSID: V('WiFi-A'), Enable: V(true), AssociatedDevice: {} } } } },
    WANDevice: { 1: { WANConnectionDevice: { 1: {
      WANPPPConnection: { 1: { Username: V('user-a') } } } } } } } };

const state = { servers: [{ id: 's1', name: 'ACS1' }],
  listMode: 'ok', listDelayMs: 0, listCalls: [], queryCalls: [] };
const genieacsStub = {
  getAllACSServers: () => state.servers,
  getACSServer: () => ({ id: 's1', name: 'ACS1' }),
  dedupeAcsDevices: (l) => l,
  createAxiosInstance: (server) => ({
    get: async (url, opts) => {
      if (!opts.params.query) {
        state.listCalls.push(server.id + url);
        if (state.listDelayMs) await sleep(state.listDelayMs);
        if (state.listMode === 'timeout') {
          const e = new Error('timeout of 8000ms exceeded');
          e.code = 'ECONNABORTED'; throw e;
        }
        if (state.listMode === 'missing' && url === '/devices') {
          const e = new Error('404'); e.response = { status: 404 };
          throw e;
        }
        return { data: [devA] };
      }
      state.queryCalls.push(server.id + url);
      if (state.listMode === 'timeout') { const e = new Error('timeout'); e.code = 'ECONNABORTED'; throw e; }
      if (state.listDelayMs) await sleep(state.listDelayMs);
      return { data: [devA] };
    },
    post: async () => ({ data: {} }),
    put: async () => ({ data: {} })
  })
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'axios') return {};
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
  return origLoad.apply(this, arguments);
};
const svc = require('../services/customerDeviceService');

(async () => {
  const profile = { id: 1, phone: '081200000101',
    pppoe_username: 'user-a', genieacs_tag: 'tag-a' };

  /* 1) Timeout daftar TIDAK membayar endpoint kedua */
  svc.invalidateAcsListCache();
  state.listMode = 'timeout'; state.listCalls = [];
  let r = await svc.getCustomerDeviceDataForProfile(profile,
    { directDeadlineMs: 200, fullDeviceTimeoutMs: 200 });
  ok(state.listCalls.length === 1 &&
     state.listCalls[0].endsWith('/devices'),
     'timeout ACS: endpoint kedua tidak dicoba (bukan 8+8 dtk)');
  ok(r.reason === 'acs_unavailable', 'timeout alasan jujur acs_unavailable');

  /* 2) Endpoint 404 tetap fallback */
  svc.invalidateAcsListCache();
  state.listMode = 'missing'; state.listCalls = [];
  r = await svc.getCustomerDeviceDataForProfile(profile);
  ok(state.listCalls.length === 2, '404: fallback /api/devices tetap jalan');
  ok(r.reason === 'ok' && r.deviceData, 'modem sendiri tetap terbaca');

  /* 3) Cache segar nol panggilan; basi dilayani + latar */
  state.listMode = 'ok'; state.listCalls = [];
  r = await svc.getCustomerDeviceDataForProfile(profile);
  ok(state.listCalls.length === 0, 'cache segar: refresh nol panggilan ACS');
  const stale = await svc.listAllDevicesCached(Date.now() + 60000);
  ok(stale && stale.ok && stale.devices.length === 1,
     'cache basi dilayani seketika');
  await sleep(50);
  ok(state.listCalls.length === 1, 'refresh latar berjalan sekali');

  /* 4) Dua server sejajar, bukan berurutan */
  svc.invalidateAcsListCache();
  state.servers = [{ id: 's1', name: 'ACS1' }, { id: 's2', name: 'ACS2' }];
  state.listDelayMs = 300; state.listCalls = [];
  let t0 = Date.now();
  await svc.listAllDevicesCached();
  const parallelMs = Date.now() - t0;
  ok(parallelMs < 550,
     'dua server sejajar ' + parallelMs + 'ms (berurutan >=600ms)');
  state.listDelayMs = 0; state.servers = [{ id: 's1', name: 'ACS1' }];

  /* 5) Sumber: dashboard deadline + endpoint + view ringan */
  const route = fs.readFileSync(
    path.join(root, 'routes/customerPortal.js'), 'utf8');
  ok(/reason: 'loading' \}\), 1500\)/.test(route),
     'dashboard menunggu ACS maks 1,5 dtk');
  ok(route.includes("router.get('/api/device-status'"),
     'endpoint device-status ada');
  const view = fs.readFileSync(
    path.join(root, 'views/dashboard.ejs'), 'utf8');
  ok(view.includes('pwa-192.png') &&
     !view.includes('/img/logo.png'),
     'logo navbar kecil satu URL');
  ok(view.includes('rel="preconnect" href="https://cdn.jsdelivr.net"'),
     'preconnect CDN');
  ok(view.includes('defer src="https://cdn.jsdelivr.net/npm/bootstrap'),
     'bootstrap JS defer');
  ok(!view.includes('gobes-error-text'),
     'tag gobes-error-text dobel dihapus dari dashboard');
  ok(view.includes('document.hidden || trafficInFlight'),
     'polling trafik berhenti tab tersembunyi + anti tumpang');
  ok(view.includes("fetch('/customer/api/device-status'"),
     'dashboard pending memantau device-status');
  const logoSmall = fs.statSync(
    path.join(root, 'public/img/pwa-192.png')).size;
  const logoBig = fs.statSync(
    path.join(root, 'public/img/logo-gn.png')).size;
  ok(logoSmall < logoBig / 5,
     'logo kecil ' + logoSmall + 'B vs ' + logoBig + 'B');
  const sw = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
  ok(!sw.includes('pwa-icon.svg') && !sw.includes('pwa-512') &&
     !sw.includes('/img/logo.png'),
     'precache SW tanpa ikon raksasa/dobel');
  ok(sw.includes("path.startsWith('/customer/')"),
     'SW tetap tidak meng-cache halaman pelanggan');

  const svcSrc = fs.readFileSync(
    path.join(root, 'services/customerDeviceService.js'), 'utf8');
  ok(svcSrc.includes('function identityIndex(rows)'),
     'indeks identitas sekali, bukan scan per token');
  ok(svcSrc.includes('activePppoeSessionsMapCached'),
     'peta PPPoE MikroTik cache single-flight');
  const routeSrc2 = fs.readFileSync(
    path.join(root, 'routes/customerPortal.js'), 'utf8');
  ok(routeSrc2.includes('pppoeTrafficResponseCache'),
     'respons trafik cache 2 dtk single-flight');
  console.log('\n' + n + ' pemeriksaan lulus');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
