'use strict';
/* Tugas Teknisi + SOP Teknisi WiFi Gobes.Net (Imam 2026-12-30).
   Satu sumber tiket yang sama dengan Keluhan Pelanggan: halaman
   tugas hanya menugaskan/mengawal pekerjaan teknisi, isi keluhan
   konsumen (subjek/pesan/pelanggan) TIDAK diubah dari sini.
   Modul murni tanpa database agar bisa dites lokal. */

const SOP_TEKNISI_WIFI = [
  'Teknisi WiFi/lapangan, bukan Teknisi NOC: dilarang mengubah MikroTik, OLT, atau sistem jaringan tanpa izin dan koordinasi NOC.',
  'Cek jalur kabel, ODP, ODC, dan tiang minimal 2 kali dalam 1 minggu; hasil dilaporkan di grup WhatsApp resmi Gobes.Net.',
  'Setiap kegiatan wajib didokumentasikan: foto sebelum dan sesudah, lokasi, tanggal dan jam, serta jenis pekerjaan (foto dari unggahan admin/web bila ada; teknisi tanpa take foto tugas, kelengkapan laporan tidak dihukum foto).',
  'Stok barang dan alat dicatat transparan: barang masuk, keluar, rusak, dan hilang dilaporkan berkala.',
  'Standby 24 jam mengawasi koneksi pelanggan, respons gangguan cepat dan profesional, koordinasi tim internal dan NOC.',
  'Alat dan aset perusahaan hanya untuk kepentingan Gobes.Net; dilarang menjual, menggadaikan, memindahtangankan, atau menukar tanpa izin perusahaan.',
  'Pakai identitas kerja, sopan ke pelanggan, jaga kerahasiaan data pelanggan dan konfigurasi jaringan, dilarang menerima imbalan pribadi tanpa izin.'
];

