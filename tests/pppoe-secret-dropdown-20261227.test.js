'use strict';
/* Form Ubah Pelanggan: Nama Pengguna PPPoE = dropdown secret PPPoE belum dipakai persis AliJaya
   (onlyUnused + excludeCustomerId), tersimpan terpilih
   (Imam 2026-12-27). Fixture saja, tanpa MikroTik live. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ejs = fs.readFileSync(path.join(ROOT, 'views/admin/customers.ejs'), 'utf8');
const api = fs.readFileSync(path.join(ROOT, 'routes/adminPortal.js'), 'utf8');

function fakeSelect() {
  const sel = {
    children: [], dataset: {}, style: {}, value: '',
    set innerHTML(v) { if (v === '') this.children = []; },
    get innerHTML() { return ''; },
    get firstChild() { return this.children[0] || null; },
    get options() { return this.children; },
    appendChild(o) { this.children.push(o); return o; },
    insertBefore(o, ref) {
      const i = this.children.indexOf(ref);
      if (i >= 0) this.children.splice(i, 0, o); else this.children.unshift(o);
      return o;
    },
    setAttribute() {}, removeAttribute() {}
  };
  return sel;
}

function loadBuilder(sel) {
  const start = ejs.indexOf('function buildEditPppoeOptions');
  const end = ejs.indexOf('function setEditPppoeManual');
  assert.ok(start > 0 && end > start, 'fungsi dropdown ada');
  const src = ejs.slice(start, end);
  const document = {
    getElementById: (id) => (id === 'e_pppoe' ? sel : null),
    createElement: () => ({ value: '', textContent: '' })
  };
  return new Function('document', src + '; return buildEditPppoeOptions;')(document);
}

test('dropdown hanya belum dipakai + tersimpan terpilih, tanpa label pemakai lain', () => {
  const sel = fakeSelect();
  const build = loadBuilder(sel);
  build([
    { name: '@TMPS-ANNISA', profile: '2-BRONZE' },
    { name: '@AP-VOUCHER1', profile: 'default' },
    { name: '@MATI', profile: 'isolir', disabled: true }
  ], '@TMPS-ANNISA', '@TMPS-ANNISA');
  assert.equal(sel.children.length, 3, 'hanya belum dipakai + tersimpan pelanggan ini');
  assert.equal(sel.value, '@TMPS-ANNISA', 'tersimpan terpilih');
  const labels = sel.children.map(o => o.textContent).join(' | ');
  assert.match(labels, /@TMPS-ANNISA.*tersimpan pelanggan ini/);
  assert.doesNotMatch(labels, /dipakai (?!pelanggan)/);
  assert.match(labels, /@AP-VOUCHER1.*belum dipakai pelanggan/);
  assert.match(labels, /@MATI.*nonaktif di MikroTik/);
});

test('tersimpan belum ada di router tetap tampil terpilih di atas', () => {
  const sel = fakeSelect();
  const build = loadBuilder(sel);
  build([{ name: '@LAIN', profile: 'x' }], '@TMPS-ANNISA', '@TMPS-ANNISA', 'loaded');
  assert.equal(sel.children[0].value, '@TMPS-ANNISA');
  assert.match(sel.children[0].textContent, /belum ada di MikroTik router terpilih/);
  assert.equal(sel.value, '@TMPS-ANNISA');
});

test('tanpa tersimpan ada placeholder pilih secret', () => {
  const sel = fakeSelect();
  const build = loadBuilder(sel);
  build([{ name: '@LAIN' }], '', '');
  assert.equal(sel.children[0].value, '');
  assert.match(sel.children[0].textContent, /Pilih secret PPPoE MikroTik/);
});

test('form edit select dropdown, muat onlyUnused persis AliJaya', () => {
  assert.match(ejs, /<select class="fs" name="pppoe_username" id="e_pppoe" required><\/select>/);
  assert.doesNotMatch(ejs, /id="e_pppoe_list"/);
  const load = ejs.slice(ejs.indexOf('async function loadPppoeEdit'));
  assert.match(load.slice(0, 1600), /qs\.set\('onlyUnused', '1'\)/);
  assert.match(load.slice(0, 1600), /excludeCustomerId/);
  assert.doesNotMatch(load.slice(0, 1600), /withUsage/);
  // Router diganti -> daftar secret dimuat ulang router itu.
  assert.match(ejs, /id="e_router_id" onchange="loadRouterLists\('edit', this\.value\)"/);
  // Gagal muat tidak mengosongkan tersimpan + ada muat ulang.
  assert.match(ejs, /Gagal memuat secret MikroTik/);
  assert.match(ejs, /id="e_pppoe_reload"/);
  // Ketik manual tetap bisa.
  assert.match(ejs, /id="e_pppoe_manual"/);
  assert.match(ejs, /toggleEditPppoeManual/);
});

test('API onlyUnused menyembunyikan dipakai pelanggan lain, tersimpan sendiri lolos', () => {
  assert.doesNotMatch(api, /withUsage/);
  assert.doesNotMatch(api, /used_by:/);
  assert.match(api, /const onlyUnused = String\(req\.query\.onlyUnused \|\| ''\) === '1'/);
  assert.match(api, /excludeCustomerId/);
  assert.match(api, /id != \?/);
  assert.match(api, /!used\.has\(String\(u\.name\)\.trim\(\)\)/);
});
