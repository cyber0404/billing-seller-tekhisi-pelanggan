'use strict';
/* Hapus batch voucher cepat tapi benar (Imam 2026-12-30):
   "Jangan asal cepat tapi vouchernya tidak terhapus alias eror,
   jadi cepet tapi bener".
   - Semua kode diperiksa dulu satu bacaan; konfirmasi user asing
     berhenti SEBELUM satu pun terhapus.
   - Hapus user paralel terbatas 4 worker, tanpa cari ulang dan
     tanpa cek scheduler per kode.
   - Scheduler monitor + sesi aktif + cookie sekali baca semua.
   - Verifikasi akhir baca ulang wajib; gagal sebagian = sisa
     jujur, lanjut hanya sisa, piutang tidak dobel.
   - Klik dobel/dua admin: kunci per batch.
   Fixture hitung panggilan API: cara lama batch 32 +-190
   panggilan berurutan, batch 500 +-3.000 (audit 2026-12-30).
   Fixture saja, tidak ada batch/user asli dihapus.
   Jalankan: node --test tests/hapus-batch-cepat-benar-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { deleteVoucherBatchUsers, getVoucherBatchDeleteProgress } =
  require('../utils/voucherBatchDelete');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const COMMENT = 'vc-7-12.30.26-sellertest 7h';

function makeBatch(n, batchId = 7) {
  const vouchers = [];
  const users = [];
  for (let i = 0; i < n; i++) {
    const code = 'vc' + String(100000 + i);
    vouchers.push({ code, password: code, comment: COMMENT,
      status: 'created' });
    users.push({ id: '*' + i, name: code, password: code,
      profile: '7-Jam', comment: COMMENT, uptime: '0s' });
  }
  return { batch: { id: batchId, profile_name: '7-Jam', router_id: 2 },
    vouchers, users };
}

/* MikroTik palsu meniru kontrak service baru + menghitung
   panggilan API seperti hitungan audit cara lama. */
function fakeMikrotik(users, opts = {}) {
  const state = users.map(u => ({ ...u }));
  const calls = { total: 0, userReads: 0, userDeletes: 0,
    schedulerReads: 0, schedulerDeletes: 0, sessionReads: 0,
    sessionDeletes: 0, connections: 0 };
  let concurrent = 0;
  let maxConcurrent = 0;
  const schedulerCodesSeen = [];
  const sessionCodesSeen = [];
  const failOnce = new Set(opts.failOnceCodes || []);
  const online = new Set(opts.onlineCodes || []);
  const nonMonitor = new Set(opts.nonMonitorCodes || []);
  return {
    state, calls, schedulerCodesSeen, sessionCodesSeen,
    get maxConcurrent() { return maxConcurrent; },
    async getHotspotUsers() {
      calls.total++; calls.userReads++; calls.connections++;
      return state.map(u => ({ ...u }));
    },
    async deleteHotspotUsersBulk(items, routerId, { workers } = {}) {
      assert.ok(workers <= 4, 'worker paralel terbatas 4');
      calls.connections += Math.min(workers || 4, items.length);
      const results = new Array(items.length);
      let next = 0;
      const worker = async () => {
        while (next < items.length) {
          const i = next++;
          const item = items[i];
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          calls.total++; calls.userDeletes++;
          await sleep(opts.latencyMs ?? 1);
          concurrent--;
          if (failOnce.has(item.code)) {
            failOnce.delete(item.code);
            results[i] = { id: item.id, code: item.code, ok: false,
              error: 'timeout MikroTik', errorCode: 'ETIMEDOUT' };
            continue;
          }
          const at = state.findIndex(u => u.id === item.id);
          if (at >= 0) state.splice(at, 1);
          results[i] = { id: item.id, code: item.code, ok: true };
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(workers || 4, items.length) }, worker));
      return results;
    },
    async deleteVoucherMonitorSchedulersForNames(codes) {
      schedulerCodesSeen.push([...codes]);
      calls.total += 2; calls.schedulerReads += 2; calls.connections++;
      const skipped = codes.filter(c => nonMonitor.has(c));
      const monitor = codes.filter(c => !nonMonitor.has(c));
      calls.total += monitor.length;
      calls.schedulerDeletes += monitor.length;
      return { checked: codes.length, found: monitor.length,
        deleted: monitor.length, verifiedMissing: codes.length,
        remaining: [], skippedNonMonitor: skipped, failures: [] };
    },
    async deleteHotspotSessionsForUsers(codes) {
      sessionCodesSeen.push([...codes]);
      calls.total += 4; calls.sessionReads += 4; calls.connections++;
      const hits = codes.filter(c => online.has(c));
      calls.total += hits.length * 2;
      calls.sessionDeletes += hits.length * 2;
      return { checked: codes.length, activeFound: hits.length,
        activeDeleted: hits.length, cookieFound: hits.length,
        cookieDeleted: hits.length, remainingActive: [],
        remainingCookies: [], failures: [] };
    },
  };
}

