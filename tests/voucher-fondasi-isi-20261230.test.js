'use strict';
/* Fondasi voucher dinilai dari ISI script (2026-12-30), patokan
   Mikhmon, voucher lama tidak diganggu:
   1) penjaga profil memeriksa badan scheduler monitor + record
      owner, bukan meta harga/durasi saja; rem/ntc sah tanpa
      record, remc/ntfc wajib record; meta shorthand/:log/
      komentar dan badan palsu di :log/string tidak lolos;
      edit profil lama tanpa menyentuh on-login tidak diblokir.
   2) classifyBatchSync: disabled/profile beda/password beda/
      kode ganda belum terpakai = aksi+status 'blocked' (keluar
      dari saringan cetak/CSV), bukan keep siap, bukan used/
      missing palsu; yang sudah used dan yang sehat tidak berubah.
   3) hapus batch centang terpakai: comment bebas 'VIP Budi'
      bukan bukti kedaluwarsa Mikhmon, user asing tidak terhapus;
      hanya pola tanggal kedaluwarsa Mikhmon yang sah.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/voucher-fondasi-isi-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const {
  hasMikhmonFoundation, mikhmonFoundationDetail,
  guardHotspotProfileFoundation, isMikhmonTemplateOnLogin,
} = require('../utils/mikhmonParser');
const { classifyBatchSync, hasBatchOwnershipEvidence,
  VOUCHER_BLOCKED_STATUS } = require('../utils/voucherBatchSync');
const { deleteVoucherBatchUsers, voucherOwnership,
  isMikhmonExpiryComment } = require('../utils/voucherBatchDelete');
const { isPrintableVoucher, filterPrintableVouchers } =
  require('../utils/moneyRolePolicy');

/* ---------- fixture script Mikhmon asli + template Billing --- */

// remc gaya Mikhmon lama: /sys sch add, owner="$month$year",
// scheduler tanpa comment "Monitor Profile".
const REMC_ASLI = ':put (",remc,2000,7h,2500,,Disable,");'
  + ' {:local date [/system clock get date];'
  + ' :local month [:pick $date 0 3]; :local year [:pick $date 7 11];'
  + ' :local comment [/ip hotspot user get [find where name="$user"] comment];'
  + ' :local ucode [:pick $comment 0 2];'
  + ' :if ($ucode="vc" or $ucode="up" or $comment="") do={'
  + ' /sys sch add name="$user" disabled=no start-date=$date interval="7h"'
  + ' on-event="/ip hotspot user remove [find where name=\\"$user\\"];'
  + ' /ip hotspot active remove [find where user=\\"$user\\"];'
  + ' /ip hotspot cookie remove [find where user=\\"$user\\"];'
  + ' /system scheduler remove [find where name=\\"$user\\"]";'
  + ' :delay 2s; :local exp [/sys sch get [find where name="$user"] next-run];'
  + ' /ip hotspot user set comment=$exp [find where name="$user"];'
  + ' :local address $"address"; :local mac $"mac-address";'
  + ' :local time [/system clock get time];'
  + ' /system script add name="$date-|-$time-|-$user-|-2500-|-$address-|-$mac-|-7h-|-7-Jam-|-$comment"'
  + ' owner="$month$year" source=$date comment=mikhmon; } }';

// rem asli: scheduler masa habis saja, tanpa record (sah).
const REM_ASLI = REMC_ASLI.replace(',remc,', ',rem,')
  .replace(/ \/system script add[^;]+;/, '');

// ntc asli: scheduler mengunci limit-uptime, tanpa record (sah).
const NTC_ASLI = ':put (",ntc,0,1d,0,,Disable,");'
  + ' {:local date [/system clock get date];'
  + ' :local time [/system clock get time]; :local uptime (1d);'
  + ' [/system scheduler add disabled=no interval=$uptime name=$user'
  + ' on-event="[/ip hotspot user set limit-uptime=1s [find where name=$user]];'
  + '[/ip hotspot active remove [find where user=$user]];'
  + '[/sys sch re [find where name=$user]]"'
  + ' start-date=$date start-time=$time]; }';

