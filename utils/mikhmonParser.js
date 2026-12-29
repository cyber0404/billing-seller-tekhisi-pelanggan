/**
 * Mikhmon On-Login Script Parser (Shared Utility)
 * 
 * Parse metadata harga, validity, dan cost dari on-login script profile hotspot MikroTik.
 * Format yang didukung:
 *   1. Mikhmon standar:  :put (",rem,COST,VALIDITY,PRICE,...");
 *   2. Comma-split lama: ...,rem,COST,VALIDITY,PRICE,...
 * 
 * Digunakan oleh:
 *   - routes/customerPortal.js  (route handler voucher)
 *   - services/voucherCacheWarmer.js (background cache warmer)
 */

'use strict';

/**
 * @param {string} script - Isi field on-login dari hotspot user profile MikroTik
 * @param {{allowZeroPrice?: boolean}} [opts] allowZeroPrice hanya untuk
 *   tampilan/sinkron paket: profile berharga eksplisit Rp0 (mis. 30-Hari
 *   belum diberi harga) tetap terbaca agar tidak hilang dari tabel paket.
 *   Jalur penjualan/generate tetap memakai bawaan (harga wajib > 0).
 * @returns {{ validity: string, price: number, cost: number } | null}
 */
function parseMikhmonOnLogin(script, opts) {
  if (!script) return null;
  const allowZeroPrice = !!(opts && opts.allowZeroPrice);
  // Harga 0 hanya sah bila memang tertulis angka 0, bukan field kosong.
  const priceOk = (price, raw) => price > 0
    || (allowZeroPrice && price === 0 && /\d/.test(String(raw || '')));
  const s = String(script).trim();

  // Format 1: :put (",rem,COST,VALIDITY,PRICE,...)
  // Support ROS6 dan ROS7 (script bisa berbeda struktur)
  // Cari pattern :put (",rem, ... , ... , ...
  // Updated regex untuk support format: :put (",rem,4000,2d,5000,,Disable,");
  const putMatch = s.match(/:\s*put\s*\(\s*[",](?:remc|rem|ntc)[",]?\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^,]+)/i);
  if (putMatch) {
    const cost = String(putMatch[1] || '').trim();
    const validity = String(putMatch[2] || '').trim();
    const priceStr = String(putMatch[3] || '').trim();
    const price = Number(priceStr.replace(/[^\d]/g, '')) || 0;

    if (validity && priceOk(price, priceStr)) {
      return { validity, price, cost: Number(cost.replace(/[^\d]/g, '')) || 0 };
    }
  }

  // Format 2: $HARGA^VALIDITAS (shorthand Mikhmon v2 / custom)
  // Contoh: $5000^1d atau $10000^7d
  const shortMatch = s.match(/\$(\d+)\^([\w]+)/i);
  if (shortMatch) {
    const price = Number(shortMatch[1]) || 0;
    const validity = String(shortMatch[2] || '').trim();
    if (priceOk(price, shortMatch[1]) && validity) {
      return { price, validity, cost: 0 };
    }
  }

  // Format 3: HARGA^VALIDITAS (tanpa dollar, untuk script custom)
  // Contoh: 5000^1d atau 10000^7d dalam on-login
  const bareMatch = s.match(/(?:^|[\s,;])(\d{3,})\^([\d]+[dhwm])/i);
  if (bareMatch) {
    const price = Number(bareMatch[1]) || 0;
    const validity = String(bareMatch[2] || '').trim();
    if (price > 0 && validity) {
      return { price, validity, cost: 0 };
    }
  }

  // Format 4: Fallback split by comma (untuk format lama)
  const parts = s.split(',').map(p => String(p).trim());
  let remIdx = -1;
  for (let i = 0; i < parts.length; i++) {
    const norm = String(parts[i] || '').toLowerCase().replace(/[^a-z]/g, '');
    if (norm === 'rem' || norm === 'remc' || norm === 'ntc') {
      remIdx = i;
      break;
    }
  }

  if (remIdx >= 0 && remIdx + 3 < parts.length) {
    const cost = String(parts[remIdx + 1] || '').trim();
    const validity = String(parts[remIdx + 2] || '').trim();
    const priceStr = String(parts[remIdx + 3] || '').trim();
    const price = Number(priceStr.replace(/[^\d]/g, '')) || 0;

    if (validity && priceOk(price, priceStr)) {
      return { validity, price, cost: Number(cost.replace(/[^\d]/g, '')) || 0 };
    }
  }

  return null;
}

