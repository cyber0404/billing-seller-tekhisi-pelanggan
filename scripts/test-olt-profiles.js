'use strict';
/**
 * Uji fixture SNMP dummy untuk services/oltService.js.
 * Tidak menyentuh server live / DB asli: modul native & sesi SNMP di-stub,
 * tiap profil diberi tabel ONU dummy lalu dibaca lewat getOltStats(full).
 * Jalankan: node scripts/test-olt-profiles.js   (3 putaran semua profil)
 */
const assert = require('assert');
const Module = require('module');

let checks = 0;
const eq = (actual, expected, msg) => { checks++; assert.strictEqual(actual, expected, `${msg}: ${actual} !== ${expected}`); };
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };

// ─── Stub modul ─────────────────────────────────────────────────────────────
let currentOlt = null;
let currentFixture = new Map(); // oid -> value

const oidCmp = (a, b) => {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
};
const fakeSession = () => ({
  on() {},
  close() {},
  get(oids, cb) {
    cb(null, oids.map(oid => currentFixture.has(oid)
      ? { oid, value: currentFixture.get(oid) }
      : { oid, type: 129, value: null })); // NoSuchInstance
  },
  getNext(oids, cb) {
    const target = oids[0];
    const next = [...currentFixture.keys()].filter(o => oidCmp(o, target) > 0).sort(oidCmp)[0];
    cb(null, [next ? { oid: next, value: currentFixture.get(next) } : { oid: target, type: 130, value: null }]);
  },
  subtree(base, _maxRep, feedCb, doneCb) {
    const vbs = [...currentFixture.keys()]
      .filter(o => o.startsWith(base + '.')).sort(oidCmp)
      .map(oid => ({ oid, value: currentFixture.get(oid) }));
    if (vbs.length) feedCb(vbs);
    doneCb(null);
  },
});

const snmpStub = {
  Version2c: 1,
  ObjectType: { NoSuchObject: 128, NoSuchInstance: 129, EndOfMibView: 130 },
  isVarbindError: (vb) => !vb || vb.type >= 128,
  createSession: () => fakeSession(),
};
class DbStub {
  function() {}
  prepare(sql) {
    return {
      get: () => (String(sql).includes('FROM olts') ? currentOlt : undefined),
      all: () => [],
      run: () => ({ changes: 1 }),
    };
  }
}
const winstonStub = {
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  format: { combine: () => ({}), timestamp: () => ({}), json: () => ({}), colorize: () => ({}), simple: () => ({}) },
  transports: { File: class {}, Console: class {} },
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'net-snmp') return snmpStub;
  if (request === 'better-sqlite3') return DbStub;
  if (request === 'winston') return winstonStub;
  if (request === 'axios') return {};
  if (request.endsWith('config/genieacs')) return {};
  return origLoad.call(this, request, ...args);
};

const oltService = require('../services/oltService');
const { BRAND_PROFILES, detectOltIdentity, orderProfilesForProbe, decodePowerDbm,
        buildOnuRecord, telnetRowsToOnus, getOnlineValues, systemOidsForProfile } = oltService._internals;

// ─── Unit: auto-detect identitas ────────────────────────────────────────────
eq(detectOltIdentity({ sysDescr: 'HSGQ GPON OLT', sysObjectId: '1.3.6.1.4.1.25355.1' }).brand, 'hsgq', 'detect hsgq');
eq(detectOltIdentity({ sysDescr: 'HSGQ GPON OLT' }).pon_type, 'GPON', 'detect gpon');
eq(detectOltIdentity({ sysDescr: 'HIOSO B EPON' }).brand, 'hioso', 'detect hioso b');
eq(detectOltIdentity({ sysDescr: 'HA7304V' }).pon_type, 'EPON', 'HA7304 epon');
eq(detectOltIdentity({ sysDescr: 'V-SOL EPON OLT' }).brand, 'vsol', 'detect vsol');
eq(detectOltIdentity({ sysDescr: 'C-Data GPON' }).brand, 'cdata', 'detect cdata');
eq(detectOltIdentity({ sysObjectId: '1.3.6.1.4.1.3902.1' }).brand, 'zte', 'enterprise unik zte');
eq(detectOltIdentity({ sysObjectId: '1.3.6.1.4.1.25355.1' }).brand, null, 'enterprise ambigu tidak divonis');
ok(detectOltIdentity({ sysObjectId: '1.3.6.1.4.1.25355.1' }).candidates.includes('hsgq'), 'kandidat 25355 ada hsgq');
eq(detectOltIdentity({ sysDescr: 'Unknown box' }).brand, null, 'unknown null');
eq(detectOltIdentity({}).pon_type, null, 'pon null jujur');
eq(orderProfilesForProbe('auto', detectOltIdentity({ sysDescr: 'HSGQ GPON' }))[0].name, 'HSGQ_GPON', 'probe hsgq gpon dulu');
eq(orderProfilesForProbe('auto', detectOltIdentity({ sysDescr: 'BDCOM EPON' }))[0].name, 'BDCOM_EPON_CTC', 'probe bdcom epon dulu');
eq(orderProfilesForProbe('hioso', null)[0].name, 'HIOSO_EPON_C', 'tanpa identitas urutan lama');

