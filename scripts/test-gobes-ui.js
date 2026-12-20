'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const root=path.resolve(__dirname,'..');const read=r=>fs.readFileSync(path.join(root,r),'utf8');
let n=0;const ok=(name,c)=>{assert(c,name);n++;console.log('ok -',name)};
const css=read('public/css/admin.css'),js=read('public/js/gobes-ui.js'),sb=read('views/admin/partials/sidebar.ejs'),dash=read('views/admin/dashboard.ejs'),bill=read('services/billingService.js'),perm=read('services/gobesnetUpdateService.js'),brand=read('gobesnet-branding.sh');
for(const t of ['light','dim','dark'])ok('tema '+t,css.includes('html[data-theme="'+t+'"]'));
ok('terang krem tidak silau',css.includes('--bg:#f4f1e8'));
for(const p of ['gobes','samudra','daun','senja','anggur'])ok('palet '+p,css.includes('data-palette="'+p+'"')||p==='gobes');
ok('dock desktop saja',css.includes('@media(min-width:993px)')&&css.includes('html.gobes-dock'));
ok('sidebar lebar bawaan kunci dock v2',sb.includes("gobes-dock-v2")&&js.includes("get('gobes-dock-v2','0')")&&js.includes("removeItem('gobes-dock')")&&!sb.includes("getItem('gobes-dock')"));
ok('sidebar kontrol tidak terpotong',sb.includes('sb-brand-head')&&sb.includes('sb-controls')&&css.includes('.sb-brand-text{flex:1 1 auto;min-width:0}')&&css.includes('.sb-controls .gobes-swatches{flex-wrap:wrap')&&css.includes('.sb-router-select{width:100%;max-width:100%;min-width:0'));
ok('mode ikon 84px kontrol ikon utuh',css.includes('html.gobes-dock{--sw:84px}')&&css.includes('html.gobes-dock .theme-toggle-btn,html.gobes-dock .gobes-search-btn')&&css.includes('width:44px!important;height:44px')&&css.includes('html.gobes-dock .sb-item{justify-content:center'));
ok('mode ikon HP kembali lebar',css.includes('@media(max-width:992px)')&&css.includes('html.gobes-dock .sidebar{width:260px}'));
ok('bottom nav HP safe-area',css.includes('env(safe-area-inset-bottom)')&&sb.includes('bottom-nav'));
ok('Ctrl+K + panah + Enter + Esc',js.includes("e.key.toLowerCase()==='k'")&&js.includes('ArrowDown')&&js.includes('Enter')&&js.includes('Escape'));
ok('palette dari menu sidebar asli',js.includes(".sb-item[href]"));
ok('tema siklus 3',js.includes("['light','dim','dark']"));
ok('target periode real',bill.includes('periodTotal')&&bill.includes('collectionPercent')&&dash.includes('Target Penagihan Periode Ini'));
ok('target bukan piutang semua',dash.includes('billing.periodUnpaid'));
ok('tanpa Keystone/AliJaya baru',!css.includes('Keystone')&&!js.includes('Keystone')&&!sb.includes('ALIJAYA'));
for(const f of ['public/css/admin.css','public/js/gobes-ui.js','views/admin/partials/sidebar.ejs','views/admin/dashboard.ejs','services/billingService.js']){
 ok('permanen updater '+f,perm.includes("'"+f+"'"));ok('permanen branding via manifest '+f,brand.includes('gobesnet-update.json'));}

/* Regresi bug Ctrl+K live tanpa styling (cache admin.css lama) */
ok('Ctrl+K gaya mandiri di JS',js.includes('gobes-palette-style')&&js.includes('injectPaletteStyle'));
ok('Ctrl+K modal tengah backdrop',js.includes('justify-content:center!important')&&js.includes('rgba(2,6,23,.66)!important')&&js.includes('width:min(640px,100%)!important'));
ok('Ctrl+K daftar vertikal',js.includes('.gobes-palette-list{display:flex!important;flex-direction:column!important'));
ok('Ctrl+K ikon chip benar',js.includes('gobes-palette-icon')&&js.includes('cleanIcon'));
ok('Ctrl+K tema terang redup gelap',js.includes('html[data-theme="light"] .gobes-palette-box')&&js.includes('html[data-theme="dim"] .gobes-palette-box')&&js.includes('html[data-theme="dark"] .gobes-palette-box'));
ok('Ctrl+K HP aman',js.includes('@media(max-width:640px)')&&js.includes('100dvh'));
ok('Ctrl+K aria modal listbox',js.includes("aria-modal")&&js.includes('role="listbox"'));
ok('gobes-ui cache-bust dinamis sidebar',sb.includes('/js/gobes-ui.js?v=<%= _assetVersion %>')&&!sb.includes('20261220-audit'));
ok('Ctrl+K menu terkunci tidak bocor',sb.includes("item.locked ? 'locked'")&&sb.includes('data-locked="1"')&&js.includes("getAttribute('data-locked')")&&js.includes('showLockedMenuNotice'));
ok('Ctrl+K target _blank dihormati',js.includes("x.target==='_blank'")&&js.includes("window.open(x.href,'_blank','noopener')")&&sb.includes('rel="noopener"'));
const menuSvc=read('services/sidebarMenuService.js');
const menuCount=(menuSvc.match(/labelDefault:/g)||[]).length;
ok('semua menu sidebar terdaftar ('+menuCount+')',menuCount>=40);
ok('label menu dari span saja anti Kunci',js.includes("a.querySelector('span')"));