/**
 * Formatter durasi voucher SATU-SATUNYA untuk semua tampilan (Paket Voucher,
 * Manajemen MikroTik, riwayat transaksi, cetak voucher). Nilai validity mentah
 * tidak diubah — hanya labelnya yang dibuat jujur & sebanding:
 *   '4w'    -> '28 hari (4w)'      (bukan dibaca seolah 4 hari/7 hari)
 *   '4w2d'  -> '30 hari (4w2d)'
 *   '7d'    -> '7 hari (7d)'
 *   '12h'   -> '12 jam (12h)'
 *   '1d12h' -> '1 hari 12 jam (1d12h)'
 * Format MikroTik majemuk (w/d/h/m/s, mis. '1w2d03:04:05') dan kata
 * Indonesia ('7 hari', '12 jam') didukung. Nilai tak dikenal dikembalikan
 * apa adanya agar tidak mengarang durasi.
 *
 * @param {string} validity
 * @param {{withRaw?: boolean}} [opts] withRaw=false untuk cetak voucher (sempit)
 * @returns {string}
 */
function parseVoucherValiditySeconds(validity) {
  const raw = String(validity == null ? '' : validity).trim().toLowerCase();
  if (!raw) return null;
  // Normalisasi kata Indonesia ke token MikroTik.
  const s = raw
    .replace(/(\d+)\s*minggu/g, '$1w')
    .replace(/(\d+)\s*hari/g, '$1d')
    .replace(/(\d+)\s*jam/g, '$1h')
    .replace(/(\d+)\s*menit/g, '$1m')
    .replace(/(\d+)\s*detik/g, '$1s')
    .replace(/\s+/g, '');
  const unitSec = { w: 7 * 86400, d: 86400, h: 3600, m: 60, s: 1 };
  let rest = s;
  let total = 0;
  let matched = false;
  let m;
  while ((m = rest.match(/^(\d+)([wdhms])/))) {
    total += Number(m[1]) * unitSec[m[2]];
    rest = rest.slice(m[0].length);
    matched = true;
  }
  // Sisa format jam MikroTik HH:MM:SS (mis. '4w2d00:00:00' atau '00:30:00').
  if (rest) {
    const clock = rest.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
    if (!clock) return null;
    total += Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
    matched = true;
  }
  return matched ? total : null;
}

function formatVoucherValidity(validity, opts) {
  const raw = String(validity == null ? '' : validity).trim();
  if (!raw) return '-';
  const total = parseVoucherValiditySeconds(raw);
  if (total == null) return raw; // tak dikenal: tampil apa adanya, jangan dikarang
  if (total === 0) return '0 detik' + (opts && opts.withRaw === false ? '' : ` (${raw})`);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [];
  if (days) parts.push(`${days} hari`);
  if (hours) parts.push(`${hours} jam`);
  if (minutes) parts.push(`${minutes} menit`);
  if (seconds) parts.push(`${seconds} detik`);
  const label = parts.join(' ');
  if (opts && opts.withRaw === false) return label;
  // Hindari dobel bila nilai mentah sudah berupa label yang sama ('7 hari').
  return label.toLowerCase() === raw.toLowerCase() ? label : `${label} (${raw})`;
}

/** Deteksi nama paket yang menjanjikan durasi beda dari validity nyata,
 *  mis. '30-Hari' berdurasi '4w' (=28 hari). Hanya peringatan tampilan;
 *  nama/durasi tidak diubah otomatis (keputusan pemilik di MikroTik). */
