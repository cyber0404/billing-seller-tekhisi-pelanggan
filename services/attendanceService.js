const db = require('../config/database');
const { getSetting, getCurrentDateInTimezone, parseDateInTimezone } = require('../config/settingsManager');

// Audit41 #1: SATU definisi sesi absen aktif di inti service.
// Baris legacy status ' Checked_In ' dan check_out_time ''
// / spasi (bukan NULL) adalah sesi AKTIF yang sama di
// check-in (anti dobel), check-out, gerbang tugas, GPS, dan
// koreksi/hapus Admin. employee_type legacy kapital/spasi
// juga orang yang sama.
const ACTIVE_ATTENDANCE_SQL =
  "LOWER(TRIM(COALESCE(status, ''))) = 'checked_in' " +
  "AND NULLIF(TRIM(check_out_time), '') IS NULL";
const SAME_EMPLOYEE_SQL =
  "LOWER(TRIM(COALESCE(employee_type, ''))) = " +
  "LOWER(TRIM(COALESCE(?, ''))) AND employee_id = ?";
function normalizeAttendanceRow(row) {
  if (!row) return row;
  const status = String(row.status || '').trim().toLowerCase();
  const checkedOut = Boolean(String(row.check_out_time || '').trim());
  return { ...row,
    employee_type: String(row.employee_type || '').trim().toLowerCase(),
    status: status === 'checked_in' && checkedOut
      ? 'checked_out' : status,
    check_out_time: checkedOut ? row.check_out_time : null };
}
function isActiveAttendanceRow(row) {
  return Boolean(row) &&
    String(row.status || '').trim().toLowerCase() === 'checked_in' &&
    !String(row.check_out_time || '').trim();
}

/**
 * ATTENDANCE SERVICE
 * Mengelola absensi karyawan (teknisi, admin, cashier, collector)
 */

// Calculate distance between two coordinates (Haversine formula)
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Radius of Earth in kilometers
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  const distance = R * c * 1000; // Convert to meters
  return distance;
}

// Validate if location is within allowed radius
function strictCoord(v, min, max) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(v.trim())) n = Number(v.trim());
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}
// Radius absensi sah hanya rentang UI admin 10-1000 meter,
// ditegakkan di server (audit putaran 22): nilai restore/DB
// di luar rentang (mis. 100000) tidak melonggarkan geofencing,
// absensi gagal tertutup sampai admin membetulkan pengaturan.
const ATTENDANCE_RADIUS_MIN_M = 10;
const ATTENDANCE_RADIUS_MAX_M = 1000;
function parseAttendanceRadius(raw) {
  const n = typeof raw === 'number' ? raw
    : (/^\d+(\.\d+)?$/.test(String(raw ?? '').trim())
      ? Number(String(raw).trim()) : NaN);
  return Number.isFinite(n) &&
    n >= ATTENDANCE_RADIUS_MIN_M && n <= ATTENDANCE_RADIUS_MAX_M ? n : null;
}
// Audit36 #3: setting tersimpan bisa boolean true (settings.json)
// bukan string 'true'; dulu === 'true' membuat geofencing mati
// diam-diam. Nilai tak dikenal = aktif (gagal tertutup), hanya
// false eksplisit yang mematikan.
function geofencingEnabled() {
  const raw = getSetting('attendance_geofencing', 'true');
  if (raw === false || raw === 0) return false;
  const v = String(raw ?? '').trim().toLowerCase();
  return !['false', '0', 'no', 'off', 'nonaktif', 'tidak'].includes(v); // Audit44 integrasi: 'tidak' mati sama definisi boolean
}
function validateLocation(lat, lng) {
  const officeLat = strictCoord(getSetting('office_lat', '0'), -90, 90);
  const officeLng = strictCoord(getSetting('office_lng', '0'), -180, 180);
  const allowedRadius = parseAttendanceRadius(getSetting('attendance_radius', '100'));
  if (!geofencingEnabled()) return { valid: true, distance: 0, message: 'Pagar lokasi (geofence) absensi nonaktif' };
  // Paket teknisi 2027-01-01: geofence AKTIF tetapi titik kantor
  // kosong/tidak terbaca = gagal tertutup. Dulu valid dari mana
  // saja diam-diam; sekarang absensi ditolak jujur sampai admin
  // mengisi office_lat/office_lng di Pengaturan web (satu sumber
  // yang sama dengan policy radius APK teknisi).
  if (officeLat === null || officeLng === null || (officeLat === 0 && officeLng === 0)) {
    return { valid: false, distance: 0, code: 'OFFICE_LOCATION_NOT_SET',
      message: 'Pagar lokasi absensi aktif tetapi titik kantor belum diatur admin. Hubungi admin untuk mengisi lokasi kantor di Pengaturan, lalu absen lagi.' };
  }
  if (allowedRadius === null) {
    return { valid: false, distance: 0, message: 'Radius absensi di pengaturan belum terbaca. Hubungi admin.' };
  }
  const la = strictCoord(lat, -90, 90);
  const ln = strictCoord(lng, -180, 180);
  if (la === null || ln === null || (la === 0 && ln === 0)) {
    return { valid: false, distance: 0, message: 'Lokasi GPS wajib terbaca untuk absensi. Nyalakan GPS lalu coba lagi.' };
  }
  const distance = calculateDistance(officeLat, officeLng, la, ln);
  if (!Number.isFinite(distance)) {
    return { valid: false, distance: 0, message: 'Koordinat GPS tidak valid' };
  }
  if (distance <= allowedRadius) {
    return { valid: true, distance: Math.round(distance),
      message: `Dalam radius absensi (${Math.round(distance)} m dari kantor)` };
  }
  return { valid: false, distance: Math.round(distance),
    message: `Terlalu jauh dari kantor (${Math.round(distance)} m, maksimal ${allowedRadius} m). Dekati titik absensi lalu coba lagi.` };
}

// Create attendance record (check-in)
function attendanceHasColumn(name) {
  try {
    return db.prepare('PRAGMA table_info(attendance)').all().some(c => c.name === name);
  } catch (_) { return false; }
}

