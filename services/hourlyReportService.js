'use strict';
/**
 * Report tiap 1 jam popup+suara aplikasi ADMIN dan TEKNISI
 * (Imam): slot 07.00-20.00 WIB berisik/heads-up+suara jam kerja;
 * slot 21.00-06.00 senyap riwayat/badge saja. Darurat kritis
 * nyata tetap popup+suara keras aturan kritis existing (jalur
 * notifikasi kritis terpisah, tidak diubah di sini).
 * Tepat sekali per slot jam+peran+pengguna: dedupe_key UNIQUE
 * admin_notifications persisten, restart/retry/poller dobel
 * tidak mengulang. Selaras ringkasan jam-an NOC TV existing
 * (id noc-summary-YYYYMMDDHH di nocVoiceService, jam tenang
 * speak=false): TV tetap jalur suaranya sendiri, report ini
 * popup aplikasi HP; slot jam dinding yang sama, tidak ada
 * suara dobel dari server ke perangkat yang sama karena TV
 * memakai poller NOC TV dan HP memakai AdminNotifyPoller.
 * Angka real dari metrik briefing yang sama (snapshot bersama);
 * belum terbaca ditulis belum terbaca, bukan 0 palsu. ADMIN
 * boleh nominal, TEKNISI tanpa nominal apa pun.
 * Audit33 #12 keputusan suara dobel TV/HP: slot report sama
 * dengan ringkasan NOC TV; bila poll TV terbukti segar
 * (nocVoiceService.tvActiveRecently) popup admin tetap tampil
 * tetapi suara HP senyap (payload.tvActive), tanpa bukti TV
 * aktif report HP tetap bunyi seperti biasa. Teknisi tetap
 * bunyi (HP teknisi bukan di depan TV NOC).
 */
// Require malas: fungsi murni slot/isi bisa dites tanpa database.

function jakartaSlot(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  const hour = Number(parts.hour) % 24;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    label: `${String(hour).padStart(2, '0')}.00`,
    sound: hour >= 7 && hour <= 20
  };
}

