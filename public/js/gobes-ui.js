(function(){
'use strict';
var THEMES=['light','dim','dark'],LABELS={light:'Terang',dim:'Redup',dark:'Gelap'};
var PALETTES=[['gobes','Gobes Biru','#38bdf8'],['samudra','Samudra','#2dd4bf'],['daun','Daun','#4ade80'],['senja','Senja','#fb923c'],['anggur','Anggur','#c084fc']];
function get(k,d){try{return localStorage.getItem(k)||d}catch(e){return d}}
function set(k,v){try{localStorage.setItem(k,v)}catch(e){}}
function applyTheme(t){if(THEMES.indexOf(t)<0)t='dim';document.documentElement.dataset.theme=t;document.documentElement.classList.toggle('light-theme',t==='light');if(document.body)document.body.classList.toggle('light-theme',t==='light');set('app-theme',t);document.querySelectorAll('.gobes-theme-label').forEach(function(e){e.textContent=LABELS[t]});document.querySelectorAll('.theme-toggle-btn').forEach(function(b){b.title='Tema: '+LABELS[t]+' (pencet ganti)'});var i=document.querySelector('.theme-toggle-icon');if(i)i.className='bi '+(t==='light'?'bi-sun-fill':t==='dim'?'bi-cloud-moon-fill':'bi-moon-stars-fill')+' theme-toggle-icon';}
function applyPalette(p){if(!PALETTES.some(function(x){return x[0]===p}))p='gobes';document.documentElement.dataset.palette=p;set('gobes-palette',p);document.querySelectorAll('.gobes-swatch').forEach(function(b){b.setAttribute('aria-pressed',b.dataset.palette===p?'true':'false')});}
function applyDock(on){document.documentElement.classList.toggle('gobes-dock',!!on);set('gobes-dock-v2',on?'1':'0');try{localStorage.removeItem('gobes-dock')}catch(e){};document.querySelectorAll('.gobes-dock-btn').forEach(function(b){b.setAttribute('aria-pressed',on?'true':'false')});}
window.toggleAppTheme=function(){var c=document.documentElement.dataset.theme||'dim';applyTheme(THEMES[(THEMES.indexOf(c)+1)%THEMES.length]);};
window.gobesSetPalette=applyPalette;
window.gobesToggleDock=function(){applyDock(!document.documentElement.classList.contains('gobes-dock'));};
/* Ctrl+K — gaya dialog dibawa JS sendiri: tidak bergantung admin.css/cache lama */
var box,list,input,items=[],sel=0,lastFocus=null;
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
 '.gobes-palette-empty{padding:28px 18px!important;text-align:center!important;color:var(--muted,#9fb0c3)!important;font-size:15px!important}',
 '.gobes-palette-foot{flex:0 0 auto!important;display:flex!important;flex-wrap:wrap!important;gap:14px!important;padding:10px 16px!important;border-top:1px solid var(--border,rgba(191,219,254,.18))!important;color:var(--muted,#9fb0c3)!important;font-size:12px!important}',
 '@media(max-width:640px){.gobes-palette{padding:14px 10px!important;align-items:flex-start!important}.gobes-palette-box{max-height:calc(100dvh - 28px)!important;border-radius:16px!important}.gobes-palette input{font-size:16px!important;padding:16px 2px!important}.gobes-palette-item{min-height:54px!important}.gobes-palette-foot{display:none!important}}',
 '@media(prefers-reduced-motion:reduce){.gobes-palette *{transition:none!important;animation:none!important}}'
 ].join('\n');
 document.head.appendChild(st);
}
function cleanIcon(c){var m=String(c||'').match(/\bbi-[a-z0-9-]+\b/i);return 'bi '+(m?m[0]:'bi-grid');}
function menuItems(){var seen={},out=[];document.querySelectorAll('.sb-item[href]').forEach(function(a){var span=a.querySelector('span:not(.sb-locked-badge)');var label=((span?span.textContent:a.textContent)||'').replace(/\s+/g,' ').trim();var href=a.getAttribute('href');var locked=a.classList.contains('locked')||a.getAttribute('data-locked')==='1'||/showLockedMenuNotice/.test(a.getAttribute('onclick')||'');if(!label||!href||href==='#'||locked||a.classList.contains('logout')||/logout/i.test(href)||seen[href+'|'+label])return;seen[href+'|'+label]=1;out.push({label:label,href:href,target:a.getAttribute('target')||'',icon:cleanIcon((a.querySelector('i')||{}).className)});});
 out.push({label:'Ganti tema Terang / Redup / Gelap',action:function(){window.toggleAppTheme()},icon:'bi bi-palette'});
 out.push({label:'Sidebar mode ikon / lebar',action:function(){window.gobesToggleDock()},icon:'bi bi-layout-sidebar'});
 PALETTES.forEach(function(p){out.push({label:'Palet '+p[1],action:function(){applyPalette(p[0])},icon:'bi bi-droplet-fill'});});return out;}
