'use strict';
/* Regresi 2026-12-25: sapaan WA ikut jam WIB, label jadwal tema,
   tombol Kirim Massal/Unggah Pulihkan nonaktif sampai valid,
   Voice AI hijau kontras, durasi absensi dari jam nyata,
   label gateway nonaktif + loading MikroTik spesifik,
   ID snapshot dashboard tidak tampil mentah. Tanpa pembayaran. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok -', name); };

// 1 Sapaan waktu WIB (batas jam sama ticketGreeting)
const g = require('../utils/ticketGreeting');
ok('sapaan pagi/siang/sore/malam Kak nama', () => {
  const at = (h) => new Date(Date.UTC(2026, 11, 25, h - 7, 0));
  assert.equal(g.sapaanPelanggan('Ani', at(5)), 'Assalamualaikum, selamat pagi Kak Ani.');
  assert.equal(g.sapaanPelanggan('Ani', at(12)), 'Assalamualaikum, selamat siang Kak Ani.');
  assert.equal(g.sapaanPelanggan('Ani', at(16)), 'Assalamualaikum, selamat sore Kak Ani.');
  assert.equal(g.sapaanPelanggan('Ani', at(20)), 'Assalamualaikum, selamat malam Kak Ani.');
  assert.equal(g.sapaanPelanggan('', at(20)), 'Assalamualaikum, selamat malam Kak.');
});
for (const f of ['views/admin/broadcast.ejs', 'views/admin/whatsapp_templates.ejs']) {
  ok('pratinjau sapaan dinamis WIB ' + f, () => {
    const s = read(f);
    assert.match(s, /_sapaanWib/);
    assert.match(s, /timeZone:'Asia\/Jakarta'/);
    assert.doesNotMatch(s, /sapaan:\s*'Assalamualaikum, selamat sore Kak Nama\.'/);
    assert.doesNotMatch(s, /sapaan:'Assalamualaikum, selamat sore Kak Nama\.'/);
  });
}
ok('bot salam memakai sapaan waktu Kak nama', () => {
  const s = read('services/whatsappBot.mjs');
  assert.match(s, /ticketGreeting\.sapaanPelanggan\(greetingName/);
  assert.doesNotMatch(s, /Halo\$\{nameStr\}! 👋 Selamat datang/);
});

// 2 Label jadwal tema
for (const f of ['public/js/gobes-ui.js', 'views/partials/theme_bootstrap.ejs']) {
  ok('label tema jadwal jelas ' + f, () => {
    const s = read(f);
    for (const t of ['06.00–16.00', '16.00–19.00', '19.00–06.00', 'Otomatis · ']) {
      assert.ok(s.includes(t), f + ' kehilangan ' + t);
    }
  });
}

// 3 Tombol nonaktif sampai valid
ok('Kirim Massal nonaktif sampai valid', () => {
  const s = read('views/admin/broadcast.ejs');
  assert.match(s, /id="broadcastSubmitBtn"[\s\S]{0,220}? disabled /);
  assert.match(s, /function broadcastValidityReason\(\)/);
  assert.match(s, /Jeda antar pesan harus bilangan bulat 15–60 detik/);
  assert.match(s, /Isi pesan dulu\./);
  assert.match(s, /id="broadcastValidityHint"/);
  assert.match(s, /submitBtn\.disabled = !!reason/);
});
ok('Unggah Pulihkan nonaktif sampai berkas valid', () => {
  const s = read('views/admin/backup.ejs');
  assert.match(s, /id="uploadRestoreBtn"[^>]* disabled /);
  assert.match(s, /function validityReason\(\)/);
  assert.match(s, /Berkas kosong \(0 byte\)/);
  assert.match(s, /Jenis berkas tidak didukung/);
  assert.match(s, /btn\.disabled = !!reason/);
});

// 4 Voice AI hijau kontras
ok('Voice AI aktif hijau gelap teks putih', () => {
  const s = read('views/admin/mikrotik_display.ejs');
  assert.match(s, /#ai-voice-toggle-btn\.active \{\s*background: #047857;[\s\S]*?color: #ffffff;/);
  assert.doesNotMatch(s, /icon\.style\.color = 'var\(--cyan\)'/);
  const v = read('views/admin/voice_assistant.ejs');
  assert.match(v, /\.btn-call-start \{\s*background: linear-gradient\(135deg, #047857, #065f46\);\s*color: #ffffff;/);
});

// 5 Durasi absensi benar
const { formatAttendanceDuration } = require('../utils/attendanceRules');
const parse = (v) => new Date(String(v).replace(' ', 'T') + '+07:00');
ok('durasi dari jam nyata, bukan nilai tersimpan basi', () => {
  assert.equal(formatAttendanceDuration(
    { check_in_time: '2026-12-25 08:00:00', check_out_time: '2026-12-25 16:05:00', work_duration_minutes: 0 }, parse),
    '8 jam 5 menit');
  assert.equal(formatAttendanceDuration(
    { check_in_time: '2026-12-25 08:00:00', check_out_time: '2026-12-25 08:00:30', work_duration_minutes: 999 }, parse),
    'kurang dari 1 menit');
  assert.equal(formatAttendanceDuration(
    { check_in_time: '2026-12-24 08:00:00', check_out_time: '2026-12-25 09:00:00', work_duration_minutes: 1440 }, parse),
    'lebih dari 24 jam — perlu dicek');
  assert.equal(formatAttendanceDuration(
    { check_in_time: '2026-12-25 16:00:00', check_out_time: '2026-12-25 08:00:00', work_duration_minutes: 480 }, parse), null);
  assert.equal(formatAttendanceDuration(
    { check_in_time: '2026-12-25 08:00:00', check_out_time: null, work_duration_minutes: 480 }, parse), null);
  assert.equal(formatAttendanceDuration(
    { check_out_time: 'rusak', work_duration_minutes: '90.9' }, parse, true), '1j 30m');
});
for (const f of ['views/admin/attendance.ejs', 'views/admin/cashier_attendance.ejs',
  'views/tech/attendance.ejs', 'views/collector/attendance.ejs']) {
  ok('tampilan durasi satu sumber ' + f, () => {
    const s = read(f);
    assert.match(s, /formatAttendanceDuration\(/);
    assert.doesNotMatch(s, /work_duration_minutes\s*\/\s*60/);
  });
}

// 6 Gateway nonaktif + loading MikroTik
ok('label gateway boolean legacy + nonaktif jelas', () => {
  const s = read('views/admin/settings.ejs');
  assert.match(s, /const _gwOn = \(v\) => v === true \|\| v === 1/);
  for (const t of ['1', 'true', 'ya', 'aktif', 'on', 'yes']) {
    assert.ok(s.includes("'" + t + "'"), 'token ' + t);
  }
  assert.match(s, /Nonaktif — tidak ditawarkan ke pelanggan/);
  assert.match(s, /data-gateway-enabled=/);
  assert.match(s, /syncGatewayLabels/);
  assert.doesNotMatch(s, /settings\.(tripay|midtrans|xendit|duitku)_enabled === true \? 'selected'/);
});
ok('loading MikroTik spesifik', () => {
  const s = read('views/admin/mikrotik.ejs');
  assert.doesNotMatch(s, /Memuat data\.\.\./);
  for (const t of ['Memuat PPPoE Secrets dari MikroTik…', 'Memuat pengguna hotspot dari MikroTik…',
    'Memuat profil PPPoE dari MikroTik…', 'Memuat pengguna PPPoE online…']) {
    assert.ok(s.includes(t), t);
  }
  const set = read('views/admin/settings.ejs');
  assert.match(set, /Memuat jalur MikroTik PPPoE &amp; Voucher…/);
  assert.match(set, /refreshBtn\.disabled = true/);
  assert.match(set, /role="status" aria-live="polite"[^>]*>Memuat jalur MikroTik/);
});

// 7 ID snapshot mentah disembunyikan
ok('dashboard tanpa ID snapshot mentah tampil', () => {
  const s = read('views/admin/dashboard.ejs');
  assert.doesNotMatch(s, /Angka snapshot/);
  assert.doesNotMatch(s, /textContent = 'Angka snapshot '/);
  assert.match(s, /Angka diperbarui/);
  // atribut data sinkron tetap ada (tidak terlihat pengguna)
  assert.match(s, /data-dashboard-snapshot=/);
});

console.log(n + ' pemeriksaan sapaan/tema/tombol/voice/absensi/gateway/dashboard lulus.');
