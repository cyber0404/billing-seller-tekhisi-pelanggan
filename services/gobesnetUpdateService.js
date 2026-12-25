'use strict';
/**
 * Update GobesNet satu tombol.
 *
 * Alur: cek manifest di GitHub Imam -> kunci anti-dobel -> backup file kode
 * yang berubah -> download ke staging -> verifikasi sha256 + syntax ->
 * pasang atomik -> helper terpisah restart PM2 -> health check versi ->
 * rollback otomatis bila gagal -> backup lama dipangkas (simpan 5).
 *
 * Yang TIDAK pernah disentuh: settings.json, .env, database/, data/,
 * sesi WhatsApp (auth_info_baileys), public/uploads, public/downloads (APK),
 * android-app/, android-tv-noc/, package.json/package-lock.json.
 * Manifest boleh menyebut file permanen di bawah ATAU file kode baru di
 * folder kode yang aman, supaya versi lama tidak menolak file sah baru.
 * Path data/rahasia tetap ditolak mutlak.
 *
 * package.json TIDAK dipasang tombol ini. Beda metadata (nama/deskripsi/
 * author/scripts) atau rentang versi dependensi yang SUDAH ada di server
 * tidak menolak update (kasus nyata: package.json live upstream vs
 * GitHub GobesNet). Update hanya ditolak bila GitHub menambah dependensi
 * runtime baru yang belum ada di server, karena itu perlu npm install.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main';
const MANIFEST_NAME = 'gobesnet-update.json';
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const KEEP_BACKUPS = 2; // disk STB kecil: rollback cukup 2 terbaru
const LOCK_DIR_NAME = '.gobesnet-update.lockdir';
// Helper terlama: restart + health 45 dtk + rollback + health 45 dtk.
// Kunci dianggap basi jauh sesudah itu, jadi klik dobel selama helper
// bekerja selalu ditolak, tetapi kunci yatim tidak mengunci selamanya.
const LOCK_STALE_MS = 15 * 60 * 1000;
// Helper menulis heartbeat ke lock tiap beberapa detik. Heartbeat lebih
// tua dari ini berarti helper macet/mati, tetapi lock baru dilepas paksa
// sesudah LOCK_STALE_MS bila pid-nya masih hidup (jangan ganggu helper
// yang benar-benar jalan; restart spawnSync terlama 60 detik).
const HEARTBEAT_STALE_MS = 3 * 60 * 1000;
// Lock versi lama tidak mencatat pid helper (pid = server lama yang mati
// sesudah restart) padahal helper lama mungkin masih health-check /
// rollback (maks +-3,5 menit). Beri tenggang sebelum dianggap basi.
const LEGACY_LOCK_GRACE_MS = 5 * 60 * 1000;
// Status restarting tanpa lock: beri waktu helper menulis hasil akhir
// sebelum direkonsiliasi, agar tidak balapan dengan helper yang selesai.
const RESTARTING_LOCK_MISSING_GRACE_MS = 30 * 1000;

// Baseline package.json/package-lock yang dikenal kompatibel dengan kode
// GobesNet saat ini. Server live Imam masih memakai package.json upstream
// (nama botlokal-customer-portal, better-sqlite3 ^11) sedangkan GitHub
// GobesNet memakai nama GobesNet + better-sqlite3 ^12; daftar dependensi
// runtime-nya sama. Manifest bootstrap memakai sidik jari baseline live
// sebagai packageJson/packageLock supaya updater lama (yang membandingkan
// sidik jari manifest dengan file server) tidak menolak update, dan
// updater baru menerima semua baseline ini + perbandingan semantik.
const KNOWN_PACKAGE_JSON_BASELINES = [
  { sha256: '7e13df7d701495849da6a29ae1f5fe6928e8134d7f30ddb5c1d5147eb6740854', size: 1339, label: 'upstream live' },
  { sha256: 'ef5dc45ca612383a1c99d3d0f0654e7bba0574cd075645f7828ef128e438003d', size: 1429, label: 'GobesNet GitHub' },
  { sha256: 'aaa9c42747f3e9a7adf79ae52e867641552f7e1b88daf8a33396edad00abc33c', size: 1322, label: 'GobesNet varian scripts check' },
  { sha256: 'b309ec1c5a822febe11fcf4900129fca0b7b8a4e8662bafd6a1bf4ae470707fe', size: 1474, label: 'GobesNet varian lokal' }
];
const KNOWN_PACKAGE_LOCK_BASELINES = [
  { sha256: '708da26f42cc97fcc44768aacfff41264305bb5ce9b9c804c70b2e41e7de63bd', size: 246923, label: 'upstream live' },
  { sha256: '4e38aecd6be64861ba8d90c44956a485ecaf7b23fcc732f62e307d6025eed7c7', size: 246967, label: 'GobesNet GitHub' },
  { sha256: 'b26f3e6c70b29edf5b83397eff2b165137d1786da5141a18123e04d75f777ee7', size: 246999, label: 'GobesNet varian lokal' }
];

// Semua file kode aman yang ada saat ini. Generator manifest menemukan
// file secara otomatis (discoverPermanentFiles) dan tes memastikan daftar
// ini sama persis dengan hasil penemuan, jadi file baru tidak terlewat.
const PERMANENT_FILES = [
  '.env.example',
  '.gitattributes',
  '.gitignore',
  'LICENSE',
  'NOTICE',
  'README.md',
  'app-customer.js',
  'config/customerTag.js',
  'config/database.js',
  'config/donationQris.js',
  'config/genieacs-commands.js',
  'config/genieacs.js',
  'config/i18n.js',
  'config/logger.js',
  'config/premiumActivation.js',
  'config/settingsAudit.js',
  'config/settingsEncryption.js',
  'config/settingsManager.js',
  'config/settingsValidator.js',
  'config/sidebarPremium.js',
  'docs/DEPLOY-STB.md',
  'docs/MATRIKS-NOTIFIKASI-WEB-APK-NOC-TELEGRAM-WA.md',
  'docs/PORTAL-ISOLIR-MIKROTIK.md',
  'docs/apk/gobesnet-billing-v153.b64.01.txt',
  'docs/apk/gobesnet-billing-v153.b64.02.txt',
  'docs/apk/gobesnet-billing-v153.b64.03.txt',
  'docs/apk/gobesnet-billing-v153.b64.04.txt',
  'docs/apk/gobesnet-billing-v153.b64.05.txt',
  'docs/apk/gobesnet-billing-v153.b64.06.txt',
  'docs/apk/gobesnet-billing-v153.b64.07.txt',
  'docs/apk/gobesnet-billing-v153.b64.08.txt',
  'docs/apk/gobesnet-billing-v153.b64.09.txt',
  'docs/apk/gobesnet-billing-v153.b64.10.txt',
  'docs/apk/gobesnet-billing-v153.json',
  'docs/apk/gobesnet-billing-v154.b64.01.txt',
  'docs/apk/gobesnet-billing-v154.b64.02.txt',
  'docs/apk/gobesnet-billing-v154.b64.03.txt',
  'docs/apk/gobesnet-billing-v154.b64.04.txt',
  'docs/apk/gobesnet-billing-v154.b64.05.txt',
  'docs/apk/gobesnet-billing-v154.b64.06.txt',
  'docs/apk/gobesnet-billing-v154.b64.07.txt',
  'docs/apk/gobesnet-billing-v154.b64.08.txt',
  'docs/apk/gobesnet-billing-v154.b64.09.txt',
  'docs/apk/gobesnet-billing-v154.b64.10.txt',
  'docs/apk/gobesnet-billing-v154.json',
  'docs/apk/gobesnet-billing-v155.b64.01.txt',
  'docs/apk/gobesnet-billing-v155.b64.02.txt',
  'docs/apk/gobesnet-billing-v155.b64.03.txt',
  'docs/apk/gobesnet-billing-v155.b64.04.txt',
  'docs/apk/gobesnet-billing-v155.b64.05.txt',
  'docs/apk/gobesnet-billing-v155.b64.06.txt',
  'docs/apk/gobesnet-billing-v155.b64.07.txt',
  'docs/apk/gobesnet-billing-v155.b64.08.txt',
  'docs/apk/gobesnet-billing-v155.b64.09.txt',
  'docs/apk/gobesnet-billing-v155.b64.10.txt',
  'docs/apk/gobesnet-billing-v155.json',
  'docs/apk/gobesnet-billing-v156.b64.01.txt',
  'docs/apk/gobesnet-billing-v156.b64.02.txt',
  'docs/apk/gobesnet-billing-v156.b64.03.txt',
  'docs/apk/gobesnet-billing-v156.b64.04.txt',
  'docs/apk/gobesnet-billing-v156.b64.05.txt',
  'docs/apk/gobesnet-billing-v156.b64.06.txt',
  'docs/apk/gobesnet-billing-v156.b64.07.txt',
  'docs/apk/gobesnet-billing-v156.b64.08.txt',
  'docs/apk/gobesnet-billing-v156.b64.09.txt',
  'docs/apk/gobesnet-billing-v156.b64.10.txt',
  'docs/apk/gobesnet-billing-v156.json',
  'docs/apk/gobesnet-billing-v157.b64.01.txt',
  'docs/apk/gobesnet-billing-v157.b64.02.txt',
  'docs/apk/gobesnet-billing-v157.b64.03.txt',
  'docs/apk/gobesnet-billing-v157.b64.04.txt',
  'docs/apk/gobesnet-billing-v157.b64.05.txt',
  'docs/apk/gobesnet-billing-v157.b64.06.txt',
  'docs/apk/gobesnet-billing-v157.b64.07.txt',
  'docs/apk/gobesnet-billing-v157.b64.08.txt',
  'docs/apk/gobesnet-billing-v157.b64.09.txt',
  'docs/apk/gobesnet-billing-v157.b64.10.txt',
  'docs/apk/gobesnet-billing-v157.json',
  'docs/apk/gobesnet-billing-v158.b64.01.txt',
  'docs/apk/gobesnet-billing-v158.b64.02.txt',
  'docs/apk/gobesnet-billing-v158.b64.03.txt',
  'docs/apk/gobesnet-billing-v158.b64.04.txt',
  'docs/apk/gobesnet-billing-v158.b64.05.txt',
  'docs/apk/gobesnet-billing-v158.b64.06.txt',
  'docs/apk/gobesnet-billing-v158.b64.07.txt',
  'docs/apk/gobesnet-billing-v158.b64.08.txt',
  'docs/apk/gobesnet-billing-v158.b64.09.txt',
  'docs/apk/gobesnet-billing-v158.b64.10.txt',
  'docs/apk/gobesnet-billing-v158.json',
  'docs/apk/gobesnet-billing-v159.b64.01.txt',
  'docs/apk/gobesnet-billing-v159.b64.02.txt',
  'docs/apk/gobesnet-billing-v159.b64.03.txt',
  'docs/apk/gobesnet-billing-v159.b64.04.txt',
  'docs/apk/gobesnet-billing-v159.b64.05.txt',
  'docs/apk/gobesnet-billing-v159.b64.06.txt',
  'docs/apk/gobesnet-billing-v159.b64.07.txt',
  'docs/apk/gobesnet-billing-v159.b64.08.txt',
  'docs/apk/gobesnet-billing-v159.b64.09.txt',
  'docs/apk/gobesnet-billing-v159.b64.10.txt',
  'docs/apk/gobesnet-billing-v159.json',
  'docs/apk/gobesnet-billing-v160.b64.01.txt',
  'docs/apk/gobesnet-billing-v160.b64.02.txt',
  'docs/apk/gobesnet-billing-v160.b64.03.txt',
  'docs/apk/gobesnet-billing-v160.b64.04.txt',
  'docs/apk/gobesnet-billing-v160.b64.05.txt',
  'docs/apk/gobesnet-billing-v160.b64.06.txt',
  'docs/apk/gobesnet-billing-v160.b64.07.txt',
  'docs/apk/gobesnet-billing-v160.b64.08.txt',
  'docs/apk/gobesnet-billing-v160.b64.09.txt',
  'docs/apk/gobesnet-billing-v160.b64.10.txt',
  'docs/apk/gobesnet-billing-v160.json',
  'docs/apk/gobesnet-billing-v161.b64.01.txt',
  'docs/apk/gobesnet-billing-v161.b64.02.txt',
  'docs/apk/gobesnet-billing-v161.b64.03.txt',
  'docs/apk/gobesnet-billing-v161.b64.04.txt',
  'docs/apk/gobesnet-billing-v161.b64.05.txt',
  'docs/apk/gobesnet-billing-v161.b64.06.txt',
  'docs/apk/gobesnet-billing-v161.b64.07.txt',
  'docs/apk/gobesnet-billing-v161.b64.08.txt',
  'docs/apk/gobesnet-billing-v161.b64.09.txt',
  'docs/apk/gobesnet-billing-v161.b64.10.txt',
  'docs/apk/gobesnet-billing-v161.json',
  'docs/apk/gobesnet-billing-v162.b64.01.txt',
  'docs/apk/gobesnet-billing-v162.b64.02.txt',
  'docs/apk/gobesnet-billing-v162.b64.03.txt',
  'docs/apk/gobesnet-billing-v162.b64.04.txt',
  'docs/apk/gobesnet-billing-v162.b64.05.txt',
  'docs/apk/gobesnet-billing-v162.b64.06.txt',
  'docs/apk/gobesnet-billing-v162.b64.07.txt',
  'docs/apk/gobesnet-billing-v162.b64.08.txt',
  'docs/apk/gobesnet-billing-v162.b64.09.txt',
  'docs/apk/gobesnet-billing-v162.b64.10.txt',
  'docs/apk/gobesnet-billing-v162.json',
  'docs/apk/gobesnet-billing-v163.b64.01.txt',
  'docs/apk/gobesnet-billing-v163.b64.02.txt',
  'docs/apk/gobesnet-billing-v163.b64.03.txt',
  'docs/apk/gobesnet-billing-v163.b64.04.txt',
  'docs/apk/gobesnet-billing-v163.b64.05.txt',
  'docs/apk/gobesnet-billing-v163.b64.06.txt',
  'docs/apk/gobesnet-billing-v163.b64.07.txt',
  'docs/apk/gobesnet-billing-v163.b64.08.txt',
  'docs/apk/gobesnet-billing-v163.b64.09.txt',
  'docs/apk/gobesnet-billing-v163.b64.10.txt',
  'docs/apk/gobesnet-billing-v163.json',
  'docs/apk/gobesnet-billing-v164.b64.01.txt',
  'docs/apk/gobesnet-billing-v164.b64.02.txt',
  'docs/apk/gobesnet-billing-v164.b64.03.txt',
  'docs/apk/gobesnet-billing-v164.b64.04.txt',
  'docs/apk/gobesnet-billing-v164.b64.05.txt',
  'docs/apk/gobesnet-billing-v164.b64.06.txt',
  'docs/apk/gobesnet-billing-v164.b64.07.txt',
  'docs/apk/gobesnet-billing-v164.b64.08.txt',
  'docs/apk/gobesnet-billing-v164.b64.09.txt',
  'docs/apk/gobesnet-billing-v164.b64.10.txt',
  'docs/apk/gobesnet-billing-v164.json',
  'docs/apk/gobesnet-billing-v165.b64.01.txt',
  'docs/apk/gobesnet-billing-v165.b64.02.txt',
  'docs/apk/gobesnet-billing-v165.b64.03.txt',
  'docs/apk/gobesnet-billing-v165.b64.04.txt',
  'docs/apk/gobesnet-billing-v165.b64.05.txt',
  'docs/apk/gobesnet-billing-v165.b64.06.txt',
  'docs/apk/gobesnet-billing-v165.b64.07.txt',
  'docs/apk/gobesnet-billing-v165.b64.08.txt',
  'docs/apk/gobesnet-billing-v165.b64.09.txt',
  'docs/apk/gobesnet-billing-v165.b64.10.txt',
  'docs/apk/gobesnet-billing-v165.json',
  'docs/apk/gobesnet-billing-v166.b64.01.txt',
  'docs/apk/gobesnet-billing-v166.b64.02.txt',
  'docs/apk/gobesnet-billing-v166.b64.03.txt',
  'docs/apk/gobesnet-billing-v166.b64.04.txt',
  'docs/apk/gobesnet-billing-v166.b64.05.txt',
  'docs/apk/gobesnet-billing-v166.b64.06.txt',
  'docs/apk/gobesnet-billing-v166.b64.07.txt',
  'docs/apk/gobesnet-billing-v166.b64.08.txt',
  'docs/apk/gobesnet-billing-v166.b64.09.txt',
  'docs/apk/gobesnet-billing-v166.b64.10.txt',
  'docs/apk/gobesnet-billing-v166.json',
  'docs/apk/gobesnet-billing-v167.b64.01.txt',
  'docs/apk/gobesnet-billing-v167.b64.02.txt',
  'docs/apk/gobesnet-billing-v167.b64.03.txt',
  'docs/apk/gobesnet-billing-v167.b64.04.txt',
  'docs/apk/gobesnet-billing-v167.b64.05.txt',
  'docs/apk/gobesnet-billing-v167.b64.06.txt',
  'docs/apk/gobesnet-billing-v167.b64.07.txt',
  'docs/apk/gobesnet-billing-v167.b64.08.txt',
  'docs/apk/gobesnet-billing-v167.b64.09.txt',
  'docs/apk/gobesnet-billing-v167.b64.10.txt',
  'docs/apk/gobesnet-billing-v167.json',
  'docs/apk/gobesnet-billing-v168.b64.01.txt',
  'docs/apk/gobesnet-billing-v168.b64.02.txt',
  'docs/apk/gobesnet-billing-v168.b64.03.txt',
  'docs/apk/gobesnet-billing-v168.b64.04.txt',
  'docs/apk/gobesnet-billing-v168.b64.05.txt',
  'docs/apk/gobesnet-billing-v168.b64.06.txt',
  'docs/apk/gobesnet-billing-v168.b64.07.txt',
  'docs/apk/gobesnet-billing-v168.b64.08.txt',
  'docs/apk/gobesnet-billing-v168.b64.09.txt',
  'docs/apk/gobesnet-billing-v168.b64.10.txt',
  'docs/apk/gobesnet-billing-v168.json',
  'docs/apk/gobesnet-noc-tv-v109.b64.01.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.02.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.03.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.04.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.05.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.06.txt',
  'docs/apk/gobesnet-noc-tv-v109.b64.07.txt',
  'docs/apk/gobesnet-noc-tv-v109.json',
  'docs/apk/gobesnet-noc-tv-v110.b64.01.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.02.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.03.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.04.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.05.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.06.txt',
  'docs/apk/gobesnet-noc-tv-v110.b64.07.txt',
  'docs/apk/gobesnet-noc-tv-v110.json',
  'docs/screenshots/dashboard-omzet.svg',
  'docs/screenshots/laporan-voucher-seller.svg',
  'docs/screenshots/noc-live.svg',
  'docs/screenshots/peta-jaringan.svg',
  'docs/screenshots/portal-pelanggan.svg',
  'docs/screenshots/teknisi-seller.svg',
  'env-example.txt',
  'gobesnet-branding.sh',
  'gobesnet-update.json',
  'locales/en.json',
  'locales/id.json',
  'middleware/attendanceUpload.js',
  'middleware/errorHandler.js',
  'middleware/rateLimiter.js',
  'middleware/settingsMiddleware.js',
  'public/app-version.json',
  'public/css/admin.css',
  'public/css/style.css',
  'public/favicon.ico',
  'public/googlede60a51e83cbbf1b.html',
  'public/img/hero.png',
  'public/img/logo-billing-rtrw.png',
  'public/img/logo-gn.png',
  'public/img/logo-voucher-gobesnet.svg',
  'public/img/logo.png',
  'public/img/pwa-192.png',
  'public/img/pwa-512.png',
  'public/img/pwa-icon.svg',
  'public/img/qris-donasi-gobesnet.jpg',
  'public/js/chart.umd.js',
  'public/js/gobes-audio.js',
  'public/js/gobes-error-text.js',
  'public/js/gobes-ui.js',
  'public/js/soundbox.js',
  'public/js/web-notifications.js',
  'public/kebijakan-privasi.html',
  'public/manifest.webmanifest',
  'public/noc-app-version.json',
  'public/privacy-policy.html',
  'public/privacy.html',
  'public/sw.js',
  'public/terms-of-service.html',
  'public/terms.html',
  'routes/acsPortal.js',
  'routes/adminPortal.js',
  'routes/agentPortal.js',
  'routes/collectorPortal.js',
  'routes/customerAPI.js',
  'routes/customerPortal.js',
  'routes/financePortal.js',
  'routes/settingsAPI.js',
  'routes/techPortal.js',
  'scripts/generate-activation-code.js',
  'scripts/generate-gobesnet-update-manifest.js',
  'scripts/security-audit.sh',
  'scripts/sysadmin-upgrade.sh',
  'scripts/test-acs-noc-public-status.js',
  'scripts/test-acs-radius-isolir.js',
  'scripts/test-admin-administrator-seller-20261223.js',
  'scripts/test-admin-dashboard-v147.js',
  'scripts/test-admin-kasir-seller-uang-20261224.js',
  'scripts/test-admin-password-tampil-penuh.js',
  'scripts/test-admin-shell-audit.js',
  'scripts/test-anti-spam-notif.js',
  'scripts/test-antrean-20261221.js',
  'scripts/test-ap-voucher.js',
  'scripts/test-api-kontrak-dasbor.js',
  'scripts/test-apk-admin-teknisi-20261224.js',
  'scripts/test-apk-download-notes-20261225.js',
  'scripts/test-apk-role-notifikasi-bruteforce.js',
  'scripts/test-apk-sederhana-langkah.js',
  'scripts/test-apk-update-sha-20261223.js',
  'scripts/test-arsip-chat-tiket.js',
  'scripts/test-audit-051709.js',
  'scripts/test-audit-055138.js',
  'scripts/test-audit-065716-gambar-router.js',
  'scripts/test-audit-065716-noc-alert.js',
  'scripts/test-audit-065716-voucher.js',
  'scripts/test-audit-090929-peta-noc.js',
  'scripts/test-audit-093909-noc-peta.js',
  'scripts/test-audit-102444-ap-noc-secret.js',
  'scripts/test-audit-115308.js',
  'scripts/test-audit-120257.js',
  'scripts/test-audit-122303.js',
  'scripts/test-audit-152318-label-jam.js',
  'scripts/test-audit-155133-sisa.js',
  'scripts/test-audit-174145-isolir.js',
  'scripts/test-audit-175901.js',
  'scripts/test-audit-182903-noc.js',
  'scripts/test-audit-183826.js',
  'scripts/test-audit-185903-noc-dom.js',
  'scripts/test-audit-20261222-064118.js',
  'scripts/test-audit-20261223-teknisi-admin.js',
  'scripts/test-audit-204048.js',
  'scripts/test-audit-204859.js',
  'scripts/test-audit-admin-keseluruhan.js',
  'scripts/test-audit-admin-seller-kasir-teknisi-20261223.js',
  'scripts/test-audit-akhir-teknisi-notifikasi-v162.js',
  'scripts/test-audit-dashboard-paket.js',
  'scripts/test-audit-final-uang-v162-20261225.js',
  'scripts/test-audit-fokus-b.js',
  'scripts/test-audit-fokus-c.js',
  'scripts/test-audit-lanjutan.js',
  'scripts/test-audit-olt-backup-secret.js',
  'scripts/test-audit-putaran10-v162-20261224.js',
  'scripts/test-audit-putaran11-data-status-v162-20261224.js',
  'scripts/test-audit-putaran11-uang-v162-20261224.js',
  'scripts/test-audit-putaran11-webview-peta.js',
  'scripts/test-audit-putaran12-integrasi-sisa.js',
  'scripts/test-audit-putaran12-tampilan-data-status.js',
  'scripts/test-audit-putaran12-teknisi-notifikasi.js',
  'scripts/test-audit-putaran12-uang-server.js',
  'scripts/test-audit-putaran12-webhook-voice-portal.js',
  'scripts/test-audit-putaran13-integrasi-sisa.js',
  'scripts/test-audit-putaran13-tampilan-android.js',
  'scripts/test-audit-putaran13-teknisi-notifikasi.js',
  'scripts/test-audit-putaran13-uang-gateway-ai.js',
  'scripts/test-audit-putaran14-integrasi-sisa.js',
  'scripts/test-audit-putaran14-notifikasi-monitoring.js',
  'scripts/test-audit-putaran14-tampilan-1.js',
  'scripts/test-audit-putaran14-teknisi-spk-absen-webview-peta-cindy-main.js',
  'scripts/test-audit-putaran14-uang-wa-ai.js',
  'scripts/test-audit-putaran15-tampilan-1.js',
  'scripts/test-audit-putaran15-teknisi-notifikasi.js',
  'scripts/test-audit-putaran15-uang-20261224.js',
  'scripts/test-audit-putaran16-tampilan.js',
  'scripts/test-audit-putaran16-teknisi.js',
  'scripts/test-audit-putaran16-uang.js',
  'scripts/test-audit-putaran17-tampilan.js',
  'scripts/test-audit-putaran17-teknisi.js',
  'scripts/test-audit-putaran17-uang.js',
  'scripts/test-audit-putaran18-tampilan.js',
  'scripts/test-audit-putaran18-teknisi.js',
  'scripts/test-audit-putaran18-uang.js',
  'scripts/test-audit-putaran19-tampilan.js',
  'scripts/test-audit-putaran19-teknisi.js',
  'scripts/test-audit-putaran19-uang.js',
  'scripts/test-audit-putaran2-20261223.js',
  'scripts/test-audit-putaran2-v162-20261224.js',
  'scripts/test-audit-putaran20-tampilan.js',
  'scripts/test-audit-putaran20-teknisi.js',
  'scripts/test-audit-putaran20-uang.js',
  'scripts/test-audit-putaran21-tampilan.js',
  'scripts/test-audit-putaran21-teknisi.js',
  'scripts/test-audit-putaran21-uang.js',
  'scripts/test-audit-putaran22-tampilan.js',
  'scripts/test-audit-putaran22-teknisi.js',
  'scripts/test-audit-putaran22-uang.js',
  'scripts/test-audit-putaran23-tampilan.js',
  'scripts/test-audit-putaran23-teknisi.js',
  'scripts/test-audit-putaran23-uang.js',
  'scripts/test-audit-putaran24-tampilan.js',
  'scripts/test-audit-putaran24-teknisi.js',
  'scripts/test-audit-putaran24-uang.js',
  'scripts/test-audit-putaran25-tampilan.js',
  'scripts/test-audit-putaran25-teknisi.js',
  'scripts/test-audit-putaran25-uang.js',
  'scripts/test-audit-putaran26-tampilan.js',
  'scripts/test-audit-putaran26-teknisi.js',
  'scripts/test-audit-putaran26-uang.js',
  'scripts/test-audit-putaran27-tampilan.js',
  'scripts/test-audit-putaran27-teknisi.js',
  'scripts/test-audit-putaran27-uang.js',
  'scripts/test-audit-putaran28-tampilan.js',
  'scripts/test-audit-putaran28-teknisi.js',
  'scripts/test-audit-putaran28-uang.js',
  'scripts/test-audit-putaran29-tampilan.js',
  'scripts/test-audit-putaran29-teknisi.js',
  'scripts/test-audit-putaran29-uang.js',
  'scripts/test-audit-putaran3-v162-20261224.js',
  'scripts/test-audit-putaran30-tampilan.js',
  'scripts/test-audit-putaran30-teknisi.js',
  'scripts/test-audit-putaran30-uang.js',
  'scripts/test-audit-putaran31-tampilan.js',
  'scripts/test-audit-putaran31-teknisi.js',
  'scripts/test-audit-putaran31-uang.js',
  'scripts/test-audit-putaran4-v162-20261224.js',
  'scripts/test-audit-putaran5-v162-20261224.js',
  'scripts/test-audit-putaran6-v162-20261224.js',
  'scripts/test-audit-putaran7-v162-20261224.js',
  'scripts/test-audit-putaran8-v162-20261224.js',
  'scripts/test-audit-putaran9-v162-20261224.js',
  'scripts/test-audit-round2.js',
  'scripts/test-audit-round3.js',
  'scripts/test-audit-secret-livechat-voucher.js',
  'scripts/test-audit-ui-typo.js',
  'scripts/test-audit-ulang-v162-20261224.js',
  'scripts/test-backup-voucher-mismatch.js',
  'scripts/test-baterai-teknisi.js',
  'scripts/test-cetak-voucher-mikhmon-mks.js',
  'scripts/test-chat-teknisi-pelanggan.js',
  'scripts/test-checklist-sop-teknisi.js',
  'scripts/test-cindy-perintah-pendek-v166.js',
  'scripts/test-customer-login-p0p1.js',
  'scripts/test-darurat-massal-teknisi.js',
  'scripts/test-dashboard-alignment.js',
  'scripts/test-dashboard-apk-v163-20261225.js',
  'scripts/test-digiflazz-log-privasi.js',
  'scripts/test-donation-qris.js',
  'scripts/test-formulir-teknisi-tanpa-tanda-tangan.js',
  'scripts/test-fullscreen-peta-noc.js',
  'scripts/test-generate-paket-lama-nonaktif-20261225.js',
  'scripts/test-gobes-ui.js',
  'scripts/test-gobesnet-update.js',
  'scripts/test-google-verifikasi-search-console.js',
  'scripts/test-gps-palsu-teknisi.js',
  'scripts/test-gps-teknisi-wajib.js',
  'scripts/test-hotspot-voucher-router.js',
  'scripts/test-isolir-qris-default2-delay15.js',
  'scripts/test-isolir-template-jeda-satu-sumber.js',
  'scripts/test-kamera-crud-update-20261223.js',
  'scripts/test-kata-kasar-chat.js',
  'scripts/test-konfirmasi-barang-wa-selesai.js',
  'scripts/test-link-rusak.js',
  'scripts/test-logo-gobesnet.js',
  'scripts/test-matriks-notifikasi-role-20261223.js',
  'scripts/test-menu-audit.js',
  'scripts/test-monitoring-label-desimal-wib.js',
  'scripts/test-monitoring-teknisi-20261223.js',
  'scripts/test-no-white-flash.js',
  'scripts/test-noc-absen-teknisi.js',
  'scripts/test-noc-acs-ont-layout.js',
  'scripts/test-noc-ai-chat.js',
  'scripts/test-noc-anti-tumpang-tindih-170216.js',
  'scripts/test-noc-audit-074414.js',
  'scripts/test-noc-audit-080254.js',
  'scripts/test-noc-audit-084814.js',
  'scripts/test-noc-audit-1920x959.js',
  'scripts/test-noc-audit-20261223.js',
  'scripts/test-noc-data-cepat-20261225.js',
  'scripts/test-noc-display.js',
  'scripts/test-noc-ont-offline.js',
  'scripts/test-noc-ont-rincian-layout.js',
  'scripts/test-noc-pon-health.js',
  'scripts/test-noc-rapi-171554.js',
  'scripts/test-noc-responsif-20261223.js',
  'scripts/test-noc-rombak-satu-layar-20261225.js',
  'scripts/test-noc-satu-layar-164750.js',
  'scripts/test-noc-sejajar-atas.js',
  'scripts/test-noc-speedometer-satu-counter.js',
  'scripts/test-noc-top-panels.js',
  'scripts/test-noc-tv-voice-20261223.js',
  'scripts/test-noc-user-presence.js',
  'scripts/test-noc-voice-data-20261223.js',
  'scripts/test-noc-wallboard-format-label-layout.js',
  'scripts/test-notifikasi-apk-latar-20261224.js',
  'scripts/test-olt-profiles.js',
  'scripts/test-outage-verification.js',
  'scripts/test-penilaian-pelanggan.js',
  'scripts/test-peta-ap-refresh-20261223.js',
  'scripts/test-peta-audit-080254.js',
  'scripts/test-peta-saran-maps-20261223.js',
  'scripts/test-peta-strip-urutan-odp-seller.js',
  'scripts/test-peta-voucher-audit-080254.js',
  'scripts/test-piutang-voucher-batch.js',
  'scripts/test-portal-isolir-captive.js',
  'scripts/test-premium-lock.js',
  'scripts/test-public-pages.js',
  'scripts/test-qr-login-voucher-cetak.js',
  'scripts/test-router-filter-noc-banner.js',
  'scripts/test-router-radius-monitoring.js',
  'scripts/test-sapaan-semua-wa-pelanggan.js',
  'scripts/test-sapaan-tema-tombol-absensi-gateway-dashboard-20261225.js',
  'scripts/test-satu-sumber-angka-20261223.js',
  'scripts/test-screenshot-rx-speedtest.js',
  'scripts/test-seller-password-reveal.js',
  'scripts/test-sesi-peran-snapshot-20261223.js',
  'scripts/test-simpel-maps-20261223.js',
  'scripts/test-sisa-audit-kode-unik-generate.js',
  'scripts/test-snapshot-30detik-v166.js',
  'scripts/test-stok-offline-kritis.js',
  'scripts/test-stok-sinkron-web-apk-20261223.js',
  'scripts/test-subset-ap-interface-cert.js',
  'scripts/test-tech-daily-admin-report.js',
  'scripts/test-tech-eta.js',
  'scripts/test-tech-geofence.js',
  'scripts/test-tech-live-location.js',
  'scripts/test-tech-route-history.js',
  'scripts/test-tech-stock-holding.js',
  'scripts/test-tech-stock-report.js',
  'scripts/test-tech-stock-transfer.js',
  'scripts/test-teknisi-sisa-20261224.js',
  'scripts/test-telegram-routing-anti-spam.js',
  'scripts/test-telepon-wa-pelanggan.js',
  'scripts/test-template-chat-sopan.js',
  'scripts/test-template-pengingat-qris-manual.js',
  'scripts/test-ticket-greeting.js',
  'scripts/test-tiket-lebih-4-jam.js',
  'scripts/test-topology-map.js',
  'scripts/test-traffic-label-jujur.js',
  'scripts/test-traffic-voucher-interface.js',
  'scripts/test-ux-daftar-besar.js',
  'scripts/test-v164-kasir-teknisi-cindy.js',
  'scripts/test-v165-scroll-tugas-teknisi.js',
  'scripts/test-voucher-audit-source.js',
  'scripts/test-voucher-batch-delete-mikrotik.js',
  'scripts/test-voucher-batch-label-print-seller.js',
  'scripts/test-voucher-comment-mikhmon.js',
  'scripts/test-voucher-generate-harga-profil.js',
  'scripts/test-voucher-kasir-angka.js',
  'scripts/test-voucher-panjang-default-8.js',
  'scripts/test-voucher-report-finance.js',
  'scripts/test-voucher-router-tujuan.js',
  'scripts/test-voucher-sales-report.js',
  'scripts/test-voucher-seller-isolir-backup.js',
  'scripts/test-wa-absen-tiket-laporan-pendaftaran-monitoring-20261223.js',
  'scripts/test-wa-guard-anti-spam.js',
  'scripts/test-wa-popup-seller-20261224.js',
  'scripts/test-wa-selesai-apk-sync-20261223.js',
  'scripts/test-wa-spam-baseline-antrean.js',
  'scripts/test-wa-tiket-selesai-20261223.js',
  'scripts/test-web-notifications-20261225.js',
  'services/acsServerService.js',
  'services/adminAiTools.js',
  'services/adminNotifyService.js',
  'services/adminService.js',
  'services/agentService.js',
  'services/anomalyHealthService.js',
  'services/apVoucherService.js',
  'services/areaService.js',
  'services/attendanceService.js',
  'services/auditTrailService.js',
  'services/backupService.js',
  'services/billingService.js',
  'services/bruteUnblockService.js',
  'services/cindyCommandService.js',
  'services/cronService.js',
  'services/customerDeviceService.js',
  'services/customerService.js',
  'services/customerTicketRatingService.js',
  'services/dashboardSnapshotService.js',
  'services/diagnosticsService.js',
  'services/fonnteWhatsappService.js',
  'services/gobesnetUpdateHelper.js',
  'services/gobesnetUpdateService.js',
  'services/hourlyReportService.js',
  'services/inventoryService.js',
  'services/metaWhatsappService.js',
  'services/mikrotikService.js',
  'services/moneyAudit32Service.js',
  'services/moneyAudit33Service.js',
  'services/moneyAudit34Service.js',
  'services/moneyAudit35Service.js',
  'services/moneyReversalService.js',
  'services/monitoringService.js',
  'services/morningBriefingService.js',
  'services/nocService.js',
  'services/nocVoiceService.js',
  'services/odpService.js',
  'services/oltService.js',
  'services/onuProvisionService.js',
  'services/outageWatchdogService.js',
  'services/paymentNotifyService.js',
  'services/paymentService.js',
  'services/payrollService.js',
  'services/pdfInvoiceService.js',
  'services/radiusServerService.js',
  'services/securityWatchdogService.js',
  'services/selfHealingService.js',
  'services/sidebarMenuService.js',
  'services/soundboxService.js',
  'services/sysadminService.js',
  'services/techBatteryService.js',
  'services/techDailyAdminReportService.js',
  'services/techGeofenceService.js',
  'services/techGpsAlertService.js',
  'services/techGpsIntegrityService.js',
  'services/techLocationService.js',
  'services/techMonitoringService.js',
  'services/techRouteHistoryService.js',
  'services/techService.js',
  'services/techStockHoldingService.js',
  'services/techStockReportService.js',
  'services/techStockTransferService.js',
  'services/techWaNotifyService.js',
  'services/telegramAiService.js',
  'services/telegramBot.js',
  'services/ticketChatArchiveService.js',
  'services/ticketChatService.js',
  'services/ticketService.js',
  'services/topologyService.js',
  'services/uniqueCodeService.js',
  'services/usageService.js',
  'services/voiceTtsService.js',
  'services/voucherCacheWarmer.js',
  'services/voucherOmzetService.js',
  'services/voucherPaymentService.js',
  'services/waLidStore.js',
  'services/whatsappBot.mjs',
  'services/whatsappService.js',
  'settings.example.json',
  'update.sh',
  'utils/acsSources.js',
  'utils/activateResult.js',
  'utils/adminDashboardFinance.js',
  'utils/agentPriceBatch.js',
  'utils/agentTransactionSummary.js',
  'utils/appMapCookie.js',
  'utils/attendanceRules.js',
  'utils/attendanceSelfie.js',
  'utils/backupSchedule.js',
  'utils/birthDate.js',
  'utils/cashInReport.js',
  'utils/chatProfanity.js',
  'utils/customerImport.js',
  'utils/ewalletLog.js',
  'utils/financeValidation.js',
  'utils/hostMemory.js',
  'utils/hotspotLoginQr.js',
  'utils/hotspotUserList.js',
  'utils/invoiceDisplay.js',
  'utils/isolirSchedule.js',
  'utils/mikhmonParser.js',
  'utils/mikhmonPrintTemplate.js',
  'utils/mikrotikInterfaceRoles.js',
  'utils/moneyRolePolicy.js',
  'utils/moneyStatus.js',
  'utils/networkHealthStatus.js',
  'utils/nocAiChat.js',
  'utils/nocCacheFallback.js',
  'utils/nocOntIdentity.js',
  'utils/nocOntOfflineAlerts.js',
  'utils/nocTopPanels.js',
  'utils/nocTrafficStats.js',
  'utils/nocUserPresence.js',
  'utils/notificationMatrix.js',
  'utils/paymentCallbackGuard.js',
  'utils/pppoeSyncCheck.js',
  'utils/qrisUtil.js',
  'utils/radiusPacket.js',
  'utils/receivablePeriod.js',
  'utils/roleSession.js',
  'utils/safeRedirect.js',
  'utils/securityAlertRecipients.js',
  'utils/sellerPasswordReveal.js',
  'utils/techAudit32Guard.js',
  'utils/techChatTemplates.js',
  'utils/techInstallGuard.js',
  'utils/techMapPrivacy.js',
  'utils/techSopChecklist.js',
  'utils/telegramGuard.js',
  'utils/ticketAgeReminder.js',
  'utils/ticketGreeting.js',
  'utils/tokenUtil.js',
  'utils/voucherBatchCodes.js',
  'utils/voucherBatchDelete.js',
  'utils/voucherBatchSync.js',
  'utils/voucherBatchWorker.js',
  'utils/voucherPackageSync.js',
  'utils/voucherReportFinance.js',
  'utils/voucherRouterGuard.js',
  'utils/voucherSourceSummary.js',
  'utils/waGuard.js',
  'utils/waManualSendGuard.js',
  'utils/waSessionPath.js',
  'version.txt',
  'views/about.ejs',
  'views/admin/acs.ejs',
  'views/admin/acs_device.ejs',
  'views/admin/agent_reports.ejs',
  'views/admin/agent_reports_print.ejs',
  'views/admin/agents.ejs',
  'views/admin/ap_voucher.ejs',
  'views/admin/areas.ejs',
  'views/admin/attendance.ejs',
  'views/admin/audit_logs.ejs',
  'views/admin/backup.ejs',
  'views/admin/billing.ejs',
  'views/admin/broadcast.ejs',
  'views/admin/cashier_attendance.ejs',
  'views/admin/cashier_reports.ejs',
  'views/admin/cashiers.ejs',
  'views/admin/collector_payments.ejs',
  'views/admin/collectors.ejs',
  'views/admin/customers.ejs',
  'views/admin/dashboard.ejs',
  'views/admin/finance/cash_in.ejs',
  'views/admin/finance/expense_categories.ejs',
  'views/admin/finance/expenses.ejs',
  'views/admin/inventory.ejs',
  'views/admin/login.ejs',
  'views/admin/map.ejs',
  'views/admin/map_mobile.ejs',
  'views/admin/mikrotik.ejs',
  'views/admin/mikrotik_display.ejs',
  'views/admin/money_review.ejs',
  'views/admin/monitoring.ejs',
  'views/admin/olts.ejs',
  'views/admin/onu_provision.ejs',
  'views/admin/onu_stickers.ejs',
  'views/admin/packages.ejs',
  'views/admin/partials/app_map_bridge.ejs',
  'views/admin/partials/maintenance_banner.ejs',
  'views/admin/partials/password_full.ejs',
  'views/admin/partials/sidebar.ejs',
  'views/admin/partials/topology_schematic.ejs',
  'views/admin/payroll.ejs',
  'views/admin/print_invoice.ejs',
  'views/admin/print_payslip.ejs',
  'views/admin/print_vouchers.ejs',
  'views/admin/promo_slides.ejs',
  'views/admin/radius-settings.ejs',
  'views/admin/reports.ejs',
  'views/admin/reports_print.ejs',
  'views/admin/routers.ejs',
  'views/admin/settings.ejs',
  'views/admin/sidebar_settings.ejs',
  'views/admin/tech_route_history.ejs',
  'views/admin/technicians.ejs',
  'views/admin/ticket_chats.ejs',
  'views/admin/tickets.ejs',
  'views/admin/update.ejs',
  'views/admin/voice_assistant.ejs',
  'views/admin/vouchers.ejs',
  'views/admin/vouchers_orders.ejs',
  'views/admin/vouchers_packages.ejs',
  'views/admin/whatsapp.ejs',
  'views/admin/whatsapp_live_chat.ejs',
  'views/admin/whatsapp_templates.ejs',
  'views/agent/dashboard.ejs',
  'views/agent/login.ejs',
  'views/agent/print_thermal_invoice.ejs',
  'views/agent/print_thermal_voucher.ejs',
  'views/app_connect.ejs',
  'views/collector/attendance.ejs',
  'views/collector/dashboard.ejs',
  'views/collector/login.ejs',
  'views/collector/print_thermal.ejs',
  'views/contact.ejs',
  'views/customer/ticket_chat.ejs',
  'views/customer/topup.ejs',
  'views/dashboard.ejs',
  'views/donate.ejs',
  'views/error.ejs',
  'views/isolated.ejs',
  'views/login.ejs',
  'views/login_otp.ejs',
  'views/otp.ejs',
  'views/partials/customer_bottom_nav.ejs',
  'views/partials/portal_banner.ejs',
  'views/partials/theme_bootstrap.ejs',
  'views/privacy.ejs',
  'views/public_check_billing.ejs',
  'views/public_voucher.ejs',
  'views/qris_static.ejs',
  'views/register.ejs',
  'views/tech/attendance.ejs',
  'views/tech/create_customer.ejs',
  'views/tech/dashboard.ejs',
  'views/tech/history.ejs',
  'views/tech/login.ejs',
  'views/tech/map.ejs',
  'views/tech/monitoring.ejs',
  'views/tech/partials/bottom_nav.ejs',
  'views/tech/partials/header.ejs',
  'views/tech/partials/ticket_status_badge.ejs',
  'views/tech/pool.ejs',
  'views/tos.ejs'
];
const ALLOWLIST = new Set(PERMANENT_FILES);

// Folder kode yang boleh menerima file baru dari manifest masa depan.
const SAFE_CODE_DIRS = [
  'routes/', 'services/', 'views/', 'config/', 'middleware/', 'utils/',
  'locales/', 'scripts/', 'docs/', 'public/css/', 'public/js/', 'public/img/'
];
const SAFE_CODE_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|png|jpe?g|webp|ico|html?)$/i;
// File root yang sah (kode/contoh konfigurasi/lisensi), bukan rahasia.
const SAFE_ROOT_FILES = new Set([
  '.env.example', '.gitattributes', '.gitignore', 'LICENSE', 'NOTICE',
  'README.md', 'app-customer.js', 'env-example.txt', 'gobesnet-branding.sh',
  MANIFEST_NAME, 'settings.example.json', 'update.sh', 'version.txt'
]);
// Tidak pernah boleh ditimpa update, apa pun isi manifest.
const DENIED_PATHS = [
  'settings.json', 'package.json', 'package-lock.json',
  'database/', 'data/', 'auth_info_baileys/', 'backups/', 'logs/',
  'public/uploads/', 'public/downloads/', 'node_modules/', '.git/',
  'android-app/', 'android-tv-noc/'
];
const DENIED_EXT = /\.(apk|aab|db|sqlite3?|log|keystore|jks|pem|key|p12|pfx)$/i;

function isSafeManifestPath(rel) {
  const p = String(rel || '');
  if (!p || p.length > 240 || p.startsWith('/') || p.includes('\\') ||
      /[\u0000-\u001f]/.test(p)) return false;
  const parts = p.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (DENIED_EXT.test(p)) return false;
  if (p === '.env' || p.endsWith('/.env')) return false;
  if (p.startsWith('.env.') && p !== '.env.example') return false;
  if (parts.some((part) => part === 'settings.json' || part.startsWith('.env'))) {
    if (p !== '.env.example') return false;
  }
  if (DENIED_PATHS.some((d) => p === d || p.startsWith(d))) return false;
  if (ALLOWLIST.has(p) || SAFE_ROOT_FILES.has(p)) return true;
  if (!SAFE_CODE_EXT.test(p)) return false;
  if (SAFE_CODE_DIRS.some((d) => p.startsWith(d))) return true;
  // File langsung di public/ (sw.js, manifest, *.html, app-version.json).
  if (parts.length === 2 && parts[0] === 'public') return true;
  // File kode di root (mis. app-customer.js, gobesnet-branding.sh).
  return parts.length === 1;
}

/**
 * Temukan semua file kode aman di pohon proyek. Dipakai generator manifest
 * agar file baru otomatis masuk tanpa mengedit daftar manual.
 * Symlink tidak diikuti dan dilaporkan lewat opts.onSymlink bila ada.
 */
