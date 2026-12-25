'use strict';
/**
 * Uji fixture NOC display (services/nocService.js + mikrotik_display.ejs).
 * MikroTik PPPoE & Voucher, ACS, dan DB di-stub: tidak menyentuh server
 * live, pembayaran, atau manifest update.
 * Jalankan: node scripts/test-noc-display.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (actual, expected, msg) => {
  checks++; assert.strictEqual(actual, expected, `${msg}: ${actual} !== ${expected}`);
};
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };

// ─── Fixture state (diubah antar skenario) ──────────────────────────────────
let settings = {};
let axiosBehavior = async () => ({ data: [] });
let acsDeviceRows = [];
let extraAcsServers = [];
let counters = { wanRx: 1_000_000, wanTx: 500_000, ppp1Tx: 200_000, ppp1Rx: 50_000, hsTx: 300_000, hsRx: 60_000, vWanRx: 700_000, vWanTx: 650_000 };

const dbStub = {
  prepare(sql) {
    const q = String(sql);
    return {
      all() {
        if (q.includes('voucher_batches') || q.includes('FROM vouchers') ||
            q.includes('voucher_packages') || q.includes("connection_type = 'hotspot'")) {
          return [{ router_id: 2 }];
        }
        if (q.includes('pppoe_username')) return [{ router_id: 1 }];
        if (q.includes('GROUP BY status')) {
          return [{ status: 'active', c: 10 }, { status: 'suspended', c: 2 }];
        }
        if (q.includes('FROM acs_devices')) return acsDeviceRows;
        if (q.includes('FROM genieacs_servers')) return extraAcsServers;
        return [];
      },
      get() {
        if (q.includes('audit_trail')) return { c: 3 };
        return undefined;
      },
      run() { return { changes: 1 }; }
    };
  }
};

function pppoeFixture() {
  return {
    '/system/resource': [{
      'board-name': 'RB5009', version: '7.15', 'cpu-load': '12',
      'total-memory': '1073741824', 'free-memory': '536870912',
      'total-hdd-space': '1073741824', 'free-hdd-space': '536870912',
      uptime: '1w2d', 'cpu-count': '4', 'cpu-frequency': '1400'
    }],
    '/system/health': [
      { name: 'voltage', value: '24.1', type: 'V' },
      { name: 'cpu-temperature', value: '47', type: 'C' }
    ],
    '/interface': [
      { name: 'ether1-ISP', type: 'ether', running: 'true', disabled: 'false',
        'rx-byte': String(counters.wanRx), 'tx-byte': String(counters.wanTx),
        'rx-packet': '1000', 'tx-packet': '900' },
      { name: 'ether2-LAN', type: 'ether', running: 'true', disabled: 'false',
        'rx-byte': '800000', 'tx-byte': '900000', 'rx-packet': '10', 'tx-packet': '10' },
      { name: '<pppoe-user1>', type: 'pppoe-in', running: 'true', disabled: 'false',
        'rx-byte': String(counters.ppp1Rx), 'tx-byte': String(counters.ppp1Tx) },
      { name: '<pppoe-user2>', type: 'pppoe-in', running: 'true', disabled: 'false',
        'rx-byte': '40000', 'tx-byte': '150000' },
      { name: 'ether9', type: 'ether', running: 'false', disabled: 'false',
        'rx-byte': '0', 'tx-byte': '0', 'rx-packet': '0', 'tx-packet': '0' }
    ],
    '/ip/route': [{
      'dst-address': '0.0.0.0/0', 'immediate-gw': '203.0.113.1%ether1-ISP',
      active: 'true', disabled: 'false', distance: '1'
    }],
    '/ppp/active': [
      { name: 'user1', service: 'pppoe' },
      { name: 'user2', service: 'pppoe' },
      { name: 'user2', service: 'pppoe' },
      { name: 'asing', service: 'pppoe' },
      { name: 'vpn1', service: 'l2tp' }
    ],
    '/ppp/secret': [
      { name: 'user1', service: 'pppoe', disabled: 'false' },
      { name: 'user2', service: 'pppoe', disabled: 'false' },
      { name: 'user3', service: 'pppoe', disabled: 'false' },
      { name: 'user4', service: 'pppoe', disabled: 'true' }
    ]
  };
}

function voucherFixture() {
  return {
    '/system/resource': [{
      'board-name': 'RB750', version: '6.49', 'cpu-load': '20',
      'total-memory': '268435456', 'free-memory': '134217728',
      'total-hdd-space': '16777216', 'free-hdd-space': '8388608',
      uptime: '3d', 'cpu-count': '1', 'cpu-frequency': '880'
    }],
    '/system/health': [{ voltage: '23.9', temperature: '44' }],
    '/interface': [
      { name: 'ether1', type: 'ether', running: 'true', disabled: 'false',
        comment: 'ke PPPoE', 'rx-byte': String(counters.vWanRx), 'tx-byte': String(counters.vWanTx) },
      { name: 'bridge-hotspot', type: 'bridge', running: 'true', disabled: 'false',
        comment: 'hotspot voucher', 'rx-byte': String(counters.hsRx), 'tx-byte': String(counters.hsTx) }
    ],
    '/ip/route': [{
      'dst-address': '0.0.0.0/0', 'immediate-gw': '10.0.0.1%ether1',
      active: 'true', disabled: 'false', distance: '1'
    }],
    '/ip/hotspot/active': [
      { user: 'voc1' }, { user: 'voc1' }, { user: 'voc2' }
    ],
    '/ip/hotspot/user': [
      { name: 'voc1', disabled: 'false' },
      { name: 'voc2', disabled: 'false' },
      { name: 'voc3', disabled: 'false' },
      { name: 'voc4', disabled: 'true' }
    ],
    '/ip/hotspot': [{ name: 'hotspot1', interface: 'bridge-hotspot', disabled: 'false' }]
  };
}

const mikrotikStub = {
  getAllRouters() {
    return [
      { id: 1, name: 'Router PPPoE', host: '10.0.0.1', user: 'admin', password: 'rahasia-pppoe', is_active: 1 },
      { id: 2, name: 'Router Voucher', host: '10.0.0.2', user: 'admin', password: 'rahasia-voucher', is_active: 1 }
    ];
  },
  async getConnection(routerId) {
    const makeFixture = () => String(routerId) === '2' ? voucherFixture() : pppoeFixture();
    return {
      api: {
        async send(words) {
          const menuPath = String(words[0]).replace(/\/print$/, '');
          return makeFixture()[menuPath] || [];
        },
        async close() {}
      },
      client: {
        menu(menuPath) {
          return { get: async () => makeFixture()[menuPath] || [] };
        }
      }
    };
  }
};

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: (...a) => axiosBehavior(...a) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') return mikrotikStub;
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d), getSettings: () => settings };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};

function freshNocService() {
  const svcPath = require.resolve(path.join(root, 'services/nocService.js'));
  delete require.cache[svcPath];
  return require(svcPath);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  // ─── Skenario utama: PPPoE + Voucher terpisah, ACS eksternal ────────────
  const now = Date.now();
  settings = {
    mikrotik_host: '10.0.0.1', mikrotik_name: 'Router PPPoE',
    use_builtin_acs: false, genieacs_url: 'http://acs.local:7557',
    noc_capacity_rx_mbps: 10, noc_capacity_tx_mbps: 10
  };
  // Baris ACS bawaan basi: tidak boleh ikut dihitung saat builtin mati.
  acsDeviceRows = [{
    id: 'lama', serial_number: 'SN-LAMA', last_inform: new Date(now).toISOString(),
    params: JSON.stringify({ RXPower: -30 })
  }];
  axiosBehavior = async () => ({
    data: [
      { _id: 'a', _lastInform: new Date(now - 60_000).toISOString(),
        _deviceId: { _SerialNumber: 'SN-A' }, VirtualParameters: { RXPower: { _value: -28 } } },
      { _id: 'b', _lastInform: new Date(now - 60_000).toISOString(),
        _deviceId: { _SerialNumber: 'SN-B' }, VirtualParameters: { RXPower: { _value: -20 } } },
      { _id: 'c', _lastInform: new Date(now - 60 * 60_000).toISOString(),
        _deviceId: { _SerialNumber: 'SN-C' }, VirtualParameters: { RXPower: { _value: -29 } } },
      { _id: 'd', _lastInform: new Date(now - 60_000).toISOString(),
        _deviceId: { _SerialNumber: 'SN-D' }, VirtualParameters: {} }
    ]
  });

  const noc = freshNocService();
  const I = noc._internals;
  eq(typeof noc.getLiveTrafficSample, 'function',
    'getLiveTrafficSample diekspor untuk route SSE speedometer');

  const routers = noc.getNocRouters();
  eq(routers.length, 2, 'router settings duplikat host tidak tampil dobel');
  ok(routers.every(r => !('password' in r) && !('user' in r)), 'kredensial router tidak keluar dari getNocRouters');
  eq(routers.find(r => r.id === 1).role, 'pppoe', 'peran router PPPoE');
  eq(routers.find(r => r.id === 2).role, 'voucher', 'peran router Voucher');

  // Peran: jangan pernah ambil PPPoE dari router voucher.
  let roles = I.resolveRouterRoles(
    [{ id: 2, name: 'Router Voucher', host: '10.0.0.2', is_active: 1 }], {}, 2, {});
  eq(roles.pppoe, null, 'hanya voucher dikenal -> PPPoE belum terkonfigurasi');
  eq(roles.voucher.id, 2, 'voucher tetap voucher');
  roles = I.resolveRouterRoles(
    [{ id: 9, name: 'PPPoE + Voucher', is_active: 1 }], {}, 9, {});
  eq(roles.pppoe.id, 9, 'satu router dual-role PPPoE');
  eq(roles.voucher.id, 9, 'satu router dual-role Voucher');
  roles = I.resolveRouterRoles(
    [{ id: 2, name: 'Router Voucher', host: '10.0.0.2', is_active: 1 }],
    { mikrotik_host: '10.0.0.2' }, 'settings_json', {});
  eq(roles.pppoe, null, 'host settings sama dengan voucher -> bukan PPPoE');

  // Ringkasan klien.
  const ppp = I.summarizePppoe(
    { ok: true, data: [{ name: 'u1', service: 'pppoe' }, { name: 'u2', service: 'pppoe' }, { name: 'x', service: 'pppoe' }] },
    { ok: true, data: [
      { name: 'u1', service: 'pppoe', disabled: 'false' },
      { name: 'u2', service: 'pppoe', disabled: 'false' },
      { name: 'u3', service: 'pppoe', disabled: 'false' },
      { name: 'u4', service: 'pppoe', disabled: 'true' }
    ] }, {});
  eq(ppp.active, 2, 'PPPoE aktif cocok secret');
  eq(ppp.orphanActive, 1, 'PPPoE aktif tanpa secret terpisah');
  eq(ppp.offline, 1, 'PPPoE offline dari secret aktif');
  eq(ppp.activePercent, 66.7, 'persen PPPoE dari secret tidak nonaktif');
  const hs = I.summarizeHotspot(
    { ok: true, data: [{ user: 'v1' }, { user: 'v1' }, { user: 'v2' }] },
    { ok: true, data: [
      { name: 'v1', disabled: 'false' }, { name: 'v2', disabled: 'false' },
      { name: 'v3', disabled: 'false' }, { name: 'v4', disabled: 'true' }
    ] }, {});
  eq(hs.activeSessions, 3, 'sesi voucher');
  eq(hs.activeUsers, 2, 'user voucher online unik');
  eq(hs.activePercent, 66.7, 'persen voucher dari user unik, bukan sesi');

  // Deteksi WAN.
  eq(I.detectWanInterface(
    [{ 'dst-address': '0.0.0.0/0', 'immediate-gw': '1.1.1.1%ether2', active: 'false', distance: '1' },
     { 'dst-address': '0.0.0.0/0', 'immediate-gw': '2.2.2.2%ether1-ISP', active: 'true', distance: '2' }],
    [{ name: 'ether1-ISP' }, { name: 'ether2' }]),
    'ether1-ISP', 'WAN dari default route aktif, bukan route mati');
  eq(I.detectWanInterface([], [{ name: 'wanita-ether', running: 'true' }]),
    null, 'kata wan di dalam kata lain bukan WAN');
  eq(I.detectWanInterface(null, [{ name: 'ether1-ISP', running: 'true' }]),
    null, 'query route gagal -> WAN belum teridentifikasi, bukan tebakan nama');
  const bundleOk = (rx) => ({
    routerId: 'fixture-router', connected: true,
    results: {
      interfaces: { ok: true, data: [{ name: 'ether1-ISP', type: 'ether', running: 'true', 'rx-byte': String(rx), 'tx-byte': '0' }] },
      routes: { ok: true, data: [{ 'dst-address': '0.0.0.0/0', 'immediate-gw': '1.1.1.1%ether1-ISP', active: 'true' }] }
    }
  });
  I.bundleInterfaces(bundleOk(1_000_000), 100_000);
  I.bundleInterfaces({ routerId: 'fixture-router', connected: true,
    results: { interfaces: { ok: false, data: null }, routes: { ok: false, data: null } } }, 102_000);
  const afterFail = I.bundleInterfaces(bundleOk(2_000_000), 104_000);
  eq(afterFail.formatted[0].rateKnown, true, 'query interface gagal sesaat tidak menghapus acuan rate');

  // Rate interface: sampel pertama belum diketahui, lalu delta persis,
  // poll bersamaan tidak merusak acuan, counter reset belum diketahui.
  const prev = new Map();
  const iface = (rx, tx, name = 'ether1-ISP') => [{
    name, type: 'ether', running: 'true', disabled: 'false',
    'rx-byte': String(rx), 'tx-byte': String(tx)
  }];
  let fmt = I.formatInterfaces(iface(1_000_000, 500_000), prev, 10_000, 'ether1-ISP');
  eq(fmt[0].rateKnown, false, 'sampel pertama rate belum diketahui');
  fmt = I.formatInterfaces(iface(2_000_000, 750_000), prev, 12_000, 'ether1-ISP');
  eq(fmt[0].rateKnown, true, 'sampel kedua rate diketahui');
  eq(fmt[0].rxSpeedBps, 4_000_000, 'RX bps dari delta counter 2 detik');
  eq(fmt[0].txSpeedBps, 1_000_000, 'TX bps dari delta counter 2 detik');
  fmt = I.formatInterfaces(iface(2_100_000, 760_000), prev, 12_100, 'ether1-ISP');
  eq(fmt[0].rateKnown, true, 'poll bersamaan mempertahankan rate terakhir');
  eq(fmt[0].rxSpeedBps, 4_000_000, 'poll bersamaan tidak mengarang rate baru');
  fmt = I.formatInterfaces(iface(3_000_000, 1_000_000), prev, 14_000, 'ether1-ISP');
  eq(fmt[0].rxSpeedBps, 4_000_000, 'acuan delta tetap sampel sebelum poll bersamaan');
  fmt = I.formatInterfaces(iface(10, 10), prev, 16_000, 'ether1-ISP');
  eq(fmt[0].rateKnown, false, 'counter reset rate belum diketahui');
  I.formatInterfaces(iface(20, 20, 'ether2'), prev, 18_000, null);
  ok(!prev.has('ether1-ISP'), 'acuan interface hilang dibuang');

  // Snapshot lama selesai belakangan tidak menimpa baseline baru,
  // dan artefak delta Gbps tidak ditampilkan sebagai rate nyata.
  const prevRace = new Map();
  I.formatInterfaces(iface(100_000_000, 10_000_000), prevRace, 100_000, 'ether1-ISP');
  fmt = I.formatInterfaces(iface(175_000_000, 15_000_000), prevRace, 102_000, 'ether1-ISP');
  eq(fmt[0].rxSpeedBps, 300_000_000, 'rate normal sebelum snapshot mundur');
  fmt = I.formatInterfaces(iface(120_000_000, 11_000_000), prevRace, 101_000, 'ether1-ISP');
  eq(fmt[0].rxSpeedBps, 300_000_000, 'snapshot mundur mempertahankan rate sah');
  fmt = I.formatInterfaces(iface(250_000_000, 20_000_000), prevRace, 104_000, 'ether1-ISP');
  eq(fmt[0].rxSpeedBps, 300_000_000, 'baseline tidak mundur oleh snapshot lama');
  fmt = I.formatInterfaces(iface(2_250_000_000, 20_000_000), prevRace, 105_000, 'ether1-ISP');
  eq(fmt[0].rateKnown, false, 'artefak >2,5 Gbps ditolak');
  eq(fmt[0].rxSpeedBps, 0, 'artefak Gbps tidak tampil');

  // Inti delta counter pola upstream 0,3-20 detik (bundle+live sama).
  const crPrev = { bytesIn: 1_000_000, bytesOut: 500_000, time: 100_000,
    rxSpeedBps: 8_000_000, txSpeedBps: 4_000_000, rateKnown: true };
  let cr = I.counterRate(crPrev, 2_000_000, 750_000, 101_000);
  eq(cr.rateKnown, true, 'counterRate 1 detik sah');
  eq(cr.rxBps, 8_000_000, 'counterRate RX delta x8 / 1 detik');
  cr = I.counterRate(crPrev, 1_100_000, 510_000, 100_100);
  eq(cr.keepPrev, true, 'counterRate jeda <0,3 detik baseline tidak digeser');
  eq(cr.rxBps, 8_000_000, 'counterRate jeda pendek tampil rate terakhir sah');
  cr = I.counterRate(crPrev, 50_000_000, 20_000_000, 121_000);
  eq(cr.rateKnown, false, 'counterRate jeda >20 detik basi, re-baseline');
  cr = I.counterRate(crPrev, 10, 10, 101_000);
  eq(cr.rateKnown, false, 'counterRate reset belum diketahui');
  cr = I.counterRate(crPrev, 1_000_000 + 400_000_000, 500_000, 101_000);
  eq(cr.rateKnown, false, 'counterRate artefak >2,5 Gbps ditolak');
  eq(cr.rxBps, 0, 'counterRate artefak tidak tampil Gbps');

  // Bundle tanpa bukti rute: fallback ether1-HIMNET/ether1 berlabel
  // port agar speedometer terbaca (pola upstream), bukan --.
  const noRoute = (name) => ({
    routerId: `fixture-${name}`, connected: true,
    results: {
      interfaces: { ok: true, startedAt: 200_000, fetchedAt: 203_000, data: [
        { name, type: 'ether', running: 'true', 'rx-byte': '9000000000', 'tx-byte': '1000000000' },
        { name: 'vlan200', type: 'vlan', running: 'true', 'rx-byte': '8000000000', 'tx-byte': '9000000000' },
        { name: 'bridge-hotspot', type: 'bridge', running: 'true', 'rx-byte': '1000000000', 'tx-byte': '9000000000' }
      ] },
      routes: { ok: false, data: null }
    }
  });
  eq(I.bundleInterfaces(noRoute('ether1-HIMNET'), 203_000).wanName, 'ether1-HIMNET',
    'tanpa rute WAN PPPoE fallback ether1-HIMNET');
  eq(I.bundleInterfaces(noRoute('ether1'), 203_000).wanSource, 'port',
    'tanpa rute WAN Voucher fallback ether1 berlabel port');

  // Traffic agregat: arah pelanggan + kelengkapan.
  const dyn = [
    { isDynamic: true, rxSpeedBps: 100, txSpeedBps: 400, rateKnown: true },
    { isDynamic: true, rxSpeedBps: 50, txSpeedBps: 200, rateKnown: false }
  ];
  let tr = I.pppoeTraffic(dyn, 2);
  eq(tr.rxBps, 600, 'download PPPoE = TX interface sesi');
  eq(tr.txBps, 150, 'upload PPPoE = RX interface sesi');
  eq(tr.rateKnown, false, 'sebagian sesi belum diketahui -> agregat belum diketahui');
  tr = I.hotspotTraffic(
    [{ name: 'bridge-hotspot', isDynamic: false, comment: '', rxSpeedBps: 80, txSpeedBps: 320, rateKnown: true }],
    [{ interface: 'bridge-hotspot', disabled: 'false' }]);
  eq(tr.rxBps, 320, 'download voucher = TX interface hotspot');
  eq(tr.interface, 'bridge-hotspot', 'interface voucher dari server hotspot');

  // ONT tally.
  const tally = I.tallyOntDevices([
    { rx: -28, lastInformMs: now - 60_000, online: true },
    { rx: -29, lastInformMs: now - 3600_000, online: false },
    { rx: null, lastInformMs: now - 60_000, online: true }
  ], now);
  eq(tally.critical, 1, 'kritis segar saja yang alarm');
  eq(tally.staleCritical, 1, 'kritis basi terpisah');
  eq(tally.rxUnknown, 1, 'RX belum terbaca dihitung');
  eq(tally.worstRx.length, 2, 'RX terburuk mulai -27 dBm ditampilkan');
  eq(tally.worstRx[0].rx, -29, 'RX paling buruk di urutan pertama');
  eq(tally.longestOffline.length, 1, 'offline terlama ditampilkan');
  eq(tally.longestOffline[0].offlineMinutes, 60, 'durasi offline terlama benar');
  const alertTally = I.tallyOntDevices([
    { label: 'ONT-A', rx: -27, lastInformMs: now - 60_000, online: true },
    { label: 'ONT-B', rx: -30, lastInformMs: now - 120_000, online: true },
    { label: 'ONT-C', rx: -31, lastInformMs: now - 7200_000, online: false },
    { label: 'ONT-D', rx: -26.9, lastInformMs: now - 3600_000, online: false }
  ], now);
  eq(alertTally.worstRx.map(x => x.rx).join(','), '-31,-30,-27',
    'RX -27 sampai -30 dan lebih rendah urut terburuk');
  eq(alertTally.longestOffline[0].label, 'ONT-C', 'offline paling lama di urutan pertama');

  // Payload saat layar memilih MikroTik Voucher: angka PPPoE/WAN tetap
  // dari MikroTik PPPoE, voucher dari MikroTik Voucher.
  const dataVoucher = await noc.getNocData(2);
  eq(dataVoucher.clients.pppoe.routerName, 'Router PPPoE', 'PPPoE berlabel router PPPoE');
  eq(dataVoucher.clients.pppoe.active, 2, 'PPPoE aktif dari router PPPoE walau layar di Voucher');
  eq(dataVoucher.clients.pppoe.sessions, 4, 'sesi PPPoE tanpa l2tp');
  eq(dataVoucher.clients.hotspot.routerName, 'Router Voucher', 'voucher berlabel router Voucher');
  eq(dataVoucher.clients.hotspot.activeSessions, 3, 'sesi voucher dari router Voucher');
  eq(dataVoucher.traffic.wanInterface, 'ether1-ISP', 'WAN dari MikroTik PPPoE');
  eq(dataVoucher.traffic.wan.routerName, 'Router PPPoE', 'traffic WAN berlabel router PPPoE');
  eq(dataVoucher.traffic.voucher.interface, 'bridge-hotspot', 'traffic voucher interface hotspot');
  eq(dataVoucher.traffic.voucher.routerName, 'Router Voucher', 'traffic voucher berlabel router Voucher');
  ok(dataVoucher.interfaces.some(i => i.name === 'bridge-hotspot'), 'matrix interface router terpilih (Voucher)');
  ok(dataVoucher.pppoeInterfaces.some(i => i.name === '<pppoe-user1>'), 'interface sesi PPPoE tetap dari router PPPoE');
  eq(dataVoucher.acs.configured, true, 'ACS eksternal terkonfigurasi');
  eq(dataVoucher.acs.available, true, 'ACS eksternal tersedia');
  eq(dataVoucher.acs.total, 4, 'baris ACS bawaan basi tidak ikut saat builtin mati');
  eq(dataVoucher.acs.critical, 1, 'ACS kritis segar');
  eq(dataVoucher.acs.staleCritical, 1, 'ACS kritis basi');
  eq(dataVoucher.acs.rxUnknown, 1, 'ACS RX belum terbaca');
  eq(dataVoucher.acs.servers[0].name, 'ACS Eksternal (NBI)', 'label ACS eksternal netral, bukan klaim GenieACS');
  ok(String(dataVoucher.warning || '').includes('redaman kritis') &&
     String(dataVoucher.warning || '').includes('data basi'),
    'warning memuat redaman kritis segar + kritis data basi dari alerts');
  eq(dataVoucher.hardware.pppoe.name, 'Router PPPoE', 'hardware PPPoE tetap tampil saat layar memilih Voucher');
  eq(dataVoucher.hardware.pppoe.boardName, 'RB5009', 'board hardware PPPoE dari router PPPoE');
  eq(dataVoucher.hardware.pppoe.cpuLoad, 12, 'CPU hardware PPPoE terpisah');
  eq(dataVoucher.hardware.pppoe.temperature, 47, 'suhu hardware PPPoE terpisah');
  eq(dataVoucher.hardware.voucher.name, 'Router Voucher', 'hardware Voucher tampil bersamaan');
  eq(dataVoucher.hardware.voucher.boardName, 'RB750', 'board hardware Voucher dari router Voucher');
  eq(dataVoucher.hardware.voucher.cpuLoad, 20, 'CPU hardware Voucher terpisah');
  eq(dataVoucher.hardware.voucher.temperature, 44, 'suhu hardware Voucher terpisah');
  eq(dataVoucher.traffic.combined.sourceCount, 2, 'RX/TX gabungan dari dua MikroTik');
  eq(dataVoucher.traffic.combined.sources.map(x => x.role).join(','), 'pppoe,voucher',
    'sumber gabungan PPPoE lalu Voucher');
  eq(dataVoucher.traffic.combined.complete, true, 'gabungan lengkap dua sumber');
  eq(dataVoucher.traffic.stats.capacity.rxMbps, 10, 'kapasitas RX dari Pengaturan');
  ok(dataVoucher.traffic.stats.available, 'statistik traffic mulai tercatat');
  const publicVoucher = noc.toPublicNocData(dataVoucher);
  eq(publicVoucher.hardware.pppoe.cpuLoad, 12, 'hardware PPPoE publik tetap terpisah');
  eq(publicVoucher.hardware.voucher.cpuLoad, 20, 'hardware Voucher publik tetap terpisah');
  eq(publicVoucher.hardware.pppoe.boardName, 'MikroTik', 'board PPPoE publik disamarkan');
  eq(publicVoucher.hardware.voucher.version, '-', 'versi Voucher publik disamarkan');
  eq(publicVoucher.traffic.combined.sourceCount, 2, 'gabungan publik tetap dua MikroTik');
  ok(!JSON.stringify(publicVoucher.traffic.combined).includes('ether1'),
    'nama interface gabungan tidak bocor publik');
  eq(dataVoucher.acs.worstRx[0].rx, -29, 'payload RX terburuk dari ACS');
  eq(dataVoucher.acs.longestOffline[0].label, 'Belum cocok akun PPPoE', 'payload offline tanpa identitas jujur belum cocok akun PPPoE');
  eq(dataVoucher.acs.longestOffline[0].deviceLabel, 'SN-C', 'device hanya detail teknis payload admin');
  eq(publicVoucher.acs.worstRx[0].label, 'Belum cocok akun PPPoE', 'label RX publik tanpa device/secret');
  ok(!JSON.stringify(publicVoucher.acs).includes('"SN-C"'), 'serial ONT penuh tidak bocor publik');

  // Rate WAN nyata sesudah counter naik + cache 1 detik lewat.
  counters = { ...counters, wanRx: counters.wanRx + 2_500_000, wanTx: counters.wanTx + 625_000,
    ppp1Tx: counters.ppp1Tx + 100_000, hsTx: counters.hsTx + 50_000,
    vWanRx: counters.vWanRx + 1_250_000, vWanTx: counters.vWanTx + 312_500 };
  await sleep(1150);
  const dataPppoe = await noc.getNocData(1);
  eq(dataPppoe.traffic.wan.rateKnown, true, 'rate WAN diketahui dari delta counter');
  ok(dataPppoe.traffic.wan.rxMbps > 5, 'download WAN masuk akal dari fixture');
  eq(dataPppoe.traffic.combined.rateKnown, true, 'rate gabungan diketahui sesudah delta dua router');
  ok(dataPppoe.traffic.combined.rxMbps > dataPppoe.traffic.wan.rxMbps,
    'RX gabungan lebih besar dari WAN PPPoE saja');
  ok(dataPppoe.traffic.combined.txMbps > dataPppoe.traffic.wan.txMbps,
    'TX gabungan lebih besar dari WAN PPPoE saja');
  const forcedStats = I.recordCombinedTraffic(dataPppoe.traffic.combined, settings, Date.now(), true);
  // Fixture kapasitas 10 Mbps sengaja di bawah traffic gabungan:
  // peak di atas kapasitas (+10%) adalah artefak, tidak dicatat.
  eq(forcedStats.peakToday, null,
    'puncak di atas kapasitas tidak dicatat sebagai puncak harian');
  ok(forcedStats.month.totalBytes >= 3_750_000,
    'total bulan dari delta counter dua MikroTik');
  eq(forcedStats.capacity.status, 'critical',
    'peringatan kapasitas merah mulai 95 persen');
  ok(dataPppoe.traffic.history.length >= 1 &&
     dataPppoe.traffic.history.every(pt => pt.interface === 'ether1-ISP'),
     'history grafik hanya WAN yang sama');
  eq(dataPppoe.router.resourceAvailable, true, 'resource router terbaca');
  eq(dataPppoe.router.temperature, 47, 'suhu RouterOS 7 terbaca');
  eq(dataPppoe.router.voltage, 24.1, 'voltase RouterOS 7 terbaca');
  const unused = dataPppoe.interfaces.find(i => i.name === 'ether9');
  eq(unused.status, 'unused', 'port kosong tidak alarm');
  eq(unused.alarm, false, 'port kosong tanpa alarm');

  // ─── ACS bawaan aktif ────────────────────────────────────────────────────
  settings = { mikrotik_host: '10.0.0.1', use_builtin_acs: true, genieacs_url: '' };
  acsDeviceRows = [
    { id: '1', serial_number: 'SN-1', last_inform: new Date(now - 60_000).toISOString(),
      params: JSON.stringify({ RXPower: -21 }) },
    { id: '2', serial_number: 'SN-2', last_inform: new Date(now - 3600_000).toISOString(),
      params: JSON.stringify({ RXPower: -22 }) }
  ];
  const nocBuiltin = freshNocService();
  const dataBuiltin = await nocBuiltin.getNocData(1);
  eq(dataBuiltin.acs.servers[0].name, 'ACS Bawaan Billing', 'label ACS bawaan jujur');
  eq(dataBuiltin.acs.total, 2, 'ACS bawaan dihitung saat aktif');
  eq(dataBuiltin.acs.online, 1, 'online ACS bawaan dari last_inform segar');

  // ─── ACS belum dikonfigurasi / tidak terjangkau ─────────────────────────
  settings = { mikrotik_host: '10.0.0.1', use_builtin_acs: false, genieacs_url: '' };
  acsDeviceRows = [];
  const nocNoAcs = freshNocService();
  const dataNoAcs = await nocNoAcs.getNocData(1);
  eq(dataNoAcs.acs.configured, false, 'ACS belum dikonfigurasi ditandai');
  eq(dataNoAcs.acs.available, false, 'ACS belum dikonfigurasi bukan 0 ONT sehat');
  eq(dataNoAcs.acs.onlinePercent, null, 'persen ONT null saat ACS tidak ada');

  settings = { mikrotik_host: '10.0.0.1', use_builtin_acs: false, genieacs_url: 'http://acs.local:7557' };
  axiosBehavior = async () => { throw new Error('connect ECONNREFUSED 10.9.9.9:7557'); };
  const nocDownAcs = freshNocService();
  const dataDownAcs = await nocDownAcs.getNocData(1);
  eq(dataDownAcs.acs.configured, true, 'ACS terkonfigurasi walau down');
  eq(dataDownAcs.acs.available, false, 'ACS down ditandai tidak tersedia');
  eq(dataDownAcs.acs.servers[0].error, 'tidak terjangkau', 'error ACS tanpa IP internal');
  ok(String(dataDownAcs.warning || '').includes('ACS TR-069 belum terhubung'),
    'peringatan ACS down tampil');

  // Anti putus-nyambung: sesudah ACS sehat, satu fetch gagal tidak
  // mengosongkan panel; data terakhir tampil berlabel basi.
  settings = { mikrotik_host: '10.0.0.1', use_builtin_acs: false, genieacs_url: 'http://acs.local:7557' };
  axiosBehavior = async () => ({ data: [
    { _id: 'x', _lastInform: new Date().toISOString(),
      _deviceId: { _SerialNumber: 'SN-X' }, VirtualParameters: { RXPower: { _value: -28 } } }
  ] });
  const nocFlap = freshNocService();
  const acsGood = await nocFlap.getAcsStatsFresh();
  eq(acsGood.available, true, 'ACS sehat sebelum flap');
  eq(acsGood.total, 1, 'ACS sehat total ONT');
  axiosBehavior = async () => { throw new Error('timeout sesaat'); };
  const acsFlap = await nocFlap.getAcsStatsFresh();
  eq(acsFlap.available, true, 'satu fetch ACS gagal tidak langsung offline');
  eq(acsFlap.stale, true, 'data ACS terakhir berlabel basi');
  eq(acsFlap.total, 1, 'panel ACS tidak kosong saat flap');
  eq(acsFlap.worstRx.length, 1, 'RX terburuk tetap tampil saat ACS flap');

  // Statistik persisten: puncak jam, total bulan GB/TB, celah/reset jujur.
  const { createTrafficStatsStore, formatBytesId } = require('../utils/nocTrafficStats');
  const statsFile = path.join(require('os').tmpdir(), `noc-traffic-${process.pid}.json`);
  try { fs.unlinkSync(statsFile); } catch (_) {}
  const store = createTrafficStatsStore({ filePath: statsFile });
  const t0 = Date.UTC(2026, 11, 21, 12, 0, 0); // 19.00 WIB
  store.record({ at: t0, sources: [{ key: '1|ether1', rxBytes: 0, txBytes: 0 }, { key: '2|ether1', rxBytes: 0, txBytes: 0 }], rxBps: 0, txBps: 0, rateKnown: true, capacity: { rxMbps: 100, txMbps: 100 } });
  let stats = store.record({ at: t0 + 60_000, sources: [{ key: '1|ether1', rxBytes: 600_000_000, txBytes: 300_000_000 }, { key: '2|ether1', rxBytes: 400_000_000, txBytes: 200_000_000 }], rxBps: 80_000_000, txBps: 40_000_000, peakRxBps: 80_000_000, peakTxBps: 40_000_000, peakAt: t0 + 60_000, peakConfirmed: true, rateKnown: true, complete: true, capacity: { rxMbps: 100, txMbps: 100 } });
  eq(stats.month.totalBytes, 1_500_000_000, 'total bulan gabungan byte persis');
  eq(formatBytesId(stats.month.totalBytes), '1,50 GB', 'format total GB Indonesia');
  eq(formatBytesId(2_500_000_000_000), '2,50 TB', 'format total TB Indonesia');
  eq(stats.peakToday.hourLabel, '19.00–20.00 WIB', 'jam puncak harian WIB');
  eq(stats.capacity.status, 'warning', 'kapasitas 80 persen kuning');
  stats = store.record({ at: t0 + 12 * 60_000, sources: [{ key: '1|ether1', rxBytes: 900_000_000, txBytes: 400_000_000 }, { key: '2|ether1', rxBytes: 500_000_000, txBytes: 250_000_000 }], rxBps: 96_000_000, txBps: 10_000_000, rateKnown: true, capacity: { rxMbps: 100, txMbps: 100 } });
  eq(stats.month.totalBytes, 1_500_000_000, 'celah lebih 10 menit tidak dikarang jadi total');
  ok(stats.month.gapSeconds > 0, 'celah pencatatan dicatat');
  eq(stats.capacity.status, 'critical', 'kapasitas 96 persen merah');
  const reopened = createTrafficStatsStore({ filePath: statsFile });
  eq(reopened.summary(t0 + 12 * 60_000).month.totalBytes, 1_500_000_000,
    'statistik persisten sesudah store dibuka ulang');
  try { fs.unlinkSync(statsFile); } catch (_) {}

  // Traffic voucher: bridge + port anggota tidak dobel.
  const bridgeTr = I.hotspotTraffic([
    { name: 'bridge-hotspot', type: 'bridge', isDynamic: false, rxSpeedBps: 80, txSpeedBps: 320, rateKnown: true },
    { name: 'ether4', type: 'ether', isDynamic: false, rxSpeedBps: 80, txSpeedBps: 320, rateKnown: true }
  ], [{ interface: 'bridge-hotspot', disabled: 'false' }, { interface: 'ether4', disabled: 'false' }], 'ether1');
  eq(bridgeTr.rxBps, 320, 'traffic voucher bridge tidak dobel dengan port anggota');
  eq(bridgeTr.interface, 'bridge-hotspot', 'traffic voucher memakai bridge hotspot');

  // Total bulan: delta melewati tengah malam WIB akhir bulan dibagi
  // ke bulan lama dan bulan baru, tidak semua masuk bulan baru.
  const boundaryStore = createTrafficStatsStore({ filePath: null });
  const dec31 = Date.UTC(2026, 11, 31, 16, 59, 30); // 23.59.30 WIB
  boundaryStore.record({ at: dec31, sources: [{ key: '1|ether1', rxBytes: 0, txBytes: 0 }], rxBps: 0, txBps: 0, rateKnown: true });
  const janStats = boundaryStore.record({ at: dec31 + 60_000, sources: [{ key: '1|ether1', rxBytes: 600_000, txBytes: 0 }], rxBps: 80_000, txBps: 0, rateKnown: true });
  eq(janStats.month.totalBytes, 300_000, 'total bulan baru hanya separuh delta sesudah tengah malam');
  eq(boundaryStore.summary(dec31).month.totalBytes, 300_000, 'total bulan lama menerima separuh delta sebelum tengah malam');

  // ─── View + route (statis) ───────────────────────────────────────────────
  const view = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
  const adminPortal = fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8');
  const appCustomer = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
  ok(!view.includes('__ALL__'), 'opsi Total Internet duplikat WAN dihapus');
  ok(!view.includes('ether1-ISP'), 'nama WAN tidak di-hardcode di view');
  ok(view.includes("addOption('__PPPOE__'") && view.includes("addOption('__VOUCHER__'"),
    'grafik punya pilihan traffic PPPoE dan Voucher terpisah');
  ok(view.includes('newSelectorKey !== selectorKey'), 'selector interface dibangun ulang per router');
  ok(view.includes('escapeHtml(cleanNocName(r.label') && view.includes('escapeHtml(data.warning)'),
    'nama panel ringkas/peringatan di-escape');
  ok(!view.includes('interfaces-tbody') && view.includes('top-bandwidth-list') &&
    view.includes('top-frequent-list') && !view.includes('top-seller-list') &&
    !view.includes('top-offline-list'),
    'tabel Interface diganti panel Ringkasan Hari Ini (Terputus Terlama+Seller dihapus Imam)');
  ok(view.includes('ACS TR-069 belum dikonfigurasi') && view.includes('Redaman belum terbaca'),
    'label ACS jujur di view');
  ok(!view.includes('>Fiber OK<') && !view.includes('100% Active'),
    'placeholder sehat palsu dihapus');
  ok(view.includes('hardware-pppoe') || view.includes("key: 'pppoe'"), 'panel hardware PPPoE ada');
  ok(view.includes('hardware-voucher') || view.includes("key: 'voucher'"), 'panel hardware Voucher ada');
  ok(view.includes('renderHardwarePanel') && view.includes('data.hardware'),
    'view merender hardware dua MikroTik dari payload terpisah');
  ok(view.includes('Suhu & Voltase 2 MikroTik'), 'KPI hardware menyebut dua MikroTik');
  ok(!view.includes('ont-worst-rx-list') && !view.includes('RX Terburuk'),
    'panel RX Terburuk dihilangkan atas keputusan Imam');
  ok(!view.includes('ont-longest-offline-list') && view.includes('pon-health-list') &&
    view.includes('Kesehatan PON / OLT'),
    'Offline Terlama diganti Kesehatan PON/OLT');
  ok(!view.includes('RX TERBURUK') && view.includes('PON ${escapeHtml(String(r.ponPort))} PENUH'),
    'ticker RX terburuk hilang, ticker PON penuh ada');
  ok(view.includes('data.oltPon') && view.includes('RX Terlemah') && view.includes('Modem Terputus Terlama'),
    'panel PON membaca data OLT asli dari payload');
  ok(view.includes('nocApiUrl'), 'view memakai endpoint data sesuai route');
  ok(!view.includes('id="pppoe-bar-fill"') && !view.includes('id="hotspot-bar-fill"'),
    'panel Network & Clients dobel PPPoE/Voucher dihapus');
  ok(view.includes('id="right-ont-badge"') && view.includes('id="pon-health-box"'),
    'kolom kanan fokus ONT ACS + Kesehatan PON/OLT');
  ok(view.includes('voiceRecognitionTimer') && view.includes('stopNocVoiceRecognition'),
    'mic punya watchdog dan klik lagi untuk berhenti');
  ok(view.includes('AbortController') && view.includes('35000'),
    'chat AI punya timeout agar tidak macet');
  ok(view.includes('body.noc-chat-open .ai-voice-hud'),
    'HUD suara tidak tumpang tindih panel chat');
  ok(adminPortal.includes("router.get('/mikrotik/display', requireAdminSession"),
    'display admin wajib sesi');
  ok(adminPortal.includes("'/api/mikrotik/monitoring-display-data', requireAdmin"),
    'data NOC admin wajib auth');
  ok(adminPortal.includes('rejectLockedNocAdmin') && appCustomer.includes('rejectLockedPremium'),
    'gerbang premium NOC konsisten admin/publik');
  ok((appCustomer + fs.readFileSync(path.join(root, 'utils/nocAiChat.js'), 'utf8')).includes('redaman kritis <= -27 dBm'), 'tanda kritis redaman benar di konteks AI');
  ok(!appCustomer.includes('redaman kritis >= -27dBm'), 'tanda kritis lama yang terbalik hilang');

  // Sintaks JS view (tag EJS diganti nilai contoh) + compile EJS bila ada.
  const scripts = [...view.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  ok(scripts.length >= 2, 'script view ditemukan');
  for (const code of scripts) {
    const cleaned = code.replace(/<%-[\s\S]*?%>/g, "'/api/noc/data'");
    new vm.Script(cleaned); checks++;
  }
  let ejs = null;
  try { ejs = require('ejs'); } catch (_) {
    try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
  }
  if (ejs) {
    const html = ejs.render(view, {
      title: 'NOC', company: 'Gobes Net', lang: 'id',
      routers: [{ id: 1, name: 'Router PPPoE', role: 'pppoe' }, { id: 2, name: 'Router Voucher', role: 'voucher' }],
      settings: {}, isPublicNoc: false, nocApiUrl: '/admin/api/mikrotik/monitoring-display-data'
    }, { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
    ok(html.includes('/admin/api/mikrotik/monitoring-display-data'), 'render EJS memakai endpoint admin');
    ok(html.includes('Router PPPoE') && html.includes('Router Voucher'), 'render EJS daftar router berlabel peran');
  } else {
    console.log('skip - ejs tidak tersedia untuk render view');
  }

  console.log(`OK test-noc-display: ${checks} checks`);
  process.exit(0);
}

main().catch(err => {
  console.error('FAIL test-noc-display:', err && err.stack || err);
  process.exit(1);
});
