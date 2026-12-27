/**
 * Service: Audit Trail untuk Operasi Sensitif
 * Mencatat semua operasi sensitif untuk tracking dan security
 */
const db = require('../config/database');
const { logger } = require('../config/logger');

// Retensi Log Aktivitas: hanya baris audit_trail yang umurnya LEBIH dari
// 90 hari yang dihapus otomatis. Baris tepat 90 hari / lebih muda /
// tanggalnya tidak terbaca tidak pernah disentuh.
const AUDIT_RETENTION_DAYS = 90;

// --- Label tampilan Bahasa Indonesia -------------------------------------
// Nilai mentah di database (action/entity_type/actor_type) tidak diubah;
// label hanya untuk tampilan agar admin tidak membaca kode Inggris mentah.
const AUDIT_ACTION_LABELS = {
  LOGIN: 'Login Berhasil',
  LOGOUT: 'Keluar',
  LOGIN_FAILED: 'Login Gagal',
  CREATE: 'Dibuat',
  UPDATE: 'Diperbarui',
  DELETE: 'Dihapus',
  MARK_INVOICE_PAID: 'Tagihan Ditandai Lunas',
  MARK_INVOICE_UNPAID: 'Lunas Tagihan Dibatalkan',
  DELETE_INVOICE: 'Tagihan Dihapus',
  UPDATE_SSID: 'SSID Diperbarui',
  UPDATE_PASSWORD: 'Password WiFi Diperbarui',
  REFRESH_DEVICE: 'Perangkat Dimuat Ulang',
  REBOOT_DEVICE: 'Perangkat Direstart',
  REVEAL_SELLER_PASSWORD: 'Lihat Password Seller',
  REVEAL_SELLER_PASSWORD_FAILED: 'Gagal Lihat Password Seller',
  BRUTE_FORCE_BLOCKED: 'Brute Force Diblokir',
  HOTSPOT_BRUTE_FORCE_BLOCKED: 'Brute Force Hotspot Diblokir',
  HOTSPOT_BRUTE_FORCE_DETECTED: 'Brute Force Hotspot Terdeteksi',
  ROUTER_BRUTE_FORCE_BLOCKED: 'Brute Force Router Diblokir',
  ROUTER_BRUTE_FORCE_DETECTED: 'Brute Force Router Terdeteksi',
  SECURITY_TARGET_UNBLOCKED: 'Blokir Keamanan Dibuka',
  MASS_OUTAGE_DETECTED: 'Gangguan Massal Terdeteksi',
  MASS_OUTAGE_WORSENED: 'Gangguan Massal Memburuk',
  MASS_OUTAGE_RECOVERED: 'Gangguan Massal Pulih',
  verify_tech_stock_report: 'Laporan Stok Teknisi Diverifikasi',
  tech_stock_issue: 'Stok Teknisi Dikeluarkan',
  tech_stock_return: 'Stok Teknisi Dikembalikan',
  cancel_tech_stock_transfer: 'Serah Terima Stok Dibatalkan',
  WA_MANUAL_SEND: 'Kirim WA Manual/Template'
};
const AUDIT_ENTITY_LABELS = {
  admin_login: 'Login Admin',
  cashier_login: 'Login Kasir',
  agent_login: 'Login Seller',
  technician_login: 'Login Teknisi',
  collector_login: 'Login Kolektor',
  customer_login: 'Login Pelanggan',
  api_login: 'Login API',
  customer_api_login: 'Login API Pelanggan',
  technician_api_login: 'Login API Teknisi',
  agent_api_login: 'Login API Seller',
  app_login: 'Login Aplikasi',
  gobesnet_update: 'Update GobesNet',
  inventory: 'Inventaris',
  agent: 'Seller Voucher',
  sidebar_settings: 'Pengaturan Sidebar',
  genieacs_settings: 'Pengaturan ACS',
  onu_provision: 'Provisioning ONU',
  invoice: 'Tagihan',
  device: 'Perangkat',
  network_odp: 'Jaringan ODP',
  mac_address: 'Alamat MAC',
  ip_address: 'Alamat IP',
  mikrotik_intrusion: 'Keamanan MikroTik',
  self_healing: 'Pemulihan Otomatis',
  customer: 'Pelanggan',
  package: 'Paket',
  router: 'Router',
  technician: 'Teknisi',
  cashier: 'Kasir',
  collector: 'Kolektor',
  admin: 'Admin',
  system: 'Sistem',
  whatsapp: 'WhatsApp'
};
const AUDIT_ACTOR_LABELS = {
  admin: 'Admin',
  cashier: 'Kasir',
  technician: 'Teknisi',
  agent: 'Seller',
  collector: 'Kolektor',
  customer: 'Pelanggan',
  customer_api: 'API Pelanggan',
  technician_api: 'API Teknisi',
  agent_api: 'API Seller',
  api: 'API',
  app: 'Aplikasi',
  system: 'Sistem',
  unknown: 'Tidak Diketahui'
};
// Kamus kata untuk nilai baru yang belum ada di peta di atas, supaya
// fallback tidak menampilkan kode Inggris mentah apa adanya.
const AUDIT_WORD_LABELS = {
  login: 'Login', logout: 'Keluar', failed: 'Gagal', failure: 'Kegagalan',
  create: 'Dibuat', created: 'Dibuat', update: 'Diperbarui', updated: 'Diperbarui',
  delete: 'Dihapus', deleted: 'Dihapus', blocked: 'Diblokir', unblocked: 'Blokir Dibuka',
  detected: 'Terdeteksi', recovered: 'Pulih', worsened: 'Memburuk',
  mass: 'Massal', outage: 'Gangguan', security: 'Keamanan', target: 'Target',
  brute: 'Brute', force: 'Force', hotspot: 'Hotspot', router: 'Router',
  invoice: 'Tagihan', paid: 'Lunas', mark: 'Tandai', device: 'Perangkat',
  refresh: 'Muat Ulang', reboot: 'Restart', password: 'Password',
  reveal: 'Lihat', seller: 'Seller', customer: 'Pelanggan', agent: 'Seller',
  technician: 'Teknisi', cashier: 'Kasir', collector: 'Kolektor',
  admin: 'Admin', system: 'Sistem', settings: 'Pengaturan', network: 'Jaringan',
  address: 'Alamat', stock: 'Stok', report: 'Laporan', transfer: 'Serah Terima',
  cancel: 'Batal', verify: 'Verifikasi', issue: 'Keluarkan', return: 'Kembalikan',
  tech: 'Teknisi', healing: 'Pemulihan', self: 'Otomatis', intrusion: 'Keamanan',
  provision: 'Provisioning', package: 'Paket', inventory: 'Inventaris',
  sidebar: 'Sidebar', update_: 'Update', unknown: 'Tidak Diketahui'
};
// Singkatan yang memang tampil apa adanya dalam Bahasa Indonesia.
const AUDIT_ACRONYMS = new Set(['SSID', 'API', 'MAC', 'IP', 'ONU', 'ODP',
  'ACS', 'OTP', 'WA', 'ID']);
