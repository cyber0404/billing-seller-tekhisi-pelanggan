'use strict';
/**
 * Cookie bantu WebView peta APK (`gobes_app_map`), audit putaran 11+12.
 *
 * Isinya token terbatas khusus peta (scope app_map, 1 jam), bukan
 * salinan token API 30 hari. HttpOnly + SameSite=Strict + Path sempit.
 *
 * Secure HANYA bila koneksi efektif HTTPS nyata:
 * - socket TLS langsung, atau
 * - req.secure dari Express (trust proxy di app-customer.js hanya
 *   mempercayai peer loopback/private, jadi X-Forwarded-Proto dari
 *   peer publik tidak bisa memalsukannya), atau
 * - X-Forwarded-Proto https dari peer loopback/private yang sama
 *   (jalur non-Express / tes).
 * Header forwarded dari peer publik TIDAK dipercaya di sini juga.
 *
 * cookie_secure=true + LAN HTTP privat: cookie Secure tidak akan
 * pernah dikirim balik WebView lewat HTTP, peta lokal rusak
 * misterius. Jalan keluarnya jelas: host LAN/localhost/.local
 * tetap jalan tanpa Secure (token scope peta 1 jam, HttpOnly),
 * sedangkan host publik HTTP tetap dipaksa Secure (gagal tertutup
 * sesuai perintah admin). Keputusan + alasannya diekspor lewat
 * appMapCookieDecision agar route bisa mencatat/menampilkan pesan.
 */
const APP_MAP_COOKIE = 'gobes_app_map';
const APP_MAP_COOKIE_PATH = '/api/customer/app/map';
const APP_MAP_COOKIE_MAX_AGE_SEC = 3600;

function normalizeIp(ip) {
  let s = String(ip || '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  const mappedHex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
    s = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  } else {
    s = s.replace(/^::ffff:/, '');
  }
  return s;
}
/**
 * Urai IPv6 ke 8 hextet (canonical maupun terkompresi, termasuk
 * IPv4 tertanam): fe80::/10 link-local bukan hanya awalan teks
 * "fe80:" (fe90::/febf:: juga link-local), ULA fc00::/7
 * (fc00::/fd00::), loopback bisa 0:0:0:0:0:0:0:1. null = bukan
 * IPv6 sah, tidak ditebak privat.
 */
