'use strict';
// Rate limiter terpisah per keperluan agar satu jalur (mis. kirim ulang OTP)
// tidak menghabiskan kuota jalur lain (login / verifikasi OTP / publik).
function makeLimiter({ windowMs, max, message }) {
  try {
    const rateLimit = require('express-rate-limit');
    return rateLimit({
      windowMs, max, standardHeaders: true, legacyHeaders: false,
      validate: { xForwardedForHeader: false },
      handler: (req, res) => {
        if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
          return res.status(429).json({ ok: false, error: message });
        }
        return res.status(429).send('<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Akses Dibatasi</title><style>body{display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;margin:0}.c{background:#1e293b;padding:32px;border-radius:12px;border:1px solid #334155;text-align:center;max-width:420px}.c p{color:#cbd5e1;font-size:14px;line-height:1.5}.b{display:inline-block;padding:10px 20px;background:#3b82f6;color:#fff;text-decoration:none;border-radius:8px;font-weight:600}</style></head><body><div class="c"><h3>Terlalu Banyak Percobaan</h3><p>' + message + '</p><a href="javascript:history.back()" class="b">Kembali</a></div></body></html>');
      }
    });
  } catch (e) {
    const hits = new Map();
    return (req, res, next) => {
      const now = Date.now();
      const key = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
      const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (arr.length >= max) {
        if (req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'))) {
          return res.status(429).json({ ok: false, error: message });
        }
        return res.status(429).send(message);
      }
      arr.push(now); hits.set(key, arr);
      if (hits.size > 10000) {
        for (const [k, v] of hits.entries()) {
          if (!v.length || now - v[v.length - 1] >= windowMs) hits.delete(k);
        }
      }
      return next();
    };
  }
}
const loginRateLimiter = makeLimiter({ windowMs: 15*60*1000, max: 10, message: 'Terlalu banyak percobaan login. Silakan coba lagi dalam 15 menit.' });
const otpResendRateLimiter = makeLimiter({ windowMs: 15*60*1000, max: 5, message: 'Terlalu banyak permintaan kirim ulang kode OTP. Silakan coba lagi dalam 15 menit.' });
const otpVerifyRateLimiter = makeLimiter({ windowMs: 15*60*1000, max: 15, message: 'Terlalu banyak percobaan verifikasi OTP. Silakan coba lagi dalam 15 menit.' });
const publicRateLimiter = makeLimiter({ windowMs: 15*60*1000, max: 60, message: 'Terlalu banyak permintaan. Silakan tunggu beberapa menit lalu coba lagi.' });
const registerRateLimiter = makeLimiter({ windowMs: 60*60*1000, max: 10, message: 'Terlalu banyak pendaftaran dari perangkat ini. Silakan coba lagi nanti atau hubungi CS resmi.' });
module.exports = { loginRateLimiter, otpResendRateLimiter, otpVerifyRateLimiter, publicRateLimiter, registerRateLimiter };
