'use strict';
/* Fixture + statis audit putaran 12 kelompok uang/server.
   Lokal saja: tidak menyentuh DB/server/data asli. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const money = require('../utils/moneyRolePolicy');
const codes = require('../utils/voucherBatchCodes');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const backup = require('../services/backupService');

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed++;
    console.log('ok -', name);
  });
}
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

(async () => {
  // ── Guard markAsPaid (logika murni invoicePayableGuard) ──
  await check('guard: unpaid nominal sah lolos', () => {
    const r = money.invoicePayableGuard(
      { status: 'unpaid', amount: 50000, customer_id: 7 },
      { expectedCustomerId: 7, expectedAmount: 50000 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.amount, 50000);
  });
  await check('guard: paid/lunas alreadyPaid', () => {
    for (const st of ['paid', 'lunas', ' PAID ']) {
      const r = money.invoicePayableGuard({ status: st, amount: 50000 });
      assert.strictEqual(r.ok, false); assert.strictEqual(r.alreadyPaid, true);
    }
  });
  await check('guard: status asing/kosong ditolak', () => {
    for (const st of ['', null, 'pending', 'cancelled']) {
      const r = money.invoicePayableGuard({ status: st, amount: 50000 });
      assert.strictEqual(r.ok, false); assert.strictEqual(r.alreadyPaid, false);
    }
  });
  await check('guard: nominal 0/desimal/negatif ditolak', () => {
    for (const amount of [0, -1, 10.5, '50.000,00', null]) {
      assert.strictEqual(
        money.invoicePayableGuard({ status: 'unpaid', amount }).ok, false);
    }
  });
  await check('guard: customer/nominal mismatch ditolak', () => {
    assert.strictEqual(money.invoicePayableGuard(
      { status: 'unpaid', amount: 50000, customer_id: 7 },
      { expectedCustomerId: 8 }).ok, false);
    assert.strictEqual(money.invoicePayableGuard(
      { status: 'unpaid', amount: 50000, customer_id: 7 },
      { expectedAmount: 60000 }).ok, false);
  });

  // ── Idempotency transisi ──
  await check('idem memori: uncertain tidak takeover, settleProven menutup', () => {
    const store = money.createIdempotencyStore();
    assert.strictEqual(store.claim('k1', 'fp').state, 'new');
    store.beginEffect('k1');
    assert.strictEqual(store.claim('k1', 'fp').state, 'pending');
    store.release('k1', { force: true }); // force tidak melepas uncertain
    assert.strictEqual(store.claim('k1', 'fp').state, 'pending');
    store.settleProven('k1', { alreadyPaid: true });
    const done = store.claim('k1', 'fp');
    assert.strictEqual(done.state, 'done');
    assert.strictEqual(done.result.alreadyPaid, true);
  });
  await check('idem memori: releaseProvenNoEffect wajib proof', () => {
    const store = money.createIdempotencyStore();
    store.claim('k2', 'fp'); store.beginEffect('k2');
    assert.strictEqual(store.releaseProvenNoEffect('k2', ''), false);
    assert.strictEqual(store.claim('k2', 'fp').state, 'pending');
    assert.strictEqual(
      store.releaseProvenNoEffect('k2', 'guard atomik changes=0'), true);
    assert.strictEqual(store.claim('k2', 'fp').state, 'new');
  });
  await check('idem memori: resolveUncertain wajib actor/proof', () => {
    const store = money.createIdempotencyStore();
    store.claim('k3', 'fp'); store.beginEffect('k3');
    assert.strictEqual(store.resolveUncertain('k3',
      { action: 'release_no_effect', proof: 'terbukti tidak ada efek' }).ok, false);
    assert.strictEqual(store.resolveUncertain('k3',
      { action: 'release_no_effect', actor: 'admin' }).ok, false);
    assert.strictEqual(store.resolveUncertain('k3',
      { action: 'release_no_effect', actor: 'admin',
        proof: 'cek riwayat: tidak ada efek' }).ok, true);
    store.claim('k4', 'fp'); store.beginEffect('k4');
    const done = store.resolveUncertain('k4',
      { action: 'complete', actor: 'admin', result: { pendingApproval: true } });
    assert.strictEqual(done.ok, true);
    assert.strictEqual(store.claim('k4', 'fp').result.pendingApproval, true);
    assert.strictEqual(store.claim('k4', 'fp').result.resolvedManuallyBy, 'admin');
  });
  await check('idem memori: listUncertain + pruneDone', async () => {
    const store = money.createIdempotencyStore();
    store.claim('u1', 'fp'); store.beginEffect('u1');
    store.claim('d1', 'fp'); store.complete('d1', { ok: true });
    assert.strictEqual(store.listUncertain({ olderThanMs: 0 }).length, 1);
    assert.strictEqual(store.pruneDone(60000), 0);
    await new Promise(r => setTimeout(r, 3));
    assert.strictEqual(store.pruneDone(0), 1);
  });
  await check('idem DB :memory: transisi sama', () => {
    let Database;
    try { Database = require('better-sqlite3'); } catch (_) { return; }
    const db = new Database(':memory:');
    const store = money.createDbIdempotencyStore(db);
    assert.strictEqual(store.claim('db1', 'fp').state, 'new');
    store.beginEffect('db1');
    assert.strictEqual(store.claim('db1', 'fp').state, 'pending');
    store.release('db1', { force: true });
    assert.strictEqual(store.listUncertain({ olderThanMs: 0 }).length, 1);
    store.settleProven('db1', { alreadyPaid: true });
    assert.strictEqual(store.claim('db1', 'fp').result.alreadyPaid, true);
    store.claim('db2', 'fp'); store.beginEffect('db2');
    assert.strictEqual(store.releaseProvenNoEffect('db2', ''), false);
    assert.strictEqual(store.releaseProvenNoEffect('db2', 'rollback terbukti'), true);
    db.close();
  });

  // ── Masking nomor ──
  await check('masking: +62/spasi/strip sama dengan 08', () => {
    const a = money.maskPhoneNormalized('+62 812-3456-7890');
    const b = money.maskPhoneNormalized('081234567890');
    const c = money.maskPhoneNormalized('62812.3456.7890');
    assert.strictEqual(a, b); assert.strictEqual(a, c);
    assert.strictEqual(a, '0812•••890');
    assert.ok(!a.includes('3456'));
  });

  // ── Kode voucher crypto/minimum ──
  await check('kode voucher: panjang tepat + charset + digit pertama bukan 0', () => {
    for (let i = 0; i < 50; i++) {
      const n = codes.generateVoucherCode(8, 'numbers');
      assert.match(n, /^[1-9]\d{7}$/);
      assert.match(codes.generateVoucherCode(6, 'alphanumeric_lower'), /^[a-z0-9]{6}$/);
    }
  });
  await check('kode voucher: inti minimum kasir', () => {
    assert.strictEqual(codes.minRandomCore('numbers'), 6);
    assert.strictEqual(codes.minRandomCore('mixed'), 5);
    assert.throws(() => codes.resolveVoucherCodeOptions({},
      { prefix: '12', code_length: 7, charset: 'numbers' },
      { strongCore: true }), /terlalu pendek/);
    const ok = codes.resolveVoucherCodeOptions({},
      { prefix: '1', code_length: 8, charset: 'numbers' },
      { strongCore: true });
    assert.strictEqual(ok.coreLength, 7);
  });
  await check('statis: generator voucher/agent tanpa Math.random', () => {
    assert.ok(!read('utils/voucherBatchCodes.js').includes('Math.random'));
    assert.ok(read('utils/voucherBatchCodes.js').includes('crypto.randomInt'));
  });

  // ── Dedupe bulk + meta ──
  await check('dedupePositiveIds membuang dobel/nol/negatif/desimal/teks', () => {
    assert.deepStrictEqual(
      money.dedupePositiveIds([3, '3', 0, -2, 4.5, 'x', 5, null, 5]),
      [3, 5]);
  });
  await check('paginationMeta kontrak persis', () => {
    assert.deepStrictEqual(money.paginationMeta(123, 50),
      { total: 123, returned: 50, truncated: true });
    assert.deepStrictEqual(money.paginationMeta(10, 10),
      { total: 10, returned: 10, truncated: false });
  });

  // ── Hash password admin ──
  await check('password: legacy migrasi + scrypt verifikasi', () => {
    const legacy = money.verifyPasswordStored('rahasia-lama', 'rahasia-lama');
    assert.strictEqual(legacy.ok, true);
    assert.strictEqual(legacy.needsMigration, true);
    const hash = money.hashPasswordScrypt('rahasia-lama');
    assert.ok(money.isHashedPassword(hash));
    assert.strictEqual(money.verifyPasswordStored(hash, 'rahasia-lama').ok, true);
    assert.strictEqual(money.verifyPasswordStored(hash, 'salah').ok, false);
    assert.strictEqual(
      money.verifyPasswordStored(hash, 'rahasia-lama').needsMigration, false);
  });

  // ── Hapus batch voucher mock MikroTik ──
  function mockMikrotik(users) {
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
  await check('batch delete: comment cocok terhapus, dobel internal dedupe', async () => {
    const mt = mockMikrotik([
      { id: '1', name: '111', profile: '7-Jam', comment: 'vc-1-owner 7h' },
      { id: '2', name: '222', profile: '7-Jam', comment: 'vc-1-owner 7h' }
    ]);
    const r = await deleteVoucherBatchUsers({
      batch: { profile_name: '7-Jam', router_id: 2 },
      vouchers: [
        { code: '111', comment: 'vc-1-owner 7h' },
        { code: '111', comment: 'vc-1-owner 7h' },
        { code: '222', comment: 'vc-1-owner 7h' }
      ],
      routerId: 2, mikrotik: mt
    });
    assert.strictEqual(r.deleted, 2); assert.strictEqual(mt.state.length, 0);
  });
  await check('batch delete: comment beda/kosong tidak dihapus', async () => {
    const mt = mockMikrotik([
      { id: '1', name: '111', profile: '7-Jam', comment: 'milik-orang-lain' },
      { id: '2', name: '222', profile: '7-Jam', comment: '' }
    ]);
    await assert.rejects(() => deleteVoucherBatchUsers({
      batch: { profile_name: '7-Jam', router_id: 2 },
      vouchers: [
        { code: '111', comment: 'vc-1-owner 7h' },
        { code: '222', comment: 'vc-1-owner 7h' }
      ],
      routerId: 2, mikrotik: mt
    }), /belum dihapus/);
    assert.strictEqual(mt.state.length, 2);
  });
  await check('batch delete: router mismatch berhenti', async () => {
    const mt = mockMikrotik([]);
    await assert.rejects(() => deleteVoucherBatchUsers({
      batch: { profile_name: '7-Jam', router_id: 2 },
      vouchers: [{ code: '111', comment: 'x' }],
      routerId: 3, mikrotik: mt
    }), /router lain/);
  });

  // ── Restore settings allowlist ──
  await check('restore: field terlindungi/sensitif/asing tidak diambil', () => {
    const current = { company_header: 'Lama', admin_username: 'admin',
      public_base_url: 'https://lama', server_port: 3001,
      qris_static_payload: 'payload-aktif', tripay_api_key: 'kunci-aktif' };
    const merged = backup.mergeRestoredSettings(current, {
      company_header: 'Baru', footer_info: 'Baru', admin_username: 'penyerang',
      public_base_url: 'https://jahat', app_url: 'https://jahat',
      server_port: 9999, cookie_secure: false, trust_proxy: true,
      qris_static_qr_url: 'https://jahat/qr.png',
      default_gateway: 'tripay', tripay_merchant_code: 'jahat',
      qris_static_payload: 'payload-jahat', kunci_asing_xyz: 1
    });
    assert.strictEqual(merged.ok, true);
    // Identitas perusahaan kini terlindungi dari file restore
    // (lebih kuat dari tes lama): nama aktif dipertahankan,
    // field aman footer_info tetap bisa dipulihkan.
    assert.strictEqual(merged.settings.company_header, 'Lama');
    assert.ok(merged.droppedProtected.includes('company_header'));
    assert.strictEqual(merged.settings.footer_info, 'Baru');
    assert.strictEqual(merged.settings.admin_username, 'admin');
    assert.strictEqual(merged.settings.public_base_url, 'https://lama');
    assert.strictEqual(merged.settings.server_port, 3001);
    assert.strictEqual(merged.settings.qris_static_payload, 'payload-aktif');
    assert.ok(!('app_url' in merged.settings));
    assert.ok(!('kunci_asing_xyz' in merged.settings));
    assert.ok(merged.droppedProtected.includes('admin_username'));
    assert.ok(merged.droppedUnknown.includes('kunci_asing_xyz'));
  });

  // ── Statis permukaan ──
  await check('statis: kolektor print/PDF guard paid/lunas', () => {
    const portal = read('routes/collectorPortal.js');
    const view = read('views/collector/print_thermal.ejs');
    assert.ok(portal.includes('BELUM LUNAS'));
    assert.ok(view.includes('BELUM LUNAS'));
  });
  await check('statis: approval web+API satu service atomik', () => {
    assert.ok(read('routes/adminPortal.js')
      .includes('billingSvc.approveCollectorPaymentRequest'));
    assert.ok(read('routes/customerAPI.js')
      .includes('approveCollectorPaymentRequest'));
  });
  await check('statis: pay-bulk dedupe + WA hanya berubah', () => {
    const admin = read('routes/adminPortal.js');
    assert.ok(admin.includes('moneyPolicy.dedupePositiveIds'));
    assert.ok(admin.includes('result.changes === 1'));
    assert.ok(admin.includes('failedIds'));
  });
  await check('statis: settings allowlist + restore sensitif', () => {
    const admin = read('routes/adminPortal.js');
    assert.ok(admin.includes('SETTINGS_FORM_ALLOWLIST'));
    assert.ok(admin.includes('classifyBackupFile(fileName)'));
    assert.ok(read('services/backupService.js').includes('RESTORE_PROTECTED_KEYS'));
  });
  await check('statis: cek publik POST saja + masking normalisasi', () => {
    const api = read('routes/customerAPI.js');
    assert.ok(api.includes("router.get('/public-check-bill'"));
    assert.ok(api.includes('USE_POST'));
    assert.ok(api.includes('maskPhoneNormalized(cust.phone)'));
  });
  await check('statis: tidak ada release force di berkas uang milik sendiri', () => {
    for (const rel of ['routes/customerAPI.js', 'routes/adminPortal.js',
      'routes/agentPortal.js', 'routes/collectorPortal.js',
      'routes/financePortal.js']) {
      assert.ok(!/release\([^)]*force\s*:\s*true/.test(read(rel)), rel);
    }
  });
  await check('statis: Android antrean persisten/backoff/dedupe stabil', () => {
    const kt = read('android-app/app/src/main/java/net/gobes/billing/service/PaymentNotificationListenerService.kt');
    assert.ok(kt.includes('payment_listener_queue_'));
    assert.ok(kt.includes('backoffMs'));
    assert.ok(kt.includes('enqueuePayment'));
    assert.ok(!kt.includes('sbn.postTime + "|" + contentHash'));
    assert.ok(kt.includes('MONITOR SEMUA AKTIF'));
  });
  await check('statis: ServerConfig QR pertama + token server berubah', () => {
    const cfg = read('android-app/app/src/main/java/net/gobes/billing/ui/server/ServerConfigActivity.kt');
    assert.ok(cfg.includes('Periksa Server dari QR'));
    assert.ok(cfg.includes('Host: $host'));
    const session = read('android-app/app/src/main/java/net/gobes/billing/data/pref/SessionManager.kt');
    assert.ok(session.includes('val serverChanged = previousBase != sanitizedBase'));
  });
  await check('statis: update APK batas ukuran + versionName arsip', () => {
    const side = read('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt');
    assert.ok(side.includes('MAX_APK_BYTES'));
    assert.ok(side.includes('archive.versionName == expectedVersionName'));
  });
  await check('statis: AdminVouchers kirim batch/router/idempotency', () => {
    const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
    assert.ok(kt.includes('put("batchId", batchId)'));
    assert.ok(kt.includes('put("routerId", routerId)'));
    assert.ok(kt.includes('put("idempotency_key", idempotencyKey)'));
  });
  await check('statis: meta pagination di endpoint daftar utama', () => {
    const api = read('routes/customerAPI.js');
    const admin = read('routes/adminPortal.js');
    assert.ok((api.match(/paginationMeta/g) || []).length >= 5);
    assert.ok((admin.match(/paginationMeta/g) || []).length >= 3);
  });

  console.log(`\n${passed} tes lulus, 0 gagal (lokal saja).`);
})().catch((e) => {
  console.error('GAGAL:', e && e.stack || e);
  process.exit(1);
});