function humanizeAuditCode(value, fallback = 'Aktivitas lain (belum terbaca)') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const words = raw.split(/[_\-\s]+/).filter(Boolean);
  // Aksi asing yang kata-katanya tidak dikenal TIDAK di-humanize
  // jadi Inggris berkapital (mis. "Foo Bar Baz"): label generik
  // Indonesia. Hanya gabungan kata yang semua dikenal yang
  // diterjemahkan kata per kata.
  const labels = [];
  for (const w of words) {
    const known = AUDIT_WORD_LABELS[w.toLowerCase()];
    if (known) labels.push(known);
    else if (AUDIT_ACRONYMS.has(w.toUpperCase())) labels.push(w.toUpperCase());
    else return fallback;
  }
  return labels.length ? labels.join(' ') : fallback;
}
function auditActionLabel(action) {
  return AUDIT_ACTION_LABELS[action] ||
    humanizeAuditCode(action, 'Aktivitas lain (belum terbaca)');
}
function auditEntityLabel(entityType) {
  const raw = String(entityType || '').trim();
  if (AUDIT_ENTITY_LABELS[raw]) return AUDIT_ENTITY_LABELS[raw];
  // Portal login baru: "<portal>_login" -> "Login <Portal>" hanya
  // bila portalnya dikenal; asing = label generik.
  if (raw.endsWith('_login')) {
    const portal = humanizeAuditCode(raw.slice(0, -6), '');
    return portal ? 'Login ' + portal : 'Login lain (belum terbaca)';
  }
  return humanizeAuditCode(raw, 'Data lain (belum terbaca)');
}
function auditActorLabel(actorType) {
  return AUDIT_ACTOR_LABELS[actorType] ||
    humanizeAuditCode(actorType, 'Pengguna lain (belum terbaca)');
}
// Pesan detail lama berisi kode alasan mentah; terjemahkan untuk tampilan
// tanpa mengubah isi details yang tersimpan.
const AUDIT_REASON_LABELS = {
  kredensial_salah: 'kredensial salah',
  id_tidak_ditemukan: 'ID tidak ditemukan',
  otp_kedaluwarsa: 'OTP kedaluwarsa',
  otp_salah: 'OTP salah',
  otp_terlalu_banyak_percobaan: 'OTP terlalu banyak percobaan'
};
/* Keputusan Imam 2026-12-27: semua sensor dibuka khusus admin
   utama. Log Aktivitas hanya dibaca admin utama (web
   restrictToAdmin, API requireAdminOnlyApiAuth), jadi IP dan
   detail tampil UTUH di sana. maskIpAddress dipertahankan
   sebagai helper penyamaran untuk permukaan non-admin
   (kasir/teknisi/seller/portal/publik tetap tersamar). */