// Anti-balapan pakai-ulang selfie: hash dicek ULANG di dalam
// transaksi yang sama dengan tulisnya (masuk+pulang, semua akun),
// dan index unik hash+akun di database menolak yang kalah balapan
// dengan pesan ramah 400, bukan error mentah 500.
function assertPhotoHashUnused(photoSha256, excludeAttendanceId) {
  const hash = String(photoSha256 || '').trim();
  if (!hash || !attendanceHasColumn('check_in_photo_sha256')) return;
  const dup = db.prepare(
    `SELECT id FROM attendance
      WHERE (check_in_photo_sha256 = ? OR check_out_photo_sha256 = ?)
        AND (? IS NULL OR id <> ?)
      LIMIT 1`).get(hash, hash,
        excludeAttendanceId || null, excludeAttendanceId || null);
  if (dup) {
    const e = new Error('Foto selfie ini sudah pernah dipakai untuk absensi. Ambil selfie baru lalu absen lagi.');
    e.statusCode = 400;
    throw e;
  }
}
function mapPhotoHashConstraint(e) {
  if (e && /Foto selfie sudah pernah dipakai/i.test(String(e.message || ''))) {
    const err = new Error('Foto selfie ini sudah pernah dipakai untuk absensi. Ambil selfie baru lalu absen lagi.');
    err.statusCode = 400;
    return err;
  }
  if (e && /UNIQUE constraint failed/i.test(String(e.message || '')) &&
      /attendance|photo_sha256/i.test(String(e.message || ''))) {
    const err = new Error('Foto selfie ini sudah pernah dipakai untuk absensi. Ambil selfie baru lalu absen lagi.');
    err.statusCode = 400;
    return err;
  }
  return e;
}


// Audit 22 #7: absen OFFLINE (antrean sync APK) tercatat pada
// waktu selfie terverifikasi (photoCapturedAt), bukan waktu
// sinkron ke server, dengan penanda offline. Jalur langsung
// tetap NOW_LOCAL. recordedAt hanya dihormati bila offlineSync
// eksplisit dari pemanggil yang sudah memvalidasi selfie
// (akun pemilik + anti pakai ulang + maks 12 jam antrean);
// masa depan >120 detik tetap ditolak di sini juga.
function ensureAttendanceOfflineColumns() {
  for (const col of ['check_in_offline', 'check_out_offline']) {
    if (!attendanceHasColumn(col)) {
      db.exec(`ALTER TABLE attendance ADD COLUMN ${col} INTEGER DEFAULT 0`);
    }
  }
}
function offlineRecordedAt(data) {
  if (!data || data.offlineSync !== true) return null;
  const raw = String(data.recordedAt || '').trim();
  const parsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? parseDateInTimezone(raw) : null;
  if (!parsed || !Number.isFinite(parsed.getTime())) {
    const e = new Error('Waktu selfie absen offline tidak terbaca. Ambil selfie baru lalu absen lagi.');
    e.statusCode = 400;
    throw e;
  }
  if (parsed.getTime() > Date.now() + 120 * 1000) {
    const e = new Error('Waktu foto selfie berada di masa depan. Periksa jam HP, ambil selfie baru, lalu absen lagi.');
    e.statusCode = 400;
    throw e;
  }
  if (Date.now() - parsed.getTime() > 12 * 60 * 60 * 1000) {
    const e = new Error('Foto selfie antrean sudah lebih dari 12 jam. Ambil selfie baru lalu absen lagi.');
    e.statusCode = 400;
    throw e;
  }
  return { text: raw, date: parsed };
}

function checkIn(data) {
  // Validate location
  const locationCheck = validateLocation(data.lat, data.lng);
  if (!locationCheck.valid) {
    throw new Error(locationCheck.message);
  }
  const recorded = offlineRecordedAt(data);
  ensureAttendanceOfflineColumns();
  const withSelfieMeta = attendanceHasColumn('check_in_photo_sha256');
  const stmt = db.prepare(withSelfieMeta ? `
    INSERT INTO attendance (
      employee_type, employee_id, employee_name,
      check_in_time, check_in_lat, check_in_lng, check_in_note, check_in_photo,
      check_in_photo_sha256, check_in_photo_captured_at, check_in_offline
    ) VALUES (?, ?, ?, COALESCE(?, NOW_LOCAL()), ?, ?, ?, ?, ?, ?, ?)
  ` : `
    INSERT INTO attendance (
      employee_type, employee_id, employee_name,
      check_in_time, check_in_lat, check_in_lng, check_in_note, check_in_photo,
      check_in_offline
    ) VALUES (?, ?, ?, COALESCE(?, NOW_LOCAL()), ?, ?, ?, ?, ?)
  `);

  const args = [
    data.employee_type,
    data.employee_id,
    data.employee_name,
    recorded ? recorded.text : null,
    data.lat || '',
    data.lng || '',
    data.note || '',
    data.photo || ''
  ];
  if (withSelfieMeta) args.push(data.photoSha256 || '', data.photoCapturedAt || '');
  args.push(recorded ? 1 : 0);
  try {
    return db.transaction(() => {
      const open = db.prepare(
        `SELECT id, check_in_time FROM attendance
          WHERE ${SAME_EMPLOYEE_SQL}
           AND ${ACTIVE_ATTENDANCE_SQL} LIMIT 1`
      ).get(data.employee_type, data.employee_id);
      if (open) {
        // Sesi zombie: sebut tanggal sesi + arahan absen pulang
        // dulu, bukan pesan generik (anomali teknisi 31 Des).
        const openDate = String(open.check_in_time || '').slice(0, 10);
        const todayDate = db.prepare(
          'SELECT date(NOW_LOCAL()) AS d').get().d;
        const e = new Error(openDate && openDate < todayDate
          ? `Anda masih absen masuk sejak ${openDate} dan belum absen pulang. Absen pulang dulu untuk menutup sesi ${openDate}, baru absen masuk lagi hari ini.`
          : 'Anda sudah absen masuk dan belum absen pulang.');
        e.statusCode = 400;
        if (openDate && openDate < todayDate) {
          e.code = 'ATTENDANCE_ZOMBIE';
          e.sessionDate = openDate;
        }
        throw e;
      }
      if (recorded) {
        // Selfie offline tidak boleh menimpa sesi yang sudah
        // selesai sesudah waktu selfie itu (sync sangat terlambat
        // sesudah absen online berikutnya): tolak jujur.
        const lastOut = db.prepare(
          `SELECT check_out_time FROM attendance
            WHERE ${SAME_EMPLOYEE_SQL}
              AND NULLIF(TRIM(check_out_time), '') IS NOT NULL
            ORDER BY check_out_time DESC, id DESC LIMIT 1`
        ).get(data.employee_type, data.employee_id);
        const lastOutDate = lastOut
          ? parseDateInTimezone(lastOut.check_out_time) : null;
        if (lastOutDate && recorded.date <= lastOutDate) {
          const e = new Error('Waktu selfie absen masuk offline tidak sesudah absen pulang terakhir. Hubungi admin untuk koreksi absensi.');
          e.statusCode = 400;
          throw e;
        }
      }
      assertPhotoHashUnused(data.photoSha256, null);
      return stmt.run(...args);
    })();
  } catch (e) { throw mapPhotoHashConstraint(e); }
}

