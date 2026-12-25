'use strict';
/**
 * Penjaga pasang baru teknisi (audit putaran 31).
 *
 * Teknisi memasang pelanggan baru, tetapi keputusan yang
 * memengaruhi tagihan/isolir bukan wewenangnya:
 * - Paket nonaktif tidak ditawarkan dan ditolak server, di
 *   web maupun API (paket dimatikan admin memang sengaja,
 *   mis. Paket 30-Hari; pelanggan lama tidak disentuh).
 * - Status/auto_isolate/isolate_day dikunci default aman
 *   (aktif, isolir otomatis tgl 2); isian teknisi diabaikan,
 *   bukan dipercaya. Admin tetap bisa mengubah sesudahnya.
 * - Router tujuan hanya MikroTik PPPoE aktif: router voucher
 *   dan router nonaktif disaring dari pilihan dan ditolak
 *   bila router_id dikirim paksa. Router yang perannya belum
 *   teridentifikasi juga ditolak (gagal tertutup), kecuali
 *   instalasi satu router aktif bukan voucher.
 * - Password PPPoE wajib eksplisit bila username diisi dan
 *   tidak boleh 123456 (sama API audit 29; web menyusul).
 */

function guardError(message) {
  const e = new Error(message);
  e.statusCode = 400;
  return e;
}

/** Sama packageIsActive customerService: kosong = aktif (default DB). */
function isPackageActive(pkg) {
  const raw = pkg && typeof pkg === 'object' ? pkg.is_active : pkg;
  if (raw === undefined || raw === null || raw === '') return true;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  return v === true || v === 1 || v === '1' || v === 'true' ||
    v === 'on' || v === 'yes';
}

function activeInstallPackages(packages) {
  return (Array.isArray(packages) ? packages : [])
    .filter(p => p && isPackageActive(p));
}

function assertInstallPackageActive(pkg) {
  if (pkg && !isPackageActive(pkg)) {
    throw guardError(
      'Paket yang dipilih sudah nonaktif dan tidak bisa dipakai ' +
      'pasang baru. Pilih paket aktif lain atau hubungi Admin.');
  }
  return pkg;
}

/** Default aman terkunci; salinan baru tiap panggilan. */
function techInstallDefaults() {
  return { status: 'active', auto_isolate: 1, isolate_day: 2 };
}

function validateInstallPppoePassword(username, password) {
  const user = String(username || '').trim();
  const pass = String(password || '').trim();
  if (user && !pass) {
    throw guardError(
      'Password PPPoE wajib diisi bila username PPPoE diisi. ' +
      'Password tidak dibuatkan otomatis.');
  }
  if (pass === '123456') {
    throw guardError('Password PPPoE tidak boleh 123456. Isi password lain.');
  }
  return pass;
}

/** Sama isActiveRouter voucherRouterGuard: kosong = aktif. */
function isRouterActive(router) {
  if (!router) return false;
  const raw = router.is_active;
  return raw === undefined || raw === null || raw === '' ||
    raw === 1 || raw === true ||
    String(raw).trim() === '1' ||
    String(raw).trim().toLowerCase() === 'true';
}

function idSet(rows) {
  return new Set((Array.isArray(rows) ? rows : [])
    .map(r => String(r && r.id)).filter(id => id !== 'undefined' && id !== 'null'));
}

/**
 * Router yang boleh dipilih teknisi untuk pasang baru PPPoE.
 * info = mikrotikService.voucherRouterInfo()
 * ({ pppoeRouters, voucherRouters, unknownRouters }).
 * Router dual (PPPoE+Voucher) boleh: ia memang melayani PPPoE.
 */
function installPppoeRouters(routers, info) {
  const active = (Array.isArray(routers) ? routers : [])
    .filter(r => r && r.id !== undefined && r.id !== null && isRouterActive(r));
  const pppoeIds = idSet(info && info.pppoeRouters);
  const allowed = active.filter(r => pppoeIds.has(String(r.id)));
  if (allowed.length) return allowed;
  // Instalasi satu router aktif yang bukan voucher: router itu
  // satu-satunya tujuan PPPoE yang mungkin, jangan kunci mati.
  const voucherIds = idSet(info && info.voucherRouters);
  if (active.length === 1 && !voucherIds.has(String(active[0].id))) {
    return active;
  }
  return [];
}

