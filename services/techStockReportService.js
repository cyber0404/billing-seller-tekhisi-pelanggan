'use strict';
/**
 * Laporan pengeluaran/penggunaan stok oleh teknisi.
 *
 * Prinsip sinkronisasi:
 * - laporan, rincian barang, alokasi batch/serial, potongan stok,
 *   tech_ticket_materials, dan inventory_logs ditulis dalam SATU transaksi;
 * - clientReportId membuat kiriman ulang (offline/retry) idempotent;
 * - stok langsung berkurang saat laporan diterima, status verifikasi
 *   admin tetap "pending";
 * - admin menolak laporan yang masih pending = stok dikembalikan tepat
 *   sekali dari alokasi asal dan mutasi pembalik dicatat. Laporan yang
 *   sudah diverifikasi/ditolak tidak bisa diproses ulang;
 * - pemakaian memotong stok bawaan teknisi (with_technician) dulu, lalu
 *   gudang; alokasi mencatat sumbernya agar penolakan mengembalikan ke
 *   bawaan/gudang yang benar, bukan selalu ke gudang.
 */

class TechStockReportError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
function fail(statusCode, message) {
  throw new TechStockReportError(statusCode, message);
}
function asInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}
// Audit43 #9: status laporan/transfer legacy dinormalkan.
const normStatus43 = (v) => String(v || '').trim().toLowerCase()
  .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
const normStatusSql43 = (col) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'__','_'),'__','_')`;
function cleanText(value, max) {
  return String(value || '').trim().slice(0, max);
}
function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}
function addColumnIfMissing(db, table, column, definition) {
  if (!tableExists(db, table)) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureTechStockReportSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_stock_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      usage_status TEXT NOT NULL DEFAULT 'used', -- used|none
      source TEXT NOT NULL DEFAULT 'standalone',
      note TEXT DEFAULT '',
      no_material_reason TEXT DEFAULT '',
      photo_path TEXT DEFAULT '',
      photo_source TEXT DEFAULT '',
      photo_is_live_camera INTEGER DEFAULT 0,
      photo_captured_at DATETIME,
      photo_lat REAL,
      photo_lng REAL,
      photo_accuracy_m REAL,
      photo_watermark_text TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', -- pending|verified|rejected
      client_report_id TEXT,
      verified_by TEXT DEFAULT '',
      verified_at DATETIME,
      verification_note TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_report_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_stock_reports_status
      ON tech_stock_reports(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_tech_stock_reports_ticket
      ON tech_stock_reports(ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tech_stock_reports_tech
      ON tech_stock_reports(technician_id, created_at);

    CREATE TABLE IF NOT EXISTS tech_stock_report_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER NOT NULL REFERENCES tech_stock_reports(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
      stock_id INTEGER REFERENCES inventory_stock(id) ON DELETE SET NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit TEXT DEFAULT 'pcs',
      note TEXT DEFAULT '',
      client_item_id TEXT,
      already_deducted INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_stock_report_items_report
      ON tech_stock_report_items(report_id);

    CREATE TABLE IF NOT EXISTS tech_stock_report_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_item_id INTEGER NOT NULL REFERENCES tech_stock_report_items(id) ON DELETE CASCADE,
      stock_id INTEGER REFERENCES inventory_stock(id) ON DELETE SET NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      was_serial INTEGER DEFAULT 0,
      source_status TEXT DEFAULT 'available',
      source_technician_id INTEGER,
      restored_at DATETIME,
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_stock_alloc_item
      ON tech_stock_report_allocations(report_item_id);
  `);
  addColumnIfMissing(db, 'tickets', 'stock_usage_status', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'tickets', 'stock_report_id', 'INTEGER');
  addColumnIfMissing(db, 'tech_ticket_materials', 'report_id', 'INTEGER');
  addColumnIfMissing(db, 'tech_ticket_materials', 'verification_status', "TEXT DEFAULT 'pending'");
  addColumnIfMissing(db, 'inventory_logs', 'ticket_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'technician_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'client_ref', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'inventory_logs', 'stock_report_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_stock', 'holder_technician_id', 'INTEGER');
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'source_status', "TEXT DEFAULT 'available'");
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'source_technician_id', 'INTEGER');
  // Audit37 #1: keadaan baris stok PERSIS sesudah alokasi ini
  // memotong (status/holder/pelanggan). Penolakan hanya boleh
  // mengembalikan bila keadaan sekarang masih persis itu;
  // berubah = unrestored perlu review, bukan stok hantu.
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'post_status', 'TEXT');
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'post_holder_technician_id', 'INTEGER');
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'post_customer_id', 'INTEGER');
  // Audit38 #7: serial asal alokasi dicatat persis; restore
  // hanya bila serial baris stok masih sama.
  addColumnIfMissing(db, 'tech_stock_report_allocations', 'serial_number', 'TEXT');
  addColumnIfMissing(db, 'tech_stock_reports', 'no_material_reason', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_source', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_is_live_camera', 'INTEGER DEFAULT 0');
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_captured_at', 'DATETIME');
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_lat', 'REAL');
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_lng', 'REAL');
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_accuracy_m', 'REAL');
  addColumnIfMissing(db, 'tech_stock_reports', 'photo_watermark_text', "TEXT DEFAULT ''");
  // v194 sesudah tabel laporan ada: task_category/barang lama/biaya.
  try { require('./gudangV194Service').ensureGudangV194Schema(db); } catch (_) {}
}

function parsePhotoDateTime(value) {
  const raw = cleanText(value, 80);
  if (!raw) return '';
  // Selalu simpan WIB (Asia/Jakarta) apa pun TZ proses server.
  // Offset/Z = instant sebenarnya; tanpa offset dianggap sudah WIB.
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return '';
  const y=+m[1], mo=+m[2], d=+m[3], h=+m[4], mi=+m[5], sec=+(m[6]||0), offset=m[7];
  const probe = new Date(Date.UTC(y, mo-1, d, h, mi, sec));
  if (probe.getUTCFullYear()!==y || probe.getUTCMonth()!==mo-1 || probe.getUTCDate()!==d ||
      h>23 || mi>59 || sec>59) return '';
  let ms;
  if (!offset) ms = Date.UTC(y, mo-1, d, h-7, mi, sec);
  else if (/^z$/i.test(offset)) ms = probe.getTime();
  else {
    const om = offset.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!om || +om[2]>14 || +om[3]>59) return '';
    ms = probe.getTime() - (om[1]==='-'?-1:1) * ((+om[2])*60 + (+om[3])) * 60000;
  }
  const wib = new Date(ms + 7*3600000);
  const pad = n => String(n).padStart(2,'0');
  return `${wib.getUTCFullYear()}-${pad(wib.getUTCMonth()+1)}-${pad(wib.getUTCDate())} ${pad(wib.getUTCHours())}:${pad(wib.getUTCMinutes())}:${pad(wib.getUTCSeconds())}`;
}
function wibTextToMs(text) {
  const m = String(text||'').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  return m ? Date.UTC(+m[1],+m[2]-1,+m[3],+m[4]-7,+m[5],+m[6]) : NaN;
}
function reservedQty(db, technicianId, itemId, stockId = null) {
  if (!tableExists(db, 'tech_stock_transfers')) return 0;
  const col = stockId ? 'ti.stock_id' : 'ti.item_id';
  const val = stockId || itemId;
  return Number(db.prepare(`
    SELECT COALESCE(SUM(ti.quantity),0) AS s FROM tech_stock_transfers t
    JOIN tech_stock_transfer_items ti ON ti.transfer_id = t.id
    WHERE t.from_technician_id = ? AND ${col} = ? AND ${normStatusSql43('t.status')} = 'pending'
  `).get(technicianId, val)?.s || 0);
}
function photoNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function truthy(value) {
  return value === true || value === 1 || ['true', '1', 'yes', 'ya'].includes(String(value || '').trim().toLowerCase());
}
/**
 * Bukti foto barang/pekerjaan wajib kamera langsung + cap waktu + GPS.
 * Metadata boleh nested (stockPhotoMeta/photoMeta) atau flat; server
 * menormalkan dan menyimpannya agar admin bisa memeriksa tanpa membuka
 * EXIF. Watermark pada piksel dibuat aplikasi kamera; teks cap yang
 * sama disimpan di sini untuk audit.
 */