// ntfc asli lama: harga meta kosong, record owner bulan+tahun.
const NTFC_ASLI = ':put (",ntfc,50000,30d,,,Enable,");'
  + ' {:local price (50000); :local date [/system clock get date];'
  + ' :local time [/system clock get time]; :local uptime (30d);'
  + ' [/system scheduler add disabled=no interval=$uptime name=$user'
  + ' on-event="[/ip hotspot user set limit-uptime=1s [find where name=$user]];'
  + '[/ip hotspot active remove [find where user=$user]];'
  + '[/sys sch re [find where name=$user]]"'
  + ' start-date=$date start-time=$time];'
  + ' :local bln [:pick $date 0 3]; :local thn [:pick $date 7 11];'
  + ' :local address $"address"; :local mac $"mac-address";'
  + ' :local comment [/ip hotspot user get [find where name="$user"] comment];'
  + ' /system script add name="$date-|-$time-|-$user-|-$price-|-$address-|-$mac-|-30d-|-1-bulan-|-$comment"'
  + ' owner=($bln.$thn) source=$date comment=mikhmon; }';

// Template Billing sendiri, dibangun fungsi browser apa adanya.
function billingTemplateScript() {
  const ejs = fs.readFileSync(
    path.join(ROOT, 'views/admin/mikrotik.ejs'), 'utf8');
  const start = ejs.indexOf('  function parseMikhmonOnLogin(script) {');
  const end = ejs.indexOf(
    '  // Load initial card summary stats on page load');
  assert(start > 0 && end > start, 'slice fungsi hotspot ditemukan');
  const browser = vm.runInNewContext(
    "let hpOriginalOnLogin = '', hpOriginalMeta = null, hpOriginalName = '';\n"
    + ejs.slice(start, end)
    + '\n;({ buildMikhmonOnLoginScript });',
    { document: { getElementById: () => ({ value: '' }) },
      navigator: {}, console });
  return browser.buildMikhmonOnLoginScript(2500, '7h', 2000, '7-Jam');
}

test('fondasi: rem/remc/ntc/ntfc asli + template Billing lolos', () => {
  for (const [nama, script] of [['remc asli', REMC_ASLI],
    ['rem asli', REM_ASLI], ['ntc asli', NTC_ASLI],
    ['ntfc asli', NTFC_ASLI]]) {
    assert.equal(hasMikhmonFoundation(script), true, nama);
  }
  const template = billingTemplateScript();
  assert.equal(hasMikhmonFoundation(template), true, 'template Billing');
  assert.equal(isMikhmonTemplateOnLogin(template), true);
  // rem/ntc: fondasi masa habis tanpa record memang sah.
  const rem = mikhmonFoundationDetail(REM_ASLI);
  assert.equal(rem.mode, 'rem');
  assert.equal(rem.scheduler, true);
  assert.equal(rem.record, false);
  assert.equal(rem.recordRequired, false);
  assert.equal(rem.expiryFoundation, true);
  const remc = mikhmonFoundationDetail(REMC_ASLI);
  assert.equal(remc.record, true);
  assert.equal(remc.recordRequired, true);
});

test('fondasi: meta saja/shorthand/:log/komentar tidak lolos', () => {
  const palsu = [
    ':put (",remc,2000,7h,2500,,Disable,");',
    ':put (",rem,2000,7h,2500,,Disable,"); {:local x 1;}',
    ':put (",ntc,0,1d,0,,Disable,");',
    '$2500^7h',
    '2500^7h',
    ':log info ",remc,2000,7h,2500,";',
    '# ,remc,2000,7h,2500,\n:log info "halo";',
    // Meta sah tetapi badan hanya ditulis di :log / komentar /
    // string variabel: tidak pernah dieksekusi.
    ':put (",rem,2000,7h,2500,,Disable,");'
      + ' :log info "/system scheduler add name=$user interval=7h'
      + ' on-event=/ip hotspot user remove";',
    ':put (",rem,2000,7h,2500,,Disable,");'
      + '\n# /system scheduler add name=$user interval=7h'
      + ' on-event="/ip hotspot user remove"',
    ':put (",rem,2000,7h,2500,,Disable,");'
      + ' {:local x "/system scheduler add name=$user interval=7h'
      + ' on-event=\\"/ip hotspot user remove\\"";}',
    '',
    ':log info "halo";'
  ];
  for (const script of palsu) {
    assert.equal(hasMikhmonFoundation(script), false,
      JSON.stringify(script.slice(0, 60)));
  }
});