function discoverPermanentFiles(rootDir, opts = {}) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  const found = new Set();
  const walk = (relDir) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true }); }
    catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir + '/' + entry.name;
      if (entry.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
        continue;
      }
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && isSafeManifestPath(rel)) found.add(rel);
    }
  };
  for (const dir of SAFE_CODE_DIRS) walk(dir.replace(/\/$/, ''));
  // File langsung di public/ saja; subfolder selain css/js/img dilewati.
  try {
    for (const entry of fs.readdirSync(path.join(root, 'public'), { withFileTypes: true })) {
      const rel = 'public/' + entry.name;
      if (entry.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
      } else if (entry.isFile() && isSafeManifestPath(rel)) found.add(rel);
    }
  } catch (_) {}
  for (const rel of SAFE_ROOT_FILES) {
    const abs = path.join(root, rel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
      } else if (st.isFile()) found.add(rel);
    } catch (_) {}
  }
  return [...found].sort();
}

// Kompatibilitas bootstrap: updater live lama (sebelum audit 216 file)
// menolak .env.example sebagai path rahasia dan belum tentu mengenal
// file root tanpa ekstensi / HTML langsung di public/. Manifest bootstrap
// hanya berisi path yang updater lama pasti terima, supaya satu kali
// pencet Update memasang updater baru ini. Sesudah itu manifest penuh
// (discoverPermanentFiles) dipakai lagi dan file yang tertunda ikut sync.
const LEGACY_SAFE_ROOT_FILES = new Set([
  'README.md', 'app-customer.js', 'env-example.txt', 'gobesnet-branding.sh',
  MANIFEST_NAME, 'settings.example.json', 'update.sh', 'version.txt'
]);
const LEGACY_SAFE_PUBLIC_FILES = new Set([
  'public/app-version.json', 'public/sw.js'
]);
function isLegacyUpdaterSafePath(rel) {
  const p = String(rel || '');
  if (!isSafeManifestPath(p)) return false;
  if (LEGACY_SAFE_ROOT_FILES.has(p) || LEGACY_SAFE_PUBLIC_FILES.has(p)) return true;
  return SAFE_CODE_EXT.test(p) && SAFE_CODE_DIRS.some((d) => p.startsWith(d));
}
function discoverLegacyBootstrapFiles(rootDir, opts = {}) {
  return discoverPermanentFiles(rootDir, opts).filter(isLegacyUpdaterSafePath);
}

