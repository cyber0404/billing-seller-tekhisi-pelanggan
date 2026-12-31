'use strict';
/**
 * Audit33 kelompok UANG — pagar tambahan di atas moneyAudit32Service.
 * Semua fungsi DB menerima db eksplisit agar teruji fixture lokal.
 * Prinsip sama: ambigu = review, tidak kredit tebakan, sekali saja.
 */
const core = require('./moneyAudit32Service');
const { strictMoney, moneyError, tableExists, hasCol } = core;
const moneyStatus42 = require('../utils/moneyStatus');

const GATEWAY_NAMES = ['tripay', 'midtrans', 'xendit', 'duitku'];

/** Klasifikasi topup pending: manual (boleh approve admin) vs gateway. */
function classifyTopupLane(row) {
  if (!row) return { lane: 'unknown', approvable: false, reason: 'data tidak ditemukan' };
  const gw = String(row.payment_gateway || '').trim().toLowerCase();
  let payload = {};
  try { payload = typeof row.payment_payload === 'string' ? JSON.parse(row.payment_payload || '{}') : (row.payment_payload || {}); } catch (_) {}
  const proofStatus = String(row.proof_status || '').trim().toLowerCase();
  const hasProof = Boolean(String(row.proof_url || '').trim()) &&
    ['pending', 'submitted'].includes(proofStatus || 'submitted');
  if (GATEWAY_NAMES.includes(gw)) {
    // Bukti submitted pada order gateway tetap tidak approve saldo:
    // kredit gateway hanya callback sah; bukti = review terpisah.
    return { lane: 'gateway', gateway: gw, approvable: false,
      reason: 'Menunggu callback gateway; tidak bisa approve manual (saldo gratis bila belum bayar).' };
  }
  if (gw === 'manual' || payload.manual_verification === true ||
      payload.verification === 'manual_admin' || hasProof) {
    return { lane: 'manual', gateway: gw || 'manual', approvable: true,
      reason: hasProof ? 'Bukti bayar submitted, verifikasi manual admin.' : 'Jalur manual/QRIS statis, verifikasi admin.' };
  }
  if (!gw && !row.payment_order_id) {
    // Baris lama tanpa gateway/order: pengajuan manual awal.
    return { lane: 'manual', gateway: '', approvable: true, reason: 'Pengajuan manual tanpa order gateway.' };
  }
  return { lane: 'unknown', gateway: gw, approvable: false,
    reason: 'Jalur pembayaran belum terbaca; approve ditahan review admin.' };
}

/** Basis bayar-dulu satu pintu: tunggakan s.d. bulan depan. */
function dueInvoices(invoices, now = new Date()) {
  const curIdx = now.getFullYear() * 12 + (now.getMonth() + 1) + 1;
  return (invoices || []).filter((inv) => {
    const idx = Number(inv.period_year) * 12 + Number(inv.period_month);
    return Number.isFinite(idx) && idx <= curIdx &&
      String(inv.status || 'unpaid').trim().toLowerCase() === 'unpaid' &&
      Number.isSafeInteger(Number(inv.amount)) && Number(inv.amount) > 0;
  });
}
const MONTHS_ID = ['', 'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
  'Agustus', 'September', 'Oktober', 'November', 'Desember'];
function periodLabel(m, y) { return `${MONTHS_ID[Number(m)] || m} ${y}`; }
function dueSummaryForCustomer(customer, invoices, now = new Date()) {
  const due = dueInvoices(invoices, now)
    .filter((i) => Number(i.customer_id) === Number(customer.id))
    .sort((a, b) => (a.period_year * 12 + a.period_month) - (b.period_year * 12 + b.period_month));
  const total = due.reduce((s, i) => s + Number(i.amount), 0);
  return {
    customerId: Number(customer.id), name: customer.name || '',
    invoices: due, total,
    periodText: due.map((i) => periodLabel(i.period_month, i.period_year)).join(', '),
    breakdownText: due.map((i) =>
      `• ${periodLabel(i.period_month, i.period_year)}: Rp ${Number(i.amount).toLocaleString('id-ID')}`).join('\n'),
  };
}

/**
 * Ringkasan BC28: tagihan BULAN DEPAN campaign + tunggakan
 * sebelumnya, bukan hanya periode <= bulan berjalan. Campaign
 * Des 2026 memuat tunggakan s.d. Des + tagihan Januari 2027;
 * Februari 2027 (dua bulan depan) TIDAK ikut. Campaign dikejar
 * Januari (server mati lewat 1 Jan) tetap basis yang sama.
 * Nominal invoice tidak diubah, hanya dipilih.
 */
function broadcastSummaryForCustomer(customer, invoices, campaign = {}) {
  const cy = Number(campaign.year);
  const cm = Number(campaign.month);
  if (!Number.isSafeInteger(cy) || !Number.isSafeInteger(cm) ||
      cm < 1 || cm > 12) {
    return { customerId: Number(customer && customer.id), name: (customer && customer.name) || '',
      invoices: [], total: 0, periodText: '', breakdownText: '' };
  }
  const maxIdx = cy * 12 + cm + 1; // bulan depan campaign
  const due = (invoices || []).filter((inv) => {
    const idx = Number(inv.period_year) * 12 + Number(inv.period_month);
    return Number(inv.customer_id) === Number(customer.id) &&
      Number.isFinite(idx) && idx <= maxIdx &&
      String(inv.status || 'unpaid').trim().toLowerCase() === 'unpaid' &&
      Number.isSafeInteger(Number(inv.amount)) && Number(inv.amount) > 0;
  }).sort((a, b) => (a.period_year * 12 + a.period_month) -
    (b.period_year * 12 + b.period_month));
  const total = due.reduce((s, i) => s + Number(i.amount), 0);
  return {
    customerId: Number(customer.id), name: customer.name || '',
    invoices: due, total,
    periodText: due.map((i) => periodLabel(i.period_month, i.period_year)).join(', '),
    breakdownText: due.map((i) =>
      `• ${periodLabel(i.period_month, i.period_year)}: Rp ${Number(i.amount).toLocaleString('id-ID')}`).join('\n'),
  };
}

