// Tes statis: halaman Administrator + Seller Voucher (laporan ss 11.17/11.18).
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');
let fail = 0;
const ok = (cond, msg) => { console.log((cond ? 'OK  ' : 'FAIL') + ' ' + msg); if (!cond) fail++; };

const policy = read('android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
const testFn = policy.slice(policy.indexOf('fun showTestCritical'), policy.indexOf('fun ensureChannels'));
ok(!testFn.includes('CHANNEL_QUIET'), 'tes kritis tidak memakai channel jam-tenang (diam)');
ok(testFn.includes('dndChannelId(context)') && testFn.includes('CHANNEL_CRITICAL'), 'tes memakai channel kritis/bypass DND');
ok(testFn.includes('context.startActivity(alertIntent)'), 'tes manual membuka layar kritis langsung (bukan hanya fullScreenIntent)');
ok(!testFn.includes('if (!canUseFullScreenIntent(context))'), 'tes tidak lagi diam saat popup layar penuh diizinkan');
ok(testFn.includes('VibrationEffect') || testFn.includes('vibrate('), 'tes kritis bergetar');
ok(policy.includes('hasNotificationPermission') && policy.includes('POST_NOTIFICATIONS'), 'izin notifikasi Android 13+ diperiksa');
ok(policy.includes('fullScreenButtonMessage') && policy.includes('sudah DIIZINKAN') && policy.includes('heads-up'), 'tombol popup jujur + fallback heads-up');
ok(!policy.includes('tidak tersedia atau sudah diizinkan'), 'toast membingungkan popup dihapus');
ok(read('android-app/app/src/main/AndroidManifest.xml').includes('android.permission.VIBRATE'), 'izin VIBRATE ada di manifest');

const profile = read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt');
ok(profile.includes('fetchAdminPhoneFromServer') && profile.includes('/api/customer/ping'), 'nomor WA admin diambil dari ping server');
ok(profile.includes('belum diisi di pengaturan server'), 'label jujur nomor WA kosong');
ok(profile.includes('override fun onResume') && profile.includes('refreshNotificationStatus()'), 'status izin refresh onResume profil');
const settings = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminSettingsFragment.kt');
ok(settings.includes('refreshNotificationCard') && settings.includes('override fun onResume'), 'status DND AdminSettings refresh onResume (tidak basi)');
ok(settings.includes('minHeight=(48*dp)'), 'tombol AdminSettings standar 48dp');

const api = read('routes/customerAPI.js');
ok(/adminObj = \{[^}]*phone: adminPhone/.test(api), 'login admin root mengirim phone dari pengaturan server');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(main.includes('saveAdminPhone(adminPhone)'), 'ping MainActivity menyimpan nomor WA admin');
ok(main.includes('btnVoiceAssistant.visibility = View.GONE'), 'mic header dobel dihilangkan');
ok(main.includes('addOnScrollChangedListener'), 'mic sembunyi saat scroll');
const mainXml = read('android-app/app/src/main/res/layout/activity_main.xml');
ok(mainXml.includes('app:fabSize="mini"'), 'FAB mic kecil (mini)');

const profXml = read('android-app/app/src/main/res/layout/fragment_profile.xml');
ok(!/layout_height="(50|52)dp"/.test(profXml) && profXml.includes('android:layout_height="48dp"'), 'tombol profil 48dp ringkas');
ok(profXml.includes('clipToPadding="false"') && profXml.includes('paddingBottom="96dp"'), 'ruang bawah profil agar mic tidak menutupi');

const agents = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAgentsFragment.kt');
ok(!agents.includes('MATCH_PARENT,\n                    90'), 'tombol Top-Up tidak lagi tinggi 90px pemotong teks');
ok(agents.includes('minHeight = dp(48)') && agents.includes('isAllCaps = false'), 'tombol Top-Up 48dp teks utuh');
ok(agents.includes('minimumFractionDigits = 0'), 'saldo tanpa ,00 bila utuh');
ok(agents.includes('searchQuery') && agents.includes('filterActive'), 'seller ada cari + filter aktif/non-aktif');
ok(read('android-app/app/src/main/res/layout/fragment_admin_agents.xml').includes('paddingBottom="96dp"'), 'ruang bawah seller agar mic tidak menutupi');

// Sapu kelas sama: tidak ada tombol daftar admin dgn tinggi px mentah 75-110.
const { execSync } = require('child_process');
let raw = '';
try { raw = execSync('grep -rnE "LayoutParams\\\\((0|LinearLayout.LayoutParams.MATCH_PARENT),\\\\s*(7[5-9]|8[0-9]|9[0-9]|1[0-1][0-9])\\\\s*[,)]" android-app/app/src/main/java/net/gobes/billing/ui/admin/ || true').toString(); } catch (e) { raw = String(e.stdout || ''); }
ok(raw.trim() === '', 'tidak ada tombol admin tinggi px mentah tersisa' + (raw.trim() ? ': ' + raw.trim() : ''));


// Tema Gelap/Redup/Terang/Ikut HP palet web.
const theme = read('android-app/app/src/main/java/net/gobes/billing/util/ThemeManager.kt');
ok(theme.includes('#0B1220') && theme.includes('#1C2739') && theme.includes('#F4F1E8'), 'palet tema sama web (gelap/redup/terang)');
ok(theme.includes('MODE_DIM') && theme.includes('getString("mode", MODE_DIM)'), 'default tema Redup tersimpan di HP');
ok(theme.includes('buildPicker') && theme.includes('Ikut HP'), 'pemilih tema pratinjau warna + Ikut HP');
ok(read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt').includes('buildPicker'), 'pemilih tema di Semua Menu');
ok(profile.includes('buildPicker'), 'pemilih tema di Profil semua peran');
ok(main.includes('ThemeManager.applyToActivity'), 'tema diterapkan status bar/bottom nav/pohon view');

ok(theme.includes('fontScale') && theme.includes('Ukuran Tulisan'), 'ukuran tulisan Normal/Besar tersimpan');
ok(main.includes('wrapFontScale') && main.includes('Diperbarui') && main.includes('Offline'), 'font diterapkan + label diperbarui/offline header');
const menus = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
ok(menus.includes('globalSearch') && menus.includes('Hasil Pelanggan / Seller'), 'cari menu/pelanggan/seller ketik langsung');
ok(menus.includes('menu_favorites') && menus.includes('Sering Dipakai'), 'menu favorit/sering dipakai tersimpan di atas');

const notify = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
ok(policy.includes('sanitizeForRole') && policy.includes('PORTAL_AGENT'), 'matriks popup: teknisi tanpa nominal, seller miliknya');
ok(notify.includes('dedupeKey') && notify.includes('collapseKey') && notify.includes('holdUntil') && notify.includes('deepLink'), 'kontrak popup show/sound/critical/holdUntil/dedupe/collapse/deepLink');
ok(notify.includes('adminInfoSilent'), 'admin hanya kritis bunyi, info badge/riwayat');
ok(policy.includes('recordHistory') && policy.includes('clearUnread'), 'badge + riwayat notifikasi');

console.log(fail ? `\n${fail} FAIL` : '\nSEMUA LULUS');
process.exit(fail ? 1 : 0);