// Audit38 #10: checkout berhari-hari (lupa pulang) tidak
// boleh jadi durasi/lembur payroll berhari-hari. Durasi
// tercatat dibatasi jujur maks 24 jam, durasi mentah +
// tanda review disimpan untuk koreksi Admin.
const ATTENDANCE_DURATION_CAP_MINUTES = 24 * 60;
function ensureDurationReviewColumns() {
  for (const [col, ddl] of [
    ['work_duration_raw_minutes', 'INTEGER'],
    ['duration_review_required', 'INTEGER DEFAULT 0']
  ]) {
    if (!attendanceHasColumn(col)) {
      try { db.exec(`ALTER TABLE attendance ADD COLUMN ${col} ${ddl}`); }
      catch (_) {}
    }
  }
}
function cappedAttendanceDuration(rawDuration) {
  const raw = Number.isFinite(rawDuration) ? Math.floor(rawDuration) : 0;
  return {
    rawMinutes: raw,
    durationMinutes: Math.min(Math.max(raw, 0),
      ATTENDANCE_DURATION_CAP_MINUTES),
    reviewRequired: raw > ATTENDANCE_DURATION_CAP_MINUTES || raw <= 0
  };
}

// Update attendance record (check-out)
function checkOut(attendanceId, data) {
  const attendance = db.prepare('SELECT * FROM attendance WHERE id = ?').get(attendanceId);
  if (!attendance) {
    throw new Error('Data absensi tidak ditemukan.');
  }
  
  if (String(attendance.status || '').trim().toLowerCase() === 'checked_out' ||
      String(attendance.check_out_time || '').trim()) {
    throw new Error('Sudah absen pulang.');
  }
  
  // Validate location for check-out
  const locationCheck = validateLocation(data.lat, data.lng);
  if (!locationCheck.valid) {
    throw new Error(locationCheck.message);
  }
  
  // Durasi dari cap foto offline / waktu server langsung,
  // terhadap check_in_time yang juga cap selfie bila masuknya
  // offline (audit 22 #7), bukan dari waktu sinkron.
  const recorded = offlineRecordedAt(data);
  ensureAttendanceOfflineColumns();
  const checkInTime = parseDateInTimezone(attendance.check_in_time);
  const checkOutTime = recorded ? recorded.date : new Date();
  if (recorded && checkInTime && recorded.date <= checkInTime) {
    const e = new Error('Waktu selfie absen pulang offline tidak sesudah absen masuk. Ambil selfie baru lalu absen lagi.');
    e.statusCode = 400;
    throw e;
  }
  const rawDuration = Math.floor((checkOutTime - checkInTime) / 1000 / 60);
  const cappedDuration = cappedAttendanceDuration(rawDuration);
  const durationMinutes = cappedDuration.durationMinutes;
  ensureDurationReviewColumns();

  const withSelfieMeta = attendanceHasColumn('check_out_photo_sha256');
  const stmt = db.prepare(withSelfieMeta ? `
    UPDATE attendance
    SET check_out_time = COALESCE(?, NOW_LOCAL()),
        check_out_lat = ?,
        check_out_lng = ?,
        check_out_note = ?,
        check_out_photo = ?,
        check_out_photo_sha256 = ?,
        check_out_photo_captured_at = ?,
        check_out_offline = ?,
        work_duration_minutes = ?,
        status = 'checked_out'
    WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'checked_in' AND NULLIF(TRIM(check_out_time), '') IS NULL
  ` : `
    UPDATE attendance
    SET check_out_time = COALESCE(?, NOW_LOCAL()),
        check_out_lat = ?,
        check_out_lng = ?,
        check_out_note = ?,
        check_out_photo = ?,
        check_out_offline = ?,
        work_duration_minutes = ?,
        status = 'checked_out'
    WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'checked_in' AND NULLIF(TRIM(check_out_time), '') IS NULL
  `);

  const args = [
    recorded ? recorded.text : null,
    data.lat || '',
    data.lng || '',
    data.note || '',
    data.photo || ''
  ];
  if (withSelfieMeta) args.push(data.photoSha256 || '', data.photoCapturedAt || '');
  args.push(recorded ? 1 : 0, durationMinutes, attendanceId);
  let info;
  try {
    info = db.transaction(() => {
      // Baris ini sendiri dikecualikan agar hash masuknya sendiri
      // tidak dianggap duplikat; hash pulang yang sama dengan foto
      // masuk baris yang sama tetap tertangkap cek pemanggil +
      // index unik, dan di sini dicek eksplisit:
      const hash = String(data.photoSha256 || '').trim();
      if (hash && attendance.check_in_photo_sha256 === hash) {
        const e = new Error('Foto selfie ini sudah pernah dipakai untuk absensi. Ambil selfie baru lalu absen lagi.');
        e.statusCode = 400;
        throw e;
      }
      assertPhotoHashUnused(data.photoSha256, attendanceId);
      const info = stmt.run(...args);
      if (!info || info.changes !== 1) {
        const e = new Error('Absensi ini sudah pulang / berubah. Muat ulang status absensi.');
        e.statusCode = 409;
        throw e;
      }
      if (attendanceHasColumn('work_duration_raw_minutes') &&
          attendanceHasColumn('duration_review_required')) {
        db.prepare(`UPDATE attendance
          SET work_duration_raw_minutes = ?,
              duration_review_required = ?
          WHERE id = ?`).run(cappedDuration.rawMinutes,
            cappedDuration.reviewRequired ? 1 : 0, attendanceId);
      }
      try {
    info.durationMinutes = durationMinutes;
    info.rawDurationMinutes = cappedDuration.rawMinutes;
    info.durationReviewRequired = cappedDuration.reviewRequired;
    if (cappedDuration.reviewRequired) {
      info.durationReviewMessage =
        'Durasi absensi lebih dari 24 jam / tidak wajar: ' +
        'tercatat dibatasi 24 jam dan perlu review Admin ' +
        'sebelum payroll.';
    }
  } catch (_) {}
  return info;
    })();
  } catch (e) { throw mapPhotoHashConstraint(e); }
  // Audit 31: absen pulang menghentikan berbagi lokasi live
  // teknisi di titik sentral ini, jadi checkout web sama
  // dengan checkout API (dulu web tidak memanggil stop,
  // lokasi tetap tampil live sesudah pulang). Kegagalan stop
  // tidak membatalkan absensi yang sudah tercatat.
  if (String(attendance.employee_type || '').trim().toLowerCase() === 'technician') {
    try {
      require('./techLocationService').stop(attendance.employee_id);
    } catch (_) {}
  }
  return info;
}

