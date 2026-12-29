'use strict';
/**
 * Worker batch voucher SATU jalur web + API.
 *
 * - Duplikat di MikroTik: kode diregenerasi (maks 10 percobaan),
 *   bukan langsung failed. Duplikat yang ternyata voucher batch
 *   ini sendiri (comment+profile cocok, mis. server crash sesudah
 *   MikroTik sukses tetapi sebelum status DB tercatat) diakui
 *   created, tidak dibuatkan kode kedua.
 * - Resume: hanya voucher pending yang diproses. Created/used/
 *   failed tidak disentuh, hitungan dihitung ulang dari status
 *   voucher, jadi menjalankan worker lagi sesudah restart tidak
 *   menggandakan voucher/hitungan.
 * - Batch yatim: batch creating tanpa voucher / voucher kurang
 *   dari qty_total ditutup failed/partial jujur, tidak menggantung
 *   creating selamanya.
 * - Satu batch hanya diproses satu worker dalam proses ini.
 */
const {
  generateVoucherCode, batchFinalStatus, normalizeVoucherCharset,
} = require('./voucherBatchCodes');
const { sanitizeVoucherPrefix } = require('./hotspotLoginQr');
const { buildMikhmonVoucherComment } = require('./voucherSourceSummary');

const runningByDb = new WeakMap();

function isDuplicateVoucherError(err) {
  const msg = String((err && err.message) || err || '').toLowerCase();
  // "profile does not exist" BUKAN duplikat kode.
  if (/profile|server|pool/.test(msg) && /not exist|does not exist|no such/.test(msg)) return false;
  return msg.includes('already') || msg.includes('duplicate') ||
    (/exist/.test(msg) && !/not exist|does not exist/.test(msg));
}

function makeBatchCode(batch) {
  const charset = normalizeVoucherCharset(batch.charset, 'numbers') || 'numbers';
  const prefix = sanitizeVoucherPrefix(batch.prefix || '', charset);
  const codeLength = Math.max(4, Math.min(16,
    Math.floor(Number(batch.code_length)) || 8));
  const coreLen = Math.max(1, codeLength - prefix.length);
  const userCode = prefix + generateVoucherCode(coreLen, charset);
  const passCode = batch.mode === 'member'
    ? generateVoucherCode(coreLen, charset) : userCode;
  return { userCode, passCode };
}

function recountBatch(db, batchId) {
  const batch = db.prepare(
    'SELECT qty_total FROM voucher_batches WHERE id = ?').get(batchId);
  if (!batch) return null;
  const rows = db.prepare(
    'SELECT status, used_at FROM vouchers WHERE batch_id = ?').all(batchId);
  let created = 0;
  let failed = 0;
  let pending = 0;
  for (const row of rows) {
    const status = String(row.status || '').toLowerCase();
    if (row.used_at || ['created', 'used', 'ready', 'seen'].includes(status)) {
      created++;
    } else if (status === 'failed' || status === 'missing') {
      failed++;
    } else {
      pending++;
    }
  }
  const total = Math.max(0, Math.floor(Number(batch.qty_total)) || 0);
  // Baris voucher yang hilang (batch yatim/partial insert) adalah
  // gagal jujur, bukan pending yang tidak akan pernah selesai.
  const missingRows = Math.max(0, total - rows.length);
  if (!pending) failed += missingRows;
  const status = pending
    ? 'creating'
    : batchFinalStatus(created, failed, total);
  try {
    db.prepare(`UPDATE voucher_batches
      SET qty_created = ?, qty_failed = ?, status = ?,
          updated_at = (NOW_LOCAL())
      WHERE id = ?`).run(created, failed, status, batchId);
  } catch (_) {
    // Skema fixture lama tanpa updated_at/NOW_LOCAL tetap dihitung.
    db.prepare(`UPDATE voucher_batches
      SET qty_created = ?, qty_failed = ?, status = ? WHERE id = ?`)
      .run(created, failed, status, batchId);
  }
  return { created, failed, pending, missingRows, status, total };
}

