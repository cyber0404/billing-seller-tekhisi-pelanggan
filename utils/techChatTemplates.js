'use strict';
/**
 * Template balasan chat sopan untuk teknisi ke pelanggan.
 *
 * Tujuan: teknisi cukup ketuk satu tombol, pesan sopan langsung terisi
 * (masih bisa diedit sebelum dikirim), jadi tidak ada lagi balasan kasar,
 * terlalu singkat, atau membingungkan pelanggan. Admin tetap melihat
 * semua chat seperti biasa.
 *
 * Placeholder: {sapaan} (Assalamualaikum, selamat pagi/siang/sore/malam Kak nama. WIB), {waktu_sapaan}, {salam},
 * {nama} (nama pelanggan), {teknisi} (nama teknisi), {tiket} (nomor tiket).
 * Template sengaja pendek dan jelas agar mudah dibaca pelanggan.
 */
const TEMPLATES = [
  {
    id: 'sapaan_awal', label: '👋 Sapa & perkenalan', category: 'Awal',
    text: '{sapaan}\n\nSaya {teknisi}, teknisi Gobes Net yang menangani laporan Bapak/Ibu. Mohon izin, saya bantu periksa kendalanya nggih.'
  },
  {
    id: 'mohon_maaf_gangguan', label: '🙏 Mohon maaf gangguan', category: 'Awal',
    text: '{sapaan}\n\nMohon maaf atas gangguan yang Bapak/Ibu alami. Laporan sudah kami terima dan sedang kami tindak lanjuti. Terima kasih sudah bersabar menunggu.'
  },
  {
    id: 'dalam_perjalanan', label: '🛵 Dalam perjalanan', category: 'Perjalanan',
    text: '{sapaan}\n\nBaik Bapak/Ibu {nama}, saya sudah dalam perjalanan menuju lokasi. Mohon ditunggu nggih, nanti saya kabari lagi sesampainya di sana.'
  },
  {
    id: 'minta_shareloc', label: '📍 Minta titik lokasi', category: 'Perjalanan',
    text: '{sapaan}\n\nMohon izin Bapak/Ibu, boleh dibantu kirim titik lokasi (shareloc) rumahnya? Supaya saya tidak salah alamat dan bisa sampai lebih cepat. Terima kasih.'
  },
  {
    id: 'sudah_tiba', label: '🏠 Sudah tiba', category: 'Perjalanan',
    text: '{sapaan}\n\nSaya sudah tiba di depan rumah Bapak/Ibu {nama}. Mohon izin masuk untuk memeriksa perangkatnya nggih.'
  },
  {
    id: 'sedang_diperiksa', label: '🔧 Sedang diperiksa', category: 'Pengerjaan',
    text: '{sapaan}\n\nSedang saya periksa dulu nggih Bapak/Ibu. Nanti saya sampaikan penyebab dan hasil perbaikannya setelah selesai dicek.'
  },
  {
    id: 'butuh_waktu', label: '⏳ Butuh waktu tambahan', category: 'Pengerjaan',
    text: '{sapaan}\n\nMohon maaf Bapak/Ibu, perbaikan masih membutuhkan waktu tambahan karena kendalanya perlu dicek lebih teliti. Saya usahakan secepatnya dan akan saya kabari perkembangannya.'
  },
  {
    id: 'jadwal_ulang', label: '📅 Jadwal ulang', category: 'Pengerjaan',
    text: '{sapaan}\n\nMohon maaf Bapak/Ibu {nama}, kunjungan hari ini terpaksa dijadwalkan ulang. Boleh saya tahu waktu yang Bapak/Ibu bisa? Nanti saya sesuaikan dan konfirmasi kembali.'
  },
  {
    id: 'minta_cek_internet', label: '📶 Minta cek internet', category: 'Selesai',
    text: '{sapaan}\n\nPerbaikannya sudah selesai nggih Bapak/Ibu. Mohon dibantu cek internetnya sekarang, apakah sudah normal kembali? Kalau masih ada kendala, silakan kabari saya di sini.'
  },
  {
    id: 'selesai_terima_kasih', label: '✅ Selesai & terima kasih', category: 'Selesai',
    text: '{sapaan}\n\nAlhamdulillah, internet Bapak/Ibu {nama} sudah normal kembali. Terima kasih banyak atas kesabarannya. Bila nanti ada kendala lagi, silakan lapor lewat aplikasi atau chat ini nggih.'
  },
  {
    id: 'minta_penilaian', label: '⭐ Minta penilaian', category: 'Selesai',
    text: '{sapaan}\n\nTerima kasih sudah menggunakan layanan Gobes Net, Bapak/Ibu {nama}. Bila berkenan, mohon bantu beri penilaian untuk pekerjaan saya hari ini. Masukan Bapak/Ibu sangat membantu kami jadi lebih baik.'
  },
  {
    id: 'penutup', label: '🙏 Penutup sopan', category: 'Selesai',
    text: '{sapaan}\n\nBaik Bapak/Ibu, terima kasih banyak. Semoga internetnya lancar terus. Saya {teknisi} pamit dulu, sehat selalu nggih.'
  }
];

