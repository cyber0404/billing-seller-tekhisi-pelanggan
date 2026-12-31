const db = require('../config/database');
const billingSvc = require('./billingService');
const customerSvc = require('./customerService');
const mikrotikSvc = require('./mikrotikService');
const axios = require('axios');
const crypto = require('crypto');
const { getSetting } = require('../config/settingsManager');
const { parseMikhmonOnLogin, formatVoucherValidity, parseVoucherValiditySeconds, voucherNameDurationMismatch, resolveVoucherProfileMetadata } = require('../utils/mikhmonParser');
const { voucherMetadataConflictLabel } = require('../utils/voucherSourceSummary');
const { sanitizeVoucherPrefix } = require('../utils/hotspotLoginQr');
const { generateVoucherCode, resolveVoucherCodeOptions, voucherCodeMetadata } = require('../utils/voucherBatchCodes');
const { ensureVoucherProfileFoundation } = require('../utils/voucherProfileFoundation');
const moneyPolicy = require('../utils/moneyRolePolicy');
const moneyStatus42 = require('../utils/moneyStatus');
const agentPriceBatch = require('../utils/agentPriceBatch');
const sellerBuyPrice = require('../utils/sellerBuyPrice');
const { agentTransactionFilter, summarizeAgentTransactions: summarizeAgentTx, sellerBalanceReconciliation: sellerBalanceRecon } = require('../utils/agentTransactionSummary');

const DIGIFLAZZ_URL = 'https://api.digiflazz.com/v1';
const digiflazzApi = axios.create({
  baseURL: DIGIFLAZZ_URL,
  timeout: 30000,
  headers: { 'Content-Type': 'application/json' }
});

function getDigiflazzCreds() {
  const username = String(getSetting('digiflazz_username', '') || '').trim();
  const apiKey = String(getSetting('digiflazz_api_key', '') || '').trim();
  if (!username || !apiKey) {
    throw new Error('Digiflazz belum dikonfigurasi. Isi digiflazz_username & digiflazz_api_key di settings.json');
  }
  return { username, apiKey };
}

function digiflazzSign(refId = '') {
  const { username, apiKey } = getDigiflazzCreds();
  return crypto.createHash('md5').update(username + apiKey + String(refId || '')).digest('hex');
}

async function digiflazzCheckBalance() {
  const { username, apiKey } = getDigiflazzCreds();
  const sign = crypto.createHash('md5').update(username + apiKey + 'depo').digest('hex');
  const response = await digiflazzApi.post('/cek-saldo', {
    cmd: 'deposit',
    username,
    sign
  });
  const data = response?.data?.data || {};
  const deposit = Number(data?.deposit || 0);
  if (!Number.isFinite(deposit)) throw new Error('Gagal parsing saldo Digiflazz');
  return { deposit };
}

async function digiflazzGetProductBySku(sku) {
  const { username } = getDigiflazzCreds();
  const safeSku = String(sku || '').trim();
  if (!safeSku) throw new Error('SKU tidak valid');

  const sign = digiflazzSign('pricelist');
  const response = await digiflazzApi.post('/price-list', {
    cmd: 'prepaid',
    username,
    sign,
    code: safeSku
  });

  const data = response?.data?.data;
  if (!Array.isArray(data)) {
    const msg = response?.data?.data?.message || response?.data?.message || 'Gagal mengambil price list';
    throw new Error(String(msg));
  }

  const prod = data.find(p => String(p?.buyer_sku_code || '').trim() === safeSku) || data[0];
  if (!prod) throw new Error('SKU tidak ditemukan di Digiflazz');
  return prod;
}

function normalizeDigiflazzStatus(vendorStatus) {
  const s = String(vendorStatus || '').toLowerCase();
  if (s === 'sukses' || s === 'success') return 'success';
  if (s === 'gagal' || s === 'failed') return 'failed';
  if (s === 'pending' || s === 'process' || s === 'processing') return 'pending';
  return 'pending';
}

async function digiflazzCreateTransaction({ sku, target, refId }) {
  const { username } = getDigiflazzCreds();
  const sign = digiflazzSign(refId);

  try {
    const response = await digiflazzApi.post('/transaction', {
      username,
      buyer_sku_code: String(sku || '').trim(),
      customer_no: String(target || '').trim(),
      ref_id: String(refId || '').trim(),
      sign
    });

    const data = response?.data?.data || {};
    const rc = String(data?.rc || '').trim();
    if (rc && !['00', '03'].includes(rc)) {
      const msg = data?.message || `Error Vendor (RC: ${rc})`;
      throw new Error(String(msg));
    }

    return data;
  } catch (error) {
    const isTimeout = error?.code === 'ECONNABORTED' || String(error?.message || '').toLowerCase().includes('timeout');
    if (isTimeout) {
      return {
        status: 'Pending',
        rc: '03',
        message: 'Request timeout, cek status transaksi nanti.',
        trx_id: '',
        sn: '',
        price: 0
      };
    }

    const msg = error?.response?.data?.data?.message || error?.message || String(error);
    throw new Error(String(msg));
  }
}

function getDigiflazzProductLocalBySku(sku) {
  const safeSku = String(sku || '').trim();
  if (!safeSku) return null;
  return db.prepare('SELECT * FROM digiflazz_products WHERE sku = ? AND status = 1').get(safeSku);
}

function listDigiflazzProducts({ q = '', category = '', brand = '', include_inactive = false, limit = 200 } = {}) {
  const safeQ = String(q || '').trim();
  const safeCat = String(category || '').trim();
  const safeBrand = String(brand || '').trim();

  const where = [];
  const params = [];
  if (!include_inactive) where.push('status = 1');
  if (safeQ) {
    where.push('(sku LIKE ? OR product_name LIKE ? OR brand LIKE ? OR category LIKE ?)');
    const like = `%${safeQ}%`;
    params.push(like, like, like, like);
  }
  if (safeCat) {
    where.push('category = ?');
    params.push(safeCat);
  }
  if (safeBrand) {
    where.push('brand = ?');
    params.push(safeBrand);
  }

  const lim = Math.max(20, Math.min(3000, Number(limit) || 200));
  const sql = `
    SELECT sku, product_name, category, brand, price_modal, price_sell, status, updated_at
    FROM digiflazz_products
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY category, brand, price_sell
    LIMIT ?
  `;
  return db.prepare(sql).all(...params, lim);
}

function listDigiflazzCategories() {
  return db
    .prepare("SELECT category FROM digiflazz_products WHERE status = 1 AND category IS NOT NULL AND TRIM(category)<>'' GROUP BY category ORDER BY category")
    .all()
    .map(r => r.category);
}

function listDigiflazzBrands(category = '') {
  const safeCat = String(category || '').trim();
  if (safeCat) {
    return db
      .prepare("SELECT brand FROM digiflazz_products WHERE status = 1 AND category = ? AND brand IS NOT NULL AND TRIM(brand)<>'' GROUP BY brand ORDER BY brand")
      .all(safeCat)
      .map(r => r.brand);
  }
  return db
    .prepare("SELECT brand FROM digiflazz_products WHERE status = 1 AND brand IS NOT NULL AND TRIM(brand)<>'' GROUP BY brand ORDER BY brand")
    .all()
    .map(r => r.brand);
}

function authenticate(username, password) {
  // Banding timing-safe di JS (bukan '=' SQL). Password seller
  // tetap terbaca Admin sesuai keputusan Imam (halaman admin),
  // jadi tidak di-hash di sini; token lama tetap dicabut lewat
  // sidik password di token API.
  const row = db
    .prepare(`SELECT * FROM agents WHERE username = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}` /* Audit45 #2 */)
    .get(String(username || ''));
  if (!row) return undefined;
  return moneyPolicy.timingSafeStringEqual(row.password, typeof password === 'string' ? password : '')
    ? row : undefined;
}

function normalizeAgentActive46(row) {
  // Audit46 #3: badge/form seller is_active legacy satu
  // definisi login; string 'tidak'/'0' bukan Aktif.
  return row ? { ...row,
    is_active: moneyStatus42.isMoneyBooleanTrue(row.is_active) ? 1 : 0 } : row;
}
function getAllAgents() {
  return db.prepare(`
    SELECT a.*, r.name AS router_name
    FROM agents a
    LEFT JOIN routers r ON r.id = a.router_id
    ORDER BY a.created_at DESC
  `).all().map(normalizeAgentActive46);
}

function getAgentById(id) {
  return normalizeAgentActive46(db.prepare(`
    SELECT a.*, r.name AS router_name
    FROM agents a
    LEFT JOIN routers r ON r.id = a.router_id
    WHERE a.id = ?
  `).get(id));
}

function normalizePhoneDigits(v) {
  // Satu normalisasi nomor Indonesia (0/8/+62 -> 62…).
  return moneyPolicy.normalizePhoneId(v);
}

/**
 * Seller dari nomor WhatsApp pengirim (audit25): cocok PERSIS
 * sesudah normalisasi, tidak pernah akhiran/awalan. Nomor seller
 * tersimpan terpotong (mis. 8 digit terakhir) dulu bisa dikenali
 * dari nomor WA orang lain yang berakhiran sama, lalu saldo/
 * voucher seller itu dipakai pengirim asing. Lebih dari satu
 * seller aktif bernomor sama = ambigu, ditolak (null), tidak
 * ditebak yang pertama.
 */
