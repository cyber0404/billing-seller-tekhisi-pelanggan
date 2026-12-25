'use strict';
/** Redirect "kembali" aman bersama (audit putaran 26):
 * hanya path internal atau URL http/https host sama.
 * Protocol-relative //host (termasuk pathname Referer
 * https://host//evil), backslash (/\\evil, \\evil), dan
 * bentuk terkode /%2f%2fevil atau /%5cevil ditolak ke
 * fallback. Query/hash path internal dipertahankan.
 * Satu helper untuk /lang, unggahan pelanggan/teknisi,
 * set-active-router, dan pengganti res.redirect('back')
 * Express yang memakai Referer mentah (open redirect). */
function isUnsafePathname(pathname) {
  const p = String(pathname || '');
  if (!p.startsWith('/')) return true;
  if (p.startsWith('//') || p.includes('\\')) return true;
  // Segmen pertama terkode slash/backslash: sebagian browser/
  // proxy menafsirkannya sebagai pemisah host.
  if (/^\/%(?:2f|5c)/i.test(p)) return true;
  return false;
}
function safeRedirectTarget(referer, host, fallback = '/') {
  const fb = (typeof fallback === 'string' && fallback.startsWith('/') &&
    !isUnsafePathname(fallback)) ? fallback : '/';
  const raw = String(referer || '').trim();
  if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return fb;
  try {
    if (raw.startsWith('/')) {
      if (raw.startsWith('//')) return fb;
      const u = new URL(raw, 'http://internal.invalid');
      if (isUnsafePathname(u.pathname)) return fb;
      return u.pathname + u.search + u.hash;
    }
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol)) return fb;
    if (!host || u.host.toLowerCase() !== String(host).trim().toLowerCase()) return fb;
    if (isUnsafePathname(u.pathname)) return fb;
    return u.pathname + u.search + u.hash;
  } catch (_) {
    return fb;
  }
}
function safeBackRedirect(req, fallback = '/') {
  const headers = (req && req.headers) || {};
  return safeRedirectTarget(headers.referer, headers.host, fallback);
}
module.exports = { safeRedirectTarget, safeBackRedirect, isUnsafePathname };
