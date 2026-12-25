'use strict';
/**
 * Sesi web SATU cookie bersama (`customer.sid`) untuk semua peran:
 * admin, kasir, seller/agent, kolektor, teknisi, dan pelanggan
 * berbagi session store yang sama. Karena itu logout TIDAK boleh
 * `req.session.destroy()` membabi buta — itu menendang peran lain
 * yang sedang login di browser yang sama.
 *
 * Aturan tunggal di sini:
 * - logout hanya menghapus kunci peran yang keluar;
 * - sesi dihancurkan (+ cookie dibersihkan) hanya bila tidak ada
 *   peran lain yang tersisa;
 * - cookie bantu token APK (peta/cetak) hanya dibersihkan bila
 *   tidak ada peran tersisa yang masih boleh memakainya. Token
 *   Bearer APK sendiri stateless (HMAC) dan tidak bergantung pada
 *   sesi web, jadi logout web tidak menendang APK, dan sebaliknya.
 */
const SESSION_COOKIE = 'customer.sid';
const crypto = require('crypto');
const { auxCookieClearOptions, isSecureRequest, truthySetting } =
  require('./appMapCookie');

const ROLE_KEYS = {
  admin: ['isAdmin', 'adminUser', 'adminUsername', 'adminName',
    '_gobesnetUpdateToken', 'user', 'username', 'adminCredV'],
  cashier: ['isCashier', 'cashierId', 'cashierName', 'cashierUsername',
    'cashierUser', 'cashierCredV'],
  agent: ['isAgent', 'agentId', 'agentName', '_agentReceipt', 'agentCredV'],
  collector: ['isCollector', 'collectorId', 'collectorName',
    'collectorUsername', 'collectorArea', 'collectorCredV'],
  tech: ['isTechnician', 'techId', 'techName', 'techCredV'],
  customer: ['phone', 'customer', 'customerId', 'customerCredV',
    'pppoe_username', 'router_id', 'pending_login']
};

// Bukti peran sedang login (bukan sekadar kunci sisa).
const ROLE_PRESENT = {
  admin: (s) => Boolean(s && s.isAdmin),
  cashier: (s) => Boolean(s && s.isCashier),
  agent: (s) => Boolean(s && s.isAgent && s.agentId),
  collector: (s) => Boolean(s && s.isCollector && s.collectorId),
  tech: (s) => Boolean(s && s.isTechnician && s.techId),
  // pending_login = OTP pelanggan sedang berjalan; jangan dihancurkan
  // logout peran lain di tengah proses.
  customer: (s) => Boolean(s && (s.phone || s.pending_login))
};

// Cookie bantu berisi salinan token APK untuk WebView/cetak.
const AUX_COOKIES = [
  { name: 'gobes_app_print', path: '/api/customer/app/admin/vouchers/batch',
    roles: ['admin', 'cashier'] },
  { name: 'gobes_app_map', path: '/api/customer/app/map',
    roles: ['admin', 'tech'] }
];

function cookieSecureForced() {
  try {
    return truthySetting(
      require('../config/settingsManager').getSetting('cookie_secure', false));
  } catch (_) { return false; }
}
/**
 * Opsi clear cookie sesi PERSIS atribut set di app-customer.js
 * (Path=/, HttpOnly, SameSite=Lax, Secure bila dipaksa setting
 * atau koneksi HTTPS efektif): atribut beda bisa membuat browser
 * menolak menghapus cookie Secure lama.
 */
function sessionCookieClearOptions(req) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecureForced() || isSecureRequest(req)
  };
}

