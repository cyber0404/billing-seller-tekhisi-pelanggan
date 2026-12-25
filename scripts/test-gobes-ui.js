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
ok('label menu dari span saja anti Kunci',js.includes("a.querySelector('span:not(.sb-locked-badge)')")&&sb.includes('data-label="<%= _itemLabel %>'));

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
 ok('piutang tertagih terpisah periode depan',dhtml.includes('Belum bayar tertagih s.d. periode ini')&&dhtml.includes('999.999')&&dhtml.includes('(9 tagihan'));
 ok('sumber ONU tampil jujur',dhtml.includes('id="onu-source"')&&dash.includes('Sumber data ONU')&&dash.includes('Gagal baca != 0 ONU'));
}else console.log('skip - ejs tidak tersedia');
/* Regresi: mode ikon terkunci (Imam pencet Mode ikon, tombol kembali hilang) */
ok('gaya kritis inline anti cache lama',sb.includes('id="gobes-dock-critical"')&&sb.includes('html.gobes-dock .sb-controls>.gobes-tools{display:flex!important'));
ok('tombol Mode lebar utuh 64x52 inline',sb.includes('width:64px!important;height:52px!important;min-width:64px!important;min-height:52px!important')&&sb.includes('.gobes-dock-label{display:block!important'));
ok('tombol Mode lebar utuh 64x52 admin.css',css.includes('html.gobes-dock .gobes-dock-btn{display:inline-flex!important')&&css.includes('min-width:64px;min-height:52px')&&css.includes('.gobes-dock-label{display:block!important'));
ok('kontrol ikon tema/cari tidak ikut hilang',css.includes('html.gobes-dock .sb-controls>.sb-control-row{display:flex!important')&&sb.includes('html.gobes-dock .sb-controls>.sb-control-row{display:flex!important'));
ok('label title aria berubah Mode ikon lebar',sb.includes("on ? 'Mode lebar' : 'Mode ikon'")&&js.includes("on?'Mode lebar':'Mode ikon'")&&sb.includes('class="gobes-dock-label">Mode ikon<')&&js.includes("b.setAttribute('aria-label',label);b.title=label"));
ok('fallback inline sebelum gobes-ui.js',sb.indexOf('window.gobesToggleDock = function()')>0&&sb.indexOf('window.gobesToggleDock = function()')<sb.indexOf('/js/gobes-ui.js?v='));
ok('tooltip cepat hover fokus bukan title saja',sb.includes('gobes-dock-tip')&&sb.includes("addEventListener('mouseover'")&&sb.includes("addEventListener('focusin'")&&js.includes('initDockTip')&&css.includes('.gobes-dock-tip{position:fixed'));
ok('tooltip tidak terpotong overflow sidebar',sb.includes("tip.style.left = (r.right + 10) + 'px'")&&js.includes("tip.style.left=(r.right+10)+'px'")&&sb.includes('document.body.appendChild(tip)'));
ok('title lambat dilepas di mode ikon',sb.includes("a.removeAttribute('title')")&&js.includes("a.removeAttribute('title')"));
ok('HP tablet tidak terkunci label tampil',sb.includes('@media(max-width:992px)')&&sb.includes('html.gobes-dock .sb-item span:not(.sb-locked-badge){display:block!important}')&&css.includes('html.gobes-dock .sb-item span:not(.sb-locked-badge){display:block!important}'));
ok('aturan dock lama penyembunyi tombol sudah dibuang',!css.includes('.sb-brand>div:not(.sb-icon)')&&!css.includes('.sb-brand>div>*{display:none'));
ok('footer sidebar mode lebar+ikon tidak terpotong',sb.includes('class="sb-footer"')&&sb.includes('sb-footer-long')&&sb.includes('sb-footer-short')&&css.includes('html.gobes-dock .sb-footer .sb-footer-long{display:none!important}')&&css.includes('html.gobes-dock .sb-footer .sb-footer-short{display:block!important')&&sb.includes('html.gobes-dock .sb-footer .sb-footer-short{display:block!important'));
ok('logo sidebar admin 44/48 utuh',sb.includes('width="44" height="44"')&&css.includes('.sb-icon{width:44px;height:44px')&&css.includes('html.gobes-dock .sb-icon{width:48px;height:48px'));
ok('tombol dock HP tidak disembunyikan',!css.includes('.gobes-dock-btn{display:none')&&css.includes('@media(max-width:768px){.gobes-dock-btn{display:inline-flex!important;min-width:44px;min-height:44px}}'));
ok('menu data-label aria dari server',sb.includes('data-label="Pengaturan Sidebar"')&&sb.includes('aria-label="<%= _itemLabel %>'));
if(ejs){
 const t=(k,f)=>f||k;
 const sections=[{labelDefault:'MENU',items:[{hrefResolved:'/admin',icon:'bi bi-speedometer2',labelDefault:'Dashboard',activePages:['dashboard']},{hrefResolved:'/admin/olts',icon:'bi bi-hdd',labelDefault:'OLT',activePages:[],locked:true,lockedMessage:'terkunci'}]}];
 const html=ejs.render(sb,{company:'Gobes Net',activePage:'dashboard',t,assetVersion:'test123',sidebarSections:sections,sidebarBottomNavItems:[],multiRouterMode:false},{filename:path.join(root,'views/admin/partials/sidebar.ejs')});
 ok('render data-label tooltip menu + terkunci',/data-label="Dashboard"\s+aria-label="Dashboard"/.test(html)&&html.includes('data-label="OLT (terkunci)"'));
 ok('render kritis+fallback sebelum gobes-ui',html.includes('id="gobes-dock-critical"')&&html.indexOf('window.gobesToggleDock = function()')<html.indexOf('/js/gobes-ui.js?v=test123'));
}
/* Uji fungsional stub DOM: toggle dua arah + tooltip, inline saja dan gobes-ui.js */
{
 const vm=require('vm');
 function makeEl(label){
  const el={attrs:{},textContent:label||'',style:{},className:'',id:'',
   classList:{_s:new Set(),add(c){this._s.add(c)},remove(c){this._s.delete(c)},contains(c){return this._s.has(c)},
     toggle(c,f){if(f===undefined)f=!this._s.has(c);f?this._s.add(c):this._s.delete(c);return f}},
   setAttribute(k,v){this.attrs[k]=String(v)},getAttribute(k){return k in this.attrs?this.attrs[k]:null},
   removeAttribute(k){delete this.attrs[k]},
   querySelector(sel){return sel.includes('gobes-dock-label')||sel==='span'?this._labelSpan||null:(sel.includes('span')?this._span||null:null)},
   contains(){return false},getBoundingClientRect(){return{right:84,top:100,height:48}}};
  Object.defineProperty(el,'title',{get(){return el.attrs.title||''},set(v){el.attrs.title=String(v)}});
  return el;
 }
 function makeWorld(){
  const dockLabel=makeEl('Mode ikon');
  const dockBtn=makeEl();dockBtn._labelSpan=dockLabel;dockBtn.title='Mode ikon';
  const itemSpan=makeEl('Pelanggan');
  const item=makeEl();item._span=itemSpan;item.attrs['data-label']='Pelanggan';item.title='Pelanggan';
  const handlers={};const store={};
  const docEl=makeEl();docEl.dataset={};
  const world={dockBtn,dockLabel,item,handlers,store,
   ctx:{console,setTimeout:(f)=>0,clearTimeout:()=>{},setInterval:()=>0,clearInterval:()=>{},MutationObserver:class{observe(){}disconnect(){}},innerWidth:1366,location:{pathname:'/admin'},sessionStorage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},
    localStorage:{getItem:k=>(k in store?store[k]:null),setItem:(k,v)=>{store[k]=String(v)},removeItem:k=>{delete store[k]}},
    document:{documentElement:docEl,body:{appendChild(el){world.tip=el}},createElement:()=>makeEl(),
     querySelectorAll(sel){
       if(sel.includes('gobes-dock-btn'))return[dockBtn];
       if(sel==='.sb-item')return[item];
       if(sel.includes('gobes-search-btn'))return[];
       return[];},
     querySelector:()=>null,
     addEventListener:(ev,fn)=>{(handlers[ev]=handlers[ev]||[]).push(fn)}}}};
  world.ctx.window=world.ctx;world.ctx.window.addEventListener=(ev,fn)=>{(handlers['window:'+ev]=handlers['window:'+ev]||[]).push(fn)};
  vm.createContext(world.ctx);
  return world;
 }
 // 1) Fallback inline saja (gobes-ui.js gagal dimuat): ambil skrip pertama sidebar
 const inlineSrc=sb.match(/<script>\n([\s\S]*?)\n<\/script>/)[1].replace('<%= _assetVersion %>','test');
 const w1=makeWorld();vm.runInContext(inlineSrc,w1.ctx);
 (w1.handlers.DOMContentLoaded||[]).forEach(f=>f());
 ok('fallback inline label awal Mode ikon',w1.dockLabel.textContent==='Mode ikon'&&w1.dockBtn.title==='Mode ikon');
 w1.ctx.gobesToggleDock();
 ok('fallback inline masuk mode ikon label Mode lebar',w1.ctx.document.documentElement.classList.contains('gobes-dock')&&w1.dockLabel.textContent==='Mode lebar'&&w1.dockBtn.title==='Mode lebar'&&w1.dockBtn.attrs['aria-label']==='Mode lebar'&&w1.dockBtn.attrs['aria-pressed']==='true'&&w1.store['gobes-dock-v2']==='1');
 ok('fallback inline title menu dilepas mode ikon',w1.item.title===''&&w1.item.attrs['data-label']==='Pelanggan');
 const hoverTarget={closest:sel=>sel.includes('.sb-item')?w1.item:null};
 (w1.handlers.mouseover||[]).forEach(f=>f({target:hoverTarget}));
 ok('tooltip hover tampil nama menu di kanan ikon',w1.tip&&w1.tip.textContent==='Pelanggan'&&w1.tip.classList.contains('show')&&w1.tip.style.left==='94px'&&w1.tip.style.top==='124px');
 (w1.handlers.mouseout||[]).forEach(f=>f({target:hoverTarget,relatedTarget:null}));
 ok('tooltip sembunyi saat mouse pergi',!w1.tip.classList.contains('show'));
 (w1.handlers.focusin||[]).forEach(f=>f({target:hoverTarget}));
 ok('tooltip fokus keyboard tampil',w1.tip.classList.contains('show')&&w1.tip.textContent==='Pelanggan');
 w1.ctx.gobesToggleDock();
 ok('fallback inline kembali Mode lebar label Mode ikon',!w1.ctx.document.documentElement.classList.contains('gobes-dock')&&w1.dockLabel.textContent==='Mode ikon'&&w1.dockBtn.attrs['aria-pressed']==='false'&&w1.store['gobes-dock-v2']==='0'&&w1.item.title==='Pelanggan');
 // HP: dock tersimpan tidak mengunci (title/label tetap, toggle tetap jalan)
 w1.ctx.innerWidth=390;w1.ctx.gobesToggleDock();
 ok('HP dock tersimpan title tetap + bisa dimatikan',w1.item.title==='Pelanggan'&&w1.dockLabel.textContent==='Mode lebar');
 w1.ctx.gobesToggleDock();
 ok('HP toggle kembali lebar',w1.dockLabel.textContent==='Mode ikon');
 // 2) gobes-ui.js sehat menimpa fallback, perilaku sama + tooltip tampil
 const w2=makeWorld();vm.runInContext(js,w2.ctx);
 w2.ctx.gobesToggleDock();
 ok('gobes-ui masuk mode ikon label Mode lebar',w2.dockLabel.textContent==='Mode lebar'&&w2.dockBtn.title==='Mode lebar'&&w2.dockBtn.attrs['aria-label']==='Mode lebar'&&w2.store['gobes-dock-v2']==='1');
 w2.ctx.gobesToggleDock();
 ok('gobes-ui kembali Mode lebar label Mode ikon',w2.dockLabel.textContent==='Mode ikon'&&w2.dockBtn.attrs['aria-pressed']==='false'&&w2.store['gobes-dock-v2']==='0');
}
console.log('SEMUA LULUS:',n,'pemeriksaan UI GobesNet');
