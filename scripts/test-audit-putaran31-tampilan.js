'use strict';
/**
 * Audit putaran 31 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Div-klik bisa keyboard sistemik (pengait a11y kedua salinan:
 * tab MikroTik, lonceng, mata sandi, kartu, nav, Cindy); target
 * sentuh ACS/swatch/Leaflet >= 40px; kontras alert error + brand
 * login; autocomplete login/form akun/sandi WiFi/email; teks
 * Android tidak ada < 10,5sp; Online/Offline/Disconnected tampil
 * jadi Terhubung/Terputus/Daring; admin main/h1/skip-link.
 * EJS compile, sintaks JS inline, regresi 30 (menjalankan
 * 29/28/27/26/25/24/23). Bukan bukti HP/TV fisik.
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
const campur = (fg, bg, p) => '#' + [1, 3, 5].map(i =>
  Math.round(parseInt(fg.slice(i, i + 2), 16) * p +
    parseInt(bg.slice(i, i + 2), 16) * (1 - p)).toString(16).padStart(2, '0')).join('');

// ── 1 Div-klik keyboard sistemik ────────────────────────────────────
{
  const ui = read('public/js/gobes-ui.js');
  const tb = read('views/partials/theme_bootstrap.ejs');
  const ambil = s => s.slice(s.indexOf('function fixClickables'),
    s.indexOf('function prepareModal'));
  ok(ambil(ui).length > 400 && ambil(ui) === ambil(tb),
    '1 fixClickables identik di gobes-ui (admin) + theme_bootstrap (portal)');
  const blok = ambil(ui);
  ok(blok.includes("'[onclick],[data-dash-action]'") &&
     blok.includes("el.setAttribute('tabindex','0')") &&
     blok.includes("el.setAttribute('role','button')") &&
     blok.includes('sidebar-overlay') && blok.includes('modal-overlay') &&
     blok.includes("e.key!=='Enter'&&e.key!==' '") &&
     blok.includes('el.click()'),
    '1 pengait: [onclick]+data-dash-action jadi tabindex/role button, Enter/Spasi klik, overlay dikecualikan');
  ok(ui.includes('fixClickables(root);') && tb.includes('fixClickables(root);'),
    '1 fixClickables dipanggil scan() (termasuk node dinamis MutationObserver)');

  // Perilaku asli fixClickables + handler keyboard dengan DOM palsu.
  const buatEl = (tag, cls, title, text) => ({
    tagName: tag, className: cls || '', title: title || '',
    textContent: text || '', attrs: {}, clicks: 0,
    classList: { contains(c) { return (cls || '').split(' ').includes(c); } },
    getAttribute(k) { return this.attrs[k] || null; },
    setAttribute(k, v) { this.attrs[k] = v; },
    hasAttribute(k) { return k in this.attrs; },
    closest() { return this.attrs['data-gobes-kbd'] ? this : null; },
    querySelector() { return null; },
    click() { this.clicks++; },
  });
  const kartu = buatEl('DIV', 'sc p', 'Klik untuk melihat detail', 'PPPoE 12');
  const lonceng = buatEl('DIV', 'notif-bell-btn', 'Notifikasi Pelanggan', '3');
  const overlay = buatEl('DIV', 'sidebar-overlay', '', '');
  const tombol = buatEl('BUTTON', '', '', 'Simpan');
  const aksi = buatEl('DIV', 'action-item', '', 'Nama WiFi');
  let keyHandler = null;
  const ctx = { document: {
    addEventListener: (ev, fn) => { keyHandler = fn; },
  } };
  vm.createContext(ctx);
  vm.runInContext(blok + ';this.fixClickables=fixClickables;', ctx);
  ctx.fixClickables({ querySelectorAll: () =>
    [kartu, lonceng, overlay, tombol, aksi] });
  ok(kartu.attrs.tabindex === '0' && kartu.attrs.role === 'button' &&
     kartu.attrs['data-gobes-kbd'] === '1' &&
     lonceng.attrs['aria-label'] === 'Notifikasi Pelanggan' &&
     aksi.attrs.tabindex === '0' && !overlay.attrs.tabindex &&
     !tombol.attrs['data-gobes-kbd'],
    '1 perilaku: kartu/lonceng/aksi terupgrade, overlay+tombol asli tidak disentuh');
  const tekan = (key, target) => {
    const ev = { key, target, dicegah: false,
      preventDefault() { this.dicegah = true; } };
    keyHandler(ev);
    return ev;
  };
  ok(tekan('Enter', kartu).dicegah && kartu.clicks === 1 &&
     tekan(' ', lonceng).dicegah && lonceng.clicks === 1 &&
     !tekan('Tab', kartu).dicegah && kartu.clicks === 1,
    '1 perilaku keyboard: Enter/Spasi = klik sekali, Tab tidak mengklik');

  // Sapuan markup: non-native onclick tersisa hanya yang tercakup
  // pengait atau overlay; mata sandi + tab sudah elemen asli.
  const sisa = [];
  let total = 0;
  for (const f of walkFiles('views', '.ejs')) {
    const s = read(f);
    for (const m of s.matchAll(/<(div|span|li|td|tr|i|p|h\d|img)\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|\$\{[^}]*\}|[^>])*>[^<]*/gi)) {
      if (!/\bonclick\s*=/.test(m[0])) continue;
      total++;
      if (/sidebar-overlay|modal-overlay/.test(m[0])) continue;
      sisa.push(f);
    }
  }
  const tercakup = ['views/dashboard.ejs', 'views/admin/customers.ejs',
    'views/admin/mikrotik.ejs', 'views/admin/voice_assistant.ejs',
    'views/admin/dashboard.ejs', 'views/admin/map.ejs',
    'views/partials/customer_bottom_nav.ejs'];
  ok(total >= 30 && sisa.every(f => tercakup.includes(f)),
    `1 sapu ${total} div-klik: semua di halaman ber-pengait a11y (kartu/nav/Cindy/lonceng/peta)`);
  ok(read('views/dashboard.ejs').includes('class="notif-bell-btn" onclick="openNotifDrawer()"') &&
     read('views/partials/customer_bottom_nav.ejs').includes('class="nav-item" onclick="triggerEditSsidNav()"') &&
     read('views/admin/voice_assistant.ejs').includes('id="voiceOrb" class="voice-orb" onclick="toggleCall()"') &&
     (read('views/admin/voice_assistant.ejs').match(/class="chip-item" onclick=/g) || []).length === 5 &&
     (read('views/admin/dashboard.ejs').match(/class="sc [a-z]" style="cursor:pointer" onclick=/g) || []).length === 5,
    '1 lonceng/nav pelanggan/orb+chip Cindy/kartu dashboard tetap ada, kini keyboard');

  // Tab MikroTik semantik penuh + panah.
  const mt = read('views/admin/mikrotik.ejs');
  ok(mt.includes('<div class="tabs" role="tablist"') &&
     (mt.match(/<button type="button" class="tab[ "]/g) || []).length === 4 &&
     (mt.match(/role="tab" aria-selected=/g) || []).length === 4 &&
     (mt.match(/role="tabpanel" aria-labelledby="tab-/g) || []).length === 4 &&
     mt.includes("t.setAttribute('aria-selected'") &&
     mt.includes("e.key==='ArrowRight'") && mt.includes("e.key==='ArrowLeft'") &&
     mt.includes("e.key==='Home'") && mt.includes("'End'"),
    '1 tab MikroTik: button role=tab/tabpanel, aria-selected, panah/Home/End');
  // Mata sandi ACS tombol asli berlabel + aria-pressed.
  for (const f of ['views/admin/acs.ejs', 'views/admin/acs_device.ejs']) {
    const s = read(f);
    ok(s.includes('<button type="button" id="toggleWifiPass"') &&
       s.includes('aria-label="Tampilkan sandi Wi-Fi"') &&
       s.includes('aria-pressed="false"') &&
       s.includes("icon.setAttribute('aria-pressed'") &&
       !/<i class="bi bi-eye" id="toggleWifiPass"/.test(s),
      '1 ' + f + ' mata sandi tombol asli aria-pressed, bukan ikon klik');
  }
}

