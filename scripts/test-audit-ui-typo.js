'use strict';
/* Regresi audit UI/typo live: typo/spasi, nama berkuotasi literal, dua kotak
   cari, Live Chat auto-open, label Inggris campur, overflow HP/target sentuh,
   banner 404 terbawa. Tanpa mengubah perilaku pembayaran/manifest.
   Jalankan: node scripts/test-audit-ui-typo.js */
const fs = require('fs'), path = require('path'), assert = require('assert');
const Module = require('module');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

// ── Typo/spasi kelas lama tidak kembali ───────────────────────────────────
const wa = read('views/admin/whatsapp.ejs');
ok('typo biasatidak / Semua:Pelanggan bersih',
  !wa.includes('biasatidak') && !wa.includes('Semua:Pelanggan') &&
  wa.includes('pelanggan biasa <u>tidak dijawab AI</u>,'));
ok('Rejek (bukan Reject) bersih di RADIUS',
  !/Rejek(?!t)/.test(read('views/admin/radius-settings.ejs')));
const allViews = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith('.ejs')) allViews.push(p);
  }
})(path.join(root, 'views'));
const viewsText = allViews.map(p => fs.readFileSync(p, 'utf8')).join('\n');
ok('ejaan Kadaluarsa/Disuspend bersih di semua view',
  !/\bKadaluarsa\b/.test(viewsText) && !viewsText.includes('Disuspend'));
ok('label Inggris kelas lama bersih di view',
  !/Sync All ACS|Add ACS Server|No table data available|Refresh Chat|Last Seen|Protection Anti-Banned|Monitoring Enabled|APPROVED|REJECTED/.test(viewsText));

// ── Banner 404 tidak terbawa ──────────────────────────────────────────────
const eh = read('middleware/errorHandler.js');
ok('errorHandler tidak menulis flash _msg', !eh.includes('req.session._msg ='));
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/logger')) return { logger: { warn() {}, error() {}, info() {} } };
  return origLoad.apply(this, arguments);
};
delete require.cache[require.resolve('../middleware/errorHandler')];
const { notFoundHandler, errorHandler } = require('../middleware/errorHandler');
Module._load = origLoad;
function mockRes() {
  return { code: null, view: null, data: null,
    status(c) { this.code = c; return this; },
    render(v, d) { this.view = v; this.data = d; return this; },
    json(d) { this.data = d; return this; }, send(d) { this.data = d; return this; } };
}
const req404 = { path: '/tidak-ada', headers: {}, session: {}, accepts: () => 'html' };
const res404 = mockRes();
notFoundHandler(req404, res404, () => {});
ok('404 render halaman error berbahasa Indonesia',
  res404.code === 404 && res404.view === 'error' &&
  res404.data.title === '404 - Halaman Tidak Ditemukan');
ok('404 tidak meninggalkan banner untuk halaman berikutnya',
  req404.session._msg === undefined);
const reqErr = { path: '/admin/x', headers: {}, session: {}, accepts: () => 'html', xhr: false, method: 'GET' };
const resErr = mockRes();
errorHandler(Object.assign(new Error('Boom'), { statusCode: 500 }), reqErr, resErr, () => {});
ok('error 500 juga tidak meninggalkan banner terbawa',
  resErr.code === 500 && reqErr.session._msg === undefined);

// ── Satu kotak cari (Tagihan menyusul Pelanggan/ACS/OLT/MikroTik) ────────
const billing = read('views/admin/billing.ejs');
ok('Tagihan satu kotak cari (pager memakai kotak server)',
  billing.includes('id="billing-search"') &&
  billing.includes('data-gobes-pager-search="#billing-search"') &&
  billing.includes('Satu kotak cari'));
for (const [file, sel] of [['views/admin/customers.ejs', '#customer-search'],
    ['views/admin/acs.ejs', '#acs-search'], ['views/admin/olts.ejs', '#onu-search'],
    ['views/admin/mikrotik.ejs', '#pppoe-search']]) {
  ok(file + ' pager memakai kotak cari halaman',
    read(file).includes('data-gobes-pager-search="' + sel + '"'));
}

// ── Live Chat tidak auto-open + nama bersih + HP ──────────────────────────
const live = read('views/admin/whatsapp_live_chat.ejs');
ok('Live Chat tidak membuka percakapan pertama otomatis',
  !live.includes('Auto open first conversation') && !live.includes('openChat(first.phone') &&
  live.includes('Pilih percakapan'));
