'use strict';
/* Regresi audit: (1) OLT sinyal lemah/traffic/cache/selisih ACS,
   (2) backup vs file kerja updater + update-last kosong/rusak,
   (3) mask secret MacroDroid + payload QRIS + WA pengirim dari sesi.
   Jalankan: node scripts/test-audit-olt-backup-secret.js */
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const Module = require('module');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };

// Stub modul native/berat agar service bisa dimuat tanpa node_modules.
const winstonStub = {
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  format: { combine: () => ({}), timestamp: () => ({}), json: () => ({}), colorize: () => ({}), simple: () => ({}), printf: (fn) => fn, errors: () => ({}) },
  transports: { File: class {}, Console: class {} },
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'net-snmp') return { Version2c: 1, ObjectType: {}, isVarbindError: () => true, createSession: () => ({ on() {}, close() {} }) };
  if (request === 'better-sqlite3') return class { prepare() { return { get: () => undefined, all: () => [], run: () => ({}) }; } };
  if (request === 'winston') return winstonStub;
  if (request === 'axios') return {};
  if (request.endsWith('config/genieacs')) return {};
  return origLoad.call(this, request, ...args);
};

/* --- (1) Ambang sinyal lemah konsisten --- */
const olt = require('../services/oltService');
const { isWeakRx, countWeakRx, WEAK_RX_THRESHOLD_DBM, CRITICAL_RX_THRESHOLD_DBM } = olt._internals;
eq(WEAK_RX_THRESHOLD_DBM, -25, 'ambang lemah -25');
eq(CRITICAL_RX_THRESHOLD_DBM, -27, 'ambang kritis NOC -27');
eq(isWeakRx(-24.99), false, 'Rx -24.99 tidak lemah');
eq(isWeakRx(-25), true, 'Rx -25 lemah');
eq(isWeakRx(-25.5), true, 'Rx <-25 lemah (kasus audit)');
eq(isWeakRx(-27), true, 'Rx -27 lemah+kritis');
eq(isWeakRx(null), false, 'Rx null bukan lemah');
eq(isWeakRx(0), false, 'Rx 0 sentinel bukan lemah');
eq(isWeakRx(-50), false, 'Rx -50 sentinel bukan lemah');
eq(countWeakRx([-20, -25.5, -28, null, 'N/A']), 2, 'hitung lemah dari Rx dikenal');
eq(countWeakRx([null, 'N/A']), null, 'Rx tak terbaca -> lemah null bukan 0');
eq(countWeakRx([-20, -21]), 0, 'semua Rx sehat -> 0 sah');

const oltSvc = read('services/oltService.js');
ok('traffic default null', oltSvc.includes('uplink_rx:   null'));
ok('counter mentah bukan rate', !oltSvc.includes('stats.uplink_rx = rxN'));
ok('force refresh cache', oltSvc.includes('forceRefresh') && read('routes/adminPortal.js').includes("req.query.refresh === '1'"));
const oltsView = read('views/admin/olts.ejs');
ok('label tidak terbaca dari OLT', oltsView.includes('tidak terbaca dari OLT'));
ok('traffic awal bukan 0 B', !oltsView.includes('id="stat-traffic-in">0 B'));
ok('kartu lemah berambang', oltsView.includes('Rx &le; -25 dBm'));
ok('catatan selisih OLT vs ACS', oltsView.includes('ACS hanya menghitung modem yang sudah'));
ok('umur cache menit + auto-poll basi', oltsView.includes('ageText(ageSec)') && oltsView.includes('oltStalePollCount < 8'));
ok('refresh paksa lewati cache', oltsView.includes('loadOltDashboard(id, true)'));
const admin = read('routes/adminPortal.js');
ok('dashboard warning ACS dihitung Rx', admin.includes('if (rx <= -25) weak++') && !admin.includes('warning: 0,'));
ok('dashboard banding OLT vs ACS', admin.includes('oltTotal') && admin.includes('acsTotal'));
const dash = read('views/admin/dashboard.ejs');
ok('dashboard jelaskan selisih', dash.includes('OLT menghitung semua ONU di PON'));
ok('dashboard warning null jujur', dash.includes("d.warning === null"));

