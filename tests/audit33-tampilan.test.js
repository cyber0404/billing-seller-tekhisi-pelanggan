'use strict';
/* Audit33 kelompok TAMPILAN.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit33-tampilan.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (o, p = '', out = {}) => {
  for (const [k, v] of Object.entries(o)) {
    const key = p ? `${p}.${k}` : k;
    if (v && typeof v === 'object') flat(v, key, out); else out[key] = v;
  }
  return out;
};
const ID = flat(JSON.parse(read('locales/id.json')));
const EN = flat(JSON.parse(read('locales/en.json')));
function viewFiles(dir = path.join(ROOT, 'views'), out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) viewFiles(p, out);
    else if (e.name.endsWith('.ejs')) out.push(p);
  }
  return out;
}

test('1 editor WA: form tertutup, tombol Simpan submit di dalam form, modal Meta ada', () => {
  const s = read('views/admin/whatsapp_templates.ejs');
  const formOpen = s.indexOf('id="waTemplatesForm"');
  const save = s.indexOf('id="waTemplatesSaveBtn"');
  const formClose = s.indexOf('</form>', formOpen);
  assert.ok(formOpen > 0 && save > formOpen && formClose > save, 'Simpan harus di dalam form');
  assert.match(s.slice(save - 120, save + 40), /type="submit"/);
  assert.match(s, /gobes-sticky-save/);
  for (const id of ['metaConverterModal', 'metaSourceSelect', 'metaFormattedResult', 'metaParamMapping']) {
    assert.ok(s.includes(`id="${id}"`), `modal Meta kehilangan #${id}`);
  }
  assert.match(s, /onclick="fillOfficialReceiptPreset\(\)"/);
  assert.match(s, /onclick="fillSpintaxPreset\(\)"/);
  assert.match(s, /onclick="showMetaConverter\(\)"/);
  assert.match(s, /Aktif — dikirim 07.00 WIB/);
  assert.match(s, /id="tmplSearch"/);
  assert.match(s, /details\.tmpl-item|createElement\('details'\)/);
  assert.match(s, /_sapaanWib[\s\S]*Assalamualaikum, '\s*\+ ?_sapaanWib ?\+ ?' Kak Nama\./);
  // 19 templat terlihat + hidden briefing lama
  const names = new Set([...s.matchAll(/<textarea[^>]*name="(whatsapp_[a-z_]+)"/g)].map((m) => m[1]));
  assert.equal(names.size, 19, [...names].join(','));
  // label voucher jelas
  assert.match(s, /Kode\/user voucher/);
  assert.match(s, /\{\{password\}\}/);
  assert.match(s, /\{\{masa_aktif\}\}/);
});

test('2 broadcast: polling hanya tombol kirim ber-id, Keluar tidak disentuh', () => {
  const s = read('views/admin/broadcast.ejs');
  assert.match(s, /id="broadcastSubmitBtn"/);
  assert.match(s, /getElementById\('broadcastSubmitBtn'\)/);
  assert.doesNotMatch(s, /querySelector\('button\[type="submit"\]'\)/);
  assert.match(s, /setSubmitState\(true\)/);
});

test('3 broadcast preset gangguan/promo: isi terpisah, tidak terisi saat buka, konfirmasi+pratinjau', () => {
  const s = read('views/admin/broadcast.ejs');
  for (const f of ['preset_type', 'isi_gangguan', 'isi_promo', 'rincian']) {
    assert.ok(s.includes(`name="${f}"`), `kolom ${f} hilang`);
  }
  assert.match(s, /messageBox\.value = '';/);
  assert.doesNotMatch(s, /messageBox\.value = templates\[targetSelect\.value\]/);
  assert.match(s, /presetShowing/);
  assert.match(s, /broadcastPreview/);
  assert.match(s, /_sapaanWib[\s\S]*Assalamualaikum, '\s*\+ ?_sapaanWib ?\+ ?' Kak Nama\./);
  assert.match(s, /confirm\(question\)/);
  assert.match(s, /isi_required|wajib diisi sebelum kirim/);
});

test('5 money review: nama/status Indonesia, total 200, flash, fokus, piutang/hutang defensif', () => {
  const s = read('views/admin/money_review.ejs');
  for (const k of ['agent_name', 'customer_name', 'period_label', 'package_name']) {
    assert.ok(s.includes(k), `field nama/periode/paket ${k} tidak dibaca UI`);
  }
  for (const raw of ["'Terbuka'", "'Menunggu verifikasi'", 'physical_unsettled', 'can_settle', 'settle_url']) {
    assert.ok(s.includes(raw), raw);
  }
  assert.match(s, /dibatasi 200|truncated/);
  assert.match(s, /msg\.text/);
  assert.match(s, /data-mr-section/);
  assert.match(s, /load\(focusSection[,)]/); /* Audit37: load(focusSection, doneInputId) */
  assert.match(s, /data-mr-settle-piutang/);
  assert.match(s, /data-mr-settle-debt/);
  // istilah mentah tidak dirender langsung
  assert.doesNotMatch(s, /esc\(r\.kind \|\|/);
  assert.doesNotMatch(s, /esc\(r\.owner_type/);
  assert.doesNotMatch(s, /esc\(r\.proof_status/);
});

test('locale: paritas id/en + semua labelKey sidebar + t() halaman baru ada', () => {
  assert.deepEqual(Object.keys(ID).sort(), Object.keys(EN).sort());
  const sb = read('services/sidebarMenuService.js');
  const keys = [...sb.matchAll(/labelKey: '([^']+)'/g)].map((m) => m[1]);
  assert.equal(keys.length, 51);
  for (const k of keys) {
    assert.ok(k in ID, `id kehilangan ${k}`);
    assert.ok(k in EN, `en kehilangan ${k}`);
  }
  for (const f of ['views/admin/money_review.ejs', 'views/admin/whatsapp_templates.ejs', 'views/admin/broadcast.ejs']) {
    for (const m of read(f).matchAll(/\bt\(\s*'([a-z0-9_.]+)'/g)) {
      assert.ok(m[1] in ID, `${f} id kehilangan ${m[1]}`);
      assert.ok(m[1] in EN, `${f} en kehilangan ${m[1]}`);
    }
  }
});

test('error alert tidak hilang sendiri (sukses boleh), tombol tutup ada', () => {
  for (const f of ['views/admin/settings.ejs', 'views/admin/customers.ejs',
    'views/admin/finance/cash_in.ejs', 'views/admin/finance/expense_categories.ejs',
    'views/admin/finance/expenses.ejs', 'views/admin/billing.ejs',
    'views/admin/packages.ejs', 'views/admin/tickets.ejs', 'views/admin/broadcast.ejs']) {
    const s = read(f);
    assert.doesNotMatch(s, /querySelectorAll\('\.alert'\)\.forEach\(a=>a\.style\.display='none'\)/, f);
    assert.match(s, /alert-s\[data-flash\]/, f);
  }
  const tech = read('views/tech/partials/bottom_nav.ejs');
  assert.match(tech, /alert-success/);
  assert.doesNotMatch(tech, /querySelectorAll\('\.alert'\)/);
  const ui = read('public/js/gobes-ui.js');
  assert.match(ui, /gobes-alert-close/);
  assert.match(ui, /initGobesAlerts/);
});

test('pesan field mentah dipetakan di view/helper', () => {
  const err = read('public/js/gobes-error-text.js');
  for (const raw of ['default_gateway', 'qris_static_payload', 'price_override_reason',
    'expired_at_reason', 'confirm_used']) {
    assert.ok(err.includes(raw), raw);
  }
  assert.match(err, /gerbang pembayaran utama/);
  assert.match(err, /konfirmasi voucher terpakai/);
});

test('settings: centang konfirmasi duplikat lengket sinkron + saklar report 1 jam + draf', () => {
  const s = read('views/admin/settings.ejs');
  assert.match(s, /id="confirmMoneySettings"/);
  assert.match(s, /id="confirmMoneySettingsSticky"/);
  assert.match(s, /b\.checked=a\.checked/);
  assert.match(s, /gobes-sticky-save/);
  assert.match(s, /name="hourly_report_enabled"/);
  assert.match(s, /terpisah dari briefing/);
  assert.match(s, /gobes-settings-draft-v2/);
});

test('teknisi select ikut tema, ACS Add-WAN runtuh HP + label Indonesia', () => {
  const tech = read('views/tech/dashboard.ejs');
  assert.doesNotMatch(tech, /<select[^>]*background:#0f172a/);
  assert.match(tech, /var\(--att-panel2\)/);
  const acs = read('views/admin/acs.ejs');
  assert.match(acs, /@media\(max-width:560px\)\{\.addwan-grid/);
  assert.match(acs, /Mode Router/);
  assert.match(acs, /Mode Jembatan/);
  assert.doesNotMatch(acs, /Workflow belum dimulai|Jalankan Provisioning|\(Router Mode\)/);
});

test('dashboard pelanggan: tr pembuka + petunjuk saldo kurang', () => {
  const s = read('views/dashboard.ejs');
  assert.match(s, /<tr>\s*<td class="text-start"/);
  assert.ok((s.match(/Saldo kurang/g) || []).length >= 2);
  assert.match(s, /Isi saldo/);
});

test('label Indonesia: struk seller, kolektor, absensi, portal isolir', () => {
  assert.doesNotMatch(read('views/agent/dashboard.ejs'), /bi-x-lg"><\/i> Keluar/);
  assert.match(read('views/collector/dashboard.ejs'), /Menunggu Persetujuan/);
  assert.doesNotMatch(read('views/collector/dashboard.ejs'), /MENUNGGU APPROVAL/);
  for (const f of ['views/admin/attendance.ejs', 'views/admin/cashier_attendance.ejs']) {
    assert.doesNotMatch(read(f), />\s*Check-in\s*<|>\s*Check-out\s*</, f);
  }
  const iso = read('views/isolated.ejs');
  assert.doesNotMatch(iso, /Refresh Koneksi|Customer Service/);
  assert.match(iso, /Muat Ulang Koneksi/);
  assert.match(iso, /Layanan Pelanggan/);
});

test('semua view EJS terkompilasi', () => {
  const files = viewFiles();
  assert.ok(files.length > 50);
  for (const f of files) {
    ejs.compile(fs.readFileSync(f, 'utf8'), { filename: f });
  }
});