function render(q){q=(q||'').trim().toLowerCase();items=menuItems().filter(function(x){return x.label.toLowerCase().indexOf(q)>=0});sel=0;list.innerHTML=items.length?'':'<div class="gobes-palette-empty">Menu tidak ditemukan</div>';items.forEach(function(x,i){var b=document.createElement('button');b.type='button';b.className='gobes-palette-item'+(i===0?' sel':'');b.setAttribute('role','option');b.setAttribute('aria-selected',i===0?'true':'false');b.innerHTML='<span class="gobes-palette-icon"><i></i></span><span class="gobes-palette-label"></span>';b.querySelector('i').className=x.icon;b.querySelector('.gobes-palette-label').textContent=x.label;b.addEventListener('mouseenter',function(){sel=i;paintSel();});b.onclick=function(){choose(i)};list.appendChild(b);});}
function paintSel(){list.querySelectorAll('.gobes-palette-item').forEach(function(e,i){e.classList.toggle('sel',i===sel);e.setAttribute('aria-selected',i===sel?'true':'false');if(i===sel)e.scrollIntoView({block:'nearest'});});}
function choose(i){var x=items[i];if(!x)return;closePalette();if(x.action)x.action();else if(x.target==='_blank')window.open(x.href,'_blank','noopener');else location.href=x.href;}
function move(d){if(!items.length)return;sel=(sel+d+items.length)%items.length;paintSel();}
function openPalette(){if(!box)return;injectPaletteStyle();lastFocus=document.activeElement;box.classList.add('open');document.documentElement.style.overflow='hidden';input.value='';render('');setTimeout(function(){input.focus()},30);}
function closePalette(){if(!box||!box.classList.contains('open'))return;box.classList.remove('open');document.documentElement.style.overflow='';if(lastFocus&&lastFocus.focus)lastFocus.focus();}
window.gobesOpenPalette=openPalette;
document.addEventListener('DOMContentLoaded',function(){
 applyTheme(get('app-theme','dim'));applyPalette(get('gobes-palette','gobes'));applyDock(get('gobes-dock-v2','0')==='1');
 document.querySelectorAll('.sb-item').forEach(function(a){var s=a.querySelector('span');if(s&&!a.title)a.title=s.textContent.trim();});
 injectPaletteStyle();
 box=document.createElement('div');box.className='gobes-palette';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-label','Cari menu');
 box.innerHTML='<div class="gobes-palette-box"><div class="gobes-palette-head"><i class="bi bi-search" aria-hidden="true"></i><input type="search" placeholder="Cari menu GobesNet…" aria-label="Cari menu" autocomplete="off"><button type="button" class="gobes-palette-close" aria-label="Tutup">Esc</button></div><div class="gobes-palette-list" role="listbox" aria-label="Daftar menu"></div><div class="gobes-palette-foot"><span>↑↓ pilih</span><span>Enter buka</span><span>Esc tutup</span></div></div>';
 document.body.appendChild(box);input=box.querySelector('input');list=box.querySelector('.gobes-palette-list');
 input.addEventListener('input',function(){render(input.value)});
 box.querySelector('.gobes-palette-close').addEventListener('click',closePalette);
 box.addEventListener('click',function(e){if(e.target===box)closePalette();});
});
document.addEventListener('keydown',function(e){
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();box&&box.classList.contains('open')?closePalette():openPalette();}
 else if(box&&box.classList.contains('open')){if(e.key==='Escape')closePalette();else if(e.key==='ArrowDown'){e.preventDefault();move(1)}else if(e.key==='ArrowUp'){e.preventDefault();move(-1)}else if(e.key==='Enter'){e.preventDefault();choose(sel)}}
});
})();
