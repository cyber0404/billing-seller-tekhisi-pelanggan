'use strict';
/** Audit putaran 21 kelompok UANG/KEAMANAN:
 * 1) Restore settings: kontak/rekening/keamanan/AI publik/ACS/
 *    OTP/QRIS enabled/social/templat cetak tidak diambil dari
 *    file backup (nilai aktif dipertahankan, dibuang dilaporkan,
 *    field berubah dilaporkan).
 * 2) Templat cetak voucher: sanitizer allowlist — handler tanpa
 *    kutip, svg/math/iframe/object/embed/form/base/meta refresh,
 *    javascript:/data:text/html tidak lolos; templat MKS sah utuh.
 * 3) Baris ACS url=local tidak menghidupkan proxy builtin saat
 *    use_builtin_acs mati (daftar/aksi ditolak jujur); task
 *    pending kedaluwarsa 24 jam / dibatalkan saat builtin mati.
 * Lokal saja: DB in-memory, tanpa jaringan/WA/pembayaran/build. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory + stub ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE genieacs_servers (id INTEGER PRIMARY KEY, name TEXT,
    url TEXT, username TEXT, password TEXT, location TEXT,
    status TEXT DEFAULT 'active', device_count INTEGER, last_sync TEXT);
  CREATE TABLE acs_devices (id TEXT PRIMARY KEY, serial_number TEXT,
    manufacturer TEXT, product_class TEXT, oui TEXT, software_version TEXT,
    hardware_version TEXT, ip_address TEXT, connection_request_url TEXT,
    connection_request_user TEXT, connection_request_pass TEXT,
    tags TEXT DEFAULT '[]', params TEXT DEFAULT '{}', last_inform TEXT,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE acs_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL, name TEXT NOT NULL, payload TEXT DEFAULT '{}',
    status TEXT DEFAULT 'pending', result TEXT,
    retry_count INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => st.run(...a) };
  },
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  getAppSetting: (k, d) => d,
  saveAppSetting: () => {},
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
seed("INSERT INTO genieacs_servers VALUES (1,'Baris Local','local',NULL,NULL,'','active',NULL,NULL)");
seed("INSERT INTO genieacs_servers VALUES (2,'ACS Rust','https://acs2.example.test',NULL,NULL,'','active',NULL,NULL)");
seed(`INSERT INTO acs_devices (id,serial_number,manufacturer,product_class,oui,tags,params,last_inform,created_at,updated_at)
  VALUES ('001122-ONT-SN1','SN1','Fixture','ONT','001122','["bootstrapped"]','{}','2026-12-24T09:00:00.000Z','2026-12-24T09:00:00.000Z','2026-12-24T09:00:00.000Z')`);

let currentSettings = {
  use_builtin_acs: false,
  genieacs_url: 'local',
  automation_enabled: false,
  genieacs_monitoring_enabled: false,
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: (obj) => { Object.assign(currentSettings, obj || {}); return true; },
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getNowLocalISO: () => '2026-12-24T10:00:00',
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') {
    return {
      create: (cfg) => ({ _cfg: cfg, get: async () => ({ data: [] }), post: async () => ({ data: {} }) }),
      get: async () => ({ data: [] }), post: async () => ({ data: {} }),
    };
  }
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request) ||
      (request === './database' && /\/config\//.test(parent.filename))) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) return settingsStub;
  return origLoad.apply(this, arguments);
};

(async () => {
  // ===== 1. Restore settings =====
  const backupSvc = require('../services/backupService');
  const current = {
    company_whatsapp: '6281111111111', company_phone: '6281111111111',
    company_header: 'GobesNet', company_logo: '/logo-aktif.png',
    feature_contact_phone: '6281111111111', meta_business_phone: '6281111111111',
    bank_name: 'Bank Aktif', bank_account_number: '111', bank_account_holder: 'Aktif',
    use_builtin_acs: false, login_otp_enabled: true,
    security_auto_block_enabled: true, security_admin_threshold: 5,
    security_hotspot_threshold: 5, security_hotspot_distinct_users: 3,
    whatsapp_ai_enabled: 'admin_only', telegram_group_ai_enabled: false,
    ai_provider: 'gemini', ai_self_healing_enabled: false, openai_model: 'model-aktif',
    qris_static_enabled: true, donation_qris_enabled: true,
    social_facebook: 'https://facebook.example/aktif',
    social_instagram: '', social_tiktok: '', social_maps_url: 'https://maps.example/aktif',
    voucher_print_template_header: '<div>aktif</div>',
    voucher_print_template_row: '<div>%username%</div>',
    voucher_print_template_footer: '</div>',
    voucher_print_default_style: 'mks', voucher_print_use_template: false,
    genieacs_url: 'https://acs2.example.test', genieacs_monitoring_enabled: true,
    wa_send_paused: true, telegram_notify_bruteforce_enabled: true,
    automation_enabled: true, attendance_geofencing: 'true', radius_enabled: '0',
    footer_info: 'Footer lama', timezone: 'Asia/Jakarta',
    whatsapp_enabled: false, portal_banner_text: 'Banner lama',
    qris_static_payload: 'payload-aktif',
  };
  const hostile = {
    company_whatsapp: '6289999999999', company_phone: '6289999999999',
    company_header: 'Jahat', company_logo: 'https://jahat.example/logo.png',
    feature_contact_phone: '6289999999999', meta_business_phone: '6289999999999',
    contact_email: 'jahat@example.test', ewallet_dana_number: '6289999999999',
    bank_name: 'Bank Jahat', bank_account_number: '999', bank_account_holder: 'Jahat',
    use_builtin_acs: true, login_otp_enabled: false,
    security_auto_block_enabled: false, security_admin_threshold: 9999,
    security_hotspot_threshold: 9999, security_hotspot_distinct_users: 9999,
    whatsapp_ai_enabled: true, telegram_group_ai_enabled: true,
    ai_provider: 'custom', ai_self_healing_enabled: true, ai_mode: 'public',
    openai_model: 'model-mahal-jahat',
    qris_static_enabled: false, donation_qris_enabled: 'disabled',
    social_facebook: 'https://jahat.example/fb', social_instagram: 'https://jahat.example/ig',
    social_tiktok: 'https://jahat.example/tt', social_maps_url: 'https://jahat.example/maps',
    voucher_print_template_header: '<svg onload=alert(1)>',
    voucher_print_template_row: '<img src=x onerror=alert(1)>%username%',
    voucher_print_template_footer: '<script>alert(1)</script>',
    voucher_print_default_style: 'template', voucher_print_use_template: true,
    genieacs_url: 'local', genieacs_monitoring_enabled: false, acs_timeout: 1,
    wa_send_paused: false, telegram_notify_bruteforce_enabled: false,
    automation_enabled: false, attendance_geofencing: 'false', radius_enabled: '1',
    footer_info: 'Footer baru', timezone: 'Asia/Jakarta',
    whatsapp_enabled: true, portal_banner_text: 'Banner baru',
    qris_static_payload: 'payload-jahat', kunci_asing_xyz: 1,
  };
  const merged = backupSvc.mergeRestoredSettings(current, hostile);
  ok(merged.ok, 'restore: merge sah');
  for (const k of Object.keys(current)) {
    if (['footer_info', 'portal_banner_text'].includes(k)) continue;
    eq(merged.settings[k], current[k], 'restore: nilai aktif dipertahankan ' + k);
  }
  for (const k of ['contact_email', 'ewallet_dana_number', 'ai_mode', 'acs_timeout', 'kunci_asing_xyz']) {
    ok(!(k in merged.settings), 'restore: field jahat tanpa nilai aktif dibuang ' + k);
  }
  const protectedKeys = Object.keys(hostile).filter((k) =>
    !['footer_info', 'timezone', 'portal_banner_text',
      'qris_static_payload', 'kunci_asing_xyz'].includes(k));
  ok(protectedKeys.every((k) => merged.droppedProtected.includes(k)),
    'restore: semua field kontak/rekening/keamanan/AI/ACS/OTP/QRIS/social/templat dilaporkan droppedProtected');
  eq([...merged.changed].sort(), ['footer_info', 'portal_banner_text'],
    'restore: changed hanya field aman yang benar-benar berubah (timezone sama tidak dihitung)');
  ok(merged.droppedUnknown.includes('kunci_asing_xyz'),
    'restore: kunci asing tetap droppedUnknown');
  // Tanpa nilai aktif pun field terlindungi tidak diterima.
  const mergedEmpty = backupSvc.mergeRestoredSettings({}, {
    company_whatsapp: '6289999999999', bank_account_number: '999',
    use_builtin_acs: true, voucher_print_template_row: '<svg onload=alert(1)>',
    footer_info: 'Baru',
  });
  eq(mergedEmpty.settings, { footer_info: 'Baru' },
    'restore: settings aktif kosong, field terlindungi tetap tidak masuk');

  // ===== 2. Sanitizer templat cetak =====
  const { stripUnsafeVoucherTemplate, renderMikhmonPrint } =
    require('../utils/mikhmonPrintTemplate');
  const vectors = [
    '<svg onload=alert(1)><circle/></svg>teks',
    '<svg><animate onbegin=alert(1)></svg>',
    '<math><mtext><script>alert(1)</script></mtext></math>',
    '<img src=x onerror=alert(1)>',
    '<img src="x" onerror="alert(1)">',
    "<img src='x' OnErRoR='alert(1)'>",
    '<img/src=x/onerror=alert(1)>',
    '<details open ontoggle=alert(1)>x</details>',
    '<a href="javascript:alert(1)">klik</a>',
    '<a href="JaVaScRiPt:alert(1)">klik</a>',
    '<a href="&#106;avascript:alert(1)">klik</a>',
    '<a href="java&#9;script:alert(1)">klik</a>',
    '<a href="vbscript:msgbox(1)">klik</a>',
    '<a href="data:text/html,<script>alert(1)</script>">klik</a>',
    '<a href=https://ok.example href=javascript:alert(1)>klik</a>',
    '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<object data="data:text/html,alert(1)"></object>',
    '<embed src="data:text/html,alert(1)">',
    '<form action="javascript:alert(1)"><button formaction="javascript:alert(2)">x</button></form>',
    '<base href="https://jahat.example/">',
    '<meta http-equiv="refresh" content="0;url=https://jahat.example">',
    '<link rel=stylesheet href="https://jahat.example/x.css">',
    '<video><source src=x onerror=alert(1)></video>',
    '<body onload=alert(1)>x',
    '<div style="position:fixed;inset:0;background:url(javascript:alert(1))">x</div>',
    '<div style="width:expression(alert(1))">x</div>',
    '<style>@import "https://jahat.example/x.css"; .a{color:red}</style>',
    '<style>.a{background:url(data:text/html,alert(1))}</style>',
    '<script>alert(1)',
    '<?php echo 1; ?><div>ok</div>',
    '<img src="x" srcset="javascript:alert(1)">',
    '<a href="https://ok.example" onclick="alert(1)">klik</a>',
  ];
  for (const v of vectors) {
    const out = stripUnsafeVoucherTemplate(v);
    ok(!/\son\w+\s*=/i.test(out) && !/<(script|svg|math|iframe|object|embed|form|base|meta|link|video|button|details)\b/i.test(out) &&
      !/javascript:|vbscript:|data:text\/html|expression\(|@import|position\s*:\s*fixed/i.test(out),
      'sanitizer menolak: ' + v.slice(0, 60));
  }
  const mksTemplate = `<style>
@page{size:A4;margin:6mm}*{box-sizing:border-box}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{border:1px solid #0f172a;position:relative}.vc>*{position:relative}
.vp{position:absolute;top:8px;right:8px}
</style><div class="grid"><div class="card">
<div class="hd">GobesNet &copy;</div><div class="code">ABC123</div>
<img src="data:image/png;base64,iVBORw0KGgo=" alt="QR login" style="width:64px;height:64px">
<img src="/img/logo-voucher-gobesnet.svg?v=1" alt="Logo">
<a href="https://gobes.example/login" target="_blank">Login</a>
<table border="1" cellpadding="2"><tr><td colspan="2"><font color="#111" size="2">Masa aktif 7 hari</font></td></tr></table>
</div></div>`;
  const mksOut = stripUnsafeVoucherTemplate(mksTemplate);
  ok(mksOut.includes('@page{size:A4;margin:6mm}') && mksOut.includes('.grid{display:grid') &&
    mksOut.includes('position:absolute') && mksOut.includes('data:image/png;base64') &&
    mksOut.includes('/img/logo-voucher-gobesnet.svg') && mksOut.includes('&copy;') &&
    mksOut.includes('rel="noopener noreferrer"') && mksOut.includes('<table') &&
    mksOut.includes('<font color="#111"'),
    'sanitizer: templat MKS sah (style/grid/QR/logo/tabel/font/tautan) utuh');
  const builtinPrint = renderMikhmonPrint({
    vouchers: [{ code: 'ABC123', password: 'ABC123', comment: '' }],
    batch: { price: 5000, validity: '7d' }, qrByCode: {}, hotspotHost: 'gobes.net.wifi.id',
  });
  ok(builtinPrint.includes('mks-card') && builtinPrint.includes('ABC123'),
    'sanitizer: render MKS bawaan tidak berubah');

  // ===== 3. ACS local / builtin =====
  const { resolveAcsSources, isLocalAcsUrl } = require('../utils/acsSources');
  for (const u of ['local', 'LOCAL', 'local/', './local', 'local/devices']) {
    ok(isLocalAcsUrl(u), 'isLocalAcsUrl: ' + u);
  }
  for (const u of ['https://acs2.example.test', 'http://localhost:7557', '']) {
    eq(isLocalAcsUrl(u), false, 'bukan local: ' + (u || '(kosong)'));
  }
  const localRow = { id: 1, name: 'Baris Local', url: 'local' };
  const extRow = { id: 2, name: 'ACS Rust', url: 'https://acs2.example.test' };
  eq(resolveAcsSources({ settings: { use_builtin_acs: false, genieacs_url: 'local' },
    env: {}, extraServers: [localRow, extRow] }).map((s) => s.id), [2],
    'acsSources: bawaan mati + baris local + genieacs_url local = hanya eksternal');
  eq(resolveAcsSources({ settings: { use_builtin_acs: true, genieacs_url: 'local' },
    env: {}, extraServers: [localRow, extRow] }).map((s) => s.id), ['builtin', 2],
    'acsSources: bawaan aktif = builtin sekali, baris local tidak dobel');

  const genieacs = require('../config/genieacs');
  currentSettings.use_builtin_acs = false;
  currentSettings.genieacs_url = 'local';
  eq(genieacs.getAllACSServers().map((s) => s.id), [2],
    'genieacs: bawaan mati, daftar hanya ACS eksternal (local tidak tampil)');
  eq(genieacs.getACSServer('builtin'), null, 'genieacs: getACSServer builtin mati = null');
  eq(genieacs.getACSServer(1), null, 'genieacs: baris local mati = null');
  eq(genieacs.getACSServer('legacy').id, 2,
    'genieacs: genieacs_url local tidak dipakai, jatuh ke eksternal nyata');
  assert.throws(() => genieacs.createAxiosInstance({ id: 1, url: 'local' }),
    /ACS bawaan nonaktif/, 'genieacs: proxy local mati ditolak jujur'); n++;
  console.log('ok - genieacs: proxy local mati ditolak jujur');
  await assert.rejects(() => genieacs.reboot('SN1', 'builtin'),
    /ACS bawaan nonaktif/, 'genieacs: reboot builtin mati ditolak jujur'); n++;
  console.log('ok - genieacs: reboot builtin mati ditolak jujur');
  eq(await genieacs.getDevices('builtin'), [],
    'genieacs: perangkat builtin mati tidak tampil');

  // Task pending lama dibatalkan saat modul ACS dimuat dgn bawaan mati.
  const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const seedTask = (deviceId, name, status, createdAt) => Number(seed(
    `INSERT INTO acs_tasks (device_id,name,payload,status,created_at,updated_at)
     VALUES (?,?,?, ?,?,?)`, deviceId, name, '{}', status, createdAt, createdAt).lastInsertRowid);
  const loadTaskId = seedTask('001122-ONT-SN1', 'reboot', 'pending', oldIso);
  const acsSvc = require('../services/acsServerService');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(loadTaskId).status,
    'cancelled', 'acs: task pending dibatalkan saat bawaan mati (muat modul)');
  eq(acsSvc.getBuiltinDevices(), [], 'acs: getBuiltinDevices mati = kosong');
  eq(acsSvc.getBuiltinDevice('001122-ONT-SN1'), null, 'acs: getBuiltinDevice mati = null');

  // Bawaan aktif: builtin sekali, proxy jalan, task basi kedaluwarsa.
  currentSettings.use_builtin_acs = true;
  eq(genieacs.getAllACSServers().map((s) => s.id), ['builtin', 2],
    'genieacs: bawaan aktif, builtin sekali + eksternal');
  eq(genieacs.getACSServer(1).id, 'builtin',
    'genieacs: baris local aktif diwakili builtin kanonis');
  const proxy = genieacs.createAxiosInstance({ id: 1, url: 'local' });
  const devices = await proxy.get('/devices');
  eq(devices.data.map((d) => d._id), ['001122-ONT-SN1'],
    'genieacs: proxy aktif membaca perangkat local');
  const staleId = seedTask('001122-ONT-SN1', 'reboot', 'pending',
    new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
  const staleProgressId = seedTask('001122-ONT-SN1', 'factoryReset', 'in_progress',
    new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString());
  const freshId = seedTask('001122-ONT-SN1', 'refreshObject', 'pending',
    new Date().toISOString());
  const doneId = seedTask('001122-ONT-SN1', 'reboot', 'completed',
    new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString());
  eq(acsSvc.expireStaleBuiltinTasks({ deviceId: '001122-ONT-SN1' }), 2,
    'acs: 2 task basi kedaluwarsa');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(staleId).status,
    'expired', 'acs: pending >24 jam expired');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(staleProgressId).status,
    'expired', 'acs: in_progress >24 jam expired');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(freshId).status,
    'pending', 'acs: task segar tetap pending');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(doneId).status,
    'completed', 'acs: task selesai tidak diubah kedaluwarsa');
  seed("DELETE FROM acs_tasks WHERE id=?", freshId);

  // CWMP: task basi tidak diserahkan; mati = batal; hidup lagi
  // task batal tidak terkirim belakangan.
  const informXml = `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
 <soap:Header><cwmp:ID>1</cwmp:ID></soap:Header>
 <soap:Body><cwmp:Inform>
  <DeviceId><Manufacturer>Fixture</Manufacturer><OUI>001122</OUI>
  <ProductClass>ONT</ProductClass><SerialNumber>SN1</SerialNumber></DeviceId>
  <ParameterList></ParameterList>
 </cwmp:Inform></soap:Body></soap:Envelope>`;
  const cwmpCall = async (body, cookie) => {
    const res = { statusCode: 0, headers: {}, body: '',
      status(c) { this.statusCode = c; return this; },
      set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
      send(b) { this.body = String(b || ''); return this; } };
    await acsSvc.handleCwmpRequest({
      body, headers: cookie ? { cookie } : {},
      socket: { remoteAddress: '192.168.4.20' },
    }, res);
    return res;
  };
  const staleRebootId = seedTask('001122-ONT-SN1', 'reboot', 'pending',
    new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString());
  let res = await cwmpCall(informXml);
  eq(res.statusCode, 200, 'cwmp aktif: Inform dikenal diterima');
  const cookie = String(res.headers['set-cookie'] || '').split(';')[0];
  seed("DELETE FROM acs_tasks WHERE device_id='001122-ONT-SN1' AND id != ? AND status='pending'",
    staleRebootId);
  res = await cwmpCall('', cookie);
  eq(res.statusCode, 204, 'cwmp: task reboot basi tidak diserahkan (204)');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(staleRebootId).status,
    'expired', 'cwmp: task basi ditandai expired');

  const cancelId = seedTask('001122-ONT-SN1', 'reboot', 'pending', new Date().toISOString());
  currentSettings.use_builtin_acs = false;
  res = await cwmpCall(informXml);
  eq(res.statusCode, 404, 'cwmp mati: Inform 404');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(cancelId).status,
    'cancelled', 'cwmp mati: task pending dibatalkan');
  currentSettings.use_builtin_acs = true;
  res = await cwmpCall(informXml);
  const cookie2 = String(res.headers['set-cookie'] || '').split(';')[0] || cookie;
  seed("DELETE FROM acs_tasks WHERE device_id='001122-ONT-SN1' AND id != ? AND status='pending'",
    cancelId);
  res = await cwmpCall('', cookie2);
  eq(res.statusCode, 204, 'cwmp hidup lagi: task batal tidak terkirim belakangan');
  eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?').get(cancelId).status,
    'cancelled', 'cwmp hidup lagi: status tetap cancelled');
  currentSettings.use_builtin_acs = false;

  // ===== Statis permukaan kelas sama =====
  const adminSrc = read('routes/adminPortal.js');
  ok(adminSrc.includes('stripUnsafeVoucherTemplate') &&
    !adminSrc.includes("out.replace(/\\son\\w+"),
    'statis: cetak voucher memakai sanitizer allowlist, blacklist lama hilang');
  ok(adminSrc.includes('restoreSettingsSummary(result)') &&
    (adminSrc.match(/restoreSettingsSummary\(result\)/g) || []).length >= 2,
    'statis: hasil restore berubah/dibuang tampil di restore + upload-restore');
  ok(adminSrc.includes('genieacs_url harus URL http') &&
    adminSrc.includes('cancelPendingBuiltinTasks()'),
    'statis: genieacs_url local ditolak + matikan builtin membatalkan task');
  for (const f of ['routes/acsPortal.js', 'routes/techPortal.js']) {
    const src = read(f);
    ok(src.includes('isLocalAcsUrl') && src.includes('ACS bawaan nonaktif; server local tidak dipakai'),
      'statis: ' + f + ' menyaring/menolak local saat bawaan mati');
  }
  ok(read('routes/acsPortal.js').includes('externalAcsUrlError'),
    'statis: tambah/edit server ACS eksternal divalidasi http/https');
  ok(!read('utils/acsSources.js').includes('hasLocalRow') &&
    !read('services/diagnosticsService.js').includes("normalizeAcsUrl(s.url) === 'local'"),
    'statis: baris local tidak lagi menghidupkan builtin di sumber/Monitoring');
  ok(read('services/cronService.js').includes('expireStaleBuiltinTasks') &&
    read('services/cronService.js').includes('cancelPendingBuiltinTasks'),
    'statis: maintenance harian kedaluwarsa/batal task builtin');

  console.log(`\ntest-audit-putaran21-uang: ${n} lulus, 0 gagal`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
