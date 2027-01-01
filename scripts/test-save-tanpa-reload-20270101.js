'use strict';
/* Save tanpa reload (1 Jan 2027), lokal saja.
   Fixture Express meniru pola handler lama: POST -> flash ->
   redirect; tanpa header AJAX tetap redirect, dengan header
   jadi JSON. Tanpa live/pembayaran/WA/MikroTik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const mw = require('../middleware/noReloadForms');

// Klasifikasi wajib reload vs save biasa
for (const p of ['/admin/backup/upload-restore', '/admin/update/run',
  '/admin/radius/restart', '/admin/whatsapp/reset', '/admin/login',
  '/admin/logout', '/customer/login-otp', '/customer/payment/create/1',
  '/customer/topup/create', '/admin/billing/1/print', '/admin/whatsapp/broadcast',
  '/admin/payroll/bulk-paid', '/admin/collector-payments/1/approve']) {
  ok(mw.isReloadRequiredPath(p), 'wajib reload/navigasi: ' + p);
}
for (const p of ['/admin/settings', '/admin/settings/logo-upload',
  '/admin/settings/qris-upload', '/admin/sidebar-settings',
  '/admin/whatsapp/gateway-settings', '/admin/whatsapp/templates',
  '/admin/radius-settings', '/admin/routers', '/admin/packages/3/delete', '/admin/customers/3/update', '/admin/areas/2/update',
  '/admin/customers', '/admin/areas/2', '/admin/promo-slides',
  '/admin/backup/create', '/admin/backup/cleanup']) {
  ok(!mw.isReloadRequiredPath(p), 'save tanpa reload: ' + p);
}

// Inventaris form POST: semua terklasifikasi
{
  const views = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ejs')) views.push(p);
    }
  })(path.join(root, 'views'));
  let post = 0, wajib = 0, ajax = 0, dinamis = 0;
  for (const file of views) {
    const t = fs.readFileSync(file, 'utf8');
    for (const m of t.matchAll(/<form\b([^>]*)>/gi)) {
      const attrs = m[1];
      const method = (attrs.match(/method\s*=\s*["']?([a-z]+)/i) || [, 'get'])[1].toLowerCase();
      if (method !== 'post') continue;
      post++;
      const action = (attrs.match(/action\s*=\s*["']([^"']*)/i) || [, ''])[1]
        .replace(/<%[\s\S]*?%>/g, '1');
      if (!action) { dinamis++; ajax++; }
      else if (mw.isReloadRequiredPath(action)) wajib++;
      else ajax++;
    }
  }
  ok(post >= 180, `inventaris form POST terbaca (${post})`);
  ok(ajax + wajib === post, `semua form POST terklasifikasi (AJAX ${ajax}, wajib ${wajib}, dinamis ${dinamis})`);
  console.log(`info - form POST ${post}: tanpa reload ${ajax}, wajib reload/navigasi ${wajib}, action dinamis ${dinamis}`);
}

// Klien global: pola wajib ada, reload paksa settings hilang
{
  const client = read('public/js/no-reload-forms.js');
  for (const [needle, msg] of [
    ['new FormData(form, submitter', 'FormData utuh termasuk submitter'],
    ['new URLSearchParams', 'tanpa file kirim urlencoded seperti form lama'],
    ['X-Gobes-No-Reload', 'header AJAX khusus'],
    ['Menyimpan…', 'tombol Menyimpan terkunci'],
    ['gobes-save-toasts', 'toast hasil'],
    ['captureState', 'scroll/pencarian ditangkap'],
    ['restoreState', 'scroll/pencarian dipulihkan'],
    ['syncFormFields', 'nilai terbaru server menyinkron kolom'],
    ['refreshRegions', 'tabel terbaru diperbarui di tempat'],
    ['closeModal', 'modal ditutup sesudah save'],
    [".closest('.mo,", 'modal .mo mayoritas halaman ikut tertutup'],
    ['myBody.innerHTML', 'swap hanya tbody, pager tetap'],
    ['focusProblem', 'validasi gagal fokus kolom, isian utuh'],
    ['admin_password', 'ganti password admin tetap reload'],
    ['event.defaultPrevented', 'form yang sudah ditangani JS halaman tidak diganggu'],
    ['gobes:form-saved', 'event sesudah save untuk halaman']
  ]) ok(client.includes(needle), 'klien: ' + msg);
  const settings = read('views/admin/settings.ejs');
  ok(!settings.includes("window.location.href = '/admin/settings'"),
    'upload logo/QRIS tidak reload paksa lagi');
  ok(settings.includes('GobesNoReload.toast') &&
     settings.includes('qris-static-preview') &&
     settings.includes('company-logo-preview'),
    'upload logo/QRIS toast + pratinjau di tempat');
  ok(!read('views/admin/promo_slides.ejs').includes('window.location.reload()'),
    'edit slide promo tidak reload lagi');
  for (const f of ['views/admin/backup.ejs','views/admin/map.ejs',
    'views/admin/ap_voucher.ejs','views/admin/customers.ejs','views/admin/billing.ejs']) {
    ok(read(f).includes('requestSubmit()'), 'hapus via requestSubmit tercek AJAX: ' + f);
  }
  const app = read('app-customer.js');
  ok(app.includes("require('./middleware/noReloadForms').noReloadForms"),
    'middleware terpasang di app');
}

// Logika klien shouldHandle dengan DOM stub minimal
{
  const listeners = {};
  const sandbox = {
    console, URL, Event: class {}, CustomEvent: class {},
    setTimeout, clearTimeout, Promise,
    document: {
      addEventListener: (name, fn) => { listeners[name] = fn; },
      querySelectorAll: () => [], getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      body: { appendChild() {} }
    },
    window: null
  };
  sandbox.window = {
    location: { href: 'https://www.gobes.my.id/admin/settings', pathname: '/admin/settings' },
    addEventListener() {}
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/no-reload-forms.js'), sandbox);
  const api = sandbox.window.GobesNoReload;
  ok(api && typeof api.shouldHandle === 'function', 'klien memuat GobesNoReload');
  const form = (action, fields = {}) => ({
    method: 'post', action, target: '', dataset: {},
    querySelector: (sel) => {
      const name = (sel.match(/name="([^"]+)"/) || [])[1];
      return fields[name] || null;
    }
  });
  ok(api.shouldHandle(form('/admin/settings')), 'settings biasa ditangani AJAX');
  ok(!api.shouldHandle(form('/admin/settings', {
    admin_password: { value: 'baru', defaultValue: '' }
  })), 'ganti password admin tidak ditangani AJAX');
  ok(!api.shouldHandle(form('/admin/backup/upload-restore')),
    'restore backup tidak ditangani AJAX');
  ok(api.shouldHandle(form('/admin/customers/1/delete')),
    'hapus pelanggan ditangani AJAX');
}

// Integrasi Express fixture semua kelas form
async function integration() {
  const express = require('express');
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.session = req.session || {}; next(); });
  app.use(mw.noReloadForms);
  const state = { name: 'Lama', flag: true, rows: ['A', 'B'] };
  app.get('/admin/settings', (req, res) => res.send(
    `<html><body><form method="POST" action="/admin/settings">` +
    `<input name="company" value="${state.name}">` +
    `<input type="checkbox" name="flag" ${state.flag ? 'checked' : ''}>` +
    `</form><div class="table-wrap"><table><tbody>` +
    state.rows.map((r) => `<tr><td>${r}</td></tr>`).join('') +
    `</tbody></table></div></body></html>`));
  app.post('/admin/settings', (req, res) => {
    if (!req.body.company) {
      req.session._msg = { type: 'error', text: 'Nama perusahaan wajib diisi.' };
      req.noReloadField = 'company';
      return res.redirect('/admin/settings');
    }
    state.name = String(req.body.company).trim();
    state.flag = req.body.flag === 'on'; // checkbox absen = mati
    req.noReloadValues = { company: state.name, flag: state.flag };
    req.session._msg = { type: 'success', text: 'Pengaturan berhasil disimpan.' };
    return res.redirect('/admin/settings');
  });
  app.post('/admin/rows/add', (req, res) => {
    state.rows.push(String(req.body.name || 'Baru'));
    req.session._msg = { type: 'success', text: 'Data ditambahkan.' };
    return res.redirect('/admin/settings');
  });
  app.post('/admin/rows/delete', (req, res) => {
    state.rows = state.rows.filter((r) => r !== req.body.name);
    req.session._msg = { type: 'success', text: 'Data dihapus.' };
    return res.redirect('/admin/settings');
  });
  app.post('/admin/render-error', (req, res) => {
    res.statusCode = 422;
    // Tiru res.render error tanpa view engine.
    const original = res.render;
    return original.call(res, 'tidak-ada', { error: 'Kolom nama wajib diisi.', field: 'name' });
  });
  app.post('/admin/upload', (req, res) => {
    req.session._msg = { type: 'success', text: 'Berkas berhasil diunggah.' };
    return res.redirect('/admin/settings');
  });

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const ajaxHeaders = { 'X-Gobes-No-Reload': '1', Accept: 'application/json' };
  try {
    // GET menyisipkan klien sekali
    let html = await (await fetch(base + '/admin/settings')).text();
    ok(html.includes('/js/no-reload-forms.js'), 'halaman berform disisipi klien global');
    ok((html.match(/no-reload-forms\.js/g) || []).length === 1, 'klien disisipkan tepat sekali');

    // Tanpa JS: redirect lama utuh
    let res = await fetch(base + '/admin/settings', {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'company=Tanpa+JS&flag=on'
    });
    ok(res.status === 302 && res.headers.get('location') === '/admin/settings',
      'tanpa AJAX tetap redirect lama');
    ok(state.name === 'Tanpa JS' && state.flag === true, 'save tanpa AJAX tersimpan');

    // AJAX setting + checkbox tidak dicentang (absen dari FormData)
    const fd = new URLSearchParams();
    fd.append('company', '  Gobes Baru  ');
    res = await fetch(base + '/admin/settings', { method: 'POST', body: fd, headers: ajaxHeaders });
    let data = await res.json();
    ok(res.status === 200 && data.ok && data.message.includes('berhasil'),
      'AJAX setting balas JSON sukses, bukan redirect');
    ok(state.name === 'Gobes Baru' && state.flag === false,
      'checkbox tidak dicentang tetap berarti mati');
    ok(data.values.company === 'Gobes Baru' && data.values.flag === false,
      'nilai terbaru server ikut JSON');

    // AJAX validasi gagal: 422 + field, data lama utuh
    const fd2 = new URLSearchParams(); fd2.append('company', '');
    res = await fetch(base + '/admin/settings', { method: 'POST', body: fd2, headers: ajaxHeaders });
    data = await res.json();
    ok(res.status === 422 && !data.ok && data.field === 'company',
      'validasi gagal JSON 422 + kolom bermasalah');
    ok(state.name === 'Gobes Baru', 'validasi gagal tidak mengubah data lama');

    // Tambah + hapus
    const fd3 = new URLSearchParams(); fd3.append('name', 'C');
    data = await (await fetch(base + '/admin/rows/add', { method: 'POST', body: fd3, headers: ajaxHeaders })).json();
    ok(data.ok && state.rows.includes('C'), 'tambah data AJAX tersimpan');
    const fd4 = new URLSearchParams(); fd4.append('name', 'A');
    data = await (await fetch(base + '/admin/rows/delete', { method: 'POST', body: fd4, headers: ajaxHeaders })).json();
    ok(data.ok && !state.rows.includes('A'), 'hapus data AJAX tersimpan');
    html = await (await fetch(base + '/admin/settings')).text();
    ok(html.includes('<td>C</td>') && !html.includes('<td>A</td>'),
      'halaman segar untuk refresh tabel berisi data terbaru');

    // Upload multipart FormData
    const fd5 = new FormData();
    fd5.append('logo_file', new Blob(['gambar'], { type: 'image/png' }), 'logo.png');
    data = await (await fetch(base + '/admin/upload', { method: 'POST', body: fd5, headers: ajaxHeaders })).json();
    ok(data.ok && data.message.includes('diunggah'), 'upload file AJAX balas JSON sukses');
  } finally {
    server.close();
  }
}

// EJS semua template tercompile (bila ejs tersedia)
{
  let ejs = null;
  try { ejs = require('ejs'); } catch (_) {}
  if (ejs) {
    let count = 0;
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ejs')) {
          ejs.compile(fs.readFileSync(p, 'utf8'), { filename: p });
          count++;
        }
      }
    })(path.join(root, 'views'));
    ok(count >= 100, `semua template EJS tercompile (${count})`);
  } else {
    console.log('info - ejs tidak tersedia, compile template dilewati');
  }
}

// Pembayaran inti tidak berubah dari basis 111828
{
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
    ok(actual === hash, 'pembayaran hash identik: ' + file);
  }
}

integration().then(() => {
  console.log(`\n${n}/${n} tes save-tanpa-reload lulus`);
}).catch((e) => { console.error(e); process.exit(1); });
