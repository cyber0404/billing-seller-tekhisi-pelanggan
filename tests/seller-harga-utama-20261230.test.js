'use strict';
/* Seller /admin/agents: Harga Utama master bukan custom,
 * Simpan Semua tidak membekukan Utama jadi Khusus, harga beli
 * tanpa custom = Harga Utama (tanpa komisi/10% karangan),
 * piutang fisik custom/utama dengan snapshot lama utuh,
 * modal topup/harga bersih antar-seller. Fixture lokal saja. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

const sellerBuy = require('../utils/sellerBuyPrice');
const agentPriceBatch = require('../utils/agentPriceBatch');
const { reopenSettledBatchReceivable } = require('../utils/voucherSourceSummary');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.function('NOW_LOCAL', () => '2026-12-30 09:00:00');
  let depth = 0;
  db.transaction = (fn) => (...args) => {
    const sp = 'sp' + (++depth);
    db.exec('SAVEPOINT ' + sp);
    try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
    catch (e) {
      try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {}
      throw e;
    }
  };
  db.exec(`
    CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT,
      username TEXT DEFAULT '', balance INTEGER DEFAULT 0,
      billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
      router_id INTEGER);
    CREATE TABLE agent_hotspot_prices (id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER, router_id INTEGER, profile_name TEXT,
      validity TEXT, buy_price INTEGER, sell_price INTEGER,
      is_active INTEGER DEFAULT 1);
    CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY,
      router_id INTEGER, profile_name TEXT, validity TEXT,
      price INTEGER, is_active INTEGER DEFAULT 1);
    CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY,
      router_id INTEGER, profile_name TEXT, price INTEGER,
      qty_total INTEGER DEFAULT 0, qty_created INTEGER DEFAULT 0,
      created_by_agent_id INTEGER, settlement_status TEXT,
      settled_amount INTEGER DEFAULT 0, settlement_note TEXT DEFAULT '');
    CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER,
      status TEXT, used_at TEXT);
    CREATE TABLE batch_settlements (id INTEGER PRIMARY KEY,
      batch_id INTEGER, amount INTEGER);
    CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT, entity_type TEXT, entity_id TEXT, actor_type TEXT,
      actor_name TEXT, details TEXT, created_at TEXT);
  `);
  return db;
}
const customCount = (db) =>
  db.prepare('SELECT COUNT(*) c FROM agent_hotspot_prices').get().c;

/* 1. Definisi harga beli: custom menang, tanpa custom = utama. */
{
  const utama = sellerBuy.resolveSellerBuyPrice(
    { hasCustom: false, masterPrice: 5000 });
  ok(utama.buyPrice === 5000 && utama.source === 'utama',
    'tanpa custom harga beli = Harga Utama Rp5.000, bukan 90%/komisi');
  const khusus = sellerBuy.resolveSellerBuyPrice(
    { hasCustom: true, customBuyPrice: 4500, masterPrice: 5000 });
  ok(khusus.buyPrice === 4500 && khusus.source === 'khusus',
    'custom ada harga beli = custom Rp4.500');
  const nol = sellerBuy.resolveSellerBuyPrice(
    { hasCustom: true, customBuyPrice: 0, masterPrice: 5000 });
  ok(nol.buyPrice === 0 && nol.source === 'khusus',
    'custom Rp0 lama tampil apa adanya, tidak diganti utama diam-diam');
  ok(sellerBuy.isMasterFollowingPrice(
    { buyPrice: 5000, sellPrice: 5000, isActive: 1, masterPrice: 5000 }) &&
    !sellerBuy.isMasterFollowingPrice(
      { buyPrice: 4500, sellPrice: 5000, isActive: 1, masterPrice: 5000 }) &&
    !sellerBuy.isMasterFollowingPrice(
      { buyPrice: 5000, sellPrice: 5000, isActive: 0, masterPrice: 5000 }),
    'mengikuti utama hanya bila jual=beli=utama dan aktif');
}

