'use strict';
/**
 * Fondasi Remove & Record (remc) profil voucher: pastikan utuh
 * SEBELUM user voucher dibuat, otomatis tanpa dialog konfirmasi
 * (keputusan Imam 2026-12-30: fondasi memang wajib dan bagus,
 * jadi tidak perlu ditanya lagi).
 *
 * Aturan aman:
 * - Profil sudah remc utuh TIDAK diubah sama sekali.
 * - Profil lama (rem/ntc/ntfc/meta saja): hanya on-login diganti
 *   template remc. Harga/durasi/cost persis dari meta asli
 *   (cadangan Paket Voucher router+profil sama bila meta MikroTik
 *   belum lengkap); rate-limit/shared-users/session-timeout dan
 *   voucher lama tidak disentuh.
 * - Hasil WAJIB terbukti baca ulang dari MikroTik (guard remc +
 *   harga/durasi/cost sama) sebelum pemanggil membuat batch/user.
 * - Gagal di titik mana pun = error manusiawi, pemanggil tidak
 *   membuat batch/user setengah.
 * - Audit dicatat lewat callback pemanggil (aktor sesi/API/seller
 *   diketahui pemanggil); kegagalan audit dilaporkan jujur di
 *   hasil, tidak diklaim tercatat.
 * - Permintaan bersamaan profil yang sama diserialkan per
 *   router+profil agar tidak saling menimpa/audit dobel.
 */
const {
  guardVoucherBatchProfileFoundation,
  parseMikhmonOnLogin,
  resolveVoucherProfileMetadata
} = require('./mikhmonParser');
const { buildMikhmonOnLoginScript } = require('./mikhmonOnLoginTemplate');

const foundationLocks = new Map();

function foundationError(message, statusCode, code) {
  const e = new Error(message);
  e.statusCode = statusCode || 400;
  e.code = code || 'VOUCHER_PROFILE_FOUNDATION_AUTO_FIX_FAILED';
  // Belum ada batch/user/saldo yang dibuat pemanggil pada titik
  // ini; kunci idempotency aman dilepas agar retry bisa jalan.
  e.definiteNoEffect = true;
  return e;
}

async function ensureOnce({ profile, routerId, pkg, mikrotikService, audit }) {
  const profileName = String((profile && profile.name) || '').trim();
  if (!profileName) {
    throw foundationError(
      'Profil voucher belum terbaca dari MikroTik; voucher tidak dibuat. Muat ulang lalu coba lagi.',
      400, 'VOUCHER_PROFILE_NOT_FOUND');
  }
  const before = guardVoucherBatchProfileFoundation(profile);
  if (before.ok) {
    return { ok: true, alreadyOk: true, fixed: false, profile,
      profileName, auditRecorded: null };
  }
  const profileId = profile.id || profile['.id'] || '';
  if (!profileId) {
    throw foundationError(
      `Profil "${profileName}" belum fondasi Remove & Record (remc) utuh dan ID profilnya belum terbaca dari MikroTik, jadi perbaikan otomatis tidak bisa dilakukan. Voucher tidak dibuat; muat ulang profil lalu coba lagi.`,
      502);
  }
  if (!mikrotikService
      || typeof mikrotikService.updateHotspotUserProfile !== 'function'
      || typeof mikrotikService.getHotspotUserProfileById !== 'function') {
    throw foundationError(
      `Profil "${profileName}" belum fondasi Remove & Record (remc) utuh dan jalur perbaikan MikroTik belum tersedia. Voucher tidak dibuat.`,
      502);
  }
  const meta = resolveVoucherProfileMetadata(profile, pkg || null);
  const rawMeta = parseMikhmonOnLogin(
    profile.onLogin || profile['on-login'] || '', { allowZeroPrice: true });
  const price = meta ? Number(meta.price || 0) : 0;
  const validity = meta ? String(meta.validity || '').trim() : '';
  const cost = rawMeta ? Number(rawMeta.cost || 0) : 0;
  const script = buildMikhmonOnLoginScript(
    { price, validity, cost, profileName });
  if (!script) {
    throw foundationError(
      `Harga/durasi profil "${profileName}" belum terbaca dari MikroTik maupun Paket Voucher, jadi fondasi Remove & Record (remc) tidak bisa dibuat otomatis tanpa mengarang. Voucher tidak dibuat; isi Harga/Durasi profil ini di Manajemen MikroTik dulu.`,
      400);
  }
  const planned = guardVoucherBatchProfileFoundation(
    { name: profileName, onLogin: script });
  if (!planned.ok) {
    throw foundationError(
      `Script fondasi Remove & Record (remc) profil "${profileName}" tidak lolos pemeriksaan sendiri; profil dan voucher tidak diubah.`,
      500);
  }

  let auditRecorded = null;
  const recordAudit = (verified, detail) => {
    if (typeof audit !== 'function') return null;
    try {
      return audit({
        action: 'MIKROTIK_HOTSPOT_PROFILE_FIX_FOUNDATION',
        entityType: 'mikrotik_hotspot_profile',
        entityId: profileId,
        details: {
          routerId, profile: profileName, automatic: true,
          fromMode: before.mode, missing: before.missing,
          price, validity, cost, verified: !!verified,
          ...(detail || {})
        }
      }) !== false;
    } catch (_) { return false; }
  };

  try {
    // HANYA on-login. Field lain profil tidak dikirim, jadi
    // rate-limit/shared-users/session-timeout tetap apa adanya.
    await mikrotikService.updateHotspotUserProfile(
      profileId, { 'on-login': script }, routerId);
  } catch (e) {
    auditRecorded = recordAudit(false, { stage: 'update' });
    throw foundationError(
      `Perbaikan otomatis fondasi Remove & Record (remc) profil "${profileName}" gagal dikirim ke MikroTik (${(e && e.message) || e}). Voucher tidak dibuat; periksa koneksi MikroTik lalu coba lagi.`,
      502);
  }

  let after = null;
  try {
    after = await mikrotikService.getHotspotUserProfileById(profileId, routerId);
  } catch (_) { after = null; }
  const verifiedGuard = after
    ? guardVoucherBatchProfileFoundation(after) : null;
  const afterMeta = after ? parseMikhmonOnLogin(
    after.onLogin || after['on-login'] || '', { allowZeroPrice: true }) : null;
  const metaSame = !!(afterMeta
    && Number(afterMeta.price || 0) === price
    && String(afterMeta.validity || '').trim() === validity
    && Number(afterMeta.cost || 0) === cost);
  if (!after || String(after.name || '').trim() !== profileName
      || !verifiedGuard || !verifiedGuard.ok || !metaSame) {
    auditRecorded = recordAudit(false, { stage: 'verify' });
    throw foundationError(
      `On-login profil "${profileName}" sudah dikirim ke MikroTik tetapi baca ulang belum membuktikan fondasi Remove & Record (remc) utuh dengan harga/durasi sama. Voucher tidak dibuat; muat ulang dan periksa profil ini sebelum mencoba lagi.`,
      502);
  }
  auditRecorded = recordAudit(true);
  return {
    ok: true, alreadyOk: false, fixed: true, profile: after,
    profileName, price, validity, cost, auditRecorded,
    fromMode: before.mode, missing: before.missing
  };
}

