#!/usr/bin/env node
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, name) { assert.ok(cond, name); n++; console.log('ok -', name); }
function eq(a, b, name) { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); }

// Topologi: ODP menempel ODP tanpa akar belum tersambung, label OLT tidak
// boleh memakai nama ODP induk, trunk/estimasi tidak dikarang.
const topo = require('../services/topologyService');
{
  const t = topo.buildLinks({
    nodes: [],
    odps: [
      { id: 1, name: 'ODP-INDUK', lat: -7.7, lng: 108.5 },
      { id: 2, name: 'ODP-ANAK', lat: -7.71, lng: 108.51, parent_type: 'odp', parent_id: 1 }
    ],
    aps: [{ id: 3, secret_name: 'AP-X', latitude: -7.72, longitude: 108.52, odp_id: 2, ap_mode: 'voucher', onu_distance_m: 3000 }],
    customers: [{ id: 4, name: 'Pelanggan', lat: -7.73, lng: 108.53, odp_id: 2, onu_distance_m: 2800 }]
  });
  eq(t.counts.odpUnconnected, 2, 'ODP induk+anak tanpa akar dihitung belum tersambung');
  eq(t.counts.odpRootless, 1, 'ODP menempel tapi rootless dibedakan');
  eq(t.counts.odpRootConnected, 0, 'belum ada ODP tersambung akar');
  eq(t.counts.apUnconnected, 1, 'AP di ODP rootless belum tersambung akar');
  eq(t.counts.customerUnconnected, 1, 'pelanggan di ODP rootless belum tersambung akar');
  const child = t.links.find(l => l.childType === 'odp' && l.childId === 2);
  eq(child.oltName, '', 'label OLT tidak memakai nama ODP induk');
  eq(child.rootConnected, false, 'link ODP rootless ditandai');
  eq(child.trunkOltOdpM, null, 'trunk rootless tidak dikarang');
  eq(t.links.find(l => l.childType === 'ap').cableEstimate.estimateOdpOnuM, null, 'estimasi AP rootless tidak dikarang');
}
{
  const t = topo.buildLinks({
    nodes: [
      { id: 1, node_type: 'server', name: 'Server Gobes Net', lat: -7.7, lng: 108.5 },
      { id: 2, node_type: 'olt', name: 'OLT 1', parent_node_id: 1, lat: -7.701, lng: 108.501 }
    ],
    odps: [
      { id: 1, name: 'ODP-A', lat: -7.71, lng: 108.51, parent_type: 'node', parent_id: 2 },
      { id: 2, name: 'ODP-B', lat: -7.72, lng: 108.52, parent_type: 'odp', parent_id: 1 }
    ],
    aps: [], customers: []
  });
  eq(t.counts.odpRootConnected, 2, 'rantai ODP sampai OLT/Server tersambung akar');
  eq(t.links.find(l => l.childId === 2).oltName, '', 'ODP anak tanpa olt_name tidak dilabeli nama ODP induk');
  eq(t.links.find(l => l.childId === 2).rootName, 'Server Gobes Net', 'nama akar terbaca');
}

// Monitoring: backup satu akar masalah, sertifikat watchdog.
{
  const src = read('services/anomalyHealthService.js');
  const combine = vm.runInNewContext(src.match(/function combineHealthStatus[\s\S]*?\n}\n/)[0] + ';combineHealthStatus');
  const combined = combine({ status: 'healthy', issues: [], warnings: [] }, [
    { level: 'critical', title: 'Backup perlu diperiksa', detail: 'umur 129 jam' }
  ], [
    { name: 'Backup terakhir', status: 'critical', detail: 'file lama' },
    { name: 'Backup otomatis', status: 'critical', detail: 'nonaktif' },
    { name: 'Database', status: 'ok', detail: 'bisa dibaca' }
  ]);
  eq(combined.criticalCount, 1, 'backup tidak dihitung 3 kritis');
  ok(combined.issues[0].includes('file lama') && combined.issues[0].includes('nonaktif'), 'detail backup digabung satu isu');
  ok(src.includes('watchdog') && src.includes('nextRetryAt') && src.includes("status: 'info'"), 'sertifikat Memeriksa punya watchdog/retry dan bukan warning macet');
}

// Paket satu dialog, field satu, klik pertama handler awal.
{
  const v = read('views/admin/packages.ejs');
  eq((v.match(/id="packageModal"/g) || []).length, 1, 'satu dialog paket');
  ok(!v.includes('id="addModal"') && !v.includes('id="editModal"'), 'dialog Tambah/Edit ganda dihapus');
  for (const name of ['name','speed_down','speed_up','speed_down_upto','speed_up_upto','is_active']) {
    eq((v.match(new RegExp(`name="${name}"`, 'g')) || []).length, 1, `field paket ${name} satu`);
  }
  ok(v.includes('list="mikrotikProfiles"') && v.includes('__pkgPending'), 'nama/profil satu kolom datalist + klik pertama tidak gagal');
}

