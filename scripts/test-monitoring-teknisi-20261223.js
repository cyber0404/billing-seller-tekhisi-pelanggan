// Monitoring teknisi 2026-12-23: akar user offline semua + sampel
// trafik + semua router + modem + tab APK + TV NOC WebView /noc.
// Fixture nyata dengan stub MikroTik/DB (tanpa jaringan, tanpa data asli).
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; } else { fail++; console.log('FAIL', name, extra ?? ''); }
}

// ── Stub DB ──
const routersRows = [
  { id: 1, name: 'PPPoE', host: '10.0.0.1', description: '', is_active: 1 },
  { id: 2, name: 'Voucher', host: '10.0.0.2', description: '', is_active: 'true' }
];
const customersRows = [
  { id: 1, name: 'Ani', phone: '08', address: 'A', area: 'PANARAGAN', status: 'active', pppoe_username: 'ani', router_id: 1, olt_id: 1, odp_id: 1, pon_port: '1', lat: null, lng: null, odp_name: 'ODP1', odp_lat: null, odp_lng: null },
  { id: 2, name: 'Budi', phone: '08', address: 'B', area: 'PANARAGAN', status: 'active', pppoe_username: 'budi', router_id: 1, olt_id: 1, odp_id: 1, pon_port: '1', lat: null, lng: null, odp_name: 'ODP1', odp_lat: null, odp_lng: null },
  { id: 3, name: 'Citra', phone: '08', address: 'C', area: 'MENDEN', status: 'active', pppoe_username: 'citra', router_id: 1, olt_id: 1, odp_id: null, pon_port: '2', lat: null, lng: null, odp_name: null, odp_lat: null, odp_lng: null },
  { id: 4, name: 'Dedi', phone: '08', address: 'D', area: 'MENDEN', status: 'suspended', pppoe_username: 'dedi', router_id: 1, olt_id: 1, odp_id: null, pon_port: '2', lat: null, lng: null, odp_name: null, odp_lat: null, odp_lng: null }
];
const presence = new Map();
const samples = [];
const fakeDb = {
  exec() {},
  transaction(fn) { return () => fn(); },
  prepare(sqlRaw) {
    const sql = String(sqlRaw).replace(/\s+/g, ' ');
    return {
      all() {
        if (sql.includes('FROM routers')) return routersRows;
        if (sql.includes('FROM customers c')) return customersRows;
        if (sql.includes('SELECT * FROM tech_monitor_presence')) return [...presence.values()];
        if (sql.includes('SELECT * FROM tech_monitor_router_state')) return [];
        if (sql.includes('FROM tech_traffic_samples')) return samples;
        return [];
      },
      get() {
        if (sql.includes('COUNT(*)')) return { c: 0 };
        if (sql.includes('MAX(id)')) return { id: 0 };
        return undefined;
      },
      run(...args) {
        if (sql.includes('INSERT INTO tech_monitor_presence')) {
          presence.set(args[0], { customer_id: args[0], username: args[1], state: args[2], since_ts: args[3], last_seen_ts: args[4], offline_since_ts: args[5], notified_offline_ts: args[6], router_key: args[7], updated_ts: args[8] });
        }
        if (sql.includes('INSERT INTO tech_traffic_samples')) {
          samples.push({ ts: args[0], router_key: args[1], rx_bps: args[2], tx_bps: args[3], pppoe_rx_bps: args[4], pppoe_tx_bps: args[5], voucher_rx_bps: args[6], voucher_tx_bps: args[7] });
        }
        return { changes: 1 };
      }
    };
  }
};

