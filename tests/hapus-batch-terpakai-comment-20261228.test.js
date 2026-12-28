'use strict';
/* Hapus Batch #15 (Imam 2026-12-28): 32 voucher 7-Jam, 31 user
   MikroTik terhapus, 1 masih ada 7h722z "comment MikroTik bukan
   milik batch ini". 7h722z sudah digunakan: Mikhmon mengganti
   comment jadi tanggal kedaluwarsa. Sesudah centang terpakai +
   piutang batch harus terhapus, 1 voucher terpakai tidak boleh
   menghambat. User comment vc- batch lain / password beda tetap
   tidak dihapus sembarangan; Admin mencentang membiarkannya.
   Fixture saja, tidak ada batch/user asli dihapus.
   Jalankan: node --test tests/hapus-batch-terpakai-comment-20261228.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');

function fakeMikrotik(users) {
  const state = users.map(u => ({ ...u }));
  const deletedIds = [];
  return {
    state, deletedIds,
    async getHotspotUsers() { return state.map(u => ({ ...u })); },
    async deleteHotspotUser(id) {
      deletedIds.push(id);
      const i = state.findIndex(u => u.id === id);
      if (i >= 0) state.splice(i, 1);
    }
  };
}
const COMMENT = 'vc-15-12.20.26-Seller 7h';
function batch15() {
  const vouchers = [];
  const users = [];
  for (let i = 0; i < 31; i++) {
    const code = '7h' + String(1000 + i);
    vouchers.push({ code, password: code, comment: COMMENT, status: 'created' });
    users.push({ id: '*' + i, name: code, password: code,
      profile: '7-Jam', comment: COMMENT, uptime: '0s' });
  }
  // 1 terpakai: comment sudah diganti Mikhmon jadi kedaluwarsa.
  vouchers.push({ code: '7h722z', password: '7h722z', comment: COMMENT,
    status: 'used', used_at: '2026-12-28 10:00:00' });
  users.push({ id: '*99', name: '7h722z', password: '7h722z',
    profile: '7-Jam', comment: 'dec/28/2026 17:00:00', uptime: '1h2m' });
  return { batch: { id: 15, profile_name: '7-Jam', router_id: 2 },
    vouchers, users };
}

test('batch #15: 31 belum terpakai + 1 terpakai comment kedaluwarsa = terhapus semua', async () => {
  const { batch, vouchers, users } = batch15();
  const mt = fakeMikrotik(users);
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt, confirmUsed: true });
  assert.equal(r.deleted, 32);
  assert.equal(r.alreadyMissing, 0);
  assert.equal(r.verifiedMissing, 32);
  assert.equal(r.skippedForeignCount, 0);
  assert.equal(mt.state.length, 0);
});

test('retry sesudah 31 terhapus: sisa 7h722z saja tetap terhapus', async () => {
  const { batch, vouchers, users } = batch15();
  const mt = fakeMikrotik(users.filter(u => u.name === '7h722z'));
  const r = await deleteVoucherBatchUsers({ batch, vouchers,
    routerId: 2, mikrotik: mt, confirmUsed: true });
  assert.equal(r.deleted, 1);
  assert.equal(r.alreadyMissing, 31);
  assert.equal(r.verifiedMissing, 32);
});

test('DB belum mencatat terpakai tapi centang terpakai + comment kedaluwarsa = terhapus', async () => {
  const mt = fakeMikrotik([{ id: '*1', name: '7h722z', password: '7h722z',
    profile: '7-Jam', comment: 'dec/28/2026 17:00:00', uptime: '1h' }]);
  const r = await deleteVoucherBatchUsers({
    batch: { id: 15, profile_name: '7-Jam' },
    vouchers: [{ code: '7h722z', password: '7h722z', comment: COMMENT,
      status: 'created' }],
    routerId: 2, mikrotik: mt, confirmUsed: true });
  assert.equal(r.deleted, 1);
});

test('comment vc-batch lain: tidak dihapus, minta centang membiarkan', async () => {
  const mk = () => fakeMikrotik([{ id: '*1', name: '7h722z',
    password: '7h722z', profile: '7-Jam',
    comment: 'vc-99-12.20.26-OrangLain 7h', uptime: '0s' }]);
  const args = { batch: { id: 15, profile_name: '7-Jam' },
    vouchers: [{ code: '7h722z', password: '7h722z', comment: COMMENT,
      status: 'used', used_at: '2026-12-28 10:00:00' }],
    routerId: 2, confirmUsed: true };
  const mt1 = mk();
  await assert.rejects(
    deleteVoucherBatchUsers({ ...args, mikrotik: mt1 }),
    (e) => e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED' &&
      /7h722z/.test(e.message) && /TIDAK dihapus/.test(e.message) &&
      e.details.foreignCodes.join() === '7h722z');
  assert.equal(mt1.state.length, 1, 'user orang lain tidak dihapus');
  const mt2 = mk();
  const r = await deleteVoucherBatchUsers(
    { ...args, mikrotik: mt2, confirmSkipForeign: true });
  assert.equal(r.deleted, 0);
  assert.equal(r.skippedForeignCount, 1);
  assert.equal(r.verifiedMissing, 0);
  assert.equal(mt2.state.length, 1, 'dibiarkan di MikroTik sesuai centang');
});

test('password beda walau comment kedaluwarsa: tidak dihapus sembarangan', async () => {
  const mt = fakeMikrotik([{ id: '*1', name: '7h722z', password: 'lain',
    profile: '7-Jam', comment: 'dec/28/2026 17:00:00', uptime: '1h' }]);
  await assert.rejects(deleteVoucherBatchUsers({
    batch: { id: 15, profile_name: '7-Jam' },
    vouchers: [{ code: '7h722z', password: '7h722z', comment: COMMENT,
      status: 'used', used_at: '2026-12-28 10:00:00' }],
    routerId: 2, mikrotik: mt, confirmUsed: true }),
    (e) => e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED');
  assert.equal(mt.state.length, 1);
});

test('route web+API kirim bukti terpakai dan 409 asing berkode jelas', () => {
  for (const p of ['routes/adminPortal.js', 'routes/customerAPI.js']) {
    const s = read(p);
    assert.match(s, /SELECT id, code, password, comment, last_seen_comment/,
      p);
    assert.match(s, /confirmSkipForeign/, p);
    assert.match(s, /BATCH_FOREIGN_USER_CONFIRM_REQUIRED/, p);
    assert.match(s, /skippedForeignMikrotikUsers/, p);
  }
  assert.match(read('routes/adminPortal.js'), /confirmUsed: \['1', 'true', 'yes'\]/);
});

test('dialog web+APK: centang membiarkan user asing, hasil dibaca cocok', () => {
  const v = read('views/admin/vouchers.ejs');
  assert.match(v, /id="deleteBatchConfirmForeign"/);
  assert.match(v, /User itu TIDAK akan ' \+\s*'dihapus; hanya batch Billing yang dihapus/);
  assert.match(v, /confirm_skip_foreign: confirmForeign \? '1' : ''/);
  assert.match(v, /data\.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED'/);
  assert.match(v, /verifiedMissingMikrotikUsers \+ data\.skippedForeignMikrotikUsers/);
  const k = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  assert.match(k, /confirmForeignBox/);
  assert.match(k, /"itu TIDAK akan dihapus; hanya batch Billing yang dihapus\. "/);
  assert.match(k, /put\("confirm_skip_foreign"/);
  assert.match(k, /"BATCH_FOREIGN_USER_CONFIRM_REQUIRED"/);
  assert.match(k, /verified \+ skippedForeign == count\("deletedVouchers"\)/);
});