// Update tombol/banner.
{
  const v = read('views/admin/update.ejs');
  ok(v.includes('id="gobesnetRunBtn"') && v.includes('disabled title="Cek Update dulu"'), 'tombol Update awal nonaktif');
  ok(v.includes('setHasUpdate(!!d.needsUpdate') && v.includes('Sudah Versi Terbaru'), 'versi sama tombol nonaktif berlabel jelas');
  ok(v.includes('_bannerStale') && v.includes('Hasil update lama sudah tidak ditampilkan'), 'banner update lama disembunyikan');
}

// Sidebar/dashboard.
{
  const css = read('public/css/admin.css');
  ok(css.includes('.sb-nav{flex:1 1 auto;min-height:0;overflow-y:auto'), 'grup sidebar area scroll sendiri');
  ok(css.includes('.sb-section{position:sticky;top:0'), 'header grup sidebar sticky');
  const dash = read('views/admin/dashboard.ejs');
  ok(dash.includes('white-space:normal;max-width:128px') && !dash.includes('donut-lbl{font-size:11px'), 'label donat membungkus tidak ellipsis');
  ok(dash.includes('id="onu-retry"') && dash.includes('gobes-onu-last-known') && dash.includes('Mencoba lagi otomatis'), 'kartu ONU retry + data terakhir berlabel');
}

// Kedua peta.
for (const [name, file, mode] of [['Voucher','views/admin/ap_voucher.ejs','voucher'],['PPPoE','views/admin/map.ejs','pppoe']]) {
  const v = read(file);
  ok(v.includes('btn-edit-cable-main') && v.includes('cable-popup-actions') && v.includes('cable-action-secondary'), `${name} Edit Kabel/popup kontras`);
  ok(v.includes('Batal Ganti Sambungan') && v.includes('reconnect-banner'), `${name} Ganti Sambungan ada Batal terlihat`);
  ok(v.includes('HAPUS SAMBUNGAN KABEL?') && v.includes('descendantCounts'), `${name} Hapus konfirmasi dampak`);
  ok(v.includes('Sudah Lurus') && v.includes('Undo Kosong'), `${name} Luruskan/Undo label jujur`);
  ok(v.includes('belum ada titiknya (0 titik ditambah Imam)') && v.includes('odpRootless'), `${name} progres Server/OLT dan rootless jujur`);
  ok(v.includes('targetZoom=Math.min(17,Math.max(zoom+2,15))'), `${name} klik cluster pasti zoom`);
  ok(v.includes('initialMapView') && v.includes("window.innerWidth<640?14:15"), `${name} zoom awal dekat median ODP`);
  ok(v.includes('syncCableVisibility') && v.includes('cableVisible'), `${name} garis mengikuti layer/Fokus`);
  ok(!v.includes("[[odpLayer,'toggle-odp'],[apLayer,'toggle-ap'],[customerLayer,'toggle-customer']"), `${name} Fokus tidak memaksa semua layer menyala`);
  ok(v.includes('Pratinjau dampak') && v.includes('Total panjang garis lurus perkiraan') && v.includes('Pilih tujuan yang sudah tersambung'), `${name} bulk tujuan akar + pratinjau`);
  if (mode === 'voucher') {
    ok(v.includes('id="btn-fit-map"') && v.includes('Fit Peta'), 'Voucher ada Fit Peta');
    ok(v.includes("return vlan===200||!!customerOn"), 'Voucher default VLAN200, VLAN100 hanya layer pelanggan');
    ok(v.includes("if(link.childType==='customer')return !!customerOn"), 'Voucher pelanggan PPPoE default tersembunyi');
  } else {
    ok(v.includes("return vlan===100||!!apOn"), 'PPPoE default VLAN100, VLAN200 mengikuti layer AP');
  }
  const scripts = [...v.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  ok(scripts.length >= 1, `${name} script ditemukan`);
  for (const code of scripts) {
    const cleaned = code.replace(/<%-[\s\S]*?%>/g, "'x'").replace(/<%= [\s\S]*?%>/g, 'x');
    new vm.Script(cleaned); n++;
  }
}
for (const file of ['views/admin/packages.ejs','views/admin/update.ejs','views/admin/dashboard.ejs']) {
  const v = read(file);
  for (const code of [...v.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])) {
    const cleaned = code.replace(/<%-[\s\S]*?%>/g, "'x'").replace(/<%= [\s\S]*?%>/g, 'x');
    new vm.Script(cleaned); n++;
  }
}
ok(read('services/gobesnetUpdateService.js').includes("'scripts/test-audit-122303.js'"), 'tes audit 122303 permanen updater');
console.log(`\n${n} pemeriksaan audit 122303 lulus`);
