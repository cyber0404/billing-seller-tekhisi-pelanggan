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
const { parseMikhmonOnLogin, formatVoucherValidity,
  parseVoucherValiditySeconds } = require('./mikhmonParser');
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
      unknown: null, byProfile: [], byComment: [],
      commentReconciliation: null,
      source: 'MikroTik Voucher belum terbaca'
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
  // Rekonsiliasi stok per comment generate: batch Billing di DB bisa
  // hanya 5 sedangkan pengguna hotspot MikroTik ribuan (generate
  // langsung di Mikhmon). Kelompok comment vc-<batch>-<tanggal>-
  // <seller> <durasi> adalah kunci rincian stok itu; comment
  // kedaluwarsa/kosong/tidak dikenal dipisah jujur, tidak ditebak
  // jadi batch/seller mana pun. Jumlah semua kelompok = total.
  const byCommentMap = new Map();
  const ensureComment = (key, init) => {
    if (!byCommentMap.has(key)) {
      byCommentMap.set(key, { ...init, total: 0, availableStock: 0,
        used: 0, disabled: 0, unknown: 0 });
    }
    return byCommentMap.get(key);
  };
  let availableStock = 0, used = 0, disabled = 0, unknown = 0;
  for (const u of users) {
    const name = String((u && u.name) || '').trim();
    const profileName = String((u && u.profile) || '').trim()
      || 'Profile tidak tercatat';
    const row = ensure(profileName);
    row.total++;
    const comment = String((u && u.comment) || '').trim();
    const src = parseVoucherCommentSource(comment);
    let crow;
    if (src && src.batchId !== null && src.batchId !== undefined) {
      crow = ensureComment(
        `batch|${src.batchId}|${src.generatedAt || ''}|${normSellerKey(src.name)}|${src.validity || src.profile || ''}|${profileName}`,
        { kind: 'mikhmon-batch', batchId: src.batchId,
          generatedAt: src.generatedAt || null, sellerName: src.name,
          validity: src.validity || null, profile: profileName,
          comment });
    } else if (src) {
      crow = ensureComment(
        `generate|${normSellerKey(src.name)}|${src.generatedAt || ''}|${profileName}`,
        { kind: 'seller-generate', batchId: null,
          generatedAt: src.generatedAt || null, sellerName: src.name,
          validity: src.validity || null, profile: profileName,
          comment });
    } else if (!comment) {
      crow = ensureComment(`kosong|${profileName}`,
        { kind: 'comment-kosong', batchId: null, generatedAt: null,
          sellerName: null, validity: null, profile: profileName,
          comment: '' });
    } else if (!/^vc[-_]/i.test(comment)) {
      // Comment tanggal kedaluwarsa Mikhmon sesudah voucher dipakai:
      // bukti terpakai, bukan identitas batch/seller.
      crow = ensureComment(`kedaluwarsa|${profileName}`,
        { kind: 'comment-kedaluwarsa', batchId: null,
          generatedAt: null, sellerName: null, validity: null,
          profile: profileName, comment: '' });
    } else {
      crow = ensureComment(`asing|${comment.toLowerCase()}|${profileName}`,
        { kind: 'comment-tidak-dikenal', batchId: null,
          generatedAt: null, sellerName: null, validity: null,
          profile: profileName, comment });
    }
    crow.total++;
    if (!name) { unknown++; row.unknown++; crow.unknown++; continue; }
    if (online.has(name.toLowerCase())) row.onlineUsers++;
    if (isDisabled(u)) { disabled++; row.disabled++; crow.disabled++; }
    else if (isUsedEvidence(u) || online.has(name.toLowerCase())) {
      used++; row.used++; crow.used++;
    } else { availableStock++; row.availableStock++; crow.availableStock++; }
  }
  const byComment = [...byCommentMap.values()]
    .sort((a, b) => b.total - a.total
      || String(a.comment).localeCompare(String(b.comment)));
  const commentKinds = {};
  for (const g of byComment) {
    const k = commentKinds[g.kind] || (commentKinds[g.kind] = {
      kind: g.kind, groups: 0, total: 0, availableStock: 0,
      used: 0, disabled: 0, unknown: 0 });
    k.groups++; k.total += g.total;
    k.availableStock += g.availableStock; k.used += g.used;
    k.disabled += g.disabled; k.unknown += g.unknown;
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
    byComment,
    commentReconciliation: {
      total: users.length,
      groupedTotal: byComment.reduce((a, g) => a + g.total, 0),
      residual: users.length
        - byComment.reduce((a, g) => a + g.total, 0),
      batchGroups: byComment.filter(g => g.kind === 'mikhmon-batch').length,
      byKind: Object.values(commentKinds)
        .sort((a, b) => b.total - a.total)
    },
    source: 'MikroTik Voucher: hotspot user + sesi aktif'
  };
}


/**
 * Stok per seller dari kelompok comment pengguna hotspot satu
 * MikroTik Voucher: comment generate vc-<batch>-<tgl>-<seller>
 * (Mikhmon) dan vc-<seller>-<tgl> (Billing) nama sellernya sama,
 * disatukan ke agents yang sama. belumLogin = user aktif uptime 0
 * comment masih generate; sudahLoginTerbaca = bukti terpakai yang
 * comment-nya masih terbaca seller (sesudah login Mikhmon sering
 * mengganti comment jadi tanggal kedaluwarsa, jadi angka ini
 * batas bawah, bukan total sudah login). Kelompok tanpa nama
 * seller/ambigu masuk unmatched, tidak ditebak.
 */
function sellerStockFromCommentGroups(groups, attr) {
  const bySeller = new Map();
  const unmatched = { total: 0, belumLogin: 0, sudahLoginTerbaca: 0,
    disabled: 0, unknown: 0, groups: 0 };
  for (const g of (Array.isArray(groups) ? groups : [])) {
    const belumLogin = Number(g.availableStock || 0);
    const sudah = Number(g.used || 0);
    const agent = g.sellerName
      ? resolveCommentSeller(g.sellerName, attr) : null;
    if (!agent) {
      unmatched.total += Number(g.total || 0);
      unmatched.belumLogin += belumLogin;
      unmatched.sudahLoginTerbaca += sudah;
      unmatched.disabled += Number(g.disabled || 0);
      unmatched.unknown += Number(g.unknown || 0);
      unmatched.groups++;
      continue;
    }
    const cur = bySeller.get(Number(agent.id)) || {
      agentId: Number(agent.id), name: agent.name,
      username: agent.username, total: 0, belumLogin: 0,
      sudahLoginTerbaca: 0, disabled: 0, unknown: 0 };
    cur.total += Number(g.total || 0);
    cur.belumLogin += belumLogin;
    cur.sudahLoginTerbaca += sudah;
    cur.disabled += Number(g.disabled || 0);
    cur.unknown += Number(g.unknown || 0);
    bySeller.set(Number(agent.id), cur);
  }
  return {
    bySeller: [...bySeller.values()]
      .sort((a, b) => b.belumLogin - a.belumLogin || b.total - a.total),
    unmatched
  };
}

function safeAll(db, sql, params) {
  try { return db.prepare(sql).all(...(params || [])) || []; } catch (_) { return []; }
}
function safeGet(db, sql, params) {
  try { return db.prepare(sql).get(...(params || [])) || {}; } catch (_) { return {}; }
}

/**
 * Penjualan legacy router_id NULL (data lama sebelum kolom router
 * terisi) TIDAK boleh hilang dari report seller/Dashboard hanya
 * karena lingkup laporan adalah satu router voucher. Lingkup
 * pemanggil (voucherOmzetService) selalu tepat satu router voucher
 * terpilih/utama, jadi baris NULL dihitung SEKALI di lingkup itu
 * sebagai milik router voucher utama dan diberi label legacy di
 * baris report. Baris router lain yang terbaca tetap dikeluarkan,
 * sehingga tidak ada dobel di dalam satu laporan/total. Catatan:
 * tanpa bukti router asal, baris legacy yang sama akan ikut tampil
 * bila admin membuka lingkup router voucher lain; itu pilihan
 * sadar "tidak hilang" di atas "tidak tampil di router lain",
 * dan total satu laporan tetap menghitungnya tepat sekali.
 */
const LEGACY_ROUTER_LABEL =
  '[legacy: router tidak tercatat, dihitung di router voucher utama]';
function legacyRouterComment(comment, legacyRouter) {
  if (!legacyRouter) return comment || '';
  const base = String(comment || '').trim();
  return base ? `${base} ${LEGACY_ROUTER_LABEL}` : LEGACY_ROUTER_LABEL;
}