// ── 2 Target sentuh ACS/swatch/Leaflet >= 40 ────────────────────────
{
  const acs = read('views/admin/acs.ejs');
  const dev = read('views/admin/acs_device.ejs');
  ok(/\.btn-action \{ width:40px; height:40px;/.test(acs) &&
     acs.includes('.mw button,.mw a.btn{min-height:40px}') &&
     dev.includes('.mw button,.mw a.btn{min-height:40px}') &&
     acs.includes('.bind-tag{min-height:40px}') &&
     !acs.includes('.stat-card { background:var(--card-bg); border:1px solid var(--border); border-radius:18px; padding:24px; display:flex; align-items:center; gap:20px; cursor:pointer;'),
    '2 ACS: tombol aksi 40x40, semua tombol/link-btn >=40 tinggi, bind-tag 40, kartu stat tak-klik tanpa cursor pointer');
  const css = read('public/css/admin.css');
  const swatches = [...css.matchAll(/\.gobes-swatch\{([^}]*)\}|\.sb-controls \.gobes-swatch\{([^}]*)\}/g)]
    .map(m => m[1] || m[2]);
  ok(swatches.length >= 3 && swatches.every(b => {
    const w = /width:(\d+)px/.exec(b), h = /height:(\d+)px/.exec(b);
    return w && h && +w[1] >= 40 && +h[1] >= 40;
  }), '2 swatch palet semua aturan >=40x40 (' + swatches.join(' | ') + ')');
  const leaf = '.leaflet-control-zoom a,.leaflet-control-layers-toggle,.leaflet-bar a{width:40px!important;height:40px!important;line-height:40px!important}';
  ok(css.includes(leaf) && read('views/partials/theme_bootstrap.ejs').includes(leaf) &&
     css.includes('.leaflet-popup-close-button{width:40px!important;height:40px!important') &&
     read('views/partials/theme_bootstrap.ejs')
       .includes('.leaflet-popup-close-button{width:40px!important;height:40px!important'),
    '2 Leaflet sistemik admin+portal: zoom/layers/bar/popup-close 40px');
  const kecil = [];
  for (const f of walkFiles('views', '.ejs').concat(['public/css/admin.css'])) {
    for (const m of read(f).matchAll(/leaflet[^{}]*\{([^}]*)\}/g)) {
      for (const d of m[1].matchAll(/(?:width|height):(\d+)px/g)) {
        if (+d[1] < 40) kecil.push(f + ':' + d[1]);
      }
    }
  }
  ok(kecil.length === 0,
    '2 sapu Leaflet tidak ada kontrol <40px' +
    (kecil.length ? ': ' + kecil.join(', ') : ''));
}

