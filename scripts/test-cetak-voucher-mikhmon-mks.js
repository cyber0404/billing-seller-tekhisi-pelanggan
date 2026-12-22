'use strict';const assert=require('assert');const fs=require('fs');const {colorForPrice,masaAktif,renderMikhmonPrint}=require('../utils/mikhmonPrintTemplate');
assert.strictEqual(colorForPrice(2500),'#000000');assert.strictEqual(colorForPrice(3500),'#800080');assert.strictEqual(colorForPrice(5000),'#800080');assert.strictEqual(colorForPrice(6000),'#D4AF37');assert.strictEqual(colorForPrice(15000),'#1433FD');assert.strictEqual(colorForPrice(45000),'#663399');assert.strictEqual(colorForPrice(9999),'#FF69B4');
assert.strictEqual(masaAktif('7h'),'MASA AKTIF : 7 Jam');assert.strictEqual(masaAktif('1d'),'MASA AKTIF : 1 HARI');
const html=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'7habc1',password:'7habc1',comment:'vc-10-12.22.26-Adhar 7h'}],qrByCode:{'7habc1':'data:image/png;base64,x'}});
for(const s of ['WE DEFINITELY',"kode voucher",'7habc1','vc-10-12.22.26-Adhar 7h','CS : 087 824 100 900','[1]','/img/logo-billing-rtrw.png','data:image/png'])assert(html.includes(s),s);
const route=fs.readFileSync('routes/adminPortal.js','utf8');assert(route.includes("style === 'mks'"));assert(route.includes('renderMikhmonPrint'));
const view=fs.readFileSync('views/admin/vouchers.ejs','utf8');for(const s of ['value="cards"','value="mks"','value="simple"','value="minimal"','value="template"'])assert(view.includes(s),s);
console.log('test-cetak-voucher-mikhmon-mks: 17 lulus');
