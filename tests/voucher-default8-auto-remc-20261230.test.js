'use strict';
// Imam 2026-12-30: "Ya sudah aktifkan password default 8
// karakter saja" + fondasi remc otomatis tanpa konfirmasi.
// Paket lama 7-Jam (code_length 6, awalan 7h, mode rem) adalah
// kasus nyatanya: form tertimpa jadi 6, inti acak 4, kena dialog
// kode lemah + dialog perbaikan fondasi. Sekarang: default 8 di
// semua permukaan server, pilihan manual dihormati, peringatan
// lemah hanya untuk manual lemah, profil rem diperbaiki remc
// otomatis (harga/durasi/cost sama, hanya on-login), gagal
// perbaikan tidak membuat batch/user/saldo setengah.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  DEFAULT_VOUCHER_CODE_LENGTH, voucherCodeMetadata,
  resolveVoucherCodeOptions, validateVoucherPackageCodeOptions,
  generateUniqueVoucherCodes, generateVoucherCode
} = require('../utils/voucherBatchCodes');
const {
  ensureVoucherProfileFoundation,
  tryEnsureVoucherProfileFoundationByName
} = require('../utils/voucherProfileFoundation');
const { buildMikhmonOnLoginScript } =
  require('../utils/mikhmonOnLoginTemplate');
const { guardVoucherBatchProfileFoundation, parseMikhmonOnLogin } =
  require('../utils/mikhmonParser');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const REM_7JAM = ':put (",rem,2000,7h,2500,,Disable,");'
  + ' {:local comment [/ip hotspot user get [find where name="$user"] comment];'
  + ' :local ucode [:pick $comment 0 2];'
  + ' :if ($ucode="vc" or $ucode="up" or $comment="") do={'
  + ' :local date [/system clock get date]; :local time [/system clock get time];'
  + ' /system scheduler add name="$user" disabled=no start-date=$date'
  + ' start-time=$time interval="7h"'
  + ' on-event="/ip hotspot user remove [find where name=\\"$user\\"]"'
  + ' comment="Monitor Profile 7-Jam"; } }';
const PKG_LAMA = { price: 2500, validity: '7h', prefix: '7h',
  code_length: 6, charset: 'mixed', is_active: 1 };

function profileRem() {
  return { id: '*7', name: '7-Jam', onLogin: REM_7JAM,
    'rate-limit': '2M/2M', 'shared-users': '1',
    'session-timeout': '7h' };
}
function mockMikrotik(profile, opts = {}) {
  const state = { profile: { ...profile }, updates: [], reads: 0 };
  return {
    state,
    async updateHotspotUserProfile(id, body, routerId) {
      state.updates.push({ id, body, routerId });
      if (opts.failUpdate) throw new Error('MikroTik tidak menjawab');
      if (!opts.noApply) state.profile = { ...state.profile,
        onLogin: body['on-login'] };
      return true;
    },
    async getHotspotUserProfileById() {
      state.reads++;
      return { ...state.profile };
    },
    async getHotspotUserProfiles() { return [{ ...state.profile }]; }
  };
}

test('default 8: paket lama 6 awalan 7h efektif 8, inti cukup', () => {
  assert.equal(DEFAULT_VOUCHER_CODE_LENGTH, 8);
  assert.equal(voucherCodeMetadata(PKG_LAMA).code_length, 8);
  const opts = resolveVoucherCodeOptions({}, PKG_LAMA);
  assert.equal(opts.codeLength, 8);
  assert.equal(opts.prefix, '7h');
  assert.equal(opts.coreLength, 6);
  assert.equal(opts.weakCore, false,
    'jalur normal tidak kena dialog kode lemah');
  // Tanpa paket sama sekali: 8 angka.
  assert.equal(resolveVoucherCodeOptions({}, null).codeLength, 8);
  // Paket lebih panjang dari 8 dipertahankan.
  assert.equal(resolveVoucherCodeOptions({},
    { prefix: '', code_length: 12, charset: 'mixed' }).codeLength, 12);
  // Prefix panjang menaikkan bawaan agar inti cukup.
  const panjang = resolveVoucherCodeOptions(
    { prefix: 'GOBESNET', charset: 'mixed' }, null);
  assert.equal(panjang.codeLength, 13);
  assert.equal(panjang.weakCore, false);
});

