'use strict';
const assert = require('assert');
const svc = require('../services/morningBriefingService');
const matrix = require('../utils/notificationMatrix');
const M = {
  invoices: { yesterday:{count:5,total:750000}, thisMonth:{count:40,total:6000000},
    unpaid:{count:8,total:1440000} },
  vouchers: { today:{count:20,total:200000}, yesterday:{count:18,total:180000},
    thisMonth:{count:300,total:3000000}, stock:{available:true,availableStock:100,used:50,total:150} },
  network: { activePppoe:227, acsConfigured:true, acsAvailable:true,
    onlineAcs:229, totalAcs:229, offlineAcs:0, criticalCount:0,
    criticalOptical:[], weakCount:21, nocAlerts:[{type:'pon-full',message:'PON 1 penuh 64/64'}],
    categories:{ apVoucher:{available:true,online:74,enabled:76,offline:2,disabled:0,total:76},
      voucherUsersOnline:118,
      pppoeSecrets:{online:227,enabled:233,offline:6,disabled:0,total:233} } },
  olt:{ total:229, online:229, offline:0, weak:21 },
  customers:{ total:157, active:149, suspended:7 }, newYesterday:0,
  tickets:{ openCount:3, closedYesterday:0, sampleTickets:[
    {customer_name:'AAA',subject:'AP bermasalah',status:'open'},
    {customer_name:'ERWIN',subject:'pergantian modem',status:'in_progress'}] },
  attendanceToday:{ total:0, done:0 },
  system:{ cpuLoad:'0.59', ramUsed:'36%', diskUsed:'19%' },
  security:{ autoBlock:true, attacksLast24h:2, blockedIps:1, blockedMacs:1 },
  birthdays:[]
};
const admin = svc.formatBriefingMessage(M, {role:'admin', name:'', slotName:'pagi', dateWib:'2026-12-26'});
assert.match(admin, /BRIEFING PAGI — GOBES NET/);
assert.match(admin, /KONDISI: PERLU PERHATIAN/);
assert.match(admin, /AP Voucher: \*74\/76 online\* \| user online \*118\*/);
assert.match(admin, /Secret PPPoE: \*227\/233 online\*/);
assert.match(admin, /ONU: \*229\/229 online\* \| sinyal lemah \*21\*/);
assert.match(admin, /PON 1 penuh/);
assert.match(admin, /Total \*157\* \| aktif \*149\* \| terisolir \*7\*/);
assert.match(admin, /TUNGGAKAN[\s\S]*Jatuh tempo: \*Rp1\.440\.000\* \(8 tagihan\)/);
assert.match(admin, /Tiket aktif: \*3\* \| selesai kemarin: \*0\*/);
assert.match(admin, /Absensi teknisi: \*0 masuk\*/);
assert.match(admin, /SISTEM[\s\S]*CPU \*0\.59\*/);
assert.match(admin, /PRIORITAS/);
assert.doesNotMatch(admin, /Pemasukan|Omzet|KEUANGAN|Transaksi Voucher|Stok Voucher|Total user|sellertest/i);
assert.ok(!admin.includes('RX kritis/LOS segar: *0*'));
assert.strictEqual((admin.match(/149/g)||[]).length, 1, 'angka aktif satu tempat');
const tech = svc.formatBriefingMessage(M, {role:'teknisi', name:'Budi', slotName:'pagi', dateWib:'2026-12-26'});
assert.doesNotMatch(tech, /Rp\s?\d|TUNGGAKAN|Pemasukan|Omzet/i);
const popup = matrix.briefingPopupSummary('admin', M, null, 'pagi');
assert.match(popup, /Tunggakan jatuh tempo: Rp 1\.440\.000/);
assert.doesNotMatch(popup, /Pemasukan|Omzet/i);
const popupTech = matrix.briefingPopupSummary('teknisi', M, null, 'pagi');
assert.doesNotMatch(popupTech, /Rp\s?\d/);
// Routing: nomor sama admin+seller sellertest -> satu WA admin, tanpa nama seller.
// Seller murni -> format seller. Teknisi -> tanpa nominal.
(async () => {
  const sent = []; const store = {};
  const dbx = { getAppSetting:(k,d)=> store[k] ?? d,
    saveAppSetting:(k,v)=>{ store[k]=JSON.parse(JSON.stringify(v)); return true; } };
  const r = await svc.sendMorningBriefing({
    _isRetry:true, skipSoundbox:true, db:dbx, metrics:M,
    slotName:'pagi', dateWib:'2026-12-26',
    recipients:[{phone:'628111111111', name:'', role:'admin', userKey:'admin:628111111111'}],
    techs:[{id:9, name:'Budi', phone:'628222222222'}],
    sellers:[{id:7, name:'sellertest', phone:'628111111111'},
             {id:8, name:'EKA', phone:'628333333333'}],
    sendWa: async (phone, text) => { sent.push({phone, text}); return {sent:true}; },
    notify: () => true
  });
  assert.strictEqual(sent.length, 3, JSON.stringify(sent.map(s=>s.phone)));
  const a = sent.find(s=>s.phone==='628111111111');
  assert.match(a.text, /BRIEFING PAGI — GOBES NET/);
  assert.doesNotMatch(a.text, /sellertest|BRIEFING PAGI SELLER|Pemasukan|Omzet/i);
  const t = sent.find(s=>s.phone==='628222222222');
  assert.doesNotMatch(t.text, /Rp\s?\d/);
  const s = sent.find(s=>s.phone==='628333333333');
  assert.match(s.text, /BRIEFING PAGI SELLER/);
  console.log('briefing admin rapi + routing per peran: OK', r.sent);
})().catch(e=>{ console.error(e); process.exit(1); });
