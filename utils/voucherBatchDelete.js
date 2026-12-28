'use strict';
/** Hapus user hotspot satu batch dari MikroTik tujuan + verifikasi.
 * Gagal sebagian/ambigu/masih tersisa = lempar error; pemanggil
 * tidak boleh menghapus batch Billing atau mengklaim terhapus.
 * Retry aman: user yang sudah hilang dihitung alreadyMissing.
 *
 * Voucher TERPAKAI (Imam 2026-12-28, batch #15 kode 7h722z):
 * sesudah voucher dipakai, Mikhmon mengganti comment user dari
 * vc-<batch>-<tanggal>-<seller> <durasi> menjadi tanggal
 * kedaluwarsa. Comment berubah itu BUKAN user orang lain dan
 * tidak boleh menghambat hapus batch sesudah Admin mencentang
 * persetujuan voucher terpakai + piutang. Bukti milik batch:
 * kode + profil sama, password tidak beda, dan salah satu dari
 * comment persis, comment vc-<batch ini>-, comment terakhir
 * tercatat saat sinkron (last_seen_comment), atau voucher
 * terpakai dengan comment kedaluwarsa Mikhmon.
 * Comment vc-/up- milik batch/seller lain atau password beda
 * tetap TIDAK dihapus sembarangan: Admin harus mencentang
 * persetujuan membiarkan user itu di MikroTik (batch Billing
 * saja yang dihapus), supaya batch tidak macet selamanya. */
