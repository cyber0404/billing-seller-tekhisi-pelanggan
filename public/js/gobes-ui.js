(function(){
'use strict';
var THEMES=['light','dim','dark'],LABELS={light:'Terang',dim:'Redup',dark:'Gelap'};
var PALETTES=[['gobes','Gobes Biru','#38bdf8'],['samudra','Samudra','#2dd4bf'],['daun','Daun','#4ade80'],['senja','Senja','#fb923c'],['anggur','Anggur','#c084fc']];
function get(k,d){try{return localStorage.getItem(k)||d}catch(e){return d}}
function set(k,v){try{localStorage.setItem(k,v)}catch(e){}}
function applyTheme(t){if(THEMES.indexOf(t)<0)t='dim';document.documentElement.dataset.theme=t;document.documentElement.classList.toggle('light-theme',t==='light');if(document.body)document.body.classList.toggle('light-theme',t==='light');set('app-theme',t);document.querySelectorAll('.gobes-theme-label').forEach(function(e){e.textContent=LABELS[t]});document.querySelectorAll('.theme-toggle-btn').forEach(function(b){b.title='Tema: '+LABELS[t]+' (pencet ganti)'});var i=document.querySelector('.theme-toggle-icon');if(i)i.className='bi '+(t==='light'?'bi-sun-fill':t==='dim'?'bi-cloud-moon-fill':'bi-moon-stars-fill')+' theme-toggle-icon';}
function applyPalette(p){if(!PALETTES.some(function(x){return x[0]===p}))p='gobes';document.documentElement.dataset.palette=p;set('gobes-palette',p);document.querySelectorAll('.gobes-swatch').forEach(function(b){b.setAttribute('aria-pressed',b.dataset.palette===p?'true':'false')});}
function applyDock(on){document.documentElement.classList.toggle('gobes-dock',!!on);set('gobes-dock',on?'1':'0');document.querySelectorAll('.gobes-dock-btn').forEach(function(b){b.setAttribute('aria-pressed',on?'true':'false')});}
window.toggleAppTheme=function(){var c=document.documentElement.dataset.theme||'dim';applyTheme(THEMES[(THEMES.indexOf(c)+1)%THEMES.length]);};
window.gobesSetPalette=applyPalette;
window.gobesToggleDock=function(){applyDock(!document.documentElement.classList.contains('gobes-dock'));};
/* Ctrl+K */
var box,list,input,items=[],sel=0;
function menuItems(){var seen={},out=[];document.querySelectorAll('.sb-item[href]').forEach(function(a){var label=(a.textContent||'').replace(/\s+/g,' ').trim();var href=a.getAttribute('href');if(!label||!href||href==='#'||seen[href+label])return;seen[href+label]=1;out.push({label:label,href:href,icon:(a.querySelector('i')||{}).className||'bi bi-grid'});});
 out.push({label:'Ganti tema Terang / Redup / Gelap',action:function(){window.toggleAppTheme()},icon:'bi bi-palette'});
 out.push({label:'Sidebar dock / lebar',action:function(){window.gobesToggleDock()},icon:'bi bi-layout-sidebar'});
 PALETTES.forEach(function(p){out.push({label:'Palet '+p[1],action:function(){applyPalette(p[0])},icon:'bi bi-droplet-fill'});});return out;}
function render(q){q=(q||'').toLowerCase();items=menuItems().filter(function(x){return x.label.toLowerCase().indexOf(q)>=0});sel=0;list.innerHTML=items.length?'':'<div class="gobes-palette-empty">Menu tidak ditemukan</div>';items.forEach(function(x,i){var b=document.createElement('button');b.type='button';b.className='gobes-palette-item'+(i===0?' sel':'');b.innerHTML='<i></i><span></span>';b.querySelector('i').className=x.icon;b.querySelector('span').textContent=x.label;b.onclick=function(){choose(i)};list.appendChild(b);});}
function choose(i){var x=items[i];if(!x)return;closePalette();if(x.action)x.action();else location.href=x.href;}
function move(d){if(!items.length)return;sel=(sel+d+items.length)%items.length;list.querySelectorAll('.gobes-palette-item').forEach(function(e,i){e.classList.toggle('sel',i===sel);if(i===sel)e.scrollIntoView({block:'nearest'});});}
function openPalette(){if(!box)return;box.classList.add('open');input.value='';render('');setTimeout(function(){input.focus()},30);}
function closePalette(){if(box)box.classList.remove('open');}
window.gobesOpenPalette=openPalette;
document.addEventListener('DOMContentLoaded',function(){
 applyTheme(get('app-theme','dim'));applyPalette(get('gobes-palette','gobes'));applyDock(get('gobes-dock','0')==='1');
 document.querySelectorAll('.sb-item').forEach(function(a){var s=a.querySelector('span');if(s&&!a.title)a.title=s.textContent.trim();});
 box=document.createElement('div');box.className='gobes-palette';box.setAttribute('role','dialog');box.setAttribute('aria-label','Cari menu');
 box.innerHTML='<div class="gobes-palette-box"><input type="search" placeholder="Cari menu GobesNet…" aria-label="Cari menu"><div class="gobes-palette-list"></div></div>';
 document.body.appendChild(box);input=box.querySelector('input');list=box.querySelector('.gobes-palette-list');
 input.addEventListener('input',function(){render(input.value)});
 box.addEventListener('click',function(e){if(e.target===box)closePalette();});
});
document.addEventListener('keydown',function(e){
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();box&&box.classList.contains('open')?closePalette():openPalette();}
 else if(box&&box.classList.contains('open')){if(e.key==='Escape')closePalette();else if(e.key==='ArrowDown'){e.preventDefault();move(1)}else if(e.key==='ArrowUp'){e.preventDefault();move(-1)}else if(e.key==='Enter'){e.preventDefault();choose(sel)}}
});
})();