test('fondasi: badan scheduler/record cacat tidak lolos', () => {
  const cacat = [
    // Scheduler hanya memutus sesi, user bisa login lagi.
    REM_ASLI.replace('/ip hotspot user remove', '/ip hotspot active remove'),
    // Scheduler bukan per-user voucher.
    REM_ASLI.replace('name="$user" disabled=no', 'name="monitor" disabled=no'),
    // Scheduler dilahirkan disabled: masa habis tidak jalan.
    REM_ASLI.replace('disabled=no', 'disabled=yes'),
    // Tanpa interval masa aktif.
    REM_ASLI.replace(' interval="7h"', ''),
    // remc tanpa badan record.
    REMC_ASLI.replace(/ \/system script add[^;]+;/, ''),
    // Record tanpa owner bulan+tahun.
    REMC_ASLI.replace(' owner="$month$year"', ''),
    REMC_ASLI.replace('owner="$month$year"', 'owner=""'),
    // Record comment bukan mikhmon.
    REMC_ASLI.replace('comment=mikhmon', 'comment=catatan'),
    // Nama record bukan format -|- Mikhmon.
    REMC_ASLI.replace('name="$date-|-$time-|-$user-|-2500-|-$address-|-$mac-|-7h-|-7-Jam-|-$comment"',
      'name="recordbiasa"'),
    // ntfc tanpa record.
    NTFC_ASLI.replace(/ \/system script add[^;]+;/, ''),
    // Validity meta tidak sah walau badan lengkap.
    REM_ASLI.replace(',rem,2000,7h,', ',rem,2000,0h,')
  ];
  for (const script of cacat) {
    assert.equal(hasMikhmonFoundation(script), false,
      JSON.stringify(script.slice(0, 60)));
  }
  // Rincian membedakan masa habis vs record untuk laporan jujur.
  const tanpaRecord = mikhmonFoundationDetail(
    REMC_ASLI.replace(/ \/system script add[^;]+;/, ''));
  assert.equal(tanpaRecord.expiryFoundation, true);
  assert.equal(tanpaRecord.record, false);
  assert.equal(tanpaRecord.foundation, false);
});

test('guard: profil baru wajib badan fondasi, profil lama aman', () => {
  // Baru: meta saja ditolak, rem asli sah diterima.
  assert.equal(guardHotspotProfileFoundation({ isNew: true,
    script: ':put (",remc,0,7h,2500,,Disable,");' }).ok, false);
  assert.equal(guardHotspotProfileFoundation({ isNew: true,
    script: REM_ASLI }).ok, true);
  assert.equal(guardHotspotProfileFoundation({ isNew: true,
    script: billingTemplateScript() }).ok, true);
  // Edit profil lama sah tanpa menyentuh on-login: tidak diblokir.
  for (const orig of [REM_ASLI, NTC_ASLI, REMC_ASLI,
    ':put (",remc,0,7h,2500,,Disable,");', ':log info "lama";', '']) {
    assert.equal(guardHotspotProfileFoundation({ isNew: false,
      script: '', originalScript: orig }).ok, true, 'kosong');
    assert.equal(guardHotspotProfileFoundation({ isNew: false,
      script: orig, originalScript: orig }).ok, true, 'sama');
  }
  // Menghapus badan fondasi profil sah ditolak walau konfirmasi.
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: ':put (",remc,0,7h,2500,,Disable,");',
    originalScript: REM_ASLI, overwriteConfirmed: true }).ok, false);
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: ':log info "halo";',
    originalScript: REMC_ASLI, overwriteConfirmed: true }).ok, false);
  // Menimpa script asli non-template dengan fondasi utuh tetap
  // wajib konfirmasi eksplisit seperti sebelumnya.
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: billingTemplateScript(),
    originalScript: REM_ASLI }).status, 409);
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: billingTemplateScript(), originalScript: REM_ASLI,
    overwriteConfirmed: true }).ok, true);
});

/* ---------- classifyBatchSync: blocked, bukan siap palsu ----- */

const VC = 'vc-15-12.28.26-Seller 7h';
function syncOne(voucher, users) {
  return classifyBatchSync([voucher], users, '7-Jam');
}