// SATU definisi sesi absen untuk gerbang tugas, status,
// check-in, dan check-out (APK v187): absen masuk kemarin TIDAK
// berlaku hari ini. Sesi terbuka dari tanggal sebelumnya =
// zombie (lupa pulang): tugas terkunci sampai sesi itu ditutup
// (absen pulang) lalu absen masuk baru hari ini. Baris zombie
// tetap terbaca sebagai `active` agar check-out/koreksi admin
// menutup baris yang benar, tetapi checkedIn/tasksLocked
// tidak lagi menganggapnya bertugas.
function getActiveAttendance(employeeType, employeeId) {
  return normalizeAttendanceRow(db.prepare(`
    SELECT * FROM attendance
    WHERE ${SAME_EMPLOYEE_SQL}
      AND ${ACTIVE_ATTENDANCE_SQL}
    ORDER BY id DESC LIMIT 1
  `).get(employeeType, employeeId)) || null;
}

function getAttendanceSessionState(employeeType, employeeId) {
  const todayDate = db.prepare('SELECT date(NOW_LOCAL()) AS d').get().d;
  const active = getActiveAttendance(employeeType, employeeId);
  const today = normalizeAttendanceRow(db.prepare(`
    SELECT * FROM attendance
    WHERE ${SAME_EMPLOYEE_SQL}
      AND date(check_in_time) = date(NOW_LOCAL())
    ORDER BY id DESC LIMIT 1
  `).get(employeeType, employeeId)) || null;
  const current = active || today;
  const sessionDate = current ? String(current.check_in_time || '').slice(0, 10) : null;
  const activeDate = active ? String(active.check_in_time || '').slice(0, 10) : null;
  const zombieSession = Boolean(active && activeDate && activeDate < todayDate);
  const checkedInToday = Boolean(active && activeDate === todayDate);
  return {
    active,
    today,
    current,
    todayDate,
    sessionDate,
    checkedIn: checkedInToday,
    tasksLocked: !checkedInToday,
    // Sesi terbuka dimulai sebelum hari ini (zombie lupa pulang).
    previousDaySession: zombieSession,
    zombieSession,
    // Sesi terbuka >1 hari: tetap zombie, label basi lama dipertahankan.
    staleSession: Boolean(active && activeDate &&
      activeDate < new Date(Date.parse(todayDate + 'T00:00:00Z') - 86400000)
        .toISOString().slice(0, 10)),
    status: zombieSession ? 'zombie'
      : active ? 'checked_in' : (today ? today.status : 'none')
  };
}

/**
 * Operasi sync pada cap waktu WIB tertentu sah hanya bila saat
 * itu teknisi sedang absen masuk (interval sesi menaunginya).
 * Lihat attendanceIntervalCovers untuk aturan zombie.
 */
function attendanceCoversOperation(employeeType, employeeId, opText) {
  const op = String(opText || '').trim().slice(0, 19);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(op)) return false;
  const rows = db.prepare(`
    SELECT check_in_time, check_out_time FROM attendance
    WHERE ${SAME_EMPLOYEE_SQL}
      AND date(check_in_time) BETWEEN date(?, '-2 day') AND date(?)
    ORDER BY check_in_time ASC, id ASC
  `).all(employeeType, employeeId, op.slice(0, 10), op.slice(0, 10));
  const todayDate = db.prepare('SELECT date(NOW_LOCAL()) AS d').get().d;
  return require('../utils/attendanceRules')
    .attendanceIntervalCovers(op, rows, todayDate);
}

// Get today's attendance for an employee. Baris sesi terbuka
// (termasuk zombie) selalu menang atas baris hari ini yang
// sudah pulang, agar check-out menutup baris yang benar;
// gerbang tugas memakai checkedIn/tasksLocked di atas.
function getTodayAttendance(employeeType, employeeId) {
  const state = getAttendanceSessionState(employeeType, employeeId);
  return state.current || undefined;
}

