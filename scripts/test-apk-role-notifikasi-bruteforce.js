'use strict';
/* APK Billing Admin/Teknisi/Kasir + broadcast brute force.
   Uji lokal/mock saja: tidak mengirim WA/notifikasi asli. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(name, cond) {
  if (!cond) throw new Error('GAGAL: ' + name);
  n++; console.log('ok -', name);
}
function eq(a, b, name) { ok(name + ` (${a} === ${b})`, a === b); }

const session = read('android-app/app/src/main/java/net/gobes/billing/data/pref/SessionManager.kt');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
const login = read('android-app/app/src/main/java/net/gobes/billing/ui/login/LoginActivity.kt');
const menus = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
const policy = read('android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
const poller = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
const monitor = read('android-app/app/src/main/java/net/gobes/billing/service/TechMonitorPoller.kt');
const soundbox = read('android-app/app/src/main/java/net/gobes/billing/service/SoundboxPoller.kt');
const speaker = read('android-app/app/src/main/java/net/gobes/billing/service/SoundboxSpeakerHelper.kt');
const profile = read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt');
const api = read('routes/customerAPI.js');
const notifySvc = read('services/adminNotifyService.js');
const watchdog = read('services/securityWatchdogService.js');

// Role kasir tidak lagi jatuh ke portal pelanggan
ok('portal kasir terpisah', session.includes('PORTAL_CASHIER = "cashier"'));
ok('label kasir', session.includes('PORTAL_CASHIER -> "Kasir"'));
ok('kasir dashboard admin/kasir', main.includes('PORTAL_ADMIN, SessionManager.PORTAL_CASHIER'));
ok('kasir tidak simpan sesi web admin', login.includes('session.saveWebSessionCookie("")'));
ok('menu kasir disaring', menus.includes('allMenus.filter { it.cashierAllowed }'));
ok('menu gangguan bukan kasir', !/Tiket Gangguan[^)]*cashierAllowed/.test(menus));
ok('menu monitoring bukan kasir', !/Server Health[^)]*cashierAllowed/.test(menus));
ok('voice AI bukan kasir', main.includes('val voiceAllowed = session.isAdmin() || session.isTech()'));

// Kebijakan notifikasi
ok('kasir hanya pembayaran', policy.includes('SessionManager.PORTAL_CASHIER ->') &&
  policy.includes('"pembayaran", "pembayaran_pppoe", "tagihan", "setoran", "topup"'));
ok('admin semua teknisi allowlist', policy.includes('SessionManager.PORTAL_ADMIN -> true') &&
  policy.includes('"tugas", "tiket", "absen", "darurat", "gangguan"'));
ok('brute force kritis', policy.includes('"login_failed", "security_alert"'));
ok('jam tenang 21-06 sama WA', policy.includes('hour >= 21 || hour < 6'));
ok('kritis tembus jam tenang', policy.includes('!isCritical(type, severity) && !isQuietExempt(type)') && policy.includes('inQuietHours(hour)'));
ok('channel kritis alarm', policy.includes('USAGE_ALARM') && policy.includes('TYPE_ALARM'));
ok('bypass DND hanya berizin', policy.includes('if (hasDndAccess(context)) setBypassDnd(true)'));
ok('poller semua role staf', poller.includes('PORTAL_CASHIER') && poller.includes('PORTAL_TECH'));
ok('poller saring role lagi', poller.includes('NotificationPolicy.roleAllowed(role, type)'));
ok('poller anti dobel monitoring', poller.includes('monitorTypes'));
ok('monitor kritis alarm', monitor.includes('NotificationPolicy.applyCritical') && monitor.includes('critical = critical'));
ok('channel DND terpisah sesudah izin', policy.includes('CHANNEL_CRITICAL_DND') && policy.includes('canBypassDnd()'));
ok('full screen hanya kritis berizin', policy.includes('setFullScreenIntent(pending, true)') && policy.includes('canUseFullScreenIntent(context)'));
ok('nonkritis monitor bukan alarm', monitor.includes('if (critical) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_MESSAGE'));
ok('soundbox brute antre depan', speaker.includes('speechQueue.add(0, req)'));
ok('soundbox antre lanjut sesudah sukses', soundbox.includes('onComplete = { advance() }'));
ok('suara kritis jalur alarm 60 persen', speaker.includes('STREAM_ALARM') && speaker.includes('max * 0.6f'));
ok('tombol tes suara', profile.includes('Tes Notifikasi & Suara Kritis') && profile.includes('Tes Suara Pembayaran') && profile.includes('showTestCritical'));
ok('tombol izin DND', profile.includes('Pengaturan Izin Jangan Ganggu') && policy.includes('ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS'));
ok('status DND jujur', policy.includes('BELUM diberikan') && policy.includes('bypass DND aktif'));
ok('pengaturan aplikasi menu tembus', menus.includes('Pengaturan Aplikasi') && menus.includes('ProfileFragment()') && menus.includes('Pengaturan ISP'));
ok('mic geser kecil', main.includes('setupDraggableVoiceMic') && main.includes('Mic dikecilkan') && main.includes('translation_x'));
ok('padding bawah menu mic', menus.includes('(176*dp).toInt()'));

// Server: endpoint notifikasi teknisi + kasir payment saja
ok('endpoint notifikasi staf', api.includes("'/app/admin/notifications', requireStaffNotifyAuth"));
// Pesan kini generik per peran: label 'teknisi' + template yang sama,
// dan requireStaffNotifyAuth wajib memanggil validateStaffPayload
// (cek is_active di DB) sebelum teknisi lolos ke notifikasi.
ok('teknisi nonaktif ditolak notifikasi',
  api.includes("tech: ['technicians', payload.techId || payload.id, 'teknisi']") &&
  api.includes('`Akses ditolak: Akun ${label} tidak aktif.`') &&
  /function requireStaffNotifyAuth[\s\S]*?validateStaffPayload\(payload\)/.test(api));
ok('server matriks role (kasir pembayaran/tagihan/setoran/top-up, teknisi tanpa nominal, seller miliknya)',
  notifySvc.includes("require('../utils/notificationMatrix')") &&
  notifySvc.includes('matrix.roleCanSee(role, r.type, payload, actorId)'));
ok('brute force jadi notifikasi kritis', watchdog.includes("type: 'login_failed', severity: 'critical'"));

// WA broadcast brute force: semua admin + teknisi aktif, dedupe, nonaktif keluar
const r = require('../utils/securityAlertRecipients');
const groups = r.collectSecurityAlertRecipients({
  adminNumbers: ['0812-1111-2222', '62812-1111-2222'],
  legacyAdminNumbers: ['0857-5555-6666'],
  adminPhone: '', companyPhone: '0821-7777-8888',
  technicians: [
    { phone: '0899-0000-1111', is_active: 1 },
    { phone: '6289900001111', is_active: 1 },
    { phone: '0877-2222-3333', is_active: 0 }
  ]
});
eq(groups.recipients.length, 4, 'WA admin+teknisi anti-dobel');
ok('teknisi aktif terima WA brute', groups.recipients.includes('6289900001111'));
ok('teknisi nonaktif tidak terima WA', !groups.recipients.includes('6287722223333'));
ok('watchdog kirim semua penerima', watchdog.includes('for (const phone of groups.recipients)'));
ok('watchdog cooldown app 1 jam', watchdog.includes('alertCooldownMs = 60 * 60 * 1000'));
ok('watchdog dedupe mikrotik 6 jam', watchdog.includes("datetime('now', '-6 hours')"));

const soundboxJs = read('public/js/soundbox.js');
const soundboxSvc = read('services/soundboxService.js');
ok('toast soundbox escape XSS', soundboxJs.includes('escapeHtml(ev.customer_name'));
ok('kasir web soundbox hanya pembayaran (tanpa security/briefing/gangguan)',
  soundboxSvc.includes("type IN ('payment','invoice','voucher','donation','topup'"));
ok('login API watchdog', api.includes('apiLoginRateLimiter') && api.includes("recordApiLogin(req, 'api'"));
ok('login API teknisi watchdog', api.includes("recordApiLogin(req, 'technician_api'"));
ok('satu notifikasi insiden watchdog', watchdog.includes('_notifyAppCritical'));
ok('scanner tidak dobel login_failed', !notifySvc.includes('login_failed:soundbox:') && !notifySvc.includes('login_failed:audit:'));
console.log(`\n${n} pemeriksaan lulus.`);