// v194 lingkup 2: kategori tugas lengkap menentukan stok
// (utils/gudangV194Policy): Cek Jalur/Cek Gangguan tanpa stok
// tidak ditanya barang; Perbaikan/Pergantian/Pemasangan Baru/
// Tarik Kabel/Pindah Jalur wajib barang atau Tidak Pakai + alasan.
const TASK_KINDS = [
  { key: 'keluhan', label: 'Keluhan Pelanggan' },
  { key: 'cek-jalur', label: 'Cek Jalur' },
  { key: 'cek-gangguan', label: 'Cek Gangguan' },
  { key: 'perbaikan', label: 'Perbaikan' },
  { key: 'pergantian', label: 'Pergantian' },
  { key: 'pemasangan', label: 'Pemasangan Baru' },
  { key: 'tarik-kabel', label: 'Tarik Kabel' },
  { key: 'pindah-jalur', label: 'Pindah Jalur' },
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

const PRIORITY_ALIASES = {
  low: 'low', rendah: 'low', normal: 'normal', sedang: 'normal',
  high: 'high', tinggi: 'high', urgent: 'urgent', darurat: 'urgent',
  emergency: 'urgent'
};
function normalizePriority(value) {
  const v = String(value || '').trim().toLowerCase();
  return PRIORITY_ALIASES[v] || 'normal';
}
// Prioritas kiriman form wajib dikenal; tidak diam-diam jadi normal.
function parsePriorityStrict(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback === undefined ? 'normal' : normalizePriority(fallback);
  }
  const v = String(value).trim().toLowerCase();
  if (!PRIORITY_ALIASES[v]) throw new Error('Prioritas tugas tidak valid: ' + value);
  return PRIORITY_ALIASES[v];
}
const STATUS_ALIASES = {
  open: 'open', baru: 'open', new: 'open', menunggu: 'open',
  in_progress: 'in_progress', inprogress: 'in_progress',
  on_progress: 'in_progress', progress: 'in_progress',
  proses: 'in_progress', dalam_proses: 'in_progress',
  sedang_dikerjakan: 'in_progress', dikerjakan: 'in_progress',
  pending: 'pending', tertunda: 'pending', ditunda: 'pending',
  on_hold: 'pending', hold: 'pending',
  resolved: 'resolved', done: 'resolved', completed: 'resolved',
  selesai: 'resolved', tuntas: 'resolved',
  closed: 'closed', ditutup: 'closed',
  cancelled: 'cancelled', canceled: 'cancelled', batal: 'cancelled',
  dibatalkan: 'cancelled'
};
function normalizeStatus(value) {
  const key = String(value || '').trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return STATUS_ALIASES[key] || key;
}
function isActiveStatus(value) {
  return ['open', 'in_progress', 'pending'].includes(normalizeStatus(value));
}
function isDoneStatus(value) {
  return ['resolved', 'closed'].includes(normalizeStatus(value));
}
function strictPositiveId(value, label) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text) || Number(text) <= 0 || !Number.isSafeInteger(Number(text))) {
    throw new Error((label || 'ID') + ' tidak valid.');
  }
  return Number(text);
}
function validLatLng(lat, lng) {
  const la = Number(lat); const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) &&
    la >= -90 && la <= 90 && ln >= -180 && ln <= 180 &&
    !(la === 0 && ln === 0);
}
// Foto hanya jalur upload sendiri; URL asing/javascript/data ditolak.
function safePhotoPath(value) {
  const text = String(value || '').trim();
  if (!/^\/uploads\/[A-Za-z0-9._\/-]+$/.test(text)) return '';
  if (text.includes('..') || text.includes('//')) return '';
  return text;
}
// Checklist Tugas Umum (bukan keluhan pelanggan): 5 item.
// Keputusan Imam: teknisi TANPA take foto tugas (absen selfie
// pengecualian), jadi item dokumentasi tidak mewajibkan foto;
// foto unggahan admin web tetap tampil/dihitung di laporan SOP.
const GENERAL_CHECKLIST_ITEMS = [
  'Lokasi dan pekerjaan diperiksa langsung',
  'Dokumentasi pekerjaan dicatat (foto bila ada unggahan admin/web)',
  'Alat dan stok barang dicatat (masuk/keluar/rusak/hilang)',
  'Area kerja dirapikan dan aman ditinggalkan',
  'Hasil pekerjaan dilaporkan ke admin / grup WhatsApp resmi'
];
// Label lama APK/antrean offline tetap dikenali sebagai item yang sama.
const GENERAL_CHECKLIST_ALIASES = {
  'dokumentasi foto sebelum dan sesudah diambil':
    'Dokumentasi pekerjaan dicatat (foto bila ada unggahan admin/web)'
};
function priorityLabel(value) {
  const found = PRIORITIES.find(p => p.key === normalizePriority(value));
  return found ? found.label : 'Normal';
}
const KIND_ALIASES = {
  keluhan: 'keluhan', complaint: 'keluhan', gangguan: 'keluhan',
  perbaikan: 'perbaikan', repair: 'perbaikan',
  kunjungan: 'perbaikan', garansi: 'perbaikan', warranty: 'perbaikan',
  pergantian: 'pergantian', ganti: 'pergantian',
  penggantian: 'pergantian', replace: 'pergantian',
  pemasangan: 'pemasangan', pasang: 'pemasangan', instalasi: 'pemasangan',
  'pasang-baru': 'pemasangan', pasang_baru: 'pemasangan',
  'pemasangan-baru': 'pemasangan',
  'tarik-kabel': 'tarik-kabel', tarik_kabel: 'tarik-kabel',
  penarikan: 'tarik-kabel',
  'pindah-jalur': 'pindah-jalur', pindah_jalur: 'pindah-jalur',
  relokasi: 'pindah-jalur',
  'cek-gangguan': 'cek-gangguan', cek_gangguan: 'cek-gangguan',
  diagnosa: 'cek-gangguan',
  'cek-jalur': 'cek-jalur', cek_jalur: 'cek-jalur', maintenance: 'pemeliharaan',
  pemeliharaan: 'pemeliharaan', perawatan: 'pemeliharaan',
  stok: 'stok', stock: 'stok', inventaris: 'stok',
  umum: 'umum', general: 'umum', 'tugas-umum': 'umum'
};
function normalizeTaskKind(value, ticket) {
  const v = String(value || '').trim().toLowerCase();
  if (KIND_ALIASES[v]) return KIND_ALIASES[v];
  const source = String(ticket && ticket.source || '').trim().toLowerCase();
  if (['customer', 'portal', 'customer-portal', 'whatsapp', 'wa'].includes(source)) {
    return 'keluhan';
  }
  // Tiket lama berpelanggan tanpa kategori = keluhan konsumen.
  // Kategori dikenal (perbaikan/dll) di atas menang, jadi tiket
  // perbaikan berpelanggan tidak dilabeli keluhan.
  if (ticket && Number(ticket.customer_id) > 0 && !v) return 'keluhan';
  return 'umum';
}
function taskKindLabel(value, ticket) {
  const found = TASK_KINDS.find(k => k.key === normalizeTaskKind(value, ticket));
  return found ? found.label : 'Tugas Umum';
}
// Label kategori mentah untuk payload APK (customerAPI
// techTicketApi memanggil ini; dulu tidak ada sehingga payload
// tiket berkategori error dan checklist APK tidak sampai).
function categoryLabel(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  return taskKindLabel(v, null);
}
function isConsumerTicket(ticket) {
  // v188 satu definisi server=APK: berpelanggan = keluhan
  // (checklist pelanggan 8 + penerima) kecuali kategori umum
  // eksplisit; tanpa pelanggan = tugas umum (checklist 5),
  // termasuk kategori 'keluhan' tanpa customer_id.
  if (!ticket || !(Number(ticket.customer_id) > 0)) return false;
  const kind = normalizeTaskKind(ticket.category, ticket);
  return !['umum', 'pemeliharaan', 'cek-jalur', 'stok'].includes(kind);
}
function isCancelledStatus(value) {
  return normalizeStatus(value) === 'cancelled';
}

