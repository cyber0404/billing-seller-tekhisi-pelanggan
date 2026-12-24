// Tes perbaikan APK admin/teknisi 2026-12-24 (statis + logika server).
// Jalan: node scripts/test-apk-admin-teknisi-20261224.js
const fs = require('fs');
const read = f => fs.readFileSync(f, 'utf8');
let fail = 0;
const ok = (cond, msg) => { console.log((cond ? 'OK  ' : 'FAIL') + ' ' + msg); if (!cond) fail++; };
const K = 'android-app/app/src/main/java/net/gobes/billing/';
const kt = f => read(K + f);

// 1. Kategori ADMINISTRASI tidak dobel.
const menus = kt('ui/admin/AdminAllMenusFragment.kt');
ok(!menus.includes('"ADMINISTRASI", "ADMINISTRASI"'), 'kategori ADMINISTRASI tidak 3x');
ok(menus.includes('.distinct()'), 'kategori menu didedupe');

// 2. SOP tanpa foto, absen selfie kamera langsung tanpa galeri.
const ops = kt('ui/tech/TechOpsFragment.kt');
ok(!ops.includes('Foto kondisi SEBELUM') && !ops.includes('foto SESUDAH'),
  'SOP lokal tanpa instruksi foto sebelum/sesudah');
ok(ops.includes('tanpaInstruksiFoto'), 'baris instruksi foto SOP server disaring');
ok(ops.includes('Konfirmasi barang yang dibawa'), 'SOP simpel konfirmasi barang');
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt']) {
  const s = kt(f);
  ok(!s.includes('galleryLauncher'), f + ': jalur galeri absen dihapus');
  ok(s.includes('kamera langsung'), f + ': selfie kamera langsung dipertahankan');
}

// 3+4. Tambah CRUD + dialog berlabel/validasi/picker.
const crud = kt('ui/admin/AdminCrud.kt');
ok(crud.includes('Kind.CHOICE') && crud.includes('Kind.DATE') &&
   crud.includes('Kind.PASSWORD') && crud.includes('Kind.SWITCH'),
  'dialog punya picker tanggal/kategori/metode, password, status aktif');
ok(crud.includes('parseRupiah') && crud.includes('tidak terbaca'),
  'angka salah ketik ditolak, bukan jadi Rp0');
ok(crud.includes('saveBtn.isEnabled = false'), 'anti klik-dobel tombol Simpan');
ok(crud.includes('errorText.text'), 'dialog tetap terbuka + pesan saat server menolak');
ok(crud.includes('"cash" to "Tunai"'), 'metode kas berlabel Indonesia');
for (const [f, kind] of [['AdminAreasFragment', 'areas'], ['AdminPackagesFragment', 'packages'],
    ['AdminTechniciansFragment', 'technicians'], ['AdminCashiersFragment', 'cashiers'],
    ['AdminAgentsFragment', 'agents'], ['AdminCollectorsFragment', 'collectors']]) {
  ok(kt('ui/admin/' + f + '.kt').includes('/entity/' + kind + '/create'),
    f + ' punya tombol Tambah');
}
const api = read('routes/customerAPI.js');
ok(api.includes("router.post('/app/admin/entity/:kind/create', requireAdminApiAuth, requireAdminOnlyApiAuth"),
  'endpoint create khusus admin utama');

// Logika validasi server asli (ekstrak fungsi, db stub).
const fnStart = api.indexOf('function adminEntityValues');
const fnEnd = api.indexOf('// Tambah area/paket');
const cols = {
  technicians: ['id', 'username', 'password', 'name', 'phone', 'area', 'is_active'],
  packages: ['id', 'name', 'price', 'speed_down', 'speed_up', 'description', 'is_active'],
  areas: ['id', 'name', 'description'],
};
const db = { prepare: (sql) => ({
  all: () => (cols[sql.match(/table_info\((\w+)\)/)[1]] || []).map(name => ({ name })),
  get: () => undefined,
}) };
const ADMIN_ENTITIES = {
  technicians: { table: 'technicians', fields: ['name', 'username', 'phone', 'area'], people: true, label: 'Teknisi' },
  packages: { table: 'packages', fields: ['name', 'price', 'description'], label: 'Paket' },
  areas: { table: 'areas', fields: ['name', 'description'], label: 'Area' },
};
const adminEntityValues = eval('(' + api.slice(fnStart, fnEnd)
  .replace('function adminEntityValues', 'function') + ')');
let v = adminEntityValues('technicians', ADMIN_ENTITIES.technicians,
  { name: 'Budi', username: 'budi', password: 'rahasia', is_active: 1 }, true, 0);
ok(!v.error && v.values.username === 'budi', 'create teknisi sah');
v = adminEntityValues('technicians', ADMIN_ENTITIES.technicians,
  { name: 'Budi', username: 'budi spasi', password: 'rahasia' }, true, 0);
ok(!!v.error, 'username spasi ditolak');
v = adminEntityValues('technicians', ADMIN_ENTITIES.technicians,
  { name: 'Budi', username: 'budi' }, true, 0);
ok(!!v.error, 'create tanpa password ditolak');
v = adminEntityValues('technicians', ADMIN_ENTITIES.technicians,
  { name: 'Budi', username: 'budi', password: '', is_active: 0 }, false, 7);
ok(!v.error && !('password' in v.values) && v.values.is_active === 0,
  'edit password kosong = tidak diganti, status bisa nonaktif');
v = adminEntityValues('packages', ADMIN_ENTITIES.packages,
  { name: 'Paket 10', price: '150rb', speed_down_mbps: 10 }, true, 0);
