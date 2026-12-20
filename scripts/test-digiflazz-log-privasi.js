'use strict';
/* Fokus: Digiflazz belum dikonfigurasi (tombol disabled+alasan, total jujur)
   + privasi log/HTML/export (kode voucher, kolom PASSWORD, secret tersamar).
   Statis + fungsional ringan (stub winston, tanpa DB/server). */
const fs = require('fs'), path = require('path'), assert = require('assert');
const { execFileSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const admin = read('routes/adminPortal.js');
const digi = read('views/admin/digiflazz.ejs');

/* --- Digiflazz belum dikonfigurasi --- */
ok('Cek Saldo disabled + alasan saat belum dikonfigurasi',
  /Cek Saldo tidak tersedia: Digiflazz belum dikonfigurasi/.test(digi) &&
  /disabled aria-disabled="true"[^>]*Cek Saldo|Cek Saldo[^<]*\(belum dikonfigurasi\)/.test(digi.replace(/\n/g, ' ')) &&
  digi.includes("Cek Saldo<%= !digi?.configured ? ' (belum dikonfigurasi)' : '' %>"));
ok('Sync disabled + alasan saat belum dikonfigurasi',
  digi.includes('Sync tidak tersedia: Digiflazz belum dikonfigurasi') &&
  digi.includes("Sync Produk<%= !digi?.configured ? ' (belum dikonfigurasi)' : '' %>"));
ok('status menjelaskan kedua tombol nonaktif',
  digi.includes('tombol Cek Saldo & Sync Produk nonaktif sampai Username & API Key'));
ok('empty-state tidak menyuruh Sync saat belum dikonfigurasi',
  digi.includes('Isi Username & API Key Digiflazz di Pengaturan dulu, lalu Sync Produk'));
ok('POST cek-saldo & sync ditolak jelas bila belum dikonfigurasi (server-side)',
  admin.includes("text: 'Cek Saldo tidak tersedia: Digiflazz belum dikonfigurasi") &&
  admin.includes("text: 'Sync Produk tidak tersedia: Digiflazz belum dikonfigurasi"));
ok('filter Nonaktif sama dengan hitungan stats (COALESCE<>1)',
  admin.includes("where.push('COALESCE(status,0) <> 1')") &&
  admin.includes('SUM(CASE WHEN COALESCE(status,0)<>1 THEN 1 ELSE 0 END) AS inactive'));
ok('total sync jujur: diproses = aktif+nonaktif, diterima/dilewati terpisah',
  admin.includes('received: list.length') && admin.includes('summary.skipped++') &&
  admin.includes('Diterima: ${s.received} | Diproses: ${s.total}') &&
  !admin.includes('skippedNoPrice'));

/* --- Kolom PASSWORD dihilangkan (teknisi/kasir/kolektor/agent/pelanggan) --- */
for (const [view, colspan] of [['views/admin/technicians.ejs', '6'],
  ['views/admin/cashiers.ejs', '5'], ['views/admin/collectors.ejs', '7']]) {
  const s = read(view);
  ok(view + ' tanpa kolom Password', !/<th[^>]*>[^<]*(Password|PASSWORD)/.test(s) &&
    !s.includes('<td><span class="text-muted">••••••</span></td>'));
  ok(view + ' colspan kosong klop', s.includes('colspan="' + colspan + '"'));
}
for (const view of ['views/admin/agents.ejs', 'views/admin/customers.ejs']) {
  ok(view + ' tanpa kolom Password', !/<th[^>]*>[^<]*(Password|PASSWORD)/.test(read(view)));
}

/* --- Laporan Agent: kode voucher tersamar, password hilang dari HTML --- */
const report = read('views/admin/agent_reports.ejs');
ok('Laporan Agent tanpa kode/password voucher plaintext',
  !report.includes('tx.voucher_code %>') && !report.includes('tx.voucher_password') &&
  report.includes('tx.voucher_code_masked') && report.includes('disamarkan demi keamanan'));
ok('route Laporan Agent menghapus voucher_code/password sebelum render',
  admin.includes('delete safe.voucher_code;') && admin.includes('delete safe.voucher_password;') &&
  admin.includes('voucher_code_masked'));

/* --- Log: sumber bocor ditutup --- */
ok('RADIUS tidak mencatat password input/expected',
  !read('services/radiusServerService.js').includes("input: '${inputPassword}'") &&
  read('services/radiusServerService.js').includes('Password PAP salah`); // nilai password tidak dicatat'));
ok('log batch voucher tersamar',
  read('routes/customerAPI.js').includes('Error adding voucher ••••') &&
  !read('routes/customerAPI.js').includes('Error adding voucher ${v.code}'));
ok('log PPOB tidak menumpahkan isi session',
  !read('routes/customerPortal.js').includes('Session object: ${JSON.stringify(req.session)}'));
ok('log settings default menyamarkan secret',
  read('config/settingsManager.js').includes("? '••••••' : defaultValue"));

/* --- Redaksi fungsional: logger + audit + settings masking --- */
const Module = require('module');
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'winston') {
    const fmt = () => ({});
    return {
      format: { printf: fmt, combine: fmt, timestamp: fmt, colorize: fmt },
      createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      transports: { File: class {}, Console: class {} }
    };
  }
  return origLoad.call(this, req, ...rest);
};
const { redactLogText } = require(path.join(root, 'config/logger.js'));
const enc = require(path.join(root, 'config/settingsEncryption.js'));
Module._load = origLoad;