// Audit44 #8: angka ketat — null/kosong/boolean/array/
// '12abc'/'1e3' = belum terbaca, BUKAN 0/1/1000 palsu.
function strictNum44(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // Audit45 #9: ribuan Indonesia ('1.500.000'/'1.500' =
  // 1500, bukan 1.5) + desimal koma ('1,5'); '12abc'/'1e3'
  // tetap belum terbaca.
  if (typeof v === 'string') {
    const s = v.trim().replace(/^rp\.?\s*/i, '');
    if (/^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
      const n = Number(s.replace(/\./g, '').replace(',', '.'));
      return Number.isFinite(n) ? n : null;
    }
    if (/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(s)) {
      const n = Number(s.replace(',', '.'));
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}
function num(v) {
  const n = strictNum44(v);
  // Audit45 #9: tampil ribuan Indonesia (1.500).
  return n === null ? 'belum terbaca'
    : Number.isInteger(n) ? n.toLocaleString('id-ID') : String(n).replace('.', ',');
}
function rp(v) {
  const n = strictNum44(v);
  return n === null ? 'belum terbaca'
    : 'Rp ' + Math.round(n).toLocaleString('id-ID');
}

/** String dinding Asia/Jakarta "YYYY-MM-DD HH:mm:ss" — format
 *  paid_at tersimpan (NOW_LOCAL setting), bukan zona OS server
 *  (Audit33 #6: jam OS UTC tidak menggeser jendela 1 jam). */
function jakartaWallString(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Pembayaran lunas 1 jam terakhir menurut dinding Jakarta. */
function queryPaymentsLastHour(db, now = new Date()) {
  const wallNow = jakartaWallString(now);
  const wallHourAgo = jakartaWallString(
    new Date(now.getTime() - 60 * 60 * 1000));
  return db.prepare(`
    SELECT COUNT(*) count, COALESCE(SUM(amount),0) total
    FROM invoices
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
      AND paid_at > ? AND paid_at <= ?`).get(wallHourAgo, wallNow);
}

/** Isi ringkas report; role 'admin' bernominal, 'teknisi' nol nominal. */
function buildHourlyReport(m, role, slot, paymentsHour = null) {
  const cat = (m.network && m.network.categories) || {};
  const pppoeOnline = cat.pppoeSecrets && cat.pppoeSecrets.online !== null &&
    cat.pppoeSecrets.online !== undefined
    ? cat.pppoeSecrets.online : m.network.activePppoe;
  const lines = [
    `Assalamualaikum, report jam ${slot.label} WIB.`,
    `📡 PPPoE online: ${num(pppoeOnline)} | Pelanggan aktif: ${num(m.customers.active)} | Terisolir: ${num(m.customers.suspended)}`,
    `🎫 User voucher online: ${num(cat.voucherUsersOnline)}`,
    `🛠️ Tiket aktif: ${num(m.tickets.openCount)} | Selesai kemarin: ${num(m.tickets.closedYesterday)}`,
    m.network.acsAvailable
      ? `📶 ONT online: ${num(m.network.onlineAcs)}/${num(m.network.totalAcs)} | RX kritis/LOS segar: ${num(m.network.criticalCount)}`
      : '📶 ONT (ACS): belum terbaca'
  ];
  if (role === 'admin') {
    if (paymentsHour) {
      lines.push(`💰 Pembayaran 1 jam terakhir: ${rp(paymentsHour.total)} (${num(paymentsHour.count)} tagihan)`);
    }
    lines.push(`💰 Pemasukan hari ini: ${rp(m.invoices.today && m.invoices.today.total)} | Bulan ini: ${rp(m.invoices.thisMonth.total)}`);
    lines.push(`🧾 Tunggakan jatuh tempo: ${rp(m.invoices.unpaid.total)} (${num(m.invoices.unpaid.count)} tagihan)`);
    const vch = m.vouchers || {};
    lines.push(`🎟️ Omzet voucher hari ini: ${vch.today ? rp(vch.today.total) + ` (${num(vch.today.count)} transaksi)` : 'belum terbaca'}`);
  }
  return lines.join('\n');
}

/**
 * opts (Audit34 #2, cron kelompok uang meneruskan slot
 * eksplisit): { slot:{date,hour,label}, coalesceBriefingSore,
 * metrics, paymentsHour, tvActive, notify, techs }.
 * Slot 17.00 berbarengan briefing sore: report DITAHAN/
 * digabung (coalesce) bila cron menyatakan briefing sore
 * slot sama, atau briefing sore tanggal itu terbukti sudah
 * dibuat (dedupe popup admin/teknisi di admin_notifications)
 * — satu bunyi, bukan briefing+report dobel. Metrik bersama
 * dari pemanggil dipakai apa adanya (tidak hitung ulang).
 */
async function sendHourlyReport(now = new Date(), opts = {}) {
  const db = opts.db || require('../config/database');
  const { logger } = require('../config/logger');
  const slot = opts.slot && opts.slot.date &&
      strictNum44(opts.slot.hour) !== null &&
      Number.isInteger(strictNum44(opts.slot.hour)) &&
      strictNum44(opts.slot.hour) >= 0 && strictNum44(opts.slot.hour) <= 23
    ? { date: String(opts.slot.date),
        hour: Number(opts.slot.hour),
        label: opts.slot.label ||
          `${String(Number(opts.slot.hour)).padStart(2, '0')}.00`,
        sound: Number(opts.slot.hour) >= 7 &&
          Number(opts.slot.hour) <= 20 }
    : jakartaSlot(now);
  const briefing = require('./morningBriefingService');
  const metrics = opts.metrics ||
    await briefing.collectBriefingMetrics();
  let paymentsHour = opts.paymentsHour !== undefined
    ? opts.paymentsHour : null;
  if (opts.paymentsHour === undefined) {
    try {
      paymentsHour = queryPaymentsLastHour(db, now);
    } catch (_) {}
  }
  // Audit46 #7: tv_active/'aktif'/'enabled' sama tvActive.
  const tvRaw46 = opts.tvActive ?? opts.tv_active;
  let tvActive = tvRaw46 === true || tvRaw46 === 1 ||
    ['true', '1', 'yes', 'ya', 'on', 'aktif', 'enabled', 'hidup']
      .includes(String(tvRaw46 || '').trim().toLowerCase());
  if (tvRaw46 === undefined) {
    try {
      tvActive = require('./nocVoiceService')
        .tvActiveRecently(now.getTime());
    } catch (_) {}
  }
  const notify = opts.notify ||
    require('./adminNotifyService').notify;
  // Coalesce slot 17: briefing sore slot sama sudah/akan
  // dibuat cron -> report admin+teknisi ditahan seluruhnya.
  const briefingSoreExists = (dedupeKey) => {
    try {
      return Boolean(db.prepare(
        'SELECT 1 FROM admin_notifications WHERE dedupe_key=?')
        .get(dedupeKey));
    } catch (_) { return false; }
  };
  // Audit36 #4: coalesce slot 17 PER PERAN, bukan blokir
  // total. Dulu popup briefing admin ada (atau cron menyatakan
  // coalesce) = report semua peran hilang, termasuk teknisi
  // yang briefingnya gagal/tidak dibuat; briefing sore gagal
  // total pun report ikut hilang. Sekarang peran yang popup
  // briefing sorenya terbukti ada dilewati (satu bunyi),
  // peran lain tetap dapat report 17.00.
  let created = 0, skipped = 0, failed = 0;
  let techError = null;
  const adminBriefed = slot.hour === 17 && briefingSoreExists(
    `briefing:admin:${slot.date}:sore:popup`);
  const adminBody = buildHourlyReport(metrics, 'admin', slot, paymentsHour);
  if (adminBriefed) skipped++;
  else try {
  if (notify({
    dedupeKey: `hourly-report:admin:${slot.date}:${slot.hour}`,
    type: 'hourly_report_admin', severity: 'info', telegram: false,
    title: `📊 Report jam ${slot.label} WIB`,
    body: adminBody,
    speech: `Report jam ${slot.label}. Tiket aktif ${num(metrics.tickets && metrics.tickets.openCount)}.`,
    payload: { slotHour: slot.hour, date: slot.date, tvActive }
  })) created++; else skipped++;
  } catch (e) {
    failed++;
    logger.error('[HourlyReport] popup admin gagal: ' + e.message);
  }
  // Audit35 #1 FATAL: technicians tidak punya kolom status
  // (is_active); query lama error ditelan daftar kosong
  // sehingga report teknisi tidak pernah dibuat. Popup
  // teknisi tidak bergantung nomor WA. Error query dicatat
  // keras + techError di hasil, tidak ditelan.
  let techs = Array.isArray(opts.techs) ? opts.techs : [];
  if (!Array.isArray(opts.techs)) {
    try {
      techs = db.prepare(`SELECT id, name FROM technicians
        WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`).all(); // Audit45 #4
    } catch (e) {
      techError = e.message;
      logger.error('[HourlyReport] Query teknisi GAGAL, ' +
        'report teknisi tidak dibuat: ' + e.message);
    }
  }
  const techBody = buildHourlyReport(metrics, 'teknisi', slot);
  for (const t of techs) {
    if (slot.hour === 17 && briefingSoreExists(
        `briefing:tech:${t.id}:${slot.date}:sore:popup`)) {
      skipped++;
      continue;
    }
    try {
    if (notify({
      dedupeKey: `hourly-report:tech:${t.id}:${slot.date}:${slot.hour}`,
      type: 'hourly_report_tech', severity: 'info', telegram: false,
      title: `📊 Report jam ${slot.label} WIB`,
      body: techBody,
      speech: `Report jam ${slot.label}. Tiket aktif ${num(metrics.tickets && metrics.tickets.openCount)}.`,
      payload: { technicianId: t.id, slotHour: slot.hour, date: slot.date }
    })) created++; else skipped++;
    } catch (e) {
      failed++;
      logger.error('[HourlyReport] popup teknisi gagal: ' +
        e.message);
    }
  }
  logger.info(`[HourlyReport] slot ${slot.date} ${slot.label} ` +
    `${slot.sound ? 'popup+suara' : 'senyap riwayat'}: ` +
    `${created} baru, ${skipped} dedupe.`);
  return { slot, created, skipped, failed, techError,
    ok: !techError && failed === 0,
    coalesced: created === 0 && skipped > 0, metrics };
}

module.exports = {
  jakartaSlot, buildHourlyReport, sendHourlyReport, strictNum44,
  jakartaWallString, queryPaymentsLastHour
};
