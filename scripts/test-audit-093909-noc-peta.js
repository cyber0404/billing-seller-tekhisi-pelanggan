'use strict';
/**
 * Audit 2026-12-23 09.39.09 (live) NOC/peta:
 * 1) tooltip grafik WAN nyangkut menutupi grafik,
 * 2) teks panel Perangkat MikroTik terpotong di 1920px,
 * 3) toast fullscreen cadangan menimpa ticker,
 * 4) label aksesibilitas tombol Keluar Layar Penuh salah,
 * 5) label PPPoE peta tumpang tindih saat zoom + keluar
 *    fullscreen zoom tidak kembali fit.
 * Bukti fixture Chromium (data realistis, papan RB5009UG+S+IN,
 * RouterOS 7.24.7 (long-term), pelanggan PPPoE rapat di zoom 17).
 * Tidak menyentuh pembayaran/WA/generate/hapus/isolir/MikroTik
 * live; titik AP/OLT dilewati sesuai tugas.
 * Jalankan dari root repo: node scripts/test-audit-093909-noc-peta.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const noc = read('views/admin/mikrotik_display.ejs');
const map = read('views/admin/map.ejs');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const eq = (a, b, n) => ok(a === b, `${n}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);

// ─── Statis: NOC ──────────────────────────────────────────────
ok(noc.includes('AUDIT 093909 NOC/peta'), 'blok CSS audit 093909 ada');
ok(noc.includes('bottom: calc(56px + env(safe-area-inset-bottom))') &&
   noc.includes('pointer-events: none'),
  'toast fullscreen di atas ticker + tidak menangkap klik');
ok(noc.includes('@media (min-width: 1600px)') &&
   noc.includes('grid-template-columns: 320px minmax(0, 1fr) 362px') &&
   noc.includes('.hardware-vitals { grid-template-columns: 1fr 1fr;'),
  'panel MikroTik 1920: kolom dilebarkan, vitals 2 kolom');
ok(noc.includes('bindWanTooltipAutoHide(canvasEl') &&
   noc.includes('bindWanTooltipAutoHide(voucherCanvas'),
  'tooltip kedua grafik WAN terikat auto-hide');
for (const ev of ['pointerleave', 'touchend', 'touchcancel', 'pointercancel'])
  ok(noc.includes("'" + ev + "'"), 'tooltip sembunyi saat ' + ev);
ok(noc.includes('setTimeout(hide, 3500)'), 'tooltip kedaluwarsa 3,5 dtk diam');
ok(noc.includes('chart.tooltip.setActiveElements([], { x: 0, y: 0 })'),
  'tooltip dibersihkan paksa, bukan hanya opacity');
ok(noc.includes("btn.setAttribute('aria-label',") &&
   noc.includes("active ? 'Keluar Layar Penuh' : 'Masuk Mode Layar Penuh'") &&
   noc.includes('aria-label="Masuk Mode Layar Penuh"'),
  'aria-label/title tombol fullscreen NOC ikut keadaan');
ok(noc.includes('nocFsHideToast') && noc.includes('else nocFsHideToast();'),
  'toast cadangan disembunyikan saat keluar fullscreen');
ok(noc.includes("byId('version').title"), 'versi RouterOS ada title penuh');

// ─── Statis: peta ─────────────────────────────────────────────
ok(map.includes('AUDIT 093909 peta PPPoE'), 'blok CSS audit 093909 peta ada');
ok(map.includes('declutterMarkerLabels') && map.includes('label-collided'),
  'label bertabrakan disembunyikan (declutter)');
ok(map.includes("map.on('zoomstart'") && map.includes('is-zooming'),
  'label disembunyikan selama animasi zoom');
ok(map.includes('#map[data-zoom="17"] .onu-marker-name'),
  'label PPPoE dipersempit di zoom 17');
ok(map.includes('const exited = mapFsWasActive && !active;') &&
   map.includes('fitAllMarkers();'),
  'keluar fullscreen peta kembali fit semua titik');
ok(map.includes("btn.setAttribute('aria-label', active") &&
   map.includes("btn.setAttribute('aria-label', 'Keluar Layar Penuh')"),
  'aria-label tombol fullscreen peta + tombol keluar di dalam peta benar');
for (const [name, src] of [['noc', noc], ['map', map]]) {
  const blocks = [...src.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/json)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => m[1]);
  blocks.forEach((b, i) => {
    let valid = true;
    try { new Function(b.replace(/<%[\s\S]*?%>/g, '0')); }
    catch (e) { valid = false; console.log('  syntax', name, i, e.message); }
    ok(name + ': script[' + i + '] sintaks valid', valid);
  });
}

// ─── Fixture Chromium ─────────────────────────────────────────
function loadEjs() {
  try { return require('ejs'); } catch (_) {}
  for (const p of ['../../local-test/node_modules/ejs', '../../restore-test/node_modules/ejs']) {
    try { return require(path.join(root, p)); } catch (_) {}
  }
  return null;
}
function findChrome() {
  const cands = [process.env.CHROME_BIN,
    path.join(os.homedir(), 'workspace/.qa-browser/chrome/chrome-headless-shell-linux64/chrome-headless-shell'),
    '/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome', '/opt/meta-chromium/chrome'];
  return cands.find(c => c && fs.existsSync(c)) || null;
}
const ejs = loadEjs();
const chrome = findChrome();
if (!ejs || !chrome) {
  console.log('LEWATI visual: ' + (!ejs ? 'ejs tidak ada ' : '') + (!chrome ? 'chromium tidak ada' : ''));
  console.log(`test-audit-093909-noc-peta: ${pass} lulus, ${fail} gagal (statis)`);
  process.exit(fail ? 1 : 0);
}
const outDir = process.env.AUDIT_093909_OUT || '/tmp/gobes-audit-093909';
fs.mkdirSync(outDir, { recursive: true });
function runChrome(file, w, h, shotName) {
  const base = ['--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--window-size=${w},${h}`, '--virtual-time-budget=30000'];
  const dom = execFileSync(chrome, base.concat(['--dump-dom', 'file://' + file]),
    { encoding: 'utf8', timeout: 90000, maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = dom.match(/PROBE (\{.*?\})<\/pre>/s);
  ok(Boolean(m), `${shotName}: probe terbaca`);
  if (shotName) {
    execFileSync(chrome, base.concat([`--screenshot=${path.join(outDir, shotName)}`, 'file://' + file]),
      { timeout: 90000, stdio: 'ignore' });
  }
  return m ? JSON.parse(m[1]) : null;
}

// Payload NOC realistis yang sama dengan audit 084814 (terbukti
// memuat semua panel), papan/nama diperpanjang untuk 1920px.
const prev = read('scripts/test-noc-audit-084814.js');
const pStart = prev.indexOf('const now = Date.now();');
const pEnd = prev.indexOf('let html = ejs.render(view,');
ok(pStart > 0 && pEnd > pStart, 'payload fixture 084814 ditemukan untuk dipakai ulang');
const payload = new Function(prev.slice(pStart, pEnd) + '; return payload;')();
payload.hardware.pppoe.boardName = 'RB5009UG+S+IN';
payload.hardware.pppoe.name = 'MikroTik PPPoE Utama Gobes Net';
payload.hardware.voucher.boardName = 'RB750Gr3 hEX';
payload.routers.pppoe.name = 'MikroTik PPPoE Utama Gobes Net';

let nocHtml = ejs.render(noc, {
  lang: 'id', title: 'NOC', company: 'Gobes Net',
  routers: [{ id: 1, name: 'MikroTik PPPoE Utama Gobes Net', role: 'pppoe' },
            { id: 2, name: 'MikroTik Voucher', role: 'voucher' }],
  isPublicNoc: false, nocApiUrl: '/admin/api/mikrotik/monitoring-display-data'
}, { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
nocHtml = nocHtml.replace(/<link[^>]+>/g, '')
  .replace('<script src="/js/chart.umd.js"></script>',
    '<script>' + read('public/js/chart.umd.js') + '</script>')
  .replace('</head>', `<script>
    window.__payload = ${JSON.stringify(payload)};
    window.fetch = async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(window.__payload)) });
    window.EventSource = class { constructor() {} close() {} };
  </script></head>`)
  .replace('</body>', `<script>
  window.addEventListener('load', () => setTimeout(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const r = {};
    // Panel Perangkat MikroTik: tidak ada teks terpotong, tanpa
    // pengecualian ellipsis, dan isi tidak tumpah keluar panel.
    r.hwClipped = [];
    document.querySelectorAll('.hardware-column *').forEach(el => {
      if (el.children.length || !(el.textContent || '').trim()) return;
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) return;
      if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2)
        r.hwClipped.push((el.id || el.className) + ' "' + el.textContent.trim().slice(0, 40) + '" ' +
          el.scrollWidth + 'x' + el.scrollHeight + '>' + el.clientWidth + 'x' + el.clientHeight);
    });
    r.hwPanels = [...document.querySelectorAll('.hardware-panel')].map(p => {
      const pb = p.getBoundingClientRect();
      const spill = [...p.querySelectorAll('*')].some(el => {
        const b = el.getBoundingClientRect();
        return b.height && (b.bottom > pb.bottom + 2 || b.right > pb.right + 2);
      });
      return { spill, scrollH: p.scrollHeight, clientH: p.clientHeight };
    });
    r.board = document.getElementById('hw-pppoe-board').textContent.trim();
    r.version = document.getElementById('hw-pppoe-version').textContent.trim();
    r.leftColW = Math.round(document.querySelector('.hardware-column').getBoundingClientRect().width);
    // Toast fullscreen cadangan vs ticker + label aksesibilitas.
    setNocFsFallback(true, 'ditolak browser uji');
    await wait(150);
    const toast = document.querySelector('.gobes-fs-toast');
    const ticker = document.querySelector('.noc-ticker-bar');
    const tb = toast.getBoundingClientRect(), kb = ticker.getBoundingClientRect();
    r.toastShown = toast.classList.contains('show');
    r.toastBottom = Math.round(tb.bottom); r.tickerTop = Math.round(kb.top);
    r.toastOverlapsTicker = tb.bottom > kb.top + 1 && tb.top < kb.bottom;
    const btn = document.getElementById('btn-fullscreen');
    r.fsOn = { text: document.getElementById('fs-text').textContent.trim(),
      aria: btn.getAttribute('aria-label'), title: btn.title,
      pressed: btn.getAttribute('aria-pressed') };
    setNocFsFallback(false);
    await wait(150);
    r.toastAfterExit = toast.classList.contains('show');
    r.fsOff = { text: document.getElementById('fs-text').textContent.trim(),
      aria: btn.getAttribute('aria-label'), title: btn.title,
      pressed: btn.getAttribute('aria-pressed') };
    // Tooltip WAN: tampil saat hover, hilang saat pointer pergi,
    // saat sentuhan lepas, dan sesudah diam 3,5 detik.
    const canvas = document.getElementById('traffic-live-chart');
    const cb = canvas.getBoundingClientRect();
    const hover = () => {
      // Tepat di titik data: interaksi Chart.js intersect=true.
      const pt = trafficChart.getDatasetMeta(0).data[15];
      const o = { bubbles: true, clientX: cb.left + pt.x, clientY: cb.top + pt.y };
      canvas.dispatchEvent(new PointerEvent('pointermove', o));
      canvas.dispatchEvent(new MouseEvent('mousemove', o));
    };
    const active = () => (trafficChart.getActiveElements ? trafficChart.getActiveElements().length : -1);
    // Hover sintetis tidak deterministik di virtual-time Chromium
    // (aktivasi Chart.js lewat rAF), jadi keadaan tooltip nyangkut
    // disimulasikan persis seperti yang ditinggalkan Chart.js:
    // elemen aktif + tooltip aktif. Yang diuji adalah jalan
    // keluarnya (kode produksi), bukan aktivasi library.
    const showTip = () => {
      const els = [{ datasetIndex: 0, index: 15 }, { datasetIndex: 1, index: 15 }];
      trafficChart.setActiveElements(els);
      if (trafficChart.tooltip) trafficChart.tooltip.setActiveElements(els, { x: 200, y: 60 });
      trafficChart.update('none');
    };
    // pointermove saja (arm timer idle produksi); mousemove
    // sintetis terlambat diproses Chart.js dan bisa menghapus
    // tooltip simulasi di luar kendali kode produksi.
    const armOnly = () => canvas.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: cb.left + 200, clientY: cb.top + 60 }));
    armOnly(); showTip(); await wait(200); r.tipHover = active();
    canvas.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
    canvas.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
    await wait(700); r.tipAfterLeave = active();
    armOnly(); showTip(); await wait(200); r.tipHover2 = active();
    canvas.dispatchEvent(new Event('touchend', { bubbles: true }));
    await wait(700); r.tipAfterTouchEnd = active();
    armOnly(); showTip(); await wait(200); r.tipHover3 = active();
    await wait(3900); r.tipAfterIdle = active();
    const pre = document.createElement('pre'); pre.id = 'probe-result'; pre.style.display = 'none';
    pre.textContent = 'PROBE ' + JSON.stringify(r);
    document.body.appendChild(pre);
  }, 1800));
  </script></body>`);
const nocFile = path.join(outDir, 'noc.html');
fs.writeFileSync(nocFile, nocHtml);
for (const [w, h] of [[1920, 1080], [1920, 959]]) {
  const d = runChrome(nocFile, w, h, `noc-${w}x${h}.png`);
  if (!d) continue;
  console.log(`bukti NOC ${w}x${h}:`, JSON.stringify(d));
  eq(d.hwClipped.length, 0, `${w}x${h}: teks panel Perangkat MikroTik tidak terpotong`);
  ok(d.hwPanels.every(p => !p.spill && p.scrollH <= p.clientH + 2),
    `${w}x${h}: isi panel hardware tidak tumpah keluar panel`);
  eq(d.board, 'RB5009UG+S+IN', `${w}x${h}: nama papan utuh`);
  eq(d.version, '7.24.7 (long-term)', `${w}x${h}: versi RouterOS utuh`);
  ok(d.leftColW >= 310, `${w}x${h}: kolom kiri lebar (${d.leftColW}px)`);
  ok(d.toastShown && !d.toastOverlapsTicker && d.toastBottom <= d.tickerTop,
    `${w}x${h}: toast cadangan di atas ticker (toastBottom=${d.toastBottom} tickerTop=${d.tickerTop})`);
  eq(d.fsOn.text, 'Keluar Layar Penuh', `${w}x${h}: teks tombol saat fullscreen`);
  eq(d.fsOn.aria, 'Keluar Layar Penuh', `${w}x${h}: aria-label saat fullscreen`);
  eq(d.fsOn.title, 'Keluar Layar Penuh', `${w}x${h}: title saat fullscreen`);
  eq(d.fsOn.pressed, 'true', `${w}x${h}: aria-pressed saat fullscreen`);
  ok(!d.toastAfterExit, `${w}x${h}: toast hilang sesudah keluar fullscreen`);
  eq(d.fsOff.aria, 'Masuk Mode Layar Penuh', `${w}x${h}: aria-label sesudah keluar`);
  eq(d.fsOff.title, 'Masuk Mode Layar Penuh', `${w}x${h}: title sesudah keluar`);
  ok(d.tipHover > 0, `${w}x${h}: tooltip WAN tampil saat hover (${d.tipHover})`);
  eq(d.tipAfterLeave, 0, `${w}x${h}: tooltip hilang saat pointer pergi`);
  ok(d.tipHover2 > 0, `${w}x${h}: tooltip tampil lagi saat hover ulang`);
  eq(d.tipAfterTouchEnd, 0, `${w}x${h}: tooltip hilang saat sentuhan lepas`);
  ok(d.tipHover3 > 0, `${w}x${h}: tooltip tampil lagi sebelum diam`);
  eq(d.tipAfterIdle, 0, `${w}x${h}: tooltip kedaluwarsa sesudah diam 3,5 dtk`);
}

// ─── Fixture peta PPPoE ───────────────────────────────────────
const customers = [];
for (let i = 0; i < 40; i++) {
  customers.push({
    id: i + 1, name: 'Pelanggan PPPoE Nama Panjang ' + String(i + 1).padStart(2, '0'),
    phone: '', pppoe_username: 'uji' + (i + 1), genieacs_tag: '',
    status: i % 9 === 0 ? 'suspended' : 'active', package_name: 'Paket Uji',
    odp_id: (i % 4) + 1, odp_name: 'ODP-UJI-' + ((i % 4) + 1), address: 'Alamat uji',
    lat: -7.7172 + Math.floor(i / 8) * 0.00035, lng: 108.5028 + (i % 8) * 0.00035,
    speed_down: 10000, speed_up: 10000, cable_path: null
  });
}
const odps = [0, 1, 2, 3].map(i => ({
  id: i + 1, name: 'ODP-UJI-' + (i + 1), description: 'ODP uji', port_capacity: 16,
  used_count: 7, remaining_ports: 9, customer_count: 10, ap_count: 0, child_odp_count: 0,
  olt_name: '', pon_port: '', lat: -7.7169 + i * 0.0004, lng: 108.5034 + i * 0.0004
}));
const mapSource = map.replace(/<%- include\('partials\/sidebar'[^%]*%>/, '');
let mapHtml = ejs.render(mapSource, {
  lang: 'id', title: 'Peta Jaringan', company: 'Gobes Net', msg: null,
  t: (k, d) => d, customers, odps, apItems: [], olts: [],
  settings: { office_lat: -7.7165, office_lng: 108.5040 },
  topology: { nodes: [], links: [], unconnected: [], counts: {}, hasUndo: false, slack: { percent: 10, meters: 20 } }
}, { filename: path.join(root, 'views/admin/map.ejs') });
mapHtml = mapHtml
  .replace(/<link rel="stylesheet" href="\/css\/admin\.css[^>]*>/,
    '<style>' + read('public/css/admin.css') + '</style>')
  .replace('<div class="mw">',
    '<aside class="sidebar"><div class="sb-brand"><div class="sb-name">Gobes Net</div></div></aside><div class="mw">')
  .replace('scrollWheelZoom: false',
    'scrollWheelZoom: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false')
  .replace(/https:\/\/\{s\}\.google\.com\/vt\/lyrs=[ym]&x=\{x\}&y=\{y\}&z=\{z\}/g,
    'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#2e4634"/></svg>'))
  .replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>/g, '')
  .replace(/<link rel="stylesheet" href="https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap-icons[^>]*>/g,
    '<style>.bi{display:inline-block;width:1em;height:1em}</style>');
const assetDirs = [outDir, '/tmp/gobes-peta-audit-080254'];
function cachedAsset(name, url) {
  for (const d of assetDirs) {
    const p = path.join(d, name);
    if (fs.existsSync(p) && fs.statSync(p).size > 1000) return fs.readFileSync(p, 'utf8');
  }
  try {
    const p = path.join(outDir, name);
    execFileSync('curl', ['-fsSL', '--max-time', '25', '-o', p, url],
      { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
    return fs.readFileSync(p, 'utf8');
  } catch (_) { return null; }
}
const leafletCss = cachedAsset('leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css');
const leafletJs = cachedAsset('leaflet.js', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js');
const editableJs = cachedAsset('leaflet-editable.js',
  'https://cdnjs.cloudflare.com/ajax/libs/Leaflet.Editable/1.2.0/Leaflet.Editable.js');
ok(Boolean(leafletCss && leafletJs), 'aset Leaflet fixture tersedia');
if (leafletCss) mapHtml = mapHtml.replace(/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet[^>]*>/,
  '<style>' + leafletCss + '</style>');
if (leafletJs) mapHtml = mapHtml.replace(/<script src="https:\/\/unpkg\.com\/leaflet[^>]*><\/script>/,
  '<script>' + leafletJs.replace(/<\/script/g, '<\\/script') + '</script>');
if (editableJs) mapHtml = mapHtml.replace(/<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Leaflet\.Editable[^>]*><\/script>/,
  '<script>' + editableJs.replace(/<\/script/g, '<\\/script') + '</script>');
else mapHtml = mapHtml.replace(/<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Leaflet\.Editable[^>]*><\/script>/, '');
mapHtml = mapHtml.replace('</body>', `<script>
  window.addEventListener('load', () => setTimeout(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const r = {};
    const mapEl = document.getElementById('map');
    const visibleLabels = () => [...document.querySelectorAll('.onu-marker-label,.odp-marker-label')]
      .filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
    r.zoomAwal = Number(mapEl.dataset.zoom || 0);
    r.labelAwal = visibleLabels().length;
    const zoomIn = document.querySelector('.leaflet-control-zoom-in');
    zoomIn.click(); await wait(700); zoomIn.click(); await wait(900);
    r.zoom17 = Number(mapEl.dataset.zoom || 0);
    const kept = visibleLabels().map(el => el.getBoundingClientRect());
    r.labelTampil = kept.length;
    r.labelCollided = document.querySelectorAll('.label-collided').length;
    r.labelOverlap = 0;
    for (let i = 0; i < kept.length; i++) for (let j = i + 1; j < kept.length; j++) {
      const a = kept[i], b = kept[j];
      if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) r.labelOverlap++;
    }
    r.pinTampil = document.querySelectorAll('.onu-marker-node').length;
    // Fullscreen cadangan -> zoom lebih dekat -> keluar: harus fit.
    setMapFsFallback(true, 'ditolak browser uji');
    await wait(900);
    const btn = document.getElementById('btn-map-fullscreen');
    r.fsOn = { text: document.getElementById('map-fullscreen-text').textContent.trim(),
      aria: btn.getAttribute('aria-label'), title: btn.title,
      pressed: btn.getAttribute('aria-pressed') };
    const exitBtn = document.getElementById('btn-map-fullscreen-exit');
    r.exitAria = exitBtn && exitBtn.getAttribute('aria-label');
    r.mapFsH = Math.round(mapEl.getBoundingClientRect().height);
    r.vh = innerHeight;
    zoomIn.click(); await wait(800);
    r.zoomFs = Number(mapEl.dataset.zoom || 0);
    setMapFsFallback(false);
    await wait(1400);
    r.zoomSesudahKeluar = Number(mapEl.dataset.zoom || 0);
    r.labelSesudahFit = visibleLabels()
      .filter(el => el.classList.contains('onu-marker-label')).length;
    r.fsOff = { aria: btn.getAttribute('aria-label'), title: btn.title,
      pressed: btn.getAttribute('aria-pressed') };
    const mb = mapEl.getBoundingClientRect();
    r.markerDiLuarPeta = [...document.querySelectorAll('.map-cluster,.onu-marker-node,.odp-marker-node')]
      .filter(el => { const b = el.getBoundingClientRect();
        const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
        return b.width && (cx < mb.left - 2 || cx > mb.right + 2 || cy < mb.top - 2 || cy > mb.bottom + 2); }).length;
    r.markerTampil = document.querySelectorAll('.map-cluster,.onu-marker-node,.odp-marker-node').length;
    window.scrollTo(0, 0);
    const pre = document.createElement('pre'); pre.id = 'probe-result'; pre.style.display = 'none';
    pre.textContent = 'PROBE ' + JSON.stringify(r);
    document.body.appendChild(pre);
  }, 2200));
  </script></body>`);
const mapFile = path.join(outDir, 'map.html');
fs.writeFileSync(mapFile, mapHtml);
{
  const d = runChrome(mapFile, 1366, 768, 'peta-1366x768.png');
  if (d) {
    console.log('bukti peta 1366x768:', JSON.stringify(d));
    eq(d.labelAwal, 0, 'peta: label nama tidak menutupi di zoom awal');
    eq(d.zoom17, 17, 'peta: sampai zoom 17');
    ok(d.pinTampil >= 20, `peta: pin PPPoE tampil di zoom 17 (${d.pinTampil})`);
    ok(d.labelTampil > 0, `peta: sebagian label tetap tampil (${d.labelTampil})`);
    ok(d.labelCollided > 0, `peta: label bertabrakan disembunyikan (${d.labelCollided})`);
    eq(d.labelOverlap, 0, 'peta: label tampil tidak saling tumpang tindih di zoom 17');
    eq(d.fsOn.aria, 'Keluar Layar Penuh', 'peta: aria-label saat fullscreen');
    eq(d.fsOn.title, 'Keluar Layar Penuh', 'peta: title saat fullscreen');
    eq(d.exitAria, 'Keluar Layar Penuh', 'peta: aria-label tombol keluar di dalam peta');
    ok(d.mapFsH >= d.vh - 2, `peta: fullscreen cadangan memenuhi layar (${d.mapFsH}/${d.vh})`);
    ok(d.zoomFs >= 18, `peta: zoom di fullscreen lebih dekat (${d.zoomFs})`);
    ok(d.zoomSesudahKeluar <= 16,
      `peta: keluar fullscreen zoom kembali fit (${d.zoomFs} -> ${d.zoomSesudahKeluar})`);
    eq(d.labelSesudahFit, 0, 'peta: label pelanggan kembali tersembunyi sesudah fit');
    eq(d.fsOff.aria, 'Peta layar penuh (Esc untuk keluar)', 'peta: aria-label sesudah keluar');
    ok(d.markerTampil > 0 && d.markerDiLuarPeta === 0,
      `peta: sesudah fit semua marker di dalam peta (${d.markerTampil} tampil, ${d.markerDiLuarPeta} di luar)`);
  }
}
console.log('Screenshot:', outDir);
console.log(`test-audit-093909-noc-peta: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