// ─── Unit: decode power + record jujur null ─────────────────────────────────
eq(decodePowerDbm('zte', 208, { power_divider: 100 }), 2.08, 'tx 208/100');
eq(decodePowerDbm('fiberhome', 208, { power_divider: null }), 2.08, 'tx 208 auto-scale bukan 20.8');
eq(decodePowerDbm('hsgq', -185, { power_divider: 10 }), -18.5, 'rx -185/10');
eq(decodePowerDbm('hioso', '-18.50', { power_divider: 1 }), -18.5, 'rx float string');
eq(decodePowerDbm('zte', 0, { power_divider: 100 }), null, 'sentinel 0 null');
eq(decodePowerDbm('zte', 65535, { power_divider: 100 }), null, 'sentinel 65535 null');
eq(decodePowerDbm('zte', 'N/A', { power_divider: 100 }), null, 'N/A null');
eq(decodePowerDbm('zte', 99999, { power_divider: 100 }), null, 'tidak plausibel null');
const empty = buildOnuRecord({ brand: 'hsgq', profile: BRAND_PROFILES.hsgq[2], index: '1.2.3', statusRaw: 1 });
eq(empty.name, null, 'nama null'); eq(empty.sn, null, 'sn null'); eq(empty.mac, null, 'mac null');
eq(empty.rx_dbm, null, 'rx null'); eq(empty.distance_m, null, 'jarak null');
eq(empty.pon_port, 2, 'pon port dari index'); eq(empty.onu_id, 3, 'onu id dari index');
const tel = telnetRowsToOnus([{ id: '0/1:5', mac: 'AABBCCDDEEFF', status: 'Offline', txPower: 'N/A', rxPower: 'N/A', distance: '-' }], 'hioso')[0];
eq(tel.rx, null, 'telnet rx null'); eq(tel.distance, null, 'telnet jarak null');
eq(tel.offline_reason, null, 'telnet alasan tidak dikarang'); eq(tel.pon_port, 1, 'telnet pon');

