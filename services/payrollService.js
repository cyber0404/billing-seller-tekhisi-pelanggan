/**
 * Service: Payroll / Gaji Karyawan
 * Mengelola pengaturan gaji, generate slip gaji, dan kalkulasi otomatis
 */
const db = require('../config/database');
const moneyPolicy = require('../utils/moneyRolePolicy');
const { logger } = require('../config/logger');
const attendanceSvc = require('./attendanceService');

const EMPLOYEE_TYPES = ['technician', 'cashier', 'collector'];

// Audit41 #10: employee_type legacy kapital/spasi adalah
// pegawai yang sama; nilai uang/durasi negatif tidak boleh
// masuk hitungan gaji diam-diam.
function normalizeEmployeeType(raw) {
  const type = String(raw || '').trim().toLowerCase();
  return EMPLOYEE_TYPES.includes(type) ? type : null;
}
function payrollFail(message) {
  const e = new Error(message);
  e.statusCode = 400;
  throw e;
}
function nonNegativeMoney(raw, label) {
  if (raw === undefined || raw === null || raw === '') return 0;
  // Audit44 #7: rupiah payroll wajib bulat persis. Pecahan
  // tidak di-trunc diam-diam, boolean/teks ekor tidak jadi 1/
  // nominal lain (komisi kolektor ikut definisi ini).
  const n = (typeof raw === 'number' && Number.isSafeInteger(raw)) ? raw
    : (/^\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN);
  if (!Number.isSafeInteger(n) || n < 0 || n > 100000000) {
    payrollFail(`${label} tidak boleh negatif / tidak terbaca (wajib rupiah bulat).`);
  }
  return n;
}
function strictEmployeeId44(raw) {
  const n = (typeof raw === 'number' && Number.isSafeInteger(raw)) ? raw
    : (/^[1-9]\d*$/.test(String(raw ?? '').trim())
      ? Number(String(raw).trim()) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function assertEmployeeExists44(type, employeeId) {
  const table = type === 'technician' ? 'technicians'
    : type === 'cashier' ? 'cashiers' : 'collectors';
  let row = null;
  try { row = db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(employeeId); }
  catch (_) { return; } // skema fixture lama tanpa tabel pegawai
  if (!row) payrollFail('Pegawai payroll tidak ditemukan; pengaturan/slip tidak dibuat untuk pegawai hantu.');
}
function clampMoney(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}
const SAME_EMPLOYEE_TYPE_SQL =
  "LOWER(TRIM(COALESCE(employee_type, ''))) = ?";
// Audit42 #12: periode payroll wajib bulan 1-12 + tahun
// 2000-2100 bilangan bulat persis. String angka formulir
// ('12'/'2026') diterima dan dinormalkan integer; pecahan,
// boolean, '12abc', 0/13 ditolak 400 sebelum query/insert.
function validatePayrollPeriod(month, year) {
  const parse = (raw) => {
    if (typeof raw === 'number') {
      return Number.isInteger(raw) ? raw : null;
    }
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      return Number(raw.trim());
    }
    return null;
  };
  const m = parse(month);
  const y = parse(year);
  if (m === null || m < 1 || m > 12) {
    payrollFail('Bulan payroll tidak valid. Pilih bulan 1-12.');
  }
  if (y === null || y < 2000 || y > 2100) {
    payrollFail('Tahun payroll tidak valid. Isi tahun 2000-2100.');
  }
  return { month: m, year: y };
}

// ─── PAYROLL SETTINGS ────────────────────────────────────────────────────────

function getPayrollSetting(employeeType, employeeId) {
  const type = normalizeEmployeeType(employeeType);
  if (!type) return null;
  employeeId = strictEmployeeId44(employeeId);
  if (employeeId === null) return null;
  return db.prepare(
    `SELECT * FROM payroll_settings
      WHERE ${SAME_EMPLOYEE_TYPE_SQL} AND employee_id = ?
      ORDER BY id ASC LIMIT 1`
  ).get(type, employeeId) || null;
}

function getAllPayrollSettings() {
  return db.prepare('SELECT * FROM payroll_settings ORDER BY employee_type, employee_id').all();
}

function upsertPayrollSetting(data) {
  const employeeType = normalizeEmployeeType(data.employee_type);
  if (!employeeType) {
    payrollFail('Tipe pegawai payroll harus technician/cashier/collector.');
  }
  const employeeId = strictEmployeeId44(data.employee_id);
  if (employeeId === null) {
    payrollFail('ID pegawai payroll tidak valid.');
  }
  assertEmployeeExists44(employeeType, employeeId);
  const money = {
    base_salary: nonNegativeMoney(data.base_salary, 'Gaji pokok'),
    transport_allowance: nonNegativeMoney(data.transport_allowance, 'Tunjangan transport'),
    meal_allowance: nonNegativeMoney(data.meal_allowance, 'Tunjangan makan'),
    phone_allowance: nonNegativeMoney(data.phone_allowance, 'Tunjangan telepon'),
    other_allowance: nonNegativeMoney(data.other_allowance, 'Tunjangan lain'),
    absence_deduction_per_day: nonNegativeMoney(data.absence_deduction_per_day, 'Potongan absen'),
    bonus_per_ticket: nonNegativeMoney(data.bonus_per_ticket, 'Bonus tiket')
  };
  const commissionRaw44 = data.commission_percentage;
  const commission = (commissionRaw44 === undefined ||
      commissionRaw44 === null || commissionRaw44 === '') ? 0
    : (typeof commissionRaw44 === 'number' ? commissionRaw44
      : (/^\d+(\.\d{1,2})?$/.test(String(commissionRaw44).trim())
        ? Number(String(commissionRaw44).trim()) : NaN));
  if (!Number.isFinite(commission) || commission < 0 || commission > 100000000) {
    payrollFail('Komisi tidak boleh negatif / tidak terbaca.');
  }
  const workingDays = data.working_days_per_month === undefined ||
      data.working_days_per_month === null ||
      data.working_days_per_month === ''
    ? 26 : strictEmployeeId44(data.working_days_per_month);
  if (!Number.isInteger(workingDays) || workingDays < 1 || workingDays > 31) {
    payrollFail('Hari kerja per bulan wajib 1-31.');
  }
  const existing = getPayrollSetting(employeeType, employeeId);
  if (existing) {
    return db.prepare(`
      UPDATE payroll_settings SET
        base_salary = ?, transport_allowance = ?, meal_allowance = ?,
        phone_allowance = ?, other_allowance = ?, other_allowance_note = ?,
        absence_deduction_per_day = ?, bonus_per_ticket = ?,
        commission_percentage = ?, working_days_per_month = ?,
        updated_at = (NOW_LOCAL())
      WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = ?
        AND employee_id = ?
    `).run(
      money.base_salary, money.transport_allowance,
      money.meal_allowance, money.phone_allowance,
      money.other_allowance, data.other_allowance_note || '',
      money.absence_deduction_per_day, money.bonus_per_ticket,
      commission, workingDays, employeeType, employeeId
    );
  } else {
    return db.prepare(`
      INSERT INTO payroll_settings (
        employee_type, employee_id,
        base_salary, transport_allowance, meal_allowance,
        phone_allowance, other_allowance, other_allowance_note,
        absence_deduction_per_day, bonus_per_ticket,
        commission_percentage, working_days_per_month
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      employeeType, employeeId,
      money.base_salary, money.transport_allowance,
      money.meal_allowance, money.phone_allowance,
      money.other_allowance, data.other_allowance_note || '',
      money.absence_deduction_per_day, money.bonus_per_ticket,
      commission, workingDays
    );
  }
}

function deletePayrollSetting(employeeType, employeeId) {
  const type = normalizeEmployeeType(employeeType);
  if (!type) payrollFail('Tipe pegawai payroll tidak valid.');
  employeeId = strictEmployeeId44(employeeId);
  if (employeeId === null) payrollFail('ID pegawai payroll tidak valid.');
  return db.prepare(
    `DELETE FROM payroll_settings
      WHERE ${SAME_EMPLOYEE_TYPE_SQL} AND employee_id = ?`
  ).run(type, employeeId);
}

// ─── EMPLOYEE LIST ───────────────────────────────────────────────────────────

function getAllEmployees() {
  const employees = [];

  const technicians = db.prepare('SELECT id, name, phone, is_active FROM technicians WHERE is_active = 1').all();
  for (const t of technicians) {
    const setting = getPayrollSetting('technician', t.id);
    employees.push({ ...t, employee_type: 'technician', payroll: setting });
  }

  const cashiers = db.prepare('SELECT id, name, phone, is_active FROM cashiers WHERE is_active = 1').all();
  for (const c of cashiers) {
    const setting = getPayrollSetting('cashier', c.id);
    employees.push({ ...c, employee_type: 'cashier', payroll: setting });
  }

  const collectors = db.prepare('SELECT id, name, phone, is_active FROM collectors WHERE is_active = 1').all();
  for (const c of collectors) {
    const setting = getPayrollSetting('collector', c.id);
    employees.push({ ...c, employee_type: 'collector', payroll: setting });
  }

  return employees;
}

function getEmployeeName(employeeType, employeeId) {
  const type = normalizeEmployeeType(employeeType);
  const table = type === 'technician' ? 'technicians'
    : type === 'cashier' ? 'cashiers'
    : type === 'collector' ? 'collectors' : null;
  if (!table) return 'Unknown';
  const row = db.prepare(`SELECT name FROM ${table} WHERE id = ?`).get(employeeId);
  return row ? row.name : 'Unknown';
}

function getEmployeePhone(employeeType, employeeId) {
  const type = normalizeEmployeeType(employeeType);
  const table = type === 'technician' ? 'technicians'
    : type === 'cashier' ? 'cashiers'
    : type === 'collector' ? 'collectors' : null;
  if (!table) return '';
  const row = db.prepare(`SELECT phone FROM ${table} WHERE id = ?`).get(employeeId);
  return row ? (row.phone || '') : '';
}

// ─── PERFORMANCE DATA ────────────────────────────────────────────────────────

function getTicketsResolvedCount(technicianId, month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  const monthStr = String(month).padStart(2, '0');
  const yearStr = String(year);
  // Audit39 #5: bulan selesai dari completed_at (cadangan
  // updated_at baris lama), bukan updated_at yang berubah
  // karena edit/rating sesudah selesai.
  let doneExpr = 'updated_at';
  try {
    if (db.prepare('PRAGMA table_info(tickets)').all()
      .some((c) => c.name === 'completed_at')) {
      doneExpr = "COALESCE(NULLIF(TRIM(completed_at), ''), NULLIF(TRIM(updated_at), ''))";
    }
  } catch (_) {}
  const result = db.prepare(`
    SELECT COUNT(*) as cnt FROM tickets
    WHERE technician_id = ? AND LOWER(TRIM(COALESCE(status,''))) IN ('resolved','closed','done','completed','selesai','ditutup')
      AND strftime('%Y', ${doneExpr}) = ?
      AND strftime('%m', ${doneExpr}) = ?
  `).get(technicianId, yearStr, monthStr);
  return result ? result.cnt : 0;
}

function collectionDecidedExpr() {
  // Audit39 #9: bulan komisi dari decided_at persetujuan,
  // bukan created_at pengajuan. Baris lama approved tanpa
  // decided_at memakai created_at sebagai cadangan jujur.
  try {
    if (db.prepare('PRAGMA table_info(collector_payment_requests)').all()
      .some((c) => c.name === 'decided_at')) {
      return "COALESCE(NULLIF(TRIM(collector_payment_requests.decided_at), ''), NULLIF(TRIM(collector_payment_requests.created_at), ''))";
    }
  } catch (_) {}
  return 'collector_payment_requests.created_at';
}
// Audit44 #7: komisi kolektor hanya dari setoran approved yang
// terbukti lunas: tagihan ada, status paid/lunas, pelanggan sama,
// nominal pengajuan bulat persis nominal tagihan. Approved lama
// yang tagihannya batal lunas/nominal beda/hantu tidak dibayar
// komisi. Skema fixture lama tanpa kolom invoice memakai
// nominal bulat approved saja (produksi selalu punya kolomnya).
function collectionStrictWhere44() {
  let cols = new Set();
  try {
    cols = new Set(db.prepare('PRAGMA table_info(collector_payment_requests)')
      .all().map((c) => c.name));
  } catch (_) {}
  let hasInvoices = false;
  try {
    hasInvoices = Boolean(db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='invoices'").get());
  } catch (_) {}
  const amountInt44 = "collector_payment_requests.amount > 0 " +
    "AND collector_payment_requests.amount = CAST(collector_payment_requests.amount AS INTEGER)";
  if (hasInvoices && cols.has('invoice_id') && cols.has('customer_id')) {
    return {
      join: 'JOIN invoices i44 ON i44.id = collector_payment_requests.invoice_id',
      where: `${amountInt44} AND i44.amount = collector_payment_requests.amount ` +
        "AND i44.customer_id = collector_payment_requests.customer_id " +
        "AND LOWER(TRIM(COALESCE(i44.status,''))) IN ('paid','lunas')",
    };
  }
  return { join: '', where: amountInt44 };
}
function getCollectionAmount(collectorId, month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  collectorId = strictEmployeeId44(collectorId);
  if (collectorId === null) return 0;
  const monthStr = String(month).padStart(2, '0');
  const yearStr = String(year);
  const decidedExpr = collectionDecidedExpr();
  const strict44 = collectionStrictWhere44();
  const result = db.prepare(`
    SELECT COALESCE(SUM(collector_payment_requests.amount), 0) as total
    FROM collector_payment_requests ${strict44.join}
    WHERE collector_payment_requests.collector_id = ?
      AND LOWER(TRIM(COALESCE(collector_payment_requests.status, ''))) = 'approved'
      AND ${strict44.where}
      AND strftime('%Y', ${decidedExpr}) = ?
      AND strftime('%m', ${decidedExpr}) = ?
  `).get(collectorId, yearStr, monthStr);
  return result ? result.total : 0;
}
function getCollectionCount(collectorId, month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  collectorId = strictEmployeeId44(collectorId);
  if (collectorId === null) return 0;
  const monthStr = String(month).padStart(2, '0');
  const yearStr = String(year);
  const decidedExpr = collectionDecidedExpr();
  const strict44 = collectionStrictWhere44();
  const result = db.prepare(`
    SELECT COUNT(*) as c FROM collector_payment_requests ${strict44.join}
    WHERE collector_payment_requests.collector_id = ?
      AND LOWER(TRIM(COALESCE(collector_payment_requests.status, ''))) = 'approved'
      AND ${strict44.where}
      AND strftime('%Y', ${decidedExpr}) = ?
      AND strftime('%m', ${decidedExpr}) = ?
  `).get(collectorId, yearStr, monthStr);
  return result ? result.c : 0;
}

function getAttendanceData(employeeType, employeeId, month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  const monthStr = String(month).padStart(2, '0');
  const yearStr = String(year);
  const type = normalizeEmployeeType(employeeType);
  let reviewExpr = 'COALESCE(work_duration_minutes, 0) > 1440 ' +
    'OR COALESCE(work_duration_minutes, 0) < 0';
  try {
    if (db.prepare('PRAGMA table_info(attendance)').all()
      .some((c) => c.name === 'duration_review_required')) {
      reviewExpr += ' OR COALESCE(duration_review_required, 0) = 1';
    }
  } catch (_) {}

  // Audit39 #3: agregat per TANGGAL dulu. Sesi ganda sehari
  // = 1 hari kerja; terlambat dari masuk PERTAMA hari itu;
  // lembur dari total hari >480 (dua sesi 300+300 = lembur
  // 120, bukan 0); total hari batas 1440.
  const summary = db.prepare(`
    WITH per_day AS (
      SELECT date(check_in_time) AS d,
        MIN(check_in_time) AS first_in,
        MIN(1440, SUM(MAX(0, MIN(COALESCE(work_duration_minutes, 0), 1440))))
          AS day_minutes,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
              AND NULLIF(TRIM(check_out_time), '') IS NULL
              THEN 1 ELSE 0 END) AS active_sessions,
        SUM(CASE WHEN ${reviewExpr} THEN 1 ELSE 0 END) AS review_sessions
      FROM attendance
      WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = ?
        AND employee_id = ?
        AND strftime('%Y', check_in_time) = ?
        AND strftime('%m', check_in_time) = ?
      GROUP BY date(check_in_time)
    )
    SELECT
      COUNT(*) as total_days,
      SUM(CASE WHEN active_sessions = 0 THEN 1 ELSE 0 END) as completed_days,
      SUM(day_minutes) as total_minutes,
      SUM(CASE WHEN time(first_in) > '08:30:00' THEN 1 ELSE 0 END) as late_days,
      SUM(CASE WHEN review_sessions = 0 AND day_minutes > 480
        THEN day_minutes - 480 ELSE 0 END) as overtime_minutes,
      SUM(CASE WHEN review_sessions > 0 AND day_minutes > 480
        THEN day_minutes - 480 ELSE 0 END) as held_overtime_minutes,
      SUM(CASE WHEN review_sessions > 0 THEN 1 ELSE 0 END)
        as duration_review_days
    FROM per_day
  `).get(type || '', employeeId, yearStr, monthStr);

  return {
    workingDays: summary ? (summary.total_days || 0) : 0,
    completedDays: summary ? (summary.completed_days || 0) : 0,
    totalMinutes: summary ? (summary.total_minutes || 0) : 0,
    lateDays: summary ? (summary.late_days || 0) : 0,
    overtimeMinutes: summary ? (summary.overtime_minutes || 0) : 0,
    // Audit38 #10: hari durasi >24 jam dibatasi 1440 menit
    // di total/lembur dan dinyatakan perlu review, bukan
    // dibayar lembur berhari-hari diam-diam.
    durationReviewDays: summary
      ? (summary.duration_review_days || 0) : 0,
    // Audit40 #3: lembur hari durasi perlu review DITAHAN
    // (tidak masuk overtimeMinutes/bonus) sampai admin
    // memeriksa; jumlah tertahan dinyatakan terbuka.
    heldOvertimeMinutes: summary
      ? (summary.held_overtime_minutes || 0) : 0
  };
}

// ─── PAYROLL SLIP GENERATION ─────────────────────────────────────────────────

function generateSlip(employeeType, employeeId, month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  const type = normalizeEmployeeType(employeeType);
  if (!type) payrollFail('Tipe pegawai payroll tidak valid.');
  employeeType = type;
  employeeId = strictEmployeeId44(employeeId);
  if (employeeId === null) payrollFail('ID pegawai payroll tidak valid.');
  assertEmployeeExists44(employeeType, employeeId);
  const rawSetting = getPayrollSetting(employeeType, employeeId);
  // Setting legacy negatif dijepit 0 + dicatat di slip,
  // bukan mengurangi gaji diam-diam.
  const setting = rawSetting ? { ...rawSetting,
    base_salary: clampMoney(rawSetting.base_salary),
    transport_allowance: clampMoney(rawSetting.transport_allowance),
    meal_allowance: clampMoney(rawSetting.meal_allowance),
    phone_allowance: clampMoney(rawSetting.phone_allowance),
    other_allowance: clampMoney(rawSetting.other_allowance),
    absence_deduction_per_day: clampMoney(rawSetting.absence_deduction_per_day),
    bonus_per_ticket: clampMoney(rawSetting.bonus_per_ticket),
    commission_percentage: Number.isFinite(Number(rawSetting.commission_percentage)) &&
      Number(rawSetting.commission_percentage) > 0
      ? Number(rawSetting.commission_percentage) : 0,
    working_days_per_month: Math.min(31, Math.max(1,
      Math.trunc(Number(rawSetting.working_days_per_month)) || 26))
  } : null;
  const legacyNegativeSetting = rawSetting && [
    'base_salary','transport_allowance','meal_allowance',
    'phone_allowance','other_allowance',
    'absence_deduction_per_day','bonus_per_ticket',
    'commission_percentage'].some((k) => Number(rawSetting[k]) < 0);
  // Audit44 integrasi: gaji legacy pecahan tidak di-trunc diam-
  // diam (jalur tulis #7 menolak); slip ditahan jujur.
  const legacyFractionSetting44 = rawSetting && [
    'base_salary','transport_allowance','meal_allowance',
    'phone_allowance','other_allowance',
    'absence_deduction_per_day','bonus_per_ticket']
    .some((k) => rawSetting[k] !== null && rawSetting[k] !== undefined &&
      rawSetting[k] !== '' && !Number.isSafeInteger(Number(rawSetting[k])));
  if (legacyFractionSetting44) {
    throw new Error('Pengaturan gaji berisi nominal pecahan/belum terbaca; perbaiki pengaturan gaji dulu, slip tidak dibuat dari angka terpotong.');
  }
  if (!setting) {
    throw new Error(`Pengaturan gaji belum diset untuk ${employeeType} ID ${employeeId}`);
  }

  const monthStr = String(month).padStart(2, '0');
  const yearStr = String(year);

  // Cek apakah slip sudah ada
  const existing = db.prepare(`
    SELECT id FROM payroll_slips
    WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = ?
      AND employee_id = ? AND period_month = ? AND period_year = ?
  `).get(employeeType, employeeId, month, year);

  if (existing) {
    throw new Error(`Slip gaji sudah ada untuk periode ${month}/${year}. Hapus dulu jika ingin generate ulang.`);
  }

  const employeeName = getEmployeeName(employeeType, employeeId);
  const attendance = getAttendanceData(employeeType, employeeId, month, year);

  // Cek apakah ada catatan absensi digital untuk karyawan ini di bulan tersebut
  const hasAttendanceLogs = db.prepare(`
    SELECT 1 FROM attendance 
    WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = ?
      AND employee_id = ?
      AND strftime('%Y', check_in_time) = ?
      AND strftime('%m', check_in_time) = ? 
    LIMIT 1
  `).get(employeeType, employeeId, yearStr, monthStr);

  let actualWorkingDays = 0;
  let absentDays = 0;
  let absenceDeduction = 0;
  let initialNote = '';

  if (!hasAttendanceLogs) {
    // Jika belum ada log absensi online/GPS, jangan potong gaji otomatis 26 hari! Set hadir penuh
    actualWorkingDays = setting.working_days_per_month || 26;
    absentDays = 0;
    absenceDeduction = 0;
    initialNote = 'Kehadiran default penuh (belum ada absensi GPS)';
  } else {
    actualWorkingDays = attendance.workingDays;
    absentDays = Math.max(0, (setting.working_days_per_month || 26) - actualWorkingDays);
    absenceDeduction = absentDays * (setting.absence_deduction_per_day || 0);
  }

  // Hitung bonus performa teknisi
  let ticketsResolved = 0;
  let ticketBonus = 0;
  if (employeeType === 'technician' && setting.bonus_per_ticket > 0) {
    ticketsResolved = getTicketsResolvedCount(employeeId, month, year);
    ticketBonus = ticketsResolved * setting.bonus_per_ticket;
  }

  // Hitung komisi kolektor (dukung % atau nominal flat per tagihan)
  let collectionAmount = 0;
  let collectionCommission = 0;
  if (employeeType === 'collector' && setting.commission_percentage > 0) {
    collectionAmount = getCollectionAmount(employeeId, month, year);
    if (setting.commission_percentage <= 100) {
      collectionCommission = Math.round(collectionAmount * (setting.commission_percentage / 100));
    } else {
      // Input pengguna berupa nominal rupiah flat (misal Rp 5.000 per tagihan)
      const invCount = getCollectionCount(employeeId, month, year);
      collectionCommission = Math.round(invCount * setting.commission_percentage);
    }
  }

  // Audit40 #3: tanda review durasi + lembur tertahan wajib
  // terbaca di slip (bukan hanya angka internal), agar admin
  // memeriksa sebelum approve/bayar. Admin bisa mengedit
  // slip draft sesudah review bila lembur memang sah.
  if (legacyNegativeSetting) {
    const note = 'PERLU REVIEW PENGATURAN GAJI: ada nilai negatif lama yang dijepit 0 saat generate.';
    initialNote = initialNote ? `${initialNote} | ${note}` : note;
  }
  if (attendance.durationReviewDays > 0) {
    const heldHours = Math.round(
      ((attendance.heldOvertimeMinutes || 0) / 60) * 10) / 10;
    const reviewNote = `PERLU REVIEW DURASI ABSEN: ${attendance.durationReviewDays} hari durasi tidak wajar; lembur ${heldHours} jam DITAHAN (tidak dibayar) sampai admin memeriksa absensi.`;
    initialNote = initialNote
      ? `${initialNote} | ${reviewNote}` : reviewNote;
  }
  // Hitung overtime bonus (Rp 15.000 per jam lembur)
  const overtimeHours = Math.round((attendance.overtimeMinutes / 60) * 10) / 10;
  const overtimeBonus = Math.round(overtimeHours * 15000);

  // Hitung potongan terlambat (25% dari tarif absen per hari terlambat)
  const lateDeduction = attendance.lateDays * Math.round((setting.absence_deduction_per_day || 0) * 0.25);

  // Total pendapatan
  const grossSalary = setting.base_salary
    + setting.transport_allowance
    + setting.meal_allowance
    + setting.phone_allowance
    + setting.other_allowance
    + ticketBonus
    + collectionCommission
    + overtimeBonus;

  // Total potongan
  const totalDeductions = absenceDeduction + lateDeduction;

  // Gaji bersih
  const netSalary = Math.max(0, grossSalary - totalDeductions);

  const result = db.prepare(`
    INSERT INTO payroll_slips (
      employee_type, employee_id, employee_name, period_month, period_year,
      base_salary, transport_allowance, meal_allowance, phone_allowance,
      other_allowance, other_allowance_note,
      working_days, absent_days, late_days, overtime_hours,
      total_tickets_resolved, total_collection_amount,
      ticket_bonus, collection_commission, overtime_bonus,
      absence_deduction, late_deduction, other_deduction, other_deduction_note,
      gross_salary, total_deductions, net_salary, status, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)
  `).run(
    employeeType, employeeId, employeeName, month, year,
    setting.base_salary, setting.transport_allowance, setting.meal_allowance,
    setting.phone_allowance, setting.other_allowance, setting.other_allowance_note || '',
    actualWorkingDays, absentDays, attendance.lateDays, overtimeHours,
    ticketsResolved, collectionAmount,
    ticketBonus, collectionCommission, overtimeBonus,
    absenceDeduction, lateDeduction, 0, '',
    grossSalary, totalDeductions, netSalary,
    initialNote
  );

  return result.lastInsertRowid;
}

function generateAllSlips(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  const employees = getAllEmployees();
  let generated = 0;
  let skipped = 0;
  const errors = [];

  for (const emp of employees) {
    if (!emp.payroll) {
      skipped++;
      continue;
    }
    try {
      generateSlip(emp.employee_type, emp.id, month, year);
      generated++;
    } catch (e) {
      if (e.message.includes('Slip gaji sudah ada')) {
        skipped++;
      } else {
        errors.push(`${emp.name}: ${e.message}`);
      }
    }
  }

  return { generated, skipped, errors };
}

// ─── PAYROLL SLIP CRUD ───────────────────────────────────────────────────────

function getSlipById(id) {
  return db.prepare('SELECT * FROM payroll_slips WHERE id = ?').get(id);
}

function getSlipsByPeriod(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  return db.prepare(`
    SELECT * FROM payroll_slips
    WHERE period_month = ? AND period_year = ?
    ORDER BY employee_type, employee_name
  `).all(month, year);
}

function getSlipsByEmployee(employeeType, employeeId) {
  return db.prepare(`
    SELECT * FROM payroll_slips
    WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = ?
      AND employee_id = ?
    ORDER BY period_year DESC, period_month DESC
  `).all(normalizeEmployeeType(employeeType) || '', employeeId);
}

function updateSlipDeductions(id, otherDeduction, otherDeductionNote) {
  const slip = getSlipById(id);
  if (!slip) throw new Error('Slip tidak ditemukan');
  if (String(slip.status || '').trim().toLowerCase() !== 'draft') throw new Error('Hanya slip draft yang bisa diedit');

  const od = nonNegativeMoney(otherDeduction, 'Potongan lain');
  const newTotalDeductions = clampMoney(slip.absence_deduction) +
    clampMoney(slip.late_deduction) + od;
  const newNetSalary = Math.max(0, clampMoney(slip.gross_salary) - newTotalDeductions);

  return db.prepare(`
    UPDATE payroll_slips SET
      other_deduction = ?, other_deduction_note = ?,
      total_deductions = ?, net_salary = ?
    WHERE id = ?
  `).run(od, otherDeductionNote || '', newTotalDeductions, newNetSalary, id);
}

function updateSlip(id, data) {
  const slip = getSlipById(id);
  if (!slip) throw new Error('Slip tidak ditemukan');
  if (String(slip.status || '').trim().toLowerCase() !== 'draft') throw new Error('Hanya slip berstatus draft yang dapat diedit');

  // Audit41 #10: edit slip menolak negatif/NaN; potongan
  // negatif tidak boleh menaikkan gaji bersih di atas kotor.
  const pickMoney = (key, label) =>
    (data[key] !== undefined && data[key] !== '')
      ? nonNegativeMoney(data[key], label) : clampMoney(slip[key]);
  const pickDays = (key, label) => {
    const value = (data[key] !== undefined && data[key] !== '')
      ? Number(data[key]) : Number(slip[key]);
    if (!Number.isInteger(value) || value < 0 || value > 31) {
      payrollFail(`${label} wajib 0-31 hari.`);
    }
    return value;
  };
  const baseSalary = pickMoney('base_salary', 'Gaji pokok');
  const transportAllowance = pickMoney('transport_allowance', 'Tunjangan transport');
  const mealAllowance = pickMoney('meal_allowance', 'Tunjangan makan');
  const phoneAllowance = pickMoney('phone_allowance', 'Tunjangan telepon');
  const otherAllowance = pickMoney('other_allowance', 'Tunjangan lain');
  const otherAllowanceNote = (data.other_allowance_note !== undefined) ? String(data.other_allowance_note) : slip.other_allowance_note;
  const workingDays = pickDays('working_days', 'Hari kerja');
  const absentDays = pickDays('absent_days', 'Hari absen');
  const lateDays = pickDays('late_days', 'Hari terlambat');
  const overtimeHoursRaw = (data.overtime_hours !== undefined && data.overtime_hours !== '')
    ? Number(data.overtime_hours) : Number(slip.overtime_hours);
  if (!Number.isFinite(overtimeHoursRaw) || overtimeHoursRaw < 0 ||
      overtimeHoursRaw > 31 * 24) {
    payrollFail('Jam lembur tidak boleh negatif / tidak wajar.');
  }
  const overtimeHours = overtimeHoursRaw;
  const overtimeBonus = pickMoney('overtime_bonus', 'Bonus lembur');
  const ticketBonus = pickMoney('ticket_bonus', 'Bonus tiket');
  const collectionCommission = pickMoney('collection_commission', 'Komisi kolektor');
  const absenceDeduction = pickMoney('absence_deduction', 'Potongan absen');
  const lateDeduction = pickMoney('late_deduction', 'Potongan terlambat');
  const otherDeduction = pickMoney('other_deduction', 'Potongan lain');
  const otherDeductionNote = (data.other_deduction_note !== undefined) ? String(data.other_deduction_note) : slip.other_deduction_note;
  const notes = (data.notes !== undefined) ? String(data.notes) : slip.notes;

  const grossSalary = baseSalary + transportAllowance + mealAllowance + phoneAllowance + otherAllowance + ticketBonus + collectionCommission + overtimeBonus;
  const totalDeductions = absenceDeduction + lateDeduction + otherDeduction;
  const netSalary = Math.max(0, grossSalary - totalDeductions);

  db.prepare(`
    UPDATE payroll_slips SET
      base_salary = ?, transport_allowance = ?, meal_allowance = ?,
      phone_allowance = ?, other_allowance = ?, other_allowance_note = ?,
      working_days = ?, absent_days = ?, late_days = ?,
      overtime_hours = ?, overtime_bonus = ?,
      ticket_bonus = ?, collection_commission = ?,
      absence_deduction = ?, late_deduction = ?,
      other_deduction = ?, other_deduction_note = ?,
      gross_salary = ?, total_deductions = ?, net_salary = ?,
      notes = ?
    WHERE id = ?
  `).run(
    baseSalary, transportAllowance, mealAllowance,
    phoneAllowance, otherAllowance, otherAllowanceNote || '',
    workingDays, absentDays, lateDays,
    overtimeHours, overtimeBonus,
    ticketBonus, collectionCommission,
    absenceDeduction, lateDeduction,
    otherDeduction, otherDeductionNote || '',
    grossSalary, totalDeductions, netSalary,
    notes || '', id
  );

  return getSlipById(id);
}

function approveSlip(id) {
  const slip = getSlipById(id);
  if (!slip) throw new Error('Slip tidak ditemukan');
  if (String(slip.status || '').trim().toLowerCase() !== 'draft') throw new Error('Hanya slip draft yang bisa di-approve');

  return db.prepare(`
    UPDATE payroll_slips SET status = 'approved', approved_at = (NOW_LOCAL()) WHERE id = ?
  `).run(id);
}

// Audit40 #4: expense gaji deterministik per slip
// (receipt_number PAYROLL-SLIP-<id>) + status paid dalam
// SATU transaksi. Gagal expense = slip tetap approved
// (bisa diulang), bukan paid tanpa expense. Ulang sesudah
// sukses = idempoten, expense tidak dobel. Slip lama yang
// terlanjur paid tanpa expense diperbaiki sekali saat
// markSlipPaid/bulk dipanggil lagi.
function payrollExpenseReceipt(slipId) {
  return `PAYROLL-SLIP-${Number(slipId)}`;
}
function ensurePayrollExpense(slip) {
  const receipt = payrollExpenseReceipt(slip.id);
  const cols = db.prepare('PRAGMA table_info(expenses)').all()
    .map((c) => c.name);
  if (cols.includes('receipt_number')) {
    const existing = db.prepare(
      'SELECT id FROM expenses WHERE receipt_number = ?').get(receipt);
    if (existing) return { inserted: false, expenseId: existing.id };
    // Audit40 integrasi: expense gaji lama (sebelum receipt)
    // hanya berpenanda deskripsi persis tanpa [PAYROLL-SLIP-..].
    // Kenali + isi receipt-nya, jangan buat expense kedua.
    const legacyDesc = `Gaji ${slip.employee_name} (Periode ${moneyPolicy.periodLabel(slip.period_month, slip.period_year)})`;
    const legacy = db.prepare(
      `SELECT id FROM expenses WHERE description = ?
         AND (receipt_number IS NULL OR TRIM(receipt_number) = '')`)
      .get(legacyDesc);
    if (legacy) {
      db.prepare('UPDATE expenses SET receipt_number = ? WHERE id = ?')
        .run(receipt, legacy.id);
      return { inserted: false, expenseId: legacy.id, legacy: true };
    }
    const info = db.prepare(`
      INSERT INTO expenses (date, category, amount, description,
        payment_method, recorded_by_name, receipt_number)
      VALUES (date('now', 'localtime'), 'Gaji & Tunjangan', ?, ?,
        'transfer', 'Sistem (Payroll)', ?)
    `).run(slip.net_salary,
      `Gaji ${slip.employee_name} (Periode ${moneyPolicy.periodLabel(slip.period_month, slip.period_year)})`,
      receipt);
    return { inserted: true, expenseId: Number(info.lastInsertRowid) };
  }
  // Skema sangat lama tanpa receipt_number: tetap atomik
  // (transaksi pemanggil), penanda di deskripsi dicek dulu.
  const desc = `Gaji ${slip.employee_name} (Periode ${moneyPolicy.periodLabel(slip.period_month, slip.period_year)}) [${receipt}]`;
  const existing = db.prepare(
    'SELECT id FROM expenses WHERE description = ?').get(desc);
  if (existing) return { inserted: false, expenseId: existing.id };
  const info = db.prepare(`
    INSERT INTO expenses (date, category, amount, description,
      payment_method, recorded_by_name)
    VALUES (date('now', 'localtime'), 'Gaji & Tunjangan', ?, ?,
      'transfer', 'Sistem (Payroll)')
  `).run(slip.net_salary, desc);
  return { inserted: true, expenseId: Number(info.lastInsertRowid) };
}
function paySlipInTransaction(slip) {
  const status = String(slip.status || '').trim().toLowerCase();
  if (status === 'paid') {
    const expense = ensurePayrollExpense(slip);
    return { changes: 0, duplicate: true, ...expense };
  }
  if (status !== 'approved') {
    throw new Error('Hanya slip yang sudah disetujui yang bisa ditandai lunas');
  }
  const result = db.prepare(`
    UPDATE payroll_slips SET status = 'paid', paid_at = (NOW_LOCAL())
    WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'approved'
  `).run(slip.id);
  if (!result.changes) {
    throw new Error('Slip gaji sudah berubah statusnya; muat ulang sebelum membayar.');
  }
  const expense = ensurePayrollExpense(slip);
  return { changes: 1, duplicate: false, ...expense };
}
function markSlipPaid(id) {
  require('./moneyAudit34Service')
    .assertNotMaintenance(db, 'pembayaran gaji');
  const slip = getSlipById(id);
  if (!slip) throw new Error('Slip tidak ditemukan');
  return db.transaction(() => paySlipInTransaction(slip))();
}

function bulkApprove(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  return db.prepare(`
    UPDATE payroll_slips SET status = 'approved', approved_at = (NOW_LOCAL())
    WHERE period_month = ? AND period_year = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'draft'
  `).run(month, year);
}

function bulkMarkPaid(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  require('./moneyAudit34Service')
    .assertNotMaintenance(db, 'pembayaran gaji massal');
  // Satu transaksi untuk SEMUA slip periode ini: satu
  // expense gagal = tidak ada slip yang jadi paid dan tidak
  // ada expense parsial. Ulang = idempoten (slip paid lama
  // tanpa expense sekalian diperbaiki, yang sudah ada
  // expense-nya tidak didobel).
  return db.transaction(() => {
    const slips = db.prepare(`
      SELECT * FROM payroll_slips
      WHERE period_month = ? AND period_year = ?
        AND LOWER(TRIM(COALESCE(status, ''))) IN ('approved', 'paid')
      ORDER BY id ASC`).all(month, year);
    let paid = 0; let expensesInserted = 0; let duplicates = 0;
    for (const slip of slips) {
      const r = paySlipInTransaction(slip);
      paid += r.changes;
      if (r.inserted) expensesInserted++;
      if (r.duplicate) duplicates++;
    }
    return { changes: paid, paid, expensesInserted, duplicates,
      total: slips.length };
  })();
}

function deleteSlip(id) {
  const slip = getSlipById(id);
  if (!slip) throw new Error('Slip tidak ditemukan');
  if (String(slip.status || '').trim().toLowerCase() === 'paid') throw new Error('Slip yang sudah lunas tidak bisa dihapus');
  return db.prepare('DELETE FROM payroll_slips WHERE id = ?').run(id);
}

function deleteSlipsByPeriod(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  return db.prepare(`
    DELETE FROM payroll_slips
    WHERE period_month = ? AND period_year = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'draft'
  `).run(month, year);
}

// ─── STATISTICS ──────────────────────────────────────────────────────────────

function getPayrollSummary(month, year) {
  ({ month, year } = validatePayrollPeriod(month, year));
  const result = db.prepare(`
    SELECT
      COUNT(*) as total_slips,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'draft' THEN 1 ELSE 0 END) as draft_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'approved' THEN 1 ELSE 0 END) as approved_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'paid' THEN 1 ELSE 0 END) as paid_count,
      COALESCE(SUM(gross_salary), 0) as total_gross,
      COALESCE(SUM(total_deductions), 0) as total_deductions,
      COALESCE(SUM(net_salary), 0) as total_net
    FROM payroll_slips
    WHERE period_month = ? AND period_year = ?
  `).get(month, year);

  return result || {
    total_slips: 0, draft_count: 0, approved_count: 0, paid_count: 0,
    total_gross: 0, total_deductions: 0, total_net: 0
  };
}

function getAvailablePeriods() {
  return db.prepare(`
    SELECT DISTINCT period_month, period_year
    FROM payroll_slips
    ORDER BY period_year DESC, period_month DESC
    LIMIT 24
  `).all();
}

module.exports = {
  EMPLOYEE_TYPES,
  getPayrollSetting, getAllPayrollSettings, upsertPayrollSetting, deletePayrollSetting,
  getAllEmployees, getEmployeeName, getEmployeePhone,
  getTicketsResolvedCount, getCollectionAmount, getCollectionCount, getAttendanceData,
  generateSlip, generateAllSlips,
  getSlipById, getSlipsByPeriod, getSlipsByEmployee,
  updateSlip, updateSlipDeductions, approveSlip, markSlipPaid,
  bulkApprove, bulkMarkPaid,
  deleteSlip, deleteSlipsByPeriod,
  getPayrollSummary, getAvailablePeriods, validatePayrollPeriod
};