test('pilihan manual dihormati; lemah hanya manual lemah', () => {
  const manual = resolveVoucherCodeOptions(
    { codeLength: 6, prefix: '7h', charset: 'mixed' }, PKG_LAMA);
  assert.equal(manual.codeLength, 6, 'manual tidak diam-diam diubah');
  assert.equal(manual.weakCore, true, 'peringatan hanya manual lemah');
  const manualKuat = resolveVoucherCodeOptions(
    { codeLength: 10, prefix: '7h', charset: 'mixed' }, PKG_LAMA);
  assert.equal(manualKuat.codeLength, 10);
  assert.equal(manualKuat.weakCore, false);
  // Seller/kasir/publik (strongCore) paket lama kini lolos 8.
  const kuat = resolveVoucherCodeOptions({}, PKG_LAMA,
    { strongCore: true });
  assert.equal(kuat.codeLength, 8);
});

test('simpan paket: panjang minimal 8 dan inti cukup', () => {
  assert.throws(() => validateVoucherPackageCodeOptions(
    { code_length: 6, prefix: '7h', charset: 'mixed' }), /8-16/);
  assert.throws(() => validateVoucherPackageCodeOptions(
    { code_length: 8, prefix: 'GOBESN', charset: 'mixed' }),
    /Inti acak/);
  const ok = validateVoucherPackageCodeOptions(
    { code_length: 8, prefix: '7h', charset: 'mixed' });
  assert.equal(ok.codeLength, 8);
  assert.equal(ok.weakCore, false);
  assert.equal(validateVoucherPackageCodeOptions({}).codeLength, 8);
});

test('auto-remc: rem 7-Jam jadi remc, hanya on-login, audit', async () => {
  const mikrotik = mockMikrotik(profileRem());
  const audits = [];
  const result = await ensureVoucherProfileFoundation({
    profile: profileRem(), routerId: 2, pkg: PKG_LAMA,
    mikrotikService: mikrotik,
    audit: (a) => { audits.push(a); return true; }
  });
  assert.equal(result.fixed, true);
  assert.equal(result.price, 2500);
  assert.equal(result.validity, '7h');
  assert.equal(result.cost, 2000);
  assert.equal(result.auditRecorded, true);
  assert.equal(mikrotik.state.updates.length, 1);
  const body = mikrotik.state.updates[0].body;
  assert.deepEqual(Object.keys(body), ['on-login'],
    'rate-limit/shared-users/session-timeout tidak disentuh');
  assert.ok(body['on-login'].startsWith(':put (",remc,2000,7h,2500,,Disable,");'));
  const guard = guardVoucherBatchProfileFoundation(
    { name: '7-Jam', onLogin: body['on-login'] });
  assert.equal(guard.ok, true);
  const meta = parseMikhmonOnLogin(body['on-login'],
    { allowZeroPrice: true });
  assert.deepEqual(
    { price: meta.price, validity: meta.validity, cost: meta.cost },
    { price: 2500, validity: '7h', cost: 2000 });
  assert.equal(mikrotik.state.profile['rate-limit'], '2M/2M');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action,
    'MIKROTIK_HOTSPOT_PROFILE_FIX_FOUNDATION');
  assert.equal(audits[0].details.automatic, true);
  assert.equal(audits[0].details.fromMode, 'rem');
});

