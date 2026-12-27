'use strict';
/* Audit34 INTEGRASI: kontrak antar kelompok, fixture lokal saja. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

// 2. UI konfirmasi harga/pause mengirim confirm_money_settings=1.
const wa = read('views/admin/whatsapp.ejs');
ok(wa.includes('id="confirmMoneySettingsPause"') &&
   wa.includes('name="confirm_money_settings"') &&
   wa.includes("confirm_money_settings=1") &&
   wa.includes('confirmMoneySettingsPauseMsg'),
  'pause WA checkbox+pesan+payload konfirmasi');
const pkg = read('views/admin/packages.ejs');
ok(pkg.includes('id="confirmMoneySettingsPkg"') &&
   pkg.includes('pkgOriginalPrice') && pkg.includes('pkgOriginalPromo') &&
   pkg.includes('confirmMoneySettingsPkgMsg'),
  'paket internet checkbox konfirmasi hanya saat harga berubah/baru');
const vpkg = read('views/admin/vouchers_packages.ejs');
ok(vpkg.includes('id="confirmMoneySettingsVoucher"') &&
   vpkg.includes('confirm_money_settings:') &&
   vpkg.includes('confirmMoneySettingsVoucherMsg'),
  'paket voucher checkbox+payload konfirmasi');

// 3. secretSaved boolean per field, tanpa nilai.
const adm = read('routes/adminPortal.js');
ok(adm.includes('function secretSavedFlags(settings)') &&
   adm.includes('secretSaved: secretSavedFlags(rawSettings)') &&
   (adm.match(/secretSaved: secretSavedFlags/g) || []).length >= 2,
  'route settings+ewallet-logs mengirim secretSaved');
ok(adm.includes("out[key] = Boolean(String((settings || {})[key] || '').trim());"),
  'secretSaved hanya boolean, nilai tidak dikirim');

// 4. Money Review fakta baru + payload mentah utuh khusus
// admin utama (Imam 2026-12-27; halaman/API restrictToAdmin).
const mr = read('views/admin/money_review.ejs');
ok(mr.includes('function payloadOf(r)') && mr.includes('r.payment_payload') &&
   mr.includes('Payload mentah'),
  'Money Review UI payload mentah utuh khusus admin');
ok(mr.includes('function factsOf(r)') && mr.includes('r.baseAmount') &&
   mr.includes('r.uniqueCode') && mr.includes('r.totalTransfer') &&
   mr.includes('r.method') && mr.includes('r.at'),
  'Money Review fakta dasar+kode unik+total+metode+waktu');
ok(mr.includes('buyerNameMasked') && mr.includes('buyerPhoneMasked') &&
   mr.includes('receivablesTotal'),
  'Money Review voucher identitas utuh admin + total piutang semua baris');
ok(adm.includes('buyerPhoneMasked') && adm.includes('ownerName') &&
   adm.includes('receivablesTotal'),
  'API Money Review mengirim nama pemilik utuh/total piutang');

// 5. Briefing slot eksplisit + coalesce + retry berkala + objek.
const cron = read('services/cronService.js');
// Audit36: coalesce sore per peran berdasar hasil briefing
// (briefingSoreState36 running/done + tunggu maks 3 menit),
// menggantikan penahan total briefingSoreDate34 Audit34.
ok(cron.includes('{ slot, slotName: slot, dateWib: wibDate }') &&
   cron.includes('retryPendingBriefings()') &&
   cron.includes('briefingSoreState36') &&
   cron.includes("status: 'running'") &&
   cron.includes("status: 'done'") &&
   cron.includes('sendHourlyReport()'),
  'cron briefing slot/dateWib eksplisit + retry berkala + coalesce sore per hasil');
const brief = read('services/morningBriefingService.js');
// Audit35: ok dihitung dari sent+skipped (bukan literal true),
// kontrak objek ok/slotName/dateWib tetap sama ketatnya.
ok(brief.includes('ok: sent + skipped > 0') && brief.includes('ok: false') &&
   brief.includes('slotName, dateWib, metrics'),
  'return briefing selalu objek ok/slotName/dateWib');

// 6. Audit log harga voucher lama-baru tanpa secret.
ok(adm.includes('VOUCHER_PACKAGE_PRICE_CHANGE') &&
   adm.includes('VOUCHER_PACKAGE_PRICE_CREATE') &&
   adm.includes('oldPrice') && adm.includes('newPrice'),
  'audit harga voucher create/change harga lama-baru');

// 7. Deferred paid effects: wrapper reentrant + caller transaksi.
const bill = read('services/billingService.js');
// Audit35 S10: pemilik wrapper eksplisit (_deferredOwner),
// bersarang tetap pemilik sama (flush hanya terluar).
ok(bill.includes('if (_deferredOwner !== null) return fn();'),
  'withDeferredPaidEffects reentrant (flush hanya terluar)');
ok(read('routes/customerAPI.js').includes(
    'billingSvc.withDeferredPaidEffects(() => claimCollectorPayment())') &&
   read('routes/collectorPortal.js').includes(
    'billingSvc.withDeferredPaidEffects(() => db.transaction('),
  'transaksi kolektor API+web dibungkus wrapper terluar');

// 8. Kontrak antar kelompok lain.
ok(read('views/admin/backup.ejs').includes('maintenance') &&
   adm.includes('maintenanceState(db)'),
  'restore maintenance lock tampil di UI backup');
const vo = read('views/admin/vouchers_orders.ejs');
ok(vo.includes('Pulihkan + Kirim') && vo.includes("data.status === 'fulfilling'") &&
   vo.includes('jangan buat voucher kedua') || vo.includes('Jangan buat voucher kedua') ||
   vo.includes('voucher kedua'),
  'fulfilling recovery resend 409 UI tanpa voucher kedua');
const tech = read('views/tech/monitoring.ejs');
ok(tech.includes('result.waStatus') && tech.includes('device-pagination') &&
   tech.includes('deviceOffset') && tech.includes('loadDevices(0)'),
  'teknisi web waStatus SSID + devices pagination server');
ok(read('routes/techPortal.js').includes('tersimpan di database'),
  'pasang baru flash membedakan DB vs MikroTik');
ok(adm.includes('bcClaims34') && adm.includes('releaseBroadcastClaim') &&
   adm.includes('wibDateString(new Date())'),
  'broadcast manual claim sekali + tanggal WIB + release saat held');
const capi = read('routes/customerAPI.js');
const pauseSeg = capi.slice(capi.indexOf('Pause darurat WA: app setting DB'),
  capi.indexOf('Pause darurat WA: app setting DB') + 2600);
ok(pauseSeg.indexOf('confirm_money_settings') > -1 &&
   pauseSeg.indexOf("saveAppSetting('wa_guard_paused'") >
     pauseSeg.indexOf('confirm_money_settings') &&
   capi.includes("moneyKeys.push('wa_guard_paused')"),
  'settings API pause ditolak konfirmasi = tidak berubah');

// Perilaku: broadcast claim release hanya baris broadcast_recipient.
const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
db.transaction = (fn) => (...a) => fn(...a);
const m34 = require('../services/moneyAudit34Service');
m34.ensureSchema34(db);
const claim = m34.claimBroadcastRecipient(db, {
  campaign: 'broadcast-manual:2026-12-24:test', customerId: 7, phone: '081200000007' });
ok(claim.claimed === true, 'broadcast claim pertama claimed');
const dup = m34.claimBroadcastRecipient(db, {
  campaign: 'broadcast-manual:2026-12-24:test', customerId: 7, phone: '081200000007' });
ok(dup.claimed === false, 'broadcast claim kedua duplicate ditahan');
ok(m34.releaseBroadcastClaim(db, claim.key).changes === 1,
  'release broadcast claim held menghapus claim');
const again = m34.claimBroadcastRecipient(db, {
  campaign: 'broadcast-manual:2026-12-24:test', customerId: 7, phone: '081200000007' });
ok(again.claimed === true, 'kirim ulang sah sesudah release bisa claim lagi');

console.log(`\nAudit34 integrasi: ${n} pemeriksaan lulus.`);
