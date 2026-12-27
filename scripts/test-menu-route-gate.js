'use strict';
/* Tes gerbang route menu (audit 2026-12-27 #10): menu terkunci/
   disembunyikan/premium tidak bisa dilewati POST langsung
   (termasuk self-heal monitoring), semua method, sedangkan route
   sah admin/kasir serta pembayaran/BC/isolir tidak berubah.
   Fixture murni utils/menuRouteGate + cakupan statis semua route
   adminPortal agar route baru tanpa pemilik menu ketahuan. */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; } else { fail++; console.log('FAIL', name); }
}

const {
  resolveMenuKeysForAdminPath, createMenuRouteGate
} = require(path.join(root, 'utils/menuRouteGate.js'));

const ALL_VISIBLE = {};
for (const key of ['dashboard', 'customers', 'billing', 'vouchers',
  'voucher_orders', 'tickets', 'whatsapp', 'broadcast',
  'whatsapp_live_chat', 'voice_assistant', 'reports', 'money_review',
  'cash_in', 'expenses', 'expense_categories', 'cashiers_reports',
  'agents', 'agents_reports', 'packages', 'voucher_packages',
  'inventory', 'technicians', 'cashiers', 'collectors',
  'collector_payments', 'areas', 'whatsapp_templates', 'ticket_chats',
  'attendance', 'cashier_attendance', 'payroll', 'onu_stickers',
  'promo_slides', 'settings', 'update', 'ewallet_logs', 'backup',
  'mikrotik', 'routers', 'map', 'ap_voucher', 'acs_pro',
  'onu_provision', 'olts', 'noc_wallboard', 'monitoring',
  'audit_logs', 'radius_server']) ALL_VISIBLE[key] = 'visible';

function run(states, method, p, session, headers) {
  const gate = createMenuRouteGate({
    getStates: () => states,
    getLabel: (k) => k,
    contactPhone: () => '082316968658'
  });
  const req = {
    method, path: p,
    session: session === undefined ? { isAdmin: true } : session,
    headers: headers || {}
  };
  const out = { next: false, status: null, json: null, redirect: null };
  const res = {
    status(code) { out.status = code; return this; },
    json(body) { out.json = body; return this; },
    redirect(target) { out.redirect = target; return this; }
  };
  gate(req, res, () => { out.next = true; });
  out.flash = req.session && req.session._msg ? req.session._msg.text : null;
  return out;
}
const withState = (patch) => ({ ...ALL_VISIBLE, ...patch });

/* --- Bypass yang dilaporkan: monitoring terkunci, self-heal POST --- */
let r = run(withState({ monitoring: 'locked' }), 'POST', '/api/self-heal/run');
ok('POST self-heal monitoring terkunci ditolak 403 JSON',
  !r.next && r.status === 403 && r.json && r.json.reason === 'locked' &&
  r.json.menu === 'monitoring');
r = run(withState({ monitoring: 'locked' }), 'GET', '/api/self-heal/diagnose');
ok('GET diagnose monitoring terkunci ditolak', !r.next && r.status === 403);
r = run(withState({ monitoring: 'hidden' }), 'POST', '/api/security/unblock');
ok('POST security monitoring sembunyi ditolak hidden',
  !r.next && r.status === 403 && r.json.reason === 'hidden');
r = run(withState({ monitoring: 'visible' }), 'POST', '/api/self-heal/run');
ok('POST self-heal monitoring tampil tetap jalan (admin sah)', r.next);

/* --- Normalisasi anti-bypass ejaan path --- */
for (const p of ['/API/Self-Heal/Run/', '//api//self-heal//run',
  '/api/self-heal/run//', '/api%2fself-heal%2frun']) {
  r = run(withState({ monitoring: 'locked' }), 'POST', p);
  ok('bypass ejaan ditolak: ' + p, !r.next && r.status === 403);
}

/* --- Premium lain: POST langsung ditolak saat terkunci --- */
const premiumPosts = [
  ['backup', '/backup/create'], ['backup', '/backup/restore'],
  ['payroll', '/payroll/generate'], ['olts', '/olts'],
  ['olts', '/olts/1/onu/2/reboot'], ['acs_pro', '/acs/api/reboot/dev1'],
  ['onu_provision', '/onu-provision/provision'],
  ['radius_server', '/radius/restart'],
  ['promo_slides', '/promo-slides'],
  ['whatsapp_live_chat', '/api/whatsapp/send-direct'],
  ['map', '/api/customers/1/cable-path'],
  ['noc_wallboard', '/api/mikrotik/monitoring-display-data'],
  ['audit_logs', '/audit-logs']
];
for (const [key, p] of premiumPosts) {
  r = run(withState({ [key]: 'locked' }), 'POST', p);
  ok(`POST premium terkunci ditolak: ${key} ${p}`, !r.next);
  r = run(withState({ [key]: 'visible' }), 'POST', p);
  ok(`POST premium tampil jalan: ${key} ${p}`, r.next);
}

