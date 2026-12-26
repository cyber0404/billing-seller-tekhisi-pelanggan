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
// Audit46 #1/#6: alias status impor sama definisi pusat.
const STATUS_ALIASES46 = { aktif: 'active', isolir: 'suspended',
  terisolir: 'suspended', nonaktif: 'inactive',
  ditangguhkan: 'ditangguhkan', deferred: 'ditangguhkan', paused: 'ditangguhkan' };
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
  // Audit final v162: kolom kosong/tidak ada = null (tidak
  // dikirim), BUKAN default active/pppoe/tgl 2/auto aktif.
  // mergeImportWithExisting mempertahankan nilai lama untuk
  // null; createCustomer memberi default hanya untuk pelanggan
  // BARU. Dulu impor tanpa kolom Status/Tgl Isolir diam-diam
  // mengaktifkan pelanggan terisolir + mereset tgl custom ke 2.
  const connInput = norm(pick(row, ['Tipe Koneksi', 'connection_type', 'Connection Type'])).toLowerCase();
  const connRaw = connInput || null;
  if (connRaw && !CONNECTION_TYPES.includes(connRaw)) return { ok: false, reason: 'tipe koneksi tidak dikenal: ' + connRaw };
  const statusInput46 = norm(pick(row, ['Status', 'status'])).toLowerCase();
  const statusRaw = statusInput46 ? (STATUS_ALIASES46[statusInput46] || statusInput46) : null;
  if (statusRaw && !STATUSES.includes(statusRaw) && statusRaw !== 'ditangguhkan')
    return { ok: false, reason: 'status tidak dikenal: ' + statusInput46 };
  let isolateDay = null;
  if (hasAny(row, ['Tgl Isolir', 'isolate_day'])) {
    const rawDay = pick(row, ['Tgl Isolir', 'isolate_day']);
    const dayText = typeof rawDay === 'number' ? String(rawDay) : norm(rawDay);
    if (!/^\d+$/.test(dayText)) return { ok: false, reason: 'tanggal isolir harus angka bulat 1-31' };
    isolateDay = Number(dayText);
    if (isolateDay < 1 || isolateDay > 31) return { ok: false, reason: 'tanggal isolir harus 1-31' };
  }

  const pkgName = norm(pick(row, ['Paket', 'package', 'Package']));
  const pkg = pkgName ? packages.find(p => norm(p.name) === pkgName) : null;
  if (pkgName && !pkg) return { ok: false, reason: 'paket tidak ditemukan: ' + pkgName };
  const odpName = norm(pick(row, ['ODP', 'odp', 'ODP Name']));
  let odp = null;
  if (odpName) {
    odp = odps.find(o => norm(o.name) === odpName) || null;
    if (!odp) return { ok: false, reason: 'ODP tidak ditemukan: ' + odpName };
    if (odp && odp.node_kind === 'odc') return { ok: false, reason: '“' + odpName + '” adalah ODC, pelanggan harus ke ODP' };
  }
  // Audit37 integrasi: Profile Isolir impor bukan profil
  // paket/default/rusak; baris dilewati beralasan, bukan
  // menggagalkan impor di tengah jalan.
  const isolirProfile = norm(pick(row, ['Isolir Profile', 'isolir_profile'])) || null;
  if (isolirProfile) {
    const { validIsolirSettingProfile } = require('./techInstallGuard');
    if (!validIsolirSettingProfile(isolirProfile,
        packages.map((x) => x && x.name))) {
      return { ok: false, reason: 'Profile Isolir tidak boleh dipakai: ' + isolirProfile };
    }
  }
  const routerName = norm(pick(row, ['Router', 'router', 'Router Name']));
  const router = routerName ? routers.find(r => norm(r.name) === routerName) : null;
  if (routerName && !router) return { ok: false, reason: 'router tidak ditemukan: ' + routerName };

  // Audit46 #6: Auto Isolir ya/tidak/aktif/nonaktif/0/false
  // satu definisi; asing ditolak beralasan, tidak jadi Aktif.
  const autoIsoRaw46 = pick(row, ['Auto Isolir', 'auto_isolate']);
  const autoIsoParsed46 = norm(autoIsoRaw46) === '' && typeof autoIsoRaw46 !== 'boolean'
    ? null : require('./moneyStatus').parseMoneyBoolean(autoIsoRaw46);
  if (norm(autoIsoRaw46) !== '' || typeof autoIsoRaw46 === 'boolean') {
    if (autoIsoParsed46 === null)
      return { ok: false, reason: 'Auto Isolir tidak dikenal: ' + norm(autoIsoRaw46) };
  }
  const autoIsolate46 = autoIsoParsed46 === null ? null : (autoIsoParsed46 ? 1 : 0);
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
    pppoe_username: (!connRaw || connRaw === 'pppoe') ? norm(pick(row, ['PPPoE Username', 'pppoe_username', 'Username PPPoE', 'Nama Pengguna PPPoE', 'PPPoE User', 'User PPPoE'])) : '',
    pppoe_password: (!connRaw || connRaw === 'pppoe') ? norm(pick(row, ['PPPoE Password', 'pppoe_password', 'Password PPPoE', 'Kata Sandi PPPoE'])) : '',
    hotspot_username: (!connRaw || connRaw === 'hotspot') ? norm(pick(row, ['Hotspot Username', 'hotspot_username'])) : '',
    hotspot_password: norm(pick(row, ['Hotspot Password', 'hotspot_password'])),
    static_ip: (!connRaw || connRaw === 'static') ? norm(pick(row, ['Static IP', 'static_ip'])) : '',
    connection_type: connRaw,
    isolir_profile: isolirProfile,
    status: statusRaw,
    install_date: norm(pick(row, ['Tanggal Pasang', 'install_date'])) || null,
    auto_isolate: autoIsolate46,
    isolate_day: isolateDay,
    notes: norm(pick(row, ['Catatan', 'notes'])),
  };
  if ((!connRaw || connRaw === 'pppoe') && data.pppoe_password && !data.pppoe_username) {
    return { ok: false, reason: 'Password PPPoE terisi tetapi Nama Pengguna PPPoE kosong; baris dilewati agar tidak tersimpan setengah-jadi' };
  }
  const idRaw = pick(row, ['ID', 'id']);
  let id = null;
  if (idRaw !== '') {
    const idText = typeof idRaw === 'number' ? String(idRaw) : norm(idRaw);
    if (!/^\d+$/.test(idText) || Number(idText) <= 0)
      return { ok: false, reason: 'ID pelanggan harus angka bulat positif' };
    id = Number(idText);
  }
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