let running = false;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// GitHub bisa menyimpan file teks CRLF sedangkan manifest dihitung dari LF,
// atau sebaliknya. Isi sama tetapi ukuran+sha256 beda. Untuk file teks,
// perbedaan akhir baris saja diterima dan yang dipasang selalu versi LF
// (penting untuk .sh: CRLF membuat bash gagal di STB).
const TEXT_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$/i;
const TEXT_ROOT_FILES = new Set(['.env.example', '.gitattributes', '.gitignore', 'LICENSE', 'NOTICE']);
function isTextPath(rel) {
  const p = String(rel || '');
  return TEXT_EXT.test(p) || TEXT_ROOT_FILES.has(p);
}
function normalizeLineEndings(buf) {
  // BOM UTF-8 (3 byte) yang ditambah CDN/proxy bukan isi file: buang,
  // sama seperti akhir baris. Tanpa ini ukuran/hash teks meleset 3 byte.
  return Buffer.from(
    buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'),
    'utf8');
}
function expandLineEndings(buf) {
  return Buffer.from(normalizeLineEndings(buf).toString('utf8').replace(/\n/g, '\r\n'), 'utf8');
}
function verifyDownloaded(entry, buf) {
  const size = Number(entry.size);
  if (buf.length === size && sha256(buf) === entry.sha256) {
    // .sh CRLF yang cocok dengan manifest CRLF tetap dipasang LF.
    if (String(entry.path).endsWith('.sh')) {
      const lf = normalizeLineEndings(buf);
      if (!lf.equals(buf)) return { buf: lf, normalized: true };
    }
    return { buf, normalized: false };
  }
  if (isTextPath(entry.path)) {
    const lf = normalizeLineEndings(buf);
    if (lf.length === size && sha256(lf) === entry.sha256) return { buf: lf, normalized: true };
    const crlf = expandLineEndings(buf);
    if (crlf.length === size && sha256(crlf) === entry.sha256) return { buf: lf, normalized: true };
  }
  throw new Error('Ukuran/hash tidak cocok: ' + entry.path +
    ' (GitHub ' + buf.length + ' byte sha256 ' + sha256(buf).slice(0, 12) +
    '…, manifest ' + size + ' byte sha256 ' + String(entry.sha256).slice(0, 12) +
    '…). File di GitHub belum sama dengan manifest: upload ulang file ini, manifest paling akhir.');
}

