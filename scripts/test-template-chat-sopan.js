'use strict';
/* Template balasan chat sopan teknisi: katalog, render, endpoint, APK. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

const tpl = require('../utils/techChatTemplates');

// Katalog lengkap & unik
ok(tpl.TEMPLATES.length >= 10, 'minimal 10 template');
ok(new Set(tpl.TEMPLATES.map((t) => t.id)).size === tpl.TEMPLATES.length, 'id unik');
for (const id of ['sapaan_awal', 'mohon_maaf_gangguan', 'dalam_perjalanan',
  'minta_shareloc', 'sudah_tiba', 'sedang_diperiksa', 'butuh_waktu',
  'jadwal_ulang', 'minta_cek_internet', 'selesai_terima_kasih',
  'minta_penilaian', 'penutup']) {
  ok(tpl.TEMPLATES.some((t) => t.id === id), `template ${id} ada`);
}
// Semua sopan: ada kata sopan, tidak ada kata kasar/placeholder bocor
const kasar = /\b(anjing|bangsat|tolol|bodoh|goblok|kampret|sialan)\b/i;
for (const t of tpl.listTemplates({ customerName: 'Jajang', technicianName: 'Budi' })) {
  ok(!kasar.test(t.text), `${t.id} tanpa kata kasar`);
  ok(!/\{[a-z]+\}/.test(t.text), `${t.id} placeholder tidak bocor`);
  ok(/(mohon|terima kasih|izin|maaf|selamat|baik)/i.test(t.text), `${t.id} bernada sopan`);
  ok(t.text.length >= 40, `${t.id} tidak terlalu singkat`);
}
// Personalisasi nama pelanggan + teknisi
const sapaan = tpl.listTemplates({ customerName: 'Jajang', technicianName: 'Budi' })
  .find((t) => t.id === 'sapaan_awal');
ok(sapaan.text.includes('Jajang') && sapaan.text.includes('Budi'), 'nama terisi otomatis');
// Nama kosong -> fallback jujur, bukan "undefined"/"null"
const kosong = tpl.listTemplates({}).find((t) => t.id === 'sapaan_awal');
ok(!/undefined|null/.test(kosong.text), 'fallback nama bersih');
// Salam mengikuti jam WIB (UTC+7): 01.00 UTC = 08.00 WIB pagi, dst.
ok(tpl.salamWib(new Date('2026-12-21T01:00:00Z')) === 'Selamat pagi', 'salam pagi WIB');
ok(tpl.salamWib(new Date('2026-12-21T05:30:00Z')) === 'Selamat siang', 'salam siang WIB');
ok(tpl.salamWib(new Date('2026-12-21T09:30:00Z')) === 'Selamat sore', 'salam sore WIB');
ok(tpl.salamWib(new Date('2026-12-21T14:00:00Z')) === 'Selamat malam', 'salam malam WIB');

// Endpoint server: teknisi saja, kasir ditolak, tiket divalidasi
const api = read('routes/customerAPI.js');
ok(api.includes("router.get('/app/tech/chat-templates', requireTechApiAuth"), 'endpoint template ada');
ok(api.includes('ticketChatActorFromTechReq(req)') && api.includes('techChatTemplates.listTemplates'),
  'endpoint memakai penjaga peran + katalog');
ok(api.includes('ticketChat.assertAccess(actor, ticket)'), 'ticketId divalidasi aksesnya');

// APK: tombol template di chat, ketuk mengisi (bukan langsung kirim)
const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(kt.includes('Template balasan sopan'), 'APK menampilkan template');
ok(kt.includes('politeChatTemplates()'), 'APK punya daftar template lokal (offline)');
ok(kt.includes('etMessage.setText(if (current.isEmpty()) t.second'), 'ketuk mengisi kolom, bisa diedit');
ok(kt.includes('periksa dulu sebelum kirim'), 'pengingat periksa sebelum kirim');
for (const t of tpl.TEMPLATES) {
  ok(kt.includes(t.label), `label APK selaras server: ${t.label}`);
}

// Terdaftar permanen di updater agar tidak hilang saat update
const upd = read('services/gobesnetUpdateService.js');
ok(upd.includes("'utils/techChatTemplates.js'"), 'util terdaftar permanen');
ok(upd.includes("'scripts/test-template-chat-sopan.js'"), 'tes terdaftar permanen');

console.log(`test-template-chat-sopan: ${n} pemeriksaan lulus`);
