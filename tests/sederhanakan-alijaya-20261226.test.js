'use strict';
const assert = require('assert');
const sched = require('../utils/isolirSchedule');
const m33 = require('../services/moneyAudit33Service');
let n = 0; const eq = (a,b,m)=>{assert.strictEqual(a,b,m);n++;};
eq(sched.broadcastDecision(new Date(2026,11,28,0,30),{baseline:'2026-12',progressByKey:{}}).due,false,'BC 28 sebelum 09.00 tidak jalan');
eq(sched.broadcastDecision(new Date(2026,11,28,9),{baseline:'2026-12',progressByKey:{}}).due,true,'BC 28 09.00 jalan');
eq(sched.broadcastDecision(new Date(2026,11,26,12),{baseline:'2026-12',progressByKey:{}}).due,false,'BC 26 tidak jalan');
eq(sched.broadcastDecision(new Date(2026,11,27,12),{baseline:'2026-12',progressByKey:{}}).due,false,'BC 27 tidak jalan');
eq(sched.postpaidIsolationDue({now:new Date(2027,0,2,11,59),isolateDay:2,unpaidCount:1}),false,'isolir sebelum 12.00 tidak');
eq(sched.postpaidIsolationDue({now:new Date(2027,0,2,12),isolateDay:2,unpaidCount:1}),true,'isolir tepat 12.00');
eq(sched.postpaidIsolationDue({now:new Date(2027,0,1,12),isolateDay:2,unpaidCount:1}),false,'isolir sebelum tanggal tidak');
const inv=[{customer_id:1,period_month:12,period_year:2026,amount:100000,status:'unpaid'},
{customer_id:1,period_month:1,period_year:2027,amount:100000,status:'unpaid'},
{customer_id:1,period_month:2,period_year:2027,amount:100000,status:'unpaid'}];
eq(m33.dueInvoices(inv,new Date(2026,11,28,9)).length,2,'basis bayar-dulu Des+Jan, Feb tidak');
eq(sched.broadcastTargets([{status:'suspended',pppoe_username:'a',phone:'081234567890',no_broadcast_tagihan:0}],{includeSuspended:true}).length,1,'susulan terisolir dapat BC');
eq(sched.broadcastTargets([{status:'active',pppoe_username:'a',phone:'081234567890',no_broadcast_tagihan:1}],{includeSuspended:true}).length,0,'centang jangan BC');
eq(sched.planBroadcastBaseline(new Date(2026,11,28,9),{existingBaseline:'2027-06',progressByKey:{}}).baseline,'2026-12','baseline masa depan dikoreksi');
console.log(`sederhanakan-alijaya ${n} lulus`);
