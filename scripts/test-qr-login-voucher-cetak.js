'use strict';
const assert = require('assert');
const fs = require('fs');
const { normalizeHost, hostFromSettings, loginUrl, resolveHotspotHost, qrPayload, sanitizeVoucherPrefix } = require('../utils/hotspotLoginQr');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// Host dari setting, dibersihkan dari skema/path; placeholder wifi.id ditolak.
ok(normalizeHost('http://gobes.net.wifi.id/login') === 'gobes.net.wifi.id');
ok(normalizeHost('wifi.id') === '');
ok(normalizeHost('') === '' && normalizeHost('bukan host!') === '');
ok(hostFromSettings({ hotspot_dns: 'login.gobes.net' }) === 'login.gobes.net');
ok(hostFromSettings({ hotspot_gateway: '10.5.50.1' }) === '10.5.50.1');
ok(hostFromSettings({}) === '');

// URL login hotspot MikroTik + username/password ter-encode.
ok(loginUrl('login.gobes.net', '12345678', '12345678') === 'http://login.gobes.net/login?username=12345678&password=12345678');
ok(loginUrl('login.gobes.net', 'user 1', 'p@ss') === 'http://login.gobes.net/login?username=user%201&password=p%40ss');
ok(loginUrl('', '12345678') === '');
ok(qrPayload('login.gobes.net', '12345678', '12345678').startsWith('http://login.gobes.net/login?'));
ok(qrPayload('', '12345678', '12345678') === '12345678'); // host belum ketemu: jujur kode saja

(async () => {
  // Fallback baca dns-name profil hotspot MikroTik (mock, baca saja).
  const mock = { getHotspotProfiles: async (rid) => {
    assert.strictEqual(rid, 99);
    return [{ name: 'default', 'dns-name': '' }, { name: 'gobes.net', 'dns-name': 'gobes.net.wifi.id' }];
  } };
  const r = await resolveHotspotHost({ settings: {}, routerId: 99, mikrotikService: mock });
  ok(r.host === 'gobes.net.wifi.id' && r.source === 'mikrotik');
  const r2 = await resolveHotspotHost({ settings: { hotspot_dns: 'login.gobes.net' }, routerId: 99, mikrotikService: mock });
  ok(r2.host === 'login.gobes.net' && r2.source === 'setting');
  const r3 = await resolveHotspotHost({ settings: {}, routerId: 98, mikrotikService: { getHotspotProfiles: async () => { throw new Error('putus'); } } });
  ok(r3.host === '');
  // Preset GobesNet: DNS Name terbukti screenshot Imam gobes.net.wifi.id.
  const r4 = await resolveHotspotHost({ settings: { company_header: 'GOBES NET' }, routerId: 97, mikrotikService: { getHotspotProfiles: async () => [{ name: 'gobes.net', 'dns-name': '' }] } });
  ok(r4.host === 'gobes.net.wifi.id' && r4.source === 'preset-ssid-gobesnet');
  ok(sanitizeVoucherPrefix('7h', 'numbers') === '' && sanitizeVoucherPrefix('77', 'numbers') === '77');
  ok(sanitizeVoucherPrefix('7h', 'mixed') === '7h' && sanitizeVoucherPrefix('77', 'letters') === '');

  // Decode QR asli: payload hasil scan harus URL login + kode, bukan kode saja.
  let QRCode, jsQR, PNG;
  try { QRCode = require('qrcode'); jsQR = require('jsqr'); ({ PNG } = require('pngjs')); } catch (_) {}
  if (QRCode && jsQR && PNG) {
    const payload = qrPayload('gobes.net.wifi.id', '12345678', '12345678');
    const buf = await QRCode.toBuffer(payload, { width: 320, margin: 2 });
    const png = PNG.sync.read(buf);
    const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    ok(decoded && decoded.data === 'http://gobes.net.wifi.id/login?username=12345678&password=12345678', 'decode QR: ' + (decoded && decoded.data));
  }

  // Semua gaya cetak + seller memakai QR login ini.
  const admin = fs.readFileSync('routes/adminPortal.js', 'utf8');
  ok(admin.includes('resolveHotspotHost({ settings, routerId: batch.router_id'));
  ok(admin.includes('qrPayload(hotspot.host, v.code, v.password)'));
  ok(!admin.includes('QRCode.toDataURL(String(v.code)'));
  ok(admin.includes('qrcode:') && admin.includes('login_url:'));
  const printView = fs.readFileSync('views/admin/print_vouchers.ejs', 'utf8');
  ok(printView.includes('qrByCode[v.code]') && printView.includes('hotspotQrNotice'));
  const agent = fs.readFileSync('routes/agentPortal.js', 'utf8');
  ok(agent.includes('qrPayload(hotspot.host, tx.voucher_code, tx.voucher_password)'));
  const thermal = fs.readFileSync('views/agent/print_thermal_voucher.ejs', 'utf8');
  ok(thermal.includes('qrLogin') && thermal.includes('Scan QR untuk langsung login WiFi'));

  const vouchersView = fs.readFileSync('views/admin/vouchers.ejs', 'utf8');
  ok(vouchersView.includes('tpl-editor') && vouchersView.includes("v === 'template' ? '' : 'none'"));
  ok(vouchersView.includes('transform:scale(1.55)'));
  ok(vouchersView.includes('previewQrLogin') && vouchersView.includes('previewLoginUrl'));
  ok((vouchersView.match(/%qrcode%/g) || []).length >= 4, 'QR pratinjau semua gaya');
  ok(vouchersView.includes('height:270px'));
  ok(!vouchersView.includes('Adhar'));
  ok(vouchersView.includes('savedPrintState') && vouchersView.includes('refreshSaveStatus'));
  ok(admin.includes('previewQrLogin') && admin.includes("qrPayload(previewHotspotHost, '12345678'"));
  const settingsView = fs.readFileSync('views/admin/settings.ejs', 'utf8');
  ok(settingsView.includes('name="hotspot_dns"') && settingsView.includes('Alamat Login Hotspot'));
  ok(admin.includes('normalizeHost(rawHotspot)'));
  const updater = fs.readFileSync('services/gobesnetUpdateService.js', 'utf8');
  ok(updater.includes('compareVersions(candidate.version, remote.version)'));
  ok(!vouchersView.includes('Durasi:7Jam'));
  const mks = fs.readFileSync('utils/mikhmonPrintTemplate.js', 'utf8');
  ok(mks.includes('white-space:nowrap') && mks.includes('font-size:6.5px;font-style:italic'));
  console.log(`test-qr-login-voucher-cetak: ${n} lulus`);
})().catch((e) => { console.error(e); process.exit(1); });

// Audit 182958: templat khusus QR/keterangan, dropdown belum simpan,
// awalan 7h tidak dipaksa, jam batch UTC->WIB.
{
  const admin2 = fs.readFileSync('routes/adminPortal.js', 'utf8');
  const view2 = fs.readFileSync('views/admin/vouchers.ejs', 'utf8');
  let m = 0; const ok2 = (c, msg) => { assert(c, msg); m++; };
  ok2(admin2.includes('isOldDefaultRow') && admin2.includes('Scan QR untuk langsung login'));
  ok2(view2.includes('outside: false') && view2.includes('closeVoucherTemplateModal'));
  ok2(view2.includes('cleanPrefixForCharset') && admin2.includes('sanitizeVoucherPrefix(prefix, charset)'));
  ok2(admin2.includes('formatBatchCreatedWib') && admin2.includes('CURRENT_TIMESTAMP'));
  console.log(`audit-182958: ${m} lulus`);
}