function getAgentByPhone(phone) {
  const input = normalizePhoneDigits(phone);
  if (!input) return null;
  const hits = (getAllAgents() || []).filter((a) =>
    a && moneyStatus42.isMoneyBooleanTrue(a.is_active) && normalizePhoneDigits(a.phone) === input);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Validasi nomor WA seller saat dibuat/diubah (audit25): kosong
 * boleh (seller tanpa WA), terisi wajib nomor seluler Indonesia
 * utuh dan tidak dipakai seller AKTIF lain (bentuk 08/628/+628
 * dianggap nomor yang sama). Mengembalikan nomor ter-trim atau
 * melempar pesan ramah; tidak menulis apa pun.
 */
function validateAgentPhone(rawPhone, { selfId = 0, isActive = true } = {}) {
  const phone = String(rawPhone ?? '').trim();
  if (!phone) return '';
  const stripped = phone.replace(/[\s.()-]/g, '');
  if (!/^\+?[\d\s.()-]+$/.test(phone) ||
      !/^(\+62|62|0)?8\d{7,12}$/.test(stripped)) {
    throw new Error('Nomor WhatsApp seller tidak valid. Contoh yang benar: 081234567890.');
  }
  if (isActive) {
    const wanted = normalizePhoneDigits(phone);
    const rows = db.prepare(
      `SELECT id, phone FROM agents WHERE ${moneyStatus42.moneyBooleanSql('is_active')} AND id <> ?`
    ).all(Number(selfId) || 0);
    if (rows.some((r) => normalizePhoneDigits(r.phone) === wanted)) {
      throw new Error('Nomor WhatsApp itu sudah dipakai seller aktif lain. Satu nomor hanya untuk satu seller aktif.');
    }
  }
  return phone;
}


function strictAgentMoney(raw, label, { min = 0 } = {}) {
  const n = (typeof raw === 'number' && Number.isSafeInteger(raw)) ? raw
    : (/^-?\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : NaN);
  if (!Number.isSafeInteger(n) || n < min || n > 100000000)
    throw new Error(label + ' wajib rupiah bulat ' + min + '..100.000.000.');
  return n;
}
// Audit44 #3: router seller wajib ID bulat positif yang ada;
// '1abc'/1.5/true/hantu tidak dipotong Number jadi router lain.
function strictAgentRouterId(raw, existingId) {
  if (raw === undefined) return existingId ?? null;
  if (raw === null || raw === '' || raw === 0 || raw === '0') return null;
  const id = customerSvc.strictPositiveId(raw);
  if (id === null) throw new Error('Router seller tidak valid. Pilih router yang ada atau kosongkan.');
  let row = null;
  try { row = db.prepare('SELECT id FROM routers WHERE id=?').get(id); } catch (_) {}
  if (!row) throw new Error('Router seller tidak ditemukan. Muat ulang daftar router.');
  return id;
}
function createAgent(data) {
  const routerId = strictAgentRouterId(data.router_id, null);
  const phone = validateAgentPhone(data.phone, { isActive: true });
  const balance = strictAgentMoney(data.balance ?? 0, 'Saldo awal seller');
  const fee = strictAgentMoney(data.billing_fee ?? 0, 'Fee seller');
  let result;
  db.transaction(() => {
    result = db.prepare(
      'INSERT INTO agents (username, password, name, phone, balance, billing_fee, is_active, router_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
    ).run(String(data.username || '').trim(), String(data.password || ''),
      String(data.name || '').trim(), phone, balance, fee, routerId);
    if (balance > 0) {
      db.prepare(`INSERT INTO agent_transactions (agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note)
        VALUES (?, 'opening_balance', ?, ?, 0, 0, ?, 'Saldo awal seller (tercatat ledger, bukan kas masuk)')`)
        .run(result.lastInsertRowid, balance, balance, balance);
    }
  })();
  return result;
}

function updateAgent(id, data) {
  const existing = getAgentById(id);
  if (!existing) throw new Error('Agent tidak ditemukan');
  if (data.balance !== undefined && strictAgentMoney(data.balance, 'Saldo seller') !== Number(existing.balance))
    throw new Error('Saldo seller tidak diubah lewat edit profil; pakai Topup/Penyesuaian agar tercatat ledger.');

  // Router lama hantu yang tidak diganti tidak menjebak edit profil.
  const routerId = (data.router_id !== undefined &&
      customerSvc.strictPositiveId(data.router_id) !== null &&
      customerSvc.strictPositiveId(data.router_id) === Number(existing.router_id))
    ? existing.router_id
    : strictAgentRouterId(data.router_id, existing.router_id);

  const next = {
    username: String(data.username ?? existing.username).trim(),
    password: String(data.password || '').trim() || existing.password,
    name: String(data.name ?? existing.name).trim(),
    phone: String(data.phone ?? existing.phone).trim(),
    billing_fee: strictAgentMoney(data.billing_fee ?? existing.billing_fee, 'Fee seller'),
    is_active: moneyStatus42.strictMoneyBooleanInt(data.is_active, 'is_active seller', existing.is_active),
    router_id: routerId
  };

  // Nomor divalidasi bila memang dikirim form atau seller
  // diaktifkan kembali; update sebagian (mis. billing_fee saja)
  // tidak ditolak gara-gara nomor lama yang tidak disentuh.
  const activating = Boolean(next.is_active) && !moneyStatus42.moneyBooleanInt(existing.is_active, 0);
  if (data.phone !== undefined || activating) {
    next.phone = validateAgentPhone(next.phone, {
      selfId: id, isActive: Boolean(next.is_active)
    });
  }

  return db
    .prepare(
      'UPDATE agents SET username=?, password=?, name=?, phone=?, billing_fee=?, is_active=?, router_id=? WHERE id=?'
    )
    .run(next.username, next.password, next.name, next.phone, next.billing_fee, next.is_active, next.router_id, id);
}

function deleteAgent(id) {
  const agent = getAgentById(id);
  if (!agent) { const e = new Error('Seller tidak ditemukan.'); e.statusCode = 404; throw e; }
  const tx = db.prepare('SELECT COUNT(*) c FROM agent_transactions WHERE agent_id=?').get(id);
  let pending = { c: 0 };
  try { pending = db.prepare("SELECT COUNT(*) c FROM agent_topup_requests WHERE agent_id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'").get(id); } catch (_) {}
  if (Number(agent.balance || 0) !== 0 || Number(tx?.c || 0) > 0 || Number(pending?.c || 0) > 0) {
    const e = new Error('Seller tidak boleh dihapus: masih ada saldo/riwayat transaksi/topup pending. Nonaktifkan saja agar riwayat utuh.');
    e.statusCode = 409; throw e;
  }
  const r = db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  if (r.changes !== 1) { const e = new Error('Seller berubah saat dihapus.'); e.statusCode = 409; throw e; }
  return r;
}
/* Audit42 #3: hapus seller dari web = nonaktifkan; saldo dan
 * seluruh riwayat transaksi/topup tetap utuh. */
function deactivateAgent(id) {
  const agent = getAgentById(id);
  if (!agent) { const e = new Error('Seller tidak ditemukan.'); e.statusCode = 404; throw e; }
  const wasActive = moneyStatus42.moneyBooleanInt(agent.is_active, 0);
  const r = wasActive
    ? db.prepare('UPDATE agents SET is_active=0 WHERE id=?').run(id)
    : { changes: 0 };
  return { changes: r.changes, alreadyInactive: !wasActive,
    row: { id: agent.id, username: agent.username, name: agent.name,
      is_active: wasActive, balance: agent.balance } };
}

function getAgentPrices(agentId, { includeInactive = false } = {}) {
  const agent = getAgentById(agentId);
  // Komisi Tagihan (billing_fee) HANYA untuk tagihan PPPoE;
  // tidak pernah jadi diskon harga beli voucher (lihat
  // utils/sellerBuyPrice). Tanpa custom: beli = Harga Utama.

  // 1. Ambil paket resmi yang aktif dari voucher_packages (dikelola admin di /admin/vouchers/packages)
  let masterPackages = [];
  try {
    if (agent && agent.router_id) {
      masterPackages = db
        .prepare(
          `
          SELECT vp.*, r.name AS router_name
          FROM voucher_packages vp
          LEFT JOIN routers r ON r.id = vp.router_id
          WHERE ${moneyStatus42.moneyBooleanSql('vp.is_active')} AND (vp.router_id = ? OR vp.router_id IS NULL)
          ORDER BY vp.price ASC, vp.profile_name ASC
        `
        )
        .all(agent.router_id);
    } else {
      masterPackages = db
        .prepare(
          `
          SELECT vp.*, r.name AS router_name
          FROM voucher_packages vp
          LEFT JOIN routers r ON r.id = vp.router_id
          WHERE ${moneyStatus42.moneyBooleanSql('vp.is_active')}
          ORDER BY vp.price ASC, vp.profile_name ASC
        `
        )
        .all();
    }
  } catch (_) {}

  // 2. Ambil kustomisasi harga agen (jika ada di agent_hotspot_prices)
  const customPrices = db
    .prepare(
      `
      SELECT p.*, r.name AS router_name
      FROM agent_hotspot_prices p
      LEFT JOIN routers r ON r.id = p.router_id
      WHERE p.agent_id = ?
      ORDER BY p.is_active DESC, r.name ASC, p.profile_name ASC
    `
    )
    .all(agentId);

  const customMap = new Map();
  for (const cp of customPrices) {
    const key = `${cp.router_id ?? 'all'}__${String(cp.profile_name || '').trim().toLowerCase()}`;
    customMap.set(key, cp);
  }

  // 3. Jika ada paket di voucher_packages, sinkronkan sepenuhnya
  if (masterPackages && masterPackages.length > 0) {
    const result = [];
    for (const mp of masterPackages) {
      const key = `${mp.router_id ?? 'all'}__${String(mp.profile_name || '').trim().toLowerCase()}`;
      const custom = customMap.get(key);

      if (custom) {
        if (moneyStatus42.isMoneyBooleanTrue(custom.is_active) || includeInactive) {
          result.push({
            id: custom.id,
            price_key: `custom:${custom.id}`,
            price_id: `custom:${custom.id}`,
            custom_id: custom.id,
            package_id: mp.id,
            agent_id: agentId,
            router_id: mp.router_id,
            profile_name: mp.profile_name,
            validity: mp.validity,
            validity_label: formatVoucherValidity(mp.validity),
            duration_mismatch: voucherNameDurationMismatch(mp.profile_name, mp.validity),
            // Satu sumber: validity + harga jual acuan dari Paket
            // Voucher hasil sinkron Mikhmon; harga beli/jual custom
            // seller adalah ketetapan admin, bukan kiriman client.
            package_price: Math.max(0, Number(mp.price || 0)),
            // Harga Utama SELALU harga master/Mikhmon, bukan
            // harga jual/beli custom seller ini.
            master_price: Math.max(0, Number(mp.price || 0)),
            metadata_source: 'paket',
            buy_price: Math.max(0, Number(custom.buy_price || 0)),
            buy_price_source: 'khusus',
            sell_price: Math.max(0, Number(custom.sell_price || 0)), // Audit32: Rp0 tampil apa adanya, jual ditolak
            sell_price_source: 'khusus',
            is_active: moneyStatus42.isMoneyBooleanTrue(custom.is_active) ? 1 : 0,
            has_custom: true,
            router_name: mp.router_name || custom.router_name || 'Hotspot',
            prefix: mp.prefix || '',
            code_length: voucherCodeMetadata(mp).code_length,
            charset: mp.charset || 'numbers'
          });
        }
      } else {
        // Tanpa harga khusus: jual = beli = Harga Utama
        // (Mikhmon). Tidak ada komisi/10%/lantai Rp500
        // karangan; untung hanya bila admin menetapkan custom.
        const sellPrice = Math.max(0, Number(mp.price || 0));
        const buyPrice = sellerBuyPrice.resolveSellerBuyPrice({
          hasCustom: false, masterPrice: sellPrice }).buyPrice;

        result.push({
          id: mp.id,
          price_key: `pkg:${mp.id}`,
          price_id: `pkg:${mp.id}`,
          custom_id: null,
          package_id: mp.id,
          agent_id: agentId,
          router_id: mp.router_id,
          profile_name: mp.profile_name,
          // Validity kosong tampil kosong/jujur, tidak dikarang
          // '24 Jam'; penjualan paket seperti ini ditolak server.
          validity: mp.validity || '',
          validity_label: formatVoucherValidity(mp.validity || ''),
          duration_mismatch: voucherNameDurationMismatch(mp.profile_name, mp.validity || ''),
          package_price: sellPrice,
          master_price: sellPrice,
          metadata_source: 'paket',
          buy_price: buyPrice,
          buy_price_source: 'utama',
          sell_price: sellPrice,
          sell_price_source: 'utama',
          is_active: 1,
          has_custom: false,
          router_name: mp.router_name || 'Hotspot',
          prefix: mp.prefix || '',
          code_length: voucherCodeMetadata(mp).code_length,
          charset: mp.charset || 'numbers'
        });
      }
    }
    return result;
  }

  // Fallback jika voucher_packages masih kosong: kembalikan customPrices yang aktif
  return (customPrices || [])
    .filter(cp => cp && (includeInactive || moneyStatus42.isMoneyBooleanTrue(cp.is_active)))
    .filter(cp => !agent?.router_id || !cp.router_id || Number(cp.router_id) === Number(agent.router_id))
    .map(cp => ({ ...cp, price_key: `custom:${cp.id}`, price_id: `custom:${cp.id}`, custom_id: cp.id,
      // Paket utama kosong: Harga Utama belum ada (null),
      // jangan tampilkan harga custom seolah harga utama.
      package_price: null, master_price: null,
      buy_price_source: 'khusus', sell_price_source: 'khusus',
      validity_label: formatVoucherValidity(cp.validity),
      duration_mismatch: voucherNameDurationMismatch(cp.profile_name, cp.validity), has_custom: true }));
}

function resetAgentHotspotPrices(agentId, opts = {}) {
  // Audit40 #3: reset harga seller = perubahan harga: maintenance
  // + konfirmasi + audit, hapus+audit satu transaksi.
  require('./moneyAudit34Service')
    .assertNotMaintenance(db, 'reset harga seller');
  const agent = getAgentById(agentId);
  if (!agent) { const e = new Error('Seller Voucher tidak ditemukan'); e.statusCode = 404; throw e; }
  const rows = db.prepare('SELECT * FROM agent_hotspot_prices WHERE agent_id = ?')
    .all(agentId);
  if (rows.length && !opts.confirm) {
    const e = new Error('Reset harga seller wajib konfirmasi pengaturan ' +
      'pembayaran (confirm_money_settings). Harga lama tidak diubah.');
    e.statusCode = 409; e.confirmRequired = true; throw e;
  }
  let result;
  db.transaction(() => {
    result = db.prepare('DELETE FROM agent_hotspot_prices WHERE agent_id = ?')
      .run(agentId);
    if (rows.length) {
      const logged = require('./moneyAudit35Service').logMoneyAudit(db, {
        action: 'AGENT_PRICE_RESET', entity_type: 'agent',
        entity_id: String(agentId),
        actor_type: opts.actor?.type || 'admin',
        actor_name: String(opts.actor?.name || opts.actor || 'Admin'),
        details: { agentId: Number(agentId), removedCount: rows.length,
          removed: rows.map((r) => ({ profile: r.profile_name,
            routerId: r.router_id, buyPrice: Number(r.buy_price),
            sellPrice: Number(r.sell_price) })) } });
      if (!logged) throw new Error('Audit reset harga seller gagal; reset dibatalkan.');
    }
  })();
  return result;
}

function upsertAgentHotspotPrice(agentId, data, opts = {}) {
  // Audit40 #3: satu harga pun lewat batch atomik yang sama
  // (maintenance + validasi + konfirmasi bila berubah + audit).
  return agentPriceBatch.applyAgentPriceBatch(db, agentId,
    { items: [data] }, opts);
}

function updateAgentPricesBatch(agentId, payload, opts = {}) {
  return agentPriceBatch.applyAgentPriceBatch(db, agentId, payload, opts);
}

function deleteAgentHotspotPrice(agentId, priceId, opts = {}) {
  require('./moneyAudit34Service')
    .assertNotMaintenance(db, 'hapus harga seller');
  const row = db.prepare(
    'SELECT * FROM agent_hotspot_prices WHERE id = ? AND agent_id = ?')
    .get(priceId, agentId);
  if (!row) { const e = new Error('Kustomisasi harga tidak ditemukan'); e.statusCode = 404; throw e; }
  if (!opts.confirm) {
    const e = new Error('Hapus harga seller wajib konfirmasi pengaturan ' +
      'pembayaran (confirm_money_settings). Harga lama tidak diubah.');
    e.statusCode = 409; e.confirmRequired = true; throw e;
  }
  let result;
  db.transaction(() => {
    result = db.prepare('DELETE FROM agent_hotspot_prices WHERE id = ? AND agent_id = ?')
      .run(priceId, agentId);
    if (result.changes !== 1) throw new Error('Harga seller berubah saat dihapus.');
    const logged = require('./moneyAudit35Service').logMoneyAudit(db, {
      action: 'AGENT_PRICE_DELETE', entity_type: 'agent',
      entity_id: String(agentId),
      actor_type: opts.actor?.type || 'admin',
      actor_name: String(opts.actor?.name || opts.actor || 'Admin'),
      details: { agentId: Number(agentId), priceId: Number(priceId),
        profile: row.profile_name, routerId: row.router_id,
        buyPrice: Number(row.buy_price), sellPrice: Number(row.sell_price) } });
    if (!logged) throw new Error('Audit hapus harga seller gagal; hapus dibatalkan.');
  })();
  return result;
}

// Masa aktif riwayat: agent_transactions tidak menyimpan
// validity; dibaca dari Paket Voucher router+profil yang sama
// (subquery LIMIT 1, baris tidak berlipat). Tidak ketemu = null
// jujur, bukan karangan.
const TX_VALIDITY_SQL = `(SELECT vp.validity FROM voucher_packages vp
  WHERE vp.router_id IS t.router_id
    AND LOWER(TRIM(vp.profile_name)) = LOWER(TRIM(COALESCE(t.profile_name, '')))
  ORDER BY vp.id ASC LIMIT 1)`;
function enrichSellerTx(row) {
  if (!row) return row;
  const validity = row.validity || null;
  return { ...row, validity,
    validity_label: validity
      ? require('../utils/voucherWaImage').humanValidityLabel(validity)
      : null,
    ...moneyPolicy.sellerTxStatus(row) };
}
function listAgentTransactions({ agentId = null, limit = 300, offset = 0,
  dateFrom = null, dateTo = null, q = '', type = null,
  routerId = null } = {}) {
  const { where, params } = agentTransactionFilter(
    { agentId, dateFrom, dateTo, q, type, routerId });
  return db
    .prepare(
      `
      SELECT t.*, COALESCE(a.name, 'Seller tidak tercatat') AS agent_name,
        c.name AS customer_name, c.phone AS customer_phone, r.name AS router_name,
        ${TX_VALIDITY_SQL} AS validity
      FROM agent_transactions t
      LEFT JOIN agents a ON a.id = t.agent_id
      LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN routers r ON r.id = t.router_id
      ${where}
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ? OFFSET ?
    `
    )
    .all(...params, Math.max(1, Math.min(5000, Number(limit) || 300)),
      Math.max(0, Math.floor(Number(offset) || 0)))
    .map(enrichSellerTx);
}
function countAgentTransactions({ agentId = null, dateFrom = null,
  dateTo = null, q = '', type = null, routerId = null } = {}) {
  const { where, params } = agentTransactionFilter(
    { agentId, dateFrom, dateTo, q, type, routerId });
  const row = db.prepare(`
      SELECT COUNT(*) AS c FROM agent_transactions t
      LEFT JOIN agents a ON a.id = t.agent_id
      ${where}`).get(...params);
  return Number(row && row.c || 0);
}

/**
 * Total Riwayat Saldo Seller: voucher/isi saldo/tagihan/
 * penyesuaian dipisah di utils/agentTransactionSummary.
 */
function summarizeAgentTransactions(opts = {}) {
  return summarizeAgentTx(db, opts);
}

/** Rekonsiliasi saldo tercatat vs ledger (baca saja). */
function sellerBalanceReconciliation(agentId = null) {
  return sellerBalanceRecon(db, agentId);
}

function getAgentTransactionById(agentId, txId) {
  const aId = Number(agentId || 0);
  const tId = Number(txId || 0);
  if (!aId || !tId) return null;
  const row = db
    .prepare(
      `
      SELECT t.*, a.name AS agent_name, a.username AS agent_username, r.name AS router_name,
        ${TX_VALIDITY_SQL} AS validity
      FROM agent_transactions t
      JOIN agents a ON a.id = t.agent_id
      LEFT JOIN routers r ON r.id = t.router_id
      WHERE t.id = ? AND t.agent_id = ?
    `
    )
    .get(tId, aId);
  return enrichSellerTx(row || null);
}

function topupAgent(agentId, amount, note, actorName = 'Admin') {
  const delta = moneyPolicy.parsePositiveIntMoney(amount);
  if (delta === null || delta > 100000000) throw moneyPolicy.noEffectError('Nominal topup wajib angka bulat Rp1..100.000.000.');

  const agent = getAgentById(agentId);
  if (!agent) throw moneyPolicy.noEffectError('Agent tidak ditemukan', 404);

  // Audit34 T5: satu fungsi pusat, offset hutang tertua + ledger sisa.
  // agent_topup manual belum terbukti kas riil (T11): proven=false.
  const credited = require('./moneyAudit34Service').creditBalanceWithDebtOffset(db, {
    ownerType: 'agent', ownerId: agentId, amount: delta, actorName,
    source: 'manual', note: note || 'Topup saldo', cashProven: false });
  const lastTx = db.prepare(`SELECT id FROM agent_transactions WHERE agent_id=? AND LOWER(TRIM(COALESCE(type,'')))='topup' ORDER BY id DESC LIMIT 1`).get(agentId);
  const result = { before: credited.balanceBefore, after: credited.balanceAfter,
    txId: Number(lastTx?.id || 0), offsetTotal: credited.offsetTotal,
    creditAfterOffset: credited.creditAfterOffset };
  // Pembayaran/top-up wajib WA admin + Telegram + aplikasi, seller WA.
  try {
    require('./paymentNotifyService').notifyPaymentAdmin({
      dedupeKey: `payment:agent-topup-manual:${result.txId}`, type: 'payment',
      title: `💰 Top-up deposit seller #${result.txId}`,
      body: `${agent.name} Rp ${delta.toLocaleString('id-ID')} oleh ${actorName}. Saldo Rp ${result.after.toLocaleString('id-ID')}.`,
      speech: `Top-up deposit seller ${agent.name} berhasil.`,
      payload: { agentId, txId: result.txId, amount: delta, balanceAfter: result.after },
      text: `✅ *TOP-UP DEPOSIT SELLER*\n\n👤 *Seller:* ${agent.name}\n💰 *Nominal:* Rp ${delta.toLocaleString('id-ID')}\n💳 *Saldo sekarang:* Rp ${result.after.toLocaleString('id-ID')}\n🏷️ *Oleh:* ${actorName}${note ? `\n📝 *Keterangan:* ${note}` : ''}`
    });
    if (agent.phone) require('./techWaNotifyService').enqueuePaymentCustomer({
      dedupeBase: `agent-topup-manual:${result.txId}`, phone: agent.phone, type: 'payment_seller_topup',
      message: `✅ *TOP-UP DEPOSIT BERHASIL*\n\n👤 *Nama:* ${agent.name}\n💰 *Nominal:* Rp ${delta.toLocaleString('id-ID')}\n💳 *Saldo sekarang:* Rp ${result.after.toLocaleString('id-ID')}`
    });
  } catch (_) {}
  return result;
}

async function payInvoiceAsAgent(agentId, invoiceId, note = '', actor = null) {
  // Audit35 integrasi: guard eksplisit di pintu service (web
  // seller + API + WA bot), bukan hanya markAsPaid di tengah tx.
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'pembayaran tagihan seller');
  } catch (e) { e.definiteNoEffect = true; throw e; }
  agentId = moneyStatus42.strictPositiveId44(agentId);
  invoiceId = moneyStatus42.strictPositiveId44(invoiceId);
  if (agentId === null || invoiceId === null)
    throw moneyPolicy.noEffectError('ID seller/tagihan tidak valid', 400);
  const inv = billingSvc.getInvoiceById(invoiceId);
  if (!inv) throw moneyPolicy.noEffectError('Tagihan tidak ditemukan', 404);
  const guard0 = moneyPolicy.invoicePayableGuard(inv);
  if (!guard0.ok) {
    const e = moneyPolicy.noEffectError(guard0.message, 409);
    e.alreadyPaid = Boolean(guard0.alreadyPaid);
    throw e;
  }

  const agent = getAgentById(agentId);
  if (!agent || !moneyStatus42.isMoneyBooleanTrue(agent.is_active)) throw moneyPolicy.noEffectError('Akun agent tidak aktif', 403);

  const safeNote = String(note || '').trim();

  const run = db.transaction(() => {
    // Hitung ulang fee/cost dari invoice + seller SEGAR di dalam
    // transaksi. Fee >= nominal (cost Rp0) DITOLAK: seller tidak
    // boleh melunaskan tagihan tanpa potong saldo.
    const freshInv = billingSvc.getInvoiceById(inv.id);
    const guard = moneyPolicy.invoicePayableGuard(freshInv);
    if (!guard.ok) {
      const e = moneyPolicy.noEffectError(guard.message, 409);
      e.alreadyPaid = Boolean(guard.alreadyPaid);
      throw e;
    }
    const fresh = getAgentById(agentId);
    if (!fresh || !moneyStatus42.isMoneyBooleanTrue(fresh.is_active)) throw moneyPolicy.noEffectError('Akun agent tidak aktif', 403);
    const feeRaw = Number(fresh.billing_fee ?? 0);
    if (!Number.isSafeInteger(feeRaw) || feeRaw < 0) {
      throw moneyPolicy.noEffectError('Fee seller belum terbaca utuh; pembayaran dibatalkan.', 409);
    }
    const fee = feeRaw;
    const amount = guard.amount;
    if (fee >= amount) {
      throw moneyPolicy.noEffectError(
        'Fee seller (Rp' + fee.toLocaleString('id-ID') + ') sama/lebih besar dari nominal tagihan (Rp' +
        amount.toLocaleString('id-ID') + '); pembayaran seller ditolak agar tidak lunas tanpa potong saldo. Minta Admin memeriksa fee.', 409);
    }
    const cost = amount - fee;
    const before = Number(fresh.balance);
    if (!Number.isSafeInteger(before) || before < 0) {
      throw moneyPolicy.noEffectError('Saldo seller belum terbaca utuh; pembayaran dibatalkan.', 409);
    }
    if (before < cost) throw moneyPolicy.noEffectError('Saldo agent tidak cukup', 409);

    const after = before - cost;
    const upd = db.prepare(`UPDATE agents SET balance = ? WHERE id = ? AND balance = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}`)
      .run(after, agentId, before);
    if (!upd.changes) throw moneyPolicy.noEffectError('Saldo seller berubah bersamaan; muat ulang.', 409);

    const ins = db.prepare(
      `
      INSERT INTO agent_transactions (
        agent_id, type, invoice_id, customer_id,
        amount_invoice, amount_buy, amount_sell, fee,
        balance_before, balance_after, note
      ) VALUES (?, 'invoice_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    ).run(
      agentId,
      freshInv.id,
      freshInv.customer_id,
      amount,
      cost,
      amount,
      fee,
      before,
      after,
      safeNote
    );

    const paidByName = `Agent ${fresh.name} (@${fresh.username})`;
    const notesParts = [
      'Via Agent',
      `Fee: Rp ${fee.toLocaleString('id-ID')}`,
      `Potong saldo: Rp ${cost.toLocaleString('id-ID')}`
    ];
    if (safeNote) notesParts.push(safeNote);
    const notes = notesParts.join(' | ');

    const paidRes = billingSvc.markAsPaid(freshInv.id, paidByName, notes, {
      type: 'agent', id: agentId, name: actor?.name || paidByName,
      expectedCustomerId: freshInv.customer_id, expectedAmount: amount, deferNotify: true
    });
    if (!paidRes.changes) {
      // Transaksi rollback: saldo + ledger ikut batal (atomik).
      const e = moneyPolicy.noEffectError(
        paidRes.alreadyPaid ? 'Tagihan sudah lunas' : (paidRes.error || 'Tagihan berubah saat dibayar'), 409);
      e.alreadyPaid = Boolean(paidRes.alreadyPaid);
      throw e;
    }

    return { id: Number(ins.lastInsertRowid), before, after, cost, fee, paidEventNo: paidRes.paidEventNo || 1 };
  });

  const tx = billingSvc.withDeferredPaidEffects ? billingSvc.withDeferredPaidEffects(run) : run();
  // Audit32: notifikasi SESUDAH transaksi luar commit.
  try {
    const payNotify = require('./paymentNotifyService');
    payNotify.notifyPaymentAdmin({
      dedupeKey: require('./moneyAudit34Service').invoicePaidDedupeKey(inv.id, tx.paidEventNo || 1), type: 'payment',
      title: `💰 Pembayaran lunas INV-${inv.id}`,
      body: `${inv.customer_name || 'Pelanggan'} ${payNotify.rupiah(inv.amount)} via Agent ${agent.name}.`,
      speech: `Pembayaran tagihan lunas via seller.`,
      payload: { invoiceId: inv.id, customerId: inv.customer_id, amount: inv.amount },
      text: `✅ *PEMBAYARAN LUNAS*\n\n🧾 *Invoice:* INV-${inv.id}\n💰 *Nominal:* ${payNotify.rupiah(inv.amount)}\n🏷️ *Via:* Agent ${agent.name}`
    });
  } catch (_) {}
  const customer = customerSvc.getCustomerById(inv.customer_id);
  let unisolated = false;
  let unisolateStatus = 'tidak_perlu';
  if (!customer) {
    unisolated = null; unisolateStatus = 'belum_terbaca';
  } else if (require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(customer.status)) { // Audit46 #1
    const freshCustomer = customerSvc.getAllCustomers().find(c => c.id === inv.customer_id);
    if (!freshCustomer || freshCustomer.due_unpaid_count === null ||
        freshCustomer.due_unpaid_count === undefined) {
      unisolated = null; unisolateStatus = 'belum_terbaca';
    } else if (freshCustomer.due_unpaid_count > 0) {
      unisolateStatus = 'masih_ada_tunggakan';
    } else {
      try {
        const act42 = require('../utils/activateResult')
          .interpretActivateResult(
            await customerSvc.activateCustomer(inv.customer_id));
        unisolated = act42.unisolated;
        unisolateStatus = act42.status;
      } catch (_) {
        // Pembayaran + potong saldo SUDAH tercatat: gagal buka
        // isolir dilaporkan, bukan melempar error seolah gagal bayar.
        unisolated = false; unisolateStatus = 'gagal';
      }
    }
  }

  return { invoice: billingSvc.getInvoiceById(inv.id) || inv,
    agent: getAgentById(agentId), tx, unisolated, unisolateStatus };
}


// Panjang tepat satu sumber web/API (tanpa lantai 4).
function genCode(len, charset) {
  return generateVoucherCode(len, charset);
}

async function sellVoucherAsAgent(agentId, priceId, opts = {}) {
  // Nomor pembeli diperiksa SEBELUM voucher dibuat/saldo
  // terpotong (semua jalur: APK, web, WA bot). Kosong = tanpa WA.
  const buyerCheck = moneyPolicy.validateBuyerPhoneId(
    opts.buyer_phone ?? opts.buyerPhone ?? '');
  if (!buyerCheck.ok) throw moneyPolicy.noEffectError(buyerCheck.error, 400);
  opts = { ...opts, buyer_phone: buyerCheck.phone };
  // Audit35 integrasi: maintenance sebelum saldo/MikroTik.
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'penjualan voucher seller');
  } catch (e) { e.definiteNoEffect = true; throw e; }
  // Uang integer-safe (audit16): ID/harga/saldo pecahan atau di luar
  // safe-integer ditolak SEBELUM user MikroTik dibuat / saldo dipotong.
  agentId = moneyStatus42.strictPositiveId44(agentId);
  if (agentId === null) throw moneyPolicy.noEffectError('Akun agent tidak aktif');
  const agent = getAgentById(agentId);
  if (!agent || !moneyStatus42.isMoneyBooleanTrue(agent.is_active)) throw moneyPolicy.noEffectError('Akun agent tidak aktif');

  let price = null;
  let pkgMeta = null;

  // ID harga ber-namespace: custom:<agent_hotspot_prices.id> vs
  // pkg:<voucher_packages.id>. ID numerik lama hanya diterima bila
  // tidak ambigu di daftar harga seller ini; ambigu = minta muat ulang
  // (jangan menebak sumber harga/router yang salah).
  const rawPriceId = String(priceId ?? '').trim();
  const nsMatch = rawPriceId.match(/^(custom|pkg|package):(\d+)$/i);
  let source = nsMatch ? (nsMatch[1].toLowerCase() === 'custom' ? 'custom' : 'pkg') : null;
  let numericPriceId = moneyStatus42.strictPositiveId44(nsMatch ? nsMatch[2] : rawPriceId) ?? 0; // '1e2' bukan harga 100
  if (!Number.isSafeInteger(numericPriceId) || numericPriceId <= 0) {
    throw moneyPolicy.noEffectError('Paket voucher hotspot tidak ditemukan atau belum aktif di pengaturan');
  }
  if (!source && numericPriceId > 0) {
    const listed = getAgentPrices(agentId).filter(r =>
      Number(String(r.price_key || r.id).split(':').pop()) === numericPriceId);
    const sources = [...new Set(listed.map(r => String(r.price_key || '').split(':')[0]))];
    if (sources.length > 1) {
      throw moneyPolicy.noEffectError('Daftar harga berubah/ambigu, muat ulang daftar harga voucher lalu pilih lagi.');
    }
    if (sources.length === 1) source = sources[0];
  }
  if (!numericPriceId || !source) throw moneyPolicy.noEffectError('Paket voucher hotspot tidak ditemukan atau belum aktif di pengaturan');

  if (source === 'custom') {
    price = db.prepare(`
      SELECT p.*, r.name AS router_name
      FROM agent_hotspot_prices p
      LEFT JOIN routers r ON r.id = p.router_id
      WHERE p.id = ? AND p.agent_id = ? AND ${moneyStatus42.moneyBooleanSql('p.is_active')}
    `).get(numericPriceId, agentId);
    if (price) {
      price = { ...price, price_key: `custom:${price.id}`, price_id: `custom:${price.id}`, custom_id: price.id };
      // Satu sumber Paket Voucher: bila Paket master router+profile
      // sama ada, validity/prefix/panjang/charset mengikuti Paket
      // hasil sinkron Mikhmon (sama daftar harga yang tampil),
      // bukan baris harga custom lama yang bisa basi. Harga
      // beli/jual custom tetap ketetapan admin untuk seller ini.
      const masterPkg = db.prepare(
        'SELECT * FROM voucher_packages WHERE router_id IS ? AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?)) LIMIT 1'
      ).get(price.router_id ?? null, price.profile_name);
      if (masterPkg) {
        pkgMeta = masterPkg;
        price = { ...price,
          package_id: masterPkg.id,
          package_price: Math.max(0, Number(masterPkg.price || 0)),
          master_price: Math.max(0, Number(masterPkg.price || 0)),
          buy_price_source: 'khusus', sell_price_source: 'khusus',
          validity: masterPkg.validity,
          prefix: masterPkg.prefix || '',
          code_length: voucherCodeMetadata(masterPkg).code_length,
          charset: masterPkg.charset || 'numbers',
          metadata_source: 'paket' };
      }
    }
  } else {
    const vp = db.prepare(`
      SELECT vp.*, r.name AS router_name
      FROM voucher_packages vp
      LEFT JOIN routers r ON r.id = vp.router_id
      WHERE vp.id = ? AND ${moneyStatus42.moneyBooleanSql('vp.is_active')}
    `).get(numericPriceId);
    if (vp) {
      // Paket custom seller untuk router+profile ini menang atas harga
      // paket umum, sama seperti daftar harga yang ditampilkan.
      const custom = db.prepare(`
        SELECT p.*, r.name AS router_name FROM agent_hotspot_prices p
        LEFT JOIN routers r ON r.id = p.router_id
        WHERE p.agent_id = ? AND p.router_id IS ? AND LOWER(TRIM(p.profile_name)) = LOWER(TRIM(?))
      `).get(agentId, vp.router_id ?? null, vp.profile_name);
      if (custom && !moneyStatus42.isMoneyBooleanTrue(custom.is_active)) {
        throw moneyPolicy.noEffectError('Paket voucher ini dinonaktifkan untuk seller ini.');
      }
      pkgMeta = vp;
      const sellPrice = custom ? Math.max(0, Number(custom.sell_price || 0)) : Math.max(0, Number(vp.price || 0));
      // Harga beli: custom bila ada; tanpa custom = Harga
      // Utama/Mikhmon persis. Komisi Tagihan PPPoE dan 10%
      // TIDAK dikarang jadi diskon voucher.
      const buyPrice = sellerBuyPrice.resolveSellerBuyPrice({
        hasCustom: Boolean(custom),
        customBuyPrice: custom ? custom.buy_price : null,
        masterPrice: vp.price }).buyPrice;
      price = {
        id: custom ? custom.id : vp.id,
        price_key: custom ? `custom:${custom.id}` : `pkg:${vp.id}`,
        price_id: custom ? `custom:${custom.id}` : `pkg:${vp.id}`,
        custom_id: custom ? custom.id : null,
        package_id: vp.id,
        agent_id: agentId,
        router_id: vp.router_id,
        profile_name: vp.profile_name,
        validity: vp.validity,
        package_price: Math.max(0, Number(vp.price || 0)),
        master_price: Math.max(0, Number(vp.price || 0)),
        metadata_source: 'paket',
        buy_price: buyPrice,
        buy_price_source: custom ? 'khusus' : 'utama',
        sell_price: sellPrice,
        sell_price_source: custom ? 'khusus' : 'utama',
        is_active: 1,
        router_name: vp.router_name || 'Hotspot',
        prefix: vp.prefix || '',
        code_length: voucherCodeMetadata(vp).code_length,
        charset: vp.charset || 'numbers'
      };
    }
  }

  if (price && !pkgMeta) {
    const master = db.prepare('SELECT is_active FROM voucher_packages WHERE router_id IS ? AND profile_name=? LIMIT 1').get(price.router_id ?? null, price.profile_name);
    if (master && !moneyStatus42.isMoneyBooleanTrue(master.is_active)) throw moneyPolicy.noEffectError('Paket voucher ini nonaktif dan tidak bisa dijual.');
  }
  if (!price) throw moneyPolicy.noEffectError('Paket voucher hotspot tidak ditemukan atau belum aktif di pengaturan');
  // Router seller terkunci: harga router lain tidak boleh dipakai,
  // harga global (router kosong) mengikuti router seller.
  if (agent.router_id && price.router_id &&
      Number(price.router_id) !== Number(agent.router_id)) {
    throw moneyPolicy.noEffectError('Paket voucher ini untuk router lain, bukan router seller ini.');
  }

  const buyPrice = Number(price.buy_price);
  const sellPrice = Number(price.sell_price);
  if (!Number.isSafeInteger(buyPrice) || buyPrice <= 0) {
    throw moneyPolicy.noEffectError('Harga beli belum valid (wajib rupiah bulat). Periksa paket voucher.');
  }
  if (!Number.isSafeInteger(sellPrice) || sellPrice <= 0) {
    throw moneyPolicy.noEffectError('Harga jual voucher belum valid (wajib rupiah bulat di atas Rp0). Periksa paket voucher.');
  }
  if (buyPrice > sellPrice) throw moneyPolicy.noEffectError('Harga beli seller lebih besar dari harga jual; penjualan ditolak, periksa harga paket.');
  if (!String(price.validity || '').trim() || !(parseVoucherValiditySeconds(price.validity) > 0))
    throw moneyPolicy.noEffectError('Masa aktif paket voucher tidak valid; penjualan ditolak sebelum saldo dipotong.');

  // Seller generate diarahkan ke MikroTik Voucher paketnya; paket
  // yang terlanjur menunjuk PPPoE ditolak sebelum saldo terpotong.
  const routerId = mikrotikSvc.lockedVoucherRouterId(
    price.router_id ?? agent.router_id ?? null);
  // Cek saldo SEBELUM membuat user MikroTik: saldo kurang tidak boleh
  // meninggalkan voucher yatim yang belum terbayar.
  const agentBalance = Number(agent.balance);
  if (!Number.isSafeInteger(agentBalance)) throw moneyPolicy.noEffectError('Saldo seller belum terbaca utuh (wajib rupiah bulat); voucher tidak dibuat dan saldo tidak dipotong.');
  if (agentBalance < buyPrice) throw moneyPolicy.noEffectError('Saldo agent tidak cukup');
  const profileName = String(price.profile_name || '').trim();

  // Audit32: validity dari paket tujuan saja (on-login MikroTik
  // tidak mengalahkan paket); profile wajib terbukti ada.
  const validity = String(price.validity || '').trim();
  let profiles;
  try { profiles = await mikrotikSvc.getHotspotUserProfiles(routerId); }
  catch (e) { e.definiteNoEffect = true; throw e; }
  const prof = (profiles || []).find(p => p && p.name === profileName);
  if (!prof) throw moneyPolicy.noEffectError('Profile hotspot paket tidak ditemukan di router tujuan; voucher tidak dibuat.');
  // Konflik Paket Voucher vs on-login Mikhmon diberi label jujur
  // di struk; harga/validity yang dipakai tetap Paket Voucher.
  const metadataConflictLabel = pkgMeta
    ? voucherMetadataConflictLabel(resolveVoucherProfileMetadata(
        prof, { price: pkgMeta.price, validity: pkgMeta.validity }))
    : null;

  // Inti kode seller wajib kuat (sama kasir/fulfillment): paket
  // berprefix panjang/kode pendek ditolak SEBELUM MikroTik/saldo,
  // bukan dibuatkan voucher mudah ditebak.
  let codeOpts;
  try { codeOpts = resolveVoucherCodeOptions(
    { charset: opts.charset, prefix: opts.prefix, code_length: opts.code_length },
    { charset: price.charset || pkgMeta?.charset,
      prefix: price.prefix || pkgMeta?.prefix,
      code_length: price.code_length || pkgMeta?.code_length },
    { strongCore: true }); } catch (e) { e.definiteNoEffect = true; throw e; }
  const charset = codeOpts.charset;
  const prefix = codeOpts.prefix;
  const length = codeOpts.codeLength;

  // Fondasi remc otomatis tanpa konfirmasi sebelum user dibuat
  // dan sebelum saldo dipotong: penjualan seller di profil rem
  // lama sebelumnya berhasil tetapi record omzet tidak tercatat.
  // Gagal perbaikan = definiteNoEffect, saldo utuh, user tidak
  // dibuat. Profil sudah remc tidak diubah.
  await ensureVoucherProfileFoundation({
    profile: prof, routerId, pkg: pkgMeta, mikrotikService: mikrotikSvc,
    audit: ({ action, entityType, entityId, details }) =>
      require('./auditTrailService').logAuditTrail({
        action, entity_type: entityType,
        entity_id: String(entityId ?? ''),
        actor_type: 'agent', actor_id: String(agentId),
        actor_name: agent.name || agent.username || 'Seller',
        details: { ...details, via: 'seller' } })
  });

  let created = null;
  let attempt = 0;
  while (attempt < 10) {
    attempt++;
    const code = prefix + genCode(length - prefix.length, charset); // total tepat length
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String(now.getFullYear()).slice(-2);
    const agentName = String(agent.name || agent.username || 'Agent').trim().replace(/\s+/g, '_');
    const comment = `vc-${agentName}-${dd}.${mm}.${yy}` + (validity ? ` ${validity}` : '');
    const password = code; // untuk hotspot voucher, username = password = code
    const userData = { server: 'all', name: code, password, profile: profileName, comment };
    if (validity) userData['limit-uptime'] = validity;

    try {
      await mikrotikSvc.addHotspotUser(userData, routerId);
      created = { code, password, comment };
      break;
    } catch (e) {
      const msg = String(e?.message || e || '').toLowerCase();
      const isDup = msg.includes('already') || msg.includes('exist') || msg.includes('duplicate');
      if (isDup) continue;
      // Audit32 timeout: user mungkin sudah tercipta. Cek keberadaan
      // kode yang sama sebelum retry/buat baru (idempoten per kode).
      try {
        const existingUser = await mikrotikSvc.getHotspotUserByName(code, routerId);
        if (existingUser && String(existingUser.comment || '') === comment) {
          created = { code, password, comment }; break;
        }
        if (existingUser) continue;
      } catch (_) {
        try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'voucher_orphan_check_failed', entityType: 'agent_voucher', entityId: agentId,
          reason: 'Pembuatan voucher seller timeout dan keberadaan user MikroTik belum terbaca; periksa orphan sebelum retry.',
          dedupeKey: 'orphan-agent:' + code }); } catch (_) {}
      }
      throw e;
    }
  }
  if (!created) throw new Error('Gagal membuat voucher (kode duplikat terlalu sering)');

  const run = db.transaction(() => {
    // Cek ulang di transaksi akhir (audit16): seller/paket bisa
    // dinonaktifkan selagi user MikroTik dibuat; saldo dibaca ulang
    // integer-safe dan update bersyarat saldo+aktif persis, jadi
    // perubahan bersamaan tidak tertimpa diam-diam.
    const fresh = getAgentById(agentId);
    if (!fresh || !moneyStatus42.isMoneyBooleanTrue(fresh.is_active)) throw new Error('Akun agent tidak aktif');
    const priceStillActive = price.custom_id
      ? db.prepare(`SELECT id FROM agent_hotspot_prices WHERE id = ? AND agent_id = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}`)
          .get(price.custom_id, agentId)
      : (price.package_id
        ? db.prepare(`SELECT id FROM voucher_packages WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}`)
            .get(price.package_id)
        : null);
    if (!priceStillActive) {
      throw new Error('Paket voucher ini baru saja dinonaktifkan; voucher dibatalkan dan saldo tidak dipotong.');
    }
    // Audit32: harga/profile/router/validity/fee berubah selama
    // pembuatan MikroTik = batalkan (orphan dibersihkan pemanggil).
    const freshPriceRow = price.custom_id
      ? db.prepare('SELECT * FROM agent_hotspot_prices WHERE id=? AND agent_id=?').get(price.custom_id, agentId)
      : (price.package_id ? db.prepare('SELECT * FROM voucher_packages WHERE id=?').get(price.package_id) : null);
    // Validity satu sumber Paket master: cek ulang ke Paket, bukan
    // baris harga custom yang validity-nya bisa basi.
    const freshPkgRow = price.package_id
      ? db.prepare('SELECT * FROM voucher_packages WHERE id=?')
          .get(price.package_id)
      : null;
    if (price.package_id && (!freshPkgRow ||
        !moneyStatus42.isMoneyBooleanTrue(freshPkgRow.is_active))) {
      throw new Error('Paket voucher ini baru saja dinonaktifkan; voucher dibatalkan dan saldo tidak dipotong.');
    }
    if (freshPriceRow) {
      const fpBuy = price.custom_id ? Number(freshPriceRow.buy_price) : buyPrice;
      const fpSell = price.custom_id ? Number(freshPriceRow.sell_price) : Number(freshPriceRow.price);
      const fpValidity = freshPkgRow ? freshPkgRow.validity
        : freshPriceRow.validity;
      if (fpBuy !== buyPrice || fpSell !== sellPrice ||
          String(freshPriceRow.profile_name || '') !== profileName ||
          String(fpValidity || '') !== validity ||
          Number(freshPriceRow.router_id || 0) !== Number(price.router_id || 0)) {
        throw new Error('Harga/profile/router/masa aktif paket berubah saat voucher dibuat; dibatalkan, muat ulang daftar harga.');
      }
      // billing_fee (Komisi Tagihan PPPoE) tidak memengaruhi
      // harga beli voucher, jadi perubahannya saat voucher
      // dibuat tidak membatalkan penjualan ini.
    }
    if (!price.package_id) {
      const master = db.prepare(
        'SELECT is_active FROM voucher_packages WHERE router_id IS ? AND profile_name = ? LIMIT 1'
      ).get(price.router_id ?? null, price.profile_name);
      if (master && !moneyStatus42.isMoneyBooleanTrue(master.is_active)) {
        throw new Error('Paket voucher ini baru saja dinonaktifkan; voucher dibatalkan dan saldo tidak dipotong.');
      }
    }
    const before = Number(fresh.balance);
    if (!Number.isSafeInteger(before)) throw new Error('Saldo seller belum terbaca utuh (wajib rupiah bulat); saldo tidak dipotong.');
    if (before < buyPrice) throw new Error('Saldo agent tidak cukup');

    const after = before - buyPrice;
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new Error('Saldo sesudah potong tidak sah; saldo tidak dipotong.');
    }
    const upd = db.prepare(
      `UPDATE agents SET balance = ? WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active')} AND balance = ?`
    ).run(after, agentId, before);
    if (!upd || upd.changes !== 1) {
      throw new Error('Saldo/status seller berubah bersamaan; voucher dibatalkan dan saldo tidak dipotong.');
    }

    const insertTx = db.prepare(
      `
      INSERT INTO agent_transactions (
        agent_id, type, router_id, profile_name,
        voucher_code, voucher_password,
        amount_invoice, amount_buy, amount_sell, fee,
        balance_before, balance_after, note
      ) VALUES (?, 'voucher_sale', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    `
    );
    const ins = insertTx.run(
      agentId,
      routerId,
      profileName,
      created.code,
      created.password,
      buyPrice,
      sellPrice,
      Math.max(0, sellPrice - buyPrice),
      before,
      after,
      `Voucher hotspot ${profileName} (${price.router_name || 'router'})`
    );

    return { id: Number(ins.lastInsertRowid), before, after };
  });

  let tx;
  try {
    tx = run();
  } catch (dbErr) {
    // DB gagal sesudah user MikroTik terbuat: hapus kembali user itu
    // (hanya bila comment-nya cocok) agar tidak ada voucher gratis.
    try {
      const orphan = await mikrotikSvc.getHotspotUserByName(created.code, routerId);
      if (orphan && String(orphan.comment || '') === created.comment) {
        await mikrotikSvc.deleteHotspotUser(orphan.id || orphan['.id'], routerId);
      }
    } catch (_) {
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'voucher_orphan_cleanup_failed', entityType: 'agent_voucher', entityId: agentId,
        reason: 'Voucher seller gagal tercatat DB dan pembersihan user MikroTik belum terbukti; hapus orphan manual.',
        dedupeKey: 'orphan-cleanup-agent:' + created.code }); } catch (_) {}
    }
    throw dbErr;
  }

  // Laporan voucher terjual seller: Telegram + aplikasi saja (Imam 22 Des 2026,
  // WA admin spam). WA pembeli tetap jalur biasa; transaksi/saldo tidak berubah.
  try {
    require('./paymentNotifyService').notifyPaymentAdmin({
      dedupeKey: `payment:agent-voucher-sale:${tx.id}`, type: 'seller_voucher_sale', whatsapp: false,
      title: `💰 Voucher terjual seller #${tx.id}`,
      // Label eksplisit, saldo tersisa angka nyata sesudah potong
      // (tx.after), bukan tebakan dari harga jual/potong saldo.
      body: `${agent.name} menjual voucher ${profileName}. Harga jual Rp ${sellPrice.toLocaleString('id-ID')}, potong saldo Rp ${buyPrice.toLocaleString('id-ID')}, saldo tersisa Rp ${Number(tx.after || 0).toLocaleString('id-ID')}.`,
      speech: `Voucher ${profileName} terjual oleh seller ${agent.name}.`,
      payload: { agentId, txId: tx.id, amount: sellPrice, sellPrice, buyPrice,
        balanceAfter: Number(tx.after || 0), profile: profileName, sellerVoucherSale: true },
      text: `✅ *VOUCHER TERJUAL SELLER*\n\n👤 *Seller:* ${agent.name}\n📦 *Paket:* ${profileName}\n💰 *Harga jual:* Rp ${sellPrice.toLocaleString('id-ID')}\n💳 *Potong saldo:* Rp ${buyPrice.toLocaleString('id-ID')}\n🏦 *Saldo tersisa:* Rp ${Number(tx.after || 0).toLocaleString('id-ID')}`
    });
  } catch (_) {}

  return {
    agent: getAgentById(agentId),
    price: { ...price, validity,
      metadata_conflict_label: metadataConflictLabel },
    voucher: created,
    tx,
    receipt: {
      profile: profileName,
      router: price.router_name || '',
      code: created.code,
      password: created.password,
      validity,
      sell_price: sellPrice,
      metadata_source: price.metadata_source || null,
      metadata_conflict_label: metadataConflictLabel
    }
  };
}

