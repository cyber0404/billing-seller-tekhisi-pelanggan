'use strict';
/* Regresi peta PPPoE/Voucher web+APK:
 * strip ringkasan sempit, urutan nama, ODP penuh salah hitung,
 * badge/filter seller & ODP. Titik AP/OLT belum pasang = skip. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; };
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const ap = require('../services/apVoucherService');
const odpSvc = require('../services/odpService');

// --- Urutan nama + badge seller (murni, tanpa jaringan) ---
{
  const stamp = 'UJI' + Date.now();
  const summary = ap.classify({
    secrets: [
      { name: 'AP-10-' + stamp, service: 'pppoe' },
      { name: 'AP-2-' + stamp, service: 'pppoe' },
      { name: 'AP-1-' + stamp, service: 'pppoe' }
    ],
    active: [{ name: 'AP-10-' + stamp, service: 'pppoe' }, { name: 'AP-2-' + stamp, service: 'pppoe' }],
    customers: [],
    profiles: [
      // Seller sudah dilepas/dihapus: nama lama tidak boleh jadi badge.
      { secret_name: 'AP-2-' + stamp, location_name: 'AP 2', seller_agent_id: null,
        seller_name: 'Seller Lama', agent_name: null, agent_active: null },
      { secret_name: 'AP-10-' + stamp, location_name: 'AP 10', seller_agent_id: 7,
        seller_name: 'Nama Basi', agent_name: 'Seller Tujuh', agent_active: 0 }
    ],
    odps: [], interfaces: [], salesBySeller: new Map(), available: true
  });
  const names = summary.items.map(i => i.locationName || i.secretName);
  ok(names[0].startsWith('AP-1-'), 'AP offline tetap triase pertama');
  ok(names[1] === 'AP 2' && names[2] === 'AP 10',
    'urutan nama wajar dalam status sama: AP 2 sebelum AP 10, bukan AP 10 sebelum AP 2');
  const ap2 = summary.items.find(i => i.secretName === 'AP-2-' + stamp);
  const ap10 = summary.items.find(i => i.secretName === 'AP-10-' + stamp);
  ok(ap2.sellerName === null, 'seller dilepas: badge tidak menampilkan nama seller lama');
  ok(ap10.sellerName === 'Seller Tujuh' && ap10.sellerActive === false,
    'seller terpilih tampil nama agen terkini + tanda nonaktif tersedia');
  ok(odpSvc.compareName('ODP 2', 'ODP 10') < 0 && odpSvc.compareName('andi', 'Budi') < 0,
    'compareName numeric + kapital tidak memisah urutan');
}

// --- ODP penuh: port fisik dihitung sekali ---
{
  const db = require('../config/database');
  require('../services/topologyService').ensureTables();
  ap.ensureTables();
  const stamp = Date.now();
  const insOdp = db.prepare('INSERT INTO odps(name,lat,lng,port_capacity) VALUES(?,?,?,?)');
  // Sengaja 10 dimasukkan sebelum 2 untuk membuktikan urutan daftar.
  const odp10 = Number(insOdp.run('ODP-UJI-' + stamp + '-10', '-7.71', '108.51', 16).lastInsertRowid);
  const parent = Number(insOdp.run('ODP-UJI-' + stamp + '-2', '-7.71', '108.51', 2).lastInsertRowid);
  const child = Number(insOdp.run('ODP-UJI-' + stamp + '-anak', '-7.711', '108.511', 16).lastInsertRowid);
  let custId = null;
  try {
    db.prepare("UPDATE odps SET parent_type='odp',parent_id=? WHERE id=?").run(parent, child);
    custId = Number(db.prepare(
      'INSERT INTO customers(name,pppoe_username,odp_id) VALUES(?,?,?)')
      .run('Pelanggan Uji ' + stamp, 'AP-BASI-' + stamp, parent).lastInsertRowid);
    const insAp = db.prepare(`INSERT INTO ap_voucher_profiles(router_key,secret_name,odp_id)
      VALUES(?,?,?)`);
    // Profil AP basi: secret kini pelanggan tagihan di ODP yang sama.
    insAp.run('uji-r1-' + stamp, 'AP-BASI-' + stamp, parent);
    // AP asli + profil dobel router_key berganti = tetap satu port.
    insAp.run('uji-r1-' + stamp, 'AP-ASLI-' + stamp, parent);
    insAp.run('uji-r2-' + stamp, 'ap-asli-' + stamp, parent);

    const usage = odpSvc.getOdpById(parent);
    ok(usage.customer_count === 1, 'ODP penuh: pelanggan dihitung 1');
    ok(usage.ap_count === 1,
      'ODP penuh: profil AP basi pelanggan + profil dobel tidak menggandakan port AP');
    ok(usage.child_odp_count === 1, 'ODP penuh: ODP anak cascade memakai 1 port induk');
    ok(usage.used_count === 3 && usage.port_capacity === 2 && usage.remaining_ports === 0,
      'ODP penuh: used=pelanggan+AP+ODP anak, sisa 0 (penuh jujur)');
    const portUsage = odpSvc.getOdpPortUsage(parent);
    ok(portUsage.childOdpCount === 1 && portUsage.usedCount === 3,
      'getOdpPortUsage selaras dengan daftar ODP');
    const mine = odpSvc.getAllOdps()
      .filter(o => o.name.startsWith('ODP-UJI-' + stamp + '-')).map(o => o.name);
    ok(mine[0].endsWith('-2') && mine[1].endsWith('-10'),
      'daftar ODP urutan nama wajar: -2 sebelum -10');
  } finally {
    try { db.prepare('DELETE FROM ap_voucher_profiles WHERE secret_name LIKE ?')
      .run('%' + stamp); } catch (_) {}
    if (custId) { try { db.prepare('DELETE FROM customers WHERE id=?').run(custId); } catch (_) {} }
    try { db.prepare('DELETE FROM odps WHERE id IN (?,?,?)').run(child, parent, odp10); } catch (_) {}
  }
}

// --- Strip, filter, badge, APK (statis + kompilasi EJS) ---
{
  const map = read('views/admin/map.ejs');
  const voucher = read('views/admin/ap_voucher.ejs');
  const bridge = read('views/admin/partials/app_map_bridge.ejs');
  const customerApi = read('routes/customerAPI.js');
  const adminPortal = read('routes/adminPortal.js');

  for (const [name, view] of [['PPPoE', map], ['Voucher', voucher]]) {
    ok(view.includes('grid-template-columns:repeat(6,1fr)') &&
       view.includes('nth-child(4)') && view.includes('nth-child(5)') &&
       view.includes('grid-column:span 3'),
      'strip ringkasan 3+2 tidak sempit di HP ' + name);
    ok(view.includes('sellerActive') && view.includes('(nonaktif)'),
      'badge seller nonaktif ditandai ' + name);
    ok(view.includes('ODP PENUH') && view.includes('Hampir penuh'),
      'badge ODP penuh/hampir tampil ' + name);
    ok(view.includes("numeric:true") && view.includes("'id-ID'"),
      'urutan nama numeric id-ID ' + name);
  }
  ok(bridge.includes('grid-template-columns:repeat(6,1fr)!important') &&
     bridge.includes('grid-column:span 3'),
    'strip ringkasan APK (bridge) sama 3+2');
  ok(voucher.includes('@media(min-width:1100px){.ap-map-layout{grid-template-columns:minmax(0,1fr) 340px}}'),
    'strip daftar samping Voucher dilebarkan di layar lebar');
  ok(!map.includes('o.capacity&&o.used>=o.capacity') &&
     map.includes('o.port_capacity??o.capacity') &&
     map.includes('o.used_count??o.used'),
    'PPPoE ODP penuh membaca used_count/port_capacity, bukan field Voucher kosong');
  ok(map.includes('<th>Port</th>') && map.includes('child_odp_count'),
    'tabel ODP PPPoE menampilkan port + rincian pelanggan/AP/ODP anak');
  ok(voucher.includes('data-odp-state=') && voucher.includes('card.dataset.odpState === f') &&
     voucher.includes('el.dataset.odpState===f') && voucher.includes('b.dataset.odpState='),
    'filter ODP penuh/hampir cocok di kartu AP dan daftar samping');
  ok(voucher.includes("b.dataset.status=kind==='odp'?b.dataset.odpState:(data.status||'')"),
    'status online/offline AP di daftar samping tidak ditimpa state ODP penuh');
  ok(voucher.includes("f==='unconfigured'&&el.dataset.kind==='ap'"),
    'filter Belum diatur juga menyaring daftar samping');
  ok(customerApi.includes('seller: i.sellerName, sellerActive: i.sellerActive'),
    'APK Peta PPPoE meneruskan seller (tidak selalu "belum dipilih")');
  ok(adminPortal.includes('sellerActive:i.sellerActive'),
    'web Peta PPPoE meneruskan sellerActive');

  const ejs = require('ejs');
  for (const f of ['views/admin/map.ejs', 'views/admin/ap_voucher.ejs',
                   'views/admin/partials/app_map_bridge.ejs']) {
    ejs.compile(read(f), { filename: path.join(root, f) });
    checks++;
  }
  ok(true, 'EJS kedua peta + bridge APK terkompilasi');
}

console.log('SEMUA LULUS: ' + checks + ' pemeriksaan strip/urutan/ODP penuh/seller peta');