// Ringkasan kelengkapan laporan SOP satu tugas. Jujur: yang belum
// ada ditandai belum, tidak dikarang lengkap.
function sopReportSummary(task) {
  const t = task || {};
  const checklist = Array.isArray(t.checklist) ? t.checklist : [];
  const checklistDone = checklist.filter(i => i && i.done).length;
  // Foto TIDAK menghukum kelengkapan: teknisi APK tanpa take
  // foto tugas (keputusan Imam), jadi laporan tidak selamanya
  // "belum lengkap" hanya karena foto. Foto unggahan admin web
  // tetap tampil + terhitung (count) sebagai bukti tambahan,
  // tetapi bukan penyebut kelengkapan (required:false).
  const beforeCount = Number(t.before_photo_count || 0);
  const afterCount = Number(t.after_photo_count || 0);
  const items = [
    { key: 'technician', label: 'Teknisi ditugaskan', required: true,
      done: !!t.technician_id || !!t.has_technician_evidence },
    { key: 'photo_before', label: 'Foto sebelum (tidak wajib dari APK)',
      required: false, count: beforeCount, done: beforeCount > 0 },
    { key: 'photo_after', label: 'Foto sesudah (tidak wajib dari APK)',
      required: false, count: afterCount, done: afterCount > 0 },
    { key: 'location', label: 'Lokasi tercatat', required: true,
      done: validLatLng(t.last_lat, t.last_lng) ||
        (Number(t.customer_id) > 0 &&
          !!String(t.customer_address || '').trim() && t.customer_address !== '-') },
    // v194: Cek Jalur/Cek Gangguan tanpa stok tidak ditanya barang.
    { key: 'stock', label: 'Laporan stok/bahan',
      required: require('./gudangV194Policy')
        .taskStockRequirement(t.category, t).askStock,
      done: !!t.has_stock_report },
    { key: 'checklist', label: 'Checklist SOP lengkap', required: true, done: checklist.length > 0 && checklistDone === checklist.length },
    { key: 'result', label: 'Catatan hasil', required: true, done: !!String(t.completion_notes || t.technician_notes || '').trim() }
  ];
  const requiredItems = items.filter(i => i.required);
  const done = requiredItems.filter(i => i.done).length;
  return { items, done, total: requiredItems.length,
    complete: done === requiredItems.length,
    photoBeforeCount: beforeCount, photoAfterCount: afterCount,
    photoCount: beforeCount + afterCount,
    checklistDone, checklistTotal: checklist.length };
}

