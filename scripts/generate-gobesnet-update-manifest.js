'use strict';
/**
 * Buat ulang gobesnet-update.json sesudah mengedit file permanen GobesNet.
 * Pakai: node scripts/generate-gobesnet-update-manifest.js "catatan rilis"
 * Lalu upload file yang berubah + gobesnet-update.json ke GitHub Imam.
 * Imam tinggal pencet tombol Update GobesNet di menu Update.
 */
const fs = require('fs');
const path = require('path');
const { PERMANENT_FILES, MANIFEST_NAME, sha256, isTextPath, normalizeLineEndings } = require('../services/gobesnetUpdateService');

const root = path.resolve(__dirname, '..');
const now = new Date();
const version = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0'),
  String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0')
].join('.');

const verifyOnly = process.argv.includes('--verify-github');
const files = [];
for (const rel of verifyOnly ? [] : PERMANENT_FILES) {
  if (rel === MANIFEST_NAME) { files.push({ path: rel }); continue; }
  let buf = fs.readFileSync(path.join(root, rel));
  // Manifest selalu dihitung dari versi LF. File lokal CRLF ditulis ulang
  // ke LF agar lokal = manifest = GitHub raw (penyebab gagal ukuran cocok).
  if (isTextPath(rel)) {
    const lf = normalizeLineEndings(buf);
    if (!lf.equals(buf)) { fs.writeFileSync(path.join(root, rel), lf); console.log('CRLF -> LF:', rel); buf = lf; }
  }
  files.push({ path: rel, sha256: sha256(buf), size: buf.length });
}

let manifest;
if (verifyOnly) {
  manifest = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8'));
  files.push(...manifest.files);
  console.log('Verifikasi manifest versi ' + manifest.version + ' terhadap GitHub raw...');
} else {
  manifest = {
    version,
    notes: process.argv[2] || 'Update GobesNet',
    files
  };
  fs.writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
  console.log('gobesnet-update.json versi ' + version + ', ' + files.length + ' file permanen');
}

// Verifikasi sesudah upload: node scripts/generate-gobesnet-update-manifest.js --verify-github
// Membandingkan manifest lokal dengan GitHub raw; gagal bila ada file yang
// belum terupload / beda isi (manifest jangan diupload sebelum file-nya).
if (process.argv.includes('--verify-github')) {
  (async () => {
    const base = 'https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main';
    let bad = 0;
    for (const f of files) {
      if (f.path === MANIFEST_NAME) continue;
      const res = await fetch(base + '/' + f.path + '?gobesnet=' + Date.now());
      if (!res.ok) { console.log('BELUM ADA DI GITHUB:', f.path, 'HTTP', res.status); bad++; continue; }
      let buf = Buffer.from(await res.arrayBuffer());
      if (isTextPath(f.path)) buf = normalizeLineEndings(buf);
      if (buf.length !== f.size || sha256(buf) !== f.sha256) {
        console.log('BEDA DARI MANIFEST:', f.path, 'github', buf.length, 'manifest', f.size); bad++;
      }
    }
    console.log(bad ? ('GAGAL: ' + bad + ' file belum sama dengan GitHub') : 'OK: semua file manifest sama dengan GitHub raw');
    process.exit(bad ? 1 : 0);
  })().catch((e) => { console.error(e); process.exit(1); });
}
