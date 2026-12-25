'use strict';
/**
 * Audit putaran 28 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Cetak portal/login/NOC hitam-di-putih mengalir; tabel admin
 * min-width cetak dilepas; CPU sampel pertama belum terbaca +
 * fmtUkuran 0 sah; kontras menu aktif Redup semua palet; label for/
 * modal dialog/fokus Escape/checkbox binding keyboard/alt gambar
 * (pengait otomatis gobes-ui + theme_bootstrap, diuji DOM palsu);
 * Inggris ACS Servers/Binding/approval/invoice/Preview/Comment/
 * Current Logo jadi Indonesia; reports_print TOTAL 100% bukan nol
 * palsu; agent_reports hari 31 Feb tervalidasi. EJS compile,
 * sintaks JS inline, regresi 27 (menjalankan 26/25/24/23).
 * Bukan bukti HP/TV/printer fisik.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const walkFiles = (dir, ext) => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
  .flatMap(e => e.isDirectory() ? walkFiles(path.join(dir, e.name), ext)
    : e.name.endsWith(ext) ? [path.join(dir, e.name)] : []);
const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const rasio = (a, b) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const campur = (a, b, p) => '#' + [1, 3, 5].map(i =>
  Math.round(parseInt(a.slice(i, i + 2), 16) * p +
    parseInt(b.slice(i, i + 2), 16) * (1 - p)).toString(16).padStart(2, '0')).join('');

// ── 1 Cetak portal/login/NOC hitam-putih mengalir + tabel admin ────
{
  const tema = read('views/partials/theme_bootstrap.ejs');
  const blok = tema.slice(tema.indexOf('Audit28 tampilan: cetak portal'));
  ok(blok.includes('background:transparent!important;color:#000000!important') &&
     blok.includes('html,body{background:#ffffff!important') &&
     blok.includes('height:auto!important;min-height:0!important;max-height:none!important') &&
     blok.includes('overflow:visible!important;position:static!important') &&
     blok.includes('table{min-width:0!important;width:100%!important'),
    '1 cetak portal peran (theme_bootstrap) hitam-di-putih, mengalir, tabel muat');
  const login = read('views/login.ejs');
  const blokLogin = login.slice(login.indexOf('Audit28 tampilan: cetak login'));
  ok(blokLogin.includes('color:#000000!important') &&
     blokLogin.includes('background:#ffffff!important') &&
     blokLogin.includes('.wrap,.hero,.hero-grid,.login-card') &&
     blokLogin.includes('overflow:visible!important;position:static!important'),
    '1 cetak login publik hitam-di-putih mengalir');
  const noc = read('views/admin/mikrotik_display.ejs');
  const blokNoc = noc.slice(noc.indexOf('Audit28 tampilan: cetak NOC'),
    noc.indexOf('</style>', noc.indexOf('Audit28 tampilan: cetak NOC')));
  ok(blokNoc.includes('color:#000000!important') &&
     blokNoc.includes('.noc-container,html.gobes-fs-fallback .noc-container') &&
     blokNoc.includes('display:block!important;height:auto!important') &&
     blokNoc.includes('.noc-ticker-bar{display:none!important}') &&
     noc.includes('class="noc-ticker-bar'),
    '1 cetak NOC lepas kunci 100vh, hitam-di-putih mengalir, ticker tidak ikut');
  const css = read('public/css/admin.css');
  const blokCss = css.slice(css.indexOf('Audit28 tampilan'));
  ok(blokCss.includes('table,.dtbl,.table,.audit-tbl,.ew-log-table') &&
     blokCss.includes('min-width:0!important;width:100%!important;max-width:100%!important') &&
     blokCss.includes('table th,table td,.dtbl th,.dtbl td') &&
     blokCss.includes('.tbl-wrap,.table-responsive,.card-bd{overflow:visible!important'),
    '1 cetak tabel admin min-width (1040/1120px + th inline) dilepas, sel membungkus');
  ok(read('views/admin/audit_logs.ejs').includes('.audit-tbl{min-width:1040px}') &&
     read('views/admin/settings.ejs').includes('.ew-log-table{min-width:1120px'),
    '1 min-width layar audit/log e-wallet tetap (hanya cetak yang dilepas)');
}

// ── 2 CPU sampel pertama belum terbaca + fmtUkuran 0 sah ───────────
{
  const svc = read('services/monitoringService.js');
  ok(svc.includes('return null; // Audit28: sampel pertama belum terbaca') &&
     svc.includes('if (totalDelta <= 0) return null;') &&
     !svc.includes("return '0.00'") &&
     svc.includes('const cpuSamples = history.map') &&
     svc.includes('cpu: avgCpu === null ? null : avgCpu.toFixed(2)'),
    '2 CPU sampel pertama/delta nol null, ringkasan hanya sampel sah');
  // Perilaku asli: proses anak segar, sampel pertama di riwayat null.
  const out = execFileSync(process.execPath, ['-e',
    "const s=require('./services/monitoringService');" +
    "const h=s.getMetricsHistory(10);" +
    "const first=h[h.length-1];" +
    "console.log(JSON.stringify({first:first.system.cpu.usage," +
    "avg:s.getPerformanceSummary().averages.cpu}));"],
    { cwd: root, encoding: 'utf8',
      env: { ...process.env, NODE_PATH: process.env.NODE_PATH || '' } });
  const hasil = JSON.parse(out.trim().split('\n').pop());
  ok(hasil.first === null &&
     (hasil.avg === null || Number.isFinite(parseFloat(hasil.avg))),
    '2 layanan asli: sampel CPU pertama null (bukan 0,00), rata-rata sah/null');
  const mon = read('views/admin/monitoring.ejs');
  const ambil = nama => {
    const i = mon.indexOf('const ' + nama + ' =');
    return mon.slice(i, mon.indexOf(';\n', i) + 1);
  };
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(ambil('fmtUkuran') + ambil('fmtPersenCpu') +
    ';this.fmtUkuran=fmtUkuran;this.fmtPersenCpu=fmtPersenCpu;', ctx);
  ok(ctx.fmtUkuran(0) === '0 B' && ctx.fmtUkuran('0 Bytes') === '0 B' &&
     ctx.fmtUkuran(null) === 'belum terbaca' &&
     ctx.fmtUkuran('') === 'belum terbaca' &&
     ctx.fmtUkuran('N/A') === 'belum terbaca' &&
     ctx.fmtUkuran(NaN) === 'belum terbaca' &&
     ctx.fmtUkuran('1.5 GB') === '1,5 GB',
    '2 fmtUkuran: 0 sah tampil 0 B, kosong/N/A/NaN belum terbaca');
  ok(ctx.fmtPersenCpu(null) === 'belum terbaca' &&
     ctx.fmtPersenCpu(0) === '0%' && ctx.fmtPersenCpu('12.34') === '12,34%' &&
     mon.includes('fmtPersenCpu(healthStatus.metrics.system.cpu.usage)') &&
     mon.includes('fmtPersenCpu(performanceSummary.averages.cpu)') &&
     mon.includes('? null : parseFloat(m.system.cpu.usage)'),
    '2 tampilan CPU/grafik/ringkasan: null belum terbaca, 0% sah tetap tampil');
}

// ── 3 Kontras menu aktif Redup semua palet ──────────────────────────
{
  const css = read('public/css/admin.css');
  const blok = css.slice(css.indexOf('Audit28 tampilan'));
  ok(blok.includes('html[data-theme="dim"] .sb-item.active') &&
     blok.includes('html[data-theme="dim"] .bn-item.active') &&
     blok.includes('color:color-mix(in srgb,var(--gobes-accent) 55%,#ffffff)'),
    '3 menu aktif Redup (sidebar + nav bawah) aksen dicampur putih 45%');
  const palet = { gobes: '#38bdf8', samudra: '#2dd4bf', daun: '#4ade80',
    senja: '#fb923c', anggur: '#c084fc' };
  const gagal = [];
  for (const [nama, aksen] of Object.entries(palet)) {
    const teks = campur('#ffffff', aksen, 0.45);
    for (const bg of ['#24334d', '#2d405f']) {
      const latar = campur(aksen, bg, 0.18);
      if (rasio(teks, latar) < 4.5) {
        gagal.push(`${nama} di ${bg}=${rasio(teks, latar).toFixed(2)}`);
      }
    }
    // Bukti masalah lama memang ada (aksen mentah < 4,5 di sebagian palet)
    if (['gobes', 'senja', 'anggur'].includes(nama) &&
        rasio(aksen, campur(aksen, '#24334d', 0.18)) >= 4.5) {
      gagal.push(nama + ' lama ternyata sudah lulus?');
    }
  }
  ok(gagal.length === 0,
    '3 semua palet menu aktif Redup >= 4,5 di bg2/bg3' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
}

// ── 4 Pengait aksesibilitas: label/modal/fokus/Escape/checkbox/alt ─
{
  const ui = read('public/js/gobes-ui.js');
  const tema = read('views/partials/theme_bootstrap.ejs');
  const hookUi = ui.slice(ui.indexOf('/* Audit28 tampilan: pengait'));
  const hookTema = tema.slice(tema.indexOf('/* Audit28 tampilan: pengait'),
    tema.lastIndexOf('</script>'));
  // Audit32: theme_bootstrap portal punya tambahan landmark
  // main/h1 (admin sudah landmark audit31); pengait aksesibilitas
  // selebihnya wajib sama persis.
  const hookTemaInti = hookTema.replace(
    /\/\* Audit32 tampilan: landmark[\s\S]*?\n}\nfunction scan/, 'function scan')
    .replace('function init(){upgradeLandmarks();scan(document);}',
      'function init(){scan(document);}');
  ok(hookUi.trim() === hookTemaInti.trim() && hookUi.includes('__gobesA11yInit') &&
     hookTema.includes('function upgradeLandmarks()'),
    '4 pengait sama persis di gobes-ui (admin) + theme_bootstrap (portal), guard anti-dobel');
  const acs = read('views/admin/acs.ejs');
  const tech = read('views/tech/monitoring.ejs');
  ok((acs.match(/class="bind-check" onchange="syncTagClass/g) || []).length === 9 &&
     (tech.match(/class="bind-check" onchange="syncTagClass/g) || []).length === 9 &&
     !acs.includes('style="display: none;" onchange="syncTagClass') &&
     !tech.includes('style="display: none;" onchange="syncTagClass') &&
     acs.includes("input.className = 'bind-check';") &&
     (tech.match(/input\.className = 'bind-check';/g) || []).length === 2 &&
     acs.includes('.bind-tag:focus-within{outline:3px solid var(--primary)') &&
     tech.includes('.bind-tag:focus-within{outline:3px solid var(--role-success)'),
    '4 checkbox binding ACS/teknisi (statis + dinamis) bisa fokus keyboard + outline label');

  // DOM palsu minimal untuk membuktikan perilaku pengait.
  class El {
    constructor(tag, attrs = {}, text = '') {
      this.tagName = tag.toUpperCase(); this.nodeType = 1;
      this.attrs = { ...attrs }; this.children = []; this.parentElement = null;
      this._text = text; this.style = {}; this.disabled = false;
      this.type = attrs.type || (tag === 'input' ? 'text' : undefined);
      this.offsetWidth = attrs._w || 0; this.offsetHeight = attrs._w || 0;
      this.clicked = 0;
      const set = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
      this.classList = {
        add: (...c) => c.forEach(x => set.add(x)),
        remove: (...c) => c.forEach(x => set.delete(x)),
        contains: c => set.has(c),
      };
      this._classes = set;
    }
    get id() { return this.attrs.id || ''; }
    set id(v) { this.attrs.id = v; }
    get textContent() {
      return this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    appendChild(kid) { return this.append(kid); }
    append(...kids) {
      kids.forEach(k => { k.parentElement = this; this.children.push(k); });
      return this;
    }
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
    setAttribute(n, v) { this.attrs[n] = String(v); }
    hasAttribute(n) { return n in this.attrs; }
    contains(el) {
      for (let x = el; x; x = x.parentElement) if (x === this) return true;
      return false;
    }
    closest(sel) {
      for (let x = this; x; x = x.parentElement) if (splitSel(sel).some(part => matchSimple(x, part))) return x;
      return null;
    }
    matches(sel) { return splitSel(sel).some(s => matchChain(this, s)); }
    querySelectorAll(sel) {
      const out = [];
      const walk = el => el.children.forEach(c => {
        if (splitSel(sel).some(s => matchChain(c, s))) out.push(c);
        walk(c);
      });
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    compareDocumentPosition(other) {
      const order = [];
      const walk = el => { order.push(el); el.children.forEach(walk); };
      let top = this;
      while (top.parentElement) top = top.parentElement;
      walk(top);
      return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
    }
    getClientRects() { return this.offsetWidth ? [{}] : []; }
    focus() { doc.activeElement = this; }
    click() { this.clicked++; }
  }
  function splitSel(sel) {
    const parts = []; let cur = '', depth = 0;
    for (const ch of sel) {
      if (ch === '[') depth++;
      if (ch === ']') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }
  function matchSimple(el, s) {
    // satu segmen: tag/.class/[attr]/[attr="v"]/:not([attr])
    let rest = s;
    const notM = rest.match(/:not\(\[([a-z-]+)(?:="([^"]*)")?\]\)/);
    if (notM) {
      if (notM[2] === undefined ? el.hasAttribute(notM[1])
          : el.getAttribute(notM[1]) === notM[2]) return false;
      rest = rest.replace(notM[0], '');
    }
    const attrM = rest.match(/\[([a-z-]+)(?:="([^"]*)")?\]/g) || [];
    for (const a of attrM) {
      const m = a.match(/\[([a-z-]+)(?:="([^"]*)")?\]/);
      if (!el.hasAttribute(m[1])) return false;
      if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) return false;
      rest = rest.replace(a, '');
    }
    const classes = rest.match(/\.[a-z0-9-]+/gi) || [];
    for (const c of classes) if (!el._classes.has(c.slice(1))) return false;
    rest = rest.replace(/\.[a-z0-9-]+/gi, '').trim();
    if (rest && rest !== '*' && el.tagName !== rest.toUpperCase()) return false;
    return true;
  }
  function matchChain(el, s) {
    const segs = s.split(/\s+/).filter(Boolean);
    if (!matchSimple(el, segs[segs.length - 1])) return false;
    let node = el.parentElement;
    for (let i = segs.length - 2; i >= 0; i--) {
      while (node && !matchSimple(node, segs[i])) node = node.parentElement;
      if (!node) return false;
      node = node.parentElement;
    }
    return true;
  }
  const namaLabel = new El('label', {}, 'Nama Pelanggan');
  const namaInput = new El('input', { type: 'text' });
  const fg = new El('div', { class: 'fg' }).append(namaLabel, namaInput);
  const cariInput = new El('input', { type: 'search', placeholder: 'Cari kode…' });
  const grupLabel = new El('label', {}, 'Pilih port LAN:');
  const bindCheck = new El('input', { type: 'checkbox' });
  bindCheck.style.display = 'none';
  const bindLabel = new El('label', { class: 'bind-tag' }, 'LAN 1').append(bindCheck);
  const grup = new El('div').append(grupLabel, bindLabel);
  const imgFoto = new El('img', { src: '/x.jpg' });
  const tautan = new El('a', { href: '#', 'aria-label': 'Buka foto bukti' }).append(imgFoto);
  const imgHias = new El('img', { src: '/y.png' });
  const tutupBtn = new El('button', { 'aria-label': 'Tutup' }, '×');
  const modalInput = new El('input', { type: 'text' });
  const modal = new El('div', { class: 'modal', _w: 100 }).append(
    new El('h3', { class: 'modal-title' }, 'Ubah Data'), tutupBtn, modalInput);
  modal.style.display = 'block';
  const body = new El('body').append(fg, cariInput, grup, tautan, imgHias, modal);
  const html = new El('html').append(body);
  const listeners = {};
  const doc = {
    readyState: 'complete', activeElement: body, body,
    documentElement: html, head: new El('head'),
    querySelectorAll: sel => html.querySelectorAll(sel),
    querySelector: sel => html.querySelector(sel),
    getElementById: id => html.querySelectorAll('[id]')
      .find(el => el.id === id) || null,
    createElement: tag => new El(tag),
    contains: el => html.contains(el),
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
  };
  doc.head.parentElement = html;
  const sandbox = {
    window: {}, document: doc, console, setTimeout,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    getComputedStyle: el => ({
      display: el.style.display || 'block', visibility: 'visible',
    }),
  };
  sandbox.window.getComputedStyle = sandbox.getComputedStyle;
  vm.createContext(sandbox);
  vm.runInContext(hookUi, sandbox);
  ok(namaLabel.getAttribute('for') && namaLabel.getAttribute('for') === namaInput.id,
    '4 label tanpa for terikat otomatis ke kontrol sebelahnya (id dibuat)');
  ok(cariInput.getAttribute('aria-label') === 'Cari kode…',
    '4 kontrol tanpa label ber-placeholder jadi aria-label');
  ok(!grupLabel.getAttribute('for') &&
     bindCheck.classList.contains('gobes-a11y-check') &&
     bindLabel.classList.contains('gobes-a11y-toggle'),
    '4 judul kelompok tidak mengikat checkbox pertama; checkbox binding tersembunyi jadi fokusable');
  ok(imgFoto.getAttribute('alt') === 'Buka foto bukti' &&
     imgHias.getAttribute('alt') === '',
    '4 img tanpa alt: alt dari tautan konteks, sisanya dekoratif kosong');
  ok(modal.getAttribute('role') === 'dialog' &&
     modal.getAttribute('aria-modal') === 'true' &&
     modal.getAttribute('aria-label') === 'Ubah Data' &&
     doc.activeElement === tutupBtn,
    '4 modal role=dialog berlabel judul, fokus masuk saat terbuka');
  doc.activeElement = modalInput;
  let dicegah = false;
  listeners.keydown({ key: 'Tab', shiftKey: false,
    preventDefault: () => { dicegah = true; } });
  ok(dicegah && doc.activeElement === tutupBtn,
    '4 Tab di ujung modal berputar ke awal (fokus terkurung)');
  listeners.keydown({ key: 'Escape', preventDefault: () => {} });
  ok(tutupBtn.clicked === 1,
    '4 Escape menutup modal lewat tombol tutup aslinya');
  // Semua img statis views kini ber-alt (parse sadar EJS %> di atribut)
  const tanpaAlt = [];
  for (const f of walkFiles('views', '.ejs')) {
    const s = read(f);
    for (const m of s.matchAll(/<img\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|[^>])*>/gi)) {
      if (!/\balt=/.test(m[0])) {
        tanpaAlt.push(f + ':' + s.slice(0, m.index).split('\n').length);
      }
    }
  }
  ok(tanpaAlt.length === 0,
    '4 semua img statis views ber-alt' +
    (tanpaAlt.length ? ': ' + tanpaAlt.join(', ') : ''));
}

// ── 5 Inggris mentah -> Indonesia ───────────────────────────────────
{
  const semua = walkFiles('views', '.ejs').map(f => [f, read(f)]);
  const cari = re => semua.filter(([, s]) => re.test(s)).map(([f]) => f);
  const mentah = [
    [/ACS Servers/, 'ACS Servers'],
    [/Port Binding|LAN Port Binding|WLAN \(SSID\) Binding/, 'Binding'],
    [/Approval Pembayaran|Butuh Approval|Perlu Approval|menunggu approval|perlu approval/, 'approval'],
    [/melunasi invoice|sebelum invoice|membuat invoice|per invoice|di invoice &|<title>Invoice/, 'invoice tampil'],
    [/Preview foto|Preview siap|Preview gagal|>Preview:</, 'Preview tampil'],
    [/<th>Comment<\/th>|Nama di Comment|Comment Belum Cocok|Comment voucher/, 'Comment'],
    [/Current Logo/, 'Current Logo'],
  ].filter(([re]) => cari(re).length).map(([, nama]) => nama);
  ok(mentah.length === 0,
    '5 Inggris mentah hilang dari views' + (mentah.length ? ': ' + mentah.join(', ') : ''));
  ok(read('views/admin/acs.ejs').includes('Server ACS') &&
     read('views/admin/acs.ejs').includes('Pengikatan Port LAN / WLAN') &&
     read('views/tech/monitoring.ejs').includes('Pilih port LAN yang akan diikat:') &&
     read('views/admin/collector_payments.ejs').includes('Persetujuan Pembayaran Kolektor') &&
     read('views/admin/collectors.ejs').includes('Perlu Persetujuan') &&
     read('views/admin/settings.ejs').includes('alt="Logo saat ini"') &&
     read('views/admin/settings.ejs').includes('>Pratinjau:</div>') &&
     read('views/admin/agent_reports.ejs').includes('<th>Komentar</th>') &&
     read('views/admin/agent_reports_print.ejs').includes('<th>Komentar</th>') &&
     read('routes/adminPortal.js').includes('Sumber,Komentar,Harga'),
    '5 label pengganti Indonesia terpasang (Server ACS/Pengikatan/Persetujuan/Pratinjau/Komentar/Logo saat ini)');
  // Nilai form/logika tidak ikut diterjemahkan
  ok(read('views/admin/collectors.ejs').includes('<option value="approval">Perlu Persetujuan</option>') &&
     read('views/admin/acs.ejs').includes("switchTab('servers', this)"),
    '5 nilai option/tab lama tetap (data tidak berubah)');
}

// ── 6 reports_print TOTAL 100% + 7 hari 31 Feb ──────────────────────
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile + render fixture');
if (ejs) {
  const dasar = {
    filterYear: 2026, company: 'Gobes Net', settings: {},
    getNowLocal: () => '24 Des 2026', cashInYear: 0, expensesYear: 0,
    netProfitYear: 0, pendingAmount: 0, pendingCount: 0,
    pendingFutureAmount: 0, pendingFutureCount: 0, monthlyData: [],
    cashComponentsYear: null, weeklyReport: null, voucherOmzetYear: 0,
  };
  const render = expensesByCategory => ejs.render(
    read('views/admin/reports_print.ejs'),
    { ...dasar, expensesByCategory },
    { filename: path.join(root, 'views/admin/reports_print.ejs') });
  const kosong = render([]);
  ok(!kosong.includes('>100%<') && kosong.includes('Tidak ada catatan pengeluaran'),
    '6 reports_print tanpa pengeluaran: TOTAL bukan 100% palsu');
  const nol = render([{ category: 'Operasional', total: 0 }]);
  ok(!nol.includes('>100%<') && !nol.includes('>0%<'),
    '6 reports_print kategori total 0: porsi/TOTAL — bukan 0%/100% palsu');
  const isi = render([{ category: 'Operasional', total: 75000 },
    { category: 'Gaji', total: 25000 }]);
  ok(isi.includes('>100%<') && isi.includes('75,0%') && isi.includes('25,0%'),
    '6 reports_print pengeluaran asli: porsi 75/25 dan TOTAL 100% sah');
}
{
  const portal = read('routes/adminPortal.js');
  const fn = portal.slice(portal.indexOf('function validReportDay'),
    portal.indexOf('async function renderVoucherSalesReport'));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(fn + ';this.validReportDay=validReportDay;', ctx);
  const v = ctx.validReportDay;
  ok(v(2026, 2, 31) === 28 && v(2024, 2, 29) === 29 && v(2026, 2, 29) === 28 &&
     v(2026, 4, 31) === 30 && v(2026, 1, 31) === 31 && v(2026, 12, '15') === 15 &&
     v(2026, 2, 2.5) === null && v(2026, 2, 0) === null &&
     v(2026, 2, '') === null && v(2026, 2, 'abc') === null,
    '7 validReportDay: 31 Feb->28, kabisat 29 sah, desimal/kosong ditolak');
  ok((portal.match(/const day = validReportDay\(year, month, req\.query\.day\);/g) || []).length === 3 &&
     !portal.includes('Math.min(31, Number(req.query.day))'),
    '7 laporan + cetak + CSV agent_reports semua lewat validReportDay');
  ok(read('views/admin/agent_reports.ejs').includes(
       'const _hariTerakhir = new Date(Date.UTC(R.year, R.month, 0)).getUTCDate();') &&
     read('views/admin/agent_reports.ejs').includes('d <= _hariTerakhir'),
    '7 dropdown hari hanya sampai hari terakhir bulan terpilih');
}

// ── EJS compile semua views + sintaks JS inline ─────────────────────
const viewFiles = walkFiles('views', '.ejs');
if (ejs) {
  const bad = [];
  for (const file of viewFiles) {
    try { ejs.compile(read(file), { filename: path.join(root, file) }); }
    catch (e) { bad.push(`${file}: ${e.message}`); }
  }
  ok(bad.length === 0, `EJS compile ${viewFiles.length} views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
{
  const bad = [];
  let blocks = 0;
  for (const file of viewFiles) {
    const s = read(file);
    const re = /<script(?![^>]*\bsrc=)(?![^>]*type="(?:application\/json|text\/template)")[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(s))) {
      const code = m[1].replace(/<%[-=]?[\s\S]*?%>/g, '0')
        .replace(/<%#[\s\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${file}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
for (const file of ['routes/adminPortal.js', 'services/monitoringService.js',
                    'services/anomalyHealthService.js', 'public/js/gobes-ui.js']) {
  let good = true;
  try { new vm.Script(read(file), { filename: file }); } catch (e) { good = false; }
  ok(good, `sintaks ${file}`);
}

// ── Regresi putaran 27 tampilan (menjalankan 26/25/24/23 di dalamnya) ──
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran27-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit27 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit27 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit28 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
