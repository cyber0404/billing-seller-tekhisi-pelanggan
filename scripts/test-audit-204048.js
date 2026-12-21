'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

const wa = read('services/whatsappBot.mjs');
const route = read('routes/adminPortal.js');
const waView = read('views/admin/whatsapp.ejs');
const noc = read('services/nocService.js');
const nocView = read('views/admin/mikrotik_display.ejs');
const stats = require('../utils/nocTrafficStats');

ok(wa.includes('getWhatsappStatusSnapshot'), 'snapshot WA eksplisit');
ok(wa.includes('senderPhone:'), 'nomor pengirim di snapshot');
ok(wa.includes('scheduleWaReconnect'), 'reconnect satu timer');
ok(wa.includes('waSocketGeneration'), 'socket lama tidak menimpa status');
ok(wa.includes('whatsappStatus.phoneNumber ='), 'nomor sesi disimpan saat open');
ok(route.includes('getWhatsappStatusSnapshot().connection !== \'open\''), 'server menolak test saat putus');
ok(waView.includes('id="wa-test-btn" disabled'), 'tombol test awal nonaktif');
ok(waView.includes("testBtn.disabled = status.connection !== 'open'"), 'tombol test mengikuti status');

ok(noc.includes('lastGoodPppoeByRouter'), 'last-good PPPoE anti jatuh 0');
ok(noc.includes("startsWith('Timeout membaca')"), 'bundle berhenti sesudah timeout');
ok(noc.includes('sourcesAligned'), 'Peak hanya sumber se-waktu');
ok(noc.includes("role:${source.role}"), 'gabungan dedupe per peran');
ok(nocView.includes('Right panel early render'), 'panel kanan render awal terisolasi');
ok(noc.includes('suspended: billing.suspended ?? null'), 'panel kanan publik terisi agregat aman');

// Peak lama/kemarin tidak masuk agregasi hari ini.
const store = stats.createTrafficStatsStore({});
const at = Date.parse('2026-12-21T12:00:00+07:00');
let out = store.record({ at, sources: [], rxBps: 10e6, txBps: 2e6,
  peakRxBps: 900e6, peakTxBps: 100e6, peakAt: at - 86400000,
  peakConfirmed: true, rateKnown: true, complete: true });
ok(!out.peakToday, 'peak kemarin ditolak');
out = store.record({ at: at + 1000, sources: [], rxBps: 10e6, txBps: 2e6,
  peakRxBps: 100e6, peakTxBps: 20e6, peakAt: at + 1000,
  peakConfirmed: true, rateKnown: true, complete: true });
ok(out.peakToday && out.peakToday.totalMbps === 120, 'peak segar satu sampel tercatat');

console.log(`test-audit-204048: ${n} lulus`);