// ── Stub MikroTik: sesi nyata, counter interface bergerak ──
let ifaceCalls = { 1: 0, 2: 0 };
function connFor(id) {
  return {
    api: {
      close() {},
      async send(words) {
        const p = words[0].replace(/\/print$/, '');
        if (p === '/system/identity') return [{ name: id === 1 ? 'PPPoE' : 'Voucher' }];
        if (p === '/system/resource') return [{ 'board-name': 'RB', version: '7', uptime: '1d', 'cpu-load': '42', 'total-memory': '1000', 'free-memory': '400' }];
        if (p === '/interface') {
          ifaceCalls[id]++;
          const base = ifaceCalls[id] * 12500000; // bergerak tiap sampel
          const rows = [{ name: 'ether1', type: 'ether', running: 'true', disabled: 'false', comment: '', 'rx-byte': String(base), 'tx-byte': String(base / 2) }];
          if (id === 1) rows.push(
            { name: '<pppoe-ani>', type: 'pppoe-in', running: 'true', 'rx-byte': String(base / 4), 'tx-byte': String(base / 2) },
            { name: '<pppoe-budi>', type: 'pppoe-in', running: 'true', 'rx-byte': String(base / 4), 'tx-byte': String(base / 2) });
          else rows.push({ name: 'bridge-voucher', type: 'bridge', running: 'true', 'rx-byte': String(base / 4), 'tx-byte': String(base / 2) });
          return rows;
        }
        if (p === '/ppp/active') return id === 1 ? [
          { name: 'ani', address: '192.168.33.2', uptime: '2h', 'caller-id': 'AA', service: 'pppoe' },
          { name: 'budi', address: '192.168.33.3', uptime: '3h', 'caller-id': 'BB', service: 'pppoe' },
          { name: 'ap-voucher-1', address: '192.168.33.4', uptime: '1d', 'caller-id': 'CC', service: 'pppoe' }
        ] : [];
        if (p === '/ip/hotspot/active') return id === 2 ? [
          { user: 'vc1', address: '10.5.0.2', uptime: '1h', 'mac-address': 'M1' },
          { user: 'vc1', address: '10.5.0.3', uptime: '1h', 'mac-address': 'M2' },
          { user: 'vc2', address: '10.5.0.4', uptime: '2h', 'mac-address': 'M3' }
        ] : [];
        if (p === '/ip/hotspot') return id === 2 ? [{ name: 'hs', interface: 'bridge-voucher', disabled: 'false' }] : [];
        if (p === '/ppp/secret') return id === 1 ? [
          { name: 'ani', profile: '10M', service: 'pppoe', disabled: 'false' },
          { name: 'budi', profile: '10M', service: 'pppoe', disabled: 'false' },
          { name: 'citra', profile: '10M', service: 'pppoe', disabled: 'false' },
          { name: 'dedi', profile: 'isolir', service: 'pppoe', disabled: 'false' },
          { name: 'ap-voucher-1', profile: 'AP', service: 'pppoe', disabled: 'false' },
          { name: 'ap-voucher-2', profile: 'AP', service: 'pppoe', disabled: 'false' }
        ] : [];
        return [];
      }
    },
    client: { menu(p) { const self = this; return { get: async () => connFor(id).api.send([p + '/print']) }; } }
  };
}
const stubs = {
  'config/database': fakeDb,
  'config/settingsManager': { getSettingsWithCache: () => ({}) },
  'config/logger': { logger: { warn() {}, info() {}, error() {}, debug() {} } },
  'services/mikrotikService': {
    getConnection: async (id) => connFor(Number(id)),
    voucherRouterInfo: () => ({ pppoeRouters: [{ id: 1 }], voucherRouters: [{ id: 2 }] })
  },
  'services/apVoucherService': {
    summarizeFromNoc: (x) => ({ available: true, total: 2, enabled: 2, online: 1, offline: 1, disabled: 0, items: [], secretTotal: 6, secretEnabled: 6, secretOnline: 3, secretOffline: 3, disabledSecretTotal: 0, billingSecretTotal: 4, billingSecretOnline: 2 }),
    stripSales: (x) => x,
    publicSummary: (x) => ({ available: Boolean(x && x.available), total: x && x.total, enabled: x && x.enabled, online: x && x.online, offline: x && x.offline, disabled: x && x.disabled })
  },
  'utils/mikrotikInterfaceRoles': {
    detectUplinkEvidence: () => ({ definite: false, name: null, reason: null }),
    chooseUplinkWithSource: () => ({ name: 'ether1', source: 'fixture' })
  }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  for (const [key, val] of Object.entries(stubs)) {
    if (request.endsWith(key) || request.endsWith('/' + key.split('/').pop())) return val;
  }
  return origLoad.apply(this, arguments);
};

