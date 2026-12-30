'use strict';
/* Tugas Teknisi + SOP Teknisi WiFi Gobes.Net (Imam 2026-12-30).
   Satu sumber tiket yang sama dengan Keluhan Pelanggan: halaman
   tugas hanya menugaskan/mengawal pekerjaan teknisi, isi keluhan
   konsumen (subjek/pesan/pelanggan) TIDAK diubah dari sini.
   Modul murni tanpa database agar bisa dites lokal. */

const SOP_TEKNISI_WIFI = [
  'Teknisi WiFi/lapangan, bukan Teknisi NOC: dilarang mengubah MikroTik, OLT, atau sistem jaringan tanpa izin dan koordinasi NOC.',
  'Cek jalur kabel, ODP, ODC, dan tiang minimal 2 kali dalam 1 minggu; hasil dilaporkan di grup WhatsApp resmi Gobes.Net.',
  'Setiap kegiatan wajib didokumentasikan: foto sebelum dan sesudah, lokasi, tanggal dan jam, serta jenis pekerjaan.',
  'Stok barang dan alat dicatat transparan: barang masuk, keluar, rusak, dan hilang dilaporkan berkala.',
  'Standby 24 jam mengawasi koneksi pelanggan, respons gangguan cepat dan profesional, koordinasi tim internal dan NOC.',
  'Alat dan aset perusahaan hanya untuk kepentingan Gobes.Net; dilarang menjual, menggadaikan, memindahtangankan, atau menukar tanpa izin perusahaan.',
  'Pakai identitas kerja, sopan ke pelanggan, jaga kerahasiaan data pelanggan dan konfigurasi jaringan, dilarang menerima imbalan pribadi tanpa izin.'
];

const TASK_KINDS = [
  { key: 'keluhan', label: 'Keluhan Pelanggan' },
  { key: 'perbaikan', label: 'Perbaikan' },
  { key: 'pemasangan', label: 'Pemasangan Baru' },
  { key: 'cek-jalur', label: 'Cek Jalur Kabel / ODP / ODC / Tiang' },
  { key: 'pemeliharaan', label: 'Pemeliharaan / Perawatan' },
  { key: 'stok', label: 'Stok Barang & Alat' },
  { key: 'umum', label: 'Tugas Umum' }
];
const TASK_KIND_KEYS = TASK_KINDS.map(k => k.key);

const PRIORITIES = [
  { key: 'low', label: 'Rendah' },
  { key: 'normal', label: 'Normal' },
  { key: 'high', label: 'Tinggi' },
  { key: 'urgent', label: 'Darurat' }
];

function normalizePriority(value) {
  const v = String(value || '').trim().toLowerCase();
  return PRIORITIES.some(p => p.key === v) ? v : 'normal';
}
function priorityLabel(value) {
  const found = PRIORITIES.find(p => p.key === normalizePriority(value));
  return found ? found.label : 'Normal';
}
function normalizeTaskKind(value, ticket) {
  const v = String(value || '').trim().toLowerCase();
  if (TASK_KIND_KEYS.includes(v)) return v;
  // Tiket lama: ada pelanggan = keluhan konsumen; tanpa pelanggan
  // = tugas umum admin. Kategori lama bebas tidak ditebak.
  if (ticket && Number(ticket.customer_id) > 0) return 'keluhan';
  return 'umum';
}
function taskKindLabel(value, ticket) {
  const found = TASK_KINDS.find(k => k.key === normalizeTaskKind(value, ticket));
  return found ? found.label : 'Tugas Umum';
}
function isConsumerTicket(ticket) {
  return !!(ticket && Number(ticket.customer_id) > 0);
}

// Ringkasan kelengkapan laporan SOP satu tugas. Jujur: yang belum
// ada ditandai belum, tidak dikarang lengkap.
function sopReportSummary(task) {
  const t = task || {};
  const checklist = Array.isArray(t.checklist) ? t.checklist : [];
  const checklistDone = checklist.filter(i => i && i.done).length;
  const items = [
    { key: 'technician', label: 'Teknisi ditugaskan', done: !!t.technician_id },
    { key: 'photo_before', label: 'Foto sebelum', done: Number(t.before_photo_count || 0) > 0 },
    { key: 'photo_after', label: 'Foto sesudah', done: Number(t.after_photo_count || 0) > 0 },
    { key: 'location', label: 'Lokasi tercatat', done: !!(t.last_lat != null && t.last_lng != null) || !!String(t.customer_address || '').trim() && t.customer_address !== '-' },
    { key: 'stock', label: 'Laporan stok/bahan', done: !!t.has_stock_report },
    { key: 'checklist', label: 'Checklist SOP lengkap', done: checklist.length > 0 && checklistDone === checklist.length },
    { key: 'result', label: 'Catatan hasil', done: !!String(t.completion_notes || t.technician_notes || '').trim() }
  ];
  const done = items.filter(i => i.done).length;
  return { items, done, total: items.length, complete: done === items.length,
    checklistDone, checklistTotal: checklist.length };
}

function validateGeneralTaskInput(input) {
  const data = input || {};
  const kind = normalizeTaskKind(data.kind);
  if (kind === 'keluhan') {
    throw new Error('Keluhan pelanggan dibuat dari menu Keluhan Pelanggan, bukan dari Tugas Teknisi.');
  }
  const subject = String(data.subject || '').trim().slice(0, 200);
  const message = String(data.message || '').trim().slice(0, 4000);
  if (!subject) throw new Error('Judul tugas wajib diisi.');
  if (!message) throw new Error('Detail tugas wajib diisi.');
  const technicianId = data.technician_id && parseInt(data.technician_id, 10) > 0
    ? parseInt(data.technician_id, 10) : null;
  const scheduledAt = String(data.scheduled_at || '').trim().replace('T', ' ').slice(0, 19);
  if (scheduledAt && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(scheduledAt)) {
    throw new Error('Jadwal tugas tidak valid.');
  }
  return { kind, subject, message, technicianId,
    priority: normalizePriority(data.priority),
    scheduledAt: scheduledAt || null };
}

module.exports = {
  SOP_TEKNISI_WIFI, TASK_KINDS, TASK_KIND_KEYS, PRIORITIES,
  normalizePriority, priorityLabel, normalizeTaskKind, taskKindLabel,
  isConsumerTicket, sopReportSummary, validateGeneralTaskInput
};
