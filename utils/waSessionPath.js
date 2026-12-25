'use strict';
/**
 * Pagar folder sesi WhatsApp (audit putaran 20, temuan TINGGI).
 *
 * Setting whatsapp_auth_folder bisa diarahkan file restore backup
 * ke '.' / 'database' / keluar aplikasi, lalu Reset Sesi WA dan
 * pembersihan sesi ter-logout menghapusnya rekursif (rmSync).
 * Folder sesi yang sah HANYA subfolder di dalam aplikasi yang
 * namanya memang folder sesi (auth/session/sesi/baileys/whatsapp),
 * bukan folder sistem aplikasi, bukan berkas, dan symlink yang
 * menunjuk keluar/ke folder sistem ditolak.
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_WA_AUTH_FOLDER = 'auth_info_baileys';
const PROTECTED_TOP_SEGMENTS = new Set([
  'database', 'data', 'config', 'routes', 'services', 'utils',
  'public', 'views', 'backups', 'logs', 'node_modules', 'scripts',
  'middleware', 'android-app', 'android-tv-noc', 'locales', 'docs',
  '.git'
]);
const SESSION_NAME_PATTERN = /(auth|session|sesi|baileys|whatsapp)/i;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

function relativeInside(root, abs) {
  const rel = path.relative(root, abs);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) ||
      path.isAbsolute(rel)) return null;
  return rel;
}

function segmentsAreSessionFolder(rel) {
  const parts = rel.split(path.sep);
  if (!parts.length) return false;
  if (parts.some((p) => !p || p === '.' || p === '..' ||
      !SEGMENT_PATTERN.test(p))) return false;
  if (PROTECTED_TOP_SEGMENTS.has(parts[0].toLowerCase())) return false;
  return SESSION_NAME_PATTERN.test(parts[0]);
}

/**
 * Kembalikan path absolut folder sesi yang sah, atau null bila
 * nilai setting/argumen tidak sah. Tidak pernah menebak folder
 * lain: pemanggil yang menghapus wajib menolak saat null,
 * pemanggil yang menjalankan bot memakai waAuthFolderOrDefault.
 */
function resolveWaAuthFolder(projectRoot, raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.includes('\0')) return null;
  const root = path.resolve(String(projectRoot || '.'));
  const abs = path.resolve(root, value);
  const rel = relativeInside(root, abs);
  if (!rel || !segmentsAreSessionFolder(rel)) return null;
  try {
    if (fs.existsSync(abs)) {
      // Symlink/junction: target nyata wajib tetap folder sesi di
      // dalam aplikasi dan wajib direktori (bukan settings.json).
      const realRoot = fs.realpathSync(root);
      const real = fs.realpathSync(abs);
      const realRel = relativeInside(realRoot, real);
      if (!realRel || !segmentsAreSessionFolder(realRel)) return null;
      if (!fs.statSync(real).isDirectory()) return null;
      return real;
    }
  } catch (_) {
    return null;
  }
  return abs;
}

function waAuthFolderOrDefault(projectRoot, raw) {
  return resolveWaAuthFolder(projectRoot, raw) ||
    path.join(path.resolve(String(projectRoot || '.')),
      DEFAULT_WA_AUTH_FOLDER);
}

const DEFAULT_WA_LID_MAP_FILE = 'data/wa-lid-map.json';
/**
 * Berkas peta LID yang sah: JSON di dalam aplikasi (bawaan
 * data/wa-lid-map.json), bukan settings.json/package.json dan
 * bukan di folder sistem selain data/. Nilai berbahaya dari
 * restore/settings tidak boleh menimpa berkas aplikasi.
 */
function resolveWaLidMapFile(projectRoot, raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.includes('\0')) return null;
  const root = path.resolve(String(projectRoot || '.'));
  const abs = path.resolve(root, value);
  const rel = relativeInside(root, abs);
  if (!rel) return null;
  const parts = rel.split(path.sep);
  if (parts.some((part) => !part || part === '.' || part === '..' ||
      !SEGMENT_PATTERN.test(part))) return null;
  const base = parts[parts.length - 1].toLowerCase();
  if (!base.endsWith('.json') ||
      ['settings.json', 'package.json', 'package-lock.json'].includes(base) ||
      !/(lid|wa)/i.test(base)) return null;
  const top = parts[0].toLowerCase();
  if (parts.length > 1 && top !== 'data' &&
      PROTECTED_TOP_SEGMENTS.has(top)) return null;
  try {
    if (fs.existsSync(abs)) {
      const real = fs.realpathSync(abs);
      const realRel = relativeInside(fs.realpathSync(root), real);
      if (!realRel || fs.statSync(real).isDirectory()) return null;
      return real;
    }
  } catch (_) { return null; }
  return abs;
}
function waLidMapFileOrDefault(projectRoot, raw) {
  return resolveWaLidMapFile(projectRoot, raw) ||
    path.join(path.resolve(String(projectRoot || '.')),
      DEFAULT_WA_LID_MAP_FILE);
}

module.exports = {
  DEFAULT_WA_AUTH_FOLDER,
  DEFAULT_WA_LID_MAP_FILE,
  resolveWaAuthFolder,
  waAuthFolderOrDefault,
  resolveWaLidMapFile,
  waLidMapFileOrDefault
};