// Get attendance history for an employee
function getAttendanceHistory(employeeType, employeeId, limit = 30) {
  const stmt = db.prepare(`
    SELECT * FROM attendance
    WHERE LOWER(TRIM(COALESCE(employee_type, ''))) =
            LOWER(TRIM(COALESCE(?, ''))) AND employee_id = ?
    ORDER BY check_in_time DESC
    LIMIT ?
  `);
  
  return stmt.all(employeeType, employeeId, limit);
}

// Get all attendance records for a specific date
function getAttendanceByDate(date) {
  const stmt = db.prepare(`
    SELECT * FROM attendance 
    WHERE date(check_in_time) = date(?)
    ORDER BY check_in_time DESC
  `);
  
  return stmt.all(date);
}

// Get attendance records for a date range
function getAttendanceByDateRange(startDate, endDate) {
  const stmt = db.prepare(`
    SELECT * FROM attendance 
    WHERE date(check_in_time) BETWEEN date(?) AND date(?)
    ORDER BY check_in_time DESC
  `);
  
  return stmt.all(startDate, endDate);
}

// Get attendance summary for an employee (monthly)
function getMonthlyAttendanceSummary(employeeType, employeeId, year, month) {
  const reviewExpr = attendanceHasColumn('duration_review_required')
    ? 'COALESCE(work_duration_minutes, 0) > 1440 OR COALESCE(work_duration_minutes, 0) < 0 OR ' +
      'COALESCE(duration_review_required, 0) = 1'
    : 'COALESCE(work_duration_minutes, 0) > 1440 OR COALESCE(work_duration_minutes, 0) < 0';
  // Audit39 #3: sesi ganda sehari = SATU hari kerja. Total/
  // rata-rata dari total per tanggal (batas 1440/hari), bukan
  // per baris sesi; selesai = tanggal tanpa sesi aktif.
  const stmt = db.prepare(`
    WITH per_day AS (
      SELECT date(check_in_time) AS d,
        MIN(1440, SUM(MAX(0, MIN(COALESCE(work_duration_minutes, 0), 1440))))
          AS day_minutes,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
              AND NULLIF(TRIM(check_out_time), '') IS NULL
              THEN 1 ELSE 0 END) AS active_sessions,
        SUM(CASE WHEN ${reviewExpr} THEN 1 ELSE 0 END) AS review_sessions
      FROM attendance
      WHERE LOWER(TRIM(COALESCE(employee_type, ''))) =
              LOWER(TRIM(COALESCE(?, '')))
        AND employee_id = ?
        AND strftime('%Y', check_in_time) = ?
        AND strftime('%m', check_in_time) = ?
      GROUP BY date(check_in_time)
    )
    SELECT
      COUNT(*) as total_days,
      SUM(CASE WHEN active_sessions = 0 THEN 1 ELSE 0 END) as completed_days,
      SUM(day_minutes) as total_minutes,
      AVG(day_minutes) as avg_minutes,
      SUM(CASE WHEN review_sessions > 0
        THEN 1 ELSE 0 END) as duration_review_days
    FROM per_day
  `);
  
  const yearStr = String(year);
  const monthStr = String(month).padStart(2, '0');
  
  return stmt.get(employeeType, employeeId, yearStr, monthStr);
}

// Audit39 #4: agregat absensi satu tanggal untuk briefing/
// report. Sesi relevan = masuk tanggal itu ATAU sesi mulai
// sebelumnya yang masih aktif / pulang tanggal itu atau
// sesudahnya (lewat tengah malam). Sesi ganda orang yang
// sama = satu orang: masuk pertama, pulang terakhir hanya
// bila tidak ada sesi aktif, durasi jumlah sesi batas 1440.
function aggregateAttendanceRows(rows) {
  const byEmployee = new Map();
  for (const row of rows || []) {
    const id = Number(row.employee_id);
    if (!id) continue;
    if (!byEmployee.has(id)) byEmployee.set(id, []);
    byEmployee.get(id).push(row);
  }
  const out = new Map();
  for (const [id, sessions] of byEmployee) {
    const sorted = [...sessions].sort((a, b) =>
      String(a.check_in_time || '').localeCompare(
        String(b.check_in_time || '')) || Number(a.id || 0) - Number(b.id || 0));
    // Audit40 #6/#7: status kapital/spasi + check_out ''
    // (kosong, bukan NULL) dibaca sama di semua agregat.
    const active = sorted.some(r =>
      ['checked_in', 'check_in', 'masuk'].includes(
        String(r.status || '').trim().toLowerCase()
          .replace(/[\s-]+/g, '_')) &&
      !String(r.check_out_time || '').trim()); // Audit44 #6
    const checkOuts = sorted.map(r => String(r.check_out_time || '').trim())
      .filter(Boolean).sort();
    out.set(id, {
      employee_id: id,
      employee_name: sorted[0].employee_name || '',
      sessions: sorted.length,
      checkIn: sorted[0].check_in_time || '',
      checkOut: active ? '' : (checkOuts[checkOuts.length - 1] || ''),
      // Audit44 #8: durasi boolean/teks rusak bukan menit.
      durationMinutes: Math.min(1440, sorted.reduce((sum, r) => {
        const raw = r.work_duration_minutes;
        const n = (typeof raw === 'number' && Number.isFinite(raw)) ? raw
          : (typeof raw === 'string' &&
              /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(raw.trim()))
            ? Number(raw.trim().replace(',', '.')) : 0; // Audit45 #7
        return sum + Math.min(1440, Math.max(0, n));
      }, 0)),
      status: active ? 'checked_in' : 'checked_out',
      done: !active && checkOuts.length > 0
    });
  }
  return out;
}
function getAttendanceAggregateForDate(date, employeeType = 'technician') {
  const rows = db.prepare(`
    SELECT id, employee_id, employee_name, check_in_time,
           check_out_time, work_duration_minutes, status
    FROM attendance
    WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = LOWER(?)
      AND (date(check_in_time) = ?
        OR (date(check_in_time) = date(?, '-1 day')
          AND (NULLIF(TRIM(check_out_time), '') IS NULL
            OR date(check_out_time) >= ?)))
    ORDER BY employee_id ASC, check_in_time ASC, id ASC
  `).all(employeeType, date, date, date);
  return aggregateAttendanceRows(rows);
}

