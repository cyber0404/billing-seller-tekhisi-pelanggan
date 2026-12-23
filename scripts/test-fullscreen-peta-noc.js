'use strict';
/* Regresi: fullscreen NOC/peta tidak boleh diam tanpa efek/pesan,
   label peta jujur, header panel tidak meluber di HP.
   Jalankan dari root repo: node scripts/test-fullscreen-peta-noc.js */
const fs = require('fs');
const vm = require('vm');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
const read = f => fs.readFileSync(f, 'utf8');
const map = read('views/admin/map.ejs');
const ap = read('views/admin/ap_voucher.ejs');
const mobile = read('views/admin/map_mobile.ejs');
const noc = read('views/admin/mikrotik_display.ejs');
const all = { map, ap, mobile, noc };

// 1) Tidak ada lagi penolakan fullscreen yang ditelan diam-diam
for (const [name, src] of Object.entries(all)) {
  ok(name + ': tidak ada catch fullscreen kosong', !/requestFullscreen\(\)\.catch\(\(\)=>\{\}\)/.test(src)
    && !/exitFullscreen\(\)\.catch\(function\(\)\{\}\)/.test(src)
    && !/requestFullscreen\(\)\.catch\(function\(\)\{\}\)/.test(src));
  ok(name + ': ada fallback gobes-fs-fallback', src.includes('gobes-fs-fallback'));
  ok(name + ': ada pesan toast terlihat', src.includes('gobes-fs-toast') && src.includes('mode layar penuh cadangan aktif'));
  ok(name + ': prefix WebKit dicoba', src.includes('webkitRequestFullscreen') && src.includes('webkitfullscreenchange'));
  ok(name + ': fullscreenerror ditangani', src.includes('fullscreenerror'));
  ok(name + ': WebView diam terdeteksi (timeout 800)', src.includes('setTimeout(fail, 800)') || src.includes('setTimeout(fail,800)'));
}
// NOC lama: error hanya ke console
ok('noc: tidak lagi console.error saja', !noc.includes('.catch(err => console.error(err))'));
ok('noc: tombol ada id+aria-pressed', noc.includes('id="btn-fullscreen"') && noc.includes('aria-pressed="false"'));

// 2) Tombol Keluar di DALAM peta (toolbar/header tak terlihat saat fullscreen)
for (const [name, src] of Object.entries({ map, ap, mobile })) {
  ok(name + ': tombol keluar di dalam peta', src.includes("btn.id = 'btn-map-fullscreen-exit'") || src.includes("btn.id='btn-map-fullscreen-exit'"));
  ok(name + ': exit tampil saat fullscreen/fallback', src.includes('.gobes-fs-fallback .gobes-fs-exit{display:block}'));
  ok(name + ': satu tombol fullscreen utama', (src.match(/id="btn-map-fullscreen"/g) || []).length <= 1);
}
ok('mobile: kini ada tombol Layar Penuh', mobile.includes('id="pillFullscreenMobile"') && mobile.includes('id="fullscreenTextMobile"'));

// 3) Label peta jujur & bisa dimatikan di semua peta
ok('map: label awal bukan ON menyesatkan', map.includes('<span id="labelToggleText">Label: zoom dekat</span>'));
ok('map: aria-pressed label disinkron', map.includes("pill.setAttribute('aria-pressed', showLabels ? 'true' : 'false')"));
ok('ap: ada tombol Label', ap.includes('id="btn-toggle-labels"') && ap.includes('id="label-toggle-text"'));
ok('ap: label bisa OFF manual', ap.includes('!showLabels||zoom<16') && ap.includes("'Label: OFF'"));
ok('mobile: aria-pressed label disinkron', mobile.includes("pill.setAttribute('aria-pressed', showLabels ? 'true' : 'false')"));
for (const [name, src] of Object.entries({ map, ap, mobile }))
  ok(name + ': label terpotong ada title nama penuh', /marker-name" title=|marker-label-text (odp|cust)-label" title=/.test(src));

