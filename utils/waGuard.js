'use strict';
/**
 * Penjaga anti-spam WhatsApp GobesNet (anti banned).
 *
 * Semua kiriman WA (Baileys/Fonnte/Meta) wajib lewat sini:
 * - Antrean serial: satu kiriman selesai dulu, jeda antar pesan
 *   (otomatis 4-6 detik, balasan/manual/bukti bayar 1,5 detik).
 * - Dedupe: pesan identik ke nomor sama dalam 10 menit ditahan.
 * - Batas per nomor & global untuk kiriman otomatis.
 * - Jam tenang 21.00-06.00 WIB: broadcast/briefing/notifikasi
 *   otomatis ditahan (alert keamanan & bukti bayar tetap jalan).
 * - Pause darurat: app setting `wa_guard_paused` = 1 menghentikan
 *   semua kiriman otomatis/broadcast/briefing (balasan bot, kirim
 *   manual admin, dan bukti pembayaran tetap jalan).
 * - Pemutus arus: >30 kiriman otomatis dalam 10 menit = otomatis
 *   dijeda 30 menit (indikasi spam/loop), dicatat di log.
 *
 * Kategori (options.category):
 *   reply | manual | payment  -> ringan, tidak kena jam tenang/pause
 *   alert                     -> kena dedupe/batas, lolos jam tenang
 *   broadcast | briefing | notification (bawaan) -> penuh dijaga
 */
const crypto = require('crypto');

let logger = console;
try { logger = require('../config/logger').logger || console; } catch (_) {}

function setting(key, fallback) {
  try {
    const { getSetting } = require('../config/settingsManager');
    const v = getSetting(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch (_) { return fallback; }
}
function appSetting(key, fallback) {
  try {
    const db = require('../config/database');
    const v = db.getAppSetting(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch (_) { return fallback; }
}
function truthy(v) { return v === true || v === 1 || v === '1' || v === 'true'; }

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}

const LIGHT = new Set(['reply', 'manual', 'payment']);
const QUIET_BLOCKED = new Set(['broadcast', 'briefing', 'notification']);

const state = {
  chain: Promise.resolve(),
  lastSentAt: 0,
  dedupe: new Map(),       // phone|hash -> ts
  perPhone: new Map(),     // phone -> [ts,...] otomatis
  globalAuto: [],          // [ts,...] otomatis
  pausedUntil: 0,          // pemutus arus
  stats: { sent: 0, held: 0 }
};

function prune(list, cutoff) {
  let i = 0;
  while (i < list.length && list[i] < cutoff) i++;
  if (i) list.splice(0, i);
  return list;
}

function jakartaHour(now = new Date()) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', {
      timeZone: setting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta',
      hour: '2-digit', hour12: false
    }).format(now)) % 24;
  } catch (_) { return now.getHours(); }
}

function isQuietHours(now = new Date()) {
  if (truthy(setting('wa_guard_quiet_disabled', false))) return false;
  const start = Number(setting('wa_guard_quiet_start', 21));
  const end = Number(setting('wa_guard_quiet_end', 6));
  const h = jakartaHour(now);
  if (start === end) return false;
  return start > end ? (h >= start || h < end) : (h >= start && h < end);
}

function isPaused() {
  if (truthy(appSetting('wa_guard_paused', 0))) return 'pause darurat aktif di Pengaturan WhatsApp';
  if (truthy(setting('wa_send_paused', false))) return 'wa_send_paused aktif';
  if (Date.now() < state.pausedUntil) {
    return `pemutus arus anti-spam sampai ${new Date(state.pausedUntil).toLocaleTimeString('id-ID')}`;
  }
  return null;
}

/** Alasan kiriman otomatis harus ditahan sekarang, atau null bila boleh. */
function holdReason(category) {
  const cat = String(category || 'notification');
  if (LIGHT.has(cat)) return null;
  const paused = isPaused();
  if (paused) return paused;
  if (QUIET_BLOCKED.has(cat) && isQuietHours()) return 'jam tenang 21.00-06.00 WIB';
  return null;
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 24);
}

/**
 * Jalankan fn() (pengiriman asli) lewat penjaga.
 * Mengembalikan hasil fn(), atau false bila ditahan penjaga.
 */
function run({ to, text, category, allowDuplicate } = {}, fn) {
  const cat = String(category || 'notification');
  const phone = normalizePhone(to);
  const job = async () => {
    const now = Date.now();
    const hold = holdReason(cat);
    if (hold) {
      state.stats.held++;
      logger.warn(`[WA-Guard] Ditahan (${cat} -> ${phone}): ${hold}`);
      return false;
    }
    if (!LIGHT.has(cat) && !allowDuplicate) {
      const key = `${phone}|${hashText(text)}`;
      const last = state.dedupe.get(key) || 0;
      if (now - last < 10 * 60 * 1000) {
        state.stats.held++;
        logger.warn(`[WA-Guard] Dedupe: pesan identik ke ${phone} ditahan (10 menit).`);
        return false;
      }
      state.dedupe.set(key, now);
      if (state.dedupe.size > 2000) {
        for (const [k, v] of state.dedupe) if (now - v > 10 * 60 * 1000) state.dedupe.delete(k);
      }
    }
    if (!LIGHT.has(cat)) {
      const hourAgo = now - 3600 * 1000;
      const mine = prune(state.perPhone.get(phone) || [], hourAgo);
      state.perPhone.set(phone, mine);
      const perPhoneCap = cat === 'alert' ? 3 : 6;
      if (mine.length >= perPhoneCap) {
        state.stats.held++;
        logger.warn(`[WA-Guard] Batas ${perPhoneCap}/jam ke ${phone} tercapai, ditahan.`);
        return false;
      }
      prune(state.globalAuto, hourAgo);
      if (state.globalAuto.length >= 150) {
        state.stats.held++;
        logger.warn('[WA-Guard] Batas global 150 kiriman otomatis/jam tercapai, ditahan.');
        return false;
      }
      // Pemutus arus: ledakan kiriman otomatis = indikasi loop/spam.
      const burst = state.globalAuto.filter(t => t >= now - 10 * 60 * 1000).length;
      if (burst >= 30 && cat !== 'broadcast') {
        state.pausedUntil = now + 30 * 60 * 1000;
        state.stats.held++;
        logger.error('[WA-Guard] PEMUTUS ARUS: >30 kiriman otomatis/10 menit. Kiriman otomatis dijeda 30 menit agar nomor tidak banned.');
        return false;
      }
    }
    // Jeda antar pesan (serial).
    const gapMs = LIGHT.has(cat)
      ? 1500
      : Math.max(2000, Number(setting('wa_guard_min_gap_ms', 4000)) || 4000) + Math.floor(Math.random() * 2000);
    const wait = state.lastSentAt + gapMs - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const result = await fn();
    state.lastSentAt = Date.now();
    if (result) {
      state.stats.sent++;
      if (!LIGHT.has(cat)) {
        const t = Date.now();
        (state.perPhone.get(phone) || state.perPhone.set(phone, []).get(phone)).push(t);
        state.globalAuto.push(t);
      }
    }
    return result;
  };
  const result = state.chain.then(job, job);
  state.chain = result.then(() => {}, () => {});
  return result;
}

function status() {
  return {
    paused: isPaused(),
    quietHours: isQuietHours(),
    sent: state.stats.sent,
    held: state.stats.held,
    autoLastHour: prune(state.globalAuto, Date.now() - 3600 * 1000).length
  };
}

module.exports = { run, holdReason, isPaused, isQuietHours, normalizePhone, status, _state: state };
