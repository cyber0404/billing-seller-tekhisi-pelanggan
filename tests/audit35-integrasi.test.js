'use strict';
/* Audit35 INTEGRASI antar kelompok: perilaku nyata fixture lokal
   + kontrak wiring server/web/APK. Tanpa live/WA/MikroTik,
   tanpa rahasia/nomor/kode asli. BUKAN bukti HP fisik.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit35-integrasi.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.function('NOW_LOCAL', () => '2026-12-24 22:00:00');
  let depth = 0;
  db.transaction = (fn) => (...args) => {
    const sp = 'sp' + (++depth);
    db.exec('SAVEPOINT ' + sp);
    try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
    catch (e) {
      try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {}
      throw e;
    }
  };
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
      balance INTEGER DEFAULT 0, status TEXT DEFAULT 'active');
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount INTEGER,
      status TEXT DEFAULT 'unpaid');
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE packages (id INTEGER PRIMARY KEY, price INTEGER);
    CREATE TABLE agents (id INTEGER PRIMARY KEY, balance INTEGER DEFAULT 0);
    CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY);
    CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY);
    CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY);
    CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY);
    CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
      amount INTEGER, description TEXT, payment_method TEXT,
      receipt_number TEXT, recorded_by_name TEXT, row_version INTEGER DEFAULT 1);
    CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
      amount INTEGER, description TEXT, payment_method TEXT,
      receipt_number TEXT, vendor TEXT, row_version INTEGER DEFAULT 1);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, subject TEXT, status TEXT);
    CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT, unit TEXT, brand TEXT, model TEXT);
    CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER,
      quantity INTEGER DEFAULT 0, status TEXT, serial_number TEXT,
      holder_technician_id INTEGER, condition TEXT);
    CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, item_id INTEGER,
      stock_id INTEGER, type TEXT, quantity INTEGER, technician_id INTEGER,
      client_ref TEXT, note TEXT);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT, entity_type TEXT, entity_id TEXT, actor_type TEXT,
      actor_name TEXT, details TEXT,
      created_at TEXT DEFAULT '2026-12-24 22:00:00');
  `);
  return db;
}
const M35 = require('../services/moneyAudit35Service');
const M34 = require('../services/moneyAudit34Service');
const policy = require('../utils/moneyRolePolicy');

test('1 financePortal: tanpa row_version client ditolak, versi benar jalan, form web mengirim versi', () => {
  const src = read('routes/financePortal.js');
  assert.equal((src.match(/Number\(old\.row_version/g) || []).length, 0,
    'default versi dari baris lama hilang semua');
  assert.equal((src.match(/expectedVersion: req\.body\.row_version, \/\/ Audit46 #7/g) || []).length, 4); // Audit46 integrasi
  for (const view of ['views/admin/finance/expenses.ejs',
                      'views/admin/finance/cash_in.ejs']) {
    const v = read(view);
    assert.ok(v.includes('name="row_version" id="ed-row-version"'), view);
    assert.ok(v.includes('name="row_version" id="deleteRowVersion"'), view);
    assert.ok(v.includes('data-delete-version'), view);
    assert.ok(v.includes("getElementById('ed-row-version').value = item.row_version"), view);
  }
  const db = freshDb(); M35.ensureSchema35(db);
  db.prepare(`INSERT INTO expenses (id,date,category,amount,description,
    payment_method,row_version) VALUES (1,'2026-12-24','Operasional',50000,
    'tes','cash',3)`).run();
  const fields = { date: '2026-12-24', category: 'Operasional',
    amount: 60000, description: 'tes ubah', payment_method: 'cash' };
  assert.throws(() => M34.updateCashRowWithAudit(db, {
    table: 'expenses', id: 1, expectedVersion: undefined, fields,
    actor: { type: 'admin', name: 'Admin' }, reason: 'koreksi' }),
    /row_version wajib/);
  assert.equal(db.prepare('SELECT amount FROM expenses WHERE id=1').get().amount,
    50000, 'tanpa versi tidak ada perubahan');
  const out = M34.updateCashRowWithAudit(db, {
    table: 'expenses', id: 1, expectedVersion: 3, fields,
    actor: { type: 'admin', name: 'Admin' }, reason: 'koreksi' });
  assert.equal(out.version, 4);
  // APK kas edit/hapus ikut mengirim row_version + alasan.
  const apkExp = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminExpensesFragment.kt');
  const apkCash = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCashInFragment.kt');
  const crud = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCrud.kt');
  for (const apk of [apkExp, apkCash]) {
    assert.ok(apk.includes('Field("row_version"'), 'APK edit row_version');
    assert.ok(apk.includes('put("row_version"'), 'APK hapus row_version');
    assert.ok(apk.includes('requireReason = true'), 'APK hapus alasan');
    assert.ok(apk.includes('Field("reason"'), 'APK edit alasan');
  }
  assert.ok(crud.includes('Alasan hapus wajib diisi'));
});

test('2 banner maintenance: data server ke sidebar admin + API settings APK, tidak ke publik', async () => {
  const db = freshDb(); M35.ensureSchema35(db);
  assert.deepEqual(M35.publicMaintenanceState(db), { active: false });
  M34.beginMaintenance(db, { reason: 'restore database', actor: 'Admin',
    backupName: 'backup-tes.zip' });
  const st = M35.publicMaintenanceState(db);
  assert.equal(st.active, true);
  assert.equal(st.reason, 'restore database');
  assert.ok(st.startedAt);
  assert.equal(st.backupName, 'backup-tes.zip');
  assert.ok(!('startedBy' in st), 'pelaku tidak ikut banner');
  // Render partial nyata dengan data server.
  const html = await ejs.renderFile(
    path.join(ROOT, 'views/admin/partials/maintenance_banner.ejs'),
    { maintenance: st, moneyMaintenance: st });
  assert.match(html, /Mode pemeliharaan pemulihan AKTIF/);
  // Audit38 S7: alasan server 'restore database' tampil Bahasa
  // Indonesia, teks mentah Inggris tidak bocor ke banner.
  assert.match(html, /Alasan: Pemulihan basis data dari berkas cadangan/);
  assert.doesNotMatch(html, /restore database/);
  assert.match(html, /backup-tes\.zip/);
  const htmlOff = await ejs.renderFile(
    path.join(ROOT, 'views/admin/partials/maintenance_banner.ejs'),
    { maintenance: { active: false } });
  assert.doesNotMatch(htmlOff, /gobesMaintenanceBanner/);
  // Wiring: tiga router sidebar admin, tergate sesi admin/kasir.
  for (const route of ['routes/adminPortal.js', 'routes/financePortal.js',
                       'routes/acsPortal.js']) {
    const src = read(route);
    assert.ok(src.includes('publicMaintenanceState(db)'), route);
    assert.ok(src.includes('res.locals.maintenance'), route);
    assert.ok(src.includes('res.locals.moneyMaintenance'), route);
  }
  assert.ok(read('routes/adminPortal.js')
    .includes('req.session?.isAdmin || req.session?.isCashier'));
  // API settings APK (admin utama saja) mengirim kedua kunci.
  const capi = read('routes/customerAPI.js');
  assert.ok(capi.includes('maintenance: maintenance35'));
  assert.ok(capi.includes('moneyMaintenance: maintenance35'));
  assert.ok(capi.includes(
    "router.get('/app/admin/settings', requireAdminApiAuth, requireAdminOnlyApiAuth"));
  // Publik tidak menerima: customerPortal tidak mengirim banner.
  assert.ok(!read('routes/customerPortal.js').includes('publicMaintenanceState'));
});

test('3 devices TR-069 meta pagination jujur + page APK + cakupan pencarian', () => {
  const meta = M35.devicesMeta({ total: 800, returned: 500, limit: 500,
    offset: 0, partial: false, failedServers: [],
    sourceTotal: 800, sourceTruncated: false,
    searchApplied: true, searched: 800 });
  assert.equal(meta.total, 800); assert.equal(meta.returned, 500);
  assert.equal(meta.limit, 500); assert.equal(meta.offset, 0);
  assert.equal(meta.page, 1); assert.equal(meta.totalPages, 2);
  assert.equal(meta.hasMore, true); assert.equal(meta.nextPage, 2);
  assert.equal(meta.nextOffset, 500);
  assert.equal(meta.truncated, true);
  assert.equal(meta.partial, false);
  const last = M35.devicesMeta({ total: 800, returned: 300, limit: 500,
    offset: 500, partial: true, failedServers: ['acs-cadangan'],
    sourceTotal: 1500, sourceTruncated: true,
    searchApplied: true, searched: 300 });
  assert.equal(last.page, 2); assert.equal(last.hasMore, false);
  assert.equal(last.nextPage, null);
  assert.equal(last.truncated, true, 'sumber terpotong tetap truncated');
  assert.equal(last.partial, true);
  assert.deepEqual(last.failedServers, ['acs-cadangan']);
  assert.equal(last.sourceTotal, 1500);
  assert.match(last.searchScope, /daftar sebagian/);
  assert.match(last.searchScope, /bukan bukti perangkat tidak ada/);
  const full = M35.devicesMeta({ total: 10, returned: 10, limit: 500,
    offset: 0 });
  assert.equal(full.truncated, false); assert.equal(full.hasMore, false);
  assert.match(full.searchScope, /seluruh perangkat wilayah Anda/);
  // Route: page APK dihormati, offline total null + meta jujur.
  const capi = read('routes/customerAPI.js');
  assert.ok(capi.includes('(rawPage35 - 1) * limit35'));
  assert.ok(capi.includes('sourceTruncated: result.truncated === true'));
  assert.ok(capi.includes('searched: searched35'));
  assert.ok(capi.includes('total: null'));
  assert.ok(capi.includes('Jumlah ONU belum diketahui, bukan 0'));
});

test('4 settings WA: flag boolean Fonnte/Meta, nilai utuh khusus admin utama', () => {
  const adm = read('routes/adminPortal.js');
  for (const f of ['fonnte_token', 'fonnte_webhook_secret',
                   'meta_access_token', 'meta_verify_token', 'meta_app_secret']) {
    assert.ok(adm.includes(`'${f}'`), f + ' di SECRET_SAVED_FIELDS');
  }
  assert.ok(adm.includes('fonnteTokenConfigured,'));
  assert.ok(adm.includes('secretSaved: waSecretSaved35'));
  assert.ok(adm.includes('secretSavedFlags(waSettingsRaw35)'));
  assert.ok(adm.includes('waSecretValues35 = req.session?.isAdmin'));
  assert.ok(adm.includes('accessTokenConfigured'));
  // Nilai secret dirender utuh hanya bila waIsAdmin; kasir
  // type password + value kosong.
  const wa = read('views/admin/whatsapp.ejs');
  assert.ok(wa.includes("waIsAdmin ? 'text' : 'password'"));
  assert.ok(wa.includes('waSecretValues.fonnte_token'));
});

test('5 paket APK: edit non-harga confirm=0 lolos, harga berubah wajib centang+expected_price', () => {
  const same = M35.packagePriceDecision({ isCreate: false,
    oldPrice: 100000, newPrice: 100000, confirm: 0 });
  assert.equal(same.ok, true); assert.equal(same.priceChanged, false);
  const noConfirm = M35.packagePriceDecision({ isCreate: false,
    oldPrice: 100000, newPrice: 120000, confirm: 0, expectedPrice: 100000 });
  assert.equal(noConfirm.ok, false); assert.equal(noConfirm.needsConfirm, true);
  const noExpected = M35.packagePriceDecision({ isCreate: false,
    oldPrice: 100000, newPrice: 120000, confirm: 1 });
  assert.equal(noExpected.ok, false);
  assert.equal(noExpected.needsExpectedPrice, true);
  const stale = M35.packagePriceDecision({ isCreate: false,
    oldPrice: 110000, newPrice: 120000, confirm: 1, expectedPrice: 100000 });
  assert.equal(stale.ok, false); assert.equal(stale.stale, true);
  const okChange = M35.packagePriceDecision({ isCreate: false,
    oldPrice: 100000, newPrice: 120000, confirm: 1, expectedPrice: 100000 });
  assert.equal(okChange.ok, true); assert.equal(okChange.priceChanged, true);
  const createNoConfirm = M35.packagePriceDecision({ isCreate: true,
    newPrice: 100000, confirm: 0 });
  assert.equal(createNoConfirm.ok, false);
  // Dialog APK mengirim expected_price tersembunyi dari harga dilihat.
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminPackagesFragment.kt');
  assert.ok(apk.includes('Field("expected_price"'));
  assert.ok(apk.includes('hidden = true'));
  assert.ok(apk.includes('price?.toLong()?.toString()'));
  // Server entity APK: maintenance hanya harga berubah (edit
  // non-harga lolos). Audit42: web lebih kuat, SEMUA field uang
  // paket (promo/prorata/PPN/USO/status/router) wajib
  // confirm+maintenance lewat guardMoneyChange42.
  const capi = read('routes/customerAPI.js');
  assert.ok(capi.includes('if (pkgDec35.priceChanged)'));
  const adm42 = read('routes/adminPortal.js');
  assert.ok(adm42.includes("guardMoneyChange42(req, 'field uang paket', changes42)"));
});

test('6 broadcast pause/resume/stop cocok UI + status jujur', () => {
  const adm = read('routes/adminPortal.js');
  assert.ok(adm.includes('function broadcastStatusPayload()'));
  assert.ok(adm.includes('waGuardPaused'));
  assert.ok(adm.includes('remaining: Math.max(0, total - sent - failed - skipped)')); // Audit38
  assert.ok(adm.includes("state: st.active ? (st.stopped ? 'stopping'"));
  assert.ok(adm.includes('waGuardPaused: broadcastStatusPayload().waGuardPaused'));
  // Pause tetap wajib confirm; resume/stop membaca body JSON UI.
  const pauseSeg = adm.slice(adm.indexOf("broadcast-pause'"),
    adm.indexOf("broadcast-pause'") + 1400);
  assert.ok(pauseSeg.includes('confirm_money_settings'));
  assert.ok(pauseSeg.includes('alreadyPaused'));
  // Audit36 integrasi: pause saat stopping ditolak jujur.
  assert.ok(pauseSeg.includes('sedang berhenti; tidak bisa dijeda'));
  assert.ok(adm.includes("broadcast-resume', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.json()"));
  assert.ok(adm.includes("broadcast-stop', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.json()"));
  assert.ok(adm.includes('sudah diminta berhenti; tidak bisa dilanjutkan'));
  assert.ok(adm.includes('Permintaan henti diterima'));
  assert.ok(adm.includes('status: broadcastStatusPayload()'));
  const ui = read('views/admin/broadcast.ejs');
  assert.ok(ui.includes('confirm_money_settings: 1'));
  assert.ok(ui.includes('status.waGuardPaused') ||
            ui.includes('waGuardPaused'));
});

test('7 guard maintenance jalur mutasi uang seller/teknisi/kolektor/kas; non-uang tidak diblokir', () => {
  const db = freshDb(); M35.ensureSchema35(db);
  M34.beginMaintenance(db, { reason: 'restore database', actor: 'Admin' });
  assert.throws(() => M35.assertMoneyMutationAllowed(db, 'tes'),
    /pemeliharaan/);
  // Stok: barang nyata ditolak, deklarasi tanpa bahan tidak.
  db.prepare("INSERT INTO technicians (id,name) VALUES (1,'Teknisi Tes')").run();
  const stock = require('../services/techStockReportService')._withDb(db);
  assert.throws(() => stock.create({
    technicianId: 1, technicianName: 'Teknisi Tes',
    usageStatus: 'used', requirePhoto: false,
    note: 'pasang modem pelanggan', source: 'tes-integrasi',
    items: [{ itemId: 1, quantity: 1 }] }), /pemeliharaan/);
  const none = stock.create({
    technicianId: 1, technicianName: 'Teknisi Tes',
    usageStatus: 'none', requirePhoto: false,
    noMaterialReason: 'hanya setting ulang modem, tidak ada barang diganti',
    note: 'setting ulang', source: 'tes-integrasi', items: [] });
  assert.ok(none && (none.id || none.report_id || none.duplicate !== undefined),
    'deklarasi tanpa bahan tetap jalan saat maintenance');
  // Wiring route/service satu per satu.
  const checks = [
    ['routes/agentPortal.js', "assertNotMaintenance(db, 'pembuatan topup seller')"],
    ['services/agentService.js', "assertNotMaintenance(db, 'pembayaran tagihan seller')"],
    ['services/agentService.js', "assertNotMaintenance(db, 'penjualan voucher seller')"],
    ['routes/collectorPortal.js', "assertNotMaintenance(db, 'pembayaran kolektor')"],
    ['routes/techPortal.js', "assertNotMaintenance(db, 'pendaftaran pelanggan baru')"],
    ['routes/financePortal.js', "assertNotMaintenance(db, 'pencatatan pengeluaran')"],
    ['routes/financePortal.js', "assertNotMaintenance(db, 'pencatatan kas masuk')"],
    ['routes/customerAPI.js', "assertNotMaintenance(db, 'pembuatan topup seller')"],
    ['routes/customerAPI.js', "assertNotMaintenance(db, 'pembuatan topup pelanggan')"],
    ['routes/customerAPI.js', "assertNotMaintenance(db, 'pembayaran kolektor')"],
    ['routes/customerAPI.js', "assertNotMaintenance(db, 'pencatatan pengeluaran')"],
    ['routes/customerAPI.js', "assertNotMaintenance(db, 'pencatatan kas masuk')"],
    ['services/techStockReportService.js', "assertNotMaintenance(db, 'laporan pemakaian stok teknisi')"],
    ['services/techStockHoldingService.js', "assertNotMaintenance(db, 'serah terima stok teknisi')"],
    ['routes/customerPortal.js', "assertNotMaintenance(db, 'pembelian voucher publik')"],
    ['routes/customerPortal.js', "assertNotMaintenance(db, 'pembuatan topup pelanggan')"],
    ['services/payrollService.js', "assertNotMaintenance(db, 'pembayaran gaji')"],
    ['services/payrollService.js', "assertNotMaintenance(db, 'pembayaran gaji massal')"],
  ];
  for (const [file, needle] of checks) {
    assert.ok(read(file).includes(needle), file + ' ' + needle);
  }
  // Non-uang tidak ikut diblokir: tiket/absen/SSID.
  assert.ok(!read('routes/techPortal.js')
    .includes("tickets/:id/take', requireTechSession, (req, res) => {\n    require('../services/moneyAudit34Service')"));
  // Audit40 #4: kategori pengeluaran kini ikut ditahan
  // maintenance (mengubah klasifikasi laporan uang).
  const fin = read('routes/financePortal.js');
  const catSeg = fin.slice(fin.indexOf("router.post('/expense-categories'"),
    fin.indexOf("router.post('/expenses'"));
  assert.ok(catSeg.includes('assertNotMaintenance'),
    'kategori pengeluaran ditahan maintenance (Audit40)');
});

test('8 klaim Telegram error validasi melepas; ambigu tetap processing', () => {
  const db = freshDb(); M35.ensureSchema35(db);
  assert.equal(M35.telegramErrorOutcome(
    Object.assign(new Error('Profil tidak ditemukan'),
      { definiteNoEffect: true })), 'no_effect');
  assert.equal(M35.telegramErrorOutcome(
    new Error('Kode voucher manual wajib 6-16 karakter')), 'no_effect');
  assert.equal(M35.telegramErrorOutcome(
    Object.assign(new Error('Sistem sedang pemeliharaan'),
      { maintenance: true })), 'no_effect');
  assert.equal(M35.telegramErrorOutcome(
    new Error('socket hang up MikroTik')), 'uncertain');
  const c1 = M35.claimTelegramAction(db,
    { callbackId: 'cb-int-1', command: 'vouch_gen' });
  assert.equal(c1.claimed, true);
  M35.finishTelegramAction(db, c1.key,
    M35.telegramErrorOutcome(new Error('Profil tidak ditemukan')));
  const c2 = M35.claimTelegramAction(db,
    { callbackId: 'cb-int-1', command: 'vouch_gen' });
  assert.equal(c2.claimed, true, 'retry sesudah validasi gagal jalan');
  M35.finishTelegramAction(db, c2.key,
    M35.telegramErrorOutcome(new Error('timeout MikroTik')));
  const c3 = M35.claimTelegramAction(db,
    { callbackId: 'cb-int-1', command: 'vouch_gen' });
  assert.equal(c3.claimed, false, 'ambigu tidak bisa dobel');
  const bot = read('services/telegramBot.js');
  assert.ok(bot.includes('telegramFinishError(tgKey35, e)'));
  assert.equal((bot.match(/telegramFinishError\(tgKey35, e\)/g) || []).length >= 4,
    true, 'vouch/vcr/generate/topup semua melepas klaim validasi');
});

test('8b idempotency pasang baru: gagal create reset, retry isi sama jalan, isi beda konflik', () => {
  const db = freshDb();
  const store = policy.createDbIdempotencyStore(db);
  const scope = 'tech-customer-create:1:kunci-tes';
  assert.equal(store.claim(scope, 'isi-A').state, 'new');
  store.beginEffect(scope);
  // Create gagal terbukti tanpa efek -> reset, fingerprint tetap.
  assert.equal(store.resetProvenNoEffect(scope,
    'INSERT pelanggan transaksi rollback'), true);
  assert.equal(store.claim(scope, 'isi-B').state, 'conflict',
    'isi beda tetap konflik sesudah reset');
  assert.equal(store.claim(scope, 'isi-A').state, 'new',
    'retry kunci+isi sama jalan lagi');
  store.beginEffect(scope);
  store.complete(scope, { success: true, customerId: 9 });
  const done = store.claim(scope, 'isi-A');
  assert.equal(done.state, 'done');
  assert.equal(done.result.customerId, 9);
  assert.equal(store.claim(scope, 'isi-B').state, 'conflict');
  assert.equal(store.resetProvenNoEffect(scope, 'tidak boleh'), false,
    'done tidak pernah di-reset');
  // Store memori paritas.
  const mem = policy.createIdempotencyStore();
  assert.equal(mem.claim('k1', 'A').state, 'new');
  mem.beginEffect('k1');
  assert.equal(mem.resetProvenNoEffect('k1', 'rollback'), true);
  assert.equal(mem.claim('k1', 'B').state, 'conflict');
  assert.equal(mem.claim('k1', 'A').state, 'new');
  // Wiring route pasang baru teknisi + admin.
  const capi = read('routes/customerAPI.js');
  assert.equal((capi.match(/resetProvenNoEffect\(/g) || []).length >= 2, true);
  assert.ok(capi.includes('create pelanggan transaksi rollback'));
  assert.ok(capi.includes('INSERT pelanggan satu statement gagal'));
});
