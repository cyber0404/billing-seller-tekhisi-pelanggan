'use strict';
/* Fixture audit putaran 8 v162: 10 item.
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
  const api = read('routes/customerAPI.js');

  // 1. Seller voucher kode/password/QR retry jujur lengkap
  {
    const buy = api.slice(api.indexOf("router.post('/agent/buy-voucher'"),
      api.indexOf('// Riwayat transaksi agen'));
    ok(!/Math\.random\(\) \* 900000/.test(buy) &&
       !/voucherPass = voucherCode/.test(buy) &&
       !/profile \|\| 'Paket Voucher'/.test(buy) &&
       !/price \|\| 5000/.test(buy) && !/0\.85/.test(buy) &&
       !/'24 Jam'/.test(buy) && !/'Default Hotspot'/.test(buy),
      '1 buy-voucher tanpa kode/password/harga/paket tebakan');
    ok(/resolveHotspotHost/.test(buy) &&
       buy.indexOf('resolveHotspotHost') < buy.indexOf('moneyIdemStore.complete') &&
       /buildData\(buyer_phone/.test(buy) && /qrPayload: voucherQr/.test(buy),
      '1 payload awal idempotency lengkap termasuk QR');
    ok(/tidak dikirim \(kode\/password voucher belum terbaca/.test(buy),
      '1 WA pembeli tidak dikirim bila kredensial hilang');
    const home = kt('ui/agent/AgentHomeFragment.kt');
    ok(!/ifBlank \{ profile \}/.test(home) && !/ifBlank \{ validity \}/.test(home) &&
       /paket belum terbaca/.test(home) && /duplicate/.test(home),
      '1 APK seller paket/masa aktif hilang jujur, duplicate dibedakan');
    const { loginUrl, qrPayload } = require('../utils/hotspotLoginQr');
    ok(loginUrl('wifi.gobes.id', 'ABC123', '') === '' &&
       qrPayload('wifi.gobes.id', 'ABC123', null) === '' &&
       qrPayload('wifi.gobes.id', 'ABC123', 'null') === '' &&
       qrPayload('wifi.gobes.id', 'ABC123', 'XYZ789').includes('password=XYZ789'),
      '1 fixture QR: password hilang/null = QR kosong, lengkap = URL login');
  }

  // 2. Pay-invoice duplicate vs alreadyPaid
  {
    ok((api.match(/alreadyPaid: true, duplicate: false/g) || []).length >= 2 &&
       /alreadyPaid: Boolean\(payGuardError\.alreadyPaid\),[\s\S]{0,120}duplicate: Boolean\(payGuardError\.duplicate\)/.test(api),
      '2 server alreadyPaid bukan duplicate (admin/kolektor/seller)');
    ok(/unisolateState/.test(api) && /masih_ada_tunggakan/.test(api) &&
       /tidak dikirim ulang \(status WA pembayaran asal belum diketahui\)/.test(api),
      '2 WA/unisolate already-paid jujur');
    for (const f of ['ui/agent/AgentBillingFragment.kt',
                     'ui/admin/AdminBillingFragment.kt',
                     'ui/collector/CollectorHomeFragment.kt']) {
      const s = kt(f);
      ok(!/alreadyPaid"\) \|\| json\.optBoolean\("duplicate"\)/.test(s) &&
         !/alreadyPaid"\) \|\| resultJson/.test(s),
        '2 ' + f.split('/').pop() + ' tidak menyamakan alreadyPaid/duplicate');
    }
    const ab = kt('ui/agent/AgentBillingFragment.kt');
    ok(/retry pembayaran[\s\S]{0,80}sendiri/.test(ab) ||
       /duplicate retry pembayaran/.test(ab),
      '2 duplicate retry seller menampilkan struk server');
    ok(!/AKTIF \/ NORMAL/.test(ab) && !/dikirim otomatis ke WhatsApp/.test(ab),
      '2 struk seller tanpa klaim layanan/WA karangan');
    const adm = kt('ui/admin/AdminBillingFragment.kt');
    ok(!/Struk dicetak ke printer Bluetooth\. Bukti bayar WA diproses/.test(adm) &&
       /hasil cetak diberitahu sesudah printer menjawab/.test(adm),
      '2 admin tidak mengklaim cetak/WA sebelum hasil diketahui');
  }

  // 3. Topup pelanggan
  {
    const s = kt('ui/home/CustomerTopupFragment.kt');
    ok(/SubmitOutcomeClassifier[\s\S]{0,120}classify\(httpCode, success\)/.test(s) &&
       /Hanya penolakan PASTI melepas kunci/.test(s),
      '3 kunci hanya lepas pada penolakan pasti');
    ok(/pendingAmount != amount/.test(s) && /jangan ganti/.test(s),
      '3 nominal berbeda saat pending ditolak');
    ok(/cleanQr/.test(s) && /equals\("null", true\)/.test(s),
      '3 QR string "null" dibersihkan');
    ok(/withContext\(Dispatchers\.IO\) \{[\s\S]{0,200}QRCodeWriter\(\)/.test(s) &&
       /OutOfMemoryError/.test(s),
      '3 encode QR di IO + tangani OOM');
    ok(/status in setOf\("paid", "success", "settlement"\)/.test(s) &&
       /topupSeq/.test(s),
      '3 paid/expired create tidak QR lagi + generation guard');
    ok(/status TERKINI, bukan pending basi/.test(api) &&
       /doneData\.qrisString = null/.test(api),
      '3 duplicate server status segar, QR terminal dimatikan');
  }

  // 4. AdminCrud confirm_small/choice/date/package
  {
    const crud = kt('ui/admin/AdminCrud.kt');
    ok(/isConfirmSmall -> false/.test(crud) &&
       /centang sendiri hanya bila nominal kecil/.test(crud),
      '4 confirm_small tidak tercentang otomatis');
    ok(/— Pilih \$\{f\.label\} —/.test(crud) && /missingOnEdit/.test(crud),
      '4 choice hilang = placeholder, tidak jatuh opsi pertama');
    ok(/isLenient = false/.test(crud) &&
       /Tanggal lama belum terbaca/.test(crud),
      '4 date hilang tidak jadi hari ini, validasi kalender ketat');
    const cust = kt('ui/admin/AdminCustomersFragment.kt');
    ok(/Paket belum terbaca — dibiarkan = tidak diubah/.test(cust) &&
       /if \(packageId != null\) put\("package_id", packageId\)/.test(cust),
      '4 package_id hilang tidak dikirim, bukan Tanpa paket');
    ok(/distinctBy \{ it\.optInt\("id"\) \}/.test(cust),
      '4 daftar paket id sah tidak dobel');
  }

  // 5. Kunci create macet + inventaris/serah terima
  {
    ok(/adminInventoryAction/.test(api) && /db\.transaction/.test(api),
      '5 inventaris admin satu transaksi');
    ok((api.match(/release\(idemScope, \{ force: true \}\)/g) || []).length >= 8,
      '5 force-release kegagalan pasti di banyak create');
    const inv = kt('ui/admin/AdminInventoryFragment.kt');
    ok(/itemIdemKey/.test(inv) && /Idempotency-Key/.test(inv) &&
       /SubmitOutcome\.UNKNOWN/.test(inv),
      '5 tambah barang kunci stabil + isian terkunci saat UNKNOWN');
    ok(/transferRef/.test(inv) && /transferFingerprint/.test(inv) &&
       !/put\("clientRef", UUID\.randomUUID/.test(inv),
      '5 clientRef serah terima stabil per isian');
    ok(/techRows/.test(inv) && /itemRows/.test(inv),
      '5 spinner serah terima baris valid sejajar');
    const svc = read('services/techStockHoldingService.js');
    ok(/client_ref/.test(svc) && /sudah dipakai untuk transaksi lain/.test(svc),
      '5 server serah terima idempotent + konflik ditolak');
  }

  // 6. Daftar non-admin, CollectorMap, spinner omzet
  {
    const dirs = ['ui/agent', 'ui/collector', 'ui/tech', 'ui/login', 'ui/home'];
    let offenders = [];
    for (const d of dirs) {
      const full = path.join(ROOT, 'android-app/app/src/main/java/net/gobes/billing', d);
      for (const f of fs.readdirSync(full)) {
        if (f.endsWith('.kt') && read(path.join(
          'android-app/app/src/main/java/net/gobes/billing', d, f))
          .includes('getJSONObject')) offenders.push(d + '/' + f);
      }
    }
    ok(offenders.length === 0,
      '6 tidak ada getJSONObject non-admin' +
      (offenders.length ? ': ' + offenders.join(',') : ''));
    const rows = kt('util/JsonRows.kt');
    ok(/optJSONObject\(i\)/.test(rows) && /warnSkipped/.test(rows),
      '6 helper JsonRows lewati+laporkan non-objek');
    const map = kt('ui/collector/CollectorMapFragment.kt');
    ok(/STATUS BELUM TERBACA/.test(map) && /-90\.0\.\.90\.0/.test(map) &&
       /isFinite\(\) && it >= 0/.test(map) && /isInitialized/.test(map),
      '6 CollectorMap status/koordinat/nominal/render guard');
    const omz = kt('ui/admin/AdminVoucherOmzetFragment.kt');
    ok(/sellerRows\.getOrNull\(pos\)/.test(omz) &&
       /Nama seller belum terbaca/.test(omz),
      '6 spinner omzet indeks sejajar baris valid');
  }

  // 7. Password voucher semua permukaan
  {
    const all = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.kt')) all.push(fs.readFileSync(p, 'utf8'));
      }
    };
    walk(path.join(ROOT, 'android-app/app/src/main/java/net/gobes/billing'));
    const joined = all.join('\n');
    ok(!/optString\("password", code\)/.test(joined) &&
       !/ifBlank \{ vCode \}/.test(joined) &&
       !/"000000"/.test(joined),
      '7 tidak ada tebakan password = kode / 000000 di APK');
    const helper = kt('util/BluetoothPrinterHelper.kt');
    ok(/badCred\(voucherCode\) \|\| badCred\(voucherPass\)/.test(helper) &&
       /invalidCount/.test(helper),
      '7 thermal hanya kredensial valid, batch divalidasi semua dulu');
    const { isPrintableVoucher } = require('../utils/moneyRolePolicy');
    ok(isPrintableVoucher({ code: 'ABC', password: '', status: 'unused' }) === false &&
       isPrintableVoucher({ code: 'ABC', password: 'null', status: 'unused' }) === false &&
       isPrintableVoucher({ code: 'ABC', password: 'XYZ', status: 'unused' }) === true,
      '7 fixture printable: password hilang tidak siap cetak');
  }

  // 8. Absensi
  {
    for (const f of ['ui/admin/CashierAttendanceFragment.kt',
                     'ui/collector/CollectorAttendanceFragment.kt',
                     'ui/tech/TechAttendanceFragment.kt']) {
      const s = kt(f);
      ok(/mySeq != selfieSeq \|\| submitting/.test(s) &&
         /capturedSelfieAtMs = takenAtMs/.test(s),
        '8 ' + f.split('/').pop() + ' watermark generation + waktu ambil');
    }
    const cash = kt('ui/admin/CashierAttendanceFragment.kt');
    ok(/Daftar kasir belum terbaca/.test(cash) &&
       /currentCashierId !in cashierIds/.test(cash) &&
       /Placeholder dipilih = batalkan pilihan/.test(cash) &&
       /serverCashierId != requestedCashierId/.test(cash),
      '8 picker kasir hilang/reset/mismatch jujur');
    for (const f of ['ui/admin/CashierAttendanceFragment.kt',
                     'ui/collector/CollectorAttendanceFragment.kt']) {
      ok(/skippedHistory/.test(kt(f)),
        '8 riwayat non-objek dilaporkan ' + f.split('/').pop());
    }
  }

  // 9. Sheet topup seller
  {
    const home = kt('ui/agent/AgentHomeFragment.kt');
    ok(/val qrContainer = LinearLayout/.test(home) &&
       /qrContainer\.addView\(qrCard\)/.test(home) &&
       /qrContainer\.addView\(tvScanGuide\)/.test(home),
      '9 QR sheet di container posisi atas');
    ok(/if \(reqId <= 0\) \{[\s\S]{0,200}ID topup belum terbaca/.test(home),
      '9 cek status manual guard reqId');
    ok(/Muat Ulang Cara Bayar/.test(home) && /fetchTopupStatus\(reqId\)/.test(home),
      '9 cara bayar kosong punya retry tanpa topup baru');
    ok(!/cleanStr\(data, "bankName"\)\.ifBlank \{ "Bank" \}/.test(home) &&
       /nama pemilik belum terbaca/.test(home),
      '9 bank/holder hilang jujur');
    ok(/currentBalance: freshAgent\?\.balance === null/.test(api) &&
       /Cara bayar tersimpan untuk sheet/.test(api),
      '9 server status saldo null jujur + cara bayar tersimpan');
  }

  // 10. Klaim cetak kolektor
  {
    const home = kt('ui/collector/CollectorHomeFragment.kt');
    ok(!/Struk dicetak ke printer Bluetooth\."/.test(home) &&
       /res\.isSuccess/.test(home) &&
       /printer Bluetooth belum dipilih/.test(home),
      '10 klaim cetak kolektor dari Result printer');
    ok(!/Langganan Internet/.test(home) && !/"#INV-TAGIH"/.test(home),
      '10 struk kolektor tanpa paket/nomor karangan');
    const hist = kt('ui/collector/CollectorHistoryFragment.kt');
    ok(/STATUS BELUM TERBACA/.test(hist) && !/"#INV-TAGIH"/.test(hist),
      '10 riwayat kolektor status/nomor jujur');
  }

  console.log('\nPUTARAN 8: ' + n + ' pemeriksaan lulus (fixture lokal, bukan live/HP fisik).');
})().catch((e) => { console.error('GAGAL:', e.message); process.exit(1); });
