'use strict';
// Kamera teknisi + CRUD admin + dialog update: akar bug 2026-12-23.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const manifest = read('android-app/app/src/main/AndroidManifest.xml');
ok(manifest.includes('android.media.action.IMAGE_CAPTURE'), 'queries IMAGE_CAPTURE');
ok(manifest.includes('android.intent.action.GET_CONTENT'), 'queries GET_CONTENT');
ok(manifest.includes('FileProvider') && manifest.includes('${applicationId}.fileprovider'), 'FileProvider manifest utama');
const sideload = read('android-app/app/src/sideload/AndroidManifest.xml');
ok(!sideload.includes('FileProvider'), 'tidak dobel FileProvider sideload');

const photoFiles = [
  'ui/tech/TechOpsFragment.kt', 'ui/tech/TechAttendanceFragment.kt',
  'ui/admin/CashierAttendanceFragment.kt', 'ui/collector/CollectorAttendanceFragment.kt'];
for (const f of photoFiles) {
  const t = read('android-app/app/src/main/java/net/gobes/billing/' + f);
  ok(t.includes('TakePicture()'), f + ' kamera file penuh');
  ok(t.includes('GetContent()') && t.includes('galeri'), f + ' fallback galeri');
  ok(!t.includes('TakePicturePreview()'), f + ' tanpa thumbnail');
}
const util = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsSupport.kt');
ok(util.includes('0.021f') && util.includes('coerceIn(10f, 24f)'), 'cap strip kecil');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(!ops.includes('maxHeight ='), 'pratinjau fit utuh tanpa maxHeight zoom');
ok(ops.includes('FIT_CENTER') && ops.includes('adjustViewBounds = true'), 'pratinjau aspect utuh');

const api = read('routes/customerAPI.js');
for (const route of ['expenses/:id/update', 'expenses/:id/delete', 'cash-in/create',
  'cash-in/:id/update', 'cash-in/:id/delete', 'entity/:kind/:id/update', 'entity/:kind/:id/delete'])
  ok(api.includes(route), 'endpoint ' + route);
ok(api.includes('requireAdminOnlyApiAuth'), 'CRUD khusus admin utama');
for (const kind of ['technicians', 'cashiers', 'collectors', 'agents', 'areas', 'packages'])
  ok(api.includes(kind + ':'), 'entitas ' + kind);

for (const f of ['AdminExpensesFragment.kt', 'AdminCashInFragment.kt', 'AdminCashiersFragment.kt',
  'AdminCollectorsFragment.kt', 'AdminAreasFragment.kt', 'AdminTechniciansFragment.kt',
  'AdminAgentsFragment.kt', 'AdminPackagesFragment.kt', 'AdminCustomersFragment.kt',
  'AdminInventoryFragment.kt', 'AdminTicketsFragment.kt']) {
  const t = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/' + f);
  ok(/AdminCrud\.buttons|Edit|edit/.test(t) && /Hapus|hapus|delete/i.test(t), f + ' ada edit+hapus');
}

const play = read('android-app/app/src/play/java/net/gobes/billing/util/AppUpdateHelper.kt');
ok(!play.includes('Play Store'), 'dialog Play Store hilang');
ok(play.includes('serverCode <= BuildConfig.VERSION_CODE'), 'dialog hanya versi server lebih tinggi');
ok(play.includes('24L * 60 * 60 * 1000'), 'dialog tidak berulang 24 jam');
const side = read('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt');
ok(side.includes('recentlyShown'), 'sideload dialog tidak berulang');
ok(!side.includes('github'), 'update hanya server billing');

// Fixture validator keuangan edit pengeluaran/pemasukan.
const { validateFinanceEntry } = require('../utils/financeValidation');
const v = validateFinanceEntry(
  { date: '2026-12-23', category: 'Lain-lain', amount: 50000, description: 'edit fixture', payment_method: 'cash' },
  { today: '2026-12-23', categories: ['Lain-lain'], label: 'kas masuk' });
ok(v.ok && v.value.amount === 50000, 'fixture edit pemasukan valid');
const bad = validateFinanceEntry(
  { date: '2026-12-23', category: 'Karangan', amount: 50000, description: 'edit fixture' },
  { today: '2026-12-23', categories: ['Lain-lain'], label: 'kas masuk' });
ok(!bad.ok, 'kategori karangan ditolak');

console.log(`test-kamera-crud-update-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