/* 2. Simpan Semua server: Utama tidak dibekukan. */
{
  const db = freshDb();
  db.prepare("INSERT INTO agents (id,name,billing_fee) VALUES (1,'Seller A',1000)").run();
  db.prepare(`INSERT INTO voucher_packages (id,router_id,profile_name,validity,price)
    VALUES (1,NULL,'1-Hari','1d',5000),(2,NULL,'7-Hari','7d',18000)`).run();
  // Klien lama mengirim SEMUA baris apa adanya (termasuk Utama).
  const out = agentPriceBatch.applyAgentPriceBatch(db, 1, {
    billing_fee: 1000,
    items: [
      { router_id: null, profile_name: '1-Hari', validity: '1d',
        buy_price: 5000, sell_price: 5000, is_active: 1 },
      { router_id: null, profile_name: '7-Hari', validity: '7d',
        buy_price: 18000, sell_price: 18000, is_active: 1 }
    ]
  }, { actor: { name: 'Admin' } }); // tanpa konfirmasi: tidak berubah
  ok(out.changed === false && out.updatedCount === 0 &&
    out.skippedCount === 2 && customCount(db) === 0,
    'Simpan Semua baris Utama apa adanya: 0 custom lahir, tanpa konfirmasi palsu');

  // Harga utama naik: baris tetap mengikuti (tidak ada custom beku).
  db.prepare('UPDATE voucher_packages SET price=6000 WHERE id=1').run();
  const out2 = agentPriceBatch.applyAgentPriceBatch(db, 1, {
    items: [{ router_id: null, profile_name: '1-Hari', validity: '1d',
      buy_price: 6000, sell_price: 6000, is_active: 1 }]
  }, { actor: { name: 'Admin' } });
  ok(out2.skippedCount === 1 && customCount(db) === 0,
    'sesudah Harga Utama berubah tetap mengikuti, bukan beku di harga lama');

  // Admin memang menetapkan custom (beli beda) + menonaktifkan
  // satu paket untuk seller ini: keduanya jadi Khusus.
  const out3 = agentPriceBatch.applyAgentPriceBatch(db, 1, {
    items: [
      { router_id: null, profile_name: '1-Hari', validity: '1d',
        buy_price: 5000, sell_price: 6000, is_active: 1 },
      { router_id: null, profile_name: '7-Hari', validity: '7d',
        buy_price: 18000, sell_price: 18000, is_active: 0 }
    ]
  }, { confirm: true, actor: { name: 'Admin' } });
  ok(out3.updatedCount === 2 && customCount(db) === 2,
    'custom yang memang diubah/ditetapkan (termasuk nonaktif) tersimpan');

  // Simpan ulang custom tanpa perubahan: tidak ditulis ulang.
  const out4 = agentPriceBatch.applyAgentPriceBatch(db, 1, {
    items: [{ router_id: null, profile_name: '1-Hari', validity: '1d',
      buy_price: 5000, sell_price: 6000, is_active: 1 }]
  }, { actor: { name: 'Admin' } });
  ok(out4.changed === false && out4.updatedCount === 0 &&
    out4.skipped[0].reason === 'khusus-tidak-berubah',
    'custom tidak berubah tidak ditulis ulang/dikonfirmasi palsu');
}

