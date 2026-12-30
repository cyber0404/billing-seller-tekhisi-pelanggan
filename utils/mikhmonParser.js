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

/**
 * Fondasi Mikhmon dinilai dari BADAN script, bukan meta saja.
 * Meta harga/durasi (termasuk shorthand $harga^durasi atau meta
 * yang hanya ditulis di :log/komentar) tidak membuat voucher
 * kedaluwarsa dan tidak mencatat omzet, jadi tidak boleh lolos
 * sebagai fondasi profil baru.
 *
 * Mode Mikhmon asli dan fondasinya:
 *   rem  (Remove)          : meta + scheduler monitor per-user
 *                            yang menghapus user saat masa habis.
 *                            Tanpa record memang sah.
 *   remc (Remove & Record) : rem + record /system script add
 *                            comment=mikhmon owner bulan+tahun.
 *   ntc  (Notice)          : meta + scheduler monitor yang
 *                            mengunci user (limit-uptime kecil /
 *                            disabled) saat masa habis. Tanpa
 *                            record memang sah.
 *   ntfc (Notice & Record) : ntc + record seperti remc.
 * Jadi "fondasi masa habis" (meta + scheduler) dibedakan dari
 * "record": rem/ntc tidak dipaksa punya record, tetapi remc/ntfc
 * yang mengaku mencatat wajib benar-benar punya badan record.
 *
 * Bentuk asli Mikhmon lama diterima apa adanya: singkatan
 * /sys sch add, owner="$month$year", scheduler tanpa comment
 * "Monitor Profile" (itu tambahan template Billing), harga
 * kosong pada meta ntc/ntfc lama. Profil lama yang diedit tanpa
 * menyentuh on-login tidak dinilai ulang di sini (lihat guard).
 */

/** Buang komentar # dan perintah :log di luar string: teks di
 *  sana tidak pernah dieksekusi sebagai fondasi. Scanner kecil
 *  sadar string agar # / :log di dalam kutip tidak ikut dibuang. */
function stripRouterOsNoise(script) {
  const s = String(script || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      // Salin string utuh (termasuk escape) apa adanya.
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '"') { j++; break; }
        j++;
      }
      out += s.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '#') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (s.startsWith(':log', i) && /[\s]/.test(s[i + 4] || ' ')) {
      // Lewati sampai ';' di luar string (atau akhir script).
      let j = i + 4;
      while (j < s.length) {
        if (s[j] === '"') {
          j++;
          while (j < s.length) {
            if (s[j] === '\\') { j += 2; continue; }
            if (s[j] === '"') { j++; break; }
            j++;
          }
          continue;
        }
        if (s[j] === ';') { j++; break; }
        j++;
      }
      out += ';';
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Siapkan badan script untuk diperiksa: isi on-event scheduler
 *  dikeluarkan ke daftar events (diganti penanda), string lain
 *  dikosongkan jadi "X"/"" agar badan palsu di dalam string
 *  (mis. :local x "/system scheduler add ...") tidak terbaca
 *  sebagai perintah, sementara token penting di dalam kutip
 *  (name="$user", comment="mikhmon") dipertahankan bentuknya. */
function prepareFoundationBody(cleaned) {
  const events = [];
  let s = cleaned.replace(
    /on-event\s*=\s*"((?:\\.|[^"\\])*)"/gi,
    (m, inner) => {
      events.push(String(inner).replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
      return `on-event=__EVENT${events.length - 1}__`;
    });
  s = s.replace(/name\s*=\s*"\$user"/gi, 'name=$user');
  s = s.replace(/comment\s*=\s*"mikhmon"/gi, 'comment=mikhmon');
  // Nama record Mikhmon tanggal-|-jam-|-kode-|-... ditandai
  // sebelum string dikosongkan agar pemisahnya tidak hilang.
  s = s.replace(/name\s*=\s*\(?\s*"[^"]*-\|-[^"]*"/gi, 'name=RECORDNAME');
  s = s.replace(/"((?:\\.|[^"\\])*)"/g,
    (m, inner) => (inner ? '"X"' : '""'));
  return { body: s, events };
}

