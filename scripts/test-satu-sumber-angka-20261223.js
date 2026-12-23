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
ok(read('views/admin/mikrotik_display.ejs').includes('akun voucher (stok+terpakai)'),'voucher penyebut jujur');
console.log(`test-satu-sumber-angka-20261223: ${n} pemeriksaan, ${process.exitCode?'ADA GAGAL':'semua lulus'}`);
