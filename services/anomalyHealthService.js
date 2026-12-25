/* Audit42 #15: token uang legacy beda huruf/spasi tetap terhitung sekali. */
'use strict';
// Peringatan aneh/anomali + cek kesehatan berbasis data real.
// Baca saja: tidak mengubah data, pembayaran, atau pengaturan.
const fs = require('fs');
const tls = require('tls');
const path = require('path');
const db = require('../config/database');
const receivablePeriod = require('../utils/receivablePeriod');
const cashInReport = require('../utils/cashInReport');
const ewalletLog = require('../utils/ewalletLog');
const { voucherNameDurationMismatch, voucherMismatchLabel } = require('../utils/mikhmonParser');
const { parseBooleanSetting } = require('../utils/backupSchedule');
const { getCurrentDateInTimezone, getSetting } = require('../config/settingsManager');

// Angka desimal tampil koma (Indonesia), bukan titik: 40,5 jam / 12,34%.
function fmtDesimal(nilai, digit = 1) {
  const n = Number(nilai);
  if (!Number.isFinite(n)) return 'belum terbaca';
  return n.toFixed(digit).replace('.', ',');
}
function fmtJam(jam) { return fmtDesimal(jam, 1) + ' jam'; }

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
  let updateSnapshot = null;
  const isRealBackup = (lower) =>
    /^(billing_db_|billing_backup_|uploaded_db_).+\.(db|sqlite)$/.test(lower) ||
    /^gobesnet-backup-.+\.tar\.gz$/.test(lower);
  try {
    if (!fs.existsSync(dir)) return { status: 'missing', label: 'Belum ada folder backup', fileName: null, sizeBytes: null, ageHours: null, updateSnapshot: null };
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith('.')) continue;
      const lower = file.toLowerCase();
      try {
        const st = fs.statSync(path.join(dir, file));
        if (st.isDirectory()) {
          if (/^gobesnet-update-/.test(lower) &&
              (!updateSnapshot || st.mtimeMs > updateSnapshot.mtimeMs)) {
            updateSnapshot = { fileName: file, mtimeMs: st.mtimeMs,
              ageHours: Math.round(Math.max(0, (nowMs - st.mtimeMs) / 3600000) * 10) / 10 };
          }
          continue;
        }
        if (!st.isFile() || st.size <= 0 || !isRealBackup(lower)) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { fileName: file, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      } catch (_) {}
    }
  } catch (_) {
    return { status: 'unknown', label: 'Backup belum bisa diperiksa', fileName: null, sizeBytes: null, ageHours: null, updateSnapshot };
  }
  if (!best) return { status: 'missing', label: 'Belum ada file backup terjadwal/database', fileName: null, sizeBytes: null, ageHours: null, updateSnapshot };
  const ageHours = Math.max(0, (nowMs - best.mtimeMs) / 3600000);
  let status = 'ok';
  let label = 'Backup terjadwal/database terbaru sehat (file ada & tidak kosong)';
  if (ageHours > 36) { status = 'critical'; label = 'Backup terjadwal/database terbaru basi (>36 jam)'; }
  else if (ageHours > 26) { status = 'warning'; label = 'Backup terjadwal/database terbaru mulai lama (>26 jam)'; }
  if (status !== 'ok' && updateSnapshot) {
    label += `; snapshot update terakhir ${updateSnapshot.fileName} umur ${fmtJam(updateSnapshot.ageHours)} (bukan pengganti backup terjadwal)`;
  }
  return { ...best, ageHours: Math.round(ageHours * 10) / 10, status, label, restoreProven: false, updateSnapshot };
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
    // Hanya paket AKTIF: 7-Hari aktif benar 7d dan 30-Hari sengaja
    // nonaktif keputusan Imam — paket nonaktif/legacy tidak boleh
    // memicu peringatan palsu.
    const packages = db.prepare(
      'SELECT profile_name, validity FROM voucher_packages WHERE is_active = 1').all();
    const mismatched = packages.filter((p) => voucherNameDurationMismatch(p.profile_name, p.validity));
    if (mismatched.length) add('warning', 'Paket voucher nama ≠ durasi',
      `${mismatched.length} paket: ${mismatched.slice(0, 3).map((p) => `${p.profile_name} (${voucherMismatchLabel(p.profile_name, p.validity)})`).join('; ')}. Harga, voucher aktif, dan pembayaran tidak diubah otomatis. Keputusan pemilik: ganti nama profile di MikroTik mengikuti durasi nyata, atau ubah durasi profile mengikuti nama — lalu sinkronkan paket.`,
      '/admin/vouchers/packages');
  } catch (_) {}

  const lowStock = safeCount(`SELECT COUNT(*) AS c FROM (
    SELECT i.id FROM inventory_items i
    LEFT JOIN inventory_stock s ON s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'
    GROUP BY i.id HAVING COALESCE(SUM(s.quantity), 0) <= COALESCE(i.min_stock, 5))`);
  if (lowStock > 0) add('warning', 'Stok kritis', `${lowStock} barang stok tersedia di bawah/sama ambang minimum. WA admin 1x saat masuk kritis/habis + ringkasan harian bila masih kritis. Periksa Inventaris sebelum kehabisan.`, '/admin/inventory');
  const pendingStockReports = safeCount("SELECT COUNT(*) AS c FROM tech_stock_reports WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') = 'pending'");
  if (pendingStockReports > 0) add('warning', 'Laporan stok teknisi menunggu verifikasi', `${pendingStockReports} laporan pengeluaran/penggunaan stok teknisi belum diverifikasi admin (WA admin 1x per laporan). Stok sudah berkurang; periksa foto dan jumlahnya.`, '/admin/inventory?tab=tech-stock');

  const rejectedStockNeedsCorrection = safeCount(`
    SELECT COUNT(DISTINCT t.id) AS c
    FROM tickets t
    JOIN tech_stock_reports r ON r.ticket_id = t.id AND REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(r.status,''))),'-','_'),' ','_'),'__','_'),'__','_') = 'rejected'
    WHERE t.technician_id IS NOT NULL
      AND LOWER(TRIM(COALESCE(t.status,''))) IN ('resolved','closed','done','completed','selesai','ditutup')
      AND NOT EXISTS (
        SELECT 1 FROM tech_stock_reports v
        WHERE v.ticket_id = t.id
          AND REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(v.status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('pending', 'verified')
          AND TRIM(COALESCE(v.photo_path, '')) != ''
      )`);
  if (rejectedStockNeedsCorrection > 0) add('critical', 'Laporan stok ditolak perlu koreksi',
    `${rejectedStockNeedsCorrection} tiket selesai laporan stoknya ditolak admin dan belum ada laporan koreksi sah. Stok sudah dikembalikan; teknisi wajib kirim laporan stok koreksi.`,
    '/admin/inventory?tab=tech-stock');

  // Tiket belum selesai >4 jam (umur dari dibuat/jadwal, bukan jatuh tempo).
  const staleTickets = safeCount(`
    SELECT COUNT(*) AS c FROM tickets
    WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open','in_progress','pending')
      AND (julianday(NOW_LOCAL()) - julianday(
        CASE WHEN scheduled_at IS NOT NULL AND scheduled_at > created_at
             THEN scheduled_at ELSE created_at END)) * 24 * 60 >= 239.5`);
  const staleTickets24h = safeCount(`
    SELECT COUNT(*) AS c FROM tickets
    WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open','in_progress','pending')
      AND (julianday(NOW_LOCAL()) - julianday(
        CASE WHEN scheduled_at IS NOT NULL AND scheduled_at > created_at
             THEN scheduled_at ELSE created_at END)) * 24 * 60 >= 1439.5`);
  if (staleTickets24h > 0) add('critical', 'Tiket belum selesai lebih dari 1 hari',
    `${staleTickets24h} tiket sudah lebih dari 24 jam belum selesai${staleTickets > staleTickets24h ? ` (total ${staleTickets} tiket melewati 4 jam)` : ''}. Tiket >1 hari masuk WA admin 1x per tiket per hari + Telegram + notifikasi aplikasi, teknisi penanggung jawab lewat aplikasi; darurat massal Telegram + aplikasi saja. Mohon ditindaklanjuti.`,
    '/admin/tickets');
  else if (staleTickets > 0) add('warning', 'Tiket belum selesai lebih dari 4 jam',
    `${staleTickets} tiket sudah melewati 4 jam belum selesai. Pengingat 4/8 jam masuk Telegram + notifikasi aplikasi; WA admin hanya bila tiket melewati 1 hari (1x per tiket per hari). Darurat massal Telegram + aplikasi saja.`,
    '/admin/tickets');

  const loginFailed24h = safeCount("SELECT COUNT(*) AS c FROM audit_trail WHERE action = 'LOGIN_FAILED' AND datetime(created_at) >= datetime('now', '-24 hours')");
  if (loginFailed24h >= 5) add('warning', 'Login gagal berulang 24 jam', `${loginFailed24h} percobaan login gagal tercatat. Periksa Log Aktivitas.`, '/admin/audit-logs');
  const brute24h = safeCount("SELECT COUNT(*) AS c FROM audit_trail WHERE action LIKE '%BRUTE%' AND datetime(created_at) >= datetime('now', '-24 hours')");
  if (brute24h > 0) add('critical', 'Serangan tebak kata sandi 24 jam', `${brute24h} kejadian serangan tebak kata sandi (brute force) tercatat.`, '/admin/audit-logs');

  const ewalletUnmatched = safeCount(`SELECT COUNT(*) AS c FROM webhook_payment_notifs WHERE ${ewalletLog.STATUS_SQL.belum_cocok}`);
  if (ewalletUnmatched >= 5) add('warning', 'E-wallet belum cocok menumpuk', `${ewalletUnmatched} notifikasi pembayaran belum cocok (bisa transfer pribadi/ambigu). Ringkasan jumlah WA admin 1x/hari, atau bila naik besar (≥5).`, '/admin/ewallet-logs');

  const backup = latestBackup(now.getTime());
  const autoBackupOn = parseBooleanSetting(getSetting('auto_backup_enabled', true), true);
  if (backup.status === 'critical' || backup.status === 'missing') add('critical', 'Backup perlu diperiksa',
    backup.label + (backup.fileName ? ` (${backup.fileName})` : '')
    + (backup.ageHours != null ? `, umur ${fmtJam(backup.ageHours)}` : '')
    + (autoBackupOn ? '. Backup otomatis aktif di pengaturan.' : '. Backup otomatis tetap Nonaktif sesuai pengaturan Imam; aplikasi tidak mengubahnya. Ubah hanya bila Imam mau di menu Backup & Pemulihan.')
    + ' File ada saja belum membuktikan pemulihan berhasil.', '/admin/backup');
  else if (backup.status === 'warning') add('warning', 'Backup mulai lama', `${backup.label} (${backup.fileName}, umur ${fmtJam(backup.ageHours)}).`, '/admin/backup');

  return { anomalies, backup, checkedAt: now.toISOString() };
}


