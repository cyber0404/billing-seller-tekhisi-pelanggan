'use strict';
/* Regresi Fokus C: OLT pagination + traffic jujur, ACS 227 vs OLT 229,
   briefing WA sumber ACS benar, NOC redaman/voltase, area tanpa-area,
   ONU Provision port SSH, template isolir qris, Live Chat tidak auto-open,
   satu kotak cari Pelanggan/ACS, Keluhan pagination + nama teknisi bersih,
   typo WA. Tanpa menyentuh pembayaran/manifest.
   Jalankan: node scripts/test-audit-fokus-c.js */
const fs = require('fs'), path = require('path'), assert = require('assert'), vm = require('vm');
const Module = require('module');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (name, a, b) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };

// ── OLT pagination + traffic ──────────────────────────────────────────────
const olts = read('views/admin/olts.ejs');
ok('OLT ONU pakai pager bersama + kotak cari yang sama',
  olts.includes('data-gobes-pager="ONU" data-gobes-pager-search="#onu-search"'));
ok('OLT tidak ada filter tabel lama yang bentrok pager', !olts.includes('filterOnuTable()'));
ok('OLT label traffic Masuk/Keluar jelas',
  olts.includes('Masuk: <span id="stat-traffic-in">') && olts.includes('Keluar: <span id="stat-traffic-out">'));
ok('OLT penjelasan ACS vs OLT ada', olts.includes('inform TR-069'));

const oltSvc = read('services/oltService.js');
ok('uplink tanpa counter bergerak tidak menebak kandidat pertama',
  oltSvc.includes('const ifIndex = best?.idx || null;') && !oltSvc.includes('best?.idx || candidates[0].idx'));
// Unit: ekstrak fungsi murni uplinkTrafficRates
const fnText = oltSvc.slice(oltSvc.indexOf('function uplinkTrafficRates'),
  oltSvc.indexOf('\n}\n', oltSvc.indexOf('function uplinkTrafficRates')) + 3);
const ctx = {}; vm.createContext(ctx); vm.runInContext(fnText + '\nthis.f = uplinkTrafficRates;', ctx);
const rates = ctx.f;
eq('traffic keluar delta 0 = tidak terbaca (null), bukan 0',
  rates({ rx: 1000n, tx: 500n }, { rx: 9000n, tx: 500n }, 0.8).tx, null);
eq('traffic masuk terhitung dari delta', rates({ rx: 1000n, tx: 500n }, { rx: 9000n, tx: 500n }, 0.8).rx, 10000);
eq('traffic dua arah delta 0 = null/null',
  JSON.stringify(rates({ rx: 1n, tx: 2n }, { rx: 1n, tx: 2n }, 0.8)), '{"rx":null,"tx":null}');
eq('counter kosong = null', rates({ rx: null, tx: 2n }, { rx: 9n, tx: 10n }, 0.8).rx, null);

// ── ACS 227 selaras + satu kotak cari ─────────────────────────────────────
const acs = read('views/admin/acs.ejs');
ok('ACS penjelasan selisih OLT 229 vs ACS 227',
  acs.includes('OLT 229 vs ACS 227') && acs.includes('inform TR-069'));
ok('ACS total label jujur saat pencarian',
  acs.includes("'Hasil Pencarian' : 'Total Modem (inform TR-069)'"));
ok('ACS satu kotak cari (pager memakai kotak server)',
  acs.includes('data-gobes-pager-search="#acs-search"') && acs.includes('Satu kotak cari'));
const customers = read('views/admin/customers.ejs');
ok('Pelanggan satu kotak cari (pager memakai kotak server)',
  customers.includes('data-gobes-pager-search="#customer-search"') && customers.includes('Satu kotak cari'));
const ui = read('public/js/gobes-ui.js');
ok('pager cari SN tanpa pemisah', ui.includes("qClean=q.replace"));

