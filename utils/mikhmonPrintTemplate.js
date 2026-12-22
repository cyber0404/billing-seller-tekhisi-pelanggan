'use strict';
// Template cetak voucher Mikhmon kiriman Imam, diterjemahkan PHP -> HTML.
function colorForPrice(price){const p=Number(price||0);if(p===2500)return'#000000';if(p===3500||p===5000)return'#800080';if(p===6000)return'#D4AF37';if(p===15000)return'#1433FD';if(p===45000)return'#663399';return'#FF69B4';}
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function masaAktif(validity){const v=String(validity||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('MASA AKTIF : '+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'MASA AKTIF : '+n+' HARI';if(u==='h')return 'MASA AKTIF : '+n+' Jam';return 'MASA AKTIF : '+(Number(n)*7)+' HARI';}
function durasi(timelimit){const v=String(timelimit||'').trim();const m=v.match(/^(\d+)([dhw])$/i);if(!m)return v?('Durasi:'+v):'';const n=m[1],u=m[2].toLowerCase();if(u==='d')return 'Durasi:'+n+' HARI';if(u==='h')return 'Durasi:'+n+'Jam';return 'Durasi:'+(Number(n)*7)+' HARI';}
function renderMikhmonPrint({vouchers=[],batch={},logo='/img/logo-gn.png',qrByCode={}}={}){
 const color=colorForPrice(batch.price);
 const price='Rp '+Number(batch.price||0).toLocaleString('id-ID');
 const validity=masaAktif(batch.validity);
 const limit=durasi(batch.timelimit||batch.validity);
 const cards=vouchers.map((v,i)=>{
  const same=String(v.code)===String(v.password);
  const cred=same?`<div style="padding:0;border-bottom:1px solid;text-align:center;font-weight:bold;font-size:9px;color:#444">kode voucher</div><div style="padding:0;border-bottom:1px solid;text-align:center;font-weight:bold;font-size:15px;color:${color}">${esc(v.code)}</div>`
   :`<div style="padding:0;border-bottom:1px solid;text-align:center;font-weight:bold;font-size:10px;color:#444">member</div><div style="padding:0;border-bottom:1px solid;text-align:center;font-weight:bold;font-size:12px;color:${color}">User: ${esc(v.code)}<br>Pass: ${esc(v.password)}</div>`;
  const qr=qrByCode[v.code]?`<img alt="QR" src="${qrByCode[v.code]}" style="border:1px ${color} solid;border-radius:3px;width:40px;height:40px">`:'';
  return `<table class="mks-card" style="display:inline-block;border-collapse:collapse;width:190px;overflow:visible;position:relative;padding:1px;margin:2.5px;border:1px solid #444;background:#fff;break-inside:avoid;page-break-inside:avoid;vertical-align:top"><tbody>
<tr><td style="background:${color};color:#666;padding:0" colspan="2"><div style="text-align:center;color:#fff;font-size:10px;font-weight:bold;margin:1px;padding:2.5px"><b>WE DEFINITELY CAN'T</b></div></td></tr>
<tr><td style="color:#666" valign="top" colspan="2"><table style="width:100%"><tbody><tr><td style="width:75px"><img style="margin:0 0 0 5px;object-fit:contain" width="42" height="42" src="${esc(logo)}" alt="Logo Gobes Net"></td><td style="width:115px"><div style="text-align:right;font-weight:bold;font-size:15px;color:${color}">${esc(price)}</div></td></tr></tbody></table></td></tr>
<tr><td style="width:95px;color:#666" valign="top"><div style="clear:both;color:#555;margin-top:5px;margin-bottom:2.5px">${cred}</div><div style="text-align:center;color:#111;font-size:7px;font-weight:bold;margin:0;padding:2.5px">Simpan voucher sebelum masa aktif habis, Jika Voucher Hilang tidak ada garansi</div><div class="mks-comment" style="text-align:center;color:#111;font-size:7px;font-weight:bold;margin:0;padding:2.5px;overflow-wrap:anywhere;word-break:break-word;line-height:1.15">${esc(v.comment||batch.comment||'')}</div></td>
<td style="width:100px;text-align:right" valign="top"><div style="clear:both;padding:0 2.5px;font-size:8px;font-weight:bold;color:#000">${esc(validity)}<br>${esc(limit)}<br>${esc(batch.datalimit||'')}</div>${qr}</td></tr>
<tr><td style="background:${color};color:#666;padding:0" colspan="2"><div style="text-align:left;color:#fff;font-size:8px;font-weight:bold;margin:0;padding:2.5px"><b>CS : 087 824 100 900 </b><span> [${i+1}]</span></div></td></tr>
</tbody></table>`;}).join('\n');
 return `<style>@page{size:A4;margin:6mm}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}body{margin:0;font-family:Arial,sans-serif;background:#fff}.mks-wrap{line-height:1}.mks-card{height:auto}.mks-comment{overflow-wrap:anywhere;word-break:break-word}</style><div class="mks-wrap">${cards}</div>`;
}
module.exports={colorForPrice,masaAktif,durasi,renderMikhmonPrint};
