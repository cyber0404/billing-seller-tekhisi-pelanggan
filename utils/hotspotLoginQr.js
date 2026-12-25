'use strict';
// QR voucher cetak: scan langsung login hotspot MikroTik.
// Isi QR = URL login hotspot + username/password, bukan kode saja.
// Alamat hotspot TIDAK dikarang: dari setting (hotspot_dns/hotspot_name/
// hotspot_gateway/hotspot_login_host), kalau kosong dibaca dns-name profil
// hotspot MikroTik router tujuan (baca saja, sama seperti customerAPI).
// Kalau tetap tidak ketemu, instalasi GobesNet memakai preset SSID voucher
// Imam yang terbukti (gobes.net.wifi.id); instalasi lain QR berisi kode saja
// + pemberitahuan jujur, alamat tidak dikarang untuk merek lain.
const cache = new Map(); // routerId -> {host, at}
const TTL = 10 * 60 * 1000;

function normalizeHost(raw) {
  let h = String(raw || '').trim();
  if (!h) return '';
  h = h.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
  if (!h || h.toLowerCase() === 'wifi.id') return ''; // placeholder lama, bukan alamat login
  if (!/^[a-zA-Z0-9._-]+(:\d+)?$/.test(h)) return '';
  return h;
}

function hostFromSettings(settings) {
  const s = settings || {};
  for (const k of ['hotspot_dns', 'hotspot_name', 'hotspot_gateway', 'hotspot_login_host']) {
    const h = normalizeHost(s[k]);
    if (h) return h;
  }
  return '';
}

function loginUrl(host, username, password) {
  const h = normalizeHost(host);
  const user = String(username || '').trim();
  const pass = String(password || '').trim();
  // Password hilang TIDAK ditebak sama dengan username: URL login
  // dengan password karangan membuat pembeli gagal login.
  if (!h || !user || !pass ||
      user.toLowerCase() === 'null' || pass.toLowerCase() === 'null') return '';
  return `http://${h}/login?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
}

async function resolveHotspotHost({ settings, routerId, mikrotikService } = {}) {
  const fromSettings = hostFromSettings(settings);
  if (fromSettings) return { host: fromSettings, source: 'setting' };
  const rid = Number(routerId || 0) || null;
  if (rid && cache.has(rid) && Date.now() - cache.get(rid).at < TTL) {
    return { host: cache.get(rid).host, source: 'mikrotik-cache' };
  }
  // Baca dns-name profil hotspot server MikroTik. Fungsi nyata di
  // mikrotikService adalah getHotspotProfiles (menu /ip/hotspot/profile);
  // dulu kode memanggil getApiConnection yang tidak ada, jadi dns-name
  // tidak pernah terbaca dan QR selalu berisi kode saja.
  try {
    let profiles = null;
    if (mikrotikService && typeof mikrotikService.getHotspotProfiles === 'function') {
      profiles = await mikrotikService.getHotspotProfiles(rid);
    } else if (mikrotikService && typeof mikrotikService.getApiConnection === 'function') {
      const conn = await mikrotikService.getApiConnection(rid);
      if (conn) profiles = await conn.write('/ip/hotspot/profile/print');
    }
    if (Array.isArray(profiles)) {
      for (const prof of profiles) {
        const h = normalizeHost(prof && (prof['dns-name'] || prof.dnsName));
        if (h) {
          if (rid) cache.set(rid, { host: h, at: Date.now() });
          return { host: h, source: 'mikrotik' };
        }
      }
    }
  } catch (_) {}
  // Preset hanya untuk instalasi GobesNet Imam: SSID voucher semua AP
  // terbukti gobes.net.wifi.id, jadi alamat login hotspotnya sama.
  const company = String((settings && (settings.company_header || settings.company_name)) || '');
  if (/gobes/i.test(company)) return { host: 'gobes.net.wifi.id', source: 'preset-ssid-gobesnet' };
  return { host: '', source: '' };
}

// Payload QR satu voucher: hanya URL login lengkap. Kode/password
// hilang = QR kosong (jujur belum terbaca), bukan QR kode tebakan.
function qrPayload(host, code, password) {
  return loginUrl(host, code, password);
}

module.exports = { normalizeHost, hostFromSettings, loginUrl, resolveHotspotHost, qrPayload, sanitizeVoucherPrefix };

// Awalan kode mengikuti karakter terpilih: Hanya Angka tidak boleh
// dipaksa awalan huruf dari paket lama (mis. 7h), kode harus angka penuh
// sepanjang code_length. Hanya Huruf sebaliknya membuang awalan angka.
function sanitizeVoucherPrefix(prefix, charset) {
  const p = String(prefix || '').trim();
  if (charset === 'numbers') return /^\d+$/.test(p) ? p : '';
  if (charset === 'letters') return /^[a-zA-Z]+$/.test(p) ? p : '';
  // Charset APK: awalan ikut huruf kecil/besar + angka persis,
  // awalan yang tidak cocok dibuang (sama pola numbers/letters).
  if (charset === 'alphanumeric_lower') return /^[a-z0-9]+$/.test(p) ? p : '';
  if (charset === 'alphanumeric_upper') return /^[A-Z0-9]+$/.test(p) ? p : '';
  return p;
}
