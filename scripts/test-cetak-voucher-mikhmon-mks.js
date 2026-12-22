'use strict';const assert=require('assert');const fs=require('fs');const {colorForPrice,masaAktif,renderMikhmonPrint}=require('../utils/mikhmonPrintTemplate');
assert.strictEqual(colorForPrice(2500),'#000000');assert.strictEqual(colorForPrice(3500),'#800080');assert.strictEqual(colorForPrice(5000),'#800080');assert.strictEqual(colorForPrice(6000),'#D4AF37');assert.strictEqual(colorForPrice(15000),'#1433FD');assert.strictEqual(colorForPrice(45000),'#663399');assert.strictEqual(colorForPrice(9999),'#FF69B4');
assert.strictEqual(masaAktif('7h'),'MASA AKTIF : 7 Jam');assert.strictEqual(masaAktif('1d'),'MASA AKTIF : 1 HARI');
const html=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'7habc1',password:'7habc1',comment:'vc-10-12.22.26-Adhar 7h'}],qrByCode:{'7habc1':'data:image/png;base64,x'}});
for(const s of ['we definitely can',"kode voucher",'7habc1','vc-10-12.22.26-Adhar 7h','CS : 087 824 100 900','[1]','/img/logo-voucher-gobesnet.svg','data:image/png'])assert(html.includes(s),s);
const route=fs.readFileSync('routes/adminPortal.js','utf8');assert(route.includes("style === 'mks'"));assert(route.includes('renderMikhmonPrint'));
const view=fs.readFileSync('views/admin/vouchers.ejs','utf8');for(const s of ['value="cards"','value="mks"','value="simple"','value="minimal"','value="template"'])assert(view.includes(s),s);

// Audit 174702: persist/sinkron, pratinjau+Minimal, comment panjang, jam WIB.
const longComment='vc-123456789-12.22.26-NamaSellerSangatPanjangTanpaSpasi123456789 7h';
const longHtml=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'7habc1',password:'7habc1',comment:longComment}],qrByCode:{}});
assert(longHtml.includes(longComment));assert(longHtml.includes('mks-comment'));assert(longHtml.includes('overflow-wrap:anywhere'));assert(longHtml.includes('overflow-wrap:anywhere'));
for(const x of ['openVoucherTemplateModal','syncPrintStyleControls','renderTemplatePreview','tpl_preview','value="minimal"','minimal: {','cards: {','created_at_display','Asia/Jakarta'])assert(view.includes(x),x);
assert(view.includes("fetch('/admin/api/vouchers/template'"));assert(view.includes('default_style: style'));
for(const x of ["['cards','mks','simple','minimal','template']",'default_style: defaultStyle','created_at_display: r.created_at ? formatDateWib(r.created_at)'])assert(route.includes(x),x);
assert(!html.includes('logo-billing-rtrw'));assert(route.includes("logo: '/img/logo-voucher-gobesnet.svg'"));
const printView=fs.readFileSync('views/admin/print_vouchers.ejs','utf8');assert(printView.includes("style === 'mks'")&&printView.includes('@page { size: A4 portrait; margin: 5mm; }'));
console.log('test-cetak-voucher-mikhmon-mks: 45 lulus');