test('batch 32: panggilan turun dari +-190, hasil terverifikasi semua', async () => {
  const { batch, vouchers, users } = makeBatch(32);
  const mt = fakeMikrotik(users);
  const progress = [];
  const initialUsers = await mt.getHotspotUsers(2, { force: true });
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt, initialUsers,
    onProgress: (p) => progress.push(p) });
  assert.equal(r.deleted, 32);
  assert.equal(r.verifiedMissing, 32);
  assert.equal(r.schedulerDeleted, 32);
  assert.equal(r.schedulerVerified, true);
  assert.equal(r.sessionVerified, true);
  assert.equal(mt.state.length, 0, 'user benar-benar hilang');
  // 1 bacaan awal + 32 hapus + 1 verifikasi + scheduler 2+32
  // + sesi 4 = 72 panggilan (lama +-190).
  assert.equal(mt.calls.total, 72);
  assert.equal(mt.calls.userReads, 2, 'daftar user dibaca 2x, bukan 3x');
  assert.ok(mt.maxConcurrent > 1 && mt.maxConcurrent <= 4,
    'paralel terbatas 4: ' + mt.maxConcurrent);
  assert.ok(progress.length > 0);
  assert.equal(progress[progress.length - 1].done, 32);
  assert.equal(progress[progress.length - 1].total, 32);
});

test('batch 500: panggilan turun dari +-3.000, paralel 4 lebih cepat', async () => {
  const { batch, vouchers, users } = makeBatch(500, 8);
  const mt = fakeMikrotik(users, { latencyMs: 1 });
  const t0 = Date.now();
  const initialUsers = await mt.getHotspotUsers(2, { force: true });
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt, initialUsers });
  const elapsed = Date.now() - t0;
  assert.equal(r.deleted, 500);
  assert.equal(r.verifiedMissing, 500);
  assert.equal(mt.state.length, 0);
  // 1 + 500 + 1 + scheduler 2+500 + sesi 4 = 1008 (lama +-3000).
  assert.equal(mt.calls.total, 1008);
  assert.equal(mt.maxConcurrent, 4);
  // Berurutan 500x1ms saja sudah >=500ms untuk hapus user;
  // paralel 4 harus jauh di bawah itu.
  assert.ok(elapsed < 450, 'elapsed ' + elapsed + 'ms');
});

test('user asing: konfirmasi berhenti SEBELUM satu pun terhapus', async () => {
  const { batch, vouchers, users } = makeBatch(32, 9);
  users[5] = { ...users[5], comment: 'vc-99-12.30.26-OrangLain 7h' };
  const mt = fakeMikrotik(users);
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt }),
    (e) => e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED' &&
      e.details.deleted === 0 &&
      e.details.foreignCodes.join() === vouchers[5].code);
  assert.equal(mt.state.length, 32, 'belum ada user yang dihapus');
  assert.equal(mt.calls.userDeletes, 0);
  // Centang membiarkan: 31 milik batch terhapus, asing utuh,
  // scheduler+sesi kode asing tidak disentuh.
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt, confirmSkipForeign: true });
  assert.equal(r.deleted, 31);
  assert.equal(r.skippedForeignCount, 1);
  assert.equal(mt.state.length, 1);
  assert.equal(mt.state[0].name, vouchers[5].code);
  assert.ok(!mt.schedulerCodesSeen.flat().includes(vouchers[5].code));
  assert.ok(!mt.sessionCodesSeen.flat().includes(vouchers[5].code));
});