// Get all attendance for today (for admin dashboard).
// Audit38 #4: sesi aktif lewat tengah malam (masuk kemarin,
// belum pulang) tetap tampil di dashboard hari ini menurut
// NOW_LOCAL (zona setting), sama listLive/nearest.
function getTodayAllAttendance() {
  const stmt = db.prepare(`
    SELECT * FROM attendance
    WHERE date(check_in_time) = date(NOW_LOCAL())
       OR (LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
         AND NULLIF(TRIM(check_out_time), '') IS NULL
         AND date(check_in_time) >= date(NOW_LOCAL(), '-1 day'))
    ORDER BY check_in_time DESC
  `);

  return stmt.all();
}

// Get attendance statistics for admin
function getAttendanceStats(date = null) {
  // Tanggal eksplisit = riwayat tanggal itu; hari ini
  // (NOW_LOCAL) ikut sesi aktif lewat tengah malam.
  const dateFilter = date
    ? `(date(check_in_time) = date(?)
        OR (date(?) = date(NOW_LOCAL())
          AND LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
          AND NULLIF(TRIM(check_out_time), '') IS NULL
          AND date(check_in_time) >= date(NOW_LOCAL(), '-1 day')))`
    : `(date(check_in_time) = date(NOW_LOCAL())
        OR (LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
          AND NULLIF(TRIM(check_out_time), '') IS NULL
          AND date(check_in_time) >= date(NOW_LOCAL(), '-1 day')))`;
  
  const stmt = db.prepare(`
    SELECT 
      employee_type,
      COUNT(*) as total,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'checked_in' THEN 1 ELSE 0 END) as checked_in,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'checked_out' THEN 1 ELSE 0 END) as checked_out
    FROM attendance 
    WHERE ${dateFilter}
    GROUP BY employee_type
  `);

  return date ? stmt.all(date, date) : stmt.all();
}

// Check if employee has checked in today
function hasCheckedInToday(employeeType, employeeId) {
  const today = getTodayAttendance(employeeType, employeeId);
  return today !== undefined;
}

// Get late check-ins (after 8:30 AM)
function getLateCheckIns(date = null) {
  const dateFilter = date ? 'date(check_in_time) = date(?)' : 'date(check_in_time) = date(NOW_LOCAL())';
  
  const stmt = db.prepare(`
    SELECT * FROM attendance 
    WHERE ${dateFilter}
      AND time(check_in_time) > '08:30:00'
    ORDER BY check_in_time DESC
  `);

  return date ? stmt.all(date) : stmt.all();
}

// Get employees who haven't checked out
function getNotCheckedOut(date = null) {
  const dateFilter = date
    ? `(date(check_in_time) = date(?)
        OR (date(?) = date(NOW_LOCAL())
          AND NULLIF(TRIM(check_out_time), '') IS NULL
          AND date(check_in_time) >= date(NOW_LOCAL(), '-1 day')))`
    : `(date(check_in_time) = date(NOW_LOCAL())
        OR (NULLIF(TRIM(check_out_time), '') IS NULL
          AND date(check_in_time) >= date(NOW_LOCAL(), '-1 day')))`;
  
  const stmt = db.prepare(`
    SELECT * FROM attendance 
    WHERE ${dateFilter}
      AND LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
    ORDER BY check_in_time DESC
  `);

  return date ? stmt.all(date, date) : stmt.all();
}

// Delete attendance record (admin only)
// Audit41 #11: ID tidak valid/tidak ada = 404 (bukan sukses
// palsu + audit log hapus). Menghapus sesi AKTIF teknisi
// menghentikan GPS live-nya, kecuali masih ada sesi aktif
// lain; menghapus sesi selesai tidak mematikan GPS sesi aktif.
function deleteAttendance(id) {
  const attId = Number(id);
  if (!Number.isInteger(attId) || attId <= 0) {
    attendanceFail(404, 'Data absensi tidak ditemukan.');
  }
  const run = () => {
    const existing = db.prepare(
      'SELECT * FROM attendance WHERE id = ?').get(attId);
    if (!existing) {
      attendanceFail(404, 'Data absensi tidak ditemukan.');
    }
    const info = db.prepare(
      'DELETE FROM attendance WHERE id = ?').run(attId);
    if (!info.changes) {
      attendanceFail(404, 'Data absensi tidak ditemukan.');
    }
    return { ...info, deleted: normalizeAttendanceRow(existing) };
  };
  const result = typeof db.transaction === 'function'
    ? db.transaction(run)() : run();
  const deleted = result.deleted;
  if (String(deleted.employee_type || '').trim().toLowerCase() === 'technician' &&
      isActiveAttendanceRow(deleted) &&
      !getActiveAttendance('technician', deleted.employee_id)) {
    try {
      require('./techLocationService').stop(deleted.employee_id);
    } catch (_) {}
  }
  return result;
}

