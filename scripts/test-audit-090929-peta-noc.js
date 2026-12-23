'use strict';
const fs=require('fs');let pass=0,fail=0;
const ok=(n,c)=>{c?pass++:(fail++,console.log('FAIL',n));};
const ap=fs.readFileSync('views/admin/ap_voucher.ejs','utf8');
const map=fs.readFileSync('views/admin/map.ejs','utf8');
const noc=fs.readFileSync('views/admin/mikrotik_display.ejs','utf8');
// fullscreen voucher di kepala panel (sebelum badan terlipat), bukan di dalam body
const headIdx=ap.indexOf('id="btn-map-fullscreen"'), bodyIdx=ap.indexOf('id="topo-panel-body"');
ok('voucher fullscreen sebelum panel body',headIdx>0&&headIdx<bodyIdx);
ok('voucher fullscreen satu tombol',(ap.match(/id="btn-map-fullscreen"/g)||[]).length===1);
ok('voucher invalidate berulang',ap.includes('[80,300,700]'));
ok('badge AP flex none',ap.includes('.ap-badge{border-radius:999px;padding:5px 10px;font-weight:700;white-space:nowrap;flex:none}'));
ok('side item badge status',ap.includes("ap-badge ap-'+esc(data.status)"));
ok('pppoe fullscreen flex none',map.includes('#btn-map-fullscreen{flex:none;white-space:nowrap}'));
ok('pppoe invalidate berulang',map.includes('[80,300,700]'));
ok('noc suhu ringkas —V',noc.includes("'—V'")&&noc.includes("'—°C'"));
ok('noc suhu sempit css',noc.includes('AUDIT 090929 NOC sempit'));
ok('noc title penuh tetap',noc.includes('Suhu PPPoE ${tempText'));
console.log(`audit-090929: ${pass} lulus, ${fail} gagal`);process.exit(fail?1:0);