function normalizePhotoMeta(input = {}) {
  let meta = input.stockPhotoMeta ?? input.stock_photo_meta ?? input.photoMeta ??
    input.photo_meta ?? input.afterPhotoMeta ?? input.after_photo_meta ?? null;
  if (typeof meta === 'string' && meta.trim()) {
    try { meta = JSON.parse(meta); } catch (_) { fail(400, 'Metadata foto stok harus JSON valid.'); }
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
  const get = (...keys) => {
    for (const key of keys) {
      if (meta[key] !== undefined && meta[key] !== null && meta[key] !== '') return meta[key];
      if (input[key] !== undefined && input[key] !== null && input[key] !== '') return input[key];
    }
    return undefined;
  };
  const source = cleanText(get('photoSource', 'photo_source', 'source'), 40).toLowerCase();
  const live = truthy(get('isLiveCamera', 'liveCamera', 'is_live_camera', 'photoIsLiveCamera'));
  if (source === 'gallery' || source === 'galeri') {
    fail(400, 'Foto barang wajib dari kamera langsung, bukan galeri.');
  }
  if (!['camera', 'kamera'].includes(source) && !live) {
    fail(400, 'Foto barang wajib kamera langsung (source=camera, isLiveCamera=true).');
  }
  const capturedAt = parsePhotoDateTime(get(
    'photoCapturedAt', 'photo_captured_at', 'capturedAt', 'captured_at', 'takenAt', 'taken_at'
  ));
  if (!capturedAt) fail(400, 'Foto barang wajib cap waktu pengambilan (capturedAt).');
  const capturedMs = wibTextToMs(capturedAt);
  const now = new Date();
  // Jam perangkat offline boleh sedikit beda; foto lama tetap ditolak.
  if (capturedMs > now.getTime() + 10 * 60 * 1000) {
    fail(400, 'Cap waktu foto barang berada di masa depan, periksa jam perangkat.');
  }
  if (capturedMs < now.getTime() - 30 * 24 * 60 * 60 * 1000) {
    fail(400, 'Cap waktu foto barang lebih dari 30 hari lalu, ambil foto baru.');
  }
  const lat = photoNumber(get('photoLat', 'photo_lat', 'lat', 'latitude', 'gps_lat'));
  const lng = photoNumber(get('photoLng', 'photo_lng', 'lng', 'longitude', 'gps_lng'));
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180 ||
      (lat === 0 && lng === 0)) {
    fail(400, 'Foto barang wajib GPS valid (lat/lng) saat foto diambil.');
  }
  const accuracy = photoNumber(get('photoAccuracyM', 'photo_accuracy_m', 'accuracy', 'accuracyM', 'accuracy_m'));
  if (accuracy !== null && (accuracy < 0 || accuracy > 100000)) {
    fail(400, 'Akurasi GPS foto barang tidak valid.');
  }
  return {
    source: 'camera', isLiveCamera: 1, capturedAt, lat, lng, accuracy,
    watermarkText: cleanText(get('photoWatermarkText', 'photo_watermark_text', 'watermarkText', 'watermark_text'), 1000)
  };
}
function noMaterialReason(input = {}) {
  return cleanText(
    input.noMaterialReason ?? input.no_material_reason ?? input.stockReason ??
    input.stock_reason ?? input.reason ?? input.stockNote ?? input.stock_note ?? input.note,
    1000
  );
}

function normalizeUsageStatus(input = {}, items = []) {
  const raw = String(
    input.stockUsage ?? input.stock_usage ?? input.usageStatus ?? input.usage_status ?? ''
  ).trim().toLowerCase();
  const noMaterials = input.noMaterials === true || input.no_materials === true ||
    String(input.noMaterials ?? input.no_materials ?? '').toLowerCase() === 'true' ||
    String(input.noMaterials ?? input.no_materials ?? '') === '1';
  let status = null;
  if (['used', 'use', 'pakai', 'dipakai', 'ada', 'yes', 'true'].includes(raw)) status = 'used';
  else if (['none', 'no', 'tidak', 'tidak_pakai', 'tidak-dipakai', 'kosong'].includes(raw)) status = 'none';
  else if (raw) fail(400, 'stockUsage harus "used" (ada bahan terpakai) atau "none" (tidak pakai bahan).');
  if (noMaterials) {
    if (status === 'used') fail(400, 'Deklarasi stok bertentangan: stockUsage=used tetapi noMaterials=true.');
    status = 'none';
  }
  if (!status && Array.isArray(items) && items.length) status = 'used';
  return status;
}

function parseItems(input = {}) {
  let items = input.items || input.materials || null;
  if (!items && (input.itemId || input.item_id || input.stockId || input.stock_id ||
      input.serialNumber || input.serial_number)) items = [input];
  if (typeof items === 'string') {
    try { items = JSON.parse(items); }
    catch (_) { fail(400, 'items/materials bahan harus array JSON.'); }
  }
  if (items === null || items === undefined) return [];
  if (!Array.isArray(items)) fail(400, 'items/materials bahan harus berupa array.');
  if (items.length > 50) fail(400, 'Maksimal 50 bahan per laporan stok.');
  return items;
}

function reportItems(db, reportId) {
  return db.prepare(`
    SELECT ri.*, i.name AS item_name, i.brand AS item_brand, i.model AS item_model,
           s.serial_number
    FROM tech_stock_report_items ri
    LEFT JOIN inventory_items i ON i.id = ri.item_id
    LEFT JOIN inventory_stock s ON s.id = ri.stock_id
    WHERE ri.report_id = ?
    ORDER BY ri.id ASC
  `).all(reportId);
}
function hydrateReport(db, row, duplicate = false) {
  if (!row) return null;
  return { ...row, items: reportItems(db, row.id), duplicate: Boolean(duplicate) };
}
function getReportById(db, id) {
  ensureTechStockReportSchema(db);
  const row = db.prepare(`
    SELECT r.*, t.name AS technician_name, c.name AS customer_name,
           tk.subject AS ticket_subject, tk.status AS ticket_status
    FROM tech_stock_reports r
    LEFT JOIN technicians t ON t.id = r.technician_id
    LEFT JOIN customers c ON c.id = r.customer_id
    LEFT JOIN tickets tk ON tk.id = r.ticket_id
    WHERE r.id = ?
  `).get(asInt(id));
  return hydrateReport(db, row);
}

function availableStock(db, itemId) {
  return Number(db.prepare(
    "SELECT COALESCE(SUM(MAX(quantity,0)),0) AS s FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'"
  ).get(itemId).s || 0);
}
function holdingStock(db, technicianId, itemId) {
  return Number(db.prepare(`
    SELECT COALESCE(SUM(MAX(quantity,0)),0) AS s FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' AND holder_technician_id = ?
  `).get(itemId, technicianId).s || 0);
}

