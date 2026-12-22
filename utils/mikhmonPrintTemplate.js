'use strict';
// Template cetak voucher Mikhmon kiriman Imam, diterjemahkan PHP -> HTML.
// Ukuran Imam: A4 potret muat 32 voucher (4 kolom x 8 baris).
// Margin 5mm -> area 200x287mm; kartu 49,25x35mm + jarak 1mm
// (4x49,25+3=200, 8x35+7=287), jadi tepat satu lembar per 32.
function colorForPrice(price){const p=Number(price||0);if(p===2500)return'#000000';if(p===3500||p===5000)return'#800080';if(p===6000)return'#D4AF37';if(p===15000)return'#1433FD';if(p===45000)return'#663399';return'#FF69B4';}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function masaAktif(validity){const v=String(validity||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('MASA AKTIF : '+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'MASA AKTIF : '+n+' HARI';if(u==='h')return 'MASA AKTIF : '+n+' Jam';return 'MASA AKTIF : '+(Number(n)*7)+' HARI';}
function durasi(timelimit){const v=String(timelimit||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('Durasi:'+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'Durasi:'+n+' HARI';if(u==='h')return 'Durasi:'+n+'Jam';return 'Durasi:'+(Number(n)*7)+' HARI';}
function renderMikhmonPrint({vouchers=[],batch={},logo='/img/logo-voucher-gobesnet.svg?v=20261222b',qrByCode={},hotspotHost=''}={}){
 const color=colorForPrice(batch.price);
 const price='Rp '+Number(batch.price||0).toLocaleString('id-ID');
 const validity=masaAktif(batch.validity);
 const limit=(batch.timelimit&&String(batch.timelimit)!==String(batch.validity))?durasi(batch.timelimit):'';
 const cards=vouchers.map((v,i)=>{
  const same=String(v.code)===String(v.password);
  const cred=same?`<div class="mks-label">kode voucher</div><div class="mks-code" style="color:${color}">${esc(v.code)}</div>`
   :`<div class="mks-label">member</div><div class="mks-member" style="color:${color}">User: ${esc(v.code)}<br>Pass: ${esc(v.password)}</div>`;
  const qr=qrByCode[v.code]?`<img class="mks-qr" alt="QR" src="${qrByCode[v.code]}" style="border-color:${color}">`:'';
  return `<div class="mks-card">
<div class="mks-top"><div class="mks-logo-wrap"><img class="mks-logo" src="${esc(logo)}" alt="Logo Gobes Net"><div class="mks-tagline">we definitely can</div></div><div class="mks-price" style="color:${color}">${esc(price)}</div></div>
<div class="mks-mid"><div class="mks-left">${cred}<div class="mks-note">Simpan voucher sebelum masa aktif habis, Jika Voucher Hilang tidak ada garansi</div><div class="mks-comment">${esc(v.comment||batch.comment||'')}</div></div><div class="mks-right"><div class="mks-validity">${esc(validity)}${limit?'<br>'+esc(limit):''}${batch.datalimit?'<br>'+esc(batch.datalimit):''}</div>${qr}${hotspotHost?`<div class="mks-host">${esc(hotspotHost)}</div>`:''}</div></div>
<div class="mks-footer" style="background:${color}"><span><b>CS : 087 824 100 900</b></span><span>[${i+1}]</span></div>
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
.mks-tagline{margin:.5mm 0 0 8.6mm;line-height:1.1;font-size:6.5px;font-style:italic;font-weight:bold;letter-spacing:.35mm;color:#0284a8;white-space:nowrap}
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
.mks-footer{height:4mm;color:#fff;font-size:7px;display:flex;align-items:center;justify-content:space-between;padding:0 1.2mm}
</style><div class="mks-wrap">${cards}</div>`;
}
module.exports={colorForPrice,masaAktif,durasi,renderMikhmonPrint};
