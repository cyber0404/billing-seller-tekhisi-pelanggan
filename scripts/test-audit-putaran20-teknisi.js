'use strict';
/* Audit putaran 20 TEKNISI/NOTIFIKASI (7 temuan).
   Fungsional: waGuard pemutus arus, checklist ekstra, laporan
   konfirmasi barang tanpa foto, selfie 120 detik, serah terima
   idempoten. Statis terarah: poller APK, jalur selesai web/WA/
   legacy, Cindy 409 pending, antrean 401/403, rantai absen per
   hari. Tanpa build/upload/live/WA. BUKAN HP asli. */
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

// Stub settings/database sebelum modul yang membacanya dimuat:
// pause manual bisa diatur tes, template checklist ekstra terbaca.
let manualPaused = 0;
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
stub('config/database.js', {
  getAppSetting: (k, d) => k === 'wa_guard_paused' ? manualPaused : d
});
stub('config/settingsManager.js', {
  getSetting: (k, d) => k === 'tech_checklist_template'
    ? JSON.stringify([{ label: 'Cek label ekstra admin' }])
    : (k === 'timezone' ? 'Asia/Jakarta' : d)
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

// ── #1 popup/suara user_offline/online tepat sekali ────────────
{
  const ap = KT + 'service/AdminNotifyPoller.kt';
  const tm = KT + 'service/TechMonitorPoller.kt';
  const np = KT + 'service/NotificationPolicy.kt';
  has(ap, '"emergency_mass", "user_offline", "user_online"',
    '#1 pengecualian Admin mencakup user_*');
  has(np, 'fun monitorPopupKeys', '#1 kunci popup kanonis bersama');
  has(np, 'popup:monitor-event:', '#1 kunci popup dari dedupe kejadian');
  has(np, 'voice:monitor-event:', '#1 kunci suara kanonis bersama');
  has(np, 'voice:monitor-user:', '#1 kunci suara lama ikut dicek');
  has(np, 'fun monitorAlreadyClaimed', '#1 cek klaim bersama + riwayat lama');
  has(np, 'fun claimSoundKeys', '#1 klaim suara semua kunci bersama');
  has(ap, 'NotificationPolicy.monitorPopupKeys(dedupeKey, monitorDedupeKey, monitorEventId)',
    '#1 Admin memakai kunci kanonis');
  has(tm, 'NotificationPolicy.monitorPopupKeys(',
    '#1 TechMonitor memakai kunci kanonis');
  has(ap, 'NotificationPolicy.claimSoundKeys(context, voiceKeys, accountScope)',
    '#1 suara Admin klaim bersama');
  has(tm, 'NotificationPolicy.claimSoundKeys(context, voiceKeys, accountScope)',
    '#1 suara TechMonitor klaim bersama');
  has(ap, 'monitorHistoryKey(dedupeKey, monitorDedupeKey, monitorEventId)',
    '#1 riwayat Admin kunci sama');
  has(tm, 'monitorHistoryKey(', '#1 riwayat TechMonitor kunci sama');
  has('services/techMonitoringService.js', 'dedupeKey: r.dedupe_key',
    '#1 server event monitoring kirim dedupeKey');
  has('services/techMonitoringService.js', 'monitorDedupeKey: ev.dedupeKey',
    '#1 jalur langsung admin_notifications bawa dedupe kejadian');
  has('services/adminNotifyService.js', 'monitorDedupeKey: r.dedupe_key',
    '#1 scanner admin_notifications bawa dedupe kejadian');
  has(ap, 'if (ok && !alreadyMonitor) shown++',
    '#1 ringkasan pagi Admin tidak dobel hitung');
  has(tm, 'if (ok && !alreadyMonitor) shown++',
    '#1 ringkasan pagi TechMonitor tidak dobel hitung');
}

// ── #2 jalur selesai luar APK tanpa foto ────────────────────────
{
  lacks('services/techService.js', "phase IN ('rx','speedtest')",
    '#2 pengaman akhir techService tanpa screenshot wajib');
  has('services/techService.js', 'sop.configuredExtraLabels()',
    '#2 pengaman akhir techService teruskan label ekstra');
  has('services/ticketService.js', 'sop.configuredExtraLabels()',
    '#2 pengaman akhir ticketService teruskan label ekstra');
  has('utils/techSopChecklist.js', 'function configuredExtraLabels()',
    '#2 label ekstra satu sumber');
  has('utils/techSopChecklist.js', 'sop_checklist_extra',
    '#2 form web checklist ekstra tidak tertimpa');
  has('routes/techPortal.js', 'parseTechWebGoodsConfirmation',
    '#2 web konfirmasi barang');
  has('routes/techPortal.js', 'checklistFromWebForm(req.body || {}, extraLabels)',
    '#2 web checklist + ekstra');
  lacks('routes/techPortal.js', 'Foto bukti pekerjaan/laporan stok wajib dikirim',
    '#2 web foto tidak wajib');
  lacks('routes/techPortal.js', 'GPS wajib terkunci untuk screenshot',
    '#2 web GPS tidak wajib');
  has('views/tech/dashboard.ejs', 'name="goods_name"',
    '#2 form web daftar barang diterima');
  has('views/tech/dashboard.ejs', 'name="no_goods"',
    '#2 form web noGoods');
  has('views/tech/dashboard.ejs', 'name="sop_checklist_extra"',
    '#2 form web label ekstra tampil');
  has('routes/customerAPI.js', 'parseGoodsConfirmation(input, { requireExplicit: true })',
    '#2 endpoint lama konfirmasi/noGoods eksplisit');
  has('routes/customerAPI.js', 'requirePhoto: false,\n      source: \'legacy_ticket_update\'',
    '#2 endpoint lama tanpa foto wajib');
  lacks('services/whatsappBot.mjs', "phase IN ('rx','speedtest')",
    '#2 selesaiket WA tanpa screenshot wajib');
  has('services/whatsappBot.mjs', 'sopChecklist.configuredExtraLabels()',
    '#2 selesaiket WA checklist ekstra wajib');
  has('services/techStockReportService.js', "r.photo_source = 'konfirmasi_barang'",
    '#2 laporan konfirmasi barang sah tanpa foto/GPS');
  // Checklist ekstra fungsional: belum dicentang = belum lengkap.
  const sop = require('../utils/techSopChecklist');
  ok(sop.configuredExtraLabels().join() === 'Cek label ekstra admin',
    '#2 configuredExtraLabels membaca template admin');
  const allSop = sop.SOP_CHECKLIST_ITEMS.map(label => ({ label, done: true }));
  ok(!sop.validateSopChecklist(allSop, sop.configuredExtraLabels()).ok,
    '#2 checklist SOP saja tanpa ekstra ditolak');
  ok(sop.validateSopChecklist(
    [...allSop, { label: 'Cek label ekstra admin', done: true }],
    sop.configuredExtraLabels()).ok,
    '#2 checklist SOP + ekstra lengkap diterima');
  const web = sop.checklistFromWebForm(
    { sop_checklist: ['0', '1', '2', '3', '4', '5', '6', '7'],
      sop_checklist_extra: ['0'] },
    sop.configuredExtraLabels());
  ok(web.length === 9 && web.every(x => x.done),
    '#2 form web SOP + ekstra semua terbaca dicentang');
  const webNoExtra = sop.checklistFromWebForm(
    { sop_checklist: ['0', '1', '2', '3', '4', '5', '6', '7'] },
    sop.configuredExtraLabels());
  ok(webNoExtra.length === 9 && !webNoExtra[8].done,
    '#2 form web tanpa centang ekstra tetap tersimpan belum selesai');
}

// ── #3 WA payment/ticket_done vs pause ─────────────────────────
{
  const guard = require('../utils/waGuard');
  manualPaused = 1;
  ok(guard.holdReason('payment') === null,
    '#3 payment lolos pause darurat manual');
  ok(/pause darurat/.test(guard.holdReason('ticket_done') || ''),
    '#3 ticket_done kena pause manual');
  manualPaused = 0;
  guard._state.pausedUntil = Date.now() + 60_000;
  ok(guard.holdReason('ticket_done') === null,
    '#3 ticket_done tidak kena pemutus arus');
  ok(/pemutus arus/.test(guard.holdReason('notification') || ''),
    '#3 notifikasi lain tetap kena pemutus arus');
  ok(guard.holdReason('payment') === null,
    '#3 payment lolos pemutus arus');
  guard._state.pausedUntil = 0;
  has('services/techWaNotifyService.js', 'categoryWhere',
    '#3 gerbang antrean per kategori');
  has('services/techWaNotifyService.js', "waGuard.holdReason('ticket_done')",
    '#3 gerbang bedakan ticket_done');
  lacks('services/techWaNotifyService.js', 'urgentPending',
    '#3 gerbang lama yang menahan payment hilang');
}

// ── #4 Cindy 409 pending ───────────────────────────────────────
{
  has('routes/adminPortal.js', "code: 'CINDY_PENDING'",
    '#4 server 409 pending berpenanda eksplisit');
  const cindy = KT + 'ui/admin/AdminVoiceAssistantFragment.kt';
  has(cindy, '"CINDY_PENDING"', '#4 APK mengenali 409 pending');
  has(cindy, 'if (lastCode == -2 || lastCode == -3)',
    '#4 timeout/pending poll ID sama');
  has(cindy, 'while (waitedMs < 120_000L)',
    '#4 poll jawaban dibatasi ~2 menit');
  has(cindy, 'val touch = attemptAll(voiceToken)',
    '#4 poll memakai clientRequestId yang sama (attemptAll)');
}

// ── #5 absen 401/403 + toleransi selfie ────────────────────────
{
  const att = KT + 'ui/tech/TechAttendanceFragment.kt';
  has(att, 'val authRecoverable = !success && resultCode in setOf(401, 403)',
    '#5 absen 401/403 bisa pulih');
  has(att, 'resultCode != 429 && !authRecoverable',
    '#5 antrean durable absen tidak dihapus 401/403');
  const ops = KT + 'ui/tech/TechOpsSupport.kt';
  has(ops, 'Antrean tidak dihapus; login ulang lalu sinkron lagi.',
    '#5 laporan harian/antrean 401/403 tidak dihapus');
  const selfie = require('../utils/attendanceSelfie');
  ok(selfie.MAX_FUTURE_MS === 120_000,
    '#5 toleransi selfie server 120 detik sama APK');
  const now = Date.now();
  const okMeta = selfie.validateSelfieMeta({
    capturedAt: now + 119_000, photoAccountId: 7, accountId: 7, nowMs: now
  });
  ok(okMeta.capturedAtMs === now + 119_000,
    '#5 selfie 119 detik masa depan diterima');
  assert.throws(() => selfie.validateSelfieMeta({
    capturedAt: now + 121_000, photoAccountId: 7, accountId: 7, nowMs: now
  }), /Periksa jam HP/);
  n++; console.log('ok - #5 selfie >120 detik ditolak jujur jam HP');
}

// ── #6 + #2 fungsional DB sementara ────────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit20-'));
  const db = new Database(path.join(dir, 'test.db'));
  db.function('NOW_LOCAL', () => '2026-12-24 16:00:00');
  db.exec(`
    CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER, status TEXT DEFAULT 'open', updated_at DATETIME);
    INSERT INTO customers VALUES (1, 'Pelanggan Uji');
    INSERT INTO tickets (id, customer_id, technician_id, status) VALUES (99, 1, 1, 'in_progress');
    CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, brand TEXT DEFAULT '', model TEXT DEFAULT '', unit TEXT DEFAULT 'pcs');
    CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER,
      serial_number TEXT, quantity INTEGER DEFAULT 0, condition TEXT DEFAULT 'new',
      location TEXT DEFAULT '', status TEXT DEFAULT 'available',
      holder_technician_id INTEGER, price REAL DEFAULT 0, supplier TEXT DEFAULT '',
      note TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, item_id INTEGER, stock_id INTEGER,
      type TEXT, quantity INTEGER, remaining_stock INTEGER, actor TEXT, recipient TEXT,
      reference_no TEXT, note TEXT, technician_id INTEGER, client_ref TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()));
    INSERT INTO technicians VALUES (1, 'Teknisi Satu', 1), (2, 'Teknisi Dua', 1);
    INSERT INTO inventory_items (id, name, unit) VALUES (1, 'Router', 'pcs');
    INSERT INTO inventory_stock (id, item_id, quantity, status, holder_technician_id)
      VALUES (1, 1, 5, 'with_technician', 1);
  `);
  // Laporan konfirmasi barang tanpa foto sah membuka penyelesaian.
  const stockReports = require('../services/techStockReportService')._withDb(db);
  const report = stockReports.create({
    technicianId: 1, ticketId: 99, usageStatus: 'none',
    noMaterialReason: 'hanya setting ulang modem, tidak ada barang diganti',
    requirePhoto: false, source: 'ticket_complete',
    clientReportId: 'audit20-report-1'
  });
  ok(report.photo_source === 'konfirmasi_barang' && !report.photo_path,
    '#2 laporan noGoods tersimpan konfirmasi_barang tanpa foto');
  ok(Boolean(stockReports.validForTicket(99)),
    '#2 laporan konfirmasi barang valid tanpa foto/GPS');

  // Serah terima: keputusan sama + clientOpId sama + akun sama idempoten.
  const transfers = require('../services/techStockTransferService')._withDb(db);
  const tr = transfers.create({
    fromTechnicianId: 1, toTechnicianId: 2,
    items: [{ itemId: 1, quantity: 2 }], clientTransferId: 'audit20-tr-1'
  });
  const decided = transfers.decide(tr.id, {
    decision: 'accepted', actorTechnicianId: 2, clientOpId: 'audit20-op-1'
  });
  ok(decided.status === 'accepted' && !decided.duplicate,
    '#6 keputusan pertama diterima');
  const again = transfers.decide(tr.id, {
    decision: 'accepted', actorTechnicianId: 2, clientOpId: 'audit20-op-1'
  });
  ok(again.status === 'accepted' && again.duplicate === true,
    '#6 sync ulang keputusan sama idempoten, bukan 409');
  const heldBy2 = db.prepare(
    "SELECT COALESCE(SUM(quantity),0) s FROM inventory_stock WHERE item_id=1 AND status='with_technician' AND holder_technician_id=2"
  ).get().s;
  ok(heldBy2 === 2, '#6 stok berpindah tepat sekali');
  assert.throws(() => transfers.decide(tr.id, {
    decision: 'accepted', actorTechnicianId: 2, clientOpId: 'audit20-op-lain'
  }), /tidak bisa diproses ulang/);
  n++; console.log('ok - #6 clientOpId beda tetap 409');
  assert.throws(() => transfers.decide(tr.id, {
    decision: 'rejected', note: 'berubah pikiran',
    actorTechnicianId: 2, clientOpId: 'audit20-op-1'
  }), /tidak bisa diproses ulang/);
  n++; console.log('ok - #6 keputusan beda tetap 409');
  assert.throws(() => transfers.decide(tr.id, {
    decision: 'accepted', actorTechnicianId: 1, clientOpId: 'audit20-op-1'
  }), /Hanya teknisi penerima/);
  n++; console.log('ok - #6 akun beda tidak bisa klaim hasil');
  has('routes/customerAPI.js', 'clientOpId: p.clientOpId || op.clientOpId',
    '#6 sync meneruskan clientOpId ke keputusan');
  has('routes/customerAPI.js', 'if (!transfer.duplicate) notifyStockTransfer',
    '#6 hasil idempoten tidak notify ulang');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── #7 rantai absen per hari ───────────────────────────────────
{
  const ops = KT + 'ui/tech/TechOpsSupport.kt';
  has(ops, 'val attendanceChainBlockedRank = mutableMapOf<String, Int>()',
    '#7 penahan rantai per hari');
  has(ops, 'val blockedRank = attendanceChainBlockedRank[myDay]',
    '#7 cek penahan hari yang sama saja');
  has(ops, 'laterRank in 0 until chainRank',
    '#7 checkout tetap sesudah checkin hari sama');
  lacks(ops, 'var attendanceChainBlockedRank: Int? = null',
    '#7 penahan global lama hilang');
}

console.log('\n' + n + ' pemeriksaan putaran 20 teknisi lulus ' +
  '(lokal/statis, bukan HP asli).');
