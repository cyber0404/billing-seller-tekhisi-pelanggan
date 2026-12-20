'use strict';
/* Regresi UX: pagination/saring daftar besar, label Memuat jujur,
   Log Aktivitas login+update, nama teknisi terkuotasi, peringatan paket
   Nonaktif berpelanggan, tombol Sync Digiflazz disabled, pesan sesi habis
   sesudah restart update. Tanpa menyentuh pembayaran. */
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const ui = read('public/js/gobes-ui.js');
ok('pager 25/50 + info jumlah + halaman', ui.includes('[25,50]') && ui.includes('Menampilkan ') && ui.includes('Halaman '));
ok('pager tandai baris tersembunyi', ui.includes('data-gobes-pager-hidden'));
ok('pager cetak tetap semua baris', ui.includes('@media print') && ui.includes('display:table-row!important'));
ok('pager daftar dinamis terapkan ulang', ui.includes('MutationObserver'));

for (const [file, label] of [
  ['views/admin/customers.ejs', 'pelanggan'],
  ['views/admin/acs.ejs', 'perangkat ACS'],
  ['views/admin/billing.ejs', 'tagihan'],
  ['views/admin/agent_reports.ejs', 'transaksi agent'],
  ['views/admin/mikrotik.ejs', 'PPPoE secret'],
]) ok('pager ' + file + ' ' + label, read(file).includes('data-gobes-pager="' + label + '"'));
// Hotspot user: pagination server-side (5100 baris tidak dirender semua)
ok('pager hotspot server-side', read('views/admin/mikrotik.ejs').includes('id="hotspot-pager-info"') &&
  !read('views/admin/mikrotik.ejs').includes('data-gobes-pager="hotspot user"'));

const mik = read('views/admin/mikrotik.ejs');
ok('cari MikroTik dipakai pager (bukan filterTable lama)',
  mik.includes('data-gobes-pager-search="#pppoe-search"') && mik.includes("getElementById('hotspot-search')") &&
  !mik.includes("filterTable('pppoe-list'") && !mik.includes("filterTable('hotspot-list'"));
ok('Memperbarui tidak absolute tertutup NOC',
  !mik.includes('id="refresh-indicator" style="position:absolute') && mik.includes('Memperbarui data MikroTik…'));

for (const [file, cls] of [['views/admin/customers.ejs', 'cust_sel'], ['views/admin/billing.ejs', 'inv_sel'], ['views/admin/acs.ejs', 'device-checkbox']])
  ok('pilih semua hanya tampil ' + file, read(file).includes('gobesPagerHidden'));

const routers = read('views/admin/routers.ejs');
ok('kartu router awal Memuat, bukan Aktif/--',
  routers.includes('Memuat status live…') && !routers.includes('> Aktif</span>') &&
  !routers.includes('>--%</span>') && !routers.includes('>-- MB</span>'));
ok('kartu router gagal muat jujur', routers.includes('Gagal memuat status'));

