/**
 * Service: CRUD Pelanggan & Paket
 */
const db = require('../config/database');
const crypto = require('crypto');
const { validateBirthDate } = require('../utils/birthDate');
const { logger } = require('../config/logger');
const { getCurrentDateInTimezone, getSetting, getWibNow } = require('../config/settingsManager');
const moneyStatus42 = require('../utils/moneyStatus');

// Audit 29 #1: tanggal hari ini zona lokal (WIB), bukan UTC.
// Dini hari WIB tanggal UTC masih kemarin.
function todayLocalYmd() {
  try {
    const d = getCurrentDateInTimezone();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  } catch (_) {
    const d = new Date(Date.now() + 7 * 3600000);
    return d.toISOString().slice(0, 10);
  }
}

/**
 * P1-3 26 Des 2026: parse tanggal-jam TANPA zona sebagai jam
 * dinding WIB (Asia/Jakarta) eksplisit, apa pun TZ server.
 * expired_at / payment_expires_at naif di DB adalah jam dinding
 * WIB; `new Date('2027-01-02 12:00:00')` di server TZ=UTC
 * menggeser momennya +7 jam, sehingga WA isolir prabayar yang
 * sah dibatalkan dan retry bisa membuka isolir yang masa
 * aktifnya sudah berakhir. String berzona (Z / +07:00 dst)
 * dihormati apa adanya. Tanggal kalender tidak sah (30 Feb,
 * jam 24) = NaN, tidak digeser diam-diam ke hari lain.
 * Offset diambil dari Intl Asia/Jakarta, bukan zona server.
 */
function wibWallMs(y, mo, d, hh, mm, ss, ms) {
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > dim ||
      hh > 23 || mm > 59 || ss > 59) return NaN;
  const utcGuess = Date.UTC(y, mo - 1, d, hh, mm, ss, ms || 0);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(utcGuess));
    const o = {};
    for (const x of parts) o[x.type] = Number(x.value);
    const wallAsUtc = Date.UTC(o.year, o.month - 1, o.day,
      o.hour, o.minute, o.second);
    const offset = wallAsUtc - (utcGuess - (ms || 0));
    return utcGuess - offset;
  } catch (_) {
    // Asia/Jakarta = UTC+7 tetap (tanpa DST) bila Intl gagal.
    return utcGuess - 7 * 3600000;
  }
}
function parseWibDateTimeMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const text = String(value).trim();
  if (!text) return NaN;
  const naive = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/);
  if (naive) {
    return wibWallMs(Number(naive[1]), Number(naive[2]), Number(naive[3]),
      naive[4] === undefined ? 0 : Number(naive[4]),
      naive[5] === undefined ? 0 : Number(naive[5]),
      naive[6] === undefined ? 0 : Number(naive[6]),
      naive[7] === undefined ? 0 : Number(naive[7].padEnd(3, '0')));
  }
  // Berzona eksplisit (Z / offset) atau format lain yang sah:
  // momennya sudah pasti, zona server tidak ikut campur.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return Date.parse(text);
  return NaN;
}
/** expired_at tanggal saja berarti akhir hari itu 23.59.59 WIB
 *  (sama normalizeExpiredAt42); selain itu parse WIB di atas. */
function parseExpiredAtWibMs(value) {
  const text = String(value ?? '').trim();
  const dateOnly = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    return wibWallMs(Number(dateOnly[1]), Number(dateOnly[2]),
      Number(dateOnly[3]), 23, 59, 59, 0);
  }
  return parseWibDateTimeMs(value);
}

/**
 * Tunggakan yang benar-benar menahan buka isolir: momen isolir
 * pelanggan (tanggal inputnya, fallback setting isolir_day)
 * pukul 12.00 WIB sudah lewat. Zona WIB eksplisit, bukan zona
 * server dan bukan tanggal tetap 2.
 */
function blockingUnpaidCountWib(customer) {
  const rows = db.prepare(`SELECT period_month, period_year FROM invoices
    WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
      AND amount>0`).all(customer.id);
  return require('../utils/isolirSchedule').blockingUnpaidInvoices({
    now: getWibNow(), isolateDay: customer.isolate_day,
    fallbackDay: getSetting('isolir_day', 2), invoices: rows }).length;
}

/**
 * P1 26 Des 2026: WA isolir hanya sah bila tunggakan JATUH
 * TEMPO masih ada saat pesan benar-benar keluar (pascabayar:
 * tagihan yang momen isolirnya lewat; prabayar: masa aktif
 * berakhir). Status suspended saja tidak cukup: pelanggan
 * yang membayar saat WA antre waGuard tidak boleh menerima
 * WA isolir berisi QR lama.
 */
function isolirWaStillDue(customer, nowMs = Date.now()) {
  if (!customer) return false;
  const pkg = customer.package_id
    ? getPackageById(customer.package_id) : null;
  if (moneyStatus42.isPrepaidBillingType(pkg && pkg.billing_type)) {
    // P1-3: expired_at jam dinding WIB vs momen sekarang nyata;
    // hasil sama di TZ=UTC maupun TZ=Asia/Jakarta.
    const expMs = parseExpiredAtWibMs(customer.expired_at);
    return Number.isFinite(expMs) && expMs <= nowMs;
  }
  return blockingUnpaidCountWib(customer) > 0;
}

// ─── HELPER FUNCTIONS ─────────────────────────────────────────
/**
 * Get effective router_id for a customer
 * Respects multi-router mode setting:
 * - If mode is 'active': returns customer's router_id if set.
 *   For legacy single-router customers with NULL router_id, it falls back to
 *   explicit default_router_id or the only active router (if exactly one exists).
 * - If mode is 'disabled': returns customer's router_id if set, else auto-detect
 *   - First tries explicit default_router_id setting
 *   - If not set, auto-detects first (smallest ID) available router
 */
