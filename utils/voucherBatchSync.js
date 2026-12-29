'use strict';
/**
 * Klasifikasi sinkron satu batch voucher terhadap daftar Hotspot Users
 * MikroTik. Murni (tanpa DB) agar bisa diuji fixture.
 *
 * Aturan aman:
 * - Cocok hanya bila kode sama DAN profile hotspot sama dengan profile
 *   batch. Kode yang sama tetapi profile lain (mis. dipindah ke profile
 *   suspended/isolir atau paket lain) tidak boleh menandai voucher
 *   batch ini used/missing — statusnya dibiarkan, dihitung terpisah.
 * - User hotspot disabled (suspended) tanpa bukti pakai tidak mengubah
 *   status voucher; dengan bukti pakai (uptime/comment Mikhmon) tetap
 *   tercatat used, karena vouchernya memang sudah dipakai.
 * - Voucher yang sudah used dan tidak ada lagi di MikroTik (kedaluwarsa
 *   lalu terhapus) tetap used, tidak turun jadi missing.
 * - Kode ganda di MikroTik = ambigu, dilewati.
 * - Missing hanya untuk voucher yang belum pernah used.
 */

function isUsedEvidence(user) {
  const comment = String((user && user.comment) || '');
  const uptime = String((user && user.uptime) || '');
  const byComment = comment
    && !comment.toLowerCase().startsWith('vc')
    && !comment.toLowerCase().startsWith('up');
  const byUptime = uptime && uptime !== '0s' && uptime !== '0' && uptime !== '00:00:00';
  return !!(byComment || byUptime);
}

function isDisabled(user) {
  const d = user && user.disabled;
  return d === true || d === 1 || d === '1'
    || (typeof d === 'string' && ['true', 'yes'].includes(d.trim().toLowerCase()));
}

/**
 * @param {Array} vouchers baris DB {id, code, status, used_at}
 * @param {Array} users hotspot users ternormalisasi {name, profile, comment, uptime, disabled}
 * @param {string} batchProfile profile_name batch
 * @returns {{actions: Array, counts: object}} actions: {id, action, comment, uptime}
 *   action: 'used' | 'seen' | 'missing' | 'keep'
 */
function classifyBatchSync(vouchers, users, batchProfile) {
  const profile = String(batchProfile || '').trim();
  const byName = new Map();
  const duplicates = new Set();
  for (const u of (Array.isArray(users) ? users : [])) {
    const name = String((u && u.name) || '');
    if (!name) continue;
    if (byName.has(name)) duplicates.add(name);
    else byName.set(name, u);
  }

  const counts = {
    total: 0, usedNew: 0, missing: 0, seen: 0,
    profileMismatch: 0, disabled: 0, duplicates: 0, keptUsed: 0, passwordMismatch: 0, healed: 0
  };
  const actions = [];

  for (const v of (Array.isArray(vouchers) ? vouchers : [])) {
    counts.total++;
    const code = String(v.code || '');
    const alreadyUsed = !!v.used_at ||
      String(v.status || '').trim().toLowerCase() === 'used';

    if (duplicates.has(code)) {
      counts.duplicates++;
      actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      continue;
    }
    const u = byName.get(code);
    if (!u) {
      if (alreadyUsed) {
        counts.keptUsed++;
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else if (['pending', 'failed', ''].includes(String(v.status || '').trim().toLowerCase())) {
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else {
        counts.missing++;
        actions.push({ id: v.id, action: 'missing', comment: '', uptime: '' });
      }
      continue;
    }
    const comment = String(u.comment || '');
    const uptime = String(u.uptime || '');
    if (profile && String(u.profile || '').trim() !== profile) {
      // Kode sama, profile beda (termasuk suspended/isolir): bukan bukti
      // untuk batch ini. Jangan used, jangan missing.
      counts.profileMismatch++;
      actions.push({ id: v.id, action: 'keep', comment, uptime });
      continue;
    }
    const dbStatus = String(v.status || '').trim().toLowerCase();
    const needsHeal = ['failed', 'pending', 'missing', ''].includes(dbStatus) && !alreadyUsed;
    // Kepemilikan: password MikroTik terbaca dan beda = user asing
    // kode+profile sama; jangan seen/used/heal, jangan timpa comment.
    if (u.password && v.password && String(u.password) !== String(v.password)) {
      counts.passwordMismatch++;
      actions.push({ id: v.id, action: 'keep', comment, uptime });
      continue;
    }
    if (isUsedEvidence(u) && !alreadyUsed) {
      counts.usedNew++;
      actions.push({ id: v.id, action: 'used', comment, uptime });
    } else if (isDisabled(u) && !alreadyUsed) {
      counts.disabled++;
      actions.push({ id: v.id, action: 'keep', comment, uptime });
    } else if (needsHeal) {
      // Timeout yang sebenarnya sukses / gagal sesaat: terbukti ada
      // di MikroTik profile+password cocok -> siap lagi.
      counts.healed++; counts.seen++;
      actions.push({ id: v.id, action: 'healed', comment, uptime });
    } else {
      counts.seen++;
      actions.push({ id: v.id, action: 'seen', comment, uptime });
    }
  }
  return { actions, counts };
}

/**
 * Bukti user MikroTik benar milik batch ini untuk memindahkan
 * catatan router batch legacy: comment vc-<batch ini>-... atau
 * comment persis yang tercatat di voucher. Kode+profile+password
 * sama saja belum cukup membuktikan router asal voucher jadi.
 */
function hasBatchOwnershipEvidence(actions, vouchers, users, batchId) {
  const voucherById = new Map((Array.isArray(vouchers) ? vouchers : [])
    .map(v => [Number(v && v.id), v]));
  const userByCode = new Map();
  for (const u of (Array.isArray(users) ? users : [])) {
    const code = String((u && u.name) || '');
    if (code && !userByCode.has(code)) userByCode.set(code, u);
  }
  for (const a of (Array.isArray(actions) ? actions : [])) {
    if (!['seen', 'healed', 'used'].includes(a && a.action)) continue;
    const voucher = voucherById.get(Number(a.id));
    if (!voucher) continue;
    const user = userByCode.get(String(voucher.code || ''));
    if (!user) continue;
    const userComment = String(user.comment || '').trim();
    const storedComment = String(voucher.comment || '').trim();
    if (storedComment && userComment === storedComment) return true;
    const m = userComment.match(/^vc-(\d+)-/i);
    if (m && Number(m[1]) === Number(batchId)) return true;
  }
  return false;
}

module.exports = {
  classifyBatchSync, isUsedEvidence, isDisabled,
  hasBatchOwnershipEvidence,
};