let ejs;try{ejs=require('ejs')}catch(_){try{ejs=require(path.join(root,'..','..','local-test','node_modules','ejs'))}catch(_){}}
if(ejs){
 const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);
 const files=walk(path.join(root,'views/admin')).filter(f=>f.endsWith('.ejs'));
 files.forEach(f=>ejs.compile(fs.readFileSync(f,'utf8'),{filename:f}));
 ok('compile semua halaman admin ('+files.length+' file)',files.length>=40);
 const t=(k,f)=>f||k;
 const sections=[{labelDefault:'MENU',items:[{hrefResolved:'/admin',icon:'bi bi-speedometer2',labelDefault:'Dashboard',activePages:['dashboard']},{hrefResolved:'/admin/customers',icon:'bi bi-people',labelDefault:'Pelanggan',activePages:['customers']}]}];
 const html=ejs.render(sb,{company:'Gobes Net',activePage:'dashboard',t,assetVersion:'test123',sidebarSections:sections,sidebarBottomNavItems:sections[0].items,multiRouterMode:false},{filename:path.join(root,'views/admin/partials/sidebar.ejs')});
 ok('render sidebar Ctrl+K dock palet bottom',html.includes('Ctrl+K')&&html.includes('gobes-dock-btn')&&html.includes('gobes-swatch')&&html.includes('bottom-nav')&&html.includes('/js/gobes-ui.js?v=test123'));
 const lockedSections=[{labelDefault:'MENU',items:[{hrefResolved:'/admin/olts',icon:'bi bi-hdd',labelDefault:'OLT',activePages:['olts'],locked:true,lockedMessage:'terkunci'},{hrefResolved:'/noc',icon:'bi bi-display',labelDefault:'NOC',activePages:[],target:'_blank'}]}];
 const lhtml=ejs.render(sb,{company:'Gobes Net',activePage:'dashboard',t,assetVersion:'test123',sidebarSections:lockedSections,sidebarBottomNavItems:[],multiRouterMode:false},{filename:path.join(root,'views/admin/partials/sidebar.ejs')});
 ok('render menu terkunci class+data-locked',lhtml.includes('sb-item  locked')&&lhtml.includes('data-locked="1"'));
 ok('render target blank rel noopener',lhtml.includes('target="_blank" rel="noopener"'));
 const dhtml=ejs.render(dash,{title:'Dashboard',company:'Gobes Net',lang:'id',t,activePage:'dashboard',session:{},settings:{},custStats:{active:10,total:12},sidebarSections:sections,sidebarBottomNavItems:sections[0].items,multiRouterMode:false,billing:{thisMonth:750000,pendingAmount:999999,unpaidCount:9,allPendingAmount:999999,allUnpaidCount:9,periodPaid:750000,periodTotal:1000000,periodUnpaid:250000,periodPaidCount:3,periodUnpaidCount:1,periodCount:4,collectionPercent:75}},{filename:path.join(root,'views/admin/dashboard.ejs')});
 ok('render dashboard target 75% real',dhtml.includes('75%')&&dhtml.includes('1.000.000')&&dhtml.includes('250.000'));
 ok('kartu tagihan selaras periode',dhtml.includes('Belum Bayar Periode Ini')&&dhtml.includes('Sisa Periode Ini')&&dhtml.includes('dari 4 tagihan periode ini'));
 ok('piutang semua periode hanya keterangan',dhtml.includes('Total piutang semua periode')&&dhtml.includes('999.999')&&dhtml.includes('(9 tagihan)'));
 ok('sumber ONU tampil jujur',dhtml.includes('id="onu-source"')&&dash.includes('Sumber data ONU')&&dash.includes('Gagal baca != 0 ONU'));
}else console.log('skip - ejs tidak tersedia');
console.log('SEMUA LULUS:',n,'pemeriksaan UI GobesNet');
