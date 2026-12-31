'use strict';
/**
 * Detail satu kode voucher sedetail Cek Status Voucher, dibangun
 * hanya dari data MikroTik yang benar-benar terbaca (hotspot user,
 * hotspot active, profil Mikhmon, DHCP lease) + catatan Billing.
 * Nilai yang tidak terbaca dikembalikan null — tidak dikarang.
 * Murni (tanpa DB/jaringan) agar bisa diuji fixture.
 */
const { parseVoucherValiditySeconds, formatVoucherValidity } =
  require('./mikhmonParser');
const { isUsedEvidence, isDisabled } = require('./voucherBatchSync');

function str(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  return (s === 'undefined' || s === 'null') ? '' : s;
}

/** Durasi MikroTik ('1w2d03:04:05', '7h', '00:30:00') -> detik|null. */
function durationSeconds(v) {
  const s = str(v);
  if (!s) return null;
  const n = parseVoucherValiditySeconds(s);
  return (n === null || n === undefined) ? null : n;
}

/** Label durasi bahasa manusia dari detik; null bila tak diketahui. */
function durationLabel(seconds) {
  if (seconds === null || seconds === undefined ||
      !Number.isFinite(Number(seconds))) return null;
  const total = Math.max(0, Math.floor(Number(seconds)));
  if (total === 0) return '0 detik';
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (d) parts.push(d + ' hari');
  if (h) parts.push(h + ' jam');
  if (m) parts.push(m + ' menit');
  if (s && !d) parts.push(s + ' detik');
  return parts.join(' ') || '0 detik';
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Tanggal kedaluwarsa dari comment Mikhmon. Sesudah voucher dipakai
 * Mikhmon mengganti comment jadi tanggal berakhir, mis.
 * 'jan/02/2027 10:00:00' (ROS6) atau '2027-01-02 10:00:00' (ROS7).
 * Jam MikroTik dianggap WIB (zona server Gobes Net). Comment
 * generate 'vc-...' / 'up-...' bukan tanggal -> null.
 */
function parseCommentExpiry(comment) {
  const c = str(comment);
  if (!c || /^vc[-_]/i.test(c) || /^up[-_]/i.test(c)) return null;
  let m = c.match(/([a-z]{3})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/i);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) {
    const d = new Date(Date.UTC(Number(m[3]), MONTHS[m[1].toLowerCase()],
      Number(m[2]), Number(m[4] || 0) - 7, Number(m[5] || 0),
      Number(m[6] || 0)));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  m = c.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1,
      Number(m[3]), Number(m[4] || 0) - 7, Number(m[5] || 0),
      Number(m[6] || 0)));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function fmtWib(date) {
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false }) + ' WIB';
}

/**
 * @param {object} input
 * @param {object|null} input.user hotspot user ternormalisasi/raw
 * @param {object|null} input.active sesi hotspot active (bila online)
 * @param {string} [input.validity] validity paket (batch/profil Mikhmon)
 * @param {string} [input.deviceName] host-name DHCP lease
 * @param {Date} [input.checkedAt] waktu pengecekan
 * @param {boolean} [input.usedDb] Billing mencatat sudah terpakai
 */