/**
 * Validasi router_id kiriman teknisi. Kosong = null (pemanggil
 * memutuskan wajib/tidak). Selain itu wajib router PPPoE aktif
 * dari daftar pilihan; alasan penolakan disebut jujur.
 */
function validateInstallRouterId(raw, routers, info) {
  if (raw === undefined || raw === null || String(raw).trim() === '' ||
      String(raw).trim() === '0') {
    return null;
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) ||
      Number(text) <= 0) {
    throw guardError('Router tidak valid. Pilih router dari daftar.');
  }
  const id = Number(text);
  const all = Array.isArray(routers) ? routers : [];
  const row = all.find(r => r && String(r.id) === String(id));
  if (!row) {
    throw guardError('Router yang dipilih tidak ditemukan. Muat ulang daftar router.');
  }
  if (!isRouterActive(row)) {
    throw guardError(
      'Router yang dipilih sedang nonaktif dan tidak bisa dipakai ' +
      'pasang baru. Pilih router PPPoE aktif lain atau hubungi Admin.');
  }
  const allowed = installPppoeRouters(all, info);
  if (!allowed.some(r => String(r.id) === String(id))) {
    const voucherIds = idSet(info && info.voucherRouters);
    const pppoeIds = idSet(info && info.pppoeRouters);
    if (voucherIds.has(String(id)) && !pppoeIds.has(String(id))) {
      throw guardError(
        'Router yang dipilih adalah MikroTik Voucher, bukan MikroTik ' +
        'PPPoE. Pelanggan pasang baru tidak boleh dipasang ke router voucher.');
    }
    throw guardError(
      'Router yang dipilih belum teridentifikasi sebagai MikroTik PPPoE. ' +
      'Hubungi Admin agar peran router dipastikan dulu.');
  }
  return id;
}

/**
 * Penjaga kapasitas ODP bersama pasang baru web + API
 * (audit 32 #6). Dulu API menolak ODP penuh tetapi web hanya
 * memeriksa ODP ada + wilayah: ODP penuh tembus, port PON
 * dobel lolos, used_ports tidak naik. Pemakaian nyata =
 * pelanggan + AP voucher (satu port, secret yang sudah jadi
 * pelanggan tidak dihitung dua kali) + ODP anak cascade,
 * sama hitungan odpService.enrichUsage.
 */
