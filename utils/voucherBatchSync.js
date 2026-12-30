'use strict';
/**
 * Klasifikasi sinkron satu batch voucher terhadap daftar Hotspot Users
 * MikroTik. Murni (tanpa DB) agar bisa diuji fixture.
 *
 * Aturan aman:
 * - Cocok hanya bila kode sama DAN profile hotspot sama dengan profile
 *   batch. Kode yang sama tetapi profile lain (mis. dipindah ke profile
 *   suspended/isolir atau paket lain) tidak boleh menandai voucher
 *   batch ini used/missing.
 * - User hotspot disabled (suspended) tanpa bukti pakai bukan voucher
 *   siap jual; dengan bukti pakai (uptime/comment Mikhmon) tetap
 *   tercatat used, karena vouchernya memang sudah dipakai.
 * - Voucher yang sudah used dan tidak ada lagi di MikroTik (kedaluwarsa
 *   lalu terhapus) tetap used, tidak turun jadi missing.
 * - Kode ganda di MikroTik = ambigu.
 * - Missing hanya untuk voucher yang belum pernah used.
 *
 * Voucher belum terpakai yang user-nya disabled / profile beda /
 * password beda / kode ganda TIDAK boleh tetap berstatus siap
 * (created/ready/seen/unused): cetak dan CSV menyaring hanya dari
 * status DB, jadi status siap palsu berarti kertas/CSV mati bisa
 * terjual. Aksi 'blocked' + status 'blocked' mengeluarkannya dari
 * saringan cetak/CSV (status itu tidak ada di daftar siap) tanpa
 * mengarang used/missing: user-nya ada, hanya tidak bisa dipakai
 * sebagai voucher batch ini. Voucher lama yang sehat tidak berubah
 * (seen/healed/used/missing seperti sebelumnya), voucher yang
 * sudah used tetap used apa pun keadaan user-nya sekarang.
 * Bila penyebabnya beres (user di-enable, profile/password
 * dibenarkan, kode ganda hilang), sinkron berikutnya menyembuhkan
 * 'blocked' jadi siap lagi; bila user-nya hilang sama sekali dan
 * belum pernah used, barulah missing yang jujur.
 *
 * Pemanggil yang menerapkan aksi ke DB wajib menangani 'blocked'
 * (status='blocked', used_at tidak disentuh) — pemanggil lama yang
 * hanya mengenal used/missing/healed/seen akan mengabaikannya
 * seperti 'keep' dan status siap palsu tetap tercetak.
 */

/** Status DB voucher terblokir sinkron: bukan siap cetak/CSV,
 *  bukan used, bukan missing. */
