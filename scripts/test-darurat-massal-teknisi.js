'use strict';
/**
 * Regresi tombol darurat gangguan massal teknisi.
 * APK diperiksa statis (tombol besar di atas, penyebab, konfirmasi,
 * GPS, antrean offline). Server diuji fungsional DB sementara:
 * WA admin+teknisi sekali, event aplikasi kritis sekali, dan
 * notifikasi admin gabungan (bukan per tiket pelanggan).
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

// ── APK teknisi ──
const tech = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(tech.includes('🚨 LAPOR DARURAT GANGGUAN MASSAL'), 'APK ada tombol darurat gangguan massal');
ok(tech.indexOf('emergencyCard') > -1 &&
   tech.indexOf('root.addView(emergencyCard)') < tech.indexOf('root.addView(dashCard)'),
  'tombol darurat di atas dashboard, tidak terkubur di bawah');
ok(tech.includes('Fiber/feeder putus') && tech.includes('ODP rusak/terbakar') &&
   tech.includes('Listrik padam satu area'),
  'pilihan penyebab darurat cepat tersedia');
ok(tech.includes('confirmEmergencyMass') && tech.includes('Ya, Kirim Darurat'),
  'konfirmasi ringkasan anti salah pencet sebelum kirim');
ok(tech.includes('Area sasaran dan keterangan lokasi wajib diisi'),
  'area + keterangan lokasi wajib diisi');
ok(tech.includes('body.put("latitude"') && tech.includes('GPS belum terkunci'),
  'GPS dilampirkan bila terkunci, dinyatakan jujur bila belum');
ok(tech.includes('postDirect(') && tech.includes('"/api/customer/app/tech/emergency"'),
  'kirim lewat antrean offline idempotent clientRequestId');
ok(tech.includes('emergencySending'), 'anti pencet dobel saat laporan darurat dikirim');
ok(!tech.includes('Buat Darurat Massal (per area)'), 'form darurat lama yang terkubur sudah diganti');

// ── Server statis: endpoint + migrasi ──
const route = read('routes/customerAPI.js');
ok(route.includes('recentDuplicate') && route.includes("'-15 minutes'"),
  'laporan sama dalam 15 menit tidak membuat grup/Telegram baru');
ok(route.includes('GPS darurat tidak valid'), 'GPS di luar rentang ditolak server');
ok(route.includes('techMonitoring.notifyEmergencyMass'), 'endpoint membuat satu event aplikasi kritis');
ok(route.includes('reporterPhone: actor.tech?.phone'), 'darurat Telegram, bukan WA per nomor');
const dbSrc = read('config/database.js');
ok(dbSrc.includes("ADD COLUMN cause") && dbSrc.includes('ADD COLUMN latitude'),
  'migrasi kolom penyebab/GPS untuk database lama');

// ── Server fungsional DB sementara ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-darurat-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:05:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, message TEXT, priority TEXT, is_emergency INTEGER DEFAULT 0,
    emergency_group_id TEXT, status TEXT DEFAULT 'open',
    completed_at DATETIME, completion_notes TEXT);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT,
    pppoe_username TEXT, status TEXT DEFAULT 'active');
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT, employee_name TEXT,
    check_in_time TEXT, check_out_time TEXT, status TEXT);
  CREATE TABLE tech_daily_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, report_date TEXT, summary TEXT);
  CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, unit TEXT DEFAULT 'pcs', min_stock INTEGER DEFAULT 5);
  CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER, quantity INTEGER DEFAULT 0, status TEXT DEFAULT 'available');
  CREATE TABLE tech_stock_reports (id INTEGER PRIMARY KEY, technician_id INTEGER, ticket_id INTEGER,
    usage_status TEXT DEFAULT 'used', note TEXT DEFAULT '', status TEXT DEFAULT 'pending');
  CREATE TABLE tech_stock_report_items (id INTEGER PRIMARY KEY, report_id INTEGER, item_id INTEGER, quantity INTEGER DEFAULT 1);
  INSERT INTO technicians VALUES
    (1, 'Pelapor', '081200000001', 1),
    (2, 'Teknisi Lain', '081300000002', 1),
    (3, 'Teknisi Nonaktif', '081400000003', 0);
  INSERT INTO customers VALUES (1, 'Pelanggan A', 'Mendem', 'a', 'active');
`);

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key) => {
    if (key === 'whatsapp_admin_numbers') return ['081100000009', '081300000002'];
    if (key === 'whatsapp_enabled') return false;
    return '';
  },
  getSettingsWithCache: () => ({})
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
stub('services/mikrotikService.js', {});

const tgGuard = require('../utils/telegramGuard');
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-darurat'] });
tgGuard.__setSenderForTest(async () => true);
const wa = require('../services/techWaNotifyService');
const monitor = require('../services/techMonitoringService');
const adminNotify = require('../services/adminNotifyService');

(async () => {
  const payload = {
    groupId: 'grup-darurat-1',
    title: 'Gangguan massal: Fiber/feeder putus — Mendem',
    message: 'Fiber/feeder putus. Kabel putus dekat balai dusun',
    area: 'Mendem', cause: 'Fiber/feeder putus',
    created: 25, targetCustomers: 30, techName: 'Pelapor',
    latitude: -7.1, longitude: 108.2, reporterPhone: '081200000001'
  };
  const first = wa.notifyEmergency(payload);
  ok(first.recipients === 1 && first.telegramQueued === 1 && first.whatsappQueued === 0,
    'darurat satu pesan Telegram chat admin, WA 0 (teknisi via aplikasi)');
  const second = wa.notifyEmergency(payload);
  ok(second.queued === 0, 'Telegram darurat grup sama tidak dobel');
  const tgRows = db.prepare('SELECT type, text AS message FROM telegram_notifications ORDER BY id').all();
  ok(tgRows.length === 1 && tgRows.every(r => r.message.includes('DARURAT GANGGUAN MASSAL') &&
       r.message.includes('Fiber/feeder putus') && r.message.includes('maps.google.com')),
    'isi Telegram memuat penyebab, area, jumlah tiket, dan tautan GPS');

  ok(monitor.notifyEmergencyMass(payload) === true, 'event aplikasi darurat massal dibuat');
  ok(monitor.notifyEmergencyMass(payload) === false, 'event aplikasi grup sama tidak dobel');
  const events = monitor.listEvents(0, 10).filter(e => e.type === 'emergency_mass');
  ok(events.length === 1 && events[0].severity === 'critical' && events[0].isMass === true &&
     events[0].payload.count === 25,
    'satu event kritis massal untuk APK admin+teknisi (menembus jam tenang)');

  // Notifikasi admin: baseline dulu, lalu 3 tiket darurat berkelompok +
  // event gabungan masuk. Harus jadi 1 notif kritis, bukan 3 bunyi tiket.
  let now = Date.now();
  await adminNotify.scanOnce(now += 1000);
  db.prepare(`INSERT INTO tickets (id, customer_id, subject, message, priority, is_emergency, emergency_group_id)
    VALUES (1, 1, 'Gangguan massal', 'Fiber putus', 'urgent', 1, 'grup-darurat-1'),
           (2, 1, 'Gangguan massal', 'Fiber putus', 'urgent', 1, 'grup-darurat-1'),
           (3, 1, 'Gangguan massal', 'Fiber putus', 'urgent', 1, 'grup-darurat-1')`).run();
  // Event monitor di atas dibuat sebelum baseline watermark monitor;
  // buat event grup kedua sesudah baseline agar scanner melihatnya.
  monitor.notifyEmergencyMass({ ...payload, groupId: 'grup-darurat-2' });
  await adminNotify.scanOnce(now += 1000);
  const notifs = db.prepare(
    'SELECT type, severity, speech FROM admin_notifications WHERE created_ts > 0 ORDER BY id').all();
  ok(notifs.filter(x => x.type === 'ticket_new').length === 0,
    'tiket darurat berkelompok tidak membunyikan notif per pelanggan');
  const mass = notifs.filter(x => x.type === 'emergency_mass');
  ok(mass.length === 1 && mass[0].severity === 'critical' &&
     mass[0].speech.includes('Darurat gangguan massal'),
    'admin menerima satu notifikasi kritis gabungan bersuara');
  await adminNotify.scanOnce(now += 1000);
  ok(db.prepare("SELECT COUNT(*) AS c FROM admin_notifications WHERE type = 'emergency_mass'").get().c === 1,
    'scan ulang tidak mengulang notifikasi darurat');

  console.log(`\n${n} pemeriksaan lulus.`);
process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
