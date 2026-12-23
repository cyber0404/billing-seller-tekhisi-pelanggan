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

const ROLE_KEYS = {
  admin: ['isAdmin', 'adminUser', 'adminUsername', 'adminName',
    '_gobesnetUpdateToken', 'user', 'username'],
  cashier: ['isCashier', 'cashierId', 'cashierName', 'cashierUsername',
    'cashierUser'],
  agent: ['isAgent', 'agentId', 'agentName', '_agentReceipt'],
  collector: ['isCollector', 'collectorId', 'collectorName',
    'collectorUsername', 'collectorArea'],
  tech: ['isTechnician', 'techId', 'techName'],
  customer: ['phone', 'customer', 'pppoe_username', 'router_id',
    'pending_login']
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
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return finish();
  }
  clearRoleKeys(req.session, roles);
  const remaining = presentRoles(req.session);
  for (const aux of AUX_COOKIES) {
    if (!aux.roles.some((role) => remaining.includes(role))) {
      res.clearCookie(aux.name, { path: aux.path });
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
      res.clearCookie(SESSION_COOKIE, { path: '/' });
      finish();
    });
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  return finish();
}

module.exports = {
  SESSION_COOKIE, ROLE_KEYS, AUX_COOKIES,
  presentRoles, clearRoleKeys, preservedRoleData, logoutRoles
};