/* --- (2) Backup vs updater --- */
const backupSvc = require('../services/backupService');
eq(backupSvc.classifyBackupFile('gobesnet-update-last.json'), null, 'update-last bukan backup');
eq(backupSvc.classifyBackupFile('gobesnet-update.log'), null, 'log updater bukan backup');
eq(backupSvc.classifyBackupFile('helper-config.json'), null, 'helper-config bukan backup');
eq(backupSvc.classifyBackupFile('settings_20261221_010000.json'), 'settings', 'settings backup sah');
eq(backupSvc.classifyBackupFile('uploaded_settings_123_x.json'), 'settings', 'upload settings sah');
eq(backupSvc.classifyBackupFile('billing_db_20261221_010000.db'), 'database', 'db backup sah');
eq(backupSvc.classifyBackupFile('billing_backup_2026-12-21T01-00-00.db'), 'database', 'db backup API sah');
ok('file kosong disaring daftar backup', read('services/backupService.js').includes('stats.size <= 0'));

const upd = require('../services/gobesnetUpdateService');
const helper = require('../services/gobesnetUpdateHelper');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit-'));
try {
  // File kosong 0 KB diperbaiki jadi JSON valid berstatus unknown.
  fs.mkdirSync(path.join(tmp, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'), '');
  const repaired = upd.getLastResult(tmp);
  eq(repaired.status, 'unknown', 'file kosong -> status unknown');
  eq(repaired.repaired, true, 'file kosong ditandai repaired');
  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'), 'utf8'));
  eq(onDisk.status, 'unknown', 'file di disk kini JSON valid');
  ok('file hasil tidak kosong', fs.statSync(path.join(tmp, 'backups', 'gobesnet-update-last.json')).size > 0);
  // File rusak juga diperbaiki; file tidak ada tetap null.
  fs.writeFileSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'), '{rusak');
  eq(upd.getLastResult(tmp).status, 'unknown', 'file rusak diperbaiki');
  fs.rmSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'));
  eq(upd.getLastResult(tmp), null, 'belum pernah update -> null');
  // Tulis atomik service + helper: isi valid, tanpa tmp tertinggal.
  upd.writeResult(tmp, { ok: true, status: 'success', version: 'x', log: [] });
  eq(JSON.parse(fs.readFileSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'), 'utf8')).status,
    'success', 'writeResult service valid');
  helper.writeResult(tmp, { ok: true, status: 'success', version: 'y', log: [] });
  eq(JSON.parse(fs.readFileSync(path.join(tmp, 'backups', 'gobesnet-update-last.json'), 'utf8')).version,
    'y', 'writeResult helper valid');
  eq(fs.readdirSync(path.join(tmp, 'backups')).filter((f) => f.endsWith('.tmp')).length, 0,
    'tidak ada tmp tertinggal');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
ok('writeResult fsync+rename', read('services/gobesnetUpdateService.js').includes('fs.fsyncSync(fd)') &&
  read('services/gobesnetUpdateHelper.js').includes('fs.fsyncSync(fd)'));

/* --- (3) Mask secret + QRIS + WA pengirim --- */
const settingsView = read('views/admin/settings.ejs');
ok('secret MacroDroid tidak ditanam dan tidak di URL', !settingsView.includes('MY_WEBHOOK_SECRET') &&
  !settingsView.includes('secret_key=') &&
  settingsView.includes("'/api/webhook/v1/payment-notif'") &&
  settingsView.includes('x-webhook-token'));
ok('salin via endpoint admin', settingsView.includes('/admin/api/settings/macro-webhook-url') &&
  /\/api\/settings\/macro-webhook-url', requireAdminSession, restrictToAdmin/.test(admin));
ok('endpoint salin no-store', admin.includes("res.set('Cache-Control', 'no-store')"));
ok('payload QRIS tidak ditanam', !settingsView.includes('settings.qris_static_payload') &&
  !settingsView.includes('settings.donation_qris_payload'));
ok('payload QRIS kosong=tetap', admin.includes("'qris_static_payload', 'donation_qris_payload'") &&
  settingsView.includes('kosongkan bila tidak diubah'));
ok('flag tersimpan tanpa nilai', admin.includes('qrisStaticPayloadSaved: Boolean'));
ok('WA pengirim dari sesi terhubung', admin.includes('waConnectedPhone') &&
  read('views/admin/whatsapp.ejs').includes('Terisi otomatis dari nomor sesi WhatsApp'));
ok('WA pengirim diisi saat sesi open', read('views/admin/whatsapp.ejs').includes("getElementById('meta_business_phone')"));

console.log(`\n${n} pemeriksaan lulus.`);
