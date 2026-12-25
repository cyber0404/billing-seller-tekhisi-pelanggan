const fs = require('fs');
const crypto = require('crypto');
const { assertSelfieImageContent } = require('../utils/attendanceRules');
const path = require('path');
let multer = null;
try { multer = require('multer'); } catch (_) { multer = null; }

const uploadDir = path.join(__dirname, '../public/uploads/attendance');
const publicUploadsDir = path.resolve(__dirname, '..', 'public', 'uploads');

/**
 * Cek file upload publik benar-benar ada di disk.
 * Aman: hanya path web /uploads/... di dalam public/uploads, tanpa
 * traversal (..), backslash, NUL, URL eksternal, symlink keluar folder,
 * direktori, atau file kosong (gambar rusak 0 byte dianggap hilang).
 * rootOverride hanya untuk tes (folder public/uploads sementara).
 */
function uploadExists(webPath, rootOverride) {
  try {
    if (typeof webPath !== 'string') return false;
    let raw = webPath.trim();
    if (!raw || raw.includes('\0') || raw.includes('\\')) return false;
    raw = raw.split(/[?#]/)[0];
    let decoded;
    try { decoded = decodeURIComponent(raw); } catch (_) { return false; }
    if (!decoded.startsWith('/uploads/')) return false;
    const rel = decoded.slice('/uploads/'.length);
    if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return false;
    const root = path.resolve(rootOverride || publicUploadsDir);
    const full = path.resolve(root, ...rel.split('/'));
    if (full !== root && !full.startsWith(root + path.sep)) return false;
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.size <= 0) return false;
    const realRoot = fs.realpathSync(root);
    const realFull = fs.realpathSync(full);
    if (!realFull.startsWith(realRoot + path.sep)) return false;
    return fs.statSync(realFull).isFile();
  } catch (_) {
    return false;
  }
}

/** Tandai foto absensi ada/hilang agar view tidak menampilkan gambar rusak. */
function annotateAttendancePhoto(row, rootOverride) {
  if (!row || typeof row !== 'object') return row;
  row.check_in_photo_exists = row.check_in_photo
    ? uploadExists(row.check_in_photo, rootOverride) : false;
  row.check_out_photo_exists = row.check_out_photo
    ? uploadExists(row.check_out_photo, rootOverride) : false;
  return row;
}
function annotateAttendancePhotos(rows, rootOverride) {
  if (Array.isArray(rows)) rows.forEach((r) => annotateAttendancePhoto(r, rootOverride));
  else annotateAttendancePhoto(rows, rootOverride);
  return rows;
}

function ensureUploadDir() {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
}

// Ekstensi SELALU dari mimetype, bukan nama file kiriman
// (nama bisa .heic/.php/salah label walau isinya JPEG hasil proses HP).
const ATTENDANCE_EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};

const storage = multer ? multer.diskStorage({
  destination(req, file, cb) {
    ensureUploadDir();
    cb(null, uploadDir);
  },
  filename(req, file, cb) {
    // Nama acak kuat tak tertebak (192 bit): foto absensi di folder
    // publik tidak bisa ditebak dari waktu unggah/urutan.
    const randomName = crypto.randomBytes(24).toString('hex');
    cb(null, `attendance-${randomName}${ATTENDANCE_EXT_BY_MIME[file.mimetype] || '.jpg'}`);
  }
}) : null;

const uploadAttendance = multer ? multer({
  storage,
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (Object.prototype.hasOwnProperty.call(ATTENDANCE_EXT_BY_MIME, file.mimetype)) {
      return cb(null, true);
    }
    cb(new Error('Hanya file gambar yang diperbolehkan (JPEG, PNG, WebP)'));
  }
}) : {
  single: () => (req, res, next) => next(new Error('Modul upload tidak tersedia'))
};

/**
 * Isi berkas wajib benar-benar gambar (magic bytes, sama API):
 * mimetype/nama kiriman bisa dipalsukan. Ekstensi berkas
 * disamakan dengan isi terdeteksi. Mengembalikan buffer berkas.
 * Melempar Error 400 bila isi bukan gambar/sangat kecil;
 * pemanggil menghapus berkas unggahan pada jalur gagal.
 */
function verifyAttendanceImageFile(file) {
  const buffer = fs.readFileSync(file.path);
  const kind = assertSelfieImageContent(buffer);
  const wantExt = '.' + kind.ext;
  if (!String(file.filename || '').toLowerCase().endsWith(wantExt)) {
    const renamed = String(file.filename || 'attendance').replace(/\.[^.]*$/, '') + wantExt;
    const target = path.join(path.dirname(file.path), renamed);
    fs.renameSync(file.path, target);
    file.filename = renamed;
    file.path = target;
  }
  file.mimetype = kind.mime;
  return buffer;
}

function removeAttendanceFile(file) {
  if (!file) return;
  const targetPath = typeof file === 'string' ? file : file.path;
  if (!targetPath) return;
  try {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  } catch (err) {
    // Ignore cleanup failures so the main request can finish.
  }
}

module.exports = {
  uploadAttendance,
  verifyAttendanceImageFile,
  removeAttendanceFile,
  uploadExists,
  annotateAttendancePhoto,
  annotateAttendancePhotos,
  ATTENDANCE_EXT_BY_MIME,
  attendanceRandomFilename: () =>
    `attendance-${crypto.randomBytes(24).toString('hex')}`
};