function batchCommentOf(batch, voucher) {
  const v = String((voucher && (voucher.comment || voucher.mikrotik_comment)) || '').trim();
  if (v) return v;
  return String((batch && (batch.comment || batch.mikrotik_comment)) || '').trim();
}
function isUsedVoucher(voucher) {
  return !!(voucher && (voucher.used_at ||
    String(voucher.status || '').trim().toLowerCase() === 'used'));
}
function isExpiryComment(comment) {
  // Comment sesudah dipakai: tanggal kedaluwarsa Mikhmon, bukan
  // comment generate vc-/up- dan bukan kosong.
  const c = String(comment || '').trim();
  return !!c && !/^vc\b|^vc-|^up\b|^up-/i.test(c);
}
function voucherOwnership(batch, voucher, user, opts = {}) {
  const expectedComment = batchCommentOf(batch, voucher);
  const userComment = String((user && user.comment) || '').trim();
  const voucherPassword = String((voucher && voucher.password) || '');
  const userPassword = String((user && user.password) || '');
  if (voucherPassword && userPassword && voucherPassword !== userPassword) {
    return { ours: false, foreign: true,
      reason: 'password MikroTik beda dari voucher batch ini; tidak dihapus' };
  }
  if (expectedComment && userComment === expectedComment) {
    return { ours: true, via: 'comment batch persis' };
  }
  const batchId = batch && (batch.id ?? batch.batch_id);
  const m = userComment.match(/^vc-(\d+)-/i);
  if (m && batchId !== undefined && batchId !== null &&
      Number(m[1]) === Number(batchId)) {
    return { ours: true, via: 'comment vc-batch ini' };
  }
  const lastSeen = String((voucher && voucher.last_seen_comment) || '').trim();
  if (lastSeen && userComment === lastSeen) {
    return { ours: true, via: 'comment terakhir tercatat saat sinkron' };
  }
  // Voucher terpakai: comment kedaluwarsa Mikhmon. DB sudah
  // mencatat terpakai, atau Admin sudah mencentang persetujuan
  // terpakai sesudah cek MikroTik (sinkron DB bisa tertinggal).
  if (isExpiryComment(userComment) &&
      (isUsedVoucher(voucher) || opts.confirmUsed)) {
    return { ours: true, via: 'voucher terpakai, comment kedaluwarsa Mikhmon' };
  }
  if (!expectedComment && !userComment) {
    return { ours: false, foreign: true,
      reason: 'comment pemilik batch tidak tercatat; ambigu, tidak dihapus' };
  }
  return { ours: false, foreign: true,
    reason: 'comment MikroTik bukan milik batch ini; tidak dihapus' };
}
async function deleteVoucherBatchUsers(
  { batch, vouchers, routerId, mikrotik, confirmUsed, confirmSkipForeign } = {}) {
  const rawList = Array.isArray(vouchers) ? vouchers : [];
  const seenCodes = new Set();
  const list = [];
  for (const v of rawList) {
    const code = String((v && v.code) || '').trim();
    if (code && seenCodes.has(code)) continue;
    if (code) seenCodes.add(code);
    list.push(v);
  }
  const profile = String((batch && batch.profile_name) || '').trim();
  const batchRouterId = batch && (batch.router_id ?? batch.routerId);
  if (batchRouterId !== undefined && batchRouterId !== null && String(batchRouterId) !== '' &&
      routerId !== undefined && routerId !== null && String(routerId) !== '' &&
      Number(batchRouterId) !== Number(routerId)) {
    const e = new Error('Batch voucher milik router lain; penghapusan dihentikan agar tidak menghapus user router yang salah.');
    e.code = 'VOUCHER_BATCH_ROUTER_MISMATCH';
    throw e;
  }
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
  const skippedForeign = [];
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
    const own = voucherOwnership(batch, voucher, user, { confirmUsed });
    if (!own.ours) {
      if (confirmSkipForeign) {
        // Admin setuju: user ini dibiarkan di MikroTik, hanya
        // batch Billing yang dihapus. Tercatat di audit caller.
        skippedForeign.push({ code, reason: own.reason,
          comment: String(user.comment || '').trim() });
      } else {
        failures.push({ code, reason: own.reason, foreign: true });
      }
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
  // Verifikasi baca ulang segar: user milik batch wajib hilang.
  // User asing yang disetujui dibiarkan tidak dihitung tersisa.
  const after = await mikrotik.getHotspotUsers(routerId, { force: true });
  if (!Array.isArray(after)) throw new Error('Verifikasi user MikroTik tidak terbaca');
  const remaining = [];
  for (const v of list) {
    const code = String((v && v.code) || '').trim();
    if (!code) continue;
    const stillOurs = after.some(u => String((u && u.name) || '') === code &&
      (!profile || String(u.profile || '').trim() === profile) &&
      voucherOwnership(batch, v, u, { confirmUsed }).ours);
    if (stillOurs) remaining.push(code);
  }
  if (failures.length || remaining.length) {
    const foreign = failures.filter(f => f.foreign);
    const onlyForeign = foreign.length > 0 &&
      foreign.length === failures.length && remaining.length === 0;
    const err = new Error(onlyForeign
      ? `Batch belum dihapus: ${deleted} user MikroTik terhapus, `
        + `${alreadyMissing} sudah tidak ada, ${foreign.length} kode `
        + `comment-nya bukan milik batch ini (${foreign.map(f => f.code).join(', ')}) `
        + 'dan TIDAK dihapus. Centang persetujuan membiarkan user itu '
        + 'di MikroTik bila batch Billing tetap mau dihapus, atau Batal.'
      : `Batch belum dihapus: ${deleted} user MikroTik terhapus, `
        + `${alreadyMissing} sudah tidak ada, ${remaining.length} masih ada`
        + (failures.length ? `, gagal: ${failures.map(f => `${f.code} (${f.reason})`).join(', ')}` : '')
        + '. Perbaiki lalu coba hapus lagi.');
    err.code = onlyForeign
      ? 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED'
      : 'VOUCHER_BATCH_DELETE_INCOMPLETE';
    err.details = { total: list.length, deleted, alreadyMissing,
      remaining, failures, skippedForeign,
      foreignCodes: foreign.map(f => f.code) };
    throw err;
  }
  return { total: list.length, deleted, alreadyMissing,
    verifiedMissing: deleted + alreadyMissing,
    skippedForeign, skippedForeignCount: skippedForeign.length };
}
module.exports = { deleteVoucherBatchUsers, batchCommentOf, voucherOwnership };
