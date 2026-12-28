'use strict';
/* Regresi Imam: hapus batch Billing tetapi user MikroTik/Mikhmon
   masih ada. Hapus batch wajib hapus user hotspot tujuan +
   verifikasi hilang; gagal jangan klaim terhapus. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => {
  assert.strictEqual(a, b, `${name}: ${a} !== ${b}`);
  n++; console.log('ok -', name);
};
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const batch = { id: 9, profile_name: '7-Jam' };
const COMMENT = 'vc-9-12.22.26-Adhar 7h';
const vouchers = [{ code: '7haaa1', comment: COMMENT }, { code: '7hbbb2', comment: COMMENT }, { code: '7hccc3', comment: COMMENT }];

function fakeMikrotik(users, opts = {}) {
  const state = users.map(u => ({ ...u }));
  const calls = { list: 0, forceList: 0, deletedIds: [] };
  return {
    state, calls,
    async getHotspotUsers(routerId, o = {}) {
      calls.list++;
      if (o.force) calls.forceList++;
      if (opts.listError) throw new Error(opts.listError);
      return state.map(u => ({ ...u }));
    },
    async deleteHotspotUser(id) {
      calls.deletedIds.push(id);
      if ((opts.failIds || []).includes(id)) throw new Error('MikroTik menolak hapus');
      const i = state.findIndex(u => u.id === id);
      if (i >= 0 && !(opts.keepIds || []).includes(id)) state.splice(i, 1);
    }
  };
}

(async () => {
  // Sukses: 2 terhapus, 1 sudah tidak ada, verifikasi semua hilang.
  let mt = fakeMikrotik([
    { id: '*1', name: '7haaa1', profile: '7-Jam', comment: COMMENT },
    { id: '*2', name: '7hbbb2', profile: '7-Jam', comment: COMMENT },
    { id: '*9', name: 'lainnya', profile: '7-Jam', comment: 'vc-99-12.22.26-Lain 7h' }
  ]);
  let r = await deleteVoucherBatchUsers({ batch, vouchers, routerId: 2, mikrotik: mt });
  eq(r.deleted, 2, 'user MikroTik batch terhapus');
  eq(r.alreadyMissing, 1, 'user sudah tidak ada dihitung jujur');
  eq(r.verifiedMissing, 3, 'semua kode batch terverifikasi hilang');
  eq(mt.state.length, 1, 'user lain tidak ikut terhapus');
  ok('baca awal + verifikasi sama-sama segar (force)', mt.calls.forceList === 2);

  // Gagal sebagian: error, tidak diklaim terhapus, retry aman.
  mt = fakeMikrotik([
    { id: '*1', name: '7haaa1', profile: '7-Jam', comment: COMMENT },
    { id: '*2', name: '7hbbb2', profile: '7-Jam', comment: COMMENT }
  ], { failIds: ['*2'] });
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2, mikrotik: mt }),
    /Batch belum dihapus/, 'gagal sebagian melempar error');
  n++; console.log('ok - gagal sebagian tidak diklaim terhapus');
  eq(mt.state.map(u => u.name).join(','), '7hbbb2',
    'yang gagal masih ada, yang berhasil sudah hilang untuk retry');

  // Hapus diam-diam tidak hilang: verifikasi menangkap.
  mt = fakeMikrotik([{ id: '*1', name: '7haaa1', profile: '7-Jam', comment: COMMENT }],
    { keepIds: ['*1'] });
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers: [vouchers[0]], routerId: 2, mikrotik: mt }),
    /1 masih ada/, 'verifikasi menangkap user masih ada');
  n++; console.log('ok - verifikasi hilang wajib, bukan percaya respons hapus');

  // Profil beda / kode ganda: ambigu, tidak dihapus membabi buta.
  mt = fakeMikrotik([{ id: '*1', name: '7haaa1', profile: '1-Hari' }]);
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers: [vouchers[0]], routerId: 2, mikrotik: mt }),
    /profil MikroTik 1-Hari bukan 7-Jam/, 'profil beda ditolak');
  n++; console.log('ok - kode profil beda tidak dihapus');
  mt = fakeMikrotik([
    { id: '*1', name: '7haaa1', profile: '7-Jam', comment: COMMENT },
    { id: '*2', name: '7haaa1', profile: '7-Jam', comment: COMMENT }
  ]);
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers: [vouchers[0]], routerId: 2, mikrotik: mt }),
    /kode ganda/, 'kode ganda ditolak');
  n++; console.log('ok - kode ganda tidak ditebak');

  // MikroTik tidak terbaca: error, batch tidak boleh dihapus caller.
  mt = fakeMikrotik([], { listError: 'timeout MikroTik' });
  await assert.rejects(
    deleteVoucherBatchUsers({ batch, vouchers, routerId: 2, mikrotik: mt }),
    /timeout MikroTik/, 'MikroTik tidak terbaca melempar error');
  n++; console.log('ok - MikroTik tidak terbaca bukan kosong palsu');

  // Caller web + API: MikroTik dulu, DB sesudahnya, error 502.
  const admin = read('routes/adminPortal.js');
  const webDelete = admin.slice(admin.indexOf("router.post('/api/vouchers/batches/:id/delete'"),
    admin.indexOf("router.get('/api/mikrotik/secrets'"));
  ok('web hapus MikroTik sebelum DB',
    webDelete.indexOf('deleteVoucherBatchUsers') < webDelete.indexOf("DELETE FROM voucher_batches")
    && webDelete.includes('res.status(502)'));
  const api = read('routes/customerAPI.js');
  const apiDelete = api.slice(api.indexOf("router.delete('/app/admin/vouchers/batch/:id'"),
    api.indexOf('// ─── ADMIN NATIVE: ROUTER MIKROTIK'));
  ok('API hapus MikroTik sebelum DB, error tidak ditelan',
    apiDelete.indexOf('deleteVoucherBatchUsers') < apiDelete.indexOf("DELETE FROM voucher_batches")
    && apiDelete.includes('res.status(502)')
    && apiDelete.includes('BATCH_FOREIGN_USER_CONFIRM_REQUIRED'));
  ok('UI konfirmasi jujur user MikroTik ikut dihapus',
    read('views/admin/vouchers.ejs').includes('ikut dihapus dan diverifikasi hilang')
    && !read('views/admin/vouchers.ejs').includes('TIDAK menghapus pengguna'));
  ok('getHotspotUsers force melewati cache',
    read('services/mikrotikService.js').includes('opts = {}')
    && read('services/mikrotikService.js').includes('const force ='));

  console.log(`\n${n} pemeriksaan hapus batch voucher MikroTik lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
