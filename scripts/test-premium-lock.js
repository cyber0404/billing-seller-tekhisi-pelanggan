'use strict';
/* Tes kunci menu premium lifetime Rp250.000 (keputusan Imam 2026-12-20):
   instalasi baru premium terkunci, instalasi lama menu tidak berubah,
   menu inti/pembayaran tidak pernah dikunci, aktivasi verifikasi manual
   kode sekali pakai khusus 1 device (device lain/kode bekas ditolak,
   sesudah aktif lifetime tidak perlu kode lagi), favicon semua halaman.
   Fixture integrasi jalan di folder sementara dengan kunci uji sendiri,
   paket dan kunci privat Imam tidak disentuh. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; } else { fail++; console.log('FAIL', name); }
}
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const { PREMIUM_MENU_KEYS, DONATION_MINIMUM_IDR, decideInstallProfile } =
  require(path.join(root, 'config/sidebarPremium.js'));
const activation = require(path.join(root, 'config/premiumActivation.js'));

const EXPECTED_PREMIUM = ['noc_wallboard', 'radius_server', 'map', 'acs_pro',
  'onu_provision', 'olts', 'broadcast', 'whatsapp_live_chat', 'voice_assistant',
  'promo_slides', 'payroll', 'backup', 'monitoring', 'audit_logs'];
ok('daftar premium persis 14 menu disetujui Imam',
  JSON.stringify([...PREMIUM_MENU_KEYS]) === JSON.stringify(EXPECTED_PREMIUM));
ok('minimal donasi lifetime Rp250.000', DONATION_MINIMUM_IDR === 250000);
ok('aktivasi amount selaras', activation.ACTIVATION_AMOUNT_IDR === 250000 && activation.ACTIVATION_PLAN === 'lifetime');
for (const core of ['dashboard', 'mikrotik', 'whatsapp', 'customers', 'packages',
  'voucher_packages', 'vouchers', 'billing', 'reports', 'tickets', 'inventory',
  'attendance', 'technicians', 'cashiers', 'collectors', 'agents', 'settings', 'update']) {
  ok('menu inti tidak premium: ' + core, !PREMIUM_MENU_KEYS.includes(core));
}
ok('profil: database sudah ada = lama', decideInstallProfile({ dbFileExistedBefore: true }) === 'existing');
ok('profil: data sudah ada = lama', decideInstallProfile({ hasExistingData: true }) === 'existing');
ok('profil: status menu tersimpan = lama', decideInstallProfile({ hasStoredMenuStates: true }) === 'existing');
ok('profil: tanpa bukti apa pun = baru', decideInstallProfile({}) === 'new');

/* --- Unit kode aktivasi sekali pakai 1 device (kunci uji) --- */
const testKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const testPrivatePem = testKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const testPublicPem = testKeys.publicKey.export({ type: 'spki', format: 'pem' });
const deviceA = activation.generateInstallId();
const deviceB = activation.generateInstallId();
ok('ID instalasi unik', deviceA !== deviceB && activation.isValidInstallId(deviceA));
ok('format ID instalasi', /^GBN(-[A-F0-9]{4}){8}$/.test(activation.formatInstallId(deviceA)));
ok('ID tampil ternormalisasi sama', activation.normalizeInstallId(activation.formatInstallId(deviceA)) === deviceA);
const signedA = activation.signActivationCode({ installId: activation.formatInstallId(deviceA), privateKeyPem: testPrivatePem });
ok('kode format GBNLT1', /^GBNLT1-[A-F0-9]{16}-[A-Za-z0-9_-]+$/.test(signedA.code));
ok('kode cocok device sendiri', activation.verifyActivationCode(signedA.code, deviceA, testPublicPem).ok);
ok('kode ditolak device lain', !activation.verifyActivationCode(signedA.code, deviceB, testPublicPem).ok);
ok('kode rusak ditolak', !activation.verifyActivationCode(signedA.code.slice(0, -2) + 'AA', deviceA, testPublicPem).ok);
ok('payload lifetime 250rb device', activation.activationPayload(deviceA, signedA.serial).includes('plan=lifetime') &&
  activation.activationPayload(deviceA, signedA.serial).includes('amount=250000') &&
  activation.activationPayload(deviceA, signedA.serial).includes('installId=' + deviceA));
ok('kunci publik produksi tertanam', activation.ACTIVATION_PUBLIC_KEY_PEM.includes('BEGIN PUBLIC KEY'));
const generator = read('scripts/generate-activation-code.js');
ok('generator wajib kunci privat berkas luar repo',
  generator.includes('GOBESNET_ACTIVATION_PRIVATE_KEY_FILE') &&
  generator.includes('tidak boleh berada di dalam folder aplikasi/repo'));
