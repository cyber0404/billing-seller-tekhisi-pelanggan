'use strict';
/**
 * Sinkron Paket Voucher (tabel voucher_packages) dari Hotspot User
 * Profile MikroTik — profile adalah sumber kebenaran harga & durasi
 * (metadata Mikhmon on-login: validity mis. 7d / 4w).
 *
 * - Baris yang sudah ada: price + validity dikoreksi ke profile
 *   (mis. 7-Hari yang tersimpan 4w kembali 7d). Prefix, panjang kode,
 *   charset, dan status aktif pilihan admin TIDAK diubah.
 * - Profile voucher yang belum ada barisnya (mis. 30-Hari 4w):
 *   ditambahkan Nonaktif, supaya tampil di admin untuk diperiksa dulu
 *   dan tidak tiba-tiba terjual tanpa keputusan admin.
 * - Profile tanpa metadata harga/durasi (default, member, dll) dilewati.
 * - Baris DB yang profilenya sudah tidak ada di MikroTik tidak dihapus
 *   (bisa jadi MikroTik sedang tidak terbaca sebagian); hanya dihitung.
 */
const { parseMikhmonOnLogin } = require('./mikhmonParser');

function syncVoucherPackagesFromProfiles(db, routerId, profiles) {
  const rid = Number(routerId);
  const result = { routerId: rid, profiles: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, stale: 0 };
  if (!db || !(rid > 0) || !Array.isArray(profiles)) return result;

  const existing = new Map(
    db.prepare('SELECT id, profile_name, price, validity FROM voucher_packages WHERE router_id = ?')
      .all(rid)
      .map(r => [String(r.profile_name), r])
  );
  const seen = new Set();
  const insert = db.prepare(`
    INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active, updated_at)
    VALUES (?, ?, ?, ?, '', 6, 'mixed', 0, (NOW_LOCAL()))
    ON CONFLICT(router_id, profile_name) DO NOTHING
  `);
  const update = db.prepare(
    'UPDATE voucher_packages SET price = ?, validity = ?, updated_at = (NOW_LOCAL()) WHERE id = ?'
  );

  for (const p of profiles) {
    const name = String((p && p.name) || '').trim();
    if (!name) { result.skipped++; continue; }
    const meta = parseMikhmonOnLogin(p.onLogin || p['on-login'] || '');
    if (!meta || !meta.validity || !(Number(meta.price) > 0)) { result.skipped++; continue; }
    result.profiles++;
    seen.add(name);
    const price = Math.floor(Number(meta.price));
    const validity = String(meta.validity).trim();
    const row = existing.get(name);
    if (!row) {
      const info = insert.run(rid, name, price, validity);
      if (info && Number(info.changes) > 0) result.inserted++;
      else result.unchanged++;
    } else if (Number(row.price) !== price || String(row.validity || '').trim() !== validity) {
      update.run(price, validity, row.id);
      result.updated++;
    } else {
      result.unchanged++;
    }
  }
  for (const name of existing.keys()) {
    if (!seen.has(name)) result.stale++;
  }
  return result;
}

module.exports = { syncVoucherPackagesFromProfiles };
