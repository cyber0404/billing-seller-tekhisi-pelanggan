'use strict';
/**
 * Aturan absensi yang sama untuk web dan API/APK:
 * - GPS wajib dari perangkat, koordinat sah (bukan 0,0 / di luar
 *   rentang bumi), GPS palsu (mock) yang terdeteksi ditolak.
 * - Isi berkas foto wajib benar-benar gambar JPEG/PNG/WebP
 *   (magic bytes), bukan sekadar mimetype/nama kiriman, dan
 *   tidak terlalu kecil (sama batas API saveVerifiedImage).
 * Pesan kesalahan sama persis dengan jalur API agar pengguna
 * membaca keterangan yang sama di web maupun aplikasi.
 */
function attendanceError(message) {
  const e = new Error(message);
  e.statusCode = 400;
  return e;
}

function strictNumber(value) {
  // Hanya angka asli / string angka desimal; array/boolean/objek
  // tidak boleh terkoersi diam-diam menjadi koordinat/meta.
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const t = value.trim().replace(',', '.');
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
function parseCoordinate(value) {
  if (value === undefined || value === null ||
      (typeof value === 'string' && value.trim() === '')) return null;
  return strictNumber(value);
}

// Audit42 #5: SATU parser mock untuk web + API + live GPS.
// Alias semua dikenali, kapital/spasi dinormalkan, nilai hadir
// tetapi tidak dikenal / alias bertentangan = ditolak (gagal
// tertutup), bukan dianggap GPS asli.
const MOCK_ALIASES = ['isMock', 'is_mock', 'mock',
  'isFromMockProvider', 'is_from_mock_provider'];
function parseMockValue(value) {
  if (value === undefined || value === null ||
      (typeof value === 'string' && value.trim() === '')) return undefined;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'ya'].includes(s)) return true;
    if (['false', '0', 'no', 'tidak'].includes(s)) return false;
  }
  return null; // hadir tetapi tidak dikenal
}
function parseMockFlag(body) {
  const src = body && typeof body === 'object' ? body : {};
  let result;
  for (const key of MOCK_ALIASES) {
    if (!(key in src)) continue;
    const parsed = parseMockValue(src[key]);
    if (parsed === undefined) continue;
    if (parsed === null || (result !== undefined && result !== parsed)) {
      throw attendanceError('Status GPS palsu (mock) belum terbaca. Nyalakan GPS asli lalu absen lagi.');
    }
    result = parsed;
  }
  return result === undefined ? null : result;
}
function isMockFlag(value) {
  return parseMockValue(value) === true;
}
function assertMockFlagKnown(body) {
  parseMockFlag(body || {});
}
function assertNotMockGps(body) {
  if (parseMockFlag(body || {}) === true) {
    throw attendanceError('GPS palsu (mock location) terdeteksi. Matikan aplikasi GPS palsu, nyalakan GPS asli, lalu absen lagi.');
  }
}
/**
 * Jalur API/APK: penanda mock WAJIB dikirim eksplisit (true/false).
 * Hilang = belum terbaca, ditolak — klien lama yang tidak mengirim
 * meta tidak bisa lagi menyelinap sebagai GPS asli. Browser web
 * tidak punya API mock, jadi jalur web memakai assertNotMockGps
 * (mock terdeteksi ditolak; tidak terdeteksi tidak diklaim asli).
 */
function assertMockFlagPresent(body) {
  if (parseMockFlag(body || {}) === null) {
    throw attendanceError('Status GPS palsu (mock) wajib dikirim aplikasi. Perbarui aplikasi, nyalakan GPS asli, lalu absen lagi.');
  }
  assertNotMockGps(body);
}

const GPS_MAX_AGE_MS = 120 * 1000; // titik GPS maks 2 menit (sama GpsGuard APK)
const GPS_MAX_ACCURACY_M = 50; // akurasi maks 50 meter (sama GpsGuard APK)

function firstPresent(body, keys) {
  for (const k of keys) {
    if (body && body[k] !== undefined && body[k] !== null &&
        !(typeof body[k] === 'string' && body[k].trim() === '')) return body[k];
  }
  return undefined;
}

/**
 * Validasi umur + akurasi GPS WAJIB untuk semua klien (APK lama
 * tanpa penanda versi, APK baru, dan web): umur hilang/negatif/0
 * (sentinel belum terbaca) atau >120 detik ditolak, akurasi
 * hilang/<=0 atau >50 m ditolak. Nilai bukan angka ditolak,
 * bukan diabaikan diam-diam. Semua klien resmi (APK + web)
 * sudah mengirim keduanya; yang tidak mengirim bukan klien sah.
 */
