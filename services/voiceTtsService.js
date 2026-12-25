const https = require('https');
const { logger } = require('../config/logger');
const { terbilang } = require('./soundboxService');

// Batas audit 15: teks/chunk/audio/cache semua terbatas byte.
const TTS_LIMITS = { maxText: 2000, maxChunks: 12, maxChunkBytes: 512 * 1024,
  maxTotalBytes: 4 * 1024 * 1024, maxCacheBytes: 16 * 1024 * 1024, maxCacheItems: 50 };
const TTS_LANGS = new Set(['id', 'en']);
const ttsCache = new Map();
let ttsCacheBytes = 0;
function cachePut(key, buf) {
  if (buf.length > TTS_LIMITS.maxCacheBytes) return;
  const old = ttsCache.get(key);
  if (old) { ttsCacheBytes -= old.length; ttsCache.delete(key); }
  while (ttsCache.size >= TTS_LIMITS.maxCacheItems ||
         ttsCacheBytes + buf.length > TTS_LIMITS.maxCacheBytes) {
    const first = ttsCache.keys().next().value;
    if (first === undefined) break;
    ttsCacheBytes -= ttsCache.get(first).length;
    ttsCache.delete(first);
  }
  ttsCache.set(key, buf);
  ttsCacheBytes += buf.length;
}

/**
 * Membersihkan dan menerjemahkan format teks (markdown, emoji, simbol, istilah teknis)
 * menjadi bahasa Indonesia lisan yang santun, luwes, dan natural saat dibacakan oleh mesin suara TTS.
 */