/* 3. Piutang fisik: snapshot lama utuh, kosong fallback. */
{
  const db = freshDb();
  db.prepare("INSERT INTO agents (id,name) VALUES (1,'Seller A'),(2,'Seller B')").run();
  db.prepare(`INSERT INTO voucher_packages (id,router_id,profile_name,validity,price)
    VALUES (1,NULL,'1-Hari','1d',5000)`).run();
  db.prepare(`INSERT INTO agent_hotspot_prices
    (agent_id,router_id,profile_name,validity,buy_price,sell_price,is_active)
    VALUES (1,NULL,'1-Hari','1d',4500,5000,1)`).run();

  const baruA = sellerBuy.resolveSellerPhysicalUnitPrice(db,
    { agentId: 1, routerId: null, profileName: '1-Hari' });
  ok(baruA.unitPrice === 4500 && baruA.source === 'khusus',
    'piutang fisik seller ber-custom memakai harga beli custom');
  const baruB = sellerBuy.resolveSellerPhysicalUnitPrice(db,
    { agentId: 2, routerId: null, profileName: '1-Hari' });
  ok(baruB.unitPrice === 5000 && baruB.source === 'utama',
    'piutang fisik tanpa custom memakai Harga Utama, tanpa 10%');
  const lama = sellerBuy.resolveSellerPhysicalUnitPrice(db,
    { agentId: 1, routerId: null, profileName: '1-Hari', snapshotPrice: 4000 });
  ok(lama.unitPrice === 4000 && lama.source === 'snapshot-batch',
    'snapshot batch lama Rp4.000 tidak diubah paksa custom/master baru');

  // Reopen piutang sesudah setor: snapshot kosong -> custom;
  // snapshot lama -> snapshot.
  const mk = (id, price, settled) => {
    db.prepare(`INSERT INTO voucher_batches
      (id,router_id,profile_name,price,qty_created,created_by_agent_id,
       settlement_status,settled_amount)
      VALUES (?,NULL,'1-Hari',?,3,1,'physical_settled',?)`)
      .run(id, price, settled);
    for (let i = 0; i < 3; i++) {
      db.prepare("INSERT INTO vouchers (batch_id,status) VALUES (?,'created')").run(id);
    }
  };
  mk(10, 0, 9000);    // 3 x custom 4500 - 9000 = 4500
  const r1 = reopenSettledBatchReceivable(db, 10);
  ok(r1.reopened && r1.unitPrice === 4500 &&
    r1.unitPriceSource === 'khusus' && r1.amountDue === 4500 &&
    /harga beli khusus/.test(r1.note),
    'reopen piutang snapshot kosong fallback custom berlabel jujur');
  mk(11, 4000, 9000); // 3 x snapshot 4000 - 9000 = 3000
  const r2 = reopenSettledBatchReceivable(db, 11);
  ok(r2.reopened && r2.unitPrice === 4000 &&
    r2.unitPriceSource === 'snapshot-batch' && r2.amountDue === 3000,
    'reopen piutang snapshot lama tetap harga snapshot');
}

/* 4. Kontrak tampilan/service (statis, tanpa live). */
{
  const svc = read('services/agentService.js');
  ok(!/sellPrice \* 0\.10/.test(svc) && !/Math\.max\(500, sellPrice/.test(svc),
    'agentService tidak lagi mengarang diskon 10%/lantai Rp500');
  ok(/master_price: Math\.max\(0, Number\(mp\.price/.test(svc) &&
    /buy_price_source: 'utama'/.test(svc) &&
    /buy_price_source: 'khusus'/.test(svc) &&
    /getSellerPhysicalUnitPrice/.test(svc),
    'daftar harga membawa master_price + sumber harga beli jelas');

  const view = read('views/admin/agents.ejs');
  ok(/function masterPriceOf\(p\)/.test(view) &&
    /p\.package_price/.test(view) &&
    !/p\.price !== null/.test(view),
    'kolom Harga Utama dari package/master, bukan harga custom');
  ok(/belum ada paket utama/.test(view) &&
    /Mengikuti Harga Utama \(belum ada harga khusus\)/.test(view),
    'master kosong jujur + label sumber harga beli tampil');
  ok(/document\.getElementById\('tu-amount'\)\.value = ''/.test(view) &&
    /document\.getElementById\('tu-note'\)\.value = ''/.test(view) &&
    /id="tu-balance"/.test(view),
    'modal topup bersih antar-seller + saldo seller tampil');
  ok(/pricesLoadedForAgentId = null/.test(view) &&
    /Number\(currentAgent\.id\) !== Number\(agentId\)/.test(view) &&
    /ap-confirm-money'\)\.checked = false/.test(view),
    'modal harga bersih antar-seller + respons lama tidak menimpa');
  ok(/if \(!priceRowChanged\(p, sellVal, buyVal, isActive\)\) return;/.test(view) &&
    /Tidak ada perubahan\. Baris Utama tetap mengikuti Harga Utama/.test(view),
    'Simpan Semua hanya mengirim baris yang diubah/ditetapkan');
}

console.log(`\n${n} tes lulus`);
