'use strict';
/* Slice B voucher yatim 2026-12-29:
   - scheduler monitor Mikhmon yatim dibersihkan saat hapus batch
     dan sebelum kode sama dibuat ulang (user belum ada saja);
   - owner record Mikhmon semua varian kapital digabung dedupe;
   - klaim idempotency pending kedaluwarsa diambil alih aman,
     uncertain/done tidak mendobelkan batch;
   - router PPPoE/unknown ditolak jujur web+API tanpa memindah
     catatan, legacy tanpa router hanya ke Voucher utama bila
     belum ada voucher jadi.
   Fixture lokal; tanpa MikroTik/pembayaran/live.
   Jalankan: node --test tests/voucher-batch-yatim-20261229.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const worker = require('../utils/voucherBatchWorker');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const { hasBatchOwnershipEvidence } = require('../utils/voucherBatchSync');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

function mkdb({ routerId = 2, vouchers = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  try { db.function('NOW_LOCAL', () => '2026-12-29 21:00:00'); } catch (_) {}
  db.exec(`
    CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INT,
      profile_name TEXT, qty_total INT, qty_created INT, qty_failed INT,
      price INT, validity TEXT, prefix TEXT, code_length INT, status TEXT,
      created_by TEXT, mode TEXT, charset TEXT, created_at TEXT,
      updated_at TEXT);
    CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INT,
      router_id INT, code TEXT, password TEXT, profile_name TEXT,
      comment TEXT, status TEXT, used_at TEXT);`);
  db.prepare(`INSERT INTO voucher_batches VALUES
    (1, ?, '7-Jam', ?, 0, 0, 2500, '7h', '', 8, 'creating',
     'admin', 'voucher', 'alphanumeric', '2026-12-29 10:00:00', '')`)
    .run(routerId, vouchers.length);
  const ins = db.prepare('INSERT INTO vouchers VALUES (?,?,?,?,?,?,?,?,?)');
  vouchers.forEach((v, i) => ins.run(i + 1, 1,
    v.routerId !== undefined ? v.routerId : routerId,
    v.code, v.password || v.code, '7-Jam',
    v.comment || 'vc-1-12.29.26-admin 7h',
    v.status || 'pending', v.used_at || null));
  return db;
}
const batchRow = (db) =>
  db.prepare('SELECT * FROM voucher_batches WHERE id = 1').get();
const voucherRows = (db) =>
  db.prepare('SELECT * FROM vouchers ORDER BY id').all();

function extractFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `fungsi ${name} ada`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) {
      const code = source.slice(start, i + 1);
      return vm.runInNewContext(`${code}; ${name};`);
    }
  }
  throw new Error(`fungsi ${name} tidak utuh`);
}

test('owner Mikhmon: semua varian kapital, bukan berhenti varian pertama',
  () => {
    const svc = read('services/mikrotikService.js');
    const variants = extractFn(svc, 'mikhmonOwnerVariants')('dec2026');
    assert.equal(variants.length, 8);
    assert.equal(new Set(variants).size, 8);
    for (const v of ['dec2026', 'Dec2026', 'DEC2026', 'dEc2026']) {
      assert.ok(variants.includes(v), `varian ${v} ditanya`);
    }
    assert.deepEqual(
      [...extractFn(svc, 'mikhmonOwnerVariants')(' DEC2026 ')],
      [...variants]);
    // Loop query menanya semua varian + dedupe + gagal = tidak lengkap.
    const seg = svc.slice(svc.indexOf('async function getMikhmonReportScripts'),
      svc.indexOf('function isMonitorScheduler'));
    assert.match(seg, /mikhmonOwnerVariants\(owner\)/);
    assert.doesNotMatch(seg, /rowsBeforeOwner|mikhmonOwnerVariantMemory/);
    assert.match(seg, /owner \|\| ''\)\.trim\(\)\.toLowerCase\(\)/);
    assert.match(seg, /failedQueries > 0 && lastQueryError/);
  });

test('scheduler monitor: kriteria nama+comment Monitor Profile', () => {
  const svc = read('services/mikrotikService.js');
  const isMonitor = extractFn(svc, 'isMonitorScheduler');
  assert.equal(isMonitor(
    { name: 'abc123', comment: 'Monitor Profile 7-Jam' }, 'abc123'), true);
  assert.equal(isMonitor(
    { name: 'abc123', comment: 'monitor profile 7-Jam' }, 'abc123'), true);
  assert.equal(isMonitor(
    { name: 'abc123', comment: 'backup harian' }, 'abc123'), false);
  assert.equal(isMonitor(
    { name: 'lain', comment: 'Monitor Profile 7-Jam' }, 'abc123'), false);
  // Service: hapus scheduler terverifikasi baca ulang, bersih basi
  // hanya bila user belum ada, hapus user ikut scheduler-nya.
  assert.match(svc, /menu\('\/system\/scheduler'\)/);
  assert.match(svc, /async function cleanStaleVoucherScheduler/);
  assert.match(svc, /userExists: true/);
  assert.match(svc, /deleteMonitorSchedulersOnConn\(conn, userName\)/);
  assert.match(svc, /deleteVoucherMonitorSchedulersForNames,/);
  assert.match(svc, /cleanStaleVoucherScheduler,/);
});

test('hapus batch: scheduler kode terhapus+sudah hilang ikut bersih',
  async () => {
    const batch = { id: 1, profile_name: '7-Jam', router_id: 2 };
    const vouchers = [
      { code: 'aaa111', password: 'aaa111', status: 'used',
        used_at: '2026-12-29 11:00:00',
        comment: 'vc-1-12.29.26-admin 7h' },
      { code: 'bbb222', password: 'bbb222', status: 'created',
        comment: 'vc-1-12.29.26-admin 7h' },
    ];
    let users = [{ id: '*1', name: 'aaa111', password: 'aaa111',
      profile: '7-Jam', comment: 'dec/29/2026 18:00:00' }];
    const schedulerCalls = [];
    const mikrotik = {
      getHotspotUsers: async (routerId) => {
        assert.equal(routerId, 2, 'router batch, bukan router lain');
        return users;
      },
      deleteHotspotUser: async (id) => {
        users = users.filter(u => u.id !== id);
      },
      deleteVoucherMonitorSchedulersForNames: async (codes, routerId) => {
        schedulerCalls.push({ codes, routerId });
        return { checked: codes.length, found: 2, deleted: 2,
          verifiedMissing: codes.length, remaining: [],
          skippedNonMonitor: [], failures: [] };
      },
    };
    const r = await deleteVoucherBatchUsers({
      batch, vouchers, routerId: 2, mikrotik, confirmUsed: true });
    assert.deepEqual(schedulerCalls,
      [{ codes: ['aaa111', 'bbb222'], routerId: 2 }]);
    assert.equal(r.deleted, 1);
    assert.equal(r.alreadyMissing, 1);
    assert.equal(r.schedulerDeleted, 2);
    assert.equal(r.schedulerVerified, true);
  });

test('hapus batch: scheduler gagal/bukan monitor = belum bersih',
  async () => {
    const batch = { id: 1, profile_name: '7-Jam', router_id: 2 };
    const vouchers = [{ code: 'aaa111', password: 'aaa111',
      status: 'created', comment: 'vc-1-12.29.26-admin 7h' }];
    const mk = (sched) => ({
      getHotspotUsers: async () => [],
      deleteHotspotUser: async () => {},
      deleteVoucherMonitorSchedulersForNames: async () => sched,
    });
    await assert.rejects(
      deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
        mikrotik: mk({ checked: 1, found: 1, deleted: 0,
          verifiedMissing: 0, remaining: ['aaa111'],
          skippedNonMonitor: [], failures: [] }) }),
      (e) => e.code === 'VOUCHER_BATCH_DELETE_INCOMPLETE' &&
        /scheduler monitor masih ada/.test(e.message) &&
        e.details.schedulerVerified === false);
    await assert.rejects(
      deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
        mikrotik: mk({ checked: 1, found: 0, deleted: 0,
          verifiedMissing: 1, remaining: [],
          skippedNonMonitor: ['aaa111'], failures: [] }) }),
      /bukan scheduler monitor/);
    // Tanpa fungsi scheduler: dinyatakan belum terverifikasi.
    const r = await deleteVoucherBatchUsers({ batch, vouchers,
      routerId: 2, mikrotik: {
        getHotspotUsers: async () => [],
        deleteHotspotUser: async () => {},
      } });
    assert.equal(r.schedulerVerified, false);
    assert.equal(r.scheduler.unavailable, true);
  });

test('hapus batch: user asing dibiarkan, scheduler-nya tidak disentuh',
  async () => {
    const batch = { id: 1, profile_name: '7-Jam', router_id: 2 };
    const vouchers = [
      { code: 'asing1', password: 'asing1', status: 'created',
        comment: 'vc-1-12.29.26-admin 7h' },
      { code: 'hilang1', password: 'hilang1', status: 'created',
        comment: 'vc-1-12.29.26-admin 7h' },
    ];
    const users = [{ id: '*9', name: 'asing1', password: 'asing1',
      profile: '7-Jam', comment: 'vc-99-12.29.26-Lain 7h' }];
    const schedulerCalls = [];
    const r = await deleteVoucherBatchUsers({
      batch, vouchers, routerId: 2, confirmSkipForeign: true,
      mikrotik: {
        getHotspotUsers: async () => users,
        deleteHotspotUser: async () => { throw new Error('tidak boleh'); },
        deleteVoucherMonitorSchedulersForNames: async (codes) => {
          schedulerCalls.push(codes);
          return { checked: codes.length, found: 1, deleted: 1,
            verifiedMissing: codes.length, remaining: [],
            skippedNonMonitor: [], failures: [] };
        },
      } });
    assert.deepEqual(schedulerCalls, [['hilang1']]);
    assert.equal(r.skippedForeignCount, 1);
    assert.equal(r.schedulerVerified, true);
  });

test('worker: scheduler basi dibersihkan sebelum kode sama dibuat ulang',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ vouchers: [{ code: 'sama1234' }] });
    const events = [];
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      cleanStaleScheduler: async (code, routerId) => {
        events.push(`clean:${code}:${routerId}`);
        return { userExists: false, found: 1, deleted: 1,
          verifiedMissing: 1, remaining: [], skippedNonMonitor: [] };
      },
      addHotspotUser: async (u, routerId) => {
        events.push(`add:${u.name}:${routerId}`);
      },
    });
    assert.deepEqual(events, ['clean:sama1234:2', 'add:sama1234:2']);
    assert.equal(out.created, 1);
    assert.equal(voucherRows(db)[0].status, 'created');
  });

test('worker: user masih ada scheduler tidak disentuh, kode regenerasi',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ vouchers: [{ code: 'lama1234' }] });
    const cleanCalls = [];
    let adds = 0;
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      makeCode: () => ({ userCode: 'baru1234', passCode: 'baru1234' }),
      cleanStaleScheduler: async (code) => {
        cleanCalls.push(code);
        return code === 'lama1234'
          ? { userExists: true, found: 0, deleted: 0,
              remaining: [], skippedNonMonitor: [] }
          : { userExists: false, found: 0, deleted: 0,
              remaining: [], skippedNonMonitor: [] };
      },
      addHotspotUser: async (u) => {
        adds++;
        if (u.name === 'lama1234') {
          throw new Error('already have user with such name');
        }
      },
      findHotspotUser: async () => ({
        name: 'lama1234', profile: '7-Jam', password: 'lama1234',
        comment: 'vc-99-12.29.26-Lain 7h' }),
    });
    assert.deepEqual(cleanCalls, ['lama1234', 'baru1234']);
    assert.equal(adds, 2);
    assert.equal(out.created, 1);
    assert.equal(voucherRows(db)[0].code, 'baru1234');
  });

test('worker: scheduler bukan monitor bernama kode -> kode regenerasi',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ vouchers: [{ code: 'tabrak12' }] });
    const added = [];
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      makeCode: () => ({ userCode: 'aman1234', passCode: 'aman1234' }),
      cleanStaleScheduler: async (code) => ({
        userExists: false, found: 0, deleted: 0, remaining: [],
        skippedNonMonitor: code === 'tabrak12' ? [code] : [] }),
      addHotspotUser: async (u) => { added.push(u.name); },
    });
    assert.deepEqual(added, ['aman1234']);
    assert.equal(out.created, 1);
  });

test('router PPPoE: web resolve menolak, catatan tidak dipindah',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ routerId: 1, vouchers: [{ code: 'pppoe123' }] });
    let adds = 0;
    const guard = new Error('PERINGATAN: tujuan terpilih adalah ' +
      'MikroTik PPPoE (Rumahan), bukan MikroTik Voucher.');
    guard.code = 'VOUCHER_ROUTER_CONFIRM_REQUIRED';
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      resolveRouterId: () => { throw guard; },
      addHotspotUser: async () => { adds++; },
    });
    assert.equal(adds, 0);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'router_guard');
    assert.equal(batchRow(db).router_id, 1, 'tidak pindah Voucher utama');
    assert.equal(voucherRows(db)[0].status, 'failed');
    assert.equal(voucherRows(db)[0].router_id, 1);
  });

test('router PPPoE: API tanpa resolve hasil akhir sama, tanpa retry',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ routerId: 1, vouchers: [{ code: 'pppoe123' }] });
    let adds = 0;
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0, maxTransientRetries: 3,
      addHotspotUser: async () => {
        adds++;
        const e = new Error('PERINGATAN: tujuan terpilih adalah ' +
          'MikroTik PPPoE (Rumahan), bukan MikroTik Voucher.');
        e.code = 'VOUCHER_ROUTER_CONFIRM_REQUIRED';
        throw e;
      },
    });
    assert.equal(adds, 1, 'penolakan penjaga tidak di-retry sesaat');
    assert.equal(out.failed, 1);
    assert.equal(batchRow(db).router_id, 1);
    assert.equal(voucherRows(db)[0].status, 'failed');
    assert.equal(worker.isRouterGuardError(
      Object.assign(new Error('x'), { code: 'VOUCHER_ROUTER_GUARD' })), true);
  });

test('legacy tanpa router, belum ada jadi: diarahkan Voucher utama',
  { skip: !DatabaseSync }, async () => {
    // Jalur web: resolve memberi Voucher utama.
    let db = mkdb({ routerId: null,
      vouchers: [{ code: 'legacy12', routerId: null }] });
    let out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      resolveRouterId: () => 2,
      addHotspotUser: async (u, routerId) => assert.equal(routerId, 2),
    });
    assert.equal(out.created, 1);
    assert.equal(batchRow(db).router_id, 2);
    assert.equal(voucherRows(db)[0].router_id, 2);
    // Jalur API: router efektif dilaporkan addHotspotUser.
    db = mkdb({ routerId: null,
      vouchers: [{ code: 'legacy12', routerId: null }] });
    out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      addHotspotUser: async (u, routerId) => {
        assert.equal(routerId, null);
        return { routerId: 2 };
      },
    });
    assert.equal(out.created, 1);
    assert.equal(batchRow(db).router_id, 2);
    assert.equal(voucherRows(db)[0].router_id, 2);
  });

test('legacy sudah ada voucher jadi: catatan tidak dipindah, sisa ditolak',
  { skip: !DatabaseSync }, async () => {
    const db = mkdb({ routerId: null, vouchers: [
      { code: 'jadi1234', routerId: null, status: 'created' },
      { code: 'sisa1234', routerId: null, status: 'pending' },
    ] });
    let adds = 0;
    const out = await worker.processVoucherBatch({
      db, batchId: 1, retryDelayMs: 0,
      resolveRouterId: () => 2,
      addHotspotUser: async () => { adds++; },
    });
    assert.equal(adds, 0);
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'legacy_router_unknown');
    assert.equal(batchRow(db).router_id, null);
    assert.deepEqual(voucherRows(db).map(v => v.status),
      ['created', 'failed']);
    assert.deepEqual(voucherRows(db).map(v => v.router_id), [null, null]);
  });

test('sync legacy: bukti kepemilikan batch wajib untuk pindah catatan',
  () => {
    const vouchers = [{ id: 1, code: 'abc123',
      comment: 'vc-7-12.29.26-admin 7h' }];
    const actions = [{ id: 1, action: 'seen' }];
    assert.equal(hasBatchOwnershipEvidence(actions, vouchers,
      [{ name: 'abc123', comment: 'vc-7-12.29.26-admin 7h' }], 7), true);
    assert.equal(hasBatchOwnershipEvidence(actions, vouchers,
      [{ name: 'abc123', comment: 'vc-99-12.29.26-Lain 7h' }], 7), false);
    assert.equal(hasBatchOwnershipEvidence(actions, vouchers,
      [{ name: 'abc123', comment: '' }], 7), false);
  });

function fakeIdemStore(row) {
  const state = { row: row ? { ...row } : null, released: 0 };
  return {
    state,
    claim(scope, fingerprint) {
      if (!state.row) {
        state.row = { fingerprint, state: 'pending',
          updated_at: Date.now(), result: null };
        return { state: 'new' };
      }
      if (state.row.fingerprint !== fingerprint) {
        return { state: 'conflict' };
      }
      if (state.row.state === 'done') {
        return { state: 'done', result: state.row.result };
      }
      return { state: 'pending',
        uncertain: state.row.state === 'uncertain' };
    },
    lookup() { return state.row; },
    releaseProvenNoEffect() {
      state.released++;
      state.row = null;
      return true;
    },
  };
}

test('idempotency: pending kedaluwarsa tanpa batch diambil alih', () => {
  const now = Date.now();
  const store = fakeIdemStore({ fingerprint: 'fp', state: 'pending',
    updated_at: now - 16 * 60 * 1000 });
  const claim = worker.claimBatchIdempotency(store, 'web:1', 'fp',
    { activeScopes: new Set(), now });
  assert.equal(claim.state, 'new');
  assert.equal(claim.takeoverExpiredPending, true);
  assert.equal(store.state.released, 1);
});

test('idempotency: pending baru/masih jalan/uncertain tidak diambil alih',
  () => {
    const now = Date.now();
    let store = fakeIdemStore({ fingerprint: 'fp', state: 'pending',
      updated_at: now - 60 * 1000 });
    assert.equal(worker.claimBatchIdempotency(store, 's', 'fp',
      { activeScopes: new Set(), now }).state, 'pending');
    assert.equal(store.state.released, 0);
    store = fakeIdemStore({ fingerprint: 'fp', state: 'pending',
      updated_at: now - 60 * 60 * 1000 });
    assert.equal(worker.claimBatchIdempotency(store, 's', 'fp',
      { activeScopes: new Set(['s']), now }).state, 'pending',
      'request pemilik masih jalan');
    assert.equal(store.state.released, 0);
    // Uncertain: batch mungkin sudah ada, jangan dobel.
    store = fakeIdemStore({ fingerprint: 'fp', state: 'uncertain',
      updated_at: now - 60 * 60 * 1000 });
    const claim = worker.claimBatchIdempotency(store, 's', 'fp',
      { activeScopes: new Set(), now });
    assert.equal(claim.state, 'pending');
    assert.equal(claim.uncertain, true);
    assert.equal(store.state.released, 0);
  });

test('idempotency: done mengembalikan batch lama, isi beda konflik', () => {
  const store = fakeIdemStore({ fingerprint: 'fp', state: 'done',
    updated_at: Date.now() - 60 * 60 * 1000,
    result: { success: true, batchId: 42 } });
  const claim = worker.claimBatchIdempotency(store, 's', 'fp',
    { activeScopes: new Set() });
  assert.equal(claim.state, 'done');
  assert.equal(claim.result.batchId, 42);
  assert.equal(store.state.released, 0);
  assert.equal(worker.claimBatchIdempotency(store, 's', 'beda',
    { activeScopes: new Set() }).state, 'conflict');
});

test('permukaan admin web: wiring scheduler/router/idempotency batch',
  () => {
    const admin = read('routes/adminPortal.js');
    const seg = admin.slice(admin.indexOf('function voucherBatchWorkerOptions'),
      admin.indexOf('// Global locals middleware'));
    assert.match(seg, /cleanStaleVoucherScheduler\(code, routerId\)/);
    assert.match(seg,
      /lockedVoucherRouterId\(batch\.router_id \?\? null\)/);
    assert.doesNotMatch(seg, /lockedVoucherRouterId\(null\)/,
      'guard gagal tidak diam-diam pindah Voucher utama');
    assert.match(admin, /claimBatchIdempotency\(/);
    assert.match(admin, /activeVoucherBatchIdemScopes/);
    assert.match(admin, /hasBatchOwnershipEvidence\(actions, list, users, batchId\)/);
    assert.match(admin, /schedulerVerified === false/);
    assert.match(admin, /deletedMonitorSchedulers/);
  });
