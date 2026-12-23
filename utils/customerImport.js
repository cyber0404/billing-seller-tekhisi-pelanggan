'use strict';
/**
 * Normalisasi + gabung baris impor pelanggan Excel.
 * Aturan aman: kolom kosong/tidak ada TIDAK mengosongkan data lama
 * (terutama password), ODC tidak boleh jadi ODP pelanggan, status dan
 * tipe koneksi hanya nilai dikenal, dedupe ID lalu username PPPoE
 * pada router yang sama.
 */
const CONNECTION_TYPES = ['pppoe', 'hotspot', 'static'];
const STATUSES = ['active', 'inactive', 'isolated', 'suspended'];
function norm(v) { return v == null ? '' : String(v).trim(); }
function pick(row, keys) {
  for (const k of keys) if (row && row[k] !== undefined && norm(row[k]) !== '') return row[k];
  return '';
}
function hasAny(row, keys) { return keys.some(k => row && row[k] !== undefined && norm(row[k]) !== ''); }

function normalizeImportRow(row, refs = {}) {
  const packages = refs.packages || [], odps = refs.odps || [], routers = refs.routers || [];
  const name = norm(pick(row, ['Nama', 'name', 'Name']));
  if (!name) return { ok: false, reason: 'nama kosong' };
  const connRaw = norm(pick(row, ['Tipe Koneksi', 'connection_type', 'Connection Type']) || 'pppoe').toLowerCase();
  if (!CONNECTION_TYPES.includes(connRaw)) return { ok: false, reason: 'tipe koneksi tidak dikenal: ' + connRaw };
  const statusRaw = norm(pick(row, ['Status', 'status']) || 'active').toLowerCase();
  if (!STATUSES.includes(statusRaw)) return { ok: false, reason: 'status tidak dikenal: ' + statusRaw };
  let isolateDay = parseInt(pick(row, ['Tgl Isolir', 'isolate_day']), 10);
  if (hasAny(row, ['Tgl Isolir', 'isolate_day']) && (!Number.isFinite(isolateDay) || isolateDay < 1 || isolateDay > 31)) {
    return { ok: false, reason: 'tanggal isolir harus 1-31' };
  }
  if (!Number.isFinite(isolateDay)) isolateDay = 2;

  const pkgName = norm(pick(row, ['Paket', 'package', 'Package']));
  const pkg = pkgName ? packages.find(p => norm(p.name) === pkgName) : null;
  const odpName = norm(pick(row, ['ODP', 'odp', 'ODP Name']));
  let odp = null;
  if (odpName) {
    odp = odps.find(o => norm(o.name) === odpName) || null;
    if (odp && odp.node_kind === 'odc') return { ok: false, reason: '“' + odpName + '” adalah ODC, pelanggan harus ke ODP' };
  }
  const routerName = norm(pick(row, ['Router', 'router', 'Router Name']));
  const router = routerName ? routers.find(r => norm(r.name) === routerName) : null;

  const data = {
    nik: norm(pick(row, ['NIK', 'nik', 'No KTP', 'No. KTP'])),
    name,
    phone: norm(pick(row, ['Telepon', 'phone', 'Phone'])),
    email: norm(pick(row, ['Email', 'email', 'email_address'])),
    address: norm(pick(row, ['Alamat', 'address', 'Address'])),
    area: norm(pick(row, ['Area', 'area', 'Wilayah'])),
    package_id: pkg ? pkg.id : null,
    router_id: router ? router.id : null,
    odp_id: odp ? odp.id : null,
    lat: norm(pick(row, ['Latitude', 'latitude', 'Lat'])),
    lng: norm(pick(row, ['Longitude', 'longitude', 'Lng'])),
    genieacs_tag: norm(pick(row, ['Tag ONU', 'genieacs_tag'])),
    pppoe_username: connRaw === 'pppoe' ? norm(pick(row, ['PPPoE Username', 'pppoe_username'])) : '',
    pppoe_password: norm(pick(row, ['PPPoE Password', 'pppoe_password'])),
    hotspot_username: connRaw === 'hotspot' ? norm(pick(row, ['Hotspot Username', 'hotspot_username'])) : '',
    hotspot_password: norm(pick(row, ['Hotspot Password', 'hotspot_password'])),
    static_ip: connRaw === 'static' ? norm(pick(row, ['Static IP', 'static_ip'])) : '',
    connection_type: connRaw,
    isolir_profile: norm(pick(row, ['Isolir Profile', 'isolir_profile'])) || 'isolir',
    status: statusRaw,
    install_date: norm(pick(row, ['Tanggal Pasang', 'install_date'])) || null,
    auto_isolate: (norm(pick(row, ['Auto Isolir'])).toUpperCase() === 'TIDAK' || pick(row, ['auto_isolate']) === 0) ? 0 : 1,
    isolate_day: isolateDay,
    notes: norm(pick(row, ['Catatan', 'notes'])),
  };
  const idRaw = pick(row, ['ID', 'id']);
  const id = idRaw !== '' && Number.isFinite(Number(idRaw)) ? Number(idRaw) : null;
  return { ok: true, id, data };
}

/** Gabungkan data impor ke pelanggan lama: kosong = pertahankan lama. */
function mergeImportWithExisting(data, existing) {
  if (!existing) return { ...data };
  const out = { ...existing, ...data };
  for (const k of Object.keys(data)) {
    if (data[k] === '' || data[k] === null || data[k] === undefined) {
      if (existing[k] !== undefined) out[k] = existing[k];
    }
  }
  out.name = data.name || existing.name;
  // Field internal lama yang tidak ada di Excel wajib utuh.
  for (const k of ['cable_path', 'collector_id', 'is_radius', 'birth_date', 'olt_id', 'pon_port',
    'pppoe_remote_address', 'hotspot_profile', 'mac_address', 'expired_at']) {
    if (existing[k] !== undefined) out[k] = existing[k];
  }
  return out;
}

/** Cari pelanggan lama: ID valid dulu, lalu username PPPoE+router sama. */
function findExistingCustomer(id, data, customers) {
  const list = Array.isArray(customers) ? customers : [];
  if (id) {
    const byId = list.find(c => Number(c.id) === Number(id));
    if (byId) return byId;
  }
  const username = norm(data && data.pppoe_username).toLowerCase();
  if (!username) return null;
  return list.find(c => norm(c.pppoe_username).toLowerCase() === username &&
    Number(c.router_id || 0) === Number((data && data.router_id) || 0)) || null;
}
module.exports = { normalizeImportRow, mergeImportWithExisting, findExistingCustomer, CONNECTION_TYPES, STATUSES };
