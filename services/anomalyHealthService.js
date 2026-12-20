'use strict';
// Peringatan aneh/anomali + cek kesehatan berbasis data real.
// Baca saja: tidak mengubah data, pembayaran, atau pengaturan.
const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const receivablePeriod = require('../utils/receivablePeriod');
const ewalletLog = require('../utils/ewalletLog');
const { voucherNameDurationMismatch } = require('../utils/mikhmonParser');
const { getCurrentDateInTimezone, getSetting } = require('../config/settingsManager');

function safeCount(sql, params = []) {
  try {
    const row = db.prepare(sql).get(...params);
    return row ? Number(row.c || 0) : 0;
  } catch (_) { return null; }
}
function safeSum(sql, params = []) {
  try {
    const row = db.prepare(sql).get(...params);
    return row ? Number(row.t || 0) : 0;
  } catch (_) { return null; }
}

function latestBackup(nowMs = Date.now()) {
  const dir = path.join(__dirname, '..', 'backups');
  let best = null;
  try {
    if (!fs.existsSync(dir)) return { status: 'missing', label: 'Belum ada folder backup', fileName: null, sizeBytes: null, ageHours: null };
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith('.')) continue;
      const lower = file.toLowerCase();
      if (!(lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.json') || lower.endsWith('.tar.gz') || lower.endsWith('.zip'))) continue;
      if (lower.includes('gobesnet-update')) continue;
      try {
        const st = fs.statSync(path.join(dir, file));
        if (!st.isFile()) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { fileName: file, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      } catch (_) {}
    }
  } catch (_) {
    return { status: 'unknown', label: 'Backup belum bisa diperiksa', fileName: null, sizeBytes: null, ageHours: null };
  }
  if (!best) return { status: 'missing', label: 'Belum ada file backup', fileName: null, sizeBytes: null, ageHours: null };
  const ageHours = Math.max(0, (nowMs - best.mtimeMs) / 3600000);
  let status = 'ok';
  let label = 'Backup terbaru sehat (file ada & tidak kosong)';
  if (best.sizeBytes <= 0) { status = 'critical'; label = 'Backup terbaru kosong (0 byte)'; }
  else if (ageHours > 36) { status = 'critical'; label = 'Backup terbaru basi (>36 jam)'; }
  else if (ageHours > 26) { status = 'warning'; label = 'Backup terbaru mulai lama (>26 jam)'; }
  return { ...best, ageHours: Math.round(ageHours * 10) / 10, status, label, restoreProven: false };
}

function getAnomalies(now = new Date()) {
  const anomalies = [];
  const add = (level, title, detail, href) => anomalies.push({ level, title, detail, href });

  const suspectExpenses = safeCount("SELECT COUNT(*) AS c FROM expenses WHERE amount < 1000 OR TRIM(COALESCE(description,'')) = ''");
  if (suspectExpenses > 0) add('warning', 'Pengeluaran mencurigakan', `${suspectExpenses} pengeluaran nominal < Rp1.000 atau tanpa keterangan. Periksa manual, jangan dihapus otomatis.`, '/admin/finance/expenses');
  const suspectCashIn = safeCount("SELECT COUNT(*) AS c FROM cash_in WHERE amount < 1000 OR TRIM(COALESCE(description,'')) = ''");
  if (suspectCashIn > 0) add('warning', 'Kas masuk lain-lain mencurigakan', `${suspectCashIn} kas manual nominal < Rp1.000 atau tanpa keterangan.`, '/admin/finance/cash-in');

  try {
    const split = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
    if (split.futureCount > 0) add('info', 'Piutang periode depan terpisah', `${split.futureCount} tagihan periode depan Rp ${split.futureAmount.toLocaleString('id-ID')} belum tertagih dan tidak dicampur piutang berjalan.`, '/admin/reports');
  } catch (_) {}

  try {
    const packages = db.prepare('SELECT profile_name, validity FROM voucher_packages').all();
    const mismatched = packages.filter((p) => voucherNameDurationMismatch(p.profile_name, p.validity));
    if (mismatched.length) add('warning', 'Paket voucher nama ≠ durasi', `${mismatched.length} paket: ${mismatched.slice(0, 3).map((p) => p.profile_name).join(', ')}. Perbaiki nama profile atau durasi di MikroTik.`, '/admin/vouchers/packages');
    const stale = safeCount("SELECT COUNT(*) AS c FROM voucher_packages WHERE COALESCE(is_stale,0) = 1");
    if (stale > 0) add('warning', 'Profile voucher hilang dari MikroTik', `${stale} paket ditandai stale oleh sinkron voucher.`, '/admin/vouchers/packages');
  } catch (_) {}

  const loginFailed24h = safeCount("SELECT COUNT(*) AS c FROM audit_trail WHERE action = 'LOGIN_FAILED' AND created_at >= datetime(NOW_LOCAL(), '-24 hours')");
  if (loginFailed24h >= 5) add('warning', 'Login gagal berulang 24 jam', `${loginFailed24h} percobaan login gagal tercatat. Periksa Log Aktivitas.`, '/admin/audit-logs');
  const brute24h = safeCount("SELECT COUNT(*) AS c FROM audit_trail WHERE action LIKE '%BRUTE%' AND created_at >= datetime(NOW_LOCAL(), '-24 hours')");
  if (brute24h > 0) add('critical', 'Brute force 24 jam', `${brute24h} kejadian brute force tercatat.`, '/admin/audit-logs');

  const ewalletUnmatched = safeCount(`SELECT COUNT(*) AS c FROM webhook_payment_notifs WHERE ${ewalletLog.STATUS_SQL.belum_cocok}`);
  if (ewalletUnmatched >= 5) add('warning', 'E-wallet belum cocok menumpuk', `${ewalletUnmatched} notifikasi pembayaran belum cocok (bisa transfer pribadi/ambigu).`, '/admin/ewallet-logs');

  const backup = latestBackup(now.getTime());
  if (backup.status === 'critical' || backup.status === 'missing') add('critical', 'Backup perlu diperiksa', backup.label + (backup.fileName ? ` (${backup.fileName})` : '') + '. File ada saja belum membuktikan restore berhasil.', '/admin/backup');
  else if (backup.status === 'warning') add('warning', 'Backup mulai lama', `${backup.label} (${backup.fileName}, umur ${backup.ageHours} jam).`, '/admin/backup');

  return { anomalies, backup, checkedAt: now.toISOString() };
}

function getHealthChecks(monitoringHealth) {
  const checks = [];
  let dbOk = false;
  try { dbOk = Number(db.prepare('SELECT 1 AS ok').get().ok) === 1; } catch (_) {}
  checks.push({ name: 'Database', status: dbOk ? 'ok' : 'critical', detail: dbOk ? 'Bisa dibaca' : 'Tidak bisa dibaca' });
  const backup = latestBackup();
  checks.push({
    name: 'Backup terakhir',
    status: backup.status === 'ok' ? 'ok' : backup.status === 'warning' ? 'warning' : 'critical',
    detail: backup.fileName
      ? `${backup.fileName} • ${backup.sizeBytes} byte • umur ${backup.ageHours} jam • restore belum dibuktikan dari cek ini`
      : backup.label
  });
  const autoBackup = getSetting('auto_backup_enabled', true);
  checks.push({
    name: 'Backup otomatis',
    status: (autoBackup === true || String(autoBackup) === 'true') ? 'ok' : 'warning',
    detail: (autoBackup === true || String(autoBackup) === 'true') ? 'Aktif di pengaturan (kirim Telegram tetap perlu bukti log)' : 'Nonaktif di pengaturan'
  });
  if (monitoringHealth && monitoringHealth.metrics) {
    const cpu = parseFloat(monitoringHealth.metrics.system?.cpu?.usage);
    const mem = parseFloat(monitoringHealth.metrics.system?.memory?.percentage);
    checks.push({ name: 'CPU host', status: cpu > 85 ? 'critical' : cpu > 65 ? 'warning' : 'ok', detail: Number.isFinite(cpu) ? `${cpu}%` : 'belum terbaca' });
    checks.push({ name: 'RAM host', status: mem > 85 ? 'critical' : mem > 70 ? 'warning' : 'ok', detail: Number.isFinite(mem) ? `${mem}%` : 'belum terbaca' });
    const disk = monitoringHealth.metrics.disk?.percentage;
    const diskN = disk && disk !== 'N/A' ? parseFloat(String(disk).replace('%', '')) : null;
    checks.push({ name: 'Disk host', status: diskN === null ? 'warning' : diskN > 90 ? 'critical' : diskN > 75 ? 'warning' : 'ok', detail: disk || 'belum terbaca' });
  }
  checks.push({ name: 'Router / ACS / OLT / WhatsApp', status: 'warning', detail: 'Tidak dicek dari ringkasan ini agar halaman cepat; lihat Dashboard, MikroTik, ACS, OLT, WhatsApp untuk status real.' });
  return checks;
}

// Laporan mingguan: 7 hari terakhir vs 7 hari sebelumnya (tanggal WIB
// dari pemanggil). Definisi kas sama laporan keuangan (5 komponen).
function weeklyRange(todayWib) {
  const end = new Date(Date.UTC(todayWib.getFullYear(), todayWib.getMonth(), todayWib.getDate()));
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - 6);
  const prevEnd = new Date(start); prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
  const prevStart = new Date(prevEnd); prevStart.setUTCDate(prevStart.getUTCDate() - 6);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { start: fmt(start), end: fmt(end), prevStart: fmt(prevStart), prevEnd: fmt(prevEnd) };
}
function cashComponentsBetween(start, end) {
  const direct = safeSum(`SELECT SUM(amount) AS t FROM invoices WHERE status='paid' AND date(paid_at) BETWEEN ? AND ? AND (paid_by_name IS NULL OR paid_by_name NOT LIKE 'Agent %')`, [start, end]) || 0;
  const agentTopup = safeSum(`SELECT SUM(amount_buy) AS t FROM agent_transactions WHERE type='topup' AND date(created_at) BETWEEN ? AND ?`, [start, end]) || 0;
  const voucher = safeSum(`SELECT SUM(price) AS t FROM public_voucher_orders WHERE status='paid' AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?`, [start, end]) || 0;
  const donation = safeSum(`SELECT SUM(COALESCE(qris_amount_unique, amount)) AS t FROM public_donation_orders WHERE status='paid' AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?`, [start, end]) || 0;
  const manual = safeSum(`SELECT SUM(amount) AS t FROM cash_in WHERE date(date) BETWEEN ? AND ?`, [start, end]) || 0;
  const expense = (safeSum(`SELECT SUM(amount) AS t FROM expenses WHERE date(date) BETWEEN ? AND ?`, [start, end]) || 0)
    + (safeSum(`SELECT SUM(digi_price) AS t FROM agent_transactions WHERE type='pulsa' AND digi_status='sukses' AND date(created_at) BETWEEN ? AND ?`, [start, end]) || 0);
  const paidInvoices = safeCount(`SELECT COUNT(*) AS c FROM invoices WHERE status='paid' AND date(paid_at) BETWEEN ? AND ?`, [start, end]) || 0;
  const newCustomers = safeCount(`SELECT COUNT(*) AS c FROM customers WHERE date(created_at) BETWEEN ? AND ?`, [start, end]);
  const tickets = safeCount(`SELECT COUNT(*) AS c FROM tickets WHERE date(created_at) BETWEEN ? AND ?`, [start, end]);
  const loginFailed = safeCount(`SELECT COUNT(*) AS c FROM audit_trail WHERE action='LOGIN_FAILED' AND date(created_at) BETWEEN ? AND ?`, [start, end]);
  const total = direct + agentTopup + voucher + donation + manual;
  return { direct, agentTopup, voucher, donation, manual, total, expense, net: total - expense, paidInvoices, newCustomers, tickets, loginFailed };
}
function getWeeklyReport(todayWib = getCurrentDateInTimezone()) {
  const range = weeklyRange(todayWib);
  let split = null;
  try { split = receivablePeriod.getReceivableSplit(db, todayWib); } catch (_) {}
  return {
    range,
    current: cashComponentsBetween(range.start, range.end),
    previous: cashComponentsBetween(range.prevStart, range.prevEnd),
    receivableDue: split ? { amount: split.dueAmount, count: split.dueCount } : null,
    receivableFuture: split ? { amount: split.futureAmount, count: split.futureCount } : null
  };
}

module.exports = { getAnomalies, getHealthChecks, latestBackup, getWeeklyReport, weeklyRange, _internals: { cashComponentsBetween } };