function safeJoin(root, rel) {
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path tidak aman: ' + rel);
  }
  return target;
}

// Tolak symlink di komponen mana pun: rename/copy lewat symlink folder
// bisa menulis keluar folder aplikasi (mis. ke database/ atau /root).
function assertNoSymlink(root, rel) {
  const parts = String(rel).split('/');
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) {
      throw new Error('Path berupa symlink, update ditolak demi keamanan: ' + rel);
    }
  }
}

function localMatchesManifest(root, entry) {
  let buf;
  try {
    assertNoSymlink(root, entry.path);
    buf = fs.readFileSync(safeJoin(root, entry.path));
  } catch (_) { return false; }
  if (sha256(buf) === entry.sha256) return true;
  if (!isTextPath(entry.path)) return false;
  return sha256(normalizeLineEndings(buf)) === entry.sha256 ||
    sha256(expandLineEndings(buf)) === entry.sha256;
}

// Versi manifest: angka dipisah titik (2026.12.20.201245). Bandingkan
// per segmen numerik; segmen hilang dianggap 0.
function parseVersion(v) {
  const s = String(v || '').trim();
  if (!/^\d+(\.\d+)*$/.test(s)) return null;
  return s.split('.').map((n) => Number(n));
}
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Manifest update tidak valid');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Manifest update kosong');
  }
  const seen = new Set();
  for (const entry of manifest.files) {
    const rel = String(entry && entry.path || '');
    if (!isSafeManifestPath(rel)) throw new Error('File di manifest tidak diizinkan (path data/rahasia/tidak aman): ' + rel);
    if (seen.has(rel)) throw new Error('File dobel di manifest: ' + rel);
    seen.add(rel);
    if (rel !== MANIFEST_NAME) {
      if (!/^[a-f0-9]{64}$/.test(String(entry.sha256 || ''))) {
        throw new Error('sha256 tidak valid untuk ' + rel);
      }
      const size = Number(entry.size);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_BYTES) {
        throw new Error('Ukuran tidak valid untuk ' + rel + ' (maks ' + MAX_FILE_BYTES + ' byte)');
      }
    }
  }
  const fingerprint = (value, name) => {
    if (value === undefined || value === null) return null;
    if (!value || !/^[a-f0-9]{64}$/.test(String(value.sha256 || ''))) {
      throw new Error('Sidik jari ' + name + ' di manifest tidak valid');
    }
    return { sha256: String(value.sha256), size: Number(value.size) || 0 };
  };
  const hashList = (value, name) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((h) => !/^[a-f0-9]{64}$/.test(String(h || '')))) {
      throw new Error('Daftar sidik jari ' + name + ' di manifest tidak valid');
    }
    return value.map(String);
  };
  let packageCompatibility = null;
  if (manifest.packageCompatibility) {
    const pc = manifest.packageCompatibility;
    if (!pc || typeof pc !== 'object' || !Array.isArray(pc.dependencyNames) ||
        pc.dependencyNames.some((n) => !/^[a-z0-9@][a-z0-9@._/-]*$/i.test(String(n || '')))) {
      throw new Error('packageCompatibility di manifest tidak valid');
    }
    packageCompatibility = {
      dependencyNames: pc.dependencyNames.map(String),
      acceptedPackageJsonSha256: hashList(pc.acceptedPackageJsonSha256, 'package.json'),
      acceptedPackageLockSha256: hashList(pc.acceptedPackageLockSha256, 'package-lock.json')
    };
  }
  return {
    version: String(manifest.version || '-'),
    notes: String(manifest.notes || ''),
    appVersion: manifest.appVersion ? String(manifest.appVersion) : null,
    packageJson: fingerprint(manifest.packageJson, 'package.json'),
    packageLock: fingerprint(manifest.packageLock, 'package-lock.json'),
    packageCompatibility,
    files: manifest.files
  };
}

