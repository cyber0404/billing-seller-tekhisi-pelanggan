'use strict';
/**
 * Audit putaran 29 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Batal confirm tidak mengunci tombol 30 detik (kunci anti-klik-dobel
 * di ujung bubble window, hormati defaultPrevented); mode fokus .mw
 * melepas margin 240px; login admin/seller/teknisi viewport pendek
 * bisa digulir (bukan height:100vh terpotong di tengah); palet
 * Ctrl+K Enter menjalankan tombol terfokus + Tab berputar di dalam;
 * input nomor telepon tunggal type=tel; semua canvas ber-aria
 * (role=img+label, visualizer dekoratif aria-hidden, QR dinamis
 * berlabel); desimal tampil koma (RADIUS/router/OLT, koordinat
 * tetap titik); reduced-motion semua portal peran + isolir.
 * EJS compile, sintaks JS inline, regresi 28 (menjalankan 27/26/
 * 25/24/23). Bukan bukti HP/TV fisik.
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

// ── 1 Batal confirm: tombol tidak mati 30 detik ─────────────────────
{
  const ui = read('public/js/gobes-ui.js');
  const awal = ui.indexOf('/* Anti klik dobel');
  const blok = ui.slice(awal, ui.indexOf('/* Audit17:', awal));
  ok(blok.includes("window.addEventListener('submit'") &&
     blok.includes('if(ev.defaultPrevented)return;') &&
     !blok.includes("document.addEventListener('submit'") &&
     !blok.includes('},true);'),
    '1 kunci anti-dobel di window bubble + hormati pembatalan, bukan capture document');
  const views = walkFiles('views', '.ejs');
  const confirmForms = views.reduce((a, f) =>
    a + (read(f).match(/onsubmit="return confirm/g) || []).length, 0);
  // Integrasi Audit32: 3 form hapus finance diganti modal alasan
  // wajib (bukan confirm polos), jadi form confirm berkurang.
  const financeDeleteModals = ['cash_in', 'expenses', 'expense_categories']
    .filter(f => read(`views/admin/finance/${f}.ejs`)
      .includes('id="deleteForm"')).length;
  ok(confirmForms >= 39 && financeDeleteModals === 3 &&
     read('views/admin/billing.ejs').includes("if (!confirm(msg)) { e.preventDefault(); return; }"),
    `1 ${confirmForms} form onsubmit confirm + needs-confirm billing tercakup aturan baru`);

  // Perilaku asli blok anti-dobel dengan DOM palsu.
  const listeners = {};
  const ctx = {
    console, setTimeout: (fn, ms) => { ctx._timer = { fn, ms }; return 1; },
    location: { pathname: '/admin/customers' },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      readyState: 'complete',
      querySelector: () => null,
      scrollingElement: { scrollTop: 0 },
      addEventListener: () => {},
    },
    window: {
      scrollY: 0, scrollTo: () => {},
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(blok, ctx);
  const buatForm = () => {
    const btn = { disabled: false, attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; } };
    return { btn, form: {
      tagName: 'FORM', dataset: {},
      getAttribute: () => 'POST',
      checkValidity: () => true, reportValidity: () => {},
      querySelectorAll: () => [btn],
    } };
  };
  const evBaru = (form, prevented) => ({ target: form,
    defaultPrevented: !!prevented, dicegah: false,
    preventDefault() { this.dicegah = true; this.defaultPrevented = true; },
    stopPropagation() {} });
  // Batal confirm: handler halaman sudah preventDefault sebelum window.
  const a = buatForm();
  listeners.submit(evBaru(a.form, true));
  ok(a.btn.disabled === false && !a.form.dataset.gobesSubmitting,
    '1 batal confirm: tombol tetap hidup, form tidak terkunci');
  // Confirm diterima: terkunci + tombol mati, klik kedua ditahan.
  const b = buatForm();
  listeners.submit(evBaru(b.form, false));
  const kedua = evBaru(b.form, false);
  listeners.submit(kedua);
  ok(b.btn.disabled === true && b.form.dataset.gobesSubmitting === '1' &&
     kedua.dicegah === true && ctx._timer.ms === 30000,
    '1 submit sah tetap anti-dobel: tombol mati, submit kedua ditahan, lepas 30 dtk');
  ctx._timer.fn();
  ok(b.btn.disabled === false && !b.form.dataset.gobesSubmitting,
    '1 sesudah 30 detik tanpa pindah halaman kunci lepas lagi');
  // GET tidak dikunci.
  const c = buatForm();
  c.form.getAttribute = () => 'get';
  listeners.submit(evBaru(c.form, false));
  ok(c.btn.disabled === false, '1 form GET tidak dikunci');
}

// ── 2 Mode fokus .mw 240px ──────────────────────────────────────────
{
  const css = read('public/css/admin.css');
  const blok = css.slice(css.indexOf('Audit29 tampilan: mode fokus'));
  ok(css.includes('--sw: 240px') &&
     css.includes('.mw{margin-left:var(--sw)') &&
     blok.includes('html.gobes-focus-mode .mw{margin-left:0!important') &&
     blok.includes('html.gobes-focus-mode .sidebar,html.gobes-focus-mode .bottom-nav{display:none!important}'),
    '2 admin.css mode fokus: sidebar/nav bawah sembunyi, .mw margin 240px dilepas');
  const ui = read('public/js/gobes-ui.js');
  ok(ui.includes("'html.gobes-focus-mode .mw,html.gobes-focus-mode .main,html.gobes-focus-mode main,html.gobes-focus-mode .content{margin-left:0!important"),
    '2 gaya suntikan gobes-ui mode fokus ikut melepas .mw (cache CSS lama tetap benar)');
}

// ── 3 Login viewport pendek bisa digulir ────────────────────────────
{
  for (const f of ['views/admin/login.ejs', 'views/agent/login.ejs',
                   'views/tech/login.ejs']) {
    const s = read(f);
    ok(s.includes('min-height: 100dvh') && s.includes('height: auto') &&
       s.includes('overflow-y: auto') && s.includes('margin: auto') &&
       !/height:\s*100vh/.test(s),
      '3 ' + f + ' min-height dvh + gulir + kartu margin auto, tanpa kunci 100vh');
  }
  // Login lain sudah min-height (isi lebih tinggi = halaman memanjang).
  for (const f of ['views/login_otp.ejs', 'views/otp.ejs',
                   'views/register.ejs', 'views/error.ejs',
                   'views/app_connect.ejs', 'views/donate.ejs']) {
    ok(/min-height:\s*100dvh/.test(read(f)) &&
       !/(^|[^-])height:\s*100vh/.test(read(f)),
      '3 ' + f + ' sekelas sudah min-height, tidak terpotong');
  }
  ok(read('public/css/admin.css').includes('body,.sidebar,.mw{height:100dvh}') &&
     read('views/admin/login.ejs').includes('admin.css mengunci body height:100dvh; di sini dilepas'),
    '3 login admin melepas kunci height body dari admin.css secara eksplisit');
}

// ── 4 Palet Ctrl+K Enter/Tab ────────────────────────────────────────
{
  const ui = read('public/js/gobes-ui.js');
  const tengah = ui.indexOf("if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k')");
  const awal = ui.lastIndexOf("document.addEventListener('keydown',function(e){", tengah);
  const handler = ui.slice(awal, ui.indexOf('\n})();', awal));
  ok(handler.includes("e.target.closest('button')") &&
     handler.includes("else if(e.key==='Tab')") &&
     handler.includes('stops.indexOf(document.activeElement)'),
    '4 handler palet: Enter hormati tombol terfokus, Tab berputar di dalam');
  // Perilaku asli handler dengan stub palet.
  const buatEl = nama => ({ nama, focused: false,
    focus() { this.focused = true; ctx.document.activeElement = this; },
    closest(sel) { return sel === 'button' && this.isButton ? this
      : sel === '.gobes-palette-row' ? this.row || null : null; },
    querySelector: () => null });
  const input = buatEl('input');
  const tutup = buatEl('tutup'); tutup.isButton = true;
  const item = buatEl('item'); item.isButton = true;
  const star = buatEl('star'); star.isButton = true;
  const row = { querySelector: () => star };
  item.row = row;
  const box = { classList: { contains: c => c === 'open' },
    querySelector: () => tutup };
  const list = { querySelectorAll: () => [item] };
  const hasil = { chosen: [], moved: [], closed: 0 };
  let keyHandler = null;
  const ctx = {
    document: { activeElement: input,
      addEventListener: (ev, fn) => { keyHandler = fn; },
      documentElement: { classList: { contains: () => false } } },
    window: {},
    box, list, input, sel: 0,
    openPalette: () => {}, closePalette: () => { hasil.closed++; },
    choose: i => hasil.chosen.push(i),
    move: d => hasil.moved.push(d),
    applyDisplayMode: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(handler, ctx);
  const tekan = (key, target, shiftKey) => {
    const ev = { key, target, shiftKey: !!shiftKey,
      ctrlKey: false, metaKey: false, altKey: false, dicegah: false,
      preventDefault() { this.dicegah = true; } };
    keyHandler(ev);
    return ev;
  };
  ok(tekan('Enter', input).dicegah && hasil.chosen.join() === '0',
    '4 Enter di input memilih item terpilih');
  const evTutup = tekan('Enter', tutup);
  const evStar = tekan('Enter', star);
  const evItem = tekan('Enter', item);
  ok(!evTutup.dicegah && !evStar.dicegah && !evItem.dicegah &&
     hasil.chosen.join() === '0',
    '4 Enter di tutup/bintang/item = klik tombol itu, bukan memilih item');
  ctx.document.activeElement = input;
  tekan('Tab', input);
  const keTutup = ctx.document.activeElement === tutup;
  tekan('Tab', tutup);
  const keItem = ctx.document.activeElement === item;
  tekan('Tab', item);
  const keStar = ctx.document.activeElement === star;
  tekan('Tab', star);
  const balikInput = ctx.document.activeElement === input;
  tekan('Tab', input, true);
  ok(keTutup && keItem && keStar && balikInput &&
     ctx.document.activeElement === star,
    '4 Tab berputar input->tutup->item->bintang->input, Shift+Tab mundur');
  ok(ui.includes('var ns=nr?nr.querySelector') &&
     ui.includes('if(ns)ns.focus();'),
    '4 sesudah Enter bintang, fokus kembali ke bintang baru (tidak lolos)');
}

// ── 5 Input tel ─────────────────────────────────────────────────────
{
  const wajibTel = [
    ['views/admin/agents.ejs', 2], ['views/admin/cashiers.ejs', 2],
    ['views/admin/collectors.ejs', 2], ['views/admin/customers.ejs', 2],
    ['views/admin/technicians.ejs', 2], ['views/admin/onu_stickers.ejs', 1],
    ['views/admin/settings.ejs', 1], ['views/admin/whatsapp.ejs', 2],
    ['views/admin/whatsapp_live_chat.ejs', 1],
    ['views/agent/dashboard.ejs', 1], ['views/tech/create_customer.ejs', 1],
  ];
  const gagal = wajibTel.filter(([f, jml]) =>
    (read(f).match(/type="tel" inputmode="tel"/g) || []).length !== jml)
    .map(([f]) => f);
  ok(gagal.length === 0,
    '5 17 input nomor tunggal admin/seller/teknisi type=tel inputmode=tel' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
  // Sapuan: tidak ada input phone/buyer_phone/cs_phone/company_phone
  // yang masih text/tanpa type (kecuali campuran username + banyak nomor).
  const sisa = [];
  for (const f of walkFiles('views', '.ejs')) {
    for (const m of read(f).matchAll(/<input\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|[^>])*>/gi)) {
      const tag = m[0];
      if (!/(name|id)="(phone|buyer_phone|cs_phone|company_phone|meta_business_phone|test_fonnte_phone|manualPhoneInput|ea-phone|e-phone|e_phone)"/.test(tag)) continue;
      if (/type="(hidden|checkbox)"/.test(tag)) continue;
      if (f === 'views/login.ejs') continue; // campuran WA/Tag/username
      if (!/type="tel"/.test(tag)) sisa.push(f + ' ' + tag.slice(0, 70));
    }
  }
  ok(sisa.length === 0,
    '5 sapuan input telepon tidak ada yang tertinggal text' +
    (sisa.length ? ': ' + sisa.join(' | ') : ''));
  ok(read('views/login.ejs').includes('id="phone" name="phone"') &&
     read('views/login.ejs').includes('inputmode="text"') &&
     read('views/admin/settings.ejs').includes('name="whatsapp_admin_numbers"') &&
     !/type="tel"[^>]*name="whatsapp_admin_numbers"/.test(read('views/admin/settings.ejs')),
    '5 login campuran Tag/username + daftar banyak nomor admin tetap text (koma aman)');
}

// ── 6 Canvas aria ───────────────────────────────────────────────────
{
  const tanpa = [];
  let total = 0;
  for (const f of walkFiles('views', '.ejs')) {
    const s = read(f);
    for (const m of s.matchAll(/<canvas\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|\$\{[^}]*\}|[^>])*>/gi)) {
      total++;
      const tag = m[0];
      const berlabel = /role="img"/.test(tag) && /aria-label="[^"]+"/.test(tag);
      const dekoratif = /aria-hidden="true"/.test(tag);
      if (!berlabel && !dekoratif) {
        tanpa.push(f + ':' + s.slice(0, m.index).split('\n').length);
      }
    }
  }
  ok(total >= 11 && tanpa.length === 0,
    `6 sapu ${total} canvas statis/dinamis semua role=img berlabel atau aria-hidden` +
    (tanpa.length ? ': ' + tanpa.join(', ') : ''));
  ok(read('views/admin/whatsapp.ejs').includes(
       "canvas.setAttribute('aria-label', 'Kode QR WhatsApp untuk dipindai')") &&
     read('views/admin/whatsapp.ejs').includes(
       "img.alt = 'Kode QR WhatsApp untuk dipindai'") &&
     read('views/admin/voice_assistant.ejs').includes(
       'id="visualizerCanvas" width="320" height="320" aria-hidden="true"'),
    '6 QR WhatsApp dinamis berlabel Indonesia, visualizer suara dekoratif');
}

// ── 7 Desimal koma ──────────────────────────────────────────────────
{
  const radius = read('views/admin/radius-settings.ejs');
  ok((radius.match(/\.toFixed\(2\)\.replace\('\.', ','\)/g) || []).length === 8,
    '7 RADIUS sesi + log GB/MB desimal koma (8 titik)');
  const routers = read('views/admin/routers.ejs');
  const fnR = routers.slice(routers.indexOf('function formatBytes(bytes)'),
    routers.indexOf('}', routers.indexOf('function formatBytes(bytes)')) + 1);
  const olts = read('views/admin/olts.ejs');
  const fnO = olts.slice(olts.indexOf('function formatBytes(bytes)'),
    olts.indexOf('\n}', olts.indexOf('function formatBytes(bytes)')) + 2);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(fnR.replace('function formatBytes', 'function fmtRouter') +
    fnO.replace('function formatBytes', 'function fmtOlt') +
    ';this.fmtRouter=fmtRouter;this.fmtOlt=fmtOlt;', ctx);
  ok(ctx.fmtRouter(1610612736) === '1,5 GB' &&
     ctx.fmtRouter(10485760) === '10 MB' &&
     ctx.fmtOlt(1610612736) === '1,5 GB' &&
     ctx.fmtOlt(1536) === '1,5 KB' && ctx.fmtOlt(0) === '0 B',
    '7 formatBytes router/OLT asli: 1,5 GB/KB koma, MB bulat tetap');
  // Sapuan toFixed tampil tanpa koma di luar koordinat/nilai form.
  const sisa = [];
  for (const f of walkFiles('views', '.ejs')) {
    read(f).split('\n').forEach((baris, i) => {
      if (!/\.toFixed\(\d\)/.test(baris)) return;
      if (/replace\('\.', ?','\)|lat|lng|latitude|longitude|coord|Koordinat|KOORDINAT|GPS|setAttribute|style\.|Number\(|parseFloat\(|value/.test(baris)) return;
      sisa.push(f + ':' + (i + 1));
    });
  }
  ok(sisa.length === 0,
    '7 sapuan toFixed tampil semua desimal koma (koordinat pasangan tetap titik)' +
    (sisa.length ? ': ' + sisa.join(', ') : ''));
}

// ── 8 Reduced-motion portal ─────────────────────────────────────────
{
  const tema = read('views/partials/theme_bootstrap.ejs');
  const blok = tema.slice(tema.indexOf('Audit29 tampilan: gerak dikurangi'));
  ok(blok.includes('@media (prefers-reduced-motion: reduce)') &&
     blok.includes('html{scroll-behavior:auto!important}') &&
     blok.includes('animation-iteration-count:1!important') &&
     blok.includes('transition-duration:.01ms!important'),
    '8 theme_bootstrap reduced-motion: animasi/transisi/gulir halus mati');
  const pemakai = walkFiles('views', '.ejs')
    .filter(f => read(f).includes('theme_bootstrap'));
  ok(pemakai.length >= 24,
    `8 ${pemakai.length} halaman portal peran/publik memakai bootstrap itu`);
  ok(read('views/isolated.ejs').includes(
       '@media (prefers-reduced-motion: reduce)') &&
     read('views/login.ejs').includes('@media (prefers-reduced-motion:reduce)') &&
     read('public/css/admin.css').includes(
       '@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}'),
    '8 portal isolir + login publik + admin sekelas reduced-motion');
  // Halaman portal tanpa bootstrap langsung lewat header teknisi.
  const techTanpa = walkFiles('views/tech', '.ejs')
    .filter(f => !f.includes('partials') &&
      !read(f).includes("include('partials/header')") &&
      !read(f).includes('theme_bootstrap'));
  ok(techTanpa.length === 0 &&
     read('views/tech/partials/header.ejs').includes('theme_bootstrap'),
    '8 semua halaman teknisi lewat header ber-bootstrap reduced-motion');
}

// ── EJS compile semua views + sintaks JS inline ─────────────────────
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile');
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
{
  let good = true;
  try { new vm.Script(read('public/js/gobes-ui.js')); } catch (e) { good = false; }
  ok(good, 'sintaks public/js/gobes-ui.js');
}

// ── Regresi putaran 28 tampilan (menjalankan 27/26/25/24/23) ───────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran28-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit28 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit28 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit29 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