/** Penjualan yang benar-benar tercatat Billing, per hari/kemarin/bulan. */
function recordedVoucherSales(db, routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const agent = safeGet(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS yesterday_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS yesterday_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END) ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN (CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal' THEN -1 ELSE 1 END) ELSE 0 END),0) AS month_count
    FROM agent_transactions
    WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_') IN ('voucher_sale','voucher_sale_reversal')
      AND (? IS NULL OR router_id = ? OR router_id IS NULL)`, [rid, rid]);
  const pub = safeGet(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours') THEN price ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours','-1 day') THEN price ELSE 0 END),0) AS yesterday_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','+7 hours','-1 day') THEN 1 ELSE 0 END),0) AS yesterday_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','+7 hours') THEN price ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','+7 hours') THEN 1 ELSE 0 END),0) AS month_count
    FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') AND (? IS NULL OR router_id = ? OR router_id IS NULL)`, [rid, rid]);
  // Satu definisi omzet bersih semua halaman (sama Laporan/Dashboard):
  // penjualan publik refunded tetap bruto di bulan penjualan, refund
  // mengurangi SEKALI di periode reversal sebesar harga dasar (kode
  // unik bukan omzet). Dulu order refunded hilang dari tercatat lalu
  // Dashboard mengurangi refund lagi: omzet kurang dua kali.
  const pubRefund = safeGet(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN amount ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN amount ELSE 0 END),0) AS yesterday_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','+7 hours','-1 day') THEN 1 ELSE 0 END),0) AS yesterday_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN amount ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours') THEN 1 ELSE 0 END),0) AS month_count
    FROM (SELECT r.entity_id,
        MIN(r.amount, COALESCE(o.price, r.amount)) AS amount,
        r.created_at AS created_at, o.router_id AS router_id
      FROM (SELECT entity_id, MAX(amount) AS amount, MIN(created_at) AS created_at
        FROM money_reversals
        WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund'
          AND LOWER(TRIM(COALESCE(entity_type,'')))='voucher_order'
          AND LOWER(TRIM(COALESCE(status,'')))='done'
        GROUP BY entity_id) r
      LEFT JOIN public_voucher_orders o
        ON o.id = CAST(r.entity_id AS INTEGER))
    WHERE (? IS NULL OR router_id = ? OR router_id IS NULL)`, [rid, rid]);
  const bucket = (key) => {
    const publicNet = {
      amount: Number(pub[`${key}_amount`] || 0)
        - Number(pubRefund[`${key}_amount`] || 0),
      count: Number(pub[`${key}_count`] || 0)
        - Number(pubRefund[`${key}_count`] || 0)
    };
    return {
      amount: Number(agent[`${key}_amount`] || 0) + publicNet.amount,
      count: Number(agent[`${key}_count`] || 0) + publicNet.count,
      seller: { amount: Number(agent[`${key}_amount`] || 0), count: Number(agent[`${key}_count`] || 0) },
      public: publicNet
    };
  };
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
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale' AND t.voucher_code IS NOT NULL
        AND t.voucher_code <> ''
        AND ((? IS NULL AND t.created_at >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL AND t.created_at >= ? AND t.created_at < ?))
        AND (? IS NULL OR t.router_id = ? OR t.router_id IS NULL)
      ORDER BY t.created_at, t.id`,
    [from, from, from, to, rid, rid])) {
    const dt = split(r.at);
    const sellerName = String(r.agent_name || r.agent_username || '').trim();
    const stamp = dt.date.length === 10
      ? `${dt.date.slice(8, 10)}.${dt.date.slice(5, 7)}.${dt.date.slice(2, 4)}` : '';
    rows.push({
      code: String(r.code || '').trim(), date: dt.date, time: dt.time,
      amount: Number(r.amount || 0), amountKnown: r.amount !== null && r.amount !== undefined,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined, source: 'seller-generate',
      agentId: r.agent_exists ? (Number(r.agent_id) || null) : null,
      agentName: sellerName || 'Seller tidak tercatat',
      comment: sellerName
        ? `vc-${sellerName.replace(/\s+/g, '_')}-${stamp}` : '',
      recorded: true
    });
  }
  for (const r of safeAll(db, `SELECT voucher_code AS code, price AS amount,
        COALESCE(paid_at,fulfilled_at,created_at) AS at, profile_name, router_id,
        voucher_comment, status
      FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') AND voucher_code IS NOT NULL
        AND voucher_code <> ''
        AND ((? IS NULL AND COALESCE(paid_at,fulfilled_at,created_at)
              >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL
              AND COALESCE(paid_at,fulfilled_at,created_at) >= ?
              AND COALESCE(paid_at,fulfilled_at,created_at) < ?))
        AND (? IS NULL OR router_id = ? OR router_id IS NULL)
      ORDER BY COALESCE(paid_at,fulfilled_at,created_at), id`,
    [from, from, from, to, rid, rid])) {
    const dt = split(r.at);
    rows.push({
      code: String(r.code || '').trim(), date: dt.date, time: dt.time,
      amount: Number(r.amount || 0), amountKnown: r.amount !== null && r.amount !== undefined,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined, source: 'publik',
      agentId: null, agentName: null,
      refunded: String(r.status || '').trim().toLowerCase() === 'refunded',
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
        AND (? IS NULL OR router_id = ? OR router_id IS NULL)`,
    [from, from, from, to, rid, rid])) {
    rows.push({ code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10), time: String(r.at || '').slice(11, 19),
      amount: Number(r.amount || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined,
      source: 'publik-refunded', refunded: true, recorded: false });
  }
  for (const r of safeAll(db, `SELECT t.voucher_code AS code,
        t.amount_sell AS amount, t.created_at AS at, t.profile_name, t.router_id
      FROM agent_transactions t
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale' AND t.voucher_code IS NOT NULL
        AND t.voucher_code <> ''
        AND EXISTS (SELECT 1 FROM agent_transactions x
          WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(x.type,''))),'-','_'),' ','_')='voucher_sale_reversal'
            AND x.note LIKE '%[reversal-tx:' || t.id || ']%')
        AND ((? IS NULL AND t.created_at >= datetime('now','+7 hours','-366 days'))
          OR (? IS NOT NULL AND t.created_at >= ? AND t.created_at < ?))
        AND (? IS NULL OR t.router_id = ? OR t.router_id IS NULL)`,
    [from, from, from, to, rid, rid])) {
    rows.push({ code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10), time: String(r.at || '').slice(11, 19),
      amount: Number(r.amount || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined,
      source: 'seller-refunded', refunded: true, recorded: false });
  }
  return rows;
}
/**
 * Baris reversal omzet periode terpilih (negatif): voucher_sale_
 * reversal seller + refund publik gateway. Dipakai Laporan Omzet
 * agar total/bySeller/bySource bersih sama Dashboard (reversal di
 * periode reversal, sekali). Hanya membaca; pembayaran tidak diubah.
 * window {from,to} inklusif-eksklusif; kosong = semua.
 */
function reversalVoucherSalesDetailed(db, routerId, window = {}) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const from = window.from || null;
  const to = window.to || null;
  const rows = [];
  for (const r of safeAll(db, `SELECT t.voucher_code AS code,
        t.amount_sell AS amount, t.created_at AS at, t.agent_id,
        t.profile_name, t.router_id, a.id AS agent_exists,
        a.name AS agent_name, a.username AS agent_username
      FROM agent_transactions t LEFT JOIN agents a ON a.id = t.agent_id
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale_reversal'
        AND ((? IS NULL) OR (t.created_at >= ? AND t.created_at < ?))
        AND (? IS NULL OR t.router_id = ? OR t.router_id IS NULL)
      ORDER BY t.created_at, t.id`,
    [from, from, to, rid, rid])) {
    const sellerName = String(r.agent_name || r.agent_username || '').trim();
    rows.push({
      code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10),
      time: String(r.at || '').slice(11, 19),
      amount: -Math.abs(Number(r.amount || 0)), amountKnown: true,
      profile: String(r.profile_name || ''),
      routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined, source: 'seller-generate',
      agentId: r.agent_exists ? (Number(r.agent_id) || null) : null,
      agentName: sellerName || 'Seller tidak tercatat',
      comment: '', recorded: true, reversal: true
    });
  }
  for (const r of safeAll(db, `SELECT o.voucher_code AS code,
        MIN(r.amount, COALESCE(o.price, r.amount)) AS amount,
        r.created_at AS at, o.profile_name, o.router_id,
        o.voucher_comment
      FROM (SELECT entity_id, MAX(amount) AS amount,
          MIN(created_at) AS created_at
        FROM money_reversals
        WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund'
          AND LOWER(TRIM(COALESCE(entity_type,'')))='voucher_order'
          AND LOWER(TRIM(COALESCE(status,'')))='done'
        GROUP BY entity_id) r
      LEFT JOIN public_voucher_orders o
        ON o.id = CAST(r.entity_id AS INTEGER)
      WHERE ((? IS NULL) OR (r.created_at >= ? AND r.created_at < ?))
        AND (? IS NULL OR o.router_id = ? OR o.router_id IS NULL)
      ORDER BY r.created_at`,
    [from, from, to, rid, rid])) {
    rows.push({
      code: String(r.code || '').trim(),
      date: String(r.at || '').slice(0, 10),
      time: String(r.at || '').slice(11, 19),
      amount: -Math.abs(Number(r.amount || 0)), amountKnown: true,
      profile: String(r.profile_name || ''),
      routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined, source: 'publik',
      agentId: null, agentName: null,
      comment: String(r.voucher_comment || 'vc-online'),
      recorded: true, reversal: true
    });
  }
  rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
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
    // Kode saja tidak cukup: router yang terbaca wajib cocok dan
    // jarak tanggal masuk akal. Nominal beda BUKAN penolak pasangan
    // bila profil sama (harga jual tercatat bisa beda harga profil
    // aktivasi; selisihnya komponen rekonsiliasi priceDifference,
    // menolak pasangan membuat omzet dobel), tetapi kandidat
    // nominal persis didahulukan bila kode yang sama tercatat
    // lebih dari sekali.
    // Nama profil BERUBAH (profil diganti nama sesudah penjualan,
    // sebelum aktivasi) juga bukan penolak bila bukti lain sama
    // persis: kode sama (pool ini), nominal kedua sisi terbaca dan
    // sama, tanggal aktivasi tidak sebelum penjualan, dan bukti
    // seller tidak bertentangan (nama seller di comment aktivasi
    // sama dengan seller/comment penjualan tercatat, atau salah
    // satu sisi memang tanpa bukti seller). Profil beda + nominal
    // beda/tidak terbaca, atau seller beda, tetap ditolak: itu
    // lebih mirip kode dipakai ulang untuk penjualan lain.
    // Kandidat profil persis selalu didahulukan dari profil beda.
    const sellerKeysOf = (comment, agentName) => {
      const keys = new Set();
      const src = parseVoucherCommentSource(comment || '');
      if (src && src.name) keys.add(normSellerKey(src.name));
      // Placeholder seller terhapus bukan bukti seller.
      if (agentName && agentName !== 'Seller tidak tercatat') {
        keys.add(normSellerKey(agentName));
      }
      keys.delete('');
      return keys;
    };
    const activationSellerKeys = sellerKeysOf(item.comment, null);
    let best = -1; let bestScore = null;
    list.forEach((r, i) => {
      if (r.routerId != null && item.routerId != null &&
          Number(r.routerId) !== Number(item.routerId)) return;
      const profileMismatch = !!(r.profile && item.profile &&
        String(r.profile).trim().toLowerCase()
          !== String(item.profile).trim().toLowerCase());
      const amountMismatch = r.amountKnown && item.amountKnown &&
        Number(r.amount) !== Number(item.amount) ? 1 : 0;
      if (profileMismatch) {
        const amountExact = r.amountKnown && item.amountKnown &&
          Number(r.amount) === Number(item.amount);
        const recordedSellerKeys = sellerKeysOf(r.comment, r.agentName);
        const sellerConflict = activationSellerKeys.size > 0 &&
          recordedSellerKeys.size > 0 &&
          ![...activationSellerKeys].some(k => recordedSellerKeys.has(k));
        if (!amountExact || sellerConflict) return;
      }
      let gap = 0;
      if (r.date && item.date) {
        gap = (new Date(item.date) - new Date(r.date)) / 86400000;
        if (gap < 0 || gap > 366) return;
      }
      const score = [profileMismatch ? 1 : 0, amountMismatch, gap];
      if (!bestScore || score[0] < bestScore[0] ||
          (score[0] === bestScore[0] && score[1] < bestScore[1]) ||
          (score[0] === bestScore[0] && score[1] === bestScore[1] &&
            score[2] < bestScore[2])) {
        bestScore = score; best = i;
      }
    });
    if (best >= 0) pairs.set(index, list.splice(best, 1)[0]);
  }
  return pairs;
}

function recordedVoucherCodes(db, routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  const codes = new Set();
  for (const r of safeAll(db, `SELECT voucher_code AS code FROM agent_transactions
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale' AND voucher_code IS NOT NULL AND voucher_code <> '' AND created_at >= datetime('now','+7 hours','-366 days')
        AND (? IS NULL OR router_id = ? OR router_id IS NULL)`, [rid, rid])) {
    codes.add(String(r.code).trim().toLowerCase());
  }
  for (const r of safeAll(db, `SELECT voucher_code AS code FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') AND voucher_code IS NOT NULL AND voucher_code <> '' AND COALESCE(paid_at,fulfilled_at,created_at) >= datetime('now','+7 hours','-366 days')
        AND (? IS NULL OR router_id = ? OR router_id IS NULL)`, [rid, rid])) {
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
    .replace(/\s+(?:\d+(?:[smhdw]\d*)+|\d+\s*[- ]\s*(?:jam|hari|menit|minggu|detik))$/i, '')
    .trim();
}
// Durasi di ekor comment: token MikroTik majemuk (7h, 1d12h, 4w2d),
// label Mikhmon (7-Jam, 7 Jam, 1-Hari), masing-masing boleh diikuti
// [qty] label filter. Nama seller boleh berspasi/berstrip: durasi
// adalah token TERAKHIR, bukan kata pertama sesudah nama.
const COMMENT_DURATION = String.raw`(?:\d+(?:[smhdw]\d*)+|\d+\s*[- ]\s*(?:jam|hari|menit|minggu|detik))`;
function parseVoucherCommentSource(comment) {
  const c = String(comment || '').trim();
  // Comment user Mikhmon: vc-<batch>-<tanggal>-<seller> <durasi>,
  // mis. vc-330-11.29.26-Adhar 7h, vc-331-12.1.26-Budi Santoso 1d12h.
  // Label filter Mikhmon: vc-330-11.29.26-Adhar 7-Jam [233].
  // Keduanya seller yang sama, ciri omzet seller. Tanggal hanya
  // dicatat apa adanya (urutan bulan/tanggal tidak ditebak).
  let m = c.match(new RegExp(
    String.raw`^vc[-_](\d+)-(\d{1,2})\.(\d{1,2})\.(\d{2,4})-(.+?)(?:\s+(${COMMENT_DURATION})(?:\s+\[(\d+)\])?|\s+(.+?)\s+\[(\d+)\])?$`, 'i'));
  if (m) {
    const name = stripMikhmonCommentSuffix(m[5]);
    if (!name) return null;
    return {
      name, batchId: Number(m[1]),
      generatedAt: `${m[2]}.${m[3]}.${m[4]}`,
      validity: m[6] ? m[6].trim() : null,
      profile: m[8] ? m[8].trim() : null,
      qty: (m[7] || m[9]) ? Number(m[7] || m[9]) : null, fisik: true
    };
  }
  // Fisik print lama: vc-batch-<tanggal>-<namaSeller> (juga varian
  // vc-batch-<namaSeller>-<tanggal>), suffix durasi/[qty] opsional.
  m = c.match(/^vc[-_]batch-(\d{1,2})\.(\d{1,2})\.(\d{2,4})-(.+)$/i);
  if (m) {
    const name = stripMikhmonCommentSuffix(m[4]);
    return name ? { name, generatedAt: `${m[1]}.${m[2]}.${m[3]}`, fisik: true } : null;
  }
  m = c.match(new RegExp(
    String.raw`^vc[-_]batch-(.+?)-(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:\s+${COMMENT_DURATION}(?:\s+\[\d+\])?|\s+.+?\s+\[\d+\])?$`, 'i'));
  if (m) return { name: m[1].trim(), generatedAt: `${m[2]}.${m[3]}.${m[4]}`, fisik: true };
  // Generate satuan seller/admin/publik: vc-<nama>-<tanggal> [durasi].
  m = c.match(new RegExp(
    String.raw`^vc[-_](.+?)-(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:\s+(${COMMENT_DURATION})(?:\s+\[\d+\])?|\s+.+?\s+\[\d+\])?$`, 'i'));
  if (m) {
    const name = m[1].trim();
    if (!name) return null;
    return { name, generatedAt: `${m[2]}.${m[3]}.${m[4]}`,
      validity: m[5] ? m[5].trim() : null };
  }
  // Generate Mikhmon tanpa tanggal: vc-<seller>-<suffix>, mis.
  // vc-MUMU-UTIL (Imam 1 Jan: comment-nya jelas seller Mumu,
  // dulu belum cocok karena parser hanya kenal format bertanggal).
  // Nama utuh dikembalikan apa adanya; pencocokan seller persis
  // (termasuk melepas suffix) dilakukan classifyActivation yang
  // tahu daftar agents, bukan ditebak di parser.
  m = c.match(new RegExp(
    String.raw`^vc[-_](.+?)(?:\s+(${COMMENT_DURATION})(?:\s+\[\d+\])?)?$`, 'i'));
  if (m) {
    const genericName = stripMikhmonCommentSuffix(m[1]);
    // vc-<seller> polos ikut terbaca: yang menentukan seller atau
    // bukan adalah daftar agents di classifyActivation (vc-MUMU
    // = seller MUMU, vc-Cyber tetap tidak diklaim karena Cyber
    // bukan seller terdaftar).
    if (!genericName || /^\d+$/.test(genericName)) return null;
    return { name: genericName, generatedAt: null,
      validity: m[2] ? m[2].trim() : null, generic: true };
  }
  // Comment nama seller polos tanpa awalan vc- (generate manual
  // Mikhmon kolom comment diisi nama seller, mis. "MUMU",
  // "Mumu 4w"): hanya bentuk nama pendek huruf; tanggal
  // kedaluwarsa (jan/02/2027) dan durasi polos bukan nama.
  m = c.match(new RegExp(
    String.raw`^(@?[A-Za-z][A-Za-z0-9_.-]*(?:\s+[A-Za-z][A-Za-z0-9_.-]*){0,2}?)(?:\s+(${COMMENT_DURATION})(?:\s+\[\d+\])?)?$`, 'i'));
  if (!m) return null;
  const plainName = stripMikhmonCommentSuffix(m[1]);
  if (!plainName
      || /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i.test(plainName)) {
    return null;
  }
  return { name: plainName, generatedAt: null,
    validity: m[2] ? m[2].trim() : null, generic: true, plain: true };
}
/**
 * Cocokkan nama comment ke seller: nama utuh persis dulu, lalu
 * lepas suffix kata terakhir satu-satu (vc-MUMU-UTIL -> MUMU)
 * hanya bila hasilnya persis satu seller terdaftar dan suffix
 * yang dilepas satu token huruf/angka. Nama ambigu tidak ditebak.
 */
function resolveCommentSeller(name, attr) {
  if (!name || !attr || !attr.byKey) return null;
  const fullKey = normSellerKey(name);
  if (attr.ambiguousKeys && attr.ambiguousKeys.has(fullKey)) return null;
  const full = attr.byKey.get(fullKey);
  if (full) return full;
  const parts = String(name).trim().split(/[-_\s]+/).filter(Boolean);
  for (let keep = parts.length - 1; keep >= 1; keep--) {
    const suffix = parts.slice(keep);
    if (suffix.length !== 1 || !/^[A-Za-z][A-Za-z0-9]*$/.test(suffix[0])) {
      continue;
    }
    const key = normSellerKey(parts.slice(0, keep).join(' '));
    if (key.length < 2) continue;
    if (attr.ambiguousKeys && attr.ambiguousKeys.has(key)) return null;
    const agent = attr.byKey.get(key);
    if (agent) return agent;
  }
  return null;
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
  // created_by_agent_id = seller fisik pemilik batch (comment-nya
  // vc-<batch>-<tanggal>-<seller>); skema lama tanpa kolom itu
  // tetap terbaca lewat query cadangan, bukan gagal total.
  let batchRows = safeAll(db, `SELECT v.code, v.comment, v.profile_name,
      b.id AS batch_id, b.created_by, b.created_by_agent_id,
      b.prefix, b.profile_name AS batch_profile
    FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id
    WHERE (? IS NULL OR v.router_id = ? OR v.router_id IS NULL)`, [rid, rid]);
  if (!batchRows.length) {
    batchRows = safeAll(db, `SELECT v.code, v.comment, v.profile_name,
        b.id AS batch_id, b.created_by, NULL AS created_by_agent_id,
        b.prefix, b.profile_name AS batch_profile
      FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id
      WHERE (? IS NULL OR v.router_id = ? OR v.router_id IS NULL)`, [rid, rid]);
  }
  for (const r of batchRows) {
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
      AND (? IS NULL OR router_id = ? OR router_id IS NULL) ORDER BY LENGTH(prefix) DESC`, [rid, rid]);
  const recordedBySeller = (key) => {
    const cond = key === 'today'
      ? "date(created_at)=date('now','+7 hours')"
      : key === 'yesterday'
        ? "date(created_at)=date('now','+7 hours','-1 day')"
        : "strftime('%Y-%m',created_at)=strftime('%Y-%m','now','+7 hours')";
    // Bersih: reversal mengurangi sekali di periode reversal, sama
    // total tercatat/Dashboard/Laporan. agent_exists membedakan
    // seller terhapus (tetap tampil 'Seller tidak tercatat', bukan
    // hilang dari ranking/tabel omzet).
    return safeAll(db, `SELECT t.agent_id,
        COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale_reversal'
          THEN -t.amount_sell ELSE t.amount_sell END),0) AS amount,
        COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale_reversal'
          THEN -1 ELSE 1 END),0) AS count,
        MAX(a.id) AS agent_exists
      FROM agent_transactions t LEFT JOIN agents a ON a.id = t.agent_id
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_') IN ('voucher_sale','voucher_sale_reversal')
        AND ${cond.replaceAll('created_at', 't.created_at')}
        AND (? IS NULL OR t.router_id = ? OR t.router_id IS NULL) GROUP BY t.agent_id`, [rid, rid]);
  };
  return { agents, byKey, ambiguousKeys, batchByCode, ambiguousBatchCodes, prefixes, recordedBySeller };
}
function classifyActivation(item, attr) {
  const codeKey = String(item.user || '').trim().toLowerCase();
  const batch = attr.batchByCode.get(codeKey);
  const batchAmbiguous = !!(attr.ambiguousBatchCodes
    && attr.ambiguousBatchCodes.has(codeKey));
  const commentSrc = parseVoucherCommentSource(item.comment)
    || (batch ? parseVoucherCommentSource(batch.comment) : null);
  const nameKey = commentSrc ? normSellerKey(commentSrc.name) : null;
  // Semua format (batch bertanggal, satuan, UTIL, polos) memakai
  // pencocokan yang sama: nama utuh persis, lalu lepas satu suffix
  // hanya bila hasilnya persis satu seller terdaftar. Tanpa ini
  // vc-331-...-MUMU-UTIL / vc-MUMU-UTIL-<tgl> jatuh unmatched
  // padahal nama sellernya jelas di comment.
  const agent = commentSrc
    ? resolveCommentSeller(commentSrc.name, attr) : null;
  // Pemilik batch terbukti dari created_by_agent_id, atau created_by
  // yang persis nama/username seller. Selain itu bukan bukti seller.
  const batchAgent = batch && batch.created_by_agent_id
    ? (attr.agents.find(a => Number(a.id)
        === Number(batch.created_by_agent_id)) || null)
    : null;
  const batchCreator = batchAgent
    || (batch ? attr.byKey.get(normSellerKey(batch.created_by)) : null);
  const prefixHit = attr.prefixes.find(x =>
    String(item.user).toLowerCase().startsWith(String(x.prefix).toLowerCase()));
  const evidence = {
    comment: item.comment || (batch ? batch.comment || '' : ''),
    commentBatchId: commentSrc && commentSrc.batchId !== undefined
      ? commentSrc.batchId : null,
    commentGeneratedAt: commentSrc ? commentSrc.generatedAt || null : null,
    commentValidity: commentSrc ? commentSrc.validity || null : null,
    batchId: batch ? batch.batch_id : null,
    batchCreatedBy: batch ? batch.created_by || null : null,
    batchAgentId: batchAgent ? Number(batchAgent.id) : null,
    batchAmbiguous,
    prefix: prefixHit ? prefixHit.prefix : (batch ? batch.prefix || null : null),
    profile: item.profile || (batch ? batch.profile_name : null)
      || (prefixHit ? prefixHit.profile_name : null)
  };
  const ambiguous = !!(nameKey && attr.ambiguousKeys
    && attr.ambiguousKeys.has(nameKey));
  // Seller ganti nama: comment lama + batch id yang sama +
  // created_by_agent_id membuktikan pemiliknya; omzet tidak lepas
  // jadi belum cocok dan tidak menempel seller baru bernama lama.
  if (batchAgent && !agent && !ambiguous && !batchAmbiguous && commentSrc
      && commentSrc.batchId !== undefined && commentSrc.batchId !== null
      && Number(commentSrc.batchId) === Number(batch.batch_id)) {
    return { source: 'seller-fisik', agent: batchAgent, ...evidence };
  }
  if (agent && batchCreator && Number(agent.id) !== Number(batchCreator.id)) {
    // Bukti bertentangan: comment seller A, batch milik seller B.
    // Comment adalah kunci atribusi, tetapi konflik tidak ditebak.
    return { source: 'comment-belum-cocok', agent: null,
      commentName: commentSrc ? commentSrc.name : null, ambiguous: true,
      reason: 'comment dan pemilik batch beda seller', ...evidence };
  }
  if (agent) {
    return { source: commentSrc && commentSrc.fisik
        ? 'seller-fisik' : 'seller-generate', agent, ...evidence };
  }
  if (nameKey === 'online') return { source: 'publik', agent: null, ...evidence };
  if (commentSrc) {
    // Nama di comment adalah kunci atribusi: nama asing/ambigu
    // TIDAK dialihkan ke pemilik/pembuat batch dan tidak disamarkan
    // jadi admin-batch. Ia dirinci sebagai belum cocok agar admin
    // bisa menambah/menyesuaikan Seller Voucher. Pengecualian hanya
    // nama yang persis pembuat batch tercatat (admin generate).
    const creatorKey = batch ? normSellerKey(batch.created_by) : null;
    // Cap sistem yang memang bukan seller (admin/AI/recovery/
    // Cyber cap salah lama) bukan "belum cocok seller".
    const systemCap = ['admin', 'ai', 'cyber'].includes(nameKey)
      || /^recovery(_\d+)?$/.test(nameKey || '');
    if (!ambiguous && (systemCap
        || (creatorKey && nameKey === creatorKey && !batchCreator))) {
      return { source: 'admin-batch', agent: null, ...evidence };
    }
    return { source: 'comment-belum-cocok', agent: null,
      commentName: commentSrc.name, ambiguous,
      reason: ambiguous
        ? 'nama seller ambigu (lebih dari satu seller)'
        : 'nama di comment tidak ada di Seller Voucher', ...evidence };
  }
  // Tanpa comment seller terbaca, pemilik batch tercatat adalah
  // satu-satunya bukti seller; kode batch ambigu tidak ditebak.
  if (batchCreator && !batchAmbiguous) {
    return { source: 'seller-fisik', agent: batchCreator, ...evidence };
  }
  if (batch) return { source: 'admin-batch', agent: null, ...evidence };
  return { source: 'belum-diketahui', agent: null,
    reason: batchAmbiguous
      ? 'kode voucher ada di lebih dari satu batch, comment tidak terbaca'
      : evidence.comment
        ? 'comment tidak dikenal formatnya' : 'comment kosong',
    ...evidence };
}

