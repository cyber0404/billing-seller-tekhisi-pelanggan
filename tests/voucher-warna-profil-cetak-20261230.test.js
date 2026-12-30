'use strict';
/* Warna cetak voucher beda per profil (Imam 2026-12-30).
   Akar lama: pemetaan harga Mikhmon lama membuat 3500=5000 ungu
   dan 8000/18000/50000 sama-sama pink; Kartu/Sederhana/Minimal
   belum memakai warna profil sama sekali.
   Jalankan: node --test tests/voucher-warna-profil-cetak-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { colorForPrice, colorForVoucherProfile, renderMikhmonPrint } =
  require('../utils/mikhmonPrintTemplate');

// Profil Imam sekarang (30-Hari dimatikan, hanya pemetaan warna).
const PROFILES = [
  { profile_name: '7-Jam', validity: '7h', price: 2500, color: '#000000' },
  { profile_name: '13-Jam', validity: '13h', price: 3500, color: '#800080' },
  { profile_name: '1-Hari', validity: '1d', price: 5000, color: '#0B4FA2' },
  { profile_name: '2-Hari', validity: '2d', price: 8000, color: '#137333' },
  { profile_name: '7-Hari', validity: '7d', price: 18000, color: '#B42318' },
  { profile_name: '30-Hari', validity: '4w', price: 50000, color: '#8A5A00' },
];

function contrastOnWhite(hex) {
  const lum = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)))
    .reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
  return 1.05 / (lum + 0.05);
}

test('tiap profil Imam warna beda, jangkar 2500 hitam 3500 ungu, kontras aman', () => {
  const colors = PROFILES.map((p) => colorForVoucherProfile(p));
  assert.deepEqual(colors, PROFILES.map((p) => p.color));
  assert.equal(new Set(colors).size, PROFILES.length, 'tidak ada warna kembar');
  for (const c of colors) assert.ok(contrastOnWhite(c) >= 4.5, c);
  // Harga saja (batch lama tanpa nama profil terbaca) ikut beda.
  assert.deepEqual(PROFILES.map((p) => colorForPrice(p.price)), colors);
  // Harga lama Mikhmon tetap dikenali.
  assert.equal(colorForPrice(6000), '#8A6D00');
  assert.equal(colorForPrice(15000), '#1433FD');
  assert.equal(colorForPrice(45000), '#663399');
  assert.equal(colorForPrice(9999), '#C2185B');
});

test('profil sama selalu warna sama; profil asing stabil bukan acak', () => {
  for (const p of PROFILES) {
    assert.equal(colorForVoucherProfile(p), colorForVoucherProfile({ ...p }));
    // Nama profil menang walau harga berubah: warna tidak bergeser.
    assert.equal(colorForVoucherProfile({ ...p, price: p.price + 500 }), p.color);
  }
  const asing = { profile_name: 'PromoBaru', validity: '3d', price: 12000 };
  assert.equal(colorForVoucherProfile(asing), colorForVoucherProfile({ ...asing }));
  assert.ok(!PROFILES.some((p) => p.color === colorForVoucherProfile(asing)));
  assert.ok(contrastOnWhite(colorForVoucherProfile(asing)) >= 4.5);
});

test('render MKS semua profil: warna beda, geometri/logo/QR/teks utuh', () => {
  for (const p of PROFILES.slice(0, 5)) {
    const html = renderMikhmonPrint({
      batch: { ...p, comment: 'vc-1-12.30.26-Seller ' + p.validity },
      vouchers: [{ code: '12345678', password: '12345678', comment: 'vc-1' }],
      qrByCode: { 12345678: 'data:image/png;base64,x' },
      hotspotHost: 'gobes.net.wifi.id', phone: '0812 3456 7890',
    });
    assert.ok(html.includes('background:' + p.color), p.profile_name + ' footer');
    assert.ok(html.includes('color:' + p.color), p.profile_name + ' harga/kode');
    assert.ok(html.includes('border-color:' + p.color), p.profile_name + ' QR');
    assert.ok(html.includes('grid-template-columns:repeat(4,49.25mm)'));
    assert.ok(html.includes('.mks-card{width:49.25mm;height:35mm'));
    assert.ok(html.includes('/img/logo-voucher-gobesnet.svg?v=20261222b'));
    assert.ok(html.includes('we definitely can'));
    assert.ok(html.includes('12345678') && html.includes('data:image/png'));
    assert.ok(html.includes('Rp ' + p.price.toLocaleString('id-ID')));
  }
});

test('Kartu (print_vouchers.ejs) memakai warna profil, QR/teks utuh', async () => {
  for (const p of PROFILES.slice(0, 5)) {
    const html = await ejs.renderFile(path.join(ROOT, 'views/admin/print_vouchers.ejs'), {
      lang: 'id', t: (k, d) => d, company: 'GOBES NET',
      settings: { company_header: 'GOBES NET' },
      batch: { id: 1, ...p, package_name: p.profile_name, validity_label: p.validity },
      vouchers: [{ code: '12345678', password: '12345678' }],
      style: 'cards', renderedHtml: '', templateError: '',
      qrByCode: { 12345678: 'data:image/png;base64,x' },
      hotspotHost: 'gobes.net.wifi.id', hotspotQrNotice: '',
      printPhone: '0812', printColor: p.color, printNotice: null,
    });
    assert.ok(html.includes('--vc:' + p.color), p.profile_name);
    assert.ok(html.includes(p.profile_name) && html.includes('12345678'));
    assert.ok(html.includes('data:image/png'));
  }
});

test('Sederhana/Minimal/custom/pratinjau/thermal satu sumber warna', () => {
  const route = read('routes/adminPortal.js');
  assert.ok(route.includes('colorForVoucherProfile(batch)'));
  assert.ok(route.includes('border:1.5px solid var(--vc,#334155)'), 'simple');
  assert.ok(route.includes('border:1.5px dashed var(--vc,#334155)'), 'minimal');
  assert.ok(route.includes('color: colorForVoucherProfile(batch)'), 'var custom');
  assert.ok(route.includes('.card{border:1.5px solid %color%'), 'default custom');
  const view = read('views/admin/vouchers.ejs');
  assert.ok(view.includes('%color% (warna profil)'), 'hint penanda');
  assert.ok((view.match(/%color%/g) || []).length >= 8, 'preset pratinjau');
  const thermal = read('views/agent/print_thermal_voucher.ejs');
  assert.ok(thermal.includes('profile-accent') && thermal.includes('--vc:'));
  assert.ok(read('routes/agentPortal.js').includes('colorForVoucherProfile'));
  // APK A4 memakai HTML server MKS yang sama.
  assert.ok(read('routes/customerAPI.js').includes('renderMikhmonPrint'));
});
