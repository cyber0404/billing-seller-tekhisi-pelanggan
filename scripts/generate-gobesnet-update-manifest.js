'use strict';
/**
 * Buat ulang gobesnet-update.json sesudah mengedit file permanen GobesNet.
 * Pakai: node scripts/generate-gobesnet-update-manifest.js "catatan rilis"
 * Lalu upload file yang berubah + gobesnet-update.json ke GitHub Imam.
 * Imam tinggal pencet tombol Update GobesNet di menu Update.
 */
const fs = require('fs');
const path = require('path');
const { PERMANENT_FILES, MANIFEST_NAME, sha256 } = require('../services/gobesnetUpdateService');

const root = path.resolve(__dirname, '..');
const now = new Date();
const version = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0'),
  String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0')
].join('.');

const files = [];
for (const rel of PERMANENT_FILES) {
  if (rel === MANIFEST_NAME) { files.push({ path: rel }); continue; }
  const buf = fs.readFileSync(path.join(root, rel));
  files.push({ path: rel, sha256: sha256(buf), size: buf.length });
}

const manifest = {
  version,
  notes: process.argv[2] || 'Update GobesNet',
  files
};
fs.writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
console.log('gobesnet-update.json versi ' + version + ', ' + files.length + ' file permanen');