test('profil sudah remc tidak diubah, tanpa update/audit', async () => {
  const script = buildMikhmonOnLoginScript(
    { price: 2500, validity: '7h', cost: 2000, profileName: '7-Jam' });
  const mikrotik = mockMikrotik(
    { id: '*7', name: '7-Jam', onLogin: script });
  let auditCount = 0;
  const result = await ensureVoucherProfileFoundation({
    profile: { id: '*7', name: '7-Jam', onLogin: script },
    routerId: 2, pkg: PKG_LAMA, mikrotikService: mikrotik,
    audit: () => { auditCount++; return true; }
  });
  assert.equal(result.alreadyOk, true);
  assert.equal(result.fixed, false);
  assert.equal(mikrotik.state.updates.length, 0);
  assert.equal(auditCount, 0);
});

test('gagal auto-fix: error jelas definiteNoEffect, audit jujur', async () => {
  const mikrotik = mockMikrotik(profileRem(), { failUpdate: true });
  const audits = [];
  await assert.rejects(
    ensureVoucherProfileFoundation({
      profile: profileRem(), routerId: 2, pkg: PKG_LAMA,
      mikrotikService: mikrotik,
      audit: (a) => { audits.push(a); return true; }
    }),
    (e) => e.definiteNoEffect === true
      && /Voucher tidak dibuat/.test(e.message));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].details.verified, false,
    'audit kegagalan tidak diklaim berhasil');
  // Baca ulang tidak membuktikan remc = gagal jujur.
  const mikrotik2 = mockMikrotik(profileRem(), { noApply: true });
  await assert.rejects(
    ensureVoucherProfileFoundation({
      profile: profileRem(), routerId: 2, pkg: PKG_LAMA,
      mikrotikService: mikrotik2, audit: () => true
    }),
    (e) => e.definiteNoEffect === true
      && /belum membuktikan/.test(e.message));
});

test('permintaan bersamaan: satu update, satu audit', async () => {
  const mikrotik = mockMikrotik(profileRem());
  let auditCount = 0;
  const args = {
    profile: profileRem(), routerId: 2, pkg: PKG_LAMA,
    mikrotikService: mikrotik,
    audit: () => { auditCount++; return true; }
  };
  const [a, b] = await Promise.all([
    ensureVoucherProfileFoundation(args),
    ensureVoucherProfileFoundation(args)
  ]);
  assert.equal(mikrotik.state.updates.length, 1);
  assert.equal(auditCount, 1);
  assert.ok(a.fixed !== b.fixed || a.alreadyOk !== b.alreadyOk,
    'satu memperbaiki, satu melihat sudah remc');
});

test('batch 5 voucher sellertest: rem auto-fix, 5 kode unik 8', async () => {
  const mikrotik = mockMikrotik(profileRem());
  const fondasi = await ensureVoucherProfileFoundation({
    profile: profileRem(), routerId: 2, pkg: PKG_LAMA,
    mikrotikService: mikrotik, audit: () => true });
  assert.equal(fondasi.fixed, true);
  const opts = resolveVoucherCodeOptions({}, PKG_LAMA);
  assert.equal(opts.codeLength, 8);
  const items = generateUniqueVoucherCodes({
    qty: 5,
    makeCode: () => ({ userCode: opts.prefix
      + generateVoucherCode(opts.coreLength, opts.charset) }),
    exists: () => false
  });
  const codes = items.map((x) => x.userCode);
  assert.equal(new Set(codes).size, 5, '5 kode unik');
  for (const code of codes) {
    assert.equal(code.length, 8);
    assert.ok(code.startsWith('7h'));
  }
  // Harga batch sellertest tetap Rp2.500, durasi 7h.
  assert.equal(fondasi.price, 2500);
  assert.equal(fondasi.validity, '7h');
});

test('fulfillment terbayar: gagal auto-fix tidak menggagalkan', async () => {
  const mikrotik = mockMikrotik(profileRem(), { failUpdate: true });
  let reported = null;
  const result = await tryEnsureVoucherProfileFoundationByName({
    profileName: '7-Jam', routerId: 2, pkg: PKG_LAMA,
    mikrotikService: mikrotik, audit: () => true,
    onError: (e) => { reported = e; }
  });
  assert.equal(result.fixed, false);
  assert.ok(result.error);
  assert.ok(reported, 'kegagalan dilaporkan, bukan ditelan');
});

