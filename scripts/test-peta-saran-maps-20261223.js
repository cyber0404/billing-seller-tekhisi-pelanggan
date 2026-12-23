'use strict';
/**
 * Saran maps.gobes.my.id untuk peta web saja (Peta PPPoE, Peta
 * Voucher, peta mobile): fullscreen, panel collapse, cluster angka,
 * klik nama flyTo+highlight, popup ringkas status/IP/ping/SSID/
 * kabel/traffic (Detail dulu, Edit terpisah), basemap
 * Gelap/Hybrid/Clean, toggle label/kabel/animasi berlabel jelas,
 * ringkasan Aktif/Offline/Isolir, cari nama/IP/koordinat, filter
 * menyaring marker+daftar, garis drop/backbone beda warna, ODP
 * kapasitas core, hotspot aktif+riwayat gangguan dari peta, tombol
 * Rute Google Maps, lokasi saya, legenda, zoom +/-, marker AP
 * jumlah user aktif. Larangan: klik marker langsung edit, singkatan
 * tanpa label, autofill cari, password polos, kick/hapus tanpa
 * konfirmasi. Fixture Chromium lokal (Leaflet/fetch/GPS distub);
 * tidak menyentuh pembayaran/WA/MikroTik/live. Titik fixture hanya
 * untuk tes, bukan titik AP/OLT asli.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; console.log('ok -', m); };

const map = read('views/admin/map.ejs');
const ap = read('views/admin/ap_voucher.ejs');
const mobile = read('views/admin/map_mobile.ejs');
const portal = read('routes/adminPortal.js');
const apSvc = read('services/apVoucherService.js');

// ─── Statis bersama ───────────────────────────────────────────
for (const [name, src] of [['Peta PPPoE', map], ['Peta Voucher', ap], ['Peta mobile', mobile]]) {
  ok(src.includes("'Gelap'") || src.includes('"Gelap"'), name + ': basemap Gelap');
  ok(src.includes('Hybrid (Satelit + Label)'), name + ': basemap Hybrid berlabel');
  ok(src.includes('Clean (Jalan Bersih)'), name + ': basemap Clean berlabel');
  ok(src.includes('Legenda Peta'), name + ': legenda di dalam peta');
  ok(src.includes('Lokasi Saya'), name + ': tombol Lokasi Saya berlabel');
  ok(src.includes('Rute Google Maps'), name + ': tombol Rute Google Maps');
  ok(src.includes('Kabel Backbone') && src.includes('Kabel Drop'),
    name + ': garis backbone/drop dibedakan + berlabel');
  ok(src.includes('Kapasitas core/port') || src.includes('Kapasitas Core/Port'),
    name + ': ODP kapasitas core/port berlabel');
  ok(src.includes('autocomplete="off"'), name + ': cari tanpa autofill browser');
  ok(!/password/i.test(src.replace(/password polos/g, '')),
    name + ': tidak ada password di permukaan peta');
  ok(!/kick/i.test(src), name + ': tidak ada kick dari peta');
  ok(src.includes('Perbesar peta') && src.includes('Perkecil peta'),
    name + ': zoom +/- berlabel jelas');
}
ok(map.includes('Animasi Aliran Kabel') && ap.includes('Animasi Aliran Kabel') &&
   mobile.includes('Animasi Kabel: ON'), 'toggle animasi kabel berlabel jelas');
ok(map.includes('Layer Kabel (Backbone + Drop)') &&
   ap.includes('Layer Kabel (Backbone + Drop)') &&
   mobile.includes('Kabel: ON'), 'toggle kabel berlabel jelas');
ok(map.includes('Label: zoom dekat') && ap.includes('Label: zoom dekat') &&
   mobile.includes('Label: zoom dekat'), 'toggle label nama berlabel jelas');
ok(map.includes('btn-map-fullscreen') && ap.includes('btn-map-fullscreen') &&
   mobile.includes('pillFullscreenMobile'), 'fullscreen ketiga peta');
ok(map.includes('btn-toggle-map-list') && ap.includes('btn-toggle-map-list') &&
   mobile.includes('btnPanelToggle'), 'panel daftar collapse ketiga peta');
ok(map.includes('map-cluster') && ap.includes('map-cluster') &&
   mobile.includes('map-cluster'), 'cluster angka ketiga peta');
ok(map.includes('Riwayat gangguan') && ap.includes('Riwayat gangguan'),
  'riwayat gangguan AP di popup/kartu peta');
ok(map.includes('User hotspot aktif di AP ini') &&
   ap.includes('User hotspot aktif di AP ini'),
  'hotspot aktif per AP tampil jujur (angka atau belum bisa dipetakan)');
ok(ap.includes('ap-user-badge') && map.includes('ap-user-badge'),
  'marker AP badge jumlah user aktif');
ok(apSvc.includes('function outageHistory') &&
   apSvc.includes("type IN ('ap_voucher_offline','ap_voucher_online')"),
  'riwayat gangguan dibaca dari notifikasi tercatat, bukan karangan');
ok(portal.includes('attachOutageHistory(apSummary)') &&
   portal.includes('attachOutageHistory(summary)'),
  'route peta melampirkan riwayat gangguan ke popup');
ok(map.includes('Detail Pelanggan') && map.includes('Edit Pelanggan'),
  'popup pelanggan: Detail dulu, Edit tombol terpisah');
ok(!map.includes('Gambar Jalur</button>') || map.includes('Edit Jalur Kabel'),
  'edit jalur kabel berlabel Edit, bukan aksi utama popup');
// Hapus selalu konfirmasi.
for (const [name, src] of [['Peta PPPoE', map], ['Peta Voucher', ap]]) {
  const deletes = src.match(/data-(?:delete|disconnect)-[a-z]+/g) || [];
  ok(deletes.length > 0 && src.includes('confirm('),
    name + ': hapus/putus sambungan memakai konfirmasi');
}

// ─── Render + fixture Chromium ────────────────────────────────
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
  console.log('LEWATI fixture: ' + (!ejs ? 'ejs tidak ada ' : '') + (!chrome ? 'chromium tidak ada' : ''));
  console.log(`test-peta-saran-maps-20261223: ${checks} pemeriksaan lulus (statis)`);
  process.exit(0);
}
const strip = s => s
  .replace(/<%- include\('partials\/sidebar'[^%]*%>/, '')
  .replace(/<%- include\('partials\/app_map_bridge'[^%]*%>/, '');
const t = (k, d) => d;

const customers = [
  { id: 1, name: 'Pelanggan Aktif Uji', phone: '081200000001', pppoe_username: 'uji-aktif',
    genieacs_tag: 'TAG1', address: 'Jl Uji 1', area: 'Uji', status: 'active',
    package_name: '10M', odp_id: 1, odp_name: 'ODP-UJI-1', lat: -7.7000, lng: 108.5000,
    pppoeOnline: true, cable_path: '', speed_down: 10000, speed_up: 10000,
    static_ip: '10.10.0.11', pppoe_remote_address: '', wifi_ssid: 'WiFi-Uji' },
  { id: 2, name: 'Pelanggan Isolir Uji', phone: '', pppoe_username: 'uji-isolir',
    genieacs_tag: '', address: 'Jl Uji 2', area: 'Uji', status: 'suspended',
    package_name: '10M', odp_id: 1, odp_name: 'ODP-UJI-1', lat: -7.7004, lng: 108.5004,
    pppoeOnline: false, cable_path: '', speed_down: 10000, speed_up: 10000,
    static_ip: '10.10.0.12', pppoe_remote_address: '', wifi_ssid: '' },
  { id: 3, name: 'Pelanggan Tanpa Titik', phone: '', pppoe_username: 'uji-notitik',
    genieacs_tag: '', address: '', area: '', status: 'active', package_name: '10M',
    odp_id: null, odp_name: null, lat: null, lng: null, pppoeOnline: null,
    cable_path: '', speed_down: 10000, speed_up: 10000, static_ip: '', wifi_ssid: '' }
];
const odps = [
  { id: 1, name: 'ODP-UJI-1', description: 'ODP fixture', lat: -7.7010, lng: 108.5010,
    used_count: 3, port_capacity: 8, remaining_ports: 5, customer_count: 2,
    ap_count: 1, child_odp_count: 1, olt_name: 'OLT Uji', pon_port: 'PON 1',
    parent_type: '', parent_id: null },
  { id: 2, name: 'ODP-UJI-2', description: '', lat: -7.7020, lng: 108.5020,
    used_count: 8, port_capacity: 8, remaining_ports: 0, customer_count: 0,
    ap_count: 1, child_odp_count: 0, olt_name: 'OLT Uji', pon_port: 'PON 1',
    parent_type: 'odp', parent_id: 1 }
];
const outage = [{ type: 'ap_voucher_offline', label: 'Offline (gangguan)',
  title: 'AP offline fixture', at: Date.now() - 3600000 },
  { type: 'ap_voucher_online', label: 'Pulih (online lagi)',
    title: 'AP pulih fixture', at: Date.now() - 1800000 }];
const apItems = [
  { profileId: 9, name: 'AP Warung Uji', secret: 'ap-uji-1', status: 'online',
    hasActiveSession: true, lat: -7.7008, lng: 108.5008, seller: 'Seller Uji',
    sellerActive: true, mode: 'Campuran PPPoE+Voucher', ssidPppoe: 'WiFi Warung',
    ssidVoucher: 'gobes.net.wifi.id', vlanPppoe: 100, vlanVoucher: 200,
    odpId: 1, odpName: 'ODP-UJI-1', address: '10.20.0.9', uptime: '1d',
    voucherUsersOnline: 7, voucherUsersNote: '', offlineDuration: null,
    offlineSinceTs: null, lastSeenTs: Date.now(), outageHistory: outage,
    trafficLabel: '↓ 5,00 Mbps / ↑ 1,00 Mbps' },
  { profileId: 10, name: 'AP Mati Uji', secret: 'ap-uji-2', status: 'offline',
    hasActiveSession: false, lat: -7.7030, lng: 108.5030, seller: null,
    sellerActive: null, mode: 'Voucher saja', ssidPppoe: null,
    ssidVoucher: 'gobes.net.wifi.id', vlanPppoe: null, vlanVoucher: 200,
    odpId: 2, odpName: 'ODP-UJI-2', address: null, uptime: null,
    voucherUsersOnline: null, voucherUsersNote: 'belum bisa dipetakan',
    offlineDuration: '2 jam', offlineSinceTs: Date.now() - 7200000,
    lastSeenTs: Date.now() - 7200000, outageHistory: outage, trafficLabel: null }
];
const topo = {
  nodes: [
    { id: 1, node_type: 'server', name: 'Server Uji', lat: -7.6990, lng: 108.4990, contents: 'fixture' },
    { id: 2, node_type: 'olt', name: 'OLT Uji', olt_id: 1, lat: -7.6995, lng: 108.4995, contents: '' }
  ],
  links: [
    { id: 'odp:1', childType: 'odp', childId: 1, childName: 'ODP-UJI-1', parentType: 'node',
      parentId: 2, parentName: 'OLT Uji', vlans: [100, 200], status: 'online',
      rootConnected: true, serverConnected: true, rootName: 'Server Uji',
      points: [[-7.6995, 108.4995], [-7.7010, 108.5010]], bends: [], distanceMeters: 220 },
    { id: 'customer:1', childType: 'customer', childId: 1, childName: 'Pelanggan Aktif Uji',
      parentType: 'odp', parentId: 1, parentName: 'ODP-UJI-1', vlans: [100], status: 'active',
      rootConnected: true, serverConnected: true, rootName: 'Server Uji',
      points: [[-7.7010, 108.5010], [-7.7000, 108.5000]], bends: [], distanceMeters: 150 },
    { id: 'ap:9', childType: 'ap', childId: 9, childName: 'AP Warung Uji',
      parentType: 'odp', parentId: 1, parentName: 'ODP-UJI-1', vlans: [100, 200], status: 'online',
      rootConnected: true, serverConnected: true, rootName: 'Server Uji',
      points: [[-7.7010, 108.5010], [-7.7008, 108.5008]], bends: [], distanceMeters: 35 }
  ],
  unconnected: [], counts: { odpRootConnected: 1, infraUnconnected: 0 },
  odpRootConnected: { 1: true, 2: false }, nodeRootConnected: { 1: true, 2: true },
  hasUndo: false, slack: { percent: 10, meters: 20 }
};

const mapHtml = ejs.render(strip(map), {
  lang: 'id', title: 'Peta PPPoE', company: 'Gobes Net', customers, odps, apItems,
  apStatusAt: Date.now(), topology: topo, olts: [{ id: 1, name: 'OLT Uji' }],
  msg: null, settings: { office_lat: '', office_lng: '' }, t
}, { filename: path.join(root, 'views/admin/map.ejs') });

const apSummaryItems = apItems.map(a => ({
  profileId: a.profileId, secretName: a.secret, displayName: a.name, locationName: a.name,
  profileName: 'voucher', status: a.status, hasActiveSession: a.hasActiveSession,
  apMode: a.profileId === 9 ? 'mixed' : 'voucher', apModeLabel: a.mode,
  ssidPppoe: a.ssidPppoe, ssidVoucher: a.ssidVoucher, vlanPppoe: a.vlanPppoe,
  vlanVoucher: a.vlanVoucher, sellerName: a.seller, sellerAgentId: a.seller ? 1 : null,
  sellerActive: a.sellerActive, odpId: a.odpId, odpName: a.odpName,
  odpDistanceMeters: 35, odpCapacity: 8, odpUsed: 3, odpRemaining: 5,
  latitude: a.lat, longitude: a.lng, configured: true, cablePath: '',
  address: a.address, uptime: a.uptime, voucherUsersOnline: a.voucherUsersOnline,
  voucherUsersNote: a.voucherUsersNote, offlineDuration: a.offlineDuration,
  offlineSinceTs: a.offlineSinceTs, lastSeenTs: a.lastSeenTs,
  outageHistory: a.outageHistory,
  traffic: a.trafficLabel ? { downloadBps: 5000000, uploadBps: 1000000, interface: '<pppoe-ap>' } : null,
  sales: null, salesNote: '', notes: null
}));
const apHtml = ejs.render(strip(ap), {
  lang: 'id', company: 'Gobes Net',
  summary: { available: true, routerKey: 1, total: 2, enabled: 2, online: 1,
    offline: 1, disabled: 0, disabledWithSession: 0, items: apSummaryItems },
  categories: { billingCustomers: { active: 2, suspended: 1 },
    voucherUsersOnline: 7, voucherSessionsOnline: 9 },
  topology: topo, sellers: [{ id: 1, name: 'Seller Uji', is_active: 1 }],
  odps: odps.map(o => ({ ...o, olt_id: 1, cable_length_m: null, photo_path: null })),
  mapCustomers: customers.filter(c => c.lat).map(c => ({ id: c.id, name: c.name,
    status: c.status, pppoeOnline: c.pppoeOnline, lat: c.lat, lng: c.lng,
    odpId: c.odp_id, odpName: c.odp_name, pppoeUsername: c.pppoe_username,
    rxPower: -20, onuDistanceM: 500 })),
  olts: [{ id: 1, name: 'OLT Uji' }], msg: null, t
}, { filename: path.join(root, 'views/admin/ap_voucher.ejs') });

const mobileHtml = ejs.render(mobile, {
  title: 'Peta PPPoE', company: 'Gobes Net', customers, odps,
  settings: { office_lat: '', office_lng: '' }
}, { filename: path.join(root, 'views/admin/map_mobile.ejs') });

ok(mapHtml.includes('Aktif: 2') && mapHtml.includes('Isolir: 1'),
  'render ringkasan Aktif/Isolir Peta PPPoE');
ok(apHtml.includes('User hotspot aktif total: 7'),
  'render hotspot aktif total Peta Voucher');
ok(apHtml.includes('7 user aktif') && apHtml.includes('Riwayat gangguan'),
  'render kartu AP user aktif + riwayat gangguan');
ok(!/password/i.test(mapHtml + apHtml + mobileHtml),
  'render ketiga peta tanpa password');

// Stub Leaflet: marker/popup/layer/polyline/basemap tercatat.
const leafletStub = `<script>
window.__baseMaps=null; window.__tileUrls=[]; window.__polylines=[];
window.__fly=[]; window.__zoomTitles=[];
Object.defineProperty(navigator,'geolocation',{value:{
  getCurrentPosition:function(ok){ok({coords:{latitude:-7.7,longitude:108.5,accuracy:12}});}
},configurable:true});
window.fetch=function(){return Promise.resolve({ok:true,json:function(){
  return Promise.resolve({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:true,onlineUsernames:['uji-aktif']},
    apVoucher:{available:true,online:1,enabled:2,offline:1,disabled:0,total:2,items:[]}}});}});};
window.L=(function(){
  function LayerGroup(){this._layers=new Set();this._map=null;}
  LayerGroup.prototype.addTo=function(map){this._map=map;map._groups.add(this);
    this._layers.forEach(function(l){l._attach(map);});return this;};
  LayerGroup.prototype.addLayer=function(l){this._layers.add(l);l._group=this;
    if(this._map)l._attach(this._map);return this;};
  LayerGroup.prototype.removeLayer=function(l){this._layers.delete(l);l._detach();return this;};
  LayerGroup.prototype.hasLayer=function(l){return this._layers.has(l);};
  function Marker(latlng,opts){this._latlng=latlng;this.options=opts||{};this._handlers={};this._el=null;this._popupOpen=false;}
  Marker.prototype.addTo=function(layer){if(layer&&layer._container&&layer._groups){this._attach(layer);}else{layer.addLayer(this);}return this;};
  Marker.prototype.on=function(ev,fn){(this._handlers[ev]=this._handlers[ev]||[]).push(fn);return this;};
  Marker.prototype.bindPopup=function(c){this._popupContent=c;var self=this;
    this._popup={getElement:function(){return self._popupEl||null;},_source:self};return this;};
  Marker.prototype.bindTooltip=function(){return this;};
  Marker.prototype.getPopup=function(){return this._popup;};
  Marker.prototype.isPopupOpen=function(){return this._popupOpen;};
  Marker.prototype.getElement=function(){return this._el;};
  Marker.prototype.getLatLng=function(){var a=this._latlng;return Array.isArray(a)?{lat:a[0],lng:a[1]}:a;};
  Marker.prototype.setIcon=function(icon){this.options.icon=icon;this._renderIcon();return this;};
  Marker.prototype._renderIcon=function(){if(!this._el)this._el=document.createElement('div');
    this._el._marker=this;this._el.className='leaflet-marker-icon';
    this._el.innerHTML=(this.options.icon&&this.options.icon.html)||'';};
  Marker.prototype._attach=function(map){this._map=map;this._renderIcon();
    if(this._el.parentNode!==map._container)map._container.appendChild(this._el);};
  Marker.prototype._detach=function(){if(this._el&&this._el.parentNode)this._el.parentNode.removeChild(this._el);};
  Marker.prototype.openPopup=function(){if(!this._map)return this;this._popupOpen=true;
    if(!this._popupEl){this._popupEl=document.createElement('div');this._popupEl.className='leaflet-popup';}
    this._popupEl.innerHTML='<div class="leaflet-popup-content">'+(this._popupContent||'')+'</div>';
    this._map._container.appendChild(this._popupEl);
    var ev={popup:this._popup};this._popup._source=this;
    (this._map._handlers.popupopen||[]).forEach(function(fn){fn(ev);});
    (this._handlers.popupopen||[]).forEach(function(fn){fn(ev);});return this;};
  Marker.prototype.closePopup=function(){this._popupOpen=false;
    if(this._popupEl&&this._popupEl.parentNode)this._popupEl.parentNode.removeChild(this._popupEl);
    return this;};
  function Polyline(pts,opts){this._pts=pts;this.options=opts||{};this._handlers={};
    window.__polylines.push(this);}
  Polyline.prototype.addTo=function(layer){layer.addLayer(this);return this;};
  Polyline.prototype.on=function(ev,fn){(this._handlers[ev]=this._handlers[ev]||[]).push(fn);return this;};
  Polyline.prototype.bindPopup=function(c){this._popupContent=c;return this;};
  Polyline.prototype.setStyle=function(s){Object.assign(this.options,s||{});return this;};
  Polyline.prototype.getElement=function(){return null;};
  Polyline.prototype._attach=function(){};Polyline.prototype._detach=function(){};
  function TileLayer(url){this.url=url;window.__tileUrls.push(url);this._handlers={};}
  TileLayer.prototype.addTo=function(){return this;};
  TileLayer.prototype.on=function(){return this;};
  function Map(id){this._container=document.getElementById(id);this._zoom=15;
    this._center=null;this._handlers={};this._groups=new Set();
    var z=document.createElement('div');z.className='leaflet-control-container';
    z.innerHTML='<div class="leaflet-control-zoom"><a class="leaflet-control-zoom-in">+</a>'+
      '<a class="leaflet-control-zoom-out">-</a></div>'+
      '<a class="leaflet-control-layers-toggle"></a>';
    this._container.appendChild(z);
    (window.__stubMaps=window.__stubMaps||[]).push(this);}
  Map.prototype.setView=function(c,z){this._center=c;if(z)this._zoom=z;return this;};
  Map.prototype.getZoom=function(){return this._zoom;};
  Map.prototype.on=function(ev,fn){String(ev).split(' ').forEach(function(e){
    (this._handlers[e]=this._handlers[e]||[]).push(fn);},this);return this;};
  Map.prototype.project=function(c,z){var s=Math.pow(2,z||this._zoom);
    return {x:(Array.isArray(c)?c[1]:c.lng)*s,y:(Array.isArray(c)?c[0]:c.lat)*s,
      subtract:function(p){return {x:this.x-p[0],y:this.y-p[1]};}};};
  Map.prototype.unproject=function(p,z){var s=Math.pow(2,z||this._zoom);return [p.y/s,p.x/s];};
  Map.prototype.flyTo=function(c,z){this._center=c;if(z)this._zoom=z;
    window.__fly.push([c,z]);return this;};
  Map.prototype.fitBounds=function(){return this;};
  Map.prototype.invalidateSize=function(){return this;};
  Map.prototype.hasLayer=function(layer){return this._groups.has(layer);};
  Map.prototype.addLayer=function(layer){if(layer&&layer._attach&&!layer._layers){layer._attach(this);}else{layer.addTo(this);}return this;};
  Map.prototype.removeLayer=function(layer){this._groups.delete(layer);
    if(layer._layers)layer._layers.forEach(function(l){l._detach();});return this;};
  Map.prototype.closePopup=function(){return this;};
  return {map:function(id){return new Map(id);},
    tileLayer:function(url){return new TileLayer(url);},
    layerGroup:function(){return new LayerGroup();},
    marker:function(latlng,opts){return new Marker(latlng,opts);},
    circleMarker:function(latlng,opts){return new Marker(latlng,opts);},
    circle:function(latlng,opts){return new Marker(latlng,opts);},
    polyline:function(pts,opts){return new Polyline(pts,opts);},
    divIcon:function(opts){return opts;},
    latLng:function(lat,lng){return {lat:lat,lng:lng};},
    control:{layers:function(base){window.__baseMaps=Object.keys(base||{});
        return {addTo:function(){return this;}};},
      zoom:function(){return {addTo:function(){return this;}};}},
    DomEvent:{stopPropagation:function(){}}};
})();
</script>`;
function fixture(html, probeJs) {
  let h = html.replace(/<link[^>]+>/g, '')
    .replace(/<script src="https:[^"]*"><\/script>/g, '');
  h = h.replace('</head>', leafletStub + '</head>');
  h = h.replace('</body>', '<script>' + probeJs + '</script></body>');
  return h;
}
const outDir = process.env.PETA_SARAN_OUT ||
  path.join(os.tmpdir(), 'gobes-peta-saran-maps-20261223');
fs.mkdirSync(outDir, { recursive: true });
function runFixture(name, html, size) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, html);
  const out = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
    '--window-size=' + (size || '1280,900'), '--virtual-time-budget=15000', '--dump-dom',
    'file://' + file], { encoding: 'utf8', timeout: 60000,
    maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = out.match(/PROBE (\{.*?\})<\/pre>/s);
  assert(m, name + ': probe terbaca');
  return JSON.parse(m[1]);
}
const wait = 'function wait(ms){return new Promise(function(r){setTimeout(r,ms);});}';

// ─── Fixture Peta PPPoE ───────────────────────────────────────
const mapProbe = `
window.addEventListener('load',function(){setTimeout(async function(){
  var r={}; ${wait}
  r.basemap=window.__baseMaps;
  r.legenda=!!document.getElementById('map-legend');
  r.cluster=[].map.call(document.querySelectorAll('.map-cluster'),function(e){return e.textContent.trim();});
  r.badgeAp=[].map.call(document.querySelectorAll('.ap-user-badge'),function(e){return e.textContent.trim();});
  r.kabel=window.__polylines.map(function(l){return l.options.color+':'+l.options.weight;});
  r.zoomTitle=document.querySelector('.leaflet-control-zoom-in').title;
  // Panel collapse buka/tutup
  document.getElementById('btn-toggle-topo-panel').click();
  r.panelBuka=!document.getElementById('topo-panel').classList.contains('is-collapsed');
  document.getElementById('btn-toggle-map-list').click();
  r.daftarBuka=!document.getElementById('map-data-panel').classList.contains('list-collapsed');
  // Cari IP: hasil + daftar tersaring
  var search=document.getElementById('mapGlobalSearch');
  search.value='10.10.0.11';search.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(50);
  r.cariIpHasil=document.getElementById('msResultsList').textContent.indexOf('Pelanggan Aktif Uji')>=0;
  var rows=document.querySelectorAll('#customersTableBody tr[data-id]');
  r.cariIpDaftar=[rows[0].style.display,rows[1].style.display];
  // Klik hasil: flyTo + popup ringkas
  document.querySelector('#msResultsList .ms-item').click();
  await wait(950);
  var popup=document.querySelector('.leaflet-popup-content');
  r.popupPelanggan=popup?popup.textContent:'';
  r.flyTerakhir=window.__fly[window.__fly.length-1];
  // Bersihkan cari, filter Offline menyaring daftar
  search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));
  document.getElementById('pillOffline').click();await wait(50);
  r.filterOfflineDaftar=[rows[0].style.display,rows[1].style.display];
  document.getElementById('pillAll').click();
  // Cari koordinat
  search.value='-7.701000, 108.501000';search.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(50);
  r.cariKoordinat=document.getElementById('msResultsList').textContent.indexOf('Koordinat')>=0;
  document.querySelector('#msResultsList .ms-item').click();await wait(100);
  search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));
  // Klik nama ODP di daftar
  var odpBtn=document.querySelector('#odpsTbody button[data-odp-id="1"]');
  odpBtn.click();await wait(950);
  popup=document.querySelectorAll('.leaflet-popup-content');
  r.popupOdp=popup[popup.length-1]?popup[popup.length-1].textContent:'';
  // Cari AP -> popup hotspot + riwayat
  search.value='AP Warung';search.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(50);
  document.querySelector('#msResultsList .ms-item').click();await wait(950);
  popup=document.querySelectorAll('.leaflet-popup-content');
  r.popupAp=popup[popup.length-1]?popup[popup.length-1].textContent:'';
  // Lokasi saya
  document.getElementById('btn-my-location').click();await wait(100);
  r.lokasiSaya=window.__fly.length>0;
  var pre=document.createElement('pre');pre.textContent='PROBE '+JSON.stringify(r);
  document.body.appendChild(pre);
},100);});`;
const mapRes = runFixture('map.html', fixture(mapHtml, mapProbe));
console.log('bukti Peta PPPoE:', JSON.stringify(mapRes).slice(0, 1200));
ok(JSON.stringify(mapRes.basemap) === JSON.stringify(['Gelap', 'Hybrid (Satelit + Label)', 'Clean (Jalan Bersih)']),
  'fixture PPPoE: basemap Gelap/Hybrid/Clean');
ok(mapRes.legenda && mapRes.zoomTitle.includes('Perbesar'),
  'fixture PPPoE: legenda + zoom berlabel');
ok(mapRes.cluster.some(x => Number(x) >= 2), 'fixture PPPoE: cluster angka tampil');
ok(mapRes.badgeAp.includes('7'), 'fixture PPPoE: marker AP badge 7 user aktif');
ok(mapRes.kabel.some(x => x === '#7c3aed:7') && mapRes.kabel.some(x => x === '#2563eb:4'),
  'fixture PPPoE: backbone ungu tebal vs drop biru tipis');
ok(mapRes.panelBuka && mapRes.daftarBuka, 'fixture PPPoE: panel + daftar collapse bisa dibuka');
ok(mapRes.cariIpHasil && mapRes.cariIpDaftar[0] !== 'none' && mapRes.cariIpDaftar[1] === 'none',
  'fixture PPPoE: cari IP menemukan + menyaring daftar');
ok(/Alamat IP: 10\.10\.0\.11/.test(mapRes.popupPelanggan) &&
   /Ping:/.test(mapRes.popupPelanggan) && /SSID WiFi: WiFi-Uji/.test(mapRes.popupPelanggan) &&
   /Kabel Drop/.test(mapRes.popupPelanggan) && /Trafik Realtime/.test(mapRes.popupPelanggan) &&
   /Detail Pelanggan/.test(mapRes.popupPelanggan) && /Edit Pelanggan/.test(mapRes.popupPelanggan) &&
   /Rute Google Maps/.test(mapRes.popupPelanggan),
  'fixture PPPoE: popup ringkas IP/ping/SSID/kabel/traffic/Detail/Edit/Rute');
ok(mapRes.filterOfflineDaftar[0] === 'none' && mapRes.filterOfflineDaftar[1] !== 'none',
  'fixture PPPoE: filter Offline menyaring daftar');
ok(mapRes.cariKoordinat, 'fixture PPPoE: cari koordinat menemukan titik');
ok(/Kapasitas core\/port ODP: terpakai 3 dari 8 core/.test(mapRes.popupOdp) &&
   /Rute Google Maps/.test(mapRes.popupOdp) && /Edit ODP/.test(mapRes.popupOdp),
  'fixture PPPoE: popup ODP kapasitas core + Rute + Edit terpisah');
ok(/User hotspot aktif di AP ini: 7 user/.test(mapRes.popupAp) &&
   /Riwayat gangguan/.test(mapRes.popupAp) && /Offline \(gangguan\)/.test(mapRes.popupAp) &&
   /Alamat IP: 10\.20\.0\.9/.test(mapRes.popupAp),
  'fixture PPPoE: popup AP hotspot aktif + riwayat gangguan + IP');
ok(mapRes.lokasiSaya, 'fixture PPPoE: Lokasi Saya flyTo GPS perangkat');

// ─── Fixture Peta Voucher ─────────────────────────────────────
const apProbe = `
window.addEventListener('load',function(){setTimeout(async function(){
  var r={}; ${wait}
  await wait(300);
  r.basemap=window.__baseMaps;
  r.legenda=!!document.getElementById('map-legend');
  r.badgeAp=[].map.call(document.querySelectorAll('.ap-user-badge'),function(e){return e.textContent.trim();});
  r.kabel=window.__polylines.map(function(l){return l.options.color+':'+l.options.weight;});
  document.getElementById('btn-toggle-topo-panel').click();
  r.panelBuka=!document.getElementById('topo-panel').classList.contains('is-collapsed');
  document.getElementById('btn-toggle-map-list').click();
  r.daftarBuka=!document.getElementById('ap-map-layout').classList.contains('list-collapsed');
  // Filter offline: kartu online sembunyi, marker online ikut sembunyi
  var filter=document.getElementById('ap-filter');
  filter.value='offline';filter.dispatchEvent(new Event('change',{bubbles:true}));
  await wait(50);
  var cards=document.querySelectorAll('.ap-card');
  r.filterKartu=[cards[0].style.display,cards[1].style.display];
  r.markerOnlineTampil=!!document.querySelector('.ap-marker-online');
  filter.value='';filter.dispatchEvent(new Event('change',{bubbles:true}));await wait(50);
  // Cari IP AP
  var search=document.getElementById('ap-search');
  search.value='10.20.0.9';search.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(50);
  r.cariIpKartu=[cards[0].style.display,cards[1].style.display];
  search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));await wait(50);
  // Klik nama kartu AP online
  document.querySelector('.ap-focus-name').click();await wait(950);
  var popup=document.querySelectorAll('.leaflet-popup-content');
  r.popupAp=popup[popup.length-1]?popup[popup.length-1].textContent:'';
  r.fly=window.__fly.length;
  // Cari koordinat + Enter
  search.value='-7.701000, 108.501000';
  search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  await wait(100);
  r.koordinatFly=window.__fly.length>r.fly;
  document.getElementById('btn-my-location').click();await wait(100);
  r.lokasiSaya=window.__fly.length>0;
  var pre=document.createElement('pre');pre.textContent='PROBE '+JSON.stringify(r);
  document.body.appendChild(pre);
},100);});`;
const apRes = runFixture('ap.html', fixture(apHtml, apProbe));
console.log('bukti Peta Voucher:', JSON.stringify(apRes).slice(0, 1200));
ok(JSON.stringify(apRes.basemap) === JSON.stringify(['Gelap', 'Hybrid (Satelit + Label)', 'Clean (Jalan Bersih)']),
  'fixture Voucher: basemap Gelap/Hybrid/Clean');
ok(apRes.legenda && apRes.badgeAp.includes('7'),
  'fixture Voucher: legenda + marker AP badge 7 user aktif');
ok(apRes.kabel.some(x => x === '#7c3aed:7') && apRes.kabel.some(x => x === '#22c55e:4'),
  'fixture Voucher: backbone ungu tebal vs drop voucher hijau');
ok(apRes.panelBuka && apRes.daftarBuka, 'fixture Voucher: panel + daftar collapse');
ok(apRes.filterKartu[0] === 'none' && apRes.filterKartu[1] !== 'none' && !apRes.markerOnlineTampil,
  'fixture Voucher: filter Offline menyaring kartu + marker');
ok(apRes.cariIpKartu[0] !== 'none' && apRes.cariIpKartu[1] === 'none',
  'fixture Voucher: cari IP menyaring kartu');
ok(/User hotspot aktif di AP ini: 7 user aktif/.test(apRes.popupAp) &&
   /Riwayat gangguan/.test(apRes.popupAp) && /Rute Google Maps/.test(apRes.popupAp) &&
   /Alamat IP: 10\.20\.0\.9/.test(apRes.popupAp) && /Ping:/.test(apRes.popupAp),
  'fixture Voucher: klik nama flyTo, popup hotspot/riwayat/IP/ping/Rute');
ok(apRes.koordinatFly && apRes.lokasiSaya,
  'fixture Voucher: cari koordinat Enter + Lokasi Saya flyTo');

// ─── Fixture mobile ───────────────────────────────────────────
const mobileProbe = `
window.addEventListener('load',function(){setTimeout(async function(){
  var r={}; ${wait}
  r.basemap=window.__baseMaps;
  r.legenda=!!document.getElementById('map-legend');
  r.lokasiLabel=document.getElementById('btnGps').textContent.trim();
  r.kabel=window.__polylines.map(function(l){return l.options.color+':'+l.options.weight;});
  document.getElementById('btnPanelToggle').click();
  r.panelBuka=!document.getElementById('topControls').classList.contains('is-collapsed');
  var search=document.getElementById('searchInput');
  search.value='10.10.0.11';search.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(50);
  r.markerAktif=!!document.getElementById('onu-node-1');
  r.markerIsolir=!!document.getElementById('onu-node-2');
  // Klik marker pelanggan aktif (popup lewat stub marker)
  var node=document.getElementById('onu-node-1');
  var markerEl=node&&node.closest('.leaflet-marker-icon');
  if(markerEl&&markerEl._marker)markerEl._marker.openPopup();
  await wait(50);
  var popup=document.querySelector('.leaflet-popup-content');
  r.popup=popup?popup.textContent:'';
  // Toggle kabel + animasi
  document.getElementById('pillCableMobile').click();
  r.kabelOff=document.getElementById('pillCableMobile').textContent;
  document.getElementById('pillFlowMobile').click();
  r.animasiOff=document.getElementById('pillFlowMobile').textContent;
  // Koordinat Enter + lokasi saya
  search.value='-7.701000, 108.501000';
  search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  await wait(100);
  r.koordinatFly=window.__fly.length>0;
  document.getElementById('btnGps').click();await wait(100);
  r.lokasiFly=window.__fly.length>1;
  var pre=document.createElement('pre');pre.textContent='PROBE '+JSON.stringify(r);
  document.body.appendChild(pre);
},100);});`;
const mobRes = runFixture('mobile.html', fixture(mobileHtml, mobileProbe), '390,844');
console.log('bukti mobile:', JSON.stringify(mobRes).slice(0, 1200));
ok(JSON.stringify(mobRes.basemap) === JSON.stringify(['Gelap', 'Hybrid (Satelit + Label)', 'Clean (Jalan Bersih)']),
  'fixture mobile: basemap Gelap/Hybrid/Clean');
ok(mobRes.legenda && /Lokasi Saya/.test(mobRes.lokasiLabel) && mobRes.panelBuka,
  'fixture mobile: legenda + Lokasi Saya berlabel + panel collapse');
ok(mobRes.kabel.some(x => x === '#7c3aed:7'),
  'fixture mobile: kabel backbone antar-ODP ungu tebal');
ok(mobRes.markerAktif && !mobRes.markerIsolir,
  'fixture mobile: cari IP menyaring marker');
ok(/Alamat IP:\s*10\.10\.0\.11/.test(mobRes.popup) && /Ping:/.test(mobRes.popup) &&
   /SSID WiFi:\s*WiFi-Uji/.test(mobRes.popup) && /Rute Google Maps/.test(mobRes.popup),
  'fixture mobile: popup ringkas IP/ping/SSID/Rute');
ok(/Kabel: OFF/.test(mobRes.kabelOff) && /Animasi Kabel: OFF/.test(mobRes.animasiOff),
  'fixture mobile: toggle kabel + animasi berlabel ON/OFF');
ok(mobRes.koordinatFly && mobRes.lokasiFly,
  'fixture mobile: koordinat Enter + Lokasi Saya flyTo');

console.log(`test-peta-saran-maps-20261223: ${checks} pemeriksaan lulus`);