function encodePathForUrl(rel) {
  return String(rel).split('/').map(encodeURIComponent).join('/');
}

function describeFetchError(e, url, timeoutMs) {
  if (e && e.name === 'AbortError') {
    const err = new Error('Timeout ' + Math.round((timeoutMs || 30000) / 1000) +
      ' detik saat mengambil ' + url + ' (GitHub/jaringan lambat atau tidak terjangkau)');
    err.code = 'GOBESNET_FETCH_TIMEOUT';
    return err;
  }
  const cause = e && e.cause;
  const causeText = cause
    ? ' [' + [cause.code, cause.message || cause].filter(Boolean).join(': ') + ']'
    : '';
  const base = String(e && e.message || e || 'tidak diketahui');
  const err = new Error(base + causeText + ' saat mengambil ' + url);
  if (e && e.status) err.status = e.status;
  if (e && e.code) err.code = e.code;
  return err;
}

async function fetchBuffer(url, fetchImpl, timeoutMs) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch tidak tersedia di Node ini');
  // Cache-bust: raw GitHub/CDN bisa menyajikan manifest lama beberapa menit
  // sesudah upload, hash-nya lalu tidak cocok dengan file baru.
  const bustUrl = url + (url.includes('?') ? '&' : '?') + 'gobesnet=' + Date.now();
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
    try {
      const res = await doFetch(bustUrl, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'GobesNet-Billing-Updater', 'Cache-Control': 'no-cache' }
      });
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status +
          (res.statusText ? ' ' + res.statusText : '') + ' saat mengambil ' + url);
        err.status = res.status;
        throw err;
      }
      const declared = Number(res.headers && res.headers.get && res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
        throw new Error('File terlalu besar: ' + url);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('File kosong dari GitHub: ' + url);
      if (buf.length > MAX_FILE_BYTES) throw new Error('File terlalu besar: ' + url);
      return buf;
    } catch (e) {
      lastError = describeFetchError(e, url, timeoutMs);
      const status = Number(e && e.status || 0);
      if (status && status !== 429 && status < 500) break;
      if (/terlalu besar/.test(String(e && e.message || ''))) break;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 700));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('Gagal mengambil ' + url);
}

