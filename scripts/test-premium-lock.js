'use strict';
/* Tes kunci menu premium donasi Rp50.000 (keputusan Imam 2026-12-20):
   instalasi baru premium terkunci, instalasi lama menu tidak berubah,
   menu inti/pembayaran tidak pernah dikunci, buka kunci wajib password
   donatur (fail-closed bila hash belum dipasang), favicon semua halaman.
   Fixture integrasi jalan di folder sementara, paket tidak disentuh. */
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
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

const { PREMIUM_MENU_KEYS, DONATION_MINIMUM_IDR, decideInstallProfile } =
  require(path.join(root, 'config/sidebarPremium.js'));

const EXPECTED_PREMIUM = ['noc_wallboard', 'radius_server', 'map', 'acs_pro',
  'onu_provision', 'olts', 'broadcast', 'whatsapp_live_chat', 'voice_assistant',
  'promo_slides', 'digiflazz', 'payroll', 'backup', 'monitoring', 'audit_logs'];
ok('daftar premium persis 15 menu disetujui Imam',
  JSON.stringify([...PREMIUM_MENU_KEYS]) === JSON.stringify(EXPECTED_PREMIUM));
ok('minimal donasi Rp50.000', DONATION_MINIMUM_IDR === 50000);
for (const core of ['dashboard', 'mikrotik', 'whatsapp', 'customers', 'packages',
  'voucher_packages', 'vouchers', 'billing', 'reports', 'tickets', 'inventory',
  'attendance', 'technicians', 'cashiers', 'collectors', 'agents', 'settings', 'update']) {
  ok('menu inti tidak premium: ' + core, !PREMIUM_MENU_KEYS.includes(core));
}
ok('profil: database sudah ada = lama', decideInstallProfile({ dbFileExistedBefore: true }) === 'existing');
ok('profil: data sudah ada = lama', decideInstallProfile({ hasExistingData: true }) === 'existing');
ok('profil: status menu tersimpan = lama', decideInstallProfile({ hasStoredMenuStates: true }) === 'existing');
ok('profil: tanpa bukti apa pun = baru', decideInstallProfile({}) === 'new');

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
ok('password fail-closed tanpa hash', svc.includes('Fail-closed') && !svc.includes('if (!hash) return true'));
ok('buka premium instalasi baru wajib password', svc.includes('validateMenuStateChange') && admin.includes('change.requiresPassword'));
ok('halaman sidebar badge Premium', view.includes('menu.premium') && view.includes('Premium</span>'));
ok('halaman sidebar donasi Rp50.000 + WA', view.includes('Minimal donasi Rp50.000') && view.includes('featureContactPhone'));
ok('halaman sidebar instalasi lama tidak berubah', view.includes('instalasi lama') && view.includes('tidak ada menu yang tiba-tiba terkunci'));
for (const key of EXPECTED_PREMIUM) {
  const guarded = admin.includes(`requireSidebarMenuAccess('${key}')`) ||
    read('routes/acsPortal.js').includes(`requireSidebarMenuAccess('${key}')`) ||
    app.includes(`rejectLockedPremium(req, res, '${key}'`);
  ok('guard server menu premium: ' + key, guarded);
}
for (const frag of ["requireSidebarMenuAccess('digiflazz')", "requireSidebarMenuAccess('backup')",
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
  const TEST_PASSWORD = 'kata-sandi-donatur-uji-kuat';
  function makeFixture({ preCreateDb, settings }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-premium-'));
    for (const rel of ['config/database.js', 'config/sidebarPremium.js',
      'config/settingsManager.js', 'config/logger.js', 'services/sidebarMenuService.js']) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
    }
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      timezone: 'Asia/Jakarta', company_header: 'GobesNet',
      feature_contact_phone: '082316968658',
      feature_password_hash: sha256(TEST_PASSWORD), ...(settings || {})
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
  const fresh = makeFixture({});
  let r = runFixture(fresh, probe);
  ok('fixture baru: profil new', r.profile === 'new');
  for (const k of EXPECTED_PREMIUM) ok('fixture baru premium terkunci: ' + k, r.states[k] === 'locked');
  for (const k of ['dashboard', 'customers', 'billing', 'settings', 'update', 'whatsapp']) {
    ok('fixture baru inti tampil: ' + k, r.states[k] === 'visible');
  }
  ok('fixture baru tagihan boleh dibuka', r.billing.allowed === true);
  ok('fixture baru OLT ditolak terkunci', r.olts.allowed === false && r.olts.reason === 'locked');
  ok('fixture baru info donasi 50000', r.info.donationMinimumIdr === 50000 && r.info.passwordConfigured === true);

  // B) Buka kunci: password salah ditolak, benar membuka dan bertahan.
  r = runFixture(fresh, `
    const svc = require('./services/sidebarMenuService');
    const cur = svc.getStoredMenuStates();
    const next = { ...cur, olts: 'visible', map: 'hidden', customers: 'hidden' };
    const change = svc.validateMenuStateChange(cur, next);
    const coreOnly = svc.validateMenuStateChange(cur, { ...cur, customers: 'hidden' });
    console.log('RESULT:' + JSON.stringify({
      requires: change.requiresPassword, unlocking: change.unlockingPremium,
      coreRequires: coreOnly.requiresPassword,
      wrong: svc.isFeaturePasswordValid('salah'),
      empty: svc.isFeaturePasswordValid(''),
      right: svc.isFeaturePasswordValid(${JSON.stringify(TEST_PASSWORD)})
    }));
    if (svc.isFeaturePasswordValid(${JSON.stringify(TEST_PASSWORD)})) svc.saveMenuStates(next);
    process.exit(0);`);
  ok('buka premium wajib password', r.requires === true && r.unlocking.join() === 'olts');
  ok('atur menu inti tanpa password', r.coreRequires === false);
  ok('password salah/kosong ditolak', r.wrong === false && r.empty === false);
  ok('password benar diterima', r.right === true);
  r = runFixture(fresh, probe);
  ok('sesudah aktivasi OLT tampil bertahan', r.states.olts === 'visible' && r.olts.allowed === true);
  ok('premium disembunyikan tetap tidak tampil', r.states.map === 'hidden');
  ok('premium lain tetap terkunci', r.states.backup === 'locked' && r.states.digiflazz === 'locked');

  // C) Hash belum dipasang: buka kunci ditolak fail-closed.
  const noHash = makeFixture({ settings: { feature_password_hash: '' } });
  r = runFixture(noHash, `
    const svc = require('./services/sidebarMenuService');
    console.log('RESULT:' + JSON.stringify({
      configured: svc.isFeaturePasswordConfigured(),
      anyPassword: svc.isFeaturePasswordValid('apa-saja'),
      states: svc.getStoredMenuStates()
    }));
    process.exit(0);`);
  ok('tanpa hash: password apa pun ditolak', r.configured === false && r.anyPassword === false);
  ok('tanpa hash: premium tetap terkunci', r.states.olts === 'locked');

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
  ok('fixture lama: Digiflazz visible dipertahankan', r.states.digiflazz === 'visible');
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

  for (const dir of [fresh, noHash, existing, liveLike]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`premium-lock: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