const VOUCHER_BLOCKED_STATUS = 'blocked';
const BLOCKED_REASONS = {
  disabled: 'user MikroTik disabled',
  profile_mismatch: 'profile MikroTik beda dari profile batch',
  password_mismatch: 'password MikroTik beda dari voucher batch ini',
  duplicate: 'kode ganda di MikroTik'
};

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
 *   action: 'used' | 'seen' | 'healed' | 'missing' | 'blocked' | 'keep'
 *   'blocked' membawa status='blocked' + reason (disabled |
 *   profile_mismatch | password_mismatch | duplicate). Comment
 *   user asing (profile/password beda, kode ganda) sengaja
 *   dikosongkan agar tidak tercatat sebagai last_seen_comment
 *   yang kelak terbaca bukti kepemilikan saat hapus batch.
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
    profileMismatch: 0, disabled: 0, duplicates: 0, keptUsed: 0, passwordMismatch: 0, healed: 0,
    blocked: 0
  };
  const actions = [];
  // Belum terpakai + user tidak bisa dipakai sebagai voucher
  // batch ini = blocked (keluar dari cetak/CSV), bukan keep siap.
  const blocked = (v, reason, comment, uptime) => {
    counts.blocked++;
    actions.push({ id: v.id, action: 'blocked',
      status: VOUCHER_BLOCKED_STATUS, reason,
      comment: comment || '', uptime: uptime || '' });
  };

  for (const v of (Array.isArray(vouchers) ? vouchers : [])) {
    counts.total++;
    const code = String(v.code || '');
    const alreadyUsed = !!v.used_at ||
      String(v.status || '').trim().toLowerCase() === 'used';
    const dbStatus = String(v.status || '').trim().toLowerCase();

    if (duplicates.has(code)) {
      counts.duplicates++;
      // Sudah used: riwayat tidak diturunkan. Belum used: ambigu
      // user mana yang asli, jangan siap cetak.
      if (alreadyUsed) {
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else {
        blocked(v, 'duplicate', '', '');
      }
      continue;
    }
    const u = byName.get(code);
    if (!u) {
      if (alreadyUsed) {
        counts.keptUsed++;
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else if (['pending', 'failed', ''].includes(dbStatus)) {
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else {
        // Termasuk 'blocked' yang user-nya kini hilang sama
        // sekali: belum pernah used dan tidak ada di MikroTik,
        // missing adalah keterangan yang jujur (bisa dibuat ulang).
        counts.missing++;
        actions.push({ id: v.id, action: 'missing', comment: '', uptime: '' });
      }
      continue;
    }
    const comment = String(u.comment || '');
    const uptime = String(u.uptime || '');
    if (profile && String(u.profile || '').trim() !== profile) {
      // Kode sama, profile beda (termasuk suspended/isolir): bukan bukti
      // untuk batch ini. Jangan used, jangan missing, jangan siap.
      counts.profileMismatch++;
      if (alreadyUsed) {
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else {
        blocked(v, 'profile_mismatch', '', '');
      }
      continue;
    }
    // 'blocked' ikut sembuh bila penyebabnya sudah beres dan
    // user terbukti cocok lagi (kode+profile+password sama,
    // tidak disabled, belum terpakai).
    const needsHeal = ['failed', 'pending', 'missing', '', VOUCHER_BLOCKED_STATUS]
      .includes(dbStatus) && !alreadyUsed;
    // Kepemilikan: password MikroTik terbaca dan beda = user asing
    // kode+profile sama; jangan seen/used/heal, jangan siap cetak,
    // jangan catat comment asingnya.
    if (u.password && v.password && String(u.password) !== String(v.password)) {
      counts.passwordMismatch++;
      if (alreadyUsed) {
        actions.push({ id: v.id, action: 'keep', comment: '', uptime: '' });
      } else {
        blocked(v, 'password_mismatch', '', '');
      }
      continue;
    }
    if (isUsedEvidence(u) && !alreadyUsed) {
      counts.usedNew++;
      actions.push({ id: v.id, action: 'used', comment, uptime });
    } else if (isDisabled(u) && !alreadyUsed) {
      // Disabled tanpa bukti pakai: user ada dan milik batch ini
      // (profile+password cocok) tetapi tidak bisa login, jadi
      // bukan siap jual dan bukan missing/used.
      counts.disabled++;
      blocked(v, 'disabled', comment, uptime);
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

/**
 * Parse ringan comment generate vc-... untuk keputusan perbaikan
 * comment saat sinkron batch. Bentuk yang dikenal:
 *   vc-<batch>-MM.DD.YY-<seller> <durasi>   (batch fisik)
 *   vc-<seller>-MM.DD.YY <durasi>          (satuan seller/admin)
 *   vc-<seller> <durasi>                   (tanpa tanggal, lama)
 * Nama seller boleh ber-underscore/strip; durasi token terakhir.
 * Sengaja tidak require voucherSourceSummary (file itu require
 * file ini); parse penuh untuk laporan tetap di sana.
 */
function parseVcComment(comment) {
  const c = String(comment || '').trim();
  if (!/^vc(?:-|$|\s)/i.test(c)) return null;
  const dur = String.raw`(?:\d+(?:[smhdw]\d*)+|\d+\s*[- ]\s*(?:jam|hari|menit|minggu|detik))`;
  let m = c.match(new RegExp(
    String.raw`^vc-(\d+)-(\d{1,2})\.(\d{1,2})\.(\d{2,4})-(.+?)(?:\s+${dur}(?:\s+\[\d+\])?|\s+.+?\s+\[\d+\])?$`, 'i'));
  if (m) return { batchId: Number(m[1]), owner: m[5].trim(), dated: true };
  m = c.match(new RegExp(
    String.raw`^vc-(.+?)-(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:\s+${dur}(?:\s+\[\d+\])?|\s+.+?\s+\[\d+\])?$`, 'i'));
  if (m) return { batchId: null, owner: m[1].trim(), dated: true };
  m = c.match(new RegExp(
    String.raw`^vc-([^\s]+?)(?:\s+${dur}(?:\s+\[\d+\])?)?$`, 'i'));
  if (m) return { batchId: null, owner: m[1].trim(), dated: false };
  // vc-... yang tidak terbaca polanya: tetap comment generate
  // seseorang; jangan dianggap kosong/bebas ditimpa.
  return { batchId: null, owner: '', dated: false, unparsed: true };
}

function normVcOwner(owner) {
  return String(owner || '').trim().toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Keputusan perbaikan comment satu voucher saat sinkron batch.
 * Comment vc- adalah ciri omzet seller/batch pemiliknya, jadi
 * sinkron batch ini TIDAK boleh menimpa comment yang menunjuk
 * batch lain atau seller lain — itu memindahkan atribusi omzet
 * diam-diam. Yang boleh diperbaiki hanya:
 *   - comment kosong (user terbukti milik batch ini oleh
 *     klasifikasi: kode+profile+password cocok, belum terpakai);
 *   - comment batch ini sendiri / seller yang sama yang formatnya
 *     belum baku (tanggal/durasi salah);
 *   - cap admin pembuat yang salah (mis. vc-Cyber pada batch
 *     seller Adhar): owner cap = created_by batch, bukan seller.
 * Comment non-vc (kedaluwarsa Mikhmon/catatan bebas) tidak
 * disentuh. desiredOwner kosong = pemilik batch tidak terbukti,
 * perbaikan ditahan daripada mengarang atribusi.
 *
 * @returns {{action:'keep'|'repair'|'skip', reason:string}}
 *   keep   = sudah persis desired, tidak perlu tulis MikroTik
 *   repair = aman ditulis desired
 *   skip   = jangan timpa (reason: foreign_batch|foreign_seller|
 *            non_vc|owner_unknown|unparsed_vc)
 */
function decideBatchCommentRepair({ batchId, currentComment,
  desiredComment, desiredOwner, createdBy } = {}) {
  const current = String(currentComment || '').trim();
  const desired = String(desiredComment || '').trim();
  if (!desired || !String(desiredOwner || '').trim()) {
    return { action: 'skip', reason: 'owner_unknown' };
  }
  if (current === desired) return { action: 'keep', reason: 'already_desired' };
  if (!current) return { action: 'repair', reason: 'empty' };
  const parsed = parseVcComment(current);
  if (!parsed) return { action: 'skip', reason: 'non_vc' };
  if (parsed.batchId !== null && parsed.batchId !== undefined) {
    if (Number(parsed.batchId) !== Number(batchId)) {
      return { action: 'skip', reason: 'foreign_batch' };
    }
    // Batch ini sendiri: sellernya tetap harus sama.
    return normVcOwner(parsed.owner) === normVcOwner(desiredOwner)
      ? { action: 'repair', reason: 'same_batch_same_seller' }
      : { action: 'skip', reason: 'foreign_seller' };
  }
  if (parsed.unparsed || !parsed.owner) {
    return { action: 'skip', reason: 'unparsed_vc' };
  }
  const owner = normVcOwner(parsed.owner);
  if (owner === normVcOwner(desiredOwner)) {
    return { action: 'repair', reason: 'same_seller' };
  }
  // Cap salah pembuat batch (admin yang membuatkan batch seller)
  // bukan atribusi seller lain; hanya bentuk tanpa tanggal
  // (vc-Cyber 7h) yang dikenal sebagai cap salah itu. Bentuk
  // bertanggal vc-<nama>-tanggal adalah generate satuan nama
  // itu sendiri, tidak ditimpa walau namanya = created_by.
  if (!parsed.dated && createdBy
      && owner === normVcOwner(createdBy)) {
    return { action: 'repair', reason: 'creator_stamp' };
  }
  return { action: 'skip', reason: 'foreign_seller' };
}

/**
 * Pemilik comment yang terbukti untuk satu batch, urutan bukti:
 * seller tersimpan batch (created_by_agent_id -> agents) di atas
 * segalanya; comment tercatat voucher hanya bila menunjuk batch
 * ini sendiri (atau satuan tanpa batch) — comment batch lain
 * yang terlanjur tercatat tidak mewariskan sellernya; terakhir
 * created_by hanya untuk stok admin (tanpa seller). Batch seller
 * yang sellernya tidak terbaca = null (jangan cap admin).
 */
function trustedBatchCommentOwner({ batch, storedComment, sellerName } = {}) {
  const b = batch || {};
  const seller = String(sellerName || '').trim();
  if (seller) return seller;
  const hasSeller = b.created_by_agent_id !== null
    && b.created_by_agent_id !== undefined
    && String(b.created_by_agent_id).trim() !== ''
    && Number(b.created_by_agent_id) > 0;
  const stored = parseVcComment(storedComment);
  if (stored && stored.owner && !stored.unparsed) {
    // Hanya comment yang menunjuk batch ini sendiri yang
    // mewariskan sellernya. Comment satuan/batch lain yang
    // terlanjur tercatat bukan bukti pemilik batch ini.
    if (stored.batchId !== null && stored.batchId !== undefined
        && Number(stored.batchId) === Number(b.id)) {
      return stored.owner;
    }
    if (!hasSeller && (stored.batchId === null
        || stored.batchId === undefined)
        && normVcOwner(stored.owner) === normVcOwner(b.created_by)) {
      return stored.owner;
    }
  }
  if (hasSeller) return null;
  return String(b.created_by || '').trim() || null;
}

module.exports = {
  classifyBatchSync, isUsedEvidence, isDisabled,
  hasBatchOwnershipEvidence,
  parseVcComment, decideBatchCommentRepair, trustedBatchCommentOwner,
  VOUCHER_BLOCKED_STATUS, BLOCKED_REASONS,
};
