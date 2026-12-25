'use strict';
/**
 * Penjaga kirim WA manual/template oleh staf (audit putaran 27).
 *
 * waGuard kategori 'manual'/'payment' memang ringan (lolos jam
 * tenang/pause, tanpa dedupe/batas per nomor) karena dirancang
 * untuk Admin dan bukti bayar. Jalur staf yang bisa dipicu peran
 * non-admin (template kasir) TIDAK boleh menumpang kelonggaran
 * itu: dedupe + batas per aktor/nomor ditegakkan di sini secara
 * PERSISTEN (tabel DB, restart tidak mengosongkan hitungan),
 * sebelum pesan masuk antrean waGuard.
 *
 * Klaim dicatat sinkron sebelum pengiriman async dimulai, jadi
 * klik dobel / dua request bersamaan dalam satu proses server
 * tidak sama-sama lolos. Baris 'failed' (gagal/ditahan TERBUKTI
 * belum berangkat) tidak ikut dedupe/batas sehingga retry sah
 * sesudah koneksi pulih tetap bisa; 'pending'/'sent'/'uncertain'
 * ikut, karena pesan mungkin sudah berangkat.
 */
const crypto = require('crypto');

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const RETENTION_MS = 24 * 60 * 60 * 1000;

// Batas bawaan per peran. Kasir ketat (template saja), Admin
// longgar tetapi tetap berbatas agar loop/akun bocor tidak bisa
// membanjiri nomor pelanggan lewat kategori manual.
const LIMITS = {
  cashier: { actorPerHour: 30, phonePerHour: 6, actorPhonePer10Min: 3,
    dedupeWindowMs: DEDUPE_WINDOW_MS },
  admin: { actorPerHour: 120, phonePerHour: 30, actorPhonePer10Min: 10,
    dedupeWindowMs: 30 * 1000 },
};

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS wa_manual_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_key TEXT NOT NULL,
    actor_role TEXT NOT NULL DEFAULT '',
    actor_id TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL,
    customer_id INTEGER,
    template_key TEXT NOT NULL DEFAULT '',
    dedupe_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  )`);
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_wa_manual_dedupe
      ON wa_manual_sends(dedupe_key, created_at)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_wa_manual_actor
      ON wa_manual_sends(actor_key, created_at)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_wa_manual_phone
      ON wa_manual_sends(phone, created_at)`);
  } catch (_) {}
}

function hashText(text) {
  return crypto.createHash('sha256')
    .update(String(text || ''), 'utf8').digest('hex').slice(0, 32);
}

/**
 * Klaim satu kiriman. Mengembalikan salah satu:
 *  { ok:true, id }                       boleh kirim, lalu settle()
 *  { ok:false, duplicate:true, state }   teks sama aktor+nomor sama
 *                                        masih dalam jendela dedupe
 *  { ok:false, rateLimited:true, reason, retryAfterSec }
 */
function claimWaManualSend(db, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const role = String(opts.actorRole || '').toLowerCase();
  const limits = { ...(LIMITS[role] || LIMITS.admin), ...(opts.limits || {}) };
  const actorKey = String(opts.actorKey || (role + ':' + (opts.actorId || '')));
  const phone = String(opts.phone || '').replace(/\D/g, '');
  const dedupeKey = String(opts.dedupeKey || '');
  if (!phone || !dedupeKey) {
    return { ok: false, rateLimited: true, retryAfterSec: 60,
      reason: 'Nomor tujuan/kunci anti-dobel tidak terbaca; WA tidak dikirim.' };
  }
  ensureTable(db);
  try {
    db.prepare('DELETE FROM wa_manual_sends WHERE created_at < ?')
      .run(now - RETENTION_MS);
  } catch (_) {}

  const counted = `state IN ('pending','sent','uncertain')`;
  const dup = db.prepare(
    `SELECT id, state, created_at FROM wa_manual_sends
     WHERE dedupe_key = ? AND ${counted} AND created_at > ?
     ORDER BY id DESC LIMIT 1`
  ).get(dedupeKey, now - limits.dedupeWindowMs);
  if (dup) {
    return { ok: false, duplicate: true, state: dup.state, id: dup.id,
      retryAfterSec: Math.max(1, Math.ceil(
        (dup.created_at + limits.dedupeWindowMs - now) / 1000)) };
  }

  const countSince = (where, params, since) => Number(db.prepare(
    `SELECT COUNT(*) AS c FROM wa_manual_sends
     WHERE ${where} AND ${counted} AND created_at > ?`
  ).get(...params, since).c || 0);
  const oldestSince = (where, params, since) => {
    const row = db.prepare(
      `SELECT MIN(created_at) AS t FROM wa_manual_sends
       WHERE ${where} AND ${counted} AND created_at > ?`
    ).get(...params, since);
    return row && row.t ? Number(row.t) : now;
  };
  const checks = [
    { where: 'actor_key = ? AND phone = ?', params: [actorKey, phone],
      since: now - 10 * 60 * 1000, cap: limits.actorPhonePer10Min,
      windowMs: 10 * 60 * 1000,
      reason: `Batas kirim WA ke nomor ini tercapai (${limits.actorPhonePer10Min} pesan/10 menit per petugas). Tunggu sebentar agar nomor perusahaan tidak kena banned.` },
    { where: 'phone = ?', params: [phone],
      since: now - 3600 * 1000, cap: limits.phonePerHour,
      windowMs: 3600 * 1000,
      reason: `Batas kirim WA ke nomor ini tercapai (${limits.phonePerHour} pesan/jam). Tunggu sebentar agar nomor perusahaan tidak kena banned.` },
    { where: 'actor_key = ?', params: [actorKey],
      since: now - 3600 * 1000, cap: limits.actorPerHour,
      windowMs: 3600 * 1000,
      reason: `Batas kirim WA petugas ini tercapai (${limits.actorPerHour} pesan/jam). Tunggu sebentar agar nomor perusahaan tidak kena banned.` },
  ];
  for (const check of checks) {
    if (countSince(check.where, check.params, check.since) >= check.cap) {
      const oldest = oldestSince(check.where, check.params, check.since);
      return { ok: false, rateLimited: true, reason: check.reason,
        retryAfterSec: Math.max(1, Math.ceil(
          (oldest + check.windowMs - now) / 1000)) };
    }
  }

  const ins = db.prepare(
    `INSERT INTO wa_manual_sends
       (actor_key, actor_role, actor_id, phone, customer_id,
        template_key, dedupe_key, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).run(actorKey, role, String(opts.actorId || ''), phone,
    opts.customerId ? Number(opts.customerId) : null,
    String(opts.templateKey || ''), dedupeKey, now);
  return { ok: true, id: Number(ins.lastInsertRowid) };
}

/** state: 'sent' | 'uncertain' | 'failed' (terbukti belum berangkat). */
function settleWaManualSend(db, id, state) {
  if (!id) return false;
  try {
    ensureTable(db);
    const r = db.prepare(
      `UPDATE wa_manual_sends SET state = ?
       WHERE id = ? AND state = 'pending'`
    ).run(String(state || 'failed'), Number(id));
    return r.changes === 1;
  } catch (_) { return false; }
}

module.exports = {
  claimWaManualSend, settleWaManualSend, hashText,
  LIMITS, DEDUPE_WINDOW_MS,
};
