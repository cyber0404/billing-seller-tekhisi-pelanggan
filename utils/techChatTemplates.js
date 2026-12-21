'use strict';
/**
 * Template balasan chat sopan untuk teknisi ke pelanggan.
 *
 * Tujuan: teknisi cukup ketuk satu tombol, pesan sopan langsung terisi
 * (masih bisa diedit sebelum dikirim), jadi tidak ada lagi balasan kasar,
 * terlalu singkat, atau membingungkan pelanggan. Admin tetap melihat
 * semua chat seperti biasa.
 *
 * Placeholder: {salam} (otomatis pagi/siang/sore/malam WIB),
 * {nama} (nama pelanggan), {teknisi} (nama teknisi), {tiket} (nomor tiket).
 * Template sengaja pendek dan jelas agar mudah dibaca pelanggan.
 */
const TEMPLATES = [
  {
    id: 'sapaan_awal', label: '👋 Sapa & perkenalan', category: 'Awal',
    text: '{salam}, Bapak/Ibu {nama}. Saya {teknisi}, teknisi Gobes Net yang menangani laporan Bapak/Ibu. Mohon izin, saya bantu periksa kendalanya nggih.'
  },
  {
    id: 'mohon_maaf_gangguan', label: '🙏 Mohon maaf gangguan', category: 'Awal',
    text: 'Mohon maaf atas gangguan yang Bapak/Ibu alami. Laporan sudah kami terima dan sedang kami tindak lanjuti. Terima kasih sudah bersabar menunggu.'
  },
  {
    id: 'dalam_perjalanan', label: '🛵 Dalam perjalanan', category: 'Perjalanan',
    text: 'Baik Bapak/Ibu {nama}, saya sudah dalam perjalanan menuju lokasi. Mohon ditunggu nggih, nanti saya kabari lagi sesampainya di sana.'
  },
  {
    id: 'minta_shareloc', label: '📍 Minta titik lokasi', category: 'Perjalanan',
    text: 'Mohon izin Bapak/Ibu, boleh dibantu kirim titik lokasi (shareloc) rumahnya? Supaya saya tidak salah alamat dan bisa sampai lebih cepat. Terima kasih.'
  },
  {
    id: 'sudah_tiba', label: '🏠 Sudah tiba', category: 'Perjalanan',
    text: 'Saya sudah tiba di depan rumah Bapak/Ibu {nama}. Mohon izin masuk untuk memeriksa perangkatnya nggih.'
  },
  {
    id: 'sedang_diperiksa', label: '🔧 Sedang diperiksa', category: 'Pengerjaan',
    text: 'Sedang saya periksa dulu nggih Bapak/Ibu. Nanti saya sampaikan penyebab dan hasil perbaikannya setelah selesai dicek.'
  },
  {
    id: 'butuh_waktu', label: '⏳ Butuh waktu tambahan', category: 'Pengerjaan',
    text: 'Mohon maaf Bapak/Ibu, perbaikan masih membutuhkan waktu tambahan karena kendalanya perlu dicek lebih teliti. Saya usahakan secepatnya dan akan saya kabari perkembangannya.'
  },
  {
    id: 'jadwal_ulang', label: '📅 Jadwal ulang', category: 'Pengerjaan',
    text: 'Mohon maaf Bapak/Ibu {nama}, kunjungan hari ini terpaksa dijadwalkan ulang. Boleh saya tahu waktu yang Bapak/Ibu bisa? Nanti saya sesuaikan dan konfirmasi kembali.'
  },
  {
    id: 'minta_cek_internet', label: '📶 Minta cek internet', category: 'Selesai',
    text: 'Perbaikannya sudah selesai nggih Bapak/Ibu. Mohon dibantu cek internetnya sekarang, apakah sudah normal kembali? Kalau masih ada kendala, silakan kabari saya di sini.'
  },
  {
    id: 'selesai_terima_kasih', label: '✅ Selesai & terima kasih', category: 'Selesai',
    text: 'Alhamdulillah, internet Bapak/Ibu {nama} sudah normal kembali. Terima kasih banyak atas kesabarannya. Bila nanti ada kendala lagi, silakan lapor lewat aplikasi atau chat ini nggih.'
  },
  {
    id: 'minta_penilaian', label: '⭐ Minta penilaian', category: 'Selesai',
    text: 'Terima kasih sudah menggunakan layanan Gobes Net, Bapak/Ibu {nama}. Bila berkenan, mohon bantu beri penilaian untuk pekerjaan saya hari ini. Masukan Bapak/Ibu sangat membantu kami jadi lebih baik.'
  },
  {
    id: 'penutup', label: '🙏 Penutup sopan', category: 'Selesai',
    text: 'Baik Bapak/Ibu, terima kasih banyak. Semoga internetnya lancar terus. Saya {teknisi} pamit dulu, sehat selalu nggih.'
  }
];

function salamWib(date = new Date()) {
  // Jam WIB tanpa bergantung zona waktu server.
  const jam = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false
  }).format(date)) % 24;
  if (jam >= 4 && jam < 11) return 'Selamat pagi';
  if (jam >= 11 && jam < 15) return 'Selamat siang';
  if (jam >= 15 && jam < 19) return 'Selamat sore';
  return 'Selamat malam';
}

function cleanName(v, fallback) {
  const s = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return s || fallback;
}

function renderTemplate(tpl, ctx = {}) {
  const values = {
    salam: ctx.salam || salamWib(ctx.now),
    nama: cleanName(ctx.customerName, 'Pelanggan'),
    teknisi: cleanName(ctx.technicianName, 'Teknisi Gobes Net'),
    tiket: ctx.ticketId ? `#${ctx.ticketId}` : ''
  };
  return String(tpl.text || '')
    .replace(/\{(salam|nama|teknisi|tiket)\}/g, (_, k) => values[k])
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function listTemplates(ctx = {}) {
  return TEMPLATES.map((t) => ({
    id: t.id,
    label: t.label,
    category: t.category,
    text: renderTemplate(t, ctx)
  }));
}

module.exports = { TEMPLATES, salamWib, renderTemplate, listTemplates };