function voucherNameDurationMismatch(profileName, validity) {
  const name = String(profileName || '');
  const m = name.match(/(\d+)\s*-?\s*(minggu|hari|jam|menit)\b/i);
  if (!m) return null;
  const unitSec = { minggu: 7 * 86400, hari: 86400, jam: 3600, menit: 60 };
  const expectedSeconds = Number(m[1]) * unitSec[m[2].toLowerCase()];
  const actualSeconds = parseVoucherValiditySeconds(validity);
  if (!(expectedSeconds > 0) || !(actualSeconds > 0) || expectedSeconds === actualSeconds) return null;
  return {
    expectedSeconds, actualSeconds,
    expectedLabel: formatVoucherValidity(m[1] + ({ minggu: 'w', hari: 'd', jam: 'h', menit: 'm' })[m[2].toLowerCase()], { withRaw: false }),
    actualLabel: formatVoucherValidity(validity),
  };
}

/** Label masa aktif di samping nama paket, tanpa pengulangan:
 *  nama '7-Jam' + validity '7h' cukup tampil '7-Jam' saja (bukan
 *  '7-Jam (7 jam (7h))'); nama tanpa durasi ('Reguler' + '7h')
 *  tampil '7 jam' tanpa token mentah. Nama ≠ durasi tetap
 *  ditampilkan apa adanya agar peringatan mismatch terbaca. */
function voucherValidityLabelForProfile(profileName, validity) {
  const raw = String(validity == null ? '' : validity).trim();
  if (!raw) return '';
  const name = String(profileName || '');
  const m = name.match(/(\d+)\s*-?\s*(minggu|hari|jam|menit)\b/i);
  if (m) {
    const unitSec = { minggu: 7 * 86400, hari: 86400, jam: 3600, menit: 60 };
    const nameSeconds = Number(m[1]) * unitSec[m[2].toLowerCase()];
    if (nameSeconds > 0 && nameSeconds === parseVoucherValiditySeconds(raw)) return '';
  }
  return formatVoucherValidity(raw, { withRaw: false });
}

/** Label peringatan siap tampil, mis. paket '7-Hari' berdurasi '4w':
 *  'Nama paket menjanjikan 7 hari, masa aktif nyata 28 hari (4w)'.
 *  Null bila nama dan durasi cocok / tidak bisa dinilai. */
function voucherMismatchLabel(profileName, validity) {
  const mismatch = voucherNameDurationMismatch(profileName, validity);
  if (!mismatch) return null;
  return `Nama paket menjanjikan ${mismatch.expectedLabel}, masa aktif nyata ${mismatch.actualLabel}`;
}

/**
 * Metadata efektif SATU SUMBER untuk tampilan dan generate voucher.
 * MikroTik (on-login Mikhmon) adalah bukti yang sedang berlaku;
 * Paket Voucher router+profile yang sama adalah cadangan resmi bila
 * on-login tidak terbaca/parsial pada bacaan sesaat. Dengan begitu
 * profil yang tampil 7-Jam Rp2.500 • 7h tidak ditolak generate hanya
 * karena satu bacaan MikroTik kehilangan metadata. Konflik tetap
 * dilaporkan, harga/durasi tidak diubah diam-diam.
 */
