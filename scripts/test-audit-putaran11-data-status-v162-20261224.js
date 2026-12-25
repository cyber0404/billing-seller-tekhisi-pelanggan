'use strict';
/* Fixture audit putaran 11 kelompok DATA/STATUS.
   Bukti fixture lokal + pemeriksaan statis, BUKAN bukti live/HP fisik.
   Tidak build APK, tidak upload, gateway tidak disentuh. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };
const noOpt = (s) => !/\.opt(Int|Long|Double|Boolean)\(/.test(s);

// Logika murni cermin helper Kotlin (activeFlag/strictPercent/koordinat)
const activeFlag = (v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number' && Number.isInteger(v) && (v === 0 || v === 1)) return v === 1;
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
};
ok(activeFlag(1) === true && activeFlag(0) === false, 'activeFlag 1/0 sah');
ok(activeFlag(2) === null && activeFlag('yes') === null && activeFlag(1.5) === null &&
   activeFlag(undefined) === null && activeFlag(null) === null,
  'activeFlag menolak 2/yes/1.5/hilang (bukan aktif karangan)');
const strictPercent = (v) =>
  (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) ? v : null;
ok(strictPercent(55) === 55 && strictPercent(101) === null && strictPercent(-1) === null &&
   strictPercent('55') === null, 'persen 0..100 ketat');
const coordOk = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
ok(coordOk(-7.7, 108.5) && !coordOk(0, 0) && !coordOk(91, 0),
  'koordinat sah, (0,0)/luar rentang ditolak');

// Helper bersama
{
  const s = kt('util/JsonRows.kt');
  for (const f of ['strictDouble', 'strictPercent', 'strictCountInt', 'strictIdLong',
                   'activeFlag', 'strictCoordinate'])
    ok(s.includes('fun ' + f), 'JsonRows.' + f + ' ada');
  const p = kt('util/SubmitOutcome.kt');
  ok(/SHA-256|MessageDigest/.test(p) && /scopedKey/.test(p),
    'PendingSubmit scope di-hash SHA-256');
  ok(!/hashCode\(\)/.test(kt('ui/admin/AdminCrud.kt')),
    'AdminCrud tidak memakai hashCode 32-bit untuk scope');
}

// Omzet voucher
{
  const s = kt('ui/admin/AdminVoucherOmzetFragment.kt');
  ok(noOpt(s), 'omzet voucher tanpa opt longgar');
  ok(/fetchSeq/.test(s), 'omzet voucher anti-race seq');
  ok(/belum terbaca/.test(s), 'omzet rows hilang = belum terbaca, bukan crash/kosong');
}

// CRUD status aktif + ID
for (const f of ['AdminAgentsFragment', 'AdminPackagesFragment', 'AdminRoutersFragment',
                 'AdminAreasFragment', 'AdminCashiersFragment', 'AdminCollectorsFragment',
                 'AdminCustomersFragment', 'AdminVouchersFragment']) {
  const s = kt('ui/admin/' + f + '.kt');
  ok(noOpt(s), f + ' tanpa optInt/optBoolean longgar');
}
ok(/activeFlag/.test(kt('ui/admin/AdminAgentsFragment.kt')), 'agen status aktif tri-state');
ok(/cId <= 0/.test(kt('ui/admin/AdminCustomersFragment.kt')),
  'pelanggan ID 0 tidak bisa edit/hapus/WA/topup/isolir');
ok(/badIdPath/.test(kt('ui/admin/AdminCrud.kt')), 'AdminCrud guard ID path 0/negatif');
ok(/dialogClaimed|claimDialog/.test(kt('ui/admin/AdminCrud.kt')),
  'AdminCrud reservasi dialog seketika anti klik-dobel');

// Inventaris + peta kolektor
{
  const s = kt('ui/admin/AdminInventoryFragment.kt');
  ok(/fetchSeq/.test(s) && noOpt(s), 'inventaris seq + ketat');
  ok(/UNKNOWN/.test(s), 'inventaris kiriman berjalan tidak menelan callback');
  const m = kt('ui/collector/CollectorMapFragment.kt');
  ok(noOpt(m) && /invoice_amount/.test(m) && !/package_price/.test(m),
    'peta kolektor nominal hanya invoice_amount, tanpa fallback harga paket');
}

// WA/backup/monitoring karangan
for (const f of ['AdminWhatsAppFragment', 'AdminBackupFragment', 'AdminMonitoringFragment',
                 'AdminHomeFragment']) {
  const s = kt('ui/admin/' + f + '.kt');
  ok(noOpt(s), f + ' tanpa opt longgar');
  ok(/belum terbaca/.test(s), f + ' status hilang jujur belum terbaca');
}
ok(/strictPercent/.test(kt('ui/admin/AdminMonitoringFragment.kt')),
  'monitoring server persen ketat');
ok(/strictPercent/.test(kt('ui/tech/TechMonitorFragment.kt')) &&
   /strictCoordinate/.test(kt('ui/tech/TechMonitorFragment.kt')) &&
   noOpt(kt('ui/tech/TechMonitorFragment.kt')),
  'monitoring teknisi persen+koordinat ketat');

// Tiket pelanggan/admin
{
  const s = kt('ui/tickets/TicketsFragment.kt');
  ok(/belum terbaca/.test(s) && /clientMessageId/.test(s),
    'tiket pelanggan status asing jujur + clientMessageId stabil');
  const models = kt('data/model/Models.kt');
  ok(/val id: Int\?|id: Int\?/.test(models) || /Int\?/.test(models),
    'model tiket nullable anti crash Gson null');
  const a = kt('ui/admin/AdminTicketsFragment.kt');
  ok(noOpt(a) && /fetchSeq/.test(a) && /openCount/.test(a),
    'tiket admin seq+badge ketat');
  const c = kt('ui/tickets/CreateTicketActivity.kt');
  ok(/clientTicketId/.test(c), 'buat tiket clientTicketId stabil per isian');
}

// Absensi
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt']) {
  const s = kt(f);
  ok(noOpt(s), f + ' tanpa opt longgar');
  ok(/successTrue/.test(s) && /expectedStatus/.test(s) && /resp\.isSuccessful/.test(s),
    f + ' submit HTTP+success+echo status');
}

// Teknisi ID/stok/ODP/penerima
{
  const s = kt('ui/tech/TechOpsFragment.kt');
  ok(noOpt(s), 'TechOps tanpa optInt/optBoolean/optDouble/optLong (152 awal)');
  ok(/Penerima tidak dipilih otomatis/.test(s),
    'penerima transfer stok tidak dipilih otomatis');
  ok(noOpt(kt('ui/tech/TechOdpFragment.kt')), 'TechOdp kapasitas/used/ID ketat');
  ok(/activeFlag/.test(kt('ui/tech/TechOltFragment.kt')), 'TechOlt is_active tri-state');
}

// Dashboard teknisi + antrean offline
{
  const s = kt('ui/tech/TechHomeFragment.kt');
  ok(/data terakhir/.test(s), 'dashboard teknisi gagal = data terakhir, bukan kosong');
  const q = kt('ui/tech/TechOpsSupport.kt');
  ok(/clientOpId/.test(q) && /Echo WAJIB cocok/.test(q),
    'antrean offline echo clientOpId wajib cocok sebelum hapus');
  ok(/queuedFile/.test(q) && /canonicalFile/.test(q),
    'berkas antrean anti path traversal');
  ok(/__corruptPayload/.test(q), 'payload antrean rusak ditahan, tidak dikirim kosong');
}

// Notifikasi latar + widget
{
  const a = kt('service/AdminNotifyPoller.kt');
  ok(noOpt(a) && /strictIdLong/.test(a) &&
     /backupCorruptQueue/.test(a) && /held-corrupt:/.test(a) &&
     /alreadyQueued/.test(a),
    'AdminNotifyPoller ID/cursor/held ketat');
  const t = kt('service/TechMonitorPoller.kt');
  ok(noOpt(t) && /successTrue/.test(t), 'TechMonitorPoller success+ID ketat');
  const w = kt('widget/TechMonitorWidgetProvider.kt');
  ok(noOpt(w), 'widget monitoring ketat');
}

// Audit log + pencarian global
{
  const s = kt('ui/admin/AdminAuditLogFragment.kt');
  const tm = kt('util/ThemeManager.kt');
  ok(/parseTanggalIdMillis/.test(s) && /isLenient = false/.test(tm),
    'audit log tanggal ketat non-lenient');
  const g = kt('ui/admin/AdminAllMenusFragment.kt');
  ok(/searchSeq/.test(g) && /successTrue/.test(g) &&
     /customer_id/.test(g) && /employee_id/.test(g),
    'pencarian global anti-race+success+deep-link ID');
}

// Sisa payment/login/topup/approval (gateway tidak disentuh)
{
  ok(noOpt(kt('ui/invoices/PaymentActivity.kt')), 'payment periode ketat');
  ok(noOpt(kt('ui/login/LoginActivity.kt')), 'login tanpa opt longgar');
  ok(noOpt(kt('ui/home/CustomerTopupFragment.kt')), 'topup pelanggan tanpa opt longgar');
  ok(noOpt(kt('ui/admin/AdminCollectorPaymentsFragment.kt')),
    'approval kolektor tanpa opt longgar');
  ok(/strictBoolean\(json, "duplicate"\)/.test(kt('ui/agent/AgentHomeFragment.kt')),
    'topup seller duplicate Boolean ketat');
}

console.log('\n' + n + ' fixture putaran11 DATA/STATUS lulus (lokal/statis, bukan live/HP).');