function parseScheduledAt(value) {
  const raw = String(value || '').trim();
  if (!raw) return { scheduledAt: null, scheduledPast: false };
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) throw new Error('Jadwal tugas tidak valid.');
  const [, y, mo, d, h, mi, sec, offset] = m;
  const parts = [y, mo, d, h, mi, sec || '00'].map(Number);
  // Tanggal mustahil (31 Feb, jam 25) ditolak, bukan digeser diam-diam.
  const probe = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2],
    parts[3], parts[4], parts[5]));
  if (probe.getUTCFullYear() !== parts[0] || probe.getUTCMonth() !== parts[1] - 1 ||
      probe.getUTCDate() !== parts[2] || probe.getUTCHours() !== parts[3] ||
      probe.getUTCMinutes() !== parts[4] || probe.getUTCSeconds() !== parts[5]) {
    throw new Error('Jadwal tugas tidak valid (tanggal/jam mustahil).');
  }
  let scheduledAt;
  if (offset) {
    // Offset zona dihormati lalu dikonversi ke WIB (Asia/Jakarta),
    // bukan dibuang.
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${sec || '00'}` +
      (offset === 'Z' ? 'Z' : offset.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    const instant = new Date(iso);
    if (isNaN(instant.getTime())) throw new Error('Jadwal tugas tidak valid.');
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23' });
    const got = {};
    for (const part of fmt.formatToParts(instant)) got[part.type] = part.value;
    scheduledAt = `${got.year}-${got.month}-${got.day} ${got.hour}:${got.minute}:${got.second}`;
  } else {
    scheduledAt = `${y}-${mo}-${d} ${h}:${mi}:${sec || '00'}`;
  }
  const nowWib = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23' }).format(new Date())
    .replace(',', '');
  return { scheduledAt, scheduledPast: scheduledAt < nowWib };
}

function validateGeneralTaskInput(input) {
  const data = input || {};
  const kindRaw = String(data.kind || '').trim().toLowerCase();
  if (!kindRaw || !KIND_ALIASES[kindRaw]) {
    throw new Error('Jenis tugas tidak valid. Pilih jenis tugas dari daftar.');
  }
  const kind = KIND_ALIASES[kindRaw];
  if (kind === 'keluhan') {
    throw new Error('Keluhan pelanggan dibuat dari menu Keluhan Pelanggan, bukan dari Tugas Teknisi.');
  }
  const subject = String(data.subject || '').trim();
  const message = String(data.message || '').trim();
  if (!subject) throw new Error('Judul tugas wajib diisi.');
  if (subject.length > 200) throw new Error('Judul tugas maksimal 200 karakter.');
  if (!message) throw new Error('Detail tugas wajib diisi.');
  if (message.length > 4000) throw new Error('Detail tugas maksimal 4000 karakter.');
  const technicianId = strictPositiveId(data.technician_id, 'Teknisi');
  const { scheduledAt, scheduledPast } = parseScheduledAt(data.scheduled_at);
  const clientRequestId = String(data.client_request_id || '').trim();
  if (clientRequestId && !/^[A-Za-z0-9._-]{8,80}$/.test(clientRequestId)) {
    throw new Error('Penanda kiriman tugas tidak valid. Muat ulang halaman lalu coba lagi.');
  }
  return { kind, subject, message, technicianId,
    priority: parsePriorityStrict(data.priority),
    scheduledAt, scheduledPast,
    clientRequestId: clientRequestId || null };
}

module.exports = {
  SOP_TEKNISI_WIFI, TASK_KINDS, TASK_KIND_KEYS, PRIORITIES,
  GENERAL_CHECKLIST_ITEMS, GENERAL_CHECKLIST_ALIASES,
  normalizePriority, parsePriorityStrict, priorityLabel,
  normalizeStatus, isActiveStatus, isDoneStatus, isCancelledStatus,
  strictPositiveId,
  validLatLng, safePhotoPath, parseScheduledAt,
  normalizeTaskKind, taskKindLabel, categoryLabel,
  isConsumerTicket, sopReportSummary, validateGeneralTaskInput
};
