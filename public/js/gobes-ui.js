(function(){
'use strict';
var THEMES=['light','dim','dark'],LABELS={light:'Terang',dim:'Redup',dark:'Gelap',auto:'Otomatis'};
function themeForHourWib(d){var h;try{h=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jakarta',hour:'2-digit',hour12:false}).format(d||new Date()))%24}catch(e){h=(d||new Date()).getHours()}return h>=6&&h<16?'light':h>=16&&h<19?'dim':'dark';}
function themeMode(){var m=get('gobes-theme-mode','manual');return m==='auto'?'auto':'manual';}
var PALETTES=[['gobes','Gobes Biru','#38bdf8'],['samudra','Samudra','#2dd4bf'],['daun','Daun','#4ade80'],['senja','Senja','#fb923c'],['anggur','Anggur','#c084fc']];
function get(k,d){try{return localStorage.getItem(k)||d}catch(e){return d}}
function set(k,v){try{localStorage.setItem(k,v)}catch(e){}}
function applyTheme(t){var auto=t==='auto'||themeMode()==='auto';if(auto)t=themeForHourWib();if(THEMES.indexOf(t)<0)t='dim';document.documentElement.dataset.theme=t;document.documentElement.classList.toggle('light-theme',t==='light');if(document.body)document.body.classList.toggle('light-theme',t==='light');set('app-theme',t);var label=auto?'Otomatis ('+LABELS[t]+')':LABELS[t];document.querySelectorAll('.gobes-theme-label').forEach(function(e){e.textContent=label});document.querySelectorAll('.theme-toggle-btn').forEach(function(b){b.title='Tema: '+label+' — Terang 06–16, Redup 16–19, Gelap 19–06 WIB bila Otomatis (pencet ganti)'});var i=document.querySelector('.theme-toggle-icon');if(i)i.className='bi '+(auto?'bi-clock-history':t==='light'?'bi-sun-fill':t==='dim'?'bi-cloud-moon-fill':'bi-moon-stars-fill')+' theme-toggle-icon';}
function applyPalette(p){if(!PALETTES.some(function(x){return x[0]===p}))p='gobes';document.documentElement.dataset.palette=p;set('gobes-palette',p);document.querySelectorAll('.gobes-swatch').forEach(function(b){b.setAttribute('aria-pressed',b.dataset.palette===p?'true':'false')});}
function applyDock(on){
 on=!!on;document.documentElement.classList.toggle('gobes-dock',on);set('gobes-dock-v2',on?'1':'0');
 try{localStorage.removeItem('gobes-dock')}catch(e){}
 var label=on?'Mode lebar':'Mode ikon';
 document.querySelectorAll('.gobes-dock-btn').forEach(function(b){
  b.setAttribute('aria-pressed',on?'true':'false');
  b.setAttribute('aria-label',label);b.title=label;
  var s=b.querySelector('.gobes-dock-label')||b.querySelector('span');if(s)s.textContent=label;
 });
 document.querySelectorAll('.sb-item').forEach(function(a){
  var span=a.querySelector('span:not(.sb-locked-badge)');
  var text=a.getAttribute('data-label')||(span?span.textContent.replace(/\s+/g,' ').trim():'');
  if(!text)return;
  a.setAttribute('data-label',text);
  if(!a.getAttribute('aria-label'))a.setAttribute('aria-label',text);
  /* Mode ikon: tooltip cepat sendiri, title lambat dilepas agar tidak dobel */
  if(on&&window.innerWidth>=993)a.removeAttribute('title');else a.title=text;
 });
 document.querySelectorAll('.gobes-search-btn,.theme-toggle-btn').forEach(function(b){
  if(on&&window.innerWidth>=993){if(b.title)b.setAttribute('data-title',b.title);b.removeAttribute('title');}
  else if(!b.title)b.title=b.getAttribute('data-title')||b.getAttribute('data-label')||'';
 });
 if(window.gobesHideDockTip)window.gobesHideDockTip();
}
/* Tooltip nama menu mode ikon: elemen fixed di body, tidak terpotong overflow sidebar.
   Guard __gobesDockTipInit mencegah dobel dengan fallback inline sidebar.ejs. */
function initDockTip(){
 if(window.__gobesDockTipInit)return;window.__gobesDockTipInit=true;
 var tip=document.createElement('div');tip.className='gobes-dock-tip';tip.id='gobesDockTip';
 tip.setAttribute('role','tooltip');document.body.appendChild(tip);
 function hide(){tip.classList.remove('show');}
 window.gobesHideDockTip=hide;
 function show(el){
  if(!document.documentElement.classList.contains('gobes-dock')||window.innerWidth<993){hide();return;}
  var text=el.getAttribute('data-label')||el.getAttribute('aria-label')||el.title;
  if(!text){hide();return;}
  var r=el.getBoundingClientRect();
  tip.textContent=text;tip.style.left=(r.right+10)+'px';tip.style.top=(r.top+r.height/2)+'px';
  tip.classList.add('show');
 }
 function target(e){return e.target&&e.target.closest?e.target.closest('.sb-item,.gobes-search-btn,.theme-toggle-btn'):null;}
 document.addEventListener('mouseover',function(e){var el=target(e);if(el)show(el);});
 document.addEventListener('mouseout',function(e){var el=target(e);if(el&&!(e.relatedTarget&&el.contains(e.relatedTarget)))hide();});
 document.addEventListener('focusin',function(e){var el=target(e);if(el)show(el);else hide();});
 document.addEventListener('focusout',hide);
 document.addEventListener('click',hide,true);
 document.addEventListener('scroll',hide,true);
 document.addEventListener('keydown',function(e){if(e.key==='Escape')hide();});
 window.addEventListener('resize',function(){hide();applyDock(document.documentElement.classList.contains('gobes-dock'));});
}
window.toggleAppTheme=function(){if(themeMode()==='auto'){set('gobes-theme-mode','manual');applyTheme('light');return;}var c=document.documentElement.dataset.theme||'dim';if(c==='dark'){set('gobes-theme-mode','auto');applyTheme('auto');return;}applyTheme(THEMES[(THEMES.indexOf(c)+1)%THEMES.length]);};
window.gobesThemeForHourWib=themeForHourWib;
if(window.setInterval)window.setInterval(function(){if(themeMode()==='auto')applyTheme('auto');},60000);
window.gobesSetPalette=applyPalette;
window.gobesToggleDock=function(){applyDock(!document.documentElement.classList.contains('gobes-dock'));};
/* Mode fokus + hemat data HP: hanya tampilan lokal, tidak mengubah data/transaksi. */
function applyDisplayMode(name,on){
 var cls=name==='focus'?'gobes-focus-mode':'gobes-data-saver';
 document.documentElement.classList.toggle(cls,!!on);set('gobes-'+name+'-mode',on?'1':'0');
 var st=document.getElementById('gobes-display-mode-style');
 if(!st){st=document.createElement('style');st.id='gobes-display-mode-style';st.textContent=[
  'html.gobes-focus-mode .sidebar,html.gobes-focus-mode .sb,html.gobes-focus-mode .bottom-nav,html.gobes-focus-mode .bn{display:none!important}',
  'html.gobes-focus-mode .main,html.gobes-focus-mode main,html.gobes-focus-mode .content{margin-left:0!important;width:100%!important;max-width:none!important}',
  'html.gobes-data-saver *,html.gobes-data-saver *::before,html.gobes-data-saver *::after{animation:none!important;transition:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important}',
  'html.gobes-data-saver img{image-rendering:auto}'
 ].join('\n');document.head.appendChild(st);}
}
window.gobesToggleFocus=function(){applyDisplayMode('focus',!document.documentElement.classList.contains('gobes-focus-mode'));};
window.gobesToggleDataSaver=function(){applyDisplayMode('data-saver',!document.documentElement.classList.contains('gobes-data-saver'));};
window.gobesQuickHelp=function(){
 var old=document.getElementById('gobes-quick-help');if(old){old.remove();return;}
 var d=document.createElement('div');d.id='gobes-quick-help';d.setAttribute('role','dialog');d.setAttribute('aria-label','Bantuan cepat');
 d.style.cssText='position:fixed;inset:auto 16px 16px auto;z-index:2147483001;max-width:min(420px,calc(100vw - 32px));background:var(--bg2,#24334d);color:var(--text,#eef4fb);border:1px solid var(--border,rgba(191,219,254,.25));border-radius:16px;padding:16px;box-shadow:0 20px 60px rgba(0,0,0,.4);font:14px/1.55 system-ui,sans-serif';
 d.innerHTML='<strong>Bantuan cepat</strong><br>Ctrl+K cari menu & pelanggan di menu<br>Alt+F mode fokus • Alt+D hemat data<br>Alt+1 Dashboard • Alt+2 Pelanggan • Alt+3 Tagihan<br>Alt+H bantuan ini • Esc tutup<button type="button" style="display:block;margin-top:10px;padding:8px 14px;border-radius:9px;border:1px solid var(--border,#64748b);background:transparent;color:inherit;cursor:pointer">Tutup</button>';
 d.querySelector('button').onclick=function(){d.remove();};document.body.appendChild(d);
};
/* Ctrl+K — gaya dialog dibawa JS sendiri: tidak bergantung admin.css/cache lama */
var box,list,input,items=[],sel=0,lastFocus=null,globalCustomers=[],globalTimer=null,globalSeq=0;
function injectPaletteStyle(){
 if(document.getElementById('gobes-palette-style'))return;
 var st=document.createElement('style');st.id='gobes-palette-style';
 st.textContent=[
 '.gobes-palette{position:fixed!important;inset:0!important;z-index:2147483000!important;display:none!important;align-items:flex-start!important;justify-content:center!important;padding:9vh 16px 16px!important;background:rgba(2,6,23,.66)!important;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);box-sizing:border-box!important;font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif!important}',
 '.gobes-palette.open{display:flex!important}',
 '.gobes-palette-box{width:min(640px,100%)!important;max-height:min(72vh,640px)!important;display:flex!important;flex-direction:column!important;background:var(--bg2,#24334d)!important;color:var(--text,#eef4fb)!important;border:1px solid var(--border,rgba(191,219,254,.22))!important;border-radius:18px!important;overflow:hidden!important;box-shadow:0 30px 80px rgba(0,0,0,.48)!important;box-sizing:border-box!important}',
 'html[data-theme="light"] .gobes-palette-box{background:#fffdf7!important;color:#1e293b!important;border-color:rgba(71,85,105,.2)!important}',
 'html[data-theme="dark"] .gobes-palette-box{background:#111a2e!important;color:#e8eef7!important}',
 'html[data-theme="dim"] .gobes-palette-box{background:#24334d!important;color:#eef4fb!important}',
 '.gobes-palette-head{display:flex!important;align-items:center!important;gap:12px!important;padding:0 16px!important;border-bottom:1px solid var(--border,rgba(191,219,254,.18))!important;flex:0 0 auto!important}',
 '.gobes-palette-head>i{font-size:20px!important;color:var(--gobes-accent,#38bdf8)!important;flex:0 0 auto!important}',
 '.gobes-palette input{flex:1 1 auto!important;min-width:0!important;width:auto!important;padding:18px 2px!important;border:0!important;background:transparent!important;color:inherit!important;font-size:17px!important;line-height:1.35!important;outline:none!important;box-shadow:none!important}',
 '.gobes-palette input::placeholder{color:var(--muted,#9fb0c3)!important;opacity:1!important}',
 '.gobes-palette-close{flex:0 0 auto!important;border:1px solid var(--border,rgba(191,219,254,.25))!important;background:transparent!important;color:inherit!important;border-radius:8px!important;padding:4px 8px!important;font-size:12px!important;cursor:pointer!important}',
 '.gobes-palette-list{display:flex!important;flex-direction:column!important;gap:2px!important;overflow-y:auto!important;overflow-x:hidden!important;padding:8px!important;min-height:0!important;scrollbar-width:thin}',
 '.gobes-palette-item{width:100%!important;display:flex!important;flex-direction:row!important;align-items:center!important;gap:12px!important;text-align:left!important;padding:11px 12px!important;border:0!important;border-radius:12px!important;background:transparent!important;color:inherit!important;cursor:pointer!important;font:inherit!important;font-size:15px!important;font-weight:550!important;line-height:1.35!important;min-height:50px!important;box-sizing:border-box!important}',
 '.gobes-palette-item .gobes-palette-icon{width:36px!important;height:36px!important;flex:0 0 36px!important;display:grid!important;place-items:center!important;border-radius:10px!important;background:var(--bg3,rgba(148,197,255,.14))!important;color:var(--gobes-accent,#38bdf8)!important;font-size:18px!important}',
 'html[data-theme="light"] .gobes-palette-item .gobes-palette-icon{background:#ede8da!important;color:#2563eb!important}',
 '.gobes-palette-item .gobes-palette-label{flex:1 1 auto!important;min-width:0!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important}',
 '.gobes-palette-item.sel,.gobes-palette-item:hover{background:var(--pdim,rgba(56,189,248,.18))!important}',
 'html[data-theme="light"] .gobes-palette-item.sel,html[data-theme="light"] .gobes-palette-item:hover{background:rgba(37,99,235,.12)!important}',
 '.gobes-palette-group{padding:10px 12px 4px!important;font-size:11px!important;font-weight:800!important;letter-spacing:.08em!important;text-transform:uppercase!important;color:var(--muted,#9fb0c3)!important}',
 '.gobes-palette-row{display:flex!important;align-items:stretch!important;gap:2px!important}',
 '.gobes-palette-row .gobes-palette-item{flex:1 1 auto!important;min-width:0!important}',
 '.gobes-palette-star{flex:0 0 48px!important;min-height:50px!important;border:0!important;border-radius:12px!important;background:transparent!important;color:var(--muted,#9fb0c3)!important;cursor:pointer!important;font-size:18px!important}',
 '.gobes-palette-star.on{color:#f59e0b!important}',
 '.gobes-palette-empty{padding:28px 18px!important;text-align:center!important;color:var(--muted,#9fb0c3)!important;font-size:15px!important}',
 '.gobes-palette-foot{flex:0 0 auto!important;display:flex!important;flex-wrap:wrap!important;gap:14px!important;padding:10px 16px!important;border-top:1px solid var(--border,rgba(191,219,254,.18))!important;color:var(--muted,#9fb0c3)!important;font-size:12px!important}',
 '@media(max-width:640px){.gobes-palette{padding:14px 10px!important;align-items:flex-start!important}.gobes-palette-box{max-height:calc(100dvh - 28px)!important;border-radius:16px!important}.gobes-palette input{font-size:16px!important;padding:16px 2px!important}.gobes-palette-item{min-height:54px!important}.gobes-palette-foot{display:none!important}}',
 '@media(prefers-reduced-motion:reduce){.gobes-palette *{transition:none!important;animation:none!important}}'
 ].join('\n');
 document.head.appendChild(st);
}
function cleanIcon(c){var m=String(c||'').match(/\bbi-[a-z0-9-]+\b/i);return 'bi '+(m?m[0]:'bi-grid');}
function readList(k){try{var v=JSON.parse(localStorage.getItem(k)||'[]');return Array.isArray(v)?v.filter(function(x){return typeof x==='string'}):[]}catch(e){return[]}}
function writeList(k,v){try{localStorage.setItem(k,JSON.stringify(v.slice(0,30)))}catch(e){}}
function toggleFavorite(href){var f=readList('gobes-menu-favorites');var i=f.indexOf(href);if(i>=0)f.splice(i,1);else f.unshift(href);writeList('gobes-menu-favorites',f);return i<0;}
function rememberRecent(href){if(!href||/logout/i.test(href))return;var r=readList('gobes-menu-recent').filter(function(x){return x!==href});r.unshift(href);writeList('gobes-menu-recent',r);}
function menuItems(){var seen={},out=[];var KEYWORDS={'/admin/routers':'router mikrotik script isolir skrip firewall captive portal halaman isolir','/admin/mikrotik':'mikrotik router pppoe hotspot voucher'};document.querySelectorAll('.sb-item[href]').forEach(function(a){var span=a.querySelector('span:not(.sb-locked-badge)');var label=((span?span.textContent:a.textContent)||'').replace(/\s+/g,' ').trim();var href=a.getAttribute('href');var locked=a.classList.contains('locked')||a.getAttribute('data-locked')==='1'||/showLockedMenuNotice/.test(a.getAttribute('onclick')||'');if(!label||!href||href==='#'||locked||a.classList.contains('logout')||/logout/i.test(href)||seen[href+'|'+label])return;seen[href+'|'+label]=1;out.push({label:label,href:href,target:a.getAttribute('target')||'',icon:cleanIcon((a.querySelector('i')||{}).className),keywords:KEYWORDS[href]||''});});
 /* Aksi di dalam halaman Router: cari "isolir" di Ctrl+K langsung ketemu. */
 if(out.some(function(x){return x.href==='/admin/routers'}))out.push({label:'Script Isolir — Router MikroTik',href:'/admin/routers?script-isolir=1',icon:'bi bi-shield-lock',keywords:'isolir script skrip firewall captive portal halaman isolir router mikrotik'});
 var favs=readList('gobes-menu-favorites'),recents=readList('gobes-menu-recent');
 out.forEach(function(x){x.favorite=favs.indexOf(x.href)>=0;x.recentRank=recents.indexOf(x.href);});
 out.push({label:'Tema Terang / Redup / Gelap / Otomatis (jam WIB)',action:function(){window.toggleAppTheme()},icon:'bi bi-palette'});
 out.push({label:'Sidebar mode ikon / lebar',action:function(){window.gobesToggleDock()},icon:'bi bi-layout-sidebar'});
 out.push({label:'Mode fokus dashboard (Alt+F)',action:function(){window.gobesToggleFocus()},icon:'bi bi-arrows-fullscreen'});
 out.push({label:'Hemat data HP (Alt+D)',action:function(){window.gobesToggleDataSaver()},icon:'bi bi-speedometer2'});
 out.push({label:'Bantuan cepat & pintasan keyboard (Alt+H)',action:function(){window.gobesQuickHelp()},icon:'bi bi-question-circle'});
 PALETTES.forEach(function(p){out.push({label:'Palet '+p[1],action:function(){applyPalette(p[0])},icon:'bi bi-droplet-fill'});});return out;}
function render(q){q=(q||'').trim().toLowerCase();var all=menuItems();items=all.filter(function(x){return (x.label+' '+(x.keywords||'')).toLowerCase().indexOf(q)>=0});if(q.length>=2&&globalCustomers.length)items=globalCustomers.concat(items);if(!q){var fav=all.filter(function(x){return x.favorite});var rec=all.filter(function(x){return !x.favorite&&x.recentRank>=0}).sort(function(a,b){return a.recentRank-b.recentRank}).slice(0,5);var rest=all.filter(function(x){return !x.favorite&&rec.indexOf(x)<0});items=fav.concat(rec,rest);}sel=0;list.innerHTML=items.length?'':'<div class="gobes-palette-empty">Menu tidak ditemukan</div>';var lastGroup='';items.forEach(function(x,i){var group=x.customer?'Pelanggan':!q?(x.favorite?'Favorit':(x.recentRank>=0&&i< (all.filter(function(y){return y.favorite}).length+5)&&x.href?'Terakhir dibuka':'Semua menu')):'';if(group&&group!==lastGroup){lastGroup=group;var h=document.createElement('div');h.className='gobes-palette-group';h.textContent=group;list.appendChild(h);}var row=document.createElement('div');row.className='gobes-palette-row';var b=document.createElement('button');b.type='button';b.className='gobes-palette-item'+(i===0?' sel':'');b.setAttribute('role','option');b.setAttribute('aria-selected',i===0?'true':'false');b.innerHTML='<span class="gobes-palette-icon"><i></i></span><span class="gobes-palette-label"></span>';b.querySelector('i').className=x.icon;b.querySelector('.gobes-palette-label').textContent=x.label;b.addEventListener('mouseenter',function(){sel=i;paintSel();});b.onclick=function(){choose(i)};row.appendChild(b);if(x.href){var star=document.createElement('button');star.type='button';star.className='gobes-palette-star'+(x.favorite?' on':'');star.setAttribute('aria-label',(x.favorite?'Hapus favorit ':'Jadikan favorit ')+x.label);star.title=x.favorite?'Hapus favorit':'Jadikan favorit';star.innerHTML='<i class="bi '+(x.favorite?'bi-star-fill':'bi-star')+'"></i>';star.onclick=function(ev){ev.stopPropagation();toggleFavorite(x.href);render(q);};row.appendChild(star);}list.appendChild(row);});}
function paintSel(){list.querySelectorAll('.gobes-palette-item').forEach(function(e,i){e.classList.toggle('sel',i===sel);e.setAttribute('aria-selected',i===sel?'true':'false');if(i===sel)e.scrollIntoView({block:'nearest'});});}
function choose(i){var x=items[i];if(!x)return;if(x.href)rememberRecent(x.href);closePalette();if(x.action)x.action();else if(x.target==='_blank')window.open(x.href,'_blank','noopener');else location.href=x.href;}
function move(d){if(!items.length)return;sel=(sel+d+items.length)%items.length;paintSel();}
function openPalette(){if(!box)return;injectPaletteStyle();lastFocus=document.activeElement;box.classList.add('open');document.documentElement.style.overflow='hidden';input.value='';render('');setTimeout(function(){input.focus()},30);}
function closePalette(){if(!box||!box.classList.contains('open'))return;box.classList.remove('open');document.documentElement.style.overflow='';if(lastFocus&&lastFocus.focus)lastFocus.focus();}
window.gobesOpenPalette=openPalette;
document.addEventListener('DOMContentLoaded',function(){
 applyTheme(themeMode()==='auto'?'auto':get('app-theme','dim'));applyPalette(get('gobes-palette','gobes'));applyDock(get('gobes-dock-v2','0')==='1');
 applyDisplayMode('focus',get('gobes-focus-mode','0')==='1');
 applyDisplayMode('data-saver',get('gobes-data-saver-mode','0')==='1'||!!(navigator.connection&&navigator.connection.saveData));
 initDockTip();
 injectPaletteStyle();
 box=document.createElement('div');box.className='gobes-palette';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-label','Cari menu');
 box.innerHTML='<div class="gobes-palette-box"><div class="gobes-palette-head"><i class="bi bi-search" aria-hidden="true"></i><input type="search" placeholder="Cari menu atau pelanggan…" aria-label="Cari menu" autocomplete="off"><button type="button" class="gobes-palette-close" aria-label="Tutup">Esc</button></div><div class="gobes-palette-list" role="listbox" aria-label="Daftar menu"></div><div class="gobes-palette-foot"><span>↑↓ pilih</span><span>Enter buka</span><span>Esc tutup</span></div></div>';
 document.body.appendChild(box);input=box.querySelector('input');list=box.querySelector('.gobes-palette-list');
 input.addEventListener('input',function(){var q=input.value.trim();globalCustomers=[];render(q);if(q.length<2)return;clearTimeout(globalTimer);var seq=++globalSeq;globalTimer=setTimeout(function(){fetch('/admin/api/global-search?q='+encodeURIComponent(q),{headers:{Accept:'application/json'}}).then(function(r){return r.ok?r.json():{customers:[]}}).then(function(d){if(seq!==globalSeq||input.value.trim()!==q)return;globalCustomers=(d.customers||[]).map(function(c){return{customer:true,label:c.name+(c.pppoe?' • '+c.pppoe:'')+(c.area?' • '+c.area:''),href:'/admin/customers?search='+encodeURIComponent(c.name||''),icon:'bi bi-person'};});render(q);}).catch(function(){});},250);});
 box.querySelector('.gobes-palette-close').addEventListener('click',closePalette);
 box.addEventListener('click',function(e){if(e.target===box)closePalette();});
});
document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('.sb-item[href],.bn-item[href]'):null;if(!a||a.classList.contains('locked')||a.classList.contains('logout'))return;rememberRecent(a.getAttribute('href'));},true);
document.addEventListener('keydown',function(e){
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();box&&box.classList.contains('open')?closePalette():openPalette();return;}
 if(box&&box.classList.contains('open')){if(e.key==='Escape')closePalette();else if(e.key==='ArrowDown'){e.preventDefault();move(1)}else if(e.key==='ArrowUp'){e.preventDefault();move(-1)}else if(e.key==='Enter'){e.preventDefault();choose(sel)}return;}
 var t=e.target,typing=t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable);
 if(typing)return;
 if(e.key==='Escape'){var h=document.getElementById('gobes-quick-help');if(h)h.remove();return;}
 if(!e.altKey||e.ctrlKey||e.metaKey)return;
 var k=e.key.toLowerCase();
 if(k==='f'){e.preventDefault();window.gobesToggleFocus();}
 else if(k==='d'){e.preventDefault();window.gobesToggleDataSaver();}
 else if(k==='h'){e.preventDefault();window.gobesQuickHelp();}
 else if(k==='1'||k==='2'||k==='3'){
  var want=k==='1'?/dashboard/i:k==='2'?/pelanggan/i:/tagihan/i;
  var a=Array.prototype.find.call(document.querySelectorAll('.sb-item[href]'),function(x){return want.test(x.textContent||'')&&!/logout/i.test(x.getAttribute('href')||'');});
  if(a){e.preventDefault();location.href=a.getAttribute('href');}
 }
});
})();

