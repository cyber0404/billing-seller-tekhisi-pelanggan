'use strict';const assert=require('assert');const fs=require('fs');
const b=require('../services/morningBriefingService');
const matrix=require('../utils/notificationMatrix');
const today=b._internals.jakartaDateString();
const metrics={vouchers:{reportAvailable:true,bySeller:{
  today:[{agentId:9,count:7,amount:70000,fisikCount:5,generateTotalCount:2}],
  yesterday:[{agentId:9,count:36,amount:125000,fisikCount:30,generateTotalCount:6}],
  month:[{agentId:9,count:804,amount:3077500,fisikCount:700,generateTotalCount:104}]}}};
const orig=b.sellerBriefingData.bind(b);
b.sellerBriefingData=(id,date,m)=>({...orig(id,date,m),balance:243500});

const pagi=b.formatSellerBriefing({id:9,name:'EKA'},'pagi',today,metrics);
assert.equal(pagi,`Ini adalah pesan sistem Billing Gobes Net.

Assalamualaikum, selamat pagi Kak EKA.
Pagi baru, rezeki baru. Semangat berjualan hari ini, semoga laris manis dan berkah. Terima kasih sudah menjadi mitra Gobes Net, Kakak bagian penting dari kami.

☀️ BRIEFING PAGI SELLER — GOBES NET
📦 Penjualan Voucher Kakak Kemarin: 36 voucher
💳 Saldo Kakak Aplikasi : Rp243.500
Sudah termasuk voucher fisik dan aplikasi.

Hari ini pasti bisa lebih baik dari kemarin. Pelanggan menunggu bantuan Kakak, kami di belakang Kakak. Semangat!`);
assert.ok(!/Bulan Ini|125\.000|3\.077\.500|804/.test(pagi),
  'pagi seller tanpa bulan ini dan nominal penjualan');

const sore=b.formatSellerBriefing({id:9,name:'EKA'},'sore',today,metrics);
assert.equal(sore,`Ini adalah pesan sistem Billing Gobes Net.

Assalamualaikum, selamat sore Kak EKA.
Terima kasih sudah berjuang membantu pelanggan hari ini. Kerja Kakak sangat berarti bagi pelanggan dan Gobes Net.

🌇 BRIEFING SORE SELLER — GOBES NET
📦 Voucher fisik hari ini: 5 voucher
📱 Voucher aplikasi hari ini: 2 voucher
🧾 Total hari ini: 7 voucher
💳 Saldo aplikasi Kakak: Rp243.500

Istirahat yang cukup malam ini, besok kita lanjutkan lagi dengan semangat baru. Terima kasih sudah menjadi mitra Gobes Net, Kakak bagian penting dari kami.

Salam, Tim Gobes Net`);
assert.ok(!/Bulan|stok|target|70\.000/.test(sore),
  'sore seller tanpa bulan/stok/target/nominal penjualan');

const data=b.sellerBriefingData(9,today,metrics);
const popupPagi=matrix.briefingPopupSummary('seller',metrics,data,'pagi');
assert.equal(popupPagi,`📦 Penjualan Voucher Kakak Kemarin: 36 voucher
💳 Saldo Kakak Aplikasi : Rp 243.500
Sudah termasuk voucher fisik dan aplikasi.`);
assert.ok(!/Bulan|125\.000|3\.077\.500|804/.test(popupPagi),
  'popup pagi seller tanpa bulan ini dan nominal penjualan');
const popupSore=matrix.briefingPopupSummary('seller',metrics,data,'sore');
assert.equal(popupSore,`📦 Voucher fisik hari ini: 5 voucher
📱 Voucher aplikasi hari ini: 2 voucher
🧾 Total hari ini: 7 voucher
💳 Saldo aplikasi Kakak: Rp 243.500`);
assert.ok(!/Bulan|70\.000/.test(popupSore),
  'popup sore seller tanpa bulan dan nominal penjualan');

const belumTerbaca=b.formatSellerBriefing({id:9,name:'EKA'},'pagi',today,
  {vouchers:{reportAvailable:false}});
assert.ok(belumTerbaca.includes(
  'Voucher fisik belum terbaca, angka di atas dari aplikasi.'),
  'fisik belum terbaca ditulis jujur');

const cron=fs.readFileSync('services/cronService.js','utf8');
assert.ok(cron.includes("['0 17 * * *', 'sore', { excludeRoles: ['seller'] }]"));
assert.ok(cron.includes("['0 20 * * *', 'sore', { onlyRoles: ['seller'] }]"));
console.log('briefing seller pagi+sore hangat 9/9 lulus');