/**
 * Rincian aktivasi belum cocok seller: per nama di comment + alasan,
 * lengkap batch/profil/durasi/contoh comment/tanggal pertama-terakhir.
 * Nama tidak ditebak; rincian ini yang dipakai admin untuk
 * menambah/menyesuaikan Seller Voucher. Jumlah kelompok = total
 * belum cocok pada dekomposisi omzet.
 */
function summarizeUnmatchedActivations(items) {
  const map = new Map();
  for (const it of (Array.isArray(items) ? items : [])) {
    const name = it.name || '(comment kosong)';
    const key = `${it.source}|${String(name).toLowerCase()}|${it.reason || ''}`;
    let g = map.get(key);
    if (!g) {
      g = { source: it.source, name, reason: it.reason || 'belum diketahui',
        ambiguous: !!it.ambiguous, amount: 0, count: 0, unknownAmount: 0,
        batches: new Set(), profiles: new Set(), validities: new Set(),
        comments: [], firstDate: null, lastDate: null };
      map.set(key, g);
    }
    g.count += Number(it.countDelta === undefined ? 1 : it.countDelta);
    if (it.amountKnown === false) g.unknownAmount++;
    else g.amount += Number(it.amount || 0);
    const batchId = it.commentBatchId !== null
      && it.commentBatchId !== undefined ? it.commentBatchId : it.batchId;
    if (batchId !== null && batchId !== undefined) g.batches.add(batchId);
    if (it.profile) g.profiles.add(String(it.profile));
    if (it.validity) g.validities.add(String(it.validity));
    if (it.comment && g.comments.length < 3
        && !g.comments.includes(it.comment)) g.comments.push(it.comment);
    if (it.date) {
      if (!g.firstDate || it.date < g.firstDate) g.firstDate = it.date;
      if (!g.lastDate || it.date > g.lastDate) g.lastDate = it.date;
    }
  }
  return [...map.values()].map(g => ({
    source: g.source, name: g.name, reason: g.reason,
    ambiguous: g.ambiguous, amount: g.amount, count: g.count,
    unknownAmount: g.unknownAmount,
    batches: [...g.batches].sort((a, b) => Number(a) - Number(b)),
    profiles: [...g.profiles].sort(),
    validities: [...g.validities].sort(),
    comments: g.comments, firstDate: g.firstDate, lastDate: g.lastDate
  })).sort((a, b) => b.amount - a.amount || b.count - a.count
    || a.name.localeCompare(b.name));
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
  const unmatchedItems = { today: [], yesterday: [], month: [] };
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
        generateTotalCount: 0, fisikCount: 0,
        loginCount: 0, loginFisikCount: 0, loginGenerateCount: 0,
        loginRecordedCount: 0, loginUnrecordedCount: 0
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
    if (cls.source === 'comment-belum-cocok'
        || cls.source === 'belum-diketahui') {
      unmatchedItems[key].push({
        source: cls.source,
        name: cls.commentName || cls.comment || '(comment kosong)',
        reason: cls.reason, ambiguous: cls.ambiguous,
        amount: item.amount, amountKnown: item.amountKnown,
        date: item.date, comment: cls.comment,
        commentBatchId: cls.commentBatchId, batchId: cls.batchId,
        profile: cls.profile, validity: cls.commentValidity
      });
    }
  };
  const list = Array.isArray(reports) ? reports : [];
  const okReports = list.filter(r => r && r.ok);
  const seen = new Set();
  const activationItems = [];
  let parsed = 0, duplicatesRecorded = 0, duplicatesReport = 0, refundedActivations = 0;
  let unparsedActivations = 0;
  for (const report of okReports) {
    for (const row of (Array.isArray(report.rows) ? report.rows : [])) {
      const item = parseMikhmonReportScript(row);
      if (!item || !item.user) {
        // Baris comment=mikhmon yang formatnya rusak tidak hilang
        // diam-diam jadi report lengkap/nol: dihitung sebagian.
        if (String((row && row.comment) || '').trim().toLowerCase() === 'mikhmon') unparsedActivations++;
        continue;
      }
      const key = item.id ? `${report.routerId || ''}|id|${item.id}`
        : `${report.routerId || ''}|${item.date}|${item.time}|${item.user.toLowerCase()}|${item.amount}|${item.profile}|${item.comment}|${item.mac}`;
      if (seen.has(key)) { duplicatesReport++; continue; }
      seen.add(key);
      parsed++;
      activationItems.push({ ...item, routerId: report.routerId ?? null });
    }
  }
  // Penjualan refunded sudah ada SEKALI di recordedDetailed (bruto);
  // pool refunded terpisah akan menelan aktivasi kedua kode yang
  // sama. Reversal mengurangi omzet tercatat, bukan aktivasi lagi.
  const paired = pairActivationsToRecorded(activationItems, recordedDetailed);
  // Sudah login hari itu = SEMUA aktivasi report Mikhmon yang
  // teratribusi seller, termasuk yang penjualannya sudah tercatat
  // Billing (anti-dobel omzet bukan berarti loginnya hilang).
  // Tanpa ini briefing 1 Jan menampilkan fisik 0 untuk ADHAR/MUMU
  // padahal voucher Billing mereka sudah login hari itu.
  const addLogin = (key, cls, recordedPaired) => {
    if (!cls.agent) return;
    const cur = sellerAgg[key].get(cls.agent.id) || {
      agentId: cls.agent.id, name: cls.agent.name,
      username: cls.agent.username,
      recordedAmount: 0, recordedCount: 0,
      activationAmount: 0, activationCount: 0,
      generateCount: 0, generateActivationCount: 0,
      generateTotalCount: 0, fisikCount: 0,
      loginCount: 0, loginFisikCount: 0, loginGenerateCount: 0,
      loginRecordedCount: 0, loginUnrecordedCount: 0
    };
    cur.loginCount++;
    if (cls.source === 'seller-fisik') cur.loginFisikCount++;
    if (cls.source === 'seller-generate') cur.loginGenerateCount++;
    if (recordedPaired) cur.loginRecordedCount++;
    else cur.loginUnrecordedCount++;
    sellerAgg[key].set(cls.agent.id, cur);
  };
  const addLoginForDate = (item, cls, recordedPaired) => {
    if (item.date === today) addLogin('today', cls, recordedPaired);
    if (item.date === yesterday) addLogin('yesterday', cls, recordedPaired);
    if (item.date.startsWith(monthPrefix)) addLogin('month', cls, recordedPaired);
  };
  activationItems.forEach((item, index) => {
    {
      if (paired.has(index)) {
        if (paired.get(index).refunded) refundedActivations++;
        else duplicatesRecorded++;
        addLoginForDate(item, classifyActivation(item, attr), true);
        return;
      }
      const add = (bucket) => {
        bucket.count++;
        if (item.amountKnown) bucket.amount += item.amount;
        else bucket.unknownAmount++;
      };
      const cls = classifyActivation(item, attr);
      addLoginForDate(item, cls, false);
      if (item.date === today) { add(activation.today); addSource('today', cls, item); }
      if (item.date === yesterday) { add(activation.yesterday); addSource('yesterday', cls, item); }
      if (item.date.startsWith(monthPrefix)) { add(activation.month); addSource('month', cls, item); }
    }
  });
  const reportAvailable = list.length > 0 && okReports.length === list.length;
  const unknownActivations = Math.max(
    activation.today.unknownAmount, activation.month.unknownAmount);
  const partial = !reportAvailable || unknownActivations > 0 || unparsedActivations > 0;
  // Label beralasan, bukan "(sebagian)" ambigu: NOC/Paket/Dashboard
  // wajib menyebut komponen mana yang belum terbaca. Laporan terbaca
  // lengkap (termasuk aktivasi Rp0) = partialLabel null, angka penuh.
  const partialLabel = !reportAvailable
    ? 'aktivasi Mikhmon belum terbaca'
    : unparsedActivations > 0
      ? `${unparsedActivations} baris report Mikhmon belum terbaca formatnya`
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
  const bySeller = reportAvailable ? Object.fromEntries(
    ['today', 'yesterday', 'month'].map((key) => {
      for (const r of attr.recordedBySeller(key)) {
        const agent = attr.agents.find(a => Number(a.id) === Number(r.agent_id));
        // Seller terhapus/tidak tercatat tetap satu baris eksplisit:
        // seller teratas Dashboard tidak boleh hilang dari tabel
        // omzet hanya karena baris agents-nya sudah tidak ada.
        const aggKey = agent ? agent.id : 'seller-tidak-tercatat';
        const cur = sellerAgg[key].get(aggKey) || {
          agentId: agent ? agent.id : null,
          name: agent ? agent.name : 'Seller tidak tercatat',
          username: agent ? agent.username : null,
          unknownSeller: !agent,
          recordedAmount: 0, recordedCount: 0,
          activationAmount: 0, activationCount: 0,
          generateCount: 0, generateActivationCount: 0,
          generateTotalCount: 0, fisikCount: 0,
          loginCount: 0, loginFisikCount: 0, loginGenerateCount: 0,
          loginRecordedCount: 0, loginUnrecordedCount: 0
        };
        cur.recordedAmount += Number(r.amount || 0);
        cur.recordedCount += Number(r.count || 0);
        cur.generateCount += Number(r.count || 0);
        sellerAgg[key].set(aggKey, cur);
      }
      const rows = [...sellerAgg[key].values()].map(r => ({
        ...r,
        generateTotalCount: r.generateCount + r.generateActivationCount,
        amount: r.recordedAmount + r.activationAmount,
        count: r.recordedCount + r.activationCount
      })).sort((a, b) => b.amount - a.amount || b.count - a.count);
      return [key, rows];
    })) : null;
  const unmatched = reportAvailable ? Object.fromEntries(
    ['today', 'yesterday', 'month'].map(key => [
      key, summarizeUnmatchedActivations(unmatchedItems[key])])) : null;
  // Dekomposisi tertutup: total = seller (bySeller) + bukan seller
  // (publik tercatat bersih + aktivasi publik/admin/belum cocok/
  // belum diketahui). Residual wajib 0; tercatat kecil vs total
  // besar terjelaskan aktivasi fisik, bukan selisih hilang.
  const attribution = reportAvailable ? Object.fromEntries(
    ['today', 'yesterday', 'month'].map((key) => {
      const total = totalBucket(key);
      const sellerRows = bySeller[key] || [];
      const seller = {
        amount: sellerRows.reduce((a, r) => a + r.amount, 0),
        count: sellerRows.reduce((a, r) => a + r.count, 0)
      };
      const nonSellerActivation = Object.entries(bySource[key])
        .filter(([src]) => !src.startsWith('seller-'))
        .reduce((a, [, b]) => ({
          amount: a.amount + b.amount, count: a.count + b.count,
          unknownAmount: a.unknownAmount + b.unknownAmount
        }), { amount: 0, count: 0, unknownAmount: 0 });
      const nonSeller = {
        amount: recorded[key].public.amount + nonSellerActivation.amount,
        count: recorded[key].public.count + nonSellerActivation.count
      };
      const unmatchedGroups = unmatched[key] || [];
      return [key, {
        total: { amount: total.amount, count: total.count },
        recorded: recorded[key],
        activationUnrecorded: activation[key],
        seller, nonSeller,
        unmatched: {
          amount: unmatchedGroups.reduce((a, g) => a + g.amount, 0),
          count: unmatchedGroups.reduce((a, g) => a + g.count, 0),
          groups: unmatchedGroups.length
        },
        residual: total.amount - seller.amount - nonSeller.amount,
        residualCount: total.count - seller.count - nonSeller.count
      }];
    })) : null;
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
    unparsedActivations,
    bySource: reportAvailable ? bySource : null,
    bySeller, unmatched, attribution,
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

