'use strict';
/* Audit42 #15: type/kind/entity/gateway legacy beda huruf/spasi dinormalisasi di SQL. */
/**
 * Satu sumber kebenaran voucher hotspot:
 * - Profile/harga/durasi: metadata Mikhmon on-login MikroTik Voucher.
 * - Stok: /ip/hotspot/user + /ip/hotspot/active MikroTik Voucher.
 *   Belum terpakai hanya bila user aktif, uptime 0, dan comment masih
 *   comment generate (vc-/up-/kosong). Comment tanggal kedaluwarsa
 *   atau uptime > 0 = sudah terpakai. Disabled dipisah.
 * - Omzet tercatat Billing: penjualan seller/agent (amount_sell) +
 *   pesanan publik paid/fulfilled. Topup seller tidak dihitung lagi.
 * - Omzet aktivasi Mikhmon: /system/script comment=mikhmon yang
 *   dibuat on-login saat voucher pertama dipakai. Kode yang sudah
 *   tercatat sebagai penjualan seller/publik tidak ditambah lagi,
 *   supaya uang yang sama tidak dobel. Aktivasi batch/offline yang
 *   belum tercatat Billing ditambah sebagai komponen terpisah.
 * - Bila MikroTik/laporan tidak terbaca, angka aktivasi/stok null
 *   (belum terbaca), bukan 0 palsu; total omzet ditandai sebagian.
 */
const { parseMikhmonOnLogin, formatVoucherValidity } = require('./mikhmonParser');
const { isUsedEvidence, isDisabled } = require('./voucherBatchSync');

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_ABBR = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function pad2(n) { return String(n).padStart(2, '0'); }
function dateKey(y, m, d) { return `${y}-${pad2(m)}-${pad2(d)}`; }
function parseReportDate(raw) {
  const s = String(raw || '').trim().toLowerCase();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return dateKey(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})$/);
  if (m && MONTHS[m[1]]) return dateKey(Number(m[3]), MONTHS[m[1]], Number(m[2]));
  m = s.match(/^(\d{1,2})\/([a-z]{3})\/(\d{4})$/);
  if (m && MONTHS[m[2]]) return dateKey(Number(m[3]), MONTHS[m[2]], Number(m[1]));
  m = s.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);
  if (m) return dateKey(Number(m[3]), Number(m[2]), Number(m[1]));
  return null;
}
function ownerForMonth(year, month) { return `${MONTH_ABBR[month]}${year}`; }
function jakartaParts(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}
function shiftDay(parts, delta) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function parseMikhmonReportScript(row) {
  if (!row || String(row.comment || '').trim().toLowerCase() !== 'mikhmon') return null;
  const parts = String(row.name || '').split('-|-');
  if (parts.length < 8) return null;
  const date = parseReportDate(parts[0]);
  if (!date) return null;
  const amountField = String(parts[3] || '').trim();
  const amountRaw = amountField.replace(/[^\d]/g, '');
  const amount = amountRaw ? Number(amountRaw) : 0;
  return {
    id: row.id || row['.id'] || null,
    date,
    time: String(parts[1] || '').trim(),
    user: String(parts[2] || '').trim(),
    amount: Number.isFinite(amount) ? amount : 0,
    // Rp0 yang tertulis eksplisit adalah harga terbaca (voucher gratis/
    // belum diberi harga), bukan "belum terbaca". Hanya field harga
    // kosong/tanpa angka yang tidak diketahui nominalnya.
    amountKnown: /\d/.test(amountField),
    address: String(parts[4] || '').trim(),
    mac: String(parts[5] || '').trim(),
    validity: String(parts[6] || '').trim(),
    profile: String(parts[7] || '').trim(),
    comment: parts.slice(8).join('-|-').trim(),
    owner: String(row.owner || '').trim()
  };
}

function profileEvidence(profiles) {
  const map = new Map();
  const conflicts = new Set();
  for (const p of (Array.isArray(profiles) ? profiles : [])) {
    const name = String((p && p.name) || '').trim();
    if (!name) continue;
    const meta = parseMikhmonOnLogin(p.onLogin || p['on-login'] || '', { allowZeroPrice: true });
    const price = meta ? Math.floor(Number(meta.price) || 0) : 0;
    const validity = meta ? String(meta.validity || '').trim() : '';
    const prev = map.get(name);
    if (prev && (prev.price !== price || prev.validity !== validity)) {
      conflicts.add(name);
      map.delete(name);
      continue;
    }
    if (!conflicts.has(name)) {
      map.set(name, {
        profile_name: name,
        price,
        validity,
        validity_label: validity ? formatVoucherValidity(validity) : null,
        has_metadata: !!(meta && validity)
      });
    }
  }
  return { profiles: map, conflicts };
}

function summarizeHotspotStock(users, active, profiles) {
  if (!Array.isArray(users)) {
    return {
      available: false, total: null, availableStock: null, used: null,
      onlineUsers: null, onlineSessions: null, disabled: null,
      unknown: null, byProfile: [], source: 'MikroTik Voucher belum terbaca'
    };
  }
  const evidence = profileEvidence(profiles).profiles;
  const online = new Set((Array.isArray(active) ? active : [])
    .map(r => String((r && (r.user || r.name)) || '').trim().toLowerCase()).filter(Boolean));
  const by = new Map();
  const ensure = (name) => {
    if (!by.has(name)) {
      const meta = evidence.get(name) || {};
      by.set(name, {
        profile_name: name,
        // Harga Rp0 eksplisit dipertahankan 0; tanpa metadata = null.
        price: meta.has_metadata ? meta.price : null,
        validity: meta.has_metadata ? meta.validity : null,
        validity_label: meta.has_metadata ? meta.validity_label : null,
        has_metadata: !!meta.has_metadata,
        total: 0, availableStock: 0, used: 0, onlineUsers: 0, disabled: 0, unknown: 0
      });
    }
    return by.get(name);
  };
  for (const name of evidence.keys()) ensure(name);
  let availableStock = 0, used = 0, disabled = 0, unknown = 0;
  for (const u of users) {
    const name = String((u && u.name) || '').trim();
    const row = ensure(String((u && u.profile) || '').trim() || 'Profile tidak tercatat');
    row.total++;
    if (!name) { unknown++; row.unknown++; continue; }
    if (online.has(name.toLowerCase())) row.onlineUsers++;
    if (isDisabled(u)) { disabled++; row.disabled++; }
    else if (isUsedEvidence(u) || online.has(name.toLowerCase())) { used++; row.used++; }
    else { availableStock++; row.availableStock++; }
  }
  return {
    available: true,
    total: users.length,
    availableStock,
    used,
    onlineUsers: Array.isArray(active) ? online.size : null,
    onlineSessions: Array.isArray(active) ? active.length : null,
    disabled,
    unknown,
    byProfile: [...by.values()].sort((a, b) => (a.price || 0) - (b.price || 0)
      || a.profile_name.localeCompare(b.profile_name)),
    source: 'MikroTik Voucher: hotspot user + sesi aktif'
  };
}

function safeAll(db, sql, params) {
  try { return db.prepare(sql).all(...(params || [])) || []; } catch (_) { return []; }
}
function safeGet(db, sql, params) {
  try { return db.prepare(sql).get(...(params || [])) || {}; } catch (_) { return {}; }
}

