'use strict';
/* Keputusan Imam 25 Des 2026: pelanggan lama di paket nonaktif
 * tetap bisa generate tagihan; paket nonaktif hanya tidak
 * ditawarkan ke pelanggan baru/pindah paket. Fixture saja,
 * tidak generate live, nominal tidak diubah. */
const path = require('path');
const { invoiceGenerationGuard } =
  require(path.join(__dirname, '..', 'services/moneyAudit34Service'));
let pass = 0, fail = 0;
function cek(nama, ok) {
  if (ok) { pass++; console.log('OK  ', nama); }
  else { fail++; console.log('GAGAL', nama); }
}
const pelanggan = { id: 1, status: 'active', package_id: 9, promo_cycles_used: 0 };
const paketLama = { id: 9, is_active: 0, price: 150000, billing_type: 'postpaid' };
const g = invoiceGenerationGuard({ customer: pelanggan, pkg: paketLama });
cek('paket lama nonaktif: generate tagihan lolos', g.ok === true);
cek('nominal tetap harga paket lama', g.price === 150000);
cek('paket aktif tetap lolos',
  invoiceGenerationGuard({ customer: pelanggan,
    pkg: { ...paketLama, is_active: 1 } }).ok === true);
cek('harga rusak tetap ditolak',
  invoiceGenerationGuard({ customer: pelanggan,
    pkg: { ...paketLama, price: 'rusak' } }).ok === false);
cek('prepaid tetap ditolak tagihan pascabayar',
  invoiceGenerationGuard({ customer: pelanggan,
    pkg: { ...paketLama, billing_type: 'prepaid' } }).ok === false);
cek('pelanggan nonaktif tetap ditolak',
  invoiceGenerationGuard({ customer: { ...pelanggan, status: 'inactive' },
    pkg: paketLama }).ok === false);
cek('paket tidak ada tetap ditolak',
  invoiceGenerationGuard({ customer: pelanggan, pkg: null }).ok === false);
console.log(`\n${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
