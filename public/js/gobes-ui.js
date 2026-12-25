(function(){
'use strict';
var THEMES=['light','dim','dark'],LABELS={light:'Terang',dim:'Redup',dark:'Gelap',auto:'Otomatis'};
function themeForHourWib(d){var h;try{h=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jakarta',hour:'2-digit',hour12:false}).format(d||new Date()))%24}catch(e){h=(d||new Date()).getHours()}return h>=6&&h<16?'light':h>=16&&h<19?'dim':'dark';}
function themeMode(){var m=get('gobes-theme-mode','manual');return m==='auto'?'auto':'manual';}
var PALETTES=[['gobes','Gobes Biru','#38bdf8'],['samudra','Samudra','#2dd4bf'],['daun','Daun','#4ade80'],['senja','Senja','#fb923c'],['anggur','Anggur','#c084fc']];
function get(k,d){try{return localStorage.getItem(k)||d}catch(e){return d}}
function set(k,v){try{localStorage.setItem(k,v)}catch(e){}}
var lastAppliedTheme=null;
function applyTheme(t){var auto=t==='auto'||themeMode()==='auto';if(auto)t=themeForHourWib();if(THEMES.indexOf(t)<0)t='dim';var themeChanged=lastAppliedTheme!==null&&lastAppliedTheme!==t;lastAppliedTheme=t;document.documentElement.dataset.theme=t;var _tc={light:'#f4f1e8',dim:'#1c2739',dark:'#0b1220'}[t];var _metas=document.querySelectorAll('meta[name="theme-color"]');if(!_metas.length&&document.head){var _m=document.createElement('meta');_m.setAttribute('name','theme-color');document.head.appendChild(_m);_metas=[_m];}Array.prototype.forEach.call(_metas,function(m){m.removeAttribute('media');m.setAttribute('content',_tc);});document.documentElement.classList.toggle('light-theme',t==='light');if(document.body)document.body.classList.toggle('light-theme',t==='light');set('app-theme',t);try{localStorage.removeItem('gobesnet_portal_theme');}catch(e){}var SCHED={light:'06.00–16.00',dim:'16.00–19.00',dark:'19.00–06.00'};var label=auto?'Otomatis · '+LABELS[t]+' '+SCHED[t]+' WIB':LABELS[t]+' (manual)';document.querySelectorAll('.gobes-theme-label').forEach(function(e){e.textContent=label});document.querySelectorAll('.theme-toggle-btn').forEach(function(b){b.title='Tema sekarang: '+label+'. Jadwal Otomatis: Terang 06.00–16.00, Redup 16.00–19.00, Gelap 19.00–06.00 WIB (pencet untuk ganti)';b.setAttribute('aria-label','Tema sekarang '+label+'. Jadwal otomatis Terang 06.00 sampai 16.00, Redup 16.00 sampai 19.00, Gelap 19.00 sampai 06.00 WIB. Pencet untuk ganti tema')});var i=document.querySelector('.theme-toggle-icon');if(i)i.className='bi '+(auto?'bi-clock-history':t==='light'?'bi-sun-fill':t==='dim'?'bi-cloud-moon-fill':'bi-moon-stars-fill')+' theme-toggle-icon';if(themeChanged){try{window.dispatchEvent(new CustomEvent('gobes-theme-change',{detail:{theme:t}}));}catch(e){}}}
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
/* Tema diganti di tab lain: terapkan di sini juga (grafik ikut
   lewat gobes-theme-change), tanpa reload. */
if(window.addEventListener)window.addEventListener('storage',function(e){if(e.key==='app-theme'||e.key==='gobes-theme-mode')applyTheme(themeMode()==='auto'?'auto':get('app-theme','dim'));});
if(window.setInterval)window.setInterval(function(){if(themeMode()==='auto')applyTheme('auto');},60000);
window.gobesSetPalette=applyPalette;
window.gobesToggleDock=function(){applyDock(!document.documentElement.classList.contains('gobes-dock'));};
/* Mode fokus + hemat data HP: hanya tampilan lokal, tidak mengubah data/transaksi. */
function ensureFocusExit(){
 var btn=document.getElementById('gobes-focus-exit');
 if(btn)return btn;
 btn=document.createElement('button');btn.type='button';btn.id='gobes-focus-exit';
 btn.className='gobes-focus-exit';btn.textContent='\u2715 Keluar Mode Fokus';
 btn.setAttribute('aria-label','Keluar mode fokus');
 btn.addEventListener('click',function(){applyDisplayMode('focus',false);});
 (document.body||document.documentElement).appendChild(btn);
 return btn;
}
function applyDisplayMode(name,on){
 var cls=name==='focus'?'gobes-focus-mode':'gobes-data-saver';
 document.documentElement.classList.toggle(cls,!!on);set('gobes-'+name+'-mode',on?'1':'0');
 if(name==='focus'&&document.body)ensureFocusExit();
 var st=document.getElementById('gobes-display-mode-style');
 if(!st){st=document.createElement('style');st.id='gobes-display-mode-style';st.textContent=[
  'html.gobes-focus-mode .sidebar,html.gobes-focus-mode .sb,html.gobes-focus-mode .bottom-nav,html.gobes-focus-mode .bn{display:none!important}',
  'html.gobes-focus-mode .mw,html.gobes-focus-mode .main,html.gobes-focus-mode main,html.gobes-focus-mode .content{margin-left:0!important;width:100%!important;max-width:none!important}',
  'html.gobes-data-saver *,html.gobes-data-saver *::before,html.gobes-data-saver *::after{animation:none!important;transition:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important}',
  'html.gobes-data-saver img{image-rendering:auto}',
  '.gobes-focus-exit{position:fixed;right:14px;bottom:calc(92px + env(safe-area-inset-bottom));z-index:2147483002;display:none;min-height:48px;padding:10px 16px;border-radius:999px;border:2px solid var(--border,rgba(191,219,254,.35));background:var(--bg2,#24334d);color:var(--text,#eef4fb);font:700 14px system-ui,sans-serif;box-shadow:0 14px 36px rgba(0,0,0,.4);cursor:pointer}',
  'html.gobes-focus-mode .gobes-focus-exit{display:inline-flex;align-items:center;gap:8px}',
  '@media(min-width:769px){.gobes-focus-exit{bottom:18px}}'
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
var box,list,input,items=[],sel=0,lastFocus=null,globalCustomers=[],globalTimer=null,globalSeq=0,globalSearchState='idle';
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
 '.gobes-palette-close{flex:0 0 auto!important;min-width:44px!important;min-height:44px!important;border:1px solid var(--border,rgba(191,219,254,.25))!important;background:transparent!important;color:inherit!important;border-radius:8px!important;padding:4px 8px!important;font-size:12px!important;cursor:pointer!important}',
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
function statusPelangganPalette(v){return ({active:'Aktif',suspended:'Isolir',isolated:'Isolir',isolir:'Isolir',inactive:'Nonaktif',nonaktif:'Nonaktif',ditangguhkan:'Ditangguhkan',deferred:'Ditangguhkan',paused:'Ditangguhkan',online:'Terhubung',offline:'Terputus'})[String(v||'').trim().toLowerCase()]||'Status belum terbaca';}
function teksPalette(v,fallback){var t=String(v==null?'':v).trim();return (!t||['null','undefined','-','n/a','nan'].indexOf(t.toLowerCase())>=0)?fallback:t;}
function render(q){q=(q||'').trim().toLowerCase();var all=menuItems();items=all.filter(function(x){return (x.label+' '+(x.keywords||'')).toLowerCase().indexOf(q)>=0});if(q.length>=2&&globalCustomers.length)items=globalCustomers.concat(items);if(!q){var fav=all.filter(function(x){return x.favorite});var rec=all.filter(function(x){return !x.favorite&&x.recentRank>=0}).sort(function(a,b){return a.recentRank-b.recentRank}).slice(0,5);var rest=all.filter(function(x){return !x.favorite&&rec.indexOf(x)<0});items=fav.concat(rec,rest);}if(q.length>=2&&globalSearchState==='loading')items=[{customer:true,info:true,label:'Mencari pelanggan\u2026',icon:'bi bi-hourglass-split'}].concat(items);
else if(q.length>=2&&globalSearchState==='done'&&!globalCustomers.length)items=[{customer:true,info:true,label:(items.length?'Pelanggan':'Menu dan pelanggan')+' tidak ditemukan untuk \u201c'+q+'\u201d',icon:'bi bi-person-x'}].concat(items);
sel=items.findIndex(function(x){return !x.info});if(sel<0)sel=0;list.innerHTML='';
if(!items.length){var empty=document.createElement('div');empty.className='gobes-palette-empty';empty.textContent=q.length>=2?(globalSearchState==='loading'?'Mencari pelanggan\u2026':'Menu dan pelanggan tidak ditemukan untuk \u201c'+q+'\u201d'):q.length===1?'Menu tidak ditemukan \u2014 ketik minimal 2 huruf untuk mencari pelanggan':'Menu tidak ditemukan';list.appendChild(empty);}var lastGroup='';items.forEach(function(x,i){var group=x.customer?'Pelanggan':!q?(x.favorite?'Favorit':(x.recentRank>=0&&i< (all.filter(function(y){return y.favorite}).length+5)&&x.href?'Terakhir dibuka':'Semua menu')):'';if(group&&group!==lastGroup){lastGroup=group;var h=document.createElement('div');h.className='gobes-palette-group';h.textContent=group;list.appendChild(h);}var row=document.createElement('div');row.className='gobes-palette-row';var b=document.createElement('button');b.type='button';b.className='gobes-palette-item'+(i===sel?' sel':'');b.setAttribute('role','option');b.setAttribute('aria-selected',i===sel?'true':'false');b.innerHTML='<span class="gobes-palette-icon"><i></i></span><span class="gobes-palette-label"></span>';b.querySelector('i').className=x.icon;b.querySelector('.gobes-palette-label').textContent=x.label;b.title=x.label;b.setAttribute('aria-label',x.label);b.addEventListener('mouseenter',function(){sel=i;paintSel();});b.onclick=function(){choose(i)};row.appendChild(b);if(x.href){var star=document.createElement('button');star.type='button';star.className='gobes-palette-star'+(x.favorite?' on':'');star.setAttribute('aria-label',(x.favorite?'Hapus favorit ':'Jadikan favorit ')+x.label);star.title=x.favorite?'Hapus favorit':'Jadikan favorit';star.innerHTML='<i class="bi '+(x.favorite?'bi-star-fill':'bi-star')+'"></i>';star.onclick=function(ev){ev.stopPropagation();toggleFavorite(x.href);render(q);var ni=list.querySelectorAll('.gobes-palette-item')[i];var nr=ni?ni.closest('.gobes-palette-row'):null;var ns=nr?nr.querySelector('.gobes-palette-star'):null;if(ns)ns.focus();};row.appendChild(star);}list.appendChild(row);});}
function paintSel(){list.querySelectorAll('.gobes-palette-item').forEach(function(e,i){e.classList.toggle('sel',i===sel);e.setAttribute('aria-selected',i===sel?'true':'false');if(i===sel)e.scrollIntoView({block:'nearest'});});}
function choose(i){var x=items[i];if(!x||x.info)return;if(x.retry){searchCustomers(input.value.trim());input.focus();return;}if(!x.href&&!x.action)return;if(x.href)rememberRecent(x.href);closePalette();if(x.action)x.action();else if(x.target==='_blank')window.open(x.href,'_blank','noopener');else location.href=x.href;}
function searchCustomers(q){
 if(!q||q.length<2){globalCustomers=[];globalSearchState='idle';render(q);return;}
 globalSearchState='loading';globalCustomers=[];render(q);
 var seq=++globalSeq;
 fetch('/admin/api/global-search?q='+encodeURIComponent(q),{headers:{Accept:'application/json'}})
 .then(function(r){if(!r.ok)throw new Error('Pencarian pelanggan gagal dimuat');return r.json()})
 .then(function(d){
  if(seq!==globalSeq||input.value.trim()!==q)return;
  if(!d||!Array.isArray(d.customers))throw new Error('Pencarian pelanggan gagal dimuat');
  globalSearchState='done';
  globalCustomers=d.customers.map(function(c){
   var href=teksPalette(c.href,'');
   if(href.charAt(0)!=='/')href=c.id!=null&&String(c.id).trim()!==''?'/admin/customers?customer_id='+encodeURIComponent(c.id):'';
   return {customer:true,label:teksPalette(c.name,'Nama belum terbaca')+(teksPalette(c.pppoe,'')?' \u2022 '+teksPalette(c.pppoe,''):'')+(teksPalette(c.area,'')?' \u2022 '+teksPalette(c.area,''):'')+' \u2022 '+statusPelangganPalette(c.status),href:href,icon:'bi bi-person'};
  });
  render(q);
 })
 .catch(function(){
  if(seq!==globalSeq||input.value.trim()!==q)return;
  globalSearchState='error';
  globalCustomers=[{customer:true,retry:true,label:'Pencarian pelanggan gagal dimuat \u2014 pencet untuk coba lagi',icon:'bi bi-exclamation-triangle'}];
  render(q);
 });
}
function move(d){if(!items.some(function(x){return !x.info}))return;do{sel=(sel+d+items.length)%items.length;}while(items[sel]&&items[sel].info);paintSel();}
function openPalette(){if(!box)return;injectPaletteStyle();lastFocus=document.activeElement;box.classList.add('open');document.documentElement.style.overflow='hidden';input.value='';globalCustomers=[];globalSearchState='idle';globalSeq++;render('');setTimeout(function(){input.focus()},30);}
function closePalette(){if(!box||!box.classList.contains('open'))return;box.classList.remove('open');document.documentElement.style.overflow='';if(lastFocus&&lastFocus.focus)lastFocus.focus();}
window.gobesOpenPalette=openPalette;
document.addEventListener('DOMContentLoaded',function(){
 applyTheme(themeMode()==='auto'?'auto':get('app-theme',get('gobesnet_portal_theme','dim')));applyPalette(get('gobes-palette','gobes'));applyDock(get('gobes-dock-v2','0')==='1');
 applyDisplayMode('focus',get('gobes-focus-mode','0')==='1');
 applyDisplayMode('data-saver',get('gobes-data-saver-mode','0')==='1'||!!(navigator.connection&&navigator.connection.saveData));
 initDockTip();
 injectPaletteStyle();
 box=document.createElement('div');box.className='gobes-palette';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-label','Cari menu');
 box.innerHTML='<div class="gobes-palette-box"><div class="gobes-palette-head"><i class="bi bi-search" aria-hidden="true"></i><input type="search" placeholder="Cari menu atau pelanggan…" aria-label="Cari menu" autocomplete="off"><button type="button" class="gobes-palette-close" aria-label="Tutup">Esc</button></div><div class="gobes-palette-list" role="listbox" aria-label="Daftar menu"></div><div class="gobes-palette-foot"><span>↑↓ pilih</span><span>Enter buka</span><span>Esc tutup</span></div></div>';
 document.body.appendChild(box);input=box.querySelector('input');list=box.querySelector('.gobes-palette-list');
 input.addEventListener('input',function(){var q=input.value.trim();globalCustomers=[];globalSearchState='idle';render(q);clearTimeout(globalTimer);if(q.length<2){globalSeq++;return;}globalTimer=setTimeout(function(){searchCustomers(q);},250);});
 box.querySelector('.gobes-palette-close').addEventListener('click',closePalette);
 box.addEventListener('click',function(e){if(e.target===box)closePalette();});
});
document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('.sb-item[href],.bn-item[href]'):null;if(!a||a.classList.contains('locked')||a.classList.contains('logout'))return;rememberRecent(a.getAttribute('href'));},true);
document.addEventListener('keydown',function(e){
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();box&&box.classList.contains('open')?closePalette():openPalette();return;}
 if(box&&box.classList.contains('open')){
  if(e.key==='Escape')closePalette();
  else if(e.key==='ArrowDown'){e.preventDefault();move(1)}
  else if(e.key==='ArrowUp'){e.preventDefault();move(-1)}
  else if(e.key==='Enter'){
   /* Audit29: Enter di tombol tutup/bintang/item menjalankan tombol
      itu sendiri (klik bawaan), bukan memilih item terpilih. */
   if(!(e.target&&e.target.closest&&e.target.closest('button'))) {e.preventDefault();choose(sel);}
  }
  else if(e.key==='Tab'){
   /* Audit29: Tab berputar di dalam palet (input, tutup, item
      terpilih, bintangnya), tidak lolos ke halaman di belakang. */
   e.preventDefault();
   var itemBtn=list.querySelectorAll('.gobes-palette-item')[sel];
   var row=itemBtn?itemBtn.closest('.gobes-palette-row'):null;
   var starBtn=row?row.querySelector('.gobes-palette-star'):null;
   var stops=[input,box.querySelector('.gobes-palette-close'),itemBtn,starBtn].filter(Boolean);
   var idx=stops.indexOf(document.activeElement);
   var next=idx<0?(e.shiftKey?stops[stops.length-1]:stops[0])
     :stops[(idx+(e.shiftKey?-1:1)+stops.length)%stops.length];
   if(next)next.focus();
  }
  return;
 }
 var t=e.target,typing=t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable);
 if(typing)return;
 if(e.key==='Escape'){var h=document.getElementById('gobes-quick-help');if(h){h.remove();return;}if(document.documentElement.classList.contains('gobes-focus-mode')){applyDisplayMode('focus',false);return;}return;}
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
 '.gobes-pager{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;padding:10px 4px;font-size:13px;color:var(--muted,#9fb0c3);max-width:100%;box-sizing:border-box}',
 '.gobes-pager .gp-left{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1 1 280px;min-width:0}',
 /* Audit48: kontrol kanan boleh membungkus & menyusut; tombol
    Berikutnya tidak terpotong kanan di lebar menengah/HP. */
 '.gobes-pager .gp-right{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:flex-end;flex:0 1 auto;min-width:0;max-width:100%;margin-left:auto}',
 '.gobes-pager .gp-right>*{min-width:0;max-width:100%}',
 '.gobes-pager input[type="search"]{min-height:44px;padding:7px 10px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit;flex:1 1 200px;min-width:min(200px,100%);max-width:340px}',
 '.gobes-pager select{min-height:44px;padding:7px 8px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit}',
 '.gobes-pager button{min-height:44px;padding:7px 14px;border-radius:9px;border:1px solid var(--border,rgba(191,219,254,.25));background:var(--bg3,rgba(148,197,255,.08));color:var(--text,#eef4fb);font:inherit;font-weight:700;cursor:pointer;white-space:nowrap}',
 /* Audit45 R1: pager nonaktif pekat kontras, bukan opacity .38. */
 '.gobes-pager button:disabled{opacity:1;background:#475569;color:#ffffff;border-color:#475569;cursor:not-allowed}',
 '.gobes-pager .gp-info{font-weight:600;overflow-wrap:break-word;min-width:0}',
 '.gobes-pager .gp-page{min-width:104px;text-align:center;font-variant-numeric:tabular-nums;white-space:nowrap}',
 '@media(max-width:640px){.gobes-pager{gap:8px}.gobes-pager .gp-left{flex:1 1 100%}.gobes-pager input[type="search"]{max-width:none}.gobes-pager .gp-right{flex:1 1 100%;margin-left:0}.gobes-pager .gp-right select{flex:0 1 auto;min-width:0}.gobes-pager .gp-right button{flex:1 1 0;padding:7px 8px}.gobes-pager .gp-page{min-width:0;flex:1 1 auto}}',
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
 var prev=document.createElement('button');prev.type='button';prev.textContent='‹ Sebelumnya';prev.setAttribute('aria-label','Halaman sebelumnya');
 var next=document.createElement('button');next.type='button';next.textContent='Berikutnya ›';next.setAttribute('aria-label','Halaman berikutnya');
 var pageInfo=document.createElement('span');pageInfo.className='gp-info gp-page';pageInfo.setAttribute('aria-live','polite');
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


/* Anti klik dobel form uang + posisi scroll tidak lompat sesudah submit.
   Form POST non-GET: submit kedua ditahan, tombol submit dinonaktifkan.
   Validasi browser (reportValidity) tidak mengunci form. */
(function(){
'use strict';
var SCROLL_KEY='gobes-scroll:'+location.pathname;
function scrollEl(){return document.querySelector('.mw')||document.querySelector('.page')||document.scrollingElement;}
function saveScroll(){
 try{
  var el=scrollEl();
  sessionStorage.setItem(SCROLL_KEY,JSON.stringify({y:el?el.scrollTop:window.scrollY,t:Date.now()}));
 }catch(e){}
}
function restoreScroll(){
 try{
  var raw=sessionStorage.getItem(SCROLL_KEY);if(!raw)return;
  /* Audit34 R11: kunci dibaca SEKALI lalu dihapus, kunjungan ulang
     <120 detik tidak lompat ke posisi lama. */
  sessionStorage.removeItem(SCROLL_KEY);
  var d=JSON.parse(raw);
  if(!d||Date.now()-Number(d.t||0)>120000)return;
  var el=scrollEl();
  if(el)el.scrollTop=Number(d.y||0);else window.scrollTo(0,Number(d.y||0));
 }catch(e){}
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){setTimeout(restoreScroll,30);});
else setTimeout(restoreScroll,30);
/* Audit29: dengar di window (ujung bubble) sesudah onsubmit confirm
   dan handler halaman berjalan. Bila pengguna membatalkan confirm
   atau handler mencegah submit, form tidak dikunci 30 detik. */
if(window.addEventListener)window.addEventListener('submit',function(ev){
 var form=ev.target;
 if(!form||form.tagName!=='FORM')return;
 if(ev.defaultPrevented)return;
 var method=String(form.getAttribute('method')||'get').toLowerCase();
 if(method==='get')return;
 if(form.dataset.gobesSubmitting==='1'){ev.preventDefault();ev.stopPropagation();return;}
 if(typeof form.checkValidity==='function'&&!form.checkValidity()){
  ev.preventDefault();form.reportValidity();return;
 }
 form.dataset.gobesSubmitting='1';
 saveScroll();
 form.querySelectorAll('button[type="submit"],input[type="submit"]').forEach(function(b){
  b.disabled=true;b.setAttribute('aria-disabled','true');
 });
 /* Bila halaman tidak berpindah (gagal jaringan), buka kunci sesudah 30 detik. */
 setTimeout(function(){
  delete form.dataset.gobesSubmitting;
  form.querySelectorAll('button[type="submit"],input[type="submit"]').forEach(function(b){
   b.disabled=false;b.removeAttribute('aria-disabled');
  });
 },30000);
});
})();

/* Audit17: token grafik Chart.js, sumbu rupiah rb/jt, pesan galat
   Indonesia, desimal koma. Hanya tampilan. */
(function(){
'use strict';
function cssVar(name,fallback){
 try{
  var v=getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v||fallback;
 }catch(e){return fallback;}
}
window.gobesChartTheme=function(){
 var light=document.documentElement.getAttribute('data-theme')==='light';
 return {
  text:cssVar('--text',light?'#1e293b':'#eef4fb'),
  muted:cssVar('--muted',light?'#52637a':'#b8c7da'),
  grid:light?'rgba(71,85,105,.18)':'rgba(191,219,254,.16)',
  accent:cssVar('--accent-text',light?'#1d4ed8':'#7dd3fc'),
  success:cssVar('--success-text',light?'#166534':'#86efac'),
  danger:cssVar('--danger-text',light?'#991b1b':'#fecaca'),
  warning:cssVar('--warning-text',light?'#92400e':'#fde68a'),
  violet:cssVar('--violet-text',light?'#6d28d9':'#ddd6fe')
 };
};
window.gobesDesimalId=function(value,decimals){
 /* Audit37 R6: boolean/array/string berformat bukan angka sah. */
 if(value===null||value===undefined||typeof value==='boolean'||
    typeof value==='object'||
    (typeof value==='string'&&!/^-?\d+(\.\d+)?$/.test(value.trim())))
  return 'belum terbaca';
 var n=Number(value);
 if(!Number.isFinite(n))return 'belum terbaca';
 var d=(decimals==null?1:decimals);
 return n.toLocaleString('id-ID',{minimumFractionDigits:d,maximumFractionDigits:d});
};
window.gobesRupiahAxis=function(value){
 if(value===null||value===undefined||typeof value==='boolean'||
    typeof value==='object'||
    (typeof value==='string'&&!/^-?\d+$/.test(value.trim()))||
    !Number.isFinite(Number(value)))return 'nominal belum terbaca';
 var n=Number(value),sign=n<0?'-':'',a=Math.abs(n),scaled,unit;
 if(a>=1e9){scaled=a/1e9;unit=' M';}
 else if(a>=1e6){scaled=a/1e6;unit=' jt';}
 else if(a>=1e3){scaled=a/1e3;unit=' rb';}
 else return sign+'Rp '+a.toLocaleString('id-ID');
 var txt=scaled.toLocaleString('id-ID',{maximumFractionDigits:1});
 return sign+'Rp '+txt+unit;
};
window.gobesErrorText=function(err,fallback){
 var fb=fallback||'Terjadi kesalahan \u2014 coba lagi.';
 var v=err,depth=0;
 while(v&&typeof v==='object'&&depth<4){
  if(Array.isArray(v)){v=v.map(function(x){return window.gobesErrorText(x,'');}).filter(Boolean).join(', ');break;}
  v=(v.message!==undefined&&v.message!==null&&v.message!=='')?v.message
    :(v.error!==undefined&&v.error!==null&&v.error!=='')?v.error
    :(v.warning!==undefined?v.warning:'');
  depth++;
 }
 if(typeof v==='number')return Number.isFinite(v)?String(v):fb;
 if(typeof v!=='string')return fb;
 var msg=v.trim()
  .replace(/\[object Object\]/gi,'belum terbaca')
  .replace(/\bundefined\b/gi,'belum terbaca')
  .replace(/\bnull\b/gi,'belum terbaca')
  .replace(/Rp\s*NaN/g,'nominal belum terbaca')
  .replace(/NaN/g,'belum terbaca');
 /* Audit40 S3: pemetaan field mentah sama dengan gobes-error-text.js,
    termasuk nama field tanpa '=1'. */
 msg=msg
  .replace(/\bconfirm_used\s*=\s*1\b/gi,'konfirmasi voucher terpakai')
  .replace(/\bconfirm_used\b(?!\s*=)/gi,'konfirmasi voucher terpakai')
  .replace(/\bdefault_gateway\b/gi,'gerbang pembayaran utama')
  .replace(/\bqris_static_payload\b/gi,'payload QRIS statis')
  .replace(/\bprice_override_reason\b/gi,'alasan perubahan harga')
  .replace(/\bexpired_at_reason\b/gi,'alasan perubahan tanggal kedaluwarsa')
  .replace(/\bconfirm_money_settings\s*=\s*1\b/gi,'centang konfirmasi pengaturan pembayaran')
  .replace(/\bconfirm_money_settings\b(?!\s*=)/gi,'centang konfirmasi pengaturan pembayaran')
  .replace(/\bhourly_report_enabled\b/gi,'saklar report tiap 1 jam');
 if(!msg||msg==='-'||/^error$/i.test(msg)||/^belum terbaca$/i.test(msg))return fb;
 if(/device not found/i.test(msg))
  return 'Perangkat tidak ditemukan \u2014 periksa lagi perangkatnya.';
 if(/unauthorized|not authenticated|authentication (failed|required)|auth(entication)? (failed|error)|invalid token|token (expired|invalid)|session expired/i.test(msg))
  return 'Sesi masuk sudah berakhir atau tidak berizin \u2014 masuk lagi.';
 if(/^(forbidden|access denied)\b/i.test(msg))
  return 'Akses ditolak \u2014 akun ini tidak berizin.';
 if(/internal server error|service unavailable|bad gateway|gateway timeout/i.test(msg))
  return 'Server belum menjawab dengan benar \u2014 coba lagi.';
 if(/^not found\.?$/i.test(msg))return 'Data tidak ditemukan.';
 if(/failed to fetch|networkerror|load failed|network request failed/i.test(msg))
  return 'Koneksi ke server gagal \u2014 periksa internet lalu coba lagi.';
 if(/geolocation|position unavailable|secure origins? are allowed|location.*denied|denied.*location/i.test(msg))
  return 'izin lokasi ditolak atau sinyal GPS belum terbaca';
 if(/abort|timeout|timed out/i.test(msg))
  return 'Permintaan terlalu lama \u2014 coba lagi.';
 if(/notallowederror|permission denied|document is not focused|clipboard/i.test(msg))
  return 'Izin ditolak browser \u2014 coba lagi sesudah memberi izin.';
 if(/unexpected token|is not valid json|failed to execute 'json'/i.test(msg))
  return 'Jawaban server belum terbaca \u2014 coba lagi.';
 if(/cannot read propert|is not a function|is not defined|undefined is not|null is not/i.test(msg))
  return fb;
 return msg;
};
/* Nama Indonesia helper yang sama: pesan apa pun (undefined, objek,
   angka, teks server) jadi teks aman tampil, tidak pernah
   'undefined'/'[object Object]'/'NaN'. */
window.gobesPesanAman=window.gobesErrorText;
/* Audit35 R3: peta metode pembayaran BERSAMA semua halaman.
   Kode hilang/asing = "metode belum terbaca", tidak pernah
   ditebak QRIS dan tidak tampil mentah (qris_static dsb). */
window.gobesMethodLabel=function(v){
 var map={qris:'QRIS',qris_static:'QRIS Statis',qris_dinamis:'QRIS Dinamis',
  tripay:'Tripay',midtrans:'Midtrans',xendit:'Xendit',duitku:'Duitku',
  dana:'DANA',ovo:'OVO',gopay:'GoPay',shopeepay:'ShopeePay',linkaja:'LinkAja',
  bank:'Transfer Bank',transfer:'Transfer Bank',va:'Virtual Account',
  cash:'Tunai',tunai:'Tunai',manual:'Manual',balance:'Saldo',
  ewallet:'E-Wallet',e_wallet:'E-Wallet',credit:'Kredit / Tempo',
  seller:'Seller',agent:'Seller',kasir:'Kasir',admin:'Admin'};
 var k=String(v==null?'':v).trim().toLowerCase().replace(/[\s-]+/g,'_');
 return map[k]||'metode belum terbaca';
};
/* Nominal jujur bersama: hilang/null/bukan angka = belum terbaca,
   BUKAN Rp0. Nol asli dari server tetap Rp 0. */
window.gobesMoneyText=function(v,unknownLabel){
 if(v===null||v===undefined||typeof v==='boolean'||typeof v==='object'||
    (typeof v==='string'&&!/^-?\d+$/.test(v.trim())))
  return unknownLabel||'nominal belum terbaca';
 var n=Number(v);
 if(!Number.isFinite(n))return unknownLabel||'nominal belum terbaca';
 return 'Rp '+n.toLocaleString('id-ID');
};
})();

/* Audit31 tampilan: landmark admin. Semua halaman admin memakai
   <div class="mw"> + judul .tb-title tanpa main/h1; skip-link di
   sidebar menunjuk #konten-utama. Di sini .mw diganti <main>
   berkelas sama (isi + gaya utuh) dan .tb-title jadi <h1> bila
   halaman belum punya h1 (ACS sudah punya, tidak didobel). */
function upgradeAdminLandmarks(){
 var mw=document.querySelector('.mw');
 if(mw&&mw.tagName!=='MAIN'&&mw.parentNode){
  var main=document.createElement('main');
  main.className=mw.className;
  main.id='konten-utama';
  main.setAttribute('tabindex','-1');
  while(mw.firstChild)main.appendChild(mw.firstChild);
  mw.parentNode.replaceChild(main,mw);
 }else if(mw&&!mw.id){
  mw.id='konten-utama';mw.setAttribute('tabindex','-1');
 }
 var tb=document.querySelector('.tb-title');
 if(tb&&tb.tagName!=='H1'&&!document.querySelector('h1')&&tb.parentNode){
  var h1=document.createElement('h1');
  h1.className=tb.className;
  while(tb.firstChild)h1.appendChild(tb.firstChild);
  tb.parentNode.replaceChild(h1,tb);
 }
}
if(document.readyState==='loading'){
 document.addEventListener('DOMContentLoaded',upgradeAdminLandmarks);
}else upgradeAdminLandmarks();

/* Audit28 tampilan: pengait aksesibilitas otomatis (sistemik, aman).
   Label tanpa for yang bersebelahan dengan satu kontrol diikat ke
   kontrol itu; gambar tanpa alt diberi alt dari konteks/tautan
   (kosong = dekoratif); modal jadi role=dialog berlabel judulnya,
   fokus masuk saat dibuka, Tab berputar di dalam, Escape menutup
   lewat tombol tutup aslinya, fokus kembali saat ditutup; checkbox/
   radio binding yang display:none dibuat bisa difokus keyboard
   (tetap tak terlihat, label ber-outline saat fokus). Tidak mengubah
   data/transaksi; guard mencegah dobel bila gobes-ui + theme_bootstrap
   sama-sama dimuat. */
(function(){
'use strict';
if(window.__gobesA11yInit)return;window.__gobesA11yInit=true;
var seq=0,lastFocus=null,openModal=null;
var MODAL_SEL='.modal,.mo,.modal-overlay,.ap-modal,.modal-wrapper,.gobes-schematic,#lockedMenuModal'; /* Audit34 R9 */
function labelable(el){
 return !!el&&((el.tagName==='INPUT'&&el.type!=='hidden')||
  el.tagName==='SELECT'||el.tagName==='TEXTAREA');
}
function hasLabel(el){
 if(el.getAttribute('aria-label')||el.getAttribute('aria-labelledby'))return true;
 if(el.closest&&el.closest('label'))return true;
 if(!el.id)return false;
 try{return !!document.querySelector(
  'label[for="'+el.id.replace(/["\\]/g,'\\$&')+'"]');}catch(e){return false;}
}
function bindLabels(root){
 var labels=root.querySelectorAll?root.querySelectorAll('label:not([for])'):[];
 Array.prototype.forEach.call(labels,function(label){
  if(label.querySelector('input,select,textarea'))return;
  if(!label.textContent.replace(/\s+/g,' ').trim())return;
  var node=label.parentElement,depth=0,candidate=null;
  while(node&&depth<4&&!candidate){
   var controls=node.querySelectorAll('input,select,textarea');
   for(var i=0;i<controls.length;i++){
    var c=controls[i];
    if(!labelable(c)||hasLabel(c))continue;
    if(!(label.compareDocumentPosition(c)&Node.DOCUMENT_POSITION_FOLLOWING))continue;
    /* Label lain di antara label ini dan kontrol = kontrol milik
       label terdekat itu, bukan judul kelompok ini. */
    var between=false,others=node.querySelectorAll('label');
    for(var j=0;j<others.length;j++){
     var o=others[j];
     if(o!==label&&
        (label.compareDocumentPosition(o)&Node.DOCUMENT_POSITION_FOLLOWING)&&
        (o.compareDocumentPosition(c)&Node.DOCUMENT_POSITION_FOLLOWING)){
      between=true;break;
     }
    }
    if(!between){candidate=c;break;}
   }
   if(node.tagName==='FORM'||node===document.body)break;
   node=node.parentElement;depth++;
  }
  if(!candidate)return;
  if(!candidate.id){
   do{seq++;candidate.id='gobes-f-'+seq;}while(document.getElementById(candidate.id)!==candidate);
  }
  label.setAttribute('for',candidate.id);
 });
}
/* Audit45 R3: kontrol filter web (select bulan/tahun/status/
   area/router/server/kategori + cari) dulu hanya mengandalkan
   teks opsi/placeholder: select tanpa placeholder tidak punya
   nama aksesibel sama sekali. Label diturunkan hanya dalam
   konteks filter nyata (form GET, .filter-bar/.srow, id/name/
   class filter/search, monthSelect/yearSelect laporan) agar
   field form edit (status/area di modal) tidak salah label. */
function filterLabel(el){
 var key=((el.id||'')+' '+(el.getAttribute('name')||'')+' '+
   (typeof el.className==='string'?el.className:'')).toLowerCase();
 var inFilter=false;
 try{inFilter=!!(el.closest&&el.closest(
   '.filter-bar,.srow,.filter-group,.ew-filters,.panel-filter-bar,'+
   'form[method="GET" i],form[id*="filter" i],[class*="filter" i]'));}
 catch(e){inFilter=false;}
 if(!inFilter&&!/filter|search|cari|saring|monthselect|yearselect/.test(key))
   return '';
 var map=[
  [/month|bulan/,'Filter bulan'],[/year|tahun/,'Filter tahun'],
  [/status/,'Filter status'],[/area|wilayah/,'Filter area'],
  [/router/,'Filter router'],[/server|acs/,'Filter server'],
  [/date|tanggal/,'Filter tanggal'],
  [/categor|kategori|cat-filter/,'Filter kategori'],
  [/gps/,'Filter status titik koordinat'],
  [/process|proses/,'Filter proses'],[/mode/,'Filter mode'],
  [/count|jumlah|limit/,'Jumlah ditampilkan'],
  [/search|cari|saring|\bq\b/,'Cari / saring daftar']];
 for(var i=0;i<map.length;i++)if(map[i][0].test(key))return map[i][1];
 if(el.tagName==='SELECT'&&el.options&&el.options[0]){
   var first=(el.options[0].textContent||'').replace(/\s+/g,' ').trim();
   var m=first.match(/^(?:semua|all)\s+(.+)$/i);
   if(m)return 'Filter '+m[1].charAt(0).toLowerCase()+m[1].slice(1);
   return 'Filter pilihan';
 }
 return 'Cari / saring daftar';
}
function labelControls(root){
 if(!root.querySelectorAll)return;
 Array.prototype.forEach.call(
  root.querySelectorAll('input,select,textarea'),function(el){
   if(!labelable(el)||hasLabel(el))return;
   var hint=(el.getAttribute('placeholder')||el.getAttribute('title')||'')
     .replace(/\s+/g,' ').trim();
   var label=hint||filterLabel(el);
   if(label)el.setAttribute('aria-label',label);
  });
 /* Audit46 label web: tombol/tautan ikon-saja ber-title (atau
    hanya simbol tutup) diberi nama aksesibel dari title-nya;
    yang sudah berteks/aria-label tidak disentuh. */
 Array.prototype.forEach.call(
  root.querySelectorAll('button,a'),function(el){
   if(el.getAttribute('aria-label')||el.getAttribute('aria-labelledby'))return;
   var text=(el.textContent||'').replace(/\s+/g,' ').trim();
   var title=(el.getAttribute('title')||'').replace(/\s+/g,' ').trim();
   if(title&&(!text||text.length<=2))el.setAttribute('aria-label',title);
   else if(/^[\u00d7\u2715\u2716xX]$/.test(text))
     el.setAttribute('aria-label','Tutup');
  });
}
function fixImages(root){
 if(!root.querySelectorAll)return;
 Array.prototype.forEach.call(root.querySelectorAll('img:not([alt])'),function(img){
  var host=img.closest?img.closest('a,button'):null;
  var alt=img.getAttribute('title')||
   (host&&(host.getAttribute('aria-label')||host.getAttribute('title')))||'';
  img.setAttribute('alt',String(alt).replace(/\s+/g,' ').trim());
 });
}
function fixHiddenChecks(root){
 if(!root.querySelectorAll)return;
 var found=false;
 Array.prototype.forEach.call(root.querySelectorAll(
  'label input[type="checkbox"],label input[type="radio"]'),function(el){
  if(el.classList.contains('gobes-a11y-check'))return;
  var cs=window.getComputedStyle?getComputedStyle(el):null;
  if(cs&&cs.display==='none'){
   el.classList.add('gobes-a11y-check');
   var label=el.closest('label');
   if(label)label.classList.add('gobes-a11y-toggle');
   found=true;
  }
 });
 if(found&&!document.getElementById('gobes-a11y-style')){
  var st=document.createElement('style');st.id='gobes-a11y-style';
  st.textContent='.gobes-a11y-toggle{position:relative}'+
   '.gobes-a11y-check{position:absolute!important;opacity:0!important;'+
   'width:1px!important;height:1px!important;margin:0!important;display:block!important}'+
   '.gobes-a11y-toggle:focus-within{outline:3px solid currentColor;outline-offset:2px}';
  (document.head||document.documentElement).appendChild(st);
 }
}
/* Audit31 tampilan: div-klik bisa keyboard sistemik. Elemen
   non-native ber-onclick / data-dash-action (kartu statistik,
   lonceng notifikasi, nav bawah pelanggan, orb+chip Cindy,
   hasil cari peta, kartu filter) jadi tabindex=0 role=button,
   Enter/Spasi = klik. Overlay latar modal/sidebar dikecualikan
   (tutup lewat tombol/Escape), tab role=tab punya panahnya
   sendiri. Node dinamis ikut lewat scan() MutationObserver. */
function fixClickables(root){
 if(!root.querySelectorAll)return;
 var list=Array.prototype.slice.call(
  root.querySelectorAll('[onclick],[data-dash-action]'));
 if(root.matches&&root.matches('[onclick],[data-dash-action]'))list.unshift(root);
 list.forEach(function(el){
  var tag=el.tagName;
  if(tag==='A'||tag==='BUTTON'||tag==='INPUT'||tag==='SELECT'||
     tag==='TEXTAREA'||tag==='LABEL'||tag==='SUMMARY')return;
  if(el.classList&&(el.classList.contains('sidebar-overlay')||
     el.classList.contains('modal-overlay')||
     el.classList.contains('mo')))return;
  if(el.getAttribute('role')==='tab')return;
  if(el.hasAttribute('data-gobes-kbd'))return;
  el.setAttribute('data-gobes-kbd','1');
  if(!el.hasAttribute('tabindex'))el.setAttribute('tabindex','0');
  if(!el.getAttribute('role'))el.setAttribute('role','button');
  if(!el.getAttribute('aria-label')&&el.title){
   el.setAttribute('aria-label',el.title);
  }
 });
 if(document.getElementById&&!document.getElementById('gobes-kbd-style')){
  var st=document.createElement('style');st.id='gobes-kbd-style';
  st.textContent='[data-gobes-kbd]:focus-visible{outline:3px solid currentColor;outline-offset:2px}';
  (document.head||document.documentElement).appendChild(st);
 }
}
document.addEventListener('keydown',function(e){
 if(e.key!=='Enter'&&e.key!==' ')return;
 var el=e.target&&e.target.closest?
  e.target.closest('[data-gobes-kbd]'):null;
 if(!el)return;
 if(e.target!==el&&/^(INPUT|SELECT|TEXTAREA|BUTTON|A)$/
    .test(e.target.tagName||''))return;
 e.preventDefault();el.click();
});
function prepareModal(m){
 if(!m.getAttribute('role'))m.setAttribute('role','dialog');
 if(!m.getAttribute('aria-modal'))m.setAttribute('aria-modal','true');
 if(!m.hasAttribute('tabindex'))m.setAttribute('tabindex','-1');
 if(!m.getAttribute('aria-label')&&!m.getAttribute('aria-labelledby')){
  /* Audit35 R2: judul modal admin adalah .mh .mt (72 judul),
     bukan h1-h6; cari itu dulu agar label dialog = judul nyata. */
  var head=m.querySelector('.mh .mt,.mt,.modal-title,.mh h1,.mh h2,.mh h3,.mh h4,'+
   '.modal-header h1,.modal-header h2,.modal-header h3,.modal-header h4,'+
   '.modal-header h5,.modal-header h6,h1,h2,h3,h4,h5,h6');
  var text=head?head.textContent.replace(/\s+/g,' ').trim().slice(0,80):'';
  if(head&&text){
   /* aria-labelledby (bukan salinan aria-label): judul yang
      berubah Tambah->Edit ikut terbaca pembaca layar. */
   if(!head.id){
    var taken;
    do{head.id='gobes-modal-title-'+(prepareModal.seq=(prepareModal.seq||0)+1);
     taken=document.getElementById?document.getElementById(head.id):null;}
    while(taken&&taken!==head);
   }
   m.setAttribute('aria-labelledby',head.id);
  }
  else m.setAttribute('aria-label',text||'Dialog');
 }
}
/* Audit37 R4: kontainer tersembunyi di dalam modal (tab pane /
   details tertutup / display:none pada induk) dulu tetap masuk
   daftar fokus karena hanya gaya elemen itu sendiri yang dicek,
   dan modal "teratas" dipilih dari urutan DOM, bukan tumpukan
   tampil (z-index). Sekarang: terlihat = seluruh leluhur sampai
   modal terlihat; teratas = z-index tertinggi (seri = DOM
   terakhir); tumpukan modal mengingat fokus kembali per modal. */
function elementVisible(el,stopAt){
 var node=el,child=null;
 while(node&&node!==stopAt){
  if(node.hidden)return false;
  if(node.hasAttribute&&node.hasAttribute('inert'))return false;
  /* Audit38 R4: aria-hidden + details tertutup (selain
     summary-nya) bukan tempat fokus yang sah. */
  if(node.getAttribute&&node.getAttribute('aria-hidden')==='true')return false;
  if(child&&node.tagName==='DETAILS'&&!node.open&&
     child.tagName!=='SUMMARY')return false;
  var cs=window.getComputedStyle?getComputedStyle(node):null;
  if(cs&&(cs.display==='none'||cs.visibility==='hidden'||
     cs.visibility==='collapse'))return false;
  child=node;node=node.parentElement;
 }
 return true;
}
function fieldsetDisabled(el){
 var fs=el.closest?el.closest('fieldset[disabled]'):null;
 if(!fs)return false;
 var legend=fs.querySelector(':scope > legend');
 return !(legend&&legend.contains(el));
}
function modalVisible(m){
 if(!m||!document.contains(m))return false;
 if(!elementVisible(m,null))return false;
 return !!(m.offsetWidth||m.offsetHeight||m.getClientRects().length);
}
function focusables(m){
 return Array.prototype.filter.call(m.querySelectorAll(
  'input:not([type="hidden"]),select,textarea,button,a[href],summary,'+
  '[contenteditable]:not([contenteditable="false"]),iframe,[tabindex]'),
  function(el){
   var ti=el.getAttribute('tabindex');
   if(el.disabled||fieldsetDisabled(el)||
      (ti!==null&&parseInt(ti,10)<0))return false;
   if(!elementVisible(el,m))return false;
   return !!(el.offsetWidth||el.offsetHeight||el.getClientRects().length);
  });
}
var modalStack=[];
function topModal(){
 var visible=Array.prototype.filter.call(
  document.querySelectorAll(MODAL_SEL),modalVisible);
 visible.sort(function(a,b){
  var za=parseInt(window.getComputedStyle?getComputedStyle(a).zIndex:'',10)||0;
  var zb=parseInt(window.getComputedStyle?getComputedStyle(b).zIndex:'',10)||0;
  if(za!==zb)return za-zb;
  return (a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)?-1:1;
 });
 return visible.length?visible[visible.length-1]:null;
}
function trackModals(){
 var top=topModal(),pendingReturn=null;
 /* Modal yang sudah tertutup keluar tumpukan; fokus kembali ke
    elemen pembukanya bila tidak ada modal lain di atasnya. */
 for(var i=modalStack.length-1;i>=0;i--){
  if(!modalVisible(modalStack[i].modal)){
   var closed=modalStack.splice(i,1)[0];
   if(openModal===closed.modal)openModal=null;
   if(top&&closed.returnFocus&&top.contains(closed.returnFocus))
    pendingReturn=closed.returnFocus;
   if(!top&&closed.returnFocus&&document.contains(closed.returnFocus)&&
      closed.returnFocus.focus&&
      (!document.activeElement||document.activeElement===document.body||
       !modalVisible(closed.modal))){
    try{closed.returnFocus.focus();}catch(e){}
   }
  }
 }
 if(!top){openModal=null;lastFocus=null;return;}
 if(top===openModal)return;
 var known=false;
 modalStack.forEach(function(entry){if(entry.modal===top)known=true;});
 if(!known){
  var back=(document.activeElement&&!top.contains(document.activeElement))
   ?document.activeElement:null;
  modalStack.push({modal:top,returnFocus:back});
  if(!lastFocus)lastFocus=back;
 }
 openModal=top;prepareModal(top);
 if(!top.contains(document.activeElement)||pendingReturn){
  var list=focusables(top);
  var auto=top.querySelector('[autofocus]');
  /* Modal atas tertutup: fokus ke tombol pembukanya di modal
     bawah, bukan melompat ke elemen pertama modal bawah. */
  var target=(pendingReturn&&list.indexOf(pendingReturn)!==-1)
   ?pendingReturn
   :((auto&&list.indexOf(auto)!==-1)?auto:(list[0]||top));
  try{target.focus();}catch(e){}
 }
}
function scan(root){
 if(!root||root.nodeType!==1&&root!==document)return;
 bindLabels(root);labelControls(root);fixImages(root);fixHiddenChecks(root);
 fixClickables(root);
 if(root.querySelectorAll)Array.prototype.forEach.call(
  root.querySelectorAll(MODAL_SEL),prepareModal);
 if(root.matches&&root.matches(MODAL_SEL))prepareModal(root);
 trackModals();
}
function init(){scan(document);}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);
else init();
if(window.MutationObserver){
 var queued=false,pending=[],scanTimer=null;
 function scanSoon(root){
  if(pending.indexOf(root)<0)pending.push(root);
  if(scanTimer)return;
  scanTimer=setTimeout(function(){
   scanTimer=null;var roots=pending;pending=[];
   roots.forEach(scan);
  },200);
 }
 new MutationObserver(function(records){
  var modalTouched=false;
  records.forEach(function(r){
   if(r.type==='attributes'){
    /* Audit38 R4: hidden/inert/open/aria-hidden/disabled di
       modal, leluhurnya, atau isinya ikut menentukan fokus. */
    var t=r.target;
    if(t.matches&&(t.matches(MODAL_SEL)||
       (t.closest&&t.closest(MODAL_SEL))||
       (t.querySelector&&t.querySelector(MODAL_SEL))))
     modalTouched=true;
    return;
   }
   Array.prototype.forEach.call(r.addedNodes,function(node){
    if(node.nodeType===1)scanSoon(node.parentElement||node);
   });
   Array.prototype.forEach.call(r.removedNodes,function(node){
    if(node.nodeType===1&&(node.matches&&node.matches(MODAL_SEL)||
       node.querySelector&&node.querySelector(MODAL_SEL)))
     modalTouched=true;
   });
  });
  if(modalTouched&&!queued){
   queued=true;
   setTimeout(function(){queued=false;trackModals();},0);
  }
 }).observe(document.documentElement,{
  childList:true,subtree:true,attributes:true,
  attributeFilter:['class','style','hidden','inert','open',
   'aria-hidden','disabled']});
}
document.addEventListener('keydown',function(e){
 /* Audit38 R4: Escape yang sudah ditangani komponen lain /
    komposisi IME bukan perintah tutup modal. */
 if(e.defaultPrevented||e.isComposing)return;
 /* Selalu modal teratas saat ini, bukan catatan lama. */
 var currentTop=topModal();
 if(currentTop!==openModal)trackModals();
 if(!openModal||!modalVisible(openModal))return;
 /* Palet Ctrl+K / bantuan cepat di atas modal: Escape/Tab miliknya. */
 if(document.querySelector('.gobes-palette.open,#gobes-quick-help'))return;
 if(e.key==='Escape'){
  if(openModal.getAttribute('data-bs-keyboard')==='false'||
     openModal.getAttribute('data-keyboard')==='false')return;
  e.preventDefault();
  /* Tombol tutup yang benar-benar terlihat+aktif, bukan yang
     pertama di DOM tetapi tersembunyi/disabled di tab lain. */
  var close=null;
  Array.prototype.forEach.call(openModal.querySelectorAll(
   '[data-bs-dismiss="modal"],.btn-close,[aria-label="Tutup"],'+
   '[aria-label="Close"],.close'),function(el){
   if(!close&&!el.disabled&&!fieldsetDisabled(el)&&
      elementVisible(el,openModal)&&
      (el.offsetWidth||el.offsetHeight||el.getClientRects().length))
    close=el;
  });
  if(close){close.click();return;}
  openModal.classList.remove('show','open','active');
  if(openModal.style&&openModal.style.display)openModal.style.display='none';
  trackModals();
 }else if(e.key==='Tab'){
  var list=focusables(openModal);
  if(!list.length){e.preventDefault();openModal.focus();return;}
  var first=list[0],last=list[list.length-1];
  if(e.shiftKey&&document.activeElement===first){
   e.preventDefault();last.focus();
  }else if(!e.shiftKey&&document.activeElement===last){
   e.preventDefault();first.focus();
  }else if(!openModal.contains(document.activeElement)){
   e.preventDefault();first.focus();
  }
 }
});

/* Audit33: alert error/peringatan tidak hilang sendiri; beri tombol
   tutup + petakan nama field mentah server ke Bahasa Indonesia. */
function initGobesAlerts(){
 var map=[[/\bconfirm_used\s*=\s*1\b/gi,'konfirmasi voucher terpakai'],[/\bconfirm_used\b(?!\s*=)/gi,'konfirmasi voucher terpakai'],[/\bdefault_gateway\b/gi,'gerbang pembayaran utama'],[/\bqris_static_payload\b/gi,'payload QRIS statis'],[/\bprice_override_reason\b/gi,'alasan perubahan harga'],[/\bexpired_at_reason\b/gi,'alasan perubahan tanggal kedaluwarsa'],[/\bconfirm_money_settings\s*=\s*1\b/gi,'centang konfirmasi pengaturan pembayaran'],[/\bconfirm_money_settings\b(?!\s*=)/gi,'centang konfirmasi pengaturan pembayaran'],[/\bhourly_report_enabled\b/gi,'saklar report tiap 1 jam']];
 document.querySelectorAll('.alert').forEach(function(a){
  var walker=document.createTreeWalker(a,NodeFilter.SHOW_TEXT);var nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
  nodes.forEach(function(n){var v=n.nodeValue;map.forEach(function(m){v=v.replace(m[0],m[1]);});n.nodeValue=v;});
  if(!a.querySelector('.gobes-alert-close,[data-bs-dismiss="alert"],.btn-close')&&!a.classList.contains('alert-permanent')){
   var b=document.createElement('button');b.type='button';b.className='gobes-alert-close';b.setAttribute('aria-label','Tutup pesan');b.textContent='\u00d7';
   b.addEventListener('click',function(){a.style.display='none';});a.appendChild(b);
  }
 });
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initGobesAlerts);else initGobesAlerts();
})();

/* Pemilih berkas Bahasa Indonesia: tombol bawaan browser berbunyi
   "Choose File / No file chosen" mengikuti bahasa browser, tidak
   bisa diganti CSS. Input berkas yang terlihat dibungkus tombol
   "Pilih Berkas" + nama berkas; input asli tetap di form (nama,
   accept, required, kiriman tidak berubah). Input tersembunyi
   (foto absensi berkamera sendiri) tidak disentuh. */
(function(){
'use strict';
function enhance(input){
 if(!input||input.dataset.gobesFilepick==='1')return;
 if(input.getAttribute('data-gobes-filepick')==='off')return;
 var cs=window.getComputedStyle?getComputedStyle(input):null;
 if(cs&&(cs.display==='none'||cs.visibility==='hidden'))return;
 if(input.type!=='file')return;
 input.dataset.gobesFilepick='1';
 var wrap=document.createElement('span');wrap.className='gobes-filepick';
 var btn=document.createElement('button');btn.type='button';
 btn.className='btn btn-g gobes-filepick-btn';btn.textContent='Pilih Berkas';
 var name=document.createElement('span');name.className='gobes-filepick-name';
 name.id='gobes-filepick-'+Math.random().toString(36).slice(2,9);
 btn.setAttribute('aria-describedby',name.id);
 input.parentNode.insertBefore(wrap,input);
 wrap.appendChild(btn);wrap.appendChild(name);wrap.appendChild(input);
 function sync(){
  var files=input.files;
  name.classList.remove('is-empty');
  if(!files||!files.length){name.textContent='Belum ada berkas dipilih';return;}
  name.textContent=files.length===1?files[0].name:(files.length+' berkas dipilih');
 }
 btn.addEventListener('click',function(ev){ev.preventDefault();ev.stopPropagation();input.click();});
 input.addEventListener('change',sync);
 input.addEventListener('focus',function(){btn.focus();});
 var form=input.form;
 if(form&&!form.dataset.gobesFilepickGuard){
  form.dataset.gobesFilepickGuard='1';
  form.addEventListener('submit',function(ev){
   var bad=null;
   form.querySelectorAll('input[type="file"][data-gobes-filepick="1"][required]')
    .forEach(function(f){if(!bad&&(!f.files||!f.files.length))bad=f;});
   if(!bad)return;
   /* Input asli tersembunyi visual: validasi bawaan tidak bisa
      difokuskan browser, jadi tahan kirim + tunjuk tombolnya. */
   ev.preventDefault();ev.stopPropagation();
   var w=bad.closest('.gobes-filepick');
   var n=w?w.querySelector('.gobes-filepick-name'):null;
   var b=w?w.querySelector('.gobes-filepick-btn'):null;
   if(n){n.textContent='Pilih berkas dulu sebelum melanjutkan';n.classList.add('is-empty');}
   if(b)b.focus();
  },true);
 }
 sync();
}
function initAll(root){
 (root||document).querySelectorAll('input[type="file"]').forEach(enhance);
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){initAll();});
else initAll();
new MutationObserver(function(muts){
 muts.forEach(function(m){
  m.addedNodes.forEach(function(n){
   if(n.nodeType!==1)return;
   if(n.matches&&n.matches('input[type="file"]'))enhance(n);
   else if(n.querySelectorAll)initAll(n);
  });
 });
}).observe(document.documentElement,{childList:true,subtree:true});
window.gobesInitFilepick=initAll;
})();
