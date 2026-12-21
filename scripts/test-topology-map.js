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
  ok(/Titik Belok/.test(view)&&/Luruskan/.test(view)&&/Hapus Sambungan/.test(view)&&/draggable:true/.test(view),'titik belok geser/luruskan/hapus sambungan');
  ok(/Slack kabel/.test(view)&&/bukan OTDR fisik/.test(view)&&/Estimasi ODP→ONU/.test(view),'slack dan estimasi jarak tampil berlabel');
  ok(/router\.post\('\/api\/topology\/connect', requireAdminSession, restrictToAdmin/.test(routes),'edit topologi khusus Admin');
  ok(/Teknisi hanya melihat/.test(tech)&&!/api\/topology/.test(tech),'teknisi lihat topologi baca saja');
  const updater=read('services/gobesnetUpdateService.js');
  ok(updater.includes("'services/topologyService.js'")&&updater.includes("'scripts/test-topology-map.js'"),'file topologi permanen updater');
}

// Regresi audit live 113105: hitungan belum tersambung tidak kontradiksi.
{
  const t=topo.buildLinks({
    nodes:[{id:9,node_type:'olt',name:'OLT Tanpa Server',lat:-7.7,lng:108.5}],
    odps:[{id:1,name:'ODP-A',lat:-7.71,lng:108.51},{id:2,name:'ODP-B',lat:-7.72,lng:108.52}],
    aps:[{id:'secret:AP-X',secret_name:'AP-X',latitude:null,longitude:null,odp_id:null,ap_mode:'voucher',status:'online'},
         {id:5,secret_name:'AP-Y',latitude:-7.713,longitude:108.513,odp_id:null,ap_mode:'voucher',status:'online'}],
    customers:[{id:1,name:'Tanpa ODP GPS',status:'active',lat:-7.71,lng:108.51,odp_id:null},
               {id:2,name:'Tanpa ODP Tanpa GPS',status:'active',lat:null,lng:null,odp_id:null}]
  });
  ok(t.counts.odpUnconnected===2&&t.counts.apUnconnected===2&&t.counts.nodeUnconnected===1,'belum tersambung ODP/AP/OLT dihitung benar');
  ok(t.counts.infraUnconnected===5,'angka utama belum tersambung = ODP+AP+Server/OLT');
  ok(t.counts.customerUnconnected===2,'pelanggan belum ODP dihitung terpisah termasuk tanpa GPS');
  ok(typeof t.hasUndo==='boolean','status Undo tersedia untuk tombol disabled');
}

