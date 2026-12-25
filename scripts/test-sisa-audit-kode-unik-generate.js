'use strict';
/* Fixture sisa audit 145902 + kode unik langsung saat generate.
   DB sementara terpisah; tanpa WA/pembayaran/generate live. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
function ok(cond, label) { assert.ok(cond, label); n++; console.log('ok -', label); }

// Label/teks statis
ok(read('views/admin/audit_logs.ejs').includes('formatDateWib(log.created_at)'),
  'Log Aktivitas tampil eksplisit WIB');
ok(read('views/admin/settings.ejs').includes('created_at_display') &&
   read('views/admin/settings.ejs').includes('width:205px;white-space:nowrap'),
  'kolom waktu e-wallet lebar, menit tidak terpotong');
ok(read('routes/adminPortal.js').includes('created_at_display: row.created_at ? formatDateWib(row.created_at)'),
  'API e-wallet kirim waktu WIB utuh');
const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes("'GANGGUAN SEBAGIAN'") && !noc.includes("'DEGRADED'") &&
   noc.includes('Kapasitas belum diisi — persen & peringatan 80%/95% belum aktif') &&
   noc.includes('Isi Mbps uplink di Pengaturan'),
  'NOC label Indonesia, kapasitas jujur belum diisi');
const mon = read('views/admin/monitoring.ejs');
ok(mon.includes("critical:'KRITIS'") && !mon.includes('healthStatus.status.toUpperCase()') &&
   mon.includes('formatDateWib(new Date(healthStatus.timestamp))'),
  'Monitoring KRITIS Indonesia + jam WIB');
ok(read('services/anomalyHealthService.js').includes('tetap Nonaktif sesuai pengaturan Imam'),
  'backup label jujur, setting Imam tidak diubah');
ok(!read('views/admin/customers.ejs').includes('tekan&nbsp;<b>') &&
   read('views/admin/settings.ejs').includes("'Isi Pesan'") &&
   mon.includes('Jumlah Baris'),
  'teks spasi/Inggris dirapikan');
ok(read('services/billingService.js').includes('assignGeneratedInvoiceUnique(inserted.lastInsertRowid)') &&
   read('services/uniqueCodeService.js').includes('skipCleanup'),
  'generate langsung alokasi kode unik tanpa cleanup/WA');

// Fixture DB sementara: salin modul minimal dari pohon ini.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-kode-unik-'));
try {
  const files = [
    'config/database.js', 'config/settingsManager.js', 'config/logger.js',
    'config/sidebarPremium.js', 'services/billingService.js',
    'services/uniqueCodeService.js', 'services/auditTrailService.js',
    'services/techStockReportService.js', 'services/techStockTransferService.js',
    'utils/receivablePeriod.js', 'utils/moneyRolePolicy.js'
  ];
  for (const rel of files) {
    const dest = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dest);
  }
  fs.writeFileSync(path.join(tmp, 'settings.json'),
    JSON.stringify({ timezone: 'UTC', company_header: 'GOBESNET' }));
  const localModules = path.join(root, '..', '..', 'local-test', 'node_modules');
  if (fs.existsSync(localModules)) fs.symlinkSync(localModules, path.join(tmp, 'node_modules'), 'dir');

  const child = `
    const db = require('./config/database');
    const billing = require('./services/billingService');
    const { formatDateWib } = require('./config/settingsManager');
    const assert = require('assert');
    // Setting UTC: timestamp naive 08.05 UTC harus tampil 15.05 WIB.
    assert.strictEqual(formatDateWib('2026-12-22 08:05:06'), '22/12/2026, 15.05.06 WIB');
    console.log('ok - jam UTC tampil WIB +7');

    db.prepare("INSERT INTO packages (id,name,price,billing_type,prorate_first_invoice) VALUES (1,'Paket 180',180000,'postpaid',1)").run();
    const insCust = db.prepare("INSERT INTO customers (id,name,package_id,status,install_date) VALUES (?,?,1,'active',?)");
    insCust.run(1, 'A', '2026-01-01');
    insCust.run(2, 'B', '2026-01-01');
    insCust.run(500, 'C', '2026-01-01'); // preferred code sama dengan id 1 (mod 499)
    // Tagihan lama belum berkode untuk A (akumulasi Desember+Januari).
    db.prepare("INSERT INTO invoices (customer_id,period_month,period_year,amount,status) VALUES (1,12,2026,180000,'unpaid')").run();

    const created = billing.generateMonthlyInvoices(1, 2027);
    assert.strictEqual(created, 3);
    const rows = db.prepare("SELECT * FROM invoices WHERE period_month=1 AND period_year=2027 ORDER BY customer_id").all();
    assert.strictEqual(rows.length, 3);
    assert.ok(rows.every(r => r.qris_unique_code > 0 && r.qris_amount_unique > r.amount),
      'semua tagihan generate langsung berkode');
    const amounts = rows.map(r => r.qris_amount_unique);
    assert.strictEqual(new Set(amounts).size, 3, 'nominal QRIS aktif berbeda otomatis');
    // A akumulasi 360000 + kode; B/C 180000 + kode berbeda walau preferred sama.
    assert.ok(rows[0].qris_amount_unique > 360000 && rows[0].qris_amount_unique <= 360999);
    assert.ok(rows[1].qris_amount_unique > 180000 && rows[2].qris_amount_unique > 180000);
    console.log('ok - generate massal kode unik langsung, nominal beda, akumulasi benar');

    // Generate ulang periode sama: tidak dobel tagihan, kode sah tidak berubah.
    const before = rows.map(r => r.qris_amount_unique).join(',');
    assert.strictEqual(billing.generateMonthlyInvoices(1, 2027), 0);
    const after = db.prepare("SELECT qris_amount_unique FROM invoices WHERE period_month=1 AND period_year=2027 ORDER BY customer_id")
      .all().map(r => r.qris_amount_unique).join(',');
    assert.strictEqual(after, before);
    console.log('ok - generate ulang tidak dobel, kode sah tetap');

    // Tagihan lama belum berkode dilengkapi saat generate periode itu.
    billing.generateMonthlyInvoices(12, 2026);
    const old = db.prepare("SELECT * FROM invoices WHERE customer_id=1 AND period_month=12 AND period_year=2026").get();
    assert.ok(old.qris_unique_code > 0 && old.qris_amount_unique > 360000);
    assert.ok(!amounts.includes(old.qris_amount_unique));
    console.log('ok - tagihan lama belum berkode dilengkapi, nominal tidak tabrakan');

    // Per pelanggan + prorata susulan juga langsung berkode.
    insCust.run(3, 'D', '2027-02-15');
    const single = billing.generateInvoiceForCustomer(3, 3, 2027);
    assert.ok(single.created && single.uniqueCode > 0 && single.amountUnique > 180000);
    insCust.run(4, 'E', '2027-02-15');
    const prorata = billing.createInstallProrataCatchUpInvoice(4);
    assert.ok(prorata.uniqueCode > 0 && prorata.amountUnique > prorata.amount);
    const all = db.prepare("SELECT qris_amount_unique FROM invoices WHERE status='unpaid' AND qris_amount_unique IS NOT NULL").all()
      .map(r => r.qris_amount_unique);
    assert.strictEqual(new Set(all).size, all.length);
    console.log('ok - generate per pelanggan + prorata berkode, semua nominal aktif beda');
    process.exit(0); // watcher settings.json menahan proses fixture
  `;
  const out = execFileSync(process.execPath, ['-e', child], { cwd: tmp, encoding: 'utf8', timeout: 60000 });
  process.stdout.write(out);
  n += 5;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`SEMUA LULUS (${n} pemeriksaan sisa audit + kode unik generate)`);