function genDigiflazzRefId(agentId) {
  const aId = Number(agentId || 0) || 0;
  return `AG-${aId}-${Date.now()}-${crypto.randomInt(10000, 100000)}`;
}

function refundAgentBalance(agentId, amount, note) {
  const delta = (typeof amount === 'number' && Number.isSafeInteger(amount)) ? amount : NaN;
  if (!Number.isSafeInteger(delta) || delta <= 0 || delta > 100000000) return null;

  const run = db.transaction(() => {
    const fresh = getAgentById(agentId);
    if (!fresh) throw new Error('Agent tidak ditemukan');
    const before = Number(fresh.balance || 0);
    if (!Number.isSafeInteger(before) || before < 0) throw new Error('Saldo seller belum terbaca utuh.');
    const after = before + delta;
    if (db.prepare('UPDATE agents SET balance = ? WHERE id = ? AND balance=?').run(after, agentId, before).changes !== 1)
      throw new Error('Saldo seller berubah bersamaan.');
    const ins = db.prepare(
      `
      INSERT INTO agent_transactions (
        agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note
      ) VALUES (?, 'refund', ?, ?, 0, ?, ?, ?)
    `
    ).run(agentId, delta, delta, before, after, String(note || 'Refund'));
    return { id: Number(ins.lastInsertRowid || 0), before, after };
  });

  return run();
}

