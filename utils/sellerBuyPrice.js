'use strict';
/**
 * Harga beli seller + harga satuan piutang fisik: SATU definisi.
 *
 * Aturan (patokan Mikhmon: harga paket utama adalah acuan):
 * - Ada harga khusus (custom) seller untuk paket itu -> harga beli
 *   = buy_price custom persis ketetapan admin (termasuk Rp0 lama:
 *   tampil apa adanya, penjualan ditolak di jalur jual; TIDAK
 *   diganti diam-diam jadi harga utama).
 * - Tidak ada custom -> harga beli = Harga Utama paket
 *   (voucher_packages hasil sinkron Mikhmon). TIDAK ada komisi/
 *   diskon karangan (dulu: billing_fee PPPoE atau 10% dipotong
 *   diam-diam, lantai Rp500) — keuntungan seller hanya lahir
 *   bila admin memang menetapkan harga khusus/diskon massal.
 * - Piutang fisik: snapshot harga batch lama (voucher_batches.price
 *   > 0) TIDAK diubah paksa oleh perubahan custom/master
 *   sesudahnya. Snapshot kosong/Rp0 (batch lama tak lengkap)
 *   baru fallback: custom bila ada, selain itu Harga Utama.
 */

function moneyOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Harga beli efektif dari nilai yang sudah diketahui pemanggil. */
function resolveSellerBuyPrice({ hasCustom = false, customBuyPrice = null,
  masterPrice = null } = {}) {
  const master = moneyOrNull(masterPrice);
  if (hasCustom) {
    const custom = moneyOrNull(customBuyPrice);
    return { buyPrice: custom === null ? 0 : custom,
      source: 'khusus', masterPrice: master };
  }
  return { buyPrice: master === null ? 0 : master,
    source: master === null ? 'belum-ada' : 'utama',
    masterPrice: master };
}

/** Baris item sama persis mengikuti Harga Utama (bukan ketetapan
 * khusus): jual = beli = utama dan aktif. Item seperti ini tidak
 * boleh dibekukan jadi baris custom oleh Simpan Semua. */
function isMasterFollowingPrice({ buyPrice, sellPrice, isActive = 1,
  masterPrice } = {}) {
  const master = moneyOrNull(masterPrice);
  if (master === null || master <= 0) return false;
  return moneyOrNull(buyPrice) === master &&
    moneyOrNull(sellPrice) === master &&
    Number(isActive ? 1 : 0) === 1;
}

function findCustomBuyRow(db, agentId, routerId, profileName) {
  try {
    const rows = db.prepare(
      `SELECT id, buy_price, sell_price, is_active
       FROM agent_hotspot_prices
       WHERE agent_id = ? AND router_id IS ?
         AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?))
       ORDER BY id ASC`
    ).all(agentId, routerId ?? null, String(profileName || ''));
    if (rows.length > 1) return { row: null, ambiguous: true };
    return { row: rows[0] || null, ambiguous: false };
  } catch (_) { return { row: null, ambiguous: false }; }
}

function findMasterPrice(db, routerId, profileName) {
  try {
    const exact = db.prepare(
      `SELECT price FROM voucher_packages
       WHERE router_id IS ? AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?))
       ORDER BY id ASC LIMIT 2`
    ).all(routerId ?? null, String(profileName || ''));
    if (exact.length === 1) return moneyOrNull(exact[0].price);
    if (exact.length > 1) return null; // ambigu: jangan menebak
    if (routerId !== null && routerId !== undefined) {
      // Paket global (router kosong) berlaku semua router.
      const global = db.prepare(
        `SELECT price FROM voucher_packages
         WHERE router_id IS NULL
           AND LOWER(TRIM(profile_name)) = LOWER(TRIM(?))
         ORDER BY id ASC LIMIT 2`
      ).all(String(profileName || ''));
      if (global.length === 1) return moneyOrNull(global[0].price);
    }
    return null;
  } catch (_) { return null; }
}

/**
 * Harga satuan piutang fisik untuk seller+paket (batch BARU yang
 * belum punya snapshot, atau fallback batch lama tanpa snapshot):
 * custom bila ada, selain itu Harga Utama. Snapshot > 0 yang
 * diteruskan pemanggil menang apa adanya (batch lama utuh).
 */
function resolveSellerPhysicalUnitPrice(db, { agentId = null,
  routerId = null, profileName = '', snapshotPrice = null } = {}) {
  const snapshot = moneyOrNull(snapshotPrice);
  if (snapshot !== null && snapshot > 0) {
    return { unitPrice: snapshot, source: 'snapshot-batch',
      masterPrice: findMasterPrice(db, routerId, profileName) };
  }
  const masterPrice = findMasterPrice(db, routerId, profileName);
  const agent = Number(agentId) > 0 ? Number(agentId) : null;
  if (agent !== null && db) {
    const { row, ambiguous } = findCustomBuyRow(
      db, agent, routerId, profileName);
    if (row) {
      const r = resolveSellerBuyPrice({ hasCustom: true,
        customBuyPrice: row.buy_price, masterPrice });
      return { unitPrice: r.buyPrice, source: 'khusus', masterPrice };
    }
    if (ambiguous) {
      // Custom dobel beda huruf: jangan menebak salah satu;
      // fallback Harga Utama berlabel jujur.
      return { unitPrice: masterPrice === null ? 0 : masterPrice,
        source: masterPrice === null ? 'belum-ada' : 'utama-ambigu',
        masterPrice };
    }
  }
  const r = resolveSellerBuyPrice({ hasCustom: false, masterPrice });
  return { unitPrice: r.buyPrice, source: r.source, masterPrice };
}

/** Harga satuan piutang dari baris voucher_batches apa adanya. */
function physicalReceivableUnitPrice(db, batch) {
  if (!batch) return { unitPrice: 0, source: 'belum-ada', masterPrice: null };
  const agentId = batch.created_by_agent_id ?? batch.agentId ?? null;
  const routerId = batch.router_id ?? batch.routerId ?? null;
  const profileName = batch.profile_name ?? batch.profileName ?? '';
  // Snapshot harga beli batch baru (unit_cost) menang persis,
  // termasuk Rp0 ketetapan admin. Harga cetak/jual tetap batch.price.
  const unitCost = moneyOrNull(batch.unit_cost ?? batch.unitCost);
  if (unitCost !== null) {
    return { unitPrice: unitCost, source: 'snapshot-harga-beli',
      masterPrice: findMasterPrice(db, routerId, profileName) };
  }
  // Batch lama tanpa unit_cost: snapshot harga batch utuh,
  // tidak dihargai ulang paksa (hati-hati piutang/setor lama).
  return resolveSellerPhysicalUnitPrice(db, {
    agentId, routerId, profileName, snapshotPrice: batch.price
  });
}

module.exports = {
  resolveSellerBuyPrice,
  isMasterFollowingPrice,
  resolveSellerPhysicalUnitPrice,
  physicalReceivableUnitPrice
};