// Audit44 #3: router hantu (ID menunjuk router yang tidak ada)
// tidak pernah dianggap router efektif dan tidak diam-diam
// diganti router default/pertama (salah router = salah isolir/
// aktivasi). Tabel routers tidak terbaca = belum terbukti ada.
function routerExists44(id) {
  try {
    return Boolean(db.prepare('SELECT id FROM routers WHERE id=?').get(id));
  } catch (_) { return false; }
}
function assertRefExists44(table, id, label) {
  if (id === null || id === undefined) return null;
  let row = null;
  try { row = db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(id); }
  catch (_) { row = null; }
  if (!row) {
    const e = new Error(label + ' tidak ditemukan. Muat ulang daftar, data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  return id;
}
function getEffectiveRouterId(customerRouterId) {
  // Audit43 integrasi: mode legacy ('aktif'/true/' Active ')
  // sama definisi boolean settings; ID router rusak
  // ('1abc'/1.5/true) TIDAK dipotong parseInt jadi router lain
  // dan tidak diam-diam jatuh ke router default/pertama.
  const mode = require('../utils/moneyStatus')
    .normalizeBooleanSetting('multi_router_mode',
      getSetting('multi_router_mode', 'disabled')).value;
  const ownId = strictPositiveId(customerRouterId);
  if (ownId !== null) return routerExists44(ownId) ? ownId : null;
  if (customerRouterId !== undefined && customerRouterId !== null &&
      String(customerRouterId).trim() !== '' &&
      String(customerRouterId).trim() !== '0') return null;

  const explicitDefault = getSetting('default_router_id', null);
  if (explicitDefault !== undefined && explicitDefault !== null &&
      String(explicitDefault).trim() !== '') {
    const parsed = strictPositiveId(explicitDefault);
    if (parsed !== null) return routerExists44(parsed) ? parsed : null;
    return null;
  }

  try {
    if (mode === 'active') {
      // In multi-router mode, only fall back automatically if there is exactly one active router.
      const routers = db.prepare(`SELECT id FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY id ASC LIMIT 2` /* Audit45 #2 */).all();
      if (routers.length === 1 && routers[0].id > 0) {
        logger.warn(`[getEffectiveRouterId] router_id pelanggan kosong saat multi-router aktif. Fallback ke satu-satunya router aktif: ${routers[0].id}`);
        return routers[0].id;
      }
      return null;
    }

    // Mode: disabled (single router with fallback) - auto-detect first active router
    const router = db.prepare(`SELECT id FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY id ASC LIMIT 1` /* Audit45 #2 */).get();
    if (router && router.id > 0) {
      return router.id;
    }
  }

  catch (e) {
    // Ignore if routers table doesn't exist or query fails
  }

  return null;
}

// ─── CUSTOMERS ───────────────────────────────────────────────
function calculateExpiredAt(startDateStr, durationDays = 30) {
  // P1-3: hitung dari komponen tanggal kalender (WIB) saja;
  // parse/setDate zona server bisa menggeser hari di TZ lain.
  const text = String(startDateStr || todayLocalYmd()).trim();
  const m0 = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m0) return null;
  const y0 = Number(m0[1]); const mo0 = Number(m0[2]); const d0 = Number(m0[3]);
  if (!Number.isFinite(wibWallMs(y0, mo0, d0, 0, 0, 0, 0))) return null;
  const d = new Date(Date.UTC(y0, mo0 - 1, d0) +
    (parseInt(durationDays, 10) || 30) * 86400000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-` +
    `${pad(d.getUTCDate())} 23:59:59`;
}

function getAllCustomers(search = '', routerId = null, filterStatus = '', filterArea = '') {
  const now = getCurrentDateInTimezone();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();

  const base = `
    SELECT c.*, p.name as package_name, p.price as package_price,
           p.billing_type as package_billing_type, p.duration_days as package_duration_days,
           p.promo_cycles as package_promo_cycles,
           p.prorate_first_invoice as package_prorate_first_invoice,
           p.speed_down, p.speed_up, p.fup_limit_gb, p.use_fup,
           r.name as router_name,
           o.name as olt_name,
           odp.name as odp_name,
           (SELECT COUNT(*) FROM invoices WHERE customer_id=c.id AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid') as unpaid_count,
           (SELECT COUNT(*) FROM invoices WHERE customer_id=c.id AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' AND (period_year < ${year} OR (period_year = ${year} AND period_month <= ${month}))) as due_unpaid_count,
           (SELECT GROUP_CONCAT(period_month || '/' || period_year, ', ') FROM (SELECT period_month, period_year FROM invoices WHERE customer_id=c.id AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' ORDER BY period_year, period_month)) as unpaid_periods,
           (SELECT COALESCE(SUM(amount),0) FROM invoices WHERE customer_id=c.id AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid') as unpaid_amount,
           u.bytes_in, u.bytes_out
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN olts o ON c.olt_id = o.id
    LEFT JOIN odps odp ON c.odp_id = odp.id
    LEFT JOIN customer_usage u ON u.customer_id = c.id AND u.period_month = ${month} AND u.period_year = ${year}
  `;

  const whereClauses = [];
  const params = [];

  if (search) {
    const s = `%${search}%`;
    whereClauses.push(`(c.name LIKE ? OR c.phone LIKE ? OR c.nik LIKE ? OR c.genieacs_tag LIKE ? OR c.address LIKE ? OR c.area LIKE ? OR c.pppoe_username LIKE ? OR c.static_ip LIKE ? OR c.hotspot_username LIKE ?)`);
    params.push(s, s, s, s, s, s, s, s, s);
  }

  // Audit44 integrasi: routerId '1abc'/true tidak jadi router 1
  // dan tidak diam-diam menampilkan semua router; ID asing =
  // hasil kosong jujur. Status filter alias legacy sama definisi
  // tulis (#5); wilayah hyphen=spasi sama teknisi/kolektor (#4).
  if (routerId !== null && routerId !== undefined &&
      String(routerId).trim() !== '') {
    const rId = moneyStatus42.strictPositiveId44(routerId);
    if (rId === null) whereClauses.push('1=0');
    else { whereClauses.push(`c.router_id = ?`); params.push(rId); }
  }

  if (filterStatus) {
    const wanted44 = String(filterStatus).trim().toLowerCase();
    const aliases44 = Object.keys(CUSTOMER_STATUS_ALIASES44)
      .filter((k) => CUSTOMER_STATUS_ALIASES44[k] ===
        (CUSTOMER_STATUS_ALIASES44[wanted44] || wanted44));
    // Kelompok Diisolir di kartu = suspended+isolated+aliasnya.
    const group44 = ['suspended', 'isolated'].includes(
      CUSTOMER_STATUS_ALIASES44[wanted44] || wanted44)
      ? ['suspended', 'isolir', 'terisolir', 'isolated'] : aliases44;
    const list44 = group44.length ? group44 : [wanted44];
    whereClauses.push(
      `LOWER(TRIM(COALESCE(c.status,''))) IN (${list44.map(() => '?').join(',')})`);
    params.push(...list44);
  }

  if (filterArea) {
    const areaSvc44 = require('./techService');
    whereClauses.push(`${areaSvc44.areaSql('c.area')} = ?`);
    params.push(areaSvc44.normalizeAreaName(filterArea));
  }

  const whereSql = whereClauses.length > 0 ? ` WHERE ` + whereClauses.join(' AND ') : '';
  return db.prepare(base + whereSql + ` ORDER BY c.name ASC`).all(...params);
}

function getAllCustomerAreas() {
  try {
    const hasCustArea = db.prepare("PRAGMA table_info(customers)").all().some(c => c.name === 'area');
    const hasColArea = db.prepare("PRAGMA table_info(collectors)").all().some(c => c.name === 'area');
    const hasTechArea = db.prepare("PRAGMA table_info(technicians)").all().some(c => c.name === 'area');

    const queries = [];
    if (hasCustArea) queries.push("SELECT area FROM customers WHERE area IS NOT NULL AND TRIM(area) != ''");
    if (hasColArea) queries.push("SELECT area FROM collectors WHERE area IS NOT NULL AND TRIM(area) != ''");
    if (hasTechArea) queries.push("SELECT area FROM technicians WHERE area IS NOT NULL AND TRIM(area) != ''");

    if (queries.length === 0) return [];

    const unionSql = `SELECT DISTINCT TRIM(area) as area FROM (` + queries.join(' UNION ') + `) ORDER BY area ASC`;
    const rows = db.prepare(unionSql).all();
    return rows.map(r => r.area).filter(Boolean);
  } catch (e) {
    logger.warn('[CustomerService] getAllCustomerAreas error:', e.message);
    return [];
  }
}

function resetPromoCyclesUsed(customerId, actor = null) {
  const id = Number(customerId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID pelanggan tidak valid');
  // Audit41: reset promo mengubah harga tagihan berikutnya =
  // mutasi uang; maintenance menolak, lama/baru diaudit atomik.
  require('./moneyAudit34Service').assertNotMaintenance(db, 'reset siklus promo');
  let result;
  db.transaction(() => {
    const prev = db.prepare(
      'SELECT name, promo_cycles_used FROM customers WHERE id=?').get(id);
    if (!prev) { result = { changes: 0 }; return; }
    result = db.prepare(
      'UPDATE customers SET promo_cycles_used = 0 WHERE id=?').run(id);
    if (result.changes === 1) {
      const logged = require('./moneyAudit35Service').logMoneyAudit(db, {
        action: 'RESET_PROMO_CYCLES', entity_type: 'customer',
        entity_id: String(id),
        actor_type: (actor && actor.type) || 'admin',
        actor_name: (actor && actor.name) || 'Admin',
        details: { customerName: prev.name || '',
          oldPromoCyclesUsed: Number(prev.promo_cycles_used || 0),
          newPromoCyclesUsed: 0 } });
      if (!logged) throw new Error('Audit reset promo gagal; reset dibatalkan.');
    }
  })();
  return result;
}

function getCustomerById(id) {
  return db.prepare(`
    SELECT c.*, p.name as package_name, p.price as package_price,
           p.billing_type as package_billing_type, p.duration_days as package_duration_days,
           p.promo_cycles as package_promo_cycles,
           p.prorate_first_invoice as package_prorate_first_invoice,
           r.name as router_name, o.name as olt_name, odp.name as odp_name
    FROM customers c 
    LEFT JOIN packages p ON c.package_id = p.id 
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN olts o ON c.olt_id = o.id
    LEFT JOIN odps odp ON c.odp_id = odp.id
    WHERE c.id = ?
  `).get(id);
}

function assertOdpDrop(odpId) {
  if (!odpId) return;
  try {
    const row = db.prepare('SELECT name,node_kind FROM odps WHERE id=?').get(odpId);
    if (row && row.node_kind === 'odc') {
      throw new Error('“' + row.name + '” adalah ODC. Pelanggan harus disambungkan ke ODP.');
    }
  } catch (e) { if (/adalah ODC/.test(e.message)) throw e; }
}
/**
 * package_id ketat: hanya integer positif (angka atau string digit
 * polos) atau eksplisit tanpa paket (0/'0'/null/''). Desimal
 * (1.5/'1.5'), teks ('abc'), negatif, boolean, dan bentuk lain
 * DITOLAK 400 — tidak dibulatkan/ditebak jadi paket lain dan tidak
 * diam-diam menjadi tanpa paket.
 * @returns {{ok:true, value:number|null}|{ok:false, message:string}}
 */
function parsePackageIdInput(value) {
  if (value === null || value === undefined ||
      (typeof value === 'string' && value.trim() === '')) {
    return { ok: true, value: null };
  }
  if (typeof value === 'number') {
    if (value === 0) return { ok: true, value: null };
    return Number.isSafeInteger(value) && value > 0
      ? { ok: true, value }
      : { ok: false, message: 'package_id wajib angka bulat positif, atau 0 untuk tanpa paket.' };
  }
  if (typeof value === 'string') {
    const raw = value.trim();
    if (raw === '0') return { ok: true, value: null };
    if (/^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw))) {
      return { ok: true, value: Number(raw) };
    }
  }
  return { ok: false, message: 'package_id wajib angka bulat positif, atau 0 untuk tanpa paket.' };
}
function packageIdError() {
  const e = new Error('package_id wajib angka bulat positif, atau 0 untuk tanpa paket. Paket tidak diubah.');
  e.statusCode = 400;
  return e;
}

/**
 * Username PPPoE unik di server (trim + tidak peka huruf besar):
 * dua pelanggan tidak boleh memakai username yang sama, di jalur
 * mana pun (APK admin/teknisi, web, impor, daftar mandiri).
 * Username kosong boleh banyak (AP voucheran tanpa secret).
 * Edit yang tidak mengganti username lama yang terlanjur dobel
 * tidak dikunci (data lama tidak makin buruk); mengganti ke
 * username milik pelanggan lain ditolak 409.
 */
function assertPppoeUsernameUnique(username, selfId) {
  const clean = String(username || '').trim();
  if (!clean) return clean;
  const dup = db.prepare(
    'SELECT id, name FROM customers WHERE LOWER(TRIM(pppoe_username)) = LOWER(?) AND id <> ? LIMIT 1'
  ).get(clean, Number(selfId) || 0);
  if (dup) {
    const e = new Error('Username PPPoE "' + clean + '" sudah dipakai pelanggan lain (' +
      (dup.name || ('#' + dup.id)) + '). Pakai username lain.');
    e.statusCode = 409;
    e.code = 'PPPOE_USERNAME_DUPLICATE';
    throw e;
  }
  return clean;
}
function assertGenieacsTagUnique(tag, selfId) {
  const clean = String(tag || '').trim();
  if (!clean) return clean;
  const dup = db.prepare(
    'SELECT id, name FROM customers WHERE LOWER(TRIM(genieacs_tag)) = LOWER(?) AND id <> ? LIMIT 1'
  ).get(clean, Number(selfId) || 0);
  if (dup) {
    const e = new Error('Tag GenieACS sudah dipakai pelanggan lain (' +
      (dup.name || ('#' + dup.id)) + '). Pakai tag lain agar mapping modem tidak ambigu.');
    e.statusCode = 409; e.code = 'GENIEACS_TAG_DUPLICATE'; throw e;
  }
  return clean;
}

// ID/isolate/saldo ketat: desimal, boolean, teks ekor ("2abc")
// ditolak, tidak dipotong parseInt menjadi nilai lain.
function strictPositiveId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function strictOptionalId(value, label) {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return null;
  const id = strictPositiveId(value);
  if (id === null) {
    const e = new Error(label + ' wajib angka bulat positif atau kosong.');
    e.statusCode = 400; throw e;
  }
  return id;
}
function strictIsolateDay(value) {
  const d = strictPositiveId(value);
  return d !== null && d >= 1 && d <= 31 ? d : null;
}
// Audit44 #5: status + tipe koneksi pelanggan satu definisi.
// Alias legacy jelas dipetakan; nilai asing TIDAK ditebak dan
// tidak ditulis/diaktifkan (status asing yang diaktifkan =
// pelanggan bisa hidup tanpa status yang dikenal laporan/isolir;
// connection_type asing yang jatuh ke cabang PPPoE = MikroTik
// diubah untuk tipe koneksi yang tidak terbukti).
const CUSTOMER_STATUS_ALIASES44 = {
  active: 'active', aktif: 'active',
  suspended: 'suspended', isolir: 'suspended', terisolir: 'suspended',
  isolated: 'isolated',
  inactive: 'inactive', nonaktif: 'inactive',
  ditangguhkan: 'ditangguhkan', deferred: 'ditangguhkan',
  paused: 'ditangguhkan',
};
function normalizeCustomerStatus44(raw) {
  // Audit45 #3/#5: satu definisi pusat; non-string (array/
  // boolean) tidak jadi status lewat String().
  return moneyStatus42.normalizeCustomerStatusAlias45(raw);
}
const CONNECTION_TYPES44 = ['pppoe', 'hotspot', 'static'];
function normalizeConnectionType44(raw) {
  if (typeof raw !== 'string') return null; // Audit45 #5
  const token = raw.trim().toLowerCase();
  return CONNECTION_TYPES44.includes(token) ? token : null;
}
function strictBalance(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function strictFlag(value, label) {
  return moneyStatus42.strictMoneyBooleanInt(value, label);
}
/* Audit42 #8: masa aktif hanya tanggal kalender nyata. Tanggal
 * saja berarti akhir hari itu (sama format expired_at lama). */
function normalizeExpiredAt42(value) {
  if (value === undefined || value === null ||
      (typeof value === 'string' && value.trim() === '')) return null;
  const text = String(value).trim();
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) {
    const e = new Error('Masa aktif wajib tanggal valid YYYY-MM-DD. Data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const hh = m[4] === undefined ? 23 : Number(m[4]);
  const mm = m[5] === undefined ? 59 : Number(m[5]);
  const ss = m[6] === undefined ? 59 : Number(m[6]);
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > dim ||
      hh > 23 || mm > 59 || ss > 59) {
    const e = new Error('Masa aktif bukan tanggal kalender yang valid. Data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  const pad = (v) => String(v).padStart(2, '0');
  return `${y}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}
function expiredAtComparable42(value) {
  try { return normalizeExpiredAt42(value); } catch (_) {
    return String(value || '').trim() || null;
  }
}

/** Audit37 integrasi: Profile Isolir semua jalur buat/ubah
 * pelanggan (admin web/API/import/AI, bukan hanya teknisi)
 * tidak boleh profil paket/'default'/nama rusak: terisolir
 * dengan profil paket = tetap full speed, nama rusak =
 * isolir pasti gagal di MikroTik. Nama custom admin yang
 * wajar (mis. isolir-1mbps) tetap boleh. Update hanya
 * memvalidasi bila nilainya BERUBAH dari tersimpan, agar
 * pelanggan lama berprofil lama tidak terjebak tidak bisa
 * diedit sama sekali. */
function validateIsolirProfileValue(raw) {
  const name = String(raw || '').trim() || 'isolir';
  let packageNames = [];
  try {
    packageNames = db.prepare('SELECT name FROM packages').all()
      .map((r) => r.name);
  } catch (_) {}
  const { validIsolirSettingProfile } =
    require('../utils/techInstallGuard');
  const valid = validIsolirSettingProfile(name, packageNames);
  if (!valid) {
    const e = new Error('Profile Isolir "' + name + '" tidak boleh ' +
      'dipakai (profil paket/default/nama tidak wajar ditolak agar ' +
      'pelanggan terisolir benar-benar terisolir). Pilih profil ' +
      'isolir lain, mis. isolir. Data tidak diubah.');
    e.statusCode = 400;
    throw e;
  }
  return valid;
}

/**
 * Sinkron secret PPPoE tambah/edit pelanggan ke MikroTik.
 *
 * Dulu sinkron hanya dilakukan sebagian pemanggil (web admin
 * menelan error lalu tetap bilang berhasil; APK admin tidak
 * sinkron sama sekali; edit password tidak pernah sampai ke
 * secret). Sekarang service yang bertanggung jawab:
 *
 * - createCustomer/updateCustomer tetap sinkron dan mengembalikan
 *   hasil DB lama ({changes,lastInsertRowid}) agar pemanggil lama
 *   tidak pecah, ditambah field jujur: syncError (null bila
 *   sinkron/ tidak perlu), mikrotikOk, mikrotikSync
 *   ('ok'|'failed'|'skipped'|'not-needed'|'not-requested'|
 *   'pending'), syncWarning, customerId.
 * - Pemanggil yang `await` hasil itu (atau membaca
 *   result.syncPromise) menunggu sinkron selesai saat itu juga
 *   dan membaca syncError final untuk ditampilkan. Dengan
 *   data._throwOnSyncError=true, await melempar error ber-
 *   syncError (baris DB sudah tersimpan; pesan menyebut itu).
 * - Pemanggil lama yang tidak await: sinkron jalan di latar
 *   sesudah jeda singkat (memberi kesempatan pemanggil lama
 *   yang sinkron sendiri selesai; upsert idempoten jadi tidak
 *   dobel) dan kegagalan dicatat log + syncError di hasil.
 * - data._syncMikrotik=false mematikan sinkron service untuk
 *   pemanggil yang sinkron sendiri dan melaporkan sendiri;
 *   =true menjalankan segera tanpa jeda latar.
 * - Edit username/password/router: secret baru di-upsert dulu
 *   (username+password+profil sesuai status: aktif=profil
 *   paket, terisolir/ditangguhkan/nonaktif=profil isolir,
 *   nonaktif/ditangguhkan secret dinonaktifkan), baru secret
 *   lama dibersihkan terverifikasi bila username/router
 *   berubah dan username lama tidak dipakai pelanggan lain.
 *   Upsert gagal = secret lama TIDAK dihapus (pelanggan masih
 *   bisa login lama) dan syncError jujur.
 * - Status dibaca ulang segar di dalam kunci jaringan per
 *   pelanggan: edit yang balapan dengan isolir tidak membuka
 *   isolir (profil mengikuti status terbaru).
 */
const PPPOE_SYNC_FIELDS = ['pppoe_username', 'pppoe_password',
  'router_id', 'package_id', 'status', 'isolir_profile',
  'connection_type', 'pppoe_remote_address', 'is_radius'];
let _pppoeSyncQueue = Promise.resolve();
function queuePppoeSync(fn) {
  const run = _pppoeSyncQueue.catch(() => {}).then(fn);
  _pppoeSyncQueue = run.catch(() => {});
  return run;
}
function pppoeSyncRelevant(prev, next) {
  const prevUser = String((prev && prev.pppoe_username) || '').trim();
  const nextUser = String((next && next.pppoe_username) || '').trim();
  if (!prevUser && !nextUser) return false;
  if (!prev) return normalizeConnectionType44(
    (next && next.connection_type) || 'pppoe') === 'pppoe' && Boolean(nextUser);
  return PPPOE_SYNC_FIELDS.some((f) =>
    String((prev && prev[f]) ?? '') !== String((next && next[f]) ?? ''));
}
async function syncCustomerPppoeSecretToMikrotik(prev, next, opts = {}) {
  const out = { mikrotikOk: true, syncError: null, syncWarning: null,
    syncAction: null, syncSkipped: null,
    customerId: next ? Number(next.id) || null : null };
  const fail = (msg) => {
    out.mikrotikOk = false; out.syncError = msg;
    logger.error(`[syncCustomerPppoe] Pelanggan ${out.customerId}: ${msg}`);
    return out;
  };
  if (!next || !out.customerId) return fail(
    'Pelanggan tidak ditemukan saat sinkron MikroTik; secret tidak diubah.');
  const runLocked = async () => {
    // Baca segar di dalam kunci: status/username/password
    // terbaru yang menentukan, bukan snapshot sebelum balapan.
    let fresh = null;
    try { fresh = getCustomerById(out.customerId); } catch (_) {}
    if (!fresh) {
      try { fresh = db.prepare('SELECT * FROM customers WHERE id=?')
        .get(out.customerId); } catch (_) {}
    }
    fresh = fresh || next;
    const connType = normalizeConnectionType44(fresh.connection_type || 'pppoe');
    const username = String(fresh.pppoe_username || '').trim();
    const prevUsername = String((prev && prev.pppoe_username) || '').trim();
    const prevConnType = prev
      ? normalizeConnectionType44(prev.connection_type || 'pppoe') : null;
    const mikrotikSvc = require('./mikrotikService');
    // RADIUS penuh: secret dikelola RADIUS, bukan MikroTik
    // (sama aturan web admin lama).
    let radiusFull = false;
    try {
      radiusFull = String(getSetting('radius_enabled', '0')) === '1' &&
        moneyStatus42.moneyBooleanInt(fresh.is_radius, 0) === 1;
    } catch (_) {}
    if (radiusFull) { out.syncSkipped = 'radius'; return out; }

    const cleanupOldSecret = async () => {
      // Lingkup pembersihan: username/router berubah saja.
      // Ganti tipe koneksi tidak menghapus secret PPPoE lama
      // (kredensial tersimpan, bisa kembali ke PPPoE).
      if (!prev || !prevUsername || prevConnType !== 'pppoe' ||
          connType !== 'pppoe') return null;
      const usernameChanged =
        prevUsername.toLowerCase() !== username.toLowerCase();
      const oldRouterId = getEffectiveRouterId(prev.router_id);
      const newRouterId = connType === 'pppoe' && username
        ? getEffectiveRouterId(fresh.router_id) : null;
      const routerChanged = Boolean(newRouterId) &&
        Number(oldRouterId || 0) !== Number(newRouterId);
      const removed = !username;
      if (!usernameChanged && !routerChanged && !removed) return null;
      // Username lama dipakai pelanggan lain = bukan milik
      // pelanggan ini lagi; jangan hapus secret orang lain.
      const other = db.prepare(
        `SELECT id FROM customers WHERE id <> ? AND
           LOWER(TRIM(COALESCE(pppoe_username,''))) = LOWER(?) LIMIT 1`
      ).get(out.customerId, prevUsername);
      if (other) {
        out.syncWarning = `Secret lama "${prevUsername}" tidak dihapus ` +
          'karena username itu kini dipakai pelanggan lain.';
        return null;
      }
      if (!oldRouterId) return 'router MikroTik lama tidak ditemukan, ' +
        `secret lama "${prevUsername}" belum terbukti terhapus`;
      if (typeof mikrotikSvc.deletePppoeSecretVerified !== 'function') {
        return 'fungsi hapus secret terverifikasi tidak tersedia, ' +
          `secret lama "${prevUsername}" belum terhapus`;
      }
      try {
        await mikrotikSvc.deletePppoeSecretVerified(prevUsername, oldRouterId);
        try { await mikrotikSvc.kickPppoeUser?.(prevUsername, oldRouterId); }
        catch (_) {}
        return null;
      } catch (e) {
        return `secret lama "${prevUsername}" gagal dibersihkan (${e.message})`;
      }
    };

    if (connType !== 'pppoe' || !username) {
      const cleanupErr = await cleanupOldSecret();
      if (cleanupErr) return fail(
        'Data pelanggan tersimpan, TETAPI ' + cleanupErr + '. Periksa MikroTik manual.');
      out.syncSkipped = connType !== 'pppoe' ? 'bukan-pppoe' : 'tanpa-username';
      return out;
    }

    const routerId = getEffectiveRouterId(fresh.router_id);
    if (!routerId) return fail(
      'Data pelanggan tersimpan, TETAPI secret PPPoE MikroTik GAGAL ' +
      'disinkronkan: router MikroTik tidak ditemukan. Pelanggan belum ' +
      'tentu bisa login PPPoE; periksa router/default router.');
    if (typeof mikrotikSvc.upsertPppoeSecret !== 'function') return fail(
      'Data pelanggan tersimpan, TETAPI sinkron secret PPPoE tidak ' +
      'tersedia (upsertPppoeSecret hilang). Periksa MikroTik manual.');

    const status = normalizeCustomerStatus44(fresh.status);
    if (!status) return fail(
      'Data pelanggan tersimpan, TETAPI secret PPPoE MikroTik tidak ' +
      'disinkronkan: status pelanggan tidak dikenal (' +
      String(fresh.status || '-') + '). Perbaiki status dulu.');
    const isolirLike = ['suspended', 'isolated', 'inactive', 'ditangguhkan']
      .includes(status);
    const pkg = fresh.package_id ? getPackageById(fresh.package_id) : null;
    const profile = isolirLike
      ? String(fresh.isolir_profile || 'isolir').trim() || 'isolir'
      : String((pkg && pkg.name) || '').trim();
    // Password hanya "sengaja diganti" bila nilai database
    // berubah dari sebelumnya pada edit ini. Edit paket/status/
    // router/impor/nonaktifkan dengan password sama (termasuk
    // yang kelebihan @) tidak boleh menimpa secret MikroTik:
    // perisai upsert membuang password dari payload.
    const passwordExplicit = Boolean(prev) &&
      String(prev.pppoe_password || '') !==
        String(fresh.pppoe_password || '') &&
      String(fresh.pppoe_password || '') !== '';
    let upserted;
    try {
      upserted = await mikrotikSvc.upsertPppoeSecret(routerId, {
        name: username,
        password: String(fresh.pppoe_password || ''),
        passwordChangeExplicit: passwordExplicit,
        ...(profile ? { profile } : {}),
        ...(String(fresh.pppoe_remote_address || '').trim()
          ? { remoteAddress: String(fresh.pppoe_remote_address).trim() } : {}),
        disabled: ['inactive', 'ditangguhkan'].includes(status)
      });
    } catch (e) {
      return fail('Data pelanggan tersimpan, TETAPI secret PPPoE ' +
        `MikroTik GAGAL disinkronkan (${e.message}). Secret lama ` +
        'tidak dihapus; periksa MikroTik lalu simpan ulang.');
    }
    out.syncAction = (upserted && upserted.action) || 'upsert';
    out.passwordSkipped = (upserted && upserted.passwordSkipped) || null;
    out.passwordUpdated = Boolean(upserted && upserted.passwordUpdated);
    if (out.passwordSkipped === 'kelebihan-at') {
      out.syncWarning = 'Password Billing terdeteksi kelebihan @ ' +
        'dibanding secret MikroTik; secret lama dipertahankan, ' +
        'pelanggan tidak diputus. Koreksi password Billing dulu.';
    } else if (out.passwordSkipped) {
      out.syncWarning = 'Password Billing berbeda dari secret ' +
        'MikroTik tanpa ganti eksplisit; secret lama dipertahankan.';
    }
    if (!profile && out.syncAction === 'create') {
      out.syncWarning = 'Paket/profil belum dipilih; secret PPPoE baru ' +
        'memakai profil default MikroTik. Pilih paket lalu simpan ulang.';
    }
    // Password terbukti terupdate di secret/username berubah:
    // sesi lama tidak boleh terus jalan dengan kredensial lama.
    // Password yang dilewati perisai tidak meng-kick (anti-DC).
    const passwordChanged = out.passwordUpdated === true;
    if (passwordChanged || ['inactive', 'ditangguhkan'].includes(status) ||
        (prevUsername &&
        prevUsername.toLowerCase() !== username.toLowerCase())) {
      try { await mikrotikSvc.kickPppoeUser?.(username, routerId); }
      catch (_) {}
    }
    const cleanupErr = await cleanupOldSecret();
    if (cleanupErr) return fail(
      'Secret PPPoE baru sudah tersinkron, TETAPI ' + cleanupErr +
      '. Hapus secret lama manual agar tidak bisa dipakai login.');
    return out;
  };
  try {
    return opts._alreadyLocked ? await runLocked()
      : await withCustomerNetworkLock(out.customerId, runLocked);
  } catch (e) {
    return fail('Data pelanggan tersimpan, TETAPI sinkron secret PPPoE ' +
      `MikroTik GAGAL (${e.message}).`);
  }
}
function attachPppoeSync(result, prev, next, data) {
  const out = result && Object.isExtensible(result) ? result : { ...(result || {}) };
  out.customerId = next ? Number(next.id) || null : null;
  out.syncError = null; out.syncWarning = null; out.mikrotikOk = null;
  if (data && data._syncMikrotik === false) {
    out.mikrotikSync = 'not-requested'; return out;
  }
  if (!pppoeSyncRelevant(prev, next)) {
    out.mikrotikSync = 'not-needed'; out.mikrotikOk = true; return out;
  }
  out.mikrotikSync = 'pending';
  let started = false; let timer = null;
  let resolveP; let rejectP;
  const promise = new Promise((res, rej) => { resolveP = res; rejectP = rej; });
  promise.catch(() => {}); // latar tanpa await tidak boleh unhandled
  const start = () => {
    if (started) return promise;
    started = true;
    if (timer) { clearTimeout(timer); timer = null; }
    queuePppoeSync(async () => {
      // Beri transaksi sinkron pemanggil (mis. slot ODP)
      // selesai commit/rollback dulu; baris yang rollback
      // tidak dibuatkan secret.
      await new Promise((r) => setImmediate(r));
      let fresh = null;
      if (out.customerId) {
        try { fresh = db.prepare('SELECT * FROM customers WHERE id=?')
          .get(out.customerId); } catch (_) {}
      }
      if (!fresh) {
        out.mikrotikOk = false; out.mikrotikSync = 'failed';
        out.syncError = 'Pelanggan tidak ditemukan sesudah disimpan ' +
          '(transaksi batal?); secret PPPoE MikroTik tidak dibuat.';
        logger.error(`[syncCustomerPppoe] ${out.syncError}`);
        return;
      }
      const sync = await syncCustomerPppoeSecretToMikrotik(prev, fresh);
      out.syncError = sync.syncError; out.syncWarning = sync.syncWarning;
      out.mikrotikOk = sync.mikrotikOk; out.syncAction = sync.syncAction;
      out.syncSkipped = sync.syncSkipped || null;
      out.mikrotikSync = sync.syncError ? 'failed'
        : (sync.syncSkipped ? 'skipped' : 'ok');
      // JANGAN return out: out thenable, promise antrean akan
      // mengadopsinya dan macet menunggu dirinya sendiri.
    }).then(() => {
      const done = out;
      if (done.syncError && data && data._throwOnSyncError) {
        const e = new Error(done.syncError);
        e.syncError = done.syncError; e.mikrotikOk = false;
        e.customerId = done.customerId; e.result = done;
        rejectP(e);
      } else {
        // Salinan polos tanpa then: me-resolve thenable itu
        // sendiri membuat promise mengadopsi dirinya (macet).
        const plain = { ...done };
        delete plain.then; delete plain.catch; delete plain.finally;
        resolveP(plain);
      }
    }, (e) => {
      out.mikrotikOk = false; out.mikrotikSync = 'failed';
      out.syncError = 'Sinkron secret PPPoE MikroTik GAGAL: ' + e.message;
      logger.error(`[syncCustomerPppoe] ${out.syncError}`);
      if (data && data._throwOnSyncError) {
        e.syncError = out.syncError; e.mikrotikOk = false;
        e.customerId = out.customerId; e.result = out; rejectP(e);
      } else {
        const plain = { ...out };
        delete plain.then; delete plain.catch; delete plain.finally;
        resolveP(plain);
      }
    });
    return promise;
  };
  out.then = (onFulfilled, onRejected) => start().then(onFulfilled, onRejected);
  out.catch = (onRejected) => start().catch(onRejected);
  out.finally = (onFinally) => start().finally(onFinally);
  Object.defineProperty(out, 'syncPromise',
    { enumerable: true, get: start });
  if (data && data._syncMikrotik === true) {
    timer = setTimeout(start, 0);
  } else {
    // Pemanggil lama yang sinkron sendiri diberi kesempatan
    // selesai; sesudah itu upsert idempoten memastikan secret
    // sesuai DB (termasuk edit password yang dulu tidak sync).
    timer = setTimeout(start, 3000);
  }
  if (timer && typeof timer.unref === 'function') timer.unref();
  return out;
}
async function createCustomerWithMikrotikSync(data, opts = {}) {
  return await createCustomer({ ...(data || {}), _syncMikrotik: true,
    _throwOnSyncError: opts.throwOnSyncError === true });
}
async function updateCustomerWithMikrotikSync(id, data, opts = {}) {
  return await updateCustomer(id, { ...(data || {}), _syncMikrotik: true,
    _throwOnSyncError: opts.throwOnSyncError === true });
}

function createCustomer(data) {
  data = { ...data, pppoe_username: assertPppoeUsernameUnique(data.pppoe_username, 0),
    genieacs_tag: assertGenieacsTagUnique(data.genieacs_tag, 0) };
  assertOdpDrop(data.odp_id);
  const parsedPkg = parsePackageIdInput(data.package_id);
  if (!parsedPkg.ok) throw packageIdError();
  if (parsedPkg.value !== null &&
      !db.prepare('SELECT id FROM packages WHERE id=?').get(parsedPkg.value)) {
    throw new Error('Paket yang dipilih tidak ditemukan. Muat ulang daftar paket.');
  }
  data = { ...data, package_id: parsedPkg.value,
    isolir_profile: validateIsolirProfileValue(data.isolir_profile) };
  // Audit44 #3: router/collector/OLT/ODP hantu ditolak saat buat.
  assertRefExists44('routers', strictOptionalId(data.router_id, 'router_id'), 'Router pelanggan');
  assertRefExists44('collectors', strictOptionalId(data.collector_id, 'collector_id'), 'Kolektor pelanggan');
  assertRefExists44('olts', strictOptionalId(data.olt_id, 'olt_id'), 'OLT pelanggan');
  assertRefExists44('odps', strictOptionalId(data.odp_id, 'odp_id'), 'ODP pelanggan');
  const createStatus44 = (data.status === undefined || data.status === null ||
      String(data.status).trim() === '') ? 'active'
    : normalizeCustomerStatus44(data.status);
  if (!createStatus44) {
    const e = new Error('Status pelanggan tidak dikenal. Pilih active/suspended/isolated/inactive/ditangguhkan; pelanggan tidak dibuat.');
    e.statusCode = 400; throw e;
  }
  const createConn44 = (data.connection_type === undefined ||
      data.connection_type === null || String(data.connection_type).trim() === '')
    ? 'pppoe' : normalizeConnectionType44(data.connection_type);
  if (!createConn44) {
    const e = new Error('Tipe koneksi pelanggan tidak dikenal. Pilih pppoe/hotspot/static; pelanggan tidak dibuat.');
    e.statusCode = 400; throw e;
  }
  data = { ...data, status: createStatus44, connection_type: createConn44 };
  // Jangan simpan kredensial PPPoE setengah-jadi: password terisi
  // tanpa username membuat form edit kosong dan isolir berisiko
  // tertukar. Pendaftaran online kosong keduanya tetap boleh.
  if (createConn44 === 'pppoe' &&
      String(data.pppoe_password || '').trim() &&
      !String(data.pppoe_username || '').trim()) {
    const e = new Error('Nama pengguna PPPoE wajib diisi bila kata sandi PPPoE terisi; pelanggan tidak dibuat setengah-jadi.');
    e.statusCode = 400; throw e;
  }
  if (createConn44 !== 'pppoe') {
    data = { ...data, pppoe_username: '', pppoe_password: '' };
  }
  let expiredAt = data.expired_at || null;
  if (!expiredAt && data.package_id) {
    const pkg = db.prepare('SELECT billing_type, duration_days FROM packages WHERE id=?').get(data.package_id);
    if (pkg && moneyStatus42.isPrepaidBillingType(pkg.billing_type)) {
      const baseDate = data.install_date || todayLocalYmd();
      expiredAt = calculateExpiredAt(baseDate, pkg.duration_days || 30);
    }
  }

  const insertedCustomer = db.prepare(`
    INSERT INTO customers (nik, name, phone, email, birth_date, address, area, package_id, router_id, olt_id, odp_id, pon_port, lat, lng, genieacs_tag, pppoe_username, pppoe_password, pppoe_remote_address, isolir_profile, status, install_date, expired_at, notes, auto_isolate, isolate_day, connection_type, static_ip, mac_address, hotspot_username, hotspot_password, hotspot_profile, collector_id, is_radius, no_broadcast_tagihan)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.nik ? String(data.nik).trim() : '',
    data.name, data.phone || '', data.email || '', validateBirthDate(data.birth_date), data.address || '',
    data.area ? String(data.area).trim() : '',
    data.package_id || null,
    strictOptionalId(data.router_id, 'router_id'),
    strictOptionalId(data.olt_id, 'olt_id'),
    strictOptionalId(data.odp_id, 'odp_id'),
    data.pon_port || '',
    data.lat || '',
    data.lng || '',
    data.genieacs_tag || '', data.pppoe_username || '',
    data.pppoe_password || '',
    data.pppoe_remote_address || '',
    data.isolir_profile || 'isolir',
    data.status || 'active',
    data.install_date || null,
    expiredAt,
    data.notes || '',
    data.auto_isolate !== undefined && data.auto_isolate !== null && data.auto_isolate !== '' ? strictFlag(data.auto_isolate, 'auto_isolate') : 1,
    (() => { if (data.isolate_day === undefined || data.isolate_day === null || String(data.isolate_day).trim() === '') return 2; const d = strictIsolateDay(data.isolate_day); if (d === null) { const e = new Error('Tanggal isolir wajib angka bulat 1-31.'); e.statusCode = 400; throw e; } return d; })(),
    data.connection_type || 'pppoe',
    data.static_ip || '',
    data.mac_address || '',
    data.hotspot_username || '',
    data.hotspot_password || '',
    data.hotspot_profile || '',
    strictOptionalId(data.collector_id, 'collector_id'),
    data.is_radius !== undefined && data.is_radius !== null && data.is_radius !== '' ? strictFlag(data.is_radius, 'is_radius') : 1,
    // Centang "Jangan kirim Broadcast Tagihan (tgl 28)": tidak
    // dikirim = 0 (tetap menerima, perilaku lama); nilai asing
    // ditolak strictFlag, tidak ditebak.
    data.no_broadcast_tagihan !== undefined && data.no_broadcast_tagihan !== null && data.no_broadcast_tagihan !== '' ? strictFlag(data.no_broadcast_tagihan, 'no_broadcast_tagihan') : 0
  );
  let createdRow = null;
  try {
    createdRow = db.prepare('SELECT * FROM customers WHERE id=?')
      .get(Number(insertedCustomer.lastInsertRowid));
  } catch (_) {}
  return attachPppoeSync(insertedCustomer, null,
    createdRow || { id: Number(insertedCustomer.lastInsertRowid),
      connection_type: data.connection_type,
      pppoe_username: data.pppoe_username }, data);
}

function updateCustomer(id, data) {
  const customerId = strictPositiveId(id);
  if (customerId === null) {
    const e = new Error('ID pelanggan wajib angka bulat positif. Data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  id = customerId;
  assertOdpDrop(data.odp_id);
  const prev = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  if (!prev) throw new Error('Pelanggan tidak ditemukan.');
  // Field yang tidak dikirim/kosong = tetap nilai lama. Edit tidak boleh
  // diam-diam mengganti paket/tanggal isolir custom/status/password.
  // undefined/null = tidak dikirim (tetap lama); string kosong eksplisit
  // dari form lengkap = memang dikosongkan, kecuali nama/paket/isolir.
  const keep = (key, fallback) => (data[key] !== undefined && data[key] !== null)
    ? data[key] : (prev[key] !== undefined && prev[key] !== null ? prev[key] : fallback);
  if (data.name !== undefined && !String(data.name || '').trim()) data = { ...data, name: prev.name };
  // Audit final v162: profil isolir kosong = tetap lama, sama
  // nama/paket/tanggal. Form edit hanya memuat opsi 'isolir';
  // profil custom lama terkirim '' dan dulu tersimpan kosong
  // lalu diam-diam jatuh ke default 'isolir' saat isolir.
  if (data.isolir_profile !== undefined &&
      (data.isolir_profile === null ||
        String(data.isolir_profile).trim() === '')) {
    data = { ...data, isolir_profile: prev.isolir_profile || 'isolir' };
  }
  if (data.isolir_profile !== undefined && data.isolir_profile !== null &&
      String(data.isolir_profile).trim() !== '' &&
      String(data.isolir_profile).trim().toLowerCase() !==
        String(prev.isolir_profile || 'isolir').trim().toLowerCase()) {
    data = { ...data,
      isolir_profile: validateIsolirProfileValue(data.isolir_profile) };
  } else if (data.isolir_profile !== undefined &&
      data.isolir_profile !== null &&
      String(data.isolir_profile).trim() !== '') {
    // Sama dengan tersimpan: pertahankan ejaan lama persis.
    data = { ...data, isolir_profile: prev.isolir_profile || 'isolir' };
  }
  // package_id eksplisit 0/null/'' = TANPA paket; hanya field yang
  // benar-benar tidak dikirim (undefined) mempertahankan paket lama.
  // Desimal/teks/negatif ditolak 400 sebelum apa pun diubah;
  // 0/null/'' eksplisit = tanpa paket (perilaku lama dipertahankan).
  const parsedPkg = data.package_id === undefined
    ? { ok: true, value: prev.package_id || null }
    : parsePackageIdInput(data.package_id);
  if (!parsedPkg.ok) throw packageIdError();
  const pkgRaw = parsedPkg.value;
  if (pkgRaw !== null && (!Number.isInteger(pkgRaw) || pkgRaw <= 0 ||
      !db.prepare('SELECT id FROM packages WHERE id=?').get(pkgRaw))) {
    throw new Error('Paket yang dipilih tidak ditemukan. Muat ulang daftar paket, paket lama tidak diubah.');
  }
  const newPkgId = pkgRaw;
  // Username PPPoE diganti -> wajib unik; tidak diganti -> tetap.
  const nextPppoe = data.pppoe_username !== undefined && data.pppoe_username !== null
    ? String(data.pppoe_username).trim() : String(prev.pppoe_username || '').trim();
  if (nextPppoe.toLowerCase() !== String(prev.pppoe_username || '').trim().toLowerCase()) {
    assertPppoeUsernameUnique(nextPppoe, id);
  }
  data = { ...data, pppoe_username: nextPppoe };
  const nextTag35 = data.genieacs_tag !== undefined && data.genieacs_tag !== null
    ? String(data.genieacs_tag).trim() : String(prev.genieacs_tag || '').trim();
  if (nextTag35.toLowerCase() !== String(prev.genieacs_tag || '').trim().toLowerCase()) {
    assertGenieacsTagUnique(nextTag35, id);
  }
  data = { ...data, genieacs_tag: nextTag35 };
  // Audit44 #3: router/collector yang DIGANTI wajib ada;
  // nilai hantu lama yang tidak disentuh tidak menjebak edit lain.
  for (const [field, table, label] of [
    ['router_id', 'routers', 'Router pelanggan'],
    ['collector_id', 'collectors', 'Kolektor pelanggan'],
    ['olt_id', 'olts', 'OLT pelanggan'],
    ['odp_id', 'odps', 'ODP pelanggan']]) {
    if (data[field] !== undefined) {
      const nextRef44 = strictOptionalId(data[field], field);
      const prevRef44 = prev[field] === null || prev[field] === undefined
        ? null : Number(prev[field]);
      if (nextRef44 !== prevRef44) assertRefExists44(table, nextRef44, label);
    }
  }
  const pkgChanged = prev && Number(prev.package_id || 0) !== Number(newPkgId || 0);
  // Audit32: status whitelist; perpanjang expired_at prepaid
  // wajib alasan tercatat (tidak gratis diam-diam).
  const nextStatusRaw44 = keep('status', 'active');
  const nextStatus = normalizeCustomerStatus44(nextStatusRaw44);
  if (!nextStatus)
    throw new Error('Status pelanggan tidak dikenal: ' +
      String(nextStatusRaw44 || '').trim().toLowerCase());
  data = { ...data, status: nextStatus };
  // Tipe koneksi diganti wajib dikenal; nilai asing lama yang
  // tidak disentuh tidak menjebak edit field lain.
  if (data.connection_type !== undefined && data.connection_type !== null &&
      String(data.connection_type).trim().toLowerCase() !==
        String(prev.connection_type || '').trim().toLowerCase()) {
    const nextConn44 = normalizeConnectionType44(data.connection_type);
    if (!nextConn44) {
      const e = new Error('Tipe koneksi pelanggan tidak dikenal. Pilih pppoe/hotspot/static; data tidak diubah.');
      e.statusCode = 400; throw e;
    }
    data = { ...data, connection_type: nextConn44 };
  }
  const prevExpired42 = expiredAtComparable42(prev.expired_at);
  const requestedExpired42 = data.expired_at !== undefined
    ? (String(data.expired_at ?? '') === String(prev.expired_at ?? '')
        ? prevExpired42 : normalizeExpiredAt42(data.expired_at))
    : prevExpired42;
  let expiredAt = requestedExpired42;
  let expiredAutoFilled42 = false;
  if (!expiredAt && newPkgId) {
    const pkg = db.prepare('SELECT billing_type, duration_days FROM packages WHERE id=?').get(newPkgId);
    if (pkg && moneyStatus42.isPrepaidBillingType(pkg.billing_type)) {
      const baseDate = data.install_date || (prev ? prev.install_date : null) || todayLocalYmd();
      expiredAt = normalizeExpiredAt42(calculateExpiredAt(baseDate, pkg.duration_days || 30));
      expiredAutoFilled42 = true;
    }
  }
  const expiredChanged42 = expiredAt !== prevExpired42;
  const expiredExtended42 = Boolean(expiredAt &&
    (!prevExpired42 || expiredAt > prevExpired42) && !expiredAutoFilled42);
  if (expiredExtended42 &&
      String(data.expired_at_reason || '').trim().length < 3) {
    const e = new Error('Mengisi/memperpanjang masa aktif wajib alasan (expired_at_reason) agar tercatat; pembayaran normal memperpanjang otomatis.');
    e.statusCode = 400; throw e;
  }
  const resetPromo42 = data.reset_promo_cycles === undefined ||
      data.reset_promo_cycles === null || data.reset_promo_cycles === ''
    ? false : moneyStatus42.strictMoneyBooleanInt(
        data.reset_promo_cycles, 'reset_promo_cycles') === 1;

  // Audit41: perubahan status/paket/tanggal+saklar isolir dari
  // edit web/API (data._requireMoneyConfirm) wajib maintenance
  // lolos + konfirmasi; semua jalur diaudit lama/baru. Jalur
  // internal aktivasi/isolir otomatis tidak memasang flag itu,
  // jadi tidak terhalang konfirmasi manusia.
  const nextIsolateDay41 = (() => {
    if (data.isolate_day === undefined || data.isolate_day === null ||
        String(data.isolate_day).trim() === '') {
      const p = strictIsolateDay(prev && prev.isolate_day);
      // Keputusan Imam 29 Des 2026: default jadwal isolir
      // tanggal 2 tiap bulan, kecuali request tanggal lain.
      // Tanggal lama kosong/rusak + edit kosong = default 2
      // (tercatat perubahan sensitif), tanggal request yang
      // sah tidak pernah ter-reset oleh edit kosong.
      return p === null ? 2 : p;
    }
    const d = strictIsolateDay(data.isolate_day);
    if (d === null) throw new Error('Tanggal isolir wajib angka bulat 1-31. Tanggal lama tidak diubah.');
    return d;
  })();
  // Audit46 #6: auto_isolate legacy ya/tidak/aktif/nonaktif
  // dinormalkan 1/0; edit lain tidak memicu konfirmasi palsu
  // dan tidak menulis ulang token lama apa adanya.
  // Audit final v162: auto_isolate lama tidak terbaca (bukan
  // null legacy) tidak dianggap Aktif; edit wajib memilih
  // eksplisit, sama tanggal isolir lama tidak terbaca.
  const prevAutoParsed46 = prev && prev.auto_isolate !== null &&
      prev.auto_isolate !== undefined
    ? moneyStatus42.parseMoneyBoolean(prev.auto_isolate) : true;
  const hasAutoInput46 = data.auto_isolate !== undefined &&
    data.auto_isolate !== null && data.auto_isolate !== '';
  if (prevAutoParsed46 === null && !hasAutoInput46) {
    const e = new Error('Saklar isolir otomatis lama belum terbaca; pilih Aktif/Nonaktif secara eksplisit. Data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  const prevAutoIsolate46 = prevAutoParsed46 === null
    ? null : (prevAutoParsed46 ? 1 : 0);
  const nextAutoIsolate41 = hasAutoInput46
      ? strictFlag(data.auto_isolate, 'auto_isolate')
      : prevAutoIsolate46;
  // Centang "Jangan kirim Broadcast Tagihan (tgl 28)": field
  // tidak dikirim (edit teknisi/import/API lama) = nilai lama
  // tetap, tidak diam-diam ter-reset; dikirim eksplisit 0/1
  // (form web/APK admin) = itu yang disimpan, asing ditolak.
  const prevNoBroadcastTagihan = prev &&
      moneyStatus42.parseMoneyBoolean(prev.no_broadcast_tagihan) === true ? 1 : 0;
  const nextNoBroadcastTagihan =
    data.no_broadcast_tagihan !== undefined &&
    data.no_broadcast_tagihan !== null && data.no_broadcast_tagihan !== ''
      ? strictFlag(data.no_broadcast_tagihan, 'no_broadcast_tagihan')
      : prevNoBroadcastTagihan;
  const sensitiveChanges41 = {};
  const prevStatus41 = String(prev.status || '').trim().toLowerCase();
  // Audit41 integrasi: ejaan legacy setara (isolir/isolated ->
  // suspended, deferred/paused -> ditangguhkan, nonaktif ->
  // inactive) yang dipetakan form edit BUKAN perubahan status
  // manusia; edit nama saja tidak boleh menuntut konfirmasi
  // untuk perubahan yang tidak dibuat pengguna. Pindah kelompok
  // (mis. isolir -> active) tetap sensitif penuh.
  const statusGroup41 = (st) =>
    ['active', 'aktif'].includes(st) ? 'active'
    : ['suspended', 'isolated', 'isolir', 'terisolir'].includes(st) ? 'suspended'
    : ['ditangguhkan', 'deferred', 'paused'].includes(st) ? 'ditangguhkan'
    : ['inactive', 'nonaktif'].includes(st) ? 'inactive' : st;
  if (statusGroup41(nextStatus) !== statusGroup41(prevStatus41))
    sensitiveChanges41.status = { from: prevStatus41, to: nextStatus };
  if (pkgChanged)
    sensitiveChanges41.package_id = { from: prev.package_id || null, to: newPkgId };
  if (Number(prev.isolate_day) !== nextIsolateDay41)
    sensitiveChanges41.isolate_day = { from: prev.isolate_day ?? null, to: nextIsolateDay41 };
  if (prevAutoIsolate46 !== Number(nextAutoIsolate41))
    sensitiveChanges41.auto_isolate = { from: prevAutoIsolate46, to: nextAutoIsolate41 };
  if (prevNoBroadcastTagihan !== nextNoBroadcastTagihan)
    sensitiveChanges41.no_broadcast_tagihan = {
      from: prevNoBroadcastTagihan, to: nextNoBroadcastTagihan };
  if (expiredChanged42)
    sensitiveChanges41.expired_at = { from: prevExpired42, to: expiredAt,
      reason: expiredAutoFilled42 ? 'otomatis paket prabayar'
        : String(data.expired_at_reason || '').trim() };
  if (resetPromo42 && Number(prev.promo_cycles_used || 0) !== 0)
    sensitiveChanges41.reset_promo_cycles = {
      from: Number(prev.promo_cycles_used || 0), to: 0 };
  // Audit44 #3: pindah router/collector pelanggan tercatat audit
  // lama->baru (guard hantu di atas); konfirmasi uang perilaku
  // lama tidak diperluas agar form edit router tidak terjebak.
  for (const field44 of ['router_id', 'collector_id']) {
    if (data[field44] !== undefined) {
      const nextRef44 = strictOptionalId(data[field44], field44);
      const prevRef44 = prev[field44] === null || prev[field44] === undefined
        ? null : Number(prev[field44]);
      if (nextRef44 !== prevRef44)
        sensitiveChanges41[field44] = { from: prevRef44, to: nextRef44 };
    }
  }
  // no_broadcast_tagihan tercatat audit lama->baru di bawah,
  // tetapi bukan perubahan uang: tidak memaksa konfirmasi
  // pengaturan pembayaran (sama router_id/collector_id).
  const confirmKeys44 = Object.keys(sensitiveChanges41)
    .filter((k) => k !== 'router_id' && k !== 'collector_id' &&
      k !== 'no_broadcast_tagihan');
  if (confirmKeys44.length && data._requireMoneyConfirm) {
    require('./moneyAudit34Service')
      .assertNotMaintenance(db, 'perubahan status/paket/tanggal isolir/reset promo/masa aktif pelanggan');
    const confirmed41 = data.confirm_money_settings === true ||
      ['1', 'true', 'on', 'yes'].includes(
        String(data.confirm_money_settings || '').trim().toLowerCase());
    if (!confirmed41) {
      const e = new Error('Perubahan status/paket/tanggal isolir/reset promo/masa aktif pelanggan (' +
        confirmKeys44.join(', ') + ') wajib konfirmasi ' +
        'pengaturan pembayaran (confirm_money_settings). Data lama tidak diubah.');
      e.statusCode = 409; e.confirmRequired = true; throw e;
    }
  }

  let result;
  const applyCustomerUpdate42 = () => {
    const result = db.prepare(`
      UPDATE customers SET nik=?, name=?, phone=?, email=?, birth_date=?, address=?, area=?, package_id=?, router_id=?, olt_id=?, odp_id=?, pon_port=?, lat=?, lng=?, genieacs_tag=?, pppoe_username=?, pppoe_password=?, pppoe_remote_address=?, isolir_profile=?, status=?, install_date=?, expired_at=?, notes=?, auto_isolate=?, isolate_day=?, cable_path=?, connection_type=?, static_ip=?, mac_address=?, hotspot_username=?, hotspot_password=?, hotspot_profile=?, collector_id=?, is_radius=?, no_broadcast_tagihan=?
      WHERE id=?
    `).run(
      data.nik !== undefined ? (data.nik ? String(data.nik).trim() : '') : (prev.nik || ''),
      keep('name', ''), keep('phone', ''), keep('email', ''), (data.birth_date !== undefined && data.birth_date !== '' ? validateBirthDate(data.birth_date) : ((prev && prev.birth_date) || '')), keep('address', ''),
      data.area !== undefined ? String(data.area || '').trim() : (prev.area || ''),
      newPkgId,
      data.router_id !== undefined ? strictOptionalId(data.router_id, 'router_id') : (prev.router_id || null),
      data.olt_id !== undefined ? strictOptionalId(data.olt_id, 'olt_id') : (prev.olt_id || null),
      data.odp_id !== undefined ? strictOptionalId(data.odp_id, 'odp_id') : (prev.odp_id || null),
      keep('pon_port', ''),
      keep('lat', ''),
      keep('lng', ''),
      keep('genieacs_tag', ''), keep('pppoe_username', ''),
      keep('pppoe_password', ''),
      keep('pppoe_remote_address', ''),
      keep('isolir_profile', 'isolir'),
      keep('status', 'active'),
      data.install_date !== undefined ? (data.install_date || null) : (prev.install_date || null),
      expiredAt,
      keep('notes', ''),
      // Tanggal isolir per pelanggan tidak boleh ter-reset
      // hanya karena jalur update tidak mengirim field-nya.
      nextAutoIsolate41,
      nextIsolateDay41,
      data.cable_path !== undefined ? (data.cable_path || null) : (prev.cable_path || null),
      keep('connection_type', 'pppoe'),
      keep('static_ip', ''),
      keep('mac_address', ''),
      keep('hotspot_username', ''),
      keep('hotspot_password', ''),
      keep('hotspot_profile', ''),
      data.collector_id !== undefined ? strictOptionalId(data.collector_id, 'collector_id') : (prev.collector_id || null),
      data.is_radius !== undefined && data.is_radius !== null && data.is_radius !== '' ? strictFlag(data.is_radius, 'is_radius') : (prev.is_radius !== undefined && prev.is_radius !== null ? prev.is_radius : 1),
      nextNoBroadcastTagihan,
      id
    );
    if (result.changes !== 1) {
      const e = new Error('Data pelanggan berubah bersamaan; muat ulang sebelum menyimpan.');
      e.statusCode = 409; throw e;
    }
    if (resetPromo42) {
      db.prepare('UPDATE customers SET promo_cycles_used = 0 WHERE id=?').run(id);
    }
    if (Object.keys(sensitiveChanges41).length) {
      const auditOk42 = require('./auditTrailService').logAuditTrail({
        action: 'CUSTOMER_MONEY_FIELDS_CHANGE', entity_type: 'customer',
        entity_id: String(id),
        actor_type: data._actor_type || 'admin',
        actor_name: data._actor_name || 'Admin',
        details: { customerName: prev.name || '', changes: sensitiveChanges41 } });
      if (auditOk42 === false && data._requireMoneyConfirm) {
        throw new Error('Audit perubahan pelanggan gagal dicatat; perubahan dibatalkan.');
      }
    }
    if (expiredChanged42 && expiredAt && prevExpired42 && expiredAt > prevExpired42) {
      const auditOk42 = require('./auditTrailService').logAuditTrail({
        action: 'CUSTOMER_EXPIRED_EXTEND', entity_type: 'customer',
        entity_id: String(id),
        actor_type: data._actor_type || 'admin',
        actor_name: data._actor_name || 'Admin',
        details: { from: prevExpired42, to: expiredAt,
          reason: String(data.expired_at_reason || '') } });
      if (auditOk42 === false && data._requireMoneyConfirm) {
        throw new Error('Audit masa aktif gagal dicatat; perubahan dibatalkan.');
      }
    }
    return result;
  };
  result = typeof db.transaction === 'function'
    ? db.transaction(applyCustomerUpdate42)() : applyCustomerUpdate42();
  let updatedRow = null;
  try {
    updatedRow = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  } catch (_) {}
  return attachPppoeSync(result, prev, updatedRow || { id }, data);
}

function updateCustomerCablePath(id, path) {
  // Makna cable_path seragam dengan topologi: HANYA titik belok interior.
  // Editor lama mengirim polyline penuh [pelanggan,...,ODP]; endpoint yang
  // sama dengan koordinat pelanggan/ODP dibuang di sini juga (pengaman).
  const cust = db.prepare('SELECT lat,lng,odp_id FROM customers WHERE id=?').get(id);
  if (!cust) throw new Error('Pelanggan tidak ditemukan.');
  let pts = [];
  try { pts = typeof path === 'string' ? JSON.parse(path || '[]') : (path || []); } catch (_) { throw new Error('Titik belok kabel tidak valid.'); }
  if (!Array.isArray(pts)) throw new Error('Titik belok kabel tidak valid.');
  const coord = (lat,lng) => {
    if (lat===null||lat===undefined||lng===null||lng===undefined||String(lat).trim()===''||String(lng).trim()==='') return null;
    const a=Number(lat),b=Number(lng);
    return Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a)<=90&&Math.abs(b)<=180&&!(a===0&&b===0)?[a,b]:null;
  };
  const custPt = coord(cust.lat,cust.lng);
  let odpPt = null;
  if (cust.odp_id) {
    try { const o=db.prepare('SELECT lat,lng FROM odps WHERE id=?').get(cust.odp_id); if(o) odpPt=coord(o.lat,o.lng); } catch (_) {}
  }
  const same=(a,b)=>a&&b&&Math.abs(a[0]-b[0])<1e-7&&Math.abs(a[1]-b[1])<1e-7;
  const bends=[];
  for (const p of pts) {
    const c=Array.isArray(p)?coord(p[0],p[1]):coord(p&&p.lat,p&&p.lng);
    if (!c) throw new Error('Titik belok kabel tidak valid.');
    if (same(c,custPt)||same(c,odpPt)) continue;
    if (bends.length&&same(c,bends[bends.length-1])) continue;
    bends.push(c);
  }
  return db.prepare('UPDATE customers SET cable_path = ? WHERE id = ?')
    .run(bends.length?JSON.stringify(bends.slice(0,200)):null, id);
}

async function deleteCustomer(id) {
  const cid43 = strictPositiveId(id);
  if (cid43 === null) { const e = new Error('ID pelanggan wajib angka bulat positif.'); e.statusCode = 400; throw e; }
  id = cid43;
  require('./moneyAudit34Service').assertNotMaintenance(db, 'hapus pelanggan');
  const customer = getCustomerById(id);
  if (!customer) { const e = new Error('Pelanggan tidak ditemukan.'); e.statusCode = 404; throw e; }
  // Audit32+43: riwayat/saldo/pending = jangan hapus (FK cascade
  // menghapus invoice+collector). Nonaktifkan saja. Pemeriksaan
  // yang gagal dibaca TIDAK dianggap kosong, dan pemeriksaan
  // diulang sesudah await MikroTik tepat sebelum DELETE:
  // topup/tagihan yang masuk di celah await tidak ikut terhapus.
  const assertDeletable43 = (cust) => {
    const cnt = (sql) => {
      const row = db.prepare(sql).get(id);
      const c = Number(row?.c);
      if (!Number.isSafeInteger(c) || c < 0) throw new Error('riwayat tidak terbaca');
      return c;
    };
    let invC, colC, topC;
    try {
      invC = cnt('SELECT COUNT(*) c FROM invoices WHERE customer_id=?');
      colC = cnt('SELECT COUNT(*) c FROM collector_payment_requests WHERE customer_id=?');
      topC = cnt('SELECT COUNT(*) c FROM customer_topup_requests WHERE customer_id=?');
    } catch (_) {
      const e = new Error('Riwayat pelanggan belum terbaca utuh; hapus ditahan, nonaktifkan saja agar riwayat utuh.');
      e.statusCode = 409; throw e;
    }
    const bal = strictBalance(cust.balance ?? 0);
    if (bal === null || bal !== 0 || invC > 0 || colC > 0 || topC > 0) {
      const e = new Error(`Pelanggan tidak boleh dihapus: saldo Rp ${(bal || 0).toLocaleString('id-ID')}, ${invC} tagihan, ${colC} pengajuan kolektor, ${topC} riwayat saldo. Nonaktifkan saja agar riwayat utuh.`);
      e.statusCode = 409; throw e;
    }
  };
  assertDeletable43(customer);
  const mikrotikSvc = require('./mikrotikService');
  
  // WARNING: Check if customer has MikroTik connections without router_id
  // Audit44 integrasi: connection_type legacy kapital/spasi
  // sama definisi aktivasi (#5); ' Static ' tetap dibersihkan.
  const connType44 = normalizeConnectionType44(customer?.connection_type);
  const hasMikrotikConnection = customer && (
    connType44 === 'pppoe' && customer.pppoe_username
    || connType44 === 'static' && customer.static_ip
    || connType44 === 'hotspot' && customer.hotspot_username
  );
  
  if (hasMikrotikConnection && !customer.router_id) {
    logger.warn(`[deleteCustomer] Pelanggan "${customer.name}" (ID: ${id}) memiliki koneksi ${customer.connection_type} tapi router_id NULL. Akun tidak akan dihapus dari MikroTik.`);
  }
  
  // Remove static IP if connection type is static
  if (customer && connType44 === 'static' && customer.static_ip && customer.router_id) {
    try {
      await mikrotikSvc.removeStaticIp(customer.static_ip, customer.router_id);
    } catch (e) {
      console.error('Failed to remove static IP from MikroTik during customer deletion:', e);
    }
  }
  
  // CATATAN: Sesuai permintaan, akun/secret PPPoE di MikroTik TIDAK dihapus saat pelanggan dihapus
  // agar data user PPPoE di MikroTik tetap aman dan tidak terhapus.
  if (customer && connType44 === 'pppoe' && customer.pppoe_username) {
    logger.info(`[deleteCustomer] Pelanggan "${customer.name}" dihapus dari billing. Akun PPPoE "${customer.pppoe_username}" di MikroTik dipertahankan.`);
  }

  // Remove Hotspot user if connection type is hotspot and username exists
  if (customer && connType44 === 'hotspot' && customer.hotspot_username && customer.router_id) {
    try {
      // Get hotspot user to find the ID
      const hotspotUser = await mikrotikSvc.getHotspotUserByName(customer.hotspot_username, customer.router_id);
      
      if (hotspotUser && hotspotUser.id) {
        await mikrotikSvc.deleteHotspotUser(hotspotUser.id, customer.router_id);
        console.log(`Successfully removed Hotspot user ${customer.hotspot_username} from MikroTik`);
      } else {
        console.warn(`Hotspot user ${customer.hotspot_username} not found in MikroTik`);
      }
    } catch (e) {
      console.error('Failed to remove Hotspot user from MikroTik during customer deletion:', e);
    }
  }
  
  let r;
  const applyDelete43 = () => {
    const fresh = getCustomerById(id);
    if (!fresh) { const e = new Error('Pelanggan tidak ditemukan.'); e.statusCode = 404; throw e; }
    assertDeletable43(fresh);
    r = db.prepare('DELETE FROM customers WHERE id=?').run(id);
    if (r.changes !== 1) { const e = new Error('Pelanggan berubah saat dihapus.'); e.statusCode = 409; throw e; }
  };
  if (typeof db.transaction === 'function') db.transaction(applyDelete43)();
  else applyDelete43();
  return r;
}

/* Audit42 #3: hapus pelanggan dari web = status inactive.
 * Tagihan, saldo, pengajuan kolektor, dan riwayat topup utuh.
 * Keputusan Imam 29 Des 2026: Nonaktif = offline putus
 * layanan (bukan isolir): secret PPPoE/user hotspot
 * dinonaktifkan + sesi diputus, static IP ditutup address
 * list isolir. Akun MikroTik tidak dihapus agar bisa
 * diaktifkan lagi; kegagalan MikroTik jujur + retry cron
 * berpenanda nonaktif, bukan klaim offline palsu. */
function deactivateCustomer(id) {
  const cid = strictPositiveId(id);
  if (cid === null) {
    const e = new Error('ID pelanggan wajib angka bulat positif.');
    e.statusCode = 400; throw e;
  }
  const customer = getCustomerById(cid);
  if (!customer) {
    const e = new Error('Pelanggan tidak ditemukan.');
    e.statusCode = 404; throw e;
  }
  const prevStatus = String(customer.status || '').trim().toLowerCase();
  if (prevStatus === 'inactive') {
    // Sudah nonaktif pun jaringan dipastikan offline (pelanggan
    // yang dinonaktifkan sebelum aturan ini bisa masih online).
    return attachDeactivateNetwork(
      { changes: 0, alreadyInactive: true,
        row: { id: cid, name: customer.name, status: prevStatus } }, [cid]);
  }
  const r = db.prepare("UPDATE customers SET status='inactive' WHERE id=?").run(cid);
  return attachDeactivateNetwork(
    { changes: r.changes, alreadyInactive: false,
      row: { id: cid, name: customer.name, status: prevStatus } }, [cid]);
}
function bulkDeactivateCustomers(ids) {
  if (!Array.isArray(ids) || !ids.length) {
    const e = new Error('Pilih minimal satu pelanggan.');
    e.statusCode = 400; throw e;
  }
  const unique = [...new Set(ids.map((v) => strictPositiveId(v)))];
  if (unique.some((v) => v === null)) {
    const e = new Error('Daftar pelanggan berisi ID tidak valid; tidak ada yang dinonaktifkan.');
    e.statusCode = 400; throw e;
  }
  const rows = unique.map((id) => {
    const c = getCustomerById(id);
    if (!c) {
      const e = new Error('Pelanggan #' + id + ' tidak ditemukan; tidak ada yang dinonaktifkan.');
      e.statusCode = 404; throw e;
    }
    return { id, name: c.name,
      statusNorm: String(c.status || '').trim().toLowerCase() };
  });
  let changes = 0;
  const apply = () => {
    for (const row of rows) {
      if (row.statusNorm !== 'inactive') {
        changes += db.prepare(
          "UPDATE customers SET status='inactive' WHERE id=?").run(row.id).changes;
      }
    }
  };
  if (typeof db.transaction === 'function') db.transaction(apply)();
  else apply();
  return attachDeactivateNetwork(
    { changes, alreadyInactive: rows.length - changes, rows },
    rows.map((r) => r.id));
}

async function bulkDeleteCustomers(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  let deleted = 0;
  for (const id of ids) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || numId <= 0) continue;
    try {
      const r = await deleteCustomer(numId);
      deleted += Number(r?.changes || 0); // Audit32: changes nyata saja
    } catch (e) {
      logger.error(`[bulkDeleteCustomers] Gagal menghapus pelanggan ${numId}: ${e.message}`);
    }
  }
  return deleted;
}

function getCustomerStats() {
  // Definisi tunggal semua menu: total = SEMUA pelanggan (termasuk nonaktif &
  // ditangguhkan); active = status 'active' SAJA (sama dengan filter Aktif di
  // daftar pelanggan — dulu ditangguhkan ikut terhitung sehingga kartu Aktif
  // tidak sama dengan daftar hasil kliknya). Rekonsiliasi:
  // total = active + ditangguhkan + suspended + inactive + other.
  const total        = db.prepare('SELECT COUNT(*) as c FROM customers').get().c;
  // Audit44 integrasi: alias legacy (#5) ikut kelompoknya sama
  // dashboardSnapshot (Diisolir=suspended+isolated+isolir/
  // terisolir, aktif=active/aktif, dst) agar kartu=daftar klik.
  const active       = db.prepare("SELECT COUNT(*) as c FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif')").get().c;
  const ditangguhkan = db.prepare("SELECT COUNT(*) as c FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('ditangguhkan','deferred','paused')").get().c;
  const suspended    = db.prepare("SELECT COUNT(*) as c FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('suspended','isolated','isolir','terisolir')").get().c;
  const inactive     = db.prepare("SELECT COUNT(*) as c FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('inactive','nonaktif')").get().c;
  return {
    total,
    active,
    ditangguhkan,
    suspended,
    inactive,
    other: Math.max(0, total - active - ditangguhkan - suspended - inactive),
  };
}

// ─── PACKAGES ────────────────────────────────────────────────
function getAllPackages(routerId = null) {
  const rId = routerId ? Number(routerId) : null;
  try {
    if (rId && rId > 0) {
      return db.prepare(`
        SELECT p.*, r.name as router_name, COUNT(c.id) as customer_count
        FROM packages p 
        LEFT JOIN customers c ON c.package_id = p.id
        LEFT JOIN routers r ON p.router_id = r.id
        WHERE p.router_id IS NULL OR p.router_id = ?
        GROUP BY p.id ORDER BY p.price ASC
      `).all(rId);
    }
    return db.prepare(`
      SELECT p.*, r.name as router_name, COUNT(c.id) as customer_count
      FROM packages p 
      LEFT JOIN customers c ON c.package_id = p.id
      LEFT JOIN routers r ON p.router_id = r.id
      GROUP BY p.id ORDER BY p.price ASC
    `).all();
  } catch (e) {
    if (String(e?.message || '').includes('no such column')) {
      return db.prepare(`
        SELECT p.*, NULL as router_name, COUNT(c.id) as customer_count
        FROM packages p 
        LEFT JOIN customers c ON c.package_id = p.id
        GROUP BY p.id ORDER BY p.price ASC
      `).all();
    }
    throw e;
  }
}

function getPackageById(id) {
  return db.prepare('SELECT * FROM packages WHERE id=?').get(id);
}

function validPackageRouterId(raw) {
  // Audit43 #7: kosong/all (huruf apa pun) = semua router.
  // Selain itu ID bulat positif ketat yang benar-benar ada:
  // '1abc'/'1.5'/true/[1] tidak dipotong parseInt jadi router 1.
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' &&
      (raw.trim() === '' || raw.trim().toLowerCase() === 'all')) return null;
  const id = strictPositiveId(raw);
  if (id === null) throw new Error('Router paket tidak valid. Pilih router yang ada atau Semua router.');
  const row = db.prepare('SELECT id FROM routers WHERE id=?').get(id);
  if (!row) throw new Error('Router paket tidak ditemukan.');
  return id;
}
function packageIsActive(raw, fallback = 1) {
  return moneyStatus42.strictMoneyBooleanInt(raw, 'is_active', fallback);
}
function packageFlag42(data, key, fallback) {
  return moneyStatus42.strictMoneyBooleanInt(data[key], key, fallback);
}
function packageBillingType42(raw, fallback) {
  if (raw === undefined || raw === null ||
      (typeof raw === 'string' && raw.trim() === '')) return fallback;
  const normalized = moneyStatus42.normalizeBillingType(raw);
  if (!normalized) {
    const e = new Error('Tipe billing paket wajib prepaid/prabayar atau postpaid/pascabayar. Paket tidak diubah.');
    e.statusCode = 400; throw e;
  }
  return normalized;
}
function validSpeedKbps(raw, label, fallbackKbps) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallbackKbps !== undefined ? fallbackKbps : 0;
  }
  const { parseMbpsToKbps } = require('../utils/moneyRolePolicy');
  const kbps = parseMbpsToKbps(raw);
  if (kbps === null) throw new Error(label + ' wajib angka 0-10000 Mbps. Nilai lama tidak diubah.');
  return kbps;
}
function strictPackageInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string' && /^-?(0|[1-9]\d*)$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function validPackagePrice(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (fallback !== undefined) return fallback;
    throw new Error('Harga paket wajib diisi.');
  }
  const n = strictPackageInt(raw);
  if (n === null || n < 0 || n > 100000000) throw new Error('Harga paket wajib angka bulat Rp0..100.000.000.');
  return n;
}
function validPromoCycles(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback !== undefined ? fallback : 0;
  }
  const n = strictPackageInt(raw);
  if (n === null || n < 0 || n > 120) {
    throw new Error('Siklus promo wajib angka bulat 0-120. Paket tidak diubah.');
  }
  return n;
}
function validPackagePercent(raw, fallback, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
    throw new Error(label + ' wajib persen 0-100. Paket tidak diubah.');
  }
  const text = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof text === 'string' && !/^-?\d+(\.\d+)?$/.test(text)) {
    throw new Error(label + ' wajib persen 0-100. Paket tidak diubah.');
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(label + ' wajib persen 0-100. Paket tidak diubah.');
  }
  return n;
}
function validDurationDays(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback !== undefined ? fallback : 30;
  }
  const n = strictPackageInt(raw);
  if (n === null || n < 1 || n > 3650) {
    throw new Error('Durasi paket wajib angka bulat 1-3650 hari. Paket tidak diubah.');
  }
  return n;
}
function validFupLimitGb(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback !== undefined ? fallback : 0;
  }
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
    throw new Error('Batas FUP wajib angka 0 atau lebih.');
  }
  const text = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof text === 'string' && !/^\d+(\.\d+)?$/.test(text)) {
    throw new Error('Batas FUP wajib angka 0 atau lebih.');
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) {
    throw new Error('Batas FUP wajib angka 0 atau lebih.');
  }
  return n;
}
function assertPackageNameUnique(name, routerId, selfId = 0) {
  const dup = db.prepare(`SELECT id FROM packages WHERE LOWER(TRIM(name))=LOWER(TRIM(?))
    AND COALESCE(router_id,0)=COALESCE(?,0) AND id<>? LIMIT 1`).get(name, routerId, selfId);
  if (dup) throw new Error('Nama paket sudah dipakai di router ini (nama = profile PPPoE, tidak boleh duplikat).');
}
function createPackage(data) {
  if (!String(data.name || '').trim()) throw new Error('Nama paket wajib diisi.');
  const down = validSpeedKbps(data.speed_down, 'Kecepatan download');
  const up = validSpeedKbps(data.speed_up, 'Kecepatan upload');
  const down_upto = validSpeedKbps(data.speed_down_upto, 'Kecepatan download upto');
  const up_upto = validSpeedKbps(data.speed_up_upto, 'Kecepatan upload upto');
  const n_down = validSpeedKbps(data.night_speed_down, 'Kecepatan malam download');
  const n_up = validSpeedKbps(data.night_speed_up, 'Kecepatan malam upload');
  const f_down = validSpeedKbps(data.fup_speed_down, 'Kecepatan FUP');
  const f_limit = validFupLimitGb(data.fup_limit_gb, 0);

  const promoPrice = parsePromoPrice(data.promo_price);
  const promoCycles = validPromoCycles(data.promo_cycles, 0);
  const prorateFirst = packageFlag42(data, 'prorate_first_invoice', 0);
  const usePpn = packageFlag42(data, 'use_ppn', 0);
  const ppnPercentage = validPackagePercent(data.ppn_percentage, 11.0, 'PPN');
  const useUso = packageFlag42(data, 'use_uso', 0);
  const usoPercentage = validPackagePercent(data.uso_percentage, 1.75, 'USO');
  const routerId = validPackageRouterId(data.router_id);
  assertPackageNameUnique(String(data.name).trim(), routerId, 0);
  if (promoPrice !== null && promoPrice > validPackagePrice(data.price))
    throw new Error('Harga promo tidak boleh lebih mahal dari harga normal.');
  const billingType = packageBillingType42(data.billing_type, 'postpaid');
  const durationDays = validDurationDays(data.duration_days, 30);

  return db.prepare(`
    INSERT INTO packages (
      name, price, promo_price, promo_cycles, prorate_first_invoice,
      speed_down, speed_up, speed_down_upto, speed_up_upto,
      use_night_speed, night_profile_name, night_speed_down, night_speed_up, 
      use_fup, fup_profile_name, fup_limit_gb, fup_speed_down, 
      description, is_active,
      billing_type, duration_days,
      use_ppn, ppn_percentage, use_uso, uso_percentage, router_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(data.name).trim(), validPackagePrice(data.price), promoPrice, promoCycles, prorateFirst,
    down, up, down_upto, up_upto,
    packageFlag42(data, 'use_night_speed', 0), data.night_profile_name || null, n_down, n_up,
    packageFlag42(data, 'use_fup', 0), data.fup_profile_name || null, f_limit, f_down,
    data.description || '', packageIsActive(data.is_active, 1),
    billingType, durationDays,
    usePpn, ppnPercentage, useUso, usoPercentage, routerId
  );
}

function parsePromoPrice(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  // Harga promo integer ketat: desimal/teks ekor/negatif ditolak
  // terang, bukan dipotong parseInt atau diam-diam dihilangkan.
  const n = strictPackageInt(raw);
  if (n === null || n < 0 || n > 100000000) {
    throw new Error('Harga promo wajib angka bulat Rp0..100.000.000, atau kosong. Paket tidak diubah.');
  }
  return n;
}

function updatePackage(id, data) {
  const prevPkg = db.prepare('SELECT * FROM packages WHERE id=?').get(id);
  if (!prevPkg) throw new Error('Paket tidak ditemukan. Muat ulang daftar paket.');
  const keepPkg = (key, fallback) => (data[key] !== undefined && data[key] !== null && data[key] !== '')
    ? data[key] : (prevPkg[key] !== undefined && prevPkg[key] !== null ? prevPkg[key] : fallback);
  if (packageIsActive(prevPkg.is_active, 1) && !packageIsActive(data.is_active, prevPkg.is_active)) {
    const used = db.prepare('SELECT COUNT(*) AS c FROM customers WHERE package_id=?').get(id)?.c || 0;
    if (used > 0) throw new Error(`Paket masih dipakai ${used} pelanggan. Pindahkan pelanggan dulu sebelum menonaktifkan paket.`);
  }
  const down = validSpeedKbps(data.speed_down, 'Kecepatan download', prevPkg.speed_down || 0);
  const up = validSpeedKbps(data.speed_up, 'Kecepatan upload', prevPkg.speed_up || 0);
  const down_upto = validSpeedKbps(data.speed_down_upto, 'Kecepatan download upto', prevPkg.speed_down_upto || 0);
  const up_upto = validSpeedKbps(data.speed_up_upto, 'Kecepatan upload upto', prevPkg.speed_up_upto || 0);
  const n_down = validSpeedKbps(data.night_speed_down, 'Kecepatan malam download', prevPkg.night_speed_down || 0);
  const n_up = validSpeedKbps(data.night_speed_up, 'Kecepatan malam upload', prevPkg.night_speed_up || 0);
  const f_down = validSpeedKbps(data.fup_speed_down, 'Kecepatan FUP', prevPkg.fup_speed_down || 0);
  const f_limit = validFupLimitGb(data.fup_limit_gb, prevPkg.fup_limit_gb || 0);
  const promoPrice = data.promo_price === undefined
    ? parsePromoPrice(prevPkg.promo_price) : parsePromoPrice(data.promo_price);
  const promoCycles = validPromoCycles(data.promo_cycles,
    strictPackageInt(prevPkg.promo_cycles) ?? 0);
  const prorateFirst = packageFlag42(data, 'prorate_first_invoice', prevPkg.prorate_first_invoice);
  const usePpn = packageFlag42(data, 'use_ppn', prevPkg.use_ppn);
  // Audit42 integrasi: persen lama kosong/null dipertahankan
  // apa adanya (badge "belum terbaca"); edit nama tidak boleh
  // diam-diam mengisi 11% yang mengubah tagihan berikutnya.
  const ppnPercentage = (data.ppn_percentage === undefined ||
      data.ppn_percentage === '')
    ? (prevPkg.ppn_percentage ?? null)
    : validPackagePercent(data.ppn_percentage, 11.0, 'PPN');
  const useUso = packageFlag42(data, 'use_uso', prevPkg.use_uso);
  const usoPercentage = (data.uso_percentage === undefined ||
      data.uso_percentage === '')
    ? (prevPkg.uso_percentage ?? null)
    : validPackagePercent(data.uso_percentage, 1.75, 'USO');
  const routerId = data.router_id === undefined ? (prevPkg.router_id || null) : validPackageRouterId(data.router_id);
  assertPackageNameUnique(String(keepPkg('name', '')).trim(), routerId, id);
  if (promoPrice !== null && promoPrice > validPackagePrice(data.price, prevPkg.price))
    throw new Error('Harga promo tidak boleh lebih mahal dari harga normal.');
  const billingType = packageBillingType42(data.billing_type,
    moneyStatus42.normalizeBillingType(prevPkg.billing_type) ||
      prevPkg.billing_type || 'postpaid');
  const durationDays = validDurationDays(data.duration_days,
    strictPackageInt(prevPkg.duration_days) ?? 30);

  return db.prepare(`
    UPDATE packages 
    SET name=?, price=?, promo_price=?, promo_cycles=?, prorate_first_invoice=?,
        speed_down=?, speed_up=?, speed_down_upto=?, speed_up_upto=?,
        use_night_speed=?, night_profile_name=?, night_speed_down=?, night_speed_up=?, 
        use_fup=?, fup_profile_name=?, fup_limit_gb=?, fup_speed_down=?, 
        description=?, is_active=?,
        billing_type=?, duration_days=?,
        use_ppn=?, ppn_percentage=?, use_uso=?, uso_percentage=?, router_id=?
    WHERE id=?
  `).run(
    String(keepPkg('name', '')).trim(), validPackagePrice(data.price, prevPkg.price), promoPrice, promoCycles, prorateFirst,
    down, up, down_upto, up_upto,
    packageFlag42(data, 'use_night_speed', prevPkg.use_night_speed),
    data.night_profile_name === undefined ? prevPkg.night_profile_name : (data.night_profile_name || null), n_down, n_up,
    packageFlag42(data, 'use_fup', prevPkg.use_fup),
    data.fup_profile_name === undefined ? prevPkg.fup_profile_name : (data.fup_profile_name || null), f_limit, f_down,
    data.description === undefined ? (prevPkg.description || '') : (data.description || ''),
    packageIsActive(data.is_active, moneyStatus42.moneyBooleanInt(prevPkg.is_active, 0)), // Audit45 #2
    billingType, durationDays,
    usePpn, ppnPercentage, useUso, usoPercentage, routerId,
    id
  );
}

function deletePackage(id) {
  // Audit40 #4: hapus paket ditahan selama maintenance.
  require('./moneyAudit34Service').assertNotMaintenance(db, 'hapus paket');
  const pkg = getPackageById(id);
  if (!pkg) { const e = new Error('Paket tidak ditemukan.'); e.statusCode = 404; throw e; }
  const used = db.prepare('SELECT COUNT(*) c FROM customers WHERE package_id=?').get(id)?.c || 0;
  if (used > 0) { const e = new Error(`Paket masih dipakai ${used} pelanggan; pindahkan dulu atau nonaktifkan.`); e.statusCode = 409; throw e; }
  const r = db.prepare('DELETE FROM packages WHERE id=?').run(id);
  if (r.changes !== 1) { const e = new Error('Paket berubah saat dihapus.'); e.statusCode = 409; throw e; }
  return r;
}

function normalizePhoneDigits(v) {
  // P1-4: 08../628../+628../812.. nomor yang sama.
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}

// Normalisasi nomor Indonesia sama moneyPolicy.normalizePhoneId:
// 08.. / 8.. / 628.. / +628.. menjadi 628...
function normalizePhoneIdDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('62')) return d;
  if (d.startsWith('0')) return '62' + d.slice(1);
  if (d.startsWith('8')) return '62' + d;
  return d;
}

/**
 * Cari pelanggan dari banyak bentuk identitas.
 * Tanpa opsi: perilaku lama utuh (telepon persis, tag, PPPoE, MAC,
 * ID numerik <8 digit) untuk pemanggil terautentikasi
 * (admin/teknisi/seller/Telegram/sesi yang sudah sah).
 * options.publicLogin (login portal publik, audit putaran 22):
 * HANYA nomor WhatsApp / tag / username PPPoE persis seperti cek
 * tagihan publik — potongan nomor >=9 digit yang cocok tunggal,
 * atau tag/PPPoE persis (tanpa peduli huruf besar/kecil) yang
 * cocok tunggal. ID numerik mentah, MAC, dan tebakan berurutan
 * tidak pernah menjadi sesi/OTP dari jalur publik.
 * options.allowNumericId / allowMac=false menutup dua jalur itu
 * saja tanpa mengubah jalur lain.
 */
function findCustomersBySharedPhone(val){ const digits=String(val||'').replace(/\D/g,''); if(digits.length<9) return []; const suffix=normalizePhoneIdDigits(digits).slice(-9); const rows=db.prepare('SELECT id,phone FROM customers WHERE phone LIKE ?').all('%'+suffix.slice(-6)); return rows.filter(r=>normalizePhoneIdDigits(r.phone).endsWith(suffix)).map(r=>getCustomerById(r.id)).filter(Boolean); }
function findCustomerByAny(val, options) {
  if (!val) return null;
  const cleanVal = val.toString().trim();
  const opts = (options && typeof options === 'object') ? options : {};
  const publicLogin = opts.publicLogin === true;
  const allowNumericId = !publicLogin && opts.allowNumericId !== false;
  const allowMac = !publicLogin && opts.allowMac !== false;

  if (publicLogin) {
    if (!cleanVal || cleanVal.length > 64) return null;
    const digits = cleanVal.replace(/\D/g, '');
    if (/^\+?[\d\s.()/-]+$/.test(cleanVal)) {
      // Berbentuk nomor: ID angka pendek (<9 digit) langsung gugur,
      // tidak jatuh ke pencarian ID/tag/PPPoE numerik.
      if (digits.length < 9) return null;
      const suffix = normalizePhoneIdDigits(digits).slice(-9);
      const rows = db.prepare('SELECT id, phone FROM customers WHERE phone LIKE ?')
        .all('%' + suffix.slice(-6));
      const hits = rows.filter((r) =>
        normalizePhoneIdDigits(r.phone).endsWith(suffix));
      if (hits.length !== 1) return null;
      return getCustomerById(hits[0].id) || null;
    }
    if (cleanVal.length < 4 || /\s/.test(cleanVal)) return null;
    const rows = db.prepare(
      'SELECT id FROM customers WHERE LOWER(pppoe_username) = LOWER(?) OR LOWER(genieacs_tag) = LOWER(?) LIMIT 2'
    ).all(cleanVal, cleanVal);
    if (!rows || rows.length !== 1) return null;
    return getCustomerById(rows[0].id) || null;
  }

  // Audit37 #8 + Audit38 #1: identitas perangkat SATU
  // definisi dengan daftar/perintah
  // (techAudit32Guard.resolveDeviceCustomer): tag/PPPoE/
  // hotspot/serial ONU persis tidak peka huruf ATAU MAC utuh
  // persis (semua format pemisah), digabung sebelum memilih.
  // Tag pelanggan A yang sama dengan hotspot/MAC pelanggan B
  // = ambigu, bukan A menang karena dicek duluan. Prefix
  // MAC/OUI dan potongan serial tidak pernah jadi identitas.
  const { normalizeMacFull } = require('../utils/techAudit32Guard');
  const macNorm = allowMac ? normalizeMacFull(cleanVal) : null;
  const identityQuery = (withHotspotSerial) => {
    const cols = withHotspotSerial
      ? 'id, genieacs_tag, pppoe_username, hotspot_username, onu_sn, mac_address'
      : 'id, genieacs_tag, pppoe_username, mac_address';
    const exactCols = withHotspotSerial
      ? ['genieacs_tag', 'pppoe_username', 'hotspot_username', 'onu_sn']
      : ['genieacs_tag', 'pppoe_username'];
    const exactSql = exactCols.map((col) =>
      `(TRIM(COALESCE(${col}, '')) != '' AND LOWER(TRIM(${col})) = LOWER(?))`
    ).join(' OR ');
    const macCols = ['mac_address', ...exactCols];
    const macSql = macNorm ? ' OR ' + macCols.map((col) =>
      `REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), ':', ''), '-', ''), '.', '') = ?`
    ).join(' OR ') : '';
    return db.prepare(
      `SELECT ${cols} FROM customers WHERE ${exactSql}${macSql}`
    ).all(...exactCols.map(() => cleanVal),
      ...(macNorm ? macCols.map(() => macNorm) : []));
  };
  let identityRows;
  try {
    identityRows = identityQuery(true);
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message || e))) throw e;
    identityRows = identityQuery(false);
  }
  const lowerVal = cleanVal.toLowerCase();
  const identityHits = [...new Map((identityRows || [])
    .filter((r) => {
      const fields = [r.genieacs_tag, r.pppoe_username,
        r.hotspot_username, r.onu_sn];
      return fields.some((v) =>
          String(v || '').trim() !== '' &&
          String(v || '').trim().toLowerCase() === lowerVal) ||
        (macNorm && (normalizeMacFull(r.mac_address) === macNorm ||
          fields.some((v) => normalizeMacFull(v) === macNorm)));
    })
    .map((r) => [Number(r.id), r])).values()];

  // 1. Telepon: hanya bila input memang berbentuk nomor (tag
  // berstrip/titik tidak boleh ikut terpotong jadi digit
  // telepon; MAC berhuruf/pemisah bukan nomor).
  const phoneDigits = cleanVal.replace(/\D/g, '');
  let phoneHits = [];
  if (!macNorm || /^\d{12}$/.test(cleanVal)) {
    if (/^\+?[\d\s.()/-]+$/.test(cleanVal) && phoneDigits.length >= 9 &&
        !(macNorm && /[:-]/.test(cleanVal))) {
      const wanted = normalizePhoneDigits(cleanVal);
      const suffix = wanted.slice(-9);
      const rows = db.prepare('SELECT id, phone FROM customers WHERE phone LIKE ?').all(`%${suffix}`);
      // Verifikasi persis sesudah normalisasi 0<->62.
      // Audit36 integrasi: nomor sama di >1 pelanggan =
      // ambigu, jangan pilih baris pertama.
      const hits = rows.filter((r) => normalizePhoneDigits(r.phone) === wanted);
      phoneHits = [...new Map(hits.map((r) => [Number(r.id), r])).values()];
    }
  }
  const unionIds = new Set([
    ...identityHits.map((r) => Number(r.id)),
    ...phoneHits.map((r) => Number(r.id))
  ]);
  if (unionIds.size === 1) {
    return getCustomerById([...unionIds][0]);
  }
  if (unionIds.size > 1) return null;

  // 5. Try ID if numeric (hanya pemanggil terautentikasi; jalur
  //    publik memakai publicLogin di atas dan tidak sampai sini)
  if (allowNumericId && /^\d+$/.test(cleanVal) && cleanVal.length < 8) {
    const c = getCustomerById(parseInt(cleanVal));
    if (c) return c;
  }
  return null;
}

/**
 * Penanda persisten MikroTik gagal (isolir/buka isolir): status
 * lokal sudah berubah tetapi jaringan belum terbukti berubah.
 * Cron mengulang HANYA pelanggan berpenanda ini sampai MikroTik
 * berhasil; tanpa penanda tidak ada pengulangan/WA dobel.
 * Penanda di app_settings agar selamat restart server.
 */
function mikrotikRetryKey(kind, id) {
  return (kind === 'aktivasi' ? 'aktivasi_mikrotik_retry:' :
    kind === 'nonaktif' ? 'nonaktif_mikrotik_retry:' :
    'isolir_mikrotik_retry:') + Number(id);
}
function readMikrotikRetry(kind, id) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(mikrotikRetryKey(kind, id));
    if (!row) return null;
    const m = JSON.parse(row.value || '{}');
    return { at: m.at || null, error: String(m.error || ''),
      manual: m.manual === true };
  } catch (_) { return null; }
}
function markMikrotikRetry(kind, id, error, opts = {}) {
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME)`);
    // Asal isolir dicatat di penanda: isolir MANUAL eksplisit
    // wajib bisa diselesaikan retry walau auto_isolate=0
    // (Bebas Isolir) / saklar global mati, sedangkan retry
    // isolir otomatis tetap ditahan saklar itu. Penanda lama
    // yang sudah manual tidak turun jadi otomatis saat
    // ditandai ulang.
    const prevMarker = readMikrotikRetry(kind, id);
    const manual = opts.manual === true ||
      Boolean(prevMarker && prevMarker.manual);
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
      .run(mikrotikRetryKey(kind, id), JSON.stringify({
        at: new Date().toISOString(), manual,
        error: String(error || '').slice(0, 300) }));
  } catch (_) {}
}
function clearMikrotikRetry(kind, id) {
  try {
    db.prepare('DELETE FROM app_settings WHERE key = ?')
      .run(mikrotikRetryKey(kind, id));
  } catch (_) {}
}
function hasMikrotikRetry(kind, id) {
  try {
    return Boolean(db.prepare('SELECT key FROM app_settings WHERE key = ?')
      .get(mikrotikRetryKey(kind, id)));
  } catch (_) { return false; }
}
function listMikrotikRetryIds(kind) {
  try {
    const prefix = kind === 'aktivasi' ? 'aktivasi_mikrotik_retry:' :
      kind === 'nonaktif' ? 'nonaktif_mikrotik_retry:' :
      'isolir_mikrotik_retry:';
    const ids = db.prepare('SELECT key FROM app_settings WHERE key LIKE ?')
      .all(prefix + '%')
      .map((r) => Number(String(r.key).slice(prefix.length)))
      .filter((x) => Number.isSafeInteger(x) && x > 0);
    // Anomali 26 Des #5: WA isolir susulan yang jatuh tempo
    // ikut antre retry per jam yang sama.
    if (kind === 'isolir') {
      for (const id of listIsolirWaRetryIds()) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  } catch (_) { return []; }
}

/**
 * Anomali 26 Des #5: WA isolir gagal wajib retry terjadwal
 * nyata, bukan hanya klaim dilepas lalu pelanggan suspended
 * tidak pernah dapat WA susulan. Penanda persisten di
 * app_settings (selamat restart): percobaan, jadwal berikut,
 * tanggal kampanye klaim anti-dobel yang sama. Batas 5 kali
 * kirim; jam tenang 21.00-06.00 WIB dihormati (kategori isolir
 * bukan alert, jadi ditunda ke 06.05 tanpa menghabiskan
 * percobaan). Jadwal jalan menumpang cron retry per jam yang
 * sudah ada: listMikrotikRetryIds('isolir') ikut mengembalikan
 * pelanggan WA-retry yang jatuh tempo dan retrySuspendMikrotik
 * mengirim WA susulannya (cronService tidak diubah).
 */
const ISOLIR_WA_MAX_ATTEMPTS = 5;
function isolirWaRetryKey(id) { return 'isolir_wa_retry:' + Number(id); }
function wibParts(nowMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(nowMs));
  const o = {}; for (const x of parts) o[x.type] = Number(x.value);
  return o;
}
function isIsolirWaQuietHours(nowMs = Date.now()) {
  try { const h = wibParts(nowMs).hour; return h >= 21 || h < 6; }
  catch (_) { return false; }
}
function nextIsolirWaQuietEndMs(nowMs = Date.now()) {
  const w = wibParts(nowMs);
  // 06.05 WIB = 23.05 UTC hari sebelumnya.
  let end = Date.UTC(w.year, w.month - 1, w.day, 6 - 7, 5);
  if (end <= nowMs) end += 24 * 3600000;
  return end;
}
function readIsolirWaRetry(id) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(isolirWaRetryKey(id));
    if (!row) return null;
    const m = JSON.parse(row.value || '{}');
    return {
      attempts: Number(m.attempts) || 0,
      nextRetryTs: Number(m.nextRetryTs) || 0,
      campaignDate: String(m.campaignDate || todayLocalYmd()),
      mikrotikOk: m.mikrotikOk !== false,
      manual: m.manual === true,
      // Isolir BELUM terjadi: WA gagal menahan isolir (keputusan
      // Imam 30 Des 2026 no.1), pelanggan masih aktif sampai WA
      // terbukti terkirim. uncertain = hasil kirim tidak pasti,
      // klaim anti-dobel dipertahankan, bukan bukti terkirim.
      pendingIsolation: m.pendingIsolation === true,
      uncertain: m.uncertain === true,
      lastError: String(m.lastError || '')
    };
  } catch (_) { return null; }
}
function scheduleIsolirWaRetry(id, { attempts = 0, campaignDate = '',
    error = '', mikrotikOk = true, manual = false, nowMs = Date.now(),
    pendingIsolation, uncertain } = {}) {
  const delays = [30, 60, 120, 240, 240]; // menit per percobaan gagal
  let nextRetryTs = nowMs +
    delays[Math.min(Math.max(attempts, 0), delays.length - 1)] * 60000;
  if (isIsolirWaQuietHours(nextRetryTs) || isIsolirWaQuietHours(nowMs)) {
    nextRetryTs = Math.max(nextRetryTs, nextIsolirWaQuietEndMs(nowMs));
  }
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME)`);
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
      .run(isolirWaRetryKey(id), JSON.stringify({
        attempts, nextRetryTs,
        campaignDate: campaignDate || todayLocalYmd(),
        mikrotikOk: mikrotikOk !== false,
        manual: manual === true ||
          Boolean((readIsolirWaRetry(id) || {}).manual),
        pendingIsolation: pendingIsolation !== undefined
          ? pendingIsolation === true
          : Boolean((readIsolirWaRetry(id) || {}).pendingIsolation),
        uncertain: uncertain !== undefined
          ? uncertain === true
          : Boolean((readIsolirWaRetry(id) || {}).uncertain),
        lastError: String(error || '').slice(0, 300),
        at: new Date(nowMs).toISOString() }));
  } catch (_) {}
  return { attempts, nextRetryTs, campaignDate: campaignDate || todayLocalYmd() };
}
function clearIsolirWaRetry(id) {
  try {
    db.prepare('DELETE FROM app_settings WHERE key = ?')
      .run(isolirWaRetryKey(id));
  } catch (_) {}
}
function isolirWaRetryDecision(marker, nowMs = Date.now()) {
  if (!marker) return { due: false, exhausted: false, quiet: false };
  const exhausted = Number(marker.attempts || 0) >= ISOLIR_WA_MAX_ATTEMPTS;
  const quiet = isIsolirWaQuietHours(nowMs);
  return { exhausted, quiet,
    due: !exhausted && !quiet && Number(marker.nextRetryTs || 0) <= nowMs };
}
function listIsolirWaRetryIds(nowMs = Date.now()) {
  try {
    return db.prepare('SELECT key, value FROM app_settings WHERE key LIKE ?')
      .all('isolir_wa_retry:%')
      .map((r) => ({ id: Number(String(r.key).slice('isolir_wa_retry:'.length)),
        marker: (() => { try { return JSON.parse(r.value || '{}'); } catch (_) { return {}; } })() }))
      .filter((x) => Number.isSafeInteger(x.id) && x.id > 0 &&
        isolirWaRetryDecision(x.marker, nowMs).due)
      .map((x) => x.id);
  } catch (_) { return []; }
}

