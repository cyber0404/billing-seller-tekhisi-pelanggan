'use strict';
/**
 * Sinkron Paket Voucher (tabel voucher_packages) dari Hotspot User
 * Profile MikroTik — profile adalah sumber kebenaran harga & durasi
 * (metadata Mikhmon on-login: validity mis. 7d / 4w).
 *
 * Keamanan (wajib):
 * - HANYA tabel voucher_packages yang disentuh. Masa aktif voucher yang
 *   sudah terjual/terbuat (vouchers, voucher_batches) dan transaksi
 *   (public_voucher_orders) TIDAK pernah diubah sinkron ini.
 * - Baris yang sudah ada: price + validity dikoreksi ke profile hanya
 *   bila nama profile cocok persis dan metadata sah (harga > 0, durasi
 *   terbaca > 0). Mis. 7-Hari yang tersimpan 4w kembali 7d. Prefix,
 *   panjang kode, charset, dan status aktif pilihan admin TIDAK diubah.
 * - Profile voucher yang belum ada barisnya (mis. 30-Hari 4w):
 *   ditambahkan Nonaktif, supaya tampil di admin untuk diperiksa dulu
 *   dan tidak tiba-tiba terjual tanpa keputusan admin. Sinkron tidak
 *   pernah mengaktifkan paket.
 * - Baris legacy router_id NULL dengan profile yang sama dan belum ada
 *   baris router mana pun untuk profile itu: diadopsi ke router ini
 *   (router_id diisi) + dikoreksi, bukan diduplikasi. Bila sudah ada
 *   baris router lain untuk profile yang sama, legacy dibiarkan apa
 *   adanya (ambigu) dan baris router ini ditambah Nonaktif.
 * - Profile tanpa metadata harga/durasi (default, member, dll) dilewati;
 *   namanya tetap dianggap "ada" sehingga paketnya tidak ditandai hilang.
 * - Baris DB yang profilenya sudah tidak ada di MikroTik (mis. 30-Hari
 *   dihapus dari MikroTik) TIDAK dihapus dan TIDAK diubah statusnya;
 *   hanya dilaporkan di stale/staleNames agar admin yang memutuskan.
 * - Daftar profile kosong = tidak ada bukti: tidak ada perubahan dan
 *   tidak ada yang ditandai hilang (MikroTik bisa saja terbaca kosong).
 * - Profile ganda dengan metadata bertentangan = ambigu, dilewati.
 * - Semua perubahan dalam satu transaksi bila driver mendukungnya.
 */
const { parseMikhmonOnLogin, parseVoucherValiditySeconds } = require('./mikhmonParser');

function syncVoucherPackagesFromProfiles(db, routerId, profiles) {
  const rid = Number(routerId);
  const result = {
    routerId: rid, profiles: 0, inserted: 0, updated: 0, unchanged: 0,
    skipped: 0, stale: 0, staleNames: [], legacyAdopted: 0,
    conflicts: 0, empty: false
  };
  if (!db || !(rid > 0) || !Array.isArray(profiles)) return result;
  if (profiles.length === 0) { result.empty = true; return result; }

  // Kumpulkan bukti profile: nama persis -> metadata sah tunggal.
  const seenNames = new Set();       // semua nama profile yang terbaca
  const evidence = new Map();        // nama -> {price, validity}
  const conflictNames = new Set();
  for (const p of profiles) {
    const name = String((p && p.name) || '').trim();
    if (!name) { result.skipped++; continue; }
    seenNames.add(name);
    const meta = parseMikhmonOnLogin(p.onLogin || p['on-login'] || '');
    const validity = meta ? String(meta.validity || '').trim() : '';
    const price = meta ? Math.floor(Number(meta.price)) : 0;
    const seconds = validity ? parseVoucherValiditySeconds(validity) : null;
    if (!meta || !(price > 0) || !(seconds > 0)) { result.skipped++; continue; }
    const prev = evidence.get(name);
    if (prev && (prev.price !== price || prev.validity !== validity)) {
      conflictNames.add(name);
      evidence.delete(name);
    } else if (!conflictNames.has(name)) {
      evidence.set(name, { price, validity });
    }
  }
  result.conflicts = conflictNames.size;
  result.profiles = evidence.size;

  const run = () => {
    const allRows = db.prepare(
      'SELECT id, router_id, profile_name, price, validity, is_active FROM voucher_packages'
    ).all();
    const mine = new Map();   // profile -> baris router ini
    const legacy = new Map(); // profile -> [baris router_id NULL]
    const otherRouter = new Set(); // profile yang punya baris router lain
    for (const r of allRows) {
      const name = String(r.profile_name);
      if (r.router_id === null || r.router_id === undefined) {
        if (!legacy.has(name)) legacy.set(name, []);
        legacy.get(name).push(r);
      } else if (Number(r.router_id) === rid) {
        mine.set(name, r);
      } else {
        otherRouter.add(name);
      }
    }

    const insert = db.prepare(`
      INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active, updated_at)
      VALUES (?, ?, ?, ?, '', 6, 'mixed', 0, (NOW_LOCAL()))
      ON CONFLICT(router_id, profile_name) DO NOTHING
    `);
    const update = db.prepare(
      'UPDATE voucher_packages SET price = ?, validity = ?, updated_at = (NOW_LOCAL()) WHERE id = ?'
    );
    const adopt = db.prepare(
      'UPDATE voucher_packages SET router_id = ?, price = ?, validity = ?, updated_at = (NOW_LOCAL()) WHERE id = ? AND router_id IS NULL'
    );

    for (const [name, meta] of evidence) {
      const row = mine.get(name);
      if (row) {
        if (Number(row.price) !== meta.price || String(row.validity || '').trim() !== meta.validity) {
          update.run(meta.price, meta.validity, row.id);
          result.updated++;
        } else {
          result.unchanged++;
        }
        continue;
      }
      const legacyRows = legacy.get(name) || [];
      if (legacyRows.length === 1 && !otherRouter.has(name)) {
        // Satu-satunya baris profile ini dan routernya belum tercatat:
        // koreksi baris itu sendiri, jangan buat duplikat Nonaktif yang
        // membiarkan baris aktif lama (mis. 7-Hari 4w) tetap terjual.
        const info = adopt.run(rid, meta.price, meta.validity, legacyRows[0].id);
        if (info && Number(info.changes) > 0) {
          result.legacyAdopted++;
          result.updated++;
          continue;
        }
      }
      const info = insert.run(rid, name, meta.price, meta.validity);
      if (info && Number(info.changes) > 0) result.inserted++;
      else result.unchanged++;
    }

    // Hilang dari MikroTik: laporkan saja, jangan hapus/ubah status.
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
