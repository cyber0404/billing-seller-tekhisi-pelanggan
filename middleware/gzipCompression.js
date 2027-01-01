'use strict';

/*
 * Kompresi gzip ringan memakai zlib bawaan Node (tanpa paket baru).
 *
 * Hanya respons teks/JSON/JS/CSS/SVG yang utuh dan cukup besar
 * yang dibuffer lalu digzip. Download, range, SSE, streaming
 * (flushHeaders), websocket/upgrade, HEAD, dan biner tidak
 * disentuh. Buffer dibatasi: respons melewati batas langsung
 * diteruskan apa adanya, tidak ditahan di memori.
 */
const zlib = require('zlib');

const DEFAULT_THRESHOLD = 1024;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;

function acceptsGzip(req) {
  const header = String((req && req.headers &&
    req.headers['accept-encoding']) || '');
  if (!header) return false;
  let gzipQ = null;
  let starQ = null;
  for (const part of header.split(',')) {
    const bits = part.trim().split(';').map((s) => s.trim());
    const coding = String(bits[0] || '').toLowerCase();
    let q = 1;
    for (const param of bits.slice(1)) {
      const m = /^q\s*=\s*([0-9]*\.?[0-9]+)$/i.exec(param);
      if (m) q = Number(m[1]);
    }
    if (coding === 'gzip') gzipQ = q;
    else if (coding === '*') starQ = q;
  }
  if (gzipQ !== null) return gzipQ > 0;
  return starQ !== null && starQ > 0;
}

function isCompressibleType(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!type || type === 'text/event-stream') return false;
  if (type.startsWith('text/')) return true;
  return [
    'application/json',
    'application/ld+json',
    'application/javascript',
    'application/x-javascript',
    'application/xml',
    'application/xhtml+xml',
    'application/manifest+json',
    'image/svg+xml'
  ].includes(type) || type.endsWith('+json') || type.endsWith('+xml');
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

function shouldSkip(req, res, extraHeaders) {
  const status = Number(res.statusCode) || 200;
  if (status === 204 || status === 205 || status === 304 ||
      status === 206 || (status >= 100 && status < 200)) return true;
  const get = (name) => {
    const fromExtra = headerValue(extraHeaders, name);
    return fromExtra !== undefined ? fromExtra :
      (typeof res.getHeader === 'function' ? res.getHeader(name) : undefined);
  };
  if (get('content-encoding')) return true;
  if (get('content-range')) return true;
  const disposition = String(get('content-disposition') || '');
  if (/^\s*attachment\b/i.test(disposition)) return true;
  const cacheControl = String(get('cache-control') || '');
  if (/\bno-transform\b/i.test(cacheControl)) return true;
  return !isCompressibleType(get('content-type'));
}

function toBuffer(chunk, encoding) {
  if (chunk === null || chunk === undefined) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk),
    typeof encoding === 'string' ? encoding : 'utf8');
}