/* ── Label sumber laporan /admin/agents/reports ──────────────────
   Layar, cetak, dan CSV wajib menyebut router sumbernya dengan
   nama (bukan generik "MikroTik Voucher"), umur cache Mikhmon
   bila basi, dan cakupan owner yang dibaca. Record Mikhmon
   standar ber-owner bulan+tahun (dec2026, varian kapital sama);
   record owner non-standar di luar yang ditanyakan ke router
   tidak ikut — itu dinyatakan sebagai label sebagian, bukan
   hilang diam-diam seolah laporan lengkap. Memindai semua
   comment=mikhmon bertahun-tahun tidak dilakukan (patokan
   Mikhmon: owner bulan terpilih; query comment saja timeout
   di RouterOS 6). */
const MIKHMON_REPORT_FRESH_MS = 60000;
function formatCacheAgeLabel(ageMs) {
  const ms = Number(ageMs);
  if (!Number.isFinite(ms) || ms < 0) return 'umur belum terbaca';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} detik`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} menit${sec % 60 ? ` ${sec % 60} detik` : ''}`;
  const hour = Math.floor(min / 60);
  return `${hour} jam${min % 60 ? ` ${min % 60} menit` : ''}`;
}
function sourceRouterLabelOf(report) {
  if (!report) return 'Router Voucher belum terdeteksi';
  const name = String(report.routerName || '').trim();
  const id = report.routerId === null || report.routerId === undefined
    ? null : report.routerId;
  if (name) return id === null ? name : `${name} (ID ${id})`;
  return id === null
    ? 'Router Voucher belum terdeteksi (nama belum terbaca)'
    : `Router Voucher ID ${id} (nama belum terbaca)`;
}
function mikhmonOwnerCoverageLabel(ownersRequested, expectedOwner) {
  const owners = [...new Set((Array.isArray(ownersRequested)
    ? ownersRequested : []).map(x => String(x || '').trim().toLowerCase())
    .filter(Boolean))];
  const read = owners.length ? owners.join(', ') : expectedOwner;
  return `Owner Mikhmon yang dibaca: ${read} (standar Mikhmon ` +
    `${expectedOwner}); record owner non-standar di luar itu belum ` +
    'ikut, jadi aktivasi bisa sebagian bila profil lama memakai ' +
    'owner lain.';
}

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
  for (const r of safeAll(db, `SELECT t.agent_id, a.id AS agent_exists,
        a.name AS agent_name,
        a.username AS agent_username, t.created_at, t.profile_name,
        t.amount_sell, t.router_id
      FROM agent_transactions t LEFT JOIN agents a ON a.id = t.agent_id
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.type,''))),'-','_'),' ','_')='voucher_sale'
        AND (t.voucher_code IS NULL OR t.voucher_code = '')
        AND strftime('%Y-%m', t.created_at) = ?
        AND (? IS NULL OR t.router_id = ? OR t.router_id IS NULL)`, [monthKey, routerId, routerId])) {
    const date = String(r.created_at || '').slice(0, 10);
    const time = String(r.created_at || '').slice(11, 19);
    recordedNoCode.push({
      code: '', date, time, amount: Number(r.amount_sell || 0),
      amountKnown: true, profile: String(r.profile_name || ''),
      routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined,
      source: 'seller-generate',
      agentId: r.agent_exists ? (Number(r.agent_id) || null) : null,
      agentName: String(r.agent_name || r.agent_username || '').trim()
        || 'Seller tidak tercatat',
      comment: '', recorded: true
    });
  }
  for (const r of safeAll(db, `SELECT profile_name, price, voucher_comment,
        router_id, status,
        COALESCE(paid_at,fulfilled_at,created_at) AS at
      FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded')
        AND (voucher_code IS NULL OR voucher_code = '')
        AND strftime('%Y-%m', COALESCE(paid_at,fulfilled_at,created_at)) = ?
        AND (? IS NULL OR router_id = ? OR router_id IS NULL)`, [monthKey, routerId, routerId])) {
    recordedNoCode.push({
      code: '', date: String(r.at || '').slice(0, 10),
      time: String(r.at || '').slice(11, 19),
      amount: Number(r.price || 0), amountKnown: true,
      profile: String(r.profile_name || ''), routerId: r.router_id ?? null,
      legacyRouter: r.router_id === null || r.router_id === undefined, source: 'publik',
      agentId: null, agentName: null,
      refunded: String(r.status || '').trim().toLowerCase() === 'refunded',
      comment: String(r.voucher_comment || 'vc-online'), recorded: true
    });
  }
  const recordedPool = [...recordedAll, ...recordedNoCode];
  const rows = recordedPool.filter(r => inPeriod(r.date)).map(r => ({
    date: r.date, time: r.time, username: r.code, profile: r.profile,
    amount: r.amount, amountKnown: r.amountKnown, recorded: true,
    source: r.source, agentId: r.agentId, agentName: r.agentName,
    unknownSeller: r.source.startsWith('seller-') && !r.agentId,
    legacyRouter: !!r.legacyRouter,
    reversal: false,
    // Label legacy hanya di baris tampil (layar/cetak/CSV membaca
    // comment ini); comment bukti di recordedPool tetap bersih
    // untuk pemasangan anti-dobel.
    comment: legacyRouterComment(r.comment, r.legacyRouter)
  }));
  // Reversal periode ini sebagai baris negatif eksplisit: total,
  // bySeller, bySource, CSV, dan cetak bersih sama Dashboard.
  // Penjualan bruto tetap tampil di tanggal penjualannya.
  const reversalRows = reversalVoucherSalesDetailed(db, routerId, {
    from: monthKey + '-01', to: windowTo
  }).filter(r => inPeriod(r.date));
  for (const r of reversalRows) {
    rows.push({
      date: r.date, time: r.time, username: r.code, profile: r.profile,
      amount: r.amount, amountKnown: true, recorded: true,
      source: r.source, agentId: r.agentId, agentName: r.agentName,
      unknownSeller: r.source.startsWith('seller-') && !r.agentId,
      legacyRouter: !!r.legacyRouter,
      reversal: true, comment: legacyRouterComment(r.comment, r.legacyRouter)
    });
  }
  const list = Array.isArray(reports) ? reports : [];
  const okReports = list.filter(r => r && r.ok);
  const reportAvailable = list.length > 0 && okReports.length === list.length;
  const seen = new Set();
  const activationItems = [];
  let duplicatesReport = 0, duplicatesReportAmount = 0;
  let unparsedActivations = 0;
  let duplicatesReportPeriod = 0;
  // Owner non-standar yang benar-benar terbaca (mis. pemanggil
  // membaca owner lain) tetap dihitung seperti aktivasi biasa,
  // tetapi dicatat eksplisit: tidak hilang diam-diam dan tidak
  // menyamar sebagai owner standar. Varian kapital owner standar
  // (Dec2026/DEC2026) adalah standar, bukan non-standar.
  const expectedOwner = ownerForMonth(year, month);
  const nonStandardOwners = new Map(); // owner -> jumlah record periode
  for (const report of okReports) {
    for (const row of (Array.isArray(report.rows) ? report.rows : [])) {
      const item = parseMikhmonReportScript(row);
      if (!item || !item.user) {
        if (String((row && row.comment) || '').trim().toLowerCase() === 'mikhmon') unparsedActivations++;
        continue;
      }
      if (!item.date.startsWith(monthKey)) continue;
      const key = item.id ? `${report.routerId || ''}|id|${item.id}`
        : `${report.routerId || ''}|${item.date}|${item.time}|${item.user.toLowerCase()}|${item.amount}|${item.profile}|${item.comment}|${item.mac}`;
      if (seen.has(key)) {
        duplicatesReport++;
        if (inPeriod(item.date)) {
          duplicatesReportPeriod++;
          if (item.amountKnown) duplicatesReportAmount += item.amount;
        }
        continue;
      }
      seen.add(key);
      const ownerNorm = String(item.owner || '').trim().toLowerCase();
      if (inPeriod(item.date) && ownerNorm !== expectedOwner) {
        const label = ownerNorm || '(owner kosong)';
        nonStandardOwners.set(label, (nonStandardOwners.get(label) || 0) + 1);
      }
      activationItems.push({ ...item, routerId: report.routerId ?? null,
        routerName: report.routerName || null });
    }
  }
  // Pasangan satu-satu atas seluruh aktivasi bulan ini (filter hari
  // tidak mengubah siapa menelan siapa).
  const paired = pairActivationsToRecorded(activationItems, recordedPool);
  let duplicatesRecorded = 0;
  // Sudah login periode ini per seller: semua aktivasi report
  // Mikhmon teratribusi seller (tercatat Billing maupun belum),
  // anti-dobel omzet tidak menghapus bukti loginnya.
  const loginByAgent = new Map();
  let loginTotal = 0, loginUnmatched = 0;
  activationItems.forEach((item, index) => {
    if (inPeriod(item.date)) {
      const clsLogin = classifyActivation(item, attr);
      if (clsLogin.agent) {
        loginTotal++;
        const cur = loginByAgent.get(Number(clsLogin.agent.id)) || {
          agentId: Number(clsLogin.agent.id), name: clsLogin.agent.name,
          loginCount: 0, loginFisikCount: 0, loginGenerateCount: 0,
          loginRecordedCount: 0, loginUnrecordedCount: 0 };
        cur.loginCount++;
        if (clsLogin.source === 'seller-fisik') cur.loginFisikCount++;
        if (clsLogin.source === 'seller-generate') cur.loginGenerateCount++;
        if (paired.has(index)) cur.loginRecordedCount++;
        else cur.loginUnrecordedCount++;
        loginByAgent.set(Number(clsLogin.agent.id), cur);
      } else if (clsLogin.source === 'comment-belum-cocok'
          || clsLogin.source === 'belum-diketahui') {
        loginUnmatched++;
      }
    }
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
      routerId: item.routerId ?? null,
      routerName: item.routerName || null,
      owner: item.owner || '',
      commentBatchId: cls.commentBatchId ?? null,
      batchId: cls.batchId ?? null,
      validity: cls.commentValidity || item.validity || null,
      attributionReason: cls.reason || null,
      ambiguous: !!cls.ambiguous, reversal: false
    });
  });
  rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)
    || a.username.localeCompare(b.username));
  const agg = (listRows) => {
    const out = { amount: 0, count: 0, recordedAmount: 0, recordedCount: 0,
      activationAmount: 0, activationCount: 0, generateCount: 0,
      generateActivationCount: 0, generateTotalCount: 0,
      fisikCount: 0, unknownAmount: 0,
      reversalAmount: 0, reversalCount: 0 };
    for (const r of listRows) {
      const delta = r.reversal ? -1 : 1;
      out.count += delta;
      if (r.reversal) {
        out.reversalCount++;
        out.reversalAmount += Math.abs(r.amount || 0);
      }
      if (r.amountKnown) out.amount += r.amount; else out.unknownAmount++;
      if (r.recorded) {
        out.recordedCount += delta;
        out.recordedAmount += r.amount || 0;
      } else {
        out.activationCount++;
        if (r.amountKnown) out.activationAmount += r.amount;
      }
      // Buat Sendiri bersih = voucher_sale - reversal tercatat di
      // Riwayat Saldo. Aktivasi comment vc-<seller>-<tgl> yang
      // kodenya belum tercatat tetap omzet seller, tetapi
      // hitungannya dipisah agar tidak bertentangan.
      if (r.source === 'seller-generate' && r.recorded) {
        out.generateCount += delta;
      }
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
    reversalCount: reversalRows.length,
    reversalAmount: reversalRows.reduce(
      (a, r) => a + Math.abs(r.amount || 0), 0),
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
      + rec.recordedUnmatchedAmount - rec.matchedOutsidePeriodAmount
      - rec.reversalAmount);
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
  const groupRows = (listRows) => {
    const bySellerMap = new Map();
    const bySourceMap = new Map();
    const byProfileMap = new Map();
    for (const r of listRows) {
      const s = bySourceMap.get(r.source) || {
        source: r.source,
        label: SOURCE_LABELS[r.source] || 'Sumber belum terbaca', rows: [] };
      s.rows.push(r); bySourceMap.set(r.source, s);
      if (r.source.startsWith('seller-')) {
        // Seller tidak tercatat (agents terhapus) tetap baris tabel:
        // jumlah baris seller + bukan seller wajib = total kartu.
        const key = r.agentId || 'seller-tidak-tercatat';
        const cur = bySellerMap.get(key) || {
          agentId: r.agentId || null,
          name: r.agentName || 'Seller tidak tercatat',
          unknownSeller: !r.agentId, rows: [] };
        cur.rows.push(r); bySellerMap.set(key, cur);
      }
      const pkey = r.profile || 'Profil tidak tercatat';
      const pcur = byProfileMap.get(pkey) || { profile: pkey, rows: [] };
      pcur.rows.push(r); byProfileMap.set(pkey, pcur);
    }
    const sellerRows = [...bySellerMap.values()]
      .map(x => ({ agentId: x.agentId, name: x.name,
        unknownSeller: x.unknownSeller, ...agg(x.rows) }))
      .sort((a, b) => b.amount - a.amount || b.count - a.count);
    const sourceRows = [...bySourceMap.values()]
      .map(x => ({ source: x.source, label: x.label, ...agg(x.rows) }))
      .sort((a, b) => b.amount - a.amount || b.count - a.count);
    const unmatchedRows = summarizeUnmatchedActivations(
      listRows.filter(r => r.source === 'comment-belum-cocok'
        || r.source === 'belum-diketahui').map(r => ({
        source: r.source,
        name: r.commentName || r.agentName
          || (r.comment ? r.comment : '(comment kosong)'),
        reason: r.attributionReason || 'belum diketahui',
        ambiguous: r.ambiguous, amount: r.amount,
        amountKnown: r.amountKnown, date: r.date,
        comment: r.comment, commentBatchId: r.commentBatchId,
        batchId: r.batchId, profile: r.profile, validity: r.validity
      }))).map(g => ({
        ...g, label: SOURCE_LABELS[g.source] || 'Sumber belum terbaca',
        recordedAmount: 0, recordedCount: 0,
        activationAmount: g.amount, activationCount: g.count,
        generateCount: 0, generateActivationCount: 0,
        generateTotalCount: 0, fisikCount: 0,
        reversalAmount: 0, reversalCount: 0
      }));
    const total = agg(listRows);
    const seller = {
      amount: sellerRows.reduce((a, r) => a + r.amount, 0),
      count: sellerRows.reduce((a, r) => a + r.count, 0)
    };
    const nonSellerRows = sourceRows
      .filter(x => !x.source.startsWith('seller-'));
    const nonSeller = {
      amount: nonSellerRows.reduce((a, r) => a + r.amount, 0),
      count: nonSellerRows.reduce((a, r) => a + r.count, 0)
    };
    return {
      bySeller: sellerRows, bySource: sourceRows,
      byProfile: [...byProfileMap.values()]
        .map(x => ({ profile: x.profile, ...agg(x.rows) }))
        .sort((a, b) => b.amount - a.amount),
      unmatched: unmatchedRows,
      attribution: {
        total: { amount: total.amount, count: total.count },
        recorded: { amount: total.recordedAmount, count: total.recordedCount },
        activationUnrecorded: {
          amount: total.activationAmount, count: total.activationCount },
        reversal: { amount: total.reversalAmount, count: total.reversalCount },
        seller, nonSeller,
        unmatched: {
          amount: unmatchedRows.reduce((a, g) => a + g.amount, 0),
          count: unmatchedRows.reduce((a, g) => a + g.count, 0),
          groups: unmatchedRows.length
        },
        residual: total.amount - seller.amount - nonSeller.amount,
        residualCount: total.count - seller.count - nonSeller.count
      }
    };
  };
  const periodGroups = groupRows(rows);
  const filteredGroups = groupRows(filtered);
  const bySeller = filteredGroups.bySeller;
  const bySource = filteredGroups.bySource;
  const unmatched = filteredGroups.unmatched;
  // Layar report cukup 10 baris per halaman (Imam); pencarian q dan
  // filter tetap atas SELURUH hasil sebelum pagination, CSV/cetak
  // memakai allFilteredRows penuh.
  const pageSize = Math.max(10, Math.min(1000, Number(opts.pageSize) || 10));
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(opts.page) || 1));
  const unknownAmount = rows.filter(r => !r.amountKnown).length;
  // Metadata sumber: nama router, umur cache, cakupan owner.
  // Pemanggil (voucherOmzetService) mengisi stale/cacheAgeMs/
  // fetchedAt/ownersRequested per router; tanpa metadata itu umur
  // dinyatakan belum terbaca, bukan dikarang segar.
  const sourceRouters = list.map(r => {
    const age = r && r.cacheAgeMs !== null && r.cacheAgeMs !== undefined
      && Number.isFinite(Number(r.cacheAgeMs)) ? Number(r.cacheAgeMs) : null;
    return {
      routerId: r ? (r.routerId ?? null) : null,
      routerName: r ? (String(r.routerName || '').trim() || null) : null,
      label: sourceRouterLabelOf(r),
      ok: !!(r && r.ok),
      stale: !!(r && (r.stale || (age !== null
        && age > MIKHMON_REPORT_FRESH_MS))),
      cacheAgeMs: age,
      cacheAgeLabel: age === null ? null : formatCacheAgeLabel(age),
      fetchedAt: r && r.fetchedAt ? String(r.fetchedAt) : null,
      ownersRequested: r && Array.isArray(r.ownersRequested)
        ? r.ownersRequested : [],
      error: r && !r.ok
        ? String(r.error || 'Laporan Mikhmon belum terbaca') : null
    };
  });
  const sourceRouterLabel = sourceRouters.length
    ? sourceRouters.map(r => r.label).join(' + ')
    : 'Router Voucher belum terdeteksi (nama belum terbaca)';
  const okSourceRouters = sourceRouters.filter(r => r.ok);
  const mikhmonStale = okSourceRouters.some(r => r.stale);
  const knownAges = okSourceRouters.map(r => r.cacheAgeMs)
    .filter(a => a !== null);
  const mikhmonCacheAgeMs = knownAges.length ? Math.max(...knownAges) : null;
  const mikhmonCacheAgeLabel = mikhmonCacheAgeMs === null
    ? 'umur cache Mikhmon belum terbaca'
    : formatCacheAgeLabel(mikhmonCacheAgeMs);
  const fetchedTimes = okSourceRouters.map(r => r.fetchedAt).filter(Boolean)
    .sort();
  const mikhmonFetchedAt = fetchedTimes.length ? fetchedTimes[0] : null;
  const ownersRequested = [...new Set(sourceRouters
    .flatMap(r => r.ownersRequested)
    .map(x => String(x || '').trim().toLowerCase()).filter(Boolean))];
  const ownerCoverageLabel = mikhmonOwnerCoverageLabel(
    ownersRequested, expectedOwner);
  const nonStandardOwnerCount = [...nonStandardOwners.values()]
    .reduce((a, n) => a + n, 0);
  const nonStandardOwnerList = [...nonStandardOwners.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([owner, count]) => ({ owner, count }));
  // Alasan sebagian yang TERBUKTI (bukan dugaan): laporan tidak
  // terbaca, harga belum terbaca, cache basi, owner non-standar
  // terbaca. Cakupan owner standar saja dinyatakan terpisah di
  // ownerCoverageLabel (selalu tampil layar/cetak/CSV) agar tidak
  // jadi alarm merah permanen padahal patokan Mikhmon memang
  // owner bulan terpilih.
  const partialReasons = [];
  if (!reportAvailable) partialReasons.push('aktivasi Mikhmon belum terbaca');
  if (unknownAmount > 0) {
    partialReasons.push(`${unknownAmount} aktivasi harga belum terbaca`);
  }
  if (unparsedActivations > 0) {
    partialReasons.push(`${unparsedActivations} baris report Mikhmon belum terbaca formatnya`);
  }
  if (mikhmonStale) {
    partialReasons.push(
      `cache Mikhmon basi umur ${mikhmonCacheAgeLabel} dari ` +
      `${sourceRouterLabel}; aktivasi sesudah bacaan itu bisa belum ikut`);
  }
  if (nonStandardOwnerCount > 0) {
    partialReasons.push(
      `${nonStandardOwnerCount} aktivasi owner non-standar (` +
      nonStandardOwnerList.map(x => `${x.owner} x${x.count}`).join(', ') +
      ') ikut dihitung; owner non-standar lain di luar yang dibaca ' +
      'bisa belum ikut');
  }
  const partialLabel = partialReasons.length
    ? partialReasons.join('; ') : null;
  const filterScopeLabel = [
    `periode ${day ? `${day}/` : ''}${pad2(month)}/${year}`,
    agentId ? `seller ID ${agentId}` : 'semua seller',
    sourceFilter ? `sumber ${SOURCE_LABELS[sourceFilter] || sourceFilter}`
      : 'semua sumber',
    String(opts.q || '').trim()
      ? `Cari Kode "${String(opts.q).trim()}"` : 'tanpa Cari Kode'
  ].join(' • ');
  const reportScopeLabel =
    `Router sumber: ${sourceRouterLabel}. Filter: ${filterScopeLabel}. ` +
    `${ownerCoverageLabel} Data Mikhmon: ${mikhmonStale
      ? `cache basi umur ${mikhmonCacheAgeLabel}`
      : mikhmonCacheAgeMs === null
        ? 'umur cache belum terbaca'
        : `umur cache ${mikhmonCacheAgeLabel}`}` +
    `${mikhmonFetchedAt ? ` (dibaca ${mikhmonFetchedAt})` : ''}.`;
  return {
    year, month, day, agentId, source: sourceFilter, q: opts.q || '',
    reportAvailable,
    partial: partialReasons.length > 0,
    partialLabel,
    partialReasons,
    sourceRouters, sourceRouterLabel,
    mikhmonStale, mikhmonCacheAgeMs, mikhmonCacheAgeLabel,
    mikhmonFetchedAt,
    expectedOwner, ownersRequested, ownerCoverageLabel,
    nonStandardOwners: nonStandardOwnerList, nonStandardOwnerCount,
    filterScopeLabel, reportScopeLabel,
    // Kontrak CSV/cetak report: label sebagian + lingkup filter/
    // router/owner wajib ikut terbawa dan baris harga belum
    // terbaca amount=null/amountKnown=false (kolom Harga
    // dikosongkan penulis CSV, bukan Rp0 palsu). Rp0 eksplisit
    // dari Mikhmon tetap amount=0/amountKnown=true. csvNotice
    // selalu terisi agar CSV route yang ada (adminPortal membaca
    // csvNotice apa adanya) tidak pernah jadi berkas tanpa
    // keterangan router/filter/Cari Kode yang sama dengan layar.
    unknownAmountCount: unknownAmount,
    csvNotice: (partialLabel
      ? `BELUM LENGKAP: ${partialLabel}. Total di bawah belum ` +
        'termasuk komponen itu; harga yang belum terbaca ' +
        'dikosongkan, bukan Rp0. '
      : '') + reportScopeLabel,
    total: periodTotal,
    filteredTotal: agg(filtered),
    reconciliation: rec,
    attribution: periodGroups.attribution,
    filteredAttribution: filteredGroups.attribution,
    reversals: {
      count: reversalRows.length,
      amount: reversalRows.reduce((a, r) => a + Math.abs(r.amount || 0), 0)
    },
    bySeller: bySeller.map(r => ({
      ...r,
      loginCount: r.agentId && loginByAgent.has(Number(r.agentId))
        ? loginByAgent.get(Number(r.agentId)).loginCount : 0,
      loginFisikCount: r.agentId && loginByAgent.has(Number(r.agentId))
        ? loginByAgent.get(Number(r.agentId)).loginFisikCount : 0,
      loginGenerateCount: r.agentId && loginByAgent.has(Number(r.agentId))
        ? loginByAgent.get(Number(r.agentId)).loginGenerateCount : 0,
      loginRecordedCount: r.agentId && loginByAgent.has(Number(r.agentId))
        ? loginByAgent.get(Number(r.agentId)).loginRecordedCount : 0,
      loginUnrecordedCount: r.agentId && loginByAgent.has(Number(r.agentId))
        ? loginByAgent.get(Number(r.agentId)).loginUnrecordedCount : 0
    })),
    // Seller yang hanya login periode ini (penjualan tercatat
    // periode lalu) tetap punya baris login walau tanpa omzet
    // periode ini; loginUnmatched = aktivasi belum cocok seller.
    loginBySeller: [...loginByAgent.values()]
      .sort((a, b) => b.loginCount - a.loginCount),
    loginTotal, loginUnmatched,
    bySource, unmatched,
    byProfile: filteredGroups.byProfile,
    rows: filtered.slice((page - 1) * pageSize, page * pageSize),
    allFilteredRows: filtered,
    page, pageSize, totalPages, filteredCount: filtered.length,
    duplicatesRecorded, duplicatesReport, unparsedActivations,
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
  blocked: 'Terblokir di MikroTik — tidak siap jual',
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
 * Label pemakaian per voucher di Detail Batch (Imam 2026-12-28):
 * "Terbuat" + Terpakai "-" tidak terbaca sudah dipakai/belum.
 * Bahasa jelas: Sudah terpakai / Belum terpakai / Tidak ditemukan
 * di MikroTik. used_at terisi selalu menang atas status lama.
 */
function voucherUsageLabel(voucher) {
  const v = voucher || {};
  const key = String(v.status || '').trim().toLowerCase();
  if (v.used_at || key === 'used') return 'Sudah terpakai';
  if (key === 'missing') return 'Tidak ditemukan di MikroTik';
  if (key === 'blocked') return 'Terblokir di MikroTik — tidak siap jual';
  if (['created', 'ready', 'seen', 'unused', 'new', 'active'].includes(key)) {
    return 'Belum terpakai';
  }
  return voucherStatusLabel(key);
}

/**
 * Nama seller pemilik batch untuk daftar/detail (Imam 2026-12-28):
 * bukti terkuat created_by_agent_id -> nama agents; batch lama
 * tanpa agent id dibaca dari comment vc-<batch>-<tgl>-<seller>.
 * created_by (nama admin pembuat) BUKAN seller, tidak dipakai.
 * Tanpa bukti seller = null (tampil "Stok admin"), tidak ditebak.
 * Comment kedaluwarsa Mikhmon (voucher terpakai) tidak cocok pola
 * vc-, jadi seller batch terpakai tetap dari agent id/comment
 * voucher lain yang belum terpakai, bukan hilang.
 */
function batchSellerName(batch) {
  const b = batch || {};
  const agentName = String(b.seller_agent_name || b.agent_name || '').trim();
  if (agentName) return agentName;
  const src = parseVoucherCommentSource(b.comment || b.sample_comment || '');
  if (src && src.name &&
      (src.batchId === undefined || src.batchId === null ||
       Number(src.batchId) === Number(b.id))) {
    const name = String(src.name).trim();
    if (name && !['admin', 'ai', 'cyber', 'online']
      .includes(normSellerKey(name))
      && !/^recovery(_\d+)?$/.test(normSellerKey(name))) return name;
  }
  return null;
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

/**
 * Pagar kepemilikan Cari Kode seller. Bukti terkuat adalah batch DB:
 * created_by_agent_id (tetap berlaku walau seller terhapus dan
 * comment MikroTik sudah diganti Mikhmon jadi tanggal kedaluwarsa
 * sesudah voucher terpakai), lalu nama seller di comment generate
 * vc-<batch>-<tgl>-<seller>. Baris stok admin/tanpa pemilik hanya
 * boleh tampil bila TIDAK ada baris batch seller lain berkode sama;
 * kode ganda admin+seller lain ambigu dan tidak boleh membocorkan
 * IP/MAC/device voucher seller lain. Baris milik seller pencari
 * sendiri menang atas baris lain berkode sama.
 * @returns {{visibleRow:object|null, blockedByOtherSeller:boolean,
 *   ownCount:number, otherCount:number, unownedCount:number}}
 */
function voucherCodeOwnership(rows, agentId, agentKeys) {
  const keys = agentKeys instanceof Set ? agentKeys
    : new Set((Array.isArray(agentKeys) ? agentKeys : [])
      .map(normSellerKey).filter(Boolean));
  const me = Number(agentId) || 0;
  let own = null; let unowned = null;
  let ownCount = 0; let otherCount = 0; let unownedCount = 0;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r) continue;
    const ownerId = Number(r.created_by_agent_id || 0);
    if (ownerId > 0) {
      if (ownerId === me) { ownCount++; if (!own) own = r; }
      else otherCount++;
      continue;
    }
    const seller = batchSellerName({
      id: r.batch_id ?? r.id,
      seller_agent_name: r.seller_agent_name || r.agent_name,
      comment: r.comment || r.sample_comment
    });
    if (seller && normSellerKey(seller) !== 'admin') {
      if (keys.has(normSellerKey(seller))) {
        ownCount++; if (!own) own = r;
      } else otherCount++;
    } else {
      unownedCount++; if (!unowned) unowned = r;
    }
  }
  const blockedByOtherSeller = !own && otherCount > 0;
  return {
    visibleRow: own || (blockedByOtherSeller ? null : unowned),
    blockedByOtherSeller, ownCount, otherCount, unownedCount
  };
}

