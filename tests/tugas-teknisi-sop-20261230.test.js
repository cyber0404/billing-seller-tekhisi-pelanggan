'use strict';
/* Halaman Tugas Teknisi + SOP Teknisi WiFi (Imam 2026-12-30):
   satu tiket yang sama dengan Keluhan Pelanggan, isi keluhan
   konsumen tidak diubah; admin menugaskan teknisi/prioritas/status,
   foto sebelum/sesudah, lokasi/jam, stok, laporan SOP tampil.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/tugas-teknisi-sop-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sop = require('../utils/techTaskSop');

test('SOP Teknisi WiFi: bukan NOC, cek jalur 2x seminggu, dokumentasi, stok, aset', () => {
  const text = sop.SOP_TEKNISI_WIFI.join(' ');
  assert.match(text, /bukan Teknisi NOC/);
  assert.match(text, /dilarang mengubah MikroTik, OLT/);
  assert.match(text, /minimal 2 kali dalam 1 minggu/);
  assert.match(text, /foto sebelum dan sesudah, lokasi, tanggal dan jam/);
  assert.match(text, /Stok barang dan alat dicatat/);
  assert.match(text, /Standby 24 jam/);
  assert.match(text, /dilarang menjual, menggadaikan/i);
});

test('jenis tugas: keluhan konsumen dikenali, kategori lama tidak ditebak', () => {
  assert.equal(sop.normalizeTaskKind('', { customer_id: 7 }), 'keluhan');
  assert.equal(sop.normalizeTaskKind('', { customer_id: 0 }), 'umum');
  assert.equal(sop.normalizeTaskKind('cek-jalur', { customer_id: 0 }), 'cek-jalur');
  assert.equal(sop.normalizeTaskKind('kategori-asing', { customer_id: 7 }), 'umum');
  assert.equal(sop.normalizeTaskKind('perbaikan', { customer_id: 7 }), 'perbaikan');
  // v188 satu definisi server=APK: berpelanggan = keluhan
  // (checklist pelanggan), label jenis tetap perbaikan.
  assert.equal(sop.isConsumerTicket({ customer_id: 7, category: 'perbaikan' }), true);
  assert.equal(sop.isConsumerTicket({ customer_id: 7 }), true);
  assert.equal(sop.isConsumerTicket({ customer_id: 0 }), false);
  assert.equal(sop.priorityLabel('urgent'), 'Darurat');
  assert.equal(sop.normalizePriority('asing'), 'normal');
});

test('tugas umum SOP valid; keluhan konsumen ditolak dari halaman tugas', () => {
  const ok = sop.validateGeneralTaskInput({
    kind: 'cek-jalur', subject: 'Cek jalur ODP', message: 'Foto sebelum/sesudah',
    technician_id: '3', priority: 'high', scheduled_at: '2026-12-31T08:00' });
  assert.equal(ok.kind, 'cek-jalur');
  assert.equal(ok.technicianId, 3);
  assert.equal(ok.priority, 'high');
  assert.equal(ok.scheduledAt, '2026-12-31 08:00:00');
  assert.throws(() => sop.validateGeneralTaskInput({
    kind: 'keluhan', subject: 'x', message: 'y' }), /Keluhan Pelanggan/);
  assert.throws(() => sop.validateGeneralTaskInput({
    kind: 'umum', subject: '', message: 'y' }), /Judul tugas wajib/);
  assert.throws(() => sop.validateGeneralTaskInput({
    kind: 'umum', subject: 'x', message: 'y', scheduled_at: 'besok' }),
    /Jadwal tugas tidak valid/);
});

test('ringkasan laporan SOP jujur: belum lengkap tidak dikarang lengkap', () => {
  const empty = sop.sopReportSummary({});
  assert.equal(empty.complete, false);
  assert.equal(empty.done, 0);
  const full = sop.sopReportSummary({
    technician_id: 1, before_photo_count: 1, after_photo_count: 2,
    last_lat: -7.3, last_lng: 108.2, has_stock_report: true,
    checklist: [{ label: 'a', done: true }], completion_notes: 'Beres' });
  assert.equal(full.complete, true);
  assert.equal(full.done, full.total);
});

test('rute + menu: halaman khusus admin, keluhan konsumen tidak diubah', () => {
  const routes = read('routes/adminPortal.js');
  // Menu disembunyikan hanya menyembunyikan menu; halaman admin
  // tetap restrictToAdmin dan tidak dimatikan requireSidebarMenuAccess.
  assert.match(routes, /router\.get\('\/tech-tasks', requireAdminSession, restrictToAdmin, \(req, res\)/);
  assert.match(routes, /router\.post\('\/tech-tasks\/create', requireAdminSession, restrictToAdmin/);
  assert.match(routes, /router\.post\('\/tech-tasks\/:id\/update', requireAdminSession, restrictToAdmin/);
  const service = read('services/techTaskService.js');
  // Update tugas tidak pernah menulis subjek/pesan/pelanggan keluhan.
  assert.doesNotMatch(service, /UPDATE tickets SET[^']*(subject|message|customer_id)/);
  assert.doesNotMatch(service, /updateTicketContent/);
  assert.match(service, /updateTicketStatus/);
  const sidebar = read('services/sidebarMenuService.js');
  assert.match(sidebar, /key: 'tech_tasks'.*href: '\/admin\/tech-tasks'.*labelDefault: 'Tugas Teknisi', roles: \['admin'\]/);
  assert.match(sidebar, /tech_tasks: STATE_VISIBLE/);
  // Menu keluhan lama tetap ada persis.
  assert.match(sidebar, /key: 'tickets'.*href: '\/admin\/tickets'.*labelDefault: 'Keluhan Pelanggan', roles: \['admin', 'cashier'\]/);
});

test('tampilan: isi sesuai permintaan Imam + responsif', () => {
  const view = read('views/admin/tech_tasks.ejs') +
    read('views/admin/partials/tech_tasks_list.ejs');
  for (const label of ['Tugas Teknisi', 'SOP Teknisi WiFi Gobes.Net',
    'Buat Tugas Umum SOP', 'Keluhan Konsumen (tidak diubah di sini)',
    'Foto Sebelum / Sesudah', 'Stok / Bahan Terpakai', 'Catatan Hasil',
    'Laporan SOP', 'Checklist Penyelesaian', 'Teknisi Ditugaskan',
    'Prioritas', 'Belum ada teknisi', 'width=device-width']) {
    assert.ok(view.includes(label), label);
  }
  assert.match(view, /@media\(max-width:640px\)/);
  assert.doesNotMatch(view, /name="subject"[^>]*value="<%=\s*task\.subject/);
});