/** Penjualan yang benar-benar tercatat Billing, per hari/kemarin/bulan. */
function recordedVoucherSales(db, routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const agent = safeGet(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS yesterday_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS yesterday_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN (CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS month_count
    FROM agent_transactions
    WHERE LOWER(TRIM(COALESCE(type,''))) IN ('voucher_sale','voucher_sale_reversal')
      AND (? IS NULL OR router_id = ?)`, [rid, rid]);
  const pub = safeGet(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours') THEN price ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours','-1 day') THEN price ELSE 0 END),0) AS yesterday_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours','-1 day') THEN 1 ELSE 0 END),0) AS yesterday_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','+7 hours') THEN price ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','+7 hours') THEN 1 ELSE 0 END),0) AS month_count
    FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */ AND (? IS NULL OR router_id = ?)`, [rid, rid]);
  const bucket = (key) => ({
    amount: Number(agent[`${key}_amount`] || 0) + Number(pub[`${key}_amount`] || 0),
    count: Number(agent[`${key}_count`] || 0) + Number(pub[`${key}_count`] || 0),
    seller: { amount: Number(agent[`${key}_amount`] || 0), count: Number(agent[`${key}_count`] || 0) },
    public: { amount: Number(pub[`${key}_amount`] || 0), count: Number(pub[`${key}_count`] || 0) }
  });
  return { today: bucket('today'), yesterday: bucket('yesterday'), month: bucket('month') };
}

/**
 * Penjualan tercatat rinci untuk pasangan satu-satu dengan aktivasi
 * Mikhmon. Satu kode yang terjual dua kali (dipakai ulang) hanya
 * menelan SATU aktivasi per penjualan tercatat; aktivasi berikutnya
 * adalah penjualan baru, bukan dobel. window: {from,to} tanggal
 * inklusif-eksklusif (YYYY-MM-DD); kosong = 366 hari terakhir.
 */
function recordedVoucherSalesDetailed(db, routerId, window = {}) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const from = window.from || null;
  const to = window.to || null;
  const rows = [];
  const split = (raw) => {
    const m = String(raw || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/);
    return m ? { date: m[1], time: m[2].length === 5 ? m[2] + ':00' : m[2] }
      : { date: String(raw || '').slice(0, 10), time: '' };
  };
  for (const r of safeAll(db, `SELECT t.voucher_code AS code,
        t.amount_sell AS amount, t.created_at AS at, t.agent_id,
        t.profile_name, t.router_id, a.id AS agent_exists, a.name AS agent_name, a.username AS agent_username
      FROM agent_transactions t LEFT JOIN agents a ON a.id = t.agent_id
      WHERE LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' AND t.voucher_code IS NOT NULL
        AND t.voucher_code <> ''
        AND ((? IS NULL AND t.created_at >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL AND t.created_at >= ? AND t.created_at < ?))
        AND (? IS NULL OR t.router_id = ?)
      ORDER BY t.created_at, t.id`,
    [from, from, from, to, rid, rid])) {
    const dt = split(r.at);
    const sellerName = String(r.agent_name || r.agent_username || '').trim();
    const stamp = dt.date.length === 10
      ? `${dt.date.slice(8, 10)}.${dt.date.slice(5, 7)}.${dt.date.slice(2, 4)}` : '';
    rows.push({
      code: String(r.code || '').trim(), date: dt.date, time: dt.time,
      amount: Number(r.amount || 0), amountKnown: r.amount !== null && r.amount !== undefined,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null, source: 'seller-generate',
      agentId: r.agent_exists ? (Number(r.agent_id) || null) : null,
      agentName: sellerName || 'Seller tidak tercatat',
      comment: `vc-${sellerName.replace(/\s+/g, '_')}-${stamp}`, recorded: true
    });
  }
  for (const r of safeAll(db, `SELECT voucher_code AS code, price AS amount,
        COALESCE(paid_at,fulfilled_at,created_at) AS at, profile_name, router_id,
        voucher_comment
      FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */ AND voucher_code IS NOT NULL
        AND voucher_code <> ''
        AND ((? IS NULL AND COALESCE(paid_at,fulfilled_at,created_at)
              >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL
              AND COALESCE(paid_at,fulfilled_at,created_at) >= ?
              AND COALESCE(paid_at,fulfilled_at,created_at) < ?))
        AND (? IS NULL OR router_id = ?)
      ORDER BY COALESCE(paid_at,fulfilled_at,created_at), id`,
    [from, from, from, to, rid, rid])) {
    const dt = split(r.at);
    rows.push({
      code: String(r.code || '').trim(), date: dt.date, time: dt.time,
      amount: Number(r.amount || 0), amountKnown: r.amount !== null && r.amount !== undefined,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null, source: 'publik',
      agentId: null, agentName: null,
      comment: String(r.voucher_comment || 'vc-online'), recorded: true
    });
  }
  rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return rows;
}

/**
 * Pasangkan aktivasi Mikhmon ke penjualan tercatat satu-satu per kode.
 * Penjualan tercatat sesudah tanggal aktivasi tidak menelan aktivasi
 * itu (kode dipakai ulang: aktivasi lama dan penjualan baru beda).
 * Mengembalikan Map indeks aktivasi -> penjualan tercatat.
 */
/** Audit35 S16: penjualan voucher REFUNDED = pool pengecualian.
 * Aktivasi yang berpasangan ke penjualan refunded tidak masuk
 * omzet (reversal); kode dipakai ulang untuk penjualan sah baru
 * tetap berpasangan ke penjualan sah itu. */
function refundedVoucherSalesDetailed(db, routerId, window = {}) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const from = window.from || null; const to = window.to || null;
  const rows = [];
  for (const r of safeAll(db, `SELECT voucher_code AS code, price AS amount,
        COALESCE(paid_at,fulfilled_at,created_at) AS at, profile_name, router_id
      FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status,'')))='refunded'
        AND voucher_code IS NOT NULL AND voucher_code <> ''
        AND ((? IS NULL AND COALESCE(paid_at,fulfilled_at,created_at)
              >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL
              AND COALESCE(paid_at,fulfilled_at,created_at) >= ?
              AND COALESCE(paid_at,fulfilled_at,created_at) < ?))
        AND (? IS NULL OR router_id = ?)`,
    [from, from, from, to, rid, rid])) {
    rows.push({ code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10), time: String(r.at || '').slice(11, 19),
      amount: Number(r.amount || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      source: 'publik-refunded', refunded: true, recorded: false });
  }
  for (const r of safeAll(db, `SELECT t.voucher_code AS code,
        t.amount_sell AS amount, t.created_at AS at, t.profile_name, t.router_id
      FROM agent_transactions t
      WHERE LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' AND t.voucher_code IS NOT NULL
        AND t.voucher_code <> ''
        AND EXISTS (SELECT 1 FROM agent_transactions x
          WHERE LOWER(TRIM(COALESCE(x.type,'')))='voucher_sale_reversal'
            AND x.note LIKE '%[reversal-tx:' || t.id || ']%')
        AND ((? IS NULL AND t.created_at >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL AND t.created_at >= ? AND t.created_at < ?))
        AND (? IS NULL OR t.router_id = ?)`,
    [from, from, from, to, rid, rid])) {
    rows.push({ code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10), time: String(r.at || '').slice(11, 19),
      amount: Number(r.amount || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      source: 'seller-refunded', refunded: true, recorded: false });
  }
  return rows;
}
function pairActivationsToRecorded(activations, recordedRows) {
  const pool = new Map();
  for (const r of recordedRows || []) {
    const key = String(r.code || '').trim().toLowerCase();
    if (!key) continue;
    if (!pool.has(key)) pool.set(key, []);
    pool.get(key).push(r);
  }
  const pairs = new Map();
  const ordered = (activations || []).map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.date + (a.item.time || ''))
      .localeCompare(b.item.date + (b.item.time || '')));
  for (const { item, index } of ordered) {
    const list = pool.get(String(item.user || '').trim().toLowerCase()) || [];
    // Audit32: kode saja tidak cukup; router/profile/nominal
    // yang terbaca wajib cocok, jarak tanggal masuk akal.
    let best = -1; let bestGap = Infinity;
    list.forEach((r, i) => {
      if (r.routerId != null && item.routerId != null &&
          Number(r.routerId) !== Number(item.routerId)) return;
      if (r.profile && item.profile &&
          String(r.profile).toLowerCase() !== String(item.profile).toLowerCase()) return;
      if (r.amountKnown && item.amountKnown && Number(r.amount) !== Number(item.amount)) return;
      if (r.date && item.date) {
        const gap = (new Date(item.date) - new Date(r.date)) / 86400000;
        if (gap < 0 || gap > 366) return;
        if (gap < bestGap) { bestGap = gap; best = i; }
      } else if (best < 0) best = i;
    });
    if (best >= 0) pairs.set(index, list.splice(best, 1)[0]);
  }
  return pairs;
}