/**
 * Label jujur konflik metadata Mikhmon (on-login MikroTik) vs Paket
 * Voucher tersimpan. Harga dibandingkan nominal, validity
 * dibandingkan detiknya (7d vs 1w BUKAN konflik). Null bila salah
 * satu sumber belum terbaca atau keduanya cocok. Yang dipakai
 * jalur penjualan/generate tetap Paket Voucher; label ini hanya
 * memberi tahu sinkron Paket perlu diperiksa, tidak mengubah harga
 * diam-diam.
 */
function voucherMetadataConflict(meta) {
  const mt = meta && meta.mikrotik;
  const pkg = meta && meta.package;
  if (!mt || !pkg) return null;
  const mtPrice = Number(mt.price) || 0;
  const pkgPrice = Number(pkg.price) || 0;
  const priceConflict = mtPrice > 0 && pkgPrice > 0 && mtPrice !== pkgPrice;
  const mtSec = parseVoucherValiditySeconds(mt.validity);
  const pkgSec = parseVoucherValiditySeconds(pkg.validity);
  const validityConflict = mtSec > 0 && pkgSec > 0 && mtSec !== pkgSec;
  if (!priceConflict && !validityConflict) return null;
  const rp = (n) => 'Rp' + Number(n).toLocaleString('id-ID');
  return {
    priceConflict, validityConflict,
    label: 'Konflik Mikhmon vs Paket Voucher: Mikhmon ' +
      rp(mtPrice) + ' / ' + formatVoucherValidity(mt.validity) +
      ', Paket Voucher ' + rp(pkgPrice) + ' / ' +
      formatVoucherValidity(pkg.validity) +
      '. Validity/harga acuan yang dipakai Paket Voucher; periksa sinkron paket dari Mikhmon.'
  };
}
function voucherMetadataConflictLabel(meta) {
  const c = voucherMetadataConflict(meta);
  return c ? c.label : null;
}

