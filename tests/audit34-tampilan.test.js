'use strict';
/* Audit34 kelompok TAMPILAN (S1-S10, R1-R11 + absen + briefing sore).
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit34-tampilan.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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

test('S1 footer simpan lengket di atas nav bawah HP', () => {
  const css = read('public/css/admin.css');
  assert.match(css, /@media\(max-width:768px\)\{\.gobes-sticky-save\{bottom:calc\(72px \+ env\(safe-area-inset-bottom\)\)\}\}/);
  assert.match(read('views/admin/settings.ejs'), /id="confirmMoneySettingsSticky"/);
  assert.match(read('views/admin/whatsapp_templates.ejs'), /gobes-sticky-save/);
});

test('S2 voucher publik polling fetch, bukan reload yang menghapus form', () => {
  const s = read('views/public_voucher.ejs');
  assert.doesNotMatch(s, /setTimeout\(\(\) => \{\s*try \{ window\.location\.reload/);
  assert.match(s, /\/customer\/voucher\/status\//);
  assert.match(s, /formBusy\(\)/);
  assert.match(s, /voucherStatusNotice/);
  assert.match(s, /addEventListener\('input'/);
});

test('S3+R1 preset templat segarkan pratinjau; Meta kurung tunggal; copy jujur', () => {
  const s = read('views/admin/whatsapp_templates.ejs');
  assert.equal((s.match(/refreshTemplatePreviews\(\);/g) || []).length, 2);
  assert.match(s, /dispatchEvent\(new Event\('input'/);
  assert.match(s, /convertCurrentTemplate\(\)/);
  // perilaku konverter Meta: {sapaan} tunggal ikut terkonversi
  const fnStart = s.indexOf('function convertCurrentTemplate() {');
  const fnEnd = s.indexOf('async function copyMetaTemplateResult()');
  let fn = s.slice(fnStart, fnEnd)
    .replace(/<%- JSON\.stringify\(t\('admin\.wa_templates\.meta_no_vars'[^%]*%>/,
      JSON.stringify('Tidak ada variabel.'));
  const els = {
    metaSourceSelect: { value: 'src' },
    src: { value: '{sapaan} {{nama}} tiket {tiket} untuk {{nama}} {Mohon|Silakan}' },
    metaFormattedResult: { value: '' },
    metaParamMapping: { innerHTML: '' },
  };
  const ctx = { document: { getElementById: (id) => els[id] },
    escHtml: (v) => String(v) };
  vm.createContext(ctx);
  vm.runInContext(fn + '\nconvertCurrentTemplate();', ctx);
  assert.equal(els.metaFormattedResult.value, '{{1}} {{2}} tiket {{3}} untuk {{2}} Mohon');
  assert.match(els.metaParamMapping.innerHTML, /sapaan/);
  assert.match(s, /ok = document\.execCommand\('copy'\) === true/);
  assert.match(s, /copy_failed/);
  const settings = read('views/admin/settings.ejs');
  assert.match(settings, /async function copyInput/);
  assert.match(settings, /Gagal menyalin otomatis/);
  assert.doesNotMatch(settings, /document\.execCommand\('copy'\);\n    alert\(name/);
});

test('S4+S5+R5 broadcast pratinjau per variabel, penghitung dibangun ulang, peringatan target', () => {
  const s = read('views/admin/broadcast.ejs');
  assert.doesNotMatch(s, /\(tagihan\|periode\|rincian_detail\)/);
  for (const pair of ["tagihan: '150.000'", "periode: 'Januari 2027'",
    "qris_nominal: '150.123'", "qris_kode: '123'", 'qris_qr:', 'company:']) {
    assert.ok(s.includes(pair), pair);
  }
  assert.match(s, /function renderCounter\(mode, sent, total, failed, skipped\)/); // Audit38: dilewati terpisah
  assert.match(s, /failed > 0 \? 'badge bw' : 'badge bs'/);
  assert.match(s, /id="failedCount"/);
  assert.doesNotMatch(s, /sentCountEl\.textContent/);
  assert.match(s, /renderCounter\('error'\)/);
  assert.match(s, /presetTargetWarning/);
  assert.match(s, /presetEdited/);
  assert.match(s, /confirmManual/);
  assert.match(s, /preset_manual_showing/);
});

test('S6+S7+S10+R4 settings pencarian, draf tanpa kata sandi, unggah QRIS, secret', () => {
  const s = read('views/admin/settings.ejs');
  assert.match(s, /saveFooter = card\.querySelector\('\.gobes-sticky-save'\)/);
  assert.match(s, /card\.style\.display = '';/);
  assert.match(s, /payload\|token\|api_key\|secret\|private\|password/);
  assert.doesNotMatch(s, /\} catch \(e\) \{\s*window\.location\.href = '\/admin\/settings';/);
  assert.match(s, /Unggah gambar QRIS gagal/);
  assert.match(s, /settingsSearchCard/);
  assert.match(s, /tb\.offsetHeight \+ 8/);
  // Imam 2026-12-27: secret tampil utuh khusus admin utama
  // (type text + nilai), bukan placeholder tersamar.
  assert.ok((s.match(/type="text"[^>]*name="(telegram_bot_token|gemini_api_key|admin_password|tripay_api_key)"/g) || []).length >= 3);
  assert.match(s, /settings\.telegram_bot_token/);
  assert.match(s, /settings\.qris_static_payload/);
  assert.match(s, /tampil <b>utuh khusus admin utama<\/b>/);
});

test('S8+R2 money review identitas utuh admin + waktu, locale semua peta', () => {
  const s = read('views/admin/money_review.ejs');
  for (const f of ['buyerName', 'buyerPhone', 'voucher_code', 'voucher_password',
    'proof_submitted_at', 'submitted_at', 'created_at', 'piutangTotal', 'totalAmount']) {
    assert.ok(s.includes(f), f);
  }
  assert.doesNotMatch(s, /packageOf\(r\)\.replace\(\/\^ • \/, ''\) \+ ' • '/);
  assert.match(s, /metaParts\.join\(' • '\)/);
  for (const k of ['kind_agent_topup', 'status_open', 'owner_agent', 'gateway_qris_static']) {
    assert.ok(s.includes(`admin.money_review.${k}`), k);
    assert.ok(`admin.money_review.${k}` in ID && `admin.money_review.${k}` in EN, k);
  }
  assert.doesNotMatch(s, /<span><\%= title \%><\/span>/);
  assert.match(s, /t\('admin\.money_review\.title'/);
  assert.doesNotMatch(s, /section\('Menunggu Kepastian/);
});

test('S9+R9 sidebar inert/aria/fokus + modal terkunci sistem modal', () => {
  const sb = read('views/admin/partials/sidebar.ejs');
  assert.match(sb, /setAttribute\('inert', ''\)/);
  assert.match(sb, /aria-hidden', 'true'/);
  assert.match(sb, /aria-expanded/);
  assert.match(sb, /_sbReturnFocus/);
  assert.match(sb, /id="lockedMenuModal" role="dialog" aria-modal="true"/);
  assert.match(sb, /z-index:3100/);
  assert.match(read('public/js/gobes-ui.js'), /#lockedMenuModal/);
  assert.match(read('public/css/admin.css'), /@media\(max-width:992px\)\{\s*\.sidebar\{visibility:hidden/);
});

test('R3 voucher publik kontras, grid HP320, embedded, galat WA, belum terbaca', () => {
  const s = read('views/public_voucher.ejs');
  assert.match(s, /\.voucher-meta\{margin:0;color:var\(--role-muted\)/);
  assert.match(s, /minmax\(min\(120px,100%\),1fr\)/);
  assert.match(s, /body\.is-embedded \.gobes-role-theme-btn/);
  assert.doesNotMatch(s, /order\.wa_error \%>/);
  assert.match(s, /harga belum terbaca/);
  assert.match(s, /validity_label \|\| p\.validity \|\| 'belum terbaca'/);
});

test('R6+R7 cetak faktur tanggal/metode data, kode voucher panjang membungkus', () => {
  const inv = read('views/admin/print_invoice.ejs');
  assert.match(inv, /invoice\.created_at \|\| invoice\.issued_at/);
  assert.match(inv, /tanggal belum terbaca/);
  assert.doesNotMatch(inv, /payment_gateway\.toUpperCase\(\)/);
  assert.doesNotMatch(inv, /'Tunai \/ Transfer'/);
  assert.match(inv, /qris_static: 'QRIS statis'/);
  const pv = read('views/admin/print_vouchers.ejs');
  assert.match(pv, /\.code \{[^}]*overflow-wrap: anywhere; word-break: break-all/);
  assert.match(pv, /\.pill \{[^}]*white-space: normal/);
  const v = read('views/admin/vouchers.ejs');
  assert.equal((v.match(/overflow-wrap:anywhere;word-break:break-all/g) || []).length >= 2, true);
});

test('R8+R10+R11 status pulsa, persen monitoring, sentuh/aria NOC, scroll+palet', () => {
  const agent = read('views/agent/dashboard.ejs');
  assert.match(agent, /_pulsaStatus/);
  assert.doesNotMatch(agent, /receipt\.status \|\| '-'\)\.toUpperCase/);
  const mon = read('views/admin/monitoring.ejs');
  assert.match(mon, /const fmtPersen = fmtPersenCpu;/);
  assert.match(mon, /fmtPersen\(healthStatus\.metrics\.system\.memory\.percentage\)/);
  assert.match(mon, /fmtBeban\(healthStatus\.metrics\.system\.loadAverage\['1min'\]\)/);
  assert.doesNotMatch(mon, /String\(healthStatus\.metrics\.system\.memory\.percentage\)/);
  const css = read('public/css/admin.css');
  assert.match(css, /\.gobes-alert-close\{[^}]*width:44px;height:44px/);
  assert.match(css, /\.gobes-swatch\{width:44px;height:44px/);
  const noc = read('views/admin/mikrotik_display.ejs');
  for (const id of ['cycle-toggle-btn', 'audio-toggle-btn']) {
    assert.match(noc, new RegExp(`id="${id}"[^>]*aria-pressed="false"`), id);
  }
  // Suara Cindy default aktif saat /noc dibuka (permintaan Imam
  // 26 Des 2026): tombol mic awal tertekan, untuk mematikan.
  assert.match(noc, /id="ai-voice-toggle-btn"[^>]*aria-pressed="true"/);
  assert.equal((noc.match(/setAttribute\('aria-pressed'/g) || []).length >= 3, true);
  assert.match(noc, /id="theme-selector"[^>]*aria-label=/);
  assert.match(noc, /id="refresh-interval-select"[^>]*aria-label=/);
  assert.match(noc, /\.ticker-credit\{flex-shrink:0;font-size:11px;/);
  const ui = read('public/js/gobes-ui.js');
  const restore = ui.slice(ui.indexOf('function restoreScroll()'));
  assert.ok(restore.indexOf('sessionStorage.removeItem(SCROLL_KEY)') <
    restore.indexOf('JSON.parse(raw)'), 'kunci scroll dihapus sebelum dipakai ulang');
  assert.match(ui, /b\.title=x\.label/);
});

test('tambahan absen selfie decode kecil, foto besar jujur, GPS accuracy/age/version', () => {
  for (const f of ['views/tech/attendance.ejs', 'views/collector/attendance.ejs',
    'views/admin/cashier_attendance.ejs']) {
    const s = read(f);
    assert.match(s, /createImageBitmap\(file, \{\s*resizeWidth: 1280/, f);
    assert.match(s, /gpsAccuracy/, f);
    assert.match(s, /gpsAgeMs/, f);
    assert.match(s, /clientVersion/, f);
    assert.match(s, /accuracy: position\.coords\.accuracy/, f);
    assert.match(s, /timestamp: position\.timestamp/, f);
    assert.match(s, /3 \* 1024 \* 1024/, f);
    assert.match(s, /Foto terlalu besar/, f);
    assert.match(s, /timeout: 15000/, f);
  }
});

test('tambahan briefing sore WA+popup, Telegram admin tetap (settings+whatsapp)', () => {
  for (const f of ['views/admin/settings.ejs', 'views/admin/whatsapp.ejs']) {
    const s = read(f);
    assert.match(s, /Briefing pagi 07\.30 dan sore 17\.00 sama-sama masuk WhatsApp admin \+ popup aplikasi, dan Telegram admin tetap/, f);
    assert.doesNotMatch(s, /briefing sore 17\.00 masuk <b>Telegram<\/b>/, f);
  }
});

test('locale paritas id/en + t() berkas berubah ada', () => {
  assert.deepEqual(Object.keys(ID).sort(), Object.keys(EN).sort());
  for (const f of ['views/admin/money_review.ejs', 'views/admin/broadcast.ejs',
    'views/admin/whatsapp_templates.ejs']) {
    for (const m of read(f).matchAll(/\bt\(\s*'([a-z0-9_.]+)'/g)) {
      assert.ok(m[1] in ID, `${f} id kehilangan ${m[1]}`);
      assert.ok(m[1] in EN, `${f} en kehilangan ${m[1]}`);
    }
  }
});

test('semua view EJS terkompilasi', () => {
  const files = viewFiles();
  assert.ok(files.length > 50);
  for (const f of files) ejs.compile(fs.readFileSync(f, 'utf8'), { filename: f });
});
