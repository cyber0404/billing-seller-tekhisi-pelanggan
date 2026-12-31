'use strict';
/* Anomali SELLER saja (Imam 31 Des 2026): gambar voucher, cetak
 * ulang riwayat, nomor pembeli, Cari Kode jujur + web, masa
 * aktif bagikan/unduh, bagikan riwayat web bergambar, status WA
 * teks-saja, Bluetooth lengkap, riwayat cari/halaman, briefing
 * malam seller. Fixture lokal; TANPA WA/data live/printer asli.
 * Jalankan: node --test tests/seller-anomali-20261231.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Stub DB/settings sebelum morningBriefingService dimuat.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    balance REAL, is_active TEXT DEFAULT '1');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY,
    agent_id INTEGER, type TEXT, amount_sell REAL, created_at TEXT);
  INSERT INTO agents VALUES (5,'Seller A','081200000005',75000,'1');
  INSERT INTO agent_transactions VALUES
    (1,5,'voucher_sale_reversal',2500,'2026-12-31 10:00:00');`);
const dbStub = { prepare: (sql) => sqlite.prepare(sql),
  exec: (sql) => sqlite.exec(sql),
  getAppSetting: (k, fb) => fb, saveAppSetting: () => true };
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/database$/.test(request)) return dbStub;
  if (/config\/settingsManager$/.test(request)) {
    return { getSetting: (k, fb) => fb, getSettings: () => ({}),
      getCurrentDateInTimezone: () => new Date(),
      formatDateLocal: () => '' };
  }
  return origLoad.call(this, request, ...args);
};

const vimg = require('../utils/voucherWaImage');
const money = require('../utils/moneyRolePolicy');
const detail = require('../utils/voucherCodeDetail');
const { colorForVoucherProfile } =
  require('../utils/mikhmonPrintTemplate');
const briefing = require('../services/morningBriefingService');

test('1 gambar: Harga baris terpisah kolom kiri, 30-Hari emas gelap', () => {
  assert.deepEqual(vimg.voucherMetaLines('7h', 'Rp2.500'),
    ['Masa aktif: 7 Jam', 'Harga: Rp2.500']);
  assert.deepEqual(vimg.voucherMetaLines('30d', 'Rp50.000'),
    ['Masa aktif: 30 Hari', 'Harga: Rp50.000']);
  const L = vimg.VOUCHER_IMAGE_LAYOUT;
  assert.ok(L.metaX + L.metaMaxWidth < L.qrX,
    'meta tidak masuk wilayah QR');
  for (const [profile, hex] of Object.entries({
    '7-Jam': '#000000', '13-Jam': '#800080', '1-Hari': '#0B4FA2',
    '2-Hari': '#137333', '7-Hari': '#B42318', '30-Hari': '#8A5A00' })) {
    assert.equal(colorForVoucherProfile({ profile_name: profile }), hex,
      profile);
  }
  const share = read('android-app/app/src/main/java/net/gobes/billing/util/VoucherWaShare.kt');
  assert.match(share, /30-Hari[\s\S]{0,120}#8A5A00/,
    'APK 30-Hari emas gelap sama fisik');
  assert.match(share, /metaLines/, 'APK meta baris terpisah');
  assert.doesNotMatch(share, /joinToString\("  "\)/,
    'APK meta tidak satu baris lagi');
});

test('2+9 status riwayat jujur: penjualan nyata, reversal, saldo awal', () => {
  assert.equal(money.sellerTxStatus({ type: 'voucher_sale' }).status,
    'success');
  assert.equal(money.sellerTxStatus({ type: 'voucher_sale' }).status_label,
    'Berhasil tercatat');
  assert.match(money.sellerTxStatus(
    { type: 'voucher_sale_reversal' }).status_label, /reversal/);
  assert.equal(money.sellerTxStatus({ type: 'opening_balance' }).type_label,
    'Saldo awal');
  assert.equal(money.sellerTxStatus({ type: 'aneh' }).status, null);
  const hist = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt');
  assert.match(hist, /txStatus\.isBlank\(\) && txType0 in KNOWN_TX_TYPES/,
    'cetak ulang penjualan nyata tidak ditolak status kosong');
  assert.match(hist, /VOUCHER DIBATALKAN \(REVERSAL\)/);
  assert.match(hist, /"opening_balance" -> "SALDO AWAL"/);
  const dash = read('views/agent/dashboard.ejs');
  assert.match(dash, /Keuntungan Rp/);
  assert.doesNotMatch(dash, /• Biaya Rp/);
});

test('3 nomor pembeli valid sebelum buat, salah ditolak', () => {
  for (const okPhone of ['', '081234567890', '+62 812-3456-7890',
    '6281234567890', '81234567890']) {
    assert.equal(money.validateBuyerPhoneId(okPhone).ok, true, okPhone);
  }
  for (const bad of ['08123', '12345', '0812abc45678', '0211234567',
    '+15551234567', '628123']) {
    const r = money.validateBuyerPhoneId(bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.error, /belum dibuat, saldo belum dipotong/);
  }
  assert.match(read('services/agentService.js'),
    /validateBuyerPhoneId\([\s\S]{0,200}noEffectError/,
    'service menolak sebelum efek');
  assert.match(read('routes/customerAPI.js'),
    /buyerCheck = moneyPolicy\.validateBuyerPhoneId/);
  assert.match(read('routes/agentPortal.js'),
    /buyerCheck = moneyPolicy\.validateBuyerPhoneId/);
  assert.match(read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'),
    /rawBuyerPhone\.isNotEmpty\(\)[\s\S]{0,300}isValidBuyerPhone/);
});

test('4 Cari Kode jujur + web, saling cek IP/MAC/device tetap', () => {
  assert.equal(detail.buildVoucherCodeDetail(
    { user: null, mikrotikRead: false, validity: '7h' }).status_label,
    'Status belum terbaca (MikroTik belum terbaca)');
  assert.match(detail.buildVoucherCodeDetail(
    { user: { name: 'x', disabled: 'yes' }, validity: '7h' }).status_label,
    /Nonaktif di MikroTik/);
  const api = read('routes/customerAPI.js');
  assert.match(api, /mikrotik_read: mikrotikRead, status_known: statusKnown/);
  assert.match(api, /requireAgentSearchAuth/,
    'seller web sesi cookie boleh Cari Kode');
  assert.match(read('utils/voucherCodeDetail.js'), /device_name:/, 'device tetap tampil saling cek');
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  assert.match(home, /STATUS BELUM TERBACA \(MikroTik belum terbaca\)/);
  assert.match(home, /NONAKTIF DI MIKROTIK/);
  assert.match(home, /line\("IP", "ip"\)/);
  assert.match(home, /line\("MAC", "mac"\)/);
  const dash = read('views/agent/dashboard.ejs');
  assert.match(dash, /cariKodeForm/, 'seller web punya Cari Kode');
  assert.match(dash, /\/api\/customer\/agent\/voucher-code\/search/);
  assert.match(dash, /add\('IP', d\.ip\)/);
});

test('5 masa aktif bagikan riwayat + unduh, kode tunggal, tanpa <br>', () => {
  const svc = read('services/agentService.js');
  assert.match(svc, /TX_VALIDITY_SQL/, 'validity riwayat dari paket');
  assert.match(svc, /validity_label:/);
  const thermal = read('views/agent/print_thermal_voucher.ejs');
  assert.doesNotMatch(thermal, /<br>/, 'tidak ada <br> mentah');
  assert.match(thermal, /voucher_password !== tx\.voucher_code/,
    'kode tunggal bila sama');
  assert.match(thermal, /validityLabel/, 'masa aktif thermal');
  const dash = read('views/agent/dashboard.ejs');
  assert.match(dash, /Masa aktif <%= tx\.validity_label %>/);
  assert.match(dash, /Kode Voucher: ' \+ receipt\.code/,
    'salin struk kode tunggal');
  const hist = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt');
  assert.match(hist, /sameCred/, 'detail APK kode tunggal');
  assert.match(hist, /Salin Kode Voucher/);
});

test('6 riwayat web bagikan WA bergambar transaksi sendiri', () => {
  const dash = read('views/agent/dashboard.ejs');
  assert.match(dash, /data-wa-image-share/);
  assert.match(dash, /Bagikan WA Bergambar/);
  assert.match(dash, /navigator\.canShare/);
  const portal = read('routes/agentPortal.js');
  assert.match(portal,
    /voucher-wa-image\/:id[\s\S]{0,400}getAgentTransactionById\(req\.session\.agentId, txId\)/,
    'gambar hanya transaksi sendiri');
});

test('7 status WA teks-saja jujur + caption 7 Jam semua jalur', async () => {
  assert.equal(vimg.humanValidityLabel('7h'), '7 Jam');
  assert.equal(vimg.humanValidityLabel('7 jam (7h)'), '7 Jam');
  assert.equal(vimg.humanValidityLabel('4w'), '28 Hari');
  const msg = require('../services/moneyAudit33Service')
    .renderVoucherBuyerMessage({ paket: '7-Jam', masaAktif: '7h',
      kode: 'abc123', password: 'abc123', harga: 'Rp2.500' });
  assert.match(msg, /Masa Aktif:\* 7 Jam/);
  assert.doesNotMatch(msg, /7h/);
  // Render gambar gagal (deps tidak ada di uji) / gambar gagal:
  // teks terkirim sekali + textOnly jujur.
  const calls = [];
  const res = await vimg.sendVoucherWa(
    async (phone, text, opts) => {
      calls.push(opts && opts.image ? 'image' : 'text');
      if (opts && opts.image) throw new Error('gateway menolak gambar');
      return { sent: true };
    }, '6281200000000', 'teks', {},
    { profile: '7-Jam', code: 'abc123', password: 'abc123' });
  assert.equal(res.sent, true);
  assert.equal(res.textOnly, true);
  assert.equal(res.imageSent, false);
  assert.equal(calls[calls.length - 1], 'text');
  assert.match(read('routes/customerAPI.js'),
    /gambar gagal, hanya teks/);
  assert.match(read('routes/agentPortal.js'),
    /Terkirim \(gambar gagal, hanya teks\)/);
});

test('8 Bluetooth lengkap SSID/cara login/QR/lebar/Total harga pembeli', () => {
  const helper = read('android-app/app/src/main/java/net/gobes/billing/util/BluetoothPrinterHelper.kt');
  assert.match(helper, /fun columns\(is80mm: Boolean\): Int = if \(is80mm\) 48 else 32/);
  assert.match(helper, /WiFi \(SSID\): gobes\.net\.wifi\.id/);
  assert.match(helper, /Cara login: sambungkan HP ke WiFi/);
  assert.match(helper, /fun escPosQr/);
  assert.match(helper, /Total     : \$totalPrice/);
  const hist = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt');
  assert.match(hist, /"voucher_sale" -> sellAmt/,
    'Total cetak ulang harga pembeli bukan potong saldo');
  assert.match(hist, /qrPayload = qrPayload/);
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  assert.match(home, /voucherReceiptLines\(/);
  assert.match(home, /isPrinter80mm\(\)/);
});

test('9 riwayat cari + halaman/limit masuk akal', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /defaultPageSize: 50, maxPageSize: 100/);
  assert.match(api, /countAgentTransactions\(\{ agentId: req\.agent\.agentId, q \}\)/);
  assert.match(api, /hasMore: page < totalPages/);
  const portal = read('routes/agentPortal.js');
  assert.match(portal, /txPageSize = 20/);
  assert.match(portal, /countAgentTransactions\(\{ agentId, q: txQ \}\)/);
  const hist = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHistoryFragment.kt');
  assert.match(hist, /etHistorySearch/);
  assert.match(hist, /btnHistoryMore/);
  assert.match(hist, /historyPageSize = 50/);
});

test('10 briefing malam 20.00, fisik jelas, reversal, generate fisik', () => {
  const src = read('services/morningBriefingService.js');
  assert.match(src, /Briefing malam Seller \(20\.00 WIB\)/);
  assert.match(src, /generateActivationCount/,
    'aktivasi generate tak tercatat masuk fisik');
  // Hanya reversal hari ini: hitungan tidak tampil -1.
  const d = briefing._internals.querySellerBriefingData(
    dbStub, 5, '2026-12-31');
  assert.equal(d.todayCount, -1, 'net ledger apa adanya di data');
  assert.equal(d.todayReversal, 1);
  const merged = briefing._internals.mergeSellerBriefingData(
    { todayCount: 0, yesterdayCount: 0, balance: 75000 },
    { vouchers: { reportAvailable: true, bySeller: {
      today: [{ agentId: 5, count: 3, amount: 7500, fisikCount: 1,
        generateActivationCount: 2, generateTotalCount: 5 }],
      yesterday: [], month: [] } } },
    5, new Date().toLocaleDateString('en-CA',
      { timeZone: 'Asia/Jakarta' }));
  assert.equal(merged.todayFisik, 3,
    'fisik print 1 + generate tak tercatat 2');
  const text = briefing.formatSellerBriefing(
    { id: 5, name: 'Seller A' }, 'sore', '2026-12-31', null);
  assert.match(text, /BRIEFING MALAM SELLER/);
  assert.doesNotMatch(text, /-1 voucher/);
  assert.match(text, /belum terbaca \(data aktivasi fisik/);
  assert.match(text, /pembatalan\/reversal tercatat/);
});
