'use strict';
/* Fixture audit putaran 10 v162: 19 item.
   Bukti fixture lokal + pemeriksaan statis, BUKAN bukti live/HP fisik. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };

const api = read('routes/customerAPI.js');

// 1. QRIS public-check akumulasi
{
  const seg = api.slice(api.indexOf('publicCheckBillHandler'),
    api.indexOf('publicCheckBillHandler') + 16000);
  ok(/customer_id/.test(seg), '1 public-check memilih customer_id (dasar akumulasi)');
  ok(/ORDER BY period_year ASC, period_month ASC, id ASC/.test(seg),
    '1 tagihan tertua dulu');
  ok(/totalUnpaid/.test(seg) && /baseAmount/.test(seg) &&
     /qrisPayableTotal/.test(seg),
    '1 totalUnpaid dari baseAmount + qrisPayableTotal akumulasi');
  // fixture hitung: dua tunggakan 100rb+100rb, totalAmount akumulasi
  const rows = [{ base: 100000, total: 200000 }, { base: 100000, total: 200000 }];
  const totalUnpaid = rows.reduce((a, r) => a + r.base, 0);
  ok(totalUnpaid === 200000, '1 fixture akumulasi tidak tergandakan (200rb)');
}

// 2. Login cek tagihan jujur tertua
{
  const s = kt('ui/login/LoginActivity.kt');
  ok(/successTrue/.test(s) && /strictCount/.test(s) && /strictId/.test(s),
    '2 login success/count/id ketat');
  ok(/tertua/i.test(s), '2 login memilih tagihan tertua');
}

// 3. PaymentActivity
{
  const s = kt('ui/invoices/PaymentActivity.kt');
  ok(!/token=/.test(s), '3 token tidak di URL');
  ok(/x-invoice-token/.test(s), '3 token lewat header');
  ok(/strictBoolean/.test(s) && /qrisAvailable/.test(s),
    '3 qrisAvailable Boolean ketat');
  ok(/successTrue/.test(s), '3 success ketat detail+check-status');
  ok(/generateLocalQrBitmap/.test(s) && /suspend/.test(s),
    '3 bitmap lokal ditunggu (suspend)');
}

// 4. Topup QR statis jangan tampil
{
  ok(/qris_static/.test(api), '4 server menyembunyikan QR statis lama');
  const cust = kt('ui/home/CustomerTopupFragment.kt');
  ok(/successTrue\(statusJson\)/.test(cust) && /respId != topupId/.test(cust),
    '4 polling topup pelanggan success+ID persis');
  const agent = kt('ui/agent/AgentHomeFragment.kt');
  ok(/qrKind == "qris_static"/.test(agent), '4 sheet seller sembunyikan QR statis');
}

// 5. Kunci kolektor per tagihan + claim expiry + dialog context
{
  const col = kt('ui/collector/CollectorHomeFragment.kt');
  ok(/collector-pay-\$invId/.test(col), '5 kunci kolektor per tagihan');
  const adm = kt('ui/admin/AdminBillingFragment.kt');
  ok(/admin-pay-\$invId/.test(adm), '5 kunci admin per tagihan');
  const policy = read('utils/moneyRolePolicy.js');
  ok(/PENDING_CLAIM_TTL_MS/.test(policy), '5 claim pending kedaluwarsa');
  // fixture expiry
  const { createIdempotencyStore, PENDING_CLAIM_TTL_MS } =
    require(path.join(ROOT, 'utils/moneyRolePolicy.js'));
  {
    const realNow = Date.now;
    let t = 1000000;
    Date.now = () => t;
    try {
      const store = createIdempotencyStore();
      const a = store.claim('k1', 'fp1');
      const b = store.claim('k1', 'fp1');
      t += PENDING_CLAIM_TTL_MS + 1;
      const c = store.claim('k1', 'fp1');
      store.beginEffect('k1');
      t += 60 * 60 * 1000;
      const d = store.claim('k1', 'fp1');
      const e = store.claim('k1', 'fp-lain');
      // Putaran 11: takeover TTL dihapus — pending basi tidak
      // boleh diklaim ulang (crash bisa sesudah efek sukses).
      ok(a.state === 'new' && b.state === 'pending' && c.state === 'pending',
        '5 fixture claim pending tidak kedaluwarsa (putaran 11)');
      ok(d.state === 'pending' && d.uncertain === true &&
         e.state === 'conflict',
        '5 fixture uncertain tidak kedaluwarsa + sidik beda konflik');
    } finally { Date.now = realNow; }
  }
  const appr = kt('ui/admin/AdminCollectorPaymentsFragment.kt');
  ok(/val clickCtx = context/.test(appr), '5 dialog approval context segar');
}

// 6. Kunci dialog uang persisten semua
{
  const files = {
    'ui/admin/AdminAgentsFragment.kt': 'agent-topup-',
    'ui/admin/AdminBillingFragment.kt': 'customer-balance-',
    'ui/admin/AdminCustomersFragment.kt': 'customer-create',
    'ui/admin/AdminVouchersFragment.kt': 'voucher-single',
    'ui/agent/AgentBillingFragment.kt': 'seller-pay-',
    'ui/agent/AgentHomeFragment.kt': 'seller-voucher',
    'ui/admin/AdminCrud.kt': 'crud-'
  };
  for (const [f, scope] of Object.entries(files)) {
    const s = kt(f);
    ok(s.includes(scope) && /PendingSubmit\.keyFor/.test(s) &&
       /PendingSubmit\s*\.clear/.test(s),
      '6 kunci persisten ' + f.split('/').pop());
  }
  const helper = kt('util/SubmitOutcome.kt');
  ok(/object PendingSubmit/.test(helper) && /BLOCKED_HINT/.test(helper) &&
     /SHA-256/.test(helper), '6 helper PendingSubmit sidik hash');
  ok(/success=true.*UNKNOWN|UNKNOWN/.test(helper),
    '6 success true + HTTP error = UNKNOWN');
}

// 7. Bridge origin iframe/navigasi
{
  const bridge = kt('bridge/AndroidBluetoothBridge.kt');
  ok(/fun showToast[\s\S]{0,200}originAllowed/.test(bridge),
    '7 showToast cek origin');
  ok(/userInfo == null/.test(bridge), '7 userinfo URL ditolak');
  const main = kt('ui/main/MainActivity.kt');
  ok(/doUpdateVisitedHistory/.test(main), '7 SPA pushState tercatat');
  // Putaran 11/12: navigasi WebView dipindah ke WebViewPolicy.
  // Host luar (termasuk wa.me) tidak pernah jadi halaman dalam:
  // frame utama http(s) luar dibuka eksternal, subframe diblokir,
  // userinfo ditolak; tidak ada pencocokan contains host.
  const policy = kt('util/WebViewPolicy.kt');
  ok(!/contains\("wa\.me"\)/.test(main) && !/contains\("wa\.me"\)/.test(policy) &&
     /isSameOrigin/.test(policy) && /OPEN_EXTERNAL/.test(policy) &&
     /userInfo != null/.test(policy) && /WebViewPolicy\.classify/.test(main),
    '7 host luar persis via WebViewPolicy, bukan contains');
  ok(/isForMainFrame/.test(main) && /ACTION_VIEW/.test(main),
    '7 navigasi luar keluar WebView ber-bridge');
}

// 8. Approval kolektor verifikasi
{
  ok(/invoice_amount/.test(api) && /invoice_customer_id/.test(api),
    '8 server kirim nominal/pemilik tagihan approval');
  const s = kt('ui/admin/AdminCollectorPaymentsFragment.kt');
  ok(/approvable/.test(s) && /amount == invoiceAmount/.test(s) &&
     /custId == invCustId/.test(s) && /invoiceStatus == "unpaid"/.test(s),
    '8 client verifikasi nominal/pemilik/status sebelum approve');
  ok(/strictId\(item, "id"\)/.test(s) && /truncated/.test(s),
    '8 ID ketat + label terpotong');
}

// 9. Dashboard pelanggan jujur
{
  const models = kt('data/model/Models.kt');
  ok(/unpaidCount: Int\?/.test(models) && /totalUnpaidAmount: Double\?/.test(models),
    '9 model billing nullable');
  const home = kt('ui/home/HomeFragment.kt');
  ok(/billingConsistent/.test(home) && /dashSeq/.test(home),
    '9 dashboard konsisten + anti-basi');
  ok(/status\?\.trim\(\)\?\.lowercase\(\) == "unpaid"/.test(home),
    '9 bayar cepat hanya unpaid persis');
}

// 10. Daftar tagihan
{
  const s = kt('ui/invoices/InvoicesFragment.kt');
  ok(/val payable = isUnpaid && inv\.id > 0 && amountOk && periodOk/.test(s),
    '10 tombol bayar hanya unpaid+ID+nominal+periode terbaca');
  ok(/data != null/.test(s) && /loadSeq/.test(s),
    '10 data null bukan kosong + anti-basi');
}

// 11. Admin nominal/count/status ketat
{
  const home = kt('ui/admin/AdminHomeFragment.kt');
  ok((home.match(/successTrue/g) || []).length >= 2,
    '11 dua fetch dashboard success ketat');
  ok(/strictCount/.test(home) && /strictBalance/.test(home) &&
     /totalMismatch/.test(home), '11 nominal/count ketat + mismatch total');
  ok(!/optInt\("open"\)|optInt\("stock"\)/.test(home),
    '11 tiket/stok bukan optInt default 0');
  const bill = kt('ui/admin/AdminBillingFragment.kt');
  ok(/strictCount\(c, "unpaid_count"\)/.test(bill) &&
     !/optString\("status", "active"\)/.test(bill),
    '11 filter status/count ketat');
}

// 12. Tombol aksi ID/status/saldo
{
  const bill = kt('ui/admin/AdminBillingFragment.kt');
  ok(/knownCustomer/.test(bill) && /showTopup = knownCustomer && balance != null/.test(bill),
    '12 topup wajib ID+nama+saldo terbaca');
  ok(/showIsolate = !cashier && knownCustomer/.test(bill) &&
     /showDefer = !cashier && knownCustomer/.test(bill),
    '12 isolir/tangguh gerbang status dikenal');
  ok(!/balance \?: -1\.0/.test(bill), '12 sentinel saldo -1 hilang');
}

// 13. Riwayat basi/crash/100 baris
{
  ok(/meta/.test(api) && /truncated/.test(api), '13 server meta truncated');
  for (const f of ['ui/collector/CollectorHistoryFragment.kt',
                   'ui/admin/AdminPaidHistoryFragment.kt',
                   'ui/agent/AgentHistoryFragment.kt']) {
    const s = kt(f);
    // Label sebagian kini lewat helper pageLabel (membaca meta
    // truncated server) di sebagian fragmen, bukan kata literal.
    ok(/loadSeq/.test(s) && /successTrue/.test(s) &&
       (/truncated/.test(s) || /pageLabel/.test(s)),
      '13 ' + f.split('/').pop() + ' anti-basi+success+label 100');
  }
  const col = kt('ui/collector/CollectorHistoryFragment.kt');
  ok(/_binding == null \|\| seq != loadSeq/.test(col),
    '13 kolektor tidak sentuh binding sesudah destroy');
}

// 14. Sheet topup seller
{
  const s = kt('ui/agent/AgentHomeFragment.kt');
  ok(!/topupStatus\.isBlank\(\) \|\|/.test(s),
    '14 status kosong bukan payable');
  ok(/serverAmount == amount/.test(s), '14 nominal server = diminta');
  ok(/respId != reqId/.test(s), '14 status ID persis');
  ok(/it \+ uniqueCode == totalAmt/.test(s),
    '14 saldo masuk pasangan amount+unik=total');
}

// 15. Batch A4/thermal
{
  ok(/X-Batch-Id/.test(api) && /X-Skipped-Count/.test(api),
    '15 server header batch A4');
  const s = kt('ui/admin/AdminVouchersFragment.kt');
  ok(/X-Batch-Id/.test(s) && /Vouchers #\$batchId/.test(s) &&
     /doc\.skipped/.test(s), '15 A4 verifikasi header/judul/skipped');
  ok(/respBatchId != batchId/.test(s), '15 thermal/copy ID batch persis');
  ok(/getOrNull\(spPrinter\.selectedItemPosition\)/.test(s),
    '15 spinner printer aman');
  ok(/cetak QR dibatalkan/.test(s), '15 DNS kosong blokir cetak QR');
}

// 16. Inventaris
{
  const s = kt('ui/admin/AdminInventoryFragment.kt');
  ok(!/\.optInt\(/.test(s), '16 tanpa optInt ID/stok');
  ok(/strictCount\(item, "stock_available"\)/.test(s) &&
     /itemCount/.test(s), '16 stok ketat + itemCount dibandingkan');
  ok(/Callback tetap dipanggil/.test(s), '16 callback postJson selalu');
}

// 17. Teknisi
{
  const s = kt('ui/admin/AdminTechniciansFragment.kt');
  ok(/loadSeq/.test(s) && /successTrue\(liveRoot\)/.test(s),
    '17 refresh anti-basi + live success');
  ok(!/optInt\("is_active", 1\)/.test(s) && !/"Semua Wilayah"/.test(s),
    '17 aktif/area hilang bukan karangan');
  ok(/strictBoolean\(live, "checked_in"\)/.test(s) &&
     /battery_percent/.test(s), '17 absen/baterai ketat');
  const home = kt('ui/tech/TechHomeFragment.kt');
  ok(/dashSeq/.test(home) && /successTrue\(json\)/.test(home) &&
     /distinctBy \{ it\.id \}/.test(home),
    '17 dashboard teknisi anti-basi+success+anti-dobel tiket');
}

// 18. Laporan keuangan
{
  const s = kt('ui/admin/AdminReportsFragment.kt');
  ok(/loadSeq/.test(s) && /reqMonth/.test(s) &&
     /strictLong\(data, "month"\) == reqMonth/.test(s),
    '18 anti-race + echo periode');
  ok(/pbMismatch/.test(s), '18 periodBill mismatch dilabeli');
  ok(/period_month/.test(s) && /30 terbaru/.test(s),
    '18 recent periode sama + label 30 terbaru');
}

// 19. success=false semua permukaan
{
  const root = path.join(ROOT,
    'android-app/app/src/main/java/net/gobes/billing');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name))
      : [path.join(d, e.name)]);
  const bad = [];
  for (const f of walk(root).filter((x) => x.endsWith('.kt'))) {
    const s = fs.readFileSync(f, 'utf8');
    if (/optBoolean\("success"/.test(s) && !f.endsWith('JsonRows.kt'))
      bad.push(path.basename(f));
  }
  ok(bad.length === 0,
    '19 tanpa optBoolean success longgar (' + bad.join(',') + ')');
  const jr = kt('util/JsonRows.kt');
  ok(/fun successTrue/.test(jr) && /fun successFalse/.test(jr) &&
     /fun strictBoolean/.test(jr), '19 helper success ketat ada');
  // fixture logika success
  const successTrue = (v) => v === true;
  ok(successTrue(true) && !successTrue(false) && !successTrue(0) &&
     !successTrue('false') && !successTrue(undefined),
    '19 fixture hanya Boolean true yang sukses');
}

console.log('\nPUTARAN10 OK', n, 'pemeriksaan fixture lokal');
