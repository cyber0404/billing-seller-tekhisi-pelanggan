'use strict';
// Template cetak voucher Mikhmon kiriman Imam, diterjemahkan PHP -> HTML.
// Ukuran Imam: A4 potret muat 32 voucher (4 kolom x 8 baris).
// Margin 5mm -> area 200x287mm; kartu 49,25x35mm + jarak 1mm
// (4x49,25+3=200, 8x35+7=287), jadi tepat satu lembar per 32.
// Warna cetak per profil Imam (30 Des 2026). Jangkar HTML Mikhmon
// asli dipertahankan: Rp2.500 hitam, Rp3.500 ungu. Pemetaan harga
// lama membuat Rp3.500=Rp5.000 ungu dan Rp8.000/Rp18.000/Rp50.000
// sama-sama pink, jadi profil sekarang dibedakan tegas:
// 7-Jam hitam, 13-Jam ungu, 1-Hari biru, 2-Hari hijau,
// 7-Hari merah, 30-Hari coklat emas. Semua kontras >=4,5 di putih
// dan untuk teks putih footer. Harga lama Mikhmon (6000 emas,
// 15000 biru terang, 45000 ungu tua, lain pink) tetap dikenali
// bila hanya harga yang terbaca.
const PROFILE_PRINT_COLORS={
 '7jam':'#000000','13jam':'#800080','1hari':'#0B4FA2',
 '2hari':'#137333','7hari':'#B42318','30hari':'#8A5A00'
};
const PRICE_PRINT_COLORS={
 2500:'#000000',3500:'#800080',5000:'#0B4FA2',8000:'#137333',
 18000:'#B42318',50000:'#8A5A00',
 6000:'#8A6D00',15000:'#1433FD',45000:'#663399'
};
// Profil baru/asing: warna cadangan stabil dari sidik nama+validity+
// harga (bukan acak tiap cetak), dipilih di luar warna profil Imam.
const FALLBACK_PRINT_COLORS=['#0F766E','#9D174D','#5B21B6','#374151','#155E75','#4D7C0F'];
function normalizeProfileKey(name){return String(name||'').toLowerCase().replace(/[^a-z0-9]/g,'');}
function colorForPrice(price){return PRICE_PRINT_COLORS[Number(price||0)]||'#C2185B';}
function colorForVoucherProfile(batch){
 const b=batch||{};
 const nameKey=normalizeProfileKey(b.profile_name||b.profileName||b.profile||'');
 if(PROFILE_PRINT_COLORS[nameKey])return PROFILE_PRINT_COLORS[nameKey];
 const validity=String(b.validity||'').trim().toLowerCase();
 const price=Number(b.price||0);
 const pair={'7h|2500':'#000000','13h|3500':'#800080','1d|5000':'#0B4FA2','2d|8000':'#137333','7d|18000':'#B42318','4w|50000':'#8A5A00','30d|50000':'#8A5A00'};
 if(pair[validity+'|'+price])return pair[validity+'|'+price];
 if(PRICE_PRINT_COLORS[price])return PRICE_PRINT_COLORS[price];
 if(!nameKey&&!validity)return colorForPrice(price);
 const seed=nameKey+'|'+validity+'|'+price;
 let hash=0;for(let i=0;i<seed.length;i++)hash=((hash*31)+seed.charCodeAt(i))>>>0;
 return FALLBACK_PRINT_COLORS[hash%FALLBACK_PRINT_COLORS.length];
}
// Font kode mengecil mengikuti panjang agar 12-16 karakter tidak
// terpotong di kolom kiri 30mm; geometri kartu tidak berubah.
// Perkiraan lebar Arial tebal 0,68em/karakter + letter-spacing.
function mksCodeFont(len){
 const n=Math.max(1,Number(len)||1);
 const spacingMm=n<=10?0.4:n<=12?0.2:0.08;
 const availPx=30*96/25.4; // 30mm dalam px CSS
 const size=Math.min(14,Math.floor((availPx-(n-1)*spacingMm*96/25.4)/(n*0.68)*2)/2);
 return {size:Math.max(6,size),spacingMm};
}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function masaAktif(validity){const v=String(validity||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('MASA AKTIF : '+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'MASA AKTIF : '+n+' HARI';if(u==='h')return 'MASA AKTIF : '+n+' Jam';return 'MASA AKTIF : '+(Number(n)*7)+' HARI';}
function durasi(timelimit){const v=String(timelimit||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('Durasi:'+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'Durasi:'+n+' HARI';if(u==='h')return 'Durasi:'+n+'Jam';return 'Durasi:'+(Number(n)*7)+' HARI';}
function renderMikhmonPrint({vouchers=[],batch={},logo='/img/logo-voucher-gobesnet.svg?v=20261222b',qrByCode={},hotspotHost='',phone=''}={}){
 const csPhone=String(phone||'').trim()||'belum diatur';
 const color=colorForVoucherProfile(batch);
 const price='Rp '+Number(batch.price||0).toLocaleString('id-ID');
 const validity=masaAktif(batch.validity);
 const limit=(batch.timelimit&&String(batch.timelimit)!==String(batch.validity))?durasi(batch.timelimit):'';
 const cards=vouchers.map((v,i)=>{
  const same=String(v.code)===String(v.password);
  const codeFont=mksCodeFont(String(v.code??'').length);
  const memberLen=Math.max(String(v.code??'').length,String(v.password??'').length)+6; // 'User: '/'Pass: '
  const memberFont=mksCodeFont(memberLen);
  const cred=same?`<div class="mks-label">kode voucher</div><div class="mks-code" style="color:${color};font-size:${codeFont.size}px;letter-spacing:${codeFont.spacingMm}mm">${esc(v.code)}</div>`
   :`<div class="mks-label">member</div><div class="mks-member" style="color:${color};font-size:${Math.min(9.5,memberFont.size)}px;letter-spacing:${memberFont.spacingMm}mm">User: ${esc(v.code)}<br>Pass: ${esc(v.password)}</div>`;
  const qr=qrByCode[v.code]?`<img class="mks-qr" alt="QR" src="${qrByCode[v.code]}" style="border-color:${color}">`:'';
  return `<div class="mks-card">
<div class="mks-top"><div class="mks-logo-wrap"><img class="mks-logo" src="${esc(logo)}" alt="Logo Gobes Net"><div class="mks-tagline">we definitely can</div></div><div class="mks-price" style="color:${color}">${esc(price)}</div></div>
<div class="mks-mid"><div class="mks-left">${cred}<div class="mks-note">Simpan voucher sebelum masa aktif habis, Jika Voucher Hilang tidak ada garansi</div><div class="mks-comment">${esc(v.comment||batch.comment||'')}</div></div><div class="mks-right"><div class="mks-validity">${esc(validity)}${limit?'<br>'+esc(limit):''}${batch.datalimit?'<br>'+esc(batch.datalimit):''}</div>${qr}${hotspotHost?`<div class="mks-host">${esc(hotspotHost)}</div>`:''}</div></div>
<div class="mks-footer" style="background:${color}"><span><b>CS : ${esc(csPhone)}</b></span><span class="mks-credit">Created by Cyber 004</span><span>[${i+1}]</span></div>
</div>`;}).join('\n');
 return `<style>
@page{size:A4 portrait;margin:5mm}
*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}
body{margin:0;font-family:Arial,sans-serif;background:#fff}
.mks-wrap{display:grid;grid-template-columns:repeat(4,49.25mm);grid-auto-rows:35mm;gap:1mm;width:200mm;line-height:1}
.mks-card{width:49.25mm;height:35mm;border:.3mm solid #444;background:#fff;overflow:hidden;display:flex;flex-direction:column;break-inside:avoid;page-break-inside:avoid}
.mks-top{display:flex;align-items:flex-start;height:11mm;padding:.6mm 1.2mm 0}
.mks-logo-wrap{width:30mm;flex:none}
.mks-logo{display:block;width:28mm;height:6.4mm;object-fit:contain;object-position:left center}
.mks-tagline{margin:.5mm 0 0 8.6mm;line-height:1.1;font-size:6.5px;font-style:italic;font-weight:bold;letter-spacing:.35mm;color:#026E8F;white-space:nowrap}
.mks-price{flex:1;text-align:right;font-size:13px;font-weight:bold;padding-top:2.2mm;white-space:nowrap}
.mks-mid{flex:1;display:flex;min-height:0;padding:0 1.2mm}
.mks-left{width:30mm;flex:none;color:#555}
.mks-label{border-bottom:.2mm solid #666;text-align:center;font-weight:bold;font-size:7px;color:#444;line-height:1.25}
.mks-code{border-bottom:.2mm solid #666;text-align:center;font-weight:bold;font-size:14px;letter-spacing:.4mm;line-height:1.3;white-space:nowrap}
.mks-member{border-bottom:.2mm solid #666;text-align:center;font-weight:bold;font-size:9.5px;line-height:1.25}
.mks-note{text-align:center;color:#111;font-size:5.5px;font-weight:bold;line-height:1.25;padding:.7mm .4mm 0}
.mks-comment{text-align:center;color:#111;font-size:5.5px;font-weight:bold;line-height:1.25;padding:.5mm .4mm 0;overflow-wrap:anywhere;word-break:break-word}
.mks-right{flex:1;text-align:right;padding:.8mm 0 0 1.5mm}
.mks-validity{font-size:6px;font-weight:bold;color:#000;line-height:1.45;white-space:nowrap;margin-bottom:.8mm}
.mks-qr{width:9.5mm;height:9.5mm;border:.25mm solid;border-radius:.8mm;margin-top:.5mm}
.mks-host{font-size:5px;font-weight:bold;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:.5mm}
.mks-footer{height:4mm;color:#fff;font-size:6.5px;display:flex;align-items:center;justify-content:space-between;gap:1mm;padding:0 1.2mm;white-space:nowrap}
.mks-credit{font-size:5px}
</style><div class="mks-wrap">${cards}</div>`;
}
/**
 * Pembersih templat cetak voucher khusus (HTML admin yang dirender
 * mentah di halaman cetak). Allowlist tag/atribut, BUKAN blacklist:
 * script/svg/math/iframe/object/embed/form/base/meta/link/video/
 * audio/button/input/select/textarea/template/noscript dan sejenis
 * dibuang beserta isinya; event handler on* (berkutip maupun tanpa
 * kutip, mis. <svg onload=...> / <img onerror=...>) tidak pernah
 * lolos karena hanya atribut allowlist yang ditulis ulang;
 * URL javascript:/vbscript:/data:text/html (termasuk entity/control
 * char tersamar) dibuang. Yang sah untuk cetak MKS dipertahankan:
 * div/span/table/font/img (termasuk QR data:image/png), tautan
 * http/https/mailto/tel/relatif, class, dan CSS <style>/style
 * tanpa @import/expression/url berbahaya/position:fixed.
 */
const PRINT_ALLOWED_TAGS=new Set(['a','abbr','b','blockquote','br','caption','center','cite','code','col','colgroup','dd','div','dl','dt','em','font','h1','h2','h3','h4','h5','h6','hr','i','img','li','ol','p','pre','q','s','small','span','strong','sub','sup','table','tbody','td','tfoot','th','thead','tr','u','ul']);
const PRINT_DROP_CONTENT_TAGS=new Set(['script','svg','math','iframe','object','form','button','select','textarea','template','noscript','title','video','audio','canvas','dialog','details','summary','frame','frameset','applet','xmp','noembed','noframes','plaintext','listing','menu','search']);
const PRINT_DROP_VOID_TAGS=new Set(['meta','link','base','embed','input','source','track','area','keygen','param']);
const PRINT_VOID_TAGS=new Set(['br','hr','img','col']);
const PRINT_GLOBAL_ATTRS=new Set(['class','style','title','align','valign','width','height','bgcolor']);
const PRINT_TAG_ATTRS={
 a:new Set(['href','target']),img:new Set(['src','alt','border']),
 td:new Set(['colspan','rowspan','nowrap']),th:new Set(['colspan','rowspan','nowrap']),
 table:new Set(['border','cellpadding','cellspacing']),col:new Set(['span']),
 font:new Set(['color','size','face']),ol:new Set(['start','type']),
 li:new Set(['value','type']),blockquote:new Set(['cite']),q:new Set(['cite'])
};
function decodeHtmlEntities(s){
 return String(s||'')
  .replace(/&#x([0-9a-fA-F]+);?/g,(m,h)=>{const n=parseInt(h,16);return n>0&&n<=0x10ffff?String.fromCodePoint(n):'';})
  .replace(/&#(\d+);?/g,(m,d)=>{const n=parseInt(d,10);return n>0&&n<=0x10ffff?String.fromCodePoint(n):'';})
  .replace(/&Tab;/gi,'\t').replace(/&NewLine;/gi,'\n').replace(/&colon;/gi,':')
  .replace(/&quot;/gi,'"').replace(/&apos;/gi,"'").replace(/&lt;/gi,'<')
  .replace(/&gt;/gi,'>').replace(/&amp;/gi,'&');
}
function escAttr(s){return String(s??'').replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function escText(s){return String(s??'').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function safePrintUrl(raw,isImg){
 const decoded=decodeHtmlEntities(raw).trim();
 if(!decoded)return null;
 const compact=decoded.replace(/[\u0000-\u0020\u007f]/g,'');
 const scheme=compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
 if(!scheme)return decoded;
 const sc=scheme[1].toLowerCase();
 if(sc==='http'||sc==='https')return decoded;
 if(isImg&&sc==='data'&&/^data:image\/(png|jpeg|jpg|gif|webp)[;,]/i.test(compact))return decoded;
 if(!isImg&&(sc==='mailto'||sc==='tel'))return decoded;
 return null;
}
function decodeCssEscapes(css){
 return String(css||'')
  .replace(/\\([0-9a-fA-F]{1,6})\s?/g,(m,h)=>{const n=parseInt(h,16);return n>0&&n<=0x10ffff?String.fromCodePoint(n):'';})
  .replace(/\\(.)/g,'$1');
}
function sanitizePrintCss(css){
 let out=decodeCssEscapes(decodeHtmlEntities(css)).replace(/\/\*[\s\S]*?\*\//g,'');
 out=out.replace(/@import[^;}]*(;|(?=\}))/gi,'');
 out=out.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi,(m,q,u)=>safePrintUrl(u,true)?m:'none');
 out=out.replace(/(expression|behavior|-moz-binding|javascript:|vbscript:)[^;}"]*/gi,'');
 out=out.replace(/position\s*:\s*(fixed|sticky)/gi,'position:relative');
 return out.replace(/</g,'');
}
function sanitizePrintAttrs(tag,attrSrc){
 const allowed=new Set([...PRINT_GLOBAL_ATTRS,...(PRINT_TAG_ATTRS[tag]||[])]);
 const seen=new Set();const parts=[];let targetBlank=false;
 const re=/([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;
 let m;
 while((m=re.exec(String(attrSrc||'')))){
  const name=m[1].toLowerCase().replace(/[^a-z0-9_:-]/g,'');
  if(!name||seen.has(name)||!allowed.has(name))continue;
  seen.add(name);
  const raw=m[2]??m[3]??m[4]??'';
  if(name==='href'||name==='cite'){
   const url=safePrintUrl(raw,false);if(url)parts.push(` ${name}="${escAttr(url)}"`);continue;
  }
  if(name==='src'){
   const url=safePrintUrl(raw,true);if(url)parts.push(` src="${escAttr(url)}"`);continue;
  }
  if(name==='target'){
   const t=decodeHtmlEntities(raw).trim().toLowerCase();
   if(t==='_blank'||t==='_self'){parts.push(` target="${t}"`);targetBlank=t==='_blank';}
   continue;
  }
  if(name==='style'){
   const css=sanitizePrintCss(raw).trim();if(css)parts.push(` style="${escAttr(css)}"`);continue;
  }
  parts.push(` ${name}="${escAttr(decodeHtmlEntities(raw))}"`);
 }
 if(tag==='a'&&targetBlank)parts.push(' rel="noopener noreferrer"');
 return parts.join('');
}
function stripUnsafeVoucherTemplate(html){
 const src=String(html||'').replace(/\0/g,'').replace(/<\?(?:php)?[\s\S]*?(?:\?>|$)/gi,'');
 let out='';let i=0;const dropStack=[];
 while(i<src.length){
  const lt=src.indexOf('<',i);
  if(lt===-1){if(!dropStack.length)out+=escText(src.slice(i));break;}
  if(lt>i&&!dropStack.length)out+=escText(src.slice(i,lt));
  if(src.startsWith('<!--',lt)){const end=src.indexOf('-->',lt+4);i=end===-1?src.length:end+3;continue;}
  if(src.startsWith('<![CDATA[',lt)){const end=src.indexOf(']]>',lt+9);i=end===-1?src.length:end+3;continue;}
  const m=src.slice(lt).match(/^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/);
  if(!m){if(!dropStack.length)out+='&lt;';i=lt+1;continue;}
  const closing=m[1]==='/';const tag=m[2].toLowerCase();
  let j=lt+m[0].length;let quote=null;
  while(j<src.length){const c=src[j];if(quote){if(c===quote)quote=null;}else if(c==='"'||c==="'")quote=c;else if(c==='>')break;j++;}
  if(j>=src.length)break;
  const attrSrc=src.slice(lt+m[0].length,j);i=j+1;
  if(dropStack.length){
   if(!closing&&tag===dropStack[dropStack.length-1]&&!/\/\s*$/.test(attrSrc))dropStack.push(tag);
   else if(closing&&tag===dropStack[dropStack.length-1])dropStack.pop();
   continue;
  }
  if(PRINT_DROP_VOID_TAGS.has(tag))continue;
  if(PRINT_DROP_CONTENT_TAGS.has(tag)){
   if(!closing&&!/\/\s*$/.test(attrSrc))dropStack.push(tag);
   continue;
  }
  if(tag==='style'&&!closing){
   const rest=src.slice(i);const endM=rest.match(/<\/\s*style\s*>/i);
   const css=endM?rest.slice(0,endM.index):rest;
   i=endM?i+endM.index+endM[0].length:src.length;
   const clean=sanitizePrintCss(css);
   if(clean.trim())out+=`<style>${clean}</style>`;
   continue;
  }
  if(!PRINT_ALLOWED_TAGS.has(tag))continue;
  if(closing){if(!PRINT_VOID_TAGS.has(tag))out+=`</${tag}>`;continue;}
  out+=`<${tag}${sanitizePrintAttrs(tag,attrSrc)}>`;
 }
 return out;
}
module.exports={colorForPrice,colorForVoucherProfile,PROFILE_PRINT_COLORS,mksCodeFont,masaAktif,durasi,renderMikhmonPrint,stripUnsafeVoucherTemplate};