/* Pagination + saring daftar besar (client-side saja, data tidak diubah).
   Pakai: <tbody data-gobes-pager="pelanggan"> atau tambah
   data-gobes-pager-search="#id-input-cari" untuk memakai kotak cari yang
   sudah ada di halaman. Baris tersembunyi ditandai data-gobes-pager-hidden
   agar "pilih semua" hanya memilih baris yang tampil. Cetak tetap semua. */
(function(){
'use strict';
function injectStyle(){
 if(document.getElementById('gobes-pager-style'))return;
 var st=document.createElement('style');st.id='gobes-pager-style';
 st.textContent=[
 '.gobes-pager{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;padding:10px 4px;font-size:13px;color:var(--muted,#9fb0c3)}',
 '.gobes-pager .gp-left,.gobes-pager .gp-right{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
 '.gobes-pager input[type="search"]{min-height:40px;padding:7px 10px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit;min-width:min(260px,100%)}',
 '.gobes-pager select{min-height:40px;padding:7px 8px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit}',
 '.gobes-pager button{min-height:40px;padding:7px 14px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit;font-weight:700;cursor:pointer}',
 '.gobes-pager button:disabled{opacity:.38;cursor:not-allowed}',
 '.gobes-pager .gp-info{font-weight:600}',
 '@media print{.gobes-pager{display:none!important}tr[data-gobes-pager-hidden="1"]{display:table-row!important}}'
 ].join('\n');
 document.head.appendChild(st);
}
function isPlaceholder(row){
 var cells=row.children;
 return cells.length===1&&Number(cells[0].getAttribute('colspan')||1)>1&&!row.querySelector('input,button,a');
}
function initPager(tbody){
 if(tbody.dataset.gobesPagerReady==='1')return;
 tbody.dataset.gobesPagerReady='1';
 var label=tbody.getAttribute('data-gobes-pager')||'data';
 var table=tbody.closest('table');
 var anchor=(table&&table.closest('.tbl-wrap,.table-container'))||table;
 if(!anchor||!anchor.parentNode)return;
 injectStyle();
 var state={page:1,size:25,q:''};
 var bar=document.createElement('div');bar.className='gobes-pager';
 var left=document.createElement('div');left.className='gp-left';
 var right=document.createElement('div');right.className='gp-right';
 var info=document.createElement('span');info.className='gp-info';info.setAttribute('aria-live','polite');
 var sizeSel=document.createElement('select');
 sizeSel.setAttribute('aria-label','Jumlah '+label+' per halaman');
 [25,50].forEach(function(n){var o=document.createElement('option');o.value=String(n);o.textContent=n+' / halaman';sizeSel.appendChild(o);});
 var prev=document.createElement('button');prev.type='button';prev.textContent='‹ Sebelumnya';
 var next=document.createElement('button');next.type='button';next.textContent='Berikutnya ›';
 var pageInfo=document.createElement('span');pageInfo.className='gp-info';
 var searchSel=tbody.getAttribute('data-gobes-pager-search');
 var search=searchSel?document.querySelector(searchSel):null;
 if(!search){
  search=document.createElement('input');search.type='search';
  search.placeholder='Saring '+label+' di daftar ini…';
  search.setAttribute('aria-label','Saring '+label);
  left.appendChild(search);
 }
 left.appendChild(info);
 right.appendChild(sizeSel);right.appendChild(prev);right.appendChild(pageInfo);right.appendChild(next);
 bar.appendChild(left);bar.appendChild(right);
 anchor.parentNode.insertBefore(bar,anchor);
 function apply(){
  var rows=Array.prototype.slice.call(tbody.querySelectorAll(':scope > tr'));
  var data=rows.filter(function(r){return !isPlaceholder(r);});
  var q=state.q.trim().toLowerCase();
  /* SN/MAC boleh diketik tanpa pemisah (mis. 2c3341... untuk 2C:33:41:...). */
  var qClean=q.replace(/[:\-.\s]/g,'');
  var match=data.filter(function(r){
   if(!q)return true;
   var text=r.textContent.toLowerCase();
   return text.indexOf(q)>=0||(qClean&&text.replace(/[:\-.\s]/g,'').indexOf(qClean)>=0);
  });
  var pages=Math.max(1,Math.ceil(match.length/state.size));
  if(state.page>pages)state.page=pages;
  if(state.page<1)state.page=1;
  var start=(state.page-1)*state.size,end=start+state.size;
  var visible={};
  match.slice(start,end).forEach(function(r){visible[rows.indexOf(r)]=1;});
  rows.forEach(function(r,i){
   var show=isPlaceholder(r)?data.length===0:!!visible[i];
   r.style.display=show?'':'none';
   if(show)r.removeAttribute('data-gobes-pager-hidden');else r.setAttribute('data-gobes-pager-hidden','1');
  });
  info.textContent=match.length===0
   ?('Tidak ada '+label+' yang cocok'+(q?' dengan saringan':'')+' (total '+data.length+')')
   :('Menampilkan '+(start+1)+'–'+Math.min(end,match.length)+' dari '+match.length+' '+label+(q?' (tersaring dari '+data.length+')':''));
  pageInfo.textContent='Halaman '+state.page+' / '+pages;
  prev.disabled=state.page<=1;next.disabled=state.page>=pages;
  bar.style.display=data.length===0?'none':'flex';
 }
 search.addEventListener('input',function(){state.q=search.value;state.page=1;apply();});
 sizeSel.addEventListener('change',function(){state.size=Number(sizeSel.value)||25;state.page=1;apply();});
 prev.addEventListener('click',function(){state.page--;apply();});
 next.addEventListener('click',function(){state.page++;apply();});
 /* Daftar dinamis (MikroTik auto-refresh) mengganti isi tbody:
    terapkan ulang halaman/saringan yang sama, jangan lompat ke awal. */
 var queued=false;
 new MutationObserver(function(){
  if(queued)return;queued=true;
  requestAnimationFrame(function(){queued=false;apply();});
 }).observe(tbody,{childList:true});
 apply();
}
function initAll(){document.querySelectorAll('[data-gobes-pager]').forEach(initPager);}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initAll);
else initAll();
window.gobesInitPagers=initAll;
})();

/* Password/kode operasional tampil PENUH khusus halaman admin
   (Imam 2026-12-23). Server hanya mengirim nilai ke sesi admin;
   non-admin tidak menerima field password. Token/API key/private/
   QRIS payload/password login admin/OTP tidak memakai ini. */
(function(){
'use strict';
window.gobesPasswordFullHtml=function(value){
 var esc=function(x){return String(x==null?'':x).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});};
 if(!value)return '<span class="text-muted">belum diisi</span>';
 return '<span class="gobes-password"><code>'+esc(String(value))+'</code></span>';
};
})();