(async () => {
  const svc = require(path.join(root, 'services/techMonitoringService'));
  const snap = await svc.getSnapshot({ force: true, skipOlt: true });
  check('semua router tampil (PPPoE+Voucher)', snap.routers.length === 2, snap.routers.length);
  check('peran PPPoE benar bukan campuran', snap.routers[0].role === 'pppoe' && snap.routers[0].roleLabel === 'PPPoE', snap.routers[0].role);
  check('peran Voucher benar', snap.routers[1].role === 'voucher', snap.routers[1].role);
  check('user online bukan 0', snap.counts.online === 2, snap.counts.online);
  check('user offline 1', snap.counts.offline === 1, snap.counts.offline);
  check('terisolir 1', snap.counts.isolated === 1, snap.counts.isolated);
  check('sesi PPPoE 3', snap.counts.pppoeActive === 3, snap.counts.pppoeActive);
  check('sesi voucher 3 user 2', snap.counts.voucherActive === 3 && snap.counts.voucherUsersOnline === 2,
    `${snap.counts.voucherActive}/${snap.counts.voucherUsersOnline}`);
  check('per-router billing PPPoE', snap.routers[0].billing.online === 2 && snap.routers[0].billing.offline === 1);
  check('per-router secret online', snap.routers[0].secrets.online === 3 && snap.routers[0].secrets.total === 6);
  check('per-router AP voucher', snap.routers[0].apVoucher && snap.routers[0].apVoucher.online === 1);
  check('traffic total terbaca', snap.trafficTotal.wan.rxBps !== null && snap.trafficTotal.wan.rxBps > 0, JSON.stringify(snap.trafficTotal.wan));
  check('traffic PPPoE terbaca', snap.trafficTotal.pppoe.rxBps !== null);
  check('traffic voucher terbaca', snap.trafficTotal.voucher.rxBps !== null);
  check('sampel total tersimpan', samples.some(x => x.router_key === 'total' && x.rx_bps > 0), JSON.stringify(samples));
  check('riwayat grafik terisi', snap.trafficHistory.some(x => x.routerKey === 'total'));
  check('daftar user state benar', snap.users.filter(u => u.state === 'online').length === 2);

  const modem = svc._internals.classifyModem([
    { online: true, rxDbm: -20 }, { online: true, rxDbm: -26 },
    { online: true, rxDbm: -28 }, { online: false, rxDbm: null }
  ]);
  check('modem online/offline/lemah/kritis', modem.online === 3 && modem.offline === 1 && modem.weak === 1 && modem.critical === 1 && modem.rxUnknown === 1, JSON.stringify(modem));
  check('cleanText modul', svc._internals.cleanText('null') === '' && svc._internals.cleanText('2h') === '2h');

  // Poll trafik ringan ikut mengisi sampel + riwayat
  const before = samples.length;
  const traffic = await svc.getTrafficSnapshot();
  check('poll trafik ada riwayat', Array.isArray(traffic.trafficHistory));
  check('poll trafik router peran', traffic.routers[0].role === 'pppoe' && traffic.routers[1].role === 'voucher');
  console.log('sampel sesudah poll:', samples.length, 'sebelum:', before);

  // Statis: endpoint teknisi fallback NOC sama admin
  const api = read('routes/customerAPI.js');
  const techEp = api.slice(api.indexOf("router.get('/app/tech/monitoring'"), api.indexOf("router.get('/app/tech/monitoring/traffic'"));
  check('endpoint teknisi fallback NOC', techEp.includes('mergeNocCacheFallback') && techEp.includes('getCachedNocSnapshot'));

  // Statis APK: tab + cari di atas + TV WebView /noc
  const mon = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
  check('tab User|MikroTik|OLT|Peta', mon.includes('"👥 User"') && mon.includes('"📡 MikroTik"') && mon.includes('"📶 OLT/ONU"') && mon.includes('"🗺️ Peta"'));
  check('cari di atas sebelum tab isi', mon.indexOf('Cari nama / PPPoE / IP / area') < mon.indexOf('when (activeTab)'));
  check('daftar dibatasi pagination', mon.includes('userVisibleLimit') && mon.includes('Tampilkan Berikutnya'));
  check('grafik fallback per-router', mon.includes('routerKey") != "total"') || mon.includes('aggregate'));
  const tv = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTvActivity.kt');
  check('TV NOC WebView /noc persis', tv.includes('WebView') && tv.includes('/noc?tv=1'));
  check('TV bukan panel ringkas sendiri', !tv.includes('tech/monitoring'));

  check('subtab PPPoE|Voucher|AP', mon.includes('"pppoe" to "🏠 PPPoE"') && mon.includes('"voucher" to "🎟️ Voucher"') && mon.includes('"ap" to "📡 AP Voucher"'));
  check('voucher hanya jumlah, kode tidak tampil', mon.includes('Kode/username voucher tidak ditampilkan'));
  check('AP tanpa secretName di APK', !mon.includes('secretName'));
  check('server buang secret/kode untuk teknisi', techEp.includes('delete safe.secretName') && techEp.includes('delete safe.voucherCode'));
  const techKt = ['TechMonitorFragment','TechMikrotikFragment','TechOpsFragment','TechHomeFragment']
    .map(n => read(`android-app/app/src/main/java/net/gobes/billing/ui/tech/${n}.kt`)).join('\n');
  check('menu teknisi tanpa daftar kode voucher', !/hotspot\/active|voucherCode|kode voucher.*\\$/.test(techKt));

  console.log(`monitoring-teknisi-20261223: ${pass} lulus, ${fail} gagal`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