/**
 * Kunci jaringan per pelanggan: isolir/buka isolir pelanggan
 * yang sama tidak berjalan paralel (bayar + BUKA WA + admin
 * bersamaan). Antrian kedua membaca status terbaru sesudah
 * yang pertama selesai, lalu berhenti sebagai sudah-aktif/
 * sudah-terisolir tanpa menyentuh MikroTik lagi (tidak dobel).
 */
const _customerNetworkLocks = new Map();
function withCustomerNetworkLock(id, fn) {
  const key = String(Number(id) || id || '');
  const prev = _customerNetworkLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _customerNetworkLocks.set(key, run);
  run.catch(() => {}).finally(() => {
    if (_customerNetworkLocks.get(key) === run) {
      _customerNetworkLocks.delete(key);
    }
  });
  return run;
}

/** Terapkan isolir ke MikroTik saja (tanpa status/WA). Throw = gagal. */
async function applyMikrotikIsolir(customer) {
  const connType = normalizeConnectionType44(customer.connection_type || 'pppoe');
  const effectiveRouterId = getEffectiveRouterId(customer.router_id);
  const hasConn = connType === 'pppoe' && customer.pppoe_username ||
    connType === 'static' && customer.static_ip ||
    connType === 'hotspot' && customer.hotspot_username;
  if (hasConn && !effectiveRouterId) {
    throw new Error('router MikroTik tidak ditemukan');
  }
  const mikrotikSvc = require('./mikrotikService');
  if (connType === 'static' && customer.static_ip) {
    const pkg = getPackageById(customer.package_id);
    let limit = '5M/5M';
    if (pkg) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const upMbps = up > 0 ? Math.max(1, Math.round(up / 1000)) : 5;
      const downMbps = down > 0 ? Math.max(1, Math.round(down / 1000)) : 5;
      limit = `${upMbps}M/${downMbps}M`;
    }
    await mikrotikSvc.manageStaticIp({
      ip: customer.static_ip, name: customer.name, limit,
      isolate: true
    }, effectiveRouterId);
  } else if (connType === 'pppoe' && customer.pppoe_username) {
    const isolirProfile = customer.isolir_profile || 'isolir';
    // Hook address-list WAJIB terpasang SEBELUM profil diganti
    // + sesi diputus: modem reconnect seketika dengan profil
    // isolir, on-up hook yang baru dipasang sesudahnya tidak
    // menangkap sesi itu, IP tidak masuk LIST_ISOLIR dan
    // internet tetap jalan (laporan Imam 31 Des). Hook gagal
    // = isolir belum terbukti, throw agar retry + alert.
    if (effectiveRouterId &&
        typeof mikrotikSvc.ensurePppProfileIsolirAddressListHook === 'function') {
      const hook = await mikrotikSvc.ensurePppProfileIsolirAddressListHook(
        isolirProfile, effectiveRouterId);
      if (!hook || hook.ok !== true) {
        throw new Error('Hook profil isolir belum terpasang: ' +
          ((hook && hook.message) || 'tidak terbaca'));
      }
    }
    const iso = typeof mikrotikSvc.ensurePppoeIsolated === 'function'
      ? await mikrotikSvc.ensurePppoeIsolated(
          customer.pppoe_username, isolirProfile, effectiveRouterId)
      : await mikrotikSvc.setPppoeProfile(
          customer.pppoe_username, isolirProfile, effectiveRouterId,
          { forceKick: true });
    return { mikrotikOk: true, effectiveRouterId,
      kicked: Number(iso && iso.kicked) || 0 };
  } else if (connType === 'hotspot' && customer.hotspot_username) {
    const hs = await mikrotikSvc.setHotspotUserDisabled(
      customer.hotspot_username, true, effectiveRouterId);
    return { mikrotikOk: true, effectiveRouterId,
      kicked: Number(hs && hs.kicked) || 0 };
  }
  return { mikrotikOk: true, effectiveRouterId, kicked: 0 };
}


