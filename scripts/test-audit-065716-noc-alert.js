'use strict';
/**
 * Audit 065716: peringatan port/PON/RX sinkron satu alerts[] server.
 * Fixture murni: tanpa MikroTik/ACS/OLT/WA live, tanpa pembayaran.
 * Jalankan: node scripts/test-audit-065716-noc-alert.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, m) => { checks++; assert.strictEqual(a, b, `${m}: ${a} !== ${b}`); };
const ok = (c, m) => { checks++; assert.ok(c, m); };

// Stub DB/MikroTik/settings/logger agar nocService + briefing termuat
// tanpa menyentuh server live.
const dbStub = {
  prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) }),
  exec: () => {}, getAppSetting: () => ({}), saveAppSetting: () => {}
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: async () => ({ data: [] }) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') {
    return { getAllRouters: () => [], getConnection: async () => null };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => d, getSettings: () => ({}),
      getCurrentDateInTimezone: () => '2026-12-23' };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};

const noc = require(path.join(root, 'services/nocService.js'));
const I = noc._internals;
const roles = require(path.join(root, 'utils/mikrotikInterfaceRoles.js'));
const acsSrc = require(path.join(root, 'utils/acsSources.js'));
const now = Date.now();
const fresh = now - 60_000;
const stale = now - 3600_000;

// ─── Kata kunci port: batas kata ────────────────────────────────────
for (const name of ['ether9-plan', 'ether8-front', 'responsive', 'wanita-ether',
  'control-room', 'myclient', 'ether7-plant']) {
  eq(I.hasRoleKeyword(name, ''), false, `bukan peran: ${name}`);
  eq(I.classifyInterface({ name, running: 'false', disabled: 'false',
    'rx-byte': '0', 'tx-byte': '0' }).status, 'unused',
    `port kosong tanpa alarm: ${name}`);
}
for (const name of ['ether2-LAN1', 'olt2', 'hotspotVoucher', 'vlan100-pppoe',
  'ether1-WAN', 'pon1']) {
  eq(I.hasRoleKeyword(name, ''), true, `peran terbaca: ${name}`);
}
eq(roles.recommendation({ name: 'ether9-plan', running: true }, null).score < 35,
  true, 'plan tidak dihukum sebagai LAN distribusi');
eq(roles.chooseUplinkWithSource(
  [{ name: 'ether1-plan', running: true }, { name: 'ether2', running: true }],
  {}, 1, null).name, 'ether1-plan', 'plan bukan special, ether1 tetap kandidat');

// ─── Dedupe induk-anak bridge/VLAN: alarm akar saja ─────────────────
const ifaces = [
  { name: 'ether4', type: 'ether', alarm: true, running: false },
  { name: 'vlan100', type: 'vlan', alarm: true, running: false, vlanParent: 'ether4' },
  { name: 'vlan200', type: 'vlan', alarm: true, running: false, vlanParent: 'ether4' },
  { name: 'bridge-dist', type: 'bridge', alarm: true, running: false },
  { name: 'ether5', type: 'ether', alarm: true, running: false, bridgePort: 'bridge-dist' },
  { name: 'vlan300', type: 'vlan', alarm: true, running: false, vlanParent: 'bridge-dist' },
  { name: 'bridge-ok', type: 'bridge', alarm: true, running: false },
  { name: 'ether6', type: 'ether', alarm: false, running: true, bridgePort: 'bridge-ok' },
  { name: 'ether1', type: 'ether', alarm: false, running: true }
];
const ded = roles.dedupeInterfaceAlarms(ifaces);
eq(ded.roots.map(r => r.name).join(','), 'ether4,ether5,bridge-ok',
  'akar alarm: fisik + bridge yang anggotanya up');
eq(ded.suppressed.map(x => x.name).join(','), 'vlan100,vlan200,bridge-dist,vlan300',
  'anak bridge/VLAN disembunyikan ke akar');
eq(ded.roots[0].alarmSuppressed.join(','), 'vlan100,vlan200', 'anak menempel ke akar');
eq(ded.interfaces.find(i => i.name === 'vlan100').alarm, true,
  'matrix anak tetap alarm/down apa adanya');

// ─── RX weak segar / LOS / pisah segar-basi ─────────────────────────
eq(acsSrc.classifyRx(-25), 'weak', '-25 lemah');
eq(acsSrc.classifyRx(-26.99), 'weak', '-26,99 lemah');
eq(acsSrc.classifyRx(-27), 'critical', '-27 kritis');
eq(acsSrc.classifyRx(-24.99), 'ok', '-24,99 sehat');
eq(acsSrc.classifyRx(0), 'los', '0 LOS');
eq(acsSrc.extractRxInfoFromDevice(
  { VirtualParameters: { RXPower: { _value: 65535 } } }).los, true, '65535 LOS');
eq(I.evaluateOnt(-25, new Date(fresh), now).weak, true, 'weak segar');
eq(I.evaluateOnt(-25, new Date(stale), now).weak, false, 'weak basi bukan weak segar');
eq(I.evaluateOnt(-25, new Date(stale), now).staleWeak, true, 'weak basi terpisah');
eq(I.evaluateOnt(0, new Date(fresh), now).critical, true, 'LOS segar kritis');
eq(I.evaluateOnt(0, new Date(stale), now).staleCritical, true, 'LOS basi kritis-basi');

const tally = I.tallyOntDevices([
  { label: 'WEAK-25', rx: -25, lastInformMs: fresh },
  { label: 'WEAK-269', rx: -26.9, lastInformMs: fresh },
  { label: 'WEAK-BASI', rx: -26, lastInformMs: stale },
  { label: 'KRITIS', rx: -28, lastInformMs: fresh },
  { label: 'KRITIS-BASI', rx: -31, lastInformMs: stale },
  { label: 'LOS', rx: null, los: true, lastInformMs: fresh },
  { label: 'LOS-BASI', rx: null, los: true, lastInformMs: stale },
  { label: 'SEHAT', rx: -20, lastInformMs: fresh },
  { label: 'TAKTERBACA', rx: null, lastInformMs: fresh }
], now);
eq(tally.weak, 2, 'weak segar -27<rx<=-25');
eq(tally.rxWeak, 2, 'alias rxWeak sama');
eq(tally.staleWeak, 1, 'weak basi terpisah');
eq(tally.critical, 2, 'kritis segar termasuk LOS segar');
eq(tally.staleCritical, 2, 'kritis basi termasuk LOS basi');
eq(tally.losCount, 2, 'losCount total di tally');
eq(tally.losFresh, 1, 'losFresh');
eq(tally.losStale, 1, 'losStale');
eq(tally.rxUnknown, 1, 'LOS bukan rxUnknown');
eq(tally.worstRxFresh.map(x => x.label).join(','), 'LOS,KRITIS',
  'worstRxFresh hanya segar, LOS terdepan');
eq(tally.worstRxStale.map(x => x.label).join(','), 'LOS-BASI,KRITIS-BASI',
  'worstRxStale hanya basi');
eq(tally.weakRx.map(x => x.label).join(','), 'WEAK-269,WEAK-25',
  'daftar weak segar urut terburuk');
eq(tally.worstRxTotal, 4, 'worstRxTotal gabungan kompatibilitas');

// ─── Redaman OK hanya weak0 unknown0 tidak partial (+kritis/LOS 0) ──
const acsOk = { available: true, pending: false, partial: false, stale: false,
  total: 10, critical: 0, staleCritical: 0, weak: 0, losCount: 0, rxUnknown: 0 };
eq(I.opticalOk(acsOk), true, 'redaman OK terbukti');
for (const patch of [{ weak: 1 }, { rxUnknown: 1 }, { partial: true },
  { critical: 1 }, { staleCritical: 1 }, { losCount: 1 }, { stale: true },
  { available: false }, { total: 0 }]) {
  eq(I.opticalOk({ ...acsOk, ...patch }), false,
    `redaman tidak OK: ${JSON.stringify(patch)}`);
}

// ─── Satu alerts[]: port+PON+RX, warning, health reasons ───────────
const oltPon = I.shapePonHealth({
  onus_total: 229, onus_online: 227, onus_offline: 2,
  cached_at: new Date(now).toISOString(),
  olts_summary: [{ id: 1, name: 'OLT HSGQ', status: 'Online',
    pon_type: null, detected_pon_type: 'epon' }],
  onus: [
    ...Array.from({ length: 64 }, () => ({ pon_port: 1, olt_id: 1, online: true })),
    ...Array.from({ length: 63 }, () => ({ pon_port: 2, olt_id: 1, online: true })),
    ...Array.from({ length: 51 }, () => ({ pon_port: 3, olt_id: 1, online: true })),
    ...Array.from({ length: 51 }, () => ({ pon_port: 4, olt_id: 1, online: true }))
  ]
}, now);
const acs = { configured: true, available: true, pending: false, partial: false,
  stale: false, total: 9, online: 5, critical: tally.critical,
  staleCritical: tally.staleCritical, weak: tally.weak,
  losCount: tally.losCount, losFresh: tally.losFresh,
  rxUnknown: tally.rxUnknown, redamanOk: false };
const groups = [{ routerId: 1, routerName: 'MikroTik PPPoE', interfaces: ifaces }];
let alerts = I.buildNocAlerts({ interfaceGroups: groups, acs, oltPon, now });
const byType = Object.fromEntries(alerts.map(a => [a.type, a]));
for (const t of ['interface-down', 'pon-full', 'pon-near', 'rx-critical',
  'rx-weak', 'rx-stale-critical', 'rx-unknown']) {
  ok(byType[t], `alert ada: ${t}`);
  eq(byType[t].id, t, `id alert = type: ${t}`);
  ok('severity' in byType[t] && 'count' in byType[t] && 'stale' in byType[t],
    `bentuk alert {id,type,severity,count,stale}: ${t}`);
}
eq(byType['interface-down'].count, 3, 'interface-down hitung akar saja');
eq(byType['pon-full'].count, 1, 'pon-full 1');
eq(byType['pon-near'].count, 1, 'pon-near 1 (penuh tidak dobel)');
eq(byType['rx-weak'].count, 2, 'rx-weak dari tally segar');
eq(byType['rx-stale-critical'].stale, true, 'rx-stale-critical stale');
eq(byType['rx-critical'].losCount, 2, 'rx-critical membawa losCount');
const warning = I.alertWarningMessages(alerts, []).join(' • ');
for (const frag of ['Jalur putus', 'PON penuh', 'PON hampir penuh',
  'redaman kritis', 'redaman lemah', 'data basi']) {
  ok(warning.includes(frag), `warning memuat: ${frag}`);
}
const health = I.nocHealth({ alerts, acs, oltPon, warning, timestamp: now }, now);
for (const r of ['interface-down', 'pon-full', 'pon-near', 'rx-weak',
  'rx-stale-critical', 'rx-critical']) {
  ok(health.reasons.includes(r), `health reason: ${r}`);
}
eq(health.degraded, true, 'health degraded oleh alert');
// Payload lama tanpa alerts tetap dinilai dari angka langsung.
const legacy = I.nocHealth({ acs, oltPon, interfaces: ifaces, timestamp: now }, now);
for (const r of ['interface-down', 'pon-full', 'pon-near', 'rx-weak', 'rx-stale-critical']) {
  ok(legacy.reasons.includes(r), `health legacy reason: ${r}`);
}
// Sehat total: tidak ada alert, health operational.
const healthy = I.buildNocAlerts({
  interfaceGroups: [{ routerId: 1, routerName: 'R',
    interfaces: [{ name: 'ether1', alarm: false, running: true }] }],
  acs: { ...acsOk, configured: true }, oltPon: { configured: true,
    pending: false, stale: false, partial: false, pons: [] }, now });
eq(healthy.length, 0, 'sehat = alerts kosong');

// ─── Debounce port: flap 1 poll tidak alarm, down nyata tertunda 1 ──
const state = new Map();
const downGroups = [{ routerId: 1, routerName: 'R',
  interfaces: [{ name: 'ether4', type: 'ether', alarm: true, running: false }] }];
const upGroups = [{ routerId: 1, routerName: 'R',
  interfaces: [{ name: 'ether4', type: 'ether', alarm: false, running: true }] }];
const deb = (g, t) => I.buildNocAlerts({ interfaceGroups: g,
  acs: { ...acsOk, configured: true }, oltPon: { pons: [] },
  now: t, debounceState: state })
  .filter(a => a.type === 'interface-down').length;
eq(deb(downGroups, now), 0, 'down poll pertama belum alarm (debounce)');
eq(deb(downGroups, now + 1000), 0, 'down <2,5 dtk belum alarm');
eq(deb(downGroups, now + 3000), 1, 'down menetap >=2,5 dtk alarm');
eq(deb(upGroups, now + 4000), 0, 'pulih = alarm hilang');
eq(deb(downGroups, now + 5000), 0, 'down lagi di-debounce dari awal (flap)');
eq(deb(upGroups, now + 6000), 0, 'flap pulih sebelum alarm');

// ─── PON: total null, unmatched partial, detected, refresh gagal ───
const hNull = I.shapePonHealth({ onus_total: null, onus_online: null,
  onus_offline: null, partial: true,
  olts_summary: [{ id: 1, name: 'OLT', status: 'Offline',
    detected_pon_type: 'EPON', error: 'timeout' }], onus: [] }, now);
eq(hNull.total, null, 'total PON null bukan 0');
eq(hNull.partial, true, 'OLT gagal partial');
const hUn = I.shapePonHealth({ onus_total: 2, onus_online: 2, onus_offline: 0,
  cached_at: new Date(now).toISOString(),
  olts_summary: [{ id: 1, name: 'OLT A', status: 'Online', detected_pon_type: 'gpon' }],
  onus: [{ pon_port: 1, olt_id: 1, online: true },
    { pon_port: 1, olt_id: 99, online: true }] }, now);
eq(hUn.pons[0].capacity, 128, 'detected gpon kapasitas 128');
eq(hUn.pons[0].onuCount, 1, 'ONU olt asing tidak menempel OLT pertama');
eq(hUn.unmatchedOnuCount, 1, 'unmatched terhitung');
eq(hUn.partial, true, 'unmatched = partial');
// Refresh gagal mempertahankan data terakhir berflag stale + umur.
const aged = I.withOltPonAge({ ...oltPon, stale: false,
  refreshError: 'Refresh data PON gagal', fetchedAt: now - 600_000 }, now);
eq(aged.stale, true, 'refresh gagal = stale');
eq(aged.ageMs, 600_000, 'umur data PON nyata');

// ─── Sumber OLT: ringkasan/Telnet/total null (assert sumber) ───────
const oltSrc = fs.readFileSync(path.join(root, 'services/oltService.js'), 'utf8');
ok(oltSrc.includes('detected_pon_type: s.detected_pon_type || null'),
  'ringkasan OLT meneruskan detected_pon_type');
ok((oltSrc.match(/stats\.pon_type = stats\.detected_pon_type/g) || []).length >= 2,
  'pon_type jalur Telnet dari deteksi (dua jalur)');
ok(oltSrc.includes('onus_total: totalsComplete ? onus_total : null'),
  'total gabungan OLT null bila tidak lengkap');
ok(oltSrc.includes('partial: !totalsComplete'),
  'agregat OLT partial bila ada yang gagal');

// ─── Briefing sinkron ───────────────────────────────────────────────
delete require.cache[require.resolve(path.join(root, 'services/morningBriefingService.js'))];
const briefing = require(path.join(root, 'services/morningBriefingService.js'));
const msg = briefing.formatBriefingMessage({
  network: { activePppoe: 10, categories: null, totalAcs: 9, onlineAcs: 5,
    offlineAcs: 4, criticalOptical: [{ displayLabel: 'LOS-ONT', rx: 'LOS' }],
    offlineOnt: [], offlineOntTotal: 0, criticalCount: 2, staleCritical: 2,
    rxUnknown: 1, weakCount: 2, losCount: 2, losFresh: 1, redamanOk: false,
    acsConfigured: true, acsAvailable: true, acsPartial: false,
    nocAlerts: [{ type: 'pon-full', message: 'PON penuh: PON 1 64/64 ONU' },
      { type: 'interface-down', message: 'Jalur putus: MikroTik PPPoE: ether4' }] },
  invoices: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 },
    unpaid: { count: 0, total: 0 } },
  vouchers: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 } },
  security: { autoBlock: true, blockedIps: 0, blockedMacs: 0, attacksLast24h: 0 },
  tickets: { openCount: 0, sampleTickets: [], closedYesterday: 0 },
  customers: { total: 10, active: 10, suspended: 0 },
  system: { cpuLoad: '0.1', ramUsed: '10%', diskUsed: '10%' },
  olt: { total: null, online: null, offline: null, weak: null, partial: true },
  birthdays: []
});
ok(msg.includes('RX Kritis/LOS segar: *2*'), 'briefing kritis segar');
ok(msg.includes('Lemah segar'), 'briefing weak segar');
ok(msg.includes('PON penuh: PON 1'), 'briefing alert PON dari alerts[]');
ok(msg.includes('Jalur putus'), 'briefing alert port dari alerts[]');
ok(msg.includes('ONU OLT: *belum terbaca*'), 'briefing OLT total null jujur');

// ─── Admin AI redaman (ekstrak fungsi murni) ────────────────────────
const aiSrc = fs.readFileSync(path.join(root, 'services/adminAiTools.js'), 'utf8');
const fnStart = aiSrc.indexOf('function redamanDescription');
const fnEnd = aiSrc.indexOf('/**\n * Deklarasi Tools');
const redamanDescription = new Function('classifyRx', 'normalizeRxDbm',
  aiSrc.slice(fnStart, fnEnd) + '; return redamanDescription;')(
  acsSrc.classifyRx, acsSrc.normalizeRxDbm);
eq(redamanDescription(-26).cls, 'weak', 'AI -26 lemah (bukan cukup baik)');
eq(redamanDescription(-28).cls, 'critical', 'AI -28 kritis (bukan agak lemah)');
eq(redamanDescription(0).cls, 'los', 'AI 0 LOS');
eq(redamanDescription(-20).cls, 'ok', 'AI -20 sehat');
eq(redamanDescription(null).cls, 'unknown', 'AI null belum terbaca');

// ─── Publik: alerts tanpa nama, health reasons kode saja ───────────
const pub = noc.toPublicNocData({
  ok: true, offline: false, warning: 'x', timestamp: now, alerts,
  health: { status: 'degraded', degraded: true, reasons: health.reasons,
    timestamp: now, ageMs: 0 },
  acs: { ...acs, worstRx: [], worstRxFresh: [], worstRxStale: [], weakRx: [],
    longestOffline: [] },
  oltPon, interfaces: ifaces, pppoeInterfaces: [], voucherInterfaces: [],
  clients: {}, hardware: {}, router: {}, traffic: {}
});
eq(pub.alerts.length, alerts.length, 'alert publik jumlah sama');
ok(pub.alerts.every(a => !('message' in a) && !('items' in a)),
  'alert publik tanpa pesan/nama port');
ok(pub.health.reasons.includes('pon-full'), 'health publik membawa reasons');
eq(pub.acs.weak, 2, 'ACS publik weak');
eq(pub.acs.losCount, 2, 'ACS publik losCount');
eq(pub.interfaces.find(i => i.name === 'vlan100').alarmSuppressedBy, 'ether4',
  'interface publik tahu alarm anak disembunyikan ke akar');

console.log(`OK test-audit-065716-noc-alert: ${checks} checks`);
