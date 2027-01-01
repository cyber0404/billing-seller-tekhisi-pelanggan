'use strict';
/* Paket password PPPoE kelebihan @ (1 Jan 2027), lokal saja.
   Fixture pola dummy @Contoh123 -> Contoh123; nilai asli Imam
   tidak ditanam di kode/tes/log. Tanpa live/MikroTik/WA. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const rawDb = new DatabaseSync(':memory:');
rawDb.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
  pppoe_username TEXT, pppoe_password TEXT, router_id INTEGER);`);
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { rawDb.exec('ROLLBACK'); throw e; }
  }
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/logger.js', { logger: {
  warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date() });

const mikrotik = require('../services/mikrotikService');
const plan = mikrotik._internals.planPppoeSecretUpsert;
const correction = require('../services/pppoePasswordCorrectionService');
const pattern = { wrongValue: '@Contoh123', correctValue: 'Contoh123' };

// ── Perisai upsert ──────────────────────────────────────────
{
  const existing = [{ '.id': '*1', name: '@MDM-X', service: 'pppoe',
    password: 'Contoh123', profile: '2-BRONZE' }];
  const editPaket = plan(existing, { name: '@MDM-X',
    password: '@Contoh123', profile: '3-SILVER' });
  ok(editPaket.action === 'update' &&
     !('password' in editPaket.payload) &&
     editPaket.payload.profile === '3-SILVER' &&
     editPaket.passwordSkipped === 'kelebihan-at',
    'edit paket: payload tanpa password, profil saja, anti-DC');
  const editStatus = plan(existing, { name: '@MDM-X',
    password: '@Contoh123', profile: 'isolir', disabled: true });
  ok(!('password' in editStatus.payload) &&
     editStatus.payload.disabled === 'true',
    'nonaktif/status: disabled+profil, password tidak ditimpa');
  const sama = plan(existing, { name: '@MDM-X',
    password: 'Contoh123', profile: '2-BRONZE' });
  ok(!('password' in sama.payload) && !sama.passwordSkipped,
    'password sama persis tidak ditulis ulang');
  const beda = plan(existing, { name: '@MDM-X',
    password: 'LainSekali1', profile: '2-BRONZE' });
  ok(!('password' in beda.payload) &&
     beda.passwordSkipped === 'beda-tanpa-konfirmasi',
    'beda tanpa eksplisit: secret lama menang (AliJaya)');
  const sengaja = plan(existing, { name: '@MDM-X',
    password: 'BaruSengaja1', profile: '2-BRONZE',
    passwordChangeExplicit: true });
  ok(sengaja.payload.password === 'BaruSengaja1' &&
     sengaja.passwordUpdated === true,
    'ganti sengaja eksplisit: password dikirim untuk diverifikasi');
  const baru = plan([], { name: '@MDM-BARU', password: 'Awal12345',
    profile: '2-BRONZE' });
  ok(baru.action === 'create' && baru.payload.password === 'Awal12345',
    'secret belum ada: dibuat dari kolom password');
  const kosong = plan(existing, { name: '@MDM-X', password: '',
    profile: '2-BRONZE' });
  ok(!('password' in kosong.payload),
    'password kosong pelanggan lama = tetap');
}

// ── Klasifikasi koreksi exact-pattern + Adang ───────────────
{
  const customers = [
    { id: 1, name: 'Budi', pppoe_username: '@A', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 2, name: 'Sari', pppoe_username: '@B', pppoe_password: 'Contoh123', router_id: 1 },
    { id: 3, name: 'Joko', pppoe_username: '@C', pppoe_password: '@Lain999', router_id: 1 },
    { id: 4, name: 'Rina', pppoe_username: '@D', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 5, name: 'Dedi', pppoe_username: '@E', pppoe_password: '', router_id: 1 },
    { id: 6, name: 'Adang', pppoe_username: '@F', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 7, name: 'ADANG SURYANA', pppoe_username: '@G', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 8, name: 'Dadang', pppoe_username: '@H', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 9, name: 'Tono', pppoe_username: '@I', pppoe_password: '@Contoh123', router_id: 1 },
    { id: 10, name: 'Wati', pppoe_username: '@J', pppoe_password: 'Beda12345', router_id: 1 },
    { id: 11, name: 'Seseorang', pppoe_username: '@@CLG-ADANG69', pppoe_password: '@Contoh123', router_id: 1 }
  ];
  const secrets = new Map([['1', [
    { name: '@A', password: 'Contoh123', service: 'pppoe' },
    { name: '@B', password: 'Contoh123', service: 'pppoe' },
    { name: '@C', password: 'Lain999', service: 'pppoe' },
    { name: '@F', password: 'Contoh123', service: 'pppoe' },
    { name: '@G', password: 'Contoh123', service: 'pppoe' },
    { name: '@H', password: 'Contoh123', service: 'pppoe' },
    { name: '@I', password: 'BukanContoh1', service: 'pppoe' },
    { name: '@J', password: 'Contoh123', service: 'pppoe' },
    { name: '@@CLG-ADANG69', password: 'Contoh123', service: 'pppoe' }
  ]]]);
  const p = correction.buildPlan(customers, secrets, pattern,
    (c) => String(c.router_id));
  ok(p.total === 11 && p.counts['kelebihan-at-terbukti'] === 1 &&
     p.applyIds.join(',') === '1',
    'hanya pola persis + secret terbukti yang masuk rencana');
  ok(p.counts['cocok-persis'] === 1 && p.counts['beda-lain'] === 3 &&
     p.counts['secret-hilang'] === 1 && p.counts.kosong === 1,
    'klasifikasi cocok/beda-lain/secret-hilang/kosong benar');
  ok(p.excludedAdang === 3 && p.ambiguousAdang === 1 &&
     !p.applyIds.includes(6) && !p.applyIds.includes(7) &&
     !p.applyIds.includes(8) && !p.applyIds.includes(11),
    'Adang nama+username persis dikecualikan, Dadang ambigu tidak diubah');
  ok(!JSON.stringify(p).includes('Contoh123'),
    'rencana/laporan tanpa nilai password');
  assert.throws(() => correction.validatePattern('Contoh123', 'Contoh123'),
    /tidak sah/); n++;
  console.log('ok - pola bukan @+nilai-benar ditolak');

  // Terapkan + rollback di DB fixture
  const ins = rawDb.prepare(
    'INSERT INTO customers VALUES (?, ?, ?, ?, ?)');
  for (const c of customers) {
    ins.run(c.id, c.name, c.pppoe_username, c.pppoe_password, c.router_id);
  }
  const applied = correction.applyPlan(db, p, pattern,
    { runId: 'fixture-run-1' });
  const val = (id) => rawDb.prepare(
    'SELECT pppoe_password FROM customers WHERE id=?').get(id)
    .pppoe_password;
  ok(applied.changed === 1 && val(1) === 'Contoh123' &&
     val(3) === '@Lain999' && val(6) === '@Contoh123' &&
     val(8) === '@Contoh123' && val(9) === '@Contoh123' &&
     val(11) === '@Contoh123',
    'apply hanya 1 baris terbukti; lain/Adang/ambigu utuh');
  const backupRows = rawDb.prepare(
    'SELECT customer_id FROM pppoe_password_correction_backup').all();
  ok(backupRows.length === 1 && backupRows[0].customer_id === 1,
    'backup transaksi hanya ID yang diubah');
  const rolled = correction.rollbackRun(db, 'fixture-run-1', pattern);
  ok(rolled.restored === 1 && val(1) === '@Contoh123',
    'rollback mengembalikan nilai lama persis');
  // Balapan: nilai berubah sesudah dry-run = batal total
  rawDb.prepare("UPDATE customers SET pppoe_password='Berubah1' WHERE id=1").run();
  assert.throws(() => correction.applyPlan(db, p, pattern,
    { runId: 'fixture-run-2' }), /berubah sejak dry-run/); n++;
  console.log('ok - balapan edit membatalkan koreksi (rollback transaksi)');
  ok(val(1) === 'Berubah1', 'batal tidak menimpa nilai balapan');
}

// ── Dry-run audit baca-saja ─────────────────────────────────
(async () => {
  const dry = await correction.auditDryRun({
    db, pattern, routerKeyOf: (c) => String(c.router_id),
    fetchSecrets: async () => [
      { name: '@A', password: 'BukanContoh1', service: 'pppoe' }]
  });
  ok(dry.dryRun === true && dry.total === 11,
    'dry-run audit menghitung tanpa menulis');
  const dryFail = await correction.auditDryRun({
    db, pattern, routerKeyOf: (c) => String(c.router_id),
    fetchSecrets: async () => { throw new Error('router mati'); }
  });
  ok(dryFail.warnings.length === 1 &&
     dryFail.counts['kelebihan-at-terbukti'] === 0,
    'router gagal dibaca: tidak ada yang diklaim terbukti');

  // ── Form satu kolom + dropdown AliJaya ────────────────────
  const ejs = read('views/admin/customers.ejs');
  ok(!ejs.includes('e_pppoe_password_display') &&
     !ejs.includes('e_hotspot_password_display'),
    'form edit satu kolom PPPoE & hotspot, kolom dobel hilang');
  ok((ejs.match(/name="pppoe_password"/g) || []).length === 2,
    'tambah+edit masing-masing satu kolom Kata Sandi PPPoE');
  ok(ejs.includes('Kosong = tetap pakai yang tersimpan') &&
     ejs.includes('Secret MikroTik akan diubah'),
    'keterangan kosong=tetap + konfirmasi ganti password');
  ok(ejs.includes('id="pppoe-pw-wrong"') &&
     ejs.includes('Password Salah di Billing') &&
     ejs.includes('id="pppoe-pw-correct"') &&
     ejs.includes('Password Benar di MikroTik') &&
     ejs.includes('Cek Dulu (dry-run)') &&
     ejs.includes('Terapkan Koreksi') &&
     ejs.includes('Rollback Koreksi Terakhir'),
    'UI admin modal Cek Sinkron: kolom salah/benar + Cek Dulu/Terapkan/Rollback');
  ok(ejs.includes("'/admin/api/customers/pppoe-password-audit'") &&
     ejs.includes("'/admin/api/customers/pppoe-password-correction/apply'") &&
     ejs.includes("'/admin/api/customers/pppoe-password-correction/rollback'") &&
     ejs.includes("confirm:'KOREKSI'") &&
     ejs.includes('pppoePwDryRun.proven>0'),
    'UI memanggil endpoint resmi, Terapkan hanya sesudah dry-run terbukti + KOREKSI');
  ok(ejs.includes('@@CLG-ADANG69) dikecualikan') &&
     ejs.includes('MikroTik tidak ditulis') &&
     ejs.includes('sesi pelanggan tidak diputus') &&
     ejs.includes('Adang dikecualikan') &&
     ejs.includes('Ambigu mirip Adang'),
    'UI menjelaskan Adang dikecualikan, MikroTik/sesi tidak disentuh, counts lengkap');
  ok(!ejs.includes('Cyber' + '004'),
    'nilai password Imam tidak ditanam di UI');
  const adminPortal = read('routes/adminPortal.js');
  ok(adminPortal.includes('onlyUnused') &&
     adminPortal.includes('excludeCustomerId'),
    'dropdown secret AliJaya: belum dipakai + tersimpan pelanggan ini');
  ok(adminPortal.includes('pppoe-password-audit') &&
     adminPortal.includes('pppoe-password-correction/apply') &&
     adminPortal.includes("confirm || '') !== 'KOREKSI'"),
    'endpoint dry-run/apply berkonfirmasi ada, admin saja');
  const kt = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt');
  ok(kt.includes('Kata Sandi PPPoE (biarkan/kosongkan bila tidak diganti)') &&
     kt.includes('kata sandi PPPoE (secret MikroTik berubah'),
    'APK admin satu kolom + konfirmasi ganti password');
  const gradle = read('android-app/app/build.gradle.kts');
  ok(gradle.includes('versionCode = 75') &&
     gradle.includes('versionName = "1.9.3"'),
    'versi APK tidak naik (tetap v193)');

  // ── Isolir/buka isolir hanya profil ───────────────────────
  const mik = read('services/mikrotikService.js');
  ok(mik.includes('await secretMenu.set({ profile: profileName }, secretId)') &&
     mik.includes("await secretMenu.set({ profile: profileName, disabled: 'false' }, secretId)"),
    'isolir hanya profil, buka isolir profil+disabled, tanpa password');
  const cust = read('services/customerService.js');
  ok(cust.includes('passwordChangeExplicit: passwordExplicit') &&
     cust.includes('out.passwordUpdated === true'),
    'sinkron pelanggan eksplisit hanya bila password berubah, kick hanya terbukti');
  const heal = read('services/selfHealingService.js');
  ok(!heal.includes('updatePppoeSecret({') &&
     heal.includes('tidak dibuat otomatis: password Billing terdeteksi kelebihan @'),
    'self-healing tidak menimpa/membuat secret password @');
  ok(mik.includes('DILEWATI secret') &&
     mik.includes('secretPassByName'),
    'export .rsc memakai secret MikroTik, password @ tanpa bukti dilewati');

  // ── Pembayaran tidak berubah (hash vs paket sumber) ───────
  const srcRoot = path.join(root, '..', '..', 'github-export',
    'gobesnet-billing');
  const payFiles = ['services/paymentService.js',
    'services/voucherPaymentService.js',
    'services/paymentNotifyService.js',
    'services/uniqueCodeService.js', 'utils/qrisUtil.js',
    'utils/paymentCallbackGuard.js', 'config/donationQris.js'];
  if (fs.existsSync(srcRoot)) {
    for (const f of payFiles) {
      const h = (base) => crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(base, f))).digest('hex');
      ok(h(root) === h(srcRoot), 'pembayaran identik: ' + f);
    }
  } else {
    console.log('skip - paket sumber tidak ada untuk banding hash');
  }

  console.log(`\n${n} pemeriksaan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
