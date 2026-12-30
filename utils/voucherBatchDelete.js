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
 * terpakai dengan comment tanggal kedaluwarsa Mikhmon yang sah
 * polanya (ROS6 'dec/28/2026 17:00:00' / ROS7
 * '2026-12-28 17:00:00'). Comment bebas sembarang seperti
 * 'VIP Budi' bukan bukti kedaluwarsa dan user-nya tidak
 * terhapus lewat centang terpakai.
 * Comment vc-/up- milik batch/seller lain atau password beda
 * tetap TIDAK dihapus sembarangan: Admin harus mencentang
 * persetujuan membiarkan user itu di MikroTik (batch Billing
 * saja yang dihapus), supaya batch tidak macet selamanya.
 *
 * Scheduler monitor Mikhmon bernama kode voucher (comment
 * "Monitor Profile <profile>") ikut dihapus + diverifikasi untuk
 * kode yang user-nya terhapus/sudah tidak ada, di router batch
 * ini. User asing yang dibiarkan scheduler-nya tidak disentuh.
 * Scheduler gagal terhapus/tertinggal bukan monitor = gagal
 * dilaporkan, batch tidak diklaim bersih.
 *
 * Cepat tapi benar (Imam 2026-12-30): semua kode diperiksa
 * dulu dari SATU bacaan user (asing/terpakai/profil), konfirmasi
 * user asing berhenti sebelum satu pun terhapus, hapus user
 * paralel terbatas 4 worker tanpa cari ulang per kode,
 * scheduler+sesi aktif+cookie dibaca sekali untuk semua kode,
 * verifikasi akhir baca ulang wajib. Gagal sebagian = error
 * berisi sisa, retry hanya mengerjakan sisa (yang sudah hilang
 * dihitung sudah tidak ada, tidak dobel). Kunci per batch:
 * klik dobel/dua admin tidak jalan bersamaan. */
function batchCommentOf(batch, voucher) {
  const v = String((voucher && (voucher.comment || voucher.mikrotik_comment)) || '').trim();
  if (v) return v;
  return String((batch && (batch.comment || batch.mikrotik_comment)) || '').trim();
}
function isUsedVoucher(voucher) {
  return !!(voucher && (voucher.used_at ||
    String(voucher.status || '').trim().toLowerCase() === 'used'));
}
const EXPIRY_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5,
  jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function validExpiryParts(year, month, day, hour, minute, second) {
  if (!(month >= 1 && month <= 12)) return false;
  if (year !== null && !(year >= 2015 && year <= 2100)) return false;
  const leap = year === null || (year % 4 === 0
    && (year % 100 !== 0 || year % 400 === 0));
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= daysInMonth
    && hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    && second >= 0 && second <= 59;
}
/**
 * Comment kedaluwarsa Mikhmon yang SAH saja: sesudah voucher
 * dipakai Mikhmon mengganti comment user menjadi tanggal+jam
 * berakhir dari scheduler monitor, bentuknya persis salah satu:
 *   'dec/28/2026 17:00:00'  (ROS6)
 *   'dec/28 17:00:00'       (ROS6 tanpa tahun, varian lama)
 *   '2026-12-28 17:00:00'   (ROS7)
 * Comment bebas lain ('VIP Budi', nama pelanggan, catatan
 * manual, tanggal tidak nyata) BUKAN bukti kedaluwarsa: user
 * seperti itu bisa milik orang lain dan tidak boleh terhapus
 * hanya karena Admin mencentang voucher terpakai.
 */
