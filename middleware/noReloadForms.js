'use strict';
/* Save tanpa reload (1 Jan 2027).
   Pola meniru Pause Darurat WA: form biasa tetap POST + redirect
   (cadangan tanpa JS); form yang dikirim klien global dengan
   header X-Gobes-No-Reload menerima JSON {ok,type,message,
   redirect,values} dari flash yang sama, tanpa mengubah logika
   handler pembayaran/isolir/WA/MikroTik. */
const SCRIPT_TAG = '<script src="/js/no-reload-forms.js?v=20270101" defer></script>';

// Tindakan yang memang wajib reload/restart/navigasi. Klien juga
// melewati pola ini; server menjadi lapis kedua bila header tetap
// terkirim (hasil handler tidak diubah, klien diarahkan reload).
const RELOAD_REQUIRED = [
  /\/backup\/(?:restore|upload-restore)(?:\/|$)/i,
  /\/admin\/update(?:\/|$)/i,
  /\/radius\/restart(?:\/|$)/i,
  /\/whatsapp\/reset(?:\/|$)/i,
  /\/(?:login|logout|register)(?:\/|$)/i,
  /login-otp/i,
  /\/payment(?:\/|$)/i,
  /topup/i,
  /\/qris(?:\/|$)/i,
  /pay-invoice/i,
  /sell-voucher/i,
  /create-payment/i,
  /proof/i,
  /check-billing/i,
  /voucher\/forgot/i,
  /^\/isolated$/i,
  /reconnect/i,
  /\/pay(?:\/|$)/i,
  /qris-(?:assign|clear)/i,
  /collector-payments/i,
  /payment-request/i,
  /unpay/i,
  /\/(?:paid|bulk-paid|approve|bulk-approve)(?:\/|$)/i,
  /whatsapp\/broadcast/i,
  /\/(?:print|cetak|export|download)(?:\/|$)/i
];

function pathnameOf(raw) {
  try { return new URL(String(raw || ''), 'http://gobes.local').pathname; }
  catch (_) { return String(raw || '').split('?')[0]; }
}
function isReloadRequiredPath(raw) {
  const p = pathnameOf(raw);
  return RELOAD_REQUIRED.some((re) => re.test(p));
}
function isNoReloadRequest(req) {
  return req.method === 'POST' &&
    String(req.headers['x-gobes-no-reload'] || '') === '1';
}
function consumeFlash(req) {
  const s = req.session || {};
  let flash = null;
  if (s._msg) { flash = s._msg; delete s._msg; }
  if (!flash) return null;
  if (typeof flash === 'string') return { type: 'success', text: flash };
  return {
    type: String(flash.type || 'success'),
    text: String(flash.text || flash.message || '')
  };
}
function flashOk(type) {
  return !/error|danger|gagal/i.test(String(type || ''));
}
function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ').trim();
}
function extractAlert(html) {
  const m = String(html || '').match(
    /<(?:div|p|span)[^>]*(?:class="[^"]*(?:alert|error|danger)[^"]*"|role="alert")[^>]*>([\s\S]*?)<\/(?:div|p|span)>/i);
  const text = m ? stripTags(m[1]) : '';
  return text && text.length <= 600 ? text : '';
}