const greeting = require('./ticketGreeting');
function salamWib(date = new Date()) {
  const w = greeting.waktuSapaan(date);
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function cleanName(v, fallback) {
  const s = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return s || fallback;
}

function renderTemplate(tpl, ctx = {}) {
  const customerName = cleanName(ctx.customerName, '');
  const values = {
    sapaan: greeting.sapaanPelanggan(customerName, ctx.now),
    waktu_sapaan: greeting.waktuSapaan(ctx.now),
    salam: ctx.salam || salamWib(ctx.now),
    nama: customerName,
    teknisi: cleanName(ctx.technicianName, 'Teknisi Gobes Net'),
    tiket: ctx.ticketId ? `#${ctx.ticketId}` : ''
  };
  return String(tpl.text || '')
    .replace(/\{(sapaan|waktu_sapaan|salam|nama|teknisi|tiket)\}/g,
      (_, k) => values[k])
    .replace(/Bapak\/Ibu\s+\./g, 'Kakak.')
    .replace(/Bapak\/Ibu\s+,/g, 'Kakak,')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/* Konteks pasang baru (Audit33 #14): kunjungan pemasangan
 * diawali salam + info kunjungan, BUKAN mohon maaf gangguan.
 * Jenis tiket dari ctx.ticketType/category/subject/title. */
const INSTALL_TEMPLATES = [
  {
    id: 'pasang_sapa_kunjungan', label: '👋 Sapa & info kunjungan pasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nSaya {teknisi}, teknisi Gobes Net. Terima kasih sudah mendaftar, Kakak. Saya akan berkunjung untuk pemasangan internet di rumah Kakak. Mohon izin, nanti saya kabari sebelum berangkat nggih.'
  },
  {
    id: 'pasang_jadwal', label: '📅 Konfirmasi jadwal pasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nMohon izin konfirmasi jadwal pemasangan nggih, Kakak. Boleh saya tahu waktu Kakak ada di rumah? Nanti saya sesuaikan dan kabari lagi sebelum berangkat. Terima kasih.'
  },
  {
    id: 'pasang_dalam_perjalanan', label: '🛵 Dalam perjalanan pasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nBaik Kakak {nama}, saya sudah dalam perjalanan menuju lokasi untuk pemasangan. Mohon ditunggu nggih, nanti saya kabari lagi sesampainya di sana.'
  },
  {
    id: 'pasang_minta_shareloc', label: '📍 Minta titik lokasi pasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nMohon izin Kakak, boleh dibantu kirim titik lokasi (shareloc) rumahnya? Supaya saya tidak salah alamat dan pemasangan bisa berjalan lancar. Terima kasih.'
  },
  {
    id: 'pasang_sudah_tiba', label: '🏠 Sudah tiba untuk pasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nSaya sudah tiba di depan rumah Kakak {nama} untuk pemasangan internet. Mohon izin masuk untuk mulai memasang perangkatnya nggih.'
  },
  {
    id: 'pasang_sedang_dipasang', label: '🔧 Sedang dipasang', category: 'Pasang Baru',
    text: '{sapaan}\n\nPemasangannya sedang saya kerjakan nggih, Kakak. Nanti setelah selesai saya bantu cek internetnya bersama Kakak.'
  },
  {
    id: 'pasang_butuh_waktu', label: '⏳ Pemasangan butuh waktu', category: 'Pasang Baru',
    text: '{sapaan}\n\nMohon izin Kakak, pemasangan masih membutuhkan waktu tambahan agar hasilnya rapi dan sinyalnya bagus. Saya usahakan secepatnya dan akan saya kabari perkembangannya.'
  },
  {
    id: 'pasang_selesai', label: '✅ Pemasangan selesai', category: 'Pasang Baru',
    text: '{sapaan}\n\nAlhamdulillah, pemasangan internet Kakak {nama} sudah selesai. Mohon dibantu cek internetnya sekarang, apakah sudah lancar? Terima kasih sudah mempercayakan layanan Gobes Net.'
  }
];

function isInstallTicketContext(ctx = {}) {
  const raw = [ctx.ticketType, ctx.ticket_type, ctx.type,
    ctx.category, ctx.subject, ctx.title, ctx.description]
    .filter(Boolean).join(' ').toLowerCase().replace(/[_-]+/g, ' ');
  return /pasang\s*baru|pemasangan|instalasi|install|aktivasi\s*baru|pendaftaran\s*baru|survei\s*pasang/.test(raw);
}

function listTemplates(ctx = {}) {
  if (isInstallTicketContext(ctx)) {
    // Pasang baru: template kunjungan pasang di depan, template
    // gangguan (mohon maaf gangguan/cek perbaikan) tidak ikut.
    const keep = TEMPLATES.filter((t) =>
      !['sapaan_awal', 'mohon_maaf_gangguan', 'dalam_perjalanan',
        'minta_shareloc', 'sudah_tiba', 'sedang_diperiksa',
        'butuh_waktu', 'minta_cek_internet',
        'selesai_terima_kasih'].includes(t.id));
    return [...INSTALL_TEMPLATES, ...keep].map((t) => ({
      id: t.id, label: t.label, category: t.category,
      text: renderTemplate(t, ctx)
    }));
  }
  return TEMPLATES.map((t) => ({
    id: t.id,
    label: t.label,
    category: t.category,
    text: renderTemplate(t, ctx)
  }));
}

module.exports = {
  TEMPLATES, INSTALL_TEMPLATES, salamWib, renderTemplate,
  listTemplates, isInstallTicketContext
};