function createTechStockReport(db, input = {}) {
  ensureTechStockReportSchema(db);
  const technicianId = asInt(input.technicianId ?? input.technician_id);
  if (!technicianId) fail(400, 'technicianId wajib ada untuk laporan stok teknisi.');
  const ticketId = asInt(input.ticketId ?? input.ticket_id);
  const customerId = asInt(input.customerId ?? input.customer_id);
  let items = parseItems(input);
  // v194: kategori tugas menentukan ditanya barang atau tidak.
  const gudangPolicy = require('../utils/gudangV194Policy');
  let ticketRow = null;
  if (ticketId && tableExists(db, 'tickets')) {
    try { ticketRow = db.prepare(
      'SELECT id, customer_id, category, source FROM tickets WHERE id=?')
      .get(ticketId); } catch (_) {}
  }
  const taskCategory = gudangPolicy.normalizeTaskCategory(
    input.taskCategory ?? input.task_category ?? input.category ??
    ticketRow?.category, ticketRow);
  const stockReq = gudangPolicy.taskStockRequirement(taskCategory, ticketRow);
  let oldItems = input.oldItems ?? input.old_items ?? [];
  if (typeof oldItems === 'string' && oldItems.trim()) {
    try { oldItems = JSON.parse(oldItems); }
    catch (_) { fail(400, 'oldItems barang lama harus array JSON.'); }
  }
  if (!Array.isArray(oldItems)) fail(400, 'oldItems barang lama harus berupa array.');
  if (oldItems.length > 50) fail(400, 'Maksimal 50 barang lama per laporan.');
  let usageStatus = normalizeUsageStatus(input, items);
  if (!usageStatus && !stockReq.askStock && !items.length) {
    // Cek Jalur/Cek Gangguan tanpa stok: tidak ditanya barang.
    usageStatus = 'none';
  }
  if (!usageStatus) {
    fail(400, stockReq.message +
      ' Pilih stockUsage="used" dan isi bahan, atau stockUsage="none" (Tidak Pakai Barang) + alasan.');
  }
  if (usageStatus === 'none' && items.length) {
    fail(400, 'Deklarasi tidak pakai bahan bertentangan dengan daftar bahan yang dikirim.');
  }
  if (usageStatus === 'used' && !items.length && !input.allowExistingMaterials) {
    fail(400, 'Ada bahan terpakai wajib diisi minimal satu barang dan jumlahnya.');
  }
  const photoPath = cleanText(input.photoPath ?? input.photo_path, 1000);
  // Konfirmasi barang tanpa kamera (Imam): requirePhoto=false berarti
  // bukti checklist barang, foto/GPS kamera tidak diwajibkan.
  const noPhoto = input.requirePhoto === false;
  if (!photoPath && !noPhoto) {
    fail(400, 'Foto barang/pekerjaan wajib dikirim untuk laporan stok.');
  }
  const photoMeta = noPhoto && !photoPath
    ? { source: 'konfirmasi_barang', isLiveCamera: 0, capturedAt: null, lat: null, lng: null, accuracy: null, watermarkText: '' }
    : normalizePhotoMeta(input);
  let reason = usageStatus === 'none' ? noMaterialReason(input) : '';
  if (usageStatus === 'none' && !stockReq.askStock && reason.length < 10) {
    reason = 'Kategori ' + stockReq.label + ' tanpa stok, barang tidak ditanyakan.';
  }
  if (usageStatus === 'none' && reason.length < 10) {
    fail(400, 'Tidak pakai bahan wajib alasan jelas minimal 10 karakter (contoh: hanya setting ulang modem, tidak ada barang diganti).');
  }
  const note = usageStatus === 'none'
    ? reason
    : cleanText(input.note ?? input.purpose ?? input.reason, 1000);
  if (input.requireNote && note.length < 3) {
    fail(400, 'Keperluan/penggunaan stok wajib diisi.');
  }
  let clientReportId = cleanText(input.clientReportId ?? input.client_report_id, 200) || null;
  const source = cleanText(input.source || 'standalone', 60) || 'standalone';
  const technicianName = cleanText(input.technicianName, 200) || 'Teknisi';
  const customerName = cleanText(input.customerName, 200);

  // Laporan yang sudah ditolak admin adalah terminal. Kiriman ulang dengan
  // ID klien yang sama dianggap laporan koreksi baru (bukan duplikat),
  // dengan ID turunan deterministik agar retry koreksi tetap idempotent.
  if (clientReportId) {
    let prior = db.prepare(
      'SELECT * FROM tech_stock_reports WHERE technician_id = ? AND client_report_id = ?'
    ).get(technicianId, clientReportId);
    while (prior && normStatus43(prior.status) === 'rejected') {
      const suffix = `-retry-${prior.id}`;
      clientReportId = (clientReportId + suffix).slice(0, 200);
      items = items.map(raw => {
        const cid = cleanText(raw.clientItemId ?? raw.client_item_id, 200);
        return cid ? { ...raw, clientItemId: (cid + suffix).slice(0, 200) } : raw;
      });
      prior = db.prepare(
        'SELECT * FROM tech_stock_reports WHERE technician_id = ? AND client_report_id = ?'
      ).get(technicianId, clientReportId);
    }
  }

  const run = db.transaction(() => {
    if (clientReportId) {
      const existing = db.prepare(
        'SELECT * FROM tech_stock_reports WHERE technician_id = ? AND client_report_id = ?'
      ).get(technicianId, clientReportId);
      if (existing) {
        if (Number(existing.ticket_id || 0) !== Number(ticketId || 0) ||
            Number(existing.customer_id || 0) !== Number(customerId || 0) ||
            normStatus43(existing.usage_status) !== usageStatus) {
          fail(409, 'clientReportId laporan stok sudah dipakai untuk laporan lain.');
        }
        // Audit 32 #8: ID sama isi beda (catatan/sumber/barang/
        // jumlah) = 409, bukan duplikat sukses.
        const normItem = (itemId, stockId, serial, qty) => ({
          itemId: itemId || null, stockId: stockId || null,
          serial: serial || '', quantity: qty });
        const storedItems = reportItems(db, existing.id)
          .map((i) => normItem(Number(i.item_id) || null,
            Number(i.stock_id) || null,
            cleanText(i.serial_number, 200), Number(i.quantity)))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        const incomingItems = items.map((raw) => normItem(
          asInt(raw.itemId ?? raw.item_id),
          asInt(raw.stockId ?? raw.stock_id),
          cleanText(raw.serialNumber ?? raw.serial_number, 200),
          (raw.rolls !== undefined || raw.meters !== undefined)
            ? (asInt(raw.rolls) || 0) * 1000 + (asInt(raw.meters) || 0)
            : String(raw.unitInput ?? raw.unit_input ?? '').toLowerCase() === 'roll'
              ? (asInt(raw.quantity ?? raw.qty ?? 1) || 0) * 1000
              : asInt(raw.quantity ?? raw.qty ?? 1)))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        for (const inc of incomingItems) {
          const hit = storedItems.find((x) =>
            (inc.stockId && x.stockId === inc.stockId) ||
            (inc.serial && x.serial === inc.serial) ||
            // Kiriman tanpa stock/serial: stock_id tersimpan
            // adalah hasil alokasi server, bukan isi kiriman.
            (!inc.stockId && !inc.serial && inc.itemId &&
             x.itemId === inc.itemId && x.quantity === inc.quantity));
          if (hit) {
            if (!inc.itemId) inc.itemId = hit.itemId;
            if (!inc.stockId) inc.stockId = hit.stockId;
            if (!inc.serial) inc.serial = hit.serial;
          }
        }
        // Bahan lama yang dikaitkan sesudah laporan dibuat
        // (allowExistingMaterials, items kosong) bukan isi beda.
        const effectiveIncoming = input.allowExistingMaterials &&
          !incomingItems.length ? storedItems : incomingItems;
        const { payloadFingerprint } = require('../utils/techAudit32Guard');
        if (payloadFingerprint({ note: existing.note || '',
              source: existing.source || '', items: storedItems }) !==
            payloadFingerprint({ note, source, items: effectiveIncoming })) {
          fail(409, 'clientReportId laporan stok sudah dipakai untuk laporan dengan isi berbeda. Muat ulang data lalu kirim dengan ID baru bila ini laporan lain.');
        }
        return hydrateReport(db, existing, true);
      }
    }

    // Kiriman lama yang hanya punya clientItemId: jangan potong stok dua kali.
    const clientItemIds = items
      .map(raw => cleanText(raw.clientItemId ?? raw.client_item_id, 200))
      .filter(Boolean);
    if (clientItemIds.length && clientItemIds.length === items.length) {
      const placeholders = clientItemIds.map(() => '?').join(',');
      const prior = db.prepare(`
        SELECT ri.report_id, COUNT(*) AS c
        FROM tech_stock_report_items ri
        WHERE ri.technician_id = ? AND ri.client_item_id IN (${placeholders})
        GROUP BY ri.report_id ORDER BY ri.report_id ASC
      `).all(technicianId, ...clientItemIds);
      if (prior.length === 1 && Number(prior[0].c) === items.length) {
        const existing = db.prepare('SELECT * FROM tech_stock_reports WHERE id = ?').get(prior[0].report_id);
        if (existing && Number(existing.ticket_id || 0) === Number(ticketId || 0)) {
          return hydrateReport(db, existing, true);
        }
      }
      if (prior.length) {
        const priorReports = prior.map(row => db.prepare('SELECT * FROM tech_stock_reports WHERE id = ?').get(row.report_id));
        if (priorReports.every(r => r && normStatus43(r.status) === 'rejected')) {
          const suffix = `-retry-${Math.max(...priorReports.map(r => r.id))}`;
          items = items.map(raw => {
            const cid = cleanText(raw.clientItemId ?? raw.client_item_id, 200);
            return cid ? { ...raw, clientItemId: (cid + suffix).slice(0, 200) } : raw;
          });
        } else {
          fail(409, 'clientItemId bahan sudah pernah dilaporkan; muat ulang data stok sebelum mengirim lagi.');
        }
      }
    }

    // Audit35 integrasi: pemakaian barang nyata ditolak selama
    // maintenance restore (stok berkurang = aset; laporan hilang
    // sesudah restore membuat stok kembali padahal barang
    // terpakai). Deklarasi tanpa bahan (items kosong) dan
    // duplikat laporan lama di atas TIDAK diblokir.
    if (items.length) {
      try {
        require('./moneyAudit34Service')
          .assertNotMaintenance(db, 'laporan pemakaian stok teknisi');
      } catch (maintErr) { fail(503, maintErr.message); }
    }
    const info = db.prepare(`
      INSERT INTO tech_stock_reports
        (technician_id, ticket_id, customer_id, usage_status, source, note,
         no_material_reason, photo_path, photo_source, photo_is_live_camera,
         photo_captured_at, photo_lat, photo_lng, photo_accuracy_m,
         photo_watermark_text, status, client_report_id, task_category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(technicianId, ticketId, customerId, usageStatus, source, note, reason,
      photoPath, photoMeta.source, photoMeta.isLiveCamera, photoMeta.capturedAt,
      photoMeta.lat, photoMeta.lng, photoMeta.accuracy,
      // Audit36 #11: kurung presedensi; dulu
      // (watermark || capturedAt) ? generated : ... selalu
      // menimpa watermark kiriman aplikasi dengan teks buatan.
      photoMeta.watermarkText ||
        (photoMeta.capturedAt ? `${technicianName} • ${customerName || 'Pekerjaan lapangan'} • ${photoMeta.capturedAt} • ${photoMeta.lat},${photoMeta.lng}` : 'Konfirmasi barang tanpa kamera'),
      clientReportId, taskCategory);
    const reportId = Number(info.lastInsertRowid);
    const results = [];

    for (const raw of items) {
      const itemIdInput = asInt(raw.itemId ?? raw.item_id);
      const stockIdInput = asInt(raw.stockId ?? raw.stock_id);
      const serial = cleanText(raw.serialNumber ?? raw.serial_number, 200);
      let qty = asInt(raw.quantity ?? raw.qty ?? 1);
      const clientItemId = cleanText(raw.clientItemId ?? raw.client_item_id, 200) || null;
      if (!itemIdInput && !stockIdInput && !serial) {
        fail(400, 'Setiap bahan wajib itemId/stockId/serialNumber.');
      }
      const hasMeterInput = raw.rolls !== undefined || raw.meters !== undefined ||
        raw.unitInput || raw.unit_input;
      if (!hasMeterInput && (!qty || qty < 1 || qty > 1000000)) {
        fail(400, 'Jumlah bahan tidak valid.');
      }

      let stock = null;
      if (stockIdInput) stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockIdInput);
      else if (serial) {
        // Audit41 #4: serial legacy berspasi di DB tetap
        // ditemukan; serial sama di >1 baris = ambigu, tidak
        // ditebak baris pertama.
        const serialRows = db.prepare(
          `SELECT * FROM inventory_stock
            WHERE UPPER(TRIM(COALESCE(serial_number, ''))) = ?
            ORDER BY id ASC`).all(serial.toUpperCase());
        if (serialRows.length > 1) {
          fail(409, `Serial ${serial} tercatat di ${serialRows.length} baris stok (data ganda); laporan ditolak agar unit yang salah tidak terpotong. Periksa stok Admin dulu.`);
        }
        stock = serialRows[0] || null;
      }
      if ((stockIdInput || serial) && !stock) fail(404, 'Unit stok bahan tidak ditemukan.');
      if (stock && serial &&
          String(stock.serial_number || '').trim().toUpperCase() !==
            serial.toUpperCase()) {
        fail(400, 'stockId dan serialNumber tidak menunjuk unit yang sama.');
      }
      const itemId = itemIdInput || stock.item_id;
      const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId);
      if (!item) fail(404, 'Barang inventory tidak ditemukan.');
      // Dropcore: teknisi input roll/meter, stok berkurang per meter.
      if (gudangPolicy.isMeteredItem(item) && hasMeterInput && !serial) {
        const conv = gudangPolicy.quantityToMeters(raw, item);
        if (!conv.ok) fail(400, conv.message);
        qty = conv.meters;
      }
      if (!qty || qty < 1 || qty > 1000000) fail(400, 'Jumlah bahan tidak valid.');
      if (stock && Number(stock.item_id) !== Number(itemId)) {
        fail(400, 'Unit stok tidak cocok dengan barang.');
      }
      const gudangBefore = availableStock(db, itemId);
      const holdingBefore = holdingStock(db, technicianId, itemId);
      const allocations = [];
      let usedStockId = stock ? stock.id : null;
      let fromHolding = 0;
      let fromGudang = 0;
      const debitBatch = (row, amount) => {
        const exhausted = !(Number(row.quantity) > amount);
        if (!exhausted) {
          db.prepare('UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
            .run(amount, row.id);
        } else {
          db.prepare(`
            UPDATE inventory_stock
            SET quantity = 0, status = 'out', holder_technician_id = NULL,
                assigned_to_customer_id = ?, updated_at = (NOW_LOCAL())
            WHERE id = ?
          `).run(customerId, row.id);
        }
        allocations.push({
          stockId: row.id, quantity: amount, wasSerial: 0,
          unitPrice: Number(row.price || item.purchase_price || 0),
          sourceStatus: row.status,
          sourceTechnicianId: String(row.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician' ? technicianId : null,
          // Keadaan persis sesudah potongan ini (Audit37 #1).
          postStatus: exhausted ? 'out' : row.status,
          postHolderTechnicianId: exhausted
            ? null : (row.holder_technician_id ?? null),
          postCustomerId: exhausted
            ? (customerId ?? null)
            : (row.assigned_to_customer_id ?? null)
        });
        if (String(row.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician') fromHolding += amount;
        else fromGudang += amount;
      };
      if (stock) {
        const ownHolding = String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician' &&
          Number(stock.holder_technician_id || 0) === technicianId;
        if (String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== 'available' && !ownHolding) {
          fail(409, String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician'
            ? `Unit stok ${item.name} sedang dibawa teknisi lain, tidak bisa dilaporkan teknisi ini.`
            : `Unit stok ${item.name} statusnya ${stock.status}, tidak tersedia.`);
        }
        if (ownHolding) {
          const reserved = Math.max(reservedQty(db, technicianId, itemId),
            reservedQty(db, technicianId, itemId, stock.id));
          if (holdingBefore - reserved < qty ||
              Number(stock.quantity) - reservedQty(db, technicianId, itemId, stock.id) < qty) {
            fail(409, `Stok bawaan bebas ${item.name} tidak cukup (${reserved} dicadangkan serah terima pending), tidak bisa dipakai dulu.`);
          }
        }
        // Audit41 #4: serial whitespace = batch non-serial.
        // Serial nyata pada baris qty>1 (legacy rusak) gagal
        // jujur: menandai assigned akan mengunci qty>1 unit
        // sebagai satu serial / stok hantu.
        if (String(stock.serial_number || '').trim()) {
          if (qty !== 1) fail(400, 'Barang berserial hanya bisa dipakai 1 unit per serial.');
          if (Number(stock.quantity) !== 1) {
            fail(409, `Baris stok berserial ${item.name} jumlahnya ${stock.quantity} (satu serial wajib 1 unit); laporan ditolak, stok tidak diubah. Periksa/pecah baris stok Admin dulu.`);
          }
          db.prepare(`
            UPDATE inventory_stock
            SET status = 'assigned', holder_technician_id = NULL,
                assigned_to_customer_id = ?, updated_at = (NOW_LOCAL())
            WHERE id = ?
          `).run(customerId, stock.id);
          allocations.push({
            stockId: stock.id, quantity: 1, wasSerial: 1,
            unitPrice: Number(stock.price || item.purchase_price || 0),
            serialNumber: String(stock.serial_number || '').trim(),
            sourceStatus: stock.status,
            sourceTechnicianId: ownHolding ? technicianId : null,
            postStatus: 'assigned',
            postHolderTechnicianId: null,
            postCustomerId: customerId ?? null
          });
          if (ownHolding) fromHolding += 1; else fromGudang += 1;
        } else if (Number(stock.quantity) >= qty) {
          debitBatch(stock, qty);
        } else {
          fail(409, `Batch stok ini hanya ${stock.quantity}, tidak cukup untuk ${qty}.`);
        }
      } else {
        // Bawaan teknisi dulu, baru gudang: barang yang sudah diserahkan
        // ke teknisi tidak boleh terpotong dua kali dari gudang.
        const batches = db.prepare(`
          SELECT * FROM inventory_stock
          WHERE item_id = ?
            AND (REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'
              OR (REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' AND holder_technician_id = ?))
            AND (serial_number IS NULL OR TRIM(serial_number) = '')
          ORDER BY CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' THEN 0 ELSE 1 END,
                   created_at ASC, id ASC
        `).all(itemId, technicianId);
        const reservedHolding = reservedQty(db, technicianId, itemId);
        const fifoAvailable = batches.reduce((sum, b) => sum +
          (String(b.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician' ? 0 : Number(b.quantity || 0)), 0) +
          Math.max(0, holdingBefore - reservedHolding);
        if (fifoAvailable < qty) {
          fail(409,
            `Stok ${item.name} tidak cukup: bawaan Anda ${holdingBefore}, ` +
            `gudang ${gudangBefore} ${item.unit || 'pcs'} (tanpa serial ${fifoAvailable}), diminta ${qty}. ` +
            'Pilih serialNumber untuk unit berserial.');
        }
        let need = qty;
        let holdingLeft = Math.max(0, holdingBefore - reservedHolding);
        for (const batch of batches) {
          if (need <= 0) break;
          const batchFree = String(batch.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician'
            ? Math.min(Number(batch.quantity || 0), holdingLeft)
            : Number(batch.quantity || 0);
          const take = Math.min(batchFree, need);
          if (String(batch.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician') holdingLeft -= take;
          if (take <= 0) continue;
          if (!usedStockId) usedStockId = batch.id;
          debitBatch(batch, take);
          need -= take;
        }
      }

      const itemNote = cleanText(raw.note, 500);
      const totalCost = allocations.reduce(
        (sum, a) => sum + Number(a.quantity || 0) * Number(a.unitPrice || 0), 0);
      const unitPrice = qty > 0 ? Math.floor(totalCost / qty) : 0;
      const reportItem = db.prepare(`
        INSERT INTO tech_stock_report_items
          (report_id, technician_id, item_id, stock_id, quantity, unit, note, client_item_id, unit_price, total_cost)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(reportId, technicianId, itemId, usedStockId, qty,
        gudangPolicy.isMeteredItem(item) ? 'meter' : (item.unit || 'pcs'),
        itemNote, clientItemId, unitPrice, totalCost);
      const reportItemId = Number(reportItem.lastInsertRowid);
      const insertAllocation = db.prepare(`
        INSERT INTO tech_stock_report_allocations
          (report_item_id, stock_id, quantity, was_serial, source_status,
           source_technician_id, post_status, post_holder_technician_id,
           post_customer_id, serial_number)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      allocations.forEach(a => insertAllocation.run(
        reportItemId, a.stockId, a.quantity, a.wasSerial,
        a.sourceStatus || 'available', a.sourceTechnicianId || null,
        a.postStatus || null, a.postHolderTechnicianId ?? null,
        a.postCustomerId ?? null, a.serialNumber || null));

      let materialId = null;
      if (ticketId && tableExists(db, 'tech_ticket_materials')) {
        const material = db.prepare(`
          INSERT INTO tech_ticket_materials
            (ticket_id, technician_id, item_id, stock_id, quantity, unit, note,
             client_item_id, report_id, verification_status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        `).run(ticketId, technicianId, itemId, usedStockId, qty, item.unit || 'pcs',
          itemNote, clientItemId, reportId);
        materialId = Number(material.lastInsertRowid);
      }

      const remaining = availableStock(db, itemId);
      const remainingHolding = holdingStock(db, technicianId, itemId);
      const reference = ticketId ? `TIKET-${ticketId}` : `STOK-TEKNISI-${reportId}`;
      db.prepare(`
        INSERT INTO inventory_logs
          (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
           reference_no, note, ticket_id, technician_id, client_ref, stock_report_id)
        VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        itemId, usedStockId, -qty, remaining, technicianName,
        customerName ? `Pelanggan: ${customerName}` : (ticketId ? 'Tiket lapangan' : 'Penggunaan lapangan'),
        reference,
        itemNote || note || `Laporan stok teknisi #${reportId}: ${item.name}`,
        ticketId, technicianId,
        clientItemId ? `tech-material:${technicianId}:${clientItemId}` : `tech-stock-report:${reportId}:item:${reportItemId}`,
        reportId
      );
      results.push({
        id: reportItemId,
        material_id: materialId,
        report_id: reportId,
        ticket_id: ticketId,
        item_id: itemId,
        item_name: item.name,
        stock_id: usedStockId,
        quantity: qty,
        unit: gudangPolicy.isMeteredItem(item) ? 'meter' : (item.unit || 'pcs'),
        display: gudangPolicy.isMeteredItem(item)
          ? gudangPolicy.metersDisplay(remaining + remainingHolding, item.roll_meters).label
          : null,
        remaining_stock: remaining,
        remaining_holding: remainingHolding,
        remaining_total: remaining + remainingHolding,
        from_holding: fromHolding,
        from_gudang: fromGudang,
        duplicate: false
      });
    }

    // Barang lama: kembali gudang / rusak / ditinggal pelanggan,
    // satu transaksi dengan laporan. Penolakan admin membaliknya
    // tepat sekali (old_item_reversed_at).
    const oldResults = [];
    for (const rawOld of oldItems) {
      if (!rawOld || typeof rawOld !== 'object' || Array.isArray(rawOld)) {
        fail(400, 'Baris barang lama tidak valid.');
      }
      const disposition = gudangPolicy.normalizeOldItemDisposition(
        rawOld.disposition ?? rawOld.oldItemDisposition ??
        rawOld.old_item_disposition);
      if (!disposition) {
        fail(400, 'Nasib barang lama wajib dipilih: kembali ke gudang, rusak, atau ditinggal di pelanggan.');
      }
      if (disposition === 'left_customer' && !customerId) {
        fail(400, 'Barang lama ditinggal di pelanggan wajib pelanggan tugas.');
      }
      const oldSerial = cleanText(rawOld.serialNumber ?? rawOld.serial_number, 200);
      let oldStock = null;
      if (oldSerial) {
        oldStock = db.prepare(
          'SELECT * FROM inventory_stock WHERE UPPER(TRIM(COALESCE(serial_number,\'\'))) = ?')
          .get(oldSerial.toUpperCase());
      } else if (asInt(rawOld.stockId ?? rawOld.stock_id)) {
        oldStock = db.prepare('SELECT * FROM inventory_stock WHERE id=?')
          .get(asInt(rawOld.stockId ?? rawOld.stock_id));
      }
      const oldItemId = asInt(rawOld.itemId ?? rawOld.item_id) ||
        (oldStock ? oldStock.item_id : null);
      if (!oldItemId) fail(400, 'Barang lama wajib itemId/stockId/serialNumber.');
      const oldItem = db.prepare('SELECT * FROM inventory_items WHERE id=?')
        .get(oldItemId);
      if (!oldItem) fail(404, 'Barang lama tidak ditemukan di gudang.');
      if (oldStock && Number(oldStock.item_id) !== Number(oldItemId)) {
        fail(400, 'Unit barang lama tidak cocok dengan barangnya.');
      }
      let oldQty = asInt(rawOld.quantity ?? rawOld.qty ?? 1);
      if (gudangPolicy.isMeteredItem(oldItem) &&
          (rawOld.rolls !== undefined || rawOld.meters !== undefined ||
           rawOld.unitInput || rawOld.unit_input) && !oldSerial) {
        const conv = gudangPolicy.quantityToMeters(rawOld, oldItem);
        if (!conv.ok) fail(400, conv.message);
        oldQty = conv.meters;
      }
      if (oldSerial) oldQty = 1;
      if (!oldQty || oldQty < 1) fail(400, 'Jumlah barang lama tidak valid.');
      const prevStatus = oldStock ? String(oldStock.status || '') : '';
      const prevCustomer = oldStock ? (oldStock.assigned_to_customer_id ?? null) : null;
      const targetStatus = disposition === 'broken' ? 'broken'
        : disposition === 'left_customer' ? 'assigned' : 'available';
      let oldStockId;
      if (oldStock) {
        if (normStatus43(oldStock.status) === 'available' &&
            disposition === 'return_warehouse') {
          fail(409, 'Barang lama ini sudah ada di gudang, tidak bisa dikembalikan dua kali.');
        }
        db.prepare(`UPDATE inventory_stock SET status=?, condition=?,
          assigned_to_customer_id=?, holder_technician_id=NULL, location=?,
          quantity=CASE WHEN TRIM(COALESCE(serial_number,'')) != '' THEN 1 ELSE quantity END,
          updated_at=(NOW_LOCAL()) WHERE id=?`)
          .run(targetStatus,
            disposition === 'broken' ? 'broken' : (oldStock.condition || 'used'),
            disposition === 'left_customer' ? customerId : null,
            disposition === 'left_customer' ? 'Di pelanggan'
              : disposition === 'broken' ? 'Gudang Rusak' : 'Gudang Utama',
            oldStock.id);
        oldStockId = oldStock.id;
        if (!oldSerial && disposition !== 'left_customer') {
          // Batch non-serial existing: jumlah kembali ditambahkan.
          if (normStatus43(prevStatus) !== targetStatus) {
            // Baris asal berpindah status; buat baris tujuan terpisah
            // agar jumlah asal tidak tertimpa.
            const insOld = db.prepare(`INSERT INTO inventory_stock
              (item_id, serial_number, quantity, condition, location, status, note)
              VALUES (?, NULL, ?, ?, ?, ?, ?)`)
              .run(oldItemId, oldQty,
                disposition === 'broken' ? 'broken' : 'used',
                disposition === 'broken' ? 'Gudang Rusak' : 'Gudang Utama',
                targetStatus, cleanText(rawOld.note, 500) || 'Barang lama laporan stok');
            oldStockId = Number(insOld.lastInsertRowid);
            db.prepare(`UPDATE inventory_stock SET status=?, assigned_to_customer_id=?,
              updated_at=(NOW_LOCAL()) WHERE id=?`)
              .run(prevStatus, prevCustomer, oldStock.id);
          } else {
            db.prepare('UPDATE inventory_stock SET quantity=quantity+? WHERE id=?')
              .run(oldQty, oldStock.id);
          }
        }
      } else {
        const insOld = db.prepare(`INSERT INTO inventory_stock
          (item_id, serial_number, quantity, condition, location, status,
           assigned_to_customer_id, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(oldItemId, oldSerial || null, oldQty,
            disposition === 'broken' ? 'broken' : 'used',
            disposition === 'left_customer' ? 'Di pelanggan'
              : disposition === 'broken' ? 'Gudang Rusak' : 'Gudang Utama',
            targetStatus,
            disposition === 'left_customer' ? customerId : null,
            cleanText(rawOld.note, 500) || 'Barang lama laporan stok');
        oldStockId = Number(insOld.lastInsertRowid);
      }
      const oldClientId = cleanText(
        rawOld.clientItemId ?? rawOld.client_item_id, 200) || null;
      const oldReportItem = db.prepare(`INSERT INTO tech_stock_report_items
        (report_id, technician_id, item_id, stock_id, quantity, unit, note,
         client_item_id, old_item_disposition, old_item_note,
         old_prev_status, old_prev_customer_id, unit_price, total_cost)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`)
        .run(reportId, technicianId, oldItemId, oldStockId, oldQty,
          gudangPolicy.isMeteredItem(oldItem) ? 'meter' : (oldItem.unit || 'pcs'),
          cleanText(rawOld.note, 500), oldClientId, disposition,
          cleanText(rawOld.note, 500), prevStatus, prevCustomer);
      const remainingOld = availableStock(db, oldItemId);
      db.prepare(`INSERT INTO inventory_logs
        (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
         reference_no, note, ticket_id, technician_id, client_ref,
         stock_report_id, disposition)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(oldItemId, oldStockId,
          disposition === 'broken' ? 'broken' : 'return',
          disposition === 'left_customer' ? 0 : oldQty, remainingOld,
          technicianName,
          disposition === 'left_customer'
            ? ('Pelanggan: ' + (customerName || customerId))
            : disposition === 'broken' ? 'Gudang Rusak' : 'Gudang Utama',
          ticketId ? `TIKET-${ticketId}` : `STOK-TEKNISI-${reportId}`,
          'Barang lama ' + disposition + ': ' + oldItem.name,
          ticketId, technicianId,
          `tech-stock-old:${reportId}:${Number(oldReportItem.lastInsertRowid)}`,
          reportId, disposition);
      oldResults.push({ id: Number(oldReportItem.lastInsertRowid),
        item_id: oldItemId, item_name: oldItem.name, stock_id: oldStockId,
        quantity: oldQty, disposition });
    }

    if (ticketId && tableExists(db, 'tickets')) {
      db.prepare(`
        UPDATE tickets
        SET stock_usage_status = ?, stock_report_id = ?, updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(usageStatus, reportId, ticketId);
    }
    const row = db.prepare('SELECT * FROM tech_stock_reports WHERE id = ?').get(reportId);
    return { ...hydrateReport(db, row), materials: results, oldItems: oldResults, task_category: taskCategory };
  });
  return run();
}

/**
 * Kaitkan bahan lama (sebelum fitur laporan) ke laporan penyelesaian.
 * Stoknya sudah terpotong saat bahan lama dicatat, jadi fungsi ini tidak
 * memotong stok lagi; already_deducted menandai alokasi asal tidak diketahui.
 */
function attachExistingTicketMaterials(db, reportId, ticketId, technicianId) {
  ensureTechStockReportSchema(db);
  if (!tableExists(db, 'tech_ticket_materials')) return [];
  const rows = db.prepare(`
    SELECT m.*, i.name AS item_name
    FROM tech_ticket_materials m
    LEFT JOIN inventory_items i ON i.id = m.item_id
    WHERE m.ticket_id = ? AND (m.report_id IS NULL OR m.report_id = 0)
    ORDER BY m.id ASC
  `).all(ticketId);
  const out = [];
  for (const row of rows) {
    const info = db.prepare(`
      INSERT INTO tech_stock_report_items
        (report_id, technician_id, item_id, stock_id, quantity, unit, note,
         client_item_id, already_deducted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(reportId, technicianId, row.item_id, row.stock_id, row.quantity,
      row.unit || 'pcs', row.note || '', row.client_item_id || null);
    db.prepare(`
      UPDATE tech_ticket_materials
      SET report_id = ?, verification_status = 'pending'
      WHERE id = ?
    `).run(reportId, row.id);
    out.push({ ...row, report_item_id: Number(info.lastInsertRowid), already_deducted: 1 });
  }
  return out;
}

function updateTechStockReportEvidence(db, reportId, input = {}, photoPath = '') {
  ensureTechStockReportSchema(db);
  const report = db.prepare('SELECT * FROM tech_stock_reports WHERE id = ?').get(asInt(reportId));
  if (!report) fail(404, 'Laporan stok teknisi tidak ditemukan.');
  // Audit37 #3: bukti laporan yang sudah diverifikasi/ditolak
  // beku; koreksi lewat laporan baru yang diverifikasi lagi.
  if (normStatus43(report.status) !== 'pending') {
    fail(409, 'Laporan stok sudah ' +
      (normStatus43(report.status) === 'verified' ? 'diverifikasi' : 'ditolak') +
      '; buktinya tidak bisa diubah. Kirim laporan koreksi baru.');
  }
  const meta = normalizePhotoMeta(input);
  const reason = normStatus43(report.usage_status) === 'none'
    ? noMaterialReason(input) : (report.no_material_reason || '');
  if (normStatus43(report.usage_status) === 'none' && reason.length < 10) {
    fail(400, 'Tidak pakai bahan wajib alasan jelas minimal 10 karakter.');
  }
  db.prepare(`
    UPDATE tech_stock_reports
    SET photo_path = ?, photo_source = ?, photo_is_live_camera = ?,
        photo_captured_at = ?, photo_lat = ?, photo_lng = ?,
        photo_accuracy_m = ?, photo_watermark_text = ?,
        no_material_reason = ?,
        note = CASE WHEN ${normStatusSql43('usage_status')} = 'none' THEN ? ELSE note END,
        updated_at = (NOW_LOCAL())
    WHERE id = ?
  `).run(photoPath || report.photo_path, meta.source, meta.isLiveCamera,
    meta.capturedAt, meta.lat, meta.lng, meta.accuracy, meta.watermarkText || '',
    reason, reason, report.id);
  return getReportById(db, report.id);
}

function listTechStockReports(db, options = {}) {
  ensureTechStockReportSchema(db);
  const status = normStatus43(cleanText(options.status, 30));
  const technicianId = asInt(options.technicianId ?? options.technician_id);
  const ticketId = asInt(options.ticketId ?? options.ticket_id);
  const limit = Math.min(500, Math.max(1, asInt(options.limit) || 100));
  const where = ['1=1'];
  const params = [];
  if (['pending', 'verified', 'rejected'].includes(status)) {
    where.push(`${normStatusSql43('r.status')} = ?`); params.push(status);
  }
  if (technicianId) { where.push('r.technician_id = ?'); params.push(technicianId); }
  if (ticketId) { where.push('r.ticket_id = ?'); params.push(ticketId); }
  const rows = db.prepare(`
    SELECT r.*, t.name AS technician_name, c.name AS customer_name,
           tk.subject AS ticket_subject, tk.status AS ticket_status
    FROM tech_stock_reports r
    LEFT JOIN technicians t ON t.id = r.technician_id
    LEFT JOIN customers c ON c.id = r.customer_id
    LEFT JOIN tickets tk ON tk.id = r.ticket_id
    WHERE ${where.join(' AND ')}
    ORDER BY CASE ${normStatusSql43('r.status')} WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC
    LIMIT ?
  `).all(...params, limit);
  return rows.map(row => hydrateReport(db, row));
}

function verifyTechStockReport(db, reportId, input = {}) {
  ensureTechStockReportSchema(db);
  const id = asInt(reportId);
  const decision = normStatus43(cleanText(input.decision || input.status, 30));
  if (!['verified', 'rejected', 'verify', 'reject'].includes(decision)) {
    fail(400, 'Keputusan verifikasi harus verified atau rejected.');
  }
  const finalStatus = decision.startsWith('verif') ? 'verified' : 'rejected';
  const actor = cleanText(input.actor || input.verifiedBy, 200) || 'Admin';
  const verificationNote = cleanText(input.note ?? input.verificationNote, 1000);
  if (finalStatus === 'rejected' && verificationNote.length < 3) {
    fail(400, 'Alasan penolakan laporan stok wajib diisi agar teknisi tahu koreksinya.');
  }

  const run = db.transaction(() => {
    const report = db.prepare('SELECT * FROM tech_stock_reports WHERE id = ?').get(id);
    if (!report) fail(404, 'Laporan stok teknisi tidak ditemukan.');
    // Audit38 #7: penolakan ulang laporan yang sudah ditolak
    // adalah RETRY restore alokasi yang dulu unrestored
    // (mis. dua laporan batch sama ditolak urutan salah:
    // laporan pertama unrestored, sesudah laporan kedua
    // direstore, retry pertama menemukan keadaan persis).
    // Alokasi yang sudah restored_at tidak diulang.
    const retryRestore = normStatus43(report.status) === 'rejected' &&
      finalStatus === 'rejected';
    if (normStatus43(report.status) !== 'pending' && !retryRestore) {
      fail(409, `Laporan stok sudah ${normStatus43(report.status) === 'verified' ? 'diverifikasi' : 'ditolak'} dan tidak bisa diproses ulang.`);
    }
    const items = reportItems(db, id);
    const restored = [];
    const unrestored = [];

    if (finalStatus === 'rejected') {
      // Item/alokasi diproses terbalik dari urutan potong agar
      // keadaan persis tiap alokasi ditemukan kembali.
      for (const item of [...items].reverse()) {
        // Barang lama dibalik terpisah di bawah, bukan alokasi pakai.
        if (String(item.old_item_disposition || '').trim()) continue;
        // Urutan terbalik: alokasi terakhir yang menghabiskan
        // batch dikembalikan dulu (out -> asal), baru alokasi
        // sebagian sebelumnya menemukan keadaan persisnya.
        const allocations = db.prepare(`
          SELECT * FROM tech_stock_report_allocations
          WHERE report_item_id = ? AND restored_at IS NULL
          ORDER BY id DESC
        `).all(item.id);
        if (!allocations.length) {
          const totalAlloc = db.prepare(`
            SELECT COUNT(*) AS c FROM tech_stock_report_allocations
            WHERE report_item_id = ?`).get(item.id);
          if (retryRestore && totalAlloc && Number(totalAlloc.c) > 0) {
            continue; // semua alokasi item sudah direstore
          }
          unrestored.push({
            item_id: item.item_id, item_name: item.item_name,
            quantity: item.quantity, unit: item.unit,
            reason: item.already_deducted
              ? 'bahan lama tanpa alokasi batch; sesuaikan stok manual bila memang tidak terpakai'
              : 'alokasi stok tidak ditemukan'
          });
          continue;
        }
        for (const allocation of allocations) {
          const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(allocation.stock_id);
          const unrestoredReview = (reason) => unrestored.push({
            report_item_id: item.id,
            item_id: item.item_id, item_name: item.item_name,
            stock_id: allocation.stock_id,
            quantity: allocation.quantity, unit: item.unit,
            review_required: true,
            reason: reason +
              '; tidak dikembalikan otomatis agar tidak jadi stok ' +
              'hantu, perlu review/penyesuaian manual Admin'
          });
          if (!stock) {
            unrestoredReview('batch/serial asal sudah tidak ada');
            continue;
          }
          // Audit37 #1: restore HANYA bila holder/pelanggan/
          // status sekarang persis keadaan sesudah alokasi ini
          // memotong stok. Berubah (sudah dipindah ke teknisi/
          // pelanggan lain, status lain, serial hilang) =
          // unrestored review; quantity tidak ditambah dan
          // holder/status tidak ditimpa.
          const normId = (v) =>
            (v === null || v === undefined || v === '' ||
             Number(v) === 0) ? null : Number(v);
          const backToHolding = String(allocation.source_status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'with_technician';
          const backStatus = backToHolding ? 'with_technician' : 'available';
          const backHolder = backToHolding
            ? (allocation.source_technician_id || report.technician_id) : null;
          const allocQty = Number(allocation.quantity);
          let expected = null;
          if (allocation.post_status) {
            expected = [{
              status: allocation.post_status,
              holder: normId(allocation.post_holder_technician_id),
              customer: normId(allocation.post_customer_id)
            }];
          } else if (allocation.was_serial) {
            // Alokasi lama tanpa post_*: serial hasil laporan
            // ini persis assigned ke pelanggan laporan, tanpa
            // holder.
            expected = [{ status: 'assigned', holder: null,
              customer: normId(report.customer_id) }];
          } else {
            // Alokasi lama nonserial: potongan sebagian tetap
            // di status/holder asal tanpa pelanggan, ATAU
            // batch habis menjadi out ke pelanggan laporan.
            expected = [
              { status: backStatus, holder: normId(backHolder),
                customer: null },
              { status: 'out', holder: null,
                customer: normId(report.customer_id) }
            ];
          }
          const current = {
            status: String(stock.status || ''),
            holder: normId(stock.holder_technician_id),
            customer: normId(stock.assigned_to_customer_id)
          };
          const exact = expected.some((e) =>
            e.status === current.status &&
            e.holder === current.holder &&
            e.customer === current.customer);
          const serialNow = String(stock.serial_number || '').trim();
          const serialOrigin = String(
            allocation.serial_number || '').trim();
          const shapeOk = Number(stock.item_id) === Number(item.item_id) &&
            Number.isInteger(allocQty) && allocQty > 0 &&
            (allocation.was_serial
              // Audit38 #7: serial asal wajib sama persis
              // (tidak peka huruf); alokasi lama tanpa serial
              // asal tercatat gagal tertutup review.
              ? (allocQty === 1 && serialOrigin !== '' &&
                 serialNow.toUpperCase() ===
                   serialOrigin.toUpperCase() &&
                 Number(stock.quantity) === 1)
              : serialNow === '');
          if (!exact || !shapeOk) {
            unrestoredReview(
              `keadaan stok berubah sesudah laporan ` +
              `(status ${current.status || '-'}, holder ` +
              `${current.holder ?? '-'}, pelanggan ` +
              `${current.customer ?? '-'})`);
            continue;
          }
          // Update kondisional persis keadaan yang dicek:
          // kalah balapan = unrestored, bukan timpa paksa.
          let info;
          if (allocation.was_serial) {
            info = db.prepare(`
              UPDATE inventory_stock
              SET status = ?, holder_technician_id = ?,
                  assigned_to_customer_id = NULL, updated_at = (NOW_LOCAL())
              WHERE id = ? AND status = ?
                AND holder_technician_id IS ?
                AND assigned_to_customer_id IS ?
                AND UPPER(TRIM(COALESCE(serial_number, ''))) = ?
            `).run(backStatus, backHolder, stock.id, current.status,
              current.holder, current.customer,
              serialOrigin.toUpperCase());
          } else {
            info = db.prepare(`
              UPDATE inventory_stock
              SET quantity = quantity + ?, status = ?, holder_technician_id = ?,
                  assigned_to_customer_id = NULL, updated_at = (NOW_LOCAL())
              WHERE id = ? AND status = ?
                AND holder_technician_id IS ?
                AND assigned_to_customer_id IS ?
            `).run(allocQty, backStatus, backHolder, stock.id,
              current.status, current.holder, current.customer);
          }
          if (!info.changes) {
            unrestoredReview('keadaan stok berubah saat penolakan diproses');
            continue;
          }
          db.prepare('UPDATE tech_stock_report_allocations SET restored_at = (NOW_LOCAL()) WHERE id = ?')
            .run(allocation.id);
          restored.push({
            report_item_id: item.id,
            item_id: item.item_id, item_name: item.item_name,
            stock_id: stock.id, quantity: allocation.quantity, unit: item.unit,
            restored_to: backToHolding ? 'technician_holding' : 'gudang'
          });
        }
        const remaining = availableStock(db, item.item_id);
        const restoredQty = restored
          .filter(r => Number(r.report_item_id) === Number(item.id))
          .reduce((sum, r) => sum + Number(r.quantity || 0), 0);
        if (restoredQty > 0) {
          db.prepare(`
            INSERT INTO inventory_logs
              (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
               reference_no, note, ticket_id, technician_id, client_ref, stock_report_id)
            VALUES (?, ?, 'return', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            item.item_id, item.stock_id, restoredQty, remaining, actor,
            restored.some(r => Number(r.report_item_id) === Number(item.id) &&
              r.restored_to === 'technician_holding')
              ? 'Bawaan teknisi' : 'Gudang Utama',
            report.ticket_id ? `TIKET-${report.ticket_id}` : `STOK-TEKNISI-${report.id}`,
            `Pembalikan laporan stok ditolak #${report.id}: ${verificationNote}`,
            report.ticket_id, report.technician_id,
            `tech-stock-report-reject:${report.id}:${item.id}`, report.id
          );
        }
      }
    }

    if (finalStatus === 'rejected') {
      // Balik barang lama tepat sekali saat laporan ditolak.
      for (const item of items) {
        const disposition = String(item.old_item_disposition || '').trim();
        if (!disposition || item.old_item_reversed_at) continue;
        const stock = item.stock_id
          ? db.prepare('SELECT * FROM inventory_stock WHERE id=?').get(item.stock_id)
          : null;
        if (!stock) {
          unrestored.push({ item_id: item.item_id, item_name: item.item_name,
            quantity: item.quantity, unit: item.unit,
            reason: 'baris barang lama sudah tidak ada; perlu review manual' });
          continue;
        }
        const prevStatus = String(item.old_prev_status || '').trim();
        if (String(stock.serial_number || '').trim()) {
          db.prepare(`UPDATE inventory_stock SET status=?, assigned_to_customer_id=?,
            holder_technician_id=NULL, updated_at=(NOW_LOCAL()) WHERE id=?`)
            .run(prevStatus || 'assigned',
              item.old_prev_customer_id ?? report.customer_id ?? null, stock.id);
        } else if (disposition === 'left_customer') {
          db.prepare(`UPDATE inventory_stock SET status='out',
            assigned_to_customer_id=NULL, updated_at=(NOW_LOCAL()) WHERE id=?`)
            .run(stock.id);
        } else {
          const take = Math.min(Number(stock.quantity || 0), Number(item.quantity || 0));
          if (take < Number(item.quantity || 0)) {
            unrestored.push({ item_id: item.item_id, item_name: item.item_name,
              quantity: Number(item.quantity) - take, unit: item.unit,
              reason: 'barang lama yang kembali sebagian sudah terpakai; sisa perlu review manual' });
          }
          db.prepare(`UPDATE inventory_stock SET quantity=quantity-?,
            status=CASE WHEN quantity-? > 0 THEN status ELSE 'out' END,
            updated_at=(NOW_LOCAL()) WHERE id=?`)
            .run(take, take, stock.id);
        }
        db.prepare(`UPDATE tech_stock_report_items
          SET old_item_reversed_at=(NOW_LOCAL()) WHERE id=?`).run(item.id);
        restored.push({ report_item_id: item.id, item_id: item.item_id,
          item_name: item.item_name, stock_id: stock.id,
          quantity: item.quantity, unit: item.unit,
          restored_to: 'old_item_reversed' });
      }
    }
    db.prepare(`
      UPDATE tech_stock_reports
      SET status = ?, verified_by = ?, verified_at = (NOW_LOCAL()),
          verification_note = ?, updated_at = (NOW_LOCAL())
      WHERE id = ? AND ${normStatusSql43('status')} IN ('pending', 'rejected')
    `).run(finalStatus, actor, verificationNote, id);
    if (tableExists(db, 'tech_ticket_materials')) {
      db.prepare('UPDATE tech_ticket_materials SET verification_status = ? WHERE report_id = ?')
        .run(finalStatus, id);
    }
    if (finalStatus === 'rejected' && report.ticket_id && tableExists(db, 'tickets')) {
      // Tiket tidak boleh tetap terlihat sudah lapor stok padahal
      // laporannya ditolak. Arahkan penanda ke laporan sah lain bila ada,
      // kalau tidak kosongkan agar penyelesaian/koreksi dipaksa ulang.
      const replacement = validTicketStockReport(db, report.ticket_id);
      db.prepare(`
        UPDATE tickets
        SET stock_usage_status = ?, stock_report_id = ?, updated_at = (NOW_LOCAL())
        WHERE id = ? AND stock_report_id = ?
      `).run(
        replacement && replacement.id ? replacement.usage_status : '',
        replacement && replacement.id ? replacement.id : null,
        report.ticket_id, id
      );
    }
    return { ...getReportById(db, id), restored, unrestored };
  });
  return run();
}

function validTicketStockReport(db, ticketId) {
  ensureTechStockReportSchema(db);
  const id = asInt(ticketId);
  if (!id) return null;
  // Laporan sah untuk membuka penyelesaian tiket hanyalah laporan yang
  // masih pending/diverifikasi dan konsisten: used wajib punya
  // rincian bahan; none wajib tanpa rincian bahan. Bukti foto kamera
  // lama tetap sah, DAN konfirmasi barang simpel tanpa kamera
  // (keputusan Imam, photo_source='konfirmasi_barang') sama sahnya:
  // foto/GPS tugas tidak wajib, absen selfie tetap wajib terpisah.
  // Penanda tickets.stock_usage_status TIDAK dipercaya sendirian karena
  // laporan yang kemudian ditolak admin tidak boleh tetap membuka tiket.
  const report = db.prepare(`
    SELECT r.*
    FROM tech_stock_reports r
    WHERE r.ticket_id = ?
      AND ${normStatusSql43('r.status')} IN ('pending', 'verified')
      AND (
        ${normStatusSql43('r.photo_source')} = 'konfirmasi_barang'
        OR (
          TRIM(COALESCE(r.photo_path, '')) != ''
          AND ${normStatusSql43('r.photo_source')} = 'camera'
          AND COALESCE(r.photo_is_live_camera, 0) = 1
          AND r.photo_captured_at IS NOT NULL
          AND r.photo_lat IS NOT NULL AND r.photo_lng IS NOT NULL
          AND NOT (r.photo_lat = 0 AND r.photo_lng = 0)
        )
      )
      AND (
        (${normStatusSql43('r.usage_status')} = 'none'
          AND LENGTH(TRIM(COALESCE(r.no_material_reason, ''))) >= 10
          AND NOT EXISTS (
          SELECT 1 FROM tech_stock_report_items ri WHERE ri.report_id = r.id
        ))
        OR
        (${normStatusSql43('r.usage_status')} = 'used' AND EXISTS (
          SELECT 1 FROM tech_stock_report_items ri WHERE ri.report_id = r.id
        ))
      )
    ORDER BY r.id DESC
    LIMIT 1
  `).get(id);
  return report || null;
}

function pendingTechStockReportCount(db) {
  ensureTechStockReportSchema(db);
  return Number(db.prepare(
    `SELECT COUNT(*) AS c FROM tech_stock_reports WHERE ${normStatusSql43('status')} = 'pending'`
  ).get().c || 0);
}

let defaultDb = null;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../config/database');
  return defaultDb;
}

module.exports = {
  TechStockReportError,
  ensureTechStockReportSchema,
  normalizeUsageStatus,
  normalizePhotoMeta,
  noMaterialReason,
  parseItems,
  createTechStockReport: input => createTechStockReport(getDefaultDb(), input),
  attachExistingTicketMaterials: (reportId, ticketId, technicianId) =>
    attachExistingTicketMaterials(getDefaultDb(), reportId, ticketId, technicianId),
  listTechStockReports: options => listTechStockReports(getDefaultDb(), options),
  getTechStockReport: id => getReportById(getDefaultDb(), id),
  verifyTechStockReport: (id, input) => verifyTechStockReport(getDefaultDb(), id, input),
  updateTechStockReportEvidence: (id, input, photoPath) =>
    updateTechStockReportEvidence(getDefaultDb(), id, input, photoPath),
  pendingTechStockReportCount: () => pendingTechStockReportCount(getDefaultDb()),
  validTicketStockReport: ticketId => validTicketStockReport(getDefaultDb(), ticketId),
  _withDb: db => ({
    ensureSchema: () => ensureTechStockReportSchema(db),
    create: input => createTechStockReport(db, input),
    attachExistingTicketMaterials: (reportId, ticketId, technicianId) =>
      attachExistingTicketMaterials(db, reportId, ticketId, technicianId),
    list: options => listTechStockReports(db, options),
    get: id => getReportById(db, id),
    verify: (id, input) => verifyTechStockReport(db, id, input),
    updateEvidence: (id, input, photoPath) => updateTechStockReportEvidence(db, id, input, photoPath),
    pendingCount: () => pendingTechStockReportCount(db),
    validForTicket: ticketId => validTicketStockReport(db, ticketId)
  })
};