function gzipCompression(opts = {}) {
  const threshold = Math.max(0,
    Number(opts.threshold ?? DEFAULT_THRESHOLD) || 0);
  const maxBuffer = Math.max(threshold,
    Number(opts.maxBuffer ?? DEFAULT_MAX_BUFFER) || DEFAULT_MAX_BUFFER);

  return function gzipMiddleware(req, res, next) {
    const method = String(req.method || '').toUpperCase();
    if (method === 'HEAD' || req.headers.range ||
        req.headers.upgrade || !acceptsGzip(req)) return next();

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const originalWriteHead = typeof res.writeHead === 'function'
      ? res.writeHead.bind(res) : null;
    const originalFlushHeaders = typeof res.flushHeaders === 'function'
      ? res.flushHeaders.bind(res) : null;

    let mode = 'buffer'; // buffer | passthrough | done
    let chunks = [];
    let total = 0;
    let pendingWriteHead = null; // { statusCode, statusMessage, headers }

    function applyPendingWriteHead() {
      if (!pendingWriteHead || !originalWriteHead) return;
      const { statusCode, statusMessage } = pendingWriteHead;
      pendingWriteHead = null;
      // Header pending sudah diterapkan via setHeader; jangan
      // kirim ulang agar perubahan sesudah writeHead tidak kalah.
      if (statusMessage) originalWriteHead(statusCode, statusMessage);
      else originalWriteHead(statusCode);
    }

    function flushBufferedPassthrough() {
      mode = 'passthrough';
      applyPendingWriteHead();
      for (const chunk of chunks) originalWrite(chunk);
      chunks = [];
      total = 0;
    }

    if (originalWriteHead) {
      res.writeHead = function writeHead(statusCode, statusMessage, headers) {
        if (mode !== 'buffer') {
          return originalWriteHead(statusCode, statusMessage, headers);
        }
        let message = statusMessage;
        let hdrs = headers;
        if (message && typeof message === 'object') {
          hdrs = message;
          message = undefined;
        }
        res.statusCode = statusCode;
        if (message) res.statusMessage = message;
        // Terapkan header ke res agar getHeader/setHeader sesudah
        // writeHead tetap konsisten sebelum keputusan gzip.
        if (hdrs) {
          if (Array.isArray(hdrs)) {
            for (let i = 0; i + 1 < hdrs.length; i += 2) {
              try { res.setHeader(hdrs[i], hdrs[i + 1]); } catch (_) {}
            }
          } else {
            for (const [k, v] of Object.entries(hdrs)) {
              try { res.setHeader(k, v); } catch (_) {}
            }
          }
        }
        if (shouldSkip(req, res, null)) {
          mode = 'passthrough';
          pendingWriteHead = null;
          return message ? originalWriteHead(statusCode, message) : originalWriteHead(statusCode);
        }
        pendingWriteHead = { statusCode, statusMessage: message, headers: hdrs };
        return res;
      };
    }

    if (originalFlushHeaders) {
      res.flushHeaders = function flushHeaders() {
        if (mode === 'buffer') flushBufferedPassthrough();
        return originalFlushHeaders();
      };
    }

    res.write = function write(chunk, encoding, callback) {
      let enc = encoding;
      let cb = callback;
      if (typeof enc === 'function') { cb = enc; enc = undefined; }
      if (mode === 'passthrough') return originalWrite(chunk, enc, cb);
      if (mode === 'done') {
        if (cb) process.nextTick(cb);
        return false;
      }
      if (shouldSkip(req, res, null)) {
        flushBufferedPassthrough();
        return originalWrite(chunk, enc, cb);
      }
      const buf = toBuffer(chunk, enc);
      if (buf && buf.length) {
        chunks.push(buf);
        total += buf.length;
      }
      if (total > maxBuffer) {
        flushBufferedPassthrough();
        if (cb) process.nextTick(cb);
        return true;
      }
      if (cb) process.nextTick(cb);
      return true;
    };

    res.end = function end(chunk, encoding, callback) {
      let data = chunk;
      let enc = encoding;
      let cb = callback;
      if (typeof data === 'function') { cb = data; data = undefined; }
      if (typeof enc === 'function') { cb = enc; enc = undefined; }
      if (mode === 'passthrough') return originalEnd(data, enc, cb);
      if (mode === 'done') {
        if (cb) process.nextTick(cb);
        return res;
      }
      mode = 'done';

      if (shouldSkip(req, res, null)) {
        applyPendingWriteHead();
        for (const c of chunks) originalWrite(c);
        chunks = [];
        return originalEnd(data, enc, cb);
      }
      const last = toBuffer(data, enc);
      if (last && last.length) {
        chunks.push(last);
        total += last.length;
      }
      const body = Buffer.concat(chunks, total);
      chunks = [];

      if (total < threshold || total > maxBuffer) {
        applyPendingWriteHead();
        return originalEnd(body, cb);
      }

      zlib.gzip(body, { level: zlib.constants.Z_DEFAULT_COMPRESSION },
        (err, gzipped) => {
          if (res.writableEnded || res.destroyed) {
            if (cb) cb();
            return;
          }
          if (err || !gzipped || gzipped.length >= body.length) {
            applyPendingWriteHead();
            originalEnd(body, cb);
            return;
          }
          try {
            if (typeof res.removeHeader === 'function') {
              res.removeHeader('Content-Length');
              res.removeHeader('ETag');
            }
            res.setHeader('Content-Encoding', 'gzip');
            const vary = String(res.getHeader('Vary') || '');
            if (!/\baccept-encoding\b/i.test(vary)) {
              res.setHeader('Vary',
                vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
            }
          } catch (_) {
            applyPendingWriteHead();
            originalEnd(body, cb);
            return;
          }
          // Header pending sudah diterapkan ke res; panggil
          // writeHead asli tanpa header lama agar Content-Length
          // lama tidak hidup lagi.
          if (pendingWriteHead && originalWriteHead) {
            const { statusCode, statusMessage } = pendingWriteHead;
            pendingWriteHead = null;
            if (statusMessage) originalWriteHead(statusCode, statusMessage);
            else originalWriteHead(statusCode);
          }
          originalEnd(gzipped, cb);
        });
      return res;
    };

    return next();
  };
}

module.exports = { gzipCompression, acceptsGzip, isCompressibleType };