/**
 * Kelompokkan penerima broadcast per nomor ternormalisasi.
 * Semua ejaan nomor sama jadi satu: 0812… = +62 812… = 62812…
 * = 812… = +62 0812… -> 62812… (dedupe BC tidak bocor ejaan).
 */
function normalizePhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('620')) d = '62' + d.slice(3);
  else if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}
function groupRecipientsByPhone(customers) {
  const map = new Map();
  for (const c of customers || []) {
    const phone = normalizePhone(c.phone);
    if (phone.length < 10) continue;
    if (!map.has(phone)) map.set(phone, { phone, customers: [] });
    map.get(phone).customers.push(c);
  }
  return [...map.values()].map((g) => ({
    ...g,
    names: [...new Set(g.customers.map((c) => String(c.name || '').trim()).filter(Boolean))],
    // Sapaan nama hanya tepat satu pelanggan; >1 cukup "Kak".
    greetingName: g.customers.length === 1 ? String(g.customers[0].name || '') : '',
  }));
}

/**
 * Render template Voucher Pembeli tersimpan dengan variabel lengkap.
 * renderFn = whatsappService.renderCustomerTemplateMessage (produksi)
 * atau fungsi template mentah (tes). Fakta kritis (kode/pass/paket/
 * harga/masa aktif) ditambah kembali bila editan template menghapusnya.
 */