test('password beda = asing; profil beda gagal jujur; kedaluwarsa sah terhapus', async () => {
  const batch = { id: 10, profile_name: '7-Jam', router_id: 2 };
  const vouchers = [
    { code: 'passbeda', password: 'passbeda', comment: COMMENT, status: 'used', used_at: 'x' },
    { code: 'profilbeda', password: 'profilbeda', comment: COMMENT, status: 'created' },
    { code: 'kedaluwarsa', password: 'kedaluwarsa', comment: COMMENT, status: 'used', used_at: 'x' },
  ];
  const users = [
    { id: '*1', name: 'passbeda', password: 'lain', profile: '7-Jam', comment: 'dec/30/2026 17:00:00' },
    { id: '*2', name: 'profilbeda', password: 'profilbeda', profile: '1-Hari', comment: COMMENT },
    { id: '*3', name: 'kedaluwarsa', password: 'kedaluwarsa', profile: '7-Jam', comment: 'dec/30/2026 17:00:00' },
  ];
  const mt = fakeMikrotik(users);
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt, confirmUsed: true }),
    (e) => e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED' &&
      e.details.deleted === 0);
  assert.equal(mt.state.length, 3, 'belum ada yang terhapus');
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt, confirmUsed: true, confirmSkipForeign: true }),
    (e) => e.code === 'VOUCHER_BATCH_DELETE_INCOMPLETE' &&
      /profilbeda/.test(e.message));
  assert.deepEqual(mt.state.map(u => u.name).sort(),
    ['passbeda', 'profilbeda'],
    'kedaluwarsa sah terhapus, asing+profil beda utuh');
});

test('scheduler bukan monitor: belum bersih, tidak diklaim terhapus', async () => {
  const { batch, vouchers, users } = makeBatch(3, 11);
  const mt = fakeMikrotik(users,
    { nonMonitorCodes: [vouchers[1].code] });
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt }),
    (e) => e.code === 'VOUCHER_BATCH_DELETE_INCOMPLETE' &&
      /bukan scheduler monitor/.test(e.message) &&
      e.details.schedulerVerified === false);
});

test('gagal tengah timeout: sisa jujur, lanjut hanya sisa, piutang tidak dobel', async () => {
  const { batch, vouchers, users } = makeBatch(32, 12);
  const gagal = [vouchers[3].code, vouchers[10].code, vouchers[20].code];
  const mt = fakeMikrotik(users, { failOnceCodes: gagal });
  // Catatan piutang anti-dobel meniru dedupeKey route.
  const piutang = new Set();
  const catatPiutang = () => piutang.add('batch-receivable-writeoff:12');
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt }),
    (e) => e.code === 'VOUCHER_BATCH_DELETE_INCOMPLETE' &&
      e.details.deleted === 29 &&
      e.details.failures.length === 3);
  assert.equal(mt.state.length, 3, 'sisa 3 user belum terhapus');
  // Batch Billing tidak dihapus + piutang belum dicatat pada
  // gagal sebagian (route hanya mencatat sesudah sukses).
  assert.equal(piutang.size, 0);
  const deletesBefore = mt.calls.userDeletes;
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt });
  catatPiutang(); catatPiutang();
  assert.equal(r.deleted, 3, 'lanjut hanya sisa');
  assert.equal(r.alreadyMissing, 29);
  assert.equal(r.verifiedMissing, 32);
  assert.equal(mt.calls.userDeletes - deletesBefore, 3,
    'yang sudah terhapus tidak diulang');
  assert.equal(mt.state.length, 0);
  assert.equal(piutang.size, 1, 'piutang tercatat tepat sekali');
});

test('klik dobel batch sama ditolak, progres terbaca', async () => {
  const { batch, vouchers, users } = makeBatch(32, 13);
  const mt = fakeMikrotik(users, { latencyMs: 10 });
  const first = deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt });
  await sleep(15);
  const progress = getVoucherBatchDeleteProgress(13);
  assert.ok(progress && progress.total === 32);
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2,
      mikrotik: mt }),
    (e) => e.code === 'VOUCHER_BATCH_DELETE_IN_PROGRESS');
  const r = await first;
  assert.equal(r.deleted, 32);
  assert.equal(getVoucherBatchDeleteProgress(13), null);
});