function readLocalManifest(root) {
  try {
    return validateManifest(JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8')));
  } catch (_) {
    return null;
  }
}

// Satu definisi hitungan untuk semua permukaan (dialog, status, log):
// manifest.files SELALU memuat entri manifest itu sendiri
// (gobesnet-update.json, tanpa hash), jadi totalFiles = codeFiles + 1.
// changedFiles hanya file kode yang beda (manifest tidak pernah masuk
// daftar itu), sedangkan yang benar-benar ditulis saat update adalah
// changedFiles + manifest. Tanpa pemisahan ini dialog menulis
// "0 file berubah" untuk update manifest-saja dan log "Terpasang: N
// file" padahal N+1 file ditulis.
function countManifestFiles(files, changedCount, needsUpdate) {
  const list = Array.isArray(files) ? files : [];
  const hasManifestEntry = list.some((e) => e && e.path === MANIFEST_NAME);
  const totalFiles = list.length;
  const codeFiles = totalFiles - (hasManifestEntry ? 1 : 0);
  const changed = Math.max(0, Number(changedCount) || 0);
  return {
    totalFiles,
    codeFiles,
    changedCount: changed,
    unchangedCount: Math.max(0, codeFiles - changed),
    // Manifest selalu dipasang paling akhir bila update jalan, termasuk
    // saat tidak ada file kode yang berubah (versi baru saja).
    installCount: needsUpdate ? changed + 1 : 0
  };
}

function getInstalledManifest(rootDir) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  const local = readLocalManifest(root);
  if (!local) return null;
  const counts = countManifestFiles(local.files, 0, false);
  return {
    version: local.version,
    notes: local.notes || '',
    totalFiles: counts.totalFiles,
    codeFiles: counts.codeFiles
  };
}

function readAppVersion(root) {
  try {
    const src = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
    const m = src.match(/const\s+VERSION\s*=\s*['"]([^'"]+)['"]/);
    return m ? m[1] : null;
  } catch (_) { return null; }
}

function localFileHash(root, rel) {
  try {
    assertNoSymlink(root, rel);
    return sha256(fs.readFileSync(safeJoin(root, rel)));
  } catch (_) { return null; }
}

const FALLBACK_RAW_BASES = [
  DEFAULT_RAW_BASE,
  'https://github.com/cyber0404/billing-seller-tekhisi-pelanggan/raw/main',
  'https://cdn.jsdelivr.net/gh/cyber0404/billing-seller-tekhisi-pelanggan@main'
];


function parsePackageJson(buf, label) {
  try {
    const pkg = JSON.parse(normalizeLineEndings(buf).toString('utf8'));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('bukan objek');
    return pkg;
  } catch (e) {
    throw new Error(label + ' bukan JSON valid (' + e.message + ')');
  }
}
function dependencyNamesOf(pkg) {
  const deps = pkg && pkg.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) return [];
  return Object.keys(deps).sort();
}
// Bandingkan kebutuhan dependensi GitHub/manifest dengan package.json
// server. Metadata + rentang versi dependensi lama boleh beda; yang
// menolak hanya dependensi runtime BARU yang belum ada di server.
function assessPackageCompatibility(localPkg, requiredNames) {
  const localNames = new Set(dependencyNamesOf(localPkg));
  const missing = [...new Set(requiredNames || [])].filter((n) => !localNames.has(n)).sort();
  return { ok: missing.length === 0, missing, localNames: [...localNames].sort() };
}

async function checkForUpdate(opts = {}) {
  const root = path.resolve(opts.rootDir || path.join(__dirname, '..'));
  const customBase = opts.rawBase || process.env.GOBESNET_GITHUB_RAW_BASE;
  const bases = (opts.rawBases || (customBase ? [customBase] : FALLBACK_RAW_BASES))
    .map((b) => String(b).replace(/\/+$/, ''));
  let remote = null;
  let manifestBuf = null;
  let rawBase = bases[0];
  const failures = [];
  for (const base of bases) {
    try {
      const fetchedBuf = await fetchBuffer(base + '/' + MANIFEST_NAME, opts.fetchImpl, opts.timeoutMs);
      let parsed;
      try {
        parsed = JSON.parse(fetchedBuf.toString('utf8'));
      } catch (parseErr) {
        const snippet = fetchedBuf.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 120);
        throw new Error('Manifest dari ' + base + ' bukan JSON valid (' +
          parseErr.message + '), awal respons: "' + snippet + '"');
      }
      const candidate = validateManifest(parsed);
      // Cache CDN/raw bisa basi: jangan berhenti di sumber pertama.
      // Ambil manifest versi tertinggi dari semua sumber.
      if (!remote || compareVersions(candidate.version, remote.version) > 0) {
        remote = candidate;
        manifestBuf = fetchedBuf;
        rawBase = base;
      }
    } catch (e) {
      // Mirror/CDN bisa basi atau rusak; coba sumber berikutnya dan
      // laporkan SEMUA kegagalan rinci, bukan pesan generik.
      failures.push(base + ' -> ' + String(e && e.message || e || 'tidak diketahui'));
    }
  }
  if (!remote) {
    const err = new Error('Tidak bisa mengambil manifest update dari GitHub, ' +
      bases.length + ' sumber dicoba dan semua gagal: ' + failures.join(' | ') +
      '. Periksa koneksi internet STB dan pastikan gobesnet-update.json ' +
      'sudah terupload paling akhir di GitHub.');
    err.code = 'GOBESNET_MANIFEST_FETCH_FAILED';
    throw err;
  }
  const local = readLocalManifest(root);
  const localVersion = local ? local.version : '-';

  // Downgrade ditolak jelas: manifest GitHub lebih lama dari server.
  const cmp = local ? compareVersions(remote.version, local.version) : null;
  if (cmp !== null && cmp < 0) {
    const err = new Error('Update ditolak: versi GitHub ' + remote.version +
      ' lebih lama dari versi server ' + local.version +
      ' (downgrade tidak dipasang). Upload manifest yang lebih baru ke GitHub.');
    err.code = 'GOBESNET_DOWNGRADE';
    throw err;
  }

  // package.json GitHub boleh beda metadata/rentang versi dari server
  // (live upstream vs GitHub GobesNet). Yang menolak hanya dependensi
  // runtime baru yang belum ada di server: itu perlu npm install manual.
  let localPackageBuf;
  try {
    assertNoSymlink(root, 'package.json');
    localPackageBuf = fs.readFileSync(path.join(root, 'package.json'));
  } catch (_) {
    throw new Error('package.json di server tidak ditemukan/tidak bisa dibaca. ' +
      'Update dibatalkan; periksa folder aplikasi di STB.');
  }
  const localPackageHash = sha256(normalizeLineEndings(localPackageBuf));
  const localPkg = parsePackageJson(localPackageBuf, 'package.json di server');
  const acceptedJson = new Set([
    ...(remote.packageJson ? [remote.packageJson.sha256] : []),
    ...((remote.packageCompatibility || {}).acceptedPackageJsonSha256 || []),
    ...KNOWN_PACKAGE_JSON_BASELINES.map((b) => b.sha256)
  ]);
  let packageWarning = null;
  let requiredNames = remote.packageCompatibility
    ? remote.packageCompatibility.dependencyNames : null;
  if (!requiredNames && !acceptedJson.has(localPackageHash)) {
    // Manifest lama tanpa data kompatibilitas dan sidik jari tidak dikenal:
    // ambil package.json GitHub langsung dan bandingkan semantik.
    let remotePkg;
    try {
      const pkgBuf = await fetchBuffer(rawBase + '/package.json', opts.fetchImpl, opts.timeoutMs);
      remotePkg = parsePackageJson(pkgBuf, 'package.json di GitHub');
    } catch (e) {
      throw new Error('Tidak bisa memastikan package.json GitHub kompatibel dengan server (' +
        String(e && e.message || e) + '). Update dibatalkan agar dependensi tidak tertinggal diam-diam.');
    }
    requiredNames = dependencyNamesOf(remotePkg);
  }
  if (requiredNames) {
    const assess = assessPackageCompatibility(localPkg, requiredNames);
    if (!assess.ok) {
      const err = new Error('Update ditolak: package.json di GitHub menambah dependensi baru (' +
        assess.missing.join(', ') + ') yang belum ada di server. ' +
        'Tombol Update tidak memasang package.json/node_modules. ' +
        'Jalankan manual di STB: backup dulu, salin package.json + package-lock.json baru, ' +
        'npm install --omit=dev, lalu pm2 restart billing-rtrw. Sesudah itu pencet Update lagi.');
      err.code = 'GOBESNET_PACKAGE_CHANGED';
      throw err;
    }
    if (!acceptedJson.has(localPackageHash)) {
      packageWarning = 'package.json server beda dari GitHub (metadata/rentang versi), ' +
        'dependensi runtime sama, update tetap dipasang tanpa menyentuh package.json';
    }
  }
  // package-lock beda sendiri tidak menolak: lock hanya cerminan
  // package.json; selama tidak ada dependensi baru, kode aman dipasang.
  if (remote.packageLock) {
    const acceptedLock = new Set([
      remote.packageLock.sha256,
      ...((remote.packageCompatibility || {}).acceptedPackageLockSha256 || []),
      ...KNOWN_PACKAGE_LOCK_BASELINES.map((b) => b.sha256)
    ]);
    const localLockHash = localFileHash(root, 'package-lock.json');
    let localLockNormHash = null;
    try {
      localLockNormHash = sha256(normalizeLineEndings(
        fs.readFileSync(path.join(root, 'package-lock.json'))));
    } catch (_) {}
    if (localLockHash && !acceptedLock.has(localLockHash) &&
        !acceptedLock.has(localLockNormHash) && !packageWarning) {
      packageWarning = 'package-lock.json server beda dari GitHub, ' +
        'dependensi runtime sama, update tetap dipasang tanpa menyentuh package-lock.json';
    }
  }

  const changed = [];
  for (const entry of remote.files) {
    if (entry.path === MANIFEST_NAME) continue;
    if (!localMatchesManifest(root, entry)) changed.push(entry.path);
  }
  // Versi lebih baru tetapi isi file sama: tetap pasang manifest barunya,
  // supaya versi server naik dan tidak cek berulang selamanya.
  const versionNewer = cmp !== null && cmp > 0;
  const needsUpdate = changed.length > 0 || versionNewer;
  return {
    ok: true,
    localVersion,
    remoteVersion: remote.version,
    notes: remote.notes,
    needsUpdate,
    manifestOnly: needsUpdate && changed.length === 0,
    changedFiles: changed,
    ...countManifestFiles(remote.files, changed.length, needsUpdate),
    rawBase,
    rawBases: [rawBase, ...bases.filter((b) => b !== rawBase)],
    packageWarning,
    manifest: remote,
    manifestBuffer: manifestBuf
  };
}

// Unduh satu file dan verifikasi hash. CDN/raw bisa menyajikan salinan
// BASI per file (kasus nyata 103707: manifest sudah baru, dashboard-omzet.svg
// dari CDN masih versi lama 6187 byte vs manifest 6184) walau cache-bust.
// Hash manifest adalah acuan: coba sumber berikutnya sebelum menyerah.
// File dari sumber mana pun aman karena tetap wajib cocok hash+ukuran.
async function downloadVerifiedFile(entry, bases, opts = {}) {
  const list = [...new Set((bases || []).filter(Boolean)
    .map((b) => String(b).replace(/\/+$/, '')))];
  if (!list.length) throw new Error('Tidak ada sumber unduhan untuk ' + entry.path);
  const failures = [];
  for (const base of list) {
    try {
      const buf = await fetchBuffer(
        base + '/' + encodePathForUrl(entry.path), opts.fetchImpl, opts.timeoutMs);
      const verified = verifyDownloaded(entry, buf);
      return { ...verified, rawBase: base, staleSources: failures.length };
    } catch (e) {
      failures.push(base + ' -> ' + String(e && e.message || e));
    }
  }
  throw new Error('Gagal mengunduh file yang cocok dengan manifest: ' +
    entry.path + ' (' + list.length + ' sumber dicoba). ' +
    failures.join(' | ') +
    '. Upload ulang file ini ke GitHub, manifest paling akhir, lalu coba lagi.');
}

