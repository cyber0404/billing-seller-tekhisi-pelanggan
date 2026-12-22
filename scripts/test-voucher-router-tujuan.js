'use strict';
/* Anti salah router voucher (Imam 22 Des 2026 + koreksi):
   - bisa dipilih ke MikroTik Voucher mana pun (antisipasi tambah
     MikroTik Voucher), tidak dikunci satu router;
   - default aman MikroTik Voucher utama;
   - MikroTik PPPoE tidak boleh terpilih tanpa peringatan +
     konfirmasi jelas. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const throwsCode = (fn, code, name) => {
  try { fn(); } catch (e) { eq(e.code, code, name); return e; }
  assert.fail(name + ': harusnya menolak');
};

const {
  classifyVoucherRouters, resolveVoucherRouterId
} = require('../utils/voucherRouterGuard');

// Instalasi Imam + antisipasi MikroTik Voucher kedua.
const routers = [
  { id: 1, name: 'Rumahan', description: 'PPPoE', is_active: 1 },
  { id: 2, name: 'Voucher', description: 'Hotspot', is_active: 1 },
  { id: 3, name: 'Voucher Cabang', description: 'Hotspot voucher', is_active: 1 },
  { id: 4, name: 'Router Baru', description: '', is_active: 1 }
];
const ctx = { routers, settings: {}, usage: {
  voucherRouterIds: new Set(['2', '3']), pppoeRouterIds: new Set(['1'])
} };
const c = classifyVoucherRouters(routers, {}, ctx.usage);
eq(c.voucherRouters.map((r) => r.id).join(','), '2,3', 'dua MikroTik Voucher teridentifikasi');
eq(c.pppoeRouters.map((r) => r.id).join(','), '1', 'MikroTik PPPoE teridentifikasi');
eq(c.defaultVoucher.id, 2, 'bawaan aman Voucher utama');

eq(resolveVoucherRouterId(null, ctx), 2, 'kosong -> Voucher utama, bukan PPPoE/pertama');
eq(resolveVoucherRouterId('all', ctx), 2, 'Semua Router -> Voucher utama');
eq(resolveVoucherRouterId(2, ctx), 2, 'pilih Voucher utama dihormati');
eq(resolveVoucherRouterId(3, ctx), 3, 'pilih Voucher kedua/cabang dihormati, tidak dikunci satu router');
eq(resolveVoucherRouterId('3', ctx), 3, 'pilih Voucher kedua sebagai string dihormati');

const e1 = throwsCode(() => resolveVoucherRouterId(1, ctx),
  'VOUCHER_ROUTER_CONFIRM_REQUIRED', 'PPPoE tanpa konfirmasi ditolak');
ok('peringatan PPPoE jelas', /PERINGATAN/.test(e1.message)
  && /MikroTik PPPoE/.test(e1.message) && /konfirmasi/.test(e1.message));
eq(resolveVoucherRouterId(1, ctx, { confirmPppoeRouter: true }), 1,
  'PPPoE hanya boleh sesudah konfirmasi jelas');
throwsCode(() => resolveVoucherRouterId('settings_json', ctx),
  'VOUCHER_ROUTER_CONFIRM_REQUIRED', 'settings.json (PPPoE) tanpa konfirmasi ditolak');
throwsCode(() => resolveVoucherRouterId(4, ctx),
  'VOUCHER_ROUTER_CONFIRM_REQUIRED', 'router belum teridentifikasi tanpa konfirmasi ditolak');
eq(resolveVoucherRouterId(4, ctx, { confirmPppoeRouter: true }), 4,
  'router baru boleh sesudah konfirmasi (antisipasi Voucher baru)');
throwsCode(() => resolveVoucherRouterId(99, ctx),
  'VOUCHER_ROUTER_GUARD', 'router tidak ditemukan ditolak');

// Batch lama terlanjur di PPPoE tidak menandai PPPoE sebagai Voucher.
const poisoned = { routers: routers.slice(0, 2), settings: {}, usage: {
  voucherRouterIds: new Set(['1', '2']), pppoeRouterIds: new Set(['1'])
} };
eq(resolveVoucherRouterId(null, poisoned), 2,
  'batch lama di PPPoE tidak membelokkan bawaan dari Voucher');
throwsCode(() => resolveVoucherRouterId(1, poisoned),
  'VOUCHER_ROUTER_CONFIRM_REQUIRED', 'PPPoE tetap butuh konfirmasi walau ada batch lama di sana');

// Eksplisit settings banyak Voucher.
const explicit = { routers, settings: { voucher_router_ids: '3,2' }, usage: ctx.usage };
eq(resolveVoucherRouterId(null, explicit), 3, 'bawaan mengikuti Voucher eksplisit pertama');
eq(resolveVoucherRouterId(2, explicit), 2, 'Voucher eksplisit lain tetap bisa dipilih');

// Satu MikroTik saja tetap jalan.
eq(resolveVoucherRouterId(null, { routers: [{ id: 7, name: 'Rumahan', is_active: 1 }], settings: {}, usage: {} }),
  7, 'instalasi satu MikroTik tetap bisa buat voucher');

// --- Server/UI/comment/stok terkunci pola yang sama ---
const mikrotik = read('services/mikrotikService.js');
for (const fn of ['addHotspotUser', 'getHotspotUsers', 'getHotspotUserProfiles',
  'getHotspotSummary', 'getMikhmonReportScripts', 'addHotspotUserProfile']) {
  ok(`service ${fn} lewat penjaga router voucher`,
    new RegExp(`async function ${fn}\\([^)]*\\) \\{\\n  routerId = lockedVoucherRouterId`).test(mikrotik));
}
const admin = read('routes/adminPortal.js');
ok('buat batch server pakai tujuan terpilih + konfirmasi',
  admin.includes('voucherDestinationRouterId(\n        req, req.query.routerId ?? (req.body && req.body.routerId))'));
ok('batch tercatat router tujuan + comment seller',
  admin.includes('routerName: destRouter ? destRouter.name : null, comment')
  && admin.includes('comment = `vc-batch-${dd}.${mm}.${yy}-${sellerName}`'));
ok('stok daftar batch dari tujuan voucher',
  admin.includes('req.query.destRouterId ?? routerId'));
ok('sinkron paket hanya MikroTik Voucher',
  admin.includes('info.voucherRouters.map(r => r.id)'));
const omzet = read('services/voucherOmzetService.js');
ok('stok/omzet tidak dari filter PPPoE',
  omzet.includes('mikrotik.lockedVoucherRouterId(routerId, opts)')
  && !omzet.includes("const row = rows.find(r => Number(r.id) === rid)"));
const api = read('routes/customerAPI.js');
ok('API APK opsi + buat voucher pakai penjaga',
  (api.match(/lockedVoucherRouterId/g) || []).length >= 3
  && api.includes('defaultVoucherRouterId'));
const agent = read('services/agentService.js');
ok('seller generate pakai penjaga sebelum saldo',
  agent.includes('mikrotikSvc.lockedVoucherRouterId('));

const ui = read('views/admin/vouchers.ejs');
ok('UI pilihan Router Tujuan Voucher',
  ui.includes('Router Tujuan Voucher') && ui.includes('id="destinationRouterId"'));
ok('UI label Voucher/PPPoE jelas',
  ui.includes('✅ MikroTik Voucher — ') && ui.includes('⚠️ MikroTik PPPoE — '));
ok('UI peringatan + konfirmasi PPPoE, batal kembali ke Voucher',
  ui.includes('PERINGATAN: tujuan terpilih adalah')
  && ui.includes('destinationConfirmedFor')
  && ui.includes('Tujuan dikembalikan ke MikroTik Voucher'));
ok('UI buat batch kirim tujuan + konfirmasi',
  ui.includes('getDestinationRouterId()') && ui.includes('confirmPppoeRouter=1'));
const pkgUi = read('views/admin/vouchers_packages.ejs');
ok('UI paket label + konfirmasi router',
  pkgUi.includes('✅ MikroTik Voucher — ')
  && pkgUi.includes('onPackageRouterChanged')
  && pkgUi.includes('confirmPppoeRouter: packageRouterConfirmedFor ? 1 : 0'));

console.log(`\n${n} pemeriksaan lulus.`);
