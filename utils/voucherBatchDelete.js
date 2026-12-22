'use strict';
/** Hapus user hotspot satu batch dari MikroTik tujuan + verifikasi.
 * Gagal sebagian/ambigu/masih tersisa = lempar error; pemanggil
 * tidak boleh menghapus batch Billing atau mengklaim terhapus.
 * Retry aman: user yang sudah hilang dihitung alreadyMissing. */
async function deleteVoucherBatchUsers({ batch, vouchers, routerId, mikrotik } = {}) {
  const list = Array.isArray(vouchers) ? vouchers : [];
  const profile = String((batch && batch.profile_name) || '').trim();
  const users = await mikrotik.getHotspotUsers(routerId, { force: true });
  if (!Array.isArray(users)) throw new Error('Daftar user MikroTik tidak terbaca');
  const byCode = new Map();
  for (const u of users) {
    const code = String((u && u.name) || '');
    if (!code) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(u);
  }
  let deleted = 0;
  let alreadyMissing = 0;
  const failures = [];
  for (const voucher of list) {
    const code = String((voucher && voucher.code) || '').trim();
    if (!code) { failures.push({ code, reason: 'kode kosong' }); continue; }
    const matches = byCode.get(code) || [];
    if (!matches.length) { alreadyMissing++; continue; }
    if (matches.length > 1) {
      failures.push({ code, reason: 'kode ganda di MikroTik' });
      continue;
    }
    const user = matches[0];
    if (profile && String(user.profile || '').trim() !== profile) {
      failures.push({ code, reason: `profil MikroTik ${user.profile || '-'} bukan ${profile}` });
      continue;
    }
    const userId = user.id || user['.id'];
    if (!userId) { failures.push({ code, reason: 'ID user MikroTik kosong' }); continue; }
    try {
      await mikrotik.deleteHotspotUser(userId, routerId);
      deleted++;
    } catch (e) {
      failures.push({ code, reason: String((e && e.message) || e || 'gagal hapus') });
    }
  }
  // Verifikasi baca ulang segar: semua kode batch wajib hilang.
  const after = await mikrotik.getHotspotUsers(routerId, { force: true });
  if (!Array.isArray(after)) throw new Error('Verifikasi user MikroTik tidak terbaca');
  const remainingCodes = new Set(after.map(u => String((u && u.name) || '')).filter(Boolean));
  const remaining = list.map(v => String((v && v.code) || '').trim())
    .filter(code => code && remainingCodes.has(code));
  if (failures.length || remaining.length) {
    const err = new Error(
      `Batch belum dihapus: ${deleted} user MikroTik terhapus, `
      + `${alreadyMissing} sudah tidak ada, ${remaining.length} masih ada`
      + (failures.length ? `, gagal: ${failures.map(f => `${f.code} (${f.reason})`).join(', ')}` : '')
      + '. Perbaiki lalu coba hapus lagi.');
    err.code = 'VOUCHER_BATCH_DELETE_INCOMPLETE';
    err.details = { total: list.length, deleted, alreadyMissing, remaining, failures };
    throw err;
  }
  return { total: list.length, deleted, alreadyMissing, verifiedMissing: list.length };
}
module.exports = { deleteVoucherBatchUsers };