/* Label status SSL satu bahasa: tidak ada status menggantung
   "Memeriksa" tanpa keterangan hasil/apa berikutnya. */
function certStatusLabel(cert) {
  if (!cert) return 'SSL belum diketahui';
  if (cert.checking) return 'SSL sedang diperiksa';
  if (cert.status === 'ok') return 'SSL aman';
  if (cert.status === 'critical') return 'SSL kritis';
  if (cert.status === 'warning') return 'SSL perlu diperiksa';
  return 'SSL belum diketahui';
}

// Sertifikat domain publik (edge, mis. Cloudflare): cache 6 jam.
// Watchdog wajib: socket yang tidak pernah selesai tidak boleh membuat
// status macet "Memeriksa" selama masa cache.
let certCache = { at: 0, host: '', status: 'warning', detail: 'SSL belum diperiksa; hasil tampil sesudah cek pertama selesai', checking: false, startedAt: 0, nextRetryAt: 0 };
// Generasi cek: hasil socket lama (host berganti / sudah dinyatakan
// timeout) tidak boleh menimpa cache hasil yang lebih baru.
let certGeneration = 0;
function refreshCert() {
  let host = '';
  try { const u = new URL(String(getSetting('public_base_url', '') || '')); if (u.protocol !== 'https:') throw 0; host = u.hostname; } catch (_) {
    certGeneration++;
    certCache = { at: Date.now(), host: '', status: 'warning', detail: 'SSL belum bisa diperiksa: alamat domain publik belum https', checking: false, startedAt: 0, nextRetryAt: 0 }; return;
  }
  const now = Date.now();
  if (certCache.host === host && certCache.checking && now - certCache.startedAt < 5000) return;
  if (certCache.host === host && certCache.checking && now - certCache.startedAt >= 5000) {
    certGeneration++;
    certCache = { at: now, host, status: 'warning', detail: `SSL ${host} belum terbaca: cek waktu habis, dicoba lagi otomatis ±30 detik`, checking: false, startedAt: 0, nextRetryAt: now + 30000 };
    return;
  }
  if (certCache.host === host && now < (certCache.nextRetryAt || 0)) return;
  if (certCache.host === host && !certCache.checking && now - certCache.at < 6 * 3600000 && certCache.status !== 'warning') return;
  // Status warning mengikuti nextRetryAt (30 detik) saja; aturan 60 detik
  // lama membuat janji "dicoba lagi otomatis" tidak ditepati.
  const generation = ++certGeneration;
  certCache = { at: now, host, status: 'info', detail: `Sedang memeriksa SSL ${host} (maksimal ±5 detik); halaman memuat ulang sendiri sampai hasil tampil`, checking: true, startedAt: now, nextRetryAt: 0 };
  let done = false;
  let watchdog = null;
  const finish = (status, detail) => {
    if (done || generation !== certGeneration) return; done = true;
    if (watchdog) clearTimeout(watchdog);
    certCache = { at: Date.now(), host, status, detail, checking: false, startedAt: 0,
      nextRetryAt: status === 'warning' ? Date.now() + 30000 : 0 };
  };
  let sock;
  try {
    sock = tls.connect({ host, port: 443, servername: host, timeout: 3000 }, () => {
      try {
        const c = sock.getPeerCertificate(); const validTo = c && c.valid_to ? new Date(c.valid_to) : null;
        const days = validTo && Number.isFinite(validTo.getTime())
          ? Math.floor((validTo - Date.now()) / 86400000) : null;
        finish(days === null ? 'warning' : days < 7 ? 'critical' : days < 30 ? 'warning' : 'ok',
          days === null ? `SSL ${host} belum terbaca; dicoba lagi otomatis` : `SSL ${host} ${days < 7 ? 'kritis' : days < 30 ? 'segera kedaluwarsa' : 'aman'}: berlaku ${days} hari lagi (sampai ${validTo.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'long', year: 'numeric' })})`);
      } catch (_) { finish('warning', `SSL ${host} belum terbaca; dicoba lagi otomatis`); }
      try { sock.end(); } catch (_) {}
    });
  } catch (_) { finish('warning', `SSL ${host} belum terbaca: koneksi cek gagal (jaringan/DNS), dicoba lagi otomatis`); return; }
  watchdog = setTimeout(() => {
    finish('warning', `SSL ${host} belum terbaca: cek waktu habis, dicoba lagi otomatis ±30 detik`);
    try { sock.destroy(); } catch (_) {}
  }, 4000);
  if (watchdog.unref) watchdog.unref();
  sock.on('timeout', () => { finish('warning', `SSL ${host} belum terbaca: cek waktu habis, dicoba lagi otomatis ±30 detik`); try { sock.destroy(); } catch (_) {} });
  sock.on('error', () => { finish('warning', `SSL ${host} belum terbaca: koneksi cek gagal (jaringan/DNS), dicoba lagi otomatis`); });
  sock.on('close', () => { if (watchdog) clearTimeout(watchdog); });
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
      ? `${backup.fileName} • ${Number(backup.sizeBytes || 0).toLocaleString('id-ID')} byte • umur ${fmtJam(backup.ageHours)} • pemulihan belum dibuktikan dari cek ini`
      : backup.label
  });
  const autoEnabled = parseBooleanSetting(getSetting('auto_backup_enabled', true), true);
  let scheduleStatus = null;
  try { scheduleStatus = require('./backupService').getAutoBackupStatus(); } catch (_) {}
  checks.push({
    name: 'Backup otomatis',
    // Nonaktif saja peringatan; nonaktif saat backup sudah basi/hilang
    // adalah kritis, jangan sampai badge besar tetap HEALTHY.
    status: !autoEnabled
      ? (backup.status === 'critical' || backup.status === 'missing' ? 'critical' : 'warning')
      : (scheduleStatus && scheduleStatus.scheduled ? 'ok' : 'critical'),
    detail: !autoEnabled
      ? `Tetap Nonaktif sesuai pengaturan Imam (tidak diubah aplikasi)${backup.ageHours != null ? `, backup terakhir umur ${fmtJam(backup.ageHours)}` : ''}`
      : scheduleStatus && scheduleStatus.scheduled
        ? `Aktif dan terjadwal ${scheduleStatus.scheduleLabel || 'sesuai pengaturan'} (${({ 'Asia/Jakarta': 'WIB', 'Asia/Makassar': 'WITA', 'Asia/Jayapura': 'WIT' })[scheduleStatus.timezone] || scheduleStatus.timezone || 'WIB'})${scheduleStatus.error ? '; ' + scheduleStatus.error : ''}; kirim Telegram tetap perlu bukti log`
        : 'Aktif di pengaturan tetapi jadwal belum terpasang di proses server; simpan ulang Pengaturan atau restart server'
  });
  if (monitoringHealth && monitoringHealth.metrics) {
    const cpu = parseFloat(monitoringHealth.metrics.system?.cpu?.usage);
    const mem = parseFloat(monitoringHealth.metrics.system?.memory?.percentage);
    checks.push({ name: 'CPU server', status: !Number.isFinite(cpu) ? 'warning' : cpu > 85 ? 'critical' : cpu > 65 ? 'warning' : 'ok', detail: Number.isFinite(cpu) ? `${fmtDesimal(cpu, 2)}%` : 'belum terbaca' });
    checks.push({ name: 'RAM server Billing', status: !Number.isFinite(mem) ? 'warning' : mem > 85 ? 'critical' : mem > 70 ? 'warning' : 'ok', detail: Number.isFinite(mem) ? `${fmtDesimal(mem, 2)}% terpakai (total − tersedia; cache tidak dihitung, sama dengan NOC)` : 'belum terbaca' });
    const disk = monitoringHealth.metrics.disk?.percentage;
    const diskN = disk && disk !== 'N/A' ? parseFloat(String(disk).replace('%', '')) : null;
    checks.push({ name: 'Disk server', status: diskN === null ? 'warning' : diskN > 90 ? 'critical' : diskN > 75 ? 'warning' : 'ok', detail: diskN === null ? 'belum terbaca' : `${fmtDesimal(diskN, 2)}% terpakai` });
  }
  refreshCert();
  checks.push({ name: 'Sertifikat SSL domain publik', status: certCache.status, detail: certCache.detail,
    statusLabel: certStatusLabel(certCache),
    checking: Boolean(certCache.checking),
    retryAfterMs: certCache.checking
      ? Math.max(1000, 5000 - (Date.now() - (certCache.startedAt || Date.now())))
      : Math.max(0, (certCache.nextRetryAt || 0) - Date.now()) });
  checks.push({ name: 'Router / ACS / OLT / WhatsApp', status: 'info', detail: 'Tidak dicek dari ringkasan ini agar halaman cepat; lihat Dashboard, MikroTik, ACS, OLT, WhatsApp untuk status real.' });
  return checks;
}