const portal = read('routes/adminPortal.js');
ok('audit login admin', portal.includes("logAdminActivity(req, 'LOGIN', 'admin_login'"));
ok('audit update sukses+gagal', (portal.match(/logAdminActivity\(req, 'UPDATE', 'gobesnet_update'/g) || []).length === 2);
ok('audit tanpa secret', !/logAdminActivity\([^)]*(password|token)/i.test(portal));
const auditView = read('views/admin/audit_logs.ejs');
ok('log aktivitas label manusiawi', auditView.includes("admin_login: 'Login Admin'") && auditView.includes("gobesnet_update: 'Update GobesNet'") && auditView.includes('log.details.message'));

const adminSvc = read('services/adminService.js');
ok('nama staf dibersihkan saat simpan (teknisi+kasir+kolektor)', adminSvc.includes('cleanPersonName(data.name)') &&
  (adminSvc.match(/cleanPersonName\(data\.name\)/g) || []).length === 6);
const techView = read('views/admin/technicians.ejs');
ok('nama teknisi tampil+edit bersih', !techView.includes('<strong><%= tech.name %></strong>') &&
  techView.includes("document.getElementById('e-name').value = String(t.name || '')"));

const pkg = read('views/admin/packages.ejs');
ok('paket Nonaktif berpelanggan diperingatkan',
  pkg.includes('_inactiveWithCust') && pkg.includes('Masih dipakai') && pkg.includes('pelanggan</strong>'));

const digi = read('views/admin/digiflazz.ejs');
ok('Sync Digiflazz disabled jelas + alasan',
  digi.includes('aria-disabled="true"') && digi.includes('cursor:not-allowed') &&
  digi.includes('belum dikonfigurasi') && digi.includes('nonaktif sampai Username & API Key'));

const upd = read('views/admin/update.ejs');
ok('sesi habis sesudah restart = login lagi, bukan gagal',
  upd.includes('gobesnetRelogin') && upd.includes('Login Lagi untuk Lihat Hasil') &&
  upd.includes('Jangan pencet Update lagi') && upd.includes("success: 'Berhasil'"));
ok('pesan 401 server sejalan', portal.includes('Ini bukan tanda update gagal'));

/* --- cleanPersonName perilaku nyata (ekstrak fungsi dari service) --- */
const fnSrc = adminSvc.match(/function cleanPersonName[\s\S]*?\n}\n/)[0];
const cleanPersonName = vm.runInNewContext(fnSrc + ';cleanPersonName');
ok('kuotasi ganda dibuang', cleanPersonName('"Budi"') === 'Budi');
ok('kuotasi tunggal dibuang', cleanPersonName("'Budi Santoso'") === 'Budi Santoso');
ok('kuotasi bersarang dibuang', cleanPersonName('""Budi""') === 'Budi');
ok('julukan tengah utuh', cleanPersonName('Budi "Kecil"') === 'Budi "Kecil"');
ok('tanpa pasangan utuh', cleanPersonName('"Budi') === '"Budi');
ok('nama biasa utuh', cleanPersonName('  Budi  ') === 'Budi');