function recordedVoucherCodes(db, routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const codes = new Set();
  for (const r of safeAll(db, `SELECT voucher_code AS code FROM agent_transactions
      WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale' AND voucher_code IS NOT NULL AND voucher_code <> '' AND created_at >= datetime('now','+7 hours','-366 days')
        AND (? IS NULL OR router_id = ?)`, [rid, rid])) {
    codes.add(String(r.code).trim().toLowerCase());
  }
  for (const r of safeAll(db, `SELECT voucher_code AS code FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */ AND voucher_code IS NOT NULL AND voucher_code <> '' AND COALESCE(paid_at,fulfilled_at,created_at) >= datetime('now','+7 hours','-366 days')
        AND (? IS NULL OR router_id = ?)`, [rid, rid])) {
    codes.add(String(r.code).trim().toLowerCase());
  }
  return codes;
}


/** Ciri sumber voucher dari comment generate:
 *  vc-<namaSeller>-dd.mm.yy = seller generate sendiri di aplikasi,
 *  vc-online-... = publik, vc-admin-... = admin/batch print.
 *  Nama seller dicocokkan ke agents (name underscore / username). */
function mikhmonCommentOwner(owner) {
  const clean = String(owner || 'admin').trim()
    .replace(/\s+/g, '_').replace(/[^A-Za-z0-9_.-]/g, '') || 'admin';
  // Persis pola Imam: ADHAR ditulis Adhar di comment Mikhmon.
  return clean.split('_').map(part => {
    if (!part) return part;
    if (part === part.toUpperCase() || part === part.toLowerCase()) {
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    }
    return part;
  }).join('_');
}
/** Comment user persis pola Mikhmon Imam:
 * vc-330-11.29.26-Adhar 7h (batch, tanggal MM.DD.YY, seller,
 * durasi). Filter Comment Mikhmon menampilkannya berkelompok
 * sebagai vc-330-11.29.26-Adhar 7-Jam [233]. */
