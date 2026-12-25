'use strict';
/* Fixture audit putaran 7 v162: 13 item.
   Bukti fixture lokal + pemeriksaan statis, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

(async () => {
  const crud = kt('ui/admin/AdminCrud.kt');
  const api = read('routes/customerAPI.js');

  // 1. Edit karyawan: is_active hilang tidak menonaktifkan
  {
    ok(/status belum terbaca — dibiarkan = tidak diubah/.test(crud) &&
       /if \(item != null && !known && !touched\) null to null/.test(crud),
      '1 switch status hilang tidak dikirim bila dibiarkan');
    ok(!/item == null -> true\n\s+else -> false/.test(crud),
      '1 tidak ada tebakan nonaktif saat edit');
    ok(/Status aktif tidak terbaca\. Muat ulang data lalu coba lagi; status lama tidak diubah/.test(api) &&
       /body\.is_active === false \|\| body\.is_active === 0/.test(api),
      '1 server menolak is_active null/rusak, bukan jadi 0');
    // Simulasi aturan server
    const parse = (v) => (v === true || v === 1 || v === '1' || v === 'true') ? 1
      : (v === false || v === 0 || v === '0' || v === 'false') ? 0 : 'error';
    ok(parse(undefined) === 'error' && parse(null) === 'error' &&
       parse('null') === 'error' && parse(1) === 1 && parse(0) === 0,
      '1 fixture parse is_active: hilang/null error, 1/0 sah');
  }

  // 2. Admin absensi kasir: pilihan tidak tebak id 1
  {
    const s = kt('ui/admin/CashierAttendanceFragment.kt');
    ok(/private var currentCashierId = 0/.test(s) &&
       !/currentCashierId = 1/.test(s) &&
       /— Pilih kasir —/.test(s) &&
       /requestedCashierId > 0/.test(s),
      '2 kasir awal belum dipilih, query tanpa cashier_id tebakan');
    ok(/"choose" -> "👆 PILIH KASIR DULU"/.test(s) &&
       /Pilih kasir di atas untuk melihat rekap/.test(s),
      '2 keadaan belum memilih jujur, bukan rekap kasir lain');
    ok(/cashiers\.optJSONObject\(i\)/.test(s) &&
       /skippedCashiers/.test(s),
      '2 elemen daftar kasir non-objek dilewati+dilaporkan');
  }

  // 3 + 9 + 10. Absensi kolektor/kasir (+teknisi kunci selfie)
  for (const [file, label] of [
    ['ui/admin/CashierAttendanceFragment.kt', 'kasir'],
    ['ui/collector/CollectorAttendanceFragment.kt', 'kolektor'],
  ]) {
    const s = kt(file);
    ok(/requestLocationUpdates\(provider, 1_000L/.test(s) &&
       /Periksa GPS Lagi \(titik baru\)/.test(s) &&
       /locationPermissionLauncher/.test(s) &&
       !/requestPermissions\(arrayOf\(Manifest\.permission\.ACCESS_FINE_LOCATION/.test(s),
      '3 ' + label + ' minta GPS baru + izin via launcher');
    ok(/requestFreshFix\(\)[\s\S]{0,200}fetchAttendance\(\)/.test(s),
      '3 ' + label + ' izin diberikan -> GPS baru + muat ulang');
    ok(/STATUS ABSENSI BELUM TERBACA/.test(s) &&
       /lastKnownStatus == "unknown"/.test(s) &&
       /Coba Muat Status Absensi Lagi/.test(s),
      '9 ' + label + ' status tak dikenal dikunci + coba lagi');
    ok(/withContext\(Dispatchers\.IO\) \{[\s\S]{0,300}scaleDown\(selfieSnapshot, 1024\)/.test(s) &&
       /if \(base64Photo\.isEmpty\(\)\)/.test(s) &&
       /put\("photo", base64Photo\)/.test(s) &&
       !/if \(base64Photo\.isNotEmpty\(\)\) \{\s*\n\s*put\("photo"/.test(s),
      '9 ' + label + ' kompres IO, foto kosong batal kirim');
    ok(/attendanceNoteDraft/.test(s) && /setText\(attendanceNoteDraft\)/.test(s) &&
       /attendanceNoteDraft = ""/.test(s),
      '9 ' + label + ' catatan draft awet muat ulang, bersih sesudah sukses');
    ok(/if \(submitting\) \{[\s\S]{0,200}ganti foto selfie/.test(s) &&
       /btnCapturePhoto\?\.isEnabled = false/.test(s) &&
       /selfieSnapshot/.test(s) && /selfieAtSnapshot/.test(s),
      '10 ' + label + ' ganti selfie dikunci saat submit + snapshot');
  }
  {
    const s = kt('ui/tech/TechAttendanceFragment.kt');
    ok(/ganti foto selfie/.test(s) && /selfieSnapshot/.test(s) &&
       /btnCapturePhoto\?\.isEnabled = !submitting/.test(s),
      '10 teknisi ganti selfie dikunci saat submit + snapshot');
  }

  // 4. Retry idempotency seller: data lengkap QR/password/WA jujur
  {
    // Putaran 8: payload awal kini membawa QR lengkap (bukan null).
    ok(/voucherPass,/.test(api) &&
       /qrPayload: voucherQr/.test(api) &&
       /belum diketahui \(periksa chat pembeli sebelum kirim ulang\)/.test(api),
      '4 payload awal buy-voucher lengkap + WA/QR jujur');
    ok(/waStatus: 'belum diketahui \(periksa chat pelanggan/.test(api),
      '4 payload awal pay-invoice WA jujur');
    const s = kt('ui/agent/AgentHomeFragment.kt');
    ok(/cleanStr\(data, "qrPayload"\)/.test(s) &&
       /Status WhatsApp ke pembeli/.test(s) &&
       !/Voucher dikirim otomatis ke WhatsApp pembeli/.test(s),
      '4 APK struk memakai QR + status WA server, tidak mengklaim terkirim');
    ok(!/optString\("voucherPass", code\)/.test(s),
      '4 password tidak ditebak sama username');
  }

  // 5. Topup pelanggan idempotency/refresh/polling ke-100
  {
    const s = kt('ui/home/CustomerTopupFragment.kt');
    ok(/pendingIdempotencyKey/.test(s) &&
       /put\("idempotency_key", idempotencyKey\)/.test(s) &&
       /refreshPendingStatus/.test(s) &&
       /startPolling\(activeTopupId, immediate = true\)/.test(s),
      '5 kunci stabil + tarik-refresh cek pending segera');
    ok(/var terminal = false/.test(s) &&
       /if \(!terminal && tries >= 100/.test(s),
      '5 polling ke-100 tidak menimpa status akhir');
    ok(/api-customer-topup-create:/.test(api) &&
       /moneyIdemStore\.complete\(idemScope, payload\)/.test(api),
      '5 server topup pelanggan honor idempotency');
    // Fixture store: retry kunci sama = hasil lama
    const money = require('../utils/moneyRolePolicy');
    const mem = money.createIdempotencyStore({});
    ok(mem.claim('topup:1:k', '50000').state === 'new', '5 klaim topup baru');
    mem.beginEffect('topup:1:k');
    mem.complete('topup:1:k', { success: true, data: { topupId: 9 } });
    const dup = mem.claim('topup:1:k', '50000');
    ok(dup.state === 'done' && dup.result.data.topupId === 9,
      '5 retry topup mengembalikan topup lama');
    ok(mem.claim('topup:1:k', '100000').state === 'conflict',
      '5 nominal beda kunci sama = conflict');
  }

  // 6. Seller harga/saldo/struk kosong
  {
    const s = kt('ui/agent/AgentHomeFragment.kt');
    ok(/longOrNull\(priceObj, "sell_price"\)\?\.takeIf \{ it > 0 \}/.test(s) &&
       /longOrNull\(agentObj, "balance"\)/.test(s) &&
       /Saldo Belum Terbaca/.test(s),
      '6 harga/saldo ketat positif, saldo hilang tidak ditebak cukup/kurang');
    ok(/pricesArr\.optJSONObject\(i\)/.test(s) &&
       /daftar harga belum terbaca/.test(s),
      '6 daftar harga hilang/non-objek jujur tidak crash');
    ok(/kodenya belum terbaca\. Jangan buat lagi/.test(s) &&
       /password belum terbaca/.test(s) &&
       /nominal belum terbaca/.test(s) &&
       /Struk tidak dicetak: username\/password/.test(s),
      '6 struk kosong jujur, tidak dicetak');
  }

  // 7. Daftar admin: data hilang jujur, non-objek tidak crash
  {
    const adminDir = path.join(ROOT,
      'android-app/app/src/main/java/net/gobes/billing/ui/admin');
    const files = fs.readdirSync(adminDir).filter(f => f.endsWith('.kt'));
    const offenders = files.filter(f =>
      /\.getJSONObject\(/.test(fs.readFileSync(path.join(adminDir, f), 'utf8')));
    ok(offenders.length === 0,
      '7 tidak ada getJSONObject di daftar admin: ' + offenders.join(','));
    ok(/fun objects\(arr: org\.json\.JSONArray\?\)/.test(crud) &&
       /fun warnSkipped/.test(crud),
      '7 helper objects/warnSkipped tersedia');
    for (const [f, label] of [
      ['AdminAgentsFragment.kt', 'seller'], ['AdminAreasFragment.kt', 'area'],
      ['AdminCashiersFragment.kt', 'kasir'], ['AdminCollectorsFragment.kt', 'kolektor'],
      ['AdminPackagesFragment.kt', 'paket'], ['AdminRoutersFragment.kt', 'router'],
      ['AdminTechniciansFragment.kt', 'teknisi'], ['AdminTicketsFragment.kt', 'tiket'],
      ['AdminBackupFragment.kt', 'backup'], ['AdminExpensesFragment.kt', 'pengeluaran'],
      ['AdminCashInFragment.kt', 'pemasukan'], ['AdminVouchersFragment.kt', 'batch'],
    ]) {
      const s = kt('ui/admin/' + f);
      ok(/AdminCrud\.objects\(/.test(s) && /warnSkipped/.test(s),
        '7 daftar ' + label + ' non-objek dilewati+dilaporkan');
    }
    ok(/Daftar area belum terbaca/.test(kt('ui/admin/AdminAreasFragment.kt')) &&
       /Keadaan stok belum terbaca/.test(kt('ui/admin/AdminHomeFragment.kt')) &&
       /Riwayat webhook belum terbaca/.test(kt('ui/admin/AdminWebhookGatewayFragment.kt')),
      '7 array hilang bukan diklaim kosong/aman');
  }

  // 8. GPS teknisi basi label + scroll + urutan respons
  {
    const s = kt('ui/tech/TechAttendanceFragment.kt');
    ok(/gpsTicker/.test(s) && /15_000L/.test(s) &&
       /setTextColor\(Color\.parseColor\(if \(loc != null\) "#4ADE80" else "#FBBF24"\)\)/.test(s),
      '8 label GPS teknisi dievaluasi berkala + warna ikut basi');
    ok(/savedScrollY/.test(s) && /scrollTo\(0, savedScrollY\)/.test(s),
      '8 scroll teknisi dipertahankan sesudah muat ulang');
    ok(/val seq = \+\+fetchSeq/.test(s) && /if \(seq != fetchSeq/.test(s),
      '8 respons lama teknisi diabaikan');
    for (const f of ['ui/admin/CashierAttendanceFragment.kt',
                     'ui/collector/CollectorAttendanceFragment.kt']) {
      const t = kt(f);
      ok(/fetchSeq/.test(t) && /savedScrollY/.test(t) && /gpsTicker/.test(t),
        '8 pola sama di ' + f.split('/').pop());
    }
  }

  // 11. Sheet topup seller QR decode IO/gagal jujur/link/null
  {
    const s = kt('ui/agent/AgentHomeFragment.kt');
    ok(/Decode base64\+bitmap di IO/.test(s) &&
       /QR pembayaran gagal ditampilkan/.test(s) &&
       /QR pembayaran belum terbaca/.test(s) &&
       !/catch \(_: Exception\) \{\}\n        \}\n\n        \/\/ 2\. High-Contrast/.test(s),
      '11 QR sheet decode IO + gagal/kosong jujur');
    ok(/uri\.scheme != "https" && uri\.scheme != "http"/.test(s) &&
       /Link pembayaran tidak bisa dibuka/.test(s) &&
       /cleanStr\(data, "paymentLink"\)/.test(s),
      '11 link pembayaran divalidasi + try/catch + null bersih');
    ok(/Cara bayar belum terbaca dari server/.test(s),
      '11 semua cara bayar kosong ditulis jujur');
  }

  // 12. AdminCrud create idempotency/dialog hapus/edit dobel
  {
    ok(/apk-crud-create-/.test(crud) &&
       /path\.endsWith\("\/create"\) \|\| path\.endsWith\("\/stock\/add"\)/.test(crud) &&
       /DialogInputs\.lock\(layout\)/.test(crud),
      '12 semua create AdminCrud ber-kunci stabil + isian terkunci');
    ok(/claimDialog\(ctx\)/.test(crud) &&
       /Dialog lain masih terbuka/.test(crud) &&
       /activeDialog = dialog/.test(crud),
      '12 dialog edit/hapus dobel ditolak');
    ok(/api-admin-entity-create:/.test(api) &&
       /api-admin-inventory:/.test(api),
      '12 server entity/inventaris honor idempotency create');
    const del = crud.slice(crud.indexOf('fun deleteConfirm'));
    ok(/dialog\.setCancelable\(false\)/.test(del),
      '12 dialog hapus terkunci selama menghapus');
  }

  // 13. Callback cetak context null
  for (const f of ['ui/agent/AgentHomeFragment.kt',
                   'ui/agent/AgentBillingFragment.kt',
                   'ui/agent/AgentHistoryFragment.kt']) {
    const s = kt(f);
    ok(!/printRawLines\(requireContext\(\)/.test(s) &&
       /val appCtx = context\?\.applicationContext \?: return/.test(s) &&
       /Toast\.makeText\(appCtx/.test(s),
      '13 callback cetak ' + f.split('/').pop() + ' pakai appContext');
  }

  console.log('\nPUTARAN7 OK ' + n + ' pemeriksaan');
})().catch((e) => { console.error(e); process.exit(1); });