test('sync: disabled/profile/password/ganda = blocked siap-saring', () => {
  const base = { id: 1, code: 'kode1', password: 'kode1',
    status: 'created', used_at: null };
  const cases = [
    ['disabled', [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s', disabled: true }]],
    ['profile_mismatch', [{ name: 'kode1', password: 'kode1',
      profile: 'Suspended', comment: VC, uptime: '0s' }]],
    ['password_mismatch', [{ name: 'kode1', password: 'asing',
      profile: '7-Jam', comment: 'vc-99-12.28.26-Lain 7h', uptime: '0s' }]],
    ['duplicate', [
      { name: 'kode1', password: 'kode1', profile: '7-Jam',
        comment: VC, uptime: '0s' },
      { name: 'kode1', password: 'kode1', profile: '7-Jam',
        comment: VC, uptime: '0s' }]]
  ];
  for (const [reason, users] of cases) {
    const r = syncOne({ ...base }, users);
    assert.equal(r.actions[0].action, 'blocked', reason);
    assert.equal(r.actions[0].status, VOUCHER_BLOCKED_STATUS, reason);
    assert.equal(r.actions[0].reason, reason);
    assert.equal(r.counts.blocked, 1, reason);
    assert.equal(r.counts.usedNew, 0, reason + ' bukan used palsu');
    assert.equal(r.counts.missing, 0, reason + ' bukan missing palsu');
    assert.equal(r.counts.seen, 0, reason + ' bukan seen siap');
    // Status blocked tersaring cetak/CSV (saringan status siap).
    assert.equal(isPrintableVoucher({ status: r.actions[0].status,
      code: 'kode1', password: 'kode1', used_at: null }), false, reason);
  }
  // Comment asing tidak dibawa: tidak boleh jadi bukti
  // kepemilikan last_seen_comment saat hapus batch kelak.
  const asing = syncOne({ ...base },
    [{ name: 'kode1', password: 'asing', profile: '7-Jam',
      comment: 'vc-99-12.28.26-Lain 7h', uptime: '0s' }]);
  assert.equal(asing.actions[0].comment, '');
  assert.equal(hasBatchOwnershipEvidence(asing.actions,
    [{ id: 1, code: 'kode1', comment: VC }],
    [{ name: 'kode1', comment: VC }], 15), false);
  // Saringan cetak campuran: sehat tercetak, blocked tersaring.
  const campuran = filterPrintableVouchers([
    { status: 'created', code: 'sehat1', password: 'sehat1' },
    { status: 'blocked', code: 'kode1', password: 'kode1' }]);
  assert.equal(campuran.printable.length, 1);
  assert.equal(campuran.skipped, 1);
});

test('sync: used lama dan voucher sehat tidak berubah', () => {
  // Sudah used + disabled/profile beda/ganda: riwayat tetap used.
  const used = { id: 1, code: 'kode1', password: 'kode1',
    status: 'used', used_at: '2026-12-28 10:00:00' };
  for (const users of [
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: 'dec/28/2026 17:00:00', uptime: '1h', disabled: true }],
    [{ name: 'kode1', password: 'kode1', profile: 'Suspended',
      comment: 'dec/28/2026 17:00:00', uptime: '1h' }],
    [{ name: 'kode1', password: 'asing', profile: '7-Jam',
      comment: 'x', uptime: '1h' }],
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s' },
     { name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s' }]
  ]) {
    const r = syncOne({ ...used }, users);
    // keep, atau seen lama (pemanggil seen hanya memperbarui
    // last_seen, status used di DB tidak berubah jadi siap).
    assert.ok(['keep', 'seen'].includes(r.actions[0].action),
      r.actions[0].action);
    assert.equal(r.counts.blocked, 0);
    assert.equal(r.counts.usedNew, 0);
    assert.equal(r.counts.missing, 0);
  }
  // Sehat belum terpakai: seen seperti sebelumnya.
  let r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'created', used_at: null },
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s', disabled: false }]);
  assert.equal(r.actions[0].action, 'seen');
  // Disabled tetapi terbukti terpakai: used, bukan blocked.
  r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'created', used_at: null },
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: 'dec/28/2026 17:00:00', uptime: '1h', disabled: true }]);
  assert.equal(r.actions[0].action, 'used');
  // Password asing ber-uptime tidak menandai used batch ini.
  r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'created', used_at: null },
    [{ name: 'kode1', password: 'asing', profile: '7-Jam',
      comment: 'dec/28/2026 17:00:00', uptime: '1h' }]);
  assert.equal(r.actions[0].action, 'blocked');
  assert.equal(r.counts.usedNew, 0);
  // Failed/pending/missing lama: heal/keep/missing seperti dulu.
  r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'failed', used_at: null },
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s' }]);
  assert.equal(r.actions[0].action, 'healed');
  r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'pending', used_at: null }, []);
  assert.equal(r.actions[0].action, 'keep');
  r = syncOne({ id: 1, code: 'kode1', password: 'kode1',
    status: 'created', used_at: null }, []);
  assert.equal(r.actions[0].action, 'missing');
});