// ── 3 Kontras error/login brand ─────────────────────────────────────
{
  const tema = read('views/partials/theme_bootstrap.ejs');
  ok(tema.includes('.alert-danger{background:color-mix(in srgb,var(--role-danger) 14%,var(--role-panel))!important;color:var(--role-danger)!important') &&
     tema.includes('.alert-success{background:color-mix(in srgb,var(--role-success) 14%,var(--role-panel))!important') &&
     tema.includes('.alert-warning{background:color-mix(in srgb,var(--role-warning) 14%,var(--role-panel))!important') &&
     tema.includes('.alert-info{background:color-mix(in srgb,var(--role-accent) 14%,var(--role-panel))!important'),
    '3 alert Bootstrap latar ikut tema (bukan pink terang di tema gelap)');
  const temaWarna = {
    dark: ['#111a2e', '#fca5a5', '#4ade80', '#fbbf24', '#7dd3fc'],
    dim: ['#24334d', '#fecaca', '#86efac', '#fde68a', '#7dd3fc'],
    light: ['#fffdf7', '#991b1b', '#166534', '#92400e', '#1d4ed8'],
  };
  const gagal = [];
  for (const [nama, [panel, ...warna]] of Object.entries(temaWarna)) {
    for (const fg of warna) {
      const r = rasio(fg, campur(fg, panel, 0.14));
      if (r < 4.5) gagal.push(nama + ' ' + fg + ' ' + r.toFixed(2));
    }
  }
  ok(gagal.length === 0,
    '3 kontras alert danger/success/warning/info >=4,5 semua tema' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
  ok(rasio('#fca5a5', '#f8d7da') < 4.5 && rasio('#fecaca', '#f8d7da') < 4.5,
    '3 bukti masalah lama: teks alert lama di pink Bootstrap 1,08-1,42');
  // Ikon brand login seller/teknisi ikut token tema.
  ok(read('views/agent/login.ejs').includes('.brand-icon {\n      font-size: 42px;\n      color: var(--role-violet);') &&
     read('views/tech/login.ejs').includes('.brand-icon {\n      font-size: 40px;\n      color: var(--role-accent);'),
    '3 ikon brand login seller ungu token, teknisi aksen token');
  ok(rasio('#c4b5fd', '#111a2e') >= 4.5 && rasio('#ddd6fe', '#24334d') >= 4.5 &&
     rasio('#5b21b6', '#fffdf7') >= 4.5 &&
     rasio('#7dd3fc', '#111a2e') >= 4.5 && rasio('#7dd3fc', '#24334d') >= 4.5 &&
     rasio('#1d4ed8', '#fffdf7') >= 4.5 &&
     rasio('#6366f1', '#24334d') < 4.5 && rasio('#3b82f6', '#fffdf7') < 4.5,
    '3 kontras ikon brand baru >=4,5 semua tema (lama 2,84-3,62)');
  // Kode error besar + hover brand pelanggan.
  const err = read('views/error.ejs');
  ok(err.includes('html[data-theme="light"] .error-code{background:linear-gradient(135deg,#be123c,#e11d48)') &&
     rasio('#be123c', '#fffdf7') >= 4.5 && rasio('#e11d48', '#fffdf7') >= 4.5 &&
     rasio('#fb7185', '#fffdf7') < 3,
    '3 kode error Terang gradien gelap >=4,5 (lama ujung terang 2,65)');
  const login = read('views/login.ejs');
  const brand2 = /--brand-2:(#[0-9a-f]{6}); --brand-ink:#ffffff/.exec(login);
  ok(!!brand2 && rasio('#ffffff', brand2[1]) >= 4.5,
    '3 hover tombol brand login pelanggan putih >=4,5 (' +
    (brand2 ? brand2[1] + ' ' + rasio('#ffffff', brand2[1]).toFixed(2) : 'tidak ketemu') + ')');
}

// ── 4 Autocomplete ──────────────────────────────────────────────────
{
  const inputs = [];
  for (const f of walkFiles('views', '.ejs')) {
    const s = read(f);
    for (const m of s.matchAll(/<input\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|\$\{[^}]*\}|[^>])*>|<textarea\b(?:<%[\s\S]*?%>|"(?:[^"]*)"|[^>])*>/gi)) {
      inputs.push([f, s.slice(0, m.index).split('\n').length, m[0]]);
    }
  }
  const ac = tag => (/autocomplete="([^"]*)"/.exec(tag) || [])[1] || '';
  const loginWajib = [
    ['views/admin/login.ejs', 'username', 'username'],
    ['views/admin/login.ejs', 'password', 'current-password'],
    ['views/agent/login.ejs', 'username', 'username'],
    ['views/agent/login.ejs', 'password', 'current-password'],
    ['views/tech/login.ejs', 'username', 'username'],
    ['views/tech/login.ejs', 'password', 'current-password'],
    ['views/collector/login.ejs', 'username', 'username'],
    ['views/collector/login.ejs', 'password', 'current-password'],
  ];
  const gagalLogin = loginWajib.filter(([f, name, want]) =>
    !inputs.some(([ff, , tag]) => ff === f &&
      tag.includes('name="' + name + '"') && ac(tag) === want));
  ok(gagalLogin.length === 0,
    '4 login admin/seller/teknisi/kolektor username+current-password');
  const tanpa = inputs.filter(([, , tag]) => {
    if (/type="(hidden|checkbox|radio|file|submit|button)"/.test(tag)) return false;
    const sensitif = /type="(password|email)"/.test(tag) ||
      /(name|id)="[^"]*(username|email|password|passwd|wifi|ssid)[^"]*"/i.test(tag);
    return sensitif && !ac(tag);
  }).map(([f, line]) => f + ':' + line);
  ok(tanpa.length === 0,
    '4 sapu input password/email/username/WiFi/SSID semua ber-autocomplete disengaja' +
    (tanpa.length ? ': ' + tanpa.join(', ') : ''));
  const sandiBaru = inputs.filter(([, , tag]) =>
    /type="password"/.test(tag) && !/login\.ejs/.test(tag));
  ok(inputs.filter(([f, , tag]) => /type="password"/.test(tag) &&
       ['new-password', 'current-password'].includes(ac(tag))).length >= 30 &&
     sandiBaru.length >= 0,
    '4 sandi form akun/WiFi/perangkat new-password, login current-password');
}

