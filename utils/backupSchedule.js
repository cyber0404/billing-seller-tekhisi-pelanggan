'use strict';
/**
 * Logika murni status/jadwal backup otomatis (tanpa database/server).
 * Backup lokal dan kirim Telegram adalah dua hal terpisah: Telegram
 * hanya "ready" bila bot aktif DAN token + admin ID terkonfigurasi.
 */
const DEFAULT_AUTO_BACKUP_SCHEDULE = '0 0 * * *'; // Imam 2026-12-25: backup cukup Telegram, lokal rotasi ketat
const LEGACY_AUTO_BACKUP_SCHEDULE = '0 2 * * *';
const LOCAL_BACKUP_KEEP_PAIRS = 3;
const LOCAL_BACKUP_MAX_MB = 100;

function parseBooleanSetting(value, defaultValue = false) {
  // Audit43 #6: satu definisi token boolean (moneyStatus).
  // Jalur BACA nilai tersimpan lama: kosong/asing = default
  // pemanggil; jalur TULIS menolak asing lewat
  // normalizeBooleanSetting, bukan lewat fungsi ini.
  if (value === undefined || value === null || value === '') return defaultValue;
  const parsed = require('./moneyStatus').parseMoneyBoolean(value);
  return parsed === null ? defaultValue : parsed;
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
// Tanggal+jam dinding di zona waktu -> instant UTC. Diverifikasi ulang
// oleh pemanggil: jam yang tidak ada (lompatan DST) tidak dikarang.
function zonedTimeToUtc(year, month, day, hour, minute, timezone) {
  let utc = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i++) {
    const z = zonedParts(new Date(utc), timezone);
    const asUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute);
    const diff = Date.UTC(year, month - 1, day, hour, minute) - asUtc;
    if (diff === 0) break;
    utc += diff;
  }
  return utc;
}
function nextCronRun(schedule, timezone = 'Asia/Jakarta', from = new Date()) {
  const parsed = parseCronSchedule(schedule);
  if (!parsed || !validTimezone(timezone)) return null;
  const [minutes, hours, doms, months, dows] = parsed.sets;
  // Iterasi per hari, bukan per menit: jadwal langka (29 Feb) dulu
  // memblokir event loop ±42 detik di halaman Backup/status. Cari
  // sampai 5 tahun agar 29 Feb berikutnya tetap ketemu.
  const times = [];
  for (const h of [...hours].sort((a, b) => a - b)) {
    for (const mi of [...minutes].sort((a, b) => a - b)) times.push([h, mi]);
  }
  const start = zonedParts(from, timezone);
  const firstDayUtc = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset <= 366 * 5; offset++) {
    const d = new Date(firstDayUtc + offset * 86400000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (!months.has(month)) continue;
    const domOk = doms.has(day);
    const dowOk = dows.has(d.getUTCDay());
    const dayOk = parsed.domRestricted && parsed.dowRestricted
      ? (domOk || dowOk) : (domOk && dowOk);
    if (!dayOk) continue;
    for (const [hour, minute] of times) {
      const utc = zonedTimeToUtc(year, month, day, hour, minute, timezone);
      if (utc <= from.getTime()) continue;
      const z = zonedParts(new Date(utc), timezone);
      if (z.year === year && z.month === month && z.day === day
        && z.hour === hour && z.minute === minute) {
        return new Date(utc);
      }
    }
  }
  return null;
}

function telegramBackupState(settings = {}) {
  const enabled = parseBooleanSetting(settings.telegram_enabled, false);
  const configured = Boolean(String(settings.telegram_bot_token || '').trim() &&
    String(settings.telegram_admin_id || settings.telegram_admin_chat_id || settings.telegram_chat_id || '').trim());
  if (!enabled) return { state: 'disabled', enabled, configured,
    reason: 'Bot Telegram nonaktif — backup lokal singkat tetap jalan (3 pasang), tidak dikirim ke Telegram. Aktifkan Telegram agar backup utama tersimpan di sana.' };
  if (!configured) return { state: 'not_configured', enabled, configured,
    reason: 'Bot Telegram aktif tetapi token/admin ID belum lengkap — backup lokal singkat tetap jalan (3 pasang), kirim Telegram dilewati.' };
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
  LEGACY_AUTO_BACKUP_SCHEDULE,
  LOCAL_BACKUP_KEEP_PAIRS,
  LOCAL_BACKUP_MAX_MB,
  parseBooleanSetting,
  validTimezone,
  parseCronSchedule,
  isValidCronSchedule,
  describeCronSchedule,
  nextCronRun,
  telegramBackupState,
  backupHealthStatus
};
