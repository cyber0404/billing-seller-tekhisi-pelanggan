'use strict';
/**
 * Selfie absensi teknisi tetap wajib, tetapi tidak boleh dipakai ulang:
 * - waktu ambil foto wajib dikirim dan harus segar (langsung maks 15
 *   menit; antrean offline maks 12 jam karena memang tertunda kirim),
 * - akun pemilik foto wajib sama dengan akun token/sesi yang absen,
 * - berkas foto yang persis sama (sha256) tidak pernah diterima dua
 *   kali, untuk absen masuk/pulang maupun akun lain,
 * - cap waktu ambil yang sama tidak diterima dua kali untuk akun sama
 *   (menutup celah foto sama yang dikompresi ulang).
 * Server tidak bisa membuktikan wajah; yang ditegakkan adalah waktu,
 * akun, dan keunikan berkas/cap waktu.
 */
const DIRECT_MAX_AGE_MS = 15 * 60 * 1000;
const QUEUED_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 120 * 1000; // sama toleransi APK 120 detik (audit 20); lebih dari itu jam HP salah, ditolak jujur

function parseCapturedAt(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return value < 100000000000 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const raw = value.trim();
  if (/^\d{10,16}$/.test(raw)) {
    let ms = Number(raw);
    if (raw.length <= 10) ms *= 1000; // detik -> ms
    return Number.isFinite(ms) ? ms : null;
  }
  // Validasi komponen ketat (audit 13 #26): bulan 13 / 31 Feb /
  // jam 25 tidak boleh rollover diam-diam jadi tanggal lain.
  const validParts = (y, mo, d, h, mi, s) => {
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
    const probe = new Date(Date.UTC(y, mo - 1, d));
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 &&
      probe.getUTCDate() === d;
  };
  // "YYYY-MM-DD HH:mm:ss" tanpa zona dianggap WIB (sama server).
  // Audit46 #9: akhiran WIB/+07/+07:00 sama zona server.
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d{1,3})?(?:\s*(?:WIB|\+07(?::?00)?))?$/i);
  if (m) {
    const sec = +(m[6] || 0);
    if (!validParts(+m[1], +m[2], +m[3], +m[4], +m[5], sec)) return null;
    const frac = m[7] ? Math.round(Number('0' + m[7]) * 1000) : 0;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 7, +m[5], sec) + frac;
  }
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/);
  if (iso) {
    if (!validParts(+iso[1], +iso[2], +iso[3], +iso[4], +iso[5], +iso[6])) return null;
    if (iso[8] !== 'Z') {
      const off = iso[8].replace(':', '');
      const oh = +off.slice(1, 3); const om = +off.slice(3, 5);
      if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null; // format longgar lain ditolak, bukan ditebak Date.parse
}

function formatWib(ms) {
  const d = new Date(ms + 7 * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function selfieError(message) {
  const e = new Error(message);
  e.statusCode = 400;
  return e;
}

/**
 * Validasi metadata selfie. Mengembalikan { capturedAtMs, capturedAtText }.
 * opts: { capturedAt, photoAccountId, accountId, queued, nowMs }
 */
function validateSelfieMeta(opts = {}) {
  const strictId = (v) => {
    if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : 0;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
      const n = Number(v.trim());
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    }
    return 0;
  };
  const accountId = strictId(opts.accountId);
  const photoAccountId = strictId(opts.photoAccountId);
  if (!accountId) throw selfieError('Akun absensi tidak terbaca. Login ulang lalu absen lagi.');
  if (!photoAccountId) {
    throw selfieError('Foto selfie belum terikat akun. Perbarui aplikasi, ambil selfie baru, lalu absen lagi.');
  }
  if (photoAccountId !== accountId) {
    throw selfieError('Foto selfie ini milik akun lain. Ambil selfie baru dengan akun Anda sendiri.');
  }
  const capturedAtMs = parseCapturedAt(opts.capturedAt);
  if (!capturedAtMs) {
    throw selfieError('Waktu ambil foto selfie tidak terbaca. Ambil selfie baru lalu absen lagi.');
  }
  // Audit44 #12: queued 'false' (string truthy) tidak
  // membuka jendela offline 12 jam; nowMs rusak = sekarang.
  const queued44 = opts.queued === true || opts.queued === 1 ||
    ['true', '1', 'yes', 'ya', 'on', 'aktif', 'enabled',
     'offline', 'antrean', 'antrian', 'queued'].includes(
      String(opts.queued || '').trim().toLowerCase()); // Audit46 #9
  const nowRaw = Number(opts.nowMs);
  const nowMs = Number.isFinite(nowRaw) && nowRaw > 0
    ? nowRaw : Date.now();
  const maxAge = queued44 ? QUEUED_MAX_AGE_MS : DIRECT_MAX_AGE_MS;
  if (capturedAtMs > nowMs + MAX_FUTURE_MS) {
    throw selfieError('Waktu foto selfie berada di masa depan. Periksa jam HP, ambil selfie baru, lalu absen lagi.');
  }
  if (nowMs - capturedAtMs > maxAge) {
    throw selfieError(queued44
      ? 'Foto selfie antrean sudah lebih dari 12 jam. Ambil selfie baru lalu absen lagi.'
      : 'Foto selfie sudah lebih dari 15 menit. Ambil selfie baru lalu absen lagi.');
  }
  return { capturedAtMs, capturedAtText: formatWib(capturedAtMs) };
}

function attendanceSelfieColumns(db) {
  try {
    return db.prepare('PRAGMA table_info(attendance)').all().map((c) => c.name);
  } catch (_) { return []; }
}

/** Tolak berkas/cap waktu selfie yang sudah pernah dipakai. */
function assertSelfieNotReused(db, { sha256, capturedAtText, employeeType, employeeId }) {
  const cols = attendanceSelfieColumns(db);
  // Kolom anti-reuse hilang = migrasi belum beres; jangan diam-diam
  // menerima selfie tanpa perlindungan pakai-ulang.
  if (sha256 && !(cols.includes('check_in_photo_sha256') && cols.includes('check_out_photo_sha256'))) {
    throw selfieError('Perlindungan foto selfie server belum siap. Hubungi admin, lalu absen lagi.');
  }
  if (sha256) {
    // Audit44 #12: sha256 kapital/spasi tetap foto sama.
    // Audit46 #9: sha 0x.../berstrip/ber-spasi tetap foto sama.
    const shaNorm = String(sha256).trim().toLowerCase()
      .replace(/^0x/, '').replace(/[\s\-_]/g, '');
    const shaSql46 = (col) =>
      `REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'0x',''),'-',''),' ','')`;
    const dup = db.prepare(
      `SELECT id FROM attendance
        WHERE ${shaSql46('check_in_photo_sha256')} = ?
           OR ${shaSql46('check_out_photo_sha256')} = ?
        LIMIT 1`
    ).get(shaNorm, shaNorm);
    if (dup) {
      throw selfieError('Foto selfie ini sudah pernah dipakai untuk absensi. Ambil selfie baru lalu absen lagi.');
    }
  }
  if (capturedAtText && employeeType && employeeId &&
      !(cols.includes('check_in_photo_captured_at') && cols.includes('check_out_photo_captured_at'))) {
    throw selfieError('Perlindungan foto selfie server belum siap. Hubungi admin, lalu absen lagi.');
  }
  if (capturedAtText && employeeType && employeeId) {
    // Audit42 #7: employee_type legacy kapital/spasi + cap
    // waktu ber-spasi tetap tertangkap anti pakai-ulang.
    const empNorm44 = String(employeeType).trim().toLowerCase()
      .replace(/[\s\-.]+/g, '_'); // Audit46 #9
    const empCanon44 = ({ teknisi: 'technician', tech: 'technician',
      teknisi_lapangan: 'technician', field_technician: 'technician',
      kasir: 'cashier', kolektor: 'collector' })[empNorm44] || empNorm44;
    // Audit46 #9: cap ISO/WIB sama cap WIB tersimpan.
    const capMs46 = parseCapturedAt(capturedAtText);
    const capText46 = capMs46 ? formatWib(capMs46) : String(capturedAtText).trim();
    const dup = db.prepare(
      `SELECT id FROM attendance
         WHERE REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(employee_type, ''))),'-','_'),' ','_'),'.','_')
               IN (?, ?, ?, ?)
           AND employee_id = ?
           AND (TRIM(COALESCE(check_in_photo_captured_at, '')) IN (TRIM(?), TRIM(?))
             OR TRIM(COALESCE(check_out_photo_captured_at, '')) IN (TRIM(?), TRIM(?)))
         LIMIT 1`
    ).get(empCanon44, empNorm44,
      ({ technician: 'teknisi', cashier: 'kasir',
         collector: 'kolektor' })[empCanon44] || empCanon44,
      empCanon44 === 'technician' ? 'tech' : empCanon44,
      employeeId, capturedAtText, capText46, capturedAtText, capText46);
    if (dup) {
      throw selfieError('Foto selfie dengan waktu ambil yang sama sudah pernah dipakai. Ambil selfie baru lalu absen lagi.');
    }
  }
}

module.exports = {
  DIRECT_MAX_AGE_MS, QUEUED_MAX_AGE_MS, MAX_FUTURE_MS,
  parseCapturedAt, formatWib, validateSelfieMeta, assertSelfieNotReused
};