async function buyPulsaAsAgent(agentId, sku, target, opts = {}) {
  const agent = getAgentById(agentId);
  if (!agent || !moneyStatus42.isMoneyBooleanTrue(agent.is_active)) throw new Error('Akun agent tidak aktif');

  const safeSku = String(sku || '').trim();
  const safeTarget = String(target || '').trim().replace(/\s+/g, '');
  if (!safeSku) throw new Error('SKU wajib diisi');
  if (!safeTarget) throw new Error('Nomor tujuan wajib diisi');

  const local = getDigiflazzProductLocalBySku(safeSku);
  const prod = local
    ? {
        buyer_sku_code: local.sku,
        product_name: local.product_name,
        category: local.category,
        brand: local.brand,
        price: Number(local.price_modal || 0)
      }
    : await digiflazzGetProductBySku(safeSku);

  const buyPrice = Math.max(0, Math.floor(Number(prod?.price ?? prod?.buyer_price ?? 0) || 0));
  if (buyPrice <= 0) throw new Error('Harga produk tidak valid');

  const inputSell = Number(opts.sell_price ?? 0) || 0;
  const sellPrice = inputSell > 0
    ? Math.floor(inputSell)
    : local
      ? Math.max(0, Math.floor(Number(local.price_sell || 0) || 0))
      : (buyPrice + Math.max(0, Math.floor(Number(getSetting('digiflazz_markup', 0) || 0))));
  const fee = Math.max(0, sellPrice - buyPrice);
  const refId = genDigiflazzRefId(agentId);

  const run = db.transaction(() => {
    const fresh = getAgentById(agentId);
    const before = Number(fresh.balance || 0);
    if (before < sellPrice) throw new Error('Saldo agent tidak cukup');

    const after = before - sellPrice;
    db.prepare('UPDATE agents SET balance = ? WHERE id = ?').run(after, agentId);

    const insertTx = db.prepare(
      `
      INSERT INTO agent_transactions (
        agent_id, type, provider,
        digi_sku, digi_target, digi_ref_id, digi_status, digi_message, digi_price, digi_refunded,
        amount_invoice, amount_buy, amount_sell, fee,
        balance_before, balance_after, note
      ) VALUES (
        ?, 'pulsa', 'digiflazz',
        ?, ?, ?, 'pending', ?, ?, 0,
        0, ?, ?, ?,
        ?, ?, ?
      )
    `
    );

    const ins = insertTx.run(
      agentId,
      safeSku,
      safeTarget,
      refId,
      'Transaksi dibuat, menunggu konfirmasi provider.',
      buyPrice,
      buyPrice,
      sellPrice,
      fee,
      before,
      after,
      `Digiflazz ${safeSku} ke ${safeTarget}`
    );

    return { id: Number(ins.lastInsertRowid || 0), before, after };
  });

  const localTx = run();

  let vendor = null;
  let finalStatus = 'pending';
  let vendorMessage = '';
  try {
    vendor = await digiflazzCreateTransaction({ sku: safeSku, target: safeTarget, refId });
    finalStatus = normalizeDigiflazzStatus(vendor?.status);
    vendorMessage = String(vendor?.message || '').trim();
    const vendorPrice = Math.max(0, Math.floor(Number(vendor?.price || 0) || 0));

    db.prepare(
      `
      UPDATE agent_transactions
      SET digi_trx_id = ?, digi_sn = ?, digi_status = ?, digi_message = ?, digi_price = CASE WHEN ? > 0 THEN ? ELSE digi_price END
      WHERE id = ? AND agent_id = ?
    `
    ).run(
      String(vendor?.trx_id || ''),
      String(vendor?.sn || ''),
      finalStatus,
      vendorMessage,
      vendorPrice,
      vendorPrice,
      localTx.id,
      agentId
    );

    if (finalStatus === 'failed') {
      const refundRun = db.transaction(() => {
        const row = db.prepare('SELECT id, amount_sell, digi_refunded, digi_ref_id FROM agent_transactions WHERE id=? AND agent_id=?')
          .get(localTx.id, agentId);
        if (!row) return;
        // Audit35 S15: klaim refund atomik SEBELUM kredit saldo.
        const claim35 = db.prepare('UPDATE agent_transactions SET digi_refunded = 1 WHERE id = ? AND agent_id = ? AND COALESCE(digi_refunded,0)=0').run(localTx.id, agentId);
        if (claim35.changes !== 1) return;
        refundAgentBalance(agentId, Number(row.amount_sell || 0), `REFUND Digiflazz gagal (tx#${row.id} ref=${row.digi_ref_id || refId})`);
        try { require('./moneyAudit34Service').recordCashLedger(db, {
          kind: 'refund_digiflazz', amount: -Number(row.amount_sell || 0),
          entityType: 'agent_transaction', entityId: row.id,
          dedupeKey: 'cash:digi-refund:' + row.id, note: 'Refund Digiflazz historis' }); } catch (_) {}
      });
      refundRun();
    }
  } catch (e) {
    vendorMessage = String(e?.message || e || '').trim();
    db.prepare(
      `
      UPDATE agent_transactions
      SET digi_status = 'pending', digi_message = ?
      WHERE id = ? AND agent_id = ?
    `
    ).run(
      vendorMessage ? `Provider error: ${vendorMessage}` : 'Provider error',
      localTx.id,
      agentId
    );
  }

  const tx = getAgentTransactionById(agentId, localTx.id);
  return { agent: getAgentById(agentId), tx, product: prod, vendor };
}

