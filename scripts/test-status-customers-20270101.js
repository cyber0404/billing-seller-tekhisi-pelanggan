'use strict';
/* Tes paket status Pelanggan 1 Jan 2027: fixture saja,
 * tanpa live/MikroTik asli/WA/upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved,
    loaded: true, exports: exportsObj };
}
const routers = [
  { id: 1, name: 'MikroTik PPPoE', description: 'pelanggan rumahan',
    host: '127.0.0.1', port: 8728, user: 'x', password: 'x', is_active: 1 },
  { id: 2, name: 'MikroTik Voucher', description: 'hotspot voucher',
    host: '127.0.0.1', port: 8728, user: 'x', password: 'x', is_active: 1 },
  { id: 3, name: 'Router Cadangan', description: '',
    host: '127.0.0.1', port: 8728, user: 'x', password: 'x', is_active: 1 }
];
stub('config/database.js', {
  prepare: (sql) => ({
    get: () => null,
    all: () => /FROM routers/.test(sql) ? routers : [],
    run: () => ({ changes: 0 })
  }),
  exec: () => {}, pragma: () => {},
  transaction: (fn) => (...a) => fn(...a)
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date()
});
const mikrotik = require('../services/mikrotikService');

async function testCache() {
  const create = mikrotik._internals.createActiveSessionsCache;
  let now = 1000000;
  const cache = create({ now: () => now, failureRetryMs: 10000 });
  const src = (routerId, type, okFlag, users) => ({
    key: `${routerId}:${type}`, routerId, type, ok: okFlag,
    sessions: users.map((u) => ({ username: u, type, routerId, ip: '10.0.0.1' }))
  });
  let map = await cache.get(false, async () => ({
    sources: [src(1, 'pppoe', true, ['a', 'b']), src(2, 'hotspot', true, ['h1'])],
    complete: true, unknownRouters: 0 }));
  ok(map.has('a') && map.has('h1') && !map.incomplete && !map.stale,
    'cache sumber: PPPoE+hotspot lengkap segar');
  ok(map.completePppoe === true && map.completeHotspot === true,
    'cache sumber: kelengkapan per tipe terbaca');

  now += 30000;
  map = await cache.get(true, async () => ({
    sources: [src(1, 'pppoe', false, []), src(2, 'hotspot', true, ['h2'])],
    complete: false, unknownRouters: 0 }));
  ok(map.has('a') && map.has('b') && map.has('h2') && !map.has('h1'),
    'hasil sebagian: sumber berhasil diganti, sumber gagal dipertahankan');
  ok(map.incomplete && map.ageMs === 30000 && map.stale,
    'hasil sebagian tidak mereset umur sumber gagal');
  const pppoeMeta = map.sources.find((x) => x.type === 'pppoe');
  ok(pppoeMeta && pppoeMeta.ok === false && pppoeMeta.ageMs === 30000,
    'meta sumber gagal berumur lama jujur');

  now += 100000; // sumber PPPoE umur 130 detik > basi maks
  map = await cache.get(true, async () => ({
    sources: [src(1, 'pppoe', false, []), src(2, 'hotspot', true, ['h3'])],
    complete: false, unknownRouters: 0 }));
  ok(!map.has('a') && map.has('h3') && map.incomplete,
    'sumber kedaluwarsa dibuang, sumber segar tetap tampil');

  // Force beruntun dibatasi.
  let calls = 0;
  const fetchOk = async () => { calls++; return {
    sources: [src(1, 'pppoe', true, ['a'])], complete: true, unknownRouters: 0 }; };
  await cache.get(true, fetchOk);
  await cache.get(true, fetchOk);
  ok(calls === 1, 'force beruntun tidak menghajar MikroTik tanpa batas');

  // Router peran tak dikenal = incomplete jujur.
  const cache2 = create({ now: () => now });
  map = await cache2.get(false, async () => ({
    sources: [src(1, 'pppoe', true, ['a'])],
    complete: false, unknownRouters: 1 }));
  ok(map.incomplete && map.unknownRouters === 1,
    'router peran tak dikenal ditandai belum teridentifikasi');

  // Kandidat username sama dua router terbawa utuh.
  const cache3 = create({ now: () => now });
  map = await cache3.get(false, async () => ({
    sources: [src(1, 'pppoe', true, ['sama']), src(9, 'pppoe', true, ['sama'])],
    complete: true, unknownRouters: 0 }));
  ok(map.get('sama').ambiguous && map.get('sama').candidates.length === 2,
    'username sama dua router: kandidat utuh + ambigu');
}

async function testFetchRoles() {
  const result = await mikrotik._internals.fetchAllActiveSessionsMap();
  const keys = result.sources.map((x) => x.key).sort();
  ok(JSON.stringify(keys) === JSON.stringify(['1:pppoe', '2:hotspot']),
    'fetch sesi per peran: PPPoE hanya router PPPoE, hotspot hanya Voucher');
  ok(result.unknownRouters === 1 && result.complete === false,
    'router tak dikenal tidak ditebak, hasil incomplete jujur');
  let err = null;
  try { await mikrotik.getPppoeSecrets(1, { throwOnError: true }); }
  catch (e) { err = e; }
  ok(err && !/opts is not defined/.test(String(err.message)),
    'getPppoeSecrets throwOnError tanpa ReferenceError opts');
  const svc = read('services/mikrotikService.js');
  ok(svc.includes("menu('/ppp/active').getStrict()") &&
     svc.includes("menu('/ip/hotspot/active').getStrict()") &&
     svc.includes('Respons sesi PPPoE tidak valid'),
    'respons bukan array sesi ditolak, bukan kosong sukses');
  ok(svc.includes('interfaceTimeoutMs') && svc.includes('bytesIn = null'),
    'interface lambat tidak membuang sesi, RX/TX belum terbaca');
}

function testInvalidation() {
  const svc = read('services/mikrotikService.js');
  const fnBody = (name) => {
    const i = svc.indexOf(`async function ${name}`);
    const j = svc.indexOf('\nasync function ', i + 1);
    return svc.slice(i, j < 0 ? svc.length : j);
  };
  for (const name of ['setHotspotUserDisabled', 'upsertHotspotUser',
    'addPppoeProfile', 'updatePppoeProfile', 'deletePppoeProfile',
    'addHotspotUserProfile', 'updateHotspotUserProfile',
    'deleteHotspotUserProfile', 'addHotspotProfile',
    'updateHotspotProfile', 'deleteHotspotProfile',
    'manageStaticIp', 'removeStaticIp', 'setPppoeProfile',
    'ensurePppoeActive', 'updatePppoeSecret',
    'deletePppoeSecretVerified', 'kickPppoeSessionsVerified',
    'kickHotspotSessionsVerified']) {
    const body = fnBody(name);
    ok(/finally \{[\s\S]*invalidateActiveSessionsMapCache\(\)/.test(body) ||
       body.includes('invalidateActiveSessionsMapCache();\n  return'),
      `invalidasi status sesudah mutasi/gagal sebagian: ${name}`);
  }
  const watchdog = read('services/securityWatchdogService.js');
  ok(watchdog.includes('invalidateActiveSessionsMapCache'),
    'watchdog blokir/buka blokir menginvalidasi status sesi');
}

async function testClient() {
  const tpl = read('views/admin/customers.ejs');
  const liveBlock = tpl.slice(tpl.indexOf('// Status koneksi menyusul'),
    tpl.indexOf('function viewCustDetail(idx)'));
  const fetchBlock = tpl.slice(tpl.indexOf('async function fetchLiveSessions(force)'),
    tpl.indexOf('function filterByStatus(statusVal)'));
  const cells = [
    { dataset: { username: 'user1', connType: 'pppoe', routerId: '1' }, innerHTML: '' },
    { dataset: { username: 'user2', connType: 'pppoe', routerId: '1' }, innerHTML: '' },
    { dataset: { username: 'hs1', connType: 'hotspot', routerId: '2' }, innerHTML: '' }
  ];
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, { id, textContent: '', innerHTML: '', dataset: {} });
    return elements.get(id);
  };
  const responses = [];
  const context = {
    console,
    document: { hidden: false,
      querySelectorAll: (sel) => sel === '.cust-conn-cell' ? cells : [],
      getElementById: el, addEventListener: () => {} },
    fetch: async () => {
      const next = responses.shift();
      if (!next) throw new Error('tidak ada fixture');
      if (next instanceof Error) throw next;
      return { ok: true, status: 200, json: async () => next };
    },
    setInterval: () => 1, clearTimeout, setTimeout,
    esc: (x) => String(x == null ? '' : x),
    formatBytesVal: (b) => String(Number(b) || 0) + ' B',
    customersData: [
      { id: 1, name: 'Satu', connection_type: 'pppoe', pppoe_username: 'user1', router_id: 1, bytes_in: 0, bytes_out: 0 },
      { id: 2, name: 'Dua', connection_type: 'pppoe', pppoe_username: 'user2', router_id: 1, bytes_in: 0, bytes_out: 0 }
    ],
    activeSessionsMapObj: new Map(), currentDetailIdx: 0
  };
  context.globalThis = context;
  vm.createContext(context);
  const freshSources = [
    { routerId: 1, type: 'pppoe', ok: true, ageMs: 100, fetchedAt: Date.now() },
    { routerId: 2, type: 'hotspot', ok: false, ageMs: null, fetchedAt: null }
  ];
  responses.push({ ok: true, stale: false, expired: false, incomplete: true,
    refreshing: false, ageMs: 100, fetchedAt: Date.now(), sources: freshSources,
    sessions: { user1: { username: 'user1', ip: '10.0.0.2', uptime: '2h',
      type: 'pppoe', routerId: 1, bytesIn: 100, bytesOut: 50,
      candidates: [{ username: 'user1', ip: '10.0.0.2', uptime: '2h',
        type: 'pppoe', routerId: 1, bytesIn: 100, bytesOut: 50 }] } } });
  vm.runInContext(liveBlock + '\n' + fetchBlock, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  ok(cells[0].innerHTML.includes('TERHUBUNG'),
    'klien: sesi router sendiri segar = TERHUBUNG walau hotspot gagal');
  ok(cells[1].innerHTML.includes('TERPUTUS'),
    'klien: sesi hilang sumber PPPoE lengkap = TERPUTUS jujur');
  ok(cells[2].innerHTML.includes('BELUM TERBACA'),
    'klien: sumber hotspot gagal = BELUM TERBACA, bukan TERPUTUS');

  // Data basi: tidak menyimpulkan, detail tanpa IP sesi lama.
  responses.push({ ok: true, stale: true, expired: false, incomplete: false,
    refreshing: false, ageMs: 60000, fetchedAt: Date.now() - 60000,
    sources: [{ routerId: 1, type: 'pppoe', ok: true, ageMs: 60000, fetchedAt: Date.now() - 60000 }],
    sessions: { user1: { username: 'user1', ip: '10.9.9.9', type: 'pppoe', routerId: 1,
      candidates: [{ username: 'user1', ip: '10.9.9.9', type: 'pppoe', routerId: 1 }] } } });
  await context.fetchLiveSessions(false);
  ok(cells[0].innerHTML.includes('BELUM PASTI') &&
     cells[0].innerHTML.includes('Terakhir terhubung'),
    'klien: data basi = BELUM PASTI terakhir terhubung');
  ok(cells[1].innerHTML.includes('BELUM PASTI') &&
     cells[1].innerHTML.includes('Terakhir terputus'),
    'klien: data basi tanpa sesi = BELUM PASTI terakhir terputus');
  ok(!el('v_ip').textContent.includes('10.9.9.9'),
    'detail basi tidak menampilkan IP sesi lama sebagai sekarang');

  // Sesi username sama hanya di router lain bukan milik pelanggan ini.
  responses.push({ ok: true, stale: false, expired: false, incomplete: false,
    refreshing: false, ageMs: 0, fetchedAt: Date.now(),
    sources: [{ routerId: 1, type: 'pppoe', ok: true, ageMs: 0, fetchedAt: Date.now() },
      { routerId: 9, type: 'pppoe', ok: true, ageMs: 0, fetchedAt: Date.now() }],
    sessions: { user1: { username: 'user1', ambiguous: true, type: 'pppoe', routerId: 9,
      candidates: [{ username: 'user1', ip: '10.8.8.8', type: 'pppoe', routerId: 9 }] } } });
  await context.fetchLiveSessions(false);
  ok(cells[0].innerHTML.includes('TERPUTUS') &&
     !cells[0].innerHTML.includes('10.8.8.8'),
    'klien: sesi router lain tidak membuat TERHUBUNG palsu');

  ok(tpl.includes('controller.abort(), 12000'),
    'fetch status klien punya timeout 12 detik');
}

async function testLeaflet() {
  const tpl = read('views/admin/customers.ejs');
  const block = tpl.slice(tpl.indexOf('let leafletLoadPromise = null;'),
    tpl.indexOf('async function openPicker(type)'));
  const created = [];
  const context = {
    console, window: {},
    document: {
      createElement: (tag) => { const o = { tag }; created.push(o); return o; },
      head: { appendChild: () => {} }
    },
    setTimeout: (fn, ms) => { if (ms === 10000) fn(); return 1; },
    clearTimeout: () => {}
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(block, context);
  let err = null;
  try { await context.loadLeaflet(); } catch (e) { err = e; }
  ok(err && /timeout/i.test(err.message),
    'Leaflet CDN menggantung timeout, tidak Memuat peta selamanya');
  const firstCount = created.length;
  // Percobaan kedua: CSS gagal, JS berhasil -> tetap gagal jujur.
  context.setTimeout = () => 1;
  const p2 = context.loadLeaflet();
  const css2 = created[firstCount];
  const js2 = created[firstCount + 1];
  context.window.L = { map: () => ({}) };
  js2.onload();
  css2.onerror();
  err = null;
  try { await p2; } catch (e) { err = e; }
  ok(err && created.length > firstCount,
    'Leaflet gagal bisa dicoba ulang, CSS gagal tidak lolos diam-diam');
  // Percobaan ketiga: hanya CSS dimuat ulang (JS sudah ada).
  const before3 = created.length;
  const p3 = context.loadLeaflet();
  ok(created.length === before3 + 1 && created[before3].tag === 'link',
    'Leaflet retry memuat ulang CSS yang gagal saja');
  created[before3].onload();
  const L = await p3;
  ok(L && typeof L.map === 'function', 'Leaflet retry CSS berhasil resolve');
}

function testPaymentHash() {
  const expected = {
    'services/paymentService.js': '223591f76da77596b6fea7d44f284c87ff6f43f334d1af7850e9dab80f2e8460',
    'services/voucherPaymentService.js': 'b30cb742707954af1b2d2012690c22e7038c6fc990b23b0d1839df7b00262ff6',
    'services/paymentNotifyService.js': '42a7257e4362e0e03b92a5a9e073eb14300f659dc7fb32bb9230b0a3de9ae09a',
    'services/uniqueCodeService.js': 'f784bda32193ab079557b14471e4b8129babc379ecc372d0dabf089d9ab1828c',
    'utils/qrisUtil.js': '52cef0478f1854ef213094685ef5268b7c0958fa85b9d45d01099216d5e87144',
    'utils/paymentCallbackGuard.js': '19c93d6947fe8b8c6cd80f0d7a2a3fa9612142d4808fb570ac4d62ae584e0e51',
    'config/donationQris.js': '1d9e695f93ab121257fcb04ac7953fbdfb13625d96cf43617f6d4c04c0d452bd'
  };
  for (const [file, hash] of Object.entries(expected)) {
    const actual = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(root, file))).digest('hex');
    ok(actual === hash, `hash pembayaran identik: ${file}`);
  }
}

(async () => {
  await testCache();
  await testFetchRoles();
  testInvalidation();
  await testClient();
  await testLeaflet();
  testPaymentHash();
  console.log(`\n${n}/${n} tes status Pelanggan lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
