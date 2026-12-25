'use strict';
/* Notifikasi web = APK satu sumber (laporan Imam 25 Des 2026:
 * ke web tidak ada notif, ke APK ada). */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
function cek(nama, ok) {
  if (ok) { pass++; console.log('OK  ', nama); }
  else { fail++; console.log('GAGAL', nama); }
}
const app = read('app-customer.js');
cek('endpoint GET /api/web-notifications ada',
  app.includes("app.get('/api/web-notifications'"));
cek('endpoint POST read ada',
  app.includes("app.post('/api/web-notifications/read'"));
cek('tanpa sesi staff ditolak 401',
  app.includes('webNotifyActor') && app.includes('status(401)'));
['admin', 'cashier', 'tech', 'seller', 'collector'].forEach(r =>
  cek('peran web ' + r + ' dipetakan', app.includes("role: '" + r + "'")));
cek('satu sumber adminNotifyService (sama APK)',
  app.includes('listNotificationsPage') &&
  app.includes('listNotificationHistory') &&
  app.includes('badgeCount') && app.includes('markNotificationsRead'));
const js = read('public/js/web-notifications.js');
cek('lonceng + badge', js.includes('gobesNotifBell') && js.includes('gobesNotifBadge'));
cek('popup toast hanya popup.show matriks',
  js.includes('n.popup.show') && js.includes('historyOnly'));
cek('suara hanya popup.sound matriks', js.includes('n.popup.sound'));
cek('baseline tidak memopup notifikasi lama',
  js.includes('cursor === null') && js.includes('history'));
cek('poll berkala 15 detik', js.includes('setInterval(poll, 15000)'));
cek('klik lonceng menandai terbaca', js.includes('/api/web-notifications/read'));
[
  'views/admin/partials/sidebar.ejs',
  'views/tech/partials/header.ejs',
  'views/agent/dashboard.ejs',
  'views/collector/dashboard.ejs'
].forEach(p => cek('script terpasang di ' + p,
  read(p).includes('/js/web-notifications.js')));
// Matriks peran yang sama dipakai endpoint web:
const matrix = require(path.join(root, 'utils/notificationMatrix'));
cek('teknisi tidak lihat kategori pembayaran',
  !matrix.roleCanSee('tech', 'payment', {}, 1) ||
  matrix.presentForRole('tech',
    { id: 1, type: 'payment', title: 'Bayar Rp150.000', body: 'Rp150.000', payload: {} }, 1)
    .title.indexOf('150') === -1);
cek('admin lihat semua (payment)',
  matrix.roleCanSee('admin', 'payment', {}, 0));
console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