function buildMikhmonVoucherComment({ batchId, date, owner, validity } = {}) {
  const parsedDate = date instanceof Date ? date
    : (date ? new Date(String(date).replace(' ', 'T')) : new Date());
  const d = !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();
  const parts = jakartaParts(d);
  const stamp = `${pad2(parts.month)}.${pad2(parts.day)}.${String(parts.year).slice(-2)}`;
  const batch = Number(batchId) > 0 ? Math.floor(Number(batchId)) : 0;
  const duration = String(validity || '').trim();
  return `vc-${batch}-${stamp}-${mikhmonCommentOwner(owner)}`
    + (duration ? ` ${duration}` : '');
}
function stripMikhmonCommentSuffix(name) {
  return String(name || '').trim()
    .replace(/\s+.+?\s+\[\d+\]$/, '')
    .replace(/\s+\[\d+\]$/, '')
    .replace(/\s+\d+[smhdw]$/i, '')
    .trim();
}
function parseVoucherCommentSource(comment) {
  const c = String(comment || '').trim();
  // Comment user Mikhmon: vc-330-11.29.26-Adhar 7h.
  // Label filter Mikhmon: vc-330-11.29.26-Adhar 7-Jam [233].
  // Keduanya seller yang sama, ciri omzet seller.
  let m = c.match(/^vc-(\d+)-(\d{2})\.(\d{2})\.(\d{2})-([^\s]+)(?:\s+(\d+[smhdw])|\s+(.+?)\s+\[(\d+)\])?$/i);
  if (m) return {
    name: m[5].trim(), batchId: Number(m[1]),
    generatedAt: `${m[2]}.${m[3]}.${m[4]}`,
    validity: m[6] ? m[6].trim() : null,
    profile: m[7] ? m[7].trim() : null,
    qty: m[8] ? Number(m[8]) : null, fisik: true
  };
  // Fisik print lama: vc-batch-<dd.mm.yy>-<namaSeller> (juga varian
  // vc-batch-<namaSeller>-<dd.mm.yy>), suffix opsional.
  m = c.match(/^vc-batch-(\d{2})\.(\d{2})\.(\d{2})-(.+)$/i);
  if (m) return { name: stripMikhmonCommentSuffix(m[4]), generatedAt: `${m[1]}.${m[2]}.${m[3]}`, fisik: true };
  m = c.match(/^vc-batch-(.+?)-(\d{2})\.(\d{2})\.(\d{2})(?:\s+.+?\s+\[\d+\]|\s+\d+[smhdw])?$/i);
  if (m) return { name: m[1].trim(), generatedAt: `${m[2]}.${m[3]}.${m[4]}`, fisik: true };
  m = c.match(/^vc-(.+?)-(\d{2})\.(\d{2})\.(\d{2})(?:\s+.+?\s+\[\d+\]|\s+\d+[smhdw])?$/i);
  if (!m) return null;
  return { name: m[1].trim(), generatedAt: `${m[2]}.${m[3]}.${m[4]}` };
}
function normSellerKey(v) {
  // Nama seller di comment bisa memakai spasi/underscore/strip
  // bergantian (vc-Budi-Santoso-… vs "Budi Santoso"): ketiganya
  // pemisah yang sama, bukan seller berbeda.
  return String(v || '').trim().toLowerCase()
    .replace(/[@()]/g, ' ')
    .replace(/[\s_-]+/g, '_').replace(/^_+|_+$/g, '');
}
function sellerAttribution(db, routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const agents = safeAll(db, 'SELECT id, username, name FROM agents');
  const byKey = new Map();
  const ambiguousKeys = new Set();
  for (const a of agents) {
    // Nama seller bisa "ADHAR", "ADHAR (@adhar)", "@adhar": ketiganya
    // seller yang sama. Token @ di dalam nama ikut dikenali, tetapi
    // singkatan lain (Ub vs UBE) TIDAK ditebak.
    const nameText = String(a.name || '');
    const atTokens = [...nameText.matchAll(/@([A-Za-z0-9_.-]+)/g)].map(m => m[1]);
    const bareName = nameText.replace(/\([^)]*\)/g, ' ').replace(/@\S+/g, ' ');
    const variants = [a.name, bareName, a.username,
      String(a.username || '').replace(/^@+/, ''), ...atTokens];
    for (const key of [...new Set(variants.map(normSellerKey))]) {
      if (!key) continue;
      const prev = byKey.get(key);
      // Nama/username yang sama menunjuk dua seller berbeda adalah
      // ambigu: jangan menebak pemilik omzetnya.
      if (prev && Number(prev.id) !== Number(a.id)) {
        ambiguousKeys.add(key);
        byKey.delete(key);
      } else if (!ambiguousKeys.has(key)) {
        byKey.set(key, a);
      }
    }
  }
  const batchByCode = new Map();
  const ambiguousBatchCodes = new Set();
  for (const r of safeAll(db, `SELECT v.code, v.comment, v.profile_name,
      b.id AS batch_id, b.created_by, b.prefix, b.profile_name AS batch_profile
    FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id
    WHERE (? IS NULL OR v.router_id = ? OR v.router_id IS NULL)`, [rid, rid])) {
    const codeKey = String(r.code).trim().toLowerCase();
    const prev = batchByCode.get(codeKey);
    // Kode voucher dipakai ulang di batch lain: bukti batch mana
    // yang aktif tidak bisa dipastikan dari kode saja.
    if (prev && Number(prev.batch_id) !== Number(r.batch_id)) {
      ambiguousBatchCodes.add(codeKey);
      batchByCode.delete(codeKey);
    } else if (!ambiguousBatchCodes.has(codeKey)) {
      batchByCode.set(codeKey, r);
    }
  }
  const prefixes = safeAll(db, `SELECT prefix, profile_name FROM voucher_packages
    WHERE prefix IS NOT NULL AND TRIM(prefix) <> '' AND is_active = 1
      AND (? IS NULL OR router_id = ?) ORDER BY LENGTH(prefix) DESC`, [rid, rid]);
  const recordedBySeller = (key) => {
    const cond = key === 'today'
      ? "date(created_at)=date('now','+7 hours')"
      : key === 'yesterday'
        ? "date(created_at)=date('now','+7 hours','-1 day')"
        : "strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours')";
    return safeAll(db, `SELECT agent_id, COALESCE(SUM(amount_sell),0) AS amount,
        COUNT(*) AS count FROM agent_transactions
      WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale' AND ${cond}
        AND (? IS NULL OR router_id = ?) GROUP BY agent_id`, [rid, rid]);
  };
  return { agents, byKey, ambiguousKeys, batchByCode, ambiguousBatchCodes, prefixes, recordedBySeller };
}
function classifyActivation(item, attr) {
  const batch = attr.batchByCode.get(String(item.user).trim().toLowerCase());
  const commentSrc = parseVoucherCommentSource(item.comment)
    || (batch ? parseVoucherCommentSource(batch.comment) : null);
  const nameKey = commentSrc ? normSellerKey(commentSrc.name) : null;
  const agent = nameKey ? attr.byKey.get(nameKey) : null;
  const batchCreator = batch ? attr.byKey.get(normSellerKey(batch.created_by)) : null;
  const prefixHit = attr.prefixes.find(x =>
    String(item.user).toLowerCase().startsWith(String(x.prefix).toLowerCase()));
  const evidence = {
    comment: item.comment || (batch ? batch.comment || '' : ''),
    batchId: batch ? batch.batch_id : null,
    batchCreatedBy: batch ? batch.created_by || null : null,
    prefix: prefixHit ? prefixHit.prefix : (batch ? batch.prefix || null : null),
    profile: item.profile || (batch ? batch.profile_name : null)
      || (prefixHit ? prefixHit.profile_name : null)
  };
  const ambiguous = !!(nameKey && attr.ambiguousKeys
    && attr.ambiguousKeys.has(nameKey));
  if (agent && batchCreator && Number(agent.id) !== Number(batchCreator.id)) {
    // Bukti bertentangan: comment seller A, batch dibuat seller B.
    // Jangan menebak pemilik omzetnya.
    return { source: 'comment-belum-cocok', agent: null,
      commentName: commentSrc ? commentSrc.name : null, ambiguous: true,
      reason: 'comment dan pembuat batch beda seller', ...evidence };
  }
  if (agent) return { source: commentSrc && commentSrc.fisik ? 'seller-fisik' : 'seller-generate', agent, ...evidence };
  if (nameKey === 'online') return { source: 'publik', agent: null, ...evidence };
  if (batchCreator && !ambiguous) return { source: 'seller-fisik', agent: batchCreator, ...evidence };
  if (batch || nameKey === 'admin') return { source: 'admin-batch', agent: null, ...evidence };
  if (commentSrc) return { source: 'comment-belum-cocok', agent: null,
    commentName: commentSrc.name, ambiguous,
    reason: ambiguous
      ? 'nama seller ambigu (lebih dari satu seller)'
      : 'nama di comment tidak ada di Seller Voucher', ...evidence };
  return { source: 'belum-diketahui', agent: null,
    reason: evidence.comment
      ? 'comment tidak dikenal formatnya' : 'comment kosong', ...evidence };
}

/**
 * Gabung omzet tercatat + aktivasi Mikhmon belum tercatat.
 * reports: [{routerId, ok, rows, error}] baris /system/script mentah.
 */
