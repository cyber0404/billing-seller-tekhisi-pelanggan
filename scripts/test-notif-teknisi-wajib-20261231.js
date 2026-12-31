'use strict';
/**
 * Imam 31 Des 2026 — fokus HANYA teknisi:
 * 1) tugas/tiket/absen/briefing teknisi wajib bunyi 07.00-21.00,
 *    saklar suara teknisi dicabut (APK), peran lain tidak berubah.
 * 2) Tiket ditugaskan tapi belum dikerjakan >=1 jam: teguran
 *    keras popup + WA teknisi sama, berulang tiap 1 jam jam
 *    kerja, tepat sekali per jam, admin dikabari lewat 2 jam,
 *    berhenti begitu status dikerjakan.
 * 3) Kesehatan notifikasi HP teknisi terdeteksi -> admin
 *    dikabari sekali per episode, banner di beranda teknisi.
 * Tidak ada WA/notif ke teknisi asli: DB sementara + WA mati.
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

const matrix = require('../utils/notificationMatrix');
const ticketAge = require('../utils/ticketAgeReminder');
const at = (hhmm) => Date.parse(`2026-12-31T${hhmm}:00+07:00`);

// ── Matriks: suara wajib teknisi jam kerja ──
ok(matrix.isTechWorkHours(at('07:00')) && matrix.isTechWorkHours(at('20:59')) &&
   !matrix.isTechWorkHours(at('21:00')) && !matrix.isTechWorkHours(at('06:59')),
  'jam kerja teknisi 07.00-21.00 WIB');
for (const type of ['ticket_assigned', 'ticket_idle_reprimand',
    'attendance_in', 'task_new', 'briefing_tech_pagi']) {
  const p = matrix.presentForRole('tech',
    { id: 1, type, title: 'x', body: 'y', payload: { technicianId: 1 } },
    1, at('10:00'));
  ok(p.popup.sound === true && p.popup.techMandatorySound === true &&
     p.popup.priority === 'high',
    `teknisi jam kerja wajib bunyi: ${type}`);
}
const malam = matrix.presentForRole('tech',
  { id: 1, type: 'ticket_assigned', title: 'x', body: 'y',
    payload: { technicianId: 1 } }, 1, at('22:00'));
ok(malam.popup.sound === false && malam.popup.deferred === true,
  'jam tenang non-kritis teknisi tetap senyap/ditunda');
const pagi06 = matrix.presentForRole('tech',
  { id: 1, type: 'ticket_assigned', title: 'x', body: 'y',
    payload: { technicianId: 1 } }, 1, at('06:30'));
ok(pagi06.popup.techMandatorySound === false,
  '06.30 belum jam kerja wajib bunyi');
// Regresi peran lain tidak berubah.
const kasir = matrix.presentForRole('cashier',
  { id: 1, type: 'payment', title: 'x', body: 'y', payload: {} }, 1, at('10:00'));
ok(kasir.popup.sound === true && !kasir.popup.techMandatorySound,
  'kasir pembayaran tetap bunyi seperti semula');
const sellerBrief = matrix.presentForRole('seller',
  { id: 1, type: 'briefing_seller_malam', title: 'x', body: 'y',
    payload: { agentId: 1 } }, 1, at('20:00'));
ok(sellerBrief.popup.sound === false, 'briefing seller tetap senyap');
const adminTiket = matrix.presentForRole('admin',
  { id: 1, type: 'ticket_assigned', title: 'x', body: 'y',
    payload: { technicianId: 1 } }, 0, at('10:00'));
ok(adminTiket.popup.sound === false && adminTiket.popup.badgeOnly === true,
  'admin tiket biasa tetap badge saja');
ok(matrix.roleCanSee('tech', 'ticket_idle_reprimand',
    { ticketId: 1, technicianId: 1 }, 1) === true &&
   matrix.roleCanSee('tech', 'ticket_idle_reprimand',
    { ticketId: 1, technicianId: 2 }, 1) === false &&
   matrix.roleCanSee('tech', 'ticket_idle_reprimand',
    { ticketId: 1 }, 1) === false &&
   matrix.roleCanSee('tech', 'ticket_idle_escalation_admin',
    { ticketId: 1, technicianId: 1 }, 1) === false &&
   matrix.roleCanSee('admin', 'ticket_idle_escalation_admin',
    { ticketId: 1, technicianId: 1 }, 0) === true,
  'teguran hanya teknisi pemilik, eskalasi hanya admin');
ok(matrix.waAllowed('ticket_idle_reprimand').allowed &&
   matrix.waAllowed('ticket_idle_escalation_admin').allowed,
  'WA teguran/eskalasi lolos matriks tiket Imam');
ok(ticketAge.idleTierForMinutes(59) === null &&
   ticketAge.idleTierForMinutes(60) === 1 &&
   ticketAge.idleTierForMinutes(119) === 1 &&
   ticketAge.idleTierForMinutes(120) === 2,
  'tier teguran tepat tiap 1 jam');

// ── DB sementara ──
let nowLocal = '2026-12-31 08:59:00';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-teguran-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => nowLocal);
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    area TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, subject TEXT, message TEXT,
    priority TEXT DEFAULT 'normal', status TEXT DEFAULT 'open',
    is_emergency INTEGER DEFAULT 0, emergency_group_id TEXT DEFAULT '',
    scheduled_at DATETIME, due_at DATETIME,
    created_at DATETIME, completed_at DATETIME, completion_notes TEXT);
  CREATE TABLE tech_ticket_assignment_versions (
    ticket_id INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0,
    technician_id INTEGER, updated_at DATETIME);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT,
    employee_id INTEGER, employee_name TEXT, check_in_time TEXT, check_out_time TEXT, status TEXT);
  INSERT INTO attendance VALUES
    (1,'technician',1,'AYUNG SIHAB','2026-12-31 07:00:00',NULL,'checked_in'),
    (2,'technician',2,'TEK LAIN','2026-12-31 07:00:00',NULL,'checked_in');
  INSERT INTO technicians VALUES
    (1, 'AYUNG SIHAB', '081200000001', 'Utara', 1),
    (2, 'TEK LAIN', '081300000002', 'Selatan', 1);
  INSERT INTO customers VALUES
    (10, 'Budi', '081400000010', 'Utara'),
    (11, 'Sari', '081400000011', 'Selatan');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, created_at) VALUES
    (1, 10, 1, 'Internet mati', 'open', '2026-12-31 08:00:00'),
    (2, 10, 2, 'Sedang dikerjakan', 'in_progress', '2026-12-31 05:00:00'),
    (3, 10, NULL, 'Belum ditugaskan', 'open', '2026-12-31 05:00:00'),
    (4, 10, 1, 'Menunggu sparepart', 'pending', '2026-12-31 05:00:00'),
    (5, 11, 2, 'Darurat massal', 'open', '2026-12-31 05:00:00'),
    (7, 10, 1, 'Baru ditugaskan ulang', 'open', '2026-12-31 05:00:00');
  UPDATE tickets SET is_emergency = 1, emergency_group_id = 'grup-1' WHERE id = 5;
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, created_at, scheduled_at)
    VALUES (6, 10, 1, 'Jadwal 09.30', 'open', '2026-12-31 05:00:00', '2026-12-31 09:30:00');
  INSERT INTO tech_ticket_assignment_versions VALUES
    (7, 2, 1, '2026-12-31 09:45:00');
`);
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (key) => {
    if (key === 'whatsapp_admin_numbers') return ['081100000009'];
    if (key === 'whatsapp_enabled') return false;
    return '';
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => '2026-12-31'
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
const tgGuard = require('../utils/telegramGuard');
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat'] });
tgGuard.__setSenderForTest(async () => true);
const wa = require('../services/techWaNotifyService');
const adminNotify = require('../services/adminNotifyService');

const popups = (type) => {
  try {
    return db.prepare(
      'SELECT * FROM admin_notifications WHERE type = ? ORDER BY id').all(type);
  } catch (_) { return []; }
};
const waRows = (role) => {
  try {
    return db.prepare(
      'SELECT * FROM tech_wa_notifications WHERE recipient_role = ? ORDER BY id').all(role);
  } catch (_) { return []; }
};

// 08.59 — belum 1 jam: diam.
let r = wa.scanTicketIdleReprimands(at('08:59'));
ok(r.queued === 0 && popups('ticket_idle_reprimand').length === 0 &&
   waRows('technician_notify').length === 0,
  'tiket 59 menit belum ditegur');
// Jam tenang: tidak ditegur walau sudah lewat 1 jam.
nowLocal = '2026-12-31 22:00:00';
r = wa.scanTicketIdleReprimands(at('22:00'));
ok(r.quiet === true && popups('ticket_idle_reprimand').length === 0,
  'jam tenang teguran ditahan, lanjut jam kerja');
// 09.00 — tepat 1 jam: teguran pertama popup + WA sama.
nowLocal = '2026-12-31 09:00:00';
r = wa.scanTicketIdleReprimands(at('09:00'));
const p1 = popups('ticket_idle_reprimand');
const w1 = waRows('technician_notify');
ok(p1.length === 1 && p1[0].title.includes('Tiket #1') &&
   p1[0].body.includes('Budi') && p1[0].body.includes('1 jam') &&
   p1[0].body.includes('berulang tiap 1 jam'),
  'teguran 1 jam menyebut tiket, pelanggan, lama menunggu');
ok(w1.length === 1 && w1[0].recipient_phone === '6281200000001' &&
   w1[0].message.includes(p1[0].title) && w1[0].message.includes('Budi'),
  'WA teguran ke teknisi pemilik, teks sama popup');
ok(popups('ticket_idle_escalation_admin').length === 0,
  'admin belum dikabari di 1 jam');
// Scan ulang jam yang sama: tidak dobel.
r = wa.scanTicketIdleReprimands(at('09:05'));
ok(popups('ticket_idle_reprimand').length === 1 &&
   waRows('technician_notify').length === 1,
  'scan ulang tidak dobel (tepat sekali per jam)');
// 10.00 — 2 jam: teguran lagi + admin dikabari.
nowLocal = '2026-12-31 10:00:00';
r = wa.scanTicketIdleReprimands(at('10:00'));
ok(popups('ticket_idle_reprimand').length === 2 &&
   waRows('technician_notify').length === 2,
  'teguran berulang jam ke-2 popup + WA');
ok(popups('ticket_idle_escalation_admin').length === 1 &&
   waRows('admin_notify').some(x =>
     x.event_type === 'ticket_idle_escalation_admin' &&
     x.message.includes('AYUNG SIHAB')),
  'lewat 2 jam admin dikabari aplikasi + WA');
const idleIds = ticketAge.listIdleAssignedTickets(db).map(x => x.id);
ok(!idleIds.includes(2) && !idleIds.includes(3) && !idleIds.includes(4) &&
   !idleIds.includes(5) && !idleIds.includes(6) && !idleIds.includes(7),
  'dikerjakan/belum ditugaskan/pending/darurat/jadwal/baru ditugaskan tidak ditegur');
// Status berubah dikerjakan: teguran berhenti.
db.prepare("UPDATE tickets SET status = 'in_progress' WHERE id = 1").run();
nowLocal = '2026-12-31 11:00:00';
r = wa.scanTicketIdleReprimands(at('11:00'));
ok(popups('ticket_idle_reprimand')
     .filter(x => x.dedupe_key.startsWith('ticket-idle:1:')).length === 2 &&
   waRows('technician_notify')
     .filter(x => x.dedupe_key.startsWith('ticket-idle:1:')).length === 2,
  'sesudah dikerjakan teguran tiket itu berhenti');

// ── Kesehatan notifikasi HP teknisi ──
let h = adminNotify.recordTechNotifHealth(1,
  { notifPerm: '0', notifChannel: '1', batteryExempt: '0' });
ok(h.problems.length === 2 && h.notified === true &&
   popups('tech_notif_health').length === 1 &&
   popups('tech_notif_health')[0].body.includes('AYUNG SIHAB'),
  'izin mati + baterai dibatasi dikabari ke admin');
h = adminNotify.recordTechNotifHealth(1,
  { notifPerm: '0', notifChannel: '1', batteryExempt: '0' });
ok(h.duplicate === true && popups('tech_notif_health').length === 1,
  'episode sama tidak spam admin');
h = adminNotify.recordTechNotifHealth(1,
  { notifPerm: '1', notifChannel: '1', batteryExempt: '1' });
ok(h.recovered === true && popups('tech_notif_health').length === 1,
  'pulih dicatat tanpa spam');
h = adminNotify.recordTechNotifHealth(1,
  { notifPerm: '1', notifChannel: '0', batteryExempt: '1' });
ok(h.notified === true && popups('tech_notif_health').length === 2,
  'channel diturunkan episode baru dikabari lagi');

// ── APK v190: saklar dicabut, suara wajib, banner ──
const policy = read('android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
const poller = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
const profile = read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt');
const techHome = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
ok(policy.includes('fun techMandatorySound') &&
   policy.includes('hour < 7 || hour >= 21') &&
   policy.includes('"ticket_idle_reprimand"'),
  'APK suara wajib teknisi jam kerja + teguran pemilik saja');
ok(poller.includes('techMandatorySound(role, type)') &&
   poller.includes('soundEnabled || techMandatory') &&
   poller.includes('notifHealth(context)'),
  'poller menembus saklar mati khusus teknisi + lapor kesehatan');
ok(profile.includes('session.isTech()') &&
   profile.includes('WAJIB NYALA jam kerja') &&
   profile.includes('switchNotificationSound.isEnabled = false'),
  'saklar suara Profil dicabut khusus teknisi');
ok(techHome.includes('refreshNotifHealthBanner') &&
   techHome.includes('tvTechNotifHealth'),
  'banner kesehatan notifikasi di beranda teknisi');
const gradle = read('android-app/app/build.gradle.kts');
ok(gradle.includes('versionCode = 75') && gradle.includes('versionName = "1.9.3"'),
  'APK naik v193 1.9.3 code 75');

console.log(`\n${n}/${n} lulus`);