// Update attendance record (admin only - for corrections)
// Audit36 #1: ID tidak ada = 404 (dulu sukses palsu), pulang
// sebelum masuk ditolak, status+durasi SELALU sinkron dengan
// waktu hasil koreksi (ada pulang = checked_out + durasi nyata;
// pulang dikosongkan = checked_in + durasi 0), bukan status lama.
// Audit37 #2+#7: tanggal kalender wajib persis (30 Feb / jam
// 24:00 ditolak, bukan digeser JS), masa depan ditolak,
// durasi wajar >0 dan maks 24 jam, dan koreksi tidak boleh
// membuat sesi aktif dobel / tumpang tindih sesi lain pegawai
// yang sama. Semua dicek + ditulis dalam satu transaksi.
const ATTENDANCE_MAX_DURATION_MINUTES = 24 * 60;
function attendanceFail(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  throw e;
}
function parseAttendanceCorrectionTime(raw, label) {
  const text = String(raw || '').trim();
  const m = text.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    attendanceFail(400,
      `${label} wajib format YYYY-MM-DD HH:MM yang benar.`);
  }
  const [y, mo, d, h, mi, sec] =
    [m[1], m[2], m[3], m[4], m[5], m[6] || '00'].map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 ||
      probe.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) {
    attendanceFail(400,
      `${label} bukan tanggal/jam kalender yang ada ` +
      `(${text}). Periksa tanggalnya, data lama tidak diubah.`);
  }
  const normalized =
    `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}`;
  const parsed = parseDateInTimezone(normalized);
  if (!parsed || !Number.isFinite(parsed.getTime())) {
    attendanceFail(400, `${label} tidak terbaca. Periksa formatnya.`);
  }
  return { text: normalized, date: parsed };
}
function updateAttendance(id, data) {
  const attId = Number(id);
  if (!Number.isInteger(attId) || attId <= 0) {
    attendanceFail(404, 'Data absensi tidak ditemukan.');
  }
  const checkIn = parseAttendanceCorrectionTime(
    data.check_in_time, 'Waktu masuk');
  const checkOutText = String(data.check_out_time || '').trim();
  const checkOut = checkOutText
    ? parseAttendanceCorrectionTime(checkOutText, 'Waktu pulang')
    : null;
  if (checkOut && checkOut.date <= checkIn.date) {
    attendanceFail(400,
      'Waktu pulang tidak boleh sebelum waktu masuk dan tidak boleh sama persis (durasi nol).');
  }
  const duration = checkOut
    ? Math.floor((checkOut.date - checkIn.date) / 1000 / 60) : 0;
  if (checkOut && duration > ATTENDANCE_MAX_DURATION_MINUTES) {
    attendanceFail(400,
      `Durasi absensi ${Math.floor(duration / 60)} jam tidak wajar ` +
      '(maksimal 24 jam). Periksa tanggal masuk/pulang, ' +
      'data lama tidak diubah.');
  }
  // Toleransi beda jam server 2 menit, sama selfie offline.
  const futureLimit = Date.now() + 120 * 1000;
  if (checkIn.date.getTime() > futureLimit) {
    attendanceFail(400,
      'Waktu masuk berada di masa depan. Koreksi absensi hanya ' +
      'untuk waktu yang sudah terjadi, data lama tidak diubah.');
  }
  if (checkOut && checkOut.date.getTime() > futureLimit) {
    attendanceFail(400,
      'Waktu pulang berada di masa depan. Koreksi absensi hanya ' +
      'untuk waktu yang sudah terjadi, data lama tidak diubah.');
  }
  const status = checkOut ? 'checked_out' : 'checked_in';
  const run = () => {
    const existing = db.prepare(
      'SELECT * FROM attendance WHERE id = ?').get(attId);
    if (!existing) {
      attendanceFail(404, 'Data absensi tidak ditemukan.');
    }
    const others = db.prepare(
      `SELECT id, check_in_time, check_out_time, status
         FROM attendance
        WHERE LOWER(TRIM(COALESCE(employee_type, ''))) =
                LOWER(TRIM(COALESCE(?, '')))
          AND employee_id = ? AND id <> ?
        ORDER BY check_in_time ASC, id ASC`
    ).all(existing.employee_type, existing.employee_id, attId);
    const newStart = checkIn.date.getTime();
    const newEnd = checkOut ? checkOut.date.getTime() : Infinity;
    if (!checkOut) {
      const activeOther = others.find((other) =>
        String(other.status || '').trim().toLowerCase() ===
          'checked_in' && !String(other.check_out_time || '').trim());
      if (activeOther) {
        attendanceFail(409,
          `Pegawai ini masih punya sesi aktif lain (#${activeOther.id}, ` +
          `masuk ${activeOther.check_in_time}). Koreksi menjadi sesi ` +
          'aktif kedua ditolak; tutup/koreksi sesi itu dulu.');
      }
    }
    for (const other of others) {
      const otherActive =
        String(other.status || '').trim().toLowerCase() ===
          'checked_in' && !String(other.check_out_time || '').trim();
      if (!checkOut && otherActive) {
        attendanceFail(409,
          `Pegawai ini masih punya sesi aktif lain (#${other.id}, ` +
          `masuk ${other.check_in_time}). Koreksi menjadi sesi ` +
          'aktif kedua ditolak; tutup/koreksi sesi itu dulu.');
      }
      let otherStart = null;
      let otherEnd = Infinity;
      try {
        otherStart = parseAttendanceCorrectionTime(
          other.check_in_time, 'Waktu masuk sesi lain').date.getTime();
        if (String(other.check_out_time || '').trim()) {
          otherEnd = parseAttendanceCorrectionTime(
            other.check_out_time, 'Waktu pulang sesi lain').date.getTime();
        }
      } catch (_) { continue; }
      // Sentuh ujung persis (pulang = masuk berikutnya) bukan
      // tumpang tindih.
      if (newStart < otherEnd && otherStart < newEnd) {
        attendanceFail(409,
          `Koreksi tumpang tindih sesi absensi lain (#${other.id}, ` +
          `${other.check_in_time} - ` +
          `${other.check_out_time || 'belum pulang'}). ` +
          'Data lama tidak diubah.');
      }
    }
    const info = db.prepare(`
      UPDATE attendance
      SET check_in_time = ?,
          check_in_note = ?,
          check_out_time = ?,
          check_out_note = ?,
          work_duration_minutes = ?,
          status = ?
      WHERE id = ?
    `).run(
      checkIn.text,
      data.check_in_note || '',
      checkOut ? checkOut.text : null,
      data.check_out_note || '',
      duration,
      status,
      attId
    );
    if (!info.changes) {
      attendanceFail(404, 'Data absensi tidak ditemukan.');
    }
    // Koreksi Admin adalah review durasi: tanda review
    // dibersihkan, durasi mentah = durasi koreksi sah.
    ensureDurationReviewColumns();
    if (attendanceHasColumn('work_duration_raw_minutes') &&
        attendanceHasColumn('duration_review_required')) {
      db.prepare(`UPDATE attendance
        SET work_duration_raw_minutes = ?,
            duration_review_required = 0
        WHERE id = ?`).run(duration, attId);
    }
    return { ...info, existing,
      attendance: db.prepare(
        'SELECT * FROM attendance WHERE id = ?').get(attId) };
  };
  const result = typeof db.transaction === 'function'
    ? db.transaction(run)() : run();
  // Audit38 #4: koreksi menjadi checked_out menghentikan
  // GPS live teknisi sama checkout biasa, kecuali masih ada
  // sesi aktif lain (GPS sesi itu tidak dimatikan).
  const corrected = result && result.attendance;
  if (corrected &&
      String(corrected.employee_type || '').trim().toLowerCase() === 'technician' &&
      String(corrected.status || '') === 'checked_out' &&
      !getActiveAttendance('technician', corrected.employee_id)) {
    try {
      require('./techLocationService').stop(corrected.employee_id);
    } catch (_) {}
  }
  if (result) delete result.existing;
  return result;
}