/**
 * Putus layanan pelanggan Nonaktif di MikroTik (offline,
 * bukan isolir): PPPoE secret disabled + sesi diputus,
 * hotspot user disabled + sesi diputus, static IP masuk
 * address list isolir. Status dibaca ulang segar di dalam
 * kunci jaringan: pelanggan yang diaktifkan lagi sebelum
 * sinkron jalan tidak dimatikan. Throw = gagal jujur.
 */
async function applyMikrotikDeactivate(id) {
  return withCustomerNetworkLock(id, async () => {
    const customer = getCustomerById(id);
    if (!customer) throw new Error('Pelanggan tidak ditemukan.');
    if (normalizeCustomerStatus44(customer.status) !== 'inactive') {
      return { mikrotikOk: true, skipped: 'status-bukan-nonaktif' };
    }
    const connType = normalizeConnectionType44(customer.connection_type || 'pppoe');
    if (!connType) throw new Error('Tipe koneksi pelanggan belum terbaca; layanan belum terbukti terputus.');
    const effectiveRouterId = getEffectiveRouterId(customer.router_id);
    const hasConn = connType === 'pppoe' && customer.pppoe_username ||
      connType === 'static' && customer.static_ip ||
      connType === 'hotspot' && customer.hotspot_username;
    if (!hasConn) return { mikrotikOk: true, skipped: 'tanpa-kredensial-jaringan' };
    if (!effectiveRouterId) throw new Error('router MikroTik tidak ditemukan');
    const mikrotikSvc = require('./mikrotikService');
    if (connType === 'pppoe') {
      const sync = await syncCustomerPppoeSecretToMikrotik(
        customer, customer, { _alreadyLocked: true });
      if (sync.syncError) throw new Error(sync.syncError);
      // Sesi aktif diputus tegas terbukti (secret disabled saja
      // tidak memutus sesi yang sudah jalan); gagal = throw,
      // retry nonaktif + alert, bukan klaim offline palsu.
      await mikrotikSvc.kickPppoeUser(
        customer.pppoe_username, effectiveRouterId);
    } else if (connType === 'hotspot') {
      await mikrotikSvc.setHotspotUserDisabled(
        customer.hotspot_username, true, effectiveRouterId);
    } else if (connType === 'static') {
      await mikrotikSvc.manageStaticIp({
        ip: customer.static_ip, name: customer.name,
        limit: '5M/5M', isolate: true }, effectiveRouterId);
    }
    return { mikrotikOk: true, effectiveRouterId };
  });
}
async function deactivateNetworkOne(id) {
  try {
    const out = await applyMikrotikDeactivate(id);
    clearMikrotikRetry('nonaktif', id);
    clearMikrotikRetry('isolir', id);
    clearIsolirWaRetry(id);
    return { id, mikrotikOk: true, syncError: null,
      skipped: out.skipped || null };
  } catch (e) {
    markMikrotikRetry('nonaktif', id, e.message);
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'nonaktif_mikrotik_gagal', entityType: 'customer',
      entityId: id,
      reason: 'Pelanggan dinonaktifkan di database tetapi MikroTik GAGAL ' +
        'memutus layanan (' + e.message + '); pelanggan mungkin masih ' +
        'online, retry otomatis dijadwalkan.',
      dedupeKey: 'nonaktif-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    logger.error(`[deactivateCustomer] MikroTik gagal memutus pelanggan ${id}: ${e.message}`);
    return { id, mikrotikOk: false, syncError: e.message };
  }
}
/** Retry cron: nonaktif lokal, MikroTik kemarin gagal memutus. */
async function retryDeactivateMikrotik(id) {
  const customer = getCustomerById(id);
  if (!customer) return { deactivated: false, skipped: true,
    message: 'Pelanggan tidak ditemukan.' };
  if (normalizeCustomerStatus44(customer.status) !== 'inactive') {
    clearMikrotikRetry('nonaktif', id);
    return { deactivated: false, skipped: true, reason: 'bukan-nonaktif',
      message: 'Status pelanggan bukan nonaktif; retry putus layanan dibatalkan.' };
  }
  if (!hasMikrotikRetry('nonaktif', id)) {
    return { deactivated: true, alreadyOffline: true, mikrotikOk: true,
      message: 'Tidak ada kegagalan MikroTik tercatat; putus layanan tidak diulang.' };
  }
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'retry nonaktif');
  } catch (e) {
    return { deactivated: false, skipped: true, maintenance: true, message: e.message };
  }
  const out = await deactivateNetworkOne(id);
  return { deactivated: out.mikrotikOk, mikrotikOk: out.mikrotikOk,
    retryPending: !out.mikrotikOk, syncError: out.syncError,
    message: out.mikrotikOk
      ? 'Layanan pelanggan nonaktif terputus (retry MikroTik berhasil).'
      : 'MikroTik masih gagal memutus layanan: ' + out.syncError };
}
/**
 * Hasil deactivate/bulk tetap sinkron ({changes,...}) agar
 * pemanggil lama tidak pecah, ditambah thenable: pemanggil
 * yang await menunggu MikroTik selesai dan membaca
 * mikrotikOk/syncError final; yang tidak await tetap
 * dijalankan sesudah transaksi pemanggil commit (timer).
 */
