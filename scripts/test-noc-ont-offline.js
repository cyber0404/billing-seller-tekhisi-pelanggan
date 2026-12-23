'use strict';
/* ONT offline NOC: nama pelanggan+secret, bukan device; suara/notif app
 * Admin+Teknisi, pengingat 1 jam, WA hanya briefing. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { extractOntIdentity, buildOntIdentityIndex, enrichOntAlert, _internals: identityInternals } = require('../utils/nocOntIdentity');
const { createOntOfflineTracker } = require('../utils/nocOntOfflineAlerts');

let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };
const eq = (a, b, msg) => { assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); checks++; };
const MIN = 60000, HOUR = 60 * MIN, t0 = 1700000000000;

const index = buildOntIdentityIndex({
  customers: [
    { id: 1, name: 'Jajang', pppoe_username: 'jajang123', genieacs_tag: 'SN-JAJANG', mac_address: 'AA:BB:CC:DD:EE:01' },
    { id: 2, name: 'Budi', pppoe_username: 'budi456', onu_sn: 'SN-BUDI' }
  ],
  apProfiles: [{ secret_name: 'AP-TMP7', location_name: 'TMP 7', seller_name: 'Seller A' }],
  secretNames: ['jajang123', 'budi456', 'AP-TMP7', 'AP-BARU']
});

// Username PPPoE dari VirtualParameters dan path TR-069.
{
  const id = extractOntIdentity({
    _id: '64F85A-DEVICE', _deviceId: { _SerialNumber: '64F85A123' },
    VirtualParameters: { pppoeUsername: { _value: 'jajang123' }, RXPower: { _value: -28 } }
  });
  eq(id.pppoeUsername, 'jajang123', 'username PPPoE VirtualParameters terbaca');
  const alert = enrichOntAlert({ label: '64F85A123', identity: id, offlineMs: 81 * MIN }, index);
  eq(alert.displayLabel, 'Jajang • jajang123', 'tampil nama pelanggan + secret');
  eq(alert.speechLabel, 'Jajang', 'suara nama pelanggan bukan device');
  eq(alert.category, 'customer', 'kategori pelanggan');
  ok(!alert.displayLabel.includes('64F85A'), 'device tidak tampil utama');
}
{
  const wan = { Username: { _value: 'AP-TMP7' } };
  const alert = enrichOntAlert({
    label: 'DEVICE-X',
    InternetGatewayDevice: { WANDevice: { 1: { WANConnectionDevice: { 1: { WANPPPConnection: { 1: wan } } } } } }
  }, index);
  eq(alert.displayLabel, 'AP TMP 7 • AP-TMP7', 'AP tampil lokasi + secret');
  eq(alert.category, 'ap_voucher', 'kategori AP voucher');
}
{
  const alert = enrichOntAlert({ label: 'DEVICE-Y', identity: extractOntIdentity({ VirtualParameters: { pppoeUsername: 'AP-BARU' } }) }, index);
  eq(alert.displayLabel, 'AP Voucher • AP-BARU', 'secret bukan Billing = AP voucher');
}
{
  const bySerial = enrichOntAlert({ label: 'SN-BUDI', serial: 'SN-BUDI' }, index);
  eq(bySerial.displayLabel, 'Budi • budi456', 'serial cocok pelanggan');
  const byMac = enrichOntAlert({ label: 'DEVICE-Z', macAddress: 'aa-bb-cc-dd-ee-01' }, index);
  eq(byMac.displayLabel, 'Jajang • jajang123', 'MAC cocok pelanggan');
  const unknown = enrichOntAlert({ label: '64F85A-OMCI...', serial: '64F85A123' }, index);
  eq(unknown.displayLabel, 'Belum cocok akun PPPoE', 'tidak cocok jujur');
  eq(unknown.speechLabel, 'satu ONT yang belum cocok akun PPPoE', 'suara tidak baca device');
  eq(unknown.matched, false, 'belum cocok ditandai');
}

// Tracker: ambang 15 menit, sekali, pengingat tiap 1 jam, pulih sekali.
{
  const tr = createOntOfflineTracker();
  const dev = (online, offlineMs) => [{
    label: 'Jajang • jajang123', displayLabel: 'Jajang • jajang123', speechLabel: 'Jajang',
    secretName: 'jajang123', customerName: 'Jajang', category: 'customer', matched: true,
    identity: { serial: 'SN-JAJANG' }, online, offlineMs,
    lastInformMs: t0 - (offlineMs || 0)
  }];
  eq(tr.observe(dev(false, 14 * MIN), t0).length, 0, 'offline <15 menit diam');
  let ev = tr.observe(dev(false, 16 * MIN), t0 + 2 * MIN);
  eq(ev.length, 1, 'offline >15 menit event sekali');
  eq(ev[0].type, 'ont-offline', 'tipe offline');
  eq(tr.observe(dev(false, 30 * MIN), t0 + 16 * MIN).length, 0, 'tidak spam tiap poll');
  eq(tr.observe(dev(false, 75 * MIN), t0 + 61 * MIN).length, 0, 'belum 1 jam sejak notif diam');
  ev = tr.observe(dev(false, 76 * MIN), t0 + 62 * MIN);
  eq(ev[0].type, 'ont-offline-reminder', 'pengingat sesudah 1 jam');
  eq(tr.observe(dev(false, 90 * MIN), t0 + 76 * MIN).length, 0, 'pengingat tidak spam');
  ev = tr.observe(dev(false, 136 * MIN), t0 + 122 * MIN);
  eq(ev[0].reminderCount, 2, 'pengingat jam kedua');
  ev = tr.observe(dev(true, null), t0 + 130 * MIN);
  eq(ev[0].type, 'ont-online', 'pulih event sekali');
  eq(tr.observe(dev(true, null), t0 + 131 * MIN).length, 0, 'pulih tidak dobel');
}
// Pertama kali terlihat sudah offline = baseline diam (anti bunyi
// massal saat state rusak/baru), pengingat normal sesudah 1 jam.
{
  const tr = createOntOfflineTracker();
  const list = Array.from({ length: 15 }, (_, i) => ({
    displayLabel: `Pelanggan ${i + 1} • user${i + 1}`, speechLabel: `Pelanggan ${i + 1}`,
    secretName: `user${i + 1}`, category: 'customer', matched: true,
    identity: { serial: `SN-${i + 1}` }, online: false, offlineMs: 20 * MIN,
    lastInformMs: t0 - 20 * MIN
  }));
  eq(tr.observe(list, t0).length, 0, '15 ONT pertama terlihat offline = baseline diam');
  const later = list.map(x => ({ ...x, offlineMs: 80 * MIN }));
  const ev = tr.observe(later, t0 + 60 * MIN);
  eq(ev.length, 1, 'pengingat baseline massal satu ringkasan');
  eq(ev[0].count, 15, 'jumlah pengingat massal benar');
}
// Massal diringkas sesudah perangkat pernah online teramati.
{
  const tr = createOntOfflineTracker();
  const mk = (i, online, offlineMs) => ({
    displayLabel: `Pelanggan ${i + 1} • user${i + 1}`, speechLabel: `Pelanggan ${i + 1}`,
    secretName: `user${i + 1}`, category: 'customer', matched: true,
    identity: { serial: `SN-${i + 1}` }, online, offlineMs,
    lastInformMs: online ? t0 : t0 - offlineMs
  });
  tr.observe(Array.from({ length: 15 }, (_, i) => mk(i, true, 0)), t0);
  const ev = tr.observe(Array.from({ length: 15 }, (_, i) => mk(i, false, 20 * MIN)), t0 + 20 * MIN);
  eq(ev.length, 1, '15 ONT offline satu ringkasan');
  eq(ev[0].type, 'ont-offline-mass', 'tipe massal');
  eq(ev[0].count, 15, 'jumlah massal benar');
}
// Identitas: username generik/duplikat/MAC ketat.
{
  const idx = buildOntIdentityIndex({
    customers: [
      { id: 1, name: 'A', pppoe_username: 'admin', mac_address: 'AA:BB:CC:DD:EE:01' },
      { id: 2, name: 'B', pppoe_username: 'sama123', mac_address: 'AA:BB:CC:DD:EE:02' },
      { id: 3, name: 'C', pppoe_username: 'sama123', mac_address: 'AA:BB:CC:DD:EE:03' }
    ],
    apProfiles: [], secretNames: ['admin', 'sama123']
  });
  const generic = enrichOntAlert({ pppoeUsername: 'admin', serial: 'SN-X' }, idx);
  eq(generic.matched, false, 'username generik admin tidak cocok');
  const dup = enrichOntAlert({ pppoeUsername: 'sama123', serial: 'SN-Y' }, idx);
  eq(dup.matched, false, 'secret duplikat tidak memilih diam-diam');
  eq(dup.category, 'ambiguous', 'duplikat ditandai ambigu');
  eq(identityInternals.macKey('prefixAABBCCDDEE01'), '', 'string panjang berakhir 12 hex bukan MAC');
  eq(identityInternals.macKey('00:00:00:00:00:00'), '', 'MAC nol ditolak');
  ok(identityInternals.macKey('aa-bb-cc-dd-ee-01'), 'MAC format strip terbaca');
}

// Integrasi kode: notif aplikasi saja, kasir tersaring, briefing nama+secret.
{
  const noc = fs.readFileSync(path.join(__dirname, '..', 'services', 'nocService.js'), 'utf8');
  ok(noc.includes("require('./adminNotifyService')"), 'notifikasi aplikasi dipakai');
  const dispatch = noc.slice(noc.indexOf('function dispatchOntOfflineEvents'), noc.indexOf('function enrichAcsOntIdentities'));
  ok(!dispatch.includes('techWaNotifyService') && !dispatch.includes('enqueueAdminsAndTechnicians'),
    'ONT offline tidak kirim WA');
  ok(noc.includes('enrichAcsOntIdentities(rawAcsStats'), 'payload NOC diperkaya identitas');
  ok(noc.includes('ontOfflineTracker.observe(enrichedAcsStats.devices'), 'tracker diberi semua ONT');
  ok(noc.includes('lastOntOfflineCheckAt >= 5 * 60 * 1000'), 'cek berkala walau wallboard tertutup');
  const notify = fs.readFileSync(path.join(__dirname, '..', 'services', 'adminNotifyService.js'), 'utf8');
  ok(notify.includes("cashierOnly ? \"AND type = 'payment'\""), 'kasir hanya pembayaran');
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin', 'mikrotik_display.ejs'), 'utf8');
  ok(view.includes('consumeOntOfflineEvents(data.acs'), 'suara ONT dikonsumsi wallboard');
  ok(view.includes('masih offline ${duration}'), 'teks pengingat suara ada');
  ok(!view.includes('item.deviceLabel'), 'device tidak tampil utama di NOC');
  const briefing = fs.readFileSync(path.join(__dirname, '..', 'services', 'morningBriefingService.js'), 'utf8');
  ok(briefing.includes('ONT Offline Terlama'), 'briefing daftar offline');
  ok(briefing.includes('d.displayLabel || d.label'), 'briefing nama pelanggan + secret');
  ok(!briefing.includes('(${d.sn})'), 'briefing tidak tampil serial device');
  const updater = fs.readFileSync(path.join(__dirname, '..', 'services', 'gobesnetUpdateService.js'), 'utf8');
  ok(updater.includes("'utils/nocOntIdentity.js'") && updater.includes("'utils/nocOntOfflineAlerts.js'") &&
     updater.includes("'scripts/test-noc-ont-offline.js'"), 'file baru permanen updater');
}
console.log(`OK test-noc-ont-offline: ${checks} checks`);