function renderVoucherBuyerMessage({ renderFn, template, nama = '', paket = '', masaAktif = '',
  expiry = '', kode = '', password = '', harga = '', rincian = '' } = {}) {
  // Caption pembeli bahasa manusia: '7h'/'7 jam (7h)' -> '7 Jam'
  // di semua jalur (seller APK/web, publik, admin kirim ulang).
  const masa = require('../utils/voucherWaImage')
    .humanValidityLabel(masaAktif || expiry || '');
  const vars = {
    nama, sapaan: '', paket, masa_aktif: masa, expiry: masa,
    kode, user: kode, username: kode, password, pass: password,
    harga, rincian,
  };
  let out;
  if (typeof renderFn === 'function') {
    out = renderFn('whatsapp_voucher_message', vars);
  } else {
    out = String(template || '{{sapaan}}\n\n🎫 *VOUCHER HOTSPOT INTERNET*\n📦 *Paket:* {{paket}}\n' +
      '⏱️ *Masa Aktif:* {{masa_aktif}}\n👤 *Username:* `{{kode}}`\n🔑 *Password:* `{{password}}`\n💰 *Harga:* {{harga}}');
    const sapaan = nama ? `Halo Kak ${nama},` : 'Halo Kak,';
    out = out.replace(/\{\{sapaan\}\}|\{sapaan\}/gi, sapaan);
    for (const [k, v] of Object.entries(vars)) {
      if (k === 'sapaan') continue;
      out = out.split(`{{${k}}}`).join(String(v ?? '')).split(`{${k}}`).join(String(v ?? ''));
    }
  }
  out = String(out || '').trim();
  // Imam 31 Des: username=password sama -> satu Kode Voucher saja.
  out = require('../utils/voucherWaImage')
    .collapseSameCredentialText(out, kode, password);
  const critical = [];
  const sameCred = kode && (!password || String(password) === String(kode));
  if (kode && !out.includes(String(kode))) critical.push(sameCred
    ? `🎫 *Kode Voucher:* \`${kode}\`` : `👤 *Username:* \`${kode}\``);
  if (password && !sameCred && !out.includes(String(password))) critical.push(`🔑 *Password:* \`${password}\``);
  if (paket && !out.includes(String(paket))) critical.push(`📦 *Paket:* ${paket}`);
  if (harga && !out.includes(String(harga).replace(/^Rp\s*/i, ''))) critical.push(`💰 *Harga:* ${harga}`);
  if (masa && !out.includes(String(masa))) critical.push(`⏱️ *Masa Aktif:* ${masa}`);
  if (critical.length) out += '\n\n' + critical.join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** S1: klaim pembuatan link per entity+gateway+method sebelum gateway. */
function claimPaymentLinkCreation(dbIn, { entityType, entityId, gateway, method, ttlMs = 120000, nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  // Audit34 S18: satu klaim aktif per tagihan LINTAS metode.
  const key = [entityType, entityId].join(':');
  let out = null;
  const run = () => {
    const row = db.prepare('SELECT * FROM payment_link_claims WHERE claim_key=?').get(key);
    if (row && Number(row.expires_at_ms) > nowMs && row.status === 'claimed') {
      out = { claimed: false, key, reason: 'Link pembayaran sedang dibuat untuk tagihan ini; tunggu sebentar lalu coba lagi (tidak dibuat dobel).' };
      return;
    }
    db.prepare(`INSERT INTO payment_link_claims (claim_key, entity_type, entity_id, gateway, method, status, expires_at_ms, updated_at)
      VALUES (?,?,?,?,?,'claimed',?,(NOW_LOCAL()))
      ON CONFLICT(claim_key) DO UPDATE SET status='claimed', expires_at_ms=excluded.expires_at_ms, updated_at=(NOW_LOCAL())`)
      .run(key, String(entityType || ''), String(entityId ?? ''), String(gateway || ''),
        String(method || ''), nowMs + ttlMs);
    out = { claimed: true, key };
  };
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  return out;
}
function releasePaymentLinkClaim(dbIn, key, provenNoEffect) {
  if (provenNoEffect !== true) return { changes: 0, held: true };
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  const r = db.prepare(`UPDATE payment_link_claims SET status='released', expires_at_ms=0
    WHERE claim_key=? AND status='claimed'`).run(String(key || ''));
  return { changes: r.changes };
}
function completePaymentLinkClaim(dbIn, key) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  const r = db.prepare(`UPDATE payment_link_claims SET status='done', expires_at_ms=0
    WHERE claim_key=? AND status='claimed'`).run(String(key || ''));
  return { changes: r.changes };
}

/**
 * S2: fingerprint e-wallet hanya dikonsumsi sesudah TERKREDIT,
 * dengan jendela anti-redelivery. Ambigu/no-candidate tidak
 * mengonsumsi: kirim ulang sesudah data diperbaiki diproses lagi.
 * Teks identik sah sesudah jendela boleh diproses (candidate baru).
 */
const EWALLET_CREDIT_WINDOW_MS = 10 * 60 * 1000;
function ewalletFingerprintState(dbIn, fingerprintValue, { nowMs = Date.now(), windowMs = EWALLET_CREDIT_WINDOW_MS } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  const key = 'ewallet-credited:' + String(fingerprintValue || '');
  const row = db.prepare('SELECT * FROM money_dedupe_events WHERE dedupe_key=?').get(key);
  if (!row) return { duplicate: false, key };
  let creditedAtMs = 0;
  try { creditedAtMs = Number(JSON.parse(row.result_json || '{}').creditedAtMs || 0); } catch (_) {}
  if (creditedAtMs && nowMs - creditedAtMs < windowMs) return { duplicate: true, key, creditedAtMs };
  return { duplicate: false, key, expiredWindow: true };
}
function markEwalletCredited(dbIn, fingerprintValue, { nowMs = Date.now(), entityType = '', entityId = '' } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  const key = 'ewallet-credited:' + String(fingerprintValue || '');
  db.prepare(`INSERT INTO money_dedupe_events (dedupe_key, kind, entity_type, entity_id, result_json)
    VALUES (?,'ewallet_credited',?,?,?)
    ON CONFLICT(dedupe_key) DO UPDATE SET entity_type=excluded.entity_type,
      entity_id=excluded.entity_id, result_json=excluded.result_json`)
    .run(key, String(entityType || ''), String(entityId ?? ''),
      JSON.stringify({ creditedAtMs: nowMs }));
  return { key };
}

/** S6: kunci secret gateway/webhook wajib konfirmasi + audit nama saja. */
const SECRET_CONFIRM_KEYS = [
  'tripay_api_key', 'tripay_private_key', 'midtrans_server_key',
  'xendit_api_key', 'xendit_callback_token', 'duitku_api_key',
  'fonnte_webhook_secret', 'meta_app_secret', 'meta_verify_token',
  'meta_access_token', 'fonnte_token', 'webhook_secret',
  'digiflazz_webhook_secret',
];
function changedSecretKeys(newSettings, getCurrent) {
  return SECRET_CONFIRM_KEYS.filter((k) =>
    newSettings && newSettings[k] !== undefined &&
    String(newSettings[k]) !== String(getCurrent(k) ?? ''));
}


/** Total sudah disetor batch: ledger batch_settlements modern,
 *  atau settled_amount legacy (batch lama disetor sebelum ledger
 *  ada). Keduanya kumulatif untuk uang yang sama, jadi ambil yang
 *  terbesar — menjumlahkan/mengabaikan legacy menagih dobel. */
function batchSettledTotal(db, batch) {
  let ledger = 0;
  try { ledger = Number(db.prepare(
    'SELECT COALESCE(SUM(amount),0) t FROM batch_settlements WHERE batch_id=?')
    .get(batch.id ?? batch.batchId).t) || 0; } catch (_) {}
  const legacy = strictMoney(batch.settled_amount, { min: 0 }) || 0;
  return Math.max(ledger, legacy);
}
function batchBillableQty(db, batch) {
  try {
    if (tableExists(db, 'vouchers')) {
      const row = db.prepare(`SELECT COUNT(*) c, COUNT(*) total FROM vouchers
        WHERE batch_id=? AND (used_at IS NOT NULL OR
          LOWER(TRIM(COALESCE(status,''))) IN ('created','ready','seen','unused','used'))`)
        .get(batch.id ?? batch.batchId);
      const any = db.prepare('SELECT COUNT(*) c FROM vouchers WHERE batch_id=?')
        .get(batch.id ?? batch.batchId);
      if (Number(any.c) > 0) return Number(row.c) || 0;
    }
  } catch (_) {}
  return Math.max(0, Number(batch.qty_created ?? batch.qtyCreated ?? batch.qty_total ?? batch.qtyTotal ?? 0) || 0);
}

/** S5: piutang batch fisik belum setor + aksi setor tercatat audit. */
function batchReceivables(dbIn) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  if (!tableExists(db, 'voucher_batches')) return { rows: [], totalAmount: 0, totalCount: 0 };
  try {
    const settledIds = db.prepare(`SELECT id FROM voucher_batches
      WHERE LOWER(TRIM(COALESCE(settlement_status,'')))='physical_settled'`).all();
    const reopen = require('../utils/voucherSourceSummary').reopenSettledBatchReceivable;
    for (const r of settledIds) { try { reopen(db, r.id); } catch (_) {} }
  } catch (_) {}
  const hasAgent = tableExists(db, 'agents');
  const unitCostExpr = hasCol(db, 'voucher_batches', 'unit_cost')
    ? 'b.unit_cost AS unitCost' : 'NULL AS unitCost';
  const rows = db.prepare(`
    SELECT b.id AS batchId, b.profile_name AS profileName, b.price, b.router_id AS routerId,
      b.qty_total AS qtyTotal, b.qty_created AS qtyCreated, b.qty_failed AS qtyFailed,
      b.created_by_agent_id AS agentId, b.settlement_status AS settlementStatus,
      b.settled_amount AS settled_amount,
      b.created_at AS createdAt, ${unitCostExpr}
      ${hasAgent ? ', a.name AS agentName, a.username AS agentUsername' : ", '' AS agentName, '' AS agentUsername"}
    FROM voucher_batches b
    ${hasAgent ? 'LEFT JOIN agents a ON a.id=b.created_by_agent_id' : ''}
    WHERE LOWER(TRIM(COALESCE(b.settlement_status,'')))='physical_unsettled'
    ORDER BY b.id DESC LIMIT 500`).all().map((r) => {
    const qty = batchBillableQty(db, r);
    const price = require('../utils/sellerBuyPrice')
      .physicalReceivableUnitPrice(db, r).unitPrice;
    const settledRow = batchSettledTotal(db, r);
    return { ...r, qty, unitPrice: price, settledAmount: settledRow,
      amountDue: Math.max(0, qty * price - settledRow) };
  });
  let totalCount = rows.length;
  let totalAmount = rows.reduce((s, r) => s + r.amountDue, 0);
  try {
    // Audit34 S21: total piutang SEMUA baris, bukan 500 pertama.
    const aggRows = db.prepare(`SELECT id, price, router_id, profile_name,
      created_by_agent_id, qty_created, qty_total, status, settled_amount
      ${hasCol(db, 'voucher_batches', 'unit_cost') ? ', unit_cost' : ''}
      FROM voucher_batches WHERE LOWER(TRIM(COALESCE(settlement_status,'')))='physical_unsettled'`).all();
    totalCount = aggRows.length;
    totalAmount = aggRows.reduce((sum, b) => sum + Math.max(0,
      batchBillableQty(db, b) * require('../utils/sellerBuyPrice')
        .physicalReceivableUnitPrice(db, b).unitPrice
      - batchSettledTotal(db, b)), 0);
  } catch (_) {}
  return { rows, totalAmount, totalCount };
}
function settleBatch(dbIn, { batchId, actor, amount, note, idempotencyKey, method } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  try { require('./moneyAudit34Service').assertNotMaintenance(db, 'setor batch'); } catch (e) { throw e; }
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  const idemKey35 = String(idempotencyKey || '').trim().slice(0, 160);
  const bid = require('../utils/moneyStatus').strictPositiveId44(batchId) ?? 0; // Audit44 #7
  const actorName = String(actor?.name || actor || '').trim();
  if (!Number.isSafeInteger(bid) || bid <= 0) throw moneyError('ID batch tidak valid.', 400);
  if (!actorName) throw moneyError('Pelaku setor wajib tercatat.', 400);
  // Audit37 #1: metode setor dari dialog UI (tunai/transfer/
  // qris). Kosong = panggilan lama; isi tak dikenal ditolak.
  const method37 = String(method || '').trim().toLowerCase();
  if (method37 && !['tunai', 'transfer', 'qris'].includes(method37))
    throw moneyError('Metode setor wajib tunai/transfer/qris.', 400);
  let out = null;
  const run = () => {
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id=?').get(bid);
    if (!batch) throw moneyError('Batch tidak ditemukan.', 404);
    // Audit35 T6: retry dialog yang sama (kunci+fingerprint sama)
    // mengembalikan hasil lama tanpa ledger baru; kunci sama isi
    // beda ditolak. Setor parsial berikutnya = kunci dialog baru.
    if (idemKey35 && tableExists(db, 'batch_settlements') &&
        hasCol(db, 'batch_settlements', 'idempotency_key')) {
      const prev = db.prepare(
        'SELECT * FROM batch_settlements WHERE idempotency_key=?').get(idemKey35);
      if (prev) {
        const amtPrev = amount === undefined || amount === null || amount === ''
          ? Number(prev.amount) : strictMoney(amount, { min: 0 });
        const fpPrev = core.fingerprint([bid, amtPrev, actorName, method37]);
        // Catatan lama (sebelum metode tercatat) fingerprintnya
        // tanpa metode: retry dialog lama tetap duplicate,
        // bukan 409, selama nominal/pelaku sama.
        const fpPrevLegacy = core.fingerprint([bid, amtPrev, actorName]);
        const prevFp = String(prev.fingerprint || '');
        if (prevFp && prevFp !== fpPrev &&
            !(prevFp === fpPrevLegacy && !String(prev.method || '')))
          throw moneyError('Kunci setor yang sama dipakai dengan isi berbeda; muat ulang dialog setor.', 409);
        out = { changes: 0, duplicate: true, batchId: bid,
          amount: Number(prev.amount), method: String(prev.method || method37),
          settlementId: Number(prev.id),
          message: 'Setor ini sudah tercatat sebelumnya (retry dialog sama); tidak dicatat dobel.' };
        return;
      }
    }
    if (moneyStatus42.normalizeMoneyToken(batch.settlement_status) !== 'physical_unsettled') {
      const e = moneyError(`Batch sudah berstatus ${batch.settlement_status || '-'}; setor tidak dicatat ulang.`, 409);
      e.alreadyDecided = true; throw e;
    }
    if (String(batch.status || '').trim().toLowerCase() === 'creating') {
      throw moneyError('Batch masih dibuat; setor ditahan sampai pembuatan selesai agar sisa voucher tidak bebas piutang.', 409);
    }
    const qty = batchBillableQty(db, batch);
    const dueTotal = qty * require('../utils/sellerBuyPrice')
      .physicalReceivableUnitPrice(db, batch).unitPrice;
    const alreadySettled = batchSettledTotal(db, batch);
    const due = Math.max(0, dueTotal - alreadySettled);
    const amt = amount === undefined || amount === null || amount === '' ? due : strictMoney(amount, { min: 0 });
    if (amt === null) throw moneyError('Nominal setor tidak valid.', 400);
    // Audit34 S21: nol tidak langsung settled; kurang = sebagian
    // (piutang sisa tetap), lebih = selisih tercatat + review.
    if (amt === 0 && due > 0) throw moneyError('Nominal setor Rp0 tidak melunasi piutang batch; isi nominal setor sebenarnya.', 400);
    const difference = amt - due;
    const fullySettled = amt >= due;
    try { require('./moneyAudit34Service').ensureSchema34(db); } catch (_) {}
    const hasDiffCol = hasCol(db, 'voucher_batches', 'settlement_difference');
    const upd = fullySettled
      ? db.prepare(`UPDATE voucher_batches SET settlement_status='physical_settled',
          settled_at=(NOW_LOCAL()), settled_by=?, settled_amount=?, settlement_note=?
          ${hasDiffCol ? ', settlement_difference=?' : ''}
          WHERE id=? AND LOWER(TRIM(COALESCE(settlement_status,'')))='physical_unsettled'`)
          .run(...(hasDiffCol
            ? [actorName, alreadySettled + amt, String(note || '').slice(0, 500), difference, bid]
            : [actorName, alreadySettled + amt, String(note || '').slice(0, 500), bid]))
      : db.prepare(`UPDATE voucher_batches SET settled_by=?, settled_amount=?, settlement_note=?
          ${hasDiffCol ? ', settlement_difference=?' : ''}
          WHERE id=? AND LOWER(TRIM(COALESCE(settlement_status,'')))='physical_unsettled'`)
          .run(...(hasDiffCol
            ? [actorName, alreadySettled + amt, String(note || '').slice(0, 500), difference, bid]
            : [actorName, alreadySettled + amt, String(note || '').slice(0, 500), bid]));
    if (upd.changes !== 1) throw moneyError('Batch berubah saat disetor; muat ulang.', 409);
    const hasIdemCols = hasCol(db, 'batch_settlements', 'idempotency_key') &&
      hasCol(db, 'batch_settlements', 'fingerprint');
    const fp35 = core.fingerprint([bid, amt, actorName, method37]);
    const hasMethodCol = hasCol(db, 'batch_settlements', 'method');
    const ins = hasIdemCols
      ? db.prepare(`INSERT INTO batch_settlements (batch_id, agent_id, amount, actor, note, dedupe_key, idempotency_key, fingerprint${hasMethodCol ? ', method' : ''})
          VALUES (?,?,?,?,?,?,?,?${hasMethodCol ? ',?' : ''})`).run(bid, batch.created_by_agent_id || null, amt, actorName,
          String(note || '').slice(0, 500),
          idemKey35 ? 'batch-settle-idem:' + idemKey35
            : 'batch-settle:' + bid + ':' + (alreadySettled + amt) + ':' + amt,
          idemKey35, fp35, ...(hasMethodCol ? [method37] : []))
      : db.prepare(`INSERT INTO batch_settlements (batch_id, agent_id, amount, actor, note, dedupe_key)
          VALUES (?,?,?,?,?,?)`).run(bid, batch.created_by_agent_id || null, amt, actorName,
          String(note || '').slice(0, 500),
          'batch-settle:' + bid + ':' + (alreadySettled + amt) + ':' + amt);
    // Ledger kas riil setor batch (Audit34 T11/S21).
    try { require('./moneyAudit34Service').recordCashLedger(db, {
      kind: 'batch_settlement', amount: amt, entityType: 'voucher_batch',
      entityId: bid, dedupeKey: 'cash:batch-settle:' + Number(ins.lastInsertRowid),
      note: 'Setor batch voucher fisik oleh ' + actorName }); } catch (_) {}
    if (difference !== 0) {
      try { core.queueReview(db, { kind: 'batch_settlement_difference',
        entityType: 'voucher_batch', entityId: bid, amount: Math.abs(difference),
        reason: difference < 0
          ? 'Setor batch kurang Rp ' + Math.abs(difference).toLocaleString('id-ID') + ' dari piutang; sisa tetap piutang.'
          : 'Setor batch lebih Rp ' + difference.toLocaleString('id-ID') + ' dari piutang; selisih tercatat, periksa.',
        dedupeKey: 'batch-settle-diff:' + bid + ':' + (alreadySettled + amt) }); } catch (_) {}
    }
    try {
      const r = require('./auditTrailService').logAuditTrail({
        action: 'BATCH_PHYSICAL_SETTLED', entity_type: 'voucher_batch', entity_id: String(bid),
        actor_type: actor?.type || 'admin', actor_name: actorName,
        details: { amount: amt, amountDue: due, method: method37, agentId: batch.created_by_agent_id || null, note: String(note || '') } });
      if (r === false) throw new Error('audit gagal');
    } catch (e) { if (e.message === 'audit gagal') throw e; }
    out = { changes: 1, batchId: bid, amount: amt, method: method37, amountDue: due, difference,
      fullySettled, remainingDue: Math.max(0, due - amt), settlementId: Number(ins.lastInsertRowid) };
  };
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  return out;
}

