'use strict';
/**
 * Topologi peta GobesNet: Server/MikroTik/OLT -> ODP -> AP/Pelanggan.
 * Satu master ODP dipakai Peta PPPoE dan AP Voucher. Yang beda hanya
 * VLAN/fungsi: VLAN 100 PPPoE, VLAN 200 Voucher.
 */
const db = require('../config/database');
let ready = false;
const SERVER_CONTENTS='MikroTik PPPoE • MikroTik Voucher • Billing • ACS';

function tableExists(name){try{return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}catch(_){return false;}}
function cols(table){try{return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r=>r.name));}catch(_){return new Set();}}
function addCol(table,col,sql){if(tableExists(table)&&!cols(table).has(col))db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${sql}`);}
function ensureTables(){
  if(ready)return true;
  db.exec(`
    CREATE TABLE IF NOT EXISTS topology_nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_type TEXT NOT NULL CHECK(node_type IN ('server','olt')),
      name TEXT NOT NULL,
      olt_id INTEGER REFERENCES olts(id) ON DELETE SET NULL,
      parent_node_id INTEGER REFERENCES topology_nodes(id) ON DELETE SET NULL,
      lat REAL, lng REAL,
      contents TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      cable_path TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE TABLE IF NOT EXISTS topology_undo (
      id INTEGER PRIMARY KEY CHECK(id=1),
      label TEXT DEFAULT '',
      payload TEXT NOT NULL,
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
  `);
  // Relasi induk + titik belok. Migrasi aman, data lama tidak dihapus.
  addCol('odps','parent_type',"TEXT DEFAULT ''"); // node|odc|odp|''
  addCol('odps','node_kind',"TEXT DEFAULT 'odp'"); // odp lama tetap odp; odc = distribusi OLT->ODC->ODP
  addCol('odps','parent_id','INTEGER');
  addCol('odps','cable_path',"TEXT DEFAULT ''");
  addCol('odps','cable_length_m','REAL'); // jarak kabel segmen induk->ODP isi manual, kosong=hitung polyline
  if(tableExists('ap_voucher_profiles')){addCol('ap_voucher_profiles','cable_path',"TEXT DEFAULT ''");addCol('ap_voucher_profiles','onu_distance_m','REAL');}
  addCol('customers','cable_path','TEXT');
  addCol('customers','onu_distance_m','REAL');
  addCol('olts','lat','REAL'); addCol('olts','lng','REAL');
  ready=true; return true;
}
function coord(lat,lng){
  if(lat===null||lat===undefined||lng===null||lng===undefined||String(lat).trim()===''||String(lng).trim()==='')return null;
  lat=Number(lat);lng=Number(lng);
  if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180||(lat===0&&lng===0))return null;
  return [lat,lng];
}
function parsePath(raw){
  if(!raw)return [];
  try{
    const v=typeof raw==='string'?JSON.parse(raw):raw;
    if(!Array.isArray(v))return [];
    return v.map(p=>Array.isArray(p)?coord(p[0],p[1]):coord(p&&p.lat,p&&p.lng)).filter(Boolean).slice(0,200);
  }catch(_){return [];}
}
function cleanPath(raw){
  const pts=parsePath(raw);
  if(raw!==undefined&&raw!==null&&raw!==''&&!(Array.isArray(raw)&&raw.length===0)&&!pts.length&&String(raw).trim()!=='[]')throw new Error('Titik belok kabel tidak valid.');
  return pts.length?JSON.stringify(pts):'';
}
function distanceMeters(points){
  let total=0;const rad=x=>x*Math.PI/180;
  for(let i=1;i<points.length;i++){
    const [a,b]=points[i-1],[c,d]=points[i],dLat=rad(c-a),dLng=rad(d-b);
    const h=Math.sin(dLat/2)**2+Math.cos(rad(a))*Math.cos(rad(c))*Math.sin(dLng/2)**2;
    total+=6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
  }
  return Math.round(total);
}
function snapshot(){
  ensureTables();
  return {
    nodes:db.prepare('SELECT * FROM topology_nodes ORDER BY id').all(),
    odps:db.prepare('SELECT id,parent_type,parent_id,cable_path,cable_length_m,olt_id,pon_port,node_kind FROM odps').all(),
    aps:tableExists('ap_voucher_profiles')?db.prepare('SELECT id,odp_id,cable_path FROM ap_voucher_profiles').all():[],
    customers:db.prepare('SELECT id,odp_id,cable_path FROM customers').all()
  };
}
function saveUndo(label){
  const payload=JSON.stringify(snapshot());
  db.prepare(`INSERT INTO topology_undo(id,label,payload,created_at) VALUES(1,?,?,NOW_LOCAL())
    ON CONFLICT(id) DO UPDATE SET label=excluded.label,payload=excluded.payload,created_at=NOW_LOCAL()`).run(label||'Perubahan topologi',payload);
}
function undoLast(){
  ensureTables();
  const row=db.prepare('SELECT * FROM topology_undo WHERE id=1').get();
  if(!row)throw new Error('Tidak ada perubahan topologi untuk di-undo.');
  const s=JSON.parse(row.payload);
  const tx=db.transaction(()=>{
    db.exec('DELETE FROM topology_nodes');
    const ins=db.prepare(`INSERT INTO topology_nodes(id,node_type,name,olt_id,parent_node_id,lat,lng,contents,notes,cable_path,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    // Parent dulu tidak wajib karena FK longgar, tetapi urutkan server dulu.
    for(const n of [...(s.nodes||[])].sort((a,b)=>(a.node_type==='server'?0:1)-(b.node_type==='server'?0:1)))
      ins.run(n.id,n.node_type,n.name,n.olt_id,n.parent_node_id,n.lat,n.lng,n.contents||'',n.notes||'',n.cable_path||'',n.created_at,n.updated_at);
    const updOdp=db.prepare('UPDATE odps SET parent_type=?,parent_id=?,cable_path=?,cable_length_m=?,olt_id=?,pon_port=?,node_kind=? WHERE id=?');
    for(const o of s.odps||[])updOdp.run(o.parent_type||'',o.parent_id,o.cable_path||'',o.cable_length_m??null,o.olt_id,o.pon_port||'',o.node_kind||'odp',o.id);
    if(tableExists('ap_voucher_profiles')){
      const updAp=db.prepare('UPDATE ap_voucher_profiles SET odp_id=?,cable_path=? WHERE id=?');
      for(const a of s.aps||[])updAp.run(a.odp_id,a.cable_path||'',a.id);
    }
    const updCust=db.prepare('UPDATE customers SET odp_id=?,cable_path=? WHERE id=?');
    for(const c of s.customers||[])updCust.run(c.odp_id,c.cable_path||null,c.id);
    db.prepare('DELETE FROM topology_undo WHERE id=1').run();
  });tx();
  return {label:row.label};
}
function getNodes(){
  ensureTables();
  return db.prepare(`SELECT n.*,o.name AS olt_name FROM topology_nodes n
    LEFT JOIN olts o ON o.id=n.olt_id`).all()
    .map(n=>({...n,lat:n.lat===null?null:Number(n.lat),lng:n.lng===null?null:Number(n.lng),path:parsePath(n.cable_path)}))
    // Server dulu, lalu urutan nama wajar: OLT 2 sebelum OLT 10.
    .sort((a,b)=>(a.node_type==='server'?0:1)-(b.node_type==='server'?0:1)||
      String(a.name||'').localeCompare(String(b.name||''),'id-ID',{numeric:true,sensitivity:'base'})||
      Number(a.id)-Number(b.id));
}
function validateNode(input,existing){
  const type=String(input.nodeType||input.node_type||existing?.node_type||'').trim();
  if(!['server','olt'].includes(type))throw new Error('Jenis titik harus Server atau OLT.');
  const name=String(input.name??existing?.name??'').trim().slice(0,120);
  if(!name)throw new Error('Nama Server/OLT wajib diisi.');
  const c=coord(input.lat??existing?.lat,input.lng??existing?.lng);
  if(!c)throw new Error('Klik titik Server/OLT di peta dulu.');
  const oltId=input.oltId!==undefined||input.olt_id!==undefined?Number(input.oltId??input.olt_id)||null:(existing?.olt_id||null);
  if(type==='olt'&&oltId&&!db.prepare('SELECT id FROM olts WHERE id=?').get(oltId))throw new Error('OLT tidak ditemukan.');
  const parentId=input.parentNodeId!==undefined||input.parent_node_id!==undefined?Number(input.parentNodeId??input.parent_node_id)||null:(existing?.parent_node_id||null);
  if(parentId){
    const p=db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(parentId);
    if(!p)throw new Error('Titik induk tidak ditemukan.');
    if(existing&&Number(parentId)===Number(existing.id))throw new Error('Titik tidak boleh menyambung ke dirinya sendiri.');
    // Anti loop node.
    let cur=p,guard=0;
    while(cur&&guard++<100){
      if(existing&&Number(cur.id)===Number(existing.id))throw new Error('Sambungan membentuk lingkaran.');
      cur=cur.parent_node_id?db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(cur.parent_node_id):null;
    }
  }
  let contents=String(input.contents??existing?.contents??(type==='server'?SERVER_CONTENTS:'')).trim().slice(0,300);
  // Form yang berganti Server->OLT tidak boleh mewariskan isi bawaan Server.
  if(type==='olt'&&contents===SERVER_CONTENTS)contents='';
  if(type==='server'&&!contents)contents=SERVER_CONTENTS;
  return {node_type:type,name,olt_id:type==='olt'?oltId:null,parent_node_id:parentId,lat:c[0],lng:c[1],
    contents,
    notes:String(input.notes??existing?.notes??'').trim().slice(0,500),
    cable_path:input.cablePath!==undefined||input.cable_path!==undefined?cleanPath(input.cablePath??input.cable_path):(existing?.cable_path||'')};
}
function saveNode(input={}){
  ensureTables();
  const id=Number(input.id)||null;
  const existing=id?db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(id):null;
  if(id&&!existing)throw new Error('Titik Server/OLT tidak ditemukan.');
  const d=validateNode(input,existing);
  let savedId=id;
  db.transaction(()=>{
    saveUndo(id?'Edit titik '+d.name:'Tambah titik '+d.name);
    if(id){
      db.prepare(`UPDATE topology_nodes SET node_type=?,name=?,olt_id=?,parent_node_id=?,lat=?,lng=?,contents=?,notes=?,cable_path=?,updated_at=NOW_LOCAL() WHERE id=?`)
        .run(d.node_type,d.name,d.olt_id,d.parent_node_id,d.lat,d.lng,d.contents,d.notes,d.cable_path,id);
    }else{
      const r=db.prepare(`INSERT INTO topology_nodes(node_type,name,olt_id,parent_node_id,lat,lng,contents,notes,cable_path)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(d.node_type,d.name,d.olt_id,d.parent_node_id,d.lat,d.lng,d.contents,d.notes,d.cable_path);
      savedId=Number(r.lastInsertRowid);
    }
    refreshAllOdpOlt();
  })();
  return getNodes().find(n=>n.id===savedId);
}
function deleteNode(id){
  ensureTables();const n=db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(id);
  if(!n)throw new Error('Titik Server/OLT tidak ditemukan.');
  const used=db.prepare('SELECT COUNT(*) c FROM odps WHERE parent_type=? AND parent_id=?').get('node',id).c;
  const child=db.prepare('SELECT COUNT(*) c FROM topology_nodes WHERE parent_node_id=?').get(id).c;
  if(used||child)throw new Error(`${n.name} masih dipakai ${used} ODP dan ${child} titik lain. Pindahkan sambungannya dulu.`);
  db.transaction(()=>{saveUndo('Hapus titik '+n.name);db.prepare('DELETE FROM topology_nodes WHERE id=?').run(id);})();return true;
}
function odpParentChainHas(startId,targetId){
  let cur=startId,guard=0;
  while(cur&&guard++<500){
    if(Number(cur)===Number(targetId))return true;
    const row=db.prepare('SELECT parent_type,parent_id FROM odps WHERE id=?').get(cur);
    if(!row||!['odp','odc'].includes(row.parent_type))return false;
    cur=row.parent_id;
  }
  return guard>=500;
}

/** olt_id ODP diturunkan hanya dari sambungan eksplisit, bukan nilai basi. */
function deriveOltId(pt,pid,seen=new Set()){
  if(!pt||!pid)return null;
  const key=pt+':'+pid;if(seen.has(key))return null;seen.add(key);
  if(pt==='node'){
    const n=db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(pid);
    if(!n)return null;
    if(n.node_type==='olt')return n.olt_id?Number(n.olt_id):null;
    return n.parent_node_id?deriveOltId('node',n.parent_node_id,seen):null;
  }
  const o=db.prepare('SELECT parent_type,parent_id FROM odps WHERE id=?').get(pid);
  if(!o||!o.parent_type||!o.parent_id)return null;
  return deriveOltId(o.parent_type,o.parent_id,seen);
}
function refreshOdpSubtreeOlt(rootId){
  const queue=[Number(rootId)],seen=new Set();
  while(queue.length){
    const id=queue.shift();if(seen.has(id))continue;seen.add(id);
    const row=db.prepare('SELECT parent_type,parent_id FROM odps WHERE id=?').get(id);
    if(!row)continue;
    db.prepare('UPDATE odps SET olt_id=? WHERE id=?').run(deriveOltId(row.parent_type,row.parent_id),id);
    for(const c of db.prepare("SELECT id FROM odps WHERE parent_type IN ('odp','odc') AND parent_id=?").all(id))queue.push(Number(c.id));
  }
}
function refreshAllOdpOlt(){
  for(const o of db.prepare('SELECT id FROM odps').all())refreshOdpSubtreeOlt(o.id);
}
/**
 * Sambungkan mudah. child: {type:'odp'|'ap'|'customer'|'node', id}
 * parent: {type:'node'|'odp', id} atau null untuk putus.
 * AP id = ap_voucher_profiles.id (profil dibuat saat AP ditandai).
 */
function connect(child,parent,path){
  ensureTables();
  const ct=String(child?.type||''),cid=Number(child?.id);
  if(!['odp','ap','customer','node'].includes(ct)||!cid)throw new Error('Titik yang disambungkan tidak valid.');
  const pt=parent?String(parent.type||''):'';const pid=parent?Number(parent.id):null;
  if(parent&&(!['node','odp','odc'].includes(pt)||!pid))throw new Error('Tujuan sambungan tidak valid.');
  if(ct===pt&&cid===pid)throw new Error('Titik tidak boleh menyambung ke dirinya sendiri.');
  let parentRow=null; if(pt==='odp'||pt==='odc'){parentRow=db.prepare('SELECT id,node_kind FROM odps WHERE id=?').get(pid); if(!parentRow)throw new Error((pt==='odc'?'ODC':'ODP')+' tujuan tidak ditemukan.'); if((parentRow.node_kind||'odp')!==pt)throw new Error('Tujuan '+pt.toUpperCase()+' tidak cocok dengan jenis titiknya.');}
  if(pt==='node'&&!db.prepare('SELECT id FROM topology_nodes WHERE id=?').get(pid))throw new Error('Server/OLT tujuan tidak ditemukan.');
  const cable=path===undefined?undefined:cleanPath(path);
  // SEMUA validasi selesai dulu: operasi gagal tidak boleh menimpa Undo.
  if(ct==='odp'){
    const childRow=db.prepare('SELECT id,node_kind FROM odps WHERE id=?').get(cid);
    if(!childRow)throw new Error('ODP/ODC tidak ditemukan.');
    if((childRow.node_kind||'odp')==='odc'&&pt==='odp')throw new Error('ODC harus menyambung ke OLT/Server atau ODC lain, bukan ke ODP.');
    if((pt==='odp'||pt==='odc')&&odpParentChainHas(pid,cid))throw new Error('Sambungan membentuk lingkaran.');
  }else if(ct==='node'){
    if(!db.prepare('SELECT id FROM topology_nodes WHERE id=?').get(cid))throw new Error('Titik Server/OLT tidak ditemukan.');
    if(parent&&pt!=='node')throw new Error('Server/OLT hanya bisa menyambung ke titik Server/OLT lain.');
    let cur=pid?db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(pid):null,guard=0;
    while(cur&&guard++<100){if(Number(cur.id)===cid)throw new Error('Sambungan membentuk lingkaran.');cur=cur.parent_node_id?db.prepare('SELECT * FROM topology_nodes WHERE id=?').get(cur.parent_node_id):null;}
    if(guard>=100)throw new Error('Sambungan membentuk lingkaran.');
  }else{
    if(parent&&pt!=='odp')throw new Error((ct==='ap'?'AP':'Pelanggan')+' harus disambungkan ke ODP (bukan ODC).');
    if(ct==='ap'){
      if(!tableExists('ap_voucher_profiles')||!db.prepare('SELECT id FROM ap_voucher_profiles WHERE id=?').get(cid))throw new Error('Profil AP belum ada. Tandai AP dulu.');
    }else if(!db.prepare('SELECT id FROM customers WHERE id=?').get(cid))throw new Error('Pelanggan tidak ditemukan.');
  }
  db.transaction(()=>{
    saveUndo(parent?'Sambungkan kabel':'Putus sambungan kabel');
    if(ct==='odp'){
      if(cable===undefined)db.prepare('UPDATE odps SET parent_type=?,parent_id=? WHERE id=?').run(pt,pid,cid);
      else db.prepare('UPDATE odps SET parent_type=?,parent_id=?,cable_path=? WHERE id=?').run(pt,pid,cable,cid);
      refreshOdpSubtreeOlt(cid);
    }else if(ct==='node'){
      if(cable===undefined)db.prepare('UPDATE topology_nodes SET parent_node_id=?,updated_at=NOW_LOCAL() WHERE id=?').run(pid,cid);
      else db.prepare('UPDATE topology_nodes SET parent_node_id=?,cable_path=?,updated_at=NOW_LOCAL() WHERE id=?').run(pid,cable,cid);
      refreshAllOdpOlt();
    }else if(ct==='ap'){
      if(cable===undefined)db.prepare('UPDATE ap_voucher_profiles SET odp_id=?,updated_at=NOW_LOCAL() WHERE id=?').run(pid,cid);
      else db.prepare('UPDATE ap_voucher_profiles SET odp_id=?,cable_path=?,updated_at=NOW_LOCAL() WHERE id=?').run(pid,cable,cid);
    }else{
      if(cable===undefined)db.prepare('UPDATE customers SET odp_id=? WHERE id=?').run(pid,cid);
      else db.prepare('UPDATE customers SET odp_id=?,cable_path=? WHERE id=?').run(pid,cable||null,cid);
    }
  })();
  return true;
}
function setPath(child,path){
  ensureTables();const ct=String(child?.type||''),cid=Number(child?.id),cable=cleanPath(path);
  const map={odp:'odps',ap:'ap_voucher_profiles',customer:'customers',node:'topology_nodes'};
  if(!map[ct]||!cid)throw new Error('Jalur kabel tidak valid.');
  if(!db.prepare(`SELECT id FROM ${map[ct]} WHERE id=?`).get(cid))throw new Error('Titik kabel tidak ditemukan.');
  db.transaction(()=>{saveUndo('Edit titik belok kabel');
  db.prepare(`UPDATE ${map[ct]} SET cable_path=? WHERE id=?`).run(ct==='customer'?(cable||null):cable,cid);})();
  return parsePath(cable);
}
function bulkConnectOdp(odpIds,parent){
  ensureTables();
  const ids=[...new Set((odpIds||[]).map(Number).filter(Boolean))];
  if(!ids.length)throw new Error('Pilih minimal satu ODP.');
  if(ids.length>500)throw new Error('Terlalu banyak ODP sekaligus.');
  const pt=parent?String(parent.type||''):'';const pid=parent?Number(parent.id):null;
  if(parent&&(!['node','odp'].includes(pt)||!pid))throw new Error('Tujuan sambungan tidak valid.');
  let parentRow=null; if(pt==='odp'||pt==='odc'){parentRow=db.prepare('SELECT id,node_kind FROM odps WHERE id=?').get(pid); if(!parentRow)throw new Error((pt==='odc'?'ODC':'ODP')+' tujuan tidak ditemukan.'); if((parentRow.node_kind||'odp')!==pt)throw new Error('Tujuan '+pt.toUpperCase()+' tidak cocok dengan jenis titiknya.');}
  if(pt==='node'&&!db.prepare('SELECT id FROM topology_nodes WHERE id=?').get(pid))throw new Error('Server/OLT tujuan tidak ditemukan.');
  // Validasi semua dulu supaya tidak setengah tersambung / Undo tertimpa.
  for(const id of ids){
    const row=db.prepare('SELECT node_kind FROM odps WHERE id=?').get(id); if(!row)throw new Error('Ada ODP yang tidak ditemukan.'); if((row.node_kind||'odp')==='odc')throw new Error('Sambungan massal hanya untuk ODP; ODC sambungkan satu per satu.');
    if((pt==='odp'||pt==='odc')&&(pid===id||odpParentChainHas(pid,id)))throw new Error('Sambungan massal membentuk lingkaran.');
  }
  db.transaction(()=>{
    saveUndo('Sambungkan '+ids.length+' ODP sekaligus');
    for(const id of ids)db.prepare('UPDATE odps SET parent_type=?,parent_id=? WHERE id=?').run(pt,pid,id);
    for(const id of ids)refreshOdpSubtreeOlt(id);
  })();
  return ids.length;
}
function numOrNull(v){if(v===null||v===undefined||v==='')return null;const n=Number(v);return Number.isFinite(n)?n:null;}
/**
 * Estimasi kabel ODP->ONU dari jarak total OLT->ONU terbaca ACS/OLT.
 * Ini hitungan estimasi, BUKAN OTDR fisik.
 * slack: cadangan persen + meter tetap yang bisa diatur Admin.
 */
function estimateCableDistance({totalOltOnuM,trunkOltOdpM,mapOdpOnuM,slackPercent=10,slackMeters=20}={}){
  const total=numOrNull(totalOltOnuM),trunk=numOrNull(trunkOltOdpM),map=numOrNull(mapOdpOnuM);
  const pct=Math.min(100,Math.max(0,numOrNull(slackPercent)??10));
  const fixed=Math.min(1000,Math.max(0,numOrNull(slackMeters)??20));
  const out={totalOltOnuM:total,trunkOltOdpM:trunk,mapOdpOnuM:map,slackPercent:pct,slackMeters:fixed,
    estimateOdpOnuM:null,estimateWithSlackM:null,differenceM:null,differencePercent:null,
    warning:false,warningReason:'',label:'Estimasi, bukan OTDR fisik'};
  if(total===null||trunk===null){out.warningReason='Data jarak OLT-ONU atau OLT-ODP belum lengkap.';return out;}
  const raw=total-trunk;
  if(raw<0){
    out.warning=true;
    out.warningReason='Jarak OLT-ODP lebih besar dari total OLT-ONU. Cek jalur, ODP induk, atau data jarak ONU.';
    return out;
  }
  out.estimateOdpOnuM=Math.round(raw);
  out.estimateWithSlackM=Math.round(raw*(1+pct/100)+fixed);
  if(map!==null){
    out.differenceM=Math.round(Math.abs(out.estimateWithSlackM-map));
    out.differencePercent=map>0?Math.round(out.differenceM/map*100):null;
    if(out.differenceM>=100&&(out.differencePercent===null||out.differencePercent>=30)){
      out.warning=true;
      out.warningReason='Selisih besar antara estimasi kabel dan garis peta. Cek jalur/sambungan/ODP.';
    }
  }
  return out;
}
function matchOnuDistances(rows,onus){
  const norm=v=>String(v||'').trim().toLowerCase().replace(/[^a-z0-9]/g,'');
  const byKey=new Map();const ambiguous=new Set();
  for(const o of onus||[]){
    const d=numOrNull(o.distance_m??o.distanceM);
    if(d===null||d<=0)continue;
    for(const k of [o.mac,o.sn,o.serial,o.pppoe_username,o.secret_name,o.username])if(norm(k)){
      const key=norm(k);
      if(byKey.has(key)&&byKey.get(key)!==d)ambiguous.add(key);else byKey.set(key,d);
    }
  }
  for(const k of ambiguous)byKey.delete(k);
  return (rows||[]).map(r=>{
    if(numOrNull(r.onu_distance_m??r.onuDistanceM)!==null)return r;
    const keys=[r.mac_address,r.mac,r.serial_number,r.pppoe_username,r.secret_name,r.secretName];
    const found=keys.map(norm).find(k=>k&&byKey.has(k));
    return found?{...r,onu_distance_m:byKey.get(found),onu_distance_source:'OLT'}:r;
  });
}

/** Skematik pohon dari data yang SAMA dengan peta: Server/OLT -> ODC -> ODP -> AP/Pelanggan.
    ODP lama langsung ke OLT / ODP-ke-ODP tetap tampil (kompatibel mundur). */
function buildSchematic({nodes=[],odps=[],aps=[],customers=[]}={}){
  const kindOf=o=>String(o.node_kind||o.kind||'odp').toLowerCase()==='odc'?'odc':'odp';
  const nodeMap=new Map(),distMap=new Map(),roots=[],unconnected=[];
  for(const n of nodes){const item={kind:n.node_type||'olt',id:n.id,name:n.name||('#'+n.id),meta:n.node_type==='server'?'Server':'OLT',children:[]};nodeMap.set(Number(n.id),item);}
  for(const n of nodes){const item=nodeMap.get(Number(n.id));const parent=n.parent_node_id?nodeMap.get(Number(n.parent_node_id)):null;
    if(parent&&parent!==item)parent.children.push(item);else roots.push(item);}
  for(const o of odps){const kind=kindOf(o);distMap.set(Number(o.id),{kind,id:o.id,name:o.name||('#'+o.id),
    meta:(kind.toUpperCase())+(o.pon_port?' • '+o.pon_port:'')+(o.olt_name?' • '+o.olt_name:''),children:[]});}
  const attached=new Set();
  for(const o of odps){const item=distMap.get(Number(o.id));let parent=null;
    if(o.parent_type==='node')parent=nodeMap.get(Number(o.parent_id));
    else if(o.parent_type==='odp'||o.parent_type==='odc')parent=distMap.get(Number(o.parent_id));
    if(parent&&parent!==item){parent.children.push(item);attached.add(Number(o.id));}}
  // AP/pelanggan yang odp_id-nya menunjuk ODC (data lama): garis
  // kabel di peta digambar ke ODC itu, jadi skematik wajib
  // menampilkan di bawah ODC yang sama berlabel langsung-ke-ODC,
  // bukan "belum tersambung" padahal kabelnya ada. Sambungan baru
  // tetap wajib lewat ODP (connect() menolak tujuan ODC).
  for(const a of aps){const leaf={kind:'ap',id:a.id??a.profileId??a.secret_name,name:a.display_name||a.location_name||a.name||a.secret_name||'AP',meta:'AP'+(a.status?' • '+a.status:''),children:[]};
    const parent=a.odp_id||a.odpId?distMap.get(Number(a.odp_id||a.odpId)):null;
    if(parent){if(parent.kind==='odc')leaf.meta+=' • langsung ke ODC (seharusnya lewat ODP)';parent.children.push(leaf);}else unconnected.push(leaf);}
  const custStatusLabel=s=>({active:'Aktif',suspended:'Isolir',isolated:'Isolir',ditangguhkan:'Ditangguhkan',deferred:'Ditangguhkan',inactive:'Nonaktif'})[String(s||'').toLowerCase()]||'';
  for(const c of customers){const leaf={kind:'customer',id:c.id,name:c.name||('#'+c.id),meta:'Pelanggan'+(custStatusLabel(c.status)?' • '+custStatusLabel(c.status):''),children:[]};
    const parent=c.odp_id||c.odpId?distMap.get(Number(c.odp_id||c.odpId)):null;
    if(parent){if(parent.kind==='odc')leaf.meta+=' • langsung ke ODC (seharusnya lewat ODP)';parent.children.push(leaf);}else unconnected.push(leaf);}
  for(const o of odps)if(!attached.has(Number(o.id)))unconnected.push(distMap.get(Number(o.id)));
  const sortTree=list=>{list.sort((a,b)=>String(a.name).localeCompare(String(b.name),'id-ID',{numeric:true,sensitivity:'base'}));for(const x of list)sortTree(x.children);};
  sortTree(roots);sortTree(unconnected);
  return {roots,unconnected,counts:{olt:nodes.filter(n=>n.node_type==='olt').length,server:nodes.filter(n=>n.node_type==='server').length,
    odc:odps.filter(o=>kindOf(o)==='odc').length,odp:odps.filter(o=>kindOf(o)==='odp').length,ap:aps.length,customer:customers.length}};
}

function buildLinks({nodes,odps,aps,customers,slackPercent,slackMeters}={}){
  ensureTables();
  nodes=nodes||getNodes();
  odps=odps||db.prepare('SELECT o.*,olt.name olt_name FROM odps o LEFT JOIN olts olt ON olt.id=o.olt_id').all();
  aps=aps||(tableExists('ap_voucher_profiles')?db.prepare('SELECT * FROM ap_voucher_profiles').all():[]);
  customers=customers||db.prepare('SELECT id,name,status,lat,lng,odp_id,cable_path,pon_port FROM customers').all();
  odps=odps.map(o=>({...o,node_kind:String(o.node_kind||'odp').toLowerCase()==='odc'?'odc':'odp'}));
  const nodeById=new Map(nodes.map(n=>[Number(n.id),n]));
  const odpById=new Map(odps.map(o=>[Number(o.id),o]));
  const oltNodeByOltId=new Map(nodes.filter(n=>n.node_type==='olt'&&n.olt_id).map(n=>[Number(n.olt_id),n]));
  const server=nodes.find(n=>n.node_type==='server')||null;
  const links=[];const unconnected=[];const unconnectedByKey=new Map();
  function pushUnconnected(type,id,name,reason){
    const key=type+':'+String(id);
    const old=unconnectedByKey.get(key);
    if(old){
      if(reason&&!old.reason.includes(reason))old.reason=old.reason?old.reason+'; '+reason:reason;
      return old;
    }
    const item={type,id,name,reason};
    unconnectedByKey.set(key,item);unconnected.push(item);return item;
  }
  // rootConnected = rantai eksplisit sampai OLT/Server.
  // serverConnected = benar-benar sampai Server. OLT tanpa sambungan ke
  // Server TIDAK digambar implisit dan tetap ditandai belum ke Server.
  function rootInfo(type,id,seen=new Set()){
    const key=type+':'+id;if(seen.has(key))return{connected:false,serverConnected:false,root:null,reason:'lingkaran'};seen.add(key);
    if(type==='node'){
      const n=nodeById.get(Number(id));if(!n)return{connected:false,serverConnected:false,root:null,reason:'titik hilang'};
      if(n.node_type==='server')return{connected:true,serverConnected:true,root:n,reason:'server'};
      if(n.parent_node_id){
        const up=rootInfo('node',n.parent_node_id,seen);
        return{connected:true,serverConnected:up.serverConnected,root:up.root||n,reason:up.serverConnected?'server':'olt-belum-ke-server'};
      }
      return{connected:true,serverConnected:false,root:n,reason:server?'olt-belum-ke-server':'belum-ada-server'};
    }
    if(type==='odp'){
      const o=odpById.get(Number(id));if(!o)return{connected:false,serverConnected:false,root:null,reason:'ODP hilang'};
      if(o.parent_type&&o.parent_id)return rootInfo((o.parent_type==='odp'||o.parent_type==='odc')?'odp':'node',o.parent_id,seen);
      if(o.olt_id&&oltNodeByOltId.has(Number(o.olt_id)))
        return{connected:false,serverConnected:false,root:null,reason:'OLT terisi, kabel belum disambungkan'};
      return{connected:false,serverConnected:false,root:null,reason:'belum sampai Server/OLT'};
    }
    return{connected:false,serverConnected:false,root:null,reason:'belum sampai Server/OLT'};
  }
  const odpRoot=new Map(odps.map(o=>[Number(o.id),rootInfo('odp',o.id)]));
  const nodeRoot=new Map(nodes.map(n=>[Number(n.id),rootInfo('node',n.id)]));
  const samePoint=(a,b)=>a&&b&&Math.abs(a[0]-b[0])<1e-7&&Math.abs(a[1]-b[1])<1e-7;
  function add(childType,child,parentType,parent,vlans,status){
    const a=coord(child.lat??child.latitude,child.lng??child.longitude);
    const b=parent?coord(parent.lat??parent.latitude,parent.lng??parent.longitude):null;
    const label=child.name||child.location_name||child.secret_name||('#'+child.id);
    if(!parent||!a||!b){
      pushUnconnected(childType,child.id,label,!parent?(child._unconnectedReason||'belum tersambung'):'titik belum ada');
      return;
    }
    // Data lama editor kabel pelanggan menyimpan polyline penuh:
    // endpoint yang sama dengan induk/anak dibuang agar jarak tidak bengkak.
    const bends=[];
    for(const p of parsePath(child.cable_path)){
      if(samePoint(p,a)||samePoint(p,b))continue;
      if(bends.length&&samePoint(p,bends[bends.length-1]))continue;
      bends.push(p);
    }
    const points=[b,...bends,a];
    const root=childType==='node'?nodeRoot.get(Number(child.id)):childType==='odp'?odpRoot.get(Number(child.id)):(parent?odpRoot.get(Number(parent.id)):null);
    links.push({id:`${childType}:${child.id}`,childType,childKind:child.node_kind||childType,childId:child.id,childName:label,
      parentType,parentKind:parent.node_kind||parentType,parentId:parent.id,parentName:parent.name||('#'+parent.id),
      vlans,status:status||'unknown',oltName:child.olt_name||parent.olt_name||((parent.node_type==='olt')?parent.name:'')||'',
      rootConnected:!!root?.connected,serverConnected:!!root?.serverConnected,rootReason:root?.reason||'',rootName:root?.root?.name||'',
      ponPort:child.pon_port||'',points,bends,distanceMeters:distanceMeters(points),
      manualLengthM:numOrNull(child.cable_length_m),segmentMeters:numOrNull(child.cable_length_m)??distanceMeters(points),
      onuDistanceM:numOrNull(child.onu_distance_m??child.onuDistanceM)});
  }
  for(const n of nodes){
    if(n.parent_node_id)add('node',n,'node',nodeById.get(Number(n.parent_node_id)),[100,200],'online');
    else if(n.node_type==='olt')
      pushUnconnected('node',n.id,n.name,server?'OLT belum disambungkan ke Server':'belum ada titik Server');
  }
  for(const o of odps){
    let parent=null,pt='';
    if(o.parent_type==='node'){parent=nodeById.get(Number(o.parent_id));pt='node';}
    else if(o.parent_type==='odp'||o.parent_type==='odc'){parent=odpById.get(Number(o.parent_id));pt=o.parent_type;}
    add('odp',{...o,_unconnectedReason:odpRoot.get(Number(o.id))?.reason},pt,parent,[100,200],'online');
  }
  for(const a of aps){
    const vlans=a.ap_mode==='mixed'?[100,200]:a.ap_mode==='pppoe'?[100]:[200];
    add('ap',{...a,name:a.display_name||a.location_name||(/^ap(?:[\s_-]|$)/i.test(a.secret_name||'')?a.secret_name:'AP '+(a.secret_name||'')),lat:a.latitude,lng:a.longitude},'odp',a.odp_id?odpById.get(Number(a.odp_id)):null,vlans,a.status||'unknown');
  }
  for(const c of customers){
    if(!c.odp_id){pushUnconnected('customer',c.id,c.name||('#'+c.id),
      coord(c.lat,c.lng)?'belum dikaitkan ODP':'belum dikaitkan ODP dan tanpa GPS');continue;}
    add('customer',c,'odp',odpById.get(Number(c.odp_id)),[100],c.status||'unknown');
  }

  // Jarak trunk OLT->ODP: jumlah segmen rantai induk. Isi manual menang
  // atas polyline. Estimasi ODP->ONU untuk AP/pelanggan/ONU.
  const linkByChild=new Map(links.map(l=>[l.childType+':'+l.childId,l]));
  function trunkForOdp(odpId,seen=new Set()){
    if(!odpId||!odpRoot.get(Number(odpId))?.connected||seen.has(Number(odpId)))return null;seen.add(Number(odpId));
    const link=linkByChild.get('odp:'+odpId);if(!link)return null;
    if(link.parentType==='odp'||link.parentType==='odc'){
      const up=trunkForOdp(link.parentId,seen);
      return up===null?null:up+link.segmentMeters;
    }
    const parentNode=nodeById.get(Number(link.parentId));
    return parentNode&&parentNode.node_type==='olt'?link.segmentMeters:null;
  }
  for(const link of links){
    if(link.childType==='odp')link.trunkOltOdpM=trunkForOdp(link.childId);
    if(link.childType==='ap'||link.childType==='customer'){
      link.trunkOltOdpM=trunkForOdp(link.parentId);
      link.cableEstimate=estimateCableDistance({totalOltOnuM:link.onuDistanceM,
        trunkOltOdpM:link.trunkOltOdpM,mapOdpOnuM:link.distanceMeters,slackPercent,slackMeters});
    }
  }
  for(const o of odps)if(o.parent_type&&o.parent_id&&!odpRoot.get(Number(o.id))?.connected)
    pushUnconnected('odp',o.id,o.name,'sudah menempel '+(o.parent_type||'induk').toUpperCase()+', belum sampai Server/OLT');
  for(const a of aps)if(a.odp_id&&!odpRoot.get(Number(a.odp_id))?.connected)
    pushUnconnected('ap',a.id,a.location_name||a.secret_name||('#'+a.id),'ODP belum sampai Server/OLT');
  for(const c of customers)if(c.odp_id&&!odpRoot.get(Number(c.odp_id))?.connected)
    pushUnconnected('customer',c.id,c.name||('#'+c.id),'ODP belum sampai Server/OLT');
  let undoRow=null;
  try{undoRow=db.prepare('SELECT label FROM topology_undo WHERE id=1').get();}catch(_){}
  const cnt=t=>unconnected.filter(x=>x.type===t).length;
  return {nodes,links,unconnected,schematic:buildSchematic({nodes,odps,aps,customers}),hasUndo:!!undoRow,undoLabel:undoRow?undoRow.label:'',
    slack:{percent:Math.min(100,Math.max(0,numOrNull(slackPercent)??10)),meters:Math.min(1000,Math.max(0,numOrNull(slackMeters)??20))},
    counts:{nodes:nodes.length,links:links.length,unconnected:unconnected.length,
      // Angka utama "belum tersambung" = ODP+AP+OLT/Server, sesuai yang
      // ditandai kuning di peta. Pelanggan belum ODP dihitung terpisah.
      infraUnconnected:cnt('odp')+cnt('ap')+cnt('node'),
      odpUnconnected:cnt('odp'),apUnconnected:cnt('ap'),nodeUnconnected:cnt('node'),
      customerUnconnected:cnt('customer'),
      server:nodes.filter(n=>n.node_type==='server').length,
      olt:nodes.filter(n=>n.node_type==='olt').length,
      odp:odps.filter(o=>o.node_kind==='odp').length,odc:odps.filter(o=>o.node_kind==='odc').length,distribution:odps.length,ap:aps.length,customer:customers.length,odpNoParent:odps.filter(o=>!o.parent_type||!o.parent_id).length,odpRootless:odps.filter(o=>o.parent_type&&o.parent_id&&!odpRoot.get(Number(o.id))?.connected).length,odpRootConnected:odps.filter(o=>odpRoot.get(Number(o.id))?.connected).length,apNoOdp:aps.filter(a=>!a.odp_id).length,customerNoOdp:customers.filter(c=>!c.odp_id).length},odpRootConnected:Object.fromEntries([...odpRoot].map(([id,r])=>[id,!!r.connected])),nodeRootConnected:Object.fromEntries([...nodeRoot].map(([id,r])=>[id,!!r.connected]))};
}
module.exports={ensureTables,buildSchematic,getNodes,saveNode,deleteNode,connect,setPath,bulkConnectOdp,undoLast,buildLinks,parsePath,cleanPath,distanceMeters,estimateCableDistance,matchOnuDistances,_internals:{coord,odpParentChainHas,deriveOltId,SERVER_CONTENTS}};
