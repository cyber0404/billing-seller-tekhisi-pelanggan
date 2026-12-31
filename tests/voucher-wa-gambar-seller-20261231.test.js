'use strict';
/* Gambar voucher WA + Kode Voucher satu baris (Imam 31 Des 2026).
 * Hati-hati: fitur seller lama tidak berubah; gambar gagal ->
 * teks tetap terkirim. Tanpa WA ke nomor asli. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const v = require('../utils/voucherWaImage');
const { colorForVoucherProfile } = require('../utils/mikhmonPrintTemplate');

(async () => {
  let n = 0; const ok = (c, m) => { assert(c, m); n++; };

  // Sama = satu baris, beda = dua baris.
  assert.deepStrictEqual(v.credentialLines('abc12345', 'abc12345'),
    [{ label: 'Kode Voucher', value: 'abc12345' }]); n++;
  assert.deepStrictEqual(v.credentialLines('user1234', 'pass5678').map((l) => l.label),
    ['Nama pengguna', 'Kata sandi']); n++;
  const collapsed = v.collapseSameCredentialText(
    '👤 *Username:* `abc12345`\n🔑 *Password:* `abc12345`\n💰 *Harga:* Rp2.500',
    'abc12345', 'abc12345');
  ok(collapsed.includes('*Kode Voucher:* `abc12345`'), 'kode satu baris');
  ok(!/Username|Password/.test(collapsed), 'username/password dobel hilang');
  const diff = v.collapseSameCredentialText(
    '👤 *Username:* `user1234`\n🔑 *Password:* `pass5678`', 'user1234', 'pass5678');
  ok(/Username/.test(diff) && /Password/.test(diff), 'beda tetap dua baris');

  // Warna profil persis cetak fisik.
  const expect = { '7-Jam': '#000000', '13-Jam': '#800080', '1-Hari': '#0B4FA2',
    '2-Hari': '#137333', '7-Hari': '#B42318' };
  for (const [profile, hex] of Object.entries(expect)) {
    ok(colorForVoucherProfile({ profile_name: profile }) === hex, profile + ' ' + hex);
  }

  // Gambar semua profil + beda: PNG asli, QR ada (ukuran wajar).
  if (process.env.VOUCHER_WA_IMAGE_DEPS === '1') {
    for (const profile of Object.keys(expect)) {
      const buf = await v.renderVoucherWaImage({ profile, validity: '7 jam',
        code: 'abc12345', password: 'abc12345', price: 'Rp2.500', priceNumber: 2500 });
      ok(buf.slice(1, 4).toString() === 'PNG' && buf.length > 10000, 'PNG ' + profile);
    }
    const buf = await v.renderVoucherWaImage({ profile: '1-Hari', validity: '1 hari',
      code: 'user1234', password: 'pass5678', price: 'Rp5.000', priceNumber: 5000 });
    ok(buf.slice(1, 4).toString() === 'PNG', 'PNG beda');
  }

  // Gambar gagal terbukti -> teks tetap terkirim sekali.
  const calls = [];
  const flaky = async (phone, text, opts) => {
    calls.push(opts && opts.image ? 'image' : 'text');
    if (opts && opts.image) throw new Error('gateway menolak gambar');
    return { sent: true };
  };
  process.env.VOUCHER_WA_IMAGE_DEPS = process.env.VOUCHER_WA_IMAGE_DEPS || '';
  // Tanpa deps gambar lokal, render gagal -> langsung teks (tetap 1 kiriman).
  const res = await v.sendVoucherWa(flaky, '6281200000000', 'teks voucher', {},
    { profile: '7-Jam', code: 'abc12345', password: 'abc12345' });
  ok(res.sent === true, 'teks tetap terkirim');
  ok(calls[calls.length - 1] === 'text', 'kiriman terakhir teks');

  // Hasil tidak pasti tidak diulang (anti dobel).
  let uncertainCalls = 0;
  const uncertain = async () => { uncertainCalls++;
    const e = new Error('hasil tidak pasti'); e.uncertain = true; throw e; };
  if (process.env.VOUCHER_WA_IMAGE_DEPS === '1') {
    await assert.rejects(v.sendVoucherWa(uncertain, '6281200000000', 'x', {},
      { profile: '7-Jam', code: 'abc12345', password: 'abc12345' })); n++;
    ok(uncertainCalls === 1, 'uncertain tidak diulang');
  }

  // Jalur seller terpasang, perilaku lama utuh.
  const api = read('routes/customerAPI.js');
  ok(api.includes("sendVoucherWa(\n              waSvc.sendWhatsAppMessage, buyer_phone"),
    'WA bot seller APK bergambar');
  ok(api.includes("'terkirim ke pembeli'"), 'status WA lama utuh');
  const agent = read('routes/agentPortal.js');
  ok(agent.includes('imageOpts') && agent.includes('/voucher-wa-image/:id'),
    'seller web gambar + unduh');
  ok(agent.includes('getAgentTransactionById(req.session.agentId, txId)'),
    'gambar hanya transaksi sendiri');
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  ok(home.includes('addRow("Kode Voucher", code'), 'struk APK satu kode');
  ok(home.includes('VoucherWaShare.share'), 'bagikan APK bergambar');
  ok(home.includes('Kirim Ulang via WhatsApp'), 'tombol lama utuh');
  ok(home.includes('printVoucherBluetooth'), 'cetak Bluetooth utuh');
  const share = read('android-app/app/src/main/java/net/gobes/billing/util/VoucherWaShare.kt');
  ok(share.includes('Kode Voucher') && share.includes('wa.me/$phone'),
    'fallback wa.me teks');
  const dash = read('views/agent/dashboard.ejs');
  ok(dash.includes('Kode Voucher') && dash.includes('Unduh Gambar Voucher'),
    'struk web satu kode + gambar');

  console.log(`voucher-wa-gambar-seller: ${n}/${n} lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
