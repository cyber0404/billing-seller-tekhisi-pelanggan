const db = require('../config/database');
const fs=require('fs'); const path=require('path');

/**
 * ODP SERVICE
 * Mengelola data Optical Distribution Point (ODP)
 */

function ensurePhotoColumn(){ try{ const cols=db.prepare('PRAGMA table_info(odps)').all().map(r=>r.name); if(cols.length&&!cols.includes('photo_path')) db.exec("ALTER TABLE odps ADD COLUMN photo_path TEXT DEFAULT ''"); if(cols.length&&!cols.includes('cable_length_m')) db.exec('ALTER TABLE odps ADD COLUMN cable_length_m REAL'); if(cols.length&&!cols.includes('node_kind')) db.exec("ALTER TABLE odps ADD COLUMN node_kind TEXT DEFAULT 'odp'"); }catch(_){} }
function normalizeKind(v){ return String(v||'odp').trim().toLowerCase()==='odc' ? 'odc' : 'odp'; }
function tableExists(name) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  catch (_) { return false; }
}
// Urutan nama manusia Indonesia: "ODP 2" sebelum "ODP 10", huruf
// besar/kecil tidak memisahkan urutan (ORDER BY SQLite biner salah
// untuk itu). Dipakai daftar/dropdown/side-strip kedua peta.
function compareName(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'id-ID',
    { numeric: true, sensitivity: 'base' });
}
function enrichUsage(rows) {
  const hasAp = tableExists('ap_voucher_profiles');
  return (rows || []).map(o => {
    let customerCount = 0, apCount = 0, childOdpCount = 0;
    try { customerCount = Number(db.prepare('SELECT COUNT(*) AS c FROM customers WHERE odp_id=?').get(o.id).c || 0); } catch (_) {}
    if (hasAp) {
      try {
        // Satu port fisik dihitung sekali:
        // - profil AP basi yang secret-nya kini pelanggan tagihan
        //   (sudah dihitung sebagai pelanggan) tidak dihitung lagi;
        // - profil dobel secret sama (router_key berganti) satu AP.
        apCount = Number(db.prepare(`SELECT COUNT(DISTINCT LOWER(TRIM(p.secret_name))) AS c
          FROM ap_voucher_profiles p
          WHERE p.odp_id=? AND TRIM(p.secret_name) <> ''
            AND NOT EXISTS (SELECT 1 FROM customers c
              WHERE TRIM(COALESCE(c.pppoe_username,'')) <> ''
                AND LOWER(TRIM(c.pppoe_username)) = LOWER(TRIM(p.secret_name)))`).get(o.id).c || 0);
      } catch (_) {}
    }
    try {
      // ODP anak (cascade) memakai satu port splitter ODP induknya.
      childOdpCount = Number(db.prepare(
        "SELECT COUNT(*) AS c FROM odps WHERE parent_type IN ('odp','odc') AND parent_id=?").get(o.id).c || 0);
    } catch (_) {}
    const capacity = Math.max(1, Number(o.port_capacity || 16) || 16);
    const usedCount = customerCount + apCount + childOdpCount;
    return { ...o, node_kind: normalizeKind(o.node_kind), port_capacity: capacity, customer_count: customerCount, ap_count: apCount,
      child_odp_count: childOdpCount,
      used_count: usedCount, remaining_ports: Math.max(0, capacity - usedCount) };
  });
}
function getAllOdps() { ensurePhotoColumn();
  return enrichUsage(db.prepare(`
    SELECT o.*, olt.name as olt_name
    FROM odps o
    LEFT JOIN olts olt ON o.olt_id = olt.id
  `).all()).sort((a, b) => compareName(a.name, b.name) || Number(a.id) - Number(b.id));
}

function getOdpById(id) {
  const row = db.prepare('SELECT o.*, olt.name AS olt_name FROM odps o LEFT JOIN olts olt ON olt.id=o.olt_id WHERE o.id=?').get(id);
  return row ? enrichUsage([row])[0] : null;
}
function validateOdp(data) {
  const name = String(data.name || '').trim();
  const kind=normalizeKind(data.node_kind||data.kind); if (!name) throw new Error('Nama '+(kind==='odc'?'ODC':'ODP')+' wajib diisi.');
  if (String(data.lat ?? '').trim() === '' || String(data.lng ?? '').trim() === '') throw new Error('Koordinat ODP wajib diisi.');
  const lat = Number(data.lat), lng = Number(data.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) throw new Error('Koordinat ODP tidak valid.');
  const capacity = data.port_capacity === undefined || data.port_capacity === null || String(data.port_capacity).trim() === '' ? 16 : Number(data.port_capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1024) throw new Error('Kapasitas port ODP harus 1-1024.');
  const oltId = data.olt_id ? Number(data.olt_id) : null;
  if (oltId && (!Number.isInteger(oltId) || !db.prepare('SELECT id FROM olts WHERE id=?').get(oltId))) throw new Error('OLT ODP tidak ditemukan.');
  const cableLengthM=data.cable_length_m===undefined||data.cable_length_m===null||String(data.cable_length_m).trim()===''?null:Number(data.cable_length_m);
  if(cableLengthM!==null&&(!Number.isFinite(cableLengthM)||cableLengthM<0||cableLengthM>200000))throw new Error('Jarak kabel OLT-ODP harus 0-200000 meter.');
  return { node_kind:kind, cable_length_m:cableLengthM, name: name.slice(0,120), olt_id: oltId, pon_port: String(data.pon_port || '').trim().slice(0,40), port_capacity: capacity, lat: String(lat), lng: String(lng), description: String(data.description || '').trim().slice(0,500), photo_path: /^\/uploads\/odp\/[A-Za-z0-9._-]+$/.test(String(data.photo_path||'')) ? String(data.photo_path) : '' };
}