test('sync: blocked sembuh bila beres, missing bila user hilang', () => {
  const blockedRow = { id: 1, code: 'kode1', password: 'kode1',
    status: 'blocked', used_at: null };
  // Penyebab beres + user cocok: sembuh jadi siap lagi.
  let r = syncOne({ ...blockedRow },
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s', disabled: false }]);
  assert.equal(r.actions[0].action, 'healed');
  // Masih disabled: tetap blocked, tidak naik jadi siap.
  r = syncOne({ ...blockedRow },
    [{ name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: VC, uptime: '0s', disabled: true }]);
  assert.equal(r.actions[0].action, 'blocked');
  // User hilang sama sekali, belum pernah used: missing jujur.
  r = syncOne({ ...blockedRow }, []);
  assert.equal(r.actions[0].action, 'missing');
  assert.equal(r.counts.missing, 1);
});

/* ---------- hapus batch: comment bebas bukan kedaluwarsa ----- */

test('kedaluwarsa: hanya pola tanggal Mikhmon sah yang diterima', () => {
  for (const sah of ['dec/28/2026 17:00:00', 'jan/02/2027 10:00:00',
    'dec/28 17:00:00', '2026-12-28 17:00:00', '2027-01-02 10:00',
    'feb/29/2028 23:59:59']) {
    assert.equal(isMikhmonExpiryComment(sah), true, sah);
  }
  for (const bukan of ['VIP Budi', 'Budi', 'vc-15-12.28.26-Seller 7h',
    'up-15-12.28.26-Seller 7h', '', '   ', 'dec/28/2026',
    '2026-12-28', 'dec/32/2026 17:00:00', 'dec/28/2026 25:00:00',
    'feb/29/2027 10:00:00', '2026-13-01 10:00:00',
    '2026-12-28 17:00:00 VIP', 'VIP 2026-12-28 17:00:00',
    '28/12/2026 17:00:00', 'kedaluwarsa besok']) {
    assert.equal(isMikhmonExpiryComment(bukan), false,
      JSON.stringify(bukan));
  }
});

function fakeMikrotik(users) {
  const state = users.map(u => ({ ...u }));
  return {
    state,
    async getHotspotUsers() { return state.map(u => ({ ...u })); },
    async deleteHotspotUser(id) {
      const i = state.findIndex(u => u.id === id);
      if (i >= 0) state.splice(i, 1);
    }
  };
}

test('hapus batch: VIP Budi tidak terhapus centang terpakai', async () => {
  const batch = { id: 15, profile_name: '7-Jam', router_id: 2 };
  const voucher = { code: 'kode1', password: 'kode1', comment: VC,
    status: 'used', used_at: '2026-12-28 10:00:00' };
  // Kepemilikan langsung: comment bebas bukan bukti, walau
  // DB mencatat used dan Admin mencentang terpakai.
  assert.equal(voucherOwnership(batch, voucher,
    { name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: 'VIP Budi' }, { confirmUsed: true }).ours, false);
  assert.equal(voucherOwnership(batch, voucher,
    { name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: 'dec/28/2026 17:00:00' }, { confirmUsed: true }).ours, true);
  assert.equal(voucherOwnership(batch, voucher,
    { name: 'kode1', password: 'kode1', profile: '7-Jam',
      comment: '2026-12-28 17:00:00' }, { confirmUsed: true }).ours, true);

  const mk = () => fakeMikrotik([{ id: '*1', name: 'kode1',
    password: 'kode1', profile: '7-Jam', comment: 'VIP Budi',
    uptime: '1h' }]);
  const mt1 = mk();
  await assert.rejects(deleteVoucherBatchUsers({ batch,
    vouchers: [voucher], routerId: 2, mikrotik: mt1,
    confirmUsed: true }),
    (e) => e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED');
  assert.equal(mt1.state.length, 1, 'user asing tidak terhapus');
  // Centang membiarkan user asing: batch saja yang dihapus.
  const mt2 = mk();
  const r = await deleteVoucherBatchUsers({ batch,
    vouchers: [voucher], routerId: 2, mikrotik: mt2,
    confirmUsed: true, confirmSkipForeign: true });
  assert.equal(r.deleted, 0);
  assert.equal(r.skippedForeignCount, 1);
  assert.equal(mt2.state.length, 1);
  // Comment kedaluwarsa sah tetap terhapus seperti sebelumnya.
  const mt3 = fakeMikrotik([{ id: '*1', name: 'kode1',
    password: 'kode1', profile: '7-Jam',
    comment: 'dec/28/2026 17:00:00', uptime: '1h' }]);
  const r3 = await deleteVoucherBatchUsers({ batch,
    vouchers: [voucher], routerId: 2, mikrotik: mt3,
    confirmUsed: true });
  assert.equal(r3.deleted, 1);
  assert.equal(mt3.state.length, 0);
});