const logJson = redactLogText(JSON.stringify({ pppoePassword: 'rahasia1', password: 'rahasia2', voucher_code: 'ABC123', name: 'Budi' }));
ok('redactLogText JSON secret tersamar, data biasa utuh',
  !logJson.includes('rahasia1') && !logJson.includes('rahasia2') && !logJson.includes('ABC123') && logJson.includes('Budi'));
const logKv = redactLogText('api_key=XYZ789 token: abc123 Bearer qwerty999 user=budi profile=1Hari');
ok('redactLogText key=value/Bearer tersamar, user/profile utuh',
  !logKv.includes('XYZ789') && !logKv.includes('abc123') && !logKv.includes('qwerty999') &&
  logKv.includes('user=budi') && logKv.includes('profile=1Hari'));

const auditSrc = read('services/auditTrailService.js');
const m = auditSrc.match(/const SENSITIVE_AUDIT_KEY[\s\S]*?\n}\n/);
assert(m, 'redactAuditValue ditemukan');
const redactAuditValue = eval(m[0] + '; redactAuditValue');
const audited = redactAuditValue({ vendor: 'HSGQ', activation_serial: 'SER-123',
  params: { sn: 'SN1', wifiPassword: 'wifi12345', pppoePassword: 'pppoe123', nested: { api_key: 'k' } } });
ok('audit detail secret tersamar (termasuk params provision & serial aktivasi)',
  audited.activation_serial === '••••••' && audited.params.wifiPassword === '••••••' &&
  audited.params.pppoePassword === '••••••' && audited.params.nested.api_key === '••••••' &&
  audited.vendor === 'HSGQ' && audited.params.sn === 'SN1');
ok('audit disamarkan saat tulis dan baca (baris lama ikut tersamar)',
  auditSrc.includes('JSON.stringify(redactAuditValue(data.details))') &&
  auditSrc.includes('redactAuditValue(JSON.parse(row.details))'));

const masked = enc.getMaskedSettings({
  digiflazz_api_key: 'digi-secret-123', gemini_api_key: 'gem-secret', fonnte_token: 'fon-secret',
  qris_static_payload: '000201payload', custom_new_token: 'tok-secret', company_name: 'Gobes Net'
});
ok('getMaskedSettings menyamarkan semua secret (termasuk kunci baru), nama perusahaan utuh',
  !JSON.stringify(masked).includes('secret') && !JSON.stringify(masked).includes('000201payload') &&
  masked.company_name === 'Gobes Net' && masked.digiflazz_api_key === '••••••••');

/* --- Secret di HTML/export --- */
ok('API MikroTik secrets/hotspot tidak mengirim password ke browser',
  admin.includes('delete safe.password; return safe;') &&
  read('views/admin/mikrotik.ejs').includes("getElementById('s_password').value = ''; // kosong") &&
  read('views/admin/mikrotik.ejs').includes("getElementById('h_password').value = ''; // kosong"));
ok('halaman Pelanggan: routers/olts hanya field aman ke HTML',
  admin.includes('routers = mikrotikService.getAllRouters().map((r) => ({') &&
  admin.includes('olts = oltSvc.getAllOlts().map((o) => ({ id: o.id, name: o.name, brand: o.brand }))'));
ok('Monitoring settings di-strip secret',
  admin.includes("settingsForRender(getSettings()); // secret tidak dikirim ke view"));
ok('updateRouter kosong = password tersimpan tetap',
  read('services/mikrotikService.js').includes('existing ? existing.password'));
ok('export/print batch & export pelanggan mengikuti akses menu (tanpa bypass kasir)',
  admin.includes("router.get('/customers/export', requireAdminSession, requireSidebarMenuAccess('customers')") &&
  admin.includes("router.get('/vouchers/batches/:id/print', requireAdminSession, requireSidebarMenuAccess('vouchers')") &&
  admin.includes("router.get('/vouchers/batches/:id/export.csv', requireAdminSession, requireSidebarMenuAccess('vouchers')"));
ok('export pelanggan tanpa kolom password',
  !/'(PPPoE|Hotspot) Password'/.test(admin.slice(admin.indexOf("router.get('/customers/export'"),
    admin.indexOf("router.post('/customers/import'"))));

/* --- Sintaks file JS yang diubah --- */
for (const f of ['routes/adminPortal.js', 'routes/customerAPI.js', 'routes/customerPortal.js',
  'routes/techPortal.js', 'services/auditTrailService.js', 'services/radiusServerService.js',
  'services/mikrotikService.js', 'config/logger.js', 'config/settingsManager.js',
  'config/settingsEncryption.js']) {
  execFileSync(process.execPath, ['--check', path.join(root, f)]);
  ok('node --check ' + f, true);
}

console.log('test-digiflazz-log-privasi lulus', n);
