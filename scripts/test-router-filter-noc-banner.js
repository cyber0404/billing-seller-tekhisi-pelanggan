'use strict';
/**
 * Uji fokus: filter router tidak tercampur (Monitoring/Manajemen
 * Router/NOC/MikroTik) + banner/jam NOC.
 * Fixture lokal saja: tidak menyentuh server live, pembayaran, manifest.
 * Jalankan: node scripts/test-router-filter-noc-banner.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };
const ok = (c, msg) => { checks++; assert.ok(c, msg); };

const portal = fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8');
const monitoring = fs.readFileSync(path.join(root, 'views/admin/mikrotik.ejs'), 'utf8');
const routersView = fs.readFileSync(path.join(root, 'views/admin/routers.ejs'), 'utf8');
const display = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const nocSrc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');

// ── 1. settings_json tidak lagi diubah jadi null (sumber tercampur) ──
ok(!portal.includes("id === 'settings_json') ? null"),
  'defaultRoleRouterId tidak membuang settings_json jadi null');
ok(portal.includes("roleRouterIdOrDefault(req.query.routerId, 'pppoe')"),
  'endpoint PPPoE default router PPPoE nyata');
ok(portal.includes("roleRouterIdOrDefault(req.query.routerId, 'voucher')"),
  'endpoint hotspot default router Voucher nyata');
// users + backup dulu jatuh ke router pertama (bisa Voucher)
const usersBlock = portal.slice(portal.indexOf("router.get('/api/mikrotik/users'"),
  portal.indexOf("router.get('/api/mikrotik/users'") + 400);
ok(usersBlock.includes("roleRouterIdOrDefault(req.query.routerId, 'pppoe')"),
  'api mikrotik users kosong = PPPoE nyata, bukan router pertama');
const backupBlock = portal.slice(portal.indexOf("router.get('/api/mikrotik/backup'"),
  portal.indexOf("router.get('/api/mikrotik/backup'") + 500);
ok(backupBlock.includes("roleRouterIdOrDefault(req.query.routerId, 'pppoe')"),
  'backup kosong = PPPoE nyata, pilihan eksplisit dihormati');

// pageRouterSelection perilaku nyata (vm): default settings_json dipilih,
// eksplisit settings_json dihormati, eksplisit id dihormati, all = semua.
const fnSrc = portal.match(/function pageRouterSelection[\s\S]*?\n}\n/)[0];
const pageRouterSelection = vm.runInNewContext(
  'const defaultRoleRouterId = (role) => role === "pppoe" ? "settings_json" : 2;\n' +
  fnSrc + ';pageRouterSelection');
const list = [{ id: 2, name: 'Voucher' }];
eq(pageRouterSelection({ query: {} }, list, 'pppoe').selectedRouterId, 'settings_json',
  'default Monitoring = PPPoE settings, bukan Voucher DB pertama');
eq(pageRouterSelection({ query: { router_id: 'settings_json' } }, list, 'pppoe').selectedRouterId,
  'settings_json', 'pilihan eksplisit settings_json dihormati');
eq(pageRouterSelection({ query: { router_id: '2' } }, list, 'pppoe').selectedRouterId, 2,
  'pilihan eksplisit router Voucher dihormati');
eq(pageRouterSelection({ query: {} }, list, 'voucher').selectedRouterId, 2,
  'default halaman Voucher = router Voucher');
eq(pageRouterSelection({ query: { router_id: 'all' } }, list, 'voucher').explicitAll, true,
  'all = semua router');

// Monitoring menyisipkan entri settings ke dropdown bila PPPoE dari settings
ok(portal.includes("String(labels.pppoeRouter.id) === 'settings_json'") &&
   portal.includes('routers.unshift('),
  'dropdown Monitoring memuat entri PPPoE settings di depan');
ok(portal.includes('pppoeRoleRouter: labels.pppoeRouter'),
  'peran PPPoE nyata dikirim untuk suffix dropdown');
ok(monitoring.includes("' (PPPoE + Voucher)'") && monitoring.includes("' (Hotspot Voucher)'") &&
   monitoring.includes("' (PPPoE)'"),
  'suffix peran dropdown Monitoring lengkap');
for (const label of ['pppoeSourceLabel', 'voucherSourceLabel']) {
  ok((monitoring.match(new RegExp(label, 'g')) || []).length >= 6,
    `label sumber ${label} di kartu/tab/modal Monitoring`);
}

// ── 2. Manajemen Router: peran + legacy + null jujur + tanpa password ──
ok(portal.includes('role, roleLabel: routerRoleLabel(role, r.name)'),
  'daftar router membawa peran+label');
ok(portal.includes("role === 'pppoe' || role === 'dual'") &&
   !portal.includes('firstRouter'),
  'pelanggan legacy NULL hanya di router PPPoE, bukan router pertama');
ok(portal.includes('activePppoe: null') && portal.includes('activeHotspot: null'),
  'sesi belum terbaca = null, bukan 0');
ok(portal.includes('const { password: _pw, ...safeRouter } = routerConfig'),
  'password router tidak keluar di JSON detail');
ok(routersView.includes('r.roleLabel') && routersView.includes('PPPoE Aktif di') &&
   routersView.includes('Hotspot Voucher di'),
  'kartu Manajemen Router berlabel peran+sumber per router ini');
ok(routersView.includes("live.activePppoe ?? '—'") &&
   routersView.includes("live.activeHotspot ?? '—'"),
  'angka belum terbaca tampil — di kartu');

// ── 3. NOC banner/overlay + AUTO-SYNC + jam WIB ──
ok(display.includes('let hasLoadedData = false') &&
   display.includes('if (!hasLoadedData) {'),
  'overlay hanya sebelum data pertama masuk');
ok(display.includes('hasLoadedData = true') && display.includes('hideLoadingOverlay()'),
  'data masuk -> overlay disembunyikan permanen untuk poll berikutnya');
ok(display.includes('function updateAutoSyncLabel()') &&
   /function updatePollInterval\(\) \{[^}]*updateAutoSyncLabel\(\)/.test(display),
  'label AUTO-SYNC berubah saat interval diganti, tanpa menunggu poll');
ok(display.includes("hourCycle: 'h23'") && display.includes("timeZone: 'Asia/Jakarta'"),
  'jam WIB h23 (tidak ada 24:xx)');
ok(display.includes('wibTimeLabel(new Date())'),
  'label grafik jam WIB');
ok(display.includes('wibParts(new Date())') && display.includes('WIB: ${parts.join'),
  'briefing suara jam WIB');
ok(display.includes('AbortController') && display.includes('15000'),
  'fetch NOC menggantung dibatalkan agar poll jalan lagi');
ok(nocSrc.includes("timeZone: 'Asia/Jakarta'") && nocSrc.includes("hourCycle: 'h23'"),
  'history server label WIB');

// ── 4. Redaman/voltase jujur ──
ok(display.includes('Redaman sebagian belum terbaca (ACS offline)'),
  'sebagian ACS offline tidak diklaim Redaman OK');
ok(display.includes("getElementById('kpi-volt-unit').style.display = 'none'") &&
   display.includes("getElementById('kpi-temp-unit').style.display = 'none'"),
  'satuan V/°C disembunyikan saat tidak terbaca');

// parseHealth perilaku nyata lewat _internals dengan stub minimal:
// nocService butuh DB/settings/mikrotik saat require, jadi ekstrak
// fungsi murni parseHealth+parseNumeric+unwrapValue dari sumber.
const pure = ['unwrapValue', 'parseNumeric', 'parseHealth'].map((name) => {
  const m = nocSrc.match(new RegExp(`function ${name}[\\s\\S]*?\\n}\\n`));
  assert.ok(m, `fungsi ${name} ditemukan`);
  return m[0];
}).join('\n');
const parseHealth = vm.runInNewContext(pure + ';parseHealth');
eq(parseHealth([{ name: 'voltage', value: '24100', type: 'mV' }]).voltage, 24.1,
  'voltase 24100 mV (type terpisah) = 24.1 V');
eq(parseHealth([{ name: 'voltage', value: '24.1', type: 'V' }]).voltage, 24.1,
  'voltase 24.1 V terbaca');
eq(parseHealth([{ name: 'psu1-voltage', value: '12.0', type: 'V' }]).voltage, 12,
  'psu1-voltage terbaca');
eq(parseHealth([{ voltage: '0', temperature: '0' }]).voltage, null,
  'voltase sentinel 0 = tidak terbaca, bukan 0 V');
eq(parseHealth([{ name: 'board-temperature1', value: '45', type: 'C' }]).temperature, 45,
  'board-temperature1 terbaca');
eq(parseHealth([]).voltage, null, 'tanpa sensor voltase = null jujur');
eq(parseHealth([]).temperature, null, 'tanpa sensor suhu = null jujur');

// ── 5. Sintaks JS semua view yang disentuh ──
for (const [name, view] of [['monitoring', monitoring], ['routers', routersView], ['display', display]]) {
  const scripts = [...view.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  ok(scripts.length >= 1, `script ${name} ditemukan`);
  for (const code of scripts) {
    const cleaned = code
      .replace(/<%-[\s\S]*?%>/g, "'/api/noc/data'")
      .replace(/<%= [\s\S]*?%>/g, 'x');
    new vm.Script(cleaned); checks++;
  }
}

// Render EJS Monitoring + Manajemen Router dengan fixture peran.
let ejs = null;
try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const t = (k, d) => d;
  const base = { sidebarSections: [], sidebarBottomNavItems: [], multiRouterMode: false, assetVersion: 'x' };
  const htmlMon = ejs.render(monitoring, {
    ...base, lang: 'id', company: 'Gobes Net', t, session: {},
    routers: [
      { id: 'settings_json', name: 'Rumahan' },
      { id: 2, name: 'Voucher' }
    ],
    activeRouterId: 'settings_json', selectedRouterId: 'settings_json',
    pppoeRouter: { id: 'settings_json', name: 'Rumahan' },
    pppoeRoleRouter: { id: 'settings_json', name: 'Rumahan' },
    voucherRouter: { id: 2, name: 'Voucher' },
    msg: null
  }, { filename: path.join(root, 'views/admin/mikrotik.ejs') });
  ok(htmlMon.includes('Rumahan (PPPoE)'), 'render Monitoring: Rumahan berlabel PPPoE');
  ok(htmlMon.includes('Voucher (Hotspot Voucher)'), 'render Monitoring: Voucher berlabel Hotspot Voucher');
  ok(htmlMon.includes('value="settings_json" selected'),
    'render Monitoring: PPPoE settings terpilih default');
  ok(htmlMon.includes('PPPoE (Rumahan)'), 'render Monitoring: label sumber PPPoE (Rumahan)');

  const htmlRouters = ejs.render(routersView, {
    ...base, lang: 'id', company: 'Gobes Net', t, session: {}, msg: null,
    routers: [
      { id: 1, name: 'Rumahan', host: '10.0.0.1', port: 8728, user: 'admin', description: '', is_active: 1, role: 'pppoe', roleLabel: 'PPPoE — Rumahan' },
      { id: 2, name: 'Voucher', host: '10.0.0.2', port: 8728, user: 'admin', description: '', is_active: 1, role: 'voucher', roleLabel: 'Hotspot Voucher — Voucher' }
    ]
  }, { filename: path.join(root, 'views/admin/routers.ejs') });
  ok(htmlRouters.includes('PPPoE — Rumahan'), 'render Manajemen Router: label PPPoE Rumahan');
  ok(htmlRouters.includes('Hotspot Voucher — Voucher'), 'render Manajemen Router: label Hotspot Voucher');
  ok(htmlRouters.includes('PPPoE Aktif di Rumahan') && htmlRouters.includes('Hotspot Voucher di Voucher'),
    'render Manajemen Router: angka berlabel router sumbernya');
} else {
  console.log('skip - ejs tidak tersedia');
}

console.log(`OK test-router-filter-noc-banner: ${checks} checks`);
