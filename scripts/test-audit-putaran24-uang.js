'use strict';
/** Audit putaran 24 kelompok UANG/KEAMANAN:
 * 1) Stored XSS onclick JSON: encodeURIComponent TIDAK mengode
 *    kutip tunggal, jadi catatan/nama berisi ' menembus string
 *    JS di onclick="...('...')" (entity HTML didekode browser
 *    sebelum JS jalan). Semua pola encodeURIComponent(JSON...)
 *    di views wajib .replace(/'/g, '%27'), termasuk kelas sama:
 *    password WiFi ACS, pesan menu terkunci, konfirmasi pool.
 * 2) Restore settings tidak boleh mematikan whatsapp_enabled/
 *    telegram_enabled/telegram_notify_outage/laporan harian
 *    teknisi/briefing pagi/backup otomatis (+jadwalnya) dan
 *    tidak boleh mengubah multi_router_mode: protected kelas
 *    sama (varian nama ikut tertahan), nilai aktif dipertahankan.
 * 3) Logout semua peran POST saja (admin/kasir, seller, kolektor,
 *    teknisi, pelanggan): GET logout bisa ditembak lintas situs.
 *    Tombol web/WebView jadi form POST + button kelas/isi sama;
 *    CSRF Origin/Referer global app-customer.js melindungi POST.
 * Lokal saja: stub modul, tanpa jaringan/WA/pembayaran/build/
 * upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

function walkEjs(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir + '/' + e.name;
    if (e.isDirectory()) walkEjs(rel, out);
    else if (e.name.endsWith('.ejs')) out.push(rel);
  }
  return out;
}
const viewFiles = walkEjs('views');

// ---------- Stub modul (settings/DB/logger/service tidak disentuh) ----------
const settingsStub = {
  getSetting: (k, d) => d, getSettings: () => ({}),
  getSettingsWithCache: () => ({}), saveSettings: () => true,
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  getNowLocal: () => '2026-12-24 10:00:00',
  getNowLocalISO: () => '2026-12-24T10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  parseDateInTimezone: (v) => new Date(v),
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
};
const dbStub = {
  prepare: () => ({ get: () => null, all: () => [], run: () => ({}) }),
  exec: () => {}, pragma: () => {}, transaction: (fn) => fn,
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const mw = (req, res, next) => next();
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') {
    return { get: async () => ({ data: {} }), post: async () => ({ data: {} }),
      head: async () => ({ status: 200 }),
      create: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) }) };
  }
  if (request === 'qrcode') return { toDataURL: async () => '', toString: async () => '' };
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request)) return dbStub;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) return settingsStub;
  if (/middleware\//.test(request)) {
    return new Proxy({}, { get: (t, k) => {
      if (k === 'uploadAttendance') return { single: () => mw, array: () => mw, fields: () => mw };
      if (!(k in t)) t[k] = mw;
      return t[k];
    } });
  }
  if (/services\//.test(request) && !/backupService$/.test(request)) return genericStub;
  if (/config\//.test(request)) return genericStub;
  return origLoad.apply(this, arguments);
};

// ===== 1. XSS onclick: sapu seluruh views =====
let jsonOnclick = 0;
for (const f of viewFiles) {
  const s = read(f);
  for (const m of s.matchAll(/encodeURIComponent\(JSON\.stringify\(/g)) {
    jsonOnclick++;
    const tail = s.slice(m.index, m.index + 400);
    const end = tail.indexOf('%>');
    ok(end > 0 && tail.slice(0, end).includes(".replace(/'/g, '%27')"),
      `xss24: ${f} encodeURIComponent(JSON...) wajib escape %27`);
  }
  ok(!/on(?:click|submit)="[^"]*<%-\s*JSON\.stringify/.test(s) &&
     !/on(?:click|submit)='[^']*<%-\s*JSON\.stringify/.test(s),
    `xss24: ${f} tanpa JSON mentah di onclick/onsubmit`);
}
ok(jsonOnclick >= 16,
  `xss24: pola JSON onclick tersapu semua (${jsonOnclick} titik, termasuk attendance/cash_in/expenses/agents/areas/cashiers/collectors/technicians/radius/sidebar/pool/tech)`);
// Kelas sama: password WiFi ACS argumen berkutip tunggal.
for (const f of ['views/admin/acs.ejs', 'views/admin/acs_device.ejs']) {
  const hits = [...read(f).matchAll(/encodeURIComponent\([^\n]*wlan_?[Pp]assword[^\n]*?%>/g)];
  ok(hits.length >= 1 && hits.every((h) => h[0].includes(".replace(/'/g, '%27')")),
    `xss24: ${f} password WiFi onclick escape %27 (${hits.length} titik)`);
}

// Fungsional: render pola persis attendance dengan catatan jahat,
// simulasikan dekode entity atribut oleh browser, lalu jalankan
// handler-nya: objek harus utuh dan tidak ada kode yang bocor.
const ejs = require('ejs');
const payload = {
  id: 7, name: "O'Brien",
  check_in_note: "');globalThis.__xss24=1;//",
  check_out_note: '"><svg onload=alert(1)> \\ \' "',
};
const html = ejs.render(
  `<button onclick="openEditAttendance(JSON.parse(decodeURIComponent('<%= encodeURIComponent(JSON.stringify(obj)).replace(/'/g, '%27') %>')))">Ubah</button>`,
  { obj: payload });
const attr = html.match(/onclick="([^"]*)"/)[1];
const decodedAttr = attr.replace(/&#39;/g, "'").replace(/&#34;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
ok(!decodedAttr.includes("');globalThis"),
  'xss24: kutip payload tidak menembus string JS onclick');
let captured = null;
globalThis.__xss24 = 0;
// eslint-disable-next-line no-new-func
new Function('openEditAttendance', decodedAttr)((o) => { captured = o; });
eq(captured, payload, 'xss24: objek catatan utuh sampai handler (fitur Ubah tetap jalan)');
eq(globalThis.__xss24, 0, 'xss24: payload tidak dieksekusi');
delete globalThis.__xss24;

// ===== 2. Restore tidak mematikan saklar penting =====
const backupSvc = require('../services/backupService');
const current = {
  whatsapp_enabled: true, telegram_enabled: true,
  telegram_notify_outage_enabled: true,
  tech_daily_admin_report_enabled: true, tech_daily_admin_report_time: '17:10',
  morning_briefing_enabled: true,
  auto_backup_enabled: true, auto_backup_schedule: '0 2 * * *',
  multi_router_mode: true, footer_info: 'Lama',
  whatsapp_welcome_msg: 'Halo lama', telegram_welcome_msg: 'Halo lama',
};
const hostile = {
  whatsapp_enabled: false, telegram_enabled: false,
  telegram_notify_outage_enabled: false, telegram_notify_outage: false,
  telegram_notify_stock_enabled: false, whatsapp_notify_outage_enabled: false,
  tech_daily_admin_report_enabled: false, tech_daily_admin_report_time: '03:00',
  tech_daily_admin_report: false,
  morning_briefing_enabled: false, morning_briefing: false,
  morning_briefing_time: '03:00', evening_briefing_enabled: false,
  auto_backup_enabled: false, auto_backup_schedule: '0 0 29 2 *',
  auto_backup_retention_days: 0,
  multi_router_mode: false, multi_router_enabled: false,
  footer_info: 'Baru', whatsapp_welcome_msg: 'Halo baru',
  telegram_welcome_msg: 'Halo baru',
};
const merged = backupSvc.mergeRestoredSettings(current, hostile);
ok(merged.ok, 'restore24: merge sah');
for (const k of Object.keys(current)) {
  if (['footer_info', 'whatsapp_welcome_msg', 'telegram_welcome_msg'].includes(k)) continue;
  eq(merged.settings[k], current[k], `restore24: ${k} aktif dipertahankan`);
}
for (const k of Object.keys(hostile)) {
  if (['footer_info', 'whatsapp_welcome_msg', 'telegram_welcome_msg'].includes(k)) continue;
  ok(merged.droppedProtected.includes(k),
    `restore24: ${k} dilaporkan droppedProtected`);
  ok(!merged.changed.includes(k), `restore24: ${k} tidak masuk changed`);
}
eq(merged.settings.footer_info, 'Baru',
  'restore24: field aman tetap bisa direstore (tidak over-block)');
eq(merged.settings.whatsapp_welcome_msg, 'Halo baru',
  'restore24: teks sambutan WA biasa tetap bisa direstore');
eq(merged.settings.telegram_welcome_msg, 'Halo baru',
  'restore24: teks sambutan Telegram biasa tetap bisa direstore');
const mergedEmpty = backupSvc.mergeRestoredSettings({}, hostile);
for (const k of ['whatsapp_enabled', 'telegram_enabled',
  'telegram_notify_outage_enabled', 'tech_daily_admin_report_enabled',
  'morning_briefing_enabled', 'auto_backup_enabled',
  'auto_backup_schedule', 'multi_router_mode']) {
  ok(!(k in mergedEmpty.settings),
    `restore24: settings aktif kosong, ${k} backup tetap tidak masuk`);
}

// ===== 3. Logout POST + CSRF semua peran =====
const portals = [
  ['adminPortal', '/admin/login'], ['agentPortal', '/agent/login'],
  ['collectorPortal', '/collector/login'], ['techPortal', '/tech/login'],
  ['customerPortal', '/customer/login'],
];
for (const [name] of portals) {
  const router = require('../routes/' + name);
  const layers = (router.stack || [])
    .filter((l) => l.route && l.route.path === '/logout');
  eq(layers.length, 1, `logout24: ${name} tepat satu rute /logout`);
  eq(Object.keys(layers[0].route.methods), ['post'],
    `logout24: ${name} /logout POST saja, GET tidak ada`);
}
// Handler asli: peran keluar dibersihkan, peran lain di browser
// sama tetap login, redirect ke login perannya.
function invokeLogout(name, session) {
  const router = require('../routes/' + name);
  const layer = router.stack.find((l) => l.route && l.route.path === '/logout');
  const handle = layer.route.stack[layer.route.stack.length - 1].handle;
  const req = { session, headers: {}, get: () => '', protocol: 'http' };
  const res = { redirected: null, cleared: [],
    redirect(u) { this.redirected = u; },
    clearCookie(c) { this.cleared.push(c); } };
  handle(req, res, () => {});
  return { req, res };
}
{
  const session = { isAdmin: true, adminUser: 'admin', isCashier: true,
    cashierId: 3, isTechnician: true, techId: 9,
    destroy(cb) { this.destroyed = true; if (cb) cb(); } };
  const { res } = invokeLogout('adminPortal', session);
  eq(res.redirected, '/admin/login', 'logout24: admin/kasir POST -> /admin/login');
  ok(!session.isAdmin && !session.isCashier && !session.cashierId,
    'logout24: kunci admin+kasir dibersihkan');
  ok(session.isTechnician && session.techId === 9 && !session.destroyed,
    'logout24: sesi teknisi di browser sama tidak ikut terlempar');
}
for (const [name, key, idKey, login] of [
  ['agentPortal', 'isAgent', 'agentId', '/agent/login'],
  ['collectorPortal', 'isCollector', 'collectorId', '/collector/login'],
  ['techPortal', 'isTechnician', 'techId', '/tech/login'],
]) {
  const session = { [key]: true, [idKey]: 5, isAdmin: true,
    destroy(cb) { this.destroyed = true; if (cb) cb(); } };
  const { res } = invokeLogout(name, session);
  eq(res.redirected, login, `logout24: ${name} POST -> ${login}`);
  ok(!session[key] && session.isAdmin && !session.destroyed,
    `logout24: ${name} hanya perannya yang keluar`);
}
// Views: tidak ada lagi tautan GET logout; semua form POST.
let logoutForms = 0;
const perRole = {};
for (const f of viewFiles) {
  const s = read(f);
  ok(!/href="\/(?:admin|agent|collector|tech|customer)\/logout"/.test(s),
    `logout24: ${f} tanpa href GET logout`);
  for (const m of s.matchAll(/<form method="POST" action="\/(\w+)\/logout"/g)) {
    logoutForms++;
    perRole[m[1]] = (perRole[m[1]] || 0) + 1;
  }
}
eq(perRole, { admin: 34, agent: 1, collector: 2, tech: 1, customer: 1 },
  `logout24: form POST logout semua peran (total ${logoutForms}, sidebar+header+pelanggan)`);
ok(read('views/admin/partials/sidebar.ejs')
  .includes('<button type="submit" class="sb-item logout"'),
  'logout24: tombol sidebar tetap sb-item logout (tampilan/tooltip sama)');
ok(read('views/tech/partials/header.ejs').includes('onsubmit="return confirm('),
  'logout24: konfirmasi logout teknisi dipertahankan di form');
// CSRF: middleware global melindungi POST ber-cookie-auth.
const app = read('app-customer.js');
ok(app.includes("['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)"),
  'logout24: CSRF global berlaku untuk POST');
ok(app.includes('Blocked POST without Origin/Referer for cookie-auth session'),
  'logout24: POST cookie-auth tanpa Origin/Referer ditolak 403');
ok(app.includes('Forbidden - Invalid Origin (CSRF Protection)'),
  'logout24: POST Origin lintas situs ditolak 403');

console.log(`\nSEMUA LULUS audit putaran24 uang (${n} pemeriksaan)`);
