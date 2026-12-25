'use strict';
/** Fixture sapaan sopan tiket keluhan ke pelanggan (Imam). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const g = require('../utils/ticketGreeting');
let n = 0;
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
// Jam UTC -> WIB (UTC+7): batas persis.
const at = (utc) => new Date(`2026-12-24T${utc}:00Z`);
eq(g.waktuSapaan(at('21:00')), 'selamat pagi', '04.00 WIB pagi');
eq(g.waktuSapaan(at('03:59')), 'selamat pagi', '10.59 WIB pagi');
eq(g.waktuSapaan(at('04:00')), 'selamat siang', '11.00 WIB siang');
eq(g.waktuSapaan(at('07:59')), 'selamat siang', '14.59 WIB siang');
eq(g.waktuSapaan(at('08:00')), 'selamat sore', '15.00 WIB sore');
eq(g.waktuSapaan(at('11:59')), 'selamat sore', '18.59 WIB sore');
eq(g.waktuSapaan(at('12:00')), 'selamat malam', '19.00 WIB malam');
eq(g.waktuSapaan(at('20:59')), 'selamat malam', '03.59 WIB malam');
eq(g.sapaanPelanggan('Budi', at('10:00')),
  'Assalamualaikum, selamat sore Kak Budi.', 'sapaan nama ada');
eq(g.sapaanPelanggan('', at('10:00')),
  'Assalamualaikum, selamat sore Kak.', 'sapaan nama kosong cukup Kak');
eq(g.sapaanPelanggan(null, at('10:00')),
  'Assalamualaikum, selamat sore Kak.', 'sapaan nama null tidak tampil');
eq(g.sapaanPelanggan('null', at('10:00')),
  'Assalamualaikum, selamat sore Kak.', 'sapaan nama "null" tidak tampil');

// Struktur persis Imam tepat sekali (template bawaan).
const rendered = g.ensureReceivedElements(g.renderTicketTemplate(
  g.DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_new_message,
  { nama: 'Budi', tiket: 7, subjek: 'Internet mati',
    status: 'Belum ditangani', teknisi: 'menunggu penugasan admin' },
  at('10:00')));
ok(rendered.startsWith('Assalamualaikum, selamat sore Kak Budi.\n\n' +
  'Terima kasih, laporan Kakak sudah kami terima. Mohon maaf atas ' +
  'ketidaknyamanannya. Tim terkait akan segera mengeceknya dan ' +
  'mengabari perkembangannya. Mohon ditunggu ya, Kak.'),
  'struktur persis Imam di awal pesan tiket diterima');
ok(rendered.endsWith('Salam,\nTim Gobes Net'), 'penutup Salam Tim Gobes Net');
for (const phrase of ['Assalamualaikum', 'Mohon maaf atas ketidaknyamanannya',
  'mengabari perkembangannya', 'Mohon ditunggu ya, Kak', 'Tim Gobes Net']) {
  eq(rendered.split(phrase).length - 1, 1, `"${phrase}" tepat sekali`);
}
ok(rendered.includes('🎫 Tiket: #7'), 'fakta nomor tiket tetap ada');

// Template lama tanpa sapaan/unsur: ditambah sekali.
const legacy = g.ensureReceivedElements(g.renderTicketTemplate(
  'Halo {nama}, laporan diterima. Tiket #{tiket}.',
  { nama: 'Sari', tiket: 9 }, at('01:00')));
ok(legacy.startsWith('Assalamualaikum, selamat pagi Kak Sari.'),
  'template lama ditambah sapaan');
for (const phrase of ['Assalamualaikum', 'laporan Kakak sudah kami terima',
  'Mohon maaf atas ketidaknyamanannya', 'segera mengeceknya',
  'mengabari perkembangannya', 'Mohon ditunggu', 'Tim Gobes Net']) {
  eq(legacy.split(phrase).length - 1, 1, `template lama "${phrase}" tepat sekali`);
}
// Template {sapaan} + unsur lengkap: tidak dobel.
const full = g.ensureReceivedElements(g.renderTicketTemplate(
  '{sapaan}\n\nTerima kasih, laporan Kakak sudah kami terima. ' +
  'Mohon maaf atas ketidaknyamanannya. Tim terkait akan segera ' +
  'mengeceknya dan mengabari perkembangannya. Mohon ditunggu ya, Kak.' +
  '\n\nSalam,\nTim Gobes Net',
  { nama: 'Sari' }, at('01:00')));
eq(full.split('Assalamualaikum').length - 1, 1, '{sapaan} tidak dobel');
eq(full.split('Tim Gobes Net').length - 1, 1, 'salam tidak dobel');
// Sapaan manual admin tidak didobel.
const manual = g.ensureGreeting(
  'Assalamualaikum, selamat malam Kak Sari.\n\nIsi manual.', 'Sari', at('01:00'));
eq(manual.split('Assalamualaikum').length - 1, 1, 'sapaan manual tidak dobel');
// Variabel waktu_sapaan + nama.
eq(g.renderTicketTemplate('{waktu_sapaan} Kak {nama}', { nama: 'Dewi' }, at('05:00')),
  'Assalamualaikum, selamat siang Kak Dewi.\n\nselamat siang Kak Dewi' +
  '\n\nSalam,\nTim Gobes Net',
  'variabel waktu_sapaan dan nama terisi');

// Pesan admin/internal tidak lewat renderer pelanggan.
const svc = fs.readFileSync(path.join(__dirname, '..',
  'services/techWaNotifyService.js'), 'utf8');
ok(svc.includes("'🎫 *TIKET BARU*'") && svc.includes("'whatsapp_ticket_new_message'"),
  'pesan pelanggan tiket baru lewat template sapaan');
ok((svc.match(/ticketCustomerMessage\(/g) || []).length >= 5,
  'empat pesan pelanggan tiket lewat renderer sapaan');
const editor = fs.readFileSync(path.join(__dirname, '..',
  'views/admin/whatsapp_templates.ejs'), 'utf8');
for (const field of ['whatsapp_ticket_new_message',
  'whatsapp_ticket_assigned_message', 'whatsapp_ticket_status_message',
  'whatsapp_ticket_completed_message', '{sapaan}', '{waktu_sapaan}', '{nama}']) {
  ok(editor.includes(field), `editor Template WA memuat ${field}`);
}
// Screenshot Imam: nama teknisi berkutip, status sopan, typo, emoji.
eq(g.cleanName('"AYUNG"'), 'AYUNG', 'nama teknisi tanpa tanda kutip');
eq(g.customerStatusLabel('open'),
  'Sedang menunggu penanganan tim teknisi', 'status open bahasa sopan');
const custNew = g.ensureReceivedElements(g.renderTicketTemplate(
  g.DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_new_message,
  { nama: 'Budi', tiket: 111, subjek: 'Internet mati',
    status: g.customerStatusLabel('open'),
    teknisi: g.cleanName('"AYUNG"') }, at('10:00')));
ok(custNew.includes('🎫 Tiket: #111'), 'emoji tiket 🎫 pada pesan pelanggan');
ok(custNew.includes('🛠️ Teknisi: AYUNG') && !custNew.includes('"AYUNG"'),
  'teknisi AYUNG tanpa kutip di pesan pelanggan');
ok(!/belum ditangani/i.test(custNew), 'status belum ditangani tidak tampil');
ok(custNew.includes('Sedang menunggu penanganan tim teknisi'),
  'status sopan tampil');
const typo = g.renderTicketTemplate(
  '{sapaan}\n\nGangguan TEDITEKSI di modem Kakak.',
  { nama: 'Budi' }, at('10:00'));
ok(typo.includes('terdeteksi') && !typo.includes('TEDITEKSI'),
  'typo TEDITEKSI jadi terdeteksi');
ok(svc.includes("'🎫 *TIKET BARU*'"), 'judul tiket teknisi memakai 🎫');
ok(svc.includes('cleanName(t.technician_name)') &&
   svc.includes('customerStatusLabel(t.status)'),
  'pesan teknisi/pelanggan nama bersih + status sopan');
console.log(`\n${n} pemeriksaan sapaan tiket lulus.`);