for (const rel of ['config/premiumActivation.js', 'scripts/generate-activation-code.js',
  'services/sidebarMenuService.js', 'views/admin/sidebar_settings.ejs', 'views/donate.ejs']) {
  ok('tanpa kunci privat di repo: ' + rel, !read(rel).includes('BEGIN PRIVATE KEY'));
}

/* --- Pemeriksaan statis permukaan --- */
const svc = read('services/sidebarMenuService.js');
const dbCode = read('config/database.js');
const admin = read('routes/adminPortal.js');
const app = read('app-customer.js');
const view = read('views/admin/sidebar_settings.ejs');
ok('force-unlock lama sudah dibuang', !dbCode.includes('forceUnlockCoreMenus'));
ok('penanda profil instalasi sekali jalan',
  dbCode.includes('sidebar_install_profile_v1') && dbCode.includes('if (readSetting(PROFILE_KEY)) return;'));
ok('bukti database dicatat sebelum dibuat', dbCode.includes('dbFileExistedBefore'));
ok('tanpa password bersama/global', !svc.includes('feature_password_hash') && !view.includes('feature_password'));
ok('buka premium wajib kode device', svc.includes('redeemActivationCode') && admin.includes('change.requiresActivationCode'));
ok('kode bekas ditolak eksplisit', svc.includes('already_used') && svc.includes('sudah pernah dipakai'));
ok('halaman sidebar badge Premium', view.includes('menu.premium') && view.includes('Premium</span>'));
ok('halaman sidebar lifetime Rp250.000 + ID + WA',
  view.includes('Donasi lifetime Rp250.000') && view.includes('premiumLock.installId') &&
  view.includes('featureContactPhone') && view.includes('sekali pakai khusus device ini'));
ok('halaman sidebar instalasi lama tidak berubah', view.includes('instalasi lama') && view.includes('tidak ada menu yang tiba-tiba terkunci'));
for (const key of EXPECTED_PREMIUM) {
  const guarded = admin.includes(`requireSidebarMenuAccess('${key}')`) ||
    read('routes/acsPortal.js').includes(`requireSidebarMenuAccess('${key}')`) ||
    app.includes(`rejectLockedPremium(req, res, '${key}'`);
  ok('guard server menu premium: ' + key, guarded);
}
for (const frag of ["requireSidebarMenuAccess('backup')",
  "requireSidebarMenuAccess('broadcast')", "requireSidebarMenuAccess('payroll')"]) {
  ok('guard subroute premium ' + frag, admin.split(frag).length - 1 >= 3);
}
ok('NOC wallboard+data+voice terjaga status menu',
  (app.match(/rejectLockedPremium\(req, res, 'noc_wallboard'/g) || []).length >= 4);
ok('Voice AI API terjaga status menu',
  (app.match(/rejectLockedPremium\(req, res, 'voice_assistant'/g) || []).length >= 2);
ok('pembayaran tagihan tidak diguard premium',
  !/requireSidebarMenuAccess\('(billing|customers|settings|update)'\)[^\n]*premium/.test(admin));

/* Favicon semua view ber-<head> */
function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.ejs')) out.push(full);
  }
  return out;
}
const headViews = walk(path.join(root, 'views'), [])
  .filter((f) => fs.readFileSync(f, 'utf8').includes('<head'));
ok('view ber-head terhitung (' + headViews.length + ')', headViews.length >= 80);
for (const f of headViews) {
  const s = fs.readFileSync(f, 'utf8');
  ok(path.relative(root, f) + ' favicon tab browser',
    s.includes('<link rel="icon" href="/favicon.ico?v=gn20261220" sizes="any">') &&
    s.includes('<link rel="icon" type="image/png" href="/img/logo-gn.png?v=gn20261220">') &&
    s.includes('<link rel="apple-touch-icon" href="/img/pwa-192.png?v=gn20261220">'));
}

