// Audit 2026-12-23 (admin/seller/kasir + teknisi sisa):
// helper tak terdefinisi, null mentah, angka 0/kosong palsu,
// tombol APK tidak rapi, role bocor. Pemeriksaan statis sumber.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; } else { fail++; console.log('FAIL', name); }
}
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/ui/' + p);

// Helper tak terdefinisi: Voice AI tanpa SpeechRecognition
const voice = read('views/admin/voice_assistant.ejs');
check('voice tanpa updateStatus tak terdefinisi', !voice.includes('updateStatus('));
check('voice pesan jujur browser tak mendukung',
  voice.includes('Input suara tidak tersedia'));

// Watermark absensi kasir/kolektor/teknisi: nama perusahaan tidak kosong
for (const v of ['views/admin/cashier_attendance.ejs',
  'views/collector/attendance.ejs', 'views/tech/attendance.ejs']) {
  const s = read(v);
  check(v + ' tanpa settings.companyName kosong', !s.includes('settings.companyName'));
  check(v + ' watermark dari company/company_header',
    s.includes('settings.company_header'));
}

// Role bocor: stream trafik NOC khusus Admin (kasir tertutup)
const admin = read('routes/adminPortal.js');
check('kasir tertutup traffic-stream NOC',
  admin.includes('GET \\/api\\/mikrotik\\/traffic-stream'));
// Absensi kolektor: token admin tidak jatuh ke kolektor id 1
const api = read('routes/customerAPI.js');
check('absensi kolektor tanpa fallback id 1',
  !api.includes("req.collector?.collectorId || req.collector?.id || 1"));

// Seller APK: periode palsu 1/2026 + tombol bayar 48dp
const agentBilling = kt('agent/AgentBillingFragment.kt');
check('seller periode bukan 1/2026 palsu',
  !agentBilling.includes('optInt("period_month", 1)'));
check('seller periode belum terbaca jujur',
  agentBilling.includes('periode belum terbaca'));
check('seller tombol bayar 48dp', agentBilling.includes('48 * ctx.resources.displayMetrics.density'));

// Seller riwayat: null mentah tidak tampil/tercetak, saldo bukan Rp0 palsu
const agentHist = kt('agent/AgentHistoryFragment.kt');
check('seller riwayat kode voucher dibersihkan null',
  (agentHist.match(/cleanTx\(tx\.optString\("voucher_code"/g) || []).length === 2);
check('seller riwayat note dibersihkan null',
  (agentHist.match(/cleanTx\(tx\.optString\("note"/g) || []).length === 2);
check('seller sisa saldo belum terbaca bila null',
  agentHist.includes('Sisa Saldo: belum terbaca'));

// Kolektor riwayat: note null mentah dibersihkan
const colHist = kt('collector/CollectorHistoryFragment.kt');
check('kolektor note dibersihkan', colHist.includes('val note = clean("note")'));

// Admin APK daftar kecil: gagal muat != kosong palsu, status/HP jujur
for (const [file, label] of [
  ['admin/AdminAreasFragment.kt', 'Area belum bisa dimuat'],
  ['admin/AdminCashiersFragment.kt', 'Daftar kasir belum bisa dimuat'],
  ['admin/AdminCollectorsFragment.kt', 'Daftar kolektor belum bisa dimuat']
]) {
  const s = kt(file);
  check(file + ' gagal muat jujur', s.includes(label) && s.includes('if (json == null)'));
}
const cashiers = kt('admin/AdminCashiersFragment.kt');
check('kasir tombol absensi 48dp bukan 110px',
  cashiers.includes('48 * ctx.resources.displayMetrics.density') && !cashiers.includes('MATCH_PARENT, 110'));
check('kasir status belum terbaca bila is_active hilang',
  cashiers.includes('Status belum terbaca'));
const collectors = kt('admin/AdminCollectorsFragment.kt');
check('kolektor status berlabel + belum terbaca',
  collectors.includes('Status belum terbaca') && collectors.includes('✅ Aktif'));
const areas = kt('admin/AdminAreasFragment.kt');
check('area jumlah pelanggan bukan 0 palsu', areas.includes('— plg'));

// Beranda Admin untuk Kasir: header kosong hilang, tombol tidak melebar
const homeXml = read('android-app/app/src/main/res/layout/fragment_admin_home.xml');
for (const id of ['tv_header_keuangan', 'tv_header_tim', 'tv_header_server']) {
  check('header kasir id ' + id, homeXml.includes('@+id/' + id));
}
const home = kt('admin/AdminHomeFragment.kt');
check('header kategori kosong disembunyikan kasir',
  home.includes('tvHeaderKeuangan') && home.includes('tvHeaderServer'));
check('baris sisa satu tombol diberi spacer',
  home.includes('cashierHiddenButtons') && home.includes('val spacer = View(requireContext())'));

// File tes permanen update
check('tes permanen update',
  read('services/gobesnetUpdateService.js')
    .includes("'scripts/test-audit-admin-seller-kasir-teknisi-20261223.js'"));

console.log(`audit-admin-seller-kasir-teknisi-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