function attachDeactivateNetwork(result, ids) {
  const out = result && Object.isExtensible(result) ? result : { ...(result || {}) };
  const list = [...new Set((ids || []).map(Number).filter((x) => x > 0))];
  out.mikrotikOk = null; out.syncError = null; out.networkResults = null;
  if (!list.length) { out.mikrotikSync = 'not-needed'; out.mikrotikOk = true; return out; }
  out.mikrotikSync = 'pending';
  let started = false; let timer = null;
  let resolveP; const promise = new Promise((res) => { resolveP = res; });
  promise.catch(() => {});
  const start = () => {
    if (started) return promise;
    started = true;
    if (timer) { clearTimeout(timer); timer = null; }
    (async () => {
      await new Promise((r) => setImmediate(r));
      const results = [];
      for (const cid of list) results.push(await deactivateNetworkOne(cid));
      out.networkResults = results;
      const failed = results.filter((r) => !r.mikrotikOk);
      out.mikrotikOk = failed.length === 0;
      out.mikrotikSync = failed.length ? 'failed' : 'ok';
      out.syncError = failed.length
        ? failed.map((r) => 'Pelanggan #' + r.id + ': ' + r.syncError).join('; ')
        : null;
      const plain = { ...out };
      delete plain.then; delete plain.catch; delete plain.finally;
      resolveP(plain);
    })().catch((e) => {
      out.mikrotikOk = false; out.mikrotikSync = 'failed';
      out.syncError = 'Putus layanan MikroTik GAGAL: ' + e.message;
      const plain = { ...out };
      delete plain.then; delete plain.catch; delete plain.finally;
      resolveP(plain);
    });
    return promise;
  };
  out.then = (onF, onR) => start().then(onF, onR);
  out.catch = (onR) => start().catch(onR);
  out.finally = (onF) => start().finally(onF);
  Object.defineProperty(out, 'syncPromise', { enumerable: true, get: start });
  timer = setTimeout(start, 0);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return out;
}

/**
 * Retry isolir MikroTik yang kemarin gagal DAN/ATAU WA isolir
 * yang gagal terkirim (anomali 26 Des #5). Hanya pelanggan
 * terisolir lokal + berpenanda + masih ada tunggakan tertagih
 * (atau prabayar berakhir); sudah bayar = penanda dibersihkan,
 * jaringan TIDAK diisolir dan WA susulan tidak dikirim.
 * Berhasil = penanda hilang, tanpa WA isolir kedua (klaim
 * kampanye yang sama).
 */

/**
 * Batalkan retry isolir dan buka kembali: pelanggan dijadikan
 * Bebas Isolir / sudah bayar sesudah isolir otomatis gagal di
 * MikroTik. Status kembali aktif, profil MikroTik dikembalikan
 * (gagal = penanda aktivasi, status tetap aktif agar retry
 * aktivasi bisa jalan), penanda isolir/WA dibersihkan, dan
 * TIDAK menerbitkan tagihan baru.
 */
