'use strict';
/**
 * Regresi: laporan stok offline sinkron (APK) + stok kritis notif admin.
 * Server diuji fungsional dengan database sementara sungguhan;
 * APK diperiksa statis (cache stok, sinkron saat jaringan pulih,
 * percobaan berkala, anti kirim dobel).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

// ── APK: jalur offline laporan stok ──
const tech = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(tech.includes('store.putCache("stock_items"'), 'APK cache daftar stok sesudah muat online');
ok(tech.includes('cachedStockItems()') && tech.includes('stockCacheNote()'),
  'APK offline memakai daftar stok cache berlabel data terakhir');
ok(tech.includes('registerNetworkSync()') && tech.includes('onAvailable') &&
   tech.includes('store.syncQueue()'),
  'APK antrean terkirim otomatis saat jaringan pulih');
ok(tech.includes('startSyncRetryLoop()'), 'APK antrean dicoba lagi berkala selama halaman terbuka');
ok(tech.includes('alreadyQueued'), 'APK laporan stok sama yang masih antre tidak dikirim dobel');
ok(tech.includes('"stock_usage"'), 'APK laporan stok mandiri lewat antrean sync idempotent');
const poller = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
ok(poller.includes('/api/customer/app/admin/notifications'),
  'APK admin menerima semua tipe notifikasi termasuk stok kritis');

// ── Server: notif stok kritis + laporan stok baru ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-stok-kritis-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, message TEXT, priority TEXT, is_emergency INTEGER DEFAULT 0,
    status TEXT DEFAULT 'open', completed_at DATETIME, completion_notes TEXT);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT,
    pppoe_username TEXT, status TEXT DEFAULT 'active');
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE tech_monitor_events (id INTEGER PRIMARY KEY, type TEXT, severity TEXT, title TEXT, body TEXT);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT, employee_name TEXT,
    check_in_time TEXT, check_out_time TEXT, status TEXT);
  CREATE TABLE tech_daily_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, report_date TEXT, summary TEXT);
  CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5);
  CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER, quantity INTEGER DEFAULT 0, status TEXT DEFAULT 'available');
  CREATE TABLE tech_stock_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
    usage_status TEXT DEFAULT 'used', note TEXT DEFAULT '', status TEXT DEFAULT 'pending');
  CREATE TABLE tech_stock_report_items (id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER, quantity INTEGER DEFAULT 1);
  INSERT INTO technicians VALUES (1, 'Teknisi Uji');
  INSERT INTO inventory_items VALUES (1, 'Router', 'pcs', 2), (2, 'Ties', 'pcs', 10);
  INSERT INTO inventory_stock VALUES (1, 1, 1, 'available'), (2, 2, 100, 'available');
`);

// Suntik modul palsu sebelum service dimuat: db sementara, tanpa WA/backup.
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', { getSetting: () => false });
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
const adminNotify = require('../services/adminNotifyService');

const types = () => db.prepare(
  'SELECT type FROM admin_notifications WHERE created_ts > 0 ORDER BY id').all().map(r => r.type);
const count = t => types().filter(x => x === t).length;
let now = Date.now();

(async () => {
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_critical') === 0, 'baseline: stok lama yang sudah kritis tidak membanjiri notif');

  db.prepare("UPDATE inventory_stock SET quantity = 5 WHERE item_id = 1").run();
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_recovered') === 1, 'stok naik di atas ambang: kabar pulih sekali');

  db.prepare("UPDATE inventory_stock SET quantity = 2 WHERE item_id = 1").run();
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_critical') === 1, 'stok turun menyentuh ambang: notif kritis sekali');
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_critical') === 1, 'masih kritis: tidak spam tiap scan');

  db.prepare("UPDATE inventory_stock SET quantity = 1 WHERE item_id = 1").run();
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_critical') === 1, 'turun lagi tapi belum habis: tetap tidak spam');

  db.prepare("UPDATE inventory_stock SET quantity = 0 WHERE item_id = 1").run();
  await adminNotify.scanOnce(now += 1000);
  const habis = db.prepare(
    "SELECT severity, title FROM admin_notifications WHERE type = 'stock_critical' ORDER BY id DESC LIMIT 1").get();
  ok(count('stock_critical') === 2 && habis.severity === 'critical' && /habis/i.test(habis.title),
    'stok habis: notif kritis keras sekali lagi');
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_critical') === 2, 'tetap habis: tidak spam');

  db.prepare("INSERT INTO tech_stock_reports (id, technician_id, ticket_id, usage_status, note) VALUES (1, 1, NULL, 'used', 'pasang baru')").run();
  db.prepare("INSERT INTO tech_stock_report_items (report_id, item_id, quantity) VALUES (1, 2, 10)").run();
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_report_new') === 1, 'laporan stok teknisi baru: notif admin sekali');
  await adminNotify.scanOnce(now += 1000);
  ok(count('stock_report_new') === 1, 'laporan stok sama: tidak dobel');

  const listed = adminNotify.listNotifications(0, 50);
  ok(listed.some(e => e.type === 'stock_critical' && e.speech.includes('Router')),
    'notif stok kritis terbaca API admin lengkap dengan suara');

  console.log(`\n${n} pemeriksaan lulus.`);
})().catch(e => { console.error(e); process.exit(1); });