function validateAttendanceGpsMeta(body = {}) {
  const versionRaw = firstPresent(body, ['attendanceClientVersion', 'attendance_client_version']);
  // Marker ADA tetapi rusak = tolak, bukan dianggap klien lama.
  const clientVersion = versionRaw === undefined ? 0 : strictNumber(versionRaw);
  if (versionRaw !== undefined &&
      (clientVersion === null || !Number.isInteger(clientVersion) || clientVersion < 0)) {
    throw attendanceError('Versi aplikasi absensi belum terbaca. Perbarui aplikasi lalu absen lagi.');
  }
  const ageRaw = firstPresent(body, ['gpsAgeMs', 'gps_age_ms', 'locationAgeMs', 'gpsAge']);
  if (ageRaw === undefined) {
    throw attendanceError('Umur titik GPS wajib dikirim. Tunggu GPS mengunci posisi baru lalu absen lagi.');
  }
  const age = strictNumber(ageRaw);
  if (age === null || age <= 0) {
    throw attendanceError('Umur titik GPS tidak wajar (negatif/belum terbaca). Tunggu GPS mengunci posisi baru lalu absen lagi.');
  }
  if (age > GPS_MAX_AGE_MS) {
    throw attendanceError('Titik GPS sudah basi (lebih dari 120 detik). Tunggu GPS mengunci posisi baru lalu absen lagi.');
  }
  const accRaw = firstPresent(body, ['accuracy', 'gpsAccuracyM', 'accuracyM', 'accuracy_m', 'gps_accuracy', 'gpsAccuracy']);
  if (accRaw === undefined) {
    throw attendanceError('Akurasi GPS wajib dikirim. Pindah ke tempat terbuka, tunggu GPS mengunci posisi, lalu absen lagi.');
  }
  const acc = strictNumber(accRaw);
  if (acc === null || acc <= 0) {
    throw attendanceError('Akurasi GPS belum terbaca. Pindah ke tempat terbuka, tunggu GPS mengunci posisi, lalu absen lagi.');
  }
  if (acc > GPS_MAX_ACCURACY_M) {
    throw attendanceError('Akurasi GPS melebihi batas 50 m. Pindah ke tempat terbuka lalu absen lagi.');
  }
  return true;
}

/**
 * Validasi GPS absensi. Mengembalikan { lat, lng } angka.
 * @throws Error 400 bila GPS hilang/tidak sah/mock.
 */
function validateAttendanceGps(body = {}) {
  const lat = parseCoordinate(body.lat);
  const lng = parseCoordinate(body.lng);
  if (lat === null && lng === null) {
    throw attendanceError('Lokasi GPS (lat/lng) wajib dikirim dari perangkat.');
  }
  assertNotMockGps(body);
  if (lat === null || lng === null || lat < -90 || lat > 90 ||
      lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    throw attendanceError('Koordinat GPS tidak valid.');
  }
  validateAttendanceGpsMeta(body);
  return { lat, lng };
}