function mergeVoucherOmzet(db, reports, opts = {}) {
  const routerId = Number(opts.routerId) > 0 ? Number(opts.routerId) : null;
  const recorded = recordedVoucherSales(db, routerId);
  // Anti dobel satu-satu: satu penjualan tercatat menelan satu
  // aktivasi kode yang sama; aktivasi kode dipakai ulang berikutnya
  // tetap omzet baru.
  const recordedDetailed = recordedVoucherSalesDetailed(db, routerId);
  // Skema lama/kolom belum lengkap: kode tercatat yang tidak terbaca
  // rinci tetap anti dobel satu kali, bukan dihitung dua kali.
  const detailedCodes = new Set(recordedDetailed.map(
    r => String(r.code || '').trim().toLowerCase()));
  for (const code of recordedVoucherCodes(db, routerId)) {
    if (!detailedCodes.has(code)) {
      recordedDetailed.push({ code, date: null, amount: 0 });
    }
  }
  const nowParts = jakartaParts(opts.now || new Date());
  const today = dateKey(nowParts.year, nowParts.month, nowParts.day);
  const y = shiftDay(nowParts, -1);
  const yesterday = dateKey(y.year, y.month, y.day);
  const monthPrefix = `${nowParts.year}-${pad2(nowParts.month)}`;
  const activation = {
    today: { amount: 0, count: 0, unknownAmount: 0 },
    yesterday: { amount: 0, count: 0, unknownAmount: 0 },
    month: { amount: 0, count: 0, unknownAmount: 0 }
  };
  const attr = sellerAttribution(db, routerId);
  const bySource = {
    today: {}, yesterday: {}, month: {}
  };
  const sellerAgg = { today: new Map(), yesterday: new Map(), month: new Map() };
  const addSource = (key, cls, item) => {
    const b = bySource[key][cls.source] ||
      (bySource[key][cls.source] = { amount: 0, count: 0, unknownAmount: 0 });
    b.count++;
    if (item.amountKnown) b.amount += item.amount; else b.unknownAmount++;
    if (cls.agent) {
      const cur = sellerAgg[key].get(cls.agent.id) || {
        agentId: cls.agent.id, name: cls.agent.name,
        username: cls.agent.username,
        recordedAmount: 0, recordedCount: 0,
        activationAmount: 0, activationCount: 0,
        generateCount: 0, generateActivationCount: 0,
        generateTotalCount: 0, fisikCount: 0
      };
      cur.activationCount++;
      if (item.amountKnown) cur.activationAmount += item.amount;
      // Aktivasi comment generate yang belum tercatat BUKAN
      // transaksi Riwayat Saldo: dipisah agar Buat Sendiri
      // selalu sama dengan voucher_sale tercatat seller.
      if (cls.source === 'seller-generate') cur.generateActivationCount++;
      if (cls.source === 'seller-fisik') cur.fisikCount++;
      sellerAgg[key].set(cls.agent.id, cur);
    }
  };
  const list = Array.isArray(reports) ? reports : [];
  const okReports = list.filter(r => r && r.ok);
  const seen = new Set();
  const activationItems = [];
  let parsed = 0, duplicatesRecorded = 0, duplicatesReport = 0, refundedActivations = 0;
  for (const report of okReports) {
    for (const row of (Array.isArray(report.rows) ? report.rows : [])) {
      const item = parseMikhmonReportScript(row);
      if (!item || !item.user) continue;
      const key = `${report.routerId || ''}|${item.date}|${item.time}|${item.user.toLowerCase()}`;
      if (seen.has(key)) { duplicatesReport++; continue; }
      seen.add(key);
      parsed++;
      activationItems.push({ ...item, routerId: report.routerId ?? null });
    }
  }
  const refundedPool35 = refundedVoucherSalesDetailed(db, routerId);
  const paired = pairActivationsToRecorded(activationItems,
    [...recordedDetailed, ...refundedPool35]);
  activationItems.forEach((item, index) => {
    {
      if (paired.has(index)) {
        if (paired.get(index).refunded) refundedActivations++;
        else duplicatesRecorded++;
        return;
      }
      const add = (bucket) => {
        bucket.count++;
        if (item.amountKnown) bucket.amount += item.amount;
        else bucket.unknownAmount++;
      };
      const cls = classifyActivation(item, attr);
      if (item.date === today) { add(activation.today); addSource('today', cls, item); }
      if (item.date === yesterday) { add(activation.yesterday); addSource('yesterday', cls, item); }
      if (item.date.startsWith(monthPrefix)) { add(activation.month); addSource('month', cls, item); }
    }
  });
  const reportAvailable = list.length > 0 && okReports.length === list.length;
  const unknownActivations = Math.max(
    activation.today.unknownAmount, activation.month.unknownAmount);
  const partial = !reportAvailable || unknownActivations > 0;
  // Label beralasan, bukan "(sebagian)" ambigu: NOC/Paket/Dashboard
  // wajib menyebut komponen mana yang belum terbaca. Laporan terbaca
  // lengkap (termasuk aktivasi Rp0) = partialLabel null, angka penuh.
  const partialLabel = !reportAvailable
    ? 'aktivasi Mikhmon belum terbaca'
    : unknownActivations > 0
      ? `${unknownActivations} aktivasi harga belum terbaca`
      : null;
  const totalBucket = (key) => ({
    // Laporan Mikhmon belum terbaca: aktivasi null (belum terbaca),
    // BUKAN Rp0 — Rp0 bertentangan dengan label "belum terbaca" dan
    // mengesankan aktivasi batch/offline memang nol. Total yang
    // tampil hanya penjualan tercatat, berlabel sebagian.
    amount: recorded[key].amount + (reportAvailable ? activation[key].amount : 0),
    count: recorded[key].count + (reportAvailable ? activation[key].count : 0),
    recorded: recorded[key],
    activationUnrecorded: reportAvailable ? activation[key]
      : { amount: null, count: null, unknownAmount: null }
  });
  return {
    available: true,
    partial,
    partialLabel,
    reportAvailable,
    reportRouters: list.map(r => ({
      routerId: r.routerId ?? null, ok: !!r.ok,
      rows: Array.isArray(r.rows) ? r.rows.length : null,
      error: r.ok ? null : String(r.error || 'Laporan Mikhmon belum terbaca')
    })),
    parsedActivations: parsed,
    bySource: reportAvailable ? bySource : null,
    bySeller: reportAvailable ? Object.fromEntries(
      ['today', 'yesterday', 'month'].map((key) => {
        for (const r of attr.recordedBySeller(key)) {
          const agent = attr.agents.find(a => Number(a.id) === Number(r.agent_id));
          if (!agent) continue;
          const cur = sellerAgg[key].get(agent.id) || {
            agentId: agent.id, name: agent.name, username: agent.username,
            recordedAmount: 0, recordedCount: 0,
            activationAmount: 0, activationCount: 0,
            generateCount: 0, generateActivationCount: 0,
            generateTotalCount: 0, fisikCount: 0
          };
          cur.recordedAmount += Number(r.amount || 0);
          cur.recordedCount += Number(r.count || 0);
          // Penjualan seller tercatat hanya lahir dari generate di
          // aplikasi (agentService); aktivasi comment-nya memang
          // didedupe, tetapi tetap generate, bukan hilang dari
          // rincian generate/fisik.
          cur.generateCount += Number(r.count || 0);
          sellerAgg[key].set(agent.id, cur);
        }
        const rows = [...sellerAgg[key].values()].map(r => ({
          ...r,
          generateTotalCount: r.generateCount + r.generateActivationCount,
          amount: r.recordedAmount + r.activationAmount,
          count: r.recordedCount + r.activationCount
        })).sort((a, b) => b.amount - a.amount || b.count - a.count);
        return [key, rows];
      })) : null,
    duplicatesRecorded,
    refundedActivations,
    duplicatesReport,
    today: totalBucket('today'),
    yesterday: totalBucket('yesterday'),
    month: totalBucket('month'),
    source: reportAvailable
      ? 'Penjualan seller/publik tercatat + aktivasi Mikhmon belum tercatat'
      : 'Penjualan seller/publik tercatat; aktivasi Mikhmon belum terbaca'
  };
}


const SOURCE_LABELS = {
  'seller-generate': 'Seller buat sendiri',
  'seller-fisik': 'Seller fisik (print)',
  'publik': 'Publik/online',
  'admin-batch': 'Admin/batch',
  'comment-belum-cocok': 'Comment belum cocok seller',
  'belum-diketahui': 'Belum diketahui'
};

/**
 * Report penjualan voucher ala Mikhmon (Selling Report): satu baris
 * per voucher terjual/teraktivasi pada bulan terpilih.
 * - Penjualan tercatat Billing (seller generate sendiri + publik)
 *   tampil sebagai baris tercatat.
 * - Aktivasi Mikhmon (/system/script comment=mikhmon) yang kodenya
 *   sudah tercatat TIDAK ditambah lagi (anti dobel uang yang sama);
 *   aktivasi batch fisik/offline yang belum tercatat tampil sebagai
 *   baris aktivasi, seller dikenali dari comment vc-<batch>-<tgl>-
 *   <seller> / vc-<seller>-<tgl> / batch created_by.
 * Total tabel = total omzet (tercatat + aktivasi belum tercatat),
 * sama definisi mergeVoucherOmzet. Laporan Mikhmon tidak terbaca:
 * baris aktivasi kosong + partial, bukan Rp0 palsu.
 */
