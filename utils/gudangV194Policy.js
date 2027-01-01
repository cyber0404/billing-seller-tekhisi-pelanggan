'use strict';
/**
 * Kebijakan gudang/tugas/pengeluaran v194 lingkup 2 (Imam).
 * Murni tanpa DB: satu definisi server + web + APK agar kategori,
 * roll/meter dropcore, dan gerbang stok tugas sama persis.
 * Tidak menyentuh pembayaran/auto-lunas/QRIS/webhook/MikroTik.
 */

const ROLL_METERS = 1000;

const WAREHOUSE_CATEGORIES = [
  'Kabel', 'Modem/ONT', 'Router/AP', 'Splitter/ODP',
  'Konektor/Patchcore', 'Tiang/Besi', 'Listrik/Adaptor',
  'Alat Kerja', 'Lainnya',
];
const EXPENSE_CATEGORIES = [
  'Beli Stok', 'Bensin', 'Makan Tim', 'Gaji/Upah', 'Listrik',
  'Internet/Uplink', 'Sewa', 'Perbaikan Alat', 'Lainnya',
];
// Kategori tugas lengkap: menentukan ditanya barang atau tidak.
const TASK_CATEGORIES = [
  { key: 'cek-jalur', label: 'Cek Jalur', stock: 'none' },
  { key: 'cek-gangguan', label: 'Cek Gangguan', stock: 'none' },
  { key: 'perbaikan', label: 'Perbaikan', stock: 'required' },
  { key: 'pergantian', label: 'Pergantian', stock: 'required' },
  { key: 'pemasangan', label: 'Pemasangan Baru', stock: 'required' },
  { key: 'tarik-kabel', label: 'Tarik Kabel', stock: 'required' },
  { key: 'pindah-jalur', label: 'Pindah Jalur', stock: 'required' },
  // Legacy tetap dikenal; gerbang lama tidak dilemahkan.
  { key: 'keluhan', label: 'Keluhan Pelanggan', stock: 'required' },
  { key: 'pemeliharaan', label: 'Pemeliharaan / Perawatan', stock: 'required' },
  { key: 'stok', label: 'Stok Barang & Alat', stock: 'required' },
  { key: 'umum', label: 'Tugas Umum', stock: 'required' },
];
const TASK_ALIASES = {
  'cek-jalur': 'cek-jalur', cek_jalur: 'cek-jalur', 'cek jalur': 'cek-jalur',
  'cek-jalur-kabel': 'cek-jalur', maintenance_cek: 'cek-jalur',
  'cek-gangguan': 'cek-gangguan', cek_gangguan: 'cek-gangguan',
  'cek gangguan': 'cek-gangguan', diagnosa: 'cek-gangguan',
  perbaikan: 'perbaikan', repair: 'perbaikan', kunjungan: 'perbaikan',
  garansi: 'perbaikan', warranty: 'perbaikan',
  pergantian: 'pergantian', ganti: 'pergantian', penggantian: 'pergantian',
  replace: 'pergantian', replacement: 'pergantian',
  pemasangan: 'pemasangan', pasang: 'pemasangan', instalasi: 'pemasangan',
  'pasang-baru': 'pemasangan', pasang_baru: 'pemasangan',
  'pemasangan-baru': 'pemasangan', install: 'pemasangan',
  'tarik-kabel': 'tarik-kabel', tarik_kabel: 'tarik-kabel',
  'tarik kabel': 'tarik-kabel', penarikan: 'tarik-kabel',
  'pindah-jalur': 'pindah-jalur', pindah_jalur: 'pindah-jalur',
  'pindah jalur': 'pindah-jalur', relokasi: 'pindah-jalur',
  keluhan: 'keluhan', complaint: 'keluhan', gangguan: 'keluhan',
  pemeliharaan: 'pemeliharaan', perawatan: 'pemeliharaan',
  maintenance: 'pemeliharaan',
  stok: 'stok', stock: 'stok', inventaris: 'stok',
  umum: 'umum', general: 'umum', 'tugas-umum': 'umum',
};