function cleanTextForSpeech(text) {
  if (!text || typeof text !== 'string') return '';
  let str = text;

  // 1. Hapus blok kode, backtick, link markdown, html tags
  str = str.replace(/```[\s\S]*?```/g, ' ');
  str = str.replace(/`([^`]+)`/g, '$1');
  str = str.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  str = str.replace(/<[^>]+>/g, ' ');

  // 1b. Suara ringkas tanpa kode/IP/simbol (keputusan Imam
  // 2026-12-25): alamat IP, URL, dan kode voucher/token panjang
  // tidak dibacakan; rincian tetap ada di teks layar.
  str = str.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, ' alamat jaringan ');
  str = str.replace(/https?:\/\/\S+/gi, ' tautan ');
  str = str.replace(/\b[a-z]{2,}-[a-z0-9]+(?:-[a-z0-9]+)+\b/gi, ' kode ');
  str = str.replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{10,}\b/gi, ' kode ');
  str = str.replace(/\bkode\s+kode\b/gi, 'kode');

  // 2. Terjemahkan simbol mata uang & nominal ke kata terbilang lisan alami
  str = str.replace(/\bRp\.?\s*([0-9.,]+)\b/gi, (match, numStr) => {
    const cleanNum = parseInt(numStr.replace(/\./g, '').replace(/,/g, '.'), 10);
    if (!isNaN(cleanNum) && cleanNum > 0) {
      return terbilang(cleanNum) + ' rupiah';
    }
    return match;
  });
  str = str.replace(/\b([0-9]+(?:\.[0-9]{3})+|[0-9]{3,})\s*rupiah\b/gi, (match, numStr) => {
    const cleanNum = parseInt(numStr.replace(/\./g, ''), 10);
    if (!isNaN(cleanNum) && cleanNum > 0) {
      return terbilang(cleanNum) + ' rupiah';
    }
    return match;
  });
  str = str.replace(/\bNo\.\s*/gi, 'nomor ');
  str = str.replace(/\bNo\s+(\d+)/gi, 'nomor $1');

  // 3. Terjemahkan nilai redaman optik & tanda minus angka
  str = str.replace(/-(\d+(?:\.\d+)?)\s*(?:dBm|dbm|DBM)\b/gi, 'minus $1 desibel');
  str = str.replace(/\b(\d+(?:\.\d+)?)\s*(?:dBm|dbm|DBM)\b/gi, '$1 desibel');
  str = str.replace(/(^|\s)-(\d+(?:\.\d+)?)/g, '$1minus $2');

  // 4. Terjemahkan singkatan & istilah teknis ke bahasa percakapan santun
  str = str.replace(/\bRX\s*Power\b/gi, 'daya sinyal');
  str = str.replace(/\bTX\s*Power\b/gi, 'daya kirim');
  str = str.replace(/\bONU\b|\bONT\b/gi, 'modem');
  str = str.replace(/\bPPPoE\b/gi, 'pe pe po e');
  str = str.replace(/\bSSID\b/gi, 'nama wifi');
  str = str.replace(/\bUptime\b/gi, 'waktu aktif');
  str = str.replace(/\bIP\s*Address\b|\bIP\b/gi, 'alamat i pe');
  str = str.replace(/\bDNS\b/gi, 'de en es');
  str = str.replace(/\bAPI\b/gi, 'a pe i');
  str = str.replace(/\bWA\b/gi, 'whatsapp');
  str = str.replace(/\bQRIS\b/gi, 'kris');
  str = str.replace(/\bLOS\b/gi, 'lampu merah sinyal putus');
  str = str.replace(/\b(\d+)\s*Mbps\b/gi, '$1 mega bit per detik');
  str = str.replace(/\b(\d+)\s*Kbps\b/gi, '$1 kilo bit per detik');
  str = str.replace(/\b(\d+)\s*Gbps\b/gi, '$1 giga bit per detik');
  str = str.replace(/\b(\d+)\s*ms\b/gi, '$1 mili detik');

  // 5. Terjemahkan simbol umum
  str = str.replace(/&/g, ' dan ');
  str = str.replace(/%/g, ' persen ');
  str = str.replace(/\+/g, ' plus ');
  str = str.replace(/=/g, ' adalah ');
  str = str.replace(/@/g, ' di ');
  str = str.replace(/\//g, ' atau ');

  // 6. HAPUS SEMUA EMOJI & SIMBOL GRAFIS (lingkaran warna hijau, merah, kuning, dll.)
  str = str.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{FE00}-\u{FE0F}\u{1F900}-\u{1F9FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{200D}\u{20E3}]/gu, ' ');
  str = str.replace(/[🟢🔴🟡⚪⚫🟠🔵🟣🟥🟩🟦🟧🟨⭕❌✅⚠️💡🤖🧾💳📡📶🔒🔓🔄🔑👉⏱️📱🔧🏷️💾💬⚙️🛡️💰📋🙏✔️✖️◀️▶️▲▼◆■]/gu, ' ');

  // 7. Hapus markdown bullets, pembatas, dan format kaku
  str = str.replace(/^[•·▪▫➢➔★☆✓✕✖\-\*]\s+/gm, '');
  str = str.replace(/[•·▪▫➢➔★☆✓✕✖]/g, ' ');
  str = str.replace(/^[─—\-_=]{2,}\s*$/gm, '');
  str = str.replace(/[*~#|\\^$<>\[\]{}()]/g, ' ');

  // 8. Hapus semua karakter selain huruf, angka, spasi, dan tanda jeda suara (. , ? !)
  str = str.replace(/[^\p{L}\p{N}\s,.\?!]/gu, ' ');

  // 9. Normalisasi jeda tanda baca dan spasi
  str = str.replace(/(?<!\d)\s*([,.?!])\s*(?!\d)/g, '$1 ');
  str = str.replace(/,\s*,+/g, ',');
  str = str.replace(/\.\s*\.+/g, '.');
  str = str.replace(/\s+/g, ' ').trim();

  return str;
}

/**
 * Memecah teks panjang menjadi potongan kalimat (< 180 karakter)
 * agar pas dengan batasan API TTS tanpa memotong kata di tengah.
 */
function splitTextIntoChunks(text, maxLen = 180) {
  if (!text) return [];
  const sentences = text.match(/[^.!?\n,]+[.!?\n,]*/g) || [text];
  const chunks = [];
  let currentChunk = '';

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;

    if (trimmed.length > maxLen) {
      // Jika satu kalimat saja sudah lebih dari maxLen, pecah berdasarkan kata
      const words = trimmed.split(/\s+/);
      for (const rawWord of words) {
        // Kata tunggal lebih panjang dari batas: potong per code point.
        const pieces = [];
        let piece = '';
        for (const ch of rawWord) {
          if ((piece + ch).length > maxLen) { pieces.push(piece); piece = ch; }
          else piece += ch;
        }
        if (piece) pieces.push(piece);
        for (const word of pieces) {
        if ((currentChunk + ' ' + word).trim().length > maxLen) {
          if (currentChunk.trim()) chunks.push(currentChunk.trim());
          currentChunk = word;
        } else {
          currentChunk = (currentChunk + ' ' + word).trim();
        }
        }
      }
    } else if ((currentChunk + ' ' + trimmed).trim().length > maxLen) {
      if (currentChunk.trim()) chunks.push(currentChunk.trim());
      currentChunk = trimmed;
    } else {
      currentChunk = (currentChunk + ' ' + trimmed).trim();
    }
  }

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

/**
 * Download satu potongan audio MP3 dari Google Translate TTS (Bahasa Indonesia)
 */
function fetchTtsChunk(chunkText, lang = 'id') {
  return new Promise((resolve, reject) => {
    const safeLang = TTS_LANGS.has(String(lang).toLowerCase()) ? String(lang).toLowerCase() : 'id';
    // Teks TIDAK di URL (audit 15): POST body form, URL hanya parameter tetap.
    const body = new URLSearchParams({ ie: 'UTF-8', q: chunkText, tl: safeLang, client: 'tw-ob' }).toString();
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const req = https.request({
      hostname: 'translate.google.com', path: '/translate_tts', method: 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 10000
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume(); // drain agar socket tidak menggantung
        return done(reject, new Error(`TTS gagal dengan status HTTP ${res.statusCode}`));
      }
      const data = [];
      let bytes = 0;
      res.on('data', d => {
        bytes += d.length;
        if (bytes > TTS_LIMITS.maxChunkBytes) {
          req.destroy();
          done(reject, new Error('Audio TTS melebihi batas per potongan'));
          return;
        }
        data.push(d);
      });
      res.on('end', () => done(resolve, Buffer.concat(data)));
      res.on('error', e => done(reject, e));
    });
    req.on('error', e => done(reject, e));
    req.on('timeout', () => { req.destroy(); done(reject, new Error('TTS timeout setelah 10 detik')); });
    req.end(body);
  });
}

/**
 * Generate audio MP3 utuh dari teks bahasa Indonesia
 */
async function generateIndonesianSpeech(text) {
  const clean = cleanTextForSpeech(String(text || '').slice(0, TTS_LIMITS.maxText * 2))
    .slice(0, TTS_LIMITS.maxText);
  if (!clean) return null;

  // Cek cache
  const cacheKey = clean.toLowerCase();
  if (ttsCache.has(cacheKey)) {
    const hit = ttsCache.get(cacheKey);
    ttsCache.delete(cacheKey); ttsCache.set(cacheKey, hit); // LRU
    return hit;
  }

  const chunks = splitTextIntoChunks(clean, 175).slice(0, TTS_LIMITS.maxChunks);
  if (chunks.length === 0) return null;

  try {
    const bufferList = [];
    let totalBytes = 0;
    for (const chunk of chunks) {
      const buf = await fetchTtsChunk(chunk, 'id');
      totalBytes += buf.length;
      if (totalBytes > TTS_LIMITS.maxTotalBytes) throw new Error('Audio TTS melebihi batas total');
      bufferList.push(buf);
    }

    const combinedBuffer = Buffer.concat(bufferList);

    cachePut(cacheKey, combinedBuffer);

    return combinedBuffer;
  } catch (err) {
    logger.error(`[VoiceTTS] Gagal generate suara: ${err.message}`);
    throw err;
  }
}

module.exports = {
  TTS_LIMITS, cleanTextForSpeech,
  splitTextIntoChunks,
  generateIndonesianSpeech
};