// Laporan mingguan: 7 hari terakhir vs 7 hari sebelumnya (tanggal WIB
// dari pemanggil). Definisi kas sama laporan keuangan
// (utils/cashInReport: termasuk topup saldo pelanggan + kode
// unik QRIS statis terbukti, audit31).
function weeklyRange(todayWib) {
  const end = new Date(Date.UTC(todayWib.getFullYear(), todayWib.getMonth(), todayWib.getDate()));
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - 6);
  const prevEnd = new Date(start); prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
  const prevStart = new Date(prevEnd); prevStart.setUTCDate(prevStart.getUTCDate() - 6);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { start: fmt(start), end: fmt(end), prevStart: fmt(prevStart), prevEnd: fmt(prevEnd) };
}
function cashComponentsBetween(start, end) {
  const cash = cashInReport.cashInComponents(db, start, end);
  const voucherSellerRecorded = safeSum(`SELECT SUM(amount_sell) AS t FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale' AND date(created_at) BETWEEN ? AND ?`, [start, end]) || 0;
  const expense = (safeSum(`SELECT SUM(amount) AS t FROM expenses WHERE date(date) BETWEEN ? AND ?`, [start, end]) || 0)
    + (safeSum(`SELECT SUM(digi_price) AS t FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='pulsa' AND digi_status='sukses' AND date(created_at) BETWEEN ? AND ?`, [start, end]) || 0);
  const paidInvoices = safeCount(`SELECT COUNT(*) AS c FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND date(paid_at) BETWEEN ? AND ?`, [start, end]) || 0;
  const newCustomers = safeCount(`SELECT COUNT(*) AS c FROM customers WHERE date(created_at) BETWEEN ? AND ?`, [start, end]);
  const tickets = safeCount(`SELECT COUNT(*) AS c FROM tickets WHERE date(created_at) BETWEEN ? AND ?`, [start, end]);
  const loginFailed = safeCount(`SELECT COUNT(*) AS c FROM audit_trail WHERE action='LOGIN_FAILED' AND date(created_at) BETWEEN ? AND ?`, [start, end]);
  // Audit38 #4: mingguan memuat semua komponen total kas.
  return { direct: cash.direct, agentTopup: cash.agent_topup,
    customerTopup: cash.customer_topup, voucher: cash.voucher,
    voucherSellerRecorded,
    voucherOmzetRecorded: cash.voucher + voucherSellerRecorded,
    donation: cash.donation, manual: cash.manual,
    qrisUnique: cash.qris_unique,
    voucherSingleCash: cash.voucherSingleCash,
    batchSettlementCash: cash.batchSettlementCash,
    waPayExcessCash: cash.waPayExcessCash,
    debtSettlementCash: cash.debtSettlementCash,
    refundCash: cash.refundCash,
    components: cashInReport.cashComponentRows(cash),
    total: cash.total,
    expense, net: cash.total - expense,
    paidInvoices, newCustomers, tickets, loginFailed };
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

function combineHealthStatus(healthStatus, anomalies = [], healthChecks = []) {
  const base = healthStatus || { status: 'healthy', issues: [], warnings: [] };
  const issues = [];
  const warnings = [];
  const seen = new Map();
  // Satu akar masalah dihitung sekali: backup basi + backup otomatis
  // nonaktif + anomali backup = satu kritis, bukan tiga. CPU/RAM/disk
  // dari metrik host dan cek kesehatan juga satu akar yang sama.
  const rootKey = (label) => {
    const t = String(label || '').toLowerCase();
    if (/backup/.test(t)) return 'backup';
    if (/cpu/.test(t)) return 'cpu';
    if (/ram|memori/.test(t)) return 'memori';
    if (/disk|penyimpanan/.test(t)) return 'disk';
    if (/beban|load/.test(t)) return 'beban';
    return t.trim();
  };
  // Potongan detail yang faktanya sudah disebut tidak diulang lagi
  // (umur backup, status nonaktif, restore, persen yang sama), supaya
  // kartu Masalah tidak berisi kalimat yang sama tiga kali. Status
  // KRITIS dan hitungannya tidak berubah: yang dibuang hanya pengulangan.
  const fragmentSudahAda = (teks, potongan) => {
    const ada = teks.toLowerCase();
    const baru = potongan.trim().toLowerCase();
    if (!baru) return true;
    if (ada.includes(baru)) return true;
    const umur = baru.match(/umur\s+([\d.,]+)\s*jam/);
    if (umur && ada.includes('umur ' + umur[1])) return true;
    if (/nonaktif/.test(baru) && ada.includes('nonaktif')) return true;
    if (/restore|pemulihan/.test(baru) && /restore|pemulihan/.test(ada)) return true;
    if (/^[\d.,]+\s*%(\s+terpakai)?$/.test(baru) && /[\d.,]+\s*%/.test(ada)) return true;
    return false;
  };
  function add(level, label, detail) {
    const key = rootKey(label);
    const text = `${label}: ${detail}`;
    const prev = seen.get(key);
    if (prev) {
      if (prev.level === 'warning' && level === 'critical') {
        const i = warnings.indexOf(prev.text); if (i >= 0) warnings.splice(i, 1);
        issues.push(text); seen.set(key, { level, text });
      } else {
        const potongan = String(detail || '')
          .split(/\s*•\s*|(?<=\.)\s+/)
          .map((x) => x.trim()).filter(Boolean)
          .filter((x) => !fragmentSudahAda(prev.text, x));
        if (potongan.length) {
          const merged = prev.text + ' • ' + potongan.join(' • ');
          const arr = prev.level === 'critical' ? issues : warnings;
          const i = arr.indexOf(prev.text); if (i >= 0) arr[i] = merged;
          seen.set(key, { level: prev.level, text: merged });
        }
      }
      return;
    }
    (level === 'critical' ? issues : warnings).push(text);
    seen.set(key, { level, text });
  }
  for (const text of base.issues || []) {
    const label = String(text).split(':')[0];
    add('critical', label, String(text).slice(label.length + 1).trim() || text);
  }
  for (const text of base.warnings || []) {
    const label = String(text).split(':')[0];
    add('warning', label, String(text).slice(label.length + 1).trim() || text);
  }
  for (const a of anomalies || []) {
    if (a.level === 'critical' || a.level === 'warning') add(a.level, a.title, a.detail);
  }
  for (const c of healthChecks || []) {
    if (c.status === 'critical' || c.status === 'warning') add(c.status, c.name, c.detail);
  }
  return {
    ...base,
    status: issues.length ? 'critical' : warnings.length ? 'warning' : 'healthy',
    issues,
    warnings,
    criticalCount: issues.length,
    warningCount: warnings.length
  };
}

module.exports = { getAnomalies, getHealthChecks, latestBackup, combineHealthStatus, getWeeklyReport, weeklyRange, _internals: { cashComponentsBetween, refreshCert, certStatusLabel, fmtDesimal, fmtJam, getCertCache: () => ({ ...certCache }) } };
