'use strict';
/* Tes logo Gobes.Net pilihan 1 Imam (lingkaran navy premium GN silver/biru):
   aset ada + dimensi persegi + ukuran wajar + sudut transparan/opaque benar
   + referensi favicon/apple-touch/sidebar/manifest/SW mengarah logo baru. */
const fs = require('fs'), path = require('path'), assert = require('assert'), zlib = require('zlib');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const V = 'gn20261220';

/* --- baca PNG: dimensi IHDR + sampel piksel (inflate + unfilter) --- */
function pngInfo(rel) {
  const buf = fs.readFileSync(path.join(root, rel));
  assert(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), rel + ' bukan PNG');
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  const bitDepth = buf[24], colorType = buf[25];
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert(bitDepth === 8 && ch > 0, rel + ' format PNG tidak didukung tes');
  const stride = width * ch, px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride), prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? out[i - ch] : 0, b = prev ? prev[i] : 0, c = (prev && i >= ch) ? prev[i - ch] : 0;
      let v = row[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      out[i] = v & 255;
    }
  }
  const at = (x, y) => { const i = (y * width + x) * ch; return [px[i], px[i + 1], px[i + 2], ch === 4 ? px[i + 3] : 255]; };
  return { width, height, colorType, bytes: buf.length, at };
}

const assets = [
  ['public/img/logo-gn.png', 512], ['public/img/logo.png', 512],
  ['public/img/pwa-192.png', 192], ['public/img/pwa-512.png', 512]
];
const info = {};
for (const [rel, size] of assets) {
  ok(rel + ' ada', fs.existsSync(path.join(root, rel)));
  info[rel] = pngInfo(rel);
  ok(rel + ' persegi ' + size + 'x' + size, info[rel].width === size && info[rel].height === size);
  ok(rel + ' ukuran wajar <500KB (' + info[rel].bytes + 'B)', info[rel].bytes < 500 * 1024);
}
/* logo utama: sudut transparan (enak di navy/krem), tengah opak navy */
for (const rel of ['public/img/logo-gn.png', 'public/img/logo.png']) {
  const p = info[rel];
  ok(rel + ' sudut transparan', p.at(2, 2)[3] === 0 && p.at(509, 2)[3] === 0 && p.at(2, 509)[3] === 0 && p.at(509, 509)[3] === 0);
  const c = p.at(256, 256);
  ok(rel + ' tengah opak', c[3] === 255);
  const top = p.at(256, 20);
  ok(rel + ' lingkaran tidak terpotong atas', top[3] > 200);
}
/* PWA maskable: latar navy penuh sampai sudut, logo di zona aman tengah */
for (const rel of ['public/img/pwa-192.png', 'public/img/pwa-512.png']) {
  const p = info[rel], corner = p.at(1, 1), mid = p.at(p.width >> 1, p.height >> 1);
  ok(rel + ' sudut navy opak', corner[3] === 255 && corner[2] > corner[0] && corner[0] < 40);
  ok(rel + ' tengah terisi logo', mid[3] === 255 && (mid[0] + mid[1] + mid[2]) > 60);
}

/* pwa-icon.svg menyematkan PNG logo baru, favicon.ico valid */
const svg = read('public/img/pwa-icon.svg');
ok('pwa-icon.svg viewBox 512 + PNG tersemat', svg.includes('viewBox="0 0 512 512"') && svg.includes('data:image/png;base64,'));
ok('pwa-icon.svg <500KB', Buffer.byteLength(svg) < 500 * 1024);
const ico = fs.readFileSync(path.join(root, 'public/favicon.ico'));
ok('favicon.ico valid multi-ukuran', ico.readUInt16LE(0) === 0 && ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) >= 3);

/* manifest publik: ikon benar + berkasnya cocok dimensi */
const manifest = JSON.parse(read('public/manifest.webmanifest'));
ok('manifest nama Gobes Net', /Gobes Net/.test(manifest.name));
for (const icon of manifest.icons) {
  const rel = 'public' + icon.src;
  ok('manifest ikon ada ' + icon.src, fs.existsSync(path.join(root, rel)));
  const p = pngInfo(rel);
  ok('manifest ikon dimensi ' + icon.src + ' ' + icon.sizes, icon.sizes === p.width + 'x' + p.height);
}
ok('manifest ada maskable 192+512', ['192x192', '512x512'].every(s =>
  manifest.icons.some(i => i.sizes === s && /maskable/.test(i.purpose || ''))));