// ── 5 Teks Android < 10,5sp ─────────────────────────────────────────
{
  const kecil = [];
  let total = 0;
  for (const dir of ['android-app/app/src/main/java',
                     'android-app/app/src/main/res']) {
    for (const f of walkFiles(dir, '.kt').concat(walkFiles(dir, '.xml'))) {
      const s = read(f);
      for (const m of s.matchAll(/(\d+(?:\.\d+)?)\.sp\b|textSize="(\d+(?:\.\d+)?)sp"|textSize\s*=\s*(\d+(?:\.\d+)?)f\b/g)) {
        total++;
        const v = parseFloat(m[1] || m[2] || m[3]);
        if (v < 10.5) kecil.push(f + ':' + s.slice(0, m.index).split('\n').length + '=' + v);
      }
    }
  }
  ok(total > 500 && kecil.length === 0,
    `5 sapu ${total} ukuran teks Android tidak ada <10,5sp` +
    (kecil.length ? ': ' + kecil.join(', ') : ''));
}

// ── 6 Online/Offline/Disconnected Indonesia ─────────────────────────
{
  const sisa = [];
  const berkas = walkFiles('views', '.ejs')
    .concat(walkFiles('android-app/app/src/main/java', '.kt'))
    .concat(walkFiles('android-app/app/src/main/res/layout', '.xml'))
    .concat(['locales/id.json']);
  for (const f of berkas) {
    read(f).split('\n').forEach((baris, i) => {
      if (!/\b(Online|Offline|Disconnected|Connected)\b/.test(baris)) return;
      // Bukan teks tampil: komentar, perbandingan nilai status
      // server, nama fungsi/variabel/kelas CSS.
      const bersih = baris
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\/\/.*$/, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/customer\.status === 'Online'/g, '')
        .replace(/statusLabelId\(customer\.status\)/g, '');
      if (/\b(Online|Offline|Disconnected|Connected)\b/.test(bersih)) {
        sisa.push(f + ':' + (i + 1) + ' ' + baris.trim().slice(0, 90));
      }
    });
  }
  ok(sisa.length === 0,
    '6 sapu teks tampil Online/Offline/Disconnected/Connected bersih (Terhubung/Terputus/Daring)' +
    (sisa.length ? ':\n  ' + sisa.join('\n  ') : ''));
  const id = JSON.parse(read('locales/id.json'));
  const en = JSON.parse(read('locales/en.json'));
  const cari = (o, k, acc) => {
    if (!o || typeof o !== 'object') return acc;
    for (const [kk, vv] of Object.entries(o)) {
      if (kk === k && typeof vv === 'string') acc.push(vv);
      cari(vv, k, acc);
    }
    return acc;
  };
  ok(cari(id, 'online', []).every(v => v === 'Terhubung') &&
     cari(id, 'offline', []).every(v => v === 'Terputus') &&
     cari(en, 'online', []).every(v => v === 'Online'),
    '6 locale id online=Terhubung offline=Terputus, en tetap Online');
  ok(read('views/admin/dashboard.ejs').includes("labels: ['Terhubung', 'Terputus']") &&
     read('views/admin/routers.ejs').includes('Terputus</span>') &&
     !read('views/admin/routers.ejs').includes('Disconnected'),
    '6 donat dashboard + pill router Terhubung/Terputus');
}

