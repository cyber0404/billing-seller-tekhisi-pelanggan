'use strict';
/* Audit tuntas sebelum upload (Imam 1 Jan 20.49): SEMUA seller
   terdaftar wajib terbaca dari report Mikhmon DAN penjualan
   Billing voucher baru, semua format comment yang pernah ada,
   briefing pagi kemarin/malam hari ini tidak nol palsu. */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const vs = require('../utils/voucherSourceSummary');
let n = 0;
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };

const SELLERS = [
  [3,'EKA','EKA'],[4,'polengwelah','POLENG'],[5,'WarkopOi','SUHEM'],
  [6,'CMKS','UBE'],[7,'@mumu','MUMU'],[9,'ADHAR','ADHAR'],
  [10,'Kecon87','ENCON'],[11,'ramli','RAMLI'],[12,'vivin','VIVIAN'],
  [13,'sech','SECH'],[14,'evi','EVI'],[15,'lani','LANI'],
  [16,'rian','RIAN'],[17,'rojak','ROJAK'],[18,'sellertest','sellertest']
];
const nowJkt = new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Jakarta'}));
const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const today = fmt(nowJkt);
const yDate = new Date(nowJkt); yDate.setDate(yDate.getDate()-1);
const yesterday = fmt(yDate);
const MON = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const scriptDate = (iso) => `${MON[Number(iso.slice(5,7))-1]}/${iso.slice(8,10)}/${iso.slice(0,4)}`;
const stampMDY = (iso) => `${iso.slice(5,7)}.${iso.slice(8,10)}.${iso.slice(2,4)}`;
const stampDMY = (iso) => `${iso.slice(8,10)}.${iso.slice(5,7)}.${iso.slice(2,4)}`;

function freshDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT, balance INTEGER);
    CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY, agent_id INTEGER,
      type TEXT, router_id INTEGER, profile_name TEXT, voucher_code TEXT,
      amount_sell INTEGER, created_at TEXT, note TEXT);
    CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
      profile_name TEXT, price INTEGER, status TEXT, paid_at TEXT,
      fulfilled_at TEXT, created_at TEXT, voucher_code TEXT, voucher_comment TEXT);
    CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, created_by TEXT,
      created_by_agent_id INTEGER, prefix TEXT, profile_name TEXT, router_id INTEGER);
    CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER, code TEXT,
      comment TEXT, profile_name TEXT, router_id INTEGER);
    CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, prefix TEXT,
      profile_name TEXT, is_active INTEGER, router_id INTEGER);`);
  const ins = raw.prepare('INSERT INTO agents VALUES (?,?,?,?)');
  SELLERS.forEach(([id,u,name],i) => ins.run(id,u,name,1000*(i+1)));
  return raw;
}
const script = (iso,time,user,price,profile,comment,owner) => ({
  name:`${scriptDate(iso)}-|-${time}-|-${user}-|-${price}-|-10.0.0.2-|-AA:BB-|-7d-|-${profile}-|-${comment}`,
  owner: owner || `${MON[Number(iso.slice(5,7))-1]}${iso.slice(0,4)}`,
  comment:'mikhmon' });

// ── Matriks semua seller: Mikhmon batch + Billing sale + UTIL ──
{
  const raw = freshDb(); const db = { prepare:(s)=>raw.prepare(s) };
  const tx = raw.prepare('INSERT INTO agent_transactions VALUES (?,?,?,?,?,?,?,?,?)');
  const rows = []; let txId = 1;
  SELLERS.forEach(([id,username,name],i) => {
    const t = (s) => `0${Math.floor(i/6)}:${String((i%6)*10+s).padStart(2,'0')}:00`;
    // Billing voucher baru: penjualan tercatat + aktivasi comment satuan
    tx.run(txId++, id, 'voucher_sale', 9, '7-Hari', `bill${id}`, 18000, `${today} 08:00:00`, '');
    rows.push(script(today, t(1), `bill${id}`, 18000, '7-Hari', `vc-${name}-${stampDMY(today)}`));
    // Mikhmon fisik batch print
    rows.push(script(today, t(2), `fisik${id}`, 5000, '1-Hari', `vc-${330+id}-${stampMDY(today)}-${name} 1d`));
    // Mikhmon generate tanpa tanggal (UTIL)
    rows.push(script(today, t(3), `util${id}`, 45000, '30-Hari', `vc-${name}-UTIL`));
    // Username seller di comment bertanggal (WarkopOi, vivin, @mumu...)
    rows.push(script(today, t(4), `user${id}`, 2500, '7-Jam', `vc-${username}-${stampDMY(today)} 7h`));
    // Kemarin: Mikhmon fisik (briefing pagi)
    rows.push(script(yesterday, t(5), `kemarin${id}`, 5000, '1-Hari', `vc-${400+id}-${stampMDY(yesterday)}-${name} 1d`));
  });
  const om = vs.mergeVoucherOmzet(db, [{routerId:9,ok:true,rows}], {routerId:9});
  eq(om.reportAvailable, true, 'matriks report terbaca');
  eq(om.unmatched.today.length, 0, 'matriks hari ini tidak ada unmatched');
  eq(om.unmatched.yesterday.length, 0, 'matriks kemarin tidak ada unmatched');
  for (const [id,,name] of SELLERS) {
    const r = om.bySeller.today.find(x=>Number(x.agentId)===id);
    ok(r, `${name} ada baris bySeller hari ini`);
    eq(r.count, 4, `${name} penjualan gabungan hari ini 4 (Billing+batch+UTIL+username)`);
    eq(r.amount, 18000+5000+45000+2500, `${name} omzet gabungan hari ini`);
    eq(r.loginCount, 4, `${name} sudah login hari ini 4`);
    eq(r.recordedCount, 1, `${name} tercatat Billing 1 anti-dobel`);
    const y = om.bySeller.yesterday.find(x=>Number(x.agentId)===id);
    eq(y && y.count, 1, `${name} penjualan kemarin 1 (briefing pagi)`);
  }
  eq(om.attribution.today.residual, 0, 'matriks residual hari ini 0');
  eq(om.today.count, SELLERS.length*4, 'matriks total hari ini semua seller');
}

// ── Format comment lain yang pernah ada / mungkin Mikhmon ──
{
  const raw = freshDb(); const db = { prepare:(s)=>raw.prepare(s) };
  const cases = [
    // [comment, sellerId|null, label]
    [`vc-330-${stampMDY(today)}-Adhar 7-Jam [233]`, 9, 'label filter Mikhmon [qty]'],
    [`vc-batch-${stampMDY(today)}-MUMU 4w`, 7, 'vc-batch-tanggal-seller'],
    [`vc-batch-MUMU-${stampMDY(today)}`, 7, 'vc-batch-seller-tanggal'],
    [`vc-MUMU-UTIL-${stampDMY(today)}`, 7, 'suffix UTIL + tanggal'],
    [`vc-331-${stampMDY(today)}-MUMU-UTIL 4w`, 7, 'batch seller-UTIL'],
    [`vc-MUMU UTIL`, 7, 'seller spasi suffix'],
    [`vc_MUMU_UTIL`, 7, 'underscore vc_'],
    [`MUMU`, 7, 'comment nama seller polos'],
    [`Mumu 4w`, 7, 'nama seller + durasi polos'],
    [`vc-MUMU`, 7, 'vc-seller polos terdaftar'],
    [`vc-@mumu-${stampDMY(today)}`, 7, 'username @mumu'],
    [`vc-vivin-${stampDMY(today)}`, 12, 'username vivin = VIVIAN'],
    [`vc-WarkopOi-UTIL`, 5, 'username WarkopOi UTIL = SUHEM'],
    [`vc-CMKS-${stampDMY(today)}`, 6, 'username CMKS = UBE'],
    [`vc-Kecon87-UTIL`, 10, 'username Kecon87 = ENCON'],
    [`vc-polengwelah-${stampDMY(today)}`, 4, 'username polengwelah = POLENG'],
    [`vc-ASING-UTIL`, null, 'asing tetap unmatched'],
    [`vc-Cyber 7h`, null, 'vc-Cyber bukan seller'],
    [`vc-online-${stampDMY(today)}`, null, 'publik bukan seller'],
    [`vc-admin-${stampDMY(today)}`, null, 'admin bukan seller'],
    [`vc-0-${stampMDY(today)}-AI 1d`, null, 'AI bukan seller'],
    [`vc-recovery-12`, null, 'recovery bukan seller'],
  ];
  const rows = cases.map(([comment],i) =>
    script(today, `12:${String(i).padStart(2,'0')}:00`, `fmt${i}`, 5000, '1-Hari', comment));
  const om = vs.mergeVoucherOmzet(db, [{routerId:9,ok:true,rows}], {routerId:9});
  cases.forEach(([comment,sellerId,label],i) => {
    if (sellerId) {
      const r = om.bySeller.today.find(x=>Number(x.agentId)===sellerId);
      ok(r && r.loginCount >= 1, `format ${label} -> seller ${sellerId}`);
    }
  });
  const mumu = om.bySeller.today.find(x=>Number(x.agentId)===7);
  eq(mumu.loginCount, 10, 'semua format MUMU masuk MUMU (10)');
  eq(om.unmatched.today.reduce((a,g)=>a+g.count,0), 1,
    'hanya ASING unmatched, publik/admin/AI/recovery/Cyber bukan unmatched seller');
}

// ── Penjualan Billing: type legacy, router null, reversal ──
{
  const raw = freshDb(); const db = { prepare:(s)=>raw.prepare(s) };
  const tx = raw.prepare('INSERT INTO agent_transactions VALUES (?,?,?,?,?,?,?,?,?)');
  tx.run(1,7,'Voucher Sale',null,'7-Hari','legacy1',18000,`${today} 08:00:00`,'');
  tx.run(2,7,'voucher-sale',9,'7-Hari','legacy2',18000,`${today} 08:05:00`,'');
  tx.run(3,7,'voucher_sale',9,'7-Hari','rev1',18000,`${today} 08:10:00`,'');
  tx.run(4,7,'voucher_sale_reversal',9,'7-Hari','rev1',18000,`${today} 09:00:00`,'[reversal-tx:3]');
  const rows = [
    script(today,'08:01:00','legacy1',18000,'7-Hari',`vc-MUMU-${stampDMY(today)}`),
    script(today,'08:06:00','legacy2',18000,'7-Hari',`vc-MUMU-${stampDMY(today)}`),
  ];
  const om = vs.mergeVoucherOmzet(db, [{routerId:9,ok:true,rows}], {routerId:9});
  const mumu = om.bySeller.today.find(x=>Number(x.agentId)===7);
  eq(mumu.recordedCount, 2, 'type legacy + reversal bersih tercatat 2');
  eq(mumu.count, 2, 'aktivasi legacy anti-dobel, total 2 bukan dobel/nol');
  eq(mumu.loginCount, 2, 'login legacy 2');
}

// ── Report kosong vs gagal vs baris rusak vs duplikat ──
{
  const raw = freshDb(); const db = { prepare:(s)=>raw.prepare(s) };
  const kosong = vs.mergeVoucherOmzet(db,[{routerId:9,ok:true,rows:[]}],{routerId:9});
  eq(kosong.reportAvailable,true,'report kosong terbaca');
  eq(kosong.unparsedActivations||0,0,'report kosong tidak ada baris rusak');
  const gagal = vs.mergeVoucherOmzet(db,[{routerId:9,ok:false,rows:null,error:'x'}],{routerId:9});
  eq(gagal.reportAvailable,false,'report gagal belum terbaca');
  eq(gagal.bySeller,null,'report gagal bySeller null');
  const rusak = vs.mergeVoucherOmzet(db,[{routerId:9,ok:true,rows:[
    {name:'rusak-tanpa-format',owner:'jan2027',comment:'mikhmon'},
    script(today,'10:00:00','ok1',5000,'1-Hari','vc-MUMU-UTIL')
  ]}],{routerId:9});
  eq(rusak.unparsedActivations,1,'baris report rusak dihitung, tidak hilang diam-diam');
  eq(rusak.partial,true,'baris rusak = sebagian, bukan lengkap palsu');
  // Duplikat script persis (id beda, isi sama) vs aktivasi beda detik sama
  const dup = vs.mergeVoucherOmzet(db,[{routerId:9,ok:true,rows:[
    script(today,'10:00:00','sama1',5000,'1-Hari','vc-MUMU-UTIL'),
    script(today,'10:00:00','sama1',5000,'1-Hari','vc-MUMU-UTIL'),
    script(today,'10:00:00','sama1',18000,'7-Hari',`vc-ADHAR-${stampDMY(today)}`)
  ]}],{routerId:9});
  eq(dup.today.count,2,'duplikat persis 1x, aktivasi beda profil/comment detik sama tetap masuk');
}

// ── Briefing semua seller pagi/malam + unmatched jujur ──
{
  const raw = freshDb(); const db = { prepare:(s)=>raw.prepare(s) };
  const tx = raw.prepare('INSERT INTO agent_transactions VALUES (?,?,?,?,?,?,?,?,?)');
  const rows = [];
  SELLERS.forEach(([id,,name],i) => {
    tx.run(100+i,id,'voucher_sale',9,'7-Hari',`bb${id}`,18000,`${today} 08:00:00`,'');
    tx.run(200+i,id,'voucher_sale',9,'7-Hari',`by${id}`,18000,`${yesterday} 08:00:00`,'');
    rows.push(script(today,`13:${String(i).padStart(2,'0')}:00`,`bb${id}`,18000,'7-Hari',`vc-${name}-${stampDMY(today)}`));
    rows.push(script(today,`14:${String(i).padStart(2,'0')}:00`,`bm${id}`,5000,'1-Hari',`vc-${name}-UTIL`));
    rows.push(script(yesterday,`13:${String(i).padStart(2,'0')}:00`,`by${id}`,18000,'7-Hari',`vc-${name}-${stampDMY(yesterday)}`));
    rows.push(script(yesterday,`14:${String(i).padStart(2,'0')}:00`,`ym${id}`,5000,'1-Hari',`vc-${name}-UTIL`));
  });
  const om = vs.mergeVoucherOmzet(db,[{routerId:9,ok:true,rows}],{routerId:9});
  const b = require('../services/morningBriefingService');
  const metrics = { vouchers:{ reportAvailable:true, bySeller:om.bySeller,
    unmatched:om.unmatched, unparsedActivations:om.unparsedActivations||0 } };
  // sellerBriefingData asli membaca db live; pakai merge internal
  // dengan base dari querySellerBriefingData fixture.
  const q = b._internals.querySellerBriefingData;
  ok(typeof q === 'function', 'querySellerBriefingData ter-ekspos untuk tes');
  for (const [id,,name] of SELLERS) {
    const base = q(db,id,today);
    const merged = b._internals.mergeSellerBriefingData(base,metrics,id,today);
    eq(merged.todayCount,2,`${name} briefing malam penjualan hari ini 2`);
    eq(merged.yesterdayCount,2,`${name} briefing pagi penjualan kemarin 2`);
    eq(merged.balance,1000*(SELLERS.findIndex(s=>s[0]===id)+1),`${name} saldo briefing benar`);
  }
  // Unmatched ada: briefing tidak boleh klaim lengkap diam-diam
  const omU = vs.mergeVoucherOmzet(db,[{routerId:9,ok:true,rows:[
    script(today,'15:00:00','asingx',5000,'1-Hari','vc-ASING-UTIL')]}],{routerId:9});
  const mergedU = b._internals.mergeSellerBriefingData(
    q(db,7,today),{vouchers:{reportAvailable:true,bySeller:omU.bySeller,
      unmatched:omU.unmatched,unparsedActivations:0}},7,today);
  eq(mergedU.todayUnmatched,1,'unmatched hari ini terbawa ke data briefing');
  ok(mergedU.todayCount >= 1, 'penjualan Billing MUMU tetap tampil walau ada unmatched');
}

console.log(`audit report seller semua ${n}/${n} lulus`);
