#!/usr/bin/env node
'use strict';
/**
 * Buka arsip backup Telegram terenkripsi (.enc) di server baru /
 * darurat, tanpa panel. Kunci TIDAK lewat argumen (riwayat shell)
 * dan tidak ditampilkan:
 *   GOBESNET_BACKUP_KEY='...' node scripts/decrypt-gobesnet-backup.js berkas.enc [keluaran.tar.gz]
 * Kunci yang sama seperti saat backup dibuat: nilai env
 * SETTINGS_MASTER_KEY server lama, atau session_secret dari
 * settings.json server lama (salinan yang disimpan Imam terpisah).
 * Bila settings.json ada di folder aplikasi ini, session_secret-nya
 * ikut dicoba otomatis. Hasilnya tar.gz biasa berisi
 * backups/billing_db_*.db, backups/settings_*.json,
 * sesi WA, dan public/uploads.
 */
const fs = require('fs');
const path = require('path');
const backupSvc = require('../services/backupService');

async function main() {
  const inPath = process.argv[2];
  if (!inPath) {
    console.error('Pakai: node scripts/decrypt-gobesnet-backup.js berkas.enc [keluaran.tar.gz]');
    process.exitCode = 2;
    return;
  }
  const outPath = process.argv[3] ||
    path.basename(inPath).replace(/\.enc$/i, '');
  if (path.resolve(outPath) === path.resolve(inPath)) {
    console.error('Berkas keluaran tidak boleh sama dengan berkas .enc.');
    process.exitCode = 2;
    return;
  }
  if (fs.existsSync(outPath)) {
    console.error('Berkas keluaran sudah ada, tidak ditimpa: ' + outPath);
    process.exitCode = 2;
    return;
  }
  const result = await backupSvc.decryptBackupFile(inPath, outPath);
  console.log('Berhasil dibuka: ' + outPath + ' (' + result.size + ' byte).');
  console.log('Isi tar.gz: database, settings, sesi WA, uploads. ' +
    'Jaga berkas hasil ini seperti rahasia server, hapus sesudah restore.');
}
main().catch((e) => {
  console.error('Gagal: ' + e.message);
  process.exitCode = 1;
});