function fullIpAddress(value) {
  const s = String(value || '').trim().replace(/^::ffff:/i, '');
  if (!s || /^(false|null|undefined|-)$/i.test(s)) return '-';
  return s;
}
function maskIpAddress(value) {
  const s = String(value || '').trim().replace(/^::ffff:/i, '');
  if (!s || /^(false|null|undefined|-)$/i.test(s)) return '-';
  if (s === '::1' || s === '127.0.0.1') return 'Server ini';
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) return v4[1] + '.' + v4[2] + '.••.••';
  if (s.includes(':')) return s.split(':')[0] + ':••••';
  return 'Alamat belum terbaca';
}
// Teks detail admin utuh (IP/MAC/nomor tidak disamarkan);
// hanya kata false/null/undefined mentah yang dibersihkan
// agar UI tidak menampilkan nilai kosong mentah.
function cleanAuditText(text) {
  return String(text || '')
    .replace(/\b(false|null|undefined)\b/gi, '')
    .replace(/\s{2,}/g, ' ').trim();
}
function auditMessageLabel(details) {
  const raw = typeof details === 'string' ? details
    : (details && typeof details.message === 'string' ? details.message : '');
  if (!raw || /^(false|null|undefined)$/i.test(raw.trim())) return '';
  return cleanAuditText(raw
    .replace(/\(([a-z0-9_]+)\):\s*([a-z0-9_]+)\s*$/i, (m, portal, reason) =>
      '(' + auditActorLabel(portal) + '): ' + (AUDIT_REASON_LABELS[reason] ||
        humanizeAuditCode(reason, 'alasan belum terbaca').toLowerCase()))
    .replace(/->/g, '→'));
}
/* Ringkasan detail satu bahasa untuk tampilan admin: nilai
   false/null/kosong/JSON mentah tidak pernah tampil, kunci
   diterjemahkan, tetapi ISI detail utuh (IP/MAC/nomor/password
   operasional tidak disamarkan, nilai bersarang diratakan
   agar ikut tampil, tidak dipotong). */
