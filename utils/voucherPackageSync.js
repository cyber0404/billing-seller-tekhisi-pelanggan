'use strict';
/**
 * Sinkron Paket Voucher dari Hotspot User Profile MikroTik.
 * Profile adalah bukti harga/durasi yang sedang berlaku di MikroTik,
 * tetapi sinkron TIDAK mengubah harga/durasi baris lama dan TIDAK
 * mengadopsi baris legacy tanpa keputusan Imam/admin. Perbedaan
 * ditandai sebagai konflik agar keputusan pemilik jelas.
 *
 * Yang boleh dilakukan sinkron:
 * - profile berharga sah yang belum punya baris router ini ditambah
 *   Nonaktif (mis. 30-Hari, termasuk yang harganya masih Rp0 eksplisit
 *   di MikroTik), supaya tampil dan diperiksa dulu, bukan hilang;
 * - baris lama dibiarkan apa adanya, konflik harga/durasi dilaporkan;
 * - baris legacy router_id NULL dibiarkan, dilaporkan terpisah;
 * - profile hilang dari MikroTik dilaporkan stale, tidak dihapus;
 * - voucher/transaksi aktif tidak disentuh sama sekali.
 */
const { parseMikhmonOnLogin, parseVoucherValiditySeconds } = require('./mikhmonParser');

function syncVoucherPackagesFromProfiles(db, routerId, profiles) {
  const rid = Number(routerId);
  const result = {
    routerId: rid, profiles: 0, inserted: 0, updated: 0, unchanged: 0,
    skipped: 0, stale: 0, staleNames: [], legacyAdopted: 0,
    legacy: 0, legacyNames: [], conflicts: 0, conflictRows: [],
    profileConflicts: 0, empty: false
  };
  if (!db || !(rid > 0) || !Array.isArray(profiles)) return result;
  if (profiles.length === 0) { result.empty = true; return result; }

  const seenNames = new Set();
  const evidence = new Map();
  const conflictNames = new Set();
  for (const p of profiles) {
    const name = String((p && p.name) || '').trim();
    if (!name) { result.skipped++; continue; }
    seenNames.add(name);
    const meta = parseMikhmonOnLogin(p.onLogin || p['on-login'] || '', { allowZeroPrice: true });
    const validity = meta ? String(meta.validity || '').trim() : '';
    const price = meta ? Math.floor(Number(meta.price)) : 0;
    const seconds = validity ? parseVoucherValiditySeconds(validity) : null;
    if (!meta || !(price >= 0) || !(seconds > 0)) { result.skipped++; continue; }
    const prev = evidence.get(name);
    if (prev && (prev.price !== price || prev.validity !== validity)) {
      conflictNames.add(name);
      evidence.delete(name);
    } else if (!conflictNames.has(name)) {
      evidence.set(name, { price, validity });
    }
  }
  result.profileConflicts = conflictNames.size;
  result.profiles = evidence.size;

  const run = () => {
    const allRows = db.prepare(
      'SELECT id, router_id, profile_name, price, validity, is_active FROM voucher_packages'
    ).all();
    const mine = new Map();
    const legacy = new Map();
    for (const r of allRows) {
      const name = String(r.profile_name);
      if (r.router_id === null || r.router_id === undefined) {
        if (!legacy.has(name)) legacy.set(name, []);
        legacy.get(name).push(r);
      } else if (Number(r.router_id) === rid) {
        mine.set(name, r);
      }
    }
    const insert = db.prepare(`
      INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active, updated_at)
      VALUES (?, ?, ?, ?, '', 8, 'mixed', 0, (NOW_LOCAL()))
      ON CONFLICT(router_id, profile_name) DO NOTHING
    `);

    for (const [name, meta] of evidence) {
      const row = mine.get(name);
      if (row) {
        const priceConflict = Number(row.price) !== meta.price;
        const validityConflict = String(row.validity || '').trim() !== meta.validity;
        if (priceConflict || validityConflict) {
          result.conflicts++;
          result.conflictRows.push({
            id: row.id, router_id: rid, profile_name: name,
            package_price: Number(row.price || 0),
            mikrotik_price: meta.price,
            package_validity: String(row.validity || ''),
            mikrotik_validity: meta.validity,
            price_conflict: priceConflict,
            validity_conflict: validityConflict
          });
        } else {
          result.unchanged++;
        }
        continue;
      }
      const legacyRows = legacy.get(name) || [];
      if (legacyRows.length) {
        result.legacy += legacyRows.length;
        result.legacyNames.push(name);
        for (const legacyRow of legacyRows) {
          const priceConflict = Number(legacyRow.price) !== meta.price;
          const validityConflict = String(legacyRow.validity || '').trim() !== meta.validity;
          if (priceConflict || validityConflict) {
            result.conflicts++;
            result.conflictRows.push({
              id: legacyRow.id, router_id: null, profile_name: name,
              package_price: Number(legacyRow.price || 0),
              mikrotik_price: meta.price,
              package_validity: String(legacyRow.validity || ''),
              mikrotik_validity: meta.validity,
              price_conflict: priceConflict,
              validity_conflict: validityConflict,
              legacy: true
            });
          }
        }
      }
      // Tetap tampilkan profile router ini sebagai Nonaktif, termasuk
      // bila ada legacy. Legacy tidak diadopsi/dihapus diam-diam.
      const info = insert.run(rid, name, meta.price, meta.validity);
      if (info && Number(info.changes) > 0) result.inserted++;
      else result.unchanged++;
    }
    for (const name of mine.keys()) {
      if (!seenNames.has(name)) {
        result.stale++;
        result.staleNames.push(name);
      }
    }
  };

  if (typeof db.transaction === 'function') {
    db.transaction(run)();
  } else if (typeof db.exec === 'function') {
    db.exec('BEGIN');
    try { run(); db.exec('COMMIT'); } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  } else {
    run();
  }
  return result;
}

module.exports = { syncVoucherPackagesFromProfiles };
