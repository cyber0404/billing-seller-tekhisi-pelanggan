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
 * - Router batch PPPoE/belum teridentifikasi tanpa konfirmasi:
 *   ditolak jujur (pending jadi failed, catatan router tidak
 *   dipindah diam-diam ke Voucher utama), sama web maupun API.
 *   Batch legacy tanpa router hanya diarahkan Voucher utama bila
 *   belum ada voucher jadi; sudah ada yang jadi = router asalnya
 *   tidak diketahui, catatan tidak dipindah dan sisa tidak dibuat
 *   di router tebakan.
 * - Scheduler monitor basi bernama kode dibersihkan sebelum user
 *   dibuat ulang, hanya bila user bernama itu belum ada.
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

/** Penolakan penjaga router voucher: permanen untuk batch ini,
 *  bukan error sesaat yang di-retry dan bukan duplikat kode. */
function isRouterGuardError(err) {
  const code = String((err && err.code) || '');
  if (code.startsWith('VOUCHER_ROUTER_')) return true;
  const msg = String((err && err.message) || err || '');
  return /PERINGATAN: tujuan terpilih adalah MikroTik PPPoE|belum teridentifikasi sebagai MikroTik Voucher|MikroTik Voucher belum teridentifikasi|Router tujuan voucher tidak ditemukan/.test(msg);
}

const BATCH_IDEM_PENDING_TTL_MS = 15 * 60 * 1000;
/**
 * Klaim idempotency batch yang terkunci pending kedaluwarsa.
 * State 'pending' berarti beginEffect belum tercapai, jadi batch
 * jalur klaim itu belum dibuat; sesudah >15 menit dan request
 * pemiliknya tidak lagi jalan di proses ini (crash/restart),
 * klaim boleh diambil alih retry yang sama agar tidak 409
 * selamanya. State 'uncertain' TIDAK diambil alih: efek/batch
 * mungkin sudah ada, mengambilnya bisa mendobelkan batch —
 * itu wilayah penyelesaian operator. Sinkron penuh (tanpa await
 * di antara lookup/release/claim) agar dua retry bersamaan di
 * proses ini tidak saling menghapus klaim baru.
 */
function claimBatchIdempotency(store, scope, fingerprint, opts = {}) {
  const claim = store.claim(scope, fingerprint);
  if (!claim || claim.state !== 'pending') return claim;
  const activeScopes = opts.activeScopes;
  if (activeScopes && activeScopes.has(scope)) return claim;
  if (typeof store.lookup !== 'function' ||
      typeof store.releaseProvenNoEffect !== 'function') return claim;
  const row = store.lookup(scope);
  if (!row || row.state !== 'pending') return claim;
  const updatedAt = Number(row.updated_at || row.created_at || 0);
  const now = Number(opts.now) || Date.now();
  const ttl = Number(opts.ttlMs) > 0
    ? Number(opts.ttlMs) : BATCH_IDEM_PENDING_TTL_MS;
  if (!updatedAt || now - updatedAt <= ttl) return claim;
  const released = store.releaseProvenNoEffect(scope,
    'klaim pending batch >15 menit tanpa beginEffect/batch dan ' +
    'request pemilik tidak jalan lagi; diambil alih retry sama');
  if (!released) return claim;
  const retry = store.claim(scope, fingerprint);
  return retry && retry.state === 'new'
    ? { ...retry, takeoverExpiredPending: true } : retry;
}

