'use strict';
/* Pencarian Tugas Teknisi ketik langsung (Imam 2026-12-30):
   ketik nama pelanggan mis. "Asep" hasil keluar sendiri tanpa
   pencet Cari, server saja, APK tidak diubah.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/tugas-teknisi-cari-langsung-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('kotak cari ketik langsung: input memicu pencarian tanpa tombol', () => {
  const view = read('views/admin/tech_tasks.ejs');
  assert.match(view, /id="tt-filter-form"/);
  assert.match(view, /id="tt-q" name="q"[\s\S]*?autocomplete="off"/);
  assert.match(view, /input\.addEventListener\('input',schedule\)/);
  assert.match(view, /setTimeout\(liveSearch,300\)/);
  assert.match(view, /ketik nama pelanggan \(mis\. Asep\) hasil langsung keluar sendiri/);
  // Filter lain ikut hidup, tombol Cari/Enter tetap ada.
  assert.match(view, /querySelectorAll\('select,input\[type="checkbox"\]'\)/);
  assert.match(view, /> Cari \/ Filter<\/button>/);
});

test('hasil diambil dari server sama, daftar+jumlah diganti tanpa reload', () => {
  const view = read('views/admin/tech_tasks.ejs');
  assert.match(view, /id="tt-list"/);
  assert.match(view, /id="tt-count"/);
  assert.match(view, /new URLSearchParams\(new FormData\(form\)\)/);
  assert.match(view, /fetch\(url,\{credentials:'same-origin'/);
  assert.match(view, /list\.innerHTML=fresh\.innerHTML/);
  assert.match(view, /count\.textContent=freshCount\.textContent/);
  // Jawaban lama tidak menimpa ketikan terbaru; gagal ambil hasil
  // menyaring daftar tampil, layar tidak dikosongkan.
  assert.match(view, /if\(mySeq!==seq\)return;/);
  assert.match(view, /card\.textContent\.toLowerCase\(\)\.includes\(q\)/);
});

test('server: q menyaring nama pelanggan/teknisi/keluhan/nomor tiket', () => {
  const service = read('services/techTaskService.js');
  assert.match(service, /const q = String\(filters\.q \|\| ''\)\.trim\(\)\.toLowerCase\(\);/);
  assert.match(service, /\[t\.id, t\.customer_name, t\.customer_phone,\s*\n\s*t\.subject, t\.message, t\.technician_name\]/);
  // Logika saring yang sama: "asep" menemukan pelanggan ASEP.
  const tasks = [
    { id: 1, customer_name: 'ASEP HIDAYAT', customer_phone: '08', subject: 'Gangguan', message: '', technician_name: 'Budi' },
    { id: 2, customer_name: 'YUYUN', customer_phone: '08', subject: 'Modem baru', message: '', technician_name: 'Asep' },
    { id: 3, customer_name: 'JEJE', customer_phone: '08', subject: 'Lemot', message: '', technician_name: 'Budi' }
  ];
  const q = 'asep';
  const found = tasks.filter(t => [t.id, t.customer_name, t.customer_phone,
    t.subject, t.message, t.technician_name]
    .some(v => String(v || '').toLowerCase().includes(q)));
  assert.deepEqual(found.map(t => t.id), [1, 2]);
});

test('rute tetap khusus admin; keluhan konsumen tidak diubah', () => {
  const routes = read('routes/adminPortal.js');
  assert.match(routes, /router\.get\('\/tech-tasks', requireAdminSession, restrictToAdmin,/);
  const view = read('views/admin/tech_tasks.ejs');
  assert.match(view, /Keluhan Konsumen \(tidak diubah di sini\)/);
});