/**
 * @param {object} opts
 * @param {object} opts.profile baris profil hotspot dari MikroTik
 * @param {*} opts.routerId router tujuan voucher
 * @param {object} [opts.pkg] baris Paket Voucher router+profil sama
 * @param {object} opts.mikrotikService
 * @param {function} [opts.audit] ({action,entityType,entityId,details}) => boolean
 */
function ensureVoucherProfileFoundation(opts = {}) {
  const profile = opts.profile || {};
  const key = String(opts.routerId ?? '') + ':'
    + String(profile.id || profile['.id'] || profile.name || '');
  const previous = foundationLocks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    // Di dalam kunci, baca ulang profil terbaru: permintaan
    // bersamaan yang pertama mungkin sudah memperbaiki profil
    // ini; yang kedua tidak boleh mengubah/audit lagi.
    let current = profile;
    const profileId = profile.id || profile['.id'] || '';
    if (profileId && opts.mikrotikService
        && typeof opts.mikrotikService.getHotspotUserProfileById === 'function'
        && !guardVoucherBatchProfileFoundation(profile).ok) {
      try {
        const fresh = await opts.mikrotikService
          .getHotspotUserProfileById(profileId, opts.routerId);
        if (fresh && String(fresh.name || '').trim()
            === String(profile.name || '').trim()) current = fresh;
      } catch (_) { /* pakai baris awal; ensureOnce menilai lagi */ }
    }
    return ensureOnce({ ...opts, profile: current });
  });
  foundationLocks.set(key, run);
  const cleanup = () => {
    if (foundationLocks.get(key) === run) foundationLocks.delete(key);
  };
  run.then(cleanup, cleanup);
  return run;
}

// Upaya-terbaik untuk fulfillment pesanan yang SUDAH dibayar:
// fondasi remc diperbaiki otomatis bila bisa, tetapi kegagalan
// perbaikan tidak boleh menggagalkan voucher pembeli yang sudah
// membayar (pembayaran tidak disentuh). Kegagalan dicatat lewat
// onError pemanggil agar admin tahu, bukan ditelan diam-diam.
async function tryEnsureVoucherProfileFoundationByName({
  profileName, routerId, pkg, mikrotikService, audit, onError
} = {}) {
  try {
    const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
    const profile = (Array.isArray(profiles) ? profiles : [])
      .find((x) => String((x && x.name) || '').trim()
        === String(profileName || '').trim());
    if (!profile) return { fixed: false, skipped: 'profile-not-found' };
    return await ensureVoucherProfileFoundation({
      profile, routerId, pkg, mikrotikService, audit });
  } catch (e) {
    if (typeof onError === 'function') {
      try { onError(e); } catch (_) {}
    }
    return { fixed: false, error: e.message };
  }
}

module.exports = {
  ensureVoucherProfileFoundation,
  tryEnsureVoucherProfileFoundationByName,
  foundationError
};
