'use strict';
/** Audit putaran 30 kelompok UANG:
 * Paket voucher Nonaktif (is_active != 1 di voucher_packages
 * router tujuan, mis. 30-Hari yang sengaja dimatikan) masih bisa
 * dibuat lewat Cindy (adminAiTools create_hotspot_voucher),
 * Telegram (createTelegramVoucher + tombol menu vouch_profiles),
 * dan WA admin (createWaAdminVoucher): ketiganya membaca baris
 * paket hanya untuk validity/prefix tanpa pernah memeriksa
 * is_active, dan error DB ditelan jadi pkg=null (gagal terbuka).
 * Web/API/seller/portal publik sudah menolak.
 * Perbaikan: guard bersama assertVoucherPackageSellable +
 * filterSellableVoucherProfiles di utils/voucherPackageSync
 * dipakai ketiga saluran (gagal tertutup bila status tak
 * terbaca; profile Mikhmon yang belum terdaftar tetap boleh,
 * sama seperti batch web/API). Ringkasan usulan Cindy menyebut
 * status paket hasil resolusi (aktif + harga/durasi, atau belum
 * terdaftar — tidak diklaim aktif), paket Nonaktif ditolak sejak
 * usulan tanpa pending, dan snapshot dicek ulang saat
 * konfirmasi. Menu Telegram menyaring paket Nonaktif dari
 * tombol pilihan.
 * Lokal saja: DB in-memory, MikroTik/Telegram/WA di-stub, tanpa
 * jaringan/pembayaran asli/build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
rawDb.exec(`
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, validity TEXT, is_active INTEGER DEFAULT 1,
    router_id INTEGER, prefix TEXT DEFAULT '', code_length INTEGER DEFAULT 8,
    charset TEXT DEFAULT 'numbers');
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
    pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    status TEXT DEFAULT 'active', area TEXT DEFAULT '', package_id INTEGER);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1, router_id INTEGER);
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO voucher_packages (id, profile_name, price, validity, is_active, router_id) VALUES
    (1, '1hari', 10000, '1d', 1, 1),
    (2, '30-Hari', 150000, '30d', 0, 1),
    (3, '1hari', 10000, '1d', 0, 2),
    (4, 'cuma-router2-mati', 5000, '1d', 0, 2),
    (5, 'legacy-mati', 5000, '1d', 0, NULL),
    (6, 'status-aneh', 5000, '1d', 2, 1),
    (7, 'status-null', 5000, '1d', NULL, 1);
`);
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { try { rawDb.exec('ROLLBACK'); } catch (_) {} throw e; }
  },
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);

// ---------- Stub MikroTik bersama ----------
let voucherRouterId = 1;
let mikrotikAdds = [];
const mikhmon = (validity, price) =>
  `:put (",rem,${price},${validity},${price},,Disable,");`;
const routerProfiles = [
  { name: '1hari', onLogin: mikhmon('1d', 10000) },
  { name: '30-Hari', onLogin: mikhmon('30d', 150000) },
  { name: 'mikhmon-saja', onLogin: mikhmon('12h', 3000) },
  { name: 'tanpa-harga', onLogin: '' },
];
const mikrotikStub = {
  voucherRouterInfo: () => ({
    voucherRouter: voucherRouterId == null ? null : { id: voucherRouterId },
  }),
  lockedVoucherRouterId: (id) => (id == null ? 1 : id),
  getHotspotUserProfiles: async () => routerProfiles,
  addHotspotUser: async (data, routerId) => {
    mikrotikAdds.push({ ...data, routerId });
    return {};
  },
  kickPppoeUser: async () => false,
  kickHotspotUser: async () => false,
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'node-telegram-bot-api') {
    return class { on() {} onText() {} sendMessage() {} };
  }
  if (/config\/database$/.test(request)) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) {
    return { getSetting: (k, d) => d, getSettings: () => ({}),
      getSettingsWithCache: () => ({}),
      getNowLocal: () => '2026-12-24 19:00:00',
      getCurrentDateInTimezone: () => new Date('2026-12-24T19:00:00') };
  }
  if (/mikrotikService$/.test(request)) return mikrotikStub;
  if (/(customerService|billingService|agentService|customerDeviceService|whatsappService|telegramAiService)$/.test(request)) {
    return genericStub;
  }
  if (/utils\/ewalletLog$/.test(request)) return { decorateEwalletLog: (r) => r };
  return origLoad.apply(this, arguments);
};

(async () => {
  // ===== 1. Guard bersama =====
  const guard = require(path.join(root, 'utils/voucherPackageSync.js'));
  const { assertVoucherPackageSellable, filterSellableVoucherProfiles,
    voucherPackageStatusLabel } = guard;
  eq(typeof assertVoucherPackageSellable, 'function',
    'guard30: assertVoucherPackageSellable diekspor');
  let state = assertVoucherPackageSellable(db, 1, '1hari');
  ok(state.configured && state.active && state.row.id === 1,
    'guard30: paket aktif router tujuan lolos');
  eq(voucherPackageStatusLabel(state), 'aktif', 'guard30: label aktif');
  assert.throws(() => assertVoucherPackageSellable(db, 1, '30-Hari'),
    /nonaktif/, 'guard30: 30-Hari nonaktif ditolak');
  n++; console.log('ok - guard30: 30-Hari nonaktif ditolak');
  try {
    assertVoucherPackageSellable(db, 1, ' 30-Hari ');
    assert.fail('spasi tepi harus tetap tertolak');
  } catch (e) {
    eq(e.code, 'VOUCHER_PACKAGE_INACTIVE',
      'guard30: nama ber-spasi tepi tetap kena guard + kode error');
    eq(e.statusCode, 400, 'guard30: statusCode 400');
  }
  assert.throws(() => assertVoucherPackageSellable(db, 1, 'status-aneh'),
    /nonaktif/, 'guard30: is_active=2 bukan aktif');
  n++; console.log('ok - guard30: is_active=2 bukan aktif');
  assert.throws(() => assertVoucherPackageSellable(db, 1, 'status-null'),
    /nonaktif/, 'guard30: is_active NULL bukan aktif');
  n++; console.log('ok - guard30: is_active NULL bukan aktif');
  assert.throws(() => assertVoucherPackageSellable(db, null, 'legacy-mati'),
    /nonaktif/, 'guard30: legacy router kosong nonaktif ditolak');
  n++; console.log('ok - guard30: legacy router kosong nonaktif ditolak');
  state = assertVoucherPackageSellable(db, 1, 'cuma-router2-mati');
  ok(!state.configured,
    'guard30: nonaktif di router lain tidak memblokir router tujuan');
  state = assertVoucherPackageSellable(db, 1, 'mikhmon-saja');
  ok(!state.configured && !state.inactive,
    'guard30: profile Mikhmon belum terdaftar tetap boleh (sama web/API)');
  eq(voucherPackageStatusLabel(state), 'belum terdaftar di Paket Voucher',
    'guard30: label belum terdaftar tidak mengklaim aktif');
  const brokenDb = { prepare: () => { throw new Error('db rusak'); } };
  try {
    assertVoucherPackageSellable(brokenDb, 1, '1hari');
    assert.fail('error DB harus gagal tertutup');
  } catch (e) {
    eq(e.code, 'VOUCHER_PACKAGE_UNVERIFIED',
      'guard30: error DB gagal tertutup, bukan dianggap aktif');
  }
  eq(filterSellableVoucherProfiles(db, 1, routerProfiles).map((p) => p.name),
    ['1hari', 'mikhmon-saja', 'tanpa-harga'],
    'guard30: saring menu membuang nonaktif, simpan aktif/belum terdaftar');
  assert.throws(() => filterSellableVoucherProfiles(brokenDb, 1, routerProfiles),
    /belum dapat diverifikasi/, 'guard30: saring menu error DB gagal tertutup');
  n++; console.log('ok - guard30: saring menu error DB gagal tertutup');

  // ===== 2. Cindy: ringkasan status + usulan/konfirmasi =====
  const ai = require(path.join(root, 'services/adminAiTools.js'));
  const adminCtx = { role: 'admin', adminName: 'Owner', contextSource: 'test' };
  let proposal = ai._internals.resolveToolProposal(
    'create_hotspot_voucher', { profile: '30-Hari', count: 2 });
  ok(proposal.error && /nonaktif/.test(proposal.error),
    'cindy30: usulan paket nonaktif ditolak sejak ringkasan');
  ok(!proposal.summary, 'cindy30: usulan nonaktif tanpa ringkasan konfirmasi');
  let res = await ai.executeAdminTool('create_hotspot_voucher',
    { profile: '30-Hari', count: 1 }, adminCtx);
  ok(/nonaktif/.test(res) && !/KONFIRMASI/.test(res),
    'cindy30: eksekusi usulan nonaktif tanpa kode konfirmasi');
  eq(ai._internals.pendingConfirmations.size, 0,
    'cindy30: paket nonaktif tidak membuat pending');
  eq(mikrotikAdds.length, 0, 'cindy30: paket nonaktif tanpa user MikroTik');

  proposal = ai._internals.resolveToolProposal(
    'create_hotspot_voucher', { profile: '1hari', count: 2 });
  ok(proposal.summary.includes('status paket: aktif') &&
     proposal.summary.includes('Rp 10.000') &&
     proposal.summary.includes('durasi 1d'),
    'cindy30: ringkasan aktif menyebut status + harga + durasi');
  eq(proposal.args.__resolvedSnapshot.kind, 'voucher_package',
    'cindy30: snapshot paket tersimpan di usulan');
  eq(proposal.args.__resolvedSnapshot.packageId, 1,
    'cindy30: snapshot ID paket hasil resolusi');

  proposal = ai._internals.resolveToolProposal(
    'create_hotspot_voucher', { profile: 'mikhmon-saja', count: 1 });
  ok(proposal.summary.includes('belum terdaftar di Paket Voucher') &&
     !proposal.summary.includes('status paket: aktif'),
    'cindy30: ringkasan belum terdaftar jujur, tidak diklaim aktif');

  proposal = ai._internals.resolveToolProposal(
    'create_hotspot_voucher', { profile: '   ', count: 1 });
  ok(proposal.error, 'cindy30: profil kosong ditolak sejak usulan');

  // Alur sah aktif: usulan -> konfirmasi -> voucher terbuat.
  res = await ai.executeAdminTool('create_hotspot_voucher',
    { profile: '1hari', count: 2 }, adminCtx);
  ok(res.includes('status paket: aktif') && /KONFIRMASI [A-Z0-9]+/.test(res),
    'cindy30: usulan aktif tampil berstatus + kode konfirmasi');
  let code = res.match(/KONFIRMASI ([A-Z0-9]+)/)[1];
  res = await ai.confirmPendingAdminTool(code, adminCtx);
  ok(/berhasil dibuat/.test(res), 'cindy30: konfirmasi paket aktif membuat voucher');
  eq(mikrotikAdds.length, 2, 'cindy30: dua user MikroTik paket aktif');
  ok(mikrotikAdds.every((a) => a.profile === '1hari' && a.routerId === 1 &&
     a['limit-uptime'] === '1d'),
    'cindy30: voucher aktif di router voucher + limit-uptime paket');

  // Dinonaktifkan selagi menunggu konfirmasi: snapshot menolak.
  res = await ai.executeAdminTool('create_hotspot_voucher',
    { profile: '1hari', count: 1 }, adminCtx);
  code = res.match(/KONFIRMASI ([A-Z0-9]+)/)[1];
  seed('UPDATE voucher_packages SET is_active=0 WHERE id=1');
  res = await ai.confirmPendingAdminTool(code, adminCtx);
  ok(/nonaktif/.test(res), 'cindy30: dinonaktifkan sebelum konfirmasi ditolak');
  eq(mikrotikAdds.length, 2, 'cindy30: konfirmasi basi tanpa user MikroTik baru');
  seed('UPDATE voucher_packages SET is_active=1 WHERE id=1');

  // Router voucher belum teridentifikasi: usulan berhenti.
  voucherRouterId = null;
  proposal = ai._internals.resolveToolProposal(
    'create_hotspot_voucher', { profile: '1hari', count: 1 });
  ok(proposal.error && /belum teridentifikasi/.test(proposal.error),
    'cindy30: router voucher tak dikenal usulan berhenti');
  voucherRouterId = 1;

  // ===== 3. Telegram: create + menu saring =====
  const tg = require(path.join(root, 'services/telegramBot.js'));
  eq(typeof tg.createTelegramVoucher, 'function',
    'telegram30: createTelegramVoucher diekspor untuk tes');
  const addsBeforeTg = mikrotikAdds.length;
  await assert.rejects(
    () => tg.createTelegramVoucher({ profile: '30-Hari', validity: '30d' }),
    /nonaktif/, 'telegram30: buat voucher paket nonaktif ditolak');
  n++; console.log('ok - telegram30: buat voucher paket nonaktif ditolak');
  await assert.rejects(
    () => tg.createTelegramVoucher({ profile: '30-Hari', manualCode: 'MANUAL30' }),
    /nonaktif/, 'telegram30: kode manual paket nonaktif ditolak');
  n++; console.log('ok - telegram30: kode manual paket nonaktif ditolak');
  eq(mikrotikAdds.length, addsBeforeTg,
    'telegram30: paket nonaktif tanpa user MikroTik');
  const made = await tg.createTelegramVoucher({ profile: '1hari', validity: '1d' });
  ok(made.code && made.routerId === 1, 'telegram30: paket aktif tetap terbuat');
  const madeMikhmon = await tg.createTelegramVoucher({ profile: 'mikhmon-saja' });
  eq(madeMikhmon.limit, '12h',
    'telegram30: profile Mikhmon belum terdaftar tetap terbuat');
  eq(tg.sellableTelegramVoucherProfiles(routerProfiles, 1).map((p) => p.name),
    ['1hari', 'mikhmon-saja'],
    'telegram30: menu hanya paket berharga aktif/belum terdaftar');
  ok(!tg.sellableTelegramVoucherProfiles(routerProfiles, 1)
      .some((p) => p.name === '30-Hari'),
    'telegram30: 30-Hari nonaktif tidak jadi tombol menu');

  // ===== 4. WA admin =====
  const waSrc = read('services/whatsappBot.mjs');
  const waSeg = waSrc.slice(
    waSrc.indexOf('async function createWaAdminVoucher'),
    waSrc.indexOf('/**\n * Eksekusi Perintah Admin: Melunasi Tagihan'));
  const { parseMikhmonOnLogin } = require(path.join(root, 'utils/mikhmonParser.js'));
  const { buildMikhmonVoucherComment } =
    require(path.join(root, 'utils/voucherSourceSummary.js'));
  const createWaAdminVoucher = new Function(
    'mikrotikSvc', 'db', 'assertVoucherPackageSellable',
    'parseMikhmonOnLogin', 'buildMikhmonVoucherComment',
    waSeg + '\nreturn createWaAdminVoucher;')(
    mikrotikStub, db, assertVoucherPackageSellable,
    parseMikhmonOnLogin, buildMikhmonVoucherComment);
  const addsBeforeWa = mikrotikAdds.length;
  await assert.rejects(() => createWaAdminVoucher('WA30HARI', '30-Hari'),
    /nonaktif/, 'wa30: voucher WA admin paket nonaktif ditolak');
  n++; console.log('ok - wa30: voucher WA admin paket nonaktif ditolak');
  eq(mikrotikAdds.length, addsBeforeWa,
    'wa30: paket nonaktif tanpa user MikroTik');
  const waMade = await createWaAdminVoucher('WA1HARI1', '1hari');
  eq([waMade.code, waMade.limit], ['WA1HARI1', '1d'],
    'wa30: paket aktif WA admin tetap terbuat');
  const waMikhmon = await createWaAdminVoucher('WAMIKH01', 'mikhmon-saja');
  eq(waMikhmon.limit, '12h',
    'wa30: profile Mikhmon belum terdaftar WA admin tetap terbuat');

  // ===== 5. Sumber: satu guard bersama, tanpa jalur lama =====
  for (const f of ['services/adminAiTools.js', 'services/telegramBot.js',
    'services/whatsappBot.mjs']) {
    const src = read(f);
    ok(src.includes('assertVoucherPackageSellable'),
      `sumber30: ${f} memakai guard bersama`);
    ok(!src.includes("SELECT * FROM voucher_packages WHERE router_id IS ? AND profile_name = ?"),
      `sumber30: ${f} tanpa baca paket lama yang menelan error`);
  }
  const tgSrc = read('services/telegramBot.js');
  ok(tgSrc.includes('sellableTelegramVoucherProfiles(profiles, routerId)'),
    'sumber30: menu Telegram memakai penyaring paket aktif');
  ok(tgSrc.includes('getHotspotUserProfiles(routerId)'),
    'sumber30: menu Telegram membaca profile router voucher tujuan');
  const aiSrc = read('services/adminAiTools.js');
  ok(aiSrc.includes('voucherPackageStatusLabel(state)'),
    'sumber30: ringkasan Cindy memakai label status bersama');

  console.log(`\nSEMUA LULUS audit putaran30 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
