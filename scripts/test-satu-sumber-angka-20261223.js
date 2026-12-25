'use strict';
const fs=require('fs'),path=require('path');const root=path.join(__dirname,'..');
let n=0;function ok(c,l){n++;if(!c){console.error('FAIL',l);process.exitCode=1;}}
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
// Puncak per arah terpisah
const {createTrafficStatsStore,capacityStatus}=require('../utils/nocTrafficStats');
const store=createTrafficStatsStore({});
const t0=Date.UTC(2026,11,23,2,0,0); // 09.00 WIB
let cap={rxMbps:200,txMbps:200};
store.record({at:t0,sources:[{key:'a|ether1',rxBytes:0,txBytes:0}],rxBps:190e6,txBps:10e6,peakRxBps:190e6,peakTxBps:10e6,peakAt:t0,peakConfirmed:true,rateKnown:true,complete:true,capacity:cap});
store.record({at:t0+3600e3,sources:[{key:'a|ether1',rxBytes:1e9,txBytes:1e8}],rxBps:150e6,txBps:100e6,peakRxBps:150e6,peakTxBps:100e6,peakAt:t0+3600e3,peakConfirmed:true,rateKnown:true,complete:true,capacity:cap});
const sum=store.summary(t0+3600e3,cap,{rxBps:50e6,txBps:90e6});
ok(sum.capacity.peakRxPercent===95,'puncak RX terberat 95% bukan sampel total');
ok(sum.capacity.peakPercent===95,'peakPercent terberat per arah');
const c2=capacityStatus(50e6,90e6,{rxMbps:500,txMbps:100});
ok(c2.heavierDirection==='tx'&&c2.percent===90,'arah terberat TX terdeteksi');
// AP displayName
const ap=read('services/apVoucherService.js');
ok(ap.includes("'AP ' + name"),'AP 004 displayName');
ok(read('views/admin/ap_voucher.ejs').includes('item.displayName'),'kartu AP displayName');
ok(read('routes/customerAPI.js').includes('lat: i.latitude'),'APK peta AP lat/lng');
// Presence peta
ok(read('services/nocService.js').includes('customerPresence'),'presence NOC');
ok(read('views/admin/map.ejs').includes("applyStatusFilter('offline')"),'pill offline peta');
ok(read('views/admin/map.ejs').includes('is-offline'),'marker offline beda');
// Dashboard/ACS/CPU jujur
ok(read('views/admin/dashboard.ejs').includes('setInterval(loadCats,20000)'),'dashboard polling kategori');
ok(read('views/admin/routers.ejs').includes("live.cpuLoad == null"),'CPU null bukan 0');
ok(!read('app-customer.js').includes('acs: { total: 0'),'ACS fallback bukan 0');
ok(read('services/nocService.js').includes('lastGoodHotspotByRouter'),'hotspot data terakhir');
ok(read('views/admin/mikrotik_display.ejs').includes('total RX+TX'),'puncak label total');
ok(read('views/admin/mikrotik_display.ejs').includes('voucher aktif (stok+terpakai; total'),'voucher penyebut jujur');
// ── ACS basi/terputus + RX Dashboard = NOC (satu snapshot) ──
const snapSvc = require('../services/dashboardSnapshotService');
const nocI = require('../services/nocService')._internals;
// Tally NOC: lemah segar -27<RX<=-25, kritis segar RX<=-27 (+LOS
// segar), yang inform basi terpisah dan tidak masuk warning.
const nowMs = Date.UTC(2026, 11, 23, 4, 0, 0);
const fresh = nowMs - 60e3, basi = nowMs - 3600e3;
const tally = nocI.tallyOntDevices([
  { label: 'lemah1', rx: -26, lastInformMs: fresh },
  { label: 'lemah2', rx: -25, lastInformMs: fresh },
  { label: 'kritis1', rx: -27, lastInformMs: fresh },
  { label: 'los1', rx: null, los: true, lastInformMs: fresh },
  { label: 'lemah-basi', rx: -26, lastInformMs: basi },
  { label: 'kritis-basi', rx: -29, lastInformMs: basi },
  { label: 'sehat', rx: -20, lastInformMs: fresh },
  { label: 'unknown', rx: null, lastInformMs: fresh }
], nowMs);
ok(tally.weak === 2 && tally.critical === 2, 'tally NOC lemah/kritis segar terpisah');
ok(tally.staleWeak === 1 && tally.staleCritical === 1, 'tally NOC RX basi terpisah');
const acsStats = { configured: true, available: true, pending: false,
  partial: false, stale: false, total: 8, online: 6, ageMs: 5000,
  lastSuccessAt: nowMs - 5000, ...tally };
delete acsStats.devices;
const acsSnap = snapSvc.acsSnapshotFromStats(acsStats, nowMs);
ok(acsSnap.warning === acsSnap.weak + acsSnap.critical && acsSnap.warning === 4,
  'warning Dashboard = lemah+kritis segar (RX <=-25), bukan lemah saja');
ok(acsSnap.weakThresholdDbm === -25 && acsSnap.criticalThresholdDbm === -27,
  'threshold RX snapshot -25/-27');
ok(acsSnap.losCount === 1 && acsSnap.staleWeak === 1 && acsSnap.staleCritical === 1,
  'LOS + RX basi ikut snapshot, tidak hilang');
