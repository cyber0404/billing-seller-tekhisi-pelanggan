'use strict';
// Update online APK: arsip sah tidak ditolak "paket tidak cocok".
// Akar v177: getPackageArchiveInfo(GET_SIGNING_CERTIFICATES) saja
// mengembalikan signingInfo null/kosong di sebagian Android
// (API 28/29 dan 13 OEM), jadi signerHashes(archive) kosong dan
// update sah dibatalkan walau sha256, nama paket, versi, dan
// penandatangan sebenarnya sama persis dengan terpasang.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

const helper = read('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt');
// Dua flag sekaligus agar signingInfo arsip terisi.
ok(helper.includes('GET_SIGNING_CERTIFICATES or'), 'flag modern digabung');
ok(helper.includes('GET_SIGNATURES'), 'flag lama ikut diminta');
// Penandatangan dibaca dari dua sumber, bukan signingInfo saja.
ok(helper.includes('signingInfo?.apkContentsSigners'), 'sumber signingInfo');
ok(helper.includes('info.signatures?.let'), 'sumber signatures lama');
// Sebab ditolak disebut persis, tidak digeneralisasi.
for (const sebab of ['nama paket beda', 'versi beda dari server',
  'versi tidak lebih baru', 'penandatangan belum terbaca',
  'penandatangan beda', 'berkas APK belum terbaca']) {
  ok(helper.includes(sebab), 'sebab jujur: ' + sebab);
}
ok(!helper.includes('(nama paket/versi/penandatangan)'),
  'pesan generik lama hilang');
// Pengaman tidak dilonggarkan: sha256 tetap wajib sebelum pasang,
// penandatangan tetap dibandingkan dengan terpasang.
ok(helper.includes('actual != expectedSha256'), 'sha256 tetap wajib');
ok(helper.includes('signerHashes(archive) != signerHashes(installed)'),
  'penandatangan tetap dibandingkan');
ok(helper.includes('archive.packageName != activity.packageName'),
  'nama paket tetap dibandingkan');
// Versi APK naik dari v177 (code 59).
const gradle = read('android-app/app/build.gradle.kts');
ok(/versionCode = 61/.test(gradle), 'versionCode 61');
ok(/versionName = "1\.7\.9"/.test(gradle), 'versionName 1.7.9');
console.log(`update-apk-penandatangan: ${n} pemeriksaan lulus`);