const AUDIT_DETAIL_LABELS = {
  message: 'Pesan', reason: 'Alasan', portal: 'Portal', status: 'Status',
  version: 'Versi', from: 'Dari', to: 'Menjadi', amount: 'Nominal',
  name: 'Nama', username: 'Pengguna', count: 'Jumlah',
  suppressed_count: 'Kejadian serupa yang digabung', ip: 'IP',
  mac: 'MAC', mac_address: 'MAC', nik: 'NIK', birth_date: 'Tanggal lahir',
  password: 'Password', pppoe_password: 'Password PPPoE',
  hotspot_password: 'Password Hotspot', wifi_password: 'Password WiFi',
  device: 'Perangkat', router: 'Router', customer: 'Pelanggan',
  customer_id: 'ID pelanggan', ticket_id: 'Tiket', invoice_id: 'Tagihan',
  phone: 'Nomor HP',
  period: 'Periode', paid_by: 'Dicatat oleh', notes: 'Catatan',
  title: 'Judul', body: 'Isi', type: 'Jenis'
};
function auditDetailsLabel(details) {
  const pesan = auditMessageLabel(details);
  if (pesan) return pesan;
  if (!details || typeof details !== 'object') return '';
  const bagian = [];
  const jalan = (obj, awalan, depth) => {
    if (depth > 4) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined || v === false || v === '') continue;
      if (typeof v === 'string' && /^(false|null|undefined)$/i.test(v.trim())) continue;
      const labelKunci = AUDIT_DETAIL_LABELS[k] ||
        humanizeAuditCode(k, k);
      const label = awalan ? awalan + ' ' + labelKunci : labelKunci;
      if (Array.isArray(v)) {
        const isi = v.filter((x) => x !== null && x !== undefined && x !== '');
        if (!isi.length) continue;
        if (isi.every((x) => typeof x !== 'object')) {
          bagian.push(label + ': ' + isi.map((x) => cleanAuditText(String(x))).join(', '));
        } else isi.forEach((x, i) => {
          if (x && typeof x === 'object') jalan(x, label + ' ' + (i + 1), depth + 1);
        });
        continue;
      }
      if (typeof v === 'object') { jalan(v, label, depth + 1); continue; }
      let nilai;
      if (v === true) nilai = 'Ya';
      else if (k === 'amount' && Number.isFinite(Number(v))) {
        nilai = 'Rp ' + Number(v).toLocaleString('id-ID');
      } else if (k === 'ip' || k === 'ip_address') nilai = fullIpAddress(v);
      else if (k === 'reason') {
        nilai = AUDIT_REASON_LABELS[v] ||
          humanizeAuditCode(String(v), 'alasan belum terbaca').toLowerCase();
      } else if (k === 'portal') nilai = auditActorLabel(String(v));
      else {
        nilai = cleanAuditText(String(v));
        if (/^[a-z0-9_]+$/.test(nilai) && nilai.includes('_')) {
          nilai = humanizeAuditCode(nilai, nilai).toLowerCase();
        }
      }
      if (nilai) bagian.push(label + ': ' + nilai);
    }
  };
  jalan(details, '', 0);
  return bagian.join(' • ');
}
/* Dedupe TAMPILAN saja (baris database tidak dihapus): kejadian
   yang persis sama (aksi/modul/ID/pelaku/detail/IP/perangkat)
   dalam jendela 2 menit tampil sekali dengan hitungan gabungan,
   bukan dobel 3x berurutan. Kejadian sama di luar jendela tetap
   tampil terpisah karena itu kejadian nyata berikutnya. */
function dedupeAuditRows(rows, windowMs = 120000) {
  const out = [];
  const keptByKey = new Map();
  for (const row of rows || []) {
    const key = [row.action, row.entity_type, row.entity_id, row.actor_type,
      row.actor_id, row.actor_name,
      typeof row.details === 'string' ? row.details
        : JSON.stringify(row.details || null),
      row._dedupe_ip || row.ip_address, row.user_agent].join('|');
    const at = Date.parse(row.created_at || '');
    const kept = keptByKey.get(key);
    if (kept && Number.isFinite(at) && Number.isFinite(kept._at) &&
        Math.abs(kept._at - at) <= windowMs) {
      kept.duplicate_count = (kept.duplicate_count || 1) + 1;
      continue;
    }
    const copy = { ...row, duplicate_count: 1, _at: at };
    keptByKey.set(key, copy);
    out.push(copy);
  }
  for (const row of out) { delete row._at; delete row._dedupe_ip; }
  return out;
}