// ── Sidik versi kredensial sesi web (audit19 + audit25) ──────────
// Saat login web berhasil, sesi dicap sidik HMAC kredensial akun
// SAAT ITU (username + password tersimpan; admin dari settings,
// kasir/seller/kolektor/teknisi dari tabelnya). Guard membandingkan
// cap itu dengan kredensial sekarang: password/username diganti,
// akun dinonaktifkan/dihapus, atau sesi lama sebelum update (belum
// ada cap) = peran itu dicabut dari sesi (logout peran saja, peran
// lain di browser sama tidak disentuh) dan wajib login ulang
// sekali. Pola sama sidik `pwdv` token API di customerAPI, domain
// HMAC dibedakan agar cap sesi tidak bisa dipakai sebagai token.
// Pelanggan (audit25): sesi terikat customerId + sidik nomor WA
// ternormalisasi/username PPPoE/tag GenieACS baris pelanggan ITU,
// bukan nomor semata. Nomor diganti admin atau dipakai ulang
// pelanggan lain tidak lagi mewarisi sesi lama; profil selalu
// dibaca per ID sesudah sidik cocok. Status suspended/inactive
// tidak mencabut sesi (halaman isolir/bayar tetap jalan seperti
// sebelumnya); baris terhapus mencabut.
const CRED_ROLES = {
  admin: { key: 'adminCredV', idOf: () => 'admin' },
  cashier: { key: 'cashierCredV', idOf: (s) => s.cashierId, table: 'cashiers' },
  agent: { key: 'agentCredV', idOf: (s) => s.agentId, table: 'agents' },
  collector: { key: 'collectorCredV', idOf: (s) => s.collectorId, table: 'collectors' },
  tech: { key: 'techCredV', idOf: (s) => s.techId, table: 'technicians' },
  customer: { key: 'customerCredV', idOf: (s) => s.customerId, table: 'customers' }
};
function credentialSecretKey() {
  let sec = '';
  try {
    sec = String(
      require('../config/settingsManager').getSetting('session_secret', '') || ''
    ).trim();
  } catch (_) { sec = ''; }
  const insecure = new Set(['', 'change-this-to-random-secret-key',
    'rahasia-portal-pelanggan-default-ganti-ini',
    'rahasia-api-pelanggan-gobesnet-default', 'your-session-secret',
    'secret', 'session-secret']);
  if (!sec || insecure.has(sec)) {
    // Sama dengan kunci runtime token API: restart = cap lama tidak
    // cocok, login ulang sekali. Bukan rahasia yang ditanam.
    if (!global.__runtimeSecureApiSecret) {
      global.__runtimeSecureApiSecret = crypto.randomBytes(32).toString('hex');
    }
    return global.__runtimeSecureApiSecret;
  }
  return sec;
}
function isActiveFlag(v) { return v === 1 || v === '1' || v === true; }
/** Kredensial akun sekarang, atau null bila tidak terbaca/hilang. */
function currentWebCredential(role, id) {
  try {
    if (role === 'admin') {
      const settings = require('../config/settingsManager');
      const password = String(settings.getSetting('admin_password', '') || '');
      return {
        id: 'admin',
        username: String(settings.getSetting('admin_username', 'admin') || 'admin'),
        password,
        active: password.length > 0
      };
    }
    const def = CRED_ROLES[role];
    if (!def || !def.table || id === undefined || id === null || id === '') {
      return null;
    }
    const db = require('../config/database');
    if (role === 'customer') {
      const row = db.prepare(
        'SELECT id, phone, pppoe_username, genieacs_tag FROM customers WHERE id = ?'
      ).get(id);
      if (!row) return null;
      let digits = String(row.phone || '').replace(/\D/g, '');
      if (digits.startsWith('0')) digits = '62' + digits.slice(1);
      else if (digits.startsWith('8')) digits = '62' + digits;
      return {
        id: row.id,
        username: digits,
        password: String(row.pppoe_username || '').trim().toLowerCase() +
          '|' + String(row.genieacs_tag || '').trim().toLowerCase(),
        // Ada barisnya = sesi boleh hidup (suspended tetap bisa
        // membuka halaman isolir/bayar); terhapus = null di atas.
        active: true
      };
    }
    const row = db.prepare(
      `SELECT id, username, password, is_active FROM ${def.table} WHERE id = ?`
    ).get(id);
    if (!row) return null;
    return {
      id: row.id,
      username: String(row.username ?? ''),
      password: String(row.password ?? ''),
      active: isActiveFlag(row.is_active)
    };
  } catch (_) {
    return null;
  }
}
function webCredentialFingerprint(role, cred) {
  return crypto.createHmac('sha256', credentialSecretKey())
    .update('webpwdv:' + String(role || '') + ':' + String(cred.id ?? '') +
      ':' + String(cred.username ?? '') + ':' + String(cred.password ?? ''))
    .digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
    .slice(0, 32);
}
/** Nilai cap kredensial sekarang ('' bila akun tidak terbaca). */
function sessionCredentialStamp(role, id) {
  if (!CRED_ROLES[role]) return '';
  const cred = currentWebCredential(role, id);
  if (!cred || !cred.active) return '';
  return webCredentialFingerprint(role, cred);
}
/** Cap sesi sesudah login (atau sesudah ganti password sendiri). */
function stampSessionCredential(session, role, id) {
  const def = CRED_ROLES[role];
  if (!session || !def) return false;
  const stamp = sessionCredentialStamp(role, id);
  if (!stamp) return false;
  session[def.key] = stamp;
  return true;
}
function sessionCredentialOk(session, role) {
  const def = CRED_ROLES[role];
  if (!session || !def || !ROLE_PRESENT[role](session)) return false;
  // Pelanggan yang baru menunggu OTP (pending_login, belum ada
  // phone/customerId) bukan sesi login; jangan dinilai basi.
  if (role === 'customer' && !session.phone) return false;
  const stamped = String(session[def.key] || '');
  if (!stamped) return false; // sesi sebelum update: login ulang sekali
  const cred = currentWebCredential(role, def.idOf(session));
  if (!cred || !cred.active) return false;
  const expected = webCredentialFingerprint(role, cred);
  const a = Buffer.from(expected);
  const b = Buffer.from(stamped);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/**
 * Cabut peran yang kredensialnya sudah berubah/nonaktif/sesi
 * lama tanpa cap (pelanggan: nomor/PPPoE/tag berubah atau baris
 * terhapus). Hanya kunci peran itu yang dihapus; peran lain di
 * browser sama tetap login. Mengembalikan peran tercabut.
 */
function revokeStaleSessionRoles(session, roles) {
  if (!session) return [];
  const revoked = [];
  for (const role of (roles || Object.keys(CRED_ROLES))) {
    if (!CRED_ROLES[role] || !ROLE_PRESENT[role](session)) continue;
    // OTP pelanggan sedang berjalan bukan sesi basi (lihat atas).
    if (role === 'customer' && !session.phone) continue;
    if (!sessionCredentialOk(session, role)) {
      clearRoleKeys(session, [role]);
      revoked.push(role);
    }
  }
  return revoked;
}

function presentRoles(session) {
  return Object.keys(ROLE_KEYS).filter((role) => ROLE_PRESENT[role](session));
}

function clearRoleKeys(session, roles) {
  if (!session) return;
  for (const role of [].concat(roles || [])) {
    for (const key of ROLE_KEYS[role] || []) delete session[key];
  }
}

/**
 * Salin kunci peran lain (selain `excludeRoles`) + bahasa, untuk
 * dipertahankan melewati `session.regenerate()` saat login peran
 * baru (anti session-fixation tanpa menendang peran lain).
 */
function preservedRoleData(session, excludeRoles) {
  const excluded = new Set([].concat(excludeRoles || []));
  const data = {};
  if (!session) return data;
  if (session.lang) data.lang = session.lang;
  for (const [role, keys] of Object.entries(ROLE_KEYS)) {
    if (excluded.has(role) || !ROLE_PRESENT[role](session)) continue;
    for (const key of keys) {
      if (session[key] !== undefined) data[key] = session[key];
    }
  }
  return data;
}

/**
 * Logout peran tertentu lalu redirect. Sesi bersama hanya
 * dihancurkan bila sesudah penghapusan tidak ada peran lain.
 */
function logoutRoles(req, res, roles, redirectTo) {
  const finish = () => res.redirect(redirectTo);
  if (!req.session) {
    res.clearCookie(SESSION_COOKIE, sessionCookieClearOptions(req));
    return finish();
  }
  clearRoleKeys(req.session, roles);
  const remaining = presentRoles(req.session);
  for (const aux of AUX_COOKIES) {
    if (!aux.roles.some((role) => remaining.includes(role))) {
      res.clearCookie(aux.name, auxCookieClearOptions(req, aux.path,
        { forceSecure: cookieSecureForced() }));
    }
  }
  if (remaining.length) {
    // Peran lain masih login: simpan penghapusan kunci peran ini
    // saja, cookie sesi yang sama tetap hidup untuk mereka.
    if (typeof req.session.save === 'function') {
      return req.session.save(() => finish());
    }
    return finish();
  }
  if (typeof req.session.destroy === 'function') {
    return req.session.destroy(() => {
      res.clearCookie(SESSION_COOKIE, sessionCookieClearOptions(req));
      finish();
    });
  }
  res.clearCookie(SESSION_COOKIE, sessionCookieClearOptions(req));
  return finish();
}

module.exports = {
  SESSION_COOKIE, ROLE_KEYS, AUX_COOKIES,
  presentRoles, clearRoleKeys, preservedRoleData, logoutRoles,
  sessionCookieClearOptions,
  stampSessionCredential, sessionCredentialStamp,
  sessionCredentialOk, revokeStaleSessionRoles
};
