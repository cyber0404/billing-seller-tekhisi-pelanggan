'use strict';
/* Harga satu Mikhmon (Imam 2026-12-30): sinkron Paket mengikuti
   profil MikroTik, is_active admin tidak diubah, voucher lama
   tidak disentuh. Fixture lokal. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { syncVoucherPackagesFromProfiles } =
  require('../utils/voucherPackageSync');

function fakeDb(rows) {
  return {
    rows,
    transaction(fn) { return () => fn(); },
    prepare(sql) {
      const db = this;
      return {
        all() { return db.rows; },
        run(...args) {
          if (/UPDATE voucher_packages/.test(sql)) {
            const [price, validity, id] = args;
            const row = db.rows.find(r => r.id === id);
            if (row) { row.price = price; row.validity = validity; }
            return { changes: row ? 1 : 0 };
          }
          return { changes: 0 };
        }
      };
    }
  };
}
const profile = (price, validity) => ({
  name: '7-Jam',
  'on-login': `:put (",remc,2000,${validity},${price},,Disable,");`
});

test('paket mengikuti harga/durasi Mikhmon, aktif tidak diubah', () => {
  const rows = [{ id: 1, router_id: 2, profile_name: '7-Jam',
    price: 3000, validity: '1d', is_active: 1 }];
  const r = syncVoucherPackagesFromProfiles(fakeDb(rows), 2,
    [profile(2500, '7h')]);
  assert.equal(rows[0].price, 2500);
  assert.equal(rows[0].validity, '7h');
  assert.equal(rows[0].is_active, 1);
  assert.equal(r.updated, 1);
  assert.equal(r.conflictRows[0].aligned_to_mikhmon, true);
});

test('durasi setara 28d vs 4w bukan konflik, tidak diubah', () => {
  const rows = [{ id: 1, router_id: 2, profile_name: '7-Jam',
    price: 2500, validity: '28d', is_active: 0 }];
  const r = syncVoucherPackagesFromProfiles(fakeDb(rows), 2,
    [profile(2500, '4w')]);
  assert.equal(r.conflicts, 0);
  assert.equal(rows[0].validity, '28d');
  assert.equal(rows[0].is_active, 0);
});