/** R4: pelunasan hutang tercatat + offset topup berikutnya. */
function settleDebt(dbIn, { debtId, actor, note, amount, method, forgiven, idempotencyKey } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  require('./moneyAudit34Service').assertNotMaintenance(db, 'pelunasan hutang');
  // Audit35 T6: jalur baru wajib nominal+metode (route menegakkan);
  // panggilan lama tanpa nominal tetap untuk kompatibilitas tes lama.
  if (amount !== undefined || method !== undefined)
    return require('./moneyAudit35Service').settleDebt35(db,
      { debtId, actor, note, amount, method, forgiven, idempotencyKey });
  const did = moneyStatus42.strictPositiveId44(debtId) ?? 0; // ID ketat jalur uang
  const actorName = String(actor?.name || actor || '').trim();
  if (!Number.isSafeInteger(did) || did <= 0) throw moneyError('ID hutang tidak valid.', 400);
  if (!actorName) throw moneyError('Pelaku pelunasan wajib tercatat.', 400);
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  let out = null;
  const run = () => {
    const debt = db.prepare('SELECT * FROM money_debts WHERE id=?').get(did);
    if (!debt) throw moneyError('Hutang tidak ditemukan.', 404);
    // Audit38 #5 (kelas sama): pelunasan penuh jalur lama juga
    // menaikkan settled_amount kumulatif, bukan meninggalkannya.
    const prevSettled38 = strictMoney(debt.settled_amount, { min: 0 }) || 0;
    const owed38 = strictMoney(debt.amount, { min: 0 }) || 0;
    const hasSettledCol38 = hasCol(db, 'money_debts', 'settled_amount');
    const upd = hasSettledCol38
      ? db.prepare(`UPDATE money_debts SET status='settled', settled_at=(NOW_LOCAL()),
          settled_by=?, settlement_note=?, settled_amount=?
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open'`)
          .run(actorName, String(note || '').slice(0, 500),
            prevSettled38 + owed38, did)
      : db.prepare(`UPDATE money_debts SET status='settled', settled_at=(NOW_LOCAL()),
          settled_by=?, settlement_note=? WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open'`)
          .run(actorName, String(note || '').slice(0, 500), did);
    if (upd.changes !== 1) {
      const e = moneyError(`Hutang sudah berstatus ${debt.status}; tidak dilunasi ulang.`, 409);
      e.alreadyDecided = true; throw e;
    }
    try {
      const r = require('./auditTrailService').logAuditTrail({
        action: 'MONEY_DEBT_SETTLED', entity_type: 'money_debt', entity_id: String(did),
        actor_type: actor?.type || 'admin', actor_name: actorName,
        details: { amount: debt.amount, ownerType: moneyStatus42.normalizeOwnerType(debt.owner_type) || debt.owner_type, ownerTypeRaw: debt.owner_type, ownerId: debt.owner_id, note: String(note || '') } });
      if (r === false) throw new Error('audit gagal');
    } catch (e) { if (e.message === 'audit gagal') throw e; }
    out = { changes: 1, debtId: did, amount: Number(debt.amount) };
  };
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  return out;
}
/**
 * Offset hutang open pemilik dari kredit topup yang akan masuk:
 * potong min(hutang, kredit), hutang lunas/berkurang tercatat.
 * Dipanggil DI DALAM transaksi kredit pemanggil. Return sisa kredit.
 */