/** Kenali gambar dari magic bytes; null bila bukan JPEG/PNG/WebP. */
function detectImageKind(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e &&
      buffer[3] === 0x47 && buffer[4] === 0x0d && buffer[5] === 0x0a &&
      buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

const MIN_SELFIE_BYTES = 1024;
const MAX_IMAGE_SIDE = 8000;
const MAX_IMAGE_PIXELS = 40 * 1000 * 1000;
function assertImageDimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width <= 0 || height <= 0 || width > MAX_IMAGE_SIDE ||
      height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) {
    throw imageError();
  }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function imageError() {
  return attendanceError('Berkas gambar rusak/tidak terbaca utuh. Ambil ulang foto lalu coba lagi.');
}
function sanitizeJpeg(buffer) {
  const parts = [buffer.subarray(0, 2)]; // SOI
  let offset = 2; let sawSof = false; let sawSos = false; let sofWidth = 0; let sofHeight = 0;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) throw imageError();
    let marker = buffer[offset + 1];
    while (marker === 0xff) { offset++; marker = buffer[offset + 1]; }
    if (marker === undefined || marker === 0x00) throw imageError();
    if (marker === 0xd9) { // EOI sebelum SOS = bukan foto utuh
      if (!sawSos) throw imageError();
      parts.push(buffer.subarray(offset, offset + 2));
      return Buffer.concat(parts);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      parts.push(buffer.subarray(offset, offset + 2)); offset += 2; continue;
    }
    if (offset + 4 > buffer.length) throw imageError();
    const len = buffer.readUInt16BE(offset + 2);
    if (len < 2 || offset + 2 + len > buffer.length) throw imageError();
    const segment = buffer.subarray(offset, offset + 2 + len);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 7) throw imageError();
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      assertImageDimensions(width, height);
      if (sawSof && (width !== sofWidth || height !== sofHeight)) throw imageError();
      sofWidth = width; sofHeight = height;
      sawSof = true;
    }
    // Buang metadata: APP1 (EXIF/XMP), APP2..APP13/APP15, COM.
    // APP0 (JFIF) + APP14 (Adobe) dipertahankan agar decode tetap benar.
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const drop = marker === 0xfe || (isApp && marker !== 0xe0 && marker !== 0xee);
    if (!drop) parts.push(segment);
    offset += 2 + len;
    if (marker === 0xda) { // SOS: entropy sampai EOI
      if (!sawSof) throw imageError();
      sawSos = true;
      let i = offset;
      let scanEndedAtMarker = false;
      while (i < buffer.length - 1) {
        if (buffer[i] === 0xff) {
          const next = buffer[i + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { i += 2; continue; }
          if (next === 0xd9) {
            parts.push(buffer.subarray(offset, i));
            parts.push(buffer.subarray(i, i + 2));
            return Buffer.concat(parts);
          }
          // JPEG progresif sah: scan berikutnya (SOS/DHT/DQT/DRI…)
          // mengakhiri entropy scan ini; lanjut parse marker.
          if (next !== 0x00) {
            parts.push(buffer.subarray(offset, i));
            offset = i;
            scanEndedAtMarker = true;
            break;
          }
          throw imageError();
        }
        i++;
      }
      if (scanEndedAtMarker) continue;
      throw imageError();
    }
  }
  throw imageError();
}
function sanitizePng(buffer) {
  const parts = [buffer.subarray(0, 8)];
  let offset = 8; let sawIhdr = false; let sawIdat = false; let sawIend = false;
  const keepTypes = new Set(['IHDR','PLTE','tRNS','IDAT','IEND','gAMA','cHRM','sRGB','sBIT','bKGD','hIST','pHYs','sPLT']);
  const seenSingle = new Set();
  while (offset + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || offset + 12 + len > buffer.length) throw imageError();
    const data = buffer.subarray(offset + 8, offset + 8 + len);
    const crc = buffer.readUInt32BE(offset + 8 + len);
    if (crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])) !== crc) throw imageError();
    if (!sawIhdr && type !== 'IHDR') throw imageError();
    if (type === 'IHDR') {
      if (sawIhdr || len !== 13) throw imageError();
      assertImageDimensions(data.readUInt32BE(0), data.readUInt32BE(4));
      sawIhdr = true;
    }
    if (['PLTE','tRNS','gAMA','cHRM','sRGB','sBIT','bKGD','hIST','pHYs'].includes(type)) {
      if (seenSingle.has(type)) throw imageError();
      seenSingle.add(type);
    }
    if (sawIdat && type !== 'IDAT' && type !== 'IEND') throw imageError();
    if (type === 'IDAT') sawIdat = true;
    if (keepTypes.has(type)) parts.push(buffer.subarray(offset, offset + 12 + len));
    offset += 12 + len;
    if (type === 'IEND') { sawIend = true; break; }
  }
  if (!sawIhdr || !sawIdat || !sawIend) throw imageError();
  return Buffer.concat(parts);
}
function sanitizeWebp(buffer) {
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize + 8 > buffer.length || riffSize < 4) throw imageError();
  const parts = []; let offset = 12; let sawImage = false; let sawVp8x = false;
  while (offset + 8 <= 8 + riffSize) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const len = buffer.readUInt32LE(offset + 4);
    const padded = len + (len % 2);
    if (offset + 8 + padded > 8 + riffSize) throw imageError();
    let chunk = buffer.subarray(offset, offset + 8 + padded);
    if (type === 'ANIM' || type === 'ANMF') throw imageError();
    if (!['VP8 ','VP8L','VP8X','ALPH'].includes(type)) { offset += 8 + padded; continue; }
    if (type === 'VP8 ') {
      if (len < 10) throw imageError();
      const d = buffer.subarray(offset + 8, offset + 8 + len);
      if (!(d[3] === 0x9d && d[4] === 0x01 && d[5] === 0x2a)) throw imageError();
      assertImageDimensions(d.readUInt16LE(6) & 0x3fff, d.readUInt16LE(8) & 0x3fff);
    }
    if (type === 'VP8L') {
      if (len < 5 || buffer[offset + 8] !== 0x2f) throw imageError();
      const bits = buffer.readUInt32LE(offset + 9);
      assertImageDimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (type === 'VP8 ' || type === 'VP8L') sawImage = true;
    if (type === 'VP8X') {
      sawVp8x = true;
      if (len < 10) throw imageError();
      const d = buffer.subarray(offset + 8, offset + 8 + len);
      assertImageDimensions(d.readUIntLE(4, 3) + 1, d.readUIntLE(7, 3) + 1);
      if (d[0] & 0x02) throw imageError(); // animasi bukan selfie
      chunk = Buffer.from(chunk);
      chunk[8] &= ~(0x08 | 0x04); // hapus flag EXIF + XMP
    }
    parts.push(chunk);
    offset += 8 + padded;
  }
  if (!sawImage && !sawVp8x) throw imageError();
  if (sawVp8x && !sawImage) throw imageError();
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...parts]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
/**
 * Validasi struktur/decode dasar + buang EXIF/metadata. Buffer hasil
 * inilah yang disimpan & di-hash, jadi foto sama dengan EXIF berbeda
 * tetap terdeteksi dipakai ulang.
 */