function syntaxCheck(filePath) {
  if (/\.(js|mjs|cjs)$/.test(filePath)) {
    const r = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) {
      throw new Error('node --check gagal untuk ' + path.basename(filePath) + ': ' +
        String(r.stderr || r.stdout || '').trim().slice(0, 500));
    }
  } else if (filePath.endsWith('.sh')) {
    const r = spawnSync('bash', ['-n', filePath], { encoding: 'utf8', timeout: 30000 });
    if (r.error && r.error.code !== 'ENOENT') throw r.error;
    if (!r.error && r.status !== 0) {
      throw new Error('bash -n gagal untuk ' + path.basename(filePath) + ': ' +
        String(r.stderr || r.stdout || '').trim().slice(0, 500));
    }
  } else if (filePath.endsWith('.json') || filePath.endsWith('.webmanifest')) {
    try { JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch (e) { throw new Error('JSON rusak ' + path.basename(filePath) + ': ' + e.message); }
  } else if (filePath.endsWith('.ejs')) {
    try {
      const ejs = require('ejs');
      ejs.compile(fs.readFileSync(filePath, 'utf8'), { filename: filePath });
    } catch (e) {
      if (e && e.code !== 'MODULE_NOT_FOUND') throw new Error('Template EJS rusak ' + path.basename(filePath) + ': ' + e.message);
    }
  }
}

function writeResult(root, result) {
  try {
    const dir = path.join(root, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    // Isi selalu objek JSON valid berstatus+bertanggal, ditulis ke tmp unik
    // lalu fsync + rename atomik: pembaca tidak pernah melihat file kosong/
    // separuh tertulis walau proses mati di tengah.
    const safe = (result && typeof result === 'object')
      ? { status: 'unknown', at: new Date().toISOString(), ...result }
      : { ok: false, status: 'unknown', at: new Date().toISOString() };
    const body = JSON.stringify(safe, null, 2) + '\n';
    const tmp = path.join(dir, '.gobesnet-update-last.' + process.pid + '.' +
      crypto.randomBytes(4).toString('hex') + '.tmp');
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(dir, 'gobesnet-update-last.json'));
    result = safe;
    const logPath = path.join(dir, 'gobesnet-update.log');
    try {
      if (fs.statSync(logPath).size > 1024 * 1024) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-256 * 1024);
        fs.writeFileSync(logPath, tail);
      }
    } catch (_) {}
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    fs.appendFileSync(logPath, lines.join('\n') + '\n');
  } catch (_) {}
}


// --- Kunci anti-dobel lintas proses (service + helper + branding) ---
function lockDirPath(root) {
  return path.join(root, 'backups', LOCK_DIR_NAME);
}
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (n === process.pid) return true;
  try { process.kill(n, 0); return true; }
  catch (e) { return e && e.code === 'EPERM' ? true : false; }
}
function readLockInfo(root) {
  const dir = lockDirPath(root);
  let stat = null;
  try { stat = fs.statSync(dir); } catch (_) { return { exists: false, dir, info: null, mtimeMs: 0 }; }
  let info = null;
  try { info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8')); } catch (_) {}
  return { exists: true, dir, info, mtimeMs: stat.mtimeMs };
}
/**
 * Keadaan kunci: running = pemilik masih bekerja (jangan diganggu),
 * stale = pemilik terbukti mati / kunci yatim lama (boleh dilepas).
 * Helper baru mencatat pid + heartbeatAt; lock lama hanya pid server.
 */
function lockState(root, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const { exists, dir, info, mtimeMs } = readLockInfo(root);
  if (!exists) return { exists: false, running: false, stale: false, dir, info: null };
  const pid = info && Number(info.pid) > 0 ? Number(info.pid) : null;
  const pidAlive = pid
    ? (typeof opts.pidAlive === 'function' ? opts.pidAlive(pid) : isPidAlive(pid))
    : null;
  const atMs = info && info.at ? Date.parse(info.at) : NaN;
  const heartbeatMs = info && info.heartbeatAt ? Date.parse(info.heartbeatAt) : NaN;
  // mtime folder hanya cadangan bila info tidak memuat timestamp;
  // folder baru dibuat tetapi `at` lama tetap berarti kunci basi.
  const effectiveMs = (Number.isFinite(atMs) || Number.isFinite(heartbeatMs))
    ? Math.max(Number.isFinite(atMs) ? atMs : 0,
        Number.isFinite(heartbeatMs) ? heartbeatMs : 0)
    : (mtimeMs || now);
  const lockAgeMs = now - (Number.isFinite(atMs) ? atMs : (mtimeMs || now));
  const effectiveAgeMs = now - effectiveMs;
  let staleReason = '';
  if (effectiveAgeMs > LOCK_STALE_MS) {
    staleReason = 'kunci berumur ' + Math.round(effectiveAgeMs / 60000) +
      ' menit tanpa heartbeat (batas ' + Math.round(LOCK_STALE_MS / 60000) + ' menit)';
  } else if (pidAlive === false && info && info.owner === 'helper') {
    staleReason = 'pid helper ' + pid + ' sudah mati';
  } else if (pidAlive === false && lockAgeMs > LEGACY_LOCK_GRACE_MS) {
    staleReason = 'pid pemilik kunci ' + pid + ' sudah mati dan kunci berumur ' +
      Math.round(lockAgeMs / 60000) + ' menit';
  } else if (pidAlive === null && effectiveAgeMs > LEGACY_LOCK_GRACE_MS) {
    staleReason = 'info kunci tidak memuat pid dan berumur ' +
      Math.round(effectiveAgeMs / 60000) + ' menit';
  }
  return {
    exists: true, dir, info, pid, pidAlive,
    owner: info && info.owner || '',
    lockAgeMs, effectiveAgeMs,
    heartbeatAgeMs: Number.isFinite(heartbeatMs) ? now - heartbeatMs : null,
    stale: Boolean(staleReason), staleReason,
    running: !staleReason
  };
}
// Lepas kunci hanya bila isinya masih persis yang kita periksa, agar
// kunci update BARU yang baru diambil proses lain tidak ikut terhapus.
function releaseLockIfUnchanged(root, state) {
  const current = readLockInfo(root);
  if (!current.exists) return true;
  const before = JSON.stringify(state && state.info || null);
  const after = JSON.stringify(current.info || null);
  if (before !== after) return false;
  try { fs.rmSync(lockDirPath(root), { recursive: true, force: true }); return true; }
  catch (_) { return false; }
}
function acquireLock(root, info = {}) {
  fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
  const dir = lockDirPath(root);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(dir);
      const nowIso = new Date().toISOString();
      fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({
        pid: process.pid, at: nowIso, heartbeatAt: nowIso, ...info
      }, null, 2));
      return dir;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const state = lockState(root);
      if (state.running) {
        throw new Error('Update GobesNet sedang berjalan' +
          (state.owner ? ' (' + state.owner + (state.pid ? ' pid ' + state.pid : '') + ')' : '') +
          ', tunggu sampai restart + health check selesai');
      }
      // Kunci basi (helper/pemilik mati): bersihkan lalu coba lagi.
      if (!releaseLockIfUnchanged(root, state)) {
        throw new Error('Update GobesNet sedang berjalan, tunggu sebentar');
      }
    }
  }
  throw new Error('Update GobesNet sedang berjalan, tunggu sebentar');
}
function releaseLock(root) {
  try { fs.rmSync(lockDirPath(root), { recursive: true, force: true }); } catch (_) {}
}
// Perbarui heartbeat kunci milik proses ini (updater saat download lama).
function touchLockHeartbeat(root) {
  try {
    const { exists, info } = readLockInfo(root);
    if (!exists || !info || Number(info.pid) !== process.pid) return;
    info.heartbeatAt = new Date().toISOString();
    const dir = lockDirPath(root);
    const tmp = path.join(dir, '.info.' + process.pid + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(info, null, 2));
    fs.renameSync(tmp, path.join(dir, 'info.json'));
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch (_) {}
}

/**
 * Self-healing status restarting yang menetap: helper mati sebelum sempat
 * menulis hasil akhir (atau tulisannya gagal) tidak boleh membuat UI
 * menampilkan restarting selamanya. Rekonsiliasi HANYA bila helper
 * terbukti tidak lagi jalan (lock hilang sesudah tenggang, atau lock
 * basi/pid helper mati). Helper yang benar-benar jalan tidak diganggu.
 * Versi manifest lokal sama dengan versi update dan server melayani
 * halaman ini = success; versi beda = failed jujur + lock basi dilepas.
 */
function reconcileRestartingResult(root, result, opts = {}) {
  if (!result || result.status !== 'restarting') return result;
  const now = Number(opts.now) || Date.now();
  const state = lockState(root, opts);
  if (state.running) return result;
  const startedMs = result.at ? Date.parse(result.at) : NaN;
  const restartingAgeMs = Number.isFinite(startedMs) ? now - startedMs : Infinity;
  if (!state.exists) {
    const helperPid = Number(result.helperPid) > 0 ? Number(result.helperPid) : null;
    const helperAlive = helperPid
      ? (typeof opts.pidAlive === 'function' ? opts.pidAlive(helperPid) : isPidAlive(helperPid))
      : null;
    if (helperAlive && restartingAgeMs < LEGACY_LOCK_GRACE_MS) return result;
    if (restartingAgeMs < RESTARTING_LOCK_MISSING_GRACE_MS) return result;
  }
  const local = readLocalManifest(root);
  const localVersion = local ? local.version : null;
  const sameVersion = Boolean(localVersion && result.version &&
    (localVersion === String(result.version) ||
     compareVersions(localVersion, result.version) === 0));
  const reason = state.exists
    ? 'kunci update basi (' + state.staleReason + ')'
    : 'kunci update sudah hilang';
  const explanation = sameVersion
    ? 'Status restarting direkonsiliasi otomatis: ' + reason +
      ', helper tidak lagi berjalan, manifest lokal versi ' + localVersion +
      ' sama dengan versi update dan server melayani halaman ini, jadi update dianggap berhasil. ' +
      'Hasil health check helper tidak tercatat; bila ragu restart PM2 manual sekali.'
    : 'Status restarting direkonsiliasi otomatis: ' + reason +
      ', helper tidak lagi berjalan, tetapi manifest lokal versi ' +
      (localVersion || '(tidak terbaca)') + ' berbeda dari versi update ' +
      (result.version || '-') + ', jadi update dinyatakan gagal. ' +
      'Server tetap melayani versi lokal; pencet Cek Update lalu Update lagi.';
  const reconciled = {
    ...result,
    ok: sameVersion,
    status: sameVersion ? 'success' : 'failed',
    at: new Date(now).toISOString(),
    reconciled: true,
    previousStatus: 'restarting',
    restartingAt: result.at || null,
    log: [...(Array.isArray(result.log) ? result.log : []), explanation]
  };
  if (sameVersion) delete reconciled.error;
  else reconciled.error = explanation;
  writeResult(root, reconciled);
  if (state.exists) releaseLockIfUnchanged(root, state);
  return reconciled;
}

function getLastResult(rootDir, opts = {}) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  let result = null;
  const lastPath = path.join(root, 'backups', 'gobesnet-update-last.json');
  let raw = null;
  try {
    raw = fs.readFileSync(lastPath, 'utf8');
  } catch (_) {
    return null; // belum pernah update: tidak ada file, bukan kerusakan
  }
  try {
    result = JSON.parse(raw);
    if (!result || typeof result !== 'object') throw new Error('bukan objek JSON');
  } catch (_) {
    // File kosong/rusak (mis. 0 KB sisa proses mati): perbaiki menjadi
    // JSON valid berstatus unknown agar UI/backup tidak menampilkannya
    // sebagai data rusak selamanya. Hasil update aslinya memang hilang,
    // jadi jangan mengarang sukses/gagal.
    result = {
      ok: false, status: 'unknown', repaired: true,
      error: 'File hasil update terakhir kosong/rusak dan sudah diperbaiki; ' +
        'hasil update sebelumnya tidak tercatat. Cek versi terpasang lalu ' +
        'pencet Cek Update bila ragu.',
      at: new Date().toISOString(), log: []
    };
    writeResult(root, result);
    return result;
  }
  try { return reconcileRestartingResult(root, result, opts); }
  catch (_) { return result; }
}