function resolveVoucherProfileMetadata(profile, packageRow) {
  const mikrotik = parseMikhmonOnLogin(
    profile && (profile.onLogin || profile['on-login'] || ''),
    { allowZeroPrice: true });
  const pkgPrice = Math.floor(Number(packageRow && packageRow.price) || 0);
  const pkgValidity = String((packageRow && packageRow.validity) || '').trim();
  const pkg = (pkgPrice > 0 && parseVoucherValiditySeconds(pkgValidity) > 0)
    ? { price: pkgPrice, validity: pkgValidity } : null;
  const mikrotikPrice = mikrotik ? Math.floor(Number(mikrotik.price) || 0) : 0;
  const mikrotikValidity = mikrotik ? String(mikrotik.validity || '').trim() : '';
  const mikrotikValid = mikrotikPrice > 0
    && parseVoucherValiditySeconds(mikrotikValidity) > 0;
  if (mikrotikValid) {
    return {
      price: mikrotikPrice, validity: mikrotikValidity,
      cost: Number(mikrotik.cost || 0) || 0, source: 'mikrotik',
      mikrotik: { price: mikrotikPrice, validity: mikrotikValidity },
      package: pkg,
      price_conflict: !!(pkg && pkg.price !== mikrotikPrice),
      validity_conflict: !!(pkg && pkg.validity !== mikrotikValidity)
    };
  }
  if (pkg) {
    // Lengkapi hanya field MikroTik yang memang sah; sisanya dari
    // Paket Voucher yang sama, bukan menebak dari nama profil.
    const validity = parseVoucherValiditySeconds(mikrotikValidity) > 0
      ? mikrotikValidity : pkg.validity;
    const price = mikrotikPrice > 0 ? mikrotikPrice : pkg.price;
    return {
      price, validity, cost: Number((mikrotik && mikrotik.cost) || 0) || 0,
      source: (price === pkg.price && validity === pkg.validity)
        ? 'paket' : 'mikrotik+paket',
      mikrotik: mikrotik ? { price: mikrotikPrice, validity: mikrotikValidity } : null,
      package: pkg,
      price_conflict: mikrotikPrice > 0 && pkg.price !== mikrotikPrice,
      validity_conflict: !!(mikrotikValidity && pkg.validity !== mikrotikValidity)
    };
  }
  return null;
}

/**
 * Validasi validity SEBELUM dibakar ke script on-login Mikhmon
 * (meta remc + interval scheduler). Diterima: majemuk MikroTik
 * '1d12h'/'4w2d'/'7h', jam '12:00:00', dan kata Indonesia
 * ('7 hari' dinormalisasi '7d'). Ditolak: kosong, nol ('0','0d',
 * '0h0m'), format salah ('1x','d1','1','1.5d'), dan karakter
 * suntik (kutip, $, ;, spasi di tengah token). Hasil normalisasi
 * yang dibakar, bukan teks mentah admin.
 */
function validateVoucherValidity(validity) {
  const raw = String(validity == null ? '' : validity).trim().toLowerCase();
  if (!raw) return { ok: false, error: 'Durasi voucher wajib diisi (mis. 7h, 1d, 1d12h, 4w2d).' };
  const normalized = raw
    .replace(/(\d+)\s*minggu/g, '$1w')
    .replace(/(\d+)\s*hari/g, '$1d')
    .replace(/(\d+)\s*jam/g, '$1h')
    .replace(/(\d+)\s*menit/g, '$1m')
    .replace(/(\d+)\s*detik/g, '$1s')
    .replace(/\s+/g, '');
  const clock = normalized.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (clock) {
    if (Number(clock[2]) > 59 || Number(clock[3]) > 59) {
      return { ok: false, error: `Durasi "${raw}" tidak sah: menit/detik jam harus di bawah 60.` };
    }
    const seconds = parseVoucherValiditySeconds(normalized);
    if (!(seconds > 0)) return { ok: false, error: 'Durasi voucher tidak boleh nol.' };
    return { ok: true, validity: normalized, seconds };
  }
  if (!/^(\d+[wdhms])+$/.test(normalized)) {
    return { ok: false, error: `Durasi "${raw}" tidak sah. Pakai format MikroTik mis. 7h, 1d, 1d12h, 4w2d.` };
  }
  const seconds = parseVoucherValiditySeconds(normalized);
  if (!(seconds > 0)) return { ok: false, error: 'Durasi voucher tidak boleh nol.' };
  return { ok: true, validity: normalized, seconds };
}