function makeBatchCode(batch) {
  const charset = normalizeVoucherCharset(batch.charset, 'numbers') || 'numbers';
  const prefix = sanitizeVoucherPrefix(batch.prefix || '', charset);
  const codeLength = Math.max(4, Math.min(16,
    Math.floor(Number(batch.code_length)) || 6));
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
    if (row.used_at || ['created', 'used', 'ready', 'seen', 'blocked'].includes(status)) {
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
  cleanStaleScheduler,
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

    const pending = db.prepare(
      `SELECT id, code, password, profile_name, comment, status
       FROM vouchers WHERE batch_id = ?
         AND COALESCE(LOWER(status), 'pending') IN (${includeFailed ? "'pending', '', 'failed', 'missing'" : "'pending', ''"})
         ${includeFailed ? 'AND used_at IS NULL' : ''}
       ORDER BY id ASC`).all(id);
    if (!pending.length) {
      const counts = recountBatch(db, id);
      return { ok: true, batchId: id, resumed: 0, ...counts };
    }

    // Penjaga router SATU perilaku web + API. Batch tercatat di
    // router PPPoE/belum teridentifikasi tanpa konfirmasi ditolak
    // jujur: pending ditutup failed (bisa retry-failed sesudah
    // router dibenarkan), catatan router TIDAK dipindah diam-diam
    // ke Voucher utama. Legacy tanpa router hanya diarahkan
    // Voucher utama bila belum ada voucher jadi; bila sudah ada
    // yang jadi, router asal voucher itu tidak diketahui sehingga
    // catatan tidak dipindah dan sisa tidak dibuat di tebakan.
    const originalRouterId = batch.router_id ?? null;
    const originalEmpty = originalRouterId === null ||
      ['', '0', 'all', 'null', 'undefined']
        .includes(String(originalRouterId).trim().toLowerCase());
    const hasMadeVoucher = db.prepare(
      `SELECT 1 FROM vouchers WHERE batch_id = ? AND (
         used_at IS NOT NULL OR
         LOWER(TRIM(COALESCE(status, ''))) IN
           ('created', 'used', 'ready', 'seen', 'unused', 'missing', 'blocked')
       ) LIMIT 1`).get(id);
    const failPendingForRouter = (reason, message) => {
      const mark = db.prepare(
        "UPDATE vouchers SET status = 'failed' WHERE id = ?");
      for (const row of pending) mark.run(row.id);
      const counts = recountBatch(db, id);
      if (logger && logger.warn) {
        logger.warn(`[Batch ${id}] ${message}`);
      }
      return { ok: false, reason, message, batchId: id,
        routerId: originalRouterId, resumed: 0, ...counts };
    };
    let routerId = originalEmpty ? null : originalRouterId;
    let legacyRouterAssigned = false;
    const assignLegacyRouter = (resolved) => {
      if (legacyRouterAssigned || resolved === null ||
          resolved === undefined || String(resolved).trim() === '') return;
      legacyRouterAssigned = true;
      routerId = resolved;
      try {
        db.prepare('UPDATE voucher_batches SET router_id = ? WHERE id = ?')
          .run(resolved, id);
        db.prepare('UPDATE vouchers SET router_id = ? WHERE batch_id = ?')
          .run(resolved, id);
      } catch (_) {}
    };
    if (originalEmpty && hasMadeVoucher) {
      return failPendingForRouter('legacy_router_unknown',
        'Batch legacy tanpa router sudah punya voucher jadi; ' +
        'router asalnya tidak diketahui, catatan tidak dipindah ' +
        'ke Voucher utama dan sisa voucher tidak dibuat. ' +
        'Benerkan router batch ini dulu lalu buat ulang yang gagal.');
    }
    if (typeof resolveRouterId === 'function') {
      let resolved;
      try {
        resolved = resolveRouterId(batch);
      } catch (guardErr) {
        return failPendingForRouter('router_guard',
          String((guardErr && guardErr.message) || guardErr) +
          ' Batch tidak dipindah ke router lain.');
      }
      if (originalEmpty) {
        // Belum ada voucher jadi (dicek di atas): aman diarahkan
        // Voucher utama dan dicatat sebagai router batch ini.
        assignLegacyRouter(resolved);
      } else if (String(resolved ?? '') !== String(originalRouterId ?? '')) {
        return failPendingForRouter('router_guard',
          'Router batch ini tidak sama dengan router tujuan yang ' +
          'terbaca; catatan tidak dipindah diam-diam dan voucher ' +
          'tidak dibuat di router lain.');
      } else {
        routerId = resolved;
      }
    }
    // Tanpa resolveRouterId (jalur API): routerId legacy tetap
    // kosong sampai addHotspotUser melaporkan router efektifnya
    // (Voucher utama) sesudah user pertama benar-benar jadi;
    // router PPPoE/unknown ditolak penjaga di mikrotikService dan
    // ditangani sebagai router_guard di bawah, hasil akhirnya sama.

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
            // Scheduler monitor yatim bernama kode ini (user lama
            // sudah dihapus, masa kalendernya belum habis) wajib
            // dibersihkan sebelum user dibuat ulang, kalau tidak
            // scheduler lama membunuh voucher baru dan on-login
            // tidak membuat scheduler pengganti. Pembersih hanya
            // menghapus bila user bernama itu belum ada; user yang
            // masih ada scheduler-nya tidak disentuh.
            if (typeof cleanStaleScheduler === 'function') {
              const clean = await cleanStaleScheduler(
                generated.userCode, routerId);
              if (clean && !clean.userExists &&
                  Array.isArray(clean.skippedNonMonitor) &&
                  clean.skippedNonMonitor.length) {
                // Scheduler bernama kode ini bukan monitor Mikhmon:
                // jangan dihapus sembarangan dan jangan buat user
                // yang masa kalendernya tidak termonitor; kode
                // diregenerasi seperti tabrakan kode.
                generated = genCode();
                continue;
              }
              if (clean && clean.deleted > 0 && logger && logger.info) {
                logger.info(`[Batch ${id}] Scheduler monitor basi ` +
                  `••••${String(generated.userCode || '').slice(-2)} ` +
                  'dihapus sebelum voucher dibuat ulang.');
              }
            }
            const userData = {
              server: 'all',
              name: generated.userCode,
              password: generated.passCode,
              profile: batch.profile_name,
              comment,
            };
            if (batch.validity) userData['limit-uptime'] = batch.validity;
            const addResult = await addHotspotUser(userData, routerId);
            if (originalEmpty && addResult &&
                addResult.routerId !== undefined) {
              // Legacy belum ada voucher jadi: catat router efektif
              // yang benar-benar dipakai membuat user pertama.
              assignLegacyRouter(addResult.routerId);
            }
            markStatus.run('created', current.id);
            settled = true;
          } catch (err) {
            if (isRouterGuardError(err)) {
              // Router PPPoE/belum teridentifikasi: ditolak jujur,
              // tidak di-retry, tidak diregenerasi, tidak dipindah
              // ke Voucher utama. Sama di jalur web maupun API.
              if (logger && logger.warn) {
                logger.warn(`[Batch ${id}] Router ditolak penjaga: ` +
                  `${err && err.message ? err.message : err}`);
              }
              markStatus.run('failed', current.id);
              settled = true;
              break;
            }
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
  isDuplicateVoucherError, isRouterGuardError, makeBatchCode,
  recountBatch, processVoucherBatch, resumeCreatingVoucherBatches,
  claimBatchIdempotency, BATCH_IDEM_PENDING_TTL_MS,
};