function createOdp(raw) {
  const data = validateOdp(raw || {});
  const stmt = db.prepare(`
    INSERT INTO odps (name, olt_id, pon_port, port_capacity, lat, lng, description, photo_path, cable_length_m, node_kind)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return stmt.run(
    data.name,
    data.olt_id ? parseInt(data.olt_id) : null,
    data.pon_port || '',
    data.port_capacity !== undefined && data.port_capacity !== null ? parseInt(data.port_capacity) : 16,
    data.lat || '',
    data.lng || '',
    data.description || '', data.photo_path || '', data.cable_length_m, data.node_kind
  );
}

function updateOdp(id, raw) {
  const existing=getOdpById(id); if (!existing) throw new Error('ODP/ODC tidak ditemukan.');
  const nextKind=normalizeKind((raw||{}).node_kind||(raw||{}).kind||existing.node_kind);
  if(nextKind==='odc'&&existing.node_kind!=='odc'&&(existing.customer_count||existing.ap_count)) throw new Error(existing.name+' masih dipakai pelanggan/AP, tidak bisa diubah jadi ODC. Pindahkan dulu.');
  const data = validateOdp({ ...(raw||{}), node_kind: nextKind });
  // Audit 32 #6: kapasitas tidak boleh diturunkan di bawah
  // port yang sudah terpakai nyata (pelanggan+AP+ODP anak).
  if (data.port_capacity < Number(existing.used_count || 0)) {
    throw new Error(existing.name + ' sudah memakai ' + existing.used_count +
      ' port; kapasitas tidak bisa diturunkan menjadi ' + data.port_capacity +
      '. Pindahkan pelanggan/AP dulu atau naikkan kapasitas.');
  }
  const stmt = db.prepare(`
    UPDATE odps 
    SET name = ?, olt_id = ?, pon_port = ?, port_capacity = ?, lat = ?, lng = ?, description = ?, cable_length_m = ?, node_kind = ?, photo_path = CASE WHEN ? <> '' THEN ? ELSE photo_path END
    WHERE id = ?
  `);
  return stmt.run(
    data.name,
    data.olt_id ? parseInt(data.olt_id) : null,
    data.pon_port || '',
    data.port_capacity !== undefined && data.port_capacity !== null ? parseInt(data.port_capacity) : 16,
    data.lat || '',
    data.lng || '',
    data.description || '', data.cable_length_m, data.node_kind, data.photo_path || '', data.photo_path || '',
    id
  );
}

function deleteOdp(id) {
  const odp = getOdpById(id);
  if (!odp) throw new Error('ODP tidak ditemukan.');
  const childCount = Number(db.prepare("SELECT COUNT(*) AS c FROM odps WHERE parent_type IN ('odp','odc') AND parent_id=?").get(id)?.c || 0);
  if (childCount) throw new Error(`${odp.node_kind==='odc'?'ODC':'ODP'} ${odp.name} masih menjadi induk ${childCount} titik lain. Pindahkan anaknya dulu.`);
  if (odp.customer_count || odp.ap_count) {
    throw new Error(`ODP ${odp.name} masih dipakai ${odp.customer_count} pelanggan dan ${odp.ap_count} AP. Pindahkan dulu sebelum menghapus.`);
  }
  const result = db.prepare('DELETE FROM odps WHERE id = ?').run(id);
  if (odp.photo_path) { try { fs.unlinkSync(path.join(__dirname,'..','public',odp.photo_path)); } catch(_){} }
  return result;
}

function getOdpPortUsage(odpId) {
  const odp = getOdpById(odpId);
  if (!odp) return null;
  const usedRaw = db.prepare("SELECT pon_port FROM customers WHERE odp_id = ? AND pon_port IS NOT NULL AND TRIM(pon_port) != ''").all(odpId);
  const usedPorts = Array.from(new Set(usedRaw.map(r => String(r.pon_port).trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'id-ID', { numeric: true }));
  const capacity = Number(odp.port_capacity || 16) || 16;
  const usedCount = Number(odp.used_count || 0);
  const remaining = Math.max(0, capacity - usedCount);
  return { odpId: Number(odpId), capacity, usedCount, customerCount: odp.customer_count, apCount: odp.ap_count, childOdpCount: odp.child_odp_count || 0, remaining, usedPorts };
}

module.exports = {
  normalizeKind,
  compareName,
  getAllOdps,
  getOdpById,
  createOdp,
  updateOdp,
  deleteOdp,
  getOdpPortUsage
};
