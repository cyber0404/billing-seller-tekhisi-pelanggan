'use strict';
// QR voucher cetak: scan langsung login hotspot MikroTik.
// Isi QR = URL login hotspot + username/password, bukan kode saja.
// Alamat hotspot TIDAK dikarang: dari setting (hotspot_dns/hotspot_name/
// hotspot_gateway/hotspot_login_host), kalau kosong dibaca dns-name profil
// hotspot MikroTik router tujuan (baca saja, sama seperti customerAPI).
// Kalau tetap tidak ketemu, QR kembali berisi kode saja + pemberitahuan jujur.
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
  if (!h || !username) return '';
  return `http://${h}/login?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password ?? username)}`;
}

async function resolveHotspotHost({ settings, routerId, mikrotikService } = {}) {
  const fromSettings = hostFromSettings(settings);
  if (fromSettings) return { host: fromSettings, source: 'setting' };
  const rid = Number(routerId || 0) || null;
  if (rid && cache.has(rid) && Date.now() - cache.get(rid).at < TTL) {
    return { host: cache.get(rid).host, source: 'mikrotik-cache' };
  }
  if (mikrotikService && typeof mikrotikService.getApiConnection === 'function') {
    try {
      const conn = await mikrotikService.getApiConnection(rid);
      if (conn) {
        const profiles = await conn.write('/ip/hotspot/profile/print');
        if (Array.isArray(profiles)) {
          for (const p of profiles) {
            const h = normalizeHost(p['dns-name'] || p.dnsName);
            if (h) {
              if (rid) cache.set(rid, { host: h, at: Date.now() });
              return { host: h, source: 'mikrotik' };
            }
          }
        }
      }
    } catch (_) {}
  }
  return { host: '', source: '' };
}

// Payload QR satu voucher: URL login bila host ketemu, selain itu kode saja.
function qrPayload(host, code, password) {
  return loginUrl(host, code, password) || String(code || '');
}

module.exports = { normalizeHost, hostFromSettings, loginUrl, resolveHotspotHost, qrPayload };