async function processVoucherBatch({
  db, batchId, addHotspotUser, findHotspotUser, resolveRouterId,
  makeCode, logger, poolLimit = 8, retryDelayMs = 1000, maxTransientRetries = 3, includeFailed = false,
} = {}) {
  const id = Number(batchId);
  if (!db || !id || typeof addHotspotUser !== 'function') {
    return { ok: false, reason: 'invalid' };
  }
  let running = runningByDb.get(db);
  if (!running) { running = new Set(); runningByDb.set(db, running); }
  if (running.has(id)) return { ok: true, alreadyRunning: true, batchId: id };
  running.add(id);
  try {
    const batch = db.prepare(
      'SELECT * FROM voucher_batches WHERE id = ?').get(id);
    if (!batch) return { ok: false, reason: 'not_found', batchId: id };

    let routerId = batch.router_id ?? null;
    if (typeof resolveRouterId === 'function') {
      routerId = resolveRouterId(batch);
      if (String(batch.router_id ?? '') !== String(routerId ?? '')) {
        try {
          db.prepare('UPDATE voucher_batches SET router_id = ? WHERE id = ?')
            .run(routerId, id);
          db.prepare('UPDATE vouchers SET router_id = ? WHERE batch_id = ?')
            .run(routerId, id);
        } catch (_) {}
      }
    }

    const pending = db.prepare(
      `SELECT id, code, password, profile_name, comment, status
       FROM vouchers WHERE batch_id = ?
         AND COALESCE(LOWER(status), 'pending') IN (${includeFailed ? "'pending', '', 'failed'" : "'pending', ''"})
       ORDER BY id ASC`).all(id);
    if (!pending.length) {
      const counts = recountBatch(db, id);
      return { ok: true, batchId: id, resumed: 0, ...counts };
    }

    // Tandai creating + hitungan awal dari status nyata sebelum
    // menyentuh MikroTik (resume tidak mengulang yang sudah jadi).
    recountBatch(db, id);
    const existsCode = db.prepare(
      `SELECT 1 FROM vouchers
       WHERE router_id IS ? AND code = ? AND id <> ? LIMIT 1`);
    const updatePendingCode = db.prepare(
      'UPDATE vouchers SET code = ?, password = ?, comment = ? WHERE id = ?');
    const markStatus = db.prepare(
      'UPDATE vouchers SET status = ? WHERE id = ?');
    const genCode = typeof makeCode === 'function'
      ? () => makeCode(batch) : () => makeBatchCode(batch);

    let idx = 0;
    const worker = async () => {
      while (idx < pending.length) {
        const current = pending[idx++];
        const comment = String(current.comment || '').trim() ||
          buildMikhmonVoucherComment({
            batchId: id, date: batch.created_at,
            owner: batch.created_by || 'admin', validity: batch.validity,
          });
        let generated = {
          userCode: current.code,
          passCode: current.password || current.code,
        };
        let settled = false;
        for (let attempt = 1; attempt <= 13 && !settled; attempt++) {
          if (generated.userCode !== current.code &&
              existsCode.get(routerId, generated.userCode, current.id)) {
            generated = genCode();
            continue;
          }
          // Simpan kode calon SEBELUM MikroTik: crash sesudah
          // MikroTik sukses meninggalkan kode yang sama di DB,
          // resume mengenalinya lewat comment, bukan membuat lagi.
          if (generated.userCode !== current.code ||
              generated.passCode !== current.password ||
              comment !== current.comment) {
            try {
              updatePendingCode.run(generated.userCode,
                generated.passCode, comment, current.id);
            } catch (dbErr) {
              // UNIQUE router+code di DB = duplikat lokal: regenerasi.
              if (/unique/i.test(String(dbErr.message || ''))) {
                generated = genCode();
                continue;
              }
              throw dbErr;
            }
          }
          try {
            const userData = {
              server: 'all',
              name: generated.userCode,
              password: generated.passCode,
              profile: batch.profile_name,
              comment,
            };
            if (batch.validity) userData['limit-uptime'] = batch.validity;
            await addHotspotUser(userData, routerId);
            markStatus.run('created', current.id);
            settled = true;
          } catch (err) {
            if (!isDuplicateVoucherError(err)) {
              // Error sesaat MikroTik (timeout/reset/login gagal):
              // retry kode yang sama, jangan permanen failed
              // (minta 500 jadi 300). Duplikat sesudah retry
              // dibuktikan kepemilikannya di cabang bawah.
              if (attempt <= maxTransientRetries) {
                if (retryDelayMs > 0) await new Promise(r => setTimeout(r, retryDelayMs * attempt));
                continue;
              }
              if (logger && logger.warn) {
                logger.warn(`[Batch ${id}] Error adding voucher ` +
                  `••••${String(generated.userCode || '').slice(-2)}: ` +
                  `${err && err.message ? err.message : err}`);
              }
              markStatus.run('failed', current.id);
              settled = true;
              break;
            }
            // Duplikat bisa berarti voucher ini sendiri sudah jadi
            // pada percobaan sebelum crash. Buktikan comment+profile
            // sebelum mengakui; beda pemilik = regenerasi kode baru.
            let ownVoucher = false;
            if (typeof findHotspotUser === 'function') {
              try {
                const existing = await findHotspotUser(
                  generated.userCode, routerId);
                ownVoucher = Boolean(existing &&
                  String(existing.comment || '') === comment &&
                  String(existing.profile || '') ===
                    String(batch.profile_name || '') &&
                  (!existing.password ||
                    String(existing.password) === String(generated.passCode)));
              } catch (_) { ownVoucher = false; }
            }
            if (ownVoucher) {
              markStatus.run('created', current.id);
              settled = true;
              break;
            }
            generated = genCode();
          }
        }
        if (!settled) markStatus.run('failed', current.id);
        recountBatch(db, id);
      }
    };

    const workers = Array.from(
      { length: Math.max(1, Math.min(poolLimit, pending.length)) },
      () => worker());
    await Promise.all(workers);
    const counts = recountBatch(db, id);
    return { ok: true, batchId: id, resumed: pending.length, ...counts };
  } finally {
    running.delete(id);
  }
}

/** Lanjutkan batch creating yatim (restart/setImmediate hilang). */
async function resumeCreatingVoucherBatches(opts = {}) {
  const { db, limit = 20 } = opts;
  if (!db) return { ok: false, resumed: [] };
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT id FROM voucher_batches WHERE status = 'creating'
       ORDER BY id ASC LIMIT ?`).all(Math.max(1, Math.min(100, limit)));
  } catch (_) { return { ok: false, resumed: [] }; }
  const resumed = [];
  for (const row of rows) {
    // Berurutan antar-batch agar MikroTik STB tidak dibanjiri;
    // di dalam batch tetap pool terbatas.
    resumed.push(await processVoucherBatch({ ...opts, batchId: row.id }));
  }
  return { ok: true, resumed };
}

module.exports = {
  isDuplicateVoucherError, makeBatchCode, recountBatch,
  processVoucherBatch, resumeCreatingVoucherBatches,
};
