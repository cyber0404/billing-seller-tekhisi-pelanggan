'use strict';const assert=require('assert');const fs=require('fs');
const b=require('../services/morningBriefingService');
const matrix=require('../utils/notificationMatrix');
const today=b._internals.jakartaDateString();
const metrics={vouchers:{reportAvailable:true,unmatched:{today:[],yesterday:[],month:[]},bySeller:{
  today:[{agentId:9,count:7,amount:70000,fisikCount:5,recordedCount:2,generateActivationCount:0,generateTotalCount:2,loginCount:7,loginFisikCount:5,loginGenerateCount:2}],
  yesterday:[{agentId:9,count:36,amount:125000,fisikCount:30,recordedCount:6,generateActivationCount:0,generateTotalCount:6,loginCount:36,loginFisikCount:30,loginGenerateCount:6}],
  month:[{agentId:9,count:804,amount:3077500,fisikCount:700,recordedCount:104,generateActivationCount:0,generateTotalCount:104,loginCount:804,loginFisikCount:700,loginGenerateCount:104}]}}};
// Aplikasi = penjualan tercatat tanggal jual (2 hari ini, 6 kemarin),
// BUKAN generateTotalCount yang campur aktivasi login (9/8).
b.sellerBriefingData=(id,date,m)=>({
  ...b._internals.mergeSellerBriefingData(
    {balance:243500,todayCount:2,todaySell:0,yesterdayCount:6,
     yesterdaySell:0,monthCount:0,monthSell:0},m,id,date)});

const malam=b.formatSellerBriefing({id:9,name:'EKA'},'sore',today,metrics);
assert.equal(malam,`Assalamualaikum, selamat malam Kak EKA.
Ini pesan sistem Billing Gobes Net.

BRIEFING MALAM SELLER — GOBES NET
Penjualan voucher hari ini: 7 voucher
Saldo aplikasi Kakak: Rp243.500

Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.

Terima kasih sudah menjadi mitra Gobes Net, selamat beristirahat.
Salam, Tim Gobes Net`);

const pagi=b.formatSellerBriefing({id:9,name:'EKA'},'pagi',today,metrics);
assert.equal(pagi,`Ini pesan sistem Billing Gobes Net.

Assalamualaikum, selamat pagi Kak EKA.
Pagi baru, rezeki baru. Semangat berjualan hari ini, semoga laris manis dan berkah. Terima kasih sudah menjadi mitra Gobes Net, Kakak bagian penting dari kami.

BRIEFING PAGI SELLER — GOBES NET
Penjualan voucher kemarin: 36 voucher
Saldo aplikasi Kakak: Rp243.500

Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.

Salam, Tim Gobes Net`);
assert.ok(!/Total|Bulan|selamat sore/.test(malam+pagi));

// Fisik belum terbaca jujur, aplikasi tetap penjualan tercatat.
const belum=b.formatSellerBriefing({id:9,name:'EKA'},'sore',today,
  {vouchers:{reportAvailable:false}});
assert.ok(belum.includes(
  'Penjualan voucher hari ini: belum terbaca (report Mikhmon belum terbaca; bukan berarti 0 voucher)'));
assert.ok(!/Stok|sisa/i.test(belum+malam+pagi),
  'briefing seller tanpa stok/sisa (koreksi Imam 1 Jan)');

// Popup ringkasan label sama; popup kiriman = teks WA persis
// (formatSellerBriefing dipakai body popup di sendMorningBriefing).
const data=b.sellerBriefingData(9,today,metrics);
assert.equal(matrix.briefingPopupSummary('seller',metrics,data,'sore'),
`Penjualan voucher hari ini: 7 voucher
Saldo aplikasi Kakak: Rp 243.500
Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.`);
const src=fs.readFileSync('services/morningBriefingService.js','utf8');
assert.ok(src.includes('body: this.formatSellerBriefing('),
  'popup seller = teks WA persis');

// Retry basi: briefing malam seller kedaluwarsa akhir hari slot,
// bukan besok 07.15 berlabel hari ini. Admin sore tetap 07.15 besok.
const expSeller=b._internals.briefingExpiresAt(today,'sore','seller');
assert.equal(new Date(expSeller).toISOString(),
  new Date(`${today}T23:59:59+07:00`).toISOString());
const expAdmin=b._internals.briefingExpiresAt(today,'sore','admin');
assert.ok(expAdmin>expSeller);

const cron=fs.readFileSync('services/cronService.js','utf8');
assert.ok(cron.includes("['0 17 * * *', 'sore', { excludeRoles: ['seller'] }]"));
assert.ok(cron.includes("['0 20 * * *', 'sore', { onlyRoles: ['seller'] }]"));
console.log('briefing seller malam+pagi persis Imam 10/10 lulus');