function isMikhmonExpiryComment(comment) {
  const c = String(comment || '').trim();
  let m = c.match(/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\/\s?(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/i);
  if (m) {
    return validExpiryParts(
      m[3] ? Number(m[3]) : null,
      EXPIRY_MONTHS[m[1].toLowerCase()], Number(m[2]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0));
  }
  m = c.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    return validExpiryParts(Number(m[1]), Number(m[2]),
      Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
  }
  return false;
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
  // Voucher terpakai: comment tanggal kedaluwarsa Mikhmon yang
  // sah polanya. DB sudah mencatat terpakai, atau Admin sudah
  // mencentang persetujuan terpakai sesudah cek MikroTik
  // (sinkron DB bisa tertinggal). Comment bebas non-tanggal
  // tidak pernah jadi bukti lewat jalur ini.
  if (isMikhmonExpiryComment(userComment) &&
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
const activeBatchDeletes = new Map();
function getVoucherBatchDeleteProgress(batchId) {
  const st = activeBatchDeletes.get(String(batchId));
  return st ? { ...st.progress } : null;
}
async function deleteVoucherBatchUsers(args = {}) {
  const batch = (args && args.batch) || {};
  const batchId = batch.id ?? batch.batch_id;
  const key = batchId === undefined || batchId === null || String(batchId) === ''
    ? null : String(batchId);
  if (key && activeBatchDeletes.has(key)) {
    const e = new Error('Hapus batch ini sedang berjalan; tunggu sampai selesai, jangan klik dobel.');
    e.code = 'VOUCHER_BATCH_DELETE_IN_PROGRESS';
    e.details = { progress: { ...activeBatchDeletes.get(key).progress } };
    throw e;
  }
  const state = { progress: { batchId: key, phase: 'memeriksa',
    done: 0, total: Array.isArray(args.vouchers) ? args.vouchers.length : 0 } };
  if (key) activeBatchDeletes.set(key, state);
  try {
    return await deleteVoucherBatchUsersInner(args, state);
  } finally {
    if (key) activeBatchDeletes.delete(key);
  }
}
async function deleteVoucherBatchUsersInner(
  { batch, vouchers, routerId, mikrotik, confirmUsed, confirmSkipForeign,
    initialUsers, onProgress } = {}, state) {
  const reportProgress = (phase, done, total) => {
    state.progress = { batchId: state.progress.batchId, phase, done, total };
    if (typeof onProgress === 'function') {
      try { onProgress({ ...state.progress }); } catch (_) {}
    }
  };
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
  // Satu bacaan awal: pemanggil yang baru membaca daftar user
  // untuk cek terpakai menyerahkan bacaannya (initialUsers)
  // supaya daftar ribuan user tidak dibaca berulang.
  const users = Array.isArray(initialUsers) ? initialUsers
    : await mikrotik.getHotspotUsers(routerId, { force: true });
  if (!Array.isArray(users)) throw new Error('Daftar user MikroTik tidak terbaca');
  const byCode = new Map();
  for (const u of users) {
    const code = String((u && u.name) || '');
    if (!code) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(u);
  }
  // FASE 1 periksa SEMUA dulu, belum ada yang dihapus.
  let alreadyMissing = 0;
  const failures = [];
  const skippedForeign = [];
  const foreignFailures = [];
  const missingCodes = [];
  const toDelete = [];
  for (const voucher of list) {
    const code = String((voucher && voucher.code) || '').trim();
    if (!code) { failures.push({ code, reason: 'kode kosong' }); continue; }
    const matches = byCode.get(code) || [];
    if (!matches.length) {
      alreadyMissing++;
      missingCodes.push(code);
      continue;
    }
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
        skippedForeign.push({ code, reason: own.reason,
          comment: String(user.comment || '').trim() });
      } else {
        foreignFailures.push({ code, reason: own.reason, foreign: true });
      }
      continue;
    }
    const userId = user.id || user['.id'];
    if (!userId) { failures.push({ code, reason: 'ID user MikroTik kosong' }); continue; }
    toDelete.push({ code, userId });
  }
  if (foreignFailures.length) {
    // Berhenti SEBELUM satu pun terhapus: tidak ada lagi hapus
    // setengah lalu dialog konfirmasi muncul di tengah.
    const err = new Error(
      `Batch belum dihapus dan belum ada user yang dihapus: `
      + `${foreignFailures.length} kode comment-nya bukan milik batch ini `
      + `(${foreignFailures.map(f => f.code).join(', ')}) dan TIDAK dihapus. `
      + 'Centang persetujuan membiarkan user itu di MikroTik bila batch '
      + 'Billing tetap mau dihapus, atau Batal.');
    err.code = 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED';
    err.details = { total: list.length, deleted: 0, alreadyMissing,
      remaining: foreignFailures.map(f => f.code),
      failures: [...foreignFailures, ...failures], skippedForeign,
      foreignCodes: foreignFailures.map(f => f.code) };
    throw err;
  }
  // FASE 2 hapus user paralel terbatas 4 worker, tanpa cari
  // ulang per kode dan tanpa cek scheduler per kode (scheduler
  // dibersihkan sekali untuk semua di fase 4).
  let deleted = 0;
  const deletedCodes = [];
  const schedulerTentativeCodes = new Set();
  let progressDone = list.length - toDelete.length;
  reportProgress('menghapus user', progressDone, list.length);
  const noteDeleteResult = (code, ok, error) => {
    progressDone++;
    reportProgress('menghapus user', progressDone, list.length);
    if (ok) { deleted++; deletedCodes.push(code); return; }
    const schedulerError = String((error && error.code) || '')
      .startsWith('VOUCHER_SCHEDULER');
    if (schedulerError) schedulerTentativeCodes.add(code);
    failures.push({ code, schedulerTentative: schedulerError,
      reason: String((error && error.message) || error || 'gagal hapus') });
  };
  if (toDelete.length &&
      typeof mikrotik.deleteHotspotUsersBulk === 'function') {
    const results = await mikrotik.deleteHotspotUsersBulk(
      toDelete.map(t => ({ id: t.userId, code: t.code })), routerId,
      { workers: 4 });
    const byId = new Map((Array.isArray(results) ? results : [])
      .map(r => [String(r && r.id), r]));
    for (const t of toDelete) {
      const r = byId.get(String(t.userId));
      if (!r) {
        noteDeleteResult(t.code, false,
          new Error('hasil hapus user tidak terbaca dari MikroTik'));
      } else if (r.ok) noteDeleteResult(t.code, true, null);
      else noteDeleteResult(t.code, false,
        Object.assign(new Error(r.error || 'gagal hapus'),
          { code: r.errorCode || '' }));
    }
  } else if (toDelete.length) {
    let next = 0;
    const worker = async () => {
      while (next < toDelete.length) {
        const t = toDelete[next++];
        try {
          await mikrotik.deleteHotspotUser(t.userId, routerId,
            { skipSchedulerCleanup: true });
          noteDeleteResult(t.code, true, null);
        } catch (e) { noteDeleteResult(t.code, false, e); }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(4, toDelete.length) }, worker));
  }
  // FASE 3 verifikasi baca ulang segar: user milik batch wajib
  // hilang. User asing yang disetujui dibiarkan tidak dihitung.
  reportProgress('memverifikasi', progressDone, list.length);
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
  const remainingSet = new Set(remaining);
  const afterCodes = new Set(after
    .map(u => String((u && u.name) || '')).filter(Boolean));
  for (const code of schedulerTentativeCodes) {
    if (!afterCodes.has(code)) { deleted++; deletedCodes.push(code); }
  }
  // Kode yang user-nya benar-benar sudah tidak ada: scheduler
  // monitor + sesi aktif + cookie bernama kode itu wajib bersih.
  // User asing bernama sama yang masih ada tidak disentuh.
  const cleanupCodes = [...new Set([...deletedCodes, ...missingCodes])]
    .filter(code => !remainingSet.has(code) && !afterCodes.has(code));
  // FASE 4 scheduler monitor sekali baca untuk semua kode.
  reportProgress('membersihkan scheduler', progressDone, list.length);
  let scheduler = { checked: 0, found: 0, deleted: 0,
    verifiedMissing: 0, remaining: [], skippedNonMonitor: [],
    failures: [], unavailable: false };
  if (cleanupCodes.length) {
    try {
      if (typeof mikrotik.deleteVoucherMonitorSchedulersForNames ===
          'function') {
        scheduler = { ...scheduler, ...(await mikrotik
          .deleteVoucherMonitorSchedulersForNames(cleanupCodes, routerId)) };
      } else if (typeof mikrotik.deleteVoucherMonitorSchedulers ===
          'function') {
        scheduler.checked = cleanupCodes.length;
        for (const code of cleanupCodes) {
          try {
            const r = await mikrotik
              .deleteVoucherMonitorSchedulers(code, routerId);
            scheduler.found += Number(r.found) || 0;
            scheduler.deleted += Number(r.deleted) || 0;
            scheduler.verifiedMissing += Number(r.verifiedMissing) || 0;
            scheduler.remaining.push(...(r.remaining || []));
            scheduler.skippedNonMonitor
              .push(...(r.skippedNonMonitor || []));
          } catch (e) {
            scheduler.failures.push({ code,
              reason: String((e && e.message) || e) });
          }
        }
      } else {
        scheduler.unavailable = true;
      }
    } catch (e) {
      scheduler.failures.push({ code: cleanupCodes.join(','),
        reason: String((e && e.message) || e || 'gagal hapus scheduler') });
    }
  }
  const schedulerProblemCodes = new Set([
    ...(scheduler.remaining || []),
    ...(scheduler.skippedNonMonitor || []),
    ...(scheduler.failures || []).map(f => f.code),
  ]);
  for (let i = failures.length - 1; i >= 0; i--) {
    const f = failures[i];
    if (f.schedulerTentative && !scheduler.unavailable &&
        cleanupCodes.includes(f.code) &&
        !schedulerProblemCodes.has(f.code)) {
      failures.splice(i, 1);
    } else if (f.schedulerTentative) {
      delete f.schedulerTentative;
    }
  }
  for (const code of scheduler.remaining || []) {
    if (!failures.some(f => f.code === code)) {
      failures.push({ code,
        reason: 'scheduler monitor masih ada di MikroTik' });
    }
  }
  for (const code of scheduler.skippedNonMonitor || []) {
    if (!failures.some(f => f.code === code)) {
      failures.push({ code,
        reason: 'scheduler bernama kode ini bukan scheduler monitor ' +
          'Mikhmon dan tidak dihapus sembarangan' });
    }
  }
  for (const f of scheduler.failures || []) {
    if (!failures.some(x => x.code === f.code)) {
      failures.push({ code: f.code,
        reason: `scheduler monitor gagal dihapus: ${f.reason}` });
    }
  }
  const schedulerVerified = !scheduler.unavailable &&
    schedulerProblemCodes.size === 0;
  // FASE 5 sesi aktif + cookie sekali baca untuk semua kode:
  // voucher terpakai yang sedang online tidak boleh tetap jalan
  // sesudah user-nya dihapus.
  reportProgress('memutus sesi', progressDone, list.length);
  let sessions = { checked: 0, activeFound: 0, activeDeleted: 0,
    cookieFound: 0, cookieDeleted: 0, remainingActive: [],
    remainingCookies: [], failures: [], unavailable: false };
  if (cleanupCodes.length) {
    if (typeof mikrotik.deleteHotspotSessionsForUsers === 'function') {
      try {
        sessions = { ...sessions, ...(await mikrotik
          .deleteHotspotSessionsForUsers(cleanupCodes, routerId)) };
      } catch (e) {
        sessions.failures.push({ code: cleanupCodes.join(','),
          reason: String((e && e.message) || e || 'gagal memutus sesi') });
      }
    } else {
      sessions.unavailable = true;
    }
  }
  for (const code of sessions.remainingActive || []) {
    failures.push({ code, reason: 'sesi aktif voucher masih ada di MikroTik' });
  }
  for (const code of sessions.remainingCookies || []) {
    failures.push({ code, reason: 'cookie voucher masih ada di MikroTik' });
  }
  for (const f of sessions.failures || []) {
    failures.push({ code: f.code,
      reason: `sesi voucher gagal diputus: ${f.reason}` });
  }
  const sessionVerified = !sessions.unavailable &&
    !(sessions.remainingActive || []).length &&
    !(sessions.remainingCookies || []).length &&
    !(sessions.failures || []).length;
  reportProgress('selesai', list.length, list.length);
  if (failures.length || remaining.length) {
    const err = new Error(
      `Batch belum dihapus: ${deleted} user MikroTik terhapus, `
      + `${alreadyMissing} sudah tidak ada, ${remaining.length} masih ada, `
      + `${scheduler.deleted} scheduler monitor terhapus, `
      + `${sessions.activeDeleted} sesi aktif diputus`
      + (failures.length ? `, gagal: ${failures.map(f => `${f.code} (${f.reason})`).join(', ')}` : '')
      + '. Perbaiki lalu coba hapus lagi; yang sudah terhapus tidak diulang.');
    err.code = 'VOUCHER_BATCH_DELETE_INCOMPLETE';
    err.details = { total: list.length, deleted, alreadyMissing,
      remaining, failures, skippedForeign, scheduler,
      schedulerVerified, sessions, sessionVerified,
      foreignCodes: [] };
    throw err;
  }
  return { total: list.length, deleted, alreadyMissing,
    verifiedMissing: deleted + alreadyMissing,
    skippedForeign, skippedForeignCount: skippedForeign.length,
    scheduler, schedulerVerified,
    schedulerChecked: scheduler.checked,
    schedulerFound: scheduler.found,
    schedulerDeleted: scheduler.deleted,
    schedulerVerifiedMissing: scheduler.verifiedMissing,
    schedulerRemaining: scheduler.remaining,
    schedulerSkippedNonMonitor: scheduler.skippedNonMonitor,
    sessions, sessionVerified,
    sessionsChecked: sessions.checked,
    activeSessionsDeleted: sessions.activeDeleted,
    cookiesDeleted: sessions.cookieDeleted };
}
module.exports = { deleteVoucherBatchUsers, batchCommentOf, voucherOwnership, isMikhmonExpiryComment, getVoucherBatchDeleteProgress };