function offsetOpenDebts(dbIn, { ownerType, ownerId, creditAmount, actorName = 'Sistem' } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  // Audit38 #5: kolom settled_amount/forgiven_amount/method
  // (Audit35) dipastikan ada sebelum offset menulisnya.
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  let remaining = strictMoney(creditAmount, { min: 0 });
  if (remaining === null) throw moneyError('Nominal kredit offset tidak valid.', 400);
  const ownerType42 = moneyStatus42.normalizeOwnerType(ownerType);
  if (!ownerType42) throw moneyError('Tipe pemilik hutang tidak dikenal; offset ditolak.', 400);
  const ownerIdStrict = moneyStatus42.strictPositiveId44(ownerId);
  if (ownerIdStrict === null) throw moneyError('ID pemilik hutang tidak valid.', 400);
  ownerId = ownerIdStrict;
  const debts = db.prepare(`SELECT * FROM money_debts
    WHERE ${moneyStatus42.ownerTypeSql('owner_type', ownerType42)}
      AND owner_id=? AND LOWER(TRIM(COALESCE(status,'')))='open'
    ORDER BY id ASC`).all(String(ownerId ?? ''));
  const applied = [];
  for (const debt of debts) {
    if (remaining <= 0) break;
    const owed = strictMoney(debt.amount, { min: 1 });
    if (owed === null) continue;
    const take = Math.min(owed, remaining);
    // Audit38 #5: settled_amount kumulatif ikut naik sebesar
    // offset (dulu tertinggal, jadi hutang settled terbaca
    // settled_amount lama/0 dan rekonsiliasi restore meleset).
    // amount dijaga persis owed agar offset bersamaan tidak
    // memotong dua kali; gagal klaim = hutang ini dilewati.
    const prevSettled38 = strictMoney(debt.settled_amount, { min: 0 }) || 0;
    const hasSettledCol38 = hasCol(db, 'money_debts', 'settled_amount');
    const hasMethodCol38 = hasCol(db, 'money_debts', 'settlement_method');
    let upd38;
    if (take === owed) {
      upd38 = db.prepare(`UPDATE money_debts SET status='settled', settled_at=(NOW_LOCAL()),
        settled_by=?, settlement_note=?${hasSettledCol38 ? ', settled_amount=?' : ''}${hasMethodCol38 ? ", settlement_method='offset_topup'" : ''}
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open' AND amount=?`)
        .run(...(hasSettledCol38
          ? [actorName, `Offset topup berikutnya Rp ${take.toLocaleString('id-ID')}`,
             prevSettled38 + take, debt.id, owed]
          : [actorName, `Offset topup berikutnya Rp ${take.toLocaleString('id-ID')}`,
             debt.id, owed]));
    } else {
      upd38 = db.prepare(`UPDATE money_debts SET amount=amount-?,
        settled_by=?, settlement_note=?${hasSettledCol38 ? ', settled_amount=?' : ''}${hasMethodCol38 ? ", settlement_method='offset_topup'" : ''}
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open' AND amount=?`)
        .run(...(hasSettledCol38
          ? [take, actorName,
             `Offset sebagian topup Rp ${take.toLocaleString('id-ID')} oleh ${actorName}`,
             prevSettled38 + take, debt.id, owed]
          : [take, actorName,
             `Offset sebagian topup Rp ${take.toLocaleString('id-ID')} oleh ${actorName}`,
             debt.id, owed]));
    }
    if (!upd38 || upd38.changes !== 1) continue;
    applied.push({ debtId: debt.id, amount: take, remainingDebt: owed - take,
      settledAmount: prevSettled38 + take });
    remaining -= take;
  }
  return { creditAfterOffset: remaining, offsetTotal: (strictMoney(creditAmount, { min: 0 }) || 0) - remaining, applied };
}