function buildVoucherCodeDetail(input) {
  const user = (input && input.user) || null;
  const active = (input && input.active) || null;
  const checkedAt = (input && input.checkedAt) || new Date();
  const comment = str(user && user.comment);
  const expiry = parseCommentExpiry(comment);
  const online = !!active;
  const used = !!(online || (input && input.usedDb) ||
    (user && isUsedEvidence(user)) || expiry);
  const disabled = !!(user && isDisabled(user));

  const limitUptimeSec = durationSeconds(user &&
    (user.limitUptime || user['limit-uptime']));
  const validityRaw = str(input && input.validity);
  const validitySec = validityRaw ? durationSeconds(validityRaw) : null;
  // Batas durasi: limit-uptime MikroTik bila terpasang, selain itu
  // validity paket dari profil Mikhmon/batch.
  const batasSec = (limitUptimeSec && limitUptimeSec > 0)
    ? limitUptimeSec : validitySec;
  const batasLabel = batasSec
    ? durationLabel(batasSec) +
      (validityRaw && batasSec === validitySec
        ? ' (' + validityRaw + ')' : '')
    : (validityRaw ? formatVoucherValidity(validityRaw) : null);

  const usedSec = durationSeconds(user && user.uptime);
  const sessionUptimeSec = durationSeconds(active && active.uptime);
  const sessionLeftSec = durationSeconds(active &&
    (active.sessionTimeLeft || active['session-time-left']));

  // Berakhir: comment kedaluwarsa Mikhmon paling pasti; selain itu
  // sisa sesi aktif MikroTik. Tidak ada bukti -> null.
  let berakhir = expiry;
  if (!berakhir && online && sessionLeftSec !== null) {
    berakhir = new Date(checkedAt.getTime() + sessionLeftSec * 1000);
  }
  // Sisa waktu: dari tanggal berakhir, atau limit-uptime - uptime.
  let sisaSec = null;
  if (berakhir) {
    sisaSec = Math.floor((berakhir.getTime() - checkedAt.getTime()) / 1000);
  } else if (limitUptimeSec && usedSec !== null) {
    sisaSec = limitUptimeSec - usedSec;
  }
  const expired = sisaSec !== null && sisaSec <= 0 && used;

  // Mulai login: sesi aktif (sekarang - uptime sesi), atau
  // berakhir - validity (Mikhmon: berakhir = login pertama +
  // validity). Selain itu tidak terbaca.
  let mulaiLogin = null;
  if (online && sessionUptimeSec !== null) {
    mulaiLogin = new Date(checkedAt.getTime() - sessionUptimeSec * 1000);
  } else if (expiry && validitySec) {
    mulaiLogin = new Date(expiry.getTime() - validitySec * 1000);
  }

  const ip = str(active && active.address) || str(user && user.address) || null;
  const mac = str(active && (active.macAddress || active['mac-address'])) ||
    str(user && (user.macAddress || user['mac-address'])) || null;

  let statusLabel;
  if (input && input.mikrotikRead === false && !used && !online)
    statusLabel = 'Status belum terbaca (MikroTik belum terbaca)';
  else if (!user && !online) statusLabel = 'Tidak ditemukan di MikroTik';
  else if (online) statusLabel = 'Online (sedang dipakai)';
  else if (expired) statusLabel = 'Sudah terpakai (masa aktif habis)';
  else if (used) statusLabel = 'Sudah terpakai (tidak online)';
  else if (disabled) statusLabel = 'Nonaktif di MikroTik (belum bisa dipakai)';
  else statusLabel = 'Belum terpakai';

  return {
    online,
    used,
    expired: !!expired,
    disabled,
    status_label: statusLabel,
    profile_name: str(user && user.profile) ||
      str(active && active.profile) || null,
    batas_durasi: batasLabel,
    batas_durasi_seconds: batasSec,
    sudah_terpakai: usedSec !== null && usedSec > 0
      ? durationLabel(usedSec) : (used ? null : '0 detik'),
    sudah_terpakai_seconds: usedSec,
    sisa_waktu: sisaSec === null ? null
      : (sisaSec <= 0 ? 'Habis' : durationLabel(sisaSec)),
    sisa_waktu_seconds: sisaSec,
    mulai_login_display: fmtWib(mulaiLogin),
    berakhir_display: fmtWib(berakhir),
    ip,
    mac,
    device_name: str(input && input.deviceName) || null,
    comment: comment || null,
    session_uptime: sessionUptimeSec !== null && online
      ? durationLabel(sessionUptimeSec) : null,
    login_by: str(active && (active.loginBy || active['login-by'])) || null,
    checked_at_display: fmtWib(checkedAt)
  };
}

module.exports = { buildVoucherCodeDetail, parseCommentExpiry,
  durationSeconds, durationLabel, fmtWib };
