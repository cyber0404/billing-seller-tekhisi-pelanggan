'use strict';
/* Audit 080254: panel peta memenuhi viewport + marker/label menutupi peta/kontrol.
 * Statis + fixture Chromium (desktop 1366x768, HP 390x844).
 * Data uji hanya pelanggan/ODP; titik AP/OLT sengaja kosong (skip, tidak dikarang).
 * Screenshot + fixture ditulis ke PETA_AUDIT_OUT atau /tmp/gobes-peta-audit-080254. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; console.log('ok -', m); };
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const map = read('views/admin/map.ejs');
const mobile = read('views/admin/map_mobile.ejs');

// --- Statis: desktop ---
ok(map.includes('class="topo-panel is-collapsed"') && map.includes('id="btn-toggle-topo-panel"') &&
   map.includes('aria-expanded="false" aria-controls="topo-panel-body"'),
  'desktop: panel topologi default dilipat, tombol buka/tutup ber-aria');
ok(map.includes('.topo-panel-body{padding:0 8px 8px;max-height:min(38dvh,360px);overflow-y:auto'),
  'desktop: badan panel maks 38dvh scroll di dalam, tidak memenuhi viewport');
ok(map.includes('class="data-tabs-panel list-collapsed"') && map.includes('⌄ Tampil Daftar ONU/ODP'),
  'desktop: daftar ONU/ODP default dilipat');
ok(map.includes('#map{height:clamp(400px,calc(100dvh - 330px),720px);min-height:0'),
  'desktop: peta tidak lagi min-height 640px yang mendorong keluar viewport');
ok(map.includes('if(zoom>=17||window.__gobesMapNoCluster)') && map.includes('iconSize:[40,40],iconAnchor:[20,20]'),
  'desktop: klaster sampai zoom 16, ukuran 40px (bukan 48)');
ok(map.includes("zoom < 16") && map.includes("zoom < 17") &&
   map.includes('hide-customer-labels') && map.includes('hide-odp-labels'),
  'desktop: label ODP zoom>=16, pelanggan zoom>=17');
ok(map.includes('paddingTopLeft:[58,58], paddingBottomRight:[58,58]'),
  'desktop: Fit Peta menjauhi kontrol zoom/layer');
ok(map.includes('.leaflet-control-container .leaflet-top') && map.includes('z-index:1000'),
  'desktop: kontrol Leaflet di atas pane marker/klaster');
ok(!map.includes('autoPanPaddingTopLeft:[24,220]'), 'desktop: popup tidak didorong 220px lagi');

// --- Statis: mobile ---
ok(mobile.includes('class="top-controls is-collapsed"') && mobile.includes('id="btnPanelToggle"') &&
   mobile.includes('class="panel-body" id="panelBody"'),
  'mobile: panel atas default dilipat, bar cari tetap tampil');
ok(mobile.includes('.panel-body{max-height:min(38dvh,320px);overflow-y:auto'),
  'mobile: badan panel maks 38dvh scroll di dalam');
ok(mobile.includes("{ position: 'bottomleft' }") && !mobile.includes("{ position: 'topright' }"),
  'mobile: kontrol layer tidak lagi di bawah panel atas');
ok(mobile.includes('refreshClustersMobile') && mobile.includes('if (zoom >= 17)') &&
   mobile.includes('iconSize: [28, 28]') && !mobile.includes('iconSize: [60,'),
  'mobile: ada klaster, ikon marker 28px (bukan kotak 60px)');
ok(mobile.includes('hide-customer-labels') && mobile.includes('zoom < 17') &&
   mobile.includes('paddingTopLeft: [28, 92]'),
  'mobile: label bertingkat + fit menjauhi panel/kontrol');

// --- Fixture Chromium ---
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
    '/tmp/chromium',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/opt/meta-chromium/chrome'];
  return cands.find(c => c && fs.existsSync(c)) || null;
}
const ejs = loadEjs();
const chrome = findChrome();
if (!ejs || !chrome) {
  console.log('LEWATI visual: ' + (!ejs ? 'ejs tidak ada ' : '') + (!chrome ? 'chromium tidak ada' : ''));
  console.log('SEMUA LULUS (statis saja): ' + checks + ' pemeriksaan peta audit 080254');
  process.exit(0);
}

const customers = [];
for (let i = 0; i < 60; i++) {
  customers.push({
    id: i + 1, name: 'Pelanggan Uji ' + (i + 1), phone: '', pppoe_username: 'uji' + (i + 1),
    genieacs_tag: '', status: i % 9 === 0 ? 'suspended' : 'active', package_name: 'Paket Uji',
    odp_id: (i % 8) + 1, odp_name: 'ODP-UJI-' + ((i % 8) + 1), address: 'Alamat uji',
    lat: -7.7172 + (i % 10) * 0.0016, lng: 108.5028 + Math.floor(i / 10) * 0.0016,
    speed_down: 10000, speed_up: 10000, cable_path: null
  });
}
const odps = [];
for (let i = 0; i < 8; i++) {
  odps.push({
    id: i + 1, name: 'ODP-UJI-' + (i + 1), description: 'ODP uji', port_capacity: 16,
    used_count: 7, remaining_ports: 9, customer_count: 7, ap_count: 0, child_odp_count: 0,
    olt_name: '', pon_port: '', lat: -7.7156 + i * 0.0016, lng: 108.5044 + i * 0.0012
  });
}
const locals = {
  lang: 'id', title: 'Peta Jaringan', company: 'Gobes Net', msg: null,
  t: (k, d) => d, customers, odps, apItems: [], olts: [],
  settings: { office_lat: -7.71, office_lng: 108.51 },
  topology: { nodes: [], links: [], unconnected: [], counts: {}, hasUndo: false, slack: { percent: 10, meters: 20 } }
};

// Probe dijalankan di fixture saja (bukan kode produksi).
function probe(kind) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const rect = sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left),
      right: Math.round(b.right), width: Math.round(b.width), height: Math.round(b.height) };
  };
  const hit = sel => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const b = el.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!(at && el.contains(at));
  };
  const overlap = (a, b) => !!(a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom);
  (async () => {
    await wait(2200);
    const r = { kind, vw: innerWidth, vh: innerHeight, expand: /expand=1/.test(location.search) };
    r.map = rect('#map');
    r.clusters = document.querySelectorAll('.map-cluster').length;
    r.pins = document.querySelectorAll('.onu-marker-node,.odp-marker-node,.marker-node').length;
    r.labelsVisible = [...document.querySelectorAll('.onu-marker-label,.odp-marker-label,.marker-label-text')]
      .filter(el => getComputedStyle(el).display !== 'none').length;
    r.zoomHit = hit('.leaflet-control-zoom');
    r.layersHit = hit('.leaflet-control-layers');
    r.zoomRect = rect('.leaflet-control-zoom');
    r.layersRect = rect('.leaflet-control-layers');
    if (kind === 'desktop') {
      r.topoCollapsed = document.getElementById('topo-panel').classList.contains('is-collapsed');
      r.listCollapsed = document.getElementById('map-data-panel').classList.contains('list-collapsed');
      r.topo = rect('#topo-panel'); r.toolbar = rect('.map-toolbar'); r.stats = rect('.map-stats');
      const mw = document.querySelector('.mw');
      r.hOverflow = mw ? mw.scrollWidth > mw.clientWidth + 1 : false;
      document.getElementById('btn-toggle-topo-panel').click(); await wait(250);
      r.topoExpanded = rect('#topo-panel');
      const body = document.getElementById('topo-panel-body');
      r.topoBody = rect('#topo-panel-body');
      r.topoBodyScrollable = body.scrollHeight > body.clientHeight + 4;
      if (!r.expand) { document.getElementById('btn-toggle-topo-panel').click(); await wait(200); }
      r.topoAfter = rect('#topo-panel');
      document.getElementById('btn-toggle-map-list').click(); await wait(250);
      r.listExpanded = rect('#map-data-panel');
      document.getElementById('btn-toggle-map-list').click(); await wait(200);
      r.listCollapsedAfter = document.getElementById('map-data-panel').classList.contains('list-collapsed');
    } else {
      r.panelCollapsed = document.getElementById('topControls').classList.contains('is-collapsed');
      r.panel = rect('#topControls'); r.gps = rect('#btnGps'); r.search = rect('#searchInput');
      r.gpsOverlapsLayers = overlap(r.gps, r.layersRect);
      r.gpsOverlapsZoom = overlap(r.gps, r.zoomRect);
      document.getElementById('btnPanelToggle').click(); await wait(250);
      r.panelExpanded = rect('#topControls');
      if (!r.expand) { document.getElementById('btnPanelToggle').click(); await wait(200); }
      r.panelAfter = rect('#topControls');
    }
    if (/zoom=1/.test(location.search)) {
      if (kind === 'desktop') {
        document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
        document.getElementById('btn-connect-mode').click(); await wait(400);
        r.connectPins = document.querySelectorAll('.onu-marker-node,.odp-marker-node').length;
        r.connectClusters = document.querySelectorAll('.map-cluster').length;
        document.getElementById('btn-connect-mode').click(); await wait(300);
        document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
      }
      // flyTo klik klaster tidak beranimasi di virtual-time Chromium;
      // keadaan zoom 17 dibuktikan lewat tombol zoom Leaflet.
      const zoomIn = document.querySelector('.leaflet-control-zoom-in');
      if (zoomIn) { zoomIn.click(); await wait(700); zoomIn.click(); await wait(900); }
      r.zoomPins = document.querySelectorAll('.onu-marker-node,.odp-marker-node,.marker-node').length;
      r.zoomClusters = document.querySelectorAll('.map-cluster').length;
      r.zoomLabels = [...document.querySelectorAll('.onu-marker-label,.odp-marker-label,.marker-label-text')]
        .filter(el => getComputedStyle(el).display !== 'none').length;
    }
    const mw = document.querySelector('.mw');
    if (mw) mw.scrollTo(0, 0);
    window.scrollTo(0, 0);
    const pre = document.createElement('pre');
    pre.id = 'probe-result';
    pre.style.display = 'none';
    pre.textContent = JSON.stringify(r);
    document.body.appendChild(pre);
  })();
}

const outDir = process.env.PETA_AUDIT_OUT || path.join(os.tmpdir(), 'gobes-peta-audit-080254');
fs.mkdirSync(outDir, { recursive: true });

// Chromium lokal tidak bisa memuat CDN (proxy): Leaflet diunduh sekali via
// curl lalu di-inline ke fixture; tile Google diganti stub SVG lokal.
// Ini hanya fixture tes, file produksi tetap memakai CDN/tile aslinya.
const assetMemo = {};
function cachedAsset(name, url) {
  if (name in assetMemo) return assetMemo[name];
  const p = path.join(outDir, name);
  if (!fs.existsSync(p) || fs.statSync(p).size < 1000) {
    try { execFileSync('curl', ['-fsSL', '--max-time', '25', '-o', p, url],
      { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch (_) { assetMemo[name] = null; return null; }
  }
  assetMemo[name] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  return assetMemo[name];
}
function inlineAssets(html) {
  const tileSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">' +
    '<rect width="256" height="256" fill="#2e4634"/>' +
    '<path d="M0 180 L256 90 M60 256 L150 0 M0 40 L256 150" stroke="#8a8f6a" stroke-width="10" fill="none"/>' +
    '<path d="M0 180 L256 90 M60 256 L150 0" stroke="#d8d2a8" stroke-width="2" stroke-dasharray="10 8" fill="none"/>' +
    '<rect x="20" y="20" width="70" height="46" fill="#3d5c40"/><rect x="170" y="180" width="66" height="52" fill="#40543a"/></svg>';
  const tileUrl = 'data:image/svg+xml,' + encodeURIComponent(tileSvg);
  html = html.replace(/https:\/\/\{s\}\.google\.com\/vt\/lyrs=[ym]&x=\{x\}&y=\{y\}&z=\{z\}/g, tileUrl);
  html = html.replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>/g, '');
  html = html.replace(/<link rel="stylesheet" href="https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap-icons[^>]*>/g,
    '<style>.bi{display:inline-block;width:1em;height:1em}</style>');
  const leafletCss = cachedAsset('leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css');
  const leafletJs = cachedAsset('leaflet.js', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js');
  const editableJs = cachedAsset('leaflet-editable.js',
    'https://cdnjs.cloudflare.com/ajax/libs/Leaflet.Editable/1.2.0/Leaflet.Editable.js');
  if (leafletCss) html = html.replace(/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet[^>]*>/,
    '<style>' + leafletCss + '</style>');
  if (leafletJs) html = html.replace(/<script src="https:\/\/unpkg\.com\/leaflet[^>]*><\/script>/,
    '<script>' + leafletJs.replace(/<\/script/g, '<\\/script') + '</script>');
  if (editableJs) html = html.replace(/<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Leaflet\.Editable[^>]*><\/script>/,
    '<script>' + editableJs.replace(/<\/script/g, '<\\/script') + '</script>');
  else html = html.replace(/<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Leaflet\.Editable[^>]*><\/script>/, '');
  return html;
}

function fixture(kind) {
  const file = kind === 'desktop' ? 'views/admin/map.ejs' : 'views/admin/map_mobile.ejs';
  let source = read(file);
  if (kind === 'desktop') source = source.replace(/<%- include\('partials\/sidebar'[^%]*%>/, '');
  let html = ejs.render(source, locals, { filename: path.join(root, file) });
  if (kind === 'desktop') {
    html = html.replace(/<link rel="stylesheet" href="\/css\/admin\.css[^>]*>/,
      '<style>' + read('public/css/admin.css') + '</style>');
    // Sidebar stub selebar aslinya (240px) agar lebar konten desktop jujur.
    html = html.replace('<div class="mw">',
      '<aside class="sidebar"><div class="sb-brand"><div class="sb-name">Gobes Net</div></div></aside><div class="mw">');
  }
  // Fixture saja: animasi zoom Leaflet tidak berjalan di virtual-time.
  html = html.replace('scrollWheelZoom: false',
    'scrollWheelZoom: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false');
  html = html.replace("{ zoomControl: false }",
    "{ zoomControl: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false }");
  html = inlineAssets(html);
  html = html.replace('</body>',
    '<script>(' + probe.toString() + ')(' + JSON.stringify(kind) + ');</script></body>');
  const p = path.join(outDir, 'fixture-' + kind + '.html');
  fs.writeFileSync(p, html);
  return p;
}

function runChrome(kind, w, h, expand, shotName) {
  const file = fixture(kind);
  const url = 'file://' + file + (expand === 'zoom' ? '?zoom=1' : expand ? '?expand=1' : '');
  const base = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--window-size=' + w + ',' + h, '--virtual-time-budget=25000'];
  const dom = execFileSync(chrome, base.concat(['--dump-dom', url]),
    { encoding: 'utf8', timeout: 90000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = dom.match(/<pre id="probe-result"[^>]*>([^<]+)<\/pre>/);
  assert(m, 'probe ' + kind + ' ' + w + 'x' + h + ' tidak menghasilkan data');
  const r = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  const shot = path.join(outDir, shotName);
  execFileSync(chrome, base.concat(['--screenshot=' + shot, url]),
    { encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'] });
  assert(fs.existsSync(shot) && fs.statSync(shot).size > 5000, 'screenshot kosong: ' + shot);
  console.log('bukti ' + shotName + ':', JSON.stringify(r));
  return r;
}

// Desktop 1366x768: peta utuh di viewport pertama, panel ringkas.
{
  const r = runChrome('desktop', 1366, 768, false, 'peta-desktop-1366x768.png');
  ok(r.vw === 1366 && r.vh === 768, 'desktop viewport 1366x768');
  ok(r.topoCollapsed && r.listCollapsed, 'desktop panel topologi + daftar default dilipat');
  ok(r.topo.height <= 115, 'desktop panel topologi ringkas (' + r.topo.height + 'px <= 115)');
  ok(r.map.top < 430 && r.map.bottom <= r.vh + 2 && r.map.height >= 380,
    'desktop peta terlihat utuh: top ' + r.map.top + ' bottom ' + r.map.bottom + ' tinggi ' + r.map.height);
  ok(r.clusters >= 3 && r.pins <= 34,
    'desktop marker terklaster: ' + r.clusters + ' klaster, ' + r.pins + ' pin tunggal dari 68 titik');
  ok(r.labelsVisible === 0, 'desktop label nama tidak menutupi peta di zoom awal');
  ok(r.zoomHit && r.layersHit, 'desktop kontrol zoom/layer tidak tertutup marker/klaster');
  ok(r.topoExpanded.height <= r.vh * 0.58 && r.topoBody.height <= r.vh * 0.42 && r.topoBodyScrollable,
    'desktop panel dibuka: tinggi ' + r.topoExpanded.height + 'px, badan scroll di dalam');
  ok(r.topoAfter.height <= 115 && r.listExpanded.height > 100 && r.listCollapsedAfter,
    'desktop panel/daftar bisa dilipat lagi sesudah dibuka');
  ok(!r.hOverflow, 'desktop tidak ada overflow horizontal');
}
// Desktop dibuka (bukti visual panel tidak memenuhi viewport).
{
  const r = runChrome('desktop', 1366, 768, true, 'peta-desktop-1366x768-panel-dibuka.png');
  ok(r.topoAfter.height <= r.vh * 0.58, 'desktop panel dibuka tidak memenuhi viewport (' + r.topoAfter.height + 'px)');
}
// Peta desktop di HP 390x844.
{
  const r = runChrome('desktop', 390, 844, false, 'peta-desktop-hp-390x844.png');
  ok(r.topoCollapsed && r.topo.height <= 115, 'HP panel topologi ringkas (' + r.topo.height + 'px)');
  ok(r.map.height >= 330 && r.map.top < r.vh * 0.68,
    'HP peta terlihat: top ' + r.map.top + ' tinggi ' + r.map.height);
  ok(r.clusters >= 2 && r.labelsVisible === 0, 'HP marker terklaster, label tidak menutupi');
  ok(r.zoomHit && r.layersHit, 'HP kontrol zoom/layer tidak tertutup marker/klaster');
}
// Mobile 390x844.
{
  const r = runChrome('mobile', 390, 844, false, 'peta-mobile-390x844.png');
  ok(r.panelCollapsed && r.panel.height <= 86, 'mobile panel ringkas (' + r.panel.height + 'px <= 86)');
  ok(r.search.width > 150, 'mobile pencarian tetap tampil saat panel dilipat');
  ok(r.map.height >= r.vh - 2, 'mobile peta memenuhi layar di belakang panel ringkas');
  ok(r.clusters >= 3 && r.pins <= 34,
    'mobile marker terklaster: ' + r.clusters + ' klaster, ' + r.pins + ' pin tunggal dari 68 titik');
  ok(r.labelsVisible === 0, 'mobile label nama tidak menutupi peta di zoom awal');
  ok(r.zoomHit && r.layersHit && !r.gpsOverlapsLayers && !r.gpsOverlapsZoom,
    'mobile kontrol zoom/layer/GPS tidak saling menutupi');
  ok(r.panelExpanded.height <= r.vh * 0.5 && r.panelAfter.height <= 86,
    'mobile panel dibuka ' + r.panelExpanded.height + 'px lalu dilipat lagi ' + r.panelAfter.height + 'px');
}
{
  const r = runChrome('mobile', 390, 844, true, 'peta-mobile-390x844-panel-dibuka.png');
  ok(r.panelAfter.height <= r.vh * 0.5, 'mobile panel dibuka tidak memenuhi viewport (' + r.panelAfter.height + 'px)');
}

// Zoom dekat + mode sambung: marker per titik dan label kembali tampil.
{
  const r = runChrome('desktop', 1366, 768, 'zoom', 'peta-desktop-zoom17-mode-sambung.png');
  ok(r.connectPins >= 60 && r.connectClusters === 0,
    'desktop mode Sambungkan Kabel melepas klaster: ' + r.connectPins + ' pin bisa dipencet');
  ok(r.zoomPins >= 20 && r.zoomLabels > 0,
    'desktop zoom 17: ' + r.zoomPins + ' pin, ' + r.zoomLabels + ' label tampil');
}
{
  const r = runChrome('mobile', 390, 844, 'zoom', 'peta-mobile-zoom17.png');
  ok(r.zoomPins >= 20 && r.zoomLabels > 0,
    'mobile zoom 17: ' + r.zoomPins + ' pin, ' + r.zoomLabels + ' label tampil');
}

console.log('Screenshot: ' + outDir);
console.log('SEMUA LULUS: ' + checks + ' pemeriksaan peta audit 080254');