// Alert ACS/RX Dashboard persis alert NOC untuk statistik yang sama.
const nocAcsAlerts = nocI.buildNocAlerts({ acs: acsStats, oltPon: { pons: [] }, now: nowMs });
ok(JSON.stringify(nocAcsAlerts) === JSON.stringify(acsSnap.alerts),
  'alert ACS/RX NOC = alert snapshot Dashboard');
ok(acsSnap.alerts.some(a => a.type === 'rx-weak' && /-27 < RX ≤ -25/.test(a.message)),
  'label rx-weak -27 < RX ≤ -25');
ok(acsSnap.alerts.some(a => a.type === 'rx-critical' && /≤ -27/.test(a.message)),
  'label rx-critical ≤ -27');
// ACS terputus, data terakhir retained: banner offline + basi,
// angka terakhir tetap berlabel, warning tidak jadi 0 palsu.
const retained = snapSvc.acsSnapshotFromStats({ ...acsStats,
  available: false, partial: true, stale: true, ageMs: 300000 }, nowMs);
ok(retained.alerts.some(a => a.type === 'acs-offline' && a.severity === 'critical'),
  'ACS terputus: alert acs-offline');
ok(retained.alerts.some(a => a.type === 'acs-stale' && /Data ACS basi/.test(a.message) && /5 menit lalu/.test(a.message)),
  'ACS terputus retained: alert acs-stale + umur data');
ok(retained.warning === 4 && retained.stale === true,
  'data retained tetap tampil berlabel basi, bukan 0');
// Sebagian server + basi saat masih available.
const partialStale = snapSvc.acsSnapshotFromStats({ ...acsStats,
  partial: true, stale: true, ageMs: 120000,
  servers: [{ name: 'ACS A', available: true }, { name: 'ACS B', available: false }] }, nowMs);
ok(partialStale.alerts.some(a => a.type === 'acs-partial') &&
   partialStale.alerts.some(a => a.type === 'acs-stale'),
  'partial+basi: kedua alert tampil');
ok(partialStale.failedServers.join() === 'ACS B', 'server ACS gagal tercatat');
// Belum terbaca/pending: RX null (bukan 0 sehat), tanpa klaim offline.
const pending = snapSvc.acsSnapshotFromStats(
  { configured: true, available: false, pending: true, total: null, weak: 0, critical: 0 }, nowMs);
ok(pending.warning === null && pending.weak === null && pending.critical === null,
  'ACS pending: warning/weak/critical null bukan 0');
ok(!pending.alerts.some(a => a.type === 'acs-offline'),
  'ACS pending: tidak diklaim terputus');
// View + route memakai snapshot yang sama, fallback tidak hitung RX sendiri.
const dash = read('views/admin/dashboard.ejs');
ok(dash.includes('id="onu-acs-alert"') && dash.includes('renderAcsAlert(d)'),
  'dashboard banner ACS dari acsAlerts');
ok(dash.includes("Lemah ' + (d.weak") && dash.includes('data basi: lemah'),
  'label kartu RX rincian lemah/kritis/basi');
const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes('getAcsSnapshot()') && adminPortal.includes('acsRxFields()'),
  '/api/stats RX+alert dari snapshot bersama');
ok(!adminPortal.includes('if (rx <= -25) weak++') &&
   !adminPortal.includes('warning: (olt.onus_weak'),
  'fallback customerDevice/OLT tidak menghitung RX beda definisi');
ok(read('services/nocService.js').includes('acsAlertsFromStats(acs)'),
  'NOC buildNocAlerts memakai alert snapshot yang sama');

(async () => {
  // Timeout snapshot ACS = pending jujur.
  const timedOut = await snapSvc.getAcsSnapshot({
    getAcsStats: () => new Promise(r => setTimeout(() => r(acsStats), 200)),
    timeoutMs: 20
  });
  ok(timedOut.pending && timedOut.timedOut && timedOut.warning === null,
    'getAcsSnapshot timeout = pending, warning null');
  // Snapshot bersama memuat ACS bila getAcsStats disuntik; fixture
  // tanpa suntikan tidak menyentuh ACS asli (acs null).
  const fakeDb = { prepare: () => ({ all: () => [{ status: 'active', c: 3 }] }) };
  const baseDeps = {
    db: fakeDb,
    billingSvc: { getDashboardStats: () => ({}) },
    getVoucherSourceSummary: async () => null,
    getAdminDashboardFinance: () => null
  };
  snapSvc.resetDashboardSnapshotCache();
  const withAcs = await snapSvc.getDashboardSnapshot({
    force: true, deps: { ...baseDeps, getAcsStats: async () => acsStats } });
  ok(withAcs.acs && withAcs.acs.warning === 4 && withAcs.acs.alerts.length > 0,
    'snapshot bersama memuat ringkasan+alert ACS');
  snapSvc.resetDashboardSnapshotCache();
  const withoutAcs = await snapSvc.getDashboardSnapshot({
    force: true, deps: baseDeps });
  ok(withoutAcs.acs === null, 'fixture tanpa getAcsStats tidak menyentuh ACS asli');
  snapSvc.resetDashboardSnapshotCache();
  console.log(`test-satu-sumber-angka-20261223: ${n} pemeriksaan, ${process.exitCode?'ADA GAGAL':'semua lulus'}`);
  // nocService memuat timer latar; tes selesai = keluar eksplisit.
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('FAIL async', e); process.exit(1); });
