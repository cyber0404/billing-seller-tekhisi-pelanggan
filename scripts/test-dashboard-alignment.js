'use strict';
/* Regresi dashboard ONU 0 + tagihan tidak selaras. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const admin = read('routes/adminPortal.js');
const dash = read('views/admin/dashboard.ejs');
const bill = read('services/billingService.js');
const upd = read('services/gobesnetUpdateService.js');

ok('stats ONU fallback OLT', admin.includes('oltSvc.getAllOltsStats(true)') && admin.includes("source: 'OLT'"));
ok('stats ONU gagal = null bukan 0', admin.includes('total: null') && admin.includes('Data ONU belum terbaca dari ACS maupun OLT'));
ok('dashboard gagal baca tampil tanda —', dash.includes("el.textContent = '—'") && dash.includes('onu-source'));
ok('dashboard sumber ONU dilabeli', dash.includes('Sumber data ONU:') && dash.includes('memakai data OLT asli'));
ok('billing periode unpaid count', bill.includes('periodUnpaidCount') && bill.includes('unpaid_count'));
ok('billing rekonsiliasi periode', bill.includes('periodReconciled') && bill.includes('periodOther'));
ok('billing piutang semua terpisah', bill.includes('allPendingAmount') && bill.includes('allUnpaidCount'));
ok('kartu dashboard pakai angka periode', dash.includes('billing.periodUnpaidCount') && dash.includes('billing.periodUnpaid'));
ok('updater terima file kode baru', upd.includes('isSafeManifestPath') && upd.includes('SAFE_CODE_DIRS'));
ok('updater tetap tolak data rahasia', upd.includes("'database/'") && upd.includes("'public/uploads/'") && upd.includes("p === '.env'"));
ok('updater fallback mirror GitHub', upd.includes('FALLBACK_RAW_BASES') && upd.includes('cdn.jsdelivr.net'));
ok('updater cache-bust manifest', upd.includes('gobesnet=') && upd.includes('Cache-Control'));

ok('stats kirim daftar offline ACS+OLT', admin.includes('offlineDevices') && admin.includes("o.online === false"));
ok('dashboard render offline dari stats', dash.includes('d.offlineDevices') && dash.includes('renderOfflineList(d.offlineDevices)'));
ok('dashboard offline error tidak macet memuat', dash.includes('renderOfflineMessage') && dash.includes('offlineListRendered'));
ok('dashboard fetch ada batas waktu', dash.includes('fetchJsonTimeout') && dash.includes('AbortController'));
ok('daftar offline di-escape', dash.includes('escHtml(label)') && dash.includes('escHtml(d.serialNumber'));
const login = read('views/login.ejs');
ok('typo kenyaman/handal dibetulkan tampilan', login.includes("replace(/\\bkenyaman\\b/gi, 'kenyamanan')") && !login.includes('fiber optic handal'));
ok('footer login tidak kosong', login.includes('footerInfo') && login.includes('Internet cepat, stabil, dan nyaman'));
ok('updater normalisasi CRLF', upd.includes('verifyDownloaded') && upd.includes('normalizeLineEndings'));
console.log('SEMUA LULUS:', n, 'pemeriksaan dashboard/update GobesNet');

const oltsView = read('views/admin/olts.ejs');
const oltSvc = read('services/oltService.js');
const updView = read('views/admin/update.ejs');
// Satu sumber kebenaran dashboard
const loadDevicesBody = dash.slice(dash.indexOf('async function loadDevices()'), dash.indexOf('// ── OFFLINE LIST'));
ok('loadDevices tidak menimpa kartu ONU', !loadDevicesBody.includes("getElementById('stat-total')") && !loadDevicesBody.includes("getElementById('stat-warning')") && !loadDevicesBody.includes('updateDonut('));
ok('loadDevices tidak menimpa label/offline', !loadDevicesBody.includes('onu-source') && !loadDevicesBody.includes('renderOfflineList(devicesData') && !loadDevicesBody.includes('last-update-time'));
ok('monitoring fallback OLT', admin.includes("source: 'OLT'") && admin.includes('acs_server_id: \'olt\'') && dash.includes("d.source === 'OLT'"));
ok('bulk config tab monitoring terbuka', dash.includes("initialActivePage === 'bulk'") && dash.includes("showTab('monitoring')"));
ok('dashboard XSS perangkat di-escape', dash.includes('escHtml(tagStr)') && dash.includes('escHtml(d.serialNumber)') && dash.includes('escHtml(d.ssid)') && dash.includes('escHtml(u.hostname'));
ok('olts XSS tabel+rename data-attr', oltsView.includes('escHtml(onu.name') && oltsView.includes('btn-onu-rename') && !oltsView.includes("renameOnuPrompt('${"));
ok('olts password penuh khusus admin', admin.includes('has_snmp_community') && admin.includes("router.get('/olts', requireAdminSession, restrictToAdmin") && oltsView.includes('value: olt.web_password') && oltsView.includes('password_full'));
ok('olts data-olts encode atribut aman', oltsView.includes('data-olts="<%= JSON.stringify(olts || []) %>"'));
ok('password onu-provision penuh khusus admin', admin.includes('restrictToAdmin') && admin.includes('hasPassword'));
ok('community tidak bocor di error', !oltSvc.includes("Community string ('${community}')") && oltSvc.includes('maskSecret(data.error, community)'));
ok('OLT cache umur+stale', oltSvc.includes('cached_at') && oltSvc.includes('cache_age_ms') && oltSvc.includes('stale: Boolean(stale)') && oltsView.includes('data-age'));
ok('OLT mutasi invalidasi cache', oltSvc.includes('invalidateOltStats(id)') && oltSvc.includes('finally { invalidateOltStats(oltId); }'));
ok('OLT agregat error per perangkat', oltSvc.includes('errors.push({ id: oltInfo.id') && oltSvc.includes('errors,') && oltsView.includes('olt-error-banner'));
ok('update badge class benar', updView.includes("'bs'") && updView.includes("'bd'") && !updView.includes('badge-s') && !updView.includes('badge-d'));
ok('update polling status terminal lengkap', updView.includes('rollback-unhealthy') && updView.includes('helper-error'));
ok('update PM2/port proses aktual', admin.includes('process.env.name') && admin.includes('req.socket.localPort') && admin.includes('resolveUpdateRuntime'));
const runBlock = admin.slice(admin.indexOf("router.post('/update/gobesnet/run'"), admin.indexOf("router.post('/api/telegram/sync'"));
ok('update run bukan env PORT/settings contoh', !runBlock.includes('process.env.PORT') && !runBlock.includes('PM2_APP_NAME'));
console.log('SEMUA LULUS TAMBAHAN:', n, 'pemeriksaan dashboard/OLT/update');
