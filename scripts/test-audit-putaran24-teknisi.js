'use strict';
/* Audit putaran 24 TEKNISI (4 temuan).
   Fungsional: secret bebas datalist web, saring wilayah peta
   APK/API (pelanggan/AP/ODP/presence/total), render paket
   tanpa nominal. Statis terarah: endpoint web/APK memakai
   penyaringnya, kunci riwayat GPS APK per alasan+tanggal WIB.
   Tanpa build/upload/live/WA. BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
const KT = 'android-app/app/src/main/java/net/gobes/billing/';
const privacy = require('../utils/techMapPrivacy');

(async () => {
  // ── #1 datalist web: hanya secret bebas ────────────────────
  const rows = [
    { id: '*1', name: 'bebas-1', profile: '10M', password: 'rahasia',
      comment: 'catatan', 'caller-id': 'AA:BB', disabled: false },
    { id: '*2', name: 'AP-Terkonfig', profile: 'AP', password: 'x' },
    { id: '*3', name: 'BUDI', profile: '10M', password: 'x' },
    { id: '*4', name: 'LuarWilayah', profile: '10M', password: 'x' },
    { id: '*5', name: 'Duplikat', profile: '10M', password: 'x' },
    { id: '*6', name: 'duplikat', profile: '10M', password: 'x' },
    { id: '*7', name: ' bebas-2 ', profile: '20M', disabled: 'true' },
    { id: '*8', name: '', profile: '10M' }
  ];
  const registered = [
    { pppoe_username: 'budi', area: 'Pegagan' },
    { pppoe_username: 'luarwilayah', area: 'Lain' }
  ];
  const bebas = privacy.filterTechAvailablePppoeSecrets(
    rows, registered, [{ secret_name: 'ap-terkonfig' }]);
  ok(JSON.stringify(bebas.map(r => r.name)) ===
     JSON.stringify(['bebas-1', 'bebas-2']),
    '#1 hanya secret bebas; AP terkonfigurasi/terdaftar wilayah mana pun/duplikat kapital dibuang');
  ok(bebas.every(r => JSON.stringify(Object.keys(r).sort()) ===
       JSON.stringify(['disabled', 'name', 'profile'])) &&
     !JSON.stringify(bebas).includes('rahasia') &&
     bebas[1].disabled === true,
    '#1 keluaran allowlist name/profile/disabled, tanpa password/id/comment/MAC');
  const portal = read('routes/techPortal.js');
  const usersSeg = portal.slice(
    portal.indexOf("router.get('/api/mikrotik/pppoe-users'"),
    portal.indexOf("router.get('/api/mikrotik/pppoe-profiles'"));
  ok(usersSeg.includes('filterTechAvailablePppoeSecrets(') &&
     usersSeg.includes('ap_voucher_profiles'),
    '#1 endpoint web memakai penyaring secret bebas + secret AP terkonfigurasi');
  ok(!usersSeg.includes('router_id IS ?') &&
     usersSeg.includes('router_id IS NULL') &&
     usersSeg.includes('SEMUA router dianggap terdaftar'),
    '#1 router kosong gagal tertutup (semua pelanggan terdaftar), bukan hanya router_id NULL');
  ok(usersSeg.indexOf('Akun teknisi tidak ditemukan') >= 0 &&
     usersSeg.indexOf('Akun teknisi tidak ditemukan') <
       usersSeg.indexOf('getPppoeUsers') &&
     usersSeg.includes("validateInstallRouterId"),
    '#1 teknisi tidak terbaca ditolak sebelum MikroTik dihubungi; routerId rusak 400');

  // ── #2 peta APK/API saring wilayah ─────────────────────────
  const customers = [
    { id: 1, name: 'A', area: 'Pegagan', odp_id: 1, status: 'active',
      pppoe_username: 'a-pppoe' },
    { id: 2, name: 'B', area: 'Lain', odp_id: 2, status: 'active',
      pppoe_username: 'b-pppoe' },
    { id: 3, name: 'C', area: 'pegagan', odp_id: 3, status: 'suspended',
      pppoe_username: 'c-pppoe' },
    { id: 4, name: 'D', area: 'Lain', odp_id: 3, status: 'active',
      pppoe_username: 'd-pppoe' },
    { id: 5, name: 'E', area: '', odp_id: 4, status: 'active',
      pppoe_username: 'e-pppoe' }
  ];
  const odps = [
    { id: 1, name: 'ODP 1', parent_type: 'odc', parent_id: 10 },
    { id: 2, name: 'ODP 2', parent_type: 'odc', parent_id: 11 },
    { id: 3, name: 'ODP 3' },
    { id: 4, name: 'ODP 4' },
    { id: 5, name: 'ODP 5 kosong' },
    { id: 10, name: 'ODC 10', node_kind: 'odc',
      parent_type: 'olt', parent_id: 99 },
    { id: 11, name: 'ODC 11', node_kind: 'odc' }
  ];
  const apItems = [
    { profileId: 1, odpId: 1, status: 'online', online: true },
    { profileId: 2, odpId: 2, status: 'online', online: true },
    { profileId: 3, odpId: 3, status: 'offline', online: false },
    { profileId: 4, odpId: null, status: 'online', online: true },
    { profileId: 5, odpId: 5, status: 'online', online: true },
    { profileId: 6, odpId: null, area: 'Pegagan',
      status: 'disabled', disabled: true, hasActiveSession: true }
  ];
  const scoped = privacy.filterTechMapArea(
    { customers, odps, apItems },
    { isRestricted: true, areas: ['pegagan'] });
  ok(JSON.stringify(scoped.customers.map(c => c.id)) ===
     JSON.stringify([1, 3]),
    '#2 pelanggan hanya wilayah teknisi (case-insensitive)');
  ok(JSON.stringify(scoped.apItems.map(a => a.profileId)) ===
     JSON.stringify([1, 3, 6]),
    '#2 AP hanya ODP melayani wilayah/area eksplisit; AP luar/tanpa ODP/ODP tanpa pelanggan wilayah dibuang');
  ok(JSON.stringify(scoped.odps.map(o => o.id)) ===
     JSON.stringify([1, 3, 10]),
    '#2 ODP seperlunya wilayah + rantai induk ODC; ODP luar/kosong/tanpa area dibuang');
  const all = privacy.filterTechMapArea(
    { customers, odps, apItems }, { isRestricted: false, areas: [] });
  ok(all.customers.length === 5 && all.odps.length === 7 &&
     all.apItems.length === 6,
    '#2 teknisi tanpa batas wilayah tetap menerima semua');
  const none = privacy.filterTechMapArea(
    { customers, odps, apItems }, { isRestricted: true, areas: [] });
  ok(none.customers.length === 0 && none.odps.length === 0 &&
     none.apItems.length === 0,
    '#2 terbatas tanpa wilayah gagal tertutup (kosong, bukan semua)');
  const presence = privacy.safeTechCustomerPresence(
    { available: true, at: 123,
      onlineUsernames: ['a-pppoe', 'b-pppoe', 'ap-secret-1'] },
    scoped.customers,
    { items: [{ secretName: 'ap-secret-1' }] });
  ok(JSON.stringify(presence.onlineUsernames) ===
     JSON.stringify(['a-pppoe']) && presence.available === true,
    '#2 presence hanya pelanggan wilayah; luar wilayah + secret AP dibuang');
  const recounted = privacy.recountTechApSummary(
    { available: true, total: 99, enabled: 90, online: 80,
      offline: 10, disabled: 9, secretTotal: 200,
      billingSecretTotal: 150, items: apItems },
    scoped.apItems);
  ok(recounted.total === 3 && recounted.enabled === 2 &&
     recounted.online === 1 && recounted.offline === 1 &&
     recounted.disabled === 1 && recounted.disabledWithSession === 1 &&
     recounted.secretTotal === null &&
     recounted.billingSecretTotal === null,
    '#2 total AP dihitung ulang dari item wilayah; total global secret/pelanggan null');
  const api = read('routes/customerAPI.js');
  const mapSeg = api.slice(api.indexOf("router.get('/app/map',"),
    api.indexOf("router.post('/app/map/topology/connect'"));
  ok(mapSeg.includes('appMapAreaFilter(payload)') &&
     mapSeg.includes('filterTechMapArea(') &&
     mapSeg.includes('safeTechCustomerPresence(') &&
     mapSeg.includes('recountTechApSummary('),
    '#2 /app/map menyaring pelanggan/AP/ODP/presence wilayah sebelum render');
  ok(mapSeg.includes('sellerIds') &&
     mapSeg.includes('areaFilter.isRestricted'),
    '#2 daftar seller peta voucher teknisi terbatas hanya seller AP wilayahnya');
  const summarySeg = api.slice(
    api.indexOf("router.get('/app/map/ap-voucher/summary'"),
    api.indexOf("router.post('/app/map/customers/:id/cable-path'"));
  ok(summarySeg.includes('appMapAreaFilter(payload)') &&
     summarySeg.includes('filterTechMapArea(') &&
     summarySeg.includes('recountTechApSummary(') &&
     summarySeg.includes('appMapAreaCategories('),
    '#2 summary AP + presence + kategori tersaring wilayah');
  const dataSeg = api.slice(api.indexOf("router.get('/app/map/data'"),
    api.indexOf('// ─── ADMIN NATIVE: PENGATURAN SISTEM'));
  ok(dataSeg.includes('appMapAreaFilter(req.tech)') &&
     dataSeg.includes('filterTechMapArea('),
    '#2 /app/map/data tersaring wilayah');
  ok(api.includes("error: 'outside_area'") &&
     api.includes('trafficAreaFilter'),
    '#2 traffic popup pelanggan luar wilayah ditolak (sapu kelas sama)');
  ok(api.includes('if (!tech) return { isRestricted: true, areas: [] };'),
    '#2 teknisi peta tidak terbaca gagal tertutup');

  // ── #3 paket create_customer tanpa nominal ─────────────────
  const view = read('views/tech/create_customer.ejs');
  ok(!view.includes('p.price') && !view.includes('Rp ') &&
     view.includes('p.speed_down') && view.includes('Mbps'),
    '#3 view paket nama+kecepatan saja, tanpa nominal');
  const newSeg = portal.slice(
    portal.indexOf("router.get('/customers/new'"),
    portal.indexOf("router.post('/customers'"));
  ok(newSeg.includes('speed_down: p.speed_down') &&
     !newSeg.includes('price'),
    '#3 route tidak mengirim nominal harga ke halaman teknisi');
  const ejs = require('ejs');
  const html = await ejs.renderFile(
    path.join(root, 'views/tech/create_customer.ejs'), {
      packages: [
        { id: 1, name: 'Paket Sepuluh', speed_down: 10, speed_up: 5,
          price: 150000 },
        { id: 2, name: 'Paket Polos', speed_down: 0, speed_up: 0,
          price: 99000 }
      ],
      tech: { area: 'Pegagan' }, masterAreas: [], routers: [],
      olts: [], odps: [], lang: 'id', title: 'Tambah Pelanggan',
      company: 'GobesNet', activePage: 'create_customer', msg: null,
      session: {}, t: (k, f) => f || k
    });
  ok(html.includes('Paket Sepuluh (10/5 Mbps)') &&
     html.includes('Paket Polos') &&
     !html.includes('150.000') && !html.includes('99.000') &&
     !html.includes('Rp '),
    '#3 render nyata: nama+kecepatan tampil, nominal tidak tampil walau data punya price');

  // ── #4 riwayat GPS APK per alasan + tanggal WIB ────────────
  const boot = read(KT + 'service/NotificationBootReceiver.kt');
  const bootHist = boot.slice(boot.indexOf('recordHistory'),
    boot.indexOf('hasNotificationPermission'));
  ok(bootHist.includes('"gps-boot:"') &&
     bootHist.includes('"no-permission"') &&
     bootHist.includes('"start-failed"') &&
     bootHist.includes('NotificationPolicy.wibDateKey()') &&
     !boot.includes('"gps-boot:" + session.accountScopeKey()'),
    '#4 riwayat GPS boot per alasan episode + tanggal WIB, bukan kunci permanen');
  const loc = read(KT + 'service/TechLocationService.kt');
  const locHist = loc.slice(loc.indexOf('recordHistory'),
    loc.indexOf('val trayKey'));
  ok(locHist.includes('"gps-fgs-fail:foreground-start-failed:"') &&
     locHist.includes('NotificationPolicy.wibDateKey()') &&
     !loc.includes('"gps-fgs-fail:" +\n                        CustomerApplication') &&
     !/"gps-fgs-fail:" \+ CustomerApplication/.test(loc),
    '#4 riwayat GPS foreground gagal per alasan episode + tanggal WIB');
  // Sapu kelas sama: tidak ada kunci riwayat GPS tanpa tanggal.
  const ktFiles = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.kt')) ktFiles.push(p);
    }
  })(path.join(root, 'android-app/app/src/main/java'));
  const permanent = [];
  for (const file of ktFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/"(gps-[a-z-]+:)"\s*\+/g)) {
      const seg = src.slice(m.index, m.index + 400);
      if (!seg.includes('wibDateKey()')) {
        permanent.push(path.relative(root, file) + ':' + m[1]);
      }
    }
  }
  ok(permanent.length === 0,
    '#4 sapu Kotlin: tidak ada kunci GPS tanpa tanggal WIB' +
    (permanent.length ? ' [' + permanent.join(', ') + ']' : ''));

  console.log(`\nLULUS ${n} pemeriksaan audit putaran 24 teknisi.`);
})().catch(e => { console.error(e); process.exit(1); });