function buildVoucherSalesReport(db, reports, opts = {}) {
  const routerId = Number(opts.routerId) > 0 ? Number(opts.routerId) : null;
  const nowParts = jakartaParts(opts.now || new Date());
  const year = Math.min(2100, Math.max(2000, Number(opts.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(opts.month) || nowParts.month));
  const day = Number(opts.day) > 0 ? Math.min(31, Number(opts.day)) : null;
  const monthKey = `${year}-${pad2(month)}`;
  const attr = sellerAttribution(db, routerId);
  const inPeriod = (date) => String(date || '').startsWith(monthKey)
    && (!day || Number(String(date).slice(8, 10)) === day);
  // Penjualan tercatat rinci s.d. akhir bulan report, jendela 366 hari
  // ke belakang: aktivasi bulan ini yang penjualannya tercatat bulan
  // sebelumnya tetap anti dobel, dan selisih harga jual vs harga
  // profil Mikhmon bisa direkonsiliasi persis.
  const monthStart = new Date(Date.UTC(year, month - 1, 1));
  const windowFrom = new Date(monthStart.getTime() - 366 * 86400000)
    .toISOString().slice(0, 10);
  const windowTo = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  const recordedAll = recordedVoucherSalesDetailed(db, routerId,
    { from: windowFrom, to: windowTo });
  // Baris tercatat tanpa kode tetap omzet periode (tidak bisa
  // dipasangkan ke aktivasi); detailed hanya membawa yang berkode,
  // jadi tambahkan yang tanpa kode khusus periode ini.
  const recordedNoCode = [];
  for (const r of safeAll(db, `SELECT t.agent_id, a.name AS agent_name,
        a.username AS agent_username, t.created_at, t.profile_name,
        t.amount_sell
      FROM agent_transactions t LEFT JOIN agents a ON a.id = t.agent_id
      WHERE LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale'
        AND (t.voucher_code IS NULL OR t.voucher_code = '')
        AND strftime('%Y-%m', t.created_at) = ?
        AND (? IS NULL OR t.router_id = ?)`, [monthKey, routerId, routerId])) {
    const date = String(r.created_at || '').slice(0, 10);
    const time = String(r.created_at || '').slice(11, 19);
    recordedNoCode.push({
      code: '', date, time, amount: Number(r.amount_sell || 0),
      amountKnown: true, profile: String(r.profile_name || ''),
      source: 'seller-generate', agentId: Number(r.agent_id) || null,
      agentName: String(r.agent_name || r.agent_username || '').trim() || null,
      comment: '', recorded: true
    });
  }
  for (const r of safeAll(db, `SELECT profile_name, price, voucher_comment,
        COALESCE(paid_at,fulfilled_at,created_at) AS at
      FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */
        AND (voucher_code IS NULL OR voucher_code = '')
        AND strftime('%Y-%m', COALESCE(paid_at,fulfilled_at,created_at)) = ?
        AND (? IS NULL OR router_id = ?)`, [monthKey, routerId, routerId])) {
    recordedNoCode.push({
      code: '', date: String(r.at || '').slice(0, 10),
      time: String(r.at || '').slice(11, 19),
      amount: Number(r.price || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null, source: 'publik',
      agentId: null, agentName: null,
      comment: String(r.voucher_comment || 'vc-online'), recorded: true
    });
  }
  const recordedPool = [...recordedAll, ...recordedNoCode];
  const rows = recordedPool.filter(r => inPeriod(r.date)).map(r => ({
    date: r.date, time: r.time, username: r.code, profile: r.profile,
    amount: r.amount, amountKnown: r.amountKnown, recorded: true,
    source: r.source, agentId: r.agentId, agentName: r.agentName,
    comment: r.comment
  }));
  const list = Array.isArray(reports) ? reports : [];
  const okReports = list.filter(r => r && r.ok);
  const reportAvailable = list.length > 0 && okReports.length === list.length;
  const seen = new Set();
  const activationItems = [];
  let duplicatesReport = 0, duplicatesReportAmount = 0;
  let duplicatesReportPeriod = 0;
  for (const report of okReports) {
    for (const row of (Array.isArray(report.rows) ? report.rows : [])) {
      const item = parseMikhmonReportScript(row);
      if (!item || !item.user || !item.date.startsWith(monthKey)) continue;
      const key = `${report.routerId || ''}|${item.date}|${item.time}|${item.user.toLowerCase()}`;
      if (seen.has(key)) {
        duplicatesReport++;
        if (inPeriod(item.date)) {
          duplicatesReportPeriod++;
          if (item.amountKnown) duplicatesReportAmount += item.amount;
        }
        continue;
      }
      seen.add(key);
      activationItems.push({ ...item, routerId: report.routerId ?? null });
    }
  }
  // Pasangan satu-satu atas seluruh aktivasi bulan ini (filter hari
  // tidak mengubah siapa menelan siapa).
  const paired = pairActivationsToRecorded(activationItems,
    [...recordedPool, ...refundedVoucherSalesDetailed(db, routerId,
      { from: windowFrom, to: windowTo })]);
  let duplicatesRecorded = 0;
  activationItems.forEach((item, index) => {
    if (paired.has(index)) { duplicatesRecorded++; return; }
    if (!inPeriod(item.date)) return;
    const cls = classifyActivation(item, attr);
    rows.push({
      date: item.date, time: item.time, username: item.user,
      profile: item.profile || cls.profile || '',
      amount: item.amountKnown ? item.amount : null,
      amountKnown: item.amountKnown, recorded: false, source: cls.source,
      agentId: cls.agent ? Number(cls.agent.id) : null,
      agentName: cls.agent ? cls.agent.name : (cls.commentName || null),
      comment: cls.comment || item.comment || '',
      commentName: cls.commentName || null,
      attributionReason: cls.reason || null,
      ambiguous: !!cls.ambiguous
    });
  });
  rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)
    || a.username.localeCompare(b.username));
  const agg = (listRows) => {
    const out = { amount: 0, count: 0, recordedAmount: 0, recordedCount: 0,
      activationAmount: 0, activationCount: 0, generateCount: 0,
      generateActivationCount: 0, generateTotalCount: 0,
      fisikCount: 0, unknownAmount: 0 };
    for (const r of listRows) {
      out.count++;
      if (r.amountKnown) out.amount += r.amount; else out.unknownAmount++;
      if (r.recorded) { out.recordedCount++; out.recordedAmount += r.amount || 0; }
      else { out.activationCount++; if (r.amountKnown) out.activationAmount += r.amount; }
      // Buat Sendiri = voucher_sale tercatat di Riwayat Saldo.
      // Aktivasi comment vc-<seller>-<tgl> yang kodenya belum
      // tercatat tetap omzet seller, tetapi hitungannya dipisah
      // (kasus SUHEM 7 vs riwayat 6) agar tidak bertentangan.
      if (r.source === 'seller-generate' && r.recorded) out.generateCount++;
      if (r.source === 'seller-generate' && !r.recorded) out.generateActivationCount++;
      if (r.source === 'seller-fisik') out.fisikCount++;
    }
    out.generateTotalCount = out.generateCount + out.generateActivationCount;
    return out;
  };
  const periodTotal = agg(rows);
  // Rekonsiliasi jujur Billing vs Mikhmon periode ini. Persamaan
  // tertutup persis (residual wajib 0):
  // Billing = Mikhmon unik
  //   + selisih harga jual tercatat vs harga profil aktivasi
  //     (pasangan yang keduanya di periode ini)
  //   + tercatat periode ini belum teraktivasi di periode ini
  //   - aktivasi periode ini yang penjualannya tercatat di luar
  //     periode ini
  // Duplikat script persis dipisah: total mentah Mikhmon = unik +
  // duplikat. Harga aktivasi tak terbaca tidak dikarang: komponen
  // nominalnya 0 di persamaan dan jumlahnya disebut terpisah.
  const rec = {
    reportAvailable,
    mikhmonCount: 0, mikhmonAmount: 0, mikhmonUnknownAmount: 0,
    duplicatesReport: duplicatesReportPeriod, duplicatesReportAmount,
    mikhmonRawCount: 0, mikhmonRawAmount: 0,
    matchedInPeriodCount: 0, matchedRecordedAmount: 0,
    matchedMikhmonAmount: 0, priceDifference: 0,
    priceDifferenceCount: 0,
    recordedUnmatchedCount: 0, recordedUnmatchedAmount: 0,
    matchedOutsidePeriodCount: 0, matchedOutsidePeriodAmount: 0,
    billingAmount: periodTotal.amount, billingCount: periodTotal.count,
    difference: null, residual: null
  };
  const matchedRecordedInPeriod = new Set();
  activationItems.forEach((item, index) => {
    if (!inPeriod(item.date)) return;
    rec.mikhmonCount++;
    if (item.amountKnown) rec.mikhmonAmount += item.amount;
    else rec.mikhmonUnknownAmount++;
    const sale = paired.get(index);
    if (!sale) return;
    if (inPeriod(sale.date)) {
      matchedRecordedInPeriod.add(sale);
      rec.matchedInPeriodCount++;
      rec.matchedRecordedAmount += sale.amount || 0;
      if (item.amountKnown) rec.matchedMikhmonAmount += item.amount;
      if (item.amountKnown && (sale.amount || 0) !== item.amount) {
        rec.priceDifferenceCount++;
      }
    } else {
      rec.matchedOutsidePeriodCount++;
      if (item.amountKnown) rec.matchedOutsidePeriodAmount += item.amount;
    }
  });
  for (const r of recordedPool) {
    if (!inPeriod(r.date) || matchedRecordedInPeriod.has(r)) continue;
    rec.recordedUnmatchedCount++;
    rec.recordedUnmatchedAmount += r.amount || 0;
  }
  rec.priceDifference = rec.matchedRecordedAmount - rec.matchedMikhmonAmount;
  rec.mikhmonRawCount = rec.mikhmonCount + duplicatesReportPeriod;
  rec.mikhmonRawAmount = rec.mikhmonAmount + duplicatesReportAmount;
  if (reportAvailable) {
    rec.difference = rec.billingAmount - rec.mikhmonRawAmount;
    rec.residual = rec.billingAmount - (rec.mikhmonRawAmount
      - duplicatesReportAmount + rec.priceDifference
      + rec.recordedUnmatchedAmount - rec.matchedOutsidePeriodAmount);
  }
  const agentId = Number(opts.agentId) > 0 ? Number(opts.agentId) : null;
  const sourceFilter = String(opts.source || '').trim() || null;
  const q = String(opts.q || '').trim().toLowerCase();
  let filtered = rows;
  if (agentId) filtered = filtered.filter(r => r.agentId === agentId);
  else if (sourceFilter) filtered = filtered.filter(r => r.source === sourceFilter);
  if (q) filtered = filtered.filter(r =>
    r.username.toLowerCase().includes(q)
    || String(r.comment || '').toLowerCase().includes(q)
    || String(r.agentName || '').toLowerCase().includes(q)
    || String(r.profile || '').toLowerCase().includes(q));
  // Kartu, tabel seller/sumber, tabel report, CSV, dan cetak semua
  // dari baris terfilter yang sama: filter sumber/cari/seller tidak
  // lagi membuat kartu dan tabel beda angka.
  const bySellerMap = new Map();
  const bySourceMap = new Map();
  const byProfileMap = new Map();
  const unmatchedMap = new Map();
  for (const r of filtered) {
    const s = bySourceMap.get(r.source) || { source: r.source, label: SOURCE_LABELS[r.source] || 'Sumber belum terbaca', rows: [] };
    s.rows.push(r); bySourceMap.set(r.source, s);
    if (r.agentId) {
      const cur = bySellerMap.get(r.agentId) || {
        agentId: r.agentId, name: r.agentName, rows: [] };
      cur.rows.push(r); bySellerMap.set(r.agentId, cur);
    }
    const pkey = r.profile || 'Profil tidak tercatat';
    const pcur = byProfileMap.get(pkey) || { profile: pkey, rows: [] };
    pcur.rows.push(r); byProfileMap.set(pkey, pcur);
    if (r.source === 'comment-belum-cocok' || r.source === 'belum-diketahui') {
      const name = r.commentName || r.agentName
        || (r.comment ? r.comment : '(comment kosong)');
      const ukey = `${r.source}|${name.toLowerCase()}|${r.attributionReason || ''}`;
      const ucur = unmatchedMap.get(ukey) || {
        source: r.source, label: SOURCE_LABELS[r.source] || 'Sumber belum terbaca',
        name, reason: r.attributionReason || 'belum diketahui',
        ambiguous: !!r.ambiguous, rows: [] };
      ucur.rows.push(r); unmatchedMap.set(ukey, ucur);
    }
  }
  const bySeller = [...bySellerMap.values()]
    .map(x => ({ agentId: x.agentId, name: x.name, ...agg(x.rows) }))
    .sort((a, b) => b.amount - a.amount || b.count - a.count);
  const bySource = [...bySourceMap.values()]
    .map(x => ({ source: x.source, label: x.label, ...agg(x.rows) }))
    .sort((a, b) => b.amount - a.amount || b.count - a.count);
  const unmatched = [...unmatchedMap.values()]
    .map(x => ({ source: x.source, label: x.label, name: x.name,
      reason: x.reason, ambiguous: x.ambiguous, ...agg(x.rows) }))
    .sort((a, b) => b.amount - a.amount || b.count - a.count);
  // Layar report cukup 10 baris per halaman (Imam); pencarian q dan
  // filter tetap atas SELURUH hasil sebelum pagination, CSV/cetak
  // memakai allFilteredRows penuh.
  const pageSize = Math.max(10, Math.min(1000, Number(opts.pageSize) || 10));
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(opts.page) || 1));
  const unknownAmount = rows.filter(r => !r.amountKnown).length;
  return {
    year, month, day, agentId, source: sourceFilter, q: opts.q || '',
    reportAvailable,
    partial: !reportAvailable || unknownAmount > 0,
    partialLabel: !reportAvailable
      ? 'aktivasi Mikhmon belum terbaca'
      : unknownAmount > 0 ? `${unknownAmount} aktivasi harga belum terbaca` : null,
    total: periodTotal,
    filteredTotal: agg(filtered),
    reconciliation: rec,
    bySeller, bySource, unmatched,
    byProfile: [...byProfileMap.values()]
      .map(x => ({ profile: x.profile, ...agg(x.rows) }))
      .sort((a, b) => b.amount - a.amount),
    rows: filtered.slice((page - 1) * pageSize, page * pageSize),
    allFilteredRows: filtered,
    page, pageSize, totalPages, filteredCount: filtered.length,
    duplicatesRecorded, duplicatesReport,
    sourceLabels: SOURCE_LABELS
  };
}
/**
 * Rekonsiliasi tabel paket vs stok MikroTik per router+profile.
 * Dulu stok ditempel hanya dari nama profile: profile MikroTik yang
 * belum punya baris paket (mis. 30-Hari/profil lain) tidak tampil,
 * sehingga jumlah stok tabel selisih dari total stok kartu, dan nama
 * profile yang sama di dua router/legacy terhitung dobel. Di sini
 * profile yang belum ada di tabel paket ditambah sebagai baris
 * penanda (bukan baris DB, tidak bisa diedit/dihapus dari tabel)
 * supaya total tabel = total stok MikroTik dan selisihnya bernama.
 */
