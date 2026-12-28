'use strict';
/**
 * Normalisasi + pagination daftar Hotspot Users.
 * RouterOS mengembalikan field yang tidak selalu lengkap (proplist
 * membuang kolom kosong); UI tidak boleh menampilkan "undefined".
 * Semua sel dijamin string (kosong = ''), pagination di server supaya
 * browser hanya merender satu halaman walau user hotspot ribuan.
 */

function str(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  return (s === 'undefined' || s === 'null') ? '' : s;
}

function toBool(v) {
  return v === true || v === 1 || v === '1' ||
    (typeof v === 'string' && ['true', 'yes'].includes(v.trim().toLowerCase()));
}

function normalizeHotspotUser(row) {
  const r = (row && typeof row === 'object') ? row : {};
  const limitUptime = str(r.limitUptime || r['limit-uptime']);
  const macAddress = str(r.macAddress || r['mac-address']);
  return {
    id: str(r.id || r['.id']),
    '.id': str(r['.id'] || r.id),
    name: str(r.name),
    profile: str(r.profile),
    address: str(r.address),
    limitUptime,
    'limit-uptime': limitUptime,
    comment: str(r.comment),
    uptime: str(r.uptime),
    macAddress,
    'mac-address': macAddress,
    disabled: toBool(r.disabled),
    password: str(r.password) // tampil penuh khusus admin login; API menyaring non-admin
  };
}

function normalizeHotspotActive(row) {
  const r = (row && typeof row === 'object') ? row : {};
  const user = str(r.user || r.name);
  const macAddress = str(r.macAddress || r['mac-address']);
  return {
    id: str(r.id || r['.id']),
    '.id': str(r['.id'] || r.id),
    user,
    name: user,
    address: str(r.address),
    macAddress,
    'mac-address': macAddress,
    uptime: str(r.uptime),
    server: str(r.server),
    profile: str(r.profile),
    sessionTimeLeft: str(r.sessionTimeLeft || r['session-time-left']),
    'session-time-left': str(r.sessionTimeLeft || r['session-time-left']),
    loginBy: str(r.loginBy || r['login-by']),
    'login-by': str(r.loginBy || r['login-by']),
    idleTime: str(r.idleTime || r['idle-time'])
  };
}

/**
 * Saring + potong satu halaman. q dicari di name/profile/comment/MAC/IP.
 * pageSize dibatasi 1..100 (bawaan 25), page dijepit ke rentang sah.
 */
function paginateHotspotUsers(users, opts = {}) {
  const all = (Array.isArray(users) ? users : []).map(normalizeHotspotUser);
  const q = str(opts.q).toLowerCase();
  const filtered = q
    ? all.filter(u => [u.name, u.profile, u.comment, u.macAddress, u.address]
        .some(v => v.toLowerCase().includes(q)))
    : all;
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 25));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.max(1, Math.min(pages, Number(opts.page) || 1));
  const start = (page - 1) * pageSize;
  return {
    rows: filtered.slice(start, start + pageSize),
    total: filtered.length,
    totalAll: all.length,
    page,
    pageSize,
    pages,
    q
  };
}

module.exports = { normalizeHotspotUser, normalizeHotspotActive, paginateHotspotUsers };