async function cancelIsolirRetryActivate(id, reason, message) {
  clearMikrotikRetry('isolir', id);
  clearIsolirWaRetry(id);
  db.prepare("UPDATE customers SET status='active' WHERE id=? AND " +
    "LOWER(TRIM(COALESCE(status,''))) IN ('suspended','isolated','isolir','terisolir')")
    .run(id);
  let mikrotikOk = true; let syncError = null;
  try {
    await applyMikrotikActivate(getCustomerById(id));
    clearMikrotikRetry('aktivasi', id);
  } catch (e) {
    mikrotikOk = false; syncError = e.message;
    markMikrotikRetry('aktivasi', id, 'buka kembali retry isolir: ' + e.message);
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'isolir_rollback_gagal', entityType: 'customer', entityId: id,
      reason: 'Retry isolir dibatalkan (' + reason + ') tetapi profil ' +
        'MikroTik GAGAL dikembalikan; periksa manual.',
      dedupeKey: 'isolir-rollback-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
  }
  return { isolated: false, skipped: true, reason, mikrotikOk, syncError,
    message };
}
async function retrySuspendMikrotik(id, opts = {}) {
  return withCustomerNetworkLock(id,
    () => retrySuspendMikrotikInner(id, opts));
}
async function retrySuspendMikrotikInner(id, opts = {}) {
  const customer = getCustomerById(id);
  if (!customer) return { isolated: false, skipped: true, message: 'Pelanggan tidak ditemukan.' };
  const mtMarker = readMikrotikRetry('isolir', id);
  const hasMtRetry = Boolean(mtMarker) || hasMikrotikRetry('isolir', id);
  const waMarker = readIsolirWaRetry(id);
  const statusNow = normalizeCustomerStatus44(customer.status);
  // No.1 Imam 30 Des 2026: WA gagal = isolir DITAHAN, pelanggan
  // masih aktif berpenanda pendingIsolation. Retry hanya
  // mengirim WA susulan; isolir baru jalan sesudah WA terbukti
  // terkirim, dan hak isolir dicek ulang saat itu juga (baru
  // bayar / dijadikan Bebas Isolir = penanda dibuang, internet
  // tidak pernah dimatikan).
  if (statusNow === 'active' && waMarker && waMarker.pendingIsolation) {
    const manualPending = opts.manual === true || waMarker.manual === true;
    try {
      require('./moneyAudit34Service').assertNotMaintenance(db, 'retry isolir');
    } catch (e) {
      return { isolated: false, skipped: true, maintenance: true,
        reason: 'wa-belum-terkirim', retryPending: true, message: e.message };
    }
    if (!manualPending) {
      const guardPending = require('./moneyAudit34Service')
        .isolationGuard(db, id, {});
      if (!guardPending.ok) {
        const clearReasons = ['customer-auto-isolate-disabled',
          'tidak-ada-tunggakan-tertagih', 'prepaid-belum-berakhir',
          'bukan-aktif', 'tidak-ditemukan'];
        if (clearReasons.includes(guardPending.reason)) {
          clearIsolirWaRetry(id);
          return { isolated: false, skipped: true,
            reason: guardPending.reason,
            message: 'Isolir yang ditahan WA dibatalkan (' +
              (guardPending.message || guardPending.reason) +
              '); internet tidak dimatikan.' };
        }
        return { isolated: false, skipped: true,
          reason: 'wa-belum-terkirim', retryPending: true,
          message: 'Isolir ditahan: WA belum terkirim dan ' +
            (guardPending.message || 'isolir otomatis belum boleh jalan') };
      }
    }
    const decisionPending = isolirWaRetryDecision(waMarker);
    if (!decisionPending.due && opts.manual !== true) {
      return { isolated: false, skipped: true,
        reason: 'wa-belum-terkirim', retryPending: true,
        exhausted: decisionPending.exhausted,
        message: decisionPending.exhausted
          ? 'WA isolir gagal berulang kali; isolir tetap ditahan, ' +
            'periksa nomor WA/gateway lalu klik isolir manual.'
          : 'WA isolir belum terkirim; isolir ditahan, internet ' +
            'tidak dimatikan, WA dicoba lagi terjadwal.' };
    }
    const waRetryPending = await attemptIsolirWaRetry(
      id, customer, true, Date.now(), { force: opts.manual === true });
    if (waRetryPending && waRetryPending.cancelledPaid && !manualPending) {
      return { isolated: false, skipped: true,
        reason: 'sudah-tidak-menunggak', waRetry: waRetryPending,
        message: 'Tagihan sudah lunas; isolir yang ditahan WA ' +
          'dibatalkan, internet tidak dimatikan.' };
    }
    if (waRetryPending &&
        (waRetryPending.sent || waRetryPending.duplicate ||
         (waRetryPending.cancelledPaid && manualPending))) {
      // WA terbukti terkirim (atau manual lunas: WA memang tidak
      // dikirim karena tidak ada tunggakan): isolir jalan sekali
      // tanpa WA kedua.
      return suspendCustomerInner(id, { manual: manualPending,
        _waConfirmed: true, waIsolir: waRetryPending });
    }
    return { isolated: false, skipped: true,
      reason: 'wa-belum-terkirim', retryPending: true,
      waRetry: waRetryPending,
      message: 'WA isolir belum terkirim; isolir ditahan, internet ' +
        'tidak dimatikan, WA dicoba lagi terjadwal.' };
  }
  if (!['suspended', 'isolated'].includes(statusNow)) {
    clearMikrotikRetry('isolir', id);
    clearIsolirWaRetry(id);
    return { isolated: false, skipped: true, reason: 'bukan-terisolir',
      message: 'Status pelanggan bukan terisolir; retry isolir dibatalkan.' };
  }
  // Keputusan Imam 29 Des 2026 (no.1) + 30 Des 2026 (no.2):
  // isolir OTOMATIS yang gagal di MikroTik lalu pelanggan
  // dijadikan Bebas Isolir atau membayar TIDAK boleh tetap
  // diisolir/dibuka oleh retry berikutnya. Tetapi isolir yang
  // memang berasal dari klik MANUAL admin (tercatat manual di
  // penanda saat klik itu terjadi) TIDAK boleh dibatalkan
  // retry WA/MikroTik: pelanggan Bebas/sudah lunas yang sengaja
  // diisolir manual tetap terisolir sampai admin membuka
  // sendiri. Penanda otomatis manual=false tetap dibatalkan.
  const manualOrigin = opts.manual === true ||
    Boolean(mtMarker && mtMarker.manual) ||
    Boolean(waMarker && waMarker.manual);
  const isBebasIsolir =
    moneyStatus42.moneyBooleanInt(customer.auto_isolate, 1) === 0;
  if (!manualOrigin && isBebasIsolir && (hasMtRetry || waMarker)) {
    return cancelIsolirRetryActivate(id, 'bebas-isolir',
      'Pelanggan Bebas Isolir; retry isolir dibatalkan dan layanan dibuka kembali.');
  }
  if (!manualOrigin) {
    const { getSetting: gsRetry } = require('../config/settingsManager');
    const parseBoolRetry = require('../utils/backupSchedule').parseBooleanSetting;
    if (!parseBoolRetry(gsRetry('auto_isolate_enabled', true), true)) {
      return { isolated: false, skipped: true, reason: 'saklar-isolir-mati',
        message: 'Saklar isolir otomatis mati; retry ditahan, penanda tidak dihapus.' };
    }
  }
  if (!hasMtRetry && !waMarker && !manualOrigin) {
    return { isolated: true, alreadyIsolated: true, mikrotikOk: true,
      message: 'Tidak ada kegagalan MikroTik/WA tercatat; isolir tidak diulang.' };
  }
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'retry isolir');
  } catch (e) {
    return { isolated: false, skipped: true, maintenance: true, message: e.message };
  }
  // Masih berhak diisolir? Tunggakan tertagih / prabayar berakhir.
  const pkg = customer.package_id ? getPackageById(customer.package_id) : null;
  const isPrepaid = moneyStatus42.isPrepaidBillingType(pkg && pkg.billing_type);
  const stillDue = isolirWaStillDue(customer);
  if (!stillDue && !manualOrigin) {
    return cancelIsolirRetryActivate(id, 'sudah-tidak-menunggak',
      'Tagihan sudah tidak menunggak; retry isolir dibatalkan dan layanan dibuka kembali.');
  }
  // No.3 Imam: WA dulu baru isolir, termasuk retry. WA
  // susulan yang sudah jatuh tempo dicoba sebelum MikroTik
  // diubah; pembayaran yang masuk saat WA antre membatalkan
  // retry isolir ini (cek ulang sesudah WA).
  let waRetry = null; let waAttempted = false;
  if (manualOrigin && !waMarker && !hasMtRetry) {
    // Isolir manual ulang: WA dulu (patokan AliJaya + keputusan
    // Imam), gagal WA = MikroTik tidak disentuh, retry terjadwal.
    waAttempted = true;
    const freshManual = getCustomerById(id) || customer;
    waRetry = freshManual.phone
      ? await sendIsolirWhatsApp(freshManual, true, { manual: true })
      : { sent: false, provenFailed: true,
          campaignDate: todayLocalYmd(),
          reason: 'nomor WhatsApp pelanggan kosong' };
    if (!(waRetry.sent || waRetry.duplicate)) {
      scheduleIsolirWaRetry(id, {
        attempts: waRetry.heldQuiet ? 0 : 1,
        campaignDate: waRetry.campaignDate, error: waRetry.reason,
        mikrotikOk: true, manual: true, pendingIsolation: false,
        uncertain: waRetry.uncertain === true });
      markMikrotikRetry('isolir', id,
        'WA isolir manual belum terkirim: ' + (waRetry.reason || ''),
        { manual: true });
      return { isolated: false, skipped: true,
        reason: 'wa-belum-terkirim', retryPending: true, waRetry,
        message: 'WA isolir belum terkirim (' +
          (waRetry.reason || 'tidak terbaca') +
          '); sesi tidak diputus dulu, WA dicoba lagi terjadwal.' };
    }
  }
  if (waMarker && (isolirWaRetryDecision(waMarker).due || manualOrigin)) {
    waAttempted = true;
    waRetry = await attemptIsolirWaRetry(id, customer, false,
      Date.now(), { force: manualOrigin });
    if (waRetry && waRetry.cancelledPaid && !manualOrigin) {
      return cancelIsolirRetryActivate(id, 'sudah-tidak-menunggak',
        'Tagihan sudah lunas saat WA isolir antre; retry isolir dibatalkan dan layanan dibuka kembali.');
    }
    const freshWa = getCustomerById(id);
    if (!manualOrigin && freshWa &&
        moneyStatus42.moneyBooleanInt(freshWa.auto_isolate, 1) === 0) {
      return cancelIsolirRetryActivate(id, 'bebas-isolir',
        'Pelanggan dijadikan Bebas Isolir saat WA antre; retry isolir dibatalkan dan layanan dibuka kembali.');
    }
    if (!manualOrigin && freshWa && !isolirWaStillDue(freshWa)) {
      return cancelIsolirRetryActivate(id, 'sudah-tidak-menunggak',
        'Tagihan sudah lunas sesudah WA isolir; retry isolir dibatalkan dan layanan dibuka kembali.');
    }
    if (!['suspended', 'isolated'].includes(
        normalizeCustomerStatus44(freshWa && freshWa.status))) {
      clearMikrotikRetry('isolir', id); clearIsolirWaRetry(id);
      return { isolated: false, skipped: true, reason: 'status-berubah',
        waRetry, message: 'Status pelanggan berubah sesudah WA isolir; retry isolir dibatalkan.' };
    }
  }
  let mikrotikOk = true; let kickedCount = 0;
  if (hasMtRetry || manualOrigin) {
    try {
      const isoRetry = await applyMikrotikIsolir(customer);
      kickedCount = Number(isoRetry && isoRetry.kicked) || 0;
    } catch (e) {
      mikrotikOk = false;
      markMikrotikRetry('isolir', id, e.message, { manual: manualOrigin });
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'isolir_mikrotik_gagal', entityType: 'customer', entityId: id,
        reason: 'Isolir MikroTik GAGAL (' + e.message + '); sesi lama belum ' +
          'terbukti terputus, retry otomatis tiap 5 menit.',
        dedupeKey: 'isolir-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
      logger.error(`[retrySuspendMikrotik] Masih gagal pelanggan ${id}: ${e.message}`);
      // WA susulan tetap dicoba (pesan jujur ada catatan
      // jaringan diperiksa), penanda MikroTik tetap tinggal.
      const waRetryFail = waAttempted ? waRetry
        : (waMarker ? await attemptIsolirWaRetry(id, customer, false) : null);
      return { isolated: false, localOnly: true, mikrotikOk: false,
        retryPending: true, waRetry: waRetryFail,
        message: 'MikroTik masih gagal diisolir: ' + e.message };
    }
    // Balapan di tengah await MikroTik retry: status berubah /
    // saklar mati / baru bayar -> kembalikan profil, jangan WA
    // isolir susulan.
    {
      const freshRetry = getCustomerById(id);
      const freshRetryStatus = normalizeCustomerStatus44(freshRetry && freshRetry.status);
      if (!['suspended', 'isolated'].includes(freshRetryStatus)) {
        try { await applyMikrotikActivate(freshRetry || customer); }
        catch (_) { markMikrotikRetry('aktivasi', id, 'rollback retry isolir status berubah');
          try { require('./moneyAudit32Service').queueReviewAndAlert(db, { kind: 'isolir_rollback_gagal', entityType: 'customer', entityId: id, reason: 'Retry isolir dibatalkan (status berubah) tetapi profil MikroTik GAGAL dikembalikan; periksa manual.', dedupeKey: 'isolir-rollback-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {} }
        clearMikrotikRetry('isolir', id); clearIsolirWaRetry(id);
        return { isolated:false, skipped:true, reason:'status-berubah',
          message:'Status pelanggan berubah saat retry isolir; profil dikembalikan dan WA isolir tidak dikirim.' };
      }
      const { getSetting: gsRetry2 } = require('../config/settingsManager');
      const parseBoolRetry2 = require('../utils/backupSchedule').parseBooleanSetting;
      if (!manualOrigin &&
          moneyStatus42.moneyBooleanInt(freshRetry.auto_isolate, 1) === 0) {
        return cancelIsolirRetryActivate(id, 'bebas-isolir',
          'Pelanggan dijadikan Bebas Isolir saat retry berjalan; profil dikembalikan dan layanan dibuka kembali.');
      }
      if (!manualOrigin &&
          !parseBoolRetry2(gsRetry2('auto_isolate_enabled', true), true)) {
        try { await applyMikrotikActivate(freshRetry || customer); }
        catch (_) { markMikrotikRetry('aktivasi', id, 'rollback retry isolir saklar mati');
          try { require('./moneyAudit32Service').queueReviewAndAlert(db, { kind: 'isolir_rollback_gagal', entityType: 'customer', entityId: id, reason: 'Retry isolir dibatalkan (saklar mati) tetapi profil MikroTik GAGAL dikembalikan; periksa manual.', dedupeKey: 'isolir-rollback-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {} }
        // Status lokal tetap suspended + penanda retry tetap ada:
        // saklar dinyalakan lagi, cron menyelesaikan isolirnya.
        markMikrotikRetry('isolir', id, 'saklar isolir mati saat retry');
        return { isolated:false, skipped:true, reason:'saklar-isolir-mati',
          retryPending:true,
          message:'Saklar isolir otomatis dimatikan saat retry; profil dikembalikan dan WA isolir tidak dikirim.' };
      }
      if (!manualOrigin && !isolirWaStillDue(freshRetry || customer)) {
        return cancelIsolirRetryActivate(id, 'sudah-tidak-menunggak',
          'Tagihan sudah lunas saat retry; profil dikembalikan dan layanan dibuka kembali.');
      }
    }
    clearMikrotikRetry('isolir', id);
    clearMikrotikRetry('aktivasi', id);
    logger.info(`[retrySuspendMikrotik] Isolir MikroTik pelanggan ${id} akhirnya berhasil.`);
  }
  if (!waAttempted && waMarker) {
    waRetry = await attemptIsolirWaRetry(id, customer, mikrotikOk);
  }
  return { isolated: true, mikrotikOk, retried: hasMtRetry,
    alreadyIsolated: !hasMtRetry && !manualOrigin, waRetry,
    kicked: kickedCount,
    message: 'Pelanggan terisolir terbukti di MikroTik' +
      (kickedCount ? `, ${kickedCount} sesi lama diputus` : ', tidak ada sesi aktif') +
      (waRetry && waRetry.sent ? ', WA isolir terkirim.'
        : waRetry && waRetry.duplicate
          ? ', WA isolir sudah terkirim hari ini.'
          : '.') };
}

/**
 * Kirim WA isolir sekali (klaim anti-dobel per pelanggan+
 * tanggal kampanye). Mengembalikan hasil jujur untuk penjadwal
 * retry: sent / duplicate (sudah terkirim) / cancelledPaid
 * (tunggakan jatuh tempo sudah lunas, kirim dibatalkan, jangan
 * retry) / provenFailed (klaim dilepas, aman retry) /
 * uncertain (klaim dipertahankan) / heldQuiet (jam tenang,
 * klaim dilepas). Tunggakan dicek ulang di awal DAN tepat
 * sebelum kirim asli di dalam antrean waGuard, jadi pembayaran
 * yang masuk saat WA antre membatalkan kiriman QR lama.
 */
async function sendIsolirWhatsApp(customer, mikrotikOk, opts = {}) {
  const campaignDate = opts.campaignDate || todayLocalYmd();
  const manualWa = opts.manual === true;
  if (!customer || !customer.phone) {
    return { sent: false, provenFailed: true, campaignDate,
      reason: 'nomor WhatsApp pelanggan kosong' };
  }
  const { getSetting } = require('../config/settingsManager');
  if (!require('../utils/backupSchedule').parseBooleanSetting(
      getSetting('whatsapp_enabled', false), false)) {
    return { sent: false, provenFailed: true, campaignDate,
      reason: 'WhatsApp sedang dinonaktifkan di Pengaturan' };
  }
  // P1: sudah lunas sebelum mulai = batal, klaim tidak dibakar
  // dan QR unik tidak dialokasikan untuk tagihan yang lunas.
  // Isolir MANUAL eksplisit patokan AliJaya: WA tetap dikirim
  // walau tidak ada tunggakan (admin yang mengisolir, pelanggan
  // wajib tahu; pesan manual jujur tanpa klaim tunggakan/QR).
  if (!manualWa && !isolirWaStillDue(getCustomerById(customer.id) || customer)) {
    return { sent: false, cancelledPaid: true, campaignDate,
      reason: 'tunggakan jatuh tempo sudah lunas; WA isolir dibatalkan' };
  }
  const m34 = require('./moneyAudit34Service');
  // Audit34 F4: pintu WA pusat gateway aktif (setara broadcast),
  // bukan hanya Baileys; dedupe WA isolir per pelanggan+hari.
  const waCentral = require('./whatsappService');
  const sendWA = waCentral.sendWhatsAppMessage;
  const isolirClaim = m34.claimBroadcastRecipient(db, {
    campaign: 'isolir:' + campaignDate,
    customerId: customer.id, phone: customer.phone });
  if (!isolirClaim.claimed) {
    return { sent: false, duplicate: true, campaignDate,
      reason: 'WA isolir tanggal kampanye ini sudah terkirim/terklaim' };
  }
  try {
    const { normalizeIsolirTemplate, renderIsolirTemplate, DEFAULT_ISOLIR_TEMPLATE } = require('./whatsappService');
    const template = normalizeIsolirTemplate(
      db.getAppSetting('whatsapp_isolir_message', DEFAULT_ISOLIR_TEMPLATE));

    // Get unpaid invoices & calculate total amount
    const billingSvc = require('./billingService');
    const { formatUnpaidInvoicesSummary } = require('./whatsappService');
    // Audit33 F6: isolir satu basis tertagih saja sama
    // broadcast28 (periode depan tidak masuk total/QRIS).
    const unpaidInvoices = require('./moneyAudit33Service')
      .dueInvoices(billingSvc.getUnpaidInvoicesByCustomerId(customer.id) || [],
        getWibNow());
    const summary = formatUnpaidInvoicesSummary(unpaidInvoices);
    const totalTagihan = summary.totalAmount;
    const displayPeriode = summary.isMultiple
      ? `${summary.periodText}\n\n📋 *Rincian Tunggakan:*\n${summary.breakdownText}`
      : summary.periodText;

    // Generate Login Link
    const explicitBaseUrl = String(getSetting('public_base_url', '') || '').trim();
    let baseUrl = explicitBaseUrl.replace(/\/+$/, '');
    if (!baseUrl) {
      const hostRaw = String(getSetting('server_host', 'localhost') || 'localhost').trim();
      const port = Number(getSetting('server_port', 3001) || 3001);
      const proto = port === 443 ? 'https' : 'http';
      const host = /^https?:\/\//i.test(hostRaw) ? hostRaw.replace(/\/+$/, '') : `${proto}://${hostRaw}`;
      baseUrl = (port === 80 || port === 443) ? host : `${host}:${port}`;
    }
    const loginLink = `${baseUrl}/customer/login`;

    // Gambar QRIS isolir sama seperti broadcast tanggal 28:
    // nominal unik dari invoice tunggakan yang sama (ensure
    // hanya mengalokasikan kode unik, nominal/status tagihan
    // tidak diubah). Gagal QRIS -> teks portal, isolir tetap.
    let qrisImageBuffer = null;
    let qrisUniqueCode = 0;
    let qrisAmountUnique = 0;
    if (unpaidInvoices.length > 0 && totalTagihan > 0) {
      try {
        const inv = unpaidInvoices[0];
        const ensured = require('./uniqueCodeService').ensureInvoiceQrisUnique(inv, false);
        let code = ensured.uniqueCode;
        let amt = ensured.amountUnique;
        if (amt - code !== totalTagihan) throw new Error('Nominal QRIS isolir tidak sama total tagihan');
        const qrisPayload = String(getSetting('qris_static_payload', '') || '').trim();
        const qrisEnabled = require('../utils/backupSchedule')
          .parseBooleanSetting(getSetting('qris_static_enabled', true), true);
        const qrisUtil = require('../utils/qrisUtil');
        if (amt > 0 && qrisEnabled && qrisPayload && typeof qrisUtil.buildDynamicQrisJpgBuffer === 'function') {
          qrisImageBuffer = await qrisUtil.buildDynamicQrisJpgBuffer(qrisPayload, amt, {
            customerName: customer.name,
            invoiceNumber: inv ? inv.invoice_number : '',
            packageName: customer.package_name || inv?.package_name || '-'
          });
          if (qrisImageBuffer) { qrisUniqueCode = code; qrisAmountUnique = amt; }
        }
      } catch (qrisErr) {
        logger.warn(`[suspendCustomer] Gagal generate QRIS isolir untuk ${customer.name}: ${qrisErr.message}`);
        qrisImageBuffer = null; qrisUniqueCode = 0; qrisAmountUnique = 0;
      }
    }
    // {{tagihan}} total tunggakan; {{qris_nominal}} nominal
    // unik QRIS. Tidak dicampur agar tidak kontradiktif.
    const tagihanStr = summary.totalAmountStr || totalTagihan.toLocaleString('id-ID');
    const qrisNominalStr = qrisAmountUnique > 0
      ? qrisAmountUnique.toLocaleString('id-ID') : tagihanStr;
    let formattedMsg = renderIsolirTemplate(template, {
      nama: customer.name || 'Pelanggan',
      paket: customer.package_name || '-',
      tagihan: tagihanStr,
      qrisNominal: qrisNominalStr,
      qrisKode: String(qrisUniqueCode || 0).padStart(3, '0'),
      qrisAttached: !!qrisImageBuffer,
      rincianDetail: summary.isMultiple ? `📋 *Rincian Tunggakan:*\n${summary.breakdownText}` : '',
      rincian: displayPeriode || '-',
      periode: displayPeriode || '-',
      link: loginLink,
      company: getSetting('company_header', 'GOBESNET')
    });
    // Audit35: spintax sah saja, pilihan acak, kurung bukan
    // spintax (placeholder dsb) tidak diubah.
    formattedMsg = require('./moneyAudit35Service').parseSpintax35(formattedMsg);
    if (manualWa && !(unpaidInvoices.length > 0 && totalTagihan > 0)) {
      formattedMsg = `Yth. Pelanggan ${customer.name || ''},\n\n` +
        'Layanan internet Anda saat ini ditangguhkan (terisolir) ' +
        'oleh admin Gobes Net.\n\nSilakan hubungi admin untuk ' +
        `informasi lebih lanjut, atau masuk portal pelanggan: ${loginLink}\n\n` +
        'Terima kasih.\nSalam, Tim Gobes Net';
    }

    if (summary.isMultiple && !template.includes('{{periode}}') && !template.includes('{{rincian}}')) {
      const extraInfo = `\n\n📌 *Periode Tunggakan:* ${summary.periodText}\n📋 *Rincian Tunggakan:*\n${summary.breakdownText}`;
      if (formattedMsg.includes('Silakan lakukan pembayaran')) {
        formattedMsg = formattedMsg.replace('Silakan lakukan pembayaran', `${extraInfo}\n\nSilakan lakukan pembayaran`);
      } else {
        formattedMsg += extraInfo;
      }
    }

    if (!mikrotikOk) formattedMsg += '\n\n⚠️ Catatan: perubahan jaringan sedang kami periksa; bila internet masih jalan, abaikan pesan ini dan hubungi admin.';
    const sendOptions = { category: manualWa ? 'manual' : 'isolir',
      recipientRole: 'customer', customerName: customer.name || '',
      customerContext: 'isolir', dedupeKey: isolirClaim.key };
    if (qrisImageBuffer) sendOptions.image = qrisImageBuffer;
    // P1: kirim lewat antrean waGuard yang sama (kategori/
    // dedupe/jeda persis seperti sebelumnya; pintu WA pusat di
    // dalam mengenali konteks penjaga dan tidak mengantre dua
    // kali), lalu cek ulang tunggakan jatuh tempo DI DALAM
    // antrean tepat sebelum kirim asli. Bayar saat WA antre
    // (jeda anti-spam/antrean panjang) membatalkan kiriman ini,
    // bukan hanya bayar sebelum antre. Klaim dilepas agar
    // isolir sah berikutnya di hari yang sama tidak terblokir.
    let heldReason = null;
    const waRes = await require('../utils/waGuard').run({
      to: customer.phone, text: formattedMsg,
      // Kategori manual = aksi eksplisit admin, lolos jam tenang
      // menurut aturan waGuard yang sudah ada; dedupe klaim +
      // jeda anti-spam tetap berlaku. Auto tetap kategori
      // isolir: jam tenang menahan WA dan isolirnya.
      category: manualWa ? 'manual' : 'isolir',
      dedupeKey: isolirClaim.key, recipientRole: 'customer',
      onHeld: (reason) => { heldReason = reason; }
    }, async () => {
      if (!manualWa && !isolirWaStillDue(getCustomerById(customer.id) || customer)) {
        return { cancelledPaid: true };
      }
      return sendWA(customer.phone, formattedMsg, sendOptions);
    });
    if (waRes && waRes.cancelledPaid === true) {
      try { m34.releaseBroadcastClaim(db, isolirClaim.key); } catch (_) {}
      logger.info('[suspendCustomer] WA isolir dibatalkan: tunggakan jatuh tempo sudah lunas saat antre.');
      return { sent: false, cancelledPaid: true, campaignDate,
        reason: 'tunggakan jatuh tempo sudah lunas saat WA antre; WA isolir dibatalkan' };
    }
    if (!waRes && heldReason) {
      try { m34.releaseBroadcastClaim(db, isolirClaim.key); } catch (_) {}
      return { sent: false, provenFailed: true, campaignDate,
        heldQuiet: /jam tenang/i.test(String(heldReason)),
        reason: 'WA_GUARD_HELD: ' + heldReason };
    }
    const norm = require('../utils/moneyRolePolicy').normalizeWaSendResult(waRes);
    if (norm.sent) return { sent: true, campaignDate };
    if (norm.uncertain) {
      // Hasil tidak pasti: klaim TIDAK dilepas (anti-dobel);
      // retry berikutnya melihat klaim sama dan berhenti.
      return { sent: false, uncertain: true, campaignDate,
        reason: norm.message || 'hasil kirim WA tidak pasti' };
    }
    try { m34.releaseBroadcastClaim(db, isolirClaim.key); } catch (_) {}
    const heldQuiet = /jam tenang|WA_GUARD_HELD/i.test(String(norm.message || ''));
    logger.warn('[suspendCustomer] WA isolir belum terkirim, klaim dilepas untuk retry terjadwal.');
    return { sent: false, provenFailed: true, heldQuiet, campaignDate,
      reason: norm.message || 'WA isolir belum terkirim' };
  } catch (waErr) {
    const guard = require('../utils/waGuard');
    if (guard.isUncertainError(waErr)) {
      logger.error(`[suspendCustomer] WA isolir hasil tidak pasti: ${waErr.message}`);
      return { sent: false, uncertain: true, campaignDate,
        reason: waErr.message };
    }
    try { m34.releaseBroadcastClaim(db, isolirClaim.key); } catch (_) {}
    logger.error(`[suspendCustomer] Gagal kirim notif WhatsApp isolir: ${waErr.message}`);
    return { sent: false, provenFailed: true, campaignDate,
      heldQuiet: guard.isHeldError(waErr) ||
        /jam tenang/i.test(String(waErr.message || '')),
      reason: waErr.message };
  }
}

/**
 * Satu percobaan WA isolir susulan dari penanda retry.
 * Berhasil/duplicate = penanda hilang; gagal terbukti =
 * percobaan naik + jadwal berikut (batas 5, lalu alert admin);
 * jam tenang = tunda ke 06.05 tanpa menghabiskan percobaan.
 */
async function attemptIsolirWaRetry(id, customer, mikrotikOk, nowMs = Date.now(),
    opts = {}) {
  const marker = readIsolirWaRetry(id);
  if (!marker) return null;
  const decision = isolirWaRetryDecision(marker, nowMs);
  if (decision.exhausted && !opts.force) {
    // Isolir yang ditahan WA: penanda TIDAK dihapus saat batas
    // habis, agar cron berikutnya tidak memulai percobaan dari
    // nol dan mengisolir tanpa WA. Admin dialert; klik manual
    // sesudah nomor/gateway dibenarkan mencoba lagi (force).
    if (!marker.pendingIsolation) clearIsolirWaRetry(id);
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'wa_isolir_retry_habis', entityType: 'customer', entityId: id,
      reason: `WA isolir pelanggan #${id} gagal ${ISOLIR_WA_MAX_ATTEMPTS} kali ` +
        `(terakhir: ${marker.lastError || 'tidak terbaca'}); hubungi pelanggan manual.`,
      dedupeKey: 'wa-isolir-retry-habis:' + id + ':' + marker.campaignDate }); } catch (_) {}
    return { sent: false, exhausted: true,
      pending: marker.pendingIsolation === true };
  }
  if (decision.quiet && !opts.force && marker.manual !== true) {
    scheduleIsolirWaRetry(id, { attempts: marker.attempts,
      campaignDate: marker.campaignDate, error: marker.lastError,
      mikrotikOk, manual: marker.manual, nowMs });
    return { sent: false, heldQuiet: true, pending: true };
  }
  if (!decision.due && !opts.force) return { sent: false, pending: true };
  const fresh = getCustomerById(id) || customer;
  const res = await sendIsolirWhatsApp(fresh, mikrotikOk,
    { campaignDate: marker.campaignDate, manual: marker.manual === true });
  if (res.duplicate && marker.uncertain) {
    // Klaim yang sama dari kiriman yang hasilnya TIDAK PASTI:
    // duplicate di sini bukan bukti WA sampai ke pelanggan,
    // jadi isolir tetap ditahan dan percobaan dihitung sampai
    // batas lalu alert admin (klaim tidak dilepas, anti-dobel).
    const attemptsU = marker.attempts + 1;
    if (attemptsU >= ISOLIR_WA_MAX_ATTEMPTS) {
      if (!marker.pendingIsolation) clearIsolirWaRetry(id);
      else scheduleIsolirWaRetry(id, { attempts: attemptsU,
        campaignDate: marker.campaignDate,
        error: 'hasil kirim WA tidak pasti', mikrotikOk,
        manual: marker.manual, pendingIsolation: true,
        uncertain: true, nowMs });
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'wa_isolir_retry_habis', entityType: 'customer', entityId: id,
        reason: `WA isolir pelanggan #${id} hasilnya tidak pasti dan ` +
          'tidak terbukti terkirim; isolir ditahan, periksa manual ' +
          'sebelum mengisolir.',
        dedupeKey: 'wa-isolir-retry-habis:' + id + ':' + marker.campaignDate }); } catch (_) {}
      return { sent: false, uncertain: true, exhausted: true,
        pending: marker.pendingIsolation === true, attempts: attemptsU };
    }
    scheduleIsolirWaRetry(id, { attempts: attemptsU,
      campaignDate: marker.campaignDate,
      error: 'hasil kirim WA tidak pasti', mikrotikOk,
      manual: marker.manual,
      pendingIsolation: marker.pendingIsolation === true,
      uncertain: true, nowMs });
    return { sent: false, uncertain: true, pending: true,
      attempts: attemptsU };
  }
  if (res.sent || res.duplicate || res.cancelledPaid) {
    // cancelledPaid: sudah lunas, WA susulan tidak dikejar lagi.
    clearIsolirWaRetry(id);
    return { ...res, retried: true };
  }
  const attempts = res.heldQuiet ? marker.attempts : marker.attempts + 1;
  if (attempts >= ISOLIR_WA_MAX_ATTEMPTS) {
    if (!marker.pendingIsolation) clearIsolirWaRetry(id);
    else scheduleIsolirWaRetry(id, { attempts,
      campaignDate: marker.campaignDate, error: res.reason,
      mikrotikOk, manual: marker.manual, pendingIsolation: true,
      uncertain: res.uncertain === true, nowMs });
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'wa_isolir_retry_habis', entityType: 'customer', entityId: id,
      reason: `WA isolir pelanggan #${id} gagal ${attempts} kali ` +
        `(terakhir: ${res.reason || 'tidak terbaca'}); hubungi pelanggan manual.`,
      dedupeKey: 'wa-isolir-retry-habis:' + id + ':' + marker.campaignDate }); } catch (_) {}
    return { ...res, exhausted: true, attempts,
      pending: marker.pendingIsolation === true };
  }
  scheduleIsolirWaRetry(id, { attempts,
    campaignDate: marker.campaignDate, error: res.reason,
    mikrotikOk, manual: marker.manual,
    pendingIsolation: marker.pendingIsolation === true,
    uncertain: res.uncertain === true, nowMs });
  return { ...res, pending: true, attempts };
}
async function retryIsolirWhatsApp(id, opts = {}) {
  return withCustomerNetworkLock(id,
    () => retrySuspendMikrotikInner(id, opts));
}

