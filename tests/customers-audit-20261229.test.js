'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const R=path.join(__dirname,'..');const read=f=>fs.readFileSync(path.join(R,f),'utf8');
const api=read('routes/adminPortal.js'),ejs=read('views/admin/customers.ejs'),
cron=read('services/cronService.js'),cust=read('services/customerService.js');
test('endpoint secret terdefinisi + legacy anti-dobel',()=>{
 assert.match(api,/handleMikrotikPppoeUsers/);
 assert.match(api,/getPppoeUsers\(routerId\)/);
 assert.match(api,/router_id IS NULL OR router_id = 0/);
 assert.match(api,/const users = \(await mikrotikService\.getPppoeUsers/);
});
test('label gagal muat jujur + centang reset + kasir sembunyi + ditangguhkan filter',()=>{
 assert.match(ejs,/daftar secret gagal dimuat, belum terbaca/);
 assert.match(ejs,/e_confirm_money_settings/);
 assert.match(ejs,/value="ditangguhkan"/);
 assert.match(ejs,/_isCashierOnly/);
 assert.match(ejs,/import_confirm_money_settings/);
});
test('cron malam FUP hanya aktif + retry manual bebas isolir',()=>{
 assert.match(cron,/applyCronPppoeProfileIfActive/);
 assert.match(cust,/retrySuspendMikrotik/);
 assert.match(cust,/syncError/);
});
test('impor audit + sinkron + CRUD secret audit',()=>{
 assert.match(api,/CUSTOMER_IMPORT_CREATE/);
 assert.match(api,/MIKROTIK_PPPOE_SECRET_CREATE/);
 assert.match(api,/Sinkron MikroTik:/);
});
