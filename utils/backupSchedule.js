'use strict';
/**
 * Logika murni status/jadwal backup otomatis (tanpa database/server).
 * Backup lokal dan kirim Telegram adalah dua hal terpisah: Telegram
 * hanya "ready" bila bot aktif DAN token + admin ID terkonfigurasi.
 */
const DEFAULT_AUTO_BACKUP_SCHEDULE = '0 2 * * *';

function parseBooleanSetting(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const v = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'aktif'].includes(v)) return true;
  if (['false', '0', 'no', 'off', 'nonaktif'].includes(v)) return false;
  return defaultValue;
}
function validTimezone(tz) {
  try { Intl.DateTimeFormat('id-ID', { timeZone: tz }); return true; } catch (_) { return false; }
}

// Parser cron 5 kolom (menit jam tanggal bulan hari-minggu): *, angka,
// daftar a,b, rentang a-b, langkah */n dan a-b/n. Hari-minggu 0/7=Minggu.
// Bila tanggal DAN hari-minggu sama-sama dibatasi, salah satu cocok cukup.
const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
function parseCronField(field, min, max) {
  const values = new Set();
  for (const part of String(field).split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (!(step > 0)) return null;
    let lo = min; let hi = max;
    if (m[1] !== '*') {
      const bits = m[1].split('-').map(Number);
      lo = bits[0]; hi = bits.length > 1 ? bits[1] : bits[0];
      if (lo < min || hi > max || lo > hi) return null;
    }
    for (let v = lo; v <= hi; v += step) values.add(v === 7 && max === 7 ? 0 : v);
  }
  return values.size ? values : null;
}
function parseCronSchedule(schedule) {
  const fields = String(schedule || '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const sets = fields.map((f, i) => parseCronField(f, CRON_RANGES[i][0], CRON_RANGES[i][1]));
  if (sets.some((x) => !x)) return null;
  return { fields, sets, domRestricted: fields[2] !== '*', dowRestricted: fields[4] !== '*' };
}
function isValidCronSchedule(schedule) {
  return parseCronSchedule(schedule) !== null;
}
function describeCronSchedule(schedule) {
  const parsed = parseCronSchedule(schedule);
  if (!parsed) return 'Jadwal tidak valid';
  const [minute, hour, dom, month, dow] = parsed.fields;
  const pad = (v) => String(v).padStart(2, '0');
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && dom === '*' && month === '*' && dow === '*') {
    return `Setiap hari pukul ${pad(hour)}.${pad(minute)}`;
  }
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && dom === '*' && month === '*' && /^\d$/.test(dow)) {
    const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
    return `Setiap ${days[Number(dow)]} pukul ${pad(hour)}.${pad(minute)}`;
  }
  return `Cron ${String(schedule).trim()}`;
}
function zonedParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(date);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour) % 24, minute: Number(p.minute), dow };
}
function nextCronRun(schedule, timezone = 'Asia/Jakarta', from = new Date()) {
  const parsed = parseCronSchedule(schedule);
  if (!parsed || !validTimezone(timezone)) return null;
  const [minutes, hours, doms, months, dows] = parsed.sets;
  let t = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  const limit = t + 366 * 24 * 60 * 60000;
  while (t <= limit) {
    const z = zonedParts(new Date(t), timezone);
    const domOk = doms.has(z.day);
    const dowOk = dows.has(z.dow);
    const dayOk = parsed.domRestricted && parsed.dowRestricted ? (domOk || dowOk) : (domOk && dowOk);
    if (minutes.has(z.minute) && hours.has(z.hour) && months.has(z.month) && dayOk) {
      return new Date(t);
    }
    t += 60000;
  }
  return null;
}

function telegramBackupState(settings = {}) {
  const enabled = parseBooleanSetting(settings.telegram_enabled, false);
  const configured = Boolean(String(settings.telegram_bot_token || '').trim() &&
    String(settings.telegram_admin_id || settings.telegram_admin_chat_id || settings.telegram_chat_id || '').trim());
  if (!enabled) return { state: 'disabled', enabled, configured,
    reason: 'Bot Telegram nonaktif — backup lokal tetap jalan dan tidak dikirim ke Telegram.' };
  if (!configured) return { state: 'not_configured', enabled, configured,
    reason: 'Bot Telegram aktif tetapi token/admin ID belum lengkap — backup lokal tetap jalan, kirim Telegram dilewati.' };
  return { state: 'ready', enabled, configured,
    reason: 'Bot Telegram aktif dan terkonfigurasi — arsip backup dikirim sesudah backup lokal berhasil.' };
}

// Nonaktif + basi adalah kritis walau file lama masih ada; aktif tapi
// jadwal belum terpasang di proses server juga kritis, bukan "aman".
function backupHealthStatus({ enabled, scheduled, ageHours }) {
  const stale = ageHours === null || ageHours === undefined || ageHours > 36;
  const aging = !stale && ageHours > 26;
  if (!enabled && stale) return { status: 'critical',
    label: ageHours == null ? 'Backup otomatis nonaktif dan belum ada backup database'
      : `Backup otomatis nonaktif, backup terakhir basi ${ageHours} jam` };
  if (!enabled) return { status: 'warning', label: 'Backup otomatis nonaktif' };
  if (!scheduled) return { status: 'critical',
    label: 'Backup otomatis aktif di pengaturan tetapi jadwal belum terpasang di proses server' };
  if (stale) return { status: 'critical',
    label: ageHours == null ? 'Belum ada backup database' : `Backup terakhir basi ${ageHours} jam` };
  if (aging) return { status: 'warning', label: `Backup terakhir mulai lama ${ageHours} jam` };
  return { status: 'ok', label: 'Backup otomatis aktif, terjadwal, dan backup terakhir masih segar' };
}

module.exports = {
  DEFAULT_AUTO_BACKUP_SCHEDULE,
  parseBooleanSetting,
  validTimezone,
  parseCronSchedule,
  isValidCronSchedule,
  describeCronSchedule,
  nextCronRun,
  telegramBackupState,
  backupHealthStatus
};