/**
 * Normalisasi validity generate: majemuk MikroTik diterima
 * ('1d12h', '4w2d', '1w2d03:04:05', jam '12:00:00', kata
 * Indonesia '7 hari' -> '7d'); nol ('0', '0d', '0d0h'), kosong,
 * dan karakter suntik ditolak. Hasil normalisasi yang disimpan.
 */
function normalizeVoucherValidityInput(validity) {
  const raw = String(validity == null ? '' : validity).trim().toLowerCase();
  if (!raw) return { ok: false, error: 'Durasi voucher wajib diisi (mis. 7h, 1d, 1d12h, 4w2d).' };
  const normalized = raw
    .replace(/(\d+)\s*minggu/g, '$1w')
    .replace(/(\d+)\s*hari/g, '$1d')
    .replace(/(\d+)\s*jam/g, '$1h')
    .replace(/(\d+)\s*menit/g, '$1m')
    .replace(/(\d+)\s*detik/g, '$1s')
    .replace(/\s+/g, '');
  if (!/^(\d+[wdhms])*(\d+:\d{1,2}:\d{1,2})?$/.test(normalized) ||
      !/\d/.test(normalized)) {
    return { ok: false,
      error: `Durasi "${raw}" tidak sah. Pakai format MikroTik mis. 7h, 1d, 1d12h, 4w2d.` };
  }
  const clock = normalized.match(/(\d+):(\d{1,2}):(\d{1,2})$/);
  if (clock && (Number(clock[2]) > 59 || Number(clock[3]) > 59)) {
    return { ok: false,
      error: `Durasi "${raw}" tidak sah: menit/detik jam harus di bawah 60.` };
  }
  const seconds = parseVoucherValiditySeconds(normalized);
  if (!(seconds > 0)) {
    return { ok: false, error: 'Durasi voucher tidak boleh nol.' };
  }
  return { ok: true, validity: normalized, seconds };
}