async function checkPulsaStatusAsAgent(agentId, txId) {
  const tx = getAgentTransactionById(agentId, txId);
  if (!tx) throw new Error('Transaksi tidak ditemukan');
  if (tx.type !== 'pulsa' || String(tx.provider || '').toLowerCase() !== 'digiflazz') {
    throw new Error('Transaksi ini bukan transaksi Digiflazz');
  }
  const sku = String(tx.digi_sku || '').trim();
  const target = String(tx.digi_target || '').trim();
  const refId = String(tx.digi_ref_id || '').trim();
  if (!sku || !target || !refId) throw new Error('Data transaksi tidak lengkap');

  const vendor = await digiflazzCreateTransaction({ sku, target, refId });
  const nextStatus = normalizeDigiflazzStatus(vendor?.status);
  // Audit35 S15: status terminal sukses tidak berbalik gagal/refund.
  const term35 = require('./moneyAudit35Service').digiflazzTerminalDecision({
    currentStatus: tx.digi_status, nextStatus, refunded: tx.digi_refunded });
  if (term35.action === 'review') {
    try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
      kind: 'digiflazz_terminal_reversed', entityType: 'agent_transaction',
      entityId: tx.id, amount: tx.amount_sell, reason: term35.message,
      dedupeKey: 'digi-terminal:' + tx.id + ':' + nextStatus }); } catch (_) {}
    return { agent: getAgentById(agentId), tx: getAgentTransactionById(agentId, tx.id),
      vendor, review: true, message: term35.message };
  }
  const nextMsg = String(vendor?.message || '').trim();
  const vendorPrice = Math.max(0, Math.floor(Number(vendor?.price || 0) || 0));

  db.prepare(
    `
    UPDATE agent_transactions
    SET digi_trx_id = ?, digi_sn = ?, digi_status = ?, digi_message = ?, digi_price = CASE WHEN ? > 0 THEN ? ELSE digi_price END
    WHERE id = ? AND agent_id = ?
  `
  ).run(
    String(vendor?.trx_id || ''),
    String(vendor?.sn || ''),
    nextStatus,
    nextMsg,
    vendorPrice,
    vendorPrice,
    tx.id,
    agentId
  );

  if (nextStatus === 'failed') {
    const refundRun = db.transaction(() => {
      const row = db.prepare('SELECT id, amount_sell, digi_refunded, digi_ref_id FROM agent_transactions WHERE id=? AND agent_id=?')
        .get(tx.id, agentId);
      if (!row) return;
      const claim35 = db.prepare('UPDATE agent_transactions SET digi_refunded = 1 WHERE id = ? AND agent_id = ? AND COALESCE(digi_refunded,0)=0').run(tx.id, agentId);
      if (claim35.changes !== 1) return;
      refundAgentBalance(agentId, Number(row.amount_sell || 0), `REFUND Digiflazz gagal (tx#${row.id} ref=${row.digi_ref_id || refId})`);
      try { require('./moneyAudit34Service').recordCashLedger(db, {
        kind: 'refund_digiflazz', amount: -Number(row.amount_sell || 0),
        entityType: 'agent_transaction', entityId: row.id,
        dedupeKey: 'cash:digi-refund:' + row.id, note: 'Refund Digiflazz historis' }); } catch (_) {}
    });
    refundRun();
  }

  return { agent: getAgentById(agentId), tx: getAgentTransactionById(agentId, tx.id), vendor };
}

