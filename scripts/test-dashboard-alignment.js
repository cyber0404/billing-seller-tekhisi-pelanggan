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

ok('stats ONU fallback OLT', admin.includes('oltSvc.getAllOltsStats(false)') && admin.includes("source: 'OLT'"));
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
