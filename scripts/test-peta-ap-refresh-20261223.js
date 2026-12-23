'use strict';
/**
 * Audit 2026-12-23: (1) Peta PPPoE tidak auto-refresh — status
 * pelanggan/AP harus diperbarui berkala di tempat tanpa reload
 * mengganggu zoom/panel/popup; (2) badge AP 004 hilang lagi +
 * traffic placeholder di Peta Voucher — badge Online/Offline
 * selalu tampil termasuk nama numerik 004 dan sesudah refresh
 * 30 dtk, traffic placeholder tidak tampil mentah/0 Mbps palsu;
 * (3) Peta mobile (map_mobile.ejs) disamakan dengan desktop:
 * polling 30 dtk customerPresence yang sama, marker/badge popup/
 * angka PPPoE Online-Offline diperbarui di tempat tanpa mengganggu
 * zoom/panel/pencarian/filter/popup, presence tak terbaca/gagal
 * mempertahankan status terakhir.
 * Statis + render EJS + fixture Chromium (Leaflet distub lokal,
 * fetch distub; tidak menyentuh pembayaran/WA/MikroTik/live).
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
const mobile = read('views/admin/map_mobile.ejs');
const ap = read('views/admin/ap_voucher.ejs');
const portal = read('routes/adminPortal.js');

// ─── Statis Peta PPPoE ────────────────────────────────────────
ok(map.includes('setInterval(refreshMapStatus, 30000)'),
  'peta PPPoE auto-refresh status tiap 30 detik');
ok(map.includes("fetch('/admin/api/ap-voucher/summary'"),
  'refresh peta memakai API ringkasan yang sama dengan render awal');
const refreshSlice = map.slice(map.indexOf('async function refreshMapStatus'),
  map.indexOf('window.__gobesMapRefreshStatus'));
ok(refreshSlice.length > 500 &&
   !/location\.reload|fitBounds|setView|invalidateSize|flyTo/.test(refreshSlice),
  'refresh peta tanpa reload/fit/setView/invalidateSize (zoom+panel utuh)');
ok(map.includes('presence.available') && map.includes('status terakhir dipertahankan'),
  'presence belum terbaca tidak mengubah semua jadi offline');
ok(map.includes('id="pillOnlineText"') && map.includes('id="pillOfflineText"') &&
   map.includes('id="map-status-age"') && map.includes('id="map-ap-online-count"'),
  'angka online/offline/AP + umur data punya penanda untuk diperbarui');
ok(map.includes('cust-presence-chip') && map.includes('customerMarkerIcon(cust)') &&
   map.includes('apMarkerIcon(a)'),
  'chip daftar + ikon marker diperbarui dari pembangun yang sama');
ok(!map.includes('muat ulang untuk terbaru'),
  'tidak ada lagi suruhan muat ulang untuk status terbaru');
ok(portal.includes('customerPresence: data.clients') &&
   portal.includes("router.get('/api/ap-voucher/summary', requireAdminSession, restrictToAdmin"),
  'API ringkasan admin menyertakan customerPresence satu sumber');

// ─── Statis Peta Mobile (disamakan dengan desktop) ────────────
ok(mobile.includes('setInterval(refreshMapMobileStatus, 30000)'),
  'peta mobile auto-refresh status tiap 30 detik');
ok(mobile.includes("fetch('/admin/api/ap-voucher/summary'") &&
   mobile.includes('data.customerPresence'),
  'refresh mobile memakai API ringkasan + customerPresence yang sama');
const mobileRefreshSlice = mobile.slice(
  mobile.indexOf('async function refreshMapMobileStatus'),
  mobile.indexOf('window.__gobesMapMobileRefreshStatus'));
ok(mobileRefreshSlice.length > 500 &&
   !/location\.reload|fitBounds|setView|invalidateSize|flyTo/.test(mobileRefreshSlice),
  'refresh mobile tanpa reload/fit/setView/invalidateSize (zoom utuh)');
ok(!/topControls|searchInput|applyFilterAndSearch|refreshClustersMobile|is-collapsed/.test(mobileRefreshSlice),
  'refresh mobile tidak menyentuh panel/pencarian/filter/klaster');
ok(mobile.includes('presence.available') &&
   mobile.includes('status terakhir dipertahankan') &&
   mobile.includes('status gagal diperbarui'),
  'presence mobile belum terbaca/gagal tidak mengubah semua jadi offline');
ok(mobile.includes('id="cntPppoeOnline"') && mobile.includes('id="cntPppoeOffline"') &&
   mobile.includes('id="cntPppoeUnknown"') && mobile.includes('id="map-mobile-status-age"'),
  'angka PPPoE online/offline/belum terbaca + umur data mobile punya penanda');
ok(mobile.includes('cust-popup-presence') && mobile.includes('customerMarkerIcon(cust)') &&
   mobile.includes('presenceLabelOf(cust)') && mobile.includes('is-offline'),
  'badge popup + ikon marker mobile diperbarui dari pembangun yang sama');
ok(mobile.includes("map.on('popupopen'") && mobile.includes("map.on('popupclose'") &&
   mobile.includes('isPopupOpen'),
  'popup mobile terbuka diubah di tempat, popup berikutnya status terbaru');
ok(mobile.includes('diperbarui otomatis 30 dtk') &&
   !mobile.includes('muat ulang untuk terbaru'),
  'mobile menyebut auto-refresh 30 dtk, tanpa suruhan muat ulang');

// ─── Statis Peta Voucher ──────────────────────────────────────
ok(ap.includes('setInterval(refreshApStatus,30000)'),
  'peta voucher refresh status tiap 30 detik');
ok(ap.includes('function ensureCardBadge') && ap.includes('function ensureSideBadge'),
  'badge kartu+daftar samping dibuat ulang bila hilang dari DOM');
ok(ap.includes("apStatusKey(item&&item.status)") && ap.includes("'Belum terbaca'"),
  'status tak dikenal tampil Belum terbaca, bukan Nonaktif karangan');
ok(ap.includes('class="ap-traffic-value"') && ap.includes('apTrafficLabelJs(item)'),
  'traffic kartu ikut diperbarui refresh, placeholder tidak basi');
ok(!ap.includes('return tr.scopeNote') && !ap.includes("'0 Mbps (AP tidak online)'"),
  'scopeNote mentah dan 0 Mbps palsu tidak tampil sebagai traffic');
ok(ap.includes('Belum terukur (interface sesi belum ditemukan)') &&
   ap.includes('Belum terukur (laju sesi belum terbaca)') &&
   ap.includes('Belum terukur (AP tidak online)'),
  'label belum terukur jujur beserta alasannya');
ok(ap.includes('function apPopupHtml') && !ap.includes("esc(i.status)"),
  'popup AP status manusiawi, tidak mentah online/offline');
ok(ap.includes('syncApMarker(item)') && ap.includes('ap-popup-traffic'),
  'warna marker + popup AP ikut status/traffic terbaru');

// ─── Render EJS ───────────────────────────────────────────────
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
if (!ejs) {
  console.log('LEWATI render/visual: ejs tidak ada');
  console.log(`test-peta-ap-refresh-20261223: ${checks} pemeriksaan lulus (statis)`);
  process.exit(0);
}
const strip = s => s
  .replace(/<%- include\('partials\/sidebar'[^%]*%>/, '')
  .replace(/<%- include\('partials\/app_map_bridge'[^%]*%>/, '');
const t = (k, d) => d;
const cust = { id: 1, name: 'Pelanggan Uji', phone: '', pppoe_username: 'uji1',
  genieacs_tag: '', address: '', status: 'active', package_name: '10M',
  odp_id: 1, odp_name: 'ODP-1', lat: -7.7, lng: 108.5, pppoeOnline: false,
  cable_path: '', speed_down: 10000, speed_up: 10000 };
const odpRow = { id: 1, name: 'ODP-1', description: '', lat: -7.701, lng: 108.501,
  used_count: 1, port_capacity: 8, remaining_ports: 7, customer_count: 1,
  ap_count: 1, child_odp_count: 0, olt_name: 'OLT 1', pon_port: 'PON 1' };
const apMapItem = { profileId: 9, name: 'AP 004', secret: '004', status: 'offline',
  hasActiveSession: false, lat: -7.702, lng: 108.502, seller: null,
  sellerActive: null, mode: 'Voucher saja', ssidPppoe: null,
  ssidVoucher: 'gobes.net.wifi.id', vlanPppoe: null, vlanVoucher: 200,
  odpId: 1, odpName: 'ODP-1' };
const topo = { nodes: [], links: [], unconnected: [], counts: {},
  hasUndo: false, slack: { percent: 10, meters: 20 } };
let mapHtml = ejs.render(strip(map), {
  lang: 'id', title: 'Peta PPPoE', company: 'Gobes Net', customers: [cust],
  odps: [odpRow], apItems: [apMapItem], apStatusAt: Date.now(), topology: topo,
  olts: [{ id: 1, name: 'OLT 1' }], msg: null,
  settings: { office_lat: '', office_lng: '' }, t
}, { filename: path.join(root, 'views/admin/map.ejs') });
ok(mapHtml.includes('Offline di Peta (1 dari 1)') &&
   mapHtml.includes('PPPoE Offline') &&
   mapHtml.includes('diperbarui otomatis 30 dtk'),
  'render peta: angka offline + chip presence + label auto-refresh');

let mobileHtml = ejs.render(mobile, {
  title: 'Peta PPPoE', company: 'Gobes Net', customers: [cust],
  odps: [odpRow], settings: { office_lat: '', office_lng: '' }
}, { filename: path.join(root, 'views/admin/map_mobile.ejs') });
ok(mobileHtml.includes('id="cntPppoeOnline">0<') &&
   mobileHtml.includes('id="cntPppoeOffline">1<') &&
   mobileHtml.includes('id="cntPppoeUnknown">0<') &&
   mobileHtml.includes('status diperbarui otomatis 30 dtk'),
  'render mobile: angka PPPoE online/offline + label auto-refresh');
ok(mobileHtml.includes('cust-popup-presence') &&
   mobileHtml.includes('setInterval(refreshMapMobileStatus, 30000)'),
  'render mobile: badge presence popup + polling 30 dtk ikut terkirim');
// Presence awal tidak diketahui (field absen) harus jujur Belum
// terbaca, bukan dikarang offline.
const custUnknown = Object.assign({}, cust, { pppoeOnline: undefined });
let mobileUnknownHtml = ejs.render(mobile, {
  title: 'Peta PPPoE', company: 'Gobes Net', customers: [custUnknown],
  odps: [odpRow], settings: { office_lat: '', office_lng: '' }
}, { filename: path.join(root, 'views/admin/map_mobile.ejs') });
ok(mobileUnknownHtml.includes('id="cntPppoeOffline">0<') &&
   mobileUnknownHtml.includes('id="cntPppoeUnknown">1<'),
  'render mobile presence absen: belum terbaca, bukan offline karangan');

const mkItem = over => Object.assign({
  profileId: 9, secretName: '004', displayName: 'AP 004', locationName: null,
  profileName: 'voucher', status: 'offline', hasActiveSession: false,
  apMode: 'voucher', apModeLabel: 'Voucher saja', ssidPppoe: null,
  ssidVoucher: 'gobes.net.wifi.id', vlanPppoe: null, vlanVoucher: 200,
  sellerName: null, sellerAgentId: null, sellerActive: null, odpId: 1,
  odpName: 'ODP-1', odpDistanceMeters: 120, odpCapacity: 8, odpUsed: 1,
  odpRemaining: 7, latitude: -7.702, longitude: 108.502, configured: true,
  cablePath: '', traffic: null, voucherUsersOnline: null, sales: null,
  salesNote: '', voucherUsersNote: '', offlineDuration: '2 jam', notes: null
}, over);
const items = [
  mkItem({}),
  mkItem({ latitude: null, longitude: null, profileId: 10, secretName: '005', displayName: 'AP 005', status: 'online',
    traffic: { downloadBps: null, uploadBps: null, interface: '<pppoe-005>',
      scopeNote: 'SCOPENOTE-MENTAH-TIDAK-BOLEH-TAMPIL' } }),
  mkItem({ latitude: null, longitude: null, profileId: 11, secretName: '006', displayName: 'AP 006', status: 'disabled',
    hasActiveSession: true,
    traffic: { downloadBps: 0, uploadBps: 0, interface: '<pppoe-006>' } }),
  mkItem({ latitude: null, longitude: null, profileId: 12, secretName: '007', displayName: 'AP 007', status: 'online',
    traffic: { downloadBps: 5000000, uploadBps: 1000000, interface: '<pppoe-007>' } }),
  mkItem({ latitude: null, longitude: null, profileId: 13, secretName: '008', displayName: 'AP 008', status: 'aneh' })
];
let apHtml = ejs.render(strip(ap), {
  lang: 'id', company: 'Gobes Net',
  summary: { available: true, routerKey: 1, total: 5, enabled: 4, online: 2,
    offline: 1, disabled: 1, disabledWithSession: 1, items },
  categories: {}, topology: topo, sellers: [],
  odps: [{ id: 1, name: 'ODP-1', olt_id: null, olt_name: 'OLT 1', pon_port: 'PON 1',
    port_capacity: 8, used_count: 1, customer_count: 1, ap_count: 5,
    child_odp_count: 0, remaining_ports: 7, cable_length_m: null,
    lat: -7.701, lng: 108.501, description: '', photo_path: null }],
  mapCustomers: [], olts: [{ id: 1, name: 'OLT 1' }], msg: null, t
}, { filename: path.join(root, 'views/admin/ap_voucher.ejs') });
ok(/data-secret="004"[\s\S]{0,900}ap-badge ap-offline">Offline/.test(apHtml),
  'render AP 004 numerik: badge Offline tampil di kartu');
ok(apHtml.includes('Belum terukur (AP tidak online)'),
  'render traffic AP offline: belum terukur jujur, bukan 0 Mbps');
ok(apHtml.includes('Belum terukur (laju sesi belum terbaca)') &&
   !apHtml.includes('SCOPENOTE-MENTAH-TIDAK-BOLEH-TAMPIL'),
  'render traffic placeholder: label jujur, scopeNote mentah tidak bocor');
ok(apHtml.includes('Sesi masih hidup, belum ada trafik terukur saat ini') &&
   apHtml.includes('Nonaktif • sesi masih hidup'),
  'render AP nonaktif sesi hidup: badge+traffic jujur');
ok(apHtml.includes('↓ 5,00 Mbps / ↑ 1,00 Mbps'),
  'render traffic terukur tampil apa adanya');
ok(/ap-badge ap-unknown">Belum terbaca/.test(apHtml),
  'render status tak dikenal: badge Belum terbaca tetap tampil');

// ─── Fixture Chromium: simulasi refresh nyata ─────────────────
if (!chrome) {
  console.log('LEWATI visual: chromium tidak ada');
  console.log(`test-peta-ap-refresh-20261223: ${checks} pemeriksaan lulus`);
  process.exit(0);
}
// Stub Leaflet lokal secukupnya untuk kedua halaman: marker benar-
// benar membuat elemen DOM dari html ikon, popup bisa dibuka, layer
// mencatat anggota. Tile/CDN tidak dimuat sama sekali.
const leafletStub = `<script>
window.L=(function(){
  function LayerGroup(){this._layers=new Set();this._map=null;}
  LayerGroup.prototype.addTo=function(map){this._map=map;map._groups.add(this);return this;};
  LayerGroup.prototype.addLayer=function(l){this._layers.add(l);l._group=this;if(this._map)l._attach(this._map);return this;};
  LayerGroup.prototype.removeLayer=function(l){this._layers.delete(l);l._detach();return this;};
  LayerGroup.prototype.hasLayer=function(l){return this._layers.has(l);};
  function Marker(latlng,opts){this._latlng=latlng;this.options=opts||{};this._handlers={};this._el=null;this._popup=null;this._popupOpen=false;}
  Marker.prototype.addTo=function(layer){layer.addLayer(this);return this;};
  Marker.prototype.on=function(ev,fn){(this._handlers[ev]=this._handlers[ev]||[]).push(fn);return this;};
  Marker.prototype.bindPopup=function(content){this._popupContent=content;var self=this;
    this._popup={getElement:function(){return self._popupEl||null;},_source:self};return this;};
  Marker.prototype.bindTooltip=function(){return this;};
  Marker.prototype.getPopup=function(){return this._popup;};
  Marker.prototype.isPopupOpen=function(){return this._popupOpen;};
  Marker.prototype.getElement=function(){return this._el;};
  Marker.prototype.getLatLng=function(){var a=this._latlng;return Array.isArray(a)?{lat:a[0],lng:a[1]}:a;};
  Marker.prototype.setIcon=function(icon){this.options.icon=icon;this._renderIcon();return this;};
  Marker.prototype._renderIcon=function(){
    if(!this._el)this._el=document.createElement('div');
    this._el._marker=this;
    this._el.className='leaflet-marker-icon';
    this._el.innerHTML=(this.options.icon&&this.options.icon.html)||'';
  };
  Marker.prototype._attach=function(map){
    this._map=map;this._renderIcon();
    if(this._el.parentNode!==map._container)map._container.appendChild(this._el);
  };
  Marker.prototype._detach=function(){if(this._el&&this._el.parentNode)this._el.parentNode.removeChild(this._el);};
  Marker.prototype.openPopup=function(){
    if(!this._map)return this;
    this._popupOpen=true;
    if(!this._popupEl){this._popupEl=document.createElement('div');this._popupEl.className='leaflet-popup';}
    this._popupEl.innerHTML='<div class="leaflet-popup-content">'+(this._popupContent||'')+'</div>';
    this._map._container.appendChild(this._popupEl);
    var ev={popup:this._popup};this._popup._source=this;
    (this._map._handlers.popupopen||[]).forEach(function(fn){fn(ev);});
    (this._handlers.popupopen||[]).forEach(function(fn){fn(ev);});
    return this;
  };
  Marker.prototype.closePopup=function(){
    if(!this._popupOpen)return this;
    this._popupOpen=false;
    if(this._popupEl&&this._popupEl.parentNode)this._popupEl.parentNode.removeChild(this._popupEl);
    var ev={popup:this._popup};
    if(this._map)(this._map._handlers.popupclose||[]).forEach(function(fn){fn(ev);});
    (this._handlers.popupclose||[]).forEach(function(fn){fn(ev);});
    return this;
  };
  function Polyline(pts,opts){this._pts=pts;this.options=opts||{};this._handlers={};}
  Polyline.prototype.addTo=function(layer){layer.addLayer(this);return this;};
  Polyline.prototype.on=function(ev,fn){(this._handlers[ev]=this._handlers[ev]||[]).push(fn);return this;};
  Polyline.prototype.bindPopup=function(c){this._popupContent=c;return this;};
  Polyline.prototype.setStyle=function(){return this;};
  Polyline.prototype.getElement=function(){return null;};
  Polyline.prototype._attach=function(){};Polyline.prototype._detach=function(){};
  function TileLayer(){this._handlers={};}
  TileLayer.prototype.addTo=function(){return this;};
  TileLayer.prototype.on=function(){return this;};
  function Map(id){
    this._container=document.getElementById(id);
    this._zoom=15;this._center=null;this._handlers={};this._groups=new Set();
    (window.__stubMaps=window.__stubMaps||[]).push(this);
  }
  Map.prototype.setView=function(c,z){this._center=c;if(z)this._zoom=z;return this;};
  Map.prototype.getZoom=function(){return this._zoom;};
  Map.prototype.on=function(ev,fn){String(ev).split(' ').forEach(function(e){
    (this._handlers[e]=this._handlers[e]||[]).push(fn);},this);return this;};
  Map.prototype.project=function(c,z){var s=Math.pow(2,z||this._zoom);
    return {x:(Array.isArray(c)?c[1]:c.lng)*s,y:(Array.isArray(c)?c[0]:c.lat)*s,
      subtract:function(p){return {x:this.x-p[0],y:this.y-p[1]};}};};
  Map.prototype.unproject=function(p,z){var s=Math.pow(2,z||this._zoom);
    return [p.y/s,p.x/s];};
  Map.prototype.flyTo=function(c,z){this._center=c;if(z)this._zoom=z;return this;};
  Map.prototype.fitBounds=function(){return this;};
  Map.prototype.invalidateSize=function(){return this;};
  Map.prototype.hasLayer=function(layer){return this._groups.has(layer);};
  Map.prototype.addLayer=function(layer){layer.addTo(this);return this;};
  Map.prototype.removeLayer=function(layer){this._groups.delete(layer);
    layer._layers.forEach(function(l){l._detach();});return this;};
  Map.prototype.closePopup=function(){return this;};
  return {
    map:function(id){return new Map(id);},
    tileLayer:function(){return new TileLayer();},
    layerGroup:function(){return new LayerGroup();},
    marker:function(latlng,opts){return new Marker(latlng,opts);},
    polyline:function(pts,opts){return new Polyline(pts,opts);},
    divIcon:function(opts){return opts;},
    latLng:function(lat,lng){return {lat:lat,lng:lng};},
    control:{layers:function(){return {addTo:function(){return this;}};},
      zoom:function(){return {addTo:function(){return this;}};}},
    DomEvent:{stopPropagation:function(){}}
  };
})();
</script>`;
function fixture(html, probeJs) {
  let h = html
    .replace(/<link[^>]+>/g, '')
    .replace(/<script src="https:[^"]*"><\/script>/g, '');
  h = h.replace('</head>', leafletStub + '</head>');
  h = h.replace('</body>', '<script>' + probeJs + '</script></body>');
  return h;
}
const outDir = process.env.PETA_AP_REFRESH_OUT ||
  path.join(os.tmpdir(), 'gobes-peta-ap-refresh-20261223');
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

// Peta Voucher: badge dihapus dari DOM -> refresh harus membuat
// ulang; status flip offline->online; traffic placeholder ->
// terukur; payload tak terbaca/gagal tidak menghilangkan badge.
const apProbe = `
window.__queue=[];
window.fetch=function(){var next=window.__queue.shift();
  if(next==='reject')return Promise.reject(new Error('jaringan putus'));
  return Promise.resolve({ok:true,json:function(){return Promise.resolve(next);}});};
window.addEventListener('load',function(){setTimeout(async function(){
  var r={};
  var card=document.querySelector('.ap-card[data-secret="004"]');
  var side=document.querySelector('.ap-side-item[data-secret="004"]');
  r.awalBadge=card.querySelector('.ap-badge').textContent;
  r.awalSideBadge=side.querySelector('.ap-badge').textContent;
  r.awalTraffic=card.querySelector('.ap-traffic-value').textContent;
  // Muatan awal halaman memicu refresh sendiri; kosongkan antrean
  // fetch awal dengan payload sama agar deterministik.
  await new Promise(function(res){setTimeout(res,300);});
  card.querySelector('.ap-badge').remove();
  side.querySelector('.ap-badge').remove();
  r.badgeDihapus=!card.querySelector('.ap-badge')&&!side.querySelector('.ap-badge');
  window.__queue.push({success:true,data:{timestamp:Date.now(),apVoucher:{
    available:true,online:1,enabled:1,offline:0,disabled:0,disabledWithSession:0,total:1,
    items:[{secretName:'004',status:'online',hasActiveSession:true,offlineDuration:null,
      traffic:{downloadBps:3000000,uploadBps:500000,interface:'<pppoe-004>'}}]}}});
  await window.__gobesApRefreshStatus();
  r.sesudahBadge=card.querySelector('.ap-badge')&&card.querySelector('.ap-badge').textContent;
  r.sesudahSideBadge=side.querySelector('.ap-badge')&&side.querySelector('.ap-badge').textContent;
  r.sesudahTraffic=card.querySelector('.ap-traffic-value').textContent;
  r.markerOnline=!!document.querySelector('.ap-marker-online');
  r.umur=document.getElementById('ap-status-age').textContent;
  card.querySelector('.ap-badge').remove();
  window.__queue.push({success:true,data:{timestamp:Date.now(),apVoucher:{
    available:false,items:[]}}});
  await window.__gobesApRefreshStatus();
  r.takTerbacaBadge=card.querySelector('.ap-badge')&&card.querySelector('.ap-badge').textContent;
  r.takTerbacaTraffic=card.querySelector('.ap-traffic-value').textContent;
  r.takTerbacaUmur=document.getElementById('ap-status-age').textContent;
  card.querySelector('.ap-badge').remove();
  window.__queue.push('reject');
  await window.__gobesApRefreshStatus();
  r.gagalBadge=card.querySelector('.ap-badge')&&card.querySelector('.ap-badge').textContent;
  r.gagalUmur=document.getElementById('ap-status-age').textContent;
  var pre=document.createElement('pre');pre.id='probe-result';
  pre.textContent='PROBE '+JSON.stringify(r);document.body.appendChild(pre);
},100);});
`;
// Fetch awal halaman (refreshApStatus langsung) harus dapat payload
// yang sama dengan render agar badge awal tidak berubah sebelum probe.
const apInitialFetch = `<script>window.__queue=[{success:true,data:{timestamp:Date.now(),apVoucher:{
  available:true,online:2,enabled:4,offline:1,disabled:1,disabledWithSession:1,total:5,
  items:[{secretName:'004',status:'offline',hasActiveSession:false,offlineDuration:'2 jam',traffic:null}]}}}];
window.fetch=function(){var next=window.__queue.shift();
  if(next==='reject')return Promise.reject(new Error('jaringan putus'));
  return Promise.resolve({ok:true,json:function(){return Promise.resolve(next);}});};</script>`;
let apFixture = fixture(apHtml, apProbe.replace(/window\.__queue=\[\];[\s\S]*?};\n/, ''));
apFixture = apFixture.replace('</head>', apInitialFetch + '</head>');
const apRes = runFixture('ap.html', apFixture);
console.log('bukti AP:', JSON.stringify(apRes));
ok(apRes.awalBadge === 'Offline' && apRes.awalSideBadge === 'Offline',
  'fixture AP 004: badge Offline kartu+daftar samping tampil');
ok(apRes.awalTraffic === 'Belum terukur (AP tidak online)',
  'fixture AP 004: traffic awal belum terukur jujur');
ok(apRes.badgeDihapus && apRes.sesudahBadge === 'Online' &&
   apRes.sesudahSideBadge === 'Online',
  'fixture AP 004: badge hilang dibuat ulang Online sesudah refresh');
ok(apRes.sesudahTraffic === '↓ 3,00 Mbps / ↑ 500 Kbps' && apRes.markerOnline,
  'fixture AP 004: traffic placeholder diganti terukur + marker hijau');
ok(/diperbarui otomatis 30 dtk/.test(apRes.umur),
  'fixture AP: umur data + auto-refresh disebut');
ok(apRes.takTerbacaBadge === 'Online' &&
   apRes.takTerbacaTraffic === '↓ 3,00 Mbps / ↑ 500 Kbps' &&
   /belum terbaca/.test(apRes.takTerbacaUmur),
  'fixture AP: data tak terbaca badge+traffic terakhir dipertahankan');
ok(apRes.gagalBadge === 'Online' && /gagal diperbarui/.test(apRes.gagalUmur),
  'fixture AP: fetch gagal badge tetap tampil, kegagalan disebut jujur');

// Peta PPPoE: pelanggan offline->online, AP 004 offline->online,
// panel yang dibuka tetap terbuka, data tak terbaca/gagal tidak
// mengembalikan status karangan.
const mapProbe = `
window.__queue=[];
window.fetch=function(){var next=window.__queue.shift();
  if(next==='reject')return Promise.reject(new Error('jaringan putus'));
  return Promise.resolve({ok:true,json:function(){return Promise.resolve(next);}});};
window.addEventListener('load',function(){setTimeout(async function(){
  var r={};
  r.awalChip=document.querySelector('.cust-presence-chip').textContent.trim();
  r.awalPill=document.getElementById('pillOfflineText').textContent;
  r.awalNodeOffline=document.getElementById('onu-node-1').classList.contains('is-offline');
  document.getElementById('btn-toggle-topo-panel').click();
  r.panelDibuka=!document.getElementById('topo-panel').classList.contains('is-collapsed');
  window.__queue.push({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:true,at:Date.now(),onlineUsernames:['uji1']},
    apVoucher:{available:true,items:[{secretName:'004',status:'online',hasActiveSession:true}]}}});
  await window.__gobesMapRefreshStatus();
  r.sesudahChip=document.querySelector('.cust-presence-chip').textContent.trim();
  r.sesudahPillOnline=document.getElementById('pillOnlineText').textContent;
  r.sesudahPillOffline=document.getElementById('pillOfflineText').textContent;
  r.sesudahNodeOffline=document.getElementById('onu-node-1').classList.contains('is-offline');
  var apPin=document.querySelector('.ap-status-marker');
  r.apPinHijau=!!apPin&&/rgb\\(22, 163, 74\\)|#16a34a/.test(apPin.style.background);
  r.apOnlineCount=document.getElementById('map-ap-online-count').textContent;
  r.panelTetapDibuka=!document.getElementById('topo-panel').classList.contains('is-collapsed');
  r.umur=document.getElementById('map-status-age').textContent;
  window.__queue.push({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:false,at:null,onlineUsernames:[]},
    apVoucher:{available:false,items:[]}}});
  await window.__gobesMapRefreshStatus();
  r.takTerbacaChip=document.querySelector('.cust-presence-chip').textContent.trim();
  r.takTerbacaUmur=document.getElementById('map-status-age').textContent;
  window.__queue.push('reject');
  await window.__gobesMapRefreshStatus();
  r.gagalChip=document.querySelector('.cust-presence-chip').textContent.trim();
  r.gagalUmur=document.getElementById('map-status-age').textContent;
  var pre=document.createElement('pre');pre.id='probe-result';
  pre.textContent='PROBE '+JSON.stringify(r);document.body.appendChild(pre);
},100);});
`;
const mapRes = runFixture('map.html', fixture(mapHtml, mapProbe));
console.log('bukti peta:', JSON.stringify(mapRes));
ok(/PPPoE Offline/.test(mapRes.awalChip) && mapRes.awalNodeOffline &&
   /Offline di Peta \(1 dari 1\)/.test(mapRes.awalPill),
  'fixture peta awal: pelanggan offline chip+marker+angka konsisten');
ok(/PPPoE Online/.test(mapRes.sesudahChip) && !mapRes.sesudahNodeOffline &&
   /Online di Peta \(1 dari 1\)/.test(mapRes.sesudahPillOnline) &&
   /Offline di Peta \(0 dari 0\)/.test(mapRes.sesudahPillOffline),
  'fixture peta refresh: pelanggan jadi online tanpa reload');
ok(mapRes.apPinHijau && mapRes.apOnlineCount === '1',
  'fixture peta refresh: marker AP 004 hijau + hitungan AP online');
ok(mapRes.panelDibuka && mapRes.panelTetapDibuka &&
   /diperbarui otomatis 30 dtk/.test(mapRes.umur),
  'fixture peta refresh: panel tetap terbuka, umur data disebut');
ok(/PPPoE Online/.test(mapRes.takTerbacaChip) && /belum terbaca/.test(mapRes.takTerbacaUmur),
  'fixture peta: presence tak terbaca tidak mengarang offline');
ok(/PPPoE Online/.test(mapRes.gagalChip) && /gagal diperbarui/.test(mapRes.gagalUmur),
  'fixture peta: fetch gagal status terakhir dipertahankan');

// Peta mobile (HP 390x844): pelanggan offline->online saat panel
// dibuka, pencarian+filter aktif, dan popup terbuka — semuanya
// harus utuh; data tak terbaca/gagal tidak mengarang offline;
// popup yang dibuka lagi sesudah refresh menampilkan status baru.
const mobileProbe = `
window.__queue=[];window.__urls=[];
window.fetch=function(url){window.__urls.push(String(url));
  var next=window.__queue.shift();
  if(next==='reject')return Promise.reject(new Error('jaringan putus'));
  return Promise.resolve({ok:true,json:function(){return Promise.resolve(next);}});};
window.addEventListener('load',function(){setTimeout(async function(){
  var r={};
  function pinOffline(){var n=document.getElementById('onu-node-1');
    var pin=n&&n.querySelector('.onu-marker-active, .onu-marker-iso');
    return !!(pin&&pin.classList.contains('is-offline'));}
  function counts(){return document.getElementById('cntPppoeOnline').textContent+'/'+
    document.getElementById('cntPppoeOffline').textContent+'/'+
    document.getElementById('cntPppoeUnknown').textContent;}
  function badge(){var b=document.querySelector('.leaflet-popup .cust-popup-presence');
    return b?b.textContent.trim():null;}
  r.awalCounts=counts();r.awalPinOffline=pinOffline();
  r.awalUmur=document.getElementById('map-mobile-status-age').textContent;
  document.getElementById('btnPanelToggle').click();
  var search=document.getElementById('searchInput');
  search.value='Pelanggan';search.dispatchEvent(new Event('input',{bubbles:true}));
  document.querySelector('.pill-btn[data-filter="active"]').click();
  var marker=document.getElementById('onu-node-1')
    .closest('.leaflet-marker-icon')._marker;
  marker.openPopup();
  r.awalBadge=badge();
  var stubMap=window.__stubMaps[0];
  r.zoomAwal=stubMap.getZoom();r.centerAwal=JSON.stringify(stubMap._center);
  window.__queue.push({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:true,at:Date.now(),onlineUsernames:['UJI1']}}});
  await window.__gobesMapMobileRefreshStatus();
  r.sesudahBadge=badge();r.sesudahCounts=counts();
  r.sesudahPinOffline=pinOffline();
  r.popupTetapTerbuka=!!document.querySelector('.leaflet-popup');
  r.panelTetapDibuka=!document.getElementById('topControls')
    .classList.contains('is-collapsed');
  r.cariTetap=search.value;
  r.filterTetap=document.querySelector('.pill-btn[data-filter="active"]')
    .classList.contains('active');
  r.zoomSesudah=stubMap.getZoom();
  r.centerSesudah=JSON.stringify(stubMap._center);
  r.umur=document.getElementById('map-mobile-status-age').textContent;
  window.__queue.push({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:false,at:null,onlineUsernames:[]}}});
  await window.__gobesMapMobileRefreshStatus();
  r.takTerbacaBadge=badge();r.takTerbacaCounts=counts();
  r.takTerbacaUmur=document.getElementById('map-mobile-status-age').textContent;
  window.__queue.push('reject');
  await window.__gobesMapMobileRefreshStatus();
  r.gagalBadge=badge();r.gagalCounts=counts();
  r.gagalUmur=document.getElementById('map-mobile-status-age').textContent;
  marker.closePopup();
  window.__queue.push({success:true,data:{timestamp:Date.now(),
    customerPresence:{available:true,at:Date.now(),onlineUsernames:[]}}});
  await window.__gobesMapMobileRefreshStatus();
  r.offlineLagiCounts=counts();r.offlineLagiPin=pinOffline();
  var pin=document.getElementById('onu-node-1')
    .querySelector('.onu-marker-active, .onu-marker-iso');
  r.offlineLagiTitle=pin?pin.getAttribute('title'):null;
  marker.openPopup();
  r.badgeDibukaLagi=badge();
  r.urls=window.__urls;
  var pre=document.createElement('pre');pre.id='probe-result';
  pre.textContent='PROBE '+JSON.stringify(r);document.body.appendChild(pre);
},100);});
`;
const mobileRes = runFixture('map-mobile.html',
  fixture(mobileHtml, mobileProbe), '390,844');
console.log('bukti mobile:', JSON.stringify(mobileRes));
ok(mobileRes.awalCounts === '0/1/0' && mobileRes.awalPinOffline &&
   mobileRes.awalBadge === 'PPPoE Offline' &&
   /diperbarui otomatis 30 dtk/.test(mobileRes.awalUmur),
  'fixture mobile awal: angka+marker oranye+badge popup offline konsisten');
ok(mobileRes.sesudahBadge === 'PPPoE Online' &&
   mobileRes.sesudahCounts === '1/0/0' && !mobileRes.sesudahPinOffline,
  'fixture mobile refresh: pelanggan jadi online tanpa reload');
ok(mobileRes.popupTetapTerbuka && mobileRes.panelTetapDibuka &&
   mobileRes.cariTetap === 'Pelanggan' && mobileRes.filterTetap &&
   mobileRes.zoomSesudah === mobileRes.zoomAwal &&
   mobileRes.centerSesudah === mobileRes.centerAwal,
  'fixture mobile refresh: popup/panel/cari/filter/zoom/posisi utuh');
ok(/diperbarui otomatis 30 dtk/.test(mobileRes.umur) &&
   mobileRes.urls.length >= 1 &&
   mobileRes.urls.every(u => u === '/admin/api/ap-voucher/summary'),
  'fixture mobile refresh: API ringkasan yang sama + umur data disebut');
ok(mobileRes.takTerbacaBadge === 'PPPoE Online' &&
   mobileRes.takTerbacaCounts === '1/0/0' &&
   /belum terbaca/.test(mobileRes.takTerbacaUmur) &&
   /status terakhir dipertahankan/.test(mobileRes.takTerbacaUmur),
  'fixture mobile: presence tak terbaca tidak mengarang offline');
ok(mobileRes.gagalBadge === 'PPPoE Online' &&
   mobileRes.gagalCounts === '1/0/0' &&
   /gagal diperbarui/.test(mobileRes.gagalUmur),
  'fixture mobile: fetch gagal status terakhir dipertahankan');
ok(mobileRes.offlineLagiCounts === '0/1/0' && mobileRes.offlineLagiPin &&
   /PPPoE Offline/.test(mobileRes.offlineLagiTitle || '') &&
   mobileRes.badgeDibukaLagi === 'PPPoE Offline',
  'fixture mobile: offline lagi marker+title+badge popup berikutnya terbaru');

console.log(`test-peta-ap-refresh-20261223: ${checks} pemeriksaan lulus`);