// ─── Fixture per profil lewat getOltStats ───────────────────────────────────
const BRAND_DESCR = {
  hioso: 'HIOSO', hsgq: 'HSGQ', zte: 'ZTE', vsol: 'V-SOL', huawei: 'Huawei',
  fiberhome: 'FiberHome', bdcom: 'BDCOM', cdata: 'C-Data', generic: 'Unknown OLT',
};
function buildFixture(brand, profile) {
  const f = new Map();
  const ent = profile.status_table.match(/^1\.3\.6\.1\.4\.1\.(\d+)/)[1];
  f.set('1.3.6.1.2.1.1.3.0', 360000); // sysUpTime
  f.set('1.3.6.1.2.1.1.1.0', brand === 'generic' ? 'Unknown OLT' : `${BRAND_DESCR[brand]} ${profile.pon_type} OLT`);
  // Generik = enterprise tidak dikenal (kalau 2011, memang terdeteksi Huawei)
  f.set('1.3.6.1.2.1.1.2.0', brand === 'generic' ? '1.3.6.1.4.1.99999.1' : `1.3.6.1.4.1.${ent}.1`);
  f.set('1.3.6.1.2.1.1.5.0', 'OLT-FIXTURE');
  const onlineVals = getOnlineValues(brand, profile).filter(v => typeof v === 'number');
  const onlineVal = onlineVals[0];
  const offlineVal = [2, 1, 0, 6].find(v => !onlineVals.includes(v));
  const on = '1.2.3'; const off = '1.2.4';
  f.set(`${profile.status_table}.${on}`, onlineVal);
  f.set(`${profile.status_table}.${off}`, offlineVal);
  f.set(`${profile.name_table}.${on}`, 'Pelanggan-A');
  f.set(`${profile.name_table}.${off}`, 'NA');
  if (profile.sn_table) f.set(`${profile.sn_table}.${on}`, 'AABBCCDDEEFF');
  if (profile.mac_table) f.set(`${profile.mac_table}.${on}`, '112233445566');
  const d = profile.power_divider;
  const rxRaw = d === 1 ? '-18.50' : d === 10 ? -185 : -1850;
  const txRaw = d === 1 ? '2.08' : d === 10 ? 21 : 208;
  if (profile.rx_power_table) f.set(`${profile.rx_power_table}.${on}`, rxRaw);
  if (profile.tx_power_table) f.set(`${profile.tx_power_table}.${on}`, txRaw);
  if (profile.distance_table) {
    f.set(`${profile.distance_table}.${on}`, profile.distance_tenths_meter === false ? 1234 : 12345);
  }
  if (profile.offline_reason_table) f.set(`${profile.offline_reason_table}.${off}`, 9);
  if (profile.firmware_table) f.set(`${profile.firmware_table}.${on}`, 'V1.2');
  if (profile.uptime_table) f.set(`${profile.uptime_table}.${on}`, 360000);
  const sys = systemOidsForProfile(brand, profile);
  if (sys) {
    if (sys.temp) f.set(sys.temp, 45);
    if (sys.cpu) f.set(sys.cpu, 20);
    if (sys.ram) f.set(sys.ram, 30);
    if (sys.uplink_rx) f.set(sys.uplink_rx, 1000000);
    if (sys.uplink_tx) f.set(sys.uplink_tx, 2000000);
  }
  return f;
}

let oltSeq = 1000;
async function runProfile(brand, profile, round) {
  currentFixture = buildFixture(brand, profile);
  currentOlt = {
    id: oltSeq++, name: `Fixture ${profile.name}`, host: '127.0.0.1', brand,
    snmp_community: 'public', snmp_port: 161, telnet_port: 1,
    web_user: 'admin', web_password: 'admin', is_active: 1,
  };
  const stats = await oltService.getOltStats(currentOlt.id, true);
  const tag = `r${round} ${profile.name}`;
  eq(stats.error, null, `${tag} error`);
  eq(stats.profile_name, profile.name, `${tag} profil`);
  eq(stats.detected_brand, brand, `${tag} merk terdeteksi`);
  eq(stats.pon_type, profile.pon_type, `${tag} pon_type`);
  eq(stats.onus_total, 2, `${tag} total`);
  eq(stats.onus_online, 1, `${tag} online`);
  eq(stats.onus_offline, 1, `${tag} offline`);
  const on = stats.onus.find(o => o.index === '1.2.3');
  const off = stats.onus.find(o => o.index === '1.2.4');
  ok(on && off, `${tag} record ada`);
  eq(on.status, 'Online', `${tag} status on`);
  eq(on.name, 'Pelanggan-A', `${tag} nama`);
  eq(on.sn, 'AA:BB:CC:DD:EE:FF', `${tag} sn`);
  eq(on.mac, profile.mac_table ? '11:22:33:44:55:66' : 'AA:BB:CC:DD:EE:FF', `${tag} mac`);
  eq(on.pon_port, 2, `${tag} pon_port`);
  eq(on.onu_id, 3, `${tag} onu_id`);
  eq(on.rx_dbm, -18.5, `${tag} rx_dbm`);
  ok(on.tx_dbm > 2 && on.tx_dbm < 2.2, `${tag} tx_dbm ${on.tx_dbm}`);
  eq(on.distance_m, profile.distance_table
    ? (profile.distance_tenths_meter === false ? 1234 : 1234.5) : null, `${tag} jarak`);
  eq(off.status, 'Offline', `${tag} status off`);
  eq(off.name, null, `${tag} nama NA -> null`);
  eq(off.sn, null, `${tag} sn hilang -> null`);
  eq(off.rx_dbm, null, `${tag} rx hilang -> null`);
  eq(off.tx, null, `${tag} tx hilang -> null`);
  eq(off.distance, null, `${tag} jarak hilang -> null`);
  eq(off.offline_reason != null, Boolean(profile.offline_reason_table), `${tag} alasan offline jujur`);
}