function makeStaffRefId(prefix = 'ADM') {
  const p = String(prefix || 'ADM').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 6) || 'ADM';
  return `${p}${Date.now()}${crypto.randomInt(100, 1000)}`;
}

function getDigiflazzStaffTransactionById(id) {
  const txId = Number(id || 0);
  if (!Number.isFinite(txId) || txId <= 0) return null;
  return db.prepare('SELECT * FROM digiflazz_staff_transactions WHERE id = ?').get(txId);
}

async function buyPulsaAsAdmin({ sku, target, actorPhone = '', actorName = '', refId: customRefId = '' } = {}) {
  const safeSku = String(sku || '').trim();
  const safeTarget = String(target || '').trim();
  if (!safeSku) throw new Error('SKU tidak valid');
  if (!safeTarget) throw new Error('Target tidak valid');

  const prod = getDigiflazzProductLocalBySku(safeSku) || await digiflazzGetProductBySku(safeSku);
  const refId = customRefId ? String(customRefId).trim() : makeStaffRefId('ADM');

  let vendor = null;
  let status = 'pending';
  let vendorMessage = '';
  let trxId = '';
  let sn = '';
  let vendorPrice = Math.max(0, Math.floor(Number(prod?.price || prod?.buyer_price || 0) || 0));
  try {
    vendor = await digiflazzCreateTransaction({ sku: safeSku, target: safeTarget, refId });
    status = normalizeDigiflazzStatus(vendor?.status);
    vendorMessage = String(vendor?.message || '').trim();
    trxId = String(vendor?.trx_id || '').trim();
    sn = String(vendor?.sn || '').trim();
    vendorPrice = Math.max(0, Math.floor(Number(vendor?.price || 0) || 0)) || vendorPrice;
  } catch (e) {
    vendorMessage = String(e?.message || e || '').trim();
    status = 'pending';
  }

  const ins = db.prepare(`
    INSERT INTO digiflazz_staff_transactions
    (role, actor_phone, actor_name, sku, target, ref_id, trx_id, sn, status, message, price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'admin',
    String(actorPhone || '').trim(),
    String(actorName || '').trim(),
    safeSku,
    safeTarget,
    refId,
    trxId,
    sn,
    status,
    vendorMessage ? vendorMessage : (status === 'pending' ? 'Pending' : ''),
    vendorPrice
  );

  const tx = getDigiflazzStaffTransactionById(Number(ins.lastInsertRowid || 0));
  return { tx, product: prod, vendor, refId };
}

async function checkPulsaStatusAsAdmin(txId) {
  const tx = getDigiflazzStaffTransactionById(txId);
  if (!tx) throw new Error('Transaksi tidak ditemukan');
  if (String(tx.role || '').toLowerCase() !== 'admin') throw new Error('Transaksi ini bukan transaksi admin');
  const sku = String(tx.sku || '').trim();
  const target = String(tx.target || '').trim();
  const refId = String(tx.ref_id || '').trim();
  if (!sku || !target || !refId) throw new Error('Data transaksi tidak lengkap');

  const vendor = await digiflazzCreateTransaction({ sku, target, refId });
  const nextStatus = normalizeDigiflazzStatus(vendor?.status);
  const nextMsg = String(vendor?.message || '').trim();
  const vendorPrice = Math.max(0, Math.floor(Number(vendor?.price || 0) || 0));

  db.prepare(`
    UPDATE digiflazz_staff_transactions
    SET trx_id = ?, sn = ?, status = ?, message = ?, price = CASE WHEN ? > 0 THEN ? ELSE price END
    WHERE id = ?
  `).run(
    String(vendor?.trx_id || '').trim(),
    String(vendor?.sn || '').trim(),
    nextStatus,
    nextMsg,
    vendorPrice,
    vendorPrice,
    Number(tx.id)
  );

  return { tx: getDigiflazzStaffTransactionById(tx.id), vendor };
}

/**
 * Harga satuan piutang voucher fisik seller: custom bila ada,
 * selain itu Harga Utama/Mikhmon. Snapshot batch lama > 0 yang
 * diteruskan menang apa adanya (tidak diubah paksa). Dipakai
 * jalur pembuatan batch fisik/piutang agar satu definisi dengan
 * daftar harga seller; lihat utils/sellerBuyPrice.
 */
function getSellerPhysicalUnitPrice(agentId, routerId, profileName,
  snapshotPrice = null) {
  return sellerBuyPrice.resolveSellerPhysicalUnitPrice(db, {
    agentId, routerId, profileName, snapshotPrice });
}
function getPhysicalReceivableUnitPrice(batch) {
  return sellerBuyPrice.physicalReceivableUnitPrice(db, batch);
}

module.exports = {
  authenticate,
  getAllAgents,
  getAgentById,
  getAgentByPhone,
  validateAgentPhone,
  createAgent,
  updateAgent,
  deleteAgent, deactivateAgent,
  topupAgent,
  getAgentPrices,
  getSellerPhysicalUnitPrice,
  getPhysicalReceivableUnitPrice,
  resetAgentHotspotPrices,
  upsertAgentHotspotPrice,
  updateAgentPricesBatch,
  deleteAgentHotspotPrice,
  listAgentTransactions, countAgentTransactions,
  summarizeAgentTransactions,
  sellerBalanceReconciliation,
  getAgentTransactionById,
  payInvoiceAsAgent,
  sellVoucherAsAgent,
  buyPulsaAsAgent,
  checkPulsaStatusAsAgent,
  buyPulsaAsAdmin,
  checkPulsaStatusAsAdmin,
  digiflazzCheckBalance,
  listDigiflazzProducts,
  listDigiflazzCategories,
  listDigiflazzBrands
};