function noReloadForms(req, res, next) {
  const ajax = isNoReloadRequest(req);
  const originalRedirect = res.redirect.bind(res);
  const originalRender = res.render.bind(res);
  const originalSend = res.send.bind(res);
  const originalJson = res.json.bind(res);

  function sendJson(status, payload) {
    res.statusCode = status;
    res.locals.__gobesNoReloadJson = true;
    return originalJson(payload);
  }

  res.redirect = function (...args) {
    if (!ajax) return originalRedirect(...args);
    const url = String(args.length > 1 ? args[1] : args[0] || '');
    const flash = consumeFlash(req);
    const reload = isReloadRequiredPath(req.path) ||
      /\/(?:login)(?:\/|\?|$)/i.test(url);
    const ok = flash ? flashOk(flash.type) : true;
    return sendJson(ok ? 200 : 422, {
      ok,
      success: ok,
      type: flash ? flash.type : 'success',
      message: (flash && flash.text) || (ok ? 'Tersimpan.' : 'Gagal menyimpan. Periksa isian lalu coba lagi.'),
      redirect: url,
      reload,
      values: req.noReloadValues || undefined,
      field: req.noReloadField || undefined
    });
  };

  res.render = function (view, locals, callback) {
    if (!ajax) return originalRender(view, locals, callback);
    if (typeof locals === 'function') { callback = locals; locals = {}; }
    locals = locals || {};
    // Kontrak callback Express dihormati persis.
    if (callback) return originalRender(view, locals, callback);
    return originalRender(view, locals, (err, html) => {
      if (err) {
        if (callback) return callback(err);
        return sendJson(500, { ok: false, success: false, type: 'error',
          message: 'Halaman hasil tidak bisa dimuat. Isian Anda tetap utuh; coba lagi.' });
      }
      const flash = consumeFlash(req);
      const localMsg = locals.msg || locals.flash || null;
      const localError = locals.error || locals.errorMessage || null;
      const message = String(
        (localMsg && (localMsg.text || localMsg.message)) ||
        localError || locals.message ||
        (flash && flash.text) || extractAlert(html) || '');
      const type = String((localMsg && localMsg.type) ||
        (localError ? 'error' : '') || (flash && flash.type) || '');
      const failed = res.statusCode >= 400 || Boolean(localError) ||
        (type && !flashOk(type));
      return sendJson(failed ? 422 : 200, {
        ok: !failed,
        success: !failed,
        type: type || (failed ? 'error' : 'success'),
        message: message || (failed
          ? 'Gagal menyimpan. Periksa isian lalu coba lagi.'
          : 'Tersimpan.'),
        field: locals.field || locals.errorField || req.noReloadField || undefined,
        values: req.noReloadValues || undefined
      });
    });
  };

  res.send = function (body) {
    // res.json() Express memanggil res.send() di dalamnya;
    // jangan dicegat lagi (rekursi) dan JSON handler lama utuh.
    if (res.locals.__gobesNoReloadJson ||
        /application\/json/i.test(String(res.getHeader('Content-Type') || ''))) {
      return originalSend(body);
    }
    if (ajax && typeof body === 'string') {
      const flash = consumeFlash(req);
      const failed = res.statusCode >= 400 ||
        (flash && !flashOk(flash.type));
      const text = stripTags(body);
      return sendJson(failed ? (res.statusCode >= 400 ? res.statusCode : 422) : 200, {
        ok: !failed,
        success: !failed,
        type: flash ? flash.type : (failed ? 'error' : 'success'),
        message: (flash && flash.text) ||
          (text && text.length <= 600 ? text : '') ||
          (failed ? 'Gagal menyimpan. Periksa isian lalu coba lagi.' : 'Tersimpan.'),
        values: req.noReloadValues || undefined,
        field: req.noReloadField || undefined
      });
    }
    // Sisipkan klien global sekali pada halaman HTML yang punya
    // form, agar semua halaman ikut tanpa mengedit 104 template.
    if (req.method === 'GET' && typeof body === 'string' &&
        /<form\b/i.test(body) && !body.includes('/js/no-reload-forms.js')) {
      const type = String(res.getHeader('Content-Type') || '');
      if (!type || /text\/html/i.test(type)) {
        body = body.includes('</body>')
          ? body.replace(/<\/body>/i, SCRIPT_TAG + '</body>')
          : body + SCRIPT_TAG;
        res.removeHeader('Content-Length');
      }
    }
    return originalSend(body);
  };

  return next();
}

module.exports = {
  noReloadForms,
  isNoReloadRequest,
  isReloadRequiredPath,
  consumeFlash,
  extractAlert,
  RELOAD_REQUIRED
};
