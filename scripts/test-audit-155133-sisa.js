'use strict';
// Sisa audit live 155133 + routing seller 155659:
// e-wallet judul ganda, NOC stok ribuan/@@/label Indonesia,
// Monitoring label/log galat Indonesia. Pembayaran tidak disentuh.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, `${label}: ${a} !== ${b}`); n++; console.log('ok -', label); };

// --- E-wallet judul ganda (tampilan saja) ---
const ew = require('../utils/ewalletLog');
eq(ew.dedupeEwalletTitle('Transfer masuk Transfer masuk • Rp180.150'),
  'Transfer masuk • Rp180.150', 'judul ganda bullet runtuh');
eq(ew.dedupeEwalletTitle('Transfer masuk Transfer masuk Rp50.123 dari BUDI'),
  'Transfer masuk Rp50.123 dari BUDI', 'judul ganda tanpa bullet runtuh');
eq(ew.dedupeEwalletTitle('DANA DANA • halo'), 'DANA • halo', 'judul satu kata ganda runtuh');
eq(ew.dedupeEwalletTitle('Transfer masuk • Rp1'), 'Transfer masuk • Rp1',
  'judul tunggal tidak berubah');
eq(ew.dedupeEwalletTitle('Rp50.123 Rp50.123 masuk'), 'Rp50.123 Rp50.123 masuk',
  'nominal dobel tidak diruntuhkan');
const row = { content: 'Transfer masuk Transfer masuk Rp180.150', parsed_ok: 1 };
const dec = ew.decorateEwalletLog(row);
eq(dec.content, row.content, 'content mentah tetap utuh');
eq(dec.content_display, 'Transfer masuk Rp180.150', 'content_display bersih');
eq(dec.log_status, 'belum_cocok', 'klasifikasi no3 tidak berubah');
ok(read('services/adminAiTools.js').includes('r.content_display || r.content'),
  'AI tools memakai content_display');

// --- Routing seller 155659 tetap ---
const agent = read('services/agentService.js');
ok(agent.includes('VOUCHER TERJUAL SELLER'), 'laporan seller ada');
ok(read('views/admin/whatsapp.ejs').includes('laporan voucher terjual seller hanya Telegram'),
  'label WA seller hanya Telegram');

// --- NOC ---
const noc = read('views/admin/mikrotik_display.ejs');
const helperSrc = noc.slice(noc.indexOf('function escapeHtml'),
  noc.indexOf('/* ONT-RINCIAN-HELPER-END */'));
const H = vm.runInNewContext(helperSrc +
  ';({ fmtIdTrim, cleanNocName, ontAlertRowHtml })');
eq(H.fmtIdTrim(4681, 0), '4.681', 'stok ribuan pemisah titik');
eq(H.cleanNocName('ADANG@@CLG-ADANG69'), 'ADANG • CLG-ADANG69', '@@ jadi pemisah rapi');
eq(H.cleanNocName('@@NEW-AP'), 'NEW-AP', '@@ awalan hilang');
eq(H.cleanNocName('budi@pppoe'), 'budi@pppoe', '@ tunggal secret utuh');
const html = H.ontAlertRowHtml(
  { customerName: 'ADANG@@CLG-ADANG69', secretName: 'ADANG@@CLG-ADANG69',
    category: 'customer', online: false, offlineMs: 3600000, rx: -28 }, 'offline');
ok(!html.includes('@@'), 'baris ONT tanpa @@ mentah');
ok(noc.includes("fmtIdTrim(voucherStock.availableStock, 0)"), 'stok voucher format ribuan');
ok(noc.includes("fmtIdTrim(earlyStock.availableStock, 0)"), 'stok awal format ribuan');
for (const buruk of ['Terisolir (Suspended)', 'Brute Force Block', 'MIKROTIK OFFLINE',
  'LINK DOWN', 'User Voucher Online', 'Backup Terakhir', 'System Hardware',
  'CPU Load', 'MB Free', 'Storage / Disk', 'LIVE TELEMETRY', 'NOC AI ASSISTANT']) {
  ok(!noc.includes(buruk), `label Inggris hilang: ${buruk}`);
}

// --- Monitoring ---
const mon = read('views/admin/monitoring.ejs');
const mHelper = mon.slice(mon.indexOf('  // Desimal tampil koma'),
  mon.indexOf('%>', mon.indexOf('  // Desimal tampil koma')));
const M = vm.runInNewContext(mHelper + ';({ labelTabel })');
eq(M.labelTabel('mikrotik_intrusion_logs'), 'Mikrotik Penyusupan Log',
  'tabel penyusupan Indonesia');
eq(M.labelTabel('sidebar_settings'), 'Menu Samping Pengaturan', 'tabel sidebar Indonesia');
ok(!mon.includes('Info Database'), 'label Info Basis Data');
const diag = read('services/diagnosticsService.js');
const dHelper = diag.slice(diag.indexOf('// Pesan galat Inggris umum'),
  diag.indexOf('function getRecentErrors'));
const D = vm.runInNewContext(dHelper + ';({ terjemahPesanGalat, formatErrorLogLine })');
eq(D.terjemahPesanGalat('Error getting devices'), 'Gagal mengambil devices',
  'log galat Error getting Indonesia');
ok(D.terjemahPesanGalat('connect ECONNREFUSED').includes('koneksi ditolak'),
  'ECONNREFUSED Indonesia');
ok(D.formatErrorLogLine('2026-12-21 06:12:31 error: Error getting devices')
  .includes('WIB — Gagal mengambil'), 'log galat WIB + Indonesia');

ok(D.formatErrorLogLine(JSON.stringify({ timestamp: '2026-12-22T08:05:06Z', message: '[OLT] SNMP timeout' }))
  .includes('15.05.06 WIB'), 'log JSON jam WIB tidak hilang');
ok(D.formatErrorLogLine('2026-12-22 08:05:06 error: gagal {"error":{"message":"sesi putus"}}')
  .includes('{"error":{"message":"sesi putus"}}'), 'JSON mentah utuh khusus admin');
ok(!D.formatErrorLogLine('2026-12-22 08:05:06 error: gagal {"error":{"message":"sesi putus"}}')
  .includes('[object Object]'), 'JSON bersarang tidak object mentah');
ok(D.formatErrorLogLine('2026-12-22 08:05:06 error: password=rahasia123 gagal')
  .includes('password=rahasia123'), 'secret log utuh khusus admin');
ok(!D.formatErrorLogLine('2026-12-22 08:05:06 error: [MikroTik] Failed to get sessions: connect ETIMEDOUT')
  .match(/Failed|ETIMEDOUT/), 'galat MikroTik Inggris diterjemahkan');

console.log(`\n${n} lulus`);
