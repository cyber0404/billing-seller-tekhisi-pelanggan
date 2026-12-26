'use strict';
/* Fixture enam perbaikan 2026-12-26 (tanpa WA/bayar live):
   1. Portal OTP + unduh PDF bukti tagihan + ganti password WiFi.
   2. Hapus permanen: bukti bayar pending (kolom proof_status asli)
      — perilaku penuh di tests/hapus-pelanggan-permanen.test.js.
   3. Briefing seller 20.00 tidak hilang kena jam tenang.
   4. NOC LAN1 kunci ether1.
   5. Backup Telegram tar tidak terhapus saat kirim.
   6. Balasan BUKA tidak ditahan dedupe 30 detik.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/fixture-enam-perbaikan-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Stub config sebelum service yang mengimpor database/settings.
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => fb,
      getBroadcastDelaySeconds: () => 15,
      getCurrentDateInTimezone: () => new Date(),
      getSettingsWithCache: () => ({}),
      formatDateLocal: () => '26 Desember 2026'
    };
  }
  if (/config\/database$/.test(request)) {
    const store = {};
    return {
      getAppSetting: (k, fb) => (k in store ? store[k] : fb),
      saveAppSetting: (k, v) => { store[k] = v; return true; },
      prepare: () => { throw new Error('db stub fixture'); }
    };
  }
  return origLoad.call(this, request, ...args);
};

test('1 portal: OTP ada, PDF unduhan pemilik, password WiFi 8-63', async () => {
  const portal = read('routes/customerPortal.js');
  const dash = read('views/dashboard.ejs');
  const isolated = read('views/isolated.ejs');
  // OTP login + verifikasi + kirim ulang (sudah ada, dijaga).
  assert.match(portal, /router\.post\('\/login-otp'/);
  assert.match(portal, /router\.post\('\/login-otp\/resend'/);
  assert.match(portal, /__setLoginOtpSenderForTest/);
  // PDF: attachment (unduh), hanya pemilik sesi/token tagihan.
  assert.match(portal, /router\.get\('\/invoice\/:id\/pdf'/);
  assert.match(portal, /Content-Disposition.*attachment; filename=/);
  assert.match(portal, /Number\(inv\.customer_id\) !== sessionCustId/);
  assert.ok((dash.match(/\/customer\/invoice\/<%= inv\.id %>\/pdf" download/g) || []).length >= 4,
    'tombol PDF dashboard desktop+HP memakai download');
  assert.match(isolated, /Unduh Bukti Tagihan PDF/);
  assert.match(portal, /invoice\\\/\\d\+\\\/pdf/, 'PDF lolos gerbang isolir');
  // Ganti password WiFi sendiri: form + validasi 8-63 di depan.
  assert.match(dash, /action="\/customer\/change-password"/);
  assert.match(dash, /maxlength="63"/);
  assert.match(portal, /router\.post\('\/change-password'/);
  assert.match(portal, /password\.length < 8 \|\| password\.length > 63/);
  assert.match(portal, /normalizeWifiPassword\(req\.body/);
  // PDF asli ter-generate (fixture, bukan tagihan live).
  let pdfSvc = null;
  try { pdfSvc = require('../services/pdfInvoiceService'); } catch (_) {}
  if (pdfSvc) {
    const buf = await pdfSvc.generateInvoicePdfBuffer(
      { id: 99, period_month: 12, period_year: 2026, amount: 150000, status: 'paid' },
      { name: 'Pelanggan Uji', phone: '081200000000', pppoe_username: 'uji' },
      { company_header: 'GOBES NET' });
    assert.equal(buf.subarray(0, 4).toString(), '%PDF');
    assert.ok(buf.length > 1000);
  }
});

test('3 briefing seller 20.00: jendela melewati jam tenang, retry 06.01', async () => {
  const briefing = require('../services/morningBriefingService');
  const I = briefing._internals;
  // Sore seller 26 Des berakhir 27 Des 07.15 WIB (bukan 02.00).
  assert.equal(new Date(I.briefingExpiresAt('2026-12-26', 'sore', 'seller')).toISOString(),
    '2026-12-27T00:15:00.000Z');
  // Ditahan jam tenang 21.05 WIB -> retry 06.01 WIB besok.
  const heldAt = Date.parse('2026-12-26T21:05:00+07:00');
  assert.equal(new Date(I.briefingQuietEndAt(heldAt)).toISOString(),
    '2026-12-26T23:01:00.000Z');
  const store = {};
  const dbx = {
    store,
    getAppSetting: (k, fb) => (k in store ? store[k] : fb),
    saveAppSetting: (k, v) => { store[k] = v; return true; }
  };
  const key = 'briefing:seller:1:2026-12-26:sore:whatsapp';
  const expiresAt = I.briefingExpiresAt('2026-12-26', 'sore', 'seller');
  const c1 = I.claimBriefing(dbx, key,
    { phone: '6281200000001', text: 'briefing seller uji', role: 'seller',
      slotName: 'sore', dateWib: '2026-12-26', expiresAt },
    Date.parse('2026-12-26T20:00:00+07:00'));
  assert.equal(c1.action, 'send');
  I.settleBriefing(dbx, key, 'held', 'jam tenang 21.00-06.00 WIB', heldAt);
  const entry = store[I.BRIEFING_STORE_KEY][key];
  assert.equal(new Date(entry.nextRetryAt).toISOString(), '2026-12-26T23:01:00.000Z',
    'retry tepat sesudah jam tenang');
  // 06.05 WIB besok masih bisa claim (dulu expired 02.00 = hilang).
  const c2 = I.claimBriefing(dbx, key,
    { phone: entry.phone, text: entry.text, role: 'seller',
      slotName: 'sore', dateWib: '2026-12-26', expiresAt },
    Date.parse('2026-12-27T06:05:00+07:00'));
  assert.equal(c2.action, 'send');

  // Entry lama expiresAt 02.00 diselamatkan retryPendingBriefings.
  const store2 = { [I.BRIEFING_STORE_KEY]: { [key]: {
    status: 'held', attempts: 0, heldCount: 3,
    updatedAt: heldAt, expiresAt: Date.parse('2026-12-27T02:00:00+07:00'),
    nextRetryAt: Date.parse('2026-12-27T06:01:00+07:00'),
    phone: '6281200000001', text: 'briefing seller uji',
    role: 'seller', slotName: 'sore', dateWib: '2026-12-26' } } };
  const db2 = {
    getAppSetting: (k, fb) => (k in store2 ? store2[k] : fb),
    saveAppSetting: (k, v) => { store2[k] = v; return true; }
  };
  let sentTo = null;
  const retry = await briefing.retryPendingBriefings({
    db: db2, _noTimer: true,
    nowMs: Date.parse('2026-12-27T06:05:00+07:00'),
    sendWa: async (phone) => { sentTo = phone; return { sent: true }; }
  });
  assert.equal(retry.sent, 1);
  assert.equal(sentTo, '6281200000001');
});

test('4 NOC LAN1 kunci ether1 (disabled/sfp/urutan/manual/rute)', () => {
  const roles = require('../utils/mikrotikInterfaceRoles');
  const base = [
    { name: 'ether4-OLT', type: 'ether', running: true },
    { name: 'vlan100-pppoe', type: 'vlan', running: true }
  ];
  // ether1 disabled tetap kunci, rute/manual ether4 tidak menang.
  assert.equal(roles.chooseUplink(
    [{ name: 'ether1-HIMNET', type: 'ether', running: false, disabled: true }, ...base],
    { mikrotik_interface_roles: { 1: { 'ether4-OLT': 'uplink' } } },
    1, 'ether4-OLT'), 'ether1-HIMNET');
  // sfp1 muncul duluan: ether1 tetap menang.
  assert.equal(roles.chooseUplink(
    [{ name: 'sfp1', type: 'sfp', running: true },
     { name: 'ether1', type: 'ether', running: true }, ...base], {}, 1, null),
    'ether1');
  // Nama LAN1 literal dikenali; ether10 bukan LAN1.
  assert.equal(roles.chooseUplink(
    [{ name: 'LAN1', type: 'ether', running: true }, ...base], {}, 2, 'ether4-OLT'),
    'LAN1');
  assert.equal(roles.isLan1Interface({ name: 'ether10', type: 'ether' }), false);
  // VLAN bernama ether1 bukan port fisik.
  assert.equal(roles.isLan1Interface({ name: 'ether1', type: 'vlan' }), false);
  const noc = read('services/nocService.js');
  assert.match(noc, /liveWanIdentity\.delete\(String\(bundle\.routerId\)\)/);
});

test('5 backup tar/part sedang dikirim tidak dihapus rotasi', () => {
  // Salinan temp: rotasi asli tidak menyapu repo fixture ini.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-backup-fixture-'));
  try {
    for (const dir of ['services', 'utils', 'backups', 'database']) {
      fs.mkdirSync(path.join(tmp, dir), { recursive: true });
    }
    for (const rel of ['services/backupService.js', 'services/diskCleanupService.js',
      'utils/backupSchedule.js', 'utils/moneyStatus.js']) {
      fs.copyFileSync(path.join(ROOT, rel), path.join(tmp, rel));
    }
    fs.writeFileSync(path.join(tmp, 'settings.json'), '{}');
    const svc = require(path.join(tmp, 'services/backupService.js'));
    const tar = 'gobesnet-backup-20261226_000000-123.tar.gz';
    const part = tar + '.part-000';
    const stale = 'gobesnet-backup-20261220_000000-123.tar.gz';
    for (const f of [tar, part, stale]) {
      fs.writeFileSync(path.join(tmp, 'backups', f), 'fixture');
    }
    svc.markTelegramArchiveInFlight(tar);
    svc.markTelegramArchiveInFlight(part);
    svc.rotateLocalBackups();
    assert.ok(fs.existsSync(path.join(tmp, 'backups', tar)), 'tar in-flight selamat');
    assert.ok(fs.existsSync(path.join(tmp, 'backups', part)), 'part in-flight selamat');
    assert.ok(!fs.existsSync(path.join(tmp, 'backups', stale)), 'tar basi tetap disapu');
    // Sesudah kirim selesai tanda dilepas: rotasi berikutnya menyapu.
    svc.unmarkTelegramArchiveInFlight(tar);
    svc.unmarkTelegramArchiveInFlight(part);
    svc.rotateLocalBackups();
    assert.ok(!fs.existsSync(path.join(tmp, 'backups', tar)));
    assert.ok(!fs.existsSync(path.join(tmp, 'backups', part)));
    // Jalur kirim menandai sebelum tar dibuat, melepas di finally.
    const src = read('services/backupService.js');
    const markAt = src.indexOf('markTelegramArchiveInFlight(tarName)');
    assert.ok(markAt > 0 && markAt <
      src.indexOf("execFileSync('tar'", markAt), 'tandai sebelum tar dibuat');
    assert.match(src, /unmarkTelegramArchiveInFlight\(tarName\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6 balasan BUKA identik tidak ditahan dedupe 30 detik', async () => {
  const guard = require('../utils/waGuard');
  let calls = 0;
  const fn = async () => { calls++; return true; };
  const text = 'Daftar blokir aktif (1):\n1. IP 192.0.2.1\n\nBalas *BUKA 1* untuk membuka nomor 1 (berlaku 10 menit).';
  guard._state.lastSentAt = 0;
  assert.equal(await guard.run(
    { to: '6281200000009', text, category: 'reply', allowDuplicate: true }, fn), true);
  guard._state.lastSentAt = 0;
  assert.equal(await guard.run(
    { to: '6281200000009', text, category: 'reply', allowDuplicate: true }, fn), true,
    'balasan BUKA kedua identik tetap terkirim');
  assert.equal(calls, 2);
  // Balasan biasa identik tetap didedupe (anti-spam tidak dilonggarkan umum).
  guard._state.lastSentAt = 0;
  assert.equal(await guard.run(
    { to: '6281200000009', text: 'peringatan sama', category: 'reply' }, fn), true);
  guard._state.lastSentAt = 0;
  assert.equal(await guard.run(
    { to: '6281200000009', text: 'peringatan sama', category: 'reply' }, fn), false);
  // Jalur BUKA Baileys + Fonnte meneruskan allowDuplicate.
  const bot = read('services/whatsappBot.mjs');
  assert.match(bot, /reply\(out\.reply, \{ raw: true, allowDuplicate: true \}\)/);
  assert.match(bot, /allowDuplicate: Boolean\(options && options\.allowDuplicate\)/);
  const fonnte = read('services/fonnteWhatsappService.js');
  assert.match(fonnte, /allowDuplicate: Boolean\(options && options\.allowDuplicate\)/);
});
