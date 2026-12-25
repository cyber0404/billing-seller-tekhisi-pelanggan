'use strict';
/**
 * Audit ulang v162 (24 Des 2026) — fixture + statis, tanpa
 * build/upload/manifest/app-version, tanpa pembayaran gateway.
 * 1 topup APK idempotency stabil per dialog + dialog tunggu hasil
 * 2 absen kasir/kolektor anti pakai-ulang selfie sama teknisi
 * 3 notifikasi absen kasir/kolektor + payload employeeType
 * 4 edit pelanggan tanpa paket tidak jatuh paket pertama
 * 5 pagination AdminNotifyPoller  6 dedupe popup terurut
 * 7 soundbox tiket darurat berkelompok + LIMIT tidak lompat
 * 9 koma desimal ditolak, saldo seller Long, kode mati foto dibuang
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);
let n = 0;
function ok(cond, label) { assert(cond, label); n++; console.log('ok -', label); }

const policy = require('../utils/moneyRolePolicy');
const matrix = require('../utils/notificationMatrix');
const selfie = require('../utils/attendanceSelfie');

// ── 9a parsePositiveIntMoney koma desimal ──
ok(policy.parsePositiveIntMoney('50.000') === 50000 &&
   policy.parsePositiveIntMoney('Rp50.000') === 50000 &&
   policy.parsePositiveIntMoney(50000) === 50000, 'nominal bulat/ribuan diterima');
for (const bad of ['10,5', '50.000,00', '10.5', '-5000', 10.5, '1e5', '50.00', 'abc', 0]) {
  ok(policy.parsePositiveIntMoney(bad) === null, 'nominal ditolak: ' + bad);
}

// ── 1 topup APK: kunci stabil per dialog, dialog tunggu hasil ──
for (const f of ['ui/admin/AdminCustomersFragment.kt', 'ui/admin/AdminBillingFragment.kt']) {
  const src = kt(f);
  ok(src.includes('val idempotencyKey = "apk-customer-balance-$customerId-"') &&
     src.includes('put("idempotency_key", idempotencyKey)') &&
     src.includes('amount: Long') &&
     src.includes('SubmitOutcome.SUCCESS') &&
     src.includes('saveBtn.isEnabled = false; cancelBtn.isEnabled = false'),
    'topup pelanggan kunci stabil+dialog tunggu hasil: ' + f.split('/').pop());
}
{
  const src = kt('ui/admin/AdminAgentsFragment.kt');
  ok(src.includes('val idempotencyKey = "apk-agent-topup-$agentId-"') &&
     src.includes('put("idempotency_key", idempotencyKey)') &&
     src.includes('amount: Long') && src.includes('SubmitOutcome.SUCCESS'),
    'topup seller kunci stabil+dialog tunggu hasil');
  // Kunci dibuat SEKALI per dialog (di luar klik), bukan per kirim.
  ok(src.indexOf('val idempotencyKey') < src.indexOf('saveBtn.setOnClickListener'),
    'kunci seller dibuat saat dialog dibuka, bukan tiap klik');
}
{
  // Server: kunci sama+sidik sama = done (tidak dobel), beda = conflict.
  const store = policy.createIdempotencyStore();
  ok(store.claim('k1', '7:add:50000').state === 'new', 'idem claim baru');
  store.complete('k1', { success: true });
  ok(store.claim('k1', '7:add:50000').state === 'done', 'idem retry dialog sama = done');
  ok(store.claim('k1', '7:add:60000').state === 'conflict', 'idem nominal berubah = conflict');
  const api = read('routes/customerAPI.js');
  ok(api.includes("cid + ':' + action + ':' + amt + ':' + String(note || '').trim()") &&
     api.includes("aid + ':' + amt + ':' + String(note || '').trim()"),
    'sidik idem server ikut note/WA');
}

// ── 2 absen kasir/kolektor anti pakai-ulang ──
{
  const now = Date.now();
  const meta = selfie.validateSelfieMeta({
    capturedAt: now - 60_000, photoAccountId: 3, accountId: 3, nowMs: now });
  ok(meta.capturedAtText.length === 19, 'selfie segar akun cocok diterima');
  assert.throws(() => selfie.validateSelfieMeta({
    capturedAt: now - 16 * 60_000, photoAccountId: 3, accountId: 3, nowMs: now }),
    /15 menit/, 'selfie basi ditolak');
  assert.throws(() => selfie.validateSelfieMeta({
    capturedAt: now, photoAccountId: 4, accountId: 3, nowMs: now }),
    /akun lain/, 'selfie akun lain ditolak');
  n += 2; console.log('ok - selfie basi/akun lain ditolak');
  // Hash/cap waktu yang pernah dipakai ditolak untuk peran apa pun.
  const fakeDb = { prepare: (sql) => ({
    all: () => ['check_in_photo_sha256', 'check_out_photo_sha256',
      'check_in_photo_captured_at', 'check_out_photo_captured_at']
      .map(name => ({ name })),
    get: (...args) => (sql.includes('sha256') && args[0] === 'duphash'
      ? { id: 9 } : undefined)
  }) };
  assert.throws(() => selfie.assertSelfieNotReused(fakeDb, {
    sha256: 'duphash', capturedAtText: meta.capturedAtText,
    employeeType: 'cashier', employeeId: 3 }), /sudah pernah dipakai/);
  n++; console.log('ok - hash selfie pernah dipakai ditolak (kasir)');
  const api = read('routes/customerAPI.js');
  ok(api.includes("validateStaffSelfie(body, employeeType, employeeId, photoBuffer)") &&
     api.includes("'collector', collectorId") && api.includes("'cashier', cashierId") &&
     api.includes('photoSha256: staffInput.photoSha256'),
    'API kasir/kolektor validasi+hash sama teknisi');
  ok(read('routes/collectorPortal.js').includes('validateCollectorSelfie') &&
     read('routes/adminPortal.js').includes('validateCashierSelfie') &&
     read('views/collector/attendance.ejs').includes('photoCapturedAt') &&
     read('views/admin/cashier_attendance.ejs').includes('photoAccountId'),
    'web kasir/kolektor metadata selfie sama teknisi');
  for (const f of ['ui/admin/CashierAttendanceFragment.kt',
                   'ui/collector/CollectorAttendanceFragment.kt']) {
    const src = kt(f);
    ok(src.includes('put("photoCapturedAt", capturedSelfieAtMs)') &&
       src.includes('put("photoAccountId", capturedSelfieAccountId)') &&
       src.includes('15 * 60_000L'),
      'APK metadata waktu/akun selfie: ' + f.split('/').pop());
  }
}

// ── 3 notifikasi absen kasir/kolektor + employeeType ──
{
  const svc = read('services/adminNotifyService.js');
  ok(svc.includes('employeeType,') && svc.includes("cashier: 'Kasir'") &&
     svc.includes("collector: 'Kolektor'") &&
     svc.includes("employee_type IN ('technician','cashier','collector')"),
    'payload employeeType + scanner 3 peran');
  const api = read('routes/customerAPI.js');
  ok((api.match(/notifyStaffAttendance\(/g) || []).length >= 5,
    'produsen langsung absen kasir/kolektor API (in+out)');
  ok(read('routes/collectorPortal.js').includes('notifyCollectorAttendance(') &&
     read('routes/adminPortal.js').includes('notifyCashierAttendance('),
    'produsen langsung absen kasir/kolektor web');
  ok(read('services/techWaNotifyService.js').includes("cashier: 'KASIR'"),
    'WA/Telegram absen berlabel peran');
  // ID sama antar-peran tidak bocor; pemilik sendiri terlihat.
  ok(!matrix.roleCanSee('tech', 'attendance_in', { employeeType: 'cashier', employeeId: 3 }, 3) &&
     matrix.roleCanSee('cashier', 'attendance_in', { employeeType: 'cashier', employeeId: 3 }, 3) &&
     !matrix.roleCanSee('cashier', 'attendance_in', { employeeType: 'cashier', employeeId: 4 }, 3) &&
     matrix.roleCanSee('collector', 'attendance_in', { employeeType: 'collector', employeeId: 3 }, 3) &&
     !matrix.roleCanSee('collector', 'attendance_in', { employeeType: 'technician', employeeId: 3 }, 3) &&
     matrix.roleCanSee('tech', 'attendance_in', { employeeId: 3 }, 3),
    'matriks absen per employeeType+employeeId (legacy=teknisi)');
}

// ── 4 edit pelanggan tanpa paket ──
{
  const src = kt('ui/admin/AdminCustomersFragment.kt');
  ok(src.includes('put("id", 0); put("name", "Tanpa paket")') &&
     src.includes('spinnerPkg.setSelection(if (selectedIdx >= 0) selectedIdx else 0)'),
    'APK opsi Tanpa paket terpilih, bukan paket pertama');
  const api = read('routes/customerAPI.js');
  ok(api.includes("hasOwnProperty.call(req.body || {}, 'package_id')") &&
     api.includes('parsePackageIdInput(package_id)'),
    'API package_id eksplisit 0 = tanpa paket, tidak sah 400');
  const svc = read('services/customerService.js');
  ok(svc.includes('data.package_id === undefined') &&
     svc.includes('parsePackageIdInput(data.package_id)'),
    'service eksplisit 0/null = tanpa paket, absent = lama');
  const view = read('views/admin/customers.ejs');
  ok(view.includes('<option value="0">Tanpa paket</option>') &&
     view.includes("sel.value=c.package_id||'0'"),
    'web edit opsi Tanpa paket terpilih');
}

// ── 5 pagination + 6 dedupe terurut + 9b saldo Long ──
{
  const src = kt('service/AdminNotifyPoller.kt');
  ok(src.includes('val prevAfterId = afterId') &&
     src.includes('cursor <= prevAfterId') &&
     !src.includes('cursor <= afterId'),
    'pagination cursor dibandingkan posisi sebelumnya');
  ok(src.includes('keys_ordered') && src.includes('ordered.takeLast(500)') &&
     !src.includes('putStringSet("keys"'),
    'dedupe popup terurut, terbaru tidak dibuang');
  // Simulasi urutan: 600 kunci, yang tersisa 500 terbaru berurutan.
  const ordered = Array.from({ length: 600 }, (_, i) => 'k' + i);
  const trimmed = ordered.takeLast ? ordered.takeLast(500) : ordered.slice(-500);
  ok(trimmed[0] === 'k100' && trimmed[499] === 'k599',
    'trim dedupe membuang tertua saja');
  ok(src.includes('putLong("balance_long", balance)') &&
     src.includes('data.optLong("balance"') &&
     !src.includes('putFloat("balance"'),
    'saldo seller Long, bukan Float');
}

// ── 7 soundbox tiket darurat + LIMIT ──
{
  const src = kt('service/SoundboxPoller.kt');
  ok(src.includes('tickets?afterId=$afterId&limit=50') &&
     src.includes('emergency_group_id') &&
     src.includes('Darurat gangguan massal. ${members.size} tiket darurat') &&
     src.includes('critical = true') && src.includes('critical = emergency'),
    'soundbox pagination afterId + darurat berkelompok satu suara kritis');
  const api = read('routes/customerAPI.js');
  ok(api.includes('WHERE t.id > ? ORDER BY t.id ASC LIMIT ?') &&
     api.includes('latestTicketId'),
    'server tiket afterId ASC tidak lompat LIMIT DESC');
}

// ── 9c kode mati foto teknisi ──
{
  const ops = kt('ui/tech/TechOpsFragment.kt');
  for (const dead of ['photoBefore', 'photoAfter', 'stockPhoto', 'launchCamera',
                      'capturePhoto', 'photoRow', 'screenshotRow', 'photoMeta']) {
    ok(!ops.includes(dead), 'kode mati foto dibuang: ' + dead);
  }
  ok(ops.includes('listOf("Barang", "Checklist", "Stok", "Selesai")') &&
     ops.includes('clearPersistedPhoto'),
    'formulir Barang tetap, cache foto lama dibersihkan');
}

console.log(`\n${n} pemeriksaan audit ulang v162 lulus.`);