/** Qty tertagih piutang batch: sama definisi piutang setor
 * (moneyAudit33 batchBillableQty): terpakai atau status siap;
 * missing/failed/pending yang belum terpakai TIDAK ditagih. */
function batchBillableVoucherQty(db, batch) {
  const batchId = batch && (batch.id ?? batch.batchId);
  try {
    const any = db.prepare(
      'SELECT COUNT(*) c FROM vouchers WHERE batch_id=?').get(batchId);
    if (Number(any && any.c) > 0) {
      const row = db.prepare(`SELECT COUNT(*) c FROM vouchers
        WHERE batch_id=? AND (used_at IS NOT NULL OR
          LOWER(TRIM(COALESCE(status,''))) IN
            ('created','ready','seen','unused','used'))`).get(batchId);
      return Number(row && row.c) || 0;
    }
  } catch (_) {}
  return Math.max(0, Number(batch &&
    (batch.qty_created ?? batch.qty_total ?? 0)) || 0);
}

/**
 * Piutang baru sesudah setor lunas. Batch physical_settled yang
 * vouchernya jadi belakangan (buat ulang failed berhasil, missing
 * sembuh saat sinkron/Cari Kode, atau baru terbukti terpakai)
 * menimbulkan piutang sebesar qty tertagih × harga batch dikurangi
 * yang sudah disetor. Bila masih ada sisa, batch dibuka lagi jadi
 * physical_unsettled + catatan, sehingga daftar piutang/setor
 * berikutnya menagih sisa itu saja (tidak dobel: piutang dihitung
 * dari qty tertagih − total setor). Missing/failed yang tetap
 * belum jadi tidak ditagih. Idempoten: panggilan ulang saat sudah
 * physical_unsettled tidak mengubah apa pun.
 */
