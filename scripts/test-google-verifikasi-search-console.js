'use strict';
/* File verifikasi Google Search Console untuk www.gobes.my.id.
   PERMANEN: jangan dihapus sesudah verifikasi berhasil, Google
   memeriksa ulang berkala. File harus tetap di root public/ agar
   terbuka di https://www.gobes.my.id/googlede60a51e83cbbf1b.html
   dan tetap masuk manifest update agar tidak hilang sesudah update.
   Jalankan: node scripts/test-google-verifikasi-search-console.js */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const rel = 'public/googlede60a51e83cbbf1b.html';
const SHA256 = '83aff2d39bc31da968c758821fd5c656312b578595f41ce1ec33cd0a1d1cc382';
const SIZE = 53;
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const svc = require('../services/gobesnetUpdateService');

ok('file verifikasi ada di root public/', fs.existsSync(path.join(root, rel)));
const buf = fs.readFileSync(path.join(root, rel));
ok('ukuran persis ' + SIZE + ' byte', buf.length === SIZE);
ok('sha256 persis file unggahan Imam', svc.sha256(buf) === SHA256);
ok('tanpa BOM/CRLF yang mengubah isi', !buf.includes(0x0d) &&
  !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf));

ok('path aman untuk manifest update', svc.isSafeManifestPath(rel));
ok('ditemukan otomatis generator manifest',
  svc.discoverPermanentFiles(root).includes(rel));

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'gobesnet-update.json'), 'utf8'));
const entry = manifest.files.find((f) => f.path === rel);
ok('masuk gobesnet-update.json', !!entry);
ok('manifest sha256+ukuran cocok file',
  entry && entry.sha256 === SHA256 && entry.size === SIZE);

const app = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
ok('express.static menyajikan folder public/ di root URL',
  app.includes("express.static(path.join(__dirname, 'public')"));
ok('tidak ada redirect/route yang menimpa file verifikasi',
  !app.includes('googlede60a51e83cbbf1b'));
ok('host *.gobes.my.id lolos penjaga captive portal',
  app.includes("host.endsWith('.gobes.my.id')"));

const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
ok('.gitignore tidak mengabaikan file verifikasi',
  !/googlede60a51e83cbbf1b|public\/\*\.html/.test(gitignore));

console.log(n + ' tes verifikasi Google Search Console lulus');