/* --- Menu inti disembunyikan: tulis ditolak, tampil jalan --- */
const hiddenPosts = [
  ['inventory', '/inventory/item/add'], ['agents', '/agents/1/topup'],
  ['technicians', '/technicians'], ['cashiers', '/cashiers'],
  ['collectors', '/collectors'], ['areas', '/areas'],
  ['packages', '/packages'], ['vouchers', '/api/vouchers/batches'],
  ['voucher_packages', '/api/vouchers/packages'],
  ['voucher_orders', '/api/vouchers/orders/1/resend-wa'],
  ['tickets', '/tickets/create'], ['settings', '/settings'],
  ['update', '/update/gobesnet/run'], ['money_review', '/api/money-review/queue/1/resolve'],
  ['collector_payments', '/collector-payments/1/approve'],
  ['customers', '/customers'], ['customers', '/customers/1/delete'],
  ['whatsapp', '/whatsapp/reset'], ['attendance', '/attendance/1/delete'],
  ['routers', '/api/routers/1/setup-firewall'],
  ['mikrotik', '/api/mikrotik/secrets'],
  ['cashier_attendance', '/cashiers/attendance/checkin'],
  ['expenses', '/finance/expenses'], ['cash_in', '/finance/cash-in'],
  ['expense_categories', '/finance/expense-categories']
];
for (const [key, p] of hiddenPosts) {
  r = run(withState({ [key]: 'hidden' }), 'POST', p);
  ok(`POST menu sembunyi ditolak: ${key} ${p}`, !r.next);
  r = run(withState({ [key]: 'visible' }), 'POST', p);
  ok(`POST menu tampil jalan: ${key} ${p}`, r.next);
}
// Form POST non-API: redirect + pesan, bukan JSON mentah.
r = run(withState({ inventory: 'hidden' }), 'POST', '/inventory/item/add');
ok('form POST sembunyi redirect /admin + flash',
  r.redirect === '/admin' && /disembunyikan/.test(r.flash || ''));
r = run(withState({ backup: 'locked' }), 'POST', '/backup/create');
ok('form POST terkunci redirect pengaturan sidebar + flash',
  r.redirect === '/admin/sidebar-settings' && /terkunci/.test(r.flash || ''));
r = run(withState({ dashboard: 'hidden' }), 'GET', '/');
ok('dasbor sembunyi tidak redirect berputar ke /admin',
  r.redirect === '/admin/sidebar-settings');

/* --- Route sah kasir: status tampil tidak diubah gerbang ini --- */
for (const p of ['/cashiers/attendance/checkin', '/cashiers/reports',
  '/customers', '/vouchers', '/tickets/create']) {
  r = run(ALL_VISIBLE, 'POST', p, { isCashier: true });
  ok('kasir route sah tampil jalan: ' + p, r.next);
}

/* --- Pembayaran/BC/isolir tidak disentuh lapisan ini --- */
const untouched = [
  ['POST', '/billing/1/pay'], ['POST', '/billing/pay-bulk'],
  ['POST', '/billing/generate'], ['POST', '/billing/1/unpay'],
  ['POST', '/billing/1/qris-assign'], ['GET', '/billing/1/pdf'],
  ['POST', '/customers/1/billing/pay'], ['POST', '/customers/1/topup'],
  ['POST', '/customers/1/isolate'], ['POST', '/customers/1/unisolate'],
  ['POST', '/whatsapp/broadcast'], ['POST', '/whatsapp/auto-billing'],
  ['POST', '/api/whatsapp/broadcast-pause'],
  ['GET', '/api/isolir-portal-script'], ['POST', '/settings/qris-upload'],
  ['POST', '/api/webhook/payment-notif/clear']
];
const allHidden = {};
for (const k of Object.keys(ALL_VISIBLE)) allHidden[k] = 'hidden';
for (const [m, p] of untouched) {
  r = run(allHidden, m, p);
  ok(`pembayaran/BC/isolir bebas gerbang baru: ${m} ${p}`, r.next);
}

/* --- Cindy/soundbox & lookup bersama tetap sah --- */
for (const [m, p] of [['POST', '/api/voice-assistant/ask'],
  ['POST', '/api/voice-assistant/tts'], ['GET', '/api/soundbox/poll'],
  ['POST', '/api/soundbox/test']]) {
  r = run(withState({ voice_assistant: 'locked' }), m, p);
  ok('Cindy/soundbox bebas status sidebar: ' + p, r.next);
}
for (const p of ['/api/mikrotik/profiles', '/api/mikrotik/profiles/2',
  '/api/mikrotik/users', '/api/mikrotik/hotspot-user-profiles']) {
  r = run(withState({ mikrotik: 'hidden' }), 'GET', p);
  ok('lookup baca form inti jalan walau menu MikroTik sembunyi: ' + p, r.next);
}
r = run(withState({ mikrotik: 'hidden' }), 'POST', '/api/mikrotik/hotspot-user-profiles');
ok('tulis profil MikroTik tetap digerbang', !r.next);