/** Potongan satu perintah add: dari posisi match sampai ';'
 *  atau '}' pertama (string sudah dikosongkan, jadi ';' di
 *  dalam on-event/nama record tidak memotong di tengah). */
function commandSegment(body, index) {
  const rest = body.slice(index);
  const end = rest.search(/[;}]/);
  return end >= 0 ? rest.slice(0, end) : rest;
}

function hasSchedulerMonitor(body, events) {
  const re = /\/(?:system|sys)\s+(?:scheduler|sche|sch)\s+add\b/gi;
  let m;
  while ((m = re.exec(body))) {
    const seg = commandSegment(body, m.index);
    // Monitor per-user: nama scheduler = kode voucher ($user),
    // interval masa aktif terisi, dan tidak dilahirkan disabled.
    if (!/\bname\s*=\s*\$user\b/i.test(seg)) continue;
    if (!/\binterval\s*=\s*("[^"]+"|\$[\w-]+|[\w:]+)/i.test(seg)
        || /\binterval\s*=\s*""/i.test(seg)) continue;
    if (/\bdisabled\s*=\s*(yes|true)\b/i.test(seg)) continue;
    // Aksi masa habis di on-event: user dihapus (rem/remc) atau
    // dikunci (ntc/ntfc: limit-uptime kecil / disabled). Hanya
    // memutus sesi aktif tidak cukup: user masih bisa login lagi.
    let eventText = '';
    const ev = seg.match(/on-event\s*=\s*__EVENT(\d+)__/i);
    if (ev) eventText = events[Number(ev[1])] || '';
    else if (/\bon-event\s*=/.test(seg)) eventText = seg;
    if (/\/ip\s+hotspot\s+user\s+(?:remove|rem)\b/i.test(eventText)
        || /\/ip\s+hotspot\s+user\s+set\b[^;]*\blimit-uptime\s*=/i.test(eventText)
        || /\/ip\s+hotspot\s+user\s+set\b[^;]*\bdisabled\s*=\s*(yes|true)\b/i.test(eventText)) {
      return true;
    }
  }
  return false;
}

function hasRecordOwner(body) {
  const re = /\/(?:system|sys)\s+(?:script|scr)\s+add\b/gi;
  let m;
  while ((m = re.exec(body))) {
    const seg = commandSegment(body, m.index);
    if (!/\bcomment\s*=\s*mikhmon\b/i.test(seg)) continue;
    // Owner bulan+tahun wajib terisi (owner=($mon.$yr) template
    // Billing, owner="$month$year" Mikhmon asli, dsb); owner
    // kosong/absen membuat record tidak terkelompok omzetnya.
    const owner = seg.match(/\bowner\s*=\s*(\([^)]+\)|"[^"]*"|\$[\w-]+|[\w.-]+)/i);
    if (!owner || owner[1] === '""') continue;
    // Nama record Mikhmon berformat tanggal-|-jam-|-kode-|-...
    // (dibaca pembaca omzet); script add sembarang bukan record.
    if (!/\bname\s*=\s*RECORDNAME\b/.test(seg)
        && !seg.includes('-|-')) continue;
    return true;
  }
  return false;
}

/**
 * Rincian fondasi satu on-login. meta hanya sah dari :put meta
 * Mikhmon di awal script (bentuk asli Mikhmon + template
 * Billing); shorthand/meta di :log/komentar bukan meta fondasi.
 * Harga Rp0 eksplisit sah, harga kosong sah hanya sebagai
 * bentuk meta lama (ntc/ntfc); validity wajib sah.
 */