function strictInt(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function normalizeTaskCategory(value, ticket) {
  const v = String(value || '').trim().toLowerCase();
  if (TASK_ALIASES[v]) return TASK_ALIASES[v];
  const source = String((ticket && ticket.source) || '').trim().toLowerCase();
  if (['customer', 'portal', 'customer-portal', 'whatsapp', 'wa'].includes(source)) {
    return 'keluhan';
  }
  if (ticket && Number(ticket.customer_id) > 0 && !v) return 'keluhan';
  return 'umum';
}
function taskCategoryInfo(value, ticket) {
  const key = normalizeTaskCategory(value, ticket);
  return TASK_CATEGORIES.find(c => c.key === key) ||
    { key, label: 'Tugas Umum', stock: 'required' };
}
/** Cek Jalur/Cek Gangguan: tidak ditanya barang sama sekali. */
function taskStockRequirement(value, ticket) {
  const info = taskCategoryInfo(value, ticket);
  return {
    category: info.key, label: info.label,
    askStock: info.stock !== 'none',
    required: info.stock === 'required',
    allowNoMaterial: info.stock === 'required',
    message: info.stock === 'none'
      ? 'Kategori ' + info.label + ' tanpa stok: barang tidak ditanyakan.'
      : 'Laporan stok wajib: kategori ' + info.label +
        ' wajib barang terpakai, atau Tidak Pakai Barang + alasan jelas.',
  };
}

/** Barang meteran: satuan meter/roll atau nama dropcore. */
function isMeteredItem(item) {
  if (!item) return false;
  const unit = String(item.unit || '').trim().toLowerCase();
  if (['meter', 'm', 'roll'].includes(unit)) return true;
  const name = String(item.name || '').toLowerCase();
  return /drop\s*core|dropcore/.test(name);
}
function rollMetersOf(item) {
  const n = strictInt(item && (item.roll_meters ?? item.rollMeters));
  return n && n > 0 ? n : ROLL_METERS;
}
/** 4000m = 4 roll utuh; 3750m = 3 roll utuh + sisa 750 meter. */
function metersDisplay(totalMeters, rollMeters) {
  const total = strictInt(totalMeters);
  const per = strictInt(rollMeters) > 0 ? strictInt(rollMeters) : ROLL_METERS;
  if (total === null || total < 0) {
    return { totalMeters: null, rollsWhole: null, remainderMeters: null,
      rollMeters: per, label: 'sisa meter belum terbaca' };
  }
  const rollsWhole = Math.floor(total / per);
  const remainderMeters = total - rollsWhole * per;
  const fmt = n => n.toLocaleString('id-ID');
  const label = remainderMeters === 0
    ? rollsWhole + ' roll utuh (total ' + fmt(total) + ' meter)'
    : rollsWhole + ' roll utuh + sisa ' + fmt(remainderMeters) +
      ' meter (total ' + fmt(total) + ' meter)';
  return { totalMeters: total, rollsWhole, remainderMeters,
    rollMeters: per, label };
}
/**
 * Input teknisi/admin roll dan/atau meter -> total meter bulat.
 * Terima {rolls, meters} atau {quantity, unitInput:'roll'|'meter'}.
 * Desimal ditolak, tidak dipotong diam-diam.
 */
function quantityToMeters(input = {}, item) {
  const per = rollMetersOf(item);
  const hasRolls = input.rolls !== undefined && input.rolls !== null &&
    String(input.rolls).trim() !== '';
  const hasMeters = input.meters !== undefined && input.meters !== null &&
    String(input.meters).trim() !== '';
  if (hasRolls || hasMeters) {
    const rolls = hasRolls ? strictInt(input.rolls) : 0;
    const meters = hasMeters ? strictInt(input.meters) : 0;
    if (rolls === null || meters === null || rolls < 0 || meters < 0 ||
        rolls + meters <= 0) {
      return { ok: false,
        message: 'Isi roll dan/atau meter angka bulat, total lebih dari 0.' };
    }
    return { ok: true, meters: rolls * per + meters, rolls,
      remainderMeters: meters, rollMeters: per };
  }
  const unitIn = String(input.unitInput ?? input.unit_input ??
    input.quantityUnit ?? input.quantity_unit ?? '').trim().toLowerCase();
  const qty = strictInt(input.quantity ?? input.qty);
  if (unitIn === 'roll') {
    if (qty === null || qty <= 0) {
      return { ok: false, message: 'Jumlah roll wajib angka bulat lebih dari 0.' };
    }
    return { ok: true, meters: qty * per, rolls: qty,
      remainderMeters: 0, rollMeters: per };
  }
  if (unitIn === 'meter' || unitIn === 'm' || unitIn === '') {
    if (qty === null || qty <= 0) {
      return { ok: false, message: 'Jumlah meter wajib angka bulat lebih dari 0.' };
    }
    return { ok: true, meters: qty, rolls: 0,
      remainderMeters: qty, rollMeters: per };
  }
  return { ok: false, message: 'Satuan input dropcore hanya roll atau meter.' };
}

const OLD_ITEM_DISPOSITIONS = [
  { key: 'return_warehouse', label: 'Barang lama kembali ke gudang' },
  { key: 'broken', label: 'Barang lama rusak' },
  { key: 'left_customer', label: 'Barang lama ditinggal di pelanggan' },
];
function normalizeOldItemDisposition(value) {
  const v = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const aliases = {
    return_warehouse: 'return_warehouse', kembali_gudang: 'return_warehouse',
    gudang: 'return_warehouse', return: 'return_warehouse',
    broken: 'broken', rusak: 'broken', damaged: 'broken',
    left_customer: 'left_customer', ditinggal_pelanggan: 'left_customer',
    pelanggan: 'left_customer', left: 'left_customer',
  };
  return aliases[v] || null;
}

/** Template Pemasangan Baru: tinggal ubah jumlah. */
const INSTALL_TEMPLATE = [
  { key: 'dropcore', label: 'Kabel dropcore', match: /drop\s*core|dropcore/i,
    category: 'Kabel', quantity: 100, unit: 'meter' },
  { key: 'modem', label: 'Modem/ONT', match: /modem|ont|onu/i,
    category: 'Modem/ONT', quantity: 1, unit: 'pcs' },
  { key: 'patchcore', label: 'Patchcore', match: /patch\s*core|patchcore|patchcord/i,
    category: 'Konektor/Patchcore', quantity: 1, unit: 'pcs' },
  { key: 'ties', label: 'Cable ties', match: /ties|kabel\s*tis| cable tie/i,
    category: 'Konektor/Patchcore', quantity: 10, unit: 'pcs' },
];

/**
 * Hak edit: admin utama bebas kapan saja (termasuk lama/terverifikasi,
 * wajib alasan + riwayat). Teknisi/kasir hanya catatan pending miliknya;
 * sesudah verifikasi tidak bisa edit/hapus.
 */
function editPermission({ role, status, isOwner } = {}) {
  const r = String(role || '').trim().toLowerCase();
  if (['admin', 'root', 'owner'].includes(r)) {
    return { ok: true, admin: true, requiresReason: true,
      message: 'Admin utama boleh edit/hapus kapan saja dengan alasan tercatat.' };
  }
  const st = String(status || 'pending').trim().toLowerCase();
  if (st !== 'pending') {
    return { ok: false, admin: false,
      message: 'Sudah diverifikasi/diproses admin: teknisi/kasir tidak bisa edit/hapus. Minta koreksi admin utama.' };
  }
  if ((r === 'technician' || r === 'tech' || r === 'teknisi' ||
       r === 'cashier' || r === 'kasir') && isOwner) {
    return { ok: true, admin: false, requiresReason: false,
      message: 'Masih pending: pemilik catatan boleh mengoreksi sebelum verifikasi.' };
  }
  return { ok: false, admin: false,
    message: 'Peran ini tidak boleh mengubah catatan tersebut.' };
}

/** Nilai stok/biaya hanya admin utama. */
function canSeeMoney(role) {
  return ['admin', 'root', 'owner'].includes(
    String(role || '').trim().toLowerCase());
}

/** Stok kritis: peringatan sekali per episode (anti-spam). */
function criticalTransition(prevState, quantity, minStock) {
  const q = strictInt(quantity); const min = strictInt(minStock);
  if (q === null || min === null) return { state: prevState || 'unknown', notify: false };
  const state = q <= 0 ? 'empty' : q <= min ? 'critical' : 'ok';
  const prev = prevState || 'unknown';
  // Baseline pertama tidak membanjiri; naik ke ok kabar pulih sekali;
  // critical->empty kabar keras sekali; tetap kritis diam.
  const notify = prev !== 'unknown' && prev !== state &&
    (state === 'critical' || state === 'empty' ||
     (state === 'ok' && (prev === 'critical' || prev === 'empty')));
  return { state, notify, severity: state === 'empty' ? 'critical' : 'warning' };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows, headers) {
  const lines = [headers.map(h => csvCell(h.label)).join(';')];
  for (const r of rows) lines.push(headers.map(h => csvCell(r[h.key])).join(';'));
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}

module.exports = {
  ROLL_METERS, WAREHOUSE_CATEGORIES, EXPENSE_CATEGORIES,
  TASK_CATEGORIES, TASK_ALIASES, OLD_ITEM_DISPOSITIONS, INSTALL_TEMPLATE,
  strictInt, normalizeTaskCategory, taskCategoryInfo, taskStockRequirement,
  isMeteredItem, rollMetersOf, metersDisplay, quantityToMeters,
  normalizeOldItemDisposition, editPermission, canSeeMoney,
  criticalTransition, csvCell, toCsv,
};
