'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const auditSvc = read('services/auditTrailService.js');
ok(auditSvc.includes("strftime('%Y-%m-%dT%H:%M:%SZ','now')"), 'audit baru ISO UTC eksplisit');
ok(auditSvc.includes("created.replace(' ', 'T') + 'Z'"), 'audit lama naive UTC dinormalisasi');
ok(auditSvc.includes('ORDER BY id DESC'), 'audit urut id');
ok(auditSvc.includes('catch (_) { details = { message:'), 'details rusak tidak kosongkan daftar');
ok(read('services/outageWatchdogService.js').includes("require('./auditTrailService').logAuditTrail"),
  'outage audit satu pintu');
const auditView = read('views/admin/audit_logs.ejs');
ok(auditView.includes('actionLabel(a.action)') && auditView.includes('entityLabel(e.entity_type)'),
  'filter audit label Indonesia');
ok(auditView.includes('audit-tbl') && auditView.includes('audit-filters'), 'kolom/filter audit lebar wrap');
ok(!auditView.includes('><%= a.action %></option>'), 'filter aksi tidak mentah');

const ew = read('views/admin/settings.ejs');
ok(ew.includes('ew-log-table') && ew.includes('width:200px">Status'), 'status e-wallet 200px');
ok(ew.includes("logsOnly ? t('admin.settings.ewallet_logs.title'"), 'judul e-wallet satu di topbar');
ok(ew.includes("'badge bs'") || ew.includes("? 'bs'"), 'badge status e-wallet berwarna');
ok(!ew.includes('Log Notifikasi E-Wallet (Webhook)'), 'judul e-wallet tanpa dobel webhook');

const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes("toFixed(2).replace('.', ',')"), 'NOC desimal koma');
ok(!noc.includes('PPPoE (MikroTik PPPoE)') && !noc.includes('Voucher (MikroTik Voucher)'),
  'NOC label router tidak dobel');
ok(noc.includes('Rincian Peringatan') && noc.includes('Tertinggi di grafik'), 'NOC judul tidak dobel/Inggris');
ok(noc.includes("'acs-offline':'ACS belum terhubung'"), 'NOC alasan health Indonesia');

const mon = read('views/admin/monitoring.ejs');
ok(mon.includes("String(healthStatus.metrics.system.cpu.usage).replace('.', ',')"),
  'Monitoring desimal koma');
ok(mon.includes('alert.action_label') && mon.includes('Blokir Otomatis'), 'Monitoring insiden terbaca');
ok(!mon.includes('Muat Ulang Data'), 'Monitoring tombol muat ulang tidak dobel');
ok(read('services/securityWatchdogService.js').includes('created_at_label'),
  'insiden keamanan jam WIB + label');

// Jam: naive UTC lama 08.05 -> ISO Z -> WIB 15.05 (logika format sama settingsManager).
const instant = new Date('2026-12-22 08:05:06'.replace(' ', 'T') + 'Z');
ok(instant.toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) === '15:05',
  '08.05 UTC tampil 15.05 WIB');
console.log(`\n${n} tes lulus`);