// 4) Header panel topologi tidak meluber di HP (judul + tombol wrap)
for (const [name, src] of Object.entries({ map, ap })) {
  ok(name + ': header panel flex-wrap', src.includes('.topo-panel-head{flex-wrap:wrap}'));
  ok(name + ': tombol header flex di HP', src.includes('@media(max-width:640px){.topo-panel-toggle{flex:1 1 auto;min-width:0}}'));
}
ok('mobile: input cari 16px anti-zoom iOS', mobile.includes('@media(max-width:640px){.search-input{font-size:16px}}'));

// 5) Sintaks semua blok script inline valid (EJS diganti 0)
for (const [name, src] of Object.entries(all)) {
  const blocks = [...src.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/json)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  ok(name + ': ada blok script', blocks.length > 0);
  blocks.forEach((b, i) => {
    let valid = true;
    try { new Function(b.replace(/<%[\s\S]*?%>/g, '0')); } catch (e) { valid = false; console.log('  syntax', name, i, e.message); }
    ok(name + ': script[' + i + '] sintaks valid', valid);
  });
}

// 6) Perilaku: blok fullscreen map.ejs dijalankan dengan DOM palsu
function fakeEl() {
  const el = { children: [], classList: { _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    style: {}, textContent: '', className: '', id: '', type: '',
    setAttribute() {}, addEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
    querySelector(sel) { return this.children.find(c => ('.' + c.className) === sel) || null; } };
  return el;
}
async function runMapFs(scenario) {
  const start = map.indexOf('  let mapFsFallback');
  const end = map.indexOf("document.addEventListener('keydown', e => { if (e.key === 'Escape' && mapFsFallback)");
  const code = map.slice(start, map.indexOf('\n', end));
  const mapEl = fakeEl(); const body = fakeEl();
  const byId = { map: mapEl, 'btn-map-fullscreen': fakeEl(), 'map-fullscreen-text': fakeEl() };
  const document = { fullscreenElement: null, webkitFullscreenElement: null,
    fullscreenEnabled: scenario.enabled, body,
    getElementById: id => byId[id] || null,
    createElement: () => fakeEl(), addEventListener() {} };
  if (scenario.req) mapEl.requestFullscreen = scenario.req(document);
  const ctx = { document, map: { invalidateSize() {} }, refreshClusters() {},
    setTimeout, clearTimeout, console };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;this.__toggle = toggleMapFullscreen; this.__state = () => mapFsFallback;', ctx);
  ctx.__toggle();
  await new Promise(r => setTimeout(r, 30));
  return { fallback: ctx.__state(), mapEl, toast: mapEl.querySelector('.gobes-fs-toast') };
}
(async () => {
  let r = await runMapFs({ enabled: true, req: () => () => Promise.reject(new Error('denied')) });
  ok('perilaku: API ditolak -> fallback aktif', r.fallback === true && r.mapEl.classList.contains('gobes-fs-fallback'));
  ok('perilaku: API ditolak -> pesan terlihat', !!(r.toast && r.toast.classList.contains('show') && /cadangan aktif/.test(r.toast.textContent)));

  r = await runMapFs({ enabled: undefined, req: null });
  ok('perilaku: API tidak ada -> fallback+pesan', r.fallback === true && !!(r.toast && /tidak tersedia/.test(r.toast.textContent)));

  r = await runMapFs({ enabled: false, req: () => () => Promise.resolve() });
  ok('perilaku: fullscreenEnabled=false -> fallback', r.fallback === true && !!(r.toast && /diblokir izin/.test(r.toast.textContent)));

  r = await runMapFs({ enabled: true, req: doc => () => { doc.fullscreenElement = {}; return Promise.resolve(); } });
  ok('perilaku: API sukses -> tanpa fallback', r.fallback === false && !r.mapEl.classList.contains('gobes-fs-fallback'));

  console.log(`fullscreen-peta-noc: ${pass} lulus, ${fail} gagal`);
  process.exit(fail ? 1 : 0);
})();
