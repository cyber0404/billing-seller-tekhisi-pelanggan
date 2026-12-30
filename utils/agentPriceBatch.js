'use strict';
/**
 * Audit40 #3: harga seller + fee SATU transaksi atomik.
 * Dulu route batch menyimpan fee dulu lalu item satu per satu:
 * item gagal di tengah = fee + sebagian harga tersimpan, sisanya
 * tidak, tanpa maintenance/konfirmasi/audit, dan fee tidak valid
 * diam-diam menjadi Rp0 (Math.max(Number||0)).
 * Di sini: maintenance guard -> validasi SEMUA (fee + tiap item,
 * duplikat profil ditolak) -> deteksi berubah -> konfirmasi
 * wajib bila berubah -> satu transaksi (fee + semua harga +
 * audit). Gagal di mana pun = tidak ada yang berubah.
 */
const { parseVoucherValiditySeconds } = require('./mikhmonParser');
const { isMasterFollowingPrice } = require('./sellerBuyPrice');

/** Harga Utama (paket Mikhmon) persis router+profile item.
 * Tabel paket belum ada/ambigu = null (perilaku lama: simpan
 * eksplisit diteruskan, tidak menebak harga utama). */
function findMasterPrice(db, item) {
  try {
    const rows = db.prepare(
      `SELECT price FROM voucher_packages
       WHERE router_id IS ? AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?))
       ORDER BY id ASC LIMIT 2`
    ).all(item.router_id ?? null, item.profile_name);
    if (rows.length !== 1) return null;
    const n = Number(rows[0].price);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch (_) { return null; }
}

function strictAgentMoney(raw, label, { min = 0 } = {}) {
  const n = (typeof raw === 'number' && Number.isSafeInteger(raw)) ? raw
    : (/^-?\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : NaN);
  if (!Number.isSafeInteger(n) || n < min || n > 100000000) {
    const e = new Error(label + ' wajib rupiah bulat ' + min + '..100.000.000.');
    e.statusCode = 400; throw e;
  }
  return n;
}

function validateAgentPriceItem(data) {
  const item = data || {};
  const routerId = item.router_id !== undefined && item.router_id !== null &&
    String(item.router_id).trim() !== ''
    ? require('./moneyStatus').strictPositiveId44(item.router_id) : null; // Audit46 #7
  if (item.router_id !== undefined && item.router_id !== null &&
      String(item.router_id).trim() !== '' && routerId === null) { // Audit46 #7
    const e = new Error('Router harga seller tidak valid.'); e.statusCode = 400; throw e;
  }
  const profileName = String(item.profile_name || '').trim();
  if (!profileName) {
    const e = new Error('Profile hotspot wajib diisi'); e.statusCode = 400; throw e;
  }
  const buyPrice = strictAgentMoney(item.buy_price, 'Harga beli seller', { min: 1 });
  const sellPrice = strictAgentMoney(item.sell_price, 'Harga jual seller', { min: 1 });
  if (buyPrice > sellPrice) {
    const e = new Error('Harga beli tidak boleh lebih besar dari harga jual seller.');
    e.statusCode = 400; throw e;
  }
  const validity = String(item.validity || '').trim().toLowerCase();
  if (validity && !(parseVoucherValiditySeconds(validity) > 0)) {
    const e = new Error('Masa aktif tidak valid. Contoh: 12h, 1d, 7d, 4w, 4w2d.');
    e.statusCode = 400; throw e;
  }
  const isActive = item.is_active !== undefined
    ? (require('./moneyStatus').isMoneyBooleanTrue(item.is_active) ? 1 : 0) : 1; // Audit46 #3
  return { router_id: routerId, profile_name: profileName, validity,
    buy_price: buyPrice, sell_price: sellPrice, is_active: isActive };
}

function findCustomPrice(db, agentId, item) {
  // Audit41: profile sama beda huruf/spasi adalah paket yang sama
  // (daftar harga seller mencocokkan lowercase); baris custom
  // kedua tidak boleh lahir hanya karena '7hari' vs '7Hari'.
  const rows = db.prepare(
    `SELECT * FROM agent_hotspot_prices WHERE agent_id = ?
     AND router_id IS ? AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?))
     ORDER BY id ASC`
  ).all(agentId, item.router_id, item.profile_name);
  if (rows.length > 1) {
    const e = new Error('Harga seller dobel beda huruf untuk paket ' +
      item.profile_name + ' sudah ada di data; perbaiki/hapus salah ' +
      'satu dulu, tidak ada yang disimpan.');
    e.statusCode = 409; throw e;
  }
  return rows[0] || null;
}

function applyAgentPriceBatch(db, agentIdRaw, payload = {}, opts = {}) {
  require('../services/moneyAudit34Service')
    .assertNotMaintenance(db, 'harga seller dan fee');
  const agentId = require('./moneyStatus').strictPositiveId44(agentIdRaw) ?? 0; // Audit46 #7
  if (!Number.isSafeInteger(agentId) || agentId <= 0) {
    const e = new Error('Seller Voucher tidak ditemukan'); e.statusCode = 404; throw e;
  }
  const agent = db.prepare('SELECT id, name, billing_fee FROM agents WHERE id = ?')
    .get(agentId);
  if (!agent) {
    const e = new Error('Seller Voucher tidak ditemukan'); e.statusCode = 404; throw e;
  }
  const hasFee = payload.billing_fee !== undefined &&
    payload.billing_fee !== null && payload.billing_fee !== '';
  const fee = hasFee ? strictAgentMoney(payload.billing_fee, 'Fee seller') : null;
  if (payload.items !== undefined && !Array.isArray(payload.items)) {
    const e = new Error('Daftar harga seller tidak valid.'); e.statusCode = 400; throw e;
  }
  const items = (payload.items || []).map(validateAgentPriceItem);
  const seen = new Set();
  for (const item of items) {
    const key = (item.router_id ?? 'all') + '__' + item.profile_name.toLowerCase();
    if (seen.has(key)) {
      const e = new Error('Harga seller dobel untuk paket ' + item.profile_name +
        ' dalam satu simpan; perbaiki dulu, tidak ada yang disimpan.');
      e.statusCode = 400; throw e;
    }
    seen.add(key);
  }
  const oldFee = Number(agent.billing_fee || 0);
  const feeChanged = hasFee && fee !== oldFee;
  const changes = [];
  // Simpan Semua TIDAK membekukan Harga Utama jadi Khusus:
  // item tanpa custom yang jual=beli=Harga Utama dan aktif
  // dilewati (tetap mengikuti paket utama/Mikhmon bila harga
  // utama berubah). Hanya item yang memang diubah/ditetapkan
  // admin (harga beda dari utama, atau dinonaktifkan untuk
  // seller ini) yang lahir jadi baris custom. Item custom lama
  // yang tidak berubah juga tidak ditulis ulang.
  const skipped = [];
  const toWrite = [];
  for (const item of items) {
    const existing = findCustomPrice(db, agentId, item);
    if (!existing && isMasterFollowingPrice({
      buyPrice: item.buy_price, sellPrice: item.sell_price,
      isActive: item.is_active,
      masterPrice: findMasterPrice(db, item) })) {
      skipped.push({ profile: item.profile_name,
        routerId: item.router_id, reason: 'mengikuti-harga-utama' });
      continue;
    }
    const changed = !existing ||
      Number(existing.buy_price) !== item.buy_price ||
      Number(existing.sell_price) !== item.sell_price ||
      Number(existing.is_active ? 1 : 0) !== item.is_active ||
      String(existing.validity || '').trim().toLowerCase() !== item.validity;
    if (!changed) {
      skipped.push({ profile: item.profile_name,
        routerId: item.router_id, reason: 'khusus-tidak-berubah' });
      continue;
    }
    toWrite.push(item);
    if (changed) {
      changes.push({ profile: item.profile_name, routerId: item.router_id,
        oldBuyPrice: existing ? Number(existing.buy_price) : null,
        newBuyPrice: item.buy_price,
        oldSellPrice: existing ? Number(existing.sell_price) : null,
        newSellPrice: item.sell_price,
        oldIsActive: existing ? (existing.is_active ? 1 : 0) : null,
        newIsActive: item.is_active });
    }
  }
  const changed = feeChanged || changes.length > 0;
  if (changed && !opts.confirm) {
    const e = new Error('Perubahan harga seller/fee wajib konfirmasi ' +
      'pengaturan pembayaran (confirm_money_settings). Harga dan fee lama tidak diubah.');
    e.statusCode = 409; e.confirmRequired = true; throw e;
  }
  const actorName = String(opts.actor?.name || opts.actor || 'Admin').trim() || 'Admin';
  let updatedCount = 0;
  const run = () => {
    if (feeChanged) {
      const r = db.prepare('UPDATE agents SET billing_fee = ? WHERE id = ? AND COALESCE(billing_fee, 0) = ?')
        .run(fee, agentId, oldFee);
      if (r.changes !== 1) {
        const e = new Error('Fee seller berubah bersamaan; muat ulang lalu coba lagi.');
        e.statusCode = 409; throw e;
      }
    }
    for (const item of toWrite) {
      const existing = findCustomPrice(db, agentId, item);
      if (existing) {
        db.prepare(
          'UPDATE agent_hotspot_prices SET validity=?, buy_price=?, sell_price=?, is_active=? WHERE id=?'
        ).run(item.validity, item.buy_price, item.sell_price, item.is_active, existing.id);
      } else {
        db.prepare(
          'INSERT INTO agent_hotspot_prices (agent_id, router_id, profile_name, validity, buy_price, sell_price, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(agentId, item.router_id, item.profile_name, item.validity,
          item.buy_price, item.sell_price, item.is_active);
      }
      updatedCount++;
    }
    if (changed) {
      // Audit DI DALAM transaksi yang sama; audit gagal = semua batal.
      const logged = require('../services/moneyAudit35Service').logMoneyAudit(db, {
        action: 'AGENT_PRICE_FEE_CHANGE', entity_type: 'agent',
        entity_id: String(agentId),
        actor_type: opts.actor?.type || 'admin', actor_name: actorName,
        details: { agentId, agentName: agent.name || '',
          oldFee: feeChanged ? oldFee : null,
          newFee: feeChanged ? fee : null, priceChanges: changes } });
      if (!logged) throw new Error('Audit perubahan harga seller gagal; perubahan dibatalkan.');
    }
  };
  if (typeof db.transaction === 'function') db.transaction(run)();
  else run();
  return { updatedCount, changed, feeChanged, priceChanges: changes,
    skippedCount: skipped.length, skipped,
    oldFee, newFee: hasFee ? fee : oldFee };
}

module.exports = { strictAgentMoney, validateAgentPriceItem, applyAgentPriceBatch };