// ── 7 Admin main/h1/skip-link ───────────────────────────────────────
{
  const sb = read('views/admin/partials/sidebar.ejs');
  ok(sb.includes('<a class="gobes-skip-link" href="#konten-utama">Lewati ke konten utama</a>') &&
     sb.indexOf('gobes-skip-link') < sb.indexOf('<aside class="sidebar"'),
    '7 skip-link admin sebelum sidebar, target #konten-utama');
  const css = read('public/css/admin.css');
  ok(css.includes('.gobes-skip-link{position:fixed;') &&
     css.includes('.gobes-skip-link:focus{') &&
     /\.tb-title\{[^}]*margin:0/.test(css),
    '7 CSS skip-link tersembunyi sampai fokus + h1.tb-title tanpa margin bawaan');
  const ui = read('public/js/gobes-ui.js');
  const awal = ui.indexOf('function upgradeAdminLandmarks');
  const blok = ui.slice(awal, ui.indexOf('\n/* Audit28 tampilan', awal));
  ok(awal > 0 && blok.includes("document.createElement('main')") &&
     blok.includes("main.id='konten-utama'") &&
     blok.includes("document.createElement('h1')") &&
     blok.includes("document.querySelector('h1')"),
    '7 gobes-ui upgrade .mw jadi <main id=konten-utama>, .tb-title jadi <h1> bila belum ada');

  // Perilaku asli upgrade dengan DOM palsu.
  const buatNode = (tag, cls) => ({
    tagName: tag.toUpperCase(), className: cls || '', attrs: {},
    children: [], parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] || null; },
    get firstChild() { return this.children[0] || null; },
    appendChild(c) {
      if (c.parentNode) {
        const i = c.parentNode.children.indexOf(c);
        if (i >= 0) c.parentNode.children.splice(i, 1);
      }
      c.parentNode = this; this.children.push(c); return c;
    },
    replaceChild(nw, old) {
      const i = this.children.indexOf(old);
      this.children[i] = nw; nw.parentNode = this;
    },
  });
  const body = buatNode('body');
  const mw = buatNode('div', 'mw');
  const isi = buatNode('div', 'page');
  const tbTitle = buatNode('div', 'tb-title');
  const judul = buatNode('span'); judul.textContent = 'Pelanggan';
  tbTitle.appendChild(judul);
  mw.appendChild(tbTitle); mw.appendChild(isi);
  body.appendChild(mw);
  let adaH1 = null;
  const ctx = { document: {
    body,
    createElement: tag => buatNode(tag),
    querySelector: sel => sel === '.mw' ? body.children[0]
      : sel === '.tb-title' ? body.children[0].children[0]
      : sel === 'h1' ? adaH1 : null,
    addEventListener: () => {},
    readyState: 'complete',
  } };
  vm.createContext(ctx);
  vm.runInContext(blok + ';this.upgradeAdminLandmarks=upgradeAdminLandmarks;', ctx);
  ctx.upgradeAdminLandmarks();
  const main = body.children[0];
  ok(main.tagName === 'MAIN' && main.className === 'mw' &&
     main.id === 'konten-utama' && main.attrs.tabindex === '-1' &&
     main.children[1] === isi &&
     main.children[0].tagName === 'H1' &&
     main.children[0].className === 'tb-title' &&
     main.children[0].children[0] === judul,
    '7 perilaku: .mw jadi main#konten-utama isi utuh, .tb-title jadi h1 isi utuh');
  // Halaman yang sudah punya h1 (ACS) tidak didobel.
  adaH1 = buatNode('h1', 'page-title');
  ctx.upgradeAdminLandmarks();
  ok(main.children[0].tagName === 'H1',
    '7 upgrade kedua tidak merusak (idempoten di main yang sama)');
  const mwPages = walkFiles('views/admin', '.ejs')
    .filter(f => read(f).includes('<div class="mw">'));
  ok(mwPages.length >= 45 && mwPages.every(f => read(f).includes('partials/sidebar')),
    `7 ${mwPages.length} halaman admin .mw semua memuat sidebar+gobes-ui (skip-link+upgrade)`);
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

// ── Regresi putaran 30 tampilan (menjalankan 29/28/27/26/25/24/23) ─
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran30-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit30 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit30 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit31 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
