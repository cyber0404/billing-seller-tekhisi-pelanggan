'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const root=path.join(__dirname,'..');let n=0;const ok=(c,m)=>{assert(c,m);n++;console.log('ok -',m)};
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
ok(read('middleware/errorHandler.js').includes("req.accepts(['html','json']) === 'json'"),'404 browser HTML bukan JSON');
ok(read('app-customer.js').includes("app.get('/sitemap.xml'"),'sitemap ada');
ok(!read('app-customer.js').includes("sf.toLowerCase().includes('rp')"),'cleanup script tidak hapus rp sembarang');
ok(read('settings.example.json').includes('"isolir_day": 2'),'contoh isolir tgl 2');
ok(read('services/oltService.js').includes("community: '••••••'"),'community OLT tersamar API');
ok(read('views/admin/olts.ejs').includes('readJsonSafe'),'test OLT anti HTML');
ok(!read('views/admin/olts.ejs').includes('oidCommunity.innerText = cfg.community'),'community OLT tidak tampil');
const upd=read('services/gobesnetUpdateService.js'),br=read('gobesnet-branding.sh'),man=JSON.parse(read('gobesnet-update.json'));
const permBlock=upd.slice(upd.indexOf('const PERMANENT_FILES'),upd.indexOf('];',upd.indexOf('const PERMANENT_FILES')));
const files=[...permBlock.matchAll(/^  '([^']+)',?$/gm)].map(m=>m[1]);
ok(br.includes('gobesnet-update.json'),'branding baca manifest');
const updSvc=require('../services/gobesnetUpdateService');
for(const f of files){const inMan=man.files.some(x=>x.path===f);ok(inMan||!updSvc.isLegacyUpdaterSafePath(f),'manifest permanen/bootstrap aman '+f)}
for(const x of man.files){ok(files.includes(x.path),'manifest hanya file permanen '+x.path)}
console.log('SEMUA LULUS:',n,'pemeriksaan audit putaran 2');
// pemeriksaan tambahan disisipkan sebelum ringkasan tidak dipakai; lihat test-audit-round3
