'use strict';
// Papan/RouterOS/frekuensi tampil di /noc publik (keputusan Imam
// 28 Des 2026), voltase sensor nama varian terbaca, label suhu
// jujur, uptime tidak terpotong tanpa satuan.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { _internals } = require('../services/nocService');
const { parseHealth, publicHardware } = _internals;

// Payload publik membawa papan/versi/frekuensi asli.
const pub = publicHardware({
  id: 1, name: 'PPPoE', role: 'pppoe', configured: true, connected: true,
  resourceAvailable: true, boardName: 'RB5009UG+S+IN',
  version: '7.24.7 (long-term)', cpuCount: 4, cpuFrequency: 1400,
  cpuLoad: 40, uptime: '19h48m39s', voltage: 24.1, temperature: 40,
  voltageSource: 'input-voltage', temperatureSource: 'cpu-temperature'
});
assert.strictEqual(pub.boardName, 'RB5009UG+S+IN');
assert.strictEqual(pub.version, '7.24.7 (long-term)');
assert.strictEqual(pub.cpuFrequency, 1400);
assert.strictEqual(pub.voltageSource, 'input-voltage');
assert.strictEqual(pub.temperatureSource, 'cpu-temperature');
// Belum terbaca tetap jujur, bukan karangan.
const kosong = publicHardware({ id: 2 });
assert.strictEqual(kosong.boardName, 'MikroTik');
assert.strictEqual(kosong.version, '-');
assert.strictEqual(kosong.cpuFrequency, null);

// Voltase: nama sensor varian + mV tanpa type terbaca.
assert.strictEqual(parseHealth([{ name: 'input-voltage', value: '24.1', type: 'V' }]).voltage, 24.1);
assert.strictEqual(parseHealth([{ name: 'supply-voltage', value: '25300' }]).voltage, 25.3);
assert.strictEqual(parseHealth([{ name: 'psu1-voltage', value: '12.0', type: 'V' }]).voltage, 12);
assert.strictEqual(parseHealth([{ name: 'voltage', value: '24100', type: 'mV' }]).voltage, 24.1);
assert.strictEqual(parseHealth([{ 'input-voltage': '24.1' }]).voltage, 24.1);
// Sentinel/di luar rentang tetap ditolak jujur.
assert.strictEqual(parseHealth([{ name: 'voltage', value: '0', type: 'V' }]).voltage, null);
assert.strictEqual(parseHealth([{ name: 'voltage', value: '999999', type: 'V' }]).voltage, null);
assert.strictEqual(parseHealth([]).voltage, null);

// Suhu: papan didahulukan dari CPU, sumber tercatat untuk label.
const suhu = parseHealth([
  { name: 'cpu-temperature', value: '55', type: 'C' },
  { name: 'board-temperature1', value: '40', type: 'C' }
]);
assert.strictEqual(suhu.temperature, 40);
assert.strictEqual(suhu.temperatureSource, 'board-temperature1');
const suhuCpu = parseHealth([{ name: 'cpu-temperature', value: '55', type: 'C' }]);
assert.strictEqual(suhuCpu.temperatureSource, 'cpu-temperature');

// Tampilan: label suhu dinamis + uptime detik bersatuan/dihilangkan.
const view = fs.readFileSync(
  path.join(__dirname, '..', 'views', 'admin', 'mikrotik_display.ejs'), 'utf8');
assert.ok(view.includes('hw-<%= hw.key %>-temp-label'), 'label suhu punya id');
assert.ok(view.includes("'Suhu CPU'") && view.includes("'Suhu Papan'"),
  'label suhu jujur CPU/papan');
assert.ok(view.includes("s: [' detik', 'dtk']"), 'detik uptime bersatuan');
assert.ok(!view.includes("s: ['', '']"), 'detik tanpa satuan hilang');

console.log('noc-hardware-publik-20261228: lulus');