function odpTableExists(db, name) {
  try {
    return Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch (_) { return false; }
}

function odpUsage(db, odpId) {
  const odp = db.prepare('SELECT * FROM odps WHERE id = ?').get(odpId);
  if (!odp) return null;
  const customerCount = Number(db.prepare(
    'SELECT COUNT(*) AS c FROM customers WHERE odp_id = ?').get(odpId)?.c || 0);
  let apCount = 0;
  if (odpTableExists(db, 'ap_voucher_profiles')) {
    try {
      apCount = Number(db.prepare(`SELECT COUNT(DISTINCT LOWER(TRIM(p.secret_name))) AS c
        FROM ap_voucher_profiles p
        WHERE p.odp_id = ? AND TRIM(p.secret_name) <> ''
          AND NOT EXISTS (SELECT 1 FROM customers c
            WHERE TRIM(COALESCE(c.pppoe_username, '')) <> ''
              AND LOWER(TRIM(c.pppoe_username)) = LOWER(TRIM(p.secret_name)))`)
        .get(odpId)?.c || 0);
    } catch (_) { apCount = 0; }
  }
  let childOdpCount = 0;
  try {
    childOdpCount = Number(db.prepare(
      "SELECT COUNT(*) AS c FROM odps WHERE parent_type IN ('odp','odc') AND parent_id = ?")
      .get(odpId)?.c || 0);
  } catch (_) { childOdpCount = 0; }
  const usedPonPorts = db.prepare(
    `SELECT pon_port FROM customers
     WHERE odp_id = ? AND pon_port IS NOT NULL AND TRIM(pon_port) != ''`)
    .all(odpId).map((r) => String(r.pon_port).trim());
  const capacity = Number(odp.port_capacity);
  const usedCount = customerCount + apCount + childOdpCount;
  return {
    odp, capacity, customerCount, apCount, childOdpCount, usedCount,
    remaining: Number.isInteger(capacity) && capacity > 0
      ? Math.max(0, capacity - usedCount) : 0,
    usedPonPorts
  };
}

function odpConflict(message) {
  const e = new Error(message);
  e.statusCode = 409;
  return e;
}

/** Tolak ODP penuh / kapasitas tak terbaca / port PON dobel. */
function assertOdpSlotAvailable(db, odpId, ponPort) {
  const usage = odpUsage(db, odpId);
  if (!usage) {
    const e = new Error('ODP tidak ditemukan.');
    e.statusCode = 404;
    throw e;
  }
  if (String(usage.odp.node_kind || 'odp').trim().toLowerCase() === 'odc') {
    throw odpConflict(
      `“${usage.odp.name}” adalah ODC. Pelanggan harus disambungkan ke ODP.`);
  }
  if (!Number.isInteger(usage.capacity) || usage.capacity <= 0) {
    throw odpConflict(
      'Kapasitas port ODP belum terbaca; pelanggan tidak didaftarkan ke ODP ini.');
  }
  if (usage.usedCount >= usage.capacity) {
    throw odpConflict(
      `ODP ${usage.odp.name} penuh (${usage.usedCount}/${usage.capacity} port). Pilih ODP lain.`);
  }
  const wantedPort = String(ponPort || '').trim();
  if (wantedPort && usage.usedPonPorts.some(
      (p) => p.toLowerCase() === wantedPort.toLowerCase())) {
    throw odpConflict(
      `Port PON ${wantedPort} di ODP ${usage.odp.name} sudah dipakai pelanggan lain. Pilih port lain.`);
  }
  return usage;
}

/**
 * Buat pelanggan + kunci slot ODP dalam SATU transaksi:
 * cek kapasitas/port di dalam transaksi (balapan dua teknisi
 * tidak sama-sama lolos), used_ports diselaraskan ke hitungan
 * nyata sesudah insert (kolom lama bisa basi). createFn wajib
 * memakai db yang sama. Tanpa ODP: createFn langsung.
 */
function createCustomerWithOdpGuard(db, odpId, ponPort, createFn) {
  if (!odpId) return { inserted: createFn(), odpPortRecorded: null, usage: null };
  const run = db.transaction(() => {
    assertOdpSlotAvailable(db, odpId, ponPort);
    const inserted = createFn();
    const usage = odpUsage(db, odpId);
    let recorded = false;
    try {
      const cols = db.prepare('PRAGMA table_info(odps)').all().map((c) => c.name);
      if (cols.includes('used_ports')) {
        db.prepare('UPDATE odps SET used_ports = ? WHERE id = ?')
          .run(usage.usedCount, odpId);
        recorded = true;
      }
    } catch (_) { recorded = false; }
    return { inserted, odpPortRecorded: recorded, usage };
  });
  return run();
}

/**
 * Field ODP yang boleh diubah teknisi lewat update_odp hanya
 * koordinat (koreksi titik di lapangan). Kapasitas dan PON
 * terkunci nilai lama: kiriman berbeda ditolak jujur, bukan
 * diam-diam diterapkan/diabaikan. Koordinat wajib pasangan
 * valid, bukan 0,0.
 */
function validateTechOdpUpdate(existing, body = {}) {
  if (!existing) throw guardError('ODP tidak ditemukan.');
  const capRaw = body.odp_port_capacity ?? body.port_capacity;
  if (capRaw !== undefined && capRaw !== null && String(capRaw).trim() !== '' &&
      Number(capRaw) !== Number(existing.port_capacity)) {
    throw guardError(
      'Kapasitas port ODP tidak bisa diubah teknisi. Hubungi Admin bila kapasitas fisik ODP berubah.');
  }
  const ponRaw = body.odp_pon_port ?? body.pon_port;
  if (ponRaw !== undefined && ponRaw !== null && String(ponRaw).trim() !== '' &&
      String(ponRaw).trim() !== String(existing.pon_port || '').trim()) {
    throw guardError(
      'Port PON ODP tidak bisa diubah teknisi. Hubungi Admin bila jalur PON ODP berubah.');
  }
  const latRaw = String(body.odp_lat ?? body.lat ?? '').trim();
  const lngRaw = String(body.odp_lng ?? body.lng ?? '').trim();
  const lat = latRaw || String(existing.lat || '').trim();
  const lng = lngRaw || String(existing.lng || '').trim();
  if (!lat || !lng) {
    throw guardError('Koordinat ODP wajib lengkap (lat + lng) untuk mengubah data ODP.');
  }
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90 ||
      !Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180 ||
      (latNum === 0 && lngNum === 0)) {
    throw guardError('Koordinat ODP tidak valid.');
  }
  return {
    name: existing.name,
    olt_id: existing.olt_id,
    pon_port: existing.pon_port || '',
    port_capacity: existing.port_capacity,
    lat: String(latNum),
    lng: String(lngNum),
    description: existing.description || ''
  };
}

