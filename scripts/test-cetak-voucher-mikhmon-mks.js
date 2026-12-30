'use strict';const assert=require('assert');const fs=require('fs');const {colorForPrice,masaAktif,renderMikhmonPrint}=require('../utils/mikhmonPrintTemplate');
assert.strictEqual(colorForPrice(2500),'#000000');assert.strictEqual(colorForPrice(3500),'#800080');assert.strictEqual(colorForPrice(5000),'#0B4FA2');assert.strictEqual(colorForPrice(8000),'#137333');assert.strictEqual(colorForPrice(18000),'#B42318');assert.strictEqual(colorForPrice(50000),'#8A5A00');assert.strictEqual(colorForPrice(6000),'#8A6D00');assert.strictEqual(colorForPrice(15000),'#1433FD');assert.strictEqual(colorForPrice(45000),'#663399');assert.strictEqual(colorForPrice(9999),'#C2185B');
assert.strictEqual(masaAktif('7h'),'MASA AKTIF : 7 Jam');assert.strictEqual(masaAktif('1d'),'MASA AKTIF : 1 HARI');
const html=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'7habc1',password:'7habc1',comment:'vc-10-12.22.26-Adhar 7h'}],qrByCode:{'7habc1':'data:image/png;base64,x'},phone:'0812 3456 7890'});
for(const s of ['we definitely can',"kode voucher",'7habc1','vc-10-12.22.26-Adhar 7h','CS : 0812 3456 7890','[1]','/img/logo-voucher-gobesnet.svg?v=20261222b','data:image/png'])assert(html.includes(s),s);
const route=fs.readFileSync('routes/adminPortal.js','utf8');assert(route.includes("style === 'mks'"));assert(route.includes('renderMikhmonPrint'));
const view=fs.readFileSync('views/admin/vouchers.ejs','utf8');for(const s of ['value="cards"','value="mks"','value="simple"','value="minimal"','value="template"'])assert(view.includes(s),s);

// Audit 174702: persist/sinkron, pratinjau+Minimal, comment panjang, jam WIB.
const longComment='vc-123456789-12.22.26-NamaSellerSangatPanjangTanpaSpasi123456789 7h';
const longHtml=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'7habc1',password:'7habc1',comment:longComment}],qrByCode:{}});
assert(longHtml.includes(longComment));assert(longHtml.includes('mks-comment'));assert(longHtml.includes('overflow-wrap:anywhere'));assert(longHtml.includes('overflow-wrap:anywhere'));
for(const x of ['openVoucherTemplateModal','syncPrintStyleControls','renderTemplatePreview','tpl_preview','value="minimal"','minimal: {','cards: {','created_at_display','Asia/Jakarta'])assert(view.includes(x),x);
assert(view.includes("fetch('/admin/api/vouchers/template'"));assert(view.includes('default_style: style'));
for(const x of ["['cards','mks','simple','minimal','template']",'default_style: defaultStyle','created_at_display: r.created_at ? formatBatchCreatedWib(r.created_at)'])assert(route.includes(x),x);
assert(!html.includes('logo-billing-rtrw'));assert(route.includes("logo: '/img/logo-voucher-gobesnet.svg?v=20261222b'"));
const printView=fs.readFileSync('views/admin/print_vouchers.ejs','utf8');assert(printView.includes("style === 'mks'")&&printView.includes('@page { size: A4 portrait; margin: 5mm; }'));
// Audit 180625: logo pratinjau absolut, teks kecil tidak bertumpuk,
// contoh kode hanya angka 8 digit, modal satu pilihan + status simpan, badge A4 32.
for(const x of ['window.location.origin','12345678','print_a4_badge','A4 • 32 voucher/lembar (4×8)','tpl_save_status','Belum disimpan','Pilihan saat ini sudah tersimpan','tpl_a4_hint','32 voucher per lembar'])assert(view.includes(x),x);
assert(!view.includes('7habc123'));assert(!view.includes("username:'7habc1'"));
assert(!view.includes('margin:-.7mm'));assert(view.includes('margin:.5mm 0 0 8.6mm'));
const util=fs.readFileSync('utils/mikhmonPrintTemplate.js','utf8');
assert(!util.includes('margin:-.7mm'));assert(util.includes('margin:.5mm 0 0 8.6mm'));assert(util.includes('height:6.4mm'));
console.log('test-cetak-voucher-mikhmon-mks: 61 lulus');
// Audit 184112: detail batch label WIB, pratinjau Kartu/Minimal teks
// tidak tertutup QR (flex, bukan float negatif), alamat QR tampil teks.
assert(view.includes('Dibuat <b>${esc(data.batch.created_at_display'));
assert(view.includes('used_at_display') && view.includes('last_seen_at_display'));
assert(route.includes('used_at_display: v.used_at ? formatDateWib(v.used_at)'));
assert(!view.includes('float:right;margin-top:-'));
assert(!route.includes('float:right;margin-top:-'));
assert(view.includes('%hotspot_host%') && view.includes('hotspot_host:'));
assert(view.includes('Alamat masuk: <b><%= previewHotspotHost %></b>'));
assert(route.includes('hotspot_host: escapeHtml(hotspot.host'));
assert(route.includes("hotspotHost: hotspot.host || ''"));
const hostHtml=renderMikhmonPrint({batch:{price:2500,validity:'7h'},vouchers:[{code:'12345678',password:'12345678',comment:'vc-13-12.22.26-Adhar 7h'}],qrByCode:{'12345678':'data:image/png;base64,x'},hotspotHost:'gobes.net.wifi.id'});
assert(hostHtml.includes('mks-host') && hostHtml.includes('gobes.net.wifi.id'));
assert(printView.includes('hotspotHost') && !printView.includes('position:absolute;right:8px;bottom:20px'));
console.log('audit-184112 cetak/detail: 11 lulus');