async function suspendCustomer(id, opts = {}) {
  return withCustomerNetworkLock(id, () => suspendCustomerInner(id, opts));
}

async function suspendCustomerInner(id, opts = {}) {
  // Sudah terisolir lokal tetapi MikroTik kemarin gagal: ini
  // retry jaringan saja, bukan isolir baru (tanpa WA dobel).
  {
    const existing = getCustomerById(id);
    if (existing && ['suspended', 'isolated'].includes(
        normalizeCustomerStatus44(existing.status)) &&
        (hasMikrotikRetry('isolir', id) || readIsolirWaRetry(id))) {
      // Termasuk WA isolir susulan yang belum terkirim
      // (anomali 26 Des #5): bukan berhenti alreadyIsolated.
      return retrySuspendMikrotikInner(id,
        { manual: opts.manual === true });
    }
    if (existing && ['suspended', 'isolated'].includes(
        normalizeCustomerStatus44(existing.status)) && !opts.manual) {
      return { isolated: true, alreadyIsolated: true, mikrotikOk: true,
        message: 'Pelanggan sudah terisolir; isolir tidak diulang.' };
    }
    if (existing && ['suspended', 'isolated'].includes(
        normalizeCustomerStatus44(existing.status)) && opts.manual) {
      // Klik isolir manual pada pelanggan yang sudah suspended:
      // buktikan lagi MikroTik + putus sesi lama + WA manual,
      // jangan klaim terisolir dari status database saja.
      return retrySuspendMikrotikInner(id, { manual: true });
    }
    // Isolir ditahan WA belum terkirim: klik/cron berikutnya
    // masuk retry WA terjadwal, bukan mencoba WA baru di luar
    // jadwal dan bukan mengisolir mendahului WA.
    const pendingWa = existing ? readIsolirWaRetry(id) : null;
    if (existing && pendingWa && pendingWa.pendingIsolation &&
        normalizeCustomerStatus44(existing.status) === 'active' &&
        !opts._waConfirmed) {
      return retrySuspendMikrotikInner(id,
        { manual: opts.manual === true });
    }
  }
  // Audit34 F4: cek ulang tepat sebelum isolir (baru bayar tidak
  // ikut terisolir), kecuali manual eksplisit opts.manual=true.
  const m34 = require('./moneyAudit34Service');
  try { m34.assertNotMaintenance(db, 'isolir pelanggan'); }
  catch (e) { return { isolated: false, skipped: true, maintenance: true, message: e.message }; }
  const guard34 = m34.isolationGuard(db, id, { allowManual: opts.manual === true });
  if (!guard34.ok) {
    logger.warn(`[suspendCustomer] Isolir dilewati pelanggan ${id}: ${guard34.message}`);
    return { isolated: false, skipped: true, reason: guard34.reason, message: guard34.message };
  }
  let customer = getCustomerById(id);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  const connType44 = normalizeConnectionType44(customer.connection_type || 'pppoe');
  if (!connType44) {
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'isolir_connection_type_asing', entityType: 'customer', entityId: id,
      reason: 'Tipe koneksi pelanggan belum terbaca; isolir ditahan agar MikroTik tipe lain tidak diubah. Perbaiki data pelanggan dulu.',
      dedupeKey: 'isolir-conn-asing:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    return { isolated: false, skipped: true, reason: 'connection-type-asing',
      message: 'Tipe koneksi pelanggan belum terbaca; isolir ditahan, perbaiki data pelanggan dulu.' };
  }
  let mikrotikOk = true; let mikrotikError = '';
  
  const mikrotikSvc = require('./mikrotikService');

  // Get effective router_id (respects multi-router mode setting)
  const effectiveRouterId = getEffectiveRouterId(customer.router_id);

  // Validate router_id is present if customer has MikroTik connection
  const hasMikrotikConnection = connType44 === 'pppoe' && customer.pppoe_username
    || connType44 === 'static' && customer.static_ip
    || connType44 === 'hotspot' && customer.hotspot_username;

  // Keputusan Imam 29 Des 2026 (no.3): WA dulu baru isolir,
  // takut pesan tidak diterima saat pelanggan tidak punya
  // data seluler. WA dicoba/diantrekan (jeda anti-spam
  // waGuard tetap) SEBELUM profil MikroTik diganti; sesudah
  // WA, hak isolir dicek ulang: pembayaran yang masuk saat
  // WA antre, saklar Bebas Isolir yang baru dimatikan, atau
  // status yang berubah membatalkan isolir otomatis.
  // Isolir manual eksplisit tetap jalan walau WA dibatalkan
  // karena sudah lunas (admin yang memutuskan; WA memang tidak
  // dikirim karena tidak ada tunggakan). Keputusan Imam
  // 30 Des 2026 no.1: WA GAGAL (gateway mati, nomor kosong, WA
  // nonaktif, jam tenang, hasil tidak pasti) = isolir DITAHAN,
  // internet tidak dimatikan dulu, WA dicoba lagi terjadwal
  // dan isolir baru jalan sesudah WA terbukti terkirim.
  let waIsolir = null;
  const waFirst = async (mikrotikOkForMsg) => {
    if (opts._waConfirmed) {
      waIsolir = opts.waIsolir || { sent: true };
      const freshConfirmed = getCustomerById(id);
      if (freshConfirmed) customer = freshConfirmed;
      if (normalizeCustomerStatus44(customer.status) !== 'active') {
        return { proceed: false, result: { isolated: false, skipped: true,
          reason: 'status-berubah', waIsolir,
          message: 'Status pelanggan berubah sesudah WA isolir; isolir dibatalkan.' } };
      }
      return { proceed: true };
    }
    const freshWaCust = getCustomerById(id) || customer;
    waIsolir = freshWaCust.phone
      ? await sendIsolirWhatsApp(freshWaCust, mikrotikOkForMsg,
          { manual: opts.manual === true })
      : { sent: false, provenFailed: true,
          campaignDate: todayLocalYmd(),
          reason: 'nomor WhatsApp pelanggan kosong' };
    if (waIsolir.cancelledPaid && !opts.manual) {
      clearIsolirWaRetry(id);
      return { proceed: false, result: { isolated: false, skipped: true,
        reason: 'sudah-tidak-menunggak', waIsolir,
        message: 'Tagihan sudah lunas saat WA isolir antre; isolir dibatalkan, internet tidak dimatikan.' } };
    }
    if (waIsolir.sent || waIsolir.duplicate || waIsolir.cancelledPaid) {
      clearIsolirWaRetry(id);
    } else {
      scheduleIsolirWaRetry(id, {
        attempts: waIsolir.heldQuiet ? 0 : 1,
        campaignDate: waIsolir.campaignDate,
        error: waIsolir.reason, mikrotikOk: mikrotikOkForMsg,
        manual: opts.manual === true,
        pendingIsolation: true,
        uncertain: waIsolir.uncertain === true });
      const freshHeld = getCustomerById(id);
      if (freshHeld) customer = freshHeld;
      return { proceed: false, result: { isolated: false, skipped: true,
        reason: 'wa-belum-terkirim', retryPending: true, waIsolir,
        message: 'WA isolir belum terkirim (' +
          (waIsolir.reason || 'tidak terbaca') +
          '); isolir ditahan, internet tidak dimatikan, WA dicoba ' +
          'lagi terjadwal.' } };
    }
    const freshAfterWa = getCustomerById(id);
    if (freshAfterWa) customer = freshAfterWa;
    if (!opts.manual) {
      const guardAfterWa = m34.isolationGuard(db, id, {});
      if (!guardAfterWa.ok) {
        clearIsolirWaRetry(id);
        return { proceed: false, result: { isolated: false, skipped: true,
          reason: guardAfterWa.reason || 'baru-bayar', waIsolir,
          message: 'Pelanggan tidak lagi berhak diisolir sesudah WA dikirim (' +
            (guardAfterWa.message || guardAfterWa.reason || 'baru bayar') +
            '); isolir dibatalkan, internet tidak dimatikan.' } };
      }
    }
    if (normalizeCustomerStatus44(customer.status) !== 'active') {
      clearIsolirWaRetry(id);
      return { proceed: false, result: { isolated: false, skipped: true,
        reason: 'status-berubah', waIsolir,
        message: 'Status pelanggan berubah sesudah WA isolir; isolir dibatalkan.' } };
    }
    return { proceed: true };
  };

  if (hasMikrotikConnection && !effectiveRouterId) {
    logger.warn(`[suspendCustomer] Pelanggan "${customer.name}" (ID: ${id}) memiliki koneksi ${customer.connection_type} tapi router_id NULL dan tidak ada default router. Isolir lokal hanya, MikroTik tidak diupdate.`);
    mikrotikOk = false; mikrotikError = 'router MikroTik tidak ditemukan';
    const waRouter = await waFirst(false);
    if (!waRouter.proceed) return waRouter.result;
    const updLocal = db.prepare("UPDATE customers SET status='suspended' WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif')").run(id);
    if (!updLocal.changes) return { isolated: false, skipped: true, reason: 'status-berubah', message: 'Status pelanggan berubah; isolir dibatalkan.' };
    markMikrotikRetry('isolir', id, mikrotikError,
      { manual: opts.manual === true });
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, { kind: 'isolir_mikrotik_gagal',
      entityType: 'customer', entityId: id,
      reason: 'Isolir lokal tercatat tetapi MikroTik TIDAK terisolir (router tidak ditemukan); periksa manual.',
      dedupeKey: 'isolir-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    return { isolated: false, localOnly: true, mikrotikOk: false, waIsolir,
      message: 'Status lokal suspended, tetapi MikroTik belum terisolir (router tidak ditemukan).' };
  }

  // WA DULU (no.3 Imam), baru MikroTik diisolir.
  const waGate = await waFirst(true);
  if (!waGate.proceed) return waGate.result;
  // UPDATE MIKROTIK sebelum update database status
  let isoApplied = null;
  try {
    isoApplied = await applyMikrotikIsolir(customer);
  } catch (mikrotikErr) {
    mikrotikOk = false; mikrotikError = mikrotikErr.message;
    logger.error(`[suspendCustomer] GAGAL ubah profil di MikroTik: ${mikrotikErr.message}. Status lokal ditandai, TIDAK dinyatakan terisolir penuh.`);
  }

  // Balapan di tengah await MikroTik: cek ulang saklar, status,
  // dan hak isolir sesudah profil terlanjur diubah. Saklar mati
  // (global/per pelanggan), status berubah, baru bayar, atau
  // tanggal isolir digeser -> kembalikan profil, JANGAN tulis
  // suspended. WA sudah dikirim duluan (no.3); profil yang
  // terlanjur diubah dikembalikan. Isolir manual eksplisit
  // tidak dibatalkan saklar/due, tetapi status berubah tetap
  // membatalkannya (keputusan manusia terbaru menang).
  const rollbackIsolirProfile = async (alasan) => {
    try { await applyMikrotikActivate(getCustomerById(id) || customer); }
    catch (_) {
      markMikrotikRetry('aktivasi', id, 'rollback isolir: ' + alasan);
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'isolir_rollback_gagal', entityType: 'customer', entityId: id,
        reason: 'Isolir dibatalkan (' + alasan + ') tetapi profil MikroTik GAGAL dikembalikan; periksa manual agar pelanggan tidak terputus tanpa status isolir.',
        dedupeKey: 'isolir-rollback-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    }
    clearMikrotikRetry('isolir', id); clearIsolirWaRetry(id);
  };
  const freshAfterMt = getCustomerById(id);
  const freshStatus = normalizeCustomerStatus44(freshAfterMt && freshAfterMt.status);
  if (['suspended', 'isolated'].includes(freshStatus)) {
    // Proses lain sudah mengisolir: profil isolir memang yang
    // benar, jangan dikembalikan dan jangan WA dobel dari sini.
    if (!mikrotikOk) markMikrotikRetry('isolir', id, mikrotikError,
      { manual: opts.manual === true });
    return { isolated: mikrotikOk, alreadyIsolated: true, mikrotikOk, waIsolir,
      message: 'Pelanggan sudah terisolir saat isolir berjalan; tidak diulang.' };
  }
  if (freshStatus !== 'active') {
    await rollbackIsolirProfile('status berubah menjadi ' +
      String((freshAfterMt && freshAfterMt.status) || '-'));
    return { isolated: false, skipped: true, reason: 'status-berubah',
      message: 'Status pelanggan berubah saat isolir berjalan; isolir dibatalkan dan profil dikembalikan.' };
  }
  const _recheck = opts.manual ? { ok: true } : m34.isolationGuard(db, id, {});
  if (!_recheck.ok) {
    await rollbackIsolirProfile(_recheck.reason || 'guard');
    const saklarMati = ['auto-isolate-disabled',
      'customer-auto-isolate-disabled'].includes(_recheck.reason);
    return { isolated: false, skipped: true,
      reason: saklarMati ? 'saklar-isolir-mati' : (_recheck.reason || 'baru-bayar'),
      message: saklarMati
        ? 'Saklar isolir otomatis dimatikan saat isolir berjalan; isolir dibatalkan dan profil dikembalikan.'
        : 'Pelanggan tidak lagi berhak diisolir saat isolir berjalan (' +
          (_recheck.message || _recheck.reason || 'baru bayar') +
          '); isolir dibatalkan dan profil dikembalikan.' };
  }
  // Audit34 F4: update status bersyarat (bukan data lama penuh);
  // status berubah pada celah terakhir = batal + profil kembali.
  const statusUpd = db.prepare("UPDATE customers SET status='suspended' WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif')").run(id);
  if (!statusUpd.changes) {
    const stNow = normalizeCustomerStatus44((getCustomerById(id) || {}).status);
    if (!['suspended', 'isolated'].includes(stNow)) {
      await rollbackIsolirProfile('status berubah pada penulisan akhir');
    }
    return { isolated: false, skipped: true, reason: 'status-berubah',
      message: 'Status pelanggan berubah saat isolir; dibatalkan dan profil dikembalikan.' };
  }
  if (!mikrotikOk) {
    // Penanda retry persisten: cron mengulang MikroTik sampai
    // berhasil, bukan berhenti di review manual saja.
    markMikrotikRetry('isolir', id, mikrotikError,
      { manual: opts.manual === true });
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, { kind: 'isolir_mikrotik_gagal',
      entityType: 'customer', entityId: id,
      reason: 'Isolir MikroTik GAGAL (' + mikrotikError + '); pelanggan belum tentu terputus, retry otomatis dijadwalkan.',
      dedupeKey: 'isolir-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
  } else {
    clearMikrotikRetry('isolir', id);
    clearMikrotikRetry('aktivasi', id);
  }

  // WA sudah dikirim sebelum MikroTik (no.3 Imam); hasil WA
  // (terkirim/gagal+retry terjadwal) dibawa di waIsolir.
  const kickedFinal = Number(isoApplied && isoApplied.kicked) || 0;
  return { isolated: mikrotikOk, localOnly: !mikrotikOk, mikrotikOk,
    waIsolir, kicked: kickedFinal,
    message: mikrotikOk
      ? 'Pelanggan terisolir terbukti di MikroTik' +
        (kickedFinal ? `, ${kickedFinal} sesi lama diputus` : ', tidak ada sesi aktif') +
        (waIsolir && waIsolir.sent ? ', WA isolir terkirim.'
          : waIsolir && waIsolir.duplicate
            ? ', WA isolir sudah terkirim hari ini.'
            : ', WA isolir belum terbaca.')
      : 'Status lokal suspended, MikroTik GAGAL diisolir: ' + mikrotikError };
}

function _handleUnsuspendInvoice(id, customer, wasSuspended, targetStatus) {
  if (wasSuspended && (targetStatus === 'active' || targetStatus === 'ditangguhkan') && customer.package_id) {
    try {
      const now = getWibNow(); // periode berjalan menurut WIB
      const curMonth = now.getMonth() + 1;
      const curYear = now.getFullYear();
      const existingCurInv = db.prepare('SELECT id FROM invoices WHERE customer_id = ? AND period_month = ? AND period_year = ? LIMIT 1').get(id, curMonth, curYear);
      if (!existingCurInv) {
        const billingSvc = require('./billingService');
        billingSvc.generateInvoiceForCustomer(id, curMonth, curYear);
        logger.info(`[activateCustomer] Pelanggan "${customer.name}" (ID: ${id}) dibuka dari isolir (status: ${targetStatus}). Tagihan periode berjalan ${curMonth}/${curYear} otomatis diterbitkan.`);
      }
    } catch (invErr) {
      logger.error(`[activateCustomer] Gagal generate tagihan periode berjalan untuk pelanggan "${customer.name}" (ID: ${id}): ${invErr.message}`);
    }
  }
}

/** Terapkan buka isolir ke MikroTik saja. Throw = gagal.
 * opts.forceKickSession: pelanggan memang terisolir, sesi yang
 * jalan sesi isolir wajib diputus walau profil sudah benar. */
async function applyMikrotikActivate(customer, opts = {}) {
  const connType = normalizeConnectionType44(customer.connection_type || 'pppoe');
  const effectiveRouterId = getEffectiveRouterId(customer.router_id);
  const hasConn = connType === 'pppoe' && customer.pppoe_username ||
    connType === 'static' && customer.static_ip ||
    connType === 'hotspot' && customer.hotspot_username;
  if (hasConn && !effectiveRouterId) {
    throw new Error('router MikroTik tidak ditemukan');
  }
  const mikrotikSvc = require('./mikrotikService');
  if (connType === 'static' && customer.static_ip) {
    const pkg = getPackageById(customer.package_id);
    let limit = '5M/5M';
    if (pkg) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const upMbps = up > 0 ? Math.max(1, Math.round(up / 1000)) : 5;
      const downMbps = down > 0 ? Math.max(1, Math.round(down / 1000)) : 5;
      limit = `${upMbps}M/${downMbps}M`;
    }
    await mikrotikSvc.manageStaticIp({
      ip: customer.static_ip, name: customer.name, limit,
      isolate: false
    }, effectiveRouterId);
  } else if (connType === 'pppoe' && customer.pppoe_username) {
    const pkg = getPackageById(customer.package_id);
    const targetProfile = pkg ? pkg.name : 'default';
    // Buka isolir wajib terbukti: profil paket + disabled=no
    // dibaca ulang, sesi isolir diputus terbukti. Jalan lama
    // setPppoeProfile hanya ganti profil bila berubah dan kick
    // gagal ditelan, itu akar lunas tapi tidak reconnect.
    if (typeof mikrotikSvc.ensurePppoeActive === 'function') {
      await mikrotikSvc.ensurePppoeActive(
        customer.pppoe_username, targetProfile, effectiveRouterId,
        { forceKick: opts.forceKickSession === true });
    } else {
      await mikrotikSvc.setPppoeProfile(
        customer.pppoe_username, targetProfile, effectiveRouterId);
    }
  } else if (connType === 'hotspot' && customer.hotspot_username) {
    const pkg = getPackageById(customer.package_id);
    const targetProfile = String(customer.hotspot_profile || '').trim() ||
      (pkg ? pkg.name : '');
    // Baca dulu: user hotspot sudah benar tidak ditulis ulang
    // (password/profile asli tidak ditimpa tiap pembayaran).
    let hsOk = false;
    if (typeof mikrotikSvc.getHotspotUserByName === 'function') {
      const hs = await mikrotikSvc.getHotspotUserByName(
        String(customer.hotspot_username || '').trim(), effectiveRouterId);
      hsOk = Boolean(hs) && hs.disabled !== 'true' && hs.disabled !== true &&
        (!targetProfile || String(hs.profile || '') === targetProfile);
    }
    if (!hsOk) await mikrotikSvc.upsertHotspotUser({
      username: String(customer.hotspot_username || '').trim(),
      password: String(customer.hotspot_password || customer.hotspot_username || ''),
      profile: targetProfile,
      macAddress: String(customer.mac_address || '').trim(),
      disabled: false
    }, effectiveRouterId);
  }
  return { mikrotikOk: true, effectiveRouterId };
}