// Regresi UI audit 113105 di kedua peta.
{
  const ap=read('views/admin/ap_voucher.ejs'),map=read('views/admin/map.ejs'),routes=read('routes/adminPortal.js');
  ok(!/Array\.isArray\(v\)\?v:\[\]/.test(ap),'data topologi objek tidak lagi dibuang jadi array kosong (Kabel 0)');
  for(const [name,view] of [['AP',ap],['PPPoE',map]]){
    ok(/Tambah Server\/OLT/.test(view)&&/Sambungkan Kabel/.test(view)&&/Sambungkan Banyak ODP/.test(view)&&/Undo/.test(view)&&/Fokus Jalur/.test(view)&&/Layer Server\/OLT/.test(view)&&/Layer Kabel/.test(view)&&/topology-count/.test(view),'panel topologi sama di peta '+name);
    ok(/bulk-search/.test(view)&&/ODP tujuan dikecualikan/.test(view)&&/isParent/.test(view),'bulk cari ODP + tujuan tidak ikut centang '+name);
    ok(/Escape/.test(view)&&/Undo \(kosong\)/.test(view)&&/hasUndo/.test(view),'Escape tutup dialog + Undo disabled kosong '+name);
    ok(/infraUnconnected/.test(view)&&/odpUnconnected/.test(view)&&/apUnconnected/.test(view),'hitungan belum tersambung rincian '+name);
    ok(/initialMapView/.test(view)&&/Fit Peta/.test(view),'zoom awal klaster ODP + Fit Peta semua titik tampil '+name);
    ok(/autoPanPaddingTopLeft:\[24,220\]/.test(view)&&/leaflet-popup-close-button/.test(view),'popup tidak terpotong atas/tombol tutup '+name);
  }
  ok(/setMarkerVisible\(odpLayer/.test(ap)&&/keep\.has\('odp:'/.test(ap),'Fokus Jalur AP menyaring marker induk-anak');
  ok(/clearFocus\(\)/.test(map)&&/keep\.has\(l\.childType/.test(map),'Fokus Jalur PPPoE menyaring marker/garis induk-anak');
  ok(/syncLabelVisibility/.test(map)&&/map\.getZoom\(\) < 16/.test(map)&&/zIndexOffset: 1000/.test(map),'label PPPoE hanya zoom dekat, ODP prioritas klik');
  ok(/Aktif di Peta/.test(map)&&/tanpa GPS dari/.test(map)&&/Semua di Peta/.test(map),'hitungan Aktif/Semua dijelaskan tanpa GPS');
  ok(/Sedang online/.test(ap)&&/belum ada trafik terukur/.test(ap)&&/preset gobes\.net\.wifi\.id/.test(ap)&&/preset 200/.test(ap),'kartu AP online/traffic 0/SSID-VLAN jujur tidak kontradiksi');
  ok(/ap-unconnected/.test(ap)&&/is-unconnected/.test(ap)&&/topo-unconnected/.test(map),'tanda kuning belum tersambung marker/daftar');
  ok(/calc\(100vw - 16px\)/.test(ap)&&/max-width:430px/.test(ap)&&/max-width:430px/.test(map),'HP 360-430 toolbar/dialog/popup tidak meluber');
  ok(/secret:'\+i\.secretName/.test(routes)&&!/filter\(i=>i\.profileId\)/.test(routes),'AP tanpa profil tetap dihitung belum tersambung');
  ok(/gobes-map-state/.test(map)&&/gobes-ap-scroll/.test(ap),'reload simpan tidak reset tab/scroll');
}


// Peta besar + nama Peta Voucher + edit kabel mudah (Imam 2026-12-21).
{
  const ap=read('views/admin/ap_voucher.ejs'),map=read('views/admin/map.ejs');
  const menu=read('services/sidebarMenuService.js'),id=read('locales/id.json'),en=read('locales/en.json');
  ok(menu.includes("labelDefault: 'Peta Voucher'")&&menu.includes("href: '/admin/ap-voucher'"),'menu Peta Voucher URL lama tetap');
  ok(id.includes('"voucher_map": "Peta Voucher"')&&en.includes('"voucher_map": "Voucher Map"'),'locale Peta Voucher');
  ok(ap.includes('<title>Peta Voucher')&&ap.includes('<span>Peta Voucher</span>'),'judul halaman Peta Voucher');
  for(const [name,view,sel] of [['Voucher',ap,'#ap-map'],['PPPoE',map,'#map']]){
    ok(view.includes(sel+'{height:calc(100dvh')&&view.includes('min-height:640px'),'peta desktop dominan '+name);
    ok(/72dvh/.test(view)&&/min-height:480px/.test(view),'peta HP dominan '+name);
    ok(view.includes('btn-edit-cable')&&view.includes('Mode Edit Kabel')&&view.includes('cableEditMode'),'tombol Mode Edit Kabel '+name);
    ok(/weight:30,opacity:\.001/.test(view)&&view.includes('_isHit'),'area sentuh garis 30px '+name);
    ok(view.includes('Edit Jalur Kabel')&&view.includes('data-bend-link')&&view.includes('data-reconnect-link')&&view.includes('Ganti Sambungan')&&view.includes('data-straight-link')&&view.includes('data-disconnect-link')&&view.includes('data-undo-link'),'popup Edit Jalur lengkap '+name);
    ok(view.includes('bend-point')&&view.includes('iconSize:[40,40]'),'titik belok 40px bisa digeser '+name);
    ok(view.includes('data-add-server')&&view.includes('Tambah Server/OLT'),'petunjuk Server/OLT belum titik '+name);
    ok(view.includes('btn-toggle-map-list')&&view.includes('list-collapsed'),'daftar bisa dilipat '+name);
  }
  for(const [name,view] of [['Voucher',ap],['PPPoE',map]]){
    ok(view.includes('mapping-checklist')&&view.includes('Progres mapping')&&view.includes('Dampak putus ODP')&&view.includes('Saran ODP Terdekat')&&view.includes('btn-quick-search')&&view.includes('btn-print-topology'),'checklist/dampak/saran/cari/cetak '+name);
  }
  ok(ap.includes('Rx lemah')&&ap.includes('ODP penuh'),'peringatan Rx/ODP penuh Voucher');
  ok(ap.includes('data-mark-ap')&&ap.includes('Tandai AP'),'petunjuk AP belum ditandai tombol langsung');
}

// Regresi audit: root eksplisit, dedupe, olt_id basi, bend endpoint,
// connect tanpa path pertahankan belok, layer VLAN, JSON/onclick aman.
{
  const nodes=[
    {id:1,node_type:'server',name:'Server',lat:-7.7,lng:108.5,contents:'MikroTik PPPoE • MikroTik Voucher • Billing • ACS'},
    {id:2,node_type:'olt',name:'OLT Lepas',olt_id:9,lat:-7.701,lng:108.501}
  ];
  const odps=[
    {id:1,name:'ODP-OLT-Saja',lat:-7.71,lng:108.51,olt_id:9,parent_type:'',parent_id:null},
    {id:2,name:'ODP-Ke-OLT',lat:-7.711,lng:108.511,olt_id:9,parent_type:'node',parent_id:2,
     cable_path:'[[-7.701,108.501],[-7.705,108.505],[-7.705,108.505],[-7.711,108.511]]'}
  ];
  const aps=[{id:null,secret_name:'AP-SECRET',location_name:'AP Secret',latitude:-7.712,longitude:108.512,odp_id:null,status:'offline'}];
  const t=topo.buildLinks({nodes,odps,aps,customers:[]});
  ok(!t.links.some(l=>l.childType==='node'&&l.childId===2),'OLT tanpa parent tidak implisit ke Server');
  ok(t.unconnected.filter(x=>x.type==='node'&&x.id===2).length===1,'OLT lepas unconnected sekali');
  ok(!t.links.some(l=>l.childType==='odp'&&l.childId===1),'ODP olt_id saja bukan kabel tersambung');
  ok(t.unconnected.some(x=>x.type==='odp'&&x.id===1&&/kabel belum/.test(x.reason||'')),'alasan ODP olt_id jujur');
  const link2=t.links.find(l=>l.childType==='odp'&&l.childId===2);
  ok(link2&&link2.rootConnected&&!link2.serverConnected,'sampai OLT belum tentu sampai Server');
  ok(link2&&link2.bends.length===1,'bend endpoint + duplikat dibuang');
  ok(t.unconnected.filter(x=>x.type==='ap').length===1,'AP secret unconnected anti dobel');
  const ap=read('views/admin/ap_voucher.ejs'),map=read('views/admin/map.ejs');
  for(const [name,view] of [['Voucher',ap],['PPPoE',map]]){
    ok(view.includes("vlan===100")&&view.includes("vlan===200"),'layer VLAN 100/200 selaras '+name);
    ok(view.includes('descendantSet')&&view.includes('impactSet'),'bulk dampak union anti dobel '+name);
    ok(!view.includes('parent:{type,id},path:[]')&&!view.includes('parent:{type:type,id:id},path:[]'),'ganti sambungan tanpa path kosong '+name);
    ok(view.includes('bestI'),'bend insert segmen terdekat '+name);
  }
  ok(ap.includes("String(x.id)===String(id)"),'AP secret isUnconnected string');
  ok(ap.includes('!(topology.nodes||[]).length'),'side node Server/OLT tidak hilang');
  ok(map.includes('data-edit-odp')&&!map.includes("onclick='editOdp("),'onclick ODP aman');
  ok((map.match(/u003c/g)||[]).length>=4,'settings/customers/odps JSON escape');
  ok(map.includes('cableBendsInterior')&&map.includes('allPts.slice(1, -1)'),'editor kabel pelanggan interior saja');
  const svc=read('services/topologyService.js');
  ok(svc.indexOf('validateNode')>=0&&svc.includes('db.transaction'),'connect/node transaksi + validasi sebelum undo');
}

console.log(`SEMUA LULUS: ${checks} pemeriksaan peta topologi`);
