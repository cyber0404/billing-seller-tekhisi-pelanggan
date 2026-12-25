'use strict';const assert=require('assert');const fs=require('fs');
const b=require('../services/morningBriefingService');
const today=b._internals.jakartaDateString();
const metrics={vouchers:{reportAvailable:true,bySeller:{today:[{agentId:9,count:7,amount:70000,fisikCount:5,generateTotalCount:2}],yesterday:[],month:[]}}};
// stub db query via sellerBriefingData override balance
const orig=b.sellerBriefingData.bind(b);
b.sellerBriefingData=(id,date,m)=>({...orig(id,date,m),balance:243500});
const text=b.formatSellerBriefing({id:9,name:'SUHEM'},'sore',today,metrics);
assert.equal(text,`Assalamualaikum, selamat sore Kak SUHEM.
Ini pesan sistem Billing Gobes Net.

BRIEFING SORE SELLER — GOBES NET
Voucher fisik hari ini: 5 voucher
Voucher aplikasi hari ini: 2 voucher
Total hari ini: 7 voucher
Saldo aplikasi Kakak: Rp243.500

Terima kasih atas penjualan hari ini. Istirahat yang cukup, besok kita lanjutkan lagi dengan semangat. Terima kasih sudah menjadi mitra Gobes Net.

Salam, Tim Gobes Net`);
assert.ok(!/Bulan|stok|target/i.test(text));
const cron=fs.readFileSync('services/cronService.js','utf8');
assert.ok(cron.includes("['0 17 * * *', 'sore', { excludeRoles: ['seller'] }]"));
assert.ok(cron.includes("['0 20 * * *', 'sore', { onlyRoles: ['seller'] }]"));
console.log('briefing seller 20.00 4/4 lulus');