/* admin manifest di app-customer.js */
const app = read('app-customer.js');
const adminBlock = app.slice(app.indexOf("app.get('/admin/manifest.webmanifest'"), app.indexOf("app.get('/admin/manifest.webmanifest'") + 900);
for (const src of ['/img/logo-gn.png', '/img/pwa-icon.svg', '/img/pwa-192.png', '/img/pwa-512.png'])
  ok('admin manifest ikon ' + src, adminBlock.includes(src));

/* branding permanen menyamakan daftar ikon manifest */
const brand = read('gobesnet-branding.sh');
ok('branding ikon logo-gn permanen', brand.includes('{"src": "/img/logo-gn.png", "sizes": "512x512"'));

/* service worker: cache baru + precache logo baru */
const sw = read('public/sw.js');
ok('sw cache versi logo baru', sw.includes("customer-pwa-v4-" + V) && !sw.includes('customer-pwa-v3'));
for (const u of ['/img/logo-gn.png?v=' + V, '/img/logo.png?v=' + V, '/img/pwa-192.png', '/img/pwa-512.png', '/img/pwa-icon.svg', '/manifest.webmanifest'])
  ok('sw precache ' + u, sw.includes("'" + u + "'"));

/* sidebar admin menampilkan logo, bukan ikon wifi generik */
const sb = read('views/admin/partials/sidebar.ejs');
ok('sidebar logo Gobes.Net', sb.includes('<img src="/img/logo-gn.png?v=' + V + '" alt="Logo Gobes.Net"'));
const adminLogin = read('views/admin/login.ejs');
ok('login admin logo Gobes.Net 88px bukan perisai', adminLogin.includes('<img src="/img/logo-gn.png?v=' + V + '" alt="Logo Gobes.Net" width="88" height="88">') && !adminLogin.includes('bi-shield-lock-fill'));
ok('login admin footer Cyber 004 tidak terpotong', adminLogin.includes('Created by Cyber 004') && adminLogin.includes('overflow-wrap:anywhere'));
ok('sidebar tanpa ikon wifi generik di brand', !sb.includes('<div class="sb-icon"><i class="bi bi-wifi"></i></div>'));

/* favicon + apple-touch SEMUA view ber-<head> (admin/agent/collector/tech/publik) */
function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);}
const viewFiles = walk(path.join(root,'views')).filter(f=>f.endsWith('.ejs')).map(f=>path.relative(root,f)).filter(f=>/<head/i.test(read(f)));
ok('ada view ber-head untuk dicek favicon ('+viewFiles.length+')', viewFiles.length>=80);
for (const f of viewFiles) {
  const s = read(f);
  ok(f + ' favicon.ico tab browser', s.includes('<link rel="icon" href="/favicon.ico?v=' + V + '" sizes="any">'));
  ok(f + ' favicon logo baru', s.includes('<link rel="icon" type="image/png" href="/img/logo-gn.png?v=' + V + '">'));
  ok(f + ' apple-touch logo baru', s.includes('<link rel="apple-touch-icon" href="/img/pwa-192.png?v=' + V + '">'));
  ok(f + ' tanpa favicon lama', !/rel="(icon|apple-touch-icon)"[^>]*href="\/img\/logo\.png"/.test(s));
}
for (const f of ['views/admin/settings.ejs','views/admin/sidebar_settings.ejs','views/admin/dashboard.ejs'])
  ok(f + ' favicon settings/admin eksplisit', read(f).includes('/favicon.ico?v=' + V));

/* sidebar settings: kunci premium instalasi baru + minimal donasi jelas, inti gratis */
const ss = read('views/admin/sidebar_settings.ejs');
for (const txt of ['Donasi lifetime Rp250.000 sekali donasi','Menu premium terkunci di instalasi baru','NOC Wallboard','Manajemen OLT','Voice AI','Gaji &amp; Payroll','Menu inti tetap gratis','Tagihan','Menu inti dan pembayaran jangan dikunci','instalasi lama','tidak bisa dipakai ulang atau di device lain'])
  ok('sidebar settings premium: '+txt, ss.includes(txt));
ok('sidebar settings tanpa label seikhlasnya membingungkan', !ss.includes('Seikhlasnya') && !ss.includes('Password Aktivasi'));

console.log('\nLOGO GOBESNET OK (' + n + ' pemeriksaan)');