test('semua permukaan server memakai auto-fix + default satu sumber', () => {
  const surfaces = {
    'routes/adminPortal.js': 'ensureFoundationForAdmin',
    'routes/customerAPI.js': 'ensureFoundationForApi',
    'services/agentService.js': 'ensureVoucherProfileFoundation',
    'services/telegramBot.js': 'ensureVoucherProfileFoundation',
    'services/adminAiTools.js': 'ensureVoucherProfileFoundation',
    'services/whatsappBot.mjs': 'ensureVoucherProfileFoundation',
    'routes/customerPortal.js': 'tryEnsureVoucherProfileFoundationByName',
    'app-customer.js': 'tryEnsureVoucherProfileFoundationByName'
  };
  for (const [file, needle] of Object.entries(surfaces)) {
    assert.ok(read(file).includes(needle), file + ' auto-fix remc');
  }
  // Seller: auto-fix sebelum user dibuat (saldo belum dipotong).
  const agent = read('services/agentService.js');
  const sell = agent.slice(agent.indexOf('async function sellVoucherAsAgent'));
  assert.ok(sell.indexOf('ensureVoucherProfileFoundation')
    < sell.indexOf('addHotspotUser'),
    'seller auto-fix sebelum user/saldo');
  // APK options default 8 tetap.
  assert.ok(read('routes/customerAPI.js').includes(
    'voucherDefaults: { prefix: \'\', code_length: 8, codeLength: 8'));
  // Pembayaran tidak disentuh paket ini: tidak ada auto-fix di
  // service pembayaran.
  assert.ok(!read('services/paymentService.js')
    .includes('voucherProfileFoundation'));
});

test('render EJS voucher+paket default 8, JS inline sah', async () => {
  let ejs;
  try { ejs = require('ejs'); } catch (_) {
    ejs = require(path.join(root, '..', '..', 'local-test',
      'node_modules', 'ejs'));
  }
  const locals = {
    lang: 'id', t: (k, d) => d || k, company: 'Gobes Net',
    title: 'Voucher', activePage: 'vouchers', previewQrLogin: '',
    previewHotspotHost: '', previewLoginUrl: '',
    routers: [{ id: 2, name: 'Voucher', voucher_role: 'voucher' }],
    selectedRouterId: 2, explicitAll: false, voucherSellers: [],
    voucherRouters: [{ id: 2, name: 'Voucher' }], pppoeRouters: [],
    defaultVoucherRouterId: 2, msg: null,
    settings: { company_header: 'Gobes Net' },
    sidebarSelectedRouterId: 2, sidebarRouterPage: '/admin/vouchers',
    session: { isAdmin: true, adminUser: 'Cyber' }, mTab: 'vouchers',
    destDefaultId: 2, assetVersion: '', maintenance: { active: false },
    sidebarSections: [], sidebarBottomNavItems: [],
    sidebarRouterAllOption: false
  };
  const html = await ejs.renderFile(
    path.join(root, 'views/admin/vouchers.ejs'), locals);
  assert.match(html, /id="codeLength"[^>]*value="8"/,
    'form pertama dibuka panjang 8');
  assert.ok(!html.includes('Perbaiki profil ini jadi remc sekarang?'),
    'tanpa dialog konfirmasi fondasi');
  assert.ok(html.includes('codeLengthManual'),
    'pilihan manual panjang dijaga');
  const pkgHtml = await ejs.renderFile(
    path.join(root, 'views/admin/vouchers_packages.ejs'), locals);
  assert.match(pkgHtml, /id="form_code_length"[^>]*min="8"[^>]*value="8"/);
  for (const [name, out] of [['vouchers', html], ['packages', pkgHtml]]) {
    const scripts = [...out.matchAll(
      /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1]).filter((s) => s.trim());
    assert.ok(scripts.length > 0, name + ' punya JS inline');
    for (const src of scripts) {
      assert.doesNotThrow(() => new vm.Script(src),
        name + ' sintaks JS inline lulus');
    }
  }
});