/** Audit36 #2 + Audit37 #4: Profile Isolir teknisi HANYA
 * 'isolir' + profil setting Admin yang tervalidasi. Profil
 * pelanggan lama TIDAK lagi masuk allowlist: satu pelanggan
 * lama berprofil bebas/paket yang lolos dari jalur lain dulu
 * menular jadi pilihan sah semua pasang baru. Setting admin
 * tervalidasi = nama profil wajar, bukan nama paket apa pun
 * (profil paket = terisolir tetap full speed), bukan
 * 'default'. Daftar dropdown dan validasi POST memakai
 * definisi yang sama persis. */
function validIsolirSettingProfile(raw, packageNames = []) {
  const name = String(raw || '').trim();
  if (!name || name.length > 64 ||
      !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) return '';
  const key = name.toLowerCase();
  if (key === 'default') return '';
  const packages = new Set((packageNames || [])
    .map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
  return packages.has(key) ? '' : name;
}
function isolirProfileAllowlist({ settingProfile = '',
    packageNames = [] } = {}) {
  const out = ['isolir'];
  const setting = validIsolirSettingProfile(settingProfile, packageNames);
  if (setting && setting.toLowerCase() !== 'isolir') out.push(setting);
  return out;
}
/**
 * Audit38 #6: kosong = setting Admin custom tervalidasi
 * bila ada (allowlist[1]), bukan selalu 'isolir'. Setting
 * tidak tervalidasi sudah dibuang allowlist, jadi kosong
 * jatuh ke 'isolir' jujur.
 */
function defaultTechIsolirProfile(allowlist) {
  const list = Array.isArray(allowlist) ? allowlist : [];
  return list.length > 1 ? list[1] : (list[0] || 'isolir');
}
function validateTechIsolirProfile(raw, allowlist) {
  const name = String(raw || '').trim() ||
    defaultTechIsolirProfile(allowlist);
  const hit = (allowlist || []).find(
    (n) => String(n).trim().toLowerCase() === name.toLowerCase());
  if (!hit) {
    throw guardError(
      'Profile Isolir "' + name + '" tidak boleh dipakai teknisi ' +
      '(profil paket/bebas ditolak agar pelanggan terisolir ' +
      'benar-benar terisolir). Pilih dari daftar Profile Isolir ' +
      'atau hubungi Admin.');
  }
  return hit;
}
/**
 * Audit37 #4: profil pilihan POST wajib benar-benar ada di
 * router tujuan (daftar profil terbaca dari MikroTik itu),
 * bukan hanya lolos allowlist nama. Profil tidak ada di
 * router = pelanggan tersimpan dengan isolir yang pasti
 * gagal saat suspend. Kembalikan ejaan persis di router.
 */
function validateTechIsolirProfileOnRouter(raw, allowlist, routerProfiles) {
  const allowed = validateTechIsolirProfile(raw, allowlist);
  const profiles = Array.isArray(routerProfiles) ? routerProfiles : [];
  const hit = profiles
    .map((p) => String((p && p.name) || p || '').trim())
    .find((name) => name.toLowerCase() === allowed.toLowerCase());
  if (!hit) {
    throw guardError(
      'Profile Isolir "' + allowed + '" belum ada di router tujuan. ' +
      'Pelanggan belum dibuat; minta Admin membuat profil isolir ' +
      'itu di MikroTik atau samakan setting Profile Isolir, ' +
      'lalu kirim lagi.');
  }
  return hit;
}

module.exports = {
  isPackageActive,
  activeInstallPackages,
  assertInstallPackageActive,
  techInstallDefaults,
  validateInstallPppoePassword,
  isRouterActive,
  installPppoeRouters,
  validateInstallRouterId,
  odpUsage,
  assertOdpSlotAvailable,
  createCustomerWithOdpGuard,
  validateTechOdpUpdate,
  validIsolirSettingProfile,
  isolirProfileAllowlist,
  defaultTechIsolirProfile,
  validateTechIsolirProfile,
  validateTechIsolirProfileOnRouter
};