(async () => {
  const profiles = [];
  for (const [brand, list] of Object.entries(BRAND_PROFILES)) {
    for (const profile of list) profiles.push([brand, profile]);
  }
  console.log(`Profil: ${profiles.length} (${profiles.map(([, p]) => p.name).join(', ')})`);
  for (let round = 1; round <= 3; round++) {
    for (const [brand, profile] of profiles) await runProfile(brand, profile, round);
    console.log(`Putaran ${round}: ${profiles.length} profil OK`);
  }

  // Fallback generik IF-MIB: tidak ada tabel ONU yang cocok
  currentFixture = new Map([
    ['1.3.6.1.2.1.1.3.0', 360000],
    ['1.3.6.1.2.1.1.1.0', 'Unknown OLT'],
    ['1.3.6.1.2.1.1.2.0', '1.3.6.1.4.1.99999.1'],
    ['1.3.6.1.2.1.2.2.1.2.1', 'PON-1'],
    ['1.3.6.1.2.1.2.2.1.2.2', 'GE-1'],
    ['1.3.6.1.2.1.2.2.1.8.1', 1],
    ['1.3.6.1.2.1.2.2.1.8.2', 2],
  ]);
  currentOlt = {
    id: oltSeq++, name: 'Fixture Generic', host: '127.0.0.1', brand: 'auto',
    snmp_community: 'public', snmp_port: 161, telnet_port: 1,
    web_user: 'admin', web_password: 'admin', is_active: 1,
  };
  const gen = await oltService.getOltStats(currentOlt.id, true);
  eq(gen.status, 'Online', 'generik online');
  eq(gen.profile_name, 'GENERIC_IFMIB', 'generik profil');
  eq(gen.onus_total, null, 'generik total ONU null bukan 0');
  eq(gen.ports.length, 2, 'generik port IF-MIB');
  eq(gen.ports[0].oper_status, 'up', 'generik port up');
  ok(gen.warning, 'generik warning jujur');

  // testOltConnection: auto-detect HSGQ GPON (telnet port 1 = ditolak, wajar)
  const hsgqGpon = BRAND_PROFILES.hsgq.find(p => p.name === 'HSGQ_GPON');
  currentFixture = buildFixture('hsgq', hsgqGpon);
  const tc = await oltService.testOltConnection({
    host: '127.0.0.1', brand: 'auto', snmp_port: 161, snmp_community: 'public', telnet_port: 1,
  });
  eq(tc.snmp.ok, true, 'test-conn snmp ok');
  eq(tc.snmp.detectedBrand, 'hsgq', 'test-conn merk');
  eq(tc.snmp.profile, 'HSGQ_GPON', 'test-conn profil');
  eq(tc.snmp.onus, 2, 'test-conn jumlah onu');

  // Mode ringkasan (full=false): hitungan tetap benar tanpa detail ONU
  currentFixture = buildFixture('hsgq', hsgqGpon);
  currentOlt = { ...currentOlt, id: oltSeq++, brand: 'auto' };
  const sum = await oltService.getOltStats(currentOlt.id, false);
  eq(sum.profile_name, 'HSGQ_GPON', 'ringkasan profil auto-detect');
  eq(sum.onus_total, 2, 'ringkasan total');
  eq(sum.onus_online, 1, 'ringkasan online');
  eq(sum.onus.length, 0, 'ringkasan tanpa detail');

  console.log(`SEMUA LULUS: ${checks} pemeriksaan, ${profiles.length} profil x 3 putaran + generik + test-connection`);
})().catch((e) => { console.error('GAGAL:', e.message); process.exit(1); });
