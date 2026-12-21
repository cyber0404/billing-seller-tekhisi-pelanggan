'use strict';
/* Topologi Server-MikroTik-OLT-ODP-AP/pelanggan + estimasi jarak kabel. */
const assert=require('assert'),fs=require('fs'),path=require('path');
const topo=require('../services/topologyService');
const db=require('../config/database');
let checks=0;const ok=(c,m)=>{assert(c,m);checks++;};
const root=path.join(__dirname,'..');const read=f=>fs.readFileSync(path.join(root,f),'utf8');

// Estimasi jarak: normal, slack, negatif, kosong, selisih besar.
{
  const e=topo.estimateCableDistance({totalOltOnuM:3000,trunkOltOdpM:2000,mapOdpOnuM:900,slackPercent:10,slackMeters:20});
  ok(e.estimateOdpOnuM===1000&&e.estimateWithSlackM===1120,'estimasi ODP-ONU + slack persen/meter');
  ok(/bukan OTDR/.test(e.label),'estimasi diberi label bukan OTDR fisik');
  const neg=topo.estimateCableDistance({totalOltOnuM:1000,trunkOltOdpM:1500,mapOdpOnuM:300});
  ok(neg.estimateOdpOnuM===null&&neg.warning&&/lebih besar/.test(neg.warningReason),'jarak negatif tidak tampil, diberi peringatan');
  const empty=topo.estimateCableDistance({});
  ok(empty.estimateOdpOnuM===null&&/belum lengkap/.test(empty.warningReason),'data jarak kosong jujur belum lengkap');
  const big=topo.estimateCableDistance({totalOltOnuM:3000,trunkOltOdpM:1000,mapOdpOnuM:500,slackPercent:0,slackMeters:0});
  ok(big.warning&&big.differenceM===1500,'selisih besar garis peta ditandai cek jalur');
  const matched=topo.matchOnuDistances([{id:1,mac_address:'AA:BB:CC:DD:EE:FF'}],
    [{mac:'aa:bb:cc:dd:ee:ff',distance_m:2500}]);
  ok(matched[0].onu_distance_m===2500,'jarak ONU OLT cocok lewat MAC');
}

// Mock 38 ODP: server->OLT->ODP, ODP->ODP, AP campuran, pelanggan.
{
  const nodes=[
    {id:1,node_type:'server',name:'Server Gobes Net',lat:-7.700,lng:108.500,contents:'MikroTik PPPoE • MikroTik Voucher • Billing • ACS'},
    {id:2,node_type:'olt',name:'OLT 1',olt_id:1,parent_node_id:1,lat:-7.701,lng:108.501,cable_path:'[[-7.7005,108.5005]]'}
  ];
  const odps=Array.from({length:38},(_,i)=>({id:i+1,name:'ODP-'+(i+1),olt_name:'OLT 1',pon_port:'PON '+(1+i%4),
    lat:-7.71-i*0.001,lng:108.51+i*0.001,olt_id:i<2?1:null,parent_type:i===0?'node':(i===1?'odp':''),parent_id:i===0?2:(i===1?1:null),
    cable_length_m:i===0?2000:null,cable_path:i===0?'[[-7.705,108.505]]':''}));
  const aps=[{id:10,location_name:'AP Campuran',secret_name:'AP-X',latitude:-7.712,longitude:108.512,odp_id:1,ap_mode:'mixed',status:'online',onu_distance_m:3000}];
  const customers=[{id:20,name:'Pelanggan ONU',status:'active',lat:-7.713,lng:108.513,odp_id:1,onu_distance_m:2800}];
  const t=topo.buildLinks({nodes,odps,aps,customers,slackPercent:10,slackMeters:20});
  ok(t.links.some(l=>l.childType==='node'&&l.parentName==='Server Gobes Net'),'garis Server ke OLT');
  ok(t.links.some(l=>l.childType==='odp'&&l.childId===1&&l.trunkOltOdpM===2000),'trunk OLT-ODP manual menang atas polyline');
  ok(t.links.some(l=>l.childType==='odp'&&l.childId===2&&l.parentType==='odp'),'garis ODP ke ODP');
  const ap=t.links.find(l=>l.childType==='ap');
  ok(ap&&ap.vlans.join(',')==='100,200','AP campuran dua layer VLAN100/200');
  ok(ap.cableEstimate.estimateOdpOnuM===1000&&ap.cableEstimate.estimateWithSlackM===1120,'estimasi AP dari total ONU dikurangi trunk');
  const cust=t.links.find(l=>l.childType==='customer');
  ok(cust&&cust.vlans.join(',')==='100'&&cust.cableEstimate.estimateOdpOnuM===800,'pelanggan PPPoE VLAN100 + estimasi ONU');
  ok(t.counts.odpUnconnected===36,'38 ODP mock, belum tersambung ditandai jujur');
}