// ── Briefing WA sumber benar ──────────────────────────────────────────────
const briefingSrc = read('services/morningBriefingService.js');
ok('briefing tidak lagi menghitung acs_devices lokal',
  !/FROM acs_devices/.test(briefingSrc) && briefingSrc.includes('getAcsStatsFresh'));
ok('nocService ekspor sumber ACS yang sama',
  read('services/nocService.js').includes('getAcsStatsFresh: fetchMultiServerAcsStats'));

// Stub DB/logger/settings lalu uji format briefing
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request.endsWith('config/database')) return { prepare: () => ({ get: () => ({}), all: () => [] }) };
  if (request.endsWith('config/logger')) return { logger: { warn() {}, info() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return { getSetting: (k, d) => d };
  return origLoad.apply(this, arguments);
};
delete require.cache[require.resolve('../services/morningBriefingService')];
const briefing = require('../services/morningBriefingService');
Module._load = origLoad;
const baseMetrics = () => ({
  network: { activePppoe: 229, totalAcs: 227, onlineAcs: 227, offlineAcs: 0, criticalOptical: [], criticalCount: 0, staleCritical: 0, rxUnknown: 0, acsConfigured: true, acsAvailable: true, acsPartial: false },
  olt: { total: 229, online: 229, offline: 0, weak: 5 },
  customers: { total: 157, active: 156, suspended: 1 }, newYesterday: 0, birthdays: [],
  tickets: { openCount: 0, closedYesterday: 0, sampleTickets: [] },
  system: { cpuLoad: '0.10', ramUsed: '40%', diskUsed: '30%' },
  security: { autoBlock: true, attacksLast24h: 0, blockedIps: 0, blockedMacs: 0 },
});
const msg = briefing.formatBriefingMessage(baseMetrics());
ok('briefing ONT 227/227 dari ACS, bukan 0/4', msg.includes('ONT Online (ACS, inform TR-069): *227 / 227*') && !msg.includes('0 / 4'));
ok('briefing jelaskan selisih ACS vs OLT', msg.includes('Selisih ACS vs OLT wajar'));
const m2 = baseMetrics(); m2.network.acsAvailable = false; m2.network.totalAcs = 0; m2.network.onlineAcs = 0;
const msg2 = briefing.formatBriefingMessage(m2);
ok('briefing ACS tak terhubung = tidak terbaca, bukan 0/0',
  msg2.includes('tidak terbaca (ACS belum terhubung)') && !msg2.includes('0 / 0'));

// ── NOC redaman + voltase ─────────────────────────────────────────────────
const noc = read('views/admin/mikrotik_display.ejs');
ok('NOC redaman sebagian belum terbaca tidak OK polos',
  noc.includes('RX belum terbaca') && noc.includes("opticalAlert.textContent = `${acs.rxUnknown} RX belum terbaca`"));
ok('NOC voltase/suhu dua MikroTik tidak terbaca ditulis jujur',
  noc.includes("byId('voltage').textContent") &&
  noc.includes("byId('temp').textContent") &&
  noc.includes("'tidak terbaca'") &&
  noc.includes('renderHardwarePanel') &&
  noc.includes("key: 'pppoe'") && noc.includes("key: 'voucher'"));

// ── Area 156/157 + kolektor ───────────────────────────────────────────────
const areaSrc = read('services/areaService.js');
ok('area rekonsiliasi tanpa-area dihitung', areaSrc.includes('getAreaReconciliation') && areaSrc.includes('customersWithoutArea'));
const areas = read('views/admin/areas.ejs');
ok('area baris Tanpa Area + rekonsiliasi tampil',
  areas.includes('Tanpa Area / Belum Terpetakan') && areas.includes('Rekonsiliasi pelanggan'));
const collectors = read('views/admin/collectors.ejs');
ok('kolektor area kosong = Semua Area (bebas), area lama ditandai',
  collectors.includes('Semua Area (bebas)') && collectors.includes('area lama, tidak ada di master'));
// Unit rekonsiliasi dengan DB stub
Module._load = function (request, parent, isMain) {
  if (request.endsWith('config/database')) return {
    prepare: (sql) => ({ get: () => /FROM customers/.test(sql)
      ? { total: 157, empty_area: 1, unknown_area: 0 }
      : { total: 3, empty_area: 2, unknown_area: 1 }, all: () => [] })
  };
  return origLoad.apply(this, arguments);
};
delete require.cache[require.resolve('../services/areaService')];
const areaSvc = require('../services/areaService');
Module._load = origLoad;
const rec = areaSvc.getAreaReconciliation();
eq('rekonsiliasi 156 terpetakan + 1 tanpa area = 157', rec.customersTotal - rec.customersWithoutArea, 156);
eq('kolektor semua-area terpisah dari area tak dikenal', rec.collectorsAllAreas + rec.collectorsUnknownArea, 3);

// ── ONU Provision port SSH ────────────────────────────────────────────────
const portal = read('routes/adminPortal.js');
ok('provision fallback tidak memakai telnet_port sebagai SSH',
  !portal.includes('port: activeOlt.telnet_port') && portal.includes('telnet_port OLT'));
const prov = read('views/admin/onu_provision.ejs');
ok('provision label Port SSH bawaan 22 + peringatan 23=Telnet',
  prov.includes('Port SSH (bawaan 22)') && prov.includes('Port 23 adalah Telnet') &&
  prov.includes('Nilai tersimpan saat ini 23'));

// ── Template WA isolir qris ───────────────────────────────────────────────
const tmpl = read('views/admin/whatsapp_templates.ejs');
ok('template isolir daftar variabel lengkap + qris terisi',
  tmpl.includes('Variabel yang terisi di template isolir') &&
  tmpl.includes('<b>{{qris_nominal}}</b>, <b>{{qris_qr}}</b>') &&
  !tmpl.includes('tidak terisi otomatis pada template isolir'));

// ── Live Chat tidak auto-open ─────────────────────────────────────────────
const live = read('views/admin/whatsapp_live_chat.ejs');
ok('live chat tidak membuka percakapan pertama otomatis',
  !live.includes('Auto open first conversation') && !live.includes('openChat(first.phone') &&
  live.includes('Pilih percakapan'));

// ── Keluhan pagination + nama teknisi ─────────────────────────────────────
ok('keluhan pakai pager bersama', read('views/admin/tickets.ejs').includes('data-gobes-pager="keluhan"'));
Module._load = function (request, parent, isMain) {
  if (request.endsWith('config/database')) return {
    prepare: () => ({
      all: () => [{ id: 1, customer_name: '"Sari"', technician_name: "'Budi'" }],
      get: () => ({ id: 1, customer_name: '"Sari"', technician_name: '"Budi"' })
    })
  };
  return origLoad.apply(this, arguments);
};
for (const m of ['../services/ticketService', '../services/adminService'])
  delete require.cache[require.resolve(m)];
const ticketSvc = require('../services/ticketService');
Module._load = origLoad;
eq('nama teknisi kutip literal dibersihkan', ticketSvc.getAllTickets()[0].technician_name, 'Budi');
eq('nama pelanggan kutip literal dibersihkan', ticketSvc.getTicketById(1).customer_name, 'Sari');

// ── Typo WA ───────────────────────────────────────────────────────────────
const wa = read('views/admin/whatsapp.ejs');
ok('typo biasatidak / Semua:Pelanggan diperbaiki',
  wa.includes('pelanggan biasa <u>tidak dijawab AI</u>,') &&
  wa.includes('Aktif untuk Semua:</b>&nbsp;Pelanggan') &&
  !wa.includes('biasatidak') && !wa.includes('Semua:Pelanggan'));

console.log(`\nSEMUA LULUS (${n} pemeriksaan)`);