ok(!!v.error, 'harga salah ketik ditolak, bukan Rp0');
v = adminEntityValues('packages', ADMIN_ENTITIES.packages,
  { name: 'Paket 10', price: 150000, speed_down_mbps: 10.5, speed_up_mbps: 5 }, true, 0);
ok(!v.error && v.values.speed_down === 10500 && v.values.speed_up === 5000,
  'kecepatan Mbps -> kbps benar');
v = adminEntityValues('areas', ADMIN_ENTITIES.areas, { name: '  ' }, true, 0);
ok(!!v.error, 'nama area kosong ditolak');

// 5. Gagal muat bukan kosong palsu.
ok(kt('ui/admin/AdminCashInFragment.kt').includes('bukan Rp0'), 'kas masuk gagal muat jujur');
ok(kt('ui/admin/AdminInventoryFragment.kt').includes('bukan berarti semua aman'),
  'stok gagal muat jujur');
ok(crud.includes('fun errorView'), 'keadaan gagal muat + Coba Lagi bersama');

// 6. Kontras tema Terang.
const theme = kt('util/ThemeManager.kt');
ok(theme.includes('c("#292018")') && theme.includes('c("#451A03")'),
  'kartu cokelat gelap dipetakan tint terang di tema Terang');
ok(kt('ui/admin/AdminInventoryFragment.kt').includes('ThemeManager.palette'),
  'kolom dialog stok ikut warna tema');

// 7. Peta layar penuh.
const map = kt('ui/map/NetworkMapFragment.kt');
ok(map.includes('OnBackPressedCallback') && map.includes('setFullscreen(false)'),
  'Kembali keluar layar penuh saja, bukan keluar peta');
ok(map.includes('ThemeManager.applyToActivity'), 'status bar pulih sesudah layar penuh');
ok(!map.includes('error?.description'), 'error peta bukan teks Inggris mentah');

// 8. Langkah stok + tab validasi.
ok(ops.includes('stockUsageDraft == "used"'), 'daftar bahan sesudah pilih Ada Bahan');
ok(ops.includes('Tab tidak boleh melompat melewati validasi'), 'tab langkah tidak lompat validasi');

// 9. Monitoring cari tidak lompat tab.
const mon = kt('ui/tech/TechMonitorFragment.kt');
ok(!mon.includes('activeTab = "user"; userSubTab = "pppoe"; updateTabColors(); render()'),
  'mengetik cari tidak lompat ke tab User');
ok(mon.includes('matchesSearch'), 'cari menyaring tab MikroTik/OLT/Peta');

// 10. Mic petunjuk cocok logika.
const main = kt('ui/main/MainActivity.kt');
ok(main.includes('tekan lama untuk reset posisi ke pojok kanan bawah'),
  'petunjuk mic reset posisi jujur');
ok(main.includes('setAutoSizeTextTypeUniformWithConfiguration'),
  'label bottom nav tidak terpotong tulisan Besar');

// 11. Update wajib tidak diam 24 jam.
for (const f of ['android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt',
                 'android-app/app/src/play/java/net/gobes/billing/util/AppUpdateHelper.kt']) {
  ok(read(f).includes('!forceUpdate'), f + ': forceUpdate tampil lagi');
}

// 12. Anti klik-dobel + null + 48dp.
ok(kt('ui/admin/AdminInventoryFragment.kt').includes('if (sending) return'),
  'tambah stok anti klik-dobel');
ok(kt('ui/admin/AdminCustomersFragment.kt').includes('saveBtn.isEnabled = false'),
  'tambah pelanggan anti klik-dobel + dialog tidak hilang');
ok(crud.includes('fun clean('), 'pembersih teks null bersama');
const layoutDir = 'android-app/app/src/main/res/layout/';
let smallButtons = 0;
for (const f of fs.readdirSync(layoutDir)) {
  const lines = read(layoutDir + f).split('\n');
  lines.forEach((line, i) => {
    const m = line.match(/android:layout_height="(\d+)dp"/);
    if (!m || Number(m[1]) >= 48) return;
    for (let j = i; j >= Math.max(0, i - 14); j--) {
      const em = lines[j].match(/<([\w.]+)/);
      if (em) {
        if (['Button', 'ImageButton', 'EditText', 'Spinner'].includes(em[1])) smallButtons++;
        break;
      }
    }
  });
}
ok(smallButtons === 0, 'semua tombol/kolom layout min 48dp (' + smallButtons + ' kecil)');

// 13. Popup jam tenang ditunda, seller dedupe, tanpa $1.
const poller = kt('service/AdminNotifyPoller.kt');
ok(poller.includes('queueHeld') && poller.includes('nextMorningMillis'),
  'popup jam tenang/holdUntil ditunda, bukan hilang');
ok(poller.includes('last_event_amounts'), 'popup seller satu penjualan dedupe');
ok(!poller.includes('Top-up masuk') && !poller.includes('Terpakai untuk voucher'),
  'label saldo seller tidak menebak penyebab');
const policy = kt('service/NotificationPolicy.kt');
ok(policy.includes('\\\\$\\\\d+'), 'pembersih nominal membuang artefak $1');
ok(!kt('service/SoundboxSpeakerHelper.kt').includes('"$1'),
  'suara tidak mencetak $1 mentah');

// 14. Istilah satu bahasa.
ok(!mon.includes('Daring') && !mon.includes('Luring'), 'monitoring Terhubung/Terputus');
ok(mon.includes('🟢 Terhubung') && mon.includes('🔴 Terputus'), 'istilah monitoring Indonesia');

console.log(fail ? '\nGAGAL: ' + fail : '\nSEMUA LULUS');
process.exit(fail ? 1 : 0);
