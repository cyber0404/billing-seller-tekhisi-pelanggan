'use strict';
// Regresi audit 065716: gambar promo/absensi rusak, filter router
// global terbawa, restore uploads dari tar, weak ACS NOC.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

// ---------- uploadExists aman (fungsional, folder sementara) ----------
const { uploadExists, annotateAttendancePhotos, ATTENDANCE_EXT_BY_MIME } =
  require('../middleware/attendanceUpload');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-065716-'));
try {
  const up = path.join(tmp, 'uploads');
  fs.mkdirSync(path.join(up, 'promo_slides'), { recursive: true });
  fs.mkdirSync(path.join(up, 'attendance'), { recursive: true });
  fs.writeFileSync(path.join(up, 'promo_slides', 'ada.jpg'), 'x');
  fs.writeFileSync(path.join(up, 'promo_slides', 'kosong.jpg'), '');
  fs.writeFileSync(path.join(tmp, 'rahasia.txt'), 'x');
  ok(uploadExists('/uploads/promo_slides/ada.jpg', up) === true, 'file ada terdeteksi');
  ok(uploadExists('/uploads/promo_slides/ada.jpg?v=1', up) === true, 'query tampilan diabaikan');
  ok(uploadExists('/uploads/promo_slides/hilang.jpg', up) === false, 'file hilang terdeteksi');
  ok(uploadExists('/uploads/promo_slides/kosong.jpg', up) === false, 'file 0 byte = rusak');
  ok(uploadExists('/uploads/../rahasia.txt', up) === false, 'traversal ditolak');
  ok(uploadExists('/uploads/%2e%2e/rahasia.txt', up) === false, 'traversal terenkode ditolak');
  ok(uploadExists('https://contoh.com/x.jpg', up) === false, 'URL eksternal ditolak');
  ok(uploadExists('/uploads\\promo_slides\\ada.jpg', up) === false, 'backslash ditolak');
  ok(uploadExists('', up) === false && uploadExists(null, up) === false, 'kosong/null aman');
  ok(uploadExists('/uploads/promo_slides', up) === false, 'direktori bukan file');
  try {
    fs.symlinkSync(path.join(tmp, 'rahasia.txt'), path.join(up, 'promo_slides', 'tautan.jpg'));
    ok(uploadExists('/uploads/promo_slides/tautan.jpg', up) === false, 'symlink keluar ditolak');
  } catch (_) { /* FS tanpa symlink: lewati */ }

  const rows = annotateAttendancePhotos([
    { check_in_photo: '/uploads/promo_slides/ada.jpg', check_out_photo: '/uploads/attendance/hilang.jpg' },
    { check_in_photo: '', check_out_photo: null }
  ], up);
  ok(rows[0].check_in_photo_exists === true, 'absensi foto ada ditandai');
  ok(rows[0].check_out_photo_exists === false, 'absensi foto hilang ditandai');
  ok(rows[1].check_in_photo_exists === false, 'absensi tanpa foto ditandai false');

  // Ekstensi absensi dari mimetype, bukan nama file.
  ok(ATTENDANCE_EXT_BY_MIME['image/jpeg'] === '.jpg' &&
     ATTENDANCE_EXT_BY_MIME['image/png'] === '.png' &&
     ATTENDANCE_EXT_BY_MIME['image/webp'] === '.webp', 'peta ekstensi mimetype');
  const attMw = read('middleware/attendanceUpload.js');
  ok(!attMw.includes('path.extname(file.originalname)'), 'ekstensi tidak dari nama file');

  // ---------- restore uploads dari tar (fungsional) ----------
  const backupSvc = require('../services/backupService');
  const src = path.join(tmp, 'src');
  for (const d of ['promo_slides', 'attendance', 'payment_proofs', 'qris']) {
    fs.mkdirSync(path.join(src, 'public', 'uploads', d), { recursive: true });
  }
  fs.writeFileSync(path.join(src, 'public/uploads/promo_slides/promo.jpg'), 'promo-baru');
  fs.writeFileSync(path.join(src, 'public/uploads/attendance/foto.jpg'), 'foto');
  fs.writeFileSync(path.join(src, 'public/uploads/payment_proofs/bukti.jpg'), 'bukti-arsip');
  fs.writeFileSync(path.join(src, 'public/uploads/qris/qr.png'), 'qr-arsip');
  fs.mkdirSync(path.join(src, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(src, 'settings.json'), '{}');
  const arcDir = path.join(tmp, 'arsip'); fs.mkdirSync(arcDir);
  execFileSync('tar', ['-czf', path.join(arcDir, 'gobesnet-backup-test.tar.gz'),
    '-C', src, 'public/uploads', 'settings.json']);
  const dest = path.join(tmp, 'dest-uploads');
  fs.mkdirSync(path.join(dest, 'payment_proofs'), { recursive: true });
  fs.mkdirSync(path.join(dest, 'qris'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'payment_proofs', 'bukti.jpg'), 'bukti-live');
  fs.writeFileSync(path.join(dest, 'qris', 'qr.png'), 'qr-live');
  fs.writeFileSync(path.join(dest, 'lama.txt'), 'tetap');
  const r = backupSvc.restoreUploadsFromTar('gobesnet-backup-test.tar.gz',
    { backupDir: arcDir, uploadsRoot: dest });
  ok(r.success === true, 'restore tar berhasil: ' + JSON.stringify(r));
  ok(fs.readFileSync(path.join(dest, 'promo_slides/promo.jpg'), 'utf8') === 'promo-baru',
    'promo pulih dari tar');
  ok(fs.readFileSync(path.join(dest, 'attendance/foto.jpg'), 'utf8') === 'foto',
    'foto absensi pulih dari tar');
  ok(fs.readFileSync(path.join(dest, 'payment_proofs/bukti.jpg'), 'utf8') === 'bukti-live',
    'payment_proofs live tidak ditimpa');
  ok(fs.readFileSync(path.join(dest, 'qris/qr.png'), 'utf8') === 'qr-live',
    'qris live tidak ditimpa');
  ok(r.skippedProtected === 2, 'payment/qris dilaporkan dilewati');
  ok(fs.readFileSync(path.join(dest, 'lama.txt'), 'utf8') === 'tetap',
    'file lama di luar arsip tidak dihapus');
  ok(!fs.existsSync(path.join(tmp, 'settings.json')) ||
     fs.readFileSync(path.join(src, 'settings.json'), 'utf8') === '{}',
    'settings di tar tidak disentuh restore uploads');

  // Tar jahat: traversal + symlink harus ditolak tanpa menulis keluar.
  execFileSync('python3', ['-c', `
import tarfile, io, sys
arc = sys.argv[1]
with tarfile.open(arc, 'w:gz') as t:
    data = b'jahat'
    info = tarfile.TarInfo('public/uploads/../../evil.txt'); info.size = len(data)
    t.addfile(info, io.BytesIO(data))
`, path.join(arcDir, 'evil.tar.gz')]);
  const rEvil = backupSvc.restoreUploadsFromTar('evil.tar.gz',
    { backupDir: arcDir, uploadsRoot: dest });
  ok(rEvil.success === false, 'tar traversal ditolak');
  ok(!fs.existsSync(path.join(tmp, 'evil.txt')), 'traversal tidak menulis keluar');

  execFileSync('python3', ['-c', `
import tarfile, sys
arc = sys.argv[1]
with tarfile.open(arc, 'w:gz') as t:
    info = tarfile.TarInfo('public/uploads/promo_slides/tautan.jpg')
    info.type = tarfile.SYMTYPE; info.linkname = '/etc/passwd'
    t.addfile(info)
`, path.join(arcDir, 'symlink.tar.gz')]);
  const rSym = backupSvc.restoreUploadsFromTar('symlink.tar.gz',
    { backupDir: arcDir, uploadsRoot: dest });
  ok(rSym.success === false, 'tar symlink ditolak');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- promo ----------
const admin = read('routes/adminPortal.js');
const customer = read('routes/customerPortal.js');
ok(admin.includes('image_exists: slide.image_path ? uploadExists(slide.image_path) : false'),
  'promo admin ditandai image_exists');
ok(customer.includes('uploadExists(slide.image_path)'), 'API promo pelanggan menyaring file hilang');
const promoView = read('views/admin/promo_slides.ejs');
ok(promoView.includes('Berkas hilang — unggah ulang'), 'badge file hilang promo');
ok((promoView.match(/accept="image\/jpeg,image\/png,image\/gif,image\/webp"/g) || []).length === 2,
  'accept promo sama server (jpeg/png/gif/webp) di tambah+edit');
ok(!promoView.includes('accept="image/*"'), 'accept promo tidak image/* lagi');
ok(promoView.includes('maks 2 MB'), 'hint maks 2MB promo');
ok(admin.includes('limits: { fileSize: 2 * 1024 * 1024 }'), 'server promo maks 2MB');
const dash = read('views/dashboard.ejs');
ok(dash.includes("this.closest('.carousel-item')"), 'dashboard promo onerror membuang slide rusak');

// ---------- absensi view ----------
for (const rel of ['views/admin/attendance.ejs', 'views/admin/cashier_attendance.ejs',
                   'views/tech/attendance.ejs', 'views/collector/attendance.ejs']) {
  const v = read(rel);
  ok(v.includes('Foto tidak tersedia'), rel + ' teks foto tidak tersedia');
  ok(v.includes('onerror='), rel + ' onerror gambar');
  ok(v.includes('photo_exists === false'), rel + ' menghormati tanda exists server');
}
ok(admin.includes('annotateAttendancePhotos(attendanceSvc.getAttendanceByDate(date))'),
  'absensi admin dianotasi');
ok(admin.includes("annotateAttendancePhotos(attendanceSvc.getTodayAttendance('cashier', cashierId))"),
  'absensi kasir dianotasi');

// ---------- gitkeep + gitignore ----------
ok(fs.existsSync(path.join(root, 'public/uploads/promo_slides/.gitkeep')), 'gitkeep promo');
ok(fs.existsSync(path.join(root, 'public/uploads/attendance/.gitkeep')), 'gitkeep attendance');
const gi = read('.gitignore');
ok(gi.includes('!public/uploads/promo_slides/.gitkeep') &&
   gi.includes('!public/uploads/attendance/.gitkeep'), 'gitignore pengecualian gitkeep');

// ---------- router: tanpa sesi global, eksplisit per halaman ----------
ok(!admin.includes('selected_router_id'), 'sesi global selected_router_id dihapus');
ok(!admin.includes('req.selectedRouterId ||'), 'halaman tidak membaca router sesi/middleware lama');
ok(admin.includes('function explicitPageRouterId'), 'helper router eksplisit ada');
for (const page of ['/admin/customers', '/admin/packages', '/admin/vouchers/orders', '/admin/onu-stickers']) {
  ok(admin.includes(`sidebarRouterPage: '${page}'`), 'sidebar mengikuti halaman ' + page);
}
ok(admin.includes("sidebarRouterPage: '/admin/mikrotik'") &&
   admin.includes('allActiveRouters: routers') &&
   admin.includes('sidebarRouterAllOption: false'),
  'sidebar MikroTik sama dropdown halaman');
ok(admin.includes("url.searchParams.set('router_id'"), 'set-active-router menempel router_id ke halaman asal');
ok(!/set-active-router[\s\S]{0,400}req\.session/.test(admin.slice(admin.indexOf("router.get('/set-active-router'"))),
  'set-active-router tanpa sesi');
const custView = read('views/admin/customers.ejs');
ok(custView.includes('name="router_id"') && !custView.includes('set-active-router'),
  'dropdown pelanggan query halaman sendiri');
const pkgView = read('views/admin/packages.ejs');
ok(pkgView.includes("/admin/packages?router_id=") && !pkgView.includes('set-active-router'),
  'dropdown paket query halaman sendiri');
const sidebar = read('views/admin/partials/sidebar.ejs');
ok(sidebar.includes('sidebarRouterAllOption'), 'sidebar bisa tanpa opsi Semua (MikroTik)');

// ---------- weak ACS NOC ----------
// warning dashboard dari snapshot ACS bersama (lemah+kritis segar),
// bukan lagi bacaan defensif field weak payload per jalur.
ok(admin.includes('getAcsSnapshot()') && admin.includes('acsRxFields()'),
  'warning dashboard diisi snapshot ACS/NOC bersama');
ok(read('services/dashboardSnapshotService.js')
    .includes('warning: weak === null || critical === null ? null : weak + critical'),
  'warning = lemah+kritis segar, null bila belum terbaca');
ok(!admin.includes('warning: null,\n        critical: nocAcs.critical'),
  'cabang ACS NOC tidak lagi warning null permanen');

console.log('test-audit-065716-gambar-router:', n, 'pemeriksaan',
  process.exitCode ? 'GAGAL' : 'lulus');