// Get geofencing settings
function getGeofencingSettings() {
  const radius = parseAttendanceRadius(getSetting('attendance_radius', '100'));
  const officeLat = strictCoord(getSetting('office_lat', ''), -90, 90);
  const officeLng = strictCoord(getSetting('office_lng', ''), -180, 180);
  const officeConfigured = officeLat !== null && officeLng !== null &&
    !(officeLat === 0 && officeLng === 0);
  return {
    enabled: geofencingEnabled(),
    // Jujur belum terbaca: null, bukan 0/karangan.
    officeLat: officeConfigured ? officeLat : null,
    officeLng: officeConfigured ? officeLng : null,
    officeConfigured,
    // Nilai di luar 10-1000 tidak diteruskan apa adanya dan
    // tidak disamarkan jadi bawaan 100.
    radius: radius === null ? null : radius,
    radiusValid: radius !== null,
    radiusMinM: ATTENDANCE_RADIUS_MIN_M,
    radiusMaxM: ATTENDANCE_RADIUS_MAX_M,
    radiusDefaultM: 100,
    failClosed: true
  };
}

/**
 * Policy radius SATU SUMBER server untuk APK teknisi: nilai yang
 * sama persis dengan Pengaturan web admin (attendance_geofencing,
 * attendance_radius 10-1000 bawaan 100, office_lat/lng) dan pagar
 * area tugas (tech_task_geofence_* 50-5000 bawaan 500, konfirmasi
 * 1-60 bawaan 3). Nilai rusak/kosong berlabel jujur
 * (valid:false / configured:false), tidak dikarang.
 * Ini radius lokasi, BUKAN RADIUS jaringan.
 */
function getRadiusPolicy() {
  const att = getGeofencingSettings();
  const { getSettings } = require('../config/settingsManager');
  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const task = require('./techGeofenceService').policyFromSettings(settings);
  const rawRadius = settings.tech_task_geofence_radius_m;
  const rawConfirm = settings.tech_task_geofence_confirm_minutes;
  const boundedValid = (raw, min, max) =>
    raw === undefined || raw === null || raw === '' ? null
      : (/^\d+$/.test(String(raw).trim()) &&
         Number(String(raw).trim()) >= min &&
         Number(String(raw).trim()) <= max);
  return {
    source: 'server-settings',
    attendance: {
      enabled: att.enabled,
      radiusM: att.radius,
      radiusValid: att.radiusValid,
      radiusMinM: att.radiusMinM,
      radiusMaxM: att.radiusMaxM,
      radiusDefaultM: att.radiusDefaultM,
      office: {
        lat: att.officeLat,
        lng: att.officeLng,
        configured: att.officeConfigured
      },
      failClosed: true,
      label: !att.enabled
        ? 'Pagar lokasi absensi nonaktif di Pengaturan admin.'
        : !att.officeConfigured
          ? 'Pagar lokasi absensi aktif tetapi titik kantor belum diatur admin; absensi ditolak sampai admin mengisinya.'
          : !att.radiusValid
            ? 'Radius absensi di Pengaturan admin belum terbaca (wajib 10-1000 meter); absensi ditolak sampai admin membetulkannya.'
            : `Absensi wajib dalam ${att.radius} meter dari titik kantor.`
    },
    taskGeofence: {
      enabled: task.enabled,
      radiusM: task.radiusM,
      radiusValid: boundedValid(rawRadius, 50, 5000),
      radiusMinM: 50,
      radiusMaxM: 5000,
      radiusDefaultM: 500,
      returnRadiusM: task.returnRadiusM,
      confirmMinutes: task.confirmMinutes,
      confirmValid: boundedValid(rawConfirm, 1, 60),
      confirmMinMinutes: 1,
      confirmMaxMinutes: 60,
      confirmDefaultMinutes: 3,
      label: task.enabled
        ? `Peringatan keluar area tugas: radius ${task.radiusM} meter, konfirmasi ${task.confirmMinutes} menit.`
        : 'Peringatan keluar area tugas nonaktif di Pengaturan admin.'
    }
  };
}

module.exports = {
  checkIn,
  checkOut,
  getActiveAttendance,
  getAttendanceSessionState,
  attendanceCoversOperation,
  getTodayAttendance,
  getAttendanceHistory,
  getAttendanceByDate,
  getAttendanceByDateRange,
  getMonthlyAttendanceSummary,
  aggregateAttendanceRows,
  getAttendanceAggregateForDate,
  getTodayAllAttendance,
  getAttendanceStats,
  hasCheckedInToday,
  getLateCheckIns,
  getNotCheckedOut,
  deleteAttendance,
  updateAttendance,
  validateLocation,
  calculateDistance,
  getGeofencingSettings,
  getRadiusPolicy,
  parseAttendanceRadius,
  geofencingEnabled,
  ATTENDANCE_RADIUS_MIN_M,
  ATTENDANCE_RADIUS_MAX_M,
  ATTENDANCE_DURATION_CAP_MINUTES,
  cappedAttendanceDuration,
  normalizeAttendanceRow,
  isActiveAttendanceRow
};

// Made with Bob
