'use strict';
/** Kesehatan PON/OLT NOC: PON1-4, penuh/hampir, kapasitas jujur. */
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const root = path.resolve(__dirname, '..');
let checks = 0; const ok = (c, m) => { checks++; assert.ok(c, m); };
// shapePonHealth murni: ekstrak dari nocService tanpa memuat DB/jaringan.
const src = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
const start = src.indexOf('function shapePonHealth');
const end = src.indexOf('let oltPonCache');
const shapePonHealth = new Function(src.slice(start, end) + '; return shapePonHealth;')();
const mk = (pon, n, online) => Array.from({length:n}, (_,i)=>({pon_port:pon, olt_id:1, online:i<online}));
const stats = { onus_total: 229, onus_online: 227, onus_offline: 2, stale:false,
  cached_at: new Date().toISOString(),
  olts_summary: [{id:1, name:'OLT HSGQ', status:'Online', pon_type:'epon'}],
  onus: [...mk(1,64,64), ...mk(2,63,62), ...mk(3,51,51), ...mk(4,51,50)] };
const h = shapePonHealth(stats);
ok(h.available && h.pons.length === 4, 'PON 1-4 tampil');
ok(h.pons[0].full && h.pons[0].capacity === 64 && h.pons[0].online === 64, 'PON1 64/64 penuh');
ok(h.pons[1].nearFull && !h.pons[1].full, 'PON2 63/64 hampir penuh');
ok(h.pons[2].online === 51 && !h.pons[2].full && !h.pons[2].nearFull, 'PON3 normal');
ok(h.online === 227 && h.total === 229, 'total ONU online real');
// PON kosong tetap tampil, tipe tak diketahui kapasitas null jujur
const h2 = shapePonHealth({onus_total:2, onus_online:2, onus_offline:0,
  olts_summary:[{id:1,name:'OLT',status:'Online',pon_type:''}], onus: mk(2,2,2)});
ok(h2.pons.length === 4 && h2.pons[0].onuCount === 0, 'PON kosong tampil 1-4');
ok(h2.pons[1].capacity === null && h2.pons[1].full === false, 'kapasitas tak diketahui tidak dikarang');
// Tanpa OLT
const h3 = shapePonHealth({olts_summary:[], onus:[]});
ok(!h3.available && h3.configured === false && h3.pons.length === 0, 'tanpa OLT jujur');
// View: panel lama hilang, panel PON ada, layout HP/TV memakai ont-alert-list
const view = fs.readFileSync(path.join(root,'views/admin/mikrotik_display.ejs'),'utf8');
ok(!view.includes('RX Terburuk') && !view.includes('ont-longest-offline-list'), 'panel lama hilang dari view');
ok(view.includes('Kesehatan PON / OLT') && view.includes('pon-health-list'), 'panel PON ada');
ok(view.includes('HAMPIR PENUH') && view.includes('kapasitas belum diketahui'), 'label penuh/jujur ada');
ok(src.includes('const oltPon = await getOltPonHealth()') &&
   src.includes('buildNocAlerts'), 'payload NOC membawa oltPon + alerts sesudahnya');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','User Voucher Online','Stok Voucher','RX Terlemah','ONT Offline Terlama','Tiket Terbuka','Backup Terakhir','Secret PPPoE','Brute Force Block'])
  ok(view.includes(label), 'ringkasan lengkap: ' + label);
ok(view.includes('grid-template-columns: 1fr 1fr') && view.includes('RINGKASAN KANAN RAPi TANPA SCROLL'),
  'ringkasan 2 kolom ringkas tanpa scroll');
// Audit 163217 1366x543: PON tidak dipaksa 228px, grid 2x2 tanpa scrollbar,
// ruang Chat AI direservasi, panel Terputus Terlama+Seller hilang.
ok(!view.includes('minmax(228px'), 'grid PON tidak dipaksa 228px (akar ringkasan terpotong)');
ok(view.includes('#pon-health-list {') && view.includes('grid-template-columns: 1fr 1fr; gap: 4px;') &&
   view.includes('overflow: visible; padding-right: 0;'), 'PON grid 2x2 tanpa scrollbar');