// DB sementara: node, connect mudah, anti-loop/diri, bulk, path, undo.
{
  topo.ensureTables();
  const stamp=Date.now();
  const server=topo.saveNode({nodeType:'server',name:'Server Uji '+stamp,lat:-7.7,lng:108.5});
  ok(/MikroTik PPPoE/.test(server.contents),'node Server isi MikroTik/Billing/ACS');
  const olt=topo.saveNode({nodeType:'olt',name:'OLT Uji '+stamp,parentNodeId:server.id,lat:-7.701,lng:108.501});
  const ins=db.prepare('INSERT INTO odps(name,lat,lng,port_capacity) VALUES(?,?,?,16)');
  const o1=Number(ins.run('ODP-TOPO-A-'+stamp,'-7.71','108.51').lastInsertRowid);
  const o2=Number(ins.run('ODP-TOPO-B-'+stamp,'-7.72','108.52').lastInsertRowid);
  topo.connect({type:'odp',id:o1},{type:'node',id:olt.id},[[-7.705,108.505]]);
  topo.connect({type:'odp',id:o2},{type:'odp',id:o1},[]);
  ok(db.prepare('SELECT parent_type FROM odps WHERE id=?').get(o2).parent_type==='odp','sambung ODP ke ODP tersimpan');
  assert.throws(()=>topo.connect({type:'odp',id:o1},{type:'odp',id:o1}),/dirinya sendiri/);checks++;
  assert.throws(()=>topo.connect({type:'odp',id:o1},{type:'odp',id:o2}),/lingkaran/);checks++;
  topo.setPath({type:'odp',id:o2},[[-7.715,108.515]]);
  ok(topo.parsePath(db.prepare('SELECT cable_path FROM odps WHERE id=?').get(o2).cable_path).length===1,'titik belok tersimpan');
  topo.setPath({type:'odp',id:o2},[]);
  ok(db.prepare('SELECT cable_path FROM odps WHERE id=?').get(o2).cable_path==='','luruskan kabel menghapus titik belok');
  const n=topo.bulkConnectOdp([o1,o2],{type:'node',id:olt.id});
  ok(n===2,'bulk sambungkan banyak ODP ke OLT sama');
  topo.undoLast();
  ok(db.prepare('SELECT parent_type FROM odps WHERE id=?').get(o2).parent_type==='odp','undo terakhir mengembalikan sambungan sebelumnya');
  topo.connect({type:'odp',id:o2},null,[]);
  ok(!db.prepare('SELECT parent_type FROM odps WHERE id=?').get(o2).parent_type,'hapus sambungan ODP');
  db.prepare('DELETE FROM odps WHERE id IN (?,?)').run(o1,o2);
  topo.deleteNode(olt.id);topo.deleteNode(server.id);
}

// UI/API/role.
{
  const view=read('views/admin/ap_voucher.ejs'),routes=read('routes/adminPortal.js'),tech=read('views/tech/map.ejs');
  ok(/Tambah Server\/OLT/.test(view)&&/Sambungkan Kabel/.test(view)&&/Sambungkan Banyak ODP/.test(view)&&/Undo Terakhir/.test(view),'tombol edit jalur mudah tampil');
  ok(/VLAN 100 PPPoE/.test(view)&&/VLAN 200 Voucher/.test(view)&&/Fokus Jalur/.test(view)&&/Animasi Aliran/.test(view)&&/topology-summary/.test(view)&&/belum tersambung/.test(view),'legenda VLAN dan tanda belum tersambung');
  ok(/Tambah Titik Belok/.test(view)&&/Luruskan/.test(view)&&/Hapus Sambungan/.test(view)&&/draggable:true/.test(view),'titik belok geser/luruskan/hapus sambungan');
  ok(/Slack kabel/.test(view)&&/bukan OTDR fisik/.test(view)&&/Estimasi ODP→ONU/.test(view),'slack dan estimasi jarak tampil berlabel');
  ok(/router\.post\('\/api\/topology\/connect', requireAdminSession, restrictToAdmin/.test(routes),'edit topologi khusus Admin');
  ok(/Teknisi hanya melihat/.test(tech)&&!/api\/topology/.test(tech),'teknisi lihat topologi baca saja');
  const updater=read('services/gobesnetUpdateService.js');
  ok(updater.includes("'services/topologyService.js'")&&updater.includes("'scripts/test-topology-map.js'"),'file topologi permanen updater');
}
console.log(`SEMUA LULUS: ${checks} pemeriksaan peta topologi`);
