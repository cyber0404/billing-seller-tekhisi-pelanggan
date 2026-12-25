'use strict';
/** Regresi 2026-12-25: speedometer NOC 700-900 Mbps padahal MikroTik
 * LAN1 <500 Mbps. Internet masuk LAN1 tiap MikroTik: WAN hanya
 * ether1/sfp1, jeda sampel <0,9 detik tidak menggelembungkan rate,
 * rate live dari monitor-traffic router, puncak unduh/unggah terpisah. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, m) => { checks++; assert.strictEqual(a, b, `${m}: ${a} !== ${b}`); };
const ok = (c, m) => { checks++; assert.ok(c, m); };

const roles = require(path.join(root, 'utils/mikrotikInterfaceRoles.js'));
const ifaces = [
  { name: 'ether1-HIMNET', type: 'ether', running: true },
  { name: 'ether4-OLT', type: 'ether', running: true },
  { name: 'vlan100-pppoe', type: 'vlan', running: true },
  { name: 'bridge-lokal', type: 'bridge', running: true }
];
// Rute/manual menunjuk interface distribusi: tetap LAN1 yang dibaca.
eq(roles.chooseUplink(ifaces, {}, 1, 'ether4-OLT'), 'ether1-HIMNET', 'rute ether4 tidak mengalahkan LAN1');
eq(roles.chooseUplink(ifaces,
  { mikrotik_interface_roles: { 1: { 'vlan100-pppoe': 'uplink' } } }, 1, null),
  'ether1-HIMNET', 'manual VLAN tidak mengalahkan LAN1');
eq(roles.chooseUplinkWithSource(ifaces, {}, 1, 'ether1-HIMNET').source, 'route', 'LAN1 terbukti rute');
eq(roles.chooseUplink([{ name: 'ether1', type: 'ether', running: true },
  { name: 'ether2', type: 'ether', running: true }], {}, 2, 'ether2'),
  'ether1', 'voucher hanya ether1');
// LAN1 link-down: tetap LAN1, tidak pindah port diam-diam.
eq(roles.chooseUplink([{ name: 'ether1', type: 'ether', running: false },
  { name: 'ether2', type: 'ether', running: true }], {}, 2, 'ether2'),
  'ether1', 'LAN1 down tetap LAN1');
// Tanpa LAN1 sama sekali (perangkat lain): fallback lama tetap jalan.
eq(roles.chooseUplink([{ name: 'ether2-ISP', type: 'ether', running: true }], {}, 3, 'ether2-ISP'),
  'ether2-ISP', 'tanpa LAN1 fallback rute');
ok(roles.isLan1Interface({ name: 'ether1-HIMNET' }), 'ether1-HIMNET LAN1');
ok(!roles.isLan1Interface({ name: 'ether10' }), 'ether10 bukan LAN1');
ok(!roles.isLan1Interface({ name: '<pppoe-uji>', type: 'pppoe-in' }), 'sesi dinamis bukan LAN1');

const nocSrc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
ok(nocSrc.includes("'/interface/monitor-traffic'"), 'sampler live memakai monitor-traffic router');
ok(nocSrc.includes('rx-bits-per-second'), 'download dari rx-bits-per-second LAN1');
ok(nocSrc.includes('tx-bits-per-second'), 'upload dari tx-bits-per-second LAN1');
ok(nocSrc.includes('deltaSec < 0.9'), 'jeda <0,9 detik tidak menghitung rate');

const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
ok(ejs.includes('↓ ${fmtIdTrim(peakToday.rxMbps)} / ↑ ${fmtIdTrim(peakToday.txMbps)} Mbps'),
  'puncak tampil unduh/unggah terpisah');
ok(!ejs.includes('PUNCAK HARI INI ${escapeHtml(peakToday.hourLabel || \'\')}: ${escapeHtml(fmtIdTrim(peakTotalMbps))}'),
  'ticker puncak bukan total RX+TX');

console.log(`test-noc-wan-lan1-monitor-traffic: ${checks} pemeriksaan lulus`);