function reopenSettledBatchReceivable(db, batchId) {
  const none = { reopened: false, amountDue: 0 };
  if (!db || !(Number(batchId) > 0)) return none;
  let batch;
  try {
    batch = db.prepare(
      'SELECT * FROM voucher_batches WHERE id=?').get(Number(batchId));
  } catch (_) { return none; }
  if (!batch) return none;
  if (String(batch.settlement_status || '').trim().toLowerCase()
      !== 'physical_settled') return none;
  // Piutang seller hanya untuk batch atas nama seller; stok admin
  // yang berstatus settled lama bukan piutang siapa pun.
  if (!(Number(batch.created_by_agent_id) > 0)) return none;
  // Snapshot harga batch lama > 0 utuh apa adanya (tidak diubah
  // paksa custom/master baru). Snapshot kosong/Rp0: fallback
  // harga beli custom seller bila ada, selain itu Harga Utama.
  const resolved = require('./sellerBuyPrice')
    .physicalReceivableUnitPrice(db, batch);
  const unitPrice = resolved.unitPrice;
  if (!(unitPrice > 0)) return none;
  const billableQty = batchBillableVoucherQty(db, batch);
  let settledAmount = Number(batch.settled_amount) || 0;
  try {
    const row = db.prepare(
      'SELECT COALESCE(SUM(amount),0) t FROM batch_settlements WHERE batch_id=?')
      .get(Number(batchId));
    settledAmount = Math.max(settledAmount, Number(row && row.t) || 0);
  } catch (_) {}
  const amountDue = billableQty * unitPrice - settledAmount;
  if (!(amountDue > 0)) {
    return { reopened: false, amountDue: 0, billableQty,
      unitPrice, unitPriceSource: resolved.source, settledAmount };
  }
  const sourceLabel = resolved.source === 'khusus'
    ? ' (harga beli khusus seller; snapshot batch kosong)'
    : (resolved.source === 'utama' || resolved.source === 'utama-ambigu'
      ? ' (Harga Utama; snapshot batch kosong)' : '');
  const note = '[piutang baru] Voucher jadi belakangan sesudah setor ' +
    'lunas: qty tertagih ' + billableQty + ' x Rp' +
    unitPrice.toLocaleString('id-ID') + sourceLabel + ' - sudah setor Rp' +
    settledAmount.toLocaleString('id-ID') + ' = piutang Rp' +
    amountDue.toLocaleString('id-ID') + '.';
  let hasNoteCol = false;
  try {
    hasNoteCol = db.prepare(
      "PRAGMA table_info(voucher_batches)").all()
      .some(c => c.name === 'settlement_note');
  } catch (_) {}
  const upd = hasNoteCol
    ? db.prepare(`UPDATE voucher_batches
        SET settlement_status='physical_unsettled',
          settlement_note=TRIM(COALESCE(settlement_note,'') || ' ' || ?)
        WHERE id=? AND LOWER(TRIM(COALESCE(settlement_status,'')))
          ='physical_settled'`).run(note, Number(batchId))
    : db.prepare(`UPDATE voucher_batches
        SET settlement_status='physical_unsettled'
        WHERE id=? AND LOWER(TRIM(COALESCE(settlement_status,'')))
          ='physical_settled'`).run(Number(batchId));
  if (!upd || upd.changes !== 1) return none;
  return { reopened: true, amountDue, billableQty, unitPrice,
    unitPriceSource: resolved.source, settledAmount, note };
}

module.exports = {
  LEGACY_ROUTER_LABEL,
  legacyRouterComment,
  voucherCodeOwnership,
  voucherMetadataConflict,
  voucherMetadataConflictLabel,
  normalizeVoucherValidityInput,
  batchBillableVoucherQty,
  reopenSettledBatchReceivable,
  parseReportDate,
  parseMikhmonReportScript,
  profileEvidence,
  summarizeHotspotStock,
  sellerStockFromCommentGroups,
  resolveCommentSeller,
  recordedVoucherSales,
  recordedVoucherCodes,
  recordedVoucherSalesDetailed,
  pairActivationsToRecorded,
  refundedVoucherSalesDetailed,
  mergeVoucherOmzet,
  buildVoucherSalesReport,
  parseVoucherCommentSource,
  buildMikhmonVoucherComment,
  summarizeUnmatchedActivations,
  reversalVoucherSalesDetailed,
  normSellerKey,
  classifyActivation,
  sellerAttribution,
  reconcilePackageStock,
  voucherStatusLabel,
  voucherUsageLabel,
  batchSellerName,
  voucherBatchStatusLabel,
  normalizePrintPhone,
  pickPrintPhone,
  ownerForMonth,
  jakartaParts,
  shiftDay,
  formatCacheAgeLabel,
  sourceRouterLabelOf,
  mikhmonOwnerCoverageLabel,
  MIKHMON_REPORT_FRESH_MS
};