function reconcilePackageStock(packageRows, stock) {
  const rows = (Array.isArray(packageRows) ? packageRows : []).map(r => ({ ...r }));
  const stockRouters = stock && Array.isArray(stock.routers) && stock.routers.length
    ? stock.routers
    : (stock && Array.isArray(stock.byProfile)
      ? [{ routerId: null, routerName: null, available: stock.available, byProfile: stock.byProfile }]
      : []);
  const available = !!(stock && stock.available);
  const byKey = new Map();
  for (const sr of stockRouters) {
    if (!sr || sr.available === false) continue;
    for (const prof of (Array.isArray(sr.byProfile) ? sr.byProfile : [])) {
      byKey.set(`${sr.routerId ?? ''}|${String(prof.profile_name || '')}`,
        { routerId: sr.routerId ?? null, routerName: sr.routerName || null, prof });
    }
  }
  const represented = new Set();
  for (const row of rows) {
    const hasRouter = row.router_id !== null && row.router_id !== undefined;
    const hit = available && hasRouter
      ? byKey.get(`${row.router_id}|${String(row.profile_name || '')}`) : null;
    if (hit) represented.add(`${row.router_id}|${String(row.profile_name || '')}`);
    row.stock_available = hit ? hit.prof.availableStock : null;
    row.stock_used = hit ? hit.prof.used : null;
    row.stock_online = hit ? hit.prof.onlineUsers : null;
    row.stock_disabled = hit ? hit.prof.disabled : null;
    row.stock_unknown = hit ? hit.prof.unknown : null;
    row.stock_total = hit ? hit.prof.total : null;
    row.not_in_package_table = false;
  }
  const otherProfiles = [];
  if (available) {
    for (const [key, hit] of byKey) {
      if (represented.has(key)) continue;
      const prof = hit.prof;
      otherProfiles.push({
        profile_name: prof.profile_name,
        router_id: hit.routerId,
        total: Number(prof.total || 0),
        availableStock: Number(prof.availableStock || 0),
        used: Number(prof.used || 0)
      });
      rows.push({
        id: null,
        router_id: hit.routerId,
        router_name: hit.routerName || 'Router tidak tercatat',
        profile_name: prof.profile_name,
        price: prof.price,
        validity: prof.validity,
        validity_label: prof.validity_label
          || (prof.validity ? formatVoucherValidity(prof.validity) : null),
        prefix: '',
        code_length: null,
        charset: null,
        is_active: 0,
        legacy: false,
        not_in_package_table: true,
        stock_available: prof.availableStock,
        stock_used: prof.used,
        stock_online: prof.onlineUsers,
        stock_disabled: prof.disabled,
        stock_unknown: prof.unknown,
        stock_total: prof.total
      });
    }
  }
  const sum = (list, field) => list.reduce(
    (a, r) => a + (r[field] === null || r[field] === undefined ? 0 : Number(r[field] || 0)), 0);
  const tableTotal = available ? sum(rows, 'stock_total') : null;
  const stockTotal = available && stock.total !== null && stock.total !== undefined
    ? Number(stock.total) : null;
  return {
    rows,
    reconciliation: {
      available,
      stockTotal,
      tableTotal,
      tableAvailableStock: available ? sum(rows, 'stock_available') : null,
      tableUsed: available ? sum(rows, 'stock_used') : null,
      otherTotal: available
        ? otherProfiles.reduce((a, x) => a + x.total, 0) : null,
      otherAvailableStock: available
        ? otherProfiles.reduce((a, x) => a + x.availableStock, 0) : null,
      otherProfiles,
      unknown: available ? Number(stock.unknown || 0) : null,
      difference: available && stockTotal !== null ? stockTotal - tableTotal : null
    }
  };
}

