'use strict';
/* Audit putaran 21 TEKNISI (7 temuan).
   Fungsional: WA pembayaran disconnected/failed hidup lagi,
   ticketService lepas teknisi sambil selesai. Statis terarah:
   checklist template APK, Cindy 409, gerbang absensi web,
   endpoint lama, rantai absen lewat tengah malam.
   Tanpa build/upload/live/WA. BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function has(file, needle, msg) {
  ok(read(file).includes(needle), msg + ' [' + needle + ']');
}
function lacks(file, needle, msg) {
  ok(!read(file).includes(needle), msg + ' [tanpa ' + needle + ']');
}
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// DB sementara + stub modul sebelum service dimuat.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit21-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => {
  const d = new Date();
  const pad = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
});
db.getAppSetting = (k, d) => d;
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1, phone TEXT DEFAULT '');
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER DEFAULT 0,
    subject TEXT DEFAULT '', message TEXT DEFAULT '', status TEXT DEFAULT 'open',
    technician_id INTEGER, checklist_json TEXT DEFAULT '[]',
    completed_at DATETIME, updated_at DATETIME);
  CREATE TABLE tech_ticket_events (id INTEGER PRIMARY KEY, ticket_id INTEGER, technician_id INTEGER);
  CREATE TABLE tech_ticket_materials (id INTEGER PRIMARY KEY, ticket_id INTEGER);
  INSERT INTO technicians VALUES (1, 'Teknisi Satu', 1, '');
`);
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (k, d) => {
    if (k === 'whatsapp_admin_numbers') return ['081234567890'];
    if (k === 'whatsapp_enabled') return true;
    if (k === 'tech_checklist_template')
      return JSON.stringify([{ label: 'Cek label ekstra admin' }]);
    if (k === 'timezone') return 'Asia/Jakarta';
    return d;
  }
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
stub('services/adminService.js', { cleanPersonName: x => x });
stub('services/techStockReportService.js', {
  validTicketStockReport: id => Number(id) === 4 ? { id: 1 } : null
});

// ── #1 checklist ekstra admin tampil APK tiket baru ────────────
{
  const ops = KT + 'ui/tech/TechOpsFragment.kt';
  has(ops, 'optJSONArray("template")',
    '#1 APK membaca data.template server');
  has(ops, 'val savedArr = dataObj?.optJSONArray("checklist")',
    '#1 APK membaca status centang tersimpan terpisah');
  has(ops, 'val mergedLabels = (sopChecklistItems + labels).distinct()',
    '#1 gabung SOP + ekstra admin');
  has(ops, 'savedStates[it] ?: (previous[it] == true)',
    '#1 status centang tersimpan diterapkan per label');
  has(ops, '.put("savedStates", JSONObject().apply {',
    '#1 cache menyimpan label template + centang tersimpan');
  has(ops, 'if (!labels.isNullOrEmpty())',
    '#1 cache kosong sisa bug lama tidak dianggap valid');
  has(ops, 'if (draft.isNotBlank()) applyChecklistDraft(draft)',
    '#1 draft kosong tidak menghapus centang server');
  has('routes/customerAPI.js', 'checklist: saved,',
    '#1 server kirim checklist tersimpan');
  has('routes/customerAPI.js', 'template,',
    '#1 server kirim template SOP + ekstra');
}

// ── #2 WA pembayaran disconnected + failed hidup lagi ──────────
(async () => {
  const wa = require('../services/techWaNotifyService');
  wa.ensureTable();
  const row = key => db.prepare(
    'SELECT * FROM tech_wa_notifications WHERE dedupe_key = ?').get(key);
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Sender putus: attempts tidak terbakar untuk payment.
  wa.__setSenderForTest(async () => {
    throw new Error('Bot WhatsApp (Baileys) belum terhubung / offline.');
  });
  const enq = wa.enqueuePaymentAdmins({
    dedupeBase: 'audit21-pay-1', type: 'payment', message: 'Bayar 1' });
  ok(enq.queued === 1, '#2 payment admin masuk antrean');
  await sleep(30); // kick async
  let r = row('payment-admin:audit21-pay-1:wa:6281234567890');
  ok(r && r.status === 'pending' && r.attempts === 0,
    '#2 disconnected payment: pending, attempts tidak terbakar');

  // Kategori lain juga tidak terbakar (isolasi per baris).
  for (const [key, role, type] of [
    ['audit21-cust-pay', 'payment_customer', 'payment'],
    ['audit21-done', 'customer', 'ticket_completed_customer'],
    ['audit21-notify', 'admin_notify', 'attendance_checkin']
  ]) {
    db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, attempts)
      VALUES (?, '6281234567890', ?, ?, 'uji', 3)`).run(key, role, type);
    db.prepare(`UPDATE tech_wa_notifications
      SET next_retry_at = datetime(NOW_LOCAL(), '+1 hour')
      WHERE dedupe_key != ?`).run(key);
    await wa.processQueue();
    r = row(key);
    ok(r.status === 'pending' && r.attempts === 3,
      `#2 disconnected ${role}: attempts tetap 3`);
    db.prepare(`UPDATE tech_wa_notifications SET next_retry_at = NULL`)
      .run();
  }

  // Failed payment dihidupkan enqueue ulang; sent/uncertain tidak.
  db.prepare(`UPDATE tech_wa_notifications
    SET status = 'failed', attempts = 20, next_retry_at = NULL
    WHERE dedupe_key = 'payment-admin:audit21-pay-1:wa:6281234567890'`)
    .run();
  const sentTo = [];
  wa.__setSenderForTest(async (phone, message) => { sentTo.push(message); return true; });
  const revive = wa.enqueuePaymentAdmins({
    dedupeBase: 'audit21-pay-1', type: 'payment', message: 'Bayar 1' });
  ok(revive.queued === 1, '#2 failed payment admin dihidupkan enqueue ulang');
  await sleep(30);
  r = row('payment-admin:audit21-pay-1:wa:6281234567890');
  ok(r.status === 'sent' && sentTo.filter(m => m === 'Bayar 1').length === 1,
    '#2 payment hidup lagi lalu terkirim tepat sekali');
  const again = wa.enqueuePaymentAdmins({
    dedupeBase: 'audit21-pay-1', type: 'payment', message: 'Bayar 1' });
  await sleep(30);
  ok(again.queued === 0 && sentTo.filter(m => m === 'Bayar 1').length === 1,
    '#2 sent tidak dihidupkan/dikirim ulang (dedupe)');

  // Payment customer: failed hidup, uncertain tidak.
  db.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key, recipient_phone, recipient_role, event_type, message, status, attempts)
    VALUES ('payment-customer:audit21-c2:wa:6281234567891',
      '6281234567891', 'payment_customer', 'payment', 'x', 'failed', 20),
    ('payment-customer:audit21-c3:wa:6281234567891',
      '6281234567891', 'payment_customer', 'payment', 'x', 'uncertain', 1)`)
    .run();
  const rc = wa.enqueuePaymentCustomer({
    dedupeBase: 'audit21-c2', phone: '081234567891',
    type: 'payment', message: 'Bayar pelanggan' });
  ok(rc.queued === 1, '#2 failed payment customer dihidupkan');
  const ru = wa.enqueuePaymentCustomer({
    dedupeBase: 'audit21-c3', phone: '081234567891',
    type: 'payment', message: 'Bayar pelanggan' });
  ok(ru.queued === 0 &&
    row('payment-customer:audit21-c3:wa:6281234567891').status === 'uncertain',
    '#2 uncertain tidak dihidupkan (anti dobel)');
  await sleep(30);
  wa.__setSenderForTest(null);
  has('services/techWaNotifyService.js',
    'perlindungan disconnected berlaku SEMUA',
    '#2 disconnected semua kategori WA wajib');
})().then(() => {

  // ── #3 Cindy 409 pending endpoint utama ──────────────────────
  has('app-customer.js', "code: 'CINDY_PENDING'",
    '#3 endpoint utama 409 pending berpenanda');
  has('app-customer.js', 'pending: true,',
    '#3 endpoint utama pending:true sama adminPortal');
  has('app-customer.js', "code: 'CINDY_CONFLICT'",
    '#3 endpoint utama conflict berpenanda sama adminPortal');

  // ── #4 gerbang absensi portal web + sesi kemarin ─────────────
  has('routes/techPortal.js', 'getAttendanceSessionState(',
    '#4 web memakai definisi sesi aktif sama API');
  has('routes/techPortal.js', "code: 'ATTENDANCE_REQUIRED'",
    '#4 web API 403 ATTENDANCE_REQUIRED sama API teknisi');
  has('routes/techPortal.js', "pathOnly === '/attendance'",
    '#4 absensi sendiri dikecualikan (tidak terkunci)');
  has('routes/techPortal.js', "pathOnly === '/monitoring'",
    '#4 monitoring baca-saja dikecualikan');
  has('routes/techPortal.js', "pathOnly === '/emergency'",
    '#4 darurat dikecualikan');
  has('routes/techPortal.js', "pathOnly.startsWith('/chat/')",
    '#4 chat dikecualikan');
  has('routes/techPortal.js', "res.redirect('/tech/attendance')",
    '#4 halaman web terkunci diarahkan ke absensi');
  has('routes/techPortal.js', 'sessionOut.previousDaySession',
    '#4 checkout web kenal sesi lewat tengah malam');
  has('routes/techPortal.js',
    '[sessionOut.sessionDate, sessionOut.todayDate]',
    '#4 laporan harian tanggal sesi/hari berjalan diterima');
  has('views/tech/attendance.ejs', 'previousDaySession',
    '#4 halaman absen label sesi kemarin jujur');

  // ── #5 lepas teknisi sambil selesaikan ───────────────────────
  const sop = require('../utils/techSopChecklist');
  const fullChecklist = JSON.stringify([
    ...sop.SOP_CHECKLIST_ITEMS.map(label => ({ label, done: true })),
    { label: 'Cek label ekstra admin', done: true }]);
  db.prepare(`INSERT INTO tickets (id, status, technician_id, checklist_json)
    VALUES (1, 'in_progress', 1, '[]'),
           (2, 'open', NULL, '[]'),
           (3, 'open', NULL, '[]'),
           (4, 'in_progress', 1, ?)`).run(fullChecklist);
  db.prepare(`INSERT INTO tech_ticket_events (ticket_id, technician_id)
    VALUES (3, 1)`).run();
  const ticketSvc = require('../services/ticketService');
  assert.throws(() => ticketSvc.updateTicketStatus(1, 'resolved', null),
    /laporan stok wajib/);
  n++; console.log('ok - #5 lepas teknisi + selesai tanpa stok ditolak');
  const t1 = db.prepare('SELECT * FROM tickets WHERE id = 1').get();
  ok(t1.status === 'in_progress' && t1.technician_id === 1,
    '#5 penolakan tidak mengubah status/penugasan');
  ticketSvc.updateTicketStatus(2, 'closed', null);
  ok(db.prepare('SELECT status FROM tickets WHERE id = 2').get()
    .status === 'closed',
    '#5 tak pernah ditugaskan boleh ditutup admin');
  assert.throws(() => ticketSvc.updateTicketStatus(3, 'closed', null),
    /laporan stok wajib/);
  n++; console.log('ok - #5 pernah dikerjakan lalu dilepas tetap wajib');
  ticketSvc.updateTicketStatus(4, 'resolved', null);
  const t4 = db.prepare('SELECT * FROM tickets WHERE id = 4').get();
  ok(t4.status === 'resolved' && t4.technician_id === null,
    '#5 stok + checklist lengkap: lepas + selesai boleh');

  // ── #6 endpoint lama mismatch + requireExplicit ──────────────
  has('routes/customerAPI.js',
    'existingReport.usage_status !== usageStatus',
    '#6 deklarasi bertentangan laporan lama dicek');
  has('routes/customerAPI.js',
    'Deklarasi stok berbeda dengan laporan yang sudah masuk; hubungi admin untuk koreksi.',
    '#6 mismatch ditolak jujur sama web');
  has('routes/customerAPI.js',
    'const goods = parseGoodsConfirmation(input, { requireExplicit: true });',
    '#6 konfirmasi barang selalu requireExplicit');
  lacks('routes/customerAPI.js',
    '? parseGoodsConfirmation(input)\n    : parseGoodsConfirmation(input, { requireExplicit: true })',
    '#6 jalur longgar saat laporan lama ada hilang');

  // ── #7 rantai absen lewat tengah malam ───────────────────────
  const support = KT + 'ui/tech/TechOpsSupport.kt';
  has(support, 'payload.strictStr("sessionDate")',
    '#7 rantai membaca tanggal sesi payload');
  has(support, 'prevChainQueued && !sameDayCheckinBefore',
    '#7 checkout/report dini hari disamakan ke sesi kemarin');
  has(support, 'otherRank == 0 || (rank == 2 && otherRank == 1)',
    '#7 remap bila checkin/laporan kemarin masih antre');
  has(support, 'if (rank <= 0 || day.isEmpty()) return day',
    '#7 checkin hari berikut tidak diremap/ditahan rantai kemarin');
  const att = KT + 'ui/tech/TechAttendanceFragment.kt';
  has(att, 'lastKnownSessionDate',
    '#7 fragment absen menyimpan tanggal sesi server');
  has(att, '.put("sessionDate", sessionDateSnapshot)',
    '#7 payload antrean absen membawa tanggal sesi');

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\n' + n + ' pemeriksaan putaran 21 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
}).catch(e => {
  console.error(e);
  try { db.close(); } catch (_) {}
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(1);
});
