'use strict';
/** Hapus user hotspot satu batch dari MikroTik tujuan + verifikasi.
 * Gagal sebagian/ambigu/masih tersisa = lempar error; pemanggil
 * tidak boleh menghapus batch Billing atau mengklaim terhapus.
 * Retry aman: user yang sudah hilang dihitung alreadyMissing. */
function batchCommentOf(batch, voucher) {
  // Comment pemilik batch: dari baris voucher bila tercatat, else
  // comment batch. Kosong = tidak bisa dicocokkan (ambigu).
  const v = String((voucher && (voucher.comment || voucher.mikrotik_comment)) || '').trim();
  if (v) return v;
  return String((batch && (batch.comment || batch.mikrotik_comment)) || '').trim();
}
async function deleteVoucherBatchUsers({ batch, vouchers, routerId, mikrotik } = {}) {
  const rawList = Array.isArray(vouchers) ? vouchers : [];
  // Dedupe kode internal: baris dobel di DB tidak menghapus dua kali
  // dan tidak mengacaukan hitungan verifikasi.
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
    // Pemilik batch wajib cocok lewat comment MikroTik. Kode sama
    // bisa milik seller/batch lain: comment beda/kosong = ambigu,
    // BERHENTI minta Admin, jangan hapus menebak.
    const expectedComment = batchCommentOf(batch, voucher);
    const userComment = String(user.comment || '').trim();
    if (!expectedComment) {
      failures.push({ code, reason: 'comment pemilik batch tidak tercatat; ambigu, minta Admin memeriksa manual' });
      continue;
    }
    if (userComment !== expectedComment) {
      failures.push({ code, reason: 'comment MikroTik bukan milik batch ini; tidak dihapus' });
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
  const remaining = [];
  for (const v of list) {
    const code = String((v && v.code) || '').trim();
    if (!code) continue;
    const expectedComment = batchCommentOf(batch, v);
    const stillOurs = after.some(u => String((u && u.name) || '') === code &&
      expectedComment && String(u.comment || '').trim() === expectedComment &&
      (!profile || String(u.profile || '').trim() === profile));
    if (stillOurs) remaining.push(code);
  }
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
module.exports = { deleteVoucherBatchUsers, batchCommentOf };