// Pangkas backup update: simpan 2 terbaru, jangan hapus yang sedang dipakai.
function pruneBackups(root, keepDir) {
  try {
    const dir = path.join(root, 'backups');
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('gobesnet-update-'))
      .map((e) => {
        const abs = path.join(dir, e.name);
        let mtime = 0;
        try { mtime = fs.statSync(abs).mtimeMs; } catch (_) {}
        return { name: e.name, abs, mtime };
      })
      .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
    const keep = new Set(entries.slice(0, KEEP_BACKUPS).map((e) => e.abs));
    if (keepDir) keep.add(path.resolve(keepDir));
    for (const entry of entries) {
      if (!keep.has(entry.abs)) fs.rmSync(entry.abs, { recursive: true, force: true });
    }
  } catch (_) {}
}

function installMode(rel) {
  return String(rel).endsWith('.sh') ? 0o755 : 0o644;
}

function restoreFromBackup(root, backupDir, installed) {
  for (const item of installed) {
    if (!isSafeManifestPath(item.path) && item.path !== MANIFEST_NAME) continue;
    const target = safeJoin(root, item.path);
    const backup = safeJoin(backupDir, item.path);
    assertNoSymlink(root, item.path);
    if (item.existed && fs.existsSync(backup)) {
      assertNoSymlink(backupDir, item.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = target + '.gobesnet-tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.copyFileSync(backup, tmp);
      fs.chmodSync(tmp, installMode(item.path));
      fs.renameSync(tmp, target);
    } else if (!item.existed) {
      try { fs.unlinkSync(target); } catch (_) {}
    }
  }
}

async function runUpdate(opts = {}) {
  if (running) throw new Error('Update GobesNet sedang berjalan, tunggu sebentar');
  const root = path.resolve(opts.rootDir || path.join(__dirname, '..'));
  // Anti klik dobel lintas restart: helper masih restart/health-check.
  // getLastResult merekonsiliasi restarting basi (helper mati/lock hilang)
  // lebih dulu, jadi status lama tidak mengunci update berikutnya.
  const last = getLastResult(root);
  if (last && last.status === 'restarting' && lockState(root).running) {
    throw new Error('Update GobesNet sedang restart, tunggu hasil health check');
  }
  running = true;
  let lockHeld = false;
  let helperOwnsLock = false;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') +
    '-' + process.pid + crypto.randomBytes(2).toString('hex');
  const backupDir = path.join(root, 'backups', 'gobesnet-update-' + stamp);
  const stagingDir = path.join(backupDir, '.staging');
  const installed = [];
  const log = [];
  try {
    acquireLock(root, { owner: 'updater' });
    lockHeld = true;
    const check = await checkForUpdate(opts);
    log.push('Versi server ' + check.localVersion + ' -> GitHub ' + check.remoteVersion);
    if (!check.needsUpdate) {
      const result = { ok: true, status: 'latest', version: check.remoteVersion, changedFiles: [],
        totalFiles: check.totalFiles, codeFiles: check.codeFiles,
        changedCount: 0, installCount: 0, at: new Date().toISOString(), log };
      writeResult(root, result);
      pruneBackups(root, null);
      return result;
    }
    if (check.manifestOnly) {
      log.push('Isi file sudah sama, hanya manifest versi baru yang dipasang');
    }
    const previousAppVersion = readAppVersion(root);

    fs.mkdirSync(stagingDir, { recursive: true });
    const toInstall = check.manifest.files.filter((e) => check.changedFiles.includes(e.path));
    // Manifest dipasang paling akhir.
    toInstall.push({ path: MANIFEST_NAME });

    // 1) Backup file lama yang akan berubah (hanya file kode aman).
    for (const entry of toInstall) {
      assertNoSymlink(root, entry.path);
      const target = safeJoin(root, entry.path);
      const existed = fs.existsSync(target);
      if (existed) {
        const backup = safeJoin(backupDir, entry.path);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(target, backup);
        if (!fs.existsSync(backup)) throw new Error('Backup gagal dibuat: ' + entry.path);
      }
      installed.push({ path: entry.path, existed });
    }
    log.push('Backup kode lama: backups/gobesnet-update-' + stamp);

    // 2) Download ke staging + verifikasi hash, ukuran, dan syntax.
    for (const entry of toInstall) {
      touchLockHeartbeat(root);
      let installBuf;
      if (entry.path !== MANIFEST_NAME) {
        const verified = await downloadVerifiedFile(
          entry, check.rawBases || [check.rawBase], opts);
        installBuf = verified.buf;
        if (verified.normalized) log.push('Akhir baris dinormalkan ke LF: ' + entry.path);
        if (verified.staleSources) {
          log.push('Sumber pertama basi/tidak cocok, file diambil dari sumber cadangan: ' +
            entry.path);
        }
      } else {
        installBuf = isTextPath(entry.path)
          ? normalizeLineEndings(check.manifestBuffer) : check.manifestBuffer;
      }
      const staged = safeJoin(stagingDir, entry.path);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.writeFileSync(staged, installBuf);
      fs.chmodSync(staged, installMode(entry.path));
      syntaxCheck(staged);
      log.push('Terunduh + lolos cek: ' + entry.path);
    }

    // 3) Pasang atomik per file (rename dalam filesystem yang sama).
    for (const entry of toInstall) {
      assertNoSymlink(root, entry.path);
      const staged = safeJoin(stagingDir, entry.path);
      const target = safeJoin(root, entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertNoSymlink(root, entry.path);
      const tmp = target + '.gobesnet-tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.copyFileSync(staged, tmp);
      fs.chmodSync(tmp, installMode(entry.path));
      fs.renameSync(tmp, target);
    }
    // Hitungan sama dengan dialog: file kode berubah + manifest yang
    // dipasang terakhir = installCount file yang benar-benar ditulis.
    log.push('Terpasang: ' + check.installCount + ' file (' +
      check.changedCount + ' file kode berubah + manifest)');

    // 4) Restart + health check versi + rollback oleh helper terpisah,
    //    karena restart PM2 akan mematikan proses ini juga. Helper yang
    //    memegang kunci sampai selesai, jadi klik dobel tetap ditolak
    //    selama helper bekerja (bukan hanya 3 menit).
    const isPm2 = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
    const restartMode = opts.restartMode || (isPm2 ? 'pm2' : 'none');
    let port = Number(opts.port || 0);
    if (!port) {
      try {
        const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        port = Number(settings.server_port) || 0;
      } catch (_) {}
    }
    if (!port) port = Number(process.env.PORT || 3001);
    const helperConfig = {
      rootDir: root,
      backupDir,
      installed,
      restartMode,
      restartCommand: opts.restartCommand || null,
      pm2AppName: opts.pm2AppName || process.env.PM2_APP_NAME || 'billing-rtrw',
      healthUrl: opts.healthUrl || ('http://127.0.0.1:' + port + '/health'),
      healthTimeoutMs: opts.healthTimeoutMs || 45000,
      expectedAppVersion: check.manifest.appVersion || null,
      previousAppVersion,
      lockDir: lockDirPath(root),
      version: check.remoteVersion,
      changedFiles: check.changedFiles,
      totalFiles: check.totalFiles, codeFiles: check.codeFiles,
      changedCount: check.changedCount, installCount: check.installCount,
      log
    };
    const configPath = path.join(backupDir, 'helper-config.json');
    fs.writeFileSync(configPath, JSON.stringify(helperConfig, null, 2));

    const pending = {
      ok: true, status: restartMode === 'none' ? 'installed-needs-restart' : 'restarting',
      version: check.remoteVersion, changedFiles: check.changedFiles,
      totalFiles: check.totalFiles, codeFiles: check.codeFiles,
      changedCount: check.changedCount, installCount: check.installCount,
      backupDir: 'backups/gobesnet-update-' + stamp, at: new Date().toISOString(), log
    };
    writeResult(root, pending);
    pruneBackups(root, backupDir);

    // Mode none tidak butuh helper (tidak ada restart/health check);
    // kunci langsung dilepas agar cek/update berikutnya tidak tertahan.
    const shouldSpawnHelper = opts.spawnHelper === true ||
      (opts.spawnHelper !== false && restartMode !== 'none');
    if (shouldSpawnHelper) {
      const installedHelper = path.join(root, 'services', 'gobesnetUpdateHelper.js');
      const helperPath = fs.existsSync(installedHelper)
        ? installedHelper
        : path.join(__dirname, 'gobesnetUpdateHelper.js');
      const child = spawn(process.execPath, [helperPath, configPath], {
        detached: true, stdio: 'ignore', cwd: root
      });
      child.unref();
      helperOwnsLock = true;
      // Catat pid helper di status (helper sendiri mencatat pid+heartbeat
      // di lock). Hanya bila status masih restarting versi ini, agar
      // hasil akhir helper tidak tertimpa.
      try {
        const current = JSON.parse(fs.readFileSync(
          path.join(root, 'backups', 'gobesnet-update-last.json'), 'utf8'));
        if (current.status === 'restarting' && current.version === pending.version) {
          current.helperPid = child.pid;
          writeResult(root, current);
          pending.helperPid = child.pid;
        }
      } catch (_) {}
      log.push(restartMode === 'none'
        ? 'Tidak berjalan di PM2: restart aplikasi manual agar versi baru aktif'
        : 'Restart PM2 + health check berjalan, hasil tampil di halaman ini');
    } else if (restartMode === 'none') {
      log.push('Tidak berjalan di PM2: restart aplikasi manual agar versi baru aktif');
    }
    return pending;
  } catch (e) {
    if (installed.length) {
      try { restoreFromBackup(root, backupDir, installed); } catch (_) {}
    }
    const result = {
      ok: false, status: 'failed', error: String(e && e.message || e),
      backupDir: 'backups/gobesnet-update-' + stamp, at: new Date().toISOString(), log
    };
    // Penolakan sebelum backup (downgrade/package/kunci) tidak menimpa
    // hasil update terakhir yang sukses dengan status gagal membingungkan?
    // Tetap catat: admin harus melihat alasan penolakan terakhir.
    writeResult(root, result);
    throw Object.assign(new Error(result.error), { result, code: e && e.code });
  } finally {
    running = false;
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    if (lockHeld && !helperOwnsLock) releaseLock(root);
  }
}

module.exports = {
  PERMANENT_FILES,
  MANIFEST_NAME,
  DEFAULT_RAW_BASE,
  MAX_FILE_BYTES,
  KEEP_BACKUPS,
  LOCK_DIR_NAME,
  discoverPermanentFiles,
  discoverLegacyBootstrapFiles,
  validateManifest,
  isSafeManifestPath,
  isLegacyUpdaterSafePath,
  compareVersions,
  parseVersion,
  encodePathForUrl,
  checkForUpdate,
  runUpdate,
  getLastResult,
  writeResult,
  reconcileRestartingResult,
  lockState,
  isPidAlive,
  HEARTBEAT_STALE_MS,
  LEGACY_LOCK_GRACE_MS,
  RESTARTING_LOCK_MISSING_GRACE_MS,
  LOCK_STALE_MS,
  restoreFromBackup,
  pruneBackups,
  acquireLock,
  releaseLock,
  lockDirPath,
  readAppVersion,
  getInstalledManifest,
  countManifestFiles,
  sha256,
  isTextPath,
  normalizeLineEndings,
  verifyDownloaded,
  downloadVerifiedFile,
  localMatchesManifest,
  KNOWN_PACKAGE_JSON_BASELINES,
  KNOWN_PACKAGE_LOCK_BASELINES,
  parsePackageJson,
  dependencyNamesOf,
  assessPackageCompatibility
};
