'use strict';
/**
 * Status jaringan publik (portal pelanggan) yang jujur.
 *
 * Dulu status publik murni pilihan manual admin di settings
 * (portal_network_status, bawaan "normal"), sehingga publik membaca
 * "Semua Layanan Jaringan Normal" padahal NOC DEGRADED, ACS offline,
 * dan ada AP voucher offline. Sekarang:
 *  - Pengumuman manual maintenance/issue admin tetap menang.
 *  - Pilihan manual "normal" TIDAK menimpa bukti live yang segar:
 *    NOC offline/berperingatan, ACS terkonfigurasi tapi tidak
 *    terjangkau/sebagian/basi, RX tidak terbaca sama sekali, ONT
 *    online <90%, atau AP voucher terverifikasi ada yang offline
 *    -> publik membaca kendala sebagian (tanpa nama/angka/IP detail).
 *  - Tanpa bukti live yang segar (snapshot belum ada / umur data
 *    melewati batas), publik tidak diklaim normal: status
 *    "belum dapat dipastikan".
 * Fungsi murni; pemanggil menyerahkan snapshot cache NOC (tanpa probe
 * baru dari pengunjung publik) agar halaman login tetap ringan dan
 * tidak bisa dipakai memicu beban ke MikroTik/ACS.
 */

const DEFAULT_MAX_AGE_MS = 6 * 60 * 1000; // sampler NOC penuh tiap <=5 menit

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Umur bukti live termuda yang relevan; null bila tidak ada cap waktu. */
function snapshotAgeMs(noc, now) {
  if (!noc || typeof noc !== 'object') return null;
  const stamps = [num(noc.timestamp)];
  const acs = noc.acs || {};
  stamps.push(num(acs.lastSuccessAt), num(acs.lastUpdated));
  const valid = stamps.filter(t => t !== null && t > 0);
  if (!valid.length) return null;
  // Bukti dianggap segar hanya bila snapshot NOC-nya sendiri segar;
  // cap ACS lama di dalam snapshot baru tetap dinilai terpisah di bawah.
  const base = num(noc.timestamp) || Math.max(...valid);
  return Math.max(0, now - base);
}

function liveDegradation(noc, now, maxAgeMs) {
  const reasons = [];
  if (!noc || typeof noc !== 'object') return reasons;
  if (noc.offline) reasons.push('noc-offline');
  if (noc.warning) reasons.push('noc-warning');
  const acs = noc.acs || {};
  if (acs.configured && !acs.pending) {
    if (!acs.available) reasons.push('acs-offline');
    else if (acs.partial) reasons.push('acs-partial');
    const acsStamp = num(acs.lastSuccessAt) || num(acs.lastUpdated);
    if (acs.available && acsStamp && now - acsStamp > maxAgeMs) reasons.push('acs-stale');
    if (acs.stale) reasons.push('acs-stale');
    const total = num(acs.total);
    const online = num(acs.online);
    if (total !== null && total > 0) {
      if (num(acs.rxKnown) === 0) reasons.push('rx-unread');
      if (online !== null && online / total < 0.9) reasons.push('ont-many-offline');
    }
  }
  const ap = (noc.clients && noc.clients.apVoucher) || noc.apVoucher || {};
  if (ap.available && num(ap.offline) !== null && num(ap.offline) > 0) {
    reasons.push('ap-offline');
  }
  return [...new Set(reasons)];
}

/**
 * @param {object} input
 * @param {string} [input.manualStatus] portal_network_status: normal|maintenance|issue
 * @param {string} [input.manualText] portal_network_status_text (teks kustom admin)
 * @param {object|null} [input.noc] snapshot cache NOC terakhir (boleh null)
 * @param {number} [input.now]
 * @param {number} [input.maxAgeMs]
 * @returns {{status:string,pillClass:string,text:string,source:string,
 *            degraded:boolean,reasons:string[],ageMs:number|null}}
 * Teks hasil tidak pernah memuat nama pelanggan/AP, username secret,
 * IP, jumlah perangkat, atau nama server internal.
 */
function derivePublicNetworkStatus(input = {}) {
  const now = num(input.now) || Date.now();
  const maxAgeMs = num(input.maxAgeMs) || DEFAULT_MAX_AGE_MS;
  const manual = String(input.manualStatus || 'normal').trim().toLowerCase();
  const manualText = String(input.manualText || '').trim();
  const noc = input.noc || null;
  const ageMs = snapshotAgeMs(noc, now);
  const fresh = ageMs !== null && ageMs <= maxAgeMs;
  const reasons = fresh ? liveDegradation(noc, now, maxAgeMs) : [];

  if (manual === 'maintenance') {
    return {
      status: 'maintenance', pillClass: 'warn',
      text: manualText || 'Pemeliharaan Jaringan Terjadwal',
      source: 'manual', degraded: true, reasons, ageMs
    };
  }
  if (manual === 'issue') {
    return {
      status: 'issue', pillClass: 'bad',
      text: manualText || 'Sedang Ada Kendala Teknis',
      source: 'manual', degraded: true, reasons, ageMs
    };
  }
  // manual normal / kosong: bukti live segar yang degraded menang atas
  // teks kustom "normal" lama, supaya publik tidak dibohongi.
  if (fresh && reasons.length) {
    return {
      status: 'issue', pillClass: 'warn',
      text: 'Sebagian layanan sedang mengalami kendala, tim kami sedang menangani',
      source: 'live', degraded: true, reasons, ageMs
    };
  }
  if (!fresh) {
    return {
      status: 'unknown', pillClass: 'warn',
      text: 'Status jaringan belum dapat dipastikan saat ini',
      source: noc ? 'stale' : 'none', degraded: false, reasons, ageMs
    };
  }
  return {
    status: 'normal', pillClass: 'ok',
    text: manualText || 'Semua Layanan Jaringan Normal',
    source: 'live', degraded: false, reasons, ageMs
  };
}

module.exports = { derivePublicNetworkStatus, liveDegradation, snapshotAgeMs, DEFAULT_MAX_AGE_MS };