function mikhmonFoundationDetail(script) {
  const cleaned = stripRouterOsNoise(script);
  const metaMatch = cleaned.match(
    /^[\s;{]*:put\s*\(\s*",\s*(remc|rem|ntfc|ntc)\s*,\s*([^,]*?)\s*,\s*([^,]*?)\s*,\s*([^,]*?)\s*,/i);
  const mode = metaMatch ? metaMatch[1].toLowerCase() : null;
  const costRaw = metaMatch ? metaMatch[2].trim() : '';
  const validity = metaMatch ? metaMatch[3].trim() : '';
  const priceRaw = metaMatch ? metaMatch[4].trim() : '';
  const meta = !!(metaMatch
    && /^(\d*)$/.test(costRaw) && /^(\d*)$/.test(priceRaw)
    && validateVoucherValidity(validity).ok);
  const { body, events } = prepareFoundationBody(cleaned);
  const scheduler = meta && hasSchedulerMonitor(body, events);
  const record = meta && hasRecordOwner(body);
  const recordRequired = mode === 'remc' || mode === 'ntfc';
  return {
    mode: meta ? mode : null,
    validity: meta ? validity : null,
    price: meta && priceRaw ? Number(priceRaw) : (meta ? 0 : null),
    cost: meta && costRaw ? Number(costRaw) : (meta ? 0 : null),
    meta,
    scheduler: !!scheduler,
    record: !!record,
    recordRequired,
    // Masa habis terjaga scheduler (rem/ntc cukup sampai sini).
    expiryFoundation: !!(meta && scheduler),
    // Fondasi utuh sesuai janji mode-nya.
    foundation: !!(meta && scheduler && (!recordRequired || record))
  };
}

/** Fondasi Mikhmon utuh: meta :put sah + badan scheduler
 *  monitor masa habis, plus badan record owner untuk mode
 *  yang mencatat (remc/ntfc). Meta saja tidak lolos. */
function hasMikhmonFoundation(script) {
  return mikhmonFoundationDetail(script).foundation;
}

/** Script on-login hasil template fondasi Billing sendiri (remc +
 *  record comment=mikhmon owner bulan/tahun + scheduler per-user).
 *  Hanya script seperti ini yang boleh ditimpa diam-diam saat
 *  harga/durasi diedit; script asli non-template (termasuk mode
 *  ntc/rem buatan Mikhmon/manual) wajib konfirmasi eksplisit. */
function isMikhmonTemplateOnLogin(script) {
  const s = String(script || '');
  return hasMikhmonFoundation(s)
    && s.includes('comment=mikhmon owner=($mon.$yr)')
    && s.includes('/system scheduler add name="$user"')
    && s.includes('Monitor Profile ');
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
      error: 'Profil hotspot baru wajib fondasi Mikhmon utuh: meta rem/remc/ntc + badan scheduler monitor masa habis (dan badan record owner untuk remc). Meta harga/durasi saja tidak cukup. Isi Harga/Durasi di form agar script fondasi dibuat; profil tanpa fondasi tidak disimpan.' };
    return { ok: true };
  }
  // Edit tanpa menyentuh on-login (termasuk profil lama rem/ntc
  // sah maupun profil lama tanpa fondasi) tidak diblokir.
  if (!next || next === orig) return { ok: true };
  if (hasMikhmonFoundation(orig) && !hasMikhmonFoundation(next)) return { ok: false, status: 400,
    error: 'On-login baru menghapus fondasi Mikhmon profil ini (badan scheduler masa habis dan/atau record omzet hilang; meta saja tidak cukup). Simpan ditolak; pakai template fondasi atau pertahankan script lama.' };
  if (orig && !isMikhmonTemplateOnLogin(orig) && !overwriteConfirmed) return { ok: false, status: 409,
    error: 'On-login lama profil ini bukan template Billing dan akan ditimpa. Salin cadangan script asli, centang konfirmasi di form, lalu simpan lagi.' };
  return { ok: true };
}

/**
 * Penjaga KHUSUS generate batch voucher admin: wajib fondasi
 * Remove & Record (remc) utuh — meta remc berharga > 0 +
 * badan scheduler monitor masa habis + badan record owner
 * bulan/tahun. Ini lebih ketat dari fondasi profil umum:
 * rem (Remove tanpa record), ntc/ntfc (Notice), dan meta
 * harga/durasi saja (termasuk shorthand $harga^durasi dan
 * harga/durasi dari Paket Voucher) DITOLAK sebelum user
 * hotspot dibuat, karena batch fisik tanpa record membuat
 * omzet aktivasi tidak tercatat dan/atau user tidak terhapus
 * saat masa habis. Voucher/batch lama tidak dinilai ulang
 * di sini; penjaga ini hanya untuk user yang akan dibuat.
 *
 * @param {string|object} profileOrScript script on-login, atau
 *   baris profil hotspot {onLogin|'on-login', name}
 * @returns {{ok:boolean, mode:string|null, scheduler:boolean,
 *   record:boolean, missing:string[], error:string|null,
 *   detail:object}}
 */
function guardVoucherBatchProfileFoundation(profileOrScript) {
  const script = (profileOrScript && typeof profileOrScript === 'object')
    ? (profileOrScript.onLogin || profileOrScript['on-login'] || '')
    : (profileOrScript || '');
  const name = (profileOrScript && typeof profileOrScript === 'object'
    && profileOrScript.name)
    ? `Profil "${String(profileOrScript.name).trim()}"` : 'Profil ini';
  const detail = mikhmonFoundationDetail(script);
  const missing = [];
  if (!detail.meta) missing.push('meta remc harga/durasi');
  else if (detail.mode !== 'remc') missing.push('mode remc (Remove & Record)');
  if (detail.meta && !(Number(detail.price) > 0)) {
    missing.push('harga meta remc di atas Rp0');
  }
  if (!detail.scheduler) missing.push('badan scheduler monitor masa habis');
  if (!detail.record) missing.push('badan record omzet (comment=mikhmon, owner bulan/tahun)');
  const ok = detail.mode === 'remc' && detail.meta
    && Number(detail.price) > 0 && detail.scheduler && detail.record;
  if (ok) return { ok: true, mode: detail.mode, scheduler: true,
    record: true, missing: [], error: null, detail };
  let sebab;
  if (!detail.meta) {
    sebab = 'belum punya meta remc yang sah (meta harga/durasi saja, '
      + 'shorthand, atau harga/durasi dari Paket Voucher tidak cukup)';
  } else if (detail.mode === 'rem') {
    sebab = 'mode Remove (rem) tanpa record omzet';
  } else if (detail.mode === 'ntc' || detail.mode === 'ntfc') {
    sebab = `mode Notice (${detail.mode}), bukan Remove & Record (remc)`;
  } else if (!(Number(detail.price) > 0)) {
    sebab = 'meta remc belum berharga di atas Rp0, record omzetnya '
      + 'akan tercatat Rp0/kosong';
  } else {
    sebab = 'fondasi remc belum utuh';
  }
  return { ok: false, mode: detail.mode,
    scheduler: !!detail.scheduler, record: !!detail.record, missing,
    error: `${name} ${sebab}. Batch admin wajib fondasi Remove & Record `
      + `(remc) utuh: meta remc + scheduler monitor masa habis + record `
      + `omzet. Yang kurang: ${missing.join(', ')}. Batch tidak dibuat dan `
      + `tidak ada user voucher yang dibuat; perbaiki profil ini di `
      + `Manajemen MikroTik (isi Harga/Durasi agar script fondasi remc `
      + `dibuat) atau pilih profil remc lain. Voucher lama tidak diubah.`,
    detail };
}

module.exports = { hasMikhmonFoundation, mikhmonFoundationDetail, guardHotspotProfileFoundation, guardVoucherBatchProfileFoundation, parseMikhmonOnLogin, resolveVoucherProfileMetadata, parseVoucherValiditySeconds, formatVoucherValidity, voucherValidityLabelForProfile, voucherNameDurationMismatch, voucherMismatchLabel, validateVoucherValidity, validateVoucherProfileName, isMikhmonTemplateOnLogin };