/* --- Fixture integrasi di folder sementara --- */
function findNodeModules() {
  const candidates = [path.join(root, 'node_modules')];
  for (const dir of String(process.env.NODE_PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(dir);
  }
  return candidates.find((d) => fs.existsSync(path.join(d, 'better-sqlite3'))) || null;
}
const nodeModules = findNodeModules();
if (!nodeModules) {
  console.log('SKIP fixture integrasi: better-sqlite3 tidak ditemukan (set NODE_PATH)');
} else {
  // Kunci uji menggantikan kunci publik produksi hanya di fixture
  // sementara, meniru APK generator Imam yang memegang kunci privat.
  const fixturePublicPem = testPublicPem;
  function makeFixture({ preCreateDb, settings }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-premium-'));
    for (const rel of ['config/database.js', 'config/sidebarPremium.js',
      'config/premiumActivation.js',
      'config/settingsManager.js', 'config/logger.js', 'services/sidebarMenuService.js',
      'services/techStockReportService.js', 'services/techStockTransferService.js']) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
    }
    const actPath = path.join(dir, 'config/premiumActivation.js');
    const actCode = fs.readFileSync(actPath, 'utf8').replace(
      /const ACTIVATION_PUBLIC_KEY_PEM = \[[\s\S]*?\]\.join\('\\n'\);/,
      'const ACTIVATION_PUBLIC_KEY_PEM = ' + JSON.stringify(fixturePublicPem) + ';');
    if (!actCode.includes('BEGIN PUBLIC KEY')) throw new Error('fixture public key gagal');
    fs.writeFileSync(actPath, actCode);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      timezone: 'Asia/Jakarta', company_header: 'GobesNet',
      feature_contact_phone: '082316968658',
      ...(settings || {})
    }));
    try { fs.symlinkSync(nodeModules, path.join(dir, 'node_modules'), 'dir'); } catch (_) {}
    if (preCreateDb) preCreateDb(dir);
    return dir;
  }
  function runFixture(dir, code) {
    const out = execFileSync(process.execPath, ['-e', code], {
      cwd: dir, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, NODE_PATH: nodeModules }
    });
    const line = out.split('\n').find((l) => l.startsWith('RESULT:'));
    if (!line) throw new Error('fixture tanpa RESULT: ' + out.slice(-500));
    return JSON.parse(line.slice('RESULT:'.length));
  }
  const probe = `
    const svc = require('./services/sidebarMenuService');
    const states = svc.getStoredMenuStates();
    console.log('RESULT:' + JSON.stringify({
      profile: svc.getInstallProfile(), states,
      billing: svc.evaluateMenuAccess('billing', { isAdmin: true }),
      olts: svc.evaluateMenuAccess('olts', { isAdmin: true }),
      info: svc.getPremiumLockInfo()
    }));
    process.exit(0);`;

  // A) Instalasi baru: premium terkunci, inti tampil.
  const fresh = makeFixture({ settings: { feature_contact_phone: '081111111111', company_phone: '082222222222' } });
  let r = runFixture(fresh, probe);
  ok('fixture baru: profil new', r.profile === 'new');
  for (const k of EXPECTED_PREMIUM) ok('fixture baru premium terkunci: ' + k, r.states[k] === 'locked');
  for (const k of ['dashboard', 'customers', 'billing', 'settings', 'update', 'whatsapp']) {
    ok('fixture baru inti tampil: ' + k, r.states[k] === 'visible');
  }
  ok('fixture baru tagihan boleh dibuka', r.billing.allowed === true);
  ok('fixture baru OLT ditolak terkunci', r.olts.allowed === false && r.olts.reason === 'locked');
  ok('fixture baru info lifetime 250000', r.info.donationMinimumIdr === 250000 && r.info.plan === 'lifetime' && r.info.activated === false);
  ok('fixture baru ID instalasi unik tampil', /^GBN(-[A-F0-9]{4}){8}$/.test(r.info.installId));
  ok('WA verifikasi donasi seragam Imam walau settings beda', r.info.contactPhone === '082316968658');
  const freshInstallId = r.info.installId;

  // B) Kode device lain/salah ditolak, kode device ini sekali pakai.
  const codeOtherDevice = activation.signActivationCode({
    installId: activation.formatInstallId(deviceB), privateKeyPem: testPrivatePem }).code;
  const codeFresh = activation.signActivationCode({
    installId: freshInstallId, privateKeyPem: testPrivatePem }).code;
  r = runFixture(fresh, `
    const svc = require('./services/sidebarMenuService');
    const cur = svc.getStoredMenuStates();
    const next = { ...cur, olts: 'visible', map: 'hidden', customers: 'hidden' };
    const change = svc.validateMenuStateChange(cur, next);
    const coreOnly = svc.validateMenuStateChange(cur, { ...cur, customers: 'hidden' });
    const wrong = svc.redeemActivationCode('GBNLT1-AAAAAAAAAAAAAAAA-' + 'A'.repeat(86));
    const other = svc.redeemActivationCode(${JSON.stringify(codeOtherDevice)});
    const right = svc.redeemActivationCode(${JSON.stringify(codeFresh)});
    const reuse = svc.redeemActivationCode(${JSON.stringify(codeFresh)});
    const after = svc.validateMenuStateChange(svc.getStoredMenuStates(),
      { ...svc.getStoredMenuStates(), backup: 'visible' });
    console.log('RESULT:' + JSON.stringify({
      requires: change.requiresActivationCode, unlocking: change.unlockingPremium,
      coreRequires: coreOnly.requiresActivationCode,
      wrongOk: wrong.ok, otherOk: other.ok, rightOk: right.ok,
      reuseOk: reuse.ok, reuseReason: reuse.reason,
      afterRequires: after.requiresActivationCode, afterActivated: after.activated,
      info: svc.getPremiumLockInfo()
    }));
    svc.saveMenuStates(next);
    process.exit(0);`);
  ok('buka premium wajib kode aktivasi', r.requires === true && r.unlocking.join() === 'olts');
  ok('atur menu inti tanpa kode', r.coreRequires === false);
  ok('kode salah ditolak', r.wrongOk === false);
  ok('kode device lain ditolak', r.otherOk === false);
  ok('kode device ini diterima sekali', r.rightOk === true);
  ok('kode yang sama tidak bisa dipakai ulang', r.reuseOk === false && r.reuseReason === 'already_used');
  ok('sesudah aktif lifetime membuka lagi tanpa kode', r.afterRequires === false && r.afterActivated === true);
  ok('info aktif lifetime device ini', r.info.activated === true && r.info.installId === freshInstallId);
  r = runFixture(fresh, probe);
  ok('sesudah aktivasi OLT tampil bertahan', r.states.olts === 'visible' && r.olts.allowed === true);
  ok('premium disembunyikan tetap tidak tampil', r.states.map === 'hidden');
  ok('premium lain tetap terkunci, Digiflazz bukan menu', r.states.backup === 'locked' && !('digiflazz' in r.states));
  ok('ID instalasi tetap sesudah restart', r.info.installId === freshInstallId && r.info.activated === true);

  // C) Belum aktivasi: tanpa kode premium tetap terkunci.
  const noCode = makeFixture({});
  r = runFixture(noCode, `
    const svc = require('./services/sidebarMenuService');
    const cur = svc.getStoredMenuStates();
    const change = svc.validateMenuStateChange(cur, { ...cur, olts: 'visible' });
    console.log('RESULT:' + JSON.stringify({
      activated: svc.isPremiumActivated(),
      requires: change.requiresActivationCode,
      emptyRedeem: svc.redeemActivationCode('').ok,
      states: cur, info: svc.getPremiumLockInfo()
    }));
    process.exit(0);`);
  ok('tanpa kode: belum aktif dan wajib kode', r.activated === false && r.requires === true && r.emptyRedeem === false);
  ok('tanpa kode: premium tetap terkunci', r.states.olts === 'locked');
  ok('device lain ID instalasi berbeda', r.info.installId !== freshInstallId);

  // D) Instalasi lama dengan status tersimpan: persis dipertahankan.
  const Database = require(path.join(nodeModules, 'better-sqlite3'));
  const existing = makeFixture({
    preCreateDb(dir) {
      fs.mkdirSync(path.join(dir, 'database'), { recursive: true });
      const db = new Database(path.join(dir, 'database/billing.db'));
      db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
      db.prepare('INSERT INTO app_settings VALUES (?,?,?)').run(
        'sidebar_menu_states',
        JSON.stringify({ olts: 'hidden', map: 'locked', digiflazz: 'visible', customers: 'visible' }),
        '2026-12-20');
      db.close();
    }
  });
  r = runFixture(existing, probe);
  ok('fixture lama: profil existing', r.profile === 'existing');
  ok('fixture lama: OLT hidden dipertahankan', r.states.olts === 'hidden');
  ok('fixture lama: Peta locked dipertahankan', r.states.map === 'locked');
  ok('fixture lama: Digiflazz hilang dari state menu', !('digiflazz' in r.states));
  for (const k of EXPECTED_PREMIUM.filter((x) => !['olts', 'map'].includes(x))) {
    ok('fixture lama premium tampil seperti dulu: ' + k, r.states[k] === 'visible');
  }
  const again = runFixture(existing, probe);
  ok('fixture lama: restart tidak mengubah menu',
    JSON.stringify(again.states) === JSON.stringify(r.states));

  // E) Instalasi lama tanpa status tersimpan (server live): semua tampil.
  const liveLike = makeFixture({
    preCreateDb(dir) {
      fs.mkdirSync(path.join(dir, 'database'), { recursive: true });
      const db = new Database(path.join(dir, 'database/billing.db'));
      db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
      db.close();
    }
  });
  r = runFixture(liveLike, probe);
  ok('fixture live: profil existing', r.profile === 'existing');
  for (const k of EXPECTED_PREMIUM) ok('fixture live premium tetap tampil: ' + k, r.states[k] === 'visible');
  ok('fixture live tagihan boleh dibuka', r.billing.allowed === true);

  for (const dir of [fresh, noCode, existing, liveLike]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`premium-lock: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