/**
 * Validasi nama profil SEBELUM dibakar ke script on-login: nama
 * masuk ke comment="Monitor Profile <nama>" dan nama record
 * "...-|-<nama>-|-...", jadi kutip/backslash/$/; dan pemisah
 * record "-|-" ditolak agar script/record omzet tidak rusak.
 */
function validateVoucherProfileName(name) {
  const trimmed = String(name == null ? '' : name).trim();
  if (!trimmed) return { ok: false, error: 'Nama profil wajib diisi.' };
  if (/["'`$\\;]/.test(trimmed) || trimmed.includes('-|-') || /[\r\n]/.test(trimmed)) {
    return { ok: false, error: 'Nama profil tidak boleh mengandung kutip, $, ;, backslash, atau "-|-" karena nama dibakar ke script Mikhmon.' };
  }
  return { ok: true, name: trimmed };
}

/** Script on-login hasil template fondasi Billing sendiri (remc +
 *  record comment=mikhmon owner bulan/tahun + scheduler per-user).
 *  Hanya script seperti ini yang boleh ditimpa diam-diam saat
 *  harga/durasi diedit; script asli non-template (termasuk mode
 *  ntc/rem buatan Mikhmon/manual) wajib konfirmasi eksplisit. */
function isMikhmonTemplateOnLogin(script) {
  const s = String(script || '');
  return s.includes(',remc,')
    && s.includes('comment=mikhmon owner=($mon.$yr)')
    && s.includes('/system scheduler add name="$user"')
    && s.includes('Monitor Profile ');
}

/** Fondasi Mikhmon terbaca: meta mode rem/remc/ntc harga eksplisit
 *  (Rp0 sah) + validity sah. Script kosong/custom tanpa meta =
 *  profil lahir tanpa scheduler masa habis + record omzet. */
function hasMikhmonFoundation(script) {
  const meta = parseMikhmonOnLogin(script, { allowZeroPrice: true });
  return !!(meta && validateVoucherValidity(meta.validity).ok);
}

/** Penjaga fondasi di SERVER (bukan hanya browser): profil hotspot
 *  baru wajib fondasi Mikhmon; edit tidak boleh menghapus fondasi
 *  yang sudah ada, dan menimpa on-login asli non-template wajib
 *  konfirmasi eksplisit. Profil lama tanpa fondasi yang diedit
 *  tanpa menyentuh on-login tidak dipaksa berubah (keputusan
 *  harga/durasi tetap di admin lewat form). */
function guardHotspotProfileFoundation({ isNew, script, originalScript, overwriteConfirmed } = {}) {
  const next = String(script || '').trim();
  const orig = String(originalScript || '').trim();
  if (isNew) {
    if (!hasMikhmonFoundation(next)) return { ok: false, status: 400,
      error: 'Profil hotspot baru wajib fondasi Mikhmon (on-login rem/remc/ntc + harga + durasi). Isi Harga/Durasi di form agar script fondasi dibuat; profil tanpa fondasi tidak disimpan.' };
    return { ok: true };
  }
  if (!next || next === orig) return { ok: true };
  if (hasMikhmonFoundation(orig) && !hasMikhmonFoundation(next)) return { ok: false, status: 400,
    error: 'On-login baru menghapus fondasi Mikhmon profil ini (masa habis + record omzet). Simpan ditolak; pakai template fondasi atau pertahankan script lama.' };
  if (orig && !isMikhmonTemplateOnLogin(orig) && !overwriteConfirmed) return { ok: false, status: 409,
    error: 'On-login lama profil ini bukan template Billing dan akan ditimpa. Salin cadangan script asli, centang konfirmasi di form, lalu simpan lagi.' };
  return { ok: true };
}

module.exports = { hasMikhmonFoundation, guardHotspotProfileFoundation, parseMikhmonOnLogin, resolveVoucherProfileMetadata, parseVoucherValiditySeconds, formatVoucherValidity, voucherValidityLabelForProfile, voucherNameDurationMismatch, voucherMismatchLabel, validateVoucherValidity, validateVoucherProfileName, isMikhmonTemplateOnLogin };
