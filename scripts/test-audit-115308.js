#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, name) { if (!cond) throw new Error(name); n++; console.log('ok -', name); }

const apMap = read('views/admin/ap_voucher.ejs');
const ppMap = read('views/admin/map.ejs');
const css = read('public/css/admin.css');
const packages = read('views/admin/packages.ejs');
const mikrotikView = read('views/admin/mikrotik.ejs');
const mikrotikSvc = read('services/mikrotikService.js');
const adminRoute = read('routes/adminPortal.js');
const backupSvc = read('services/backupService.js');

for (const [name, view] of [['AP', apMap], ['PPPoE', ppMap]]) {
  ok((view.includes('autoPanPaddingTopLeft:[24,220]')||view.includes('autoPanPaddingTopLeft:[16,16]')), `popup ${name} tidak masuk bawah header`);
  ok(view.includes("e.key==='Escape'") || view.includes("e.key === 'Escape'"), `Escape ${name} ada`);
  ok(view.includes('map.closePopup()'), `Escape ${name} menutup popup`);
  ok(view.includes('registerCluster') && view.includes('refreshClusters'), `klaster ${name} ada`);
  ok(view.includes('map-cluster-odp') && view.includes('map-cluster-ap') && view.includes('map-cluster-customer'),
    `klaster ${name} ODP/AP/pelanggan`);
  ok((view.includes("zoom>14")||view.includes("zoom>=17")) && view.includes('fitBounds'), `klik klaster ${name} zoom`);
  ok(view.includes('focusKeep') && view.includes('focusVisible'), `Fokus Jalur ${name} marker+daftar`);
}
ok(apMap.includes("'ap:secret:'+") && apMap.includes('focusKeep.has(focusKeyAp)'), 'Fokus AP tanpa profil ikut tersaring');
ok(ppMap.includes("focusKeep.has('customer:'") && ppMap.includes("focusKeep.has('odp:'"),
  'Fokus PPPoE menyaring tabel pelanggan+ODP');
ok(css.includes('--card: var(--bg2)') && css.includes('rgba(2,6,23,.86)'), 'dialog bulk solid/redup');
ok(apMap.includes('background:rgba(2,6,23,.88)') && ppMap.includes('background:rgba(2,6,23,.88)'),
  'modal kedua peta tidak tembus');
ok(packages.includes("e.key==='Escape'") && packages.includes("classList.remove('show')"),
  'Tambah/Edit Paket Escape tutup');

ok(mikrotikView.includes('id="hotspot-online-count">--') && mikrotikView.includes('id="total-hotspot-count">--'),
  'kartu hotspot awal bukan 0 palsu');
ok(mikrotikView.includes('/admin/api/mikrotik/hotspot-summary?routerId='),
  'kartu hotspot satu ringkasan');
ok(adminRoute.includes("roleRouterIdOrDefault(req.query.routerId, 'voucher')"),
  'Semua Router hotspot tetap MikroTik Voucher');
ok(mikrotikSvc.includes("conn.api.send(['/ip/hotspot/active/print'") &&
   mikrotikSvc.includes("conn.api.send(['/ip/hotspot/user/print', '=.proplist=.id,name'])"),
  'ringkasan hotspot satu koneksi berurutan');
ok(backupSvc.includes('getAutoBackupStatus') && backupSvc.includes('nodeCron.validate'),
  'status+validasi jadwal backup');
ok(adminRoute.includes('backupSvc.scheduleAutoBackup()'), 'simpan pengaturan pasang ulang jadwal backup');

// Fungsional state AP basi: profil asli dipertahankan, state turunan dibersihkan.
const db = require('../config/database');
const apSvc = require('../services/apVoucherService');
apSvc.ensureTables();
const routerKey = 'test-115308';
db.prepare("DELETE FROM ap_voucher_state WHERE router_key=?").run(routerKey);
db.prepare("DELETE FROM ap_voucher_profiles WHERE secret_name IN ('AP-115308','STALE-115308')").run();
db.prepare("INSERT INTO ap_voucher_profiles(secret_name,location_name) VALUES('STALE-115308','Profil asli')").run();
db.prepare(`INSERT INTO ap_voucher_state(router_key,secret_name,state,since_ts,last_seen_ts,updated_ts)
  VALUES(?,?,'online',?,?,?)`).run(routerKey, 'STALE-115308', Date.now()-172800000, Date.now()-172800000, Date.now()-172800000);
apSvc.processPresence({ available: false, secretTotal: 0, routerKey, items: [] });
ok(db.prepare("SELECT COUNT(*) c FROM ap_voucher_state WHERE router_key=?").get(routerKey).c === 1,
  'scan gagal tidak menghapus state AP');
apSvc.processPresence({
  available: true, secretTotal: 2, routerKey,
  items: [{ secretName: 'AP-115308', status: 'online', online: true, profileName: 'default', interfaceName: '<pppoe-AP-115308>' }]
});
const states = db.prepare("SELECT secret_name FROM ap_voucher_state WHERE router_key=? ORDER BY secret_name").all(routerKey);
ok(states.length === 1 && states[0].secret_name === 'AP-115308', 'state AP basi 77 vs 76 dibersihkan');
ok(db.prepare("SELECT COUNT(*) c FROM ap_voucher_profiles WHERE secret_name='STALE-115308'").get().c === 1,
  'profil AP asli tidak dihapus');
db.prepare("DELETE FROM ap_voucher_state WHERE router_key=?").run(routerKey);
db.prepare("DELETE FROM ap_voucher_profiles WHERE secret_name IN ('AP-115308','STALE-115308')").run();

// Fungsional klasifikasi backup: file acak/snapshot update tidak menutupi basi.
const anomaly = require('../services/anomalyHealthService');
const backupDir = path.join(root, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const stamp = Date.now();
const real = path.join(backupDir, `billing_db_test115308-${stamp}.db`);
const random = path.join(backupDir, `acak-test115308-${stamp}.json`);
const snap = path.join(backupDir, `gobesnet-update-test115308-${stamp}`);
fs.writeFileSync(real, 'db');
fs.writeFileSync(random, '{}');
fs.mkdirSync(snap);
const old = new Date(Date.now() - 128 * 3600000);
fs.utimesSync(real, old, old);
try {
  const latest = anomaly.latestBackup();
  ok(latest.fileName === path.basename(real), 'backup nyata dipilih, file acak diabaikan');
  ok(latest.status === 'critical' && latest.ageHours >= 127, 'backup 128 jam tetap kritis');
  ok(latest.updateSnapshot && latest.label.includes('bukan pengganti backup terjadwal'),
    'snapshot update disebut terpisah');
} finally {
  fs.rmSync(real, { force: true });
  fs.rmSync(random, { force: true });
  fs.rmSync(snap, { recursive: true, force: true });
}

console.log(`\n${n} pemeriksaan audit 115308 lulus`);