function sanitizeImageBuffer(buffer) {
  const kind = detectImageKind(buffer);
  if (!kind) throw attendanceError('Berkas bukan gambar JPEG/PNG/WebP yang valid.');
  const clean = kind.ext === 'jpg' ? sanitizeJpeg(buffer)
    : kind.ext === 'png' ? sanitizePng(buffer) : sanitizeWebp(buffer);
  return { buffer: clean, kind };
}

/** Dimensi gambar dari header (JPEG SOF / PNG IHDR / WebP), null bila rusak. */
function imageDimensions(buffer) {
  const kind = detectImageKind(buffer);
  if (!kind) return null;
  try {
    if (kind.ext === 'png') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (kind.ext === 'webp') {
      let offset = 12;
      while (offset + 8 <= buffer.length) {
        const type = buffer.toString('ascii', offset, offset + 4);
        const len = buffer.readUInt32LE(offset + 4);
        const d = buffer.subarray(offset + 8, offset + 8 + len);
        if (type === 'VP8 ' && len >= 10) {
          return { width: d.readUInt16LE(6) & 0x3fff, height: d.readUInt16LE(8) & 0x3fff };
        }
        if (type === 'VP8L' && len >= 5) {
          const bits = buffer.readUInt32LE(offset + 9);
          return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
        if (type === 'VP8X' && len >= 10) {
          return { width: d.readUIntLE(4, 3) + 1, height: d.readUIntLE(7, 3) + 1 };
        }
        offset += 8 + len + (len % 2);
      }
      return null;
    }
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) return null;
      let marker = buffer[offset + 1];
      while (marker === 0xff) { offset++; marker = buffer[offset + 1]; }
      if (marker === undefined || marker === 0xd9 || marker === 0xda) return null;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }
      const len = buffer.readUInt16BE(offset + 2);
      if (len < 2 || offset + 2 + len > buffer.length) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 &&
          marker !== 0xc8 && marker !== 0xcc) {
        return { height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + len;
    }
    return null;
  } catch (_) { return null; }
}

/**
 * Server TIDAK bisa membuktikan wajah tanpa library deteksi
 * wajah (tidak ada di dependensi server; deteksi tepat-satu-wajah
 * dikerjakan APK FaceGuard). Yang bisa ditolak jujur di server:
 * gambar terlalu kecil untuk selfie dan gambar polos/kosong
 * (rasio byte per piksel sangat rendah = bidang satu warna,
 * bukan foto wajah). Foto wajah asli (termasuk berkerudung /
 * cahaya redup) tidak ditolak heuristik ini.
 */
function assertSelfieLooksLikePhoto(buffer) {
  const dim = imageDimensions(buffer);
  if (!dim || dim.width < 160 || dim.height < 160) {
    throw attendanceError('Foto selfie terlalu kecil untuk memeriksa wajah. Ambil selfie lebih dekat lalu coba lagi.');
  }
  const pixels = dim.width * dim.height;
  if (pixels >= 160 * 160 && buffer.length / pixels < 0.008) {
    throw attendanceError('Foto terlihat polos/kosong, bukan selfie wajah. Hadapkan wajah ke kamera lalu foto ulang.');
  }
  return dim;
}

/**
 * Isi foto selfie wajib gambar asli. Mengembalikan jenis gambar
 * terdeteksi agar ekstensi berkas bisa disamakan dengan isinya.
 */
function assertSelfieImageContent(buffer) {
  const { kind } = sanitizeImageBuffer(buffer);
  if (!kind) {
    throw attendanceError('Berkas bukan gambar JPEG/PNG/WebP yang valid.');
  }
  if (buffer.length < MIN_SELFIE_BYTES) {
    throw attendanceError('Gambar terlalu kecil/tidak terbaca, ambil ulang foto.');
  }
  assertSelfieLooksLikePhoto(buffer);
  return kind;
}