/**
 * Retry buka isolir MikroTik yang kemarin gagal: status lokal
 * sudah aktif + berpenanda. Berhasil = penanda hilang; tidak
 * ada invoice/WA buka kedua.
 */
async function retryActivateMikrotik(id) {
  return withCustomerNetworkLock(id, () => retryActivateMikrotikInner(id));
}
async function retryActivateMikrotikInner(id) {
  const customer = getCustomerById(id);
  if (!customer) return { activated: false, skipped: true, message: 'Pelanggan tidak ditemukan.' };
  if (!hasMikrotikRetry('aktivasi', id)) {
    return { activated: true, alreadyActive: true, mikrotikOk: true,
      message: 'Tidak ada kegagalan MikroTik tercatat; buka isolir tidak diulang.' };
  }
  if (!['active', 'ditangguhkan'].includes(
      normalizeCustomerStatus44(customer.status))) {
    clearMikrotikRetry('aktivasi', id);
    return { activated: false, skipped: true, reason: 'bukan-aktif',
      message: 'Status pelanggan bukan aktif; retry buka isolir dibatalkan.' };
  }
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'retry aktivasi');
  } catch (e) {
    return { activated: false, skipped: true, maintenance: true, message: e.message };
  }
  try {
    // Retry = buka isolir kemarin belum terbukti: sesi lama
    // wajib diputus walau profil secret sudah benar.
    await applyMikrotikActivate(customer, { forceKickSession: true });
  } catch (e) {
    markMikrotikRetry('aktivasi', id, e.message);
    return { activated: false, localOnly: true, mikrotikOk: false,
      retryPending: true,
      message: 'MikroTik masih gagal diaktifkan: ' + e.message };
  }
  clearMikrotikRetry('aktivasi', id);
  clearMikrotikRetry('isolir', id);
  return { activated: true, mikrotikOk: true, retried: true,
    message: 'Pelanggan diaktifkan (retry MikroTik berhasil).' };
}

async function activateCustomer(id, targetStatus = 'active') {
  return withCustomerNetworkLock(id,
    () => activateCustomerInner(id, targetStatus));
}

async function activateCustomerInner(id, targetStatus = 'active') {
  // Audit43 #2: target hanya status buka yang sah; status asing
  // (suspended/inactive/teks bebas) tidak pernah ditulis lewat
  // jalur aktivasi, dan ID wajib bulat positif.
  const cid43 = strictPositiveId(id);
  // Audit45 #3: target buka alias legacy ('aktif'/'deferred'/
  // 'paused') dinormalkan; asing tetap ditolak.
  const target43 = normalizeCustomerStatus44(targetStatus ?? 'active');
  if (cid43 === null || !['active', 'ditangguhkan'].includes(target43)) {
    const e = new Error('Aktivasi pelanggan tidak valid: ID wajib angka bulat positif dan status tujuan wajib active/ditangguhkan. Status lama tidak diubah.');
    e.statusCode = 400; e.definiteNoEffect = true; throw e;
  }
  id = cid43; targetStatus = target43;
  if (targetStatus === 'ditangguhkan') {
    // Anomali 26 Des #4 (guard pusat semua jalur buka manual):
    // masih menunggak jatuh tempo -> AKTIF, bukan ditangguhkan
    // yang lolos cron isolir berikutnya. Bulan depan saja
    // tidak mengubah apa pun di sini.
    try {
      const nowWib = getWibNow(); // P1-3: jam dinding WIB eksplisit
      const curIdx = nowWib.getFullYear() * 12 + (nowWib.getMonth() + 1);
      const dueRow = db.prepare(`SELECT COUNT(*) c FROM invoices
        WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
          AND (period_year*12+period_month) <= ?`).get(id, curIdx);
      if (Number(dueRow && dueRow.c || 0) > 0) targetStatus = 'active';
    } catch (_) { targetStatus = 'active'; }
  }
  try {
    require('./moneyAudit34Service')
      .assertNotMaintenance(db, 'aktivasi pelanggan');
  } catch (e) {
    return { activated: false, skipped: true, maintenance: true,
      mikrotikOk: false, message: e.message };
  }
  const customer = getCustomerById(id);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  const initialStatus43 = String(customer.status || '').trim().toLowerCase();
  // Audit44 #5: status/tipe koneksi asing ditolak SEBELUM
  // MikroTik disentuh; aktivasi tidak menebak maksud data rusak.
  if (!normalizeCustomerStatus44(customer.status) ||
      !normalizeConnectionType44(customer.connection_type || 'pppoe')) {
    const e = new Error('Status/tipe koneksi pelanggan belum terbaca (' +
      (initialStatus43 || '-') + '/' +
      String(customer.connection_type || '-').trim().toLowerCase() +
      '); aktivasi ditahan, perbaiki data pelanggan dulu. Status lama tidak diubah.');
    e.statusCode = 400; e.definiteNoEffect = true; throw e;
  }
  const connType44 = normalizeConnectionType44(customer.connection_type || 'pppoe');
  if (normalizeCustomerStatus44(customer.status) === targetStatus) {
    clearIsolirWaRetry(id);
    if (hasMikrotikRetry('aktivasi', id)) {
      return retryActivateMikrotikInner(id);
    }
    // Status database aktif BUKAN bukti MikroTik terbuka:
    // secret bisa masih profil isolir/disabled (buka isolir
    // kemarin gagal, isolir manual WinBox). Buktikan dulu;
    // sesi normal tidak diputus, hanya profil/disabled yang
    // salah yang diperbaiki + sesi isolirnya diputus.
    try {
      await applyMikrotikActivate(customer);
    } catch (mtErr) {
      markMikrotikRetry('aktivasi', id, mtErr.message);
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'aktivasi_mikrotik_gagal', entityType: 'customer', entityId: id,
        reason: 'Pelanggan sudah lunas/aktif di database tetapi MikroTik BELUM terbukti terbuka (' +
          mtErr.message + '); retry otomatis tiap 5 menit dijadwalkan.',
        dedupeKey: 'aktivasi-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
      return { activated: false, alreadyActive: true, localOnly: true,
        mikrotikOk: false, retryPending: true,
        message: 'Status lokal aktif, MikroTik BELUM terbukti terbuka: ' + mtErr.message };
    }
    clearMikrotikRetry('isolir', id);
    return { activated: true, alreadyActive: true, mikrotikOk: true,
      message: 'Pelanggan sudah aktif dan MikroTik terbukti terbuka.' };
  }
  // Tulis HANYA kolom status dari snapshot segar bersyarat status
  // awal: edit paket/saldo/tanggal isolir yang masuk selama
  // await MikroTik tidak ditimpa snapshot lama, dan perubahan
  // status manusia lain (mis. dinonaktifkan) tidak dibalik diam.
  const writeFreshStatus43 = () => {
    const fresh = getCustomerById(id);
    if (!fresh) return { ok: false, fresh: null };
    const upd = db.prepare(
      "UPDATE customers SET status=? WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))=?")
      .run(targetStatus, id, initialStatus43);
    return { ok: upd.changes === 1, fresh: getCustomerById(id) || fresh };
  };

  const wasSuspended = ['suspended','isolated'].includes(normalizeCustomerStatus44(customer.status));

  // Get effective router_id (respects multi-router mode setting)
  const effectiveRouterId = getEffectiveRouterId(customer.router_id);

  // Validate router_id is present if customer has MikroTik connection
  const hasMikrotikConnection = connType44 === 'pppoe' && customer.pppoe_username
    || connType44 === 'static' && customer.static_ip
    || connType44 === 'hotspot' && customer.hotspot_username;
  
  if (hasMikrotikConnection && !effectiveRouterId) {
    logger.warn(`[activateCustomer] Pelanggan "${customer.name}" (ID: ${id}) memiliki koneksi ${customer.connection_type} tapi router_id NULL dan tidak ada default router. Aktivasi lokal hanya, MikroTik tidak diupdate.`);
    const written43 = writeFreshStatus43();
    if (!written43.ok) {
      return { activated: false, skipped: true, statusChanged: true,
        mikrotikOk: false,
        message: 'Status pelanggan berubah sejak aktivasi dimulai; aktivasi dibatalkan, periksa status terbaru.' };
    }
    clearIsolirWaRetry(id);
    _handleUnsuspendInvoice(id, written43.fresh, wasSuspended, targetStatus);
    markMikrotikRetry('aktivasi', id, 'router MikroTik tidak ditemukan');
    clearMikrotikRetry('isolir', id);
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'aktivasi_mikrotik_gagal', entityType: 'customer', entityId: id,
      reason: 'Aktivasi lokal tercatat tetapi router MikroTik tidak ditemukan; retry otomatis dijadwalkan.',
      dedupeKey: 'aktivasi-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    return { activated: false, localOnly: true, mikrotikOk: false,
      message: 'Status lokal berubah, tetapi MikroTik belum diaktifkan (router tidak ditemukan).' };
  }

  let mikrotikOk42 = true; let mikrotikError42 = '';

  // UPDATE MIKROTIK DULU sebelum update database status (priority: network change)
  try {
    await applyMikrotikActivate(customer,
      { forceKickSession: wasSuspended });
  } catch (mikrotikErr) {
    mikrotikOk42 = false; mikrotikError42 = mikrotikErr.message;
    logger.error(`[activateCustomer] GAGAL ubah profil di MikroTik: ${mikrotikErr.message}. Tetap update status ke database.`);
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'aktivasi_mikrotik_gagal', entityType: 'customer', entityId: id,
      reason: 'Aktivasi lokal tercatat tetapi MikroTik GAGAL diaktifkan (' +
        mikrotikError42 + '); retry otomatis dijadwalkan.',
      dedupeKey: 'aktivasi-mikrotik-gagal:' + id + ':' + todayLocalYmd() }); } catch (_) {}
  }

  // Update HANYA status dari snapshot segar SETELAH MikroTik
  // (berhasil/gagal): field uang lain yang berubah selama await
  // tetap nilai terbarunya.
  const written43 = writeFreshStatus43();
  if (!written43.ok) {
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'aktivasi_status_berubah', entityType: 'customer', entityId: id,
      reason: 'Status pelanggan berubah selama aktivasi MikroTik; status terbaru dipertahankan, periksa manual apakah layanan harus dibuka/ditutup.',
      dedupeKey: 'aktivasi-status-berubah:' + id + ':' + todayLocalYmd() }); } catch (_) {}
    return { activated: false, skipped: true, statusChanged: true,
      localOnly: true, mikrotikOk: mikrotikOk42,
      message: 'Status pelanggan berubah sejak aktivasi dimulai; status terbaru dipertahankan, aktivasi tidak dinyatakan berhasil.' };
  }
  clearIsolirWaRetry(id);
  _handleUnsuspendInvoice(id, written43.fresh, wasSuspended, targetStatus);
  if (mikrotikOk42) {
    clearMikrotikRetry('aktivasi', id);
    clearMikrotikRetry('isolir', id);
  } else {
    markMikrotikRetry('aktivasi', id, mikrotikError42);
    clearMikrotikRetry('isolir', id);
  }
  return { activated: mikrotikOk42, localOnly: !mikrotikOk42,
    mikrotikOk: mikrotikOk42,
    message: mikrotikOk42 ? 'Pelanggan diaktifkan.'
      : 'Status lokal berubah, MikroTik GAGAL diaktifkan: ' + mikrotikError42 };
}

/**
 * Top-up / Deposit or Adjust Customer Balance manually by Admin/Cashier
 * @param {number|string} customerId 
 * @param {number} amount - positive number
 * @param {string} note - memo or payment source
 * @param {string} actorName - admin or cashier name
 * @param {'add'|'deduct'} actionType - 'add' or 'deduct'
 * @param {boolean} sendWhatsApp - whether to send WA notification
 */
async function topupCustomerBalance(customerId, amount, note = '', actorName = 'Admin', actionType = 'add', sendWhatsApp = true) {
  const cid = strictPositiveId(customerId);
  const { parsePositiveIntMoney } = require('../utils/moneyRolePolicy');
  const amt = parsePositiveIntMoney(amount);
  if (cid === null || amt === null || amt > 100000000) {
    throw new Error('ID Pelanggan dan nominal bulat lebih dari Rp0 wajib diisi. Nominal negatif tidak dibalik otomatis.');
  }
  if (actionType !== 'add' && actionType !== 'deduct') {
    throw new Error('Aksi saldo tidak dikenal. Pilih tambah atau potong.');
  }

  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(cid);
  if (!customer) {
    throw new Error('Pelanggan tidak ditemukan.');
  }

  const isDeduct = actionType === 'deduct';
  // Audit39 #2: potong saldo manual ditahan selama maintenance
  // (tambah saldo sudah dijaga creditBalanceWithDebtOffset).
  if (isDeduct) {
    require('./moneyAudit34Service')
      .assertNotMaintenance(db, 'pemotongan saldo pelanggan');
  }
  const requestedDelta = isDeduct ? -amt : amt;
  let before = strictBalance(customer.balance);
  if (before === null) {
    throw new Error('Saldo pelanggan saat ini belum terbaca utuh; saldo tidak diubah. Periksa data pelanggan dulu.');
  }
  let after = Math.max(0, before + requestedDelta);
  // Ledger/notifikasi wajib nominal AKTUAL sesudah clamp saldo >= 0,
  // bukan nominal diminta (potong > saldo tidak boleh tercatat penuh).
  let delta = after - before;
  let actualAmt = Math.abs(delta);

  const manualOrderId = `MANUAL-${Date.now()}-${cid}-${crypto.randomBytes(8).toString('hex')}`;
  let offsetInfo34 = null;
  if (!isDeduct) {
    // Audit34 T5: tambah saldo lewat fungsi pusat offset hutang.
    const credited = require('./moneyAudit34Service').creditBalanceWithDebtOffset(db, {
      ownerType: 'customer', ownerId: cid, amount: amt, actorName,
      source: 'manual', note: note || 'Deposit manual', dedupeKey: manualOrderId });
    before = credited.balanceBefore; after = credited.balanceAfter;
    delta = credited.creditAfterOffset; actualAmt = amt; offsetInfo34 = credited;
  } else db.transaction(() => {
    const fresh = db.prepare('SELECT balance FROM customers WHERE id = ?').get(cid);
    before = strictBalance(fresh && fresh.balance);
    if (before === null) {
      throw new Error('Saldo pelanggan saat ini belum terbaca utuh; saldo tidak diubah.');
    }
    // Audit32: potong melebihi saldo DITOLAK tegas, bukan clamp
    // diam-diam lalu route menampilkan nominal diminta.
    if (isDeduct && amt > before) {
      const { noEffectError } = require('../utils/moneyRolePolicy');
      throw noEffectError(`Saldo pelanggan Rp ${before.toLocaleString('id-ID')} tidak cukup untuk dipotong Rp ${amt.toLocaleString('id-ID')}; saldo tidak diubah.`, 409);
    }
    after = before + requestedDelta;
    delta = after - before;
    actualAmt = Math.abs(delta);
    if (delta === 0) {
      const { noEffectError } = require('../utils/moneyRolePolicy');
      throw noEffectError(isDeduct
        ? 'Saldo pelanggan Rp0; tidak ada yang bisa dipotong.'
        : 'Nominal saldo tidak mengubah saldo pelanggan.', 409);
    }
    const upd = db.prepare('UPDATE customers SET balance = ? WHERE id = ? AND balance = ?')
      .run(after, cid, before);
    if (!upd.changes) throw new Error('Saldo pelanggan berubah bersamaan; muat ulang lalu coba lagi.');

    const orderId = manualOrderId;
    const desc = note ? String(note).trim() : (isDeduct ? `Penyesuaian/Pemotongan Saldo oleh ${actorName}` : `Deposit Manual oleh ${actorName}`);
    
    // Ledger WAJIB satu transaksi dengan saldo: insert gagal =
    // seluruh transaksi batal, saldo tidak bergerak tanpa catatan.
    db.prepare(`
        INSERT INTO customer_topup_requests (
          customer_id, amount, payment_gateway, payment_order_id, payment_reference, payment_payload, status, paid_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'paid', (NOW_LOCAL()), (NOW_LOCAL()), (NOW_LOCAL()))
      `).run(
        cid,
        delta,
        'MANUAL_ADMIN',
        orderId,
        desc,
        JSON.stringify({ actorName, actionType, note: desc, before, after, requestedAmount: amt, actualAmount: actualAmt, clamped: actualAmt !== amt, timestamp: new Date().toISOString() })
      );
  })();

  // Pembayaran/deposit wajib WA admin + Telegram + aplikasi (Imam).
  try {
    require('./paymentNotifyService').notifyPaymentAdmin({
      dedupeKey: `payment:customer-balance:${manualOrderId}`, type: 'payment',
      severity: isDeduct ? 'warning' : 'info',
      title: isDeduct ? `⚠️ Penyesuaian saldo pelanggan` : `💰 Deposit saldo pelanggan`,
      body: `${customer.name} ${isDeduct ? '-' : '+'}Rp ${actualAmt.toLocaleString('id-ID')} oleh ${actorName}. Saldo Rp ${after.toLocaleString('id-ID')}.`,
      speech: isDeduct ? `Penyesuaian saldo ${customer.name}.` : `Deposit saldo ${customer.name} berhasil.`,
      payload: { customerId: cid, amount: actualAmt, requestedAmount: amt, orderId: manualOrderId },
      text: `${isDeduct ? '⚠️ *PENYESUAIAN SALDO PELANGGAN*' : '✅ *DEPOSIT SALDO PELANGGAN*'}\n\n👤 *Nama:* ${customer.name}\n💰 *Nominal:* ${isDeduct ? '-' : ''}Rp ${actualAmt.toLocaleString('id-ID')}\n💳 *Saldo sekarang:* Rp ${after.toLocaleString('id-ID')}\n🏷️ *Oleh:* ${actorName}${note ? `\n📝 *Keterangan:* ${note}` : ''}`
    });
  } catch (_) {}

  // WhatsApp Notification pelanggan: antrean pembayaran persisten
  // (tidak hilang saat WA putus), kategori payment anti-spam.
  if (sendWhatsApp && customer.phone) {
    const waMsg = !isDeduct
      ? require('./whatsappService').renderCustomerTemplateMessage(
          'whatsapp_topup_message', {
            nama: customer.name || '',
            nominal: `Rp ${actualAmt.toLocaleString('id-ID')}`,
            saldo: `Rp ${after.toLocaleString('id-ID')}`,
            rincian: `📝 *Keterangan:* ${note || 'Setor Tunai / Manual'}\n👤 *Diterima oleh:* ${actorName}` })
      : `⚠️ *PENYESUAIAN SALDO DOMPET*\n\nHalo *${customer.name}*,\nTerdapat penyesuaian/pemotongan saldo dompet Anda oleh pihak admin.\n\n🔻 *Nominal:* -Rp ${actualAmt.toLocaleString('id-ID')}\n💳 *Sisa Saldo:* Rp ${after.toLocaleString('id-ID')}\n📝 *Keterangan:* ${note || 'Penyesuaian Saldo'}\n👤 *Petugas:* ${actorName}`;
    try {
      require('./techWaNotifyService').enqueuePaymentCustomer({
        dedupeBase: `customer-balance:${manualOrderId}`, phone: customer.phone,
        type: 'payment', message: waMsg
      });
    } catch (waErr) {
      logger.error('[topupCustomerBalance] WA notification error: ' + waErr.message);
    }
  }

  return {
    success: true,
    customerId: cid,
    customer,
    before,
    after,
    delta,
    requestedAmount: amt,
    actualAmount: actualAmt,
    clamped: actualAmt !== amt,
    actionType, offsetTotal: offsetInfo34 ? offsetInfo34.offsetTotal : 0,
    creditAfterOffset: offsetInfo34 ? offsetInfo34.creditAfterOffset : actualAmt
  };
}

/**
 * Helper untuk membatasi query pelanggan berdasarkan wilayah tugas kolektor.
 * Jika kolektor sudah ditentukan wilayahnya (misal: "pegagan"):
 * - Kolektor HANYA bisa melihat pelanggan di wilayahnya sendiri.
 * - Tidak bisa melihat pelanggan di wilayah lain atau tanpa wilayah.
 * - Tidak bisa melihat pelanggan yang sudah secara spesifik ditugaskan ke kolektor lain.
 * Jika kolektor tidak ditentukan wilayahnya (kosong / "semua" / bebas):
 * - Kolektor bisa melihat semua pelanggan (kecuali yang ditugaskan ke kolektor lain).
 */
function getCollectorCustomerWhere(collector, tableAlias = 'c') {
  let col = collector;
  if (typeof collector === 'number' || typeof collector === 'string') {
    col = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(Number(collector));
  }
  const colId = Number(col?.id || col?.collectorId || 0);
  const rawArea = String(col?.area || '').trim();

  // Audit43 integrasi: definisi wilayah kolektor sama teknisi
  // ('Semua Area'/'semua-area/bebas' = bebas, spasi ganda sama).
  const areaSvc43 = require('./techService');
  const areas = rawArea.split(',')
    .map(a => areaSvc43.normalizeAreaName(a))
    .filter(a => a.length > 0 &&
      !['semua', 'all', 'bebas', 'semua area', 'semua wilayah',
        'semua area / bebas', 'semua / bebas', 'all areas'].includes(a));

  if (areas.length > 0) {
    const placeholders = areas.map(() => '?').join(', ');
    const areaSql43 = `TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${tableAlias}.area,''))),char(9),' '),'-',' '),'_',' '),'/',' '),'.',' '),'\\',' '),'–',' '),'—',' '),'  ',' '),'  ',' '),'  ',' '),'  ',' '))`; // Audit44 #4 hyphen=spasi sama teknisi
    const where = `(${areaSql43} IN (${placeholders}) AND (${tableAlias}.collector_id = ? OR ${tableAlias}.collector_id IS NULL OR ${tableAlias}.collector_id = 0))`;
    const params = [...areas, colId];
    return { where, params, isRestricted: true, areas };
  } else {
    const where = `(${tableAlias}.collector_id = ? OR ${tableAlias}.collector_id IS NULL OR ${tableAlias}.collector_id = 0)`;
    const params = [colId];
    return { where, params, isRestricted: false, areas: [] };
  }
}

/**
 * Validasi apakah kolektor berhak mengakses data / transaksi seorang pelanggan.
 */
function canCollectorAccessCustomer(collector, customer) {
  if (!collector || !customer) return false;
  let col = collector;
  if (typeof collector === 'number' || typeof collector === 'string') {
    col = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(Number(collector));
  }
  const colId = Number(col?.id || col?.collectorId || 0);
  const custColId = Number(customer?.collector_id || 0);

  // Jika pelanggan secara spesifik ditugaskan ke kolektor lain, tolak
  if (custColId > 0 && custColId !== colId) {
    return false;
  }

  const rawArea = String(col?.area || '').trim();
  const areaSvc43 = require('./techService');
  const areas = rawArea.split(',')
    .map(a => areaSvc43.normalizeAreaName(a))
    .filter(a => a.length > 0 &&
      !['semua', 'all', 'bebas', 'semua area', 'semua wilayah',
        'semua area / bebas', 'semua / bebas', 'all areas'].includes(a));

  if (areas.length > 0) {
    const custArea = areaSvc43.normalizeAreaName(customer?.area);
    if (!custArea) return false;
    return areas.includes(custArea);
  }

  return true;
}

module.exports = {
  getAllCustomers, getAllCustomerAreas, getCustomerById, createCustomer, updateCustomer, deleteCustomer, bulkDeleteCustomers, deactivateCustomer, bulkDeactivateCustomers, getCustomerStats,
  getAllPackages, getPackageById, createPackage, updatePackage, deletePackage,
  suspendCustomer, activateCustomer, retrySuspendMikrotik,
  retryActivateMikrotik, retryDeactivateMikrotik, listMikrotikRetryIds, hasMikrotikRetry,
  readMikrotikRetry, markMikrotikRetry, withCustomerNetworkLock,
  syncCustomerPppoeSecretToMikrotik, createCustomerWithMikrotikSync,
  updateCustomerWithMikrotikSync,
  retryIsolirWhatsApp, listIsolirWaRetryIds, readIsolirWaRetry,
  scheduleIsolirWaRetry, clearIsolirWaRetry, isolirWaRetryDecision,
  isIsolirWaQuietHours, nextIsolirWaQuietEndMs, sendIsolirWhatsApp,
  isolirWaStillDue,
  parseWibDateTimeMs, parseExpiredAtWibMs, calculateExpiredAt,
  attemptIsolirWaRetry,
  ISOLIR_WA_MAX_ATTEMPTS,
  findCustomerByAny, findCustomersBySharedPhone, updateCustomerCablePath,
  resetPromoCyclesUsed, getEffectiveRouterId, topupCustomerBalance, parsePackageIdInput, assertPppoeUsernameUnique,
  strictPositiveId, strictOptionalId, strictIsolateDay, strictBalance,
  getCollectorCustomerWhere, canCollectorAccessCustomer,
  normalizeCustomerStatus44, normalizeConnectionType44
};