function parseIpv6Hextets(ip) {
  let s = String(ip || '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!s.includes(':')) return null;
  const v4 = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(2).map(Number);
    if (octets.some((x) => x > 255)) return null;
    s = v4[1] + ((octets[0] << 8) | octets[1]).toString(16) + ':' +
      ((octets[2] << 8) | octets[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const out = part.split(':').map((h) =>
      /^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN);
    return out.some(Number.isNaN) ? null : out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  if (left.length + right.length >= 8) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}
function isPrivateIp(ip) {
  const s = normalizeIp(ip);
  if (!s) return false;
  const v6 = parseIpv6Hextets(s);
  if (v6) {
    const first = v6[0];
    const loopback = v6.every((h, i) => h === (i === 7 ? 1 : 0));
    const linkLocal = (first & 0xffc0) === 0xfe80; // fe80::/10
    const ula = (first & 0xfe00) === 0xfc00; // fc00::/7
    // IPv4-mapped ::ffff:a.b.c.d yang lolos normalize (bentuk hex
    // sudah diubah; bentuk desimal ditangani replace di atas).
    return loopback || linkLocal || ula;
  }
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]); const b = Number(m[2]);
  if (m.slice(1).some(x => Number(x) > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127); // CGNAT 100.64.0.0/10
}

function peerIp(req) {
  return String((req && req.socket && req.socket.remoteAddress) ||
    (req && req.connection && req.connection.remoteAddress) || '');
}

function isSecureRequest(req) {
  if (!req) return false;
  if (req.secure === true) return true;
  if (req.socket && req.socket.encrypted) return true;
  if (req.connection && req.connection.encrypted) return true;
  // Forwarded-proto hanya dari proxy tepercaya (peer privat),
  // sama persis kebijakan trust proxy app-customer.js.
  if (!isPrivateIp(peerIp(req))) return false;
  const xf = String((req.headers && req.headers['x-forwarded-proto']) || '')
    .split(',')[0].trim().toLowerCase();
  return xf === 'https';
}

function parseHostHeader(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    host = end >= 0 ? host.slice(1, end) : host.replace(/^\[/, '');
  } else if ((host.match(/:/g) || []).length === 1) {
    host = host.split(':')[0];
  }
  return host.replace(/%.*$/, '').replace(/\.+$/, '');
}
function isLanHost(req) {
  // Audit 13 #31: LAN dinilai PEER + Host bersama. Peer publik tidak
  // bisa memalsukan Host LAN untuk melepas Secure; Host publik lewat
  // peer privat tidak otomatis LAN.
  const peerPrivate = isPrivateIp(peerIp(req));
  const host = parseHostHeader(req && req.headers && req.headers.host);
  // Host kosong BUKAN bukti LAN (audit 14): tanpa Host tidak ada
  // nama tujuan yang terbukti lokal, jadi gagal tertutup.
  if (!host) return false;
  const hostLan = host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || isPrivateIp(host);
  return peerPrivate && hostLan;
}

function truthySetting(v) {
  return v === true || v === 1 || v === '1' ||
    (typeof v === 'string' && v.trim().toLowerCase() === 'true');
}

/** Keputusan Secure + alasan jujur (untuk log/pesan route). */
function appMapCookieDecision(req, opts = {}) {
  const https = isSecureRequest(req);
  const forced = truthySetting(opts.forceSecure);
  if (https) return { secure: true, https: true, forced, lan: isLanHost(req),
    reason: 'koneksi HTTPS efektif, cookie Secure' };
  if (forced && isLanHost(req)) {
    return { secure: false, https: false, forced, lan: true,
      reason: 'cookie_secure=true tetapi peta dibuka lewat HTTP LAN privat: ' +
        'cookie peta 1 jam tetap jalan tanpa Secure agar tidak gagal misterius; ' +
        'akses publik wajib HTTPS agar Secure aktif' };
  }
  if (forced) return { secure: true, https: false, forced, lan: false,
    reason: 'cookie_secure=true dan host bukan LAN: Secure dipaksa, gunakan HTTPS' };
  return { secure: false, https: false, forced, lan: isLanHost(req),
    reason: 'HTTP tanpa paksaan cookie_secure: cookie tanpa Secure' };
}

function appMapCookieHeader(token, req, opts = {}) {
  const maxAge = Number.isFinite(opts.maxAgeSec)
    ? Math.max(0, Math.floor(opts.maxAgeSec)) : APP_MAP_COOKIE_MAX_AGE_SEC;
  const secure = appMapCookieDecision(req, opts).secure;
  return `${APP_MAP_COOKIE}=${encodeURIComponent(String(token || ''))}` +
    `; HttpOnly; Path=${APP_MAP_COOKIE_PATH}; Max-Age=${maxAge}` +
    `; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/** Opsi clearCookie yang cocok dengan atribut cookie bantu APK. */
function auxCookieClearOptions(req, path, opts = {}) {
  return {
    path,
    httpOnly: true,
    sameSite: 'strict',
    secure: appMapCookieDecision(req, opts).secure
  };
}

module.exports = {
  APP_MAP_COOKIE,
  APP_MAP_COOKIE_PATH,
  APP_MAP_COOKIE_MAX_AGE_SEC,
  isSecureRequest,
  isLanHost,
  isPrivateIp,
  parseIpv6Hextets,
  normalizeIp,
  parseHostHeader,
  truthySetting,
  appMapCookieDecision,
  appMapCookieHeader,
  auxCookieClearOptions
};