/**
 * Kredit topup callback gateway langsung (seller/pelanggan)
 * dengan offset hutang refund open tertua, SATU transaksi:
 * klaim pending->paid (anti-dobel callback ulang), offset
 * hutang, saldo hanya bertambah sisa kredit, ledger seller
 * balance_after = saldo akhir sebenarnya. Gagal di tengah =
 * rollback penuh (request kembali pending, hutang utuh).
 * Return { claimed:false } bila sudah diproses (dobel).
 */
function creditGatewayTopup(dbIn, { kind, requestId, creditAmount,
  actorName = 'Gateway', gateway = '', uniqueCode = 0,
  qrisPaidNotifId = null, afterClaim = null } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  require('./moneyAudit34Service').assertNotMaintenance(db, 'kredit topup gateway');
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  const isAgent = kind === 'agent_topup';
  const isCustomer = kind === 'customer_topup';
  if (!isAgent && !isCustomer) throw moneyError('Jenis topup callback tidak dikenal.', 400);
  const rid = moneyStatus42.strictPositiveId44(requestId) ?? 0; // ID ketat: 1e2/true/[1] ditolak
  const amt = strictMoney(creditAmount, { min: 1 });
  if (!Number.isSafeInteger(rid) || rid <= 0) throw moneyError('ID topup tidak valid.', 400);
  if (amt === null) throw moneyError('Nominal kredit topup tidak sah.', 400);
  const table = isAgent ? 'agent_topup_requests' : 'customer_topup_requests';
  let out = { claimed: false };
  const run = () => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(rid);
    if (!row) throw moneyError('Pengajuan topup tidak ditemukan.', 404);
    // Anomali 26 Des #2: refund mendahului lunas (review, order
    // sama) menahan kredit callback ini; alert antre sesudah
    // transaksi di bawah agar tidak terkirim bila rollback.
    const pendingReversal = require('./moneyReversalService')
      .pendingReversalReview(db, { kind, entityId: rid,
        orderId: row.payment_order_id || '' });
    if (pendingReversal) {
      out = { claimed: false, duplicate: false, reversalReview: true,
        requestId: rid, amount: amt };
      return;
    }
    const claim = (isCustomer && qrisPaidNotifId !== null &&
        hasCol(db, table, 'qris_paid_notif_id'))
      ? db.prepare(`UPDATE ${table} SET status='paid', paid_at=(NOW_LOCAL()),
          qris_paid_notif_id=?, updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`)
          .run(qrisPaidNotifId, rid)
      : db.prepare(`UPDATE ${table} SET status='paid', paid_at=(NOW_LOCAL()),
          updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`).run(rid);
    if (claim.changes !== 1) { out = { claimed: false, duplicate: true }; return; }
    // Audit35 T5: simpan nominal PERSIS terkredit (dasar+kode unik)
    // agar refund memotong itu, bukan dasar saja.
    try { require('./moneyAudit35Service').recordTopupCreditAmount(db, table, rid, amt); } catch (_) {}
    const ownerId = isAgent ? row.agent_id : row.customer_id;
    const ownerTable = isAgent ? 'agents' : 'customers';
    const owner = db.prepare(`SELECT balance FROM ${ownerTable} WHERE id=?`).get(ownerId);
    if (!owner) throw moneyError('Pemilik topup tidak ditemukan.', 404);
    const before = strictMoney(owner.balance ?? 0,
      { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (before === null) throw moneyError('Saldo pemilik belum terbaca utuh.', 409);
    const offset = offsetOpenDebts(db, {
      ownerType: isAgent ? 'agent' : 'customer', ownerId,
      creditAmount: amt, actorName });
    const after = before + offset.creditAfterOffset;
    if (!Number.isSafeInteger(after)) throw moneyError('Saldo melebihi batas aman.', 409);
    const balUpd = db.prepare(
      `UPDATE ${ownerTable} SET balance=? WHERE id=? AND COALESCE(balance,0)=?`)
      .run(after, ownerId, before);
    if (balUpd.changes !== 1) throw moneyError('Saldo berubah bersamaan/pemilik hilang.', 409);
    if (isAgent && tableExists(db, 'agent_transactions')) {
      const uniq = strictMoney(uniqueCode, { min: 0 }) || 0;
      const hasSrc35 = hasCol(db, 'agent_transactions', 'source');
      db.prepare(hasSrc35
        ? `INSERT INTO agent_transactions
            (agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note, source, created_at)
            VALUES (?, 'topup', ?, ?, 0, ?, ?, ?, 'gateway', (NOW_LOCAL()))`
        : `INSERT INTO agent_transactions
            (agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note, created_at)
            VALUES (?, 'topup', ?, ?, 0, ?, ?, ?, (NOW_LOCAL()))`)
        .run(ownerId, amt, amt, before, after,
          `Top-Up Deposit${uniq > 0 ? ' + Kode Unik (+Rp ' + uniq.toLocaleString('id-ID') + ')' : ''} via ${String(gateway || 'Payment Gateway').toUpperCase()} (Req #${rid})` +
          (offset.offsetTotal > 0
            ? ` | offset hutang Rp ${offset.offsetTotal.toLocaleString('id-ID')}` : ''));
    }
    out = { claimed: true, requestId: rid, amount: amt,
      creditAfterOffset: offset.creditAfterOffset,
      offsetTotal: offset.offsetTotal, applied: offset.applied,
      balanceBefore: before, balanceAfter: after, ownerId };
    // Catatan tambahan pemanggil (mis. payload e-wallet) di dalam
    // transaksi yang sama: gagal = rollback penuh.
    if (typeof afterClaim === 'function') afterClaim(db, out);
  };
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  if (out && out.reversalReview) {
    try {
      require('./moneyReversalService').guardPaidAgainstPendingReversal(db,
        { kind, entityId: rid, amount: amt });
    } catch (_) {}
  }
  return out;
}

/**
 * T4: keputusan refund gateway. Otomatis hanya order+gateway
 * persis, bukan partial, bukan superseded.
 */
function refundDecision({ row, gatewayOrderId, gateway, amount, baseAmount, partial, linkStatus } = {}) {
  if (!row || !amount) return { action: 'review', reason: 'unknown' };
  if (String(row.payment_order_id || '') !== String(gatewayOrderId || ''))
    return { action: 'review', reason: 'order-mismatch' };
  const stored = String(row.payment_gateway || '').trim().toLowerCase();
  if (!stored || stored !== String(gateway || '').trim().toLowerCase())
    return { action: 'review', reason: 'gateway-mismatch' };
  if (linkStatus === 'superseded') return { action: 'review', reason: 'superseded' };
  if (partial || (Number(baseAmount) > 0 && Number(amount) < Number(baseAmount)))
    return { action: 'review', reason: 'partial' };
  return { action: 'reverse', reason: 'exact' };
}

module.exports = {
  refundDecision,
  GATEWAY_NAMES, classifyTopupLane, dueInvoices, dueSummaryForCustomer,
  broadcastSummaryForCustomer, periodLabel,
  normalizePhone, groupRecipientsByPhone, renderVoucherBuyerMessage,
  claimPaymentLinkCreation, releasePaymentLinkClaim, completePaymentLinkClaim,
  EWALLET_CREDIT_WINDOW_MS, ewalletFingerprintState, markEwalletCredited,
  SECRET_CONFIRM_KEYS, changedSecretKeys,
  batchReceivables, settleBatch, settleDebt, offsetOpenDebts,
  creditGatewayTopup,
};
