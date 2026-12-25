'use strict';
/** Integrasi sisa audit putaran 13: cek tagihan POST, batch lemah,
 * kontrak WA, fulfilling, sapuan GET/paid/Math.random. Lokal saja. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };

// 1 Cek tagihan + isolated POST, tanpa nama/ID pendek, tanpa echo q
{
  const v = read('views/public_check_billing.ejs');
  ok(v.includes('<form method="POST" action="/customer/check-billing"'), 'cek tagihan form POST');
  ok(v.includes('minimal 9 digit terakhir') && v.includes('username PPPoE persis'), 'cek tagihan label potongan/username');
  ok(!/nama lengkap|value="<%= query/.test(v), 'cek tagihan tanpa cari nama/echo query');
  ok(v.includes("['paid','lunas']"), 'cek tagihan riwayat paid/lunas');
  const iso = read('views/isolated.ejs');
  const app = read('app-customer.js');
  ok(iso.includes('<form method="POST" action="/isolated"'), 'isolated form POST');
  ok(!iso.includes('No. WA / ID / Username'), 'isolated tanpa janji ID pendek');
  ok(app.includes("app.post('/isolated'") && app.includes('isolatedCustomerExp'), 'isolated POST sesi berumur pendek');
  ok(app.includes('Query ?q= tidak pernah dicari'), 'isolated GET q tidak dicari');
  ok(app.includes('Tanpa lookup query'), 'isolated status tanpa lookup query');
}

// 2 Batch voucher lemah: konfirmasi eksplisit, tidak otomatis
{
  const v = read('views/admin/vouchers.ejs');
  ok(v.includes('WEAK_VOUCHER_CODE_CONFIRM_REQUIRED'), 'UI batch kenal 409 inti lemah');
  ok(v.includes('window.confirm(') && v.includes('Tetap buat batch'), 'UI batch peringatan+konfirmasi eksplisit');
  ok(v.includes('sendBatch(true, data.confirmFingerprint)') && v.includes('confirmWeakVoucherCode: true') && v.includes('confirmWeakVoucherFingerprint'), 'UI batch kirim confirm+fingerprint sesudah setuju');
  ok(v.includes('Batch tidak dibuat'), 'UI batch batal tidak membuat');
  ok(!v.includes('Math.random'), 'UI batch idempotency crypto');
}

// 3 WA kontrak/secret/log/sukses palsu/briefing/agent
{
  const f = read('services/fonnteWhatsappService.js');
  ok(f.includes("String(getSetting('fonnte_token', '') || '').trim()"), 'Fonnte secret spasi ditolak');
  ok(f.includes('resData.status !== true'), 'Fonnte sukses hanya status:true');
  ok(!/Mengirim pesan ke \$\{phone\}|Response: \$\{JSON\.stringify|substring\(0, 60\)/.test(f), 'Fonnte log tanpa nomor/isi/respons');
  ok(!f.includes('data: resData'), 'Fonnte hasil tanpa data mentah');
  const m = read('services/metaWhatsappService.js');
  ok(m.includes("String(getSetting('meta_access_token', '') || '').trim()"), 'Meta secret spasi ditolak');
  ok(m.includes('!metaMsgId') && !m.includes('raw: resData'), 'Meta wajib ID pesan, tanpa raw');
  const w = read('services/whatsappService.js');
  ok(w.includes('sent: true, success: true') && w.includes('belum terbukti terkirim'), 'WA kontrak satu bentuk');
  ok(w.includes("['false', '0', 'no', 'off']"), 'WA nonaktif string false dihormati');
  ok(w.includes('Gateway WhatsApp tidak dikenal'), 'WA gateway asing ditolak');
  const b = read('services/morningBriefingService.js');
  ok(b.includes('stripMoneyFromBriefing(msg)'), 'briefing pegawai disaring nominal');
  ok(b.includes('r.sent !== true'), 'briefing WA kontrak sent');
  ok(b.includes('if (created) sent++; else skipped++;') && b.includes('telegramDedupeKey'), 'briefing Telegram duplikat bukan gagal');
  const money = require('../utils/moneyRolePolicy');
  const stripped = money.stripMoneyFromBriefing('Jaringan stabil\nOmzet Rp1.000.000\nTiket 2');
  ok(!stripped.includes('Rp') && stripped.includes('Tiket 2'), 'fixture briefing tanpa nominal');
  const a = read('services/agentService.js');
  ok(a.includes('resolveVoucherCodeOptions') && a.includes('strongCore: true'), 'agent voucher inti kuat');
  ok(a.includes('Saldo seller belum terbaca'), 'agent saldo hilang bukan Rp0');
  const ap = read('routes/agentPortal.js');
  const api = read('routes/customerAPI.js');
  ok(ap.includes("require('../services/whatsappService')") && ap.includes("recipientRole: 'customer'"), 'agent web WA satu pintu role customer');
  ok(api.includes('seller_voucher_buyer') && api.includes('antre jam tenang'), 'agent APK WA satu pintu + antre jujur');
  const guard = read('utils/waGuard.js');
  ok(!/Ditahan \(\$\{cat\} -> \$\{/.test(guard) && !/Ditolak \(\$\{cat\} -> \$\{/.test(guard), 'waGuard log tanpa nomor');
  ok(guard.includes('provenSent'), 'waGuard objek gagal bukan sent');
}

// 4 fulfilling belum selesai di semua pembaca + stale jujur
{
  const money = require('../utils/moneyRolePolicy');
  const fresh = money.voucherOrderStatusInfo('fulfilling', new Date().toISOString());
  ok(fresh.statusLabel === 'Sedang dibuat' && fresh.paymentReceived && !fresh.isFulfilled, 'fulfilling label/pembayaran diterima');
  const stale = money.voucherOrderStatusInfo('fulfilling', '2000-01-01 00:00:00');
  ok(stale.fulfillingStale && stale.message.includes('Jangan bayar lagi'), 'fulfilling lama stale jangan bayar lagi');
  ok(money.txStatusLabel('fulfilling') === 'Sedang dibuat', 'seller label fulfilling');
  ok(read('views/public_voucher.ejs').includes("st === 'fulfilling'"), 'portal voucher fulfilling');
  ok(read('views/public_voucher.ejs').includes("'paid','fulfilling','pending'"), 'portal voucher polling fulfilling');
  const q = read('views/qris_static.ejs');
  ok(q.includes("data.status === 'fulfilling'") && q.includes('poll-status-note'), 'QRIS polling fulfilling jujur');
  ok(q.includes('Jangan bayar lagi. Muat ulang'), 'QRIS polling habis pesan jujur');
  ok(read('routes/customerPortal.js').includes('fulfilling_stale'), 'API status fulfilling stale');
  // voucherPaymentAPI dihapus putaran 14: satu-satunya jalur
  // create-payment publik di customerPortal, file lama tidak ada
  // dan tidak ter-mount.
  ok(!fs.existsSync(path.join(root, 'routes/voucherPaymentAPI.js')) &&
     !read('app-customer.js').includes('voucherPaymentAPI') &&
     (read('routes/customerPortal.js').match(/router\.post\('\/public\/voucher\/create-payment'/g) || []).length === 1,
    'API create-payment satu jalur customerPortal, voucherPaymentAPI terhapus');
  const adm = read('routes/adminPortal.js');
  ok(adm.includes('fulfilling_count') && adm.includes('fulfilling_stale_count'), 'admin statistik fulfilling');
  ok(adm.includes("status: 'fulfilling'") && adm.includes('Pemulihan sudah dicoba dan masuk Money Review; WA belum dikirim.'), 'admin resend fulfilling tanpa voucher kedua');
  ok(read('views/admin/vouchers_orders.ejs').includes('value="fulfilling"'), 'admin filter fulfilling');
  ok(read('android-app/app/src/main/java/net/gobes/billing/util/JsonRows.kt').includes('"fulfilling" -> "Sedang dibuat"'), 'Android label fulfilling');
}

// 6 Sapuan paid/lunas + Math.random kode uang
{
  const d = read('views/dashboard.ejs');
  ok(d.includes("['paid','lunas'].includes(_invSt(i))") && d.includes("_invSt(i) === 'unpaid'"), 'dashboard paid/lunas, asing bukan belum bayar');
  ok(d.includes('Status belum terbaca'), 'dashboard status asing jujur');
  ok(read('views/admin/billing.ejs').includes("['paid','lunas']"), 'admin billing paid/lunas');
  ok(read('views/admin/customers.ejs').includes("['paid','lunas']"), 'admin customers paid/lunas');
  const u = read('services/uniqueCodeService.js');
  ok(u.includes('crypto.randomInt(i + 1)') && !u.includes('Math.random()'), 'kode unik QRIS crypto');
  for (const f of ['views/admin/finance/cash_in.ejs', 'views/admin/finance/expenses.ejs',
    'views/admin/agents.ejs', 'views/admin/customers.ejs', 'views/admin/vouchers.ejs']) {
    ok(!read(f).includes('Math.random'), f + ' idempotency tanpa Math.random');
  }
  // Form publik sensitif tidak ada GET lagi
  for (const f of ['views/public_check_billing.ejs', 'views/isolated.ejs']) {
    ok(!/method="GET"/i.test(read(f)), f + ' tanpa form GET');
  }
}

console.log(`\nPUTARAN13-INTEGRASI OK: ${n} pemeriksaan lulus. Lokal saja, bukan bukti live/HP.`);