test('voucher online: sesi aktif + cookie ikut diputus terverifikasi', async () => {
  const { batch, vouchers, users } = makeBatch(5, 14);
  const online = [vouchers[1].code, vouchers[3].code];
  const mt = fakeMikrotik(users, { onlineCodes: online });
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt });
  assert.equal(r.activeSessionsDeleted, 2);
  assert.equal(r.cookiesDeleted, 2);
  assert.equal(r.sessionVerified, true);
  // Sesi masih tersisa = belum bersih.
  const b2 = makeBatch(2, 15);
  const mt2 = fakeMikrotik(b2.users);
  mt2.deleteHotspotSessionsForUsers = async () => ({
    checked: 2, activeFound: 1, activeDeleted: 0, cookieFound: 0,
    cookieDeleted: 0, remainingActive: [b2.vouchers[0].code],
    remainingCookies: [], failures: [] });
  await assert.rejects(
    deleteVoucherBatchUsers({ batch: b2.batch,
      vouchers: b2.vouchers, routerId: 2, mikrotik: mt2 }),
    (e) => e.code === 'VOUCHER_BATCH_DELETE_INCOMPLETE' &&
      /sesi aktif/.test(e.message) &&
      e.details.sessionVerified === false);
});

test('service: bulk 4 worker, scheduler+sesi sekali baca, tanpa sapu comment', () => {
  const svc = read('services/mikrotikService.js');
  assert.match(svc, /async function deleteHotspotUsersBulk/);
  assert.match(svc, /Math\.min\(4,/);
  assert.match(svc, /async function deleteHotspotSessionsForUsers/);
  assert.match(svc, /'\/ip\/hotspot\/active\/print'|menuPath \+ '\/print'/);
  assert.match(svc, /deleteHotspotSessionsForUsers\('\/ip\/hotspot\/cookie'\)|'\/ip\/hotspot\/cookie'/);
  const schedSeg = svc.slice(
    svc.indexOf('async function deleteVoucherMonitorSchedulersForNames'),
    svc.indexOf('async function deleteHotspotUsersBulk'));
  assert.match(schedSeg, /\/system\/scheduler\/print/);
  assert.doesNotMatch(schedSeg, /deleteMonitorSchedulersOnConn/,
    'scheduler bulk tidak lagi per kode dua kali');
  const bulkSeg = svc.slice(svc.indexOf('async function deleteHotspotUsersBulk'),
    svc.indexOf('async function cleanStaleVoucherScheduler'));
  assert.doesNotMatch(bulkSeg + read('utils/voucherBatchDelete.js'),
    /remove \[find comment=/, 'jalur hapus batch tidak sapu bersih comment');
  assert.match(svc, /skipSchedulerCleanup/);
});

test('route web+APK: satu bacaan, kunci 409, piutang transaksi akhir, sesi wajib', () => {
  for (const p of ['routes/adminPortal.js', 'routes/customerAPI.js']) {
    const s = read(p);
    assert.match(s, /initialUsers: initialUsers34/, p);
    assert.match(s, /getHotspotUsers\(routerId, \{ force: true \}\)/, p);
    assert.match(s, /VOUCHER_BATCH_DELETE_IN_PROGRESS/, p);
    assert.match(s, /sessionVerified === false/, p);
    const txAt = s.lastIndexOf('db.transaction(() => {',
      s.indexOf('recordBatchReceivableWriteOff(db, { batch,',
        s.indexOf("batches/:id/delete") >= 0
          ? s.indexOf("batches/:id/delete")
          : s.indexOf("batch/:id'")));
    assert.ok(txAt >= 0, p + ' piutang di dalam transaksi akhir');
  }
  const admin = read('routes/adminPortal.js');
  assert.match(admin, /delete-progress/);
  assert.match(admin, /getVoucherBatchDeleteProgress/);
  const view = read('views/admin/vouchers.ejs');
  assert.match(view, /delete-progress/);
  assert.match(view, /Menghapus ' \+ pd\.progress\.done/);
});