const STATUS_LABELS = {
  ready: 'Siap', completed: 'Selesai dibuat', created: 'Terbuat', creating: 'Sedang dibuat',
  partial: 'Sebagian berhasil', failed: 'Gagal', pending: 'Menunggu dibuat',
  used: 'Terpakai', seen: 'Terlihat di MikroTik',
  missing: 'Tidak ditemukan di MikroTik',
  disabled: 'Nonaktif', active: 'Aktif', inactive: 'Nonaktif',
  suspended: 'Ditangguhkan',
  paid: 'Dibayar', fulfilled: 'Voucher terbuat', cancelled: 'Dibatalkan',
  canceled: 'Dibatalkan', expired: 'Kedaluwarsa'
};
function voucherStatusLabel(status) {
  const key = String(status || '').trim().toLowerCase();
  return STATUS_LABELS[key] || 'Status tidak dikenal';
}

/**
 * Label status BATCH: status 'ready' di DB artinya pembuatan
 * selesai, BUKAN stok terverifikasi di MikroTik. Batch lama tanpa
 * router tercatat (mis. #7/#8: 10/10 terbuat, siap terverifikasi 0)
 * tidak boleh berlabel "Siap" hijau yang bertentangan dengan angka
 * siap terverifikasi 0 di kolom sebelahnya.
 */
function voucherBatchStatusLabel(batch) {
  const b = batch || {};
  const key = String(b.status || '').trim().toLowerCase();
  if (key !== 'ready') return voucherStatusLabel(key);
  const legacy = b.legacy === true || b.router_id === null || b.router_id === undefined;
  const readyCount = Number(b.ready_count || 0);
  if (legacy) return 'Selesai dibuat — belum terverifikasi';
  if (readyCount > 0) return 'Siap terverifikasi';
  return 'Selesai dibuat — stok siap 0';
}

/**
 * Nomor WA/Telp yang dicetak di voucher.
 * Setting lama bisa berupa array, satu string berisi beberapa nomor
 * dipisah koma, format 08..., 62..., atau +62.... Semua dinormalkan
 * ke +62... supaya tidak pernah tercetak +0... atau +08....
 * Nomor tidak valid dilewati, lalu dicoba calon berikutnya.
 */
function phoneCandidates(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) phoneCandidates(item, out);
    return out;
  }
  if (value === null || value === undefined) return out;
  for (const part of String(value).split(/[,;\n|]+/)) {
    const candidate = part.trim();
    if (candidate) out.push(candidate);
  }
  return out;
}
function normalizePrintPhone(value) {
  for (const candidate of phoneCandidates(value)) {
    const hasPlus = candidate.startsWith('+');
    let digits = candidate.replace(/\D/g, '');
    if (!digits) continue;
    if (digits.startsWith('00')) digits = digits.slice(2);
    let normalized = '';
    if (digits.startsWith('620')) normalized = '62' + digits.slice(3);
    else if (digits.startsWith('62')) normalized = digits;
    else if (digits.startsWith('0')) normalized = '62' + digits.slice(1);
    else if (digits.startsWith('8')) normalized = '62' + digits;
    else if (hasPlus) normalized = digits;
    else continue;
    if (normalized.length < 10 || normalized.length > 15) continue;
    if (normalized.startsWith('62') && normalized[2] === '0') continue;
    return '+' + normalized;
  }
  return '';
}
function pickPrintPhone(settings) {
  const s = settings || {};
  return normalizePrintPhone(s.whatsapp_admin_numbers)
    || normalizePrintPhone(s.company_whatsapp)
    || normalizePrintPhone(s.company_phone)
    || '';
}

module.exports = {
  parseReportDate,
  parseMikhmonReportScript,
  profileEvidence,
  summarizeHotspotStock,
  recordedVoucherSales,
  recordedVoucherCodes,
  recordedVoucherSalesDetailed,
  pairActivationsToRecorded,
  refundedVoucherSalesDetailed,
  mergeVoucherOmzet,
  buildVoucherSalesReport,
  parseVoucherCommentSource,
  buildMikhmonVoucherComment,
  normSellerKey,
  classifyActivation,
  sellerAttribution,
  reconcilePackageStock,
  voucherStatusLabel,
  voucherBatchStatusLabel,
  normalizePrintPhone,
  pickPrintPhone,
  ownerForMonth,
  jakartaParts,
  shiftDay
};
