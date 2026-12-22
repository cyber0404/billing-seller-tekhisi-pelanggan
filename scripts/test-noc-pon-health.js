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
ok(src.includes('oltPon: await getOltPonHealth()'), 'payload NOC membawa oltPon');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','User Voucher Online','Stok Voucher','RX Terlemah','ONT Offline Terlama','Tiket Terbuka','Backup Terakhir','Secret PPPoE','Brute Force Block'])
  ok(view.includes(label), 'ringkasan lengkap: ' + label);
ok(view.includes('grid-template-columns: 1fr 1fr') && view.includes('Ringkasan kanan 2 kolom'),
  'ringkasan 2 kolom ringkas tanpa scroll');
console.log(`OK test-noc-pon-health: ${checks} checks`);