ok(view.includes('grid-template-rows: auto auto auto minmax(0, 1fr) auto') &&
   view.includes('padding-bottom: 52px'), 'kolom kanan setinggi isi + reservasi Chat AI');
ok(view.includes('@media (max-height: 620px) and (min-width: 981px)') &&
   view.includes('AUDIT 164158 (1366x543): SATU LAYAR TANPA SCROLL'),
  'layar pendek 1366x543 satu layar tanpa scroll');
// Audit 164158: hitungan tinggi 543 = header32+KPI46+ticker20+padding/gap28
// + main417; ringkasan 6 baris x31, Chat AI di baris ticker.
for (const frag of ['.noc-header { height: 32px;', '.kpi-card { height: 46px;',
  'grid-template-rows: repeat(6, 31px);', '.noc-ticker-bar { min-height: 20px; padding-right: 122px;',
  'right: 8px; bottom: 4px; height: 24px;', '.chart-canvas-wrap { height: 32px;',
  '.speedometer svg { width: min(76px, 100%); }',
  'grid-template-rows: auto auto auto minmax(0, 1fr);'])
  ok(view.includes(frag), 'satu layar 543: ' + frag);
ok(!view.includes('top-offline-list') && !view.includes('top-seller-list') &&
   view.includes('top-bandwidth-list') && view.includes('top-frequent-list'),
  'panel Terputus Terlama+Seller dihapus, Bandwidth+Sering Terputus tetap');
ok((view.match(/class="vital-item"/g) || []).length === 11, 'ringkasan kanan tepat 11 isi');
ok(view.includes('2 kartu sejajar sama ukuran') && view.includes('.top-panel { display: flex; flex-direction: column; height: 100%; overflow: hidden; }'),
  'Bandwidth+Sering Terputus sejajar sama ukuran tanpa scroll');

// Audit 065716: total null bukan 0, ONU OLT tak cocok partial
// (bukan menempel OLT pertama), detected_pon_type diteruskan,
// penuh tidak ikut hampir penuh, data lama stale.
const hNull = shapePonHealth({ onus_total: null, onus_online: null,
  onus_offline: null, partial: true,
  olts_summary: [{ id: 1, name: 'OLT', status: 'Offline', pon_type: null,
    detected_pon_type: 'EPON', error: 'timeout' }], onus: [] });
ok(hNull.total === null && hNull.online === null && hNull.offline === null,
  'total PON null bukan 0 saat OLT gagal');
ok(hNull.partial === true, 'OLT error partial');
const hUnmatched = shapePonHealth({ onus_total: 65, onus_online: 65,
  onus_offline: 0, cached_at: new Date().toISOString(),
  olts_summary: [{ id: 1, name: 'OLT A', status: 'Online',
    pon_type: null, detected_pon_type: 'epon' }],
  onus: [...mk(1, 64, 64), { pon_port: 1, olt_id: 99, online: true }] });
ok(hUnmatched.pons[0].onuCount === 64 && hUnmatched.pons[0].capacity === 64,
  'detected_pon_type epon jadi kapasitas 64');
ok(hUnmatched.unmatchedOnuCount === 1 && hUnmatched.partial === true,
  'ONU olt tak cocok partial, bukan summaries[0]');
ok(hUnmatched.pons[0].full && !hUnmatched.pons[0].nearFull,
  'PON penuh tidak ikut hampir penuh');
const hStale = shapePonHealth({ ...stats,
  cached_at: new Date(Date.now() - 10 * 60000).toISOString() });
ok(hStale.stale === true && hStale.ageMs >= 10 * 60000, 'PON lama stale + umur');
console.log(`OK test-noc-pon-health: ${checks} checks`);