/* --- Pager perilaku nyata dengan DOM stub minimal --- */
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null;
    this.style = {}; this.dataset = {}; this.attrs = {}; this.className = '';
    this._text = ''; this.listeners = {}; this.disabled = false; this.value = '';
  }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
  set textContent(v) { this._text = String(v); this.children = []; }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) {
    delete this.attrs[k];
    if (k.startsWith('data-')) delete this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) { c.parentNode = this; this.children.splice(this.children.indexOf(ref), 0, c); return c; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  fire(ev) { (this.listeners[ev] || []).forEach(fn => fn()); }
  closest(sel) {
    let el = this;
    while (el) {
      if (sel.split(',').some(s => s.trim().startsWith('.')
        ? (el.className || '').split(' ').includes(s.trim().slice(1))
        : el.tagName === s.trim().toUpperCase())) return el;
      el = el.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    if (sel === ':scope > tr') return this.children.filter(c => c.tagName === 'TR');
    return [];
  }
  querySelector() { return null; }
}
function buildTable(count) {
  const wrap = new El('div'); wrap.className = 'tbl-wrap';
  const table = new El('table'); const tbody = new El('tbody');
  tbody.setAttribute('data-gobes-pager', 'pelanggan');
  for (let i = 1; i <= count; i++) {
    const tr = new El('tr'); const td = new El('td');
    td.textContent = 'Pelanggan ' + i + (i % 10 === 0 ? ' Khusus' : '');
    tr.appendChild(td); tbody.appendChild(tr);
  }
  table.appendChild(tbody); wrap.appendChild(table);
  const host = new El('div'); host.appendChild(wrap);
  return { host, wrap, tbody };
}
const pagerSrc = ui.slice(ui.indexOf('/* Pagination + saring daftar besar'));
function runPager(count) {
  const { host, wrap, tbody } = buildTable(count);
  const document = {
    readyState: 'complete', head: new El('head'),
    getElementById: () => null,
    createElement: t => new El(t),
    querySelector: () => null,
    querySelectorAll: sel => sel === '[data-gobes-pager]' ? [tbody] : [],
    addEventListener: () => {},
  };
  const sandbox = { document, window: {}, MutationObserver: class { observe() {} }, requestAnimationFrame: fn => fn(), console };
  vm.runInNewContext(pagerSrc, sandbox);
  const bar = host.children[0];
  const [left, right] = bar.children;
  const search = left.children[0], info = left.children[1];
  const [sizeSel, prev, pageInfo, next] = right.children;
  const visible = () => tbody.children.filter(tr => tr.style.display !== 'none').length;
  return { tbody, search, info, sizeSel, prev, pageInfo, next, visible };
}
let p = runPager(157);
ok('157 tampil 25 halaman 1', p.visible() === 25 && p.info.textContent.includes('1–25 dari 157') && p.pageInfo.textContent === 'Halaman 1 / 7');
p.next.fire('click');
ok('halaman 2 tampil 25', p.visible() === 25 && p.info.textContent.includes('26–50 dari 157'));
p.sizeSel.value = '50'; p.sizeSel.fire('change');
ok('50/halaman', p.visible() === 50 && p.pageInfo.textContent === 'Halaman 1 / 4');
p.search.value = 'khusus'; p.search.fire('input');
ok('saring khusus 15 dari 157', p.visible() === 15 && p.info.textContent.includes('dari 15 pelanggan (tersaring dari 157)'));
p.search.value = 'tidakada'; p.search.fire('input');
ok('saring kosong jujur', p.visible() === 0 && p.info.textContent.includes('Tidak ada pelanggan yang cocok'));
p = runPager(227);
for (let i = 0; i < 9; i++) p.next.fire('click');
ok('227 halaman terakhir 2 baris', p.visible() === 2 && p.pageInfo.textContent === 'Halaman 10 / 10' && p.next.disabled === true);

/* --- Compile semua view admin yang diubah --- */
let ejs; try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  for (const f of ['customers', 'acs', 'mikrotik', 'billing', 'agent_reports', 'routers',
    'technicians', 'packages', 'digiflazz', 'update', 'audit_logs']) {
    ejs.compile(read('views/admin/' + f + '.ejs'), { filename: path.join(root, 'views/admin', f + '.ejs') });
  }
  ok('compile 11 view admin diubah', true);
  // Render peringatan paket + nama teknisi terkuotasi + label audit
  const t = (k, fb) => fb || k;
  const base = { lang: 'id', t, company: 'Gobes Net', session: {}, msg: null,
    sidebarSections: [], sidebarBottomNavItems: [], multiRouterMode: false, assetVersion: 'x' };
  const pkgHtml = ejs.render(read('views/admin/packages.ejs'),
    { ...base, packages: [
      { id: 1, name: 'Paket Lama', price: 100000, is_active: 0, customer_count: 3 },
      { id: 2, name: 'Paket Baru', price: 150000, is_active: 1, customer_count: 5 }],
      routers: [], selectedRouterId: null },
    { filename: path.join(root, 'views/admin/packages.ejs') });
  ok('render peringatan paket Nonaktif 3 pelanggan',
    pkgHtml.includes('Masih dipakai 3 pelanggan') && pkgHtml.includes('Paket Lama: 3 pelanggan'));
  const techHtml = ejs.render(read('views/admin/technicians.ejs'),
    { ...base, technicians: [{ id: 1, name: '"Budi"', username: 'budi', phone: '08', area: '', is_active: 1 }],
      masterAreas: [] },
    { filename: path.join(root, 'views/admin/technicians.ejs') });
  ok('render nama teknisi tanpa kuotasi', techHtml.includes('<strong>Budi</strong>'));
  const auditHtml = ejs.render(read('views/admin/audit_logs.ejs'),
    { ...base, title: 'Log Aktivitas',
      stats: { total: 2, recent_24h: 2, by_action: [{ action: 'LOGIN', count: 1 }, { action: 'UPDATE', count: 1 }],
        by_entity_type: [{ entity_type: 'admin_login', count: 1 }, { entity_type: 'gobesnet_update', count: 1 }] },
      filters: {},
      logs: [
        { id: 1, action: 'LOGIN', entity_type: 'admin_login', entity_id: null, actor_name: 'admin', actor_type: 'admin', actor_id: 'admin', details: { message: 'Login admin berhasil' }, ip_address: '127.0.0.1', user_agent: 'test', created_at: '2026-12-21 01:00:00' },
        { id: 2, action: 'UPDATE', entity_type: 'gobesnet_update', entity_id: null, actor_name: 'admin', actor_type: 'admin', actor_id: 'admin', details: { message: 'Update GobesNet: success (versi 2026.12.21)', status: 'success', version: '2026.12.21' }, ip_address: '127.0.0.1', user_agent: 'test', created_at: '2026-12-21 01:05:00' }] },
    { filename: path.join(root, 'views/admin/audit_logs.ejs') });
  ok('render log login+update manusiawi',
    auditHtml.includes('Login Admin') && auditHtml.includes('Login admin berhasil') &&
    auditHtml.includes('Update GobesNet: success (versi 2026.12.21)'));
} else console.log('skip - ejs tidak tersedia');

console.log('\n' + n + ' tes lulus');
