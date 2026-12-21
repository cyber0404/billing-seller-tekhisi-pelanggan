'use strict';
const fs=require('fs');let n=0,f=0;
const ok=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m);}};
const read=f=>fs.readFileSync(f,'utf8');
const noc=read('services/nocService.js'),ejs=read('views/admin/mikrotik_display.ejs');
ok(noc.includes("interfaces: 'name,type,running,disabled"),'interface proplist ringan');
ok(!noc.includes('interfaces: null'),'interface tidak full print');
ok(noc.includes('MENU_CACHE_TTL_MS'),'cache menu berat');
ok(noc.includes('hotspotUsers: 60000'),'hotspotUsers cache 60s');
ok(noc.includes('Promise.all(unique.map'),'sampler dua router bersamaan');
ok(noc.includes('timestamp: sampledAt'),'timestamp sesudah fetch');
ok(noc.includes('omzetReportAvailable'),'NOC flag omzet terbaca tanpa nominal');
ok(ejs.includes('lastGoodSpeed'),'speed bagus tidak ditimpa --');
ok(ejs.includes('pollAge > 15000'),'DATA BASI hanya >15 dtk');
ok(ejs.includes('overflow-y: auto'),'center scroll ringkasan tidak terpotong');
const anom=read('services/anomalyHealthService.js');
ok(anom.includes('WHERE is_active = 1'),'peringatan paket hanya aktif (7-Hari 7d, 30-Hari nonaktif Imam)');
const omz=read('services/voucherOmzetService.js');
ok(omz.includes('effectiveRouterId'),'omzet satu lingkup Dashboard/APK/NOC/Paket');
const {voucherNameDurationMismatch}=require('../utils/mikhmonParser');
ok(voucherNameDurationMismatch('7-Hari','7d')===null,'7-Hari benar 7d tanpa peringatan');
const vs=require('../utils/voucherSourceSummary');
ok(vs.parseVoucherCommentSource('vc-Budi_Santoso-21.12.26')?.name==='Budi_Santoso','comment seller generate terbaca');
const db={prepare(sql){return{all(){ 
 if(sql.includes('FROM agents'))return[{id:1,username:'budi',name:'Budi Santoso'},{id:2,username:'sari',name:'Sari'}];
 if(sql.includes('FROM vouchers'))return[{code:'7dFISIK',comment:'vc-admin-20.12.26',profile_name:'7-Hari',batch_id:9,created_by:'Sari',prefix:'7d',batch_profile:'7-Hari'}];
 if(sql.includes('FROM voucher_packages'))return[{prefix:'7d',profile_name:'7-Hari'}];
 if(sql.includes('GROUP BY agent_id'))return sql.includes("strftime('%Y-%m'")?[{agent_id:1,amount:18000,count:1}]:[];
 if(sql.includes('voucher_code AS code FROM agent'))return[{code:'7dGEN'}];
 return[];},
 get(){ if(sql.includes('FROM agent_transactions'))return sql.includes("strftime('%Y-%m',created_at)")?{today_amount:18000,today_count:1,yesterday_amount:0,yesterday_count:0,month_amount:18000,month_count:1}:{today_amount:0,today_count:0,yesterday_amount:0,yesterday_count:0,month_amount:0,month_count:0};
 return{today_amount:0,today_count:0,yesterday_amount:0,yesterday_count:0,month_amount:0,month_count:0};}}}};
const today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Jakarta'});
const row=(user,comment)=>({comment:'mikhmon',owner:'dec2026',name:[today.split('-').reverse().join('/'),'10:00:00',user,'18000','1.1.1.1','AA','7d','7-Hari',comment].join('-|-')});
const om=vs.mergeVoucherOmzet(db,[{routerId:2,ok:true,rows:[
 row('7dGEN','vc-Budi_Santoso-21.12.26'),
 row('7dFISIK','vc-admin-20.12.26'),
 row('7dLAIN','vc-Budi_Santoso-21.12.26')]}],{routerId:2});
ok(om.duplicatesRecorded===1,'kode seller tercatat anti dobel');
ok(om.bySeller.month.find(x=>x.name==='Budi Santoso')?.generateCount===1,'seller generate terpetakan comment');
ok(om.bySeller.month.find(x=>x.name==='Sari')?.fisikCount===1,'seller fisik terpetakan batch');
ok(om.month.amount===54000,'total omzet anti dobel 3x18000');
console.log(`${n-f}/${n} lulus`);process.exit(f?1:0);