/**
 * Durasi absensi yang benar untuk tampilan: dihitung dari jam
 * masuk-pulang nyata, bukan work_duration_minutes tersimpan
 * yang bisa 0/basi/desimal pada baris lama. Nilai tersimpan
 * hanya cadangan bila jam tidak terbaca. Pulang sebelum masuk
 * = belum terbaca (null), bukan 0. >24 jam ditandai perlu
 * dicek, tidak ditampilkan sebagai durasi kerja normal.
 */
function attendanceDurationMinutes(row, parseDate) {
  const r = row || {};
  const parse = typeof parseDate === 'function'
    ? parseDate : (v) => (v ? new Date(v) : null);
  const inD = r.check_in_time ? parse(r.check_in_time) : null;
  const outD = r.check_out_time ? parse(r.check_out_time) : null;
  const valid = (d) => d instanceof Date && !Number.isNaN(d.getTime());
  if (valid(inD) && valid(outD)) {
    const diffMs = outD.getTime() - inD.getTime();
    if (diffMs < 0) return null;
    return Math.floor(diffMs / 60000);
  }
  if (r.check_out_time) {
    const stored = strictNumber(r.work_duration_minutes);
    if (stored !== null && stored > 0 && stored <= 24 * 60) {
      return Math.floor(stored);
    }
  }
  return null;
}
function formatAttendanceDuration(row, parseDate, short) {
  const minutes = attendanceDurationMinutes(row, parseDate);
  if (minutes === null) return null;
  if (minutes > 24 * 60) return 'lebih dari 24 jam — perlu dicek';
  if (minutes === 0) return short ? '<1m' : 'kurang dari 1 menit';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return short ? h + 'j ' + m + 'm' : h + ' jam ' + m + ' menit';
}

/**
 * Gerbang absen per operasi sync (APK v187): operasi offline sah
 * hanya bila cap waktunya berada DI DALAM interval absen masuk
 * (check_in <= operasi <= check_out). Sesi terbuka (belum pulang)
 * hanya menaungi operasi pada tanggal check-in yang sama —
 * sesi zombie kemarin/berhari-hari tidak membuka operasi hari
 * ini. Operasi tanpa cap waktu diperlakukan operasi BARU
 * (sekarang) oleh pemanggil. Semua waktu teks WIB
 * "YYYY-MM-DD HH:mm:ss" dibandingkan leksikografis (sama urutan
 * kronologis), tanpa ketergantungan zona proses.
 */
function attendanceIntervalCovers(opText, rows, todayText) {
  const op = String(opText || '').trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(op)) return false;
  const today = String(todayText || op.slice(0, 10)).slice(0, 10);
  for (const row of rows || []) {
    const inText = String(row && row.check_in_time || '').trim().slice(0, 19);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(inText)) continue;
    if (op < inText) continue;
    const outText = String(row && row.check_out_time || '').trim().slice(0, 19);
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(outText)) {
      if (op <= outText) return true;
      continue;
    }
    // Belum pulang: hanya tanggal check-in itu sendiri, dan
    // hanya bila sesi itu sesi hari berjalan (bukan zombie).
    if (inText.slice(0, 10) === op.slice(0, 10) &&
        inText.slice(0, 10) === today) return true;
    // Operasi lampau pada tanggal check-in sesi yang kini
    // zombie tetap sah (antrean sah hari itu, sync terlambat).
    if (inText.slice(0, 10) === op.slice(0, 10) &&
        op.slice(0, 10) < today) return true;
  }
  return false;
}
/** Sesi aktif bukan hari ini = zombie: tugas terkunci. */
function isZombieAttendanceSession(sessionDate, todayDate) {
  return Boolean(sessionDate && todayDate && sessionDate < todayDate);
}

module.exports = {
  validateAttendanceGps, validateAttendanceGpsMeta,
  attendanceIntervalCovers, isZombieAttendanceSession,
  GPS_MAX_AGE_MS, GPS_MAX_ACCURACY_M,
  detectImageKind, assertSelfieImageContent, sanitizeImageBuffer, crc32,
  isMockFlag, parseMockFlag, parseMockValue, assertMockFlagKnown,
  assertNotMockGps, assertMockFlagPresent, MOCK_ALIASES,
  imageDimensions, assertSelfieLooksLikePhoto,
  MIN_SELFIE_BYTES, MAX_IMAGE_SIDE, MAX_IMAGE_PIXELS,
  attendanceDurationMinutes, formatAttendanceDuration
};