ok('Live Chat nama berkuotasi dibersihkan + gelembung HP lebar',
  live.includes("replace(/^[\"'") && live.includes('.msg-bubble { max-width: 88%') &&
  live.includes('.chat-user-item { min-height: 56px; }'));

// ── Nama berkuotasi literal: daftar staf + simpan kasir/kolektor ─────────
let captured = null;
Module._load = function (request) {
  if (request.endsWith('config/database')) return {
    prepare: () => ({
      all: () => [{ id: 1, name: '"Budi"', username: 'budi' }, { id: 2, name: "'Sari'", username: 'sari' }],
      get: () => null,
      run: (...args) => { captured = args; return { changes: 1 }; },
    }),
  };
  return origLoad.apply(this, arguments);
};
delete require.cache[require.resolve('../services/adminService')];
const adminSvc = require('../services/adminService');
Module._load = origLoad;
ok('daftar teknisi/kasir/kolektor nama bersih dari kuotasi',
  adminSvc.getAllTechnicians()[0].name === 'Budi' &&
  adminSvc.getAllCashiers()[1].name === 'Sari' &&
  adminSvc.getAllCollectors()[0].name === 'Budi');
adminSvc.createCashier({ username: 'x', password: 'y', name: '"Ani"', phone: '' });
ok('simpan kasir nama dibersihkan', captured[2] === 'Ani');
adminSvc.createCollector({ username: 'x', password: 'y', name: "'Dedi'", phone: '', area: '' });
ok('simpan kolektor nama dibersihkan', captured[2] === 'Dedi');
ok('kuotasi julukan di tengah nama tidak disentuh',
  adminSvc.cleanPersonName('Budi "Boss"') === 'Budi "Boss"');

// ── Label Inggris campur halaman terkait ──────────────────────────────────
const idLocale = JSON.parse(read('locales/id.json'));
ok('locale id: status/label Indonesia',
  idLocale.admin.customers.filter.suspended === 'Isolir' &&
  idLocale.admin.vouchers.detail.last_seen === 'Terakhir Terlihat' &&
  idLocale.common.refresh === 'Muat Ulang' && idLocale.common.logout === 'Keluar');
ok('ACS/MikroTik/backup/kolektor label Indonesia',
  read('views/admin/acs.ejs').includes('Sinkronkan Semua ACS') &&
  read('views/admin/mikrotik.ejs').includes('<th>Nama</th>') &&
  !read('views/admin/mikrotik.ejs').includes('<th>Name</th>') &&
  read('views/admin/backup.ejs').includes('Unggah & Pulihkan Backup') &&
  read('views/admin/collector_payments.ejs').includes('>Menunggu</a>') &&
  read('views/collector/dashboard.ejs').includes('DISETUJUI'));

// ── Overflow HP + target sentuh ───────────────────────────────────────────
const css = read('public/css/admin.css');
ok('CSS HP: halaman tidak geser menyamping, tabel tetap di tbl-wrap',
  css.includes('.mw{overflow-x:hidden;overflow-x:clip}') &&
  css.includes('.page{max-width:100vw;overflow-x:hidden;overflow-x:clip}'));
ok('CSS HP: target sentuh tombol/tab/tutup modal/centang',
  css.includes('.btn-sm{min-height:40px}') &&
  css.includes('.btn-icon{min-width:40px;min-height:40px') &&
  css.includes('.mc{min-width:44px;min-height:44px') &&
  css.includes('.wa-tab{min-height:44px') &&
  css.includes('input[type="checkbox"]'));
const ui = read('public/js/gobes-ui.js');
ok('pager target sentuh 40px + kotak cari tidak melebihi layar',
  ui.includes('.gobes-pager button{min-height:40px') &&
  ui.includes('min-width:min(260px,100%)'));

// ── Semua view berubah tetap ter-compile EJS ──────────────────────────────
let ejs;
try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const changed = ['views/admin/billing.ejs', 'views/admin/acs.ejs', 'views/admin/customers.ejs',
    'views/admin/mikrotik.ejs', 'views/admin/whatsapp_live_chat.ejs', 'views/admin/backup.ejs',
    'views/admin/collector_payments.ejs', 'views/collector/dashboard.ejs', 'views/dashboard.ejs',
    'views/admin/monitoring.ejs', 'views/admin/olts.ejs', 'views/admin/radius-settings.ejs'];
  for (const f of changed) {
    ejs.compile(read(f), { filename: path.join(root, f) });
    ok('compile EJS ' + f, true);
  }
} else {
  console.log('lewati compile EJS (modul ejs tidak tersedia)');
}

console.log('\nSEMUA LULUS (' + n + ' pemeriksaan)');