/* --- Topologi bersama Peta PPPoE + Peta Voucher --- */
r = run(withState({ map: 'locked', ap_voucher: 'visible' }),
  'POST', '/api/topology/connect');
ok('topologi jalan dari Peta Voucher walau Peta PPPoE terkunci', r.next);
r = run(withState({ map: 'locked', ap_voucher: 'hidden' }),
  'POST', '/api/topology/connect');
ok('topologi ditolak bila dua peta mati', !r.next && r.status === 403);

/* --- Sesi & kunci API --- */
r = run(withState({ monitoring: 'locked' }), 'POST', '/api/self-heal/run', {});
ok('belum login diteruskan ke guard sesi (bukan bocor status menu)', r.next);
r = run(withState({ monitoring: 'locked' }), 'POST', '/api/self-heal/run',
  {}, { 'x-admin-key': 'kunci-uji' });
ok('kunci API admin tetap digerbang menu terkunci',
  !r.next && r.status === 403);
r = run(ALL_VISIBLE, 'POST', '/api/self-heal/run', {}, { 'x-admin-key': 'kunci-uji' });
ok('kunci API admin menu tampil jalan', r.next);
for (const p of ['/login', '/logout', '/sidebar-settings', '/set-active-router']) {
  r = run(allHidden, 'POST', p);
  ok('route kontrol selalu bisa diakses: ' + p, r.next);
}

/* --- Status menu tidak terbaca: gagal tertutup, uang tetap bebas --- */
{
  const gate = createMenuRouteGate({
    getStates: () => { throw new Error('db sibuk'); },
    getLabel: (k) => k, contactPhone: () => ''
  });
  const out = { next: false, status: null };
  const res = { status(c) { out.status = c; return this; },
    json() { return this; }, redirect() { return this; } };
  gate({ method: 'POST', path: '/api/self-heal/run',
    session: { isAdmin: true }, headers: {} }, res, () => { out.next = true; });
  ok('status menu gagal dibaca = route menu ditolak 503',
    !out.next && out.status === 503);
}

/* --- Cakupan statis: setiap route adminPortal punya pemilik menu
       atau masuk daftar bebas tertulis di atas --- */
const admin = fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8');
ok('gerbang terpasang sekali di router admin',
  (admin.match(/createMenuRouteGate\(/g) || []).length === 1 &&
  admin.includes('router.use(createMenuRouteGate({'));
const routeRe = /router\.(get|post|put|patch|delete|all)\('([^']+)'/g;
let match, routeCount = 0;
const unmapped = [];
while ((match = routeRe.exec(admin)) !== null) {
  routeCount++;
  const method = match[1].toUpperCase();
  const concrete = match[2].replace(/:[A-Za-z]+/g, '123');
  if (!resolveMenuKeysForAdminPath(concrete, method)) {
    unmapped.push(method + ' ' + match[2]);
  }
}
ok('route adminPortal terhitung (' + routeCount + ')', routeCount >= 320);
// Yang bebas gerbang baru harus persis kelas tertulis: pembayaran/
// BC/isolir, Cindy/soundbox, kontrol, lookup baca bersama.
const ALLOWED_UNMAPPED = [
  /^(GET|POST) \/(login|logout|sidebar-settings|set-active-router)$/,
  /^(GET|POST) \/billing(\/|$)/,
  /^GET \/api\/billing\//,
  /^GET \/api\/customers\/:id\/(paid-months|billing-year)$/,
  /^POST \/customers\/:id\/(topup|isolate|unisolate)$/,
  /^POST \/customers\/:id\/billing\//,
  /^(GET|POST) \/whatsapp\/(broadcast|auto-billing)$/,
  /^(GET|POST) \/api\/whatsapp\/broadcast-/,
  /^GET \/api\/isolir-portal-script$/,
  /^POST \/settings\/qris-upload$/,
  /^(GET|POST) \/api\/webhook\/payment-notif\//,
  /^(GET|POST) \/api\/(voice-assistant|soundbox)\//,
  /^GET \/api\/mikrotik\/(profiles|users|hotspot-user-profiles)(\/:[A-Za-z]+)?$/
];
const unexpected = unmapped.filter(
  (entry) => !ALLOWED_UNMAPPED.some((rx) => rx.test(entry)));
ok('tidak ada route admin tanpa gerbang di luar daftar bebas tertulis' +
  (unexpected.length ? ': ' + unexpected.join(', ') : ''),
  unexpected.length === 0);
ok('route bebas gerbang baru terhitung (' + unmapped.length + ')',
  unmapped.length >= 20);

console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
