'use strict';
/* Audit 080254 Peta Voucher: panel memenuhi viewport + marker menutupi,
 * sama seperti map.ejs yang sudah diperbaiki.
 * Statis + fixture Chromium (desktop 1366x768, HP 390x844).
 * Titik AP/OLT sengaja kosong (skip Imam, tidak dikarang): AP fixture
 * tanpa koordinat, topology.nodes kosong. Data bertitik hanya ODP +
 * pelanggan uji. Screenshot + fixture ke PETA_VOUCHER_AUDIT_OUT atau
 * /tmp/gobes-peta-voucher-audit-080254. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; console.log('ok -', m); };
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const view = read('views/admin/ap_voucher.ejs');

// --- Statis ---
ok(view.includes('class="topo-panel is-collapsed"') && view.includes('id="btn-toggle-topo-panel"') &&
   view.includes('aria-expanded="false" aria-controls="topo-panel-body"'),
  'panel topologi/layer default dilipat, tombol buka/tutup ber-aria');
ok(view.includes('.topo-panel-body{padding:0 8px 8px;max-height:min(38dvh,360px);overflow-y:auto'),
  'badan panel maks 38dvh scroll di dalam, tidak memenuhi viewport');
ok(view.includes('<details class="ap-help">') && !view.includes('<details class="ap-help" open'),
  'kartu Cara pakai default dilipat, isi tetap ada');
ok(view.includes('Cara pakai') && view.includes('gobes.net.wifi.id') && view.includes('VLAN Voucher 200'),
  'isi Cara pakai/preset tidak dihilangkan');
ok(view.includes('class="ap-map-layout list-collapsed"') &&
   view.includes('⌄ Tampil Daftar ODP/AP') && view.includes('id="btn-toggle-map-list"'),
  'daftar samping ODP/AP default dilipat, peta selebar penuh');
ok(view.includes('#ap-map{height:clamp(400px,calc(100dvh - 330px),720px);min-height:0'),
  'peta tidak lagi min-height 640px yang mendorong keluar viewport');
ok(view.includes('if(zoom>=17||connectMode||cableEditMode)') &&
   view.includes('iconSize:[40,40],iconAnchor:[20,20]'),
  'klaster sampai zoom 16 (lepas di Sambungkan/Edit Kabel), ukuran 40px bukan 48');
ok(view.includes('syncLabelVisibility') && view.includes('zoom<16') && view.includes('zoom<17') &&
   view.includes('hide-odp-labels') && view.includes('hide-ap-labels') &&
   view.includes('hide-customer-labels'),
  'label bertingkat: ODP zoom>=16, AP/pelanggan zoom>=17');
ok(view.includes('paddingTopLeft:[58,58],paddingBottomRight:[58,58]'),
  'Fit Peta menjauhi kontrol zoom/layer');
ok(view.includes('#ap-map .leaflet-control-container .leaflet-top') && view.includes('z-index:1000'),
  'kontrol Leaflet di atas pane marker/klaster');
ok(view.includes('autoPanPaddingTopLeft:[16,16],autoPanPaddingBottomRight:[16,16]') &&
   !view.includes('autoPanPaddingTopLeft:[24,220]'),
  'popup autoPan [16,16], tidak didorong 220px lagi');
{
  const iBody = view.indexOf('id="topo-panel-body"');
  const iCheck = view.indexOf('id="mapping-checklist"');
  const iNote = view.indexOf('id="map-pick-note"');
  const iCancel = view.indexOf('id="btn-cancel-pick"');
  const iLayout = view.indexOf('id="ap-map-layout"');
  ok(iBody > 0 && iBody < iCheck && iCheck < iNote && iNote < iCancel && iCancel < iLayout,
    'catatan pilih titik + tombol Batal di luar badan panel (tetap terlihat saat panel dilipat)');
}
ok(view.includes('Tambah Server/OLT') && view.includes('btn-connect-mode') &&
   view.includes('btn-edit-cable') && view.includes('Sambungkan Banyak ODP'),
  'fitur topologi tidak dikurangi (Server/OLT, sambung, edit kabel, bulk)');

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
  console.log('SEMUA LULUS (statis saja): ' + checks + ' pemeriksaan peta voucher audit 080254');
  process.exit(0);
}

// AP fixture TANPA titik (skip, tidak dikarang); OLT tidak ada titiknya.
const apItems = [];
for (let i = 0; i < 12; i++) {
  apItems.push({
    profileId: null, secretName: 'AP-UJI-' + (i + 1), locationName: '', profileName: '',
    status: i < 8 ? 'online' : (i < 11 ? 'offline' : 'disabled'), configured: false,
    apMode: 'voucher', apModeLabel: 'Voucher saja',
    ssidPppoe: '', ssidVoucher: '', vlanPppoe: null, vlanVoucher: null,
    sellerName: null, sellerActive: null, sellerAgentId: null,
    odpId: null, odpName: null, odpDistanceMeters: null,
    odpCapacity: null, odpUsed: null, odpRemaining: null,
    latitude: null, longitude: null, offlineDuration: null, traffic: null,
    voucherUsersOnline: null, sales: null, salesNote: '', voucherUsersNote: '', notes: ''
  });
}
const odps = [];
for (let i = 0; i < 48; i++) {
  odps.push({
    id: i + 1, name: 'ODP-UJI-' + (i + 1), description: 'ODP uji', port_capacity: 16,
    used_count: 7, remaining_ports: 9, customer_count: 7, ap_count: 0, child_odp_count: 0,
    olt_id: null, olt_name: '', pon_port: '', cable_length_m: null, photo_path: null,
    lat: -7.7172 + (i % 8) * 0.0016, lng: 108.5028 + Math.floor(i / 8) * 0.0016
  });
}
const mapCustomers = [];
for (let i = 0; i < 60; i++) {
  mapCustomers.push({
    id: i + 1, name: 'Pelanggan Uji ' + (i + 1),
    status: i % 9 === 0 ? 'suspended' : 'active',
    lat: -7.7172 + (i % 10) * 0.0016, lng: 108.5028 + Math.floor(i / 10) * 0.0016,
    odpId: (i % 8) + 1, odpName: 'ODP-UJI-' + ((i % 8) + 1),
    pppoeUsername: 'uji' + (i + 1), rxPower: null
  });
}
const locals = {
  lang: 'id', title: 'Peta Voucher', company: 'Gobes Net', msg: null,
  summary: { available: true, online: 8, offline: 3, disabled: 1, enabled: 11, total: 12, routerKey: 'uji', items: apItems },
  categories: {
    billingCustomers: { active: 60, suspended: 2 },
    voucherUsersOnline: 20, voucherSessionsOnline: 21,
    pppoeSecrets: { online: 68, offline: 5, disabled: 1, enabled: 73, total: 74 }
  },
  odps, olts: [], sellers: [], mapCustomers,
  topology: { nodes: [], links: [], unconnected: [], counts: {}, hasUndo: false, slack: { percent: 10, meters: 20 } }
};

// Probe dijalankan di fixture saja (bukan kode produksi).
function probe() {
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
  const visibleLabels = () => [...document.querySelectorAll('.ap-marker-label')]
    .filter(el => getComputedStyle(el).display !== 'none').length;
  (async () => {
    await wait(2200);
    const r = { vw: innerWidth, vh: innerHeight, expand: /expand=1/.test(location.search) };
    r.map = rect('#ap-map');
    r.panel = rect('#topo-panel');
    r.help = rect('.ap-help');
    r.stats = rect('.ap-grid');
    r.panelCollapsed = document.getElementById('topo-panel').classList.contains('is-collapsed');
    r.listCollapsed = document.getElementById('ap-map-layout').classList.contains('list-collapsed');
    r.helpOpen = document.querySelector('.ap-help').open;
    r.sideDisplay = getComputedStyle(document.querySelector('.ap-side')).display;
    r.clusters = document.querySelectorAll('.map-cluster').length;
    r.pins = document.querySelectorAll('.ap-marker,.ap-marker-customer').length;
    r.labelsVisible = visibleLabels();
    r.zoomHit = hit('.leaflet-control-zoom');
    r.layersHit = hit('.leaflet-control-layers');
    const mw = document.querySelector('.mw');
    r.hOverflow = mw ? mw.scrollWidth > mw.clientWidth + 1 : false;
    // Buka panel: badan harus scroll di dalam, panel tidak memenuhi viewport.
    document.getElementById('btn-toggle-topo-panel').click(); await wait(250);
    r.panelExpanded = rect('#topo-panel');
    const body = document.getElementById('topo-panel-body');
    r.panelBody = rect('#topo-panel-body');
    r.panelBodyScrollable = body.scrollHeight > body.clientHeight + 4;
    if (!r.expand) { document.getElementById('btn-toggle-topo-panel').click(); await wait(200); }
    r.panelAfter = rect('#topo-panel');
    // Daftar samping bisa dibuka lalu dilipat lagi.
    document.getElementById('btn-toggle-map-list').click(); await wait(250);
    r.sideExpanded = rect('.ap-side');
    r.sideDisplayExpanded = getComputedStyle(document.querySelector('.ap-side')).display;
    document.getElementById('btn-toggle-map-list').click(); await wait(200);
    r.listCollapsedAfter = document.getElementById('ap-map-layout').classList.contains('list-collapsed');
    if (/zoom=1/.test(location.search)) {
      // Layer pelanggan dinyalakan + mode Sambungkan melepas klaster.
      document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
      document.getElementById('toggle-customer').click(); await wait(300);
      document.getElementById('btn-connect-mode').click(); await wait(400);
      document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
      r.connectPins = document.querySelectorAll('.ap-marker,.ap-marker-customer').length;
      r.connectClusters = document.querySelectorAll('.map-cluster').length;
      document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
      document.getElementById('btn-connect-mode').click(); await wait(300);
      document.getElementById('btn-toggle-topo-panel').click(); await wait(200);
      // flyTo klik klaster tidak beranimasi di virtual-time Chromium;
      // keadaan zoom 17 dibuktikan lewat tombol zoom Leaflet.
      const zoomIn = document.querySelector('.leaflet-control-zoom-in');
      if (zoomIn) { zoomIn.click(); await wait(700); zoomIn.click(); await wait(700); zoomIn.click(); await wait(900); }
      r.zoomPins = document.querySelectorAll('.ap-marker,.ap-marker-customer').length;
      r.zoomClusters = document.querySelectorAll('.map-cluster').length;
      r.zoomLabels = visibleLabels();
    }
    if (mw) mw.scrollTo(0, 0);
    window.scrollTo(0, 0);
    const pre = document.createElement('pre');
    pre.id = 'probe-result';
    pre.style.display = 'none';
    pre.textContent = JSON.stringify(r);
    document.body.appendChild(pre);
  })();
}

const outDir = process.env.PETA_VOUCHER_AUDIT_OUT || path.join(os.tmpdir(), 'gobes-peta-voucher-audit-080254');
fs.mkdirSync(outDir, { recursive: true });

// Chromium lokal tidak bisa memuat CDN (proxy): Leaflet diunduh sekali via
// curl lalu di-inline ke fixture; tile diganti stub SVG lokal.
// Ini hanya fixture tes, file produksi tetap memakai CDN/tile aslinya.
const assetMemo = {};
function cachedAsset(name, url) {
  if (name in assetMemo) return assetMemo[name];
  const dirs = [outDir, path.join(os.tmpdir(), 'gobes-peta-audit-080254')];
  for (const d of dirs) {
    const p = path.join(d, name);
    if (fs.existsSync(p) && fs.statSync(p).size > 1000) {
      assetMemo[name] = fs.readFileSync(p, 'utf8');
      return assetMemo[name];
    }
  }
  const p = path.join(outDir, name);
  try { execFileSync('curl', ['-fsSL', '--max-time', '25', '-o', p, url],
    { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (_) { assetMemo[name] = null; return null; }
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
  html = html.replace(/https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/\{z\}\/\{y\}\/\{x\}/g, tileUrl);
  html = html.replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>/g, '');
  html = html.replace(/<link rel="stylesheet" href="https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap-icons[^>]*>/g,
    '<style>.bi{display:inline-block;width:1em;height:1em}</style>');
  const leafletCss = cachedAsset('leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css');
  const leafletJs = cachedAsset('leaflet.js', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js');
  if (leafletCss) html = html.replace(/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet[^>]*>/,
    '<style>' + leafletCss + '</style>');
  if (leafletJs) html = html.replace(/<script src="https:\/\/unpkg\.com\/leaflet[^>]*><\/script>/,
    '<script>' + leafletJs.replace(/<\/script/g, '<\\/script') + '</script>');
  return html;
}

function fixture() {
  let source = read('views/admin/ap_voucher.ejs');
  source = source.replace(/<%- include\('partials\/sidebar'[^%]*%>/, '');
  let html = ejs.render(source, locals, { filename: path.join(root, 'views/admin/ap_voucher.ejs') });
  html = html.replace(/<link rel="stylesheet" href="\/css\/admin\.css[^>]*>/,
    '<style>' + read('public/css/admin.css') + '</style>');
  // Sidebar stub selebar aslinya (240px) agar lebar konten desktop jujur.
  html = html.replace('<div class="mw">',
    '<aside class="sidebar"><div class="sb-brand"><div class="sb-name">Gobes Net</div></div></aside><div class="mw">');
  // Fixture saja: animasi zoom Leaflet tidak berjalan di virtual-time.
  html = html.replace('scrollWheelZoom:false',
    'scrollWheelZoom:false,zoomAnimation:false,fadeAnimation:false,markerZoomAnimation:false');
  html = inlineAssets(html);
  html = html.replace('</body>', '<script>(' + probe.toString() + ')();</script></body>');
  const p = path.join(outDir, 'fixture-ap-voucher.html');
  fs.writeFileSync(p, html);
  return p;
}

function runChrome(w, h, mode, shotName) {
  const file = fixture();
  const url = 'file://' + file + (mode === 'zoom' ? '?zoom=1' : mode ? '?expand=1' : '');
  const base = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--window-size=' + w + ',' + h, '--virtual-time-budget=25000'];
  const dom = execFileSync(chrome, base.concat(['--dump-dom', url]),
    { encoding: 'utf8', timeout: 90000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = dom.match(/<pre id="probe-result"[^>]*>([^<]+)<\/pre>/);
  assert(m, 'probe ' + w + 'x' + h + ' tidak menghasilkan data');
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
  const r = runChrome(1366, 768, false, 'peta-voucher-desktop-1366x768.png');
  ok(r.vw === 1366 && r.vh === 768, 'desktop viewport 1366x768');
  ok(r.panelCollapsed && r.listCollapsed && !r.helpOpen && r.sideDisplay === 'none',
    'desktop panel + daftar samping + Cara pakai default dilipat');
  ok(r.panel.height <= 115, 'desktop panel ringkas (' + r.panel.height + 'px <= 115)');
  // Statistik <=100: kartu AP kini memuat baris umur status AP
  // (audit 084814), peta tetap utuh di viewport (cek berikutnya).
  ok(r.help.height <= 62 && r.stats.height <= 100,
    'desktop Cara pakai ' + r.help.height + 'px, statistik ' + r.stats.height + 'px ringkas');
  ok(r.map.top < 430 && r.map.bottom <= r.vh + 2 && r.map.height >= 380,
    'desktop peta terlihat utuh: top ' + r.map.top + ' bottom ' + r.map.bottom + ' tinggi ' + r.map.height);
  ok(r.clusters >= 3 && r.pins <= 24,
    'desktop marker terklaster: ' + r.clusters + ' klaster, ' + r.pins + ' pin tunggal dari 48 ODP');
  ok(r.labelsVisible === 0, 'desktop label nama tidak menutupi peta di zoom awal');
  ok(r.zoomHit && r.layersHit, 'desktop kontrol zoom/layer tidak tertutup marker/klaster');
  ok(r.panelExpanded.height <= r.vh * 0.58 && r.panelBody.height <= r.vh * 0.42 && r.panelBodyScrollable,
    'desktop panel dibuka: tinggi ' + r.panelExpanded.height + 'px, badan scroll di dalam');
  ok(r.panelAfter.height <= 115 && r.sideExpanded.height > 100 &&
     r.sideDisplayExpanded !== 'none' && r.listCollapsedAfter,
    'desktop panel/daftar bisa dilipat lagi sesudah dibuka');
  ok(!r.hOverflow, 'desktop tidak ada overflow horizontal');
}
// Desktop panel dibuka (bukti visual tidak memenuhi viewport).
{
  const r = runChrome(1366, 768, true, 'peta-voucher-desktop-1366x768-panel-dibuka.png');
  ok(r.panelAfter.height <= r.vh * 0.58,
    'desktop panel dibuka tidak memenuhi viewport (' + r.panelAfter.height + 'px)');
}
// HP 390x844.
{
  const r = runChrome(390, 844, false, 'peta-voucher-hp-390x844.png');
  ok(r.vw === 390 && r.vh === 844, 'HP viewport 390x844');
  ok(r.panelCollapsed && r.listCollapsed && !r.helpOpen,
    'HP panel + daftar + Cara pakai default dilipat');
  ok(r.panel.height <= 130, 'HP panel ringkas (' + r.panel.height + 'px <= 130)');
  ok(r.map.height >= 330 && r.map.top < r.vh * 0.62 && r.map.bottom <= r.vh + 2,
    'HP peta terlihat utuh: top ' + r.map.top + ' bottom ' + r.map.bottom + ' tinggi ' + r.map.height);
  ok(r.clusters >= 2 && r.pins <= 24 && r.labelsVisible === 0,
    'HP marker terklaster (' + r.clusters + ' klaster, ' + r.pins + ' pin), label tidak menutupi');
  ok(r.zoomHit && r.layersHit, 'HP kontrol zoom/layer tidak tertutup marker/klaster');
  ok(r.panelBody.height <= r.vh * 0.38 + 2 && r.panelBodyScrollable &&
     r.panelExpanded.height <= r.vh * 0.58 && r.panelAfter.height <= 130,
    'HP panel dibuka ' + r.panelExpanded.height + 'px (badan ' + r.panelBody.height +
    'px scroll di dalam) lalu dilipat lagi ' + r.panelAfter.height + 'px');
  ok(!r.hOverflow, 'HP tidak ada overflow horizontal');
}
{
  const r = runChrome(390, 844, true, 'peta-voucher-hp-390x844-panel-dibuka.png');
  ok(r.panelAfter.height <= r.vh * 0.58,
    'HP panel dibuka tidak memenuhi viewport (' + r.panelAfter.height + 'px)');
}
// Zoom dekat + mode sambung: marker per titik dan label kembali tampil.
{
  const r = runChrome(1366, 768, 'zoom', 'peta-voucher-desktop-zoom17-mode-sambung.png');
  ok(r.connectPins >= 100 && r.connectClusters === 0,
    'desktop mode Sambungkan Kabel melepas klaster: ' + r.connectPins + ' pin bisa dipencet');
  ok(r.zoomPins >= 20 && r.zoomLabels > 0,
    'desktop zoom dekat: ' + r.zoomPins + ' pin, ' + r.zoomLabels + ' label tampil');
}
{
  const r = runChrome(390, 844, 'zoom', 'peta-voucher-hp-zoom17.png');
  ok(r.connectPins >= 100 && r.connectClusters === 0,
    'HP mode Sambungkan Kabel melepas klaster: ' + r.connectPins + ' pin bisa dipencet');
  ok(r.zoomPins >= 20 && r.zoomLabels > 0,
    'HP zoom dekat: ' + r.zoomPins + ' pin, ' + r.zoomLabels + ' label tampil');
}

console.log('Screenshot: ' + outDir);
console.log('SEMUA LULUS: ' + checks + ' pemeriksaan peta voucher audit 080254');