// Ringkasan user-agent yang mudah dibaca: "Chrome 126 • Android 14 • HP".
// String Mozilla mentah tidak ditampilkan di UI.
function summarizeUserAgent(userAgent) {
  const ua = String(userAgent || '').trim();
  if (!ua) return '-';
  if (/gobesnet/i.test(ua)) return 'Aplikasi GobesNet' + (/android/i.test(ua) ? ' • Android' : '');
  if (/dalvik|okhttp/i.test(ua)) return 'Aplikasi Android';
  const tool = ua.match(/^(curl|wget|postmanruntime|python-requests|python|go-http-client|axios|node-fetch|insomnia)/i);
  if (tool) return 'Alat API (' + tool[1].replace(/runtime$/i, '') + ')';

  let browser = '';
  const ver = (re) => { const m = ua.match(re); return m ? ' ' + m[1] : ''; };
  if (/EdgA?\/|EdgiOS\//.test(ua)) browser = 'Edge' + ver(/Edg(?:A|iOS)?\/(\d+)/);
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera' + ver(/OPR\/(\d+)/);
  else if (/SamsungBrowser\//.test(ua)) browser = 'Samsung Internet' + ver(/SamsungBrowser\/(\d+)/);
  else if (/YaBrowser\//.test(ua)) browser = 'Yandex' + ver(/YaBrowser\/(\d+)/);
  else if (/FxiOS\//.test(ua)) browser = 'Firefox' + ver(/FxiOS\/(\d+)/);
  else if (/CriOS\//.test(ua)) browser = 'Chrome' + ver(/CriOS\/(\d+)/);
  else if (/Firefox\//.test(ua)) browser = 'Firefox' + ver(/Firefox\/(\d+)/);
  else if (/Chrome\//.test(ua)) browser = 'Chrome' + ver(/Chrome\/(\d+)/);
  else if (/Safari\//.test(ua)) browser = 'Safari' + ver(/Version\/(\d+)/);
  else if (/MSIE |Trident\//.test(ua)) browser = 'Internet Explorer';

  let os = '';
  let device = '';
  const androidVer = ua.match(/Android[ /](\d+(?:\.\d+)?)/i);
  const iosVer = ua.match(/OS (\d+)[_.](\d+)/);
  if (/iPhone/i.test(ua)) { device = 'iPhone'; os = 'iOS' + (iosVer ? ' ' + iosVer[1] : ''); }
  else if (/iPad/i.test(ua)) { device = 'iPad'; os = 'iOS' + (iosVer ? ' ' + iosVer[1] : ''); }
  else if (/Android/i.test(ua)) {
    os = 'Android' + (androidVer ? ' ' + androidVer[1] : '');
    device = /Mobile/i.test(ua) ? 'HP' : 'Tablet';
  } else if (/Windows/i.test(ua)) { os = 'Windows'; device = 'Komputer'; }
  else if (/CrOS/i.test(ua)) { os = 'ChromeOS'; device = 'Komputer'; }
  else if (/Mac OS X|Macintosh/i.test(ua)) { os = 'macOS'; device = 'Komputer'; }
  else if (/Linux/i.test(ua)) { os = 'Linux'; device = 'Komputer'; }

  const parts = [browser, os, device].filter(Boolean);
  if (parts.length) return parts.join(' • ');
  // User-agent asing pendek (mis. nama aplikasi): tampilkan apa adanya
  // tanpa embel-embel Mozilla, dibatasi panjangnya.
  const clean = ua.replace(/Mozilla\/[\d.]+/gi, '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 60) : 'Peramban tidak dikenal';
}

// Keputusan Imam 2026-12-27: detail audit UTUH khusus admin
// utama (satu-satunya pembaca Log Aktivitas: web
// restrictToAdmin + API requireAdminOnlyApiAuth; kasir/
// teknisi/seller/portal/publik tidak punya jalur membaca
// audit_trail). Nama fungsi dipertahankan untuk pemanggil/tes
// lama; isinya sekarang salinan dalam apa adanya, tanpa
// penyamaran saat ditulis maupun dibaca, agar admin melihat
// detail persis kejadian (params provision, kode, dsb).
function redactAuditValue(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => redactAuditValue(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactAuditValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

// Inisialisasi tabel audit_trail
function initAuditTrailTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_trail (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        details TEXT,
        ip_address TEXT,
        user_agent TEXT,
        created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      );

      CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_trail(actor_type, actor_id);
      CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_trail(entity_type, entity_id);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_trail(action);
      CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_trail(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_created_dt ON audit_trail(datetime(created_at));
    `);
  } catch (e) {
    logger.error(`[Audit Trail] Gagal inisialisasi tabel: ${e.message}`);
  }
}

// Inisialisasi saat module dimuat. Penjadwalan retensi 90 hari dimulai di
// akhir file (sesudah cleanupOldAuditTrail terdefinisi).
initAuditTrailTable();

/**
 * Catat audit trail
 * @param {Object} data - Data audit
 * @param {string} data.action - Tipe aksi (CREATE, UPDATE, DELETE, LOGIN, LOGOUT, dll)
 * @param {string} data.entity_type - Tipe entity (customer, invoice, package, dll)
 * @param {string} data.entity_id - ID entity
 * @param {string} data.actor_type - Tipe actor (admin, cashier, technician, agent, customer, system)
 * @param {string} data.actor_id - ID actor
 * @param {string} data.actor_name - Nama actor
 * @param {Object} data.details - Detail aksi (akan di-JSON.stringify)
 * @param {string} data.ip_address - IP address
 * @param {string} data.user_agent - User agent
 */
function logAuditTrail(data) {
  try {
    const stmt = db.prepare(`
      INSERT INTO audit_trail (
        action, entity_type, entity_id, actor_type, actor_id, actor_name,
        details, ip_address, user_agent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    `);

    stmt.run(
      data.action,
      data.entity_type,
      data.entity_id || null,
      data.actor_type,
      data.actor_id || null,
      data.actor_name || null,
      data.details ? JSON.stringify(redactAuditValue(data.details)) : null,
      data.ip_address || null,
      data.user_agent || null
    );

    logger.info(`[Audit Trail] ${data.action} ${data.entity_type} by ${data.actor_type} - ${data.actor_name}`);
    return true;
  } catch (e) {
    logger.error(`[Audit Trail] Gagal mencatat audit: ${e.message}`);
    return false;
  }
}

/**
 * Ambil audit trail berdasarkan filter
 * @param {Object} filters - Filter pencarian
 * @param {string} filters.action - Filter berdasarkan aksi
 * @param {string} filters.entity_type - Filter berdasarkan tipe entity
 * @param {string} filters.actor_type - Filter berdasarkan tipe actor
 * @param {string} filters.actor_id - Filter berdasarkan ID actor
 * @param {number} filters.limit - Batas hasil
 * @param {number} filters.offset - Offset hasil
 */
function auditTrailWhere(filters = {}) {
  let where = ' WHERE 1=1';
  const params = [];
  for (const key of ['action', 'entity_type', 'actor_type', 'actor_id']) {
    if (filters[key]) { where += ' AND ' + key + ' = ?'; params.push(filters[key]); }
  }
  const q = String(filters.q || filters.search || '').trim().slice(0, 120);
  if (q) {
    const like = '%' + q.replace(/[%_\\]/g, '') + '%';
    where += ` AND (action LIKE ? OR entity_type LIKE ? OR entity_id LIKE ?
      OR actor_type LIKE ? OR actor_name LIKE ? OR details LIKE ?)`;
    params.push(like, like, like, like, like, like);
  }
  // Tanggal YYYY-MM-DD: date_to inklusif sampai akhir hari itu.
  const dateFrom = String(filters.date_from || filters.dateFrom || '').trim();
  const dateTo = String(filters.date_to || filters.dateTo || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
    where += ' AND datetime(created_at) >= datetime(?)';
    params.push(dateFrom);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    where += " AND datetime(created_at) < datetime(?, '+1 day')";
    params.push(dateTo);
  }
  return { where, params };
}
function getAuditTrail(filters = {}) {
  try {
    const { where, params } = auditTrailWhere(filters);
    let query = 'SELECT * FROM audit_trail' + where;

    query += ' ORDER BY id DESC';

    if (filters.limit) {
      query += ' LIMIT ?';
      params.push(filters.limit);
    }

    if (filters.offset) {
      query += ' OFFSET ?';
      params.push(filters.offset);
    }

    const stmt = db.prepare(query);
    const results = stmt.all(...params);

    // Parse details JSON; dedupe tampilan kejadian persis sama.
    return dedupeAuditRows(results.map(row => {
      let details = null;
      if (row.details) {
        try { details = redactAuditValue(JSON.parse(row.details)); }
        catch (_) { details = { message: String(row.details) }; }
      }
      // Baris lama naive berasal dari CURRENT_TIMESTAMP (UTC); baris baru
      // ISO Z. Normalisasi agar tampilan WIB tidak kurang 7 jam.
      const created = String(row.created_at || '');
      const created_at = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(created)
        ? created.replace(' ', 'T') + 'Z' : row.created_at;
      return {
        ...row, created_at, details, _dedupe_ip: row.ip_address,
        /* Khusus admin utama: IP utuh (Imam 2026-12-27). */
        ip_address: fullIpAddress(row.ip_address),
        ip_address_label: fullIpAddress(row.ip_address),
        action_label: auditActionLabel(row.action),
        entity_label: auditEntityLabel(row.entity_type),
        actor_label: auditActorLabel(row.actor_type),
        user_agent_label: summarizeUserAgent(row.user_agent),
        details_message_label: auditMessageLabel(details),
        details_label: auditDetailsLabel(details)
      };
    }));
  } catch (e) {
    logger.error(`[Audit Trail] Gagal mengambil audit: ${e.message}`);
    return [];
  }
}

/**
 * Ambil statistik audit trail
 */
function countAuditTrail(filters = {}) {
  try {
    const { where, params } = auditTrailWhere(filters);
    return db.prepare('SELECT COUNT(*) c FROM audit_trail' + where).get(...params).c;
  } catch (e) { return 0; }
}
function getAuditStats() {
  try {
    const stats = {
      total: 0,
      by_action: {},
      by_entity_type: {},
      by_actor_type: {},
      recent_24h: 0
    };

    // Total audit
    const totalStmt = db.prepare('SELECT COUNT(*) as count FROM audit_trail');
    stats.total = totalStmt.get().count;

    // By action
    const actionStmt = db.prepare(`
      SELECT action, COUNT(*) as count
      FROM audit_trail
      GROUP BY action
      ORDER BY count DESC
    `);
    stats.by_action = actionStmt.all().map((r) => ({ ...r, label: auditActionLabel(r.action) }));

    // By entity type
    const entityStmt = db.prepare(`
      SELECT entity_type, COUNT(*) as count
      FROM audit_trail
      GROUP BY entity_type
      ORDER BY count DESC
    `);
    stats.by_entity_type = entityStmt.all().map((r) => ({ ...r, label: auditEntityLabel(r.entity_type) }));

    // By actor type
    const actorStmt = db.prepare(`
      SELECT actor_type, COUNT(*) as count
      FROM audit_trail
      GROUP BY actor_type
      ORDER BY count DESC
    `);
    stats.by_actor_type = actorStmt.all().map((r) => ({ ...r, label: auditActorLabel(r.actor_type) }));

    // Recent 24h
    const recentStmt = db.prepare(`
      SELECT COUNT(*) as count
      FROM audit_trail
      WHERE datetime(created_at) >= datetime('now', '-24 hours')
    `);
    stats.recent_24h = recentStmt.get().count;

    return stats;
  } catch (e) {
    logger.error(`[Audit Trail] Gagal mengambil statistik: ${e.message}`);
    return null;
  }
}

/**
 * Hapus audit trail lama (retention policy).
 * Hanya baris audit_trail yang umurnya LEBIH dari `days` hari yang dihapus:
 * baris tepat `days` hari, lebih muda, atau created_at tidak terbaca
 * (datetime(...) IS NULL) selalu dipertahankan. Nilai days tidak valid /
 * < 1 ditolak (return 0) agar tabel tidak pernah ternolkan oleh parameter
 * yang salah. datetime(created_at) menormalisasi format lama
 * 'YYYY-MM-DD HH:mm:ss' (UTC) dan format baru ISO 'YYYY-MM-DDTHH:mm:ssZ'
 * ke bentuk yang sama sebelum dibandingkan — perbandingan string mentah
 * lama salah urut di batas hari yang sama karena 'T' > ' '.
 * @param {number} days - Jumlah hari untuk dipertahankan (default 90 hari)
 */
function cleanupOldAuditTrail(days = AUDIT_RETENTION_DAYS) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 1) {
    logger.warn(`[Audit Trail] Cleanup dibatalkan: retensi tidak valid (${days})`);
    return 0;
  }
  const safeDays = Math.floor(n);
  try {
    const stmt = db.prepare(`
      DELETE FROM audit_trail
      WHERE datetime(created_at) IS NOT NULL
        AND datetime(created_at) < datetime('now', ?)
    `);
    const result = stmt.run(`-${safeDays} days`);
    if (result.changes > 0) {
      logger.info(`[Audit Trail] Retensi ${safeDays} hari: ${result.changes} log lama dihapus`);
    }
    return result.changes;
  } catch (e) {
    logger.error(`[Audit Trail] Gagal cleanup: ${e.message}`);
    return 0;
  }
}

// Penjadwalan retensi mandiri di dalam service ini: jalan sekali sesaat
// sesudah aplikasi start, lalu tiap 24 jam. Tidak membaca/mengubah setting
// apa pun, idempoten (panggilan berulang tidak membuat timer dobel, dan
// cleanup yang sudah bersih menghapus 0 baris), dan timer di-unref agar
// tidak menahan proses tetap hidup. Kegagalan cleanup tidak menggagalkan
// aplikasi (sudah ditangkap di cleanupOldAuditTrail).
let _retentionTimers = null;
function startAuditRetentionSchedule(options = {}) {
  if (_retentionTimers) return false;
  const initialDelayMs = Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : 60 * 1000;
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 24 * 60 * 60 * 1000;
  const runCleanup = typeof options.runCleanup === 'function'
    ? options.runCleanup
    : () => cleanupOldAuditTrail(AUDIT_RETENTION_DAYS);
  const safeRun = () => { try { runCleanup(); } catch (_) {} };
  const first = setTimeout(safeRun, Math.max(0, initialDelayMs));
  const daily = setInterval(safeRun, Math.max(1000, intervalMs));
  if (first.unref) first.unref();
  if (daily.unref) daily.unref();
  _retentionTimers = { first, daily };
  return true;
}
function stopAuditRetentionSchedule() {
  if (!_retentionTimers) return false;
  clearTimeout(_retentionTimers.first);
  clearInterval(_retentionTimers.daily);
  _retentionTimers = null;
  return true;
}

const _loginFailThrottle = new Map();
// Keputusan Imam 2026-12-27: nomor HP jangan disensor di Log
// Aktivitas — halaman/API audit khusus Admin utama
// (restrictToAdmin / requireAdminOnlyApiAuth), jadi identifier
// login gagal dicatat utuh agar admin bisa mengenali/menghubungi.
// Nama fungsi dipertahankan untuk pemanggil/tes lama.
function maskLoginIdentifier(value, portal) {
  const clean = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return clean || '-';
}
// Audit satu percobaan login gagal. Password/OTP tidak pernah diterima
// apalagi dicatat. throttleMs>0 untuk endpoint publik agar audit tidak
// dibanjiri; percobaan tertahan dihitung dan dilaporkan pada baris berikut.
function logLoginFailed({ portal = 'app', username = '', ip = '', userAgent = '', reason = 'kredensial_salah', throttleMs = 0 } = {}) {
  try {
    const cleanPortal = String(portal || 'app').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'app';
    const masked = maskLoginIdentifier(username, cleanPortal);
    const cleanIp = String(ip || '').replace(/^::ffff:/, '').slice(0, 64) || null;
    let suppressed = 0;
    if (throttleMs > 0) {
      const key = cleanPortal + '|' + (cleanIp || '-') + '|' + masked.toLowerCase();
      const now = Date.now();
      const prev = _loginFailThrottle.get(key);
      if (prev && now - prev.at < throttleMs) {
        prev.suppressed++;
        return false;
      }
      suppressed = prev ? prev.suppressed : 0;
      _loginFailThrottle.set(key, { at: now, suppressed: 0 });
      if (_loginFailThrottle.size > 5000) {
        for (const [k, v] of _loginFailThrottle) if (now - v.at > throttleMs * 10) _loginFailThrottle.delete(k);
      }
    }
    logAuditTrail({
      action: 'LOGIN_FAILED',
      entity_type: cleanPortal + '_login',
      entity_id: masked,
      actor_type: cleanPortal,
      actor_id: masked,
      actor_name: masked,
      details: {
        message: 'Login gagal (' + cleanPortal + '): ' + String(reason || 'kredensial_salah').slice(0, 80),
        portal: cleanPortal,
        reason: String(reason || 'kredensial_salah').slice(0, 80),
        ...(suppressed ? { suppressed_count: suppressed } : {})
      },
      ip_address: cleanIp,
      user_agent: String(userAgent || '').slice(0, 300) || null
    });
    return true;
  } catch (_) { return false; }
}

// Retensi otomatis 90 hari: mulai saat module dimuat (sekali, idempoten).
startAuditRetentionSchedule();

module.exports = {
  AUDIT_RETENTION_DAYS,
  auditActionLabel,
  auditEntityLabel,
  auditActorLabel,
  auditMessageLabel,
  auditDetailsLabel,
  maskIpAddress,
  fullIpAddress,
  dedupeAuditRows,
  summarizeUserAgent,
  redactAuditValue,
  logLoginFailed,
  maskLoginIdentifier,
  logAuditTrail,
  getAuditTrail,
  countAuditTrail,
  getAuditStats,
  cleanupOldAuditTrail,
  startAuditRetentionSchedule,
  stopAuditRetentionSchedule
};
