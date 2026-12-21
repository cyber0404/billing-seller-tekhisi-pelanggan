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
 *    MikroTik PPPoE/Voucher tidak terhubung, ONT online <90%
 *    (ACS terbaca), atau AP voucher terverifikasi ada yang offline
 *    -> publik membaca kendala sebagian (tanpa nama/angka/IP detail).
 *  - ACS offline/sebagian/basi atau RX belum terbaca SENDIRIAN bukan
 *    gangguan layanan pelanggan: bila MikroTik terbukti online,
 *    publik tetap normal (ACS hanya pemantauan modem, urusan internal
 *    NOC). Peringatan internal lain (interface, kapasitas, uplink
 *    belum pasti) juga tidak membuat publik "belum pasti".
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

function mikrotikOnline(noc) {
  if (!noc || noc.offline) return false;
  const clients = noc.clients || {};
  const checks = [];
  for (const key of ['pppoe', 'hotspot', 'voucher']) {
    const c = clients[key];
    if (c && c.configured) checks.push(c.connected === true);
  }
  const hw = noc.hardware || {};
  for (const key of ['pppoe', 'voucher']) {
    const h = hw[key];
    if (h && h.configured) checks.push(h.connected === true);
  }
  // Bukti online eksplisit: minimal satu MikroTik terkonfigurasi
  // terhubung dan tidak ada yang terkonfigurasi tapi putus.
  if (checks.length) return checks.some(Boolean) && checks.every(Boolean);
  return noc.ok === true || noc.offline === false;
}

function liveDegradation(noc, now, maxAgeMs) {
  const reasons = [];
  if (!noc || typeof noc !== 'object') return reasons;
  if (noc.offline) reasons.push('noc-offline');
  const clients = noc.clients || {};
  for (const key of ['pppoe', 'hotspot']) {
    const c = clients[key];
    if (c && c.configured && c.connected === false) {
      reasons.push(key === 'pppoe' ? 'pppoe-router-offline' : 'voucher-router-offline');
    }
  }
  // Warning NOC hanya menurunkan status publik bila isinya router
  // belum terhubung/terkonfigurasi. Warning ACS/interface/kapasitas/
  // uplink adalah urusan internal, bukan kendala layanan publik.
  if (!reasons.length && noc.warning &&
      /MikroTik[^•]*(belum terhubung|belum terkonfigurasi)/.test(String(noc.warning)) &&
      !mikrotikOnline(noc)) {
    reasons.push('noc-warning');
  }
  const acs = noc.acs || {};
  if (acs.configured && !acs.pending && acs.available && !acs.stale) {
    const total = num(acs.total);
    const online = num(acs.online);
    const acsStamp = num(acs.lastSuccessAt) || num(acs.lastUpdated);
    const acsFresh = !acsStamp || now - acsStamp <= maxAgeMs;
    if (acsFresh && total !== null && total > 0 &&
        online !== null && online / total < 0.9) {
      reasons.push('ont-many-offline');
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

module.exports = { derivePublicNetworkStatus, liveDegradation, mikrotikOnline, snapshotAgeMs, DEFAULT_MAX_AGE_MS };
