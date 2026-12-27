'use strict';
/**
 * BUKA blokir brute-force via balas pesan WA (server-only).
 * Modul mandiri agar bisa dipatch di atas versi live tanpa
 * membawa perubahan lain: hanya butuh db (better-sqlite3) +
 * injeksi listBlocks/unblock dari jalur existing.
 * Tabel dibuat aditif (CREATE TABLE IF NOT EXISTS).
 */
function ensureBruteUnblockSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brute_alert_messages (
      message_id TEXT PRIMARY KEY, ip TEXT DEFAULT '', mac TEXT DEFAULT '',
      router_id TEXT DEFAULT '', status TEXT DEFAULT 'blocked',
      created_at TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS brute_unblock_claims (
      claim_key TEXT PRIMARY KEY, status TEXT DEFAULT 'processing',
      phone TEXT DEFAULT '', created_at_ms INTEGER DEFAULT 0,
      finished_at_ms INTEGER DEFAULT 0, result TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS brute_unblock_pending (
      phone TEXT PRIMARY KEY, items_json TEXT DEFAULT '[]',
      created_at_ms INTEGER DEFAULT 0);`);
  // Tabel versi awal (bila pernah terbuat) dilengkapi kolomnya.
  const addCol = (table, col, ddl) => {
    try {
      const cols = db.prepare('PRAGMA table_info(' + table + ')').all()
        .map((r) => r.name);
      if (!cols.includes(col)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
    } catch (_) {}
  };
  addCol('brute_alert_messages', 'router_id', "router_id TEXT DEFAULT ''");
  addCol('brute_unblock_claims', 'finished_at_ms', 'finished_at_ms INTEGER DEFAULT 0');
  addCol('brute_unblock_claims', 'result', "result TEXT DEFAULT ''");
}
function bruteFingerprint(parts) {
  return require('crypto').createHash('sha256')
    .update(parts.map((x) => String(x ?? '')).join('|')).digest('hex').slice(0, 32);
}
/* ---------- BUKA blokir brute-force via balas pesan WA ---------- */
/** Maintenance restore aktif? Baca tabel lock bila ada (tanpa
 * dependensi modul lain, aman patch terisolasi). */
function bruteMaintenanceActive(db) {
  try {
    const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='money_maintenance_lock'").get();
    if (!t) return false;
    const r = db.prepare('SELECT active FROM money_maintenance_lock WHERE id=1').get();
    return Boolean(r && (r.active === true || r.active === 1 ||
      ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't'].includes(
        String(r.active ?? '').trim().toLowerCase()))); // Audit44 #12
  } catch (_) { return false; }
}
const BUKA_HINT = 'Balas pesan ini ketik BUKA untuk membuka blokir.';
function parseBukaCommand(text) {
  // Audit42 #10: tanda baca/markdown WA wajar diterima
  // (BUKA. / BUKA! / *BUKA* / `BUKA 1` / BUKA: 1), tetapi
  // pesan harus SELURUHNYA perintah; kalimat bebas yang
  // mengandung kata buka tidak menjalankan unblock.
  let t = String(text ?? '').trim();
  t = t.replace(/^[*_~`\s]+/, '').replace(/[*_~`\s.!?]+$/, '');
  // Audit46 #11: bentuk wajar utuh (/buka, BUKA BLOKIR,
  // BUKA NO 1, BUKA NOMOR 1) sama perintah; kalimat bebas
  // yang mengandung buka tetap ditolak.
  const m = t.match(/^\/?buka(?:[\s-]+blokir)?(?:[\s:#-]+(?:no\.?|nomor|#)?[\s:#-]*(\d{1,2}))?$/i);
  if (m) {
    // Audit44 #12: BUKA 0 / BUKA 01 bukan nomor sah.
    if (m[1] && !/^[1-9]\d?$/.test(m[1])) return null;
    return { index: m[1] ? Number(m[1]) : null };
  }
  // Imam 25 Des 20.18: "Buka 10.20.31.162" juga perintah sah
  // (satu perintah, sasaran IP/MAC langsung, Voucher/PPPoE).
  const d = t.match(/^\/?buka(?:[\s-]+blokir)?[\s:#-]+(\S+)$/i);
  if (d && validIpv4(d[1])) return { index: null, ip: d[1] };
  if (d && validMac(d[1])) return { index: null, mac: normMac(d[1]) };
  return null;
}
function validIpv4(v) {
  const m = String(v || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(m) && m.slice(1).every((o) => Number(o) <= 255 && String(Number(o)) === String(Number(o)));
}
function validMac(v) {
  // Audit44 #12: MAC titik Cisco / tanpa pemisah / spasi
  // juga sasaran sah (sama scrub varian #5).
  const s = String(v || '').trim();
  // Audit45 #3: titik per pasangan + underscore sah sama.
  // Audit46 #3: slash/Cisco-strip/0x sama sasaran sah.
  return /^([0-9a-fA-F]{2}[:\-_.\/ ]){5}[0-9a-fA-F]{2}$/.test(s) ||
    /^([0-9a-fA-F]{4}[._\-]){2}[0-9a-fA-F]{4}$/.test(s) ||
    /^(0x)?[0-9a-fA-F]{12}$/i.test(s);
}
function normMac(v) {
  const hex = String(v || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.length === 12 ? hex.match(/.{2}/g).join(':')
    : String(v || '').trim().toUpperCase().replace(/-/g, ':');
}
function maskIp(v) {
  const p = String(v || '').split('.');
  return p.length === 4 ? `${p[0]}.${p[1]}.••.${p[3]}` : 'IP •••';
}
function maskMac(v) {
  const p = normMac(v).split(':');
  return p.length === 6 ? `${p[0]}:${p[1]}:••:••:••:${p[5]}` : 'MAC •••';
}
function maskBlockTarget(t) {
  const bits = [];
  if (t && t.ip) bits.push('IP ' + maskIp(t.ip));
  if (t && t.mac) bits.push('MAC ' + maskMac(t.mac));
  return bits.join(' + ') || 'sasaran •••';
}
/* Keputusan Imam 2026-12-27: BUKA hanya boleh admin
   terverifikasi (handleBukaBlokir menolak non-admin sebelum
   eksekusi), jadi balasan BUKA menampilkan IP/MAC UTUH.
   maskIp/maskMac/maskBlockTarget dipertahankan untuk
   permukaan non-admin. */
function blockTargetLabel(t) {
  const bits = [];
  const ips = [...new Set([...(t && t.ips || []), t && t.ip].filter(Boolean))];
  const macs = [...new Set([...(t && t.macs || []), t && t.mac]
    .filter(Boolean).map(normMac))];
  for (const ip of ips) bits.push('IP ' + ip);
  for (const mac of macs) bits.push('MAC ' + mac);
  return bits.join(' + ') || 'sasaran belum terbaca';
}
/** Parse sasaran dari teks peringatan. Label IP/MAC didahulukan;
 * banyak sasaran berbeda = ambigu, format rusak ditandai.
 * Format peringatan asli watchdog (25 Des 2026, balas BUKA
 * Imam tidak membuka): label markdown "*Alamat IP Penyerang:*"
 * + nilai backtick, dan baris status "MAC xx dimasukkan ke
 * Hotspot IP-Binding" / "IP xx dimasukkan ke Firewall" tanpa
 * titik dua. Parser lama membaca nilai "*" dan "C1:..." sesudah
 * "MAC 74:" sehingga IP/MAC kosong + malformed, peta messageId
 * tidak tercatat dan blokir tidak terbuka. */
function parseBruteAlertTargets(text) {
  const t = String(text || '');
  const isAlert = /brute|peringatan keamanan|login gagal|diblokir/i.test(t);
  const ips = new Set(); const macs = new Set();
  let ipMalformed = false; let macMalformed = false;
  // Label sah: [Alamat] IP [Address|Penyerang] [:|=] nilai,
  // markdown * di sekitar titik dua/nilai dilewati. "IP-Binding"
  // dan "IP Address-List" BUKAN label sasaran (tanda hubung).
  const ipLabels = [
    ...t.matchAll(/\b(?:alamat\s+)?ip(?:\s+(?:address|penyerang))?\s*\*?\s*[:=]\s*\*?\s*`?([^\s`\n]+)?/gi),
    ...t.matchAll(/\bip\s+([^\s]+)\s+dimasukkan\b/gi),
  ];
  const macLabels = [
    ...t.matchAll(/\b(?:alamat\s+)?mac(?:\s+address)?\s*\*?\s*[:=]\s*\*?\s*`?([^\s`\n]+)?/gi),
    ...t.matchAll(/\bmac\s+([^\s]+)\s+dimasukkan\b/gi),
  ];
  for (const m of ipLabels) {
    const v = String(m[1] || '').replace(/[`*_,;)]+$/g, '').replace(/^[`*_]+/g, '');
    if (validIpv4(v)) ips.add(v);
    else if (v && !/tidak|^-$|^\(/.test(v.toLowerCase())) ipMalformed = true;
  }
  for (const m of macLabels) {
    const v = String(m[1] || '').replace(/[`*_,;)]+$/g, '').replace(/^[`*_]+/g, '');
    if (validMac(v)) macs.add(normMac(v));
    else if (v && !/tidak|^-$|^\(/.test(v.toLowerCase())) macMalformed = true;
  }
  // Cadangan pindai utuh hanya bila label tidak menghasilkan
  // sasaran sah; satu-satunya IP/MAC di teks dipakai, banyak
  // berbeda tetap ambigu dan tidak ditebak. IP host router di
  // baris "Router ... (host)" tidak ikut cadangan.
  if (!ips.size) {
    const scan = new Set();
    for (const line of t.split('\n')) {
      if (/router|host|gateway|server/i.test(line) &&
          !/penyerang|dimasukkan/i.test(line)) continue;
      for (const m of line.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g))
        if (validIpv4(m[0])) scan.add(m[0]);
    }
    if (scan.size === 1) { ips.add([...scan][0]); ipMalformed = false; }
    else if (scan.size > 1) for (const x of scan) ips.add(x);
  }
  if (!macs.size) {
    const scan = new Set();
    for (const m of t.matchAll(/(?<![0-9a-fA-F])(?:[0-9a-fA-F]{2}[:\-_.\/]){5}[0-9a-fA-F]{2}(?![0-9a-fA-F])|(?<![0-9a-fA-F])(?:[0-9a-fA-F]{4}[._\-]){2}[0-9a-fA-F]{4}(?![0-9a-fA-F])/g))
      scan.add(normMac(m[0]));
    if (scan.size === 1) { macs.add([...scan][0]); macMalformed = false; }
    else if (scan.size > 1) for (const x of scan) macs.add(x);
  }
  return { isAlert, ips: [...ips], macs: [...macs],
    ipMalformed: ipMalformed && !ips.size,
    macMalformed: macMalformed && !macs.size,
    ambiguous: ips.size > 1 || macs.size > 1 };
}
/** Ekstrak quote Baileys (contextInfo/stanzaId/quotedMessage). */
function extractQuotedAlert(input) {
  if (!input) return { quotedId: '', quotedText: '' };
  if (typeof input === 'string') return { quotedId: '', quotedText: input };
  let msg = input.message || input;
  for (let i = 0; i < 5 && msg && typeof msg === 'object'; i++) {
    const inner = msg.ephemeralMessage?.message ||
      msg.viewOnceMessage?.message || msg.viewOnceMessageV2?.message ||
      msg.deviceSentMessage?.message || msg.documentWithCaptionMessage?.message;
    if (!inner) break;
    msg = inner;
  }
  let ctx = msg?.extendedTextMessage?.contextInfo ||
    msg?.imageMessage?.contextInfo || msg?.contextInfo ||
    input.contextInfo || {};
  // Balasan WA asli bisa menaruh contextInfo di jenis pesan
  // lain (video/dokumen/stiker/reaksi) atau terbungkus lagi;
  // cari mendalam terbatas agar quote tidak hilang diam-diam.
  if (!ctx.quotedMessage && !ctx.stanzaId) {
    const seen = new Set();
    const findCtx = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 4 || seen.has(o)) return null;
      seen.add(o);
      if (o.contextInfo && (o.contextInfo.quotedMessage || o.contextInfo.stanzaId))
        return o.contextInfo;
      for (const [k, v] of Object.entries(o)) {
        if (k === 'quotedMessage') continue;
        const hit = findCtx(v, depth + 1);
        if (hit) return hit;
      }
      return null;
    };
    ctx = findCtx(msg, 0) || findCtx(input, 0) || ctx;
  }
  const q = ctx.quotedMessage || input.quotedMessage || {};
  let qq = q;
  for (let i = 0; i < 5 && qq && typeof qq === 'object'; i++) {
    const inner = qq.ephemeralMessage?.message ||
      qq.viewOnceMessage?.message || qq.viewOnceMessageV2?.message ||
      qq.deviceSentMessage?.message;
    if (!inner) break;
    qq = inner;
  }
  const quotedText = String(
    input.quotedText || qq.conversation ||
    qq.extendedTextMessage?.text || qq.imageMessage?.caption ||
    qq.text || '').trim();
  const quotedId = String(
    input.quotedId || ctx.stanzaId || ctx.quotedMessageId || '').trim();
  return { quotedId, quotedText };
}
function recordBruteAlertMessage(dbIn, { messageId, ip = '', mac = '', routerId = '' } = {}) {
  ensureBruteUnblockSchema(dbIn);
  const db = dbIn;
  const id = String(messageId || '').trim();
  if (!id) return { recorded: false };
  const r = db.prepare(`INSERT INTO brute_alert_messages (message_id, ip, mac, router_id)
    VALUES (?,?,?,?) ON CONFLICT(message_id) DO UPDATE SET
      ip=excluded.ip, mac=excluded.mac, router_id=excluded.router_id, status='blocked'`)
    .run(id, validIpv4(ip) ? ip : '', validMac(mac) ? normMac(mac) : '',
      // Audit44 integrasi: routerId '1abc'/true tidak disimpan
      // sebagai sasaran router (BUKA bisa salah router).
      (() => { const t = String(routerId ?? '').trim();
        return /^[1-9]\d*$/.test(t) &&
          Number.isSafeInteger(Number(t)) ? t : ''; })());
  return { recorded: r.changes === 1 };
}
/* Audit37 #3: gateway webhook (Fonnte/Meta) TIDAK bisa
 * membuktikan pengirim admin — webhook Fonnte masuk sebagai
 * isFromWebhook (admin ditolak demi keamanan) dan webhook
 * Meta bahkan tidak menjalankan perintah bot. Hint lama
 * "ketik BUKA / BUKA 1" menjanjikan yang pasti ditolak;
 * diganti arahan jujur panel admin / nomor Baileys. */
const BUKA_HINT_WEBHOOK = 'Gateway WhatsApp ini (Fonnte/Meta) tidak bisa membuka blokir lewat balasan BUKA. Buka blokir dari panel admin, atau balas BUKA lewat nomor Baileys bila aktif.';
const BUKA_HINT_NOMOR = BUKA_HINT_WEBHOOK;
/** Audit36 #13: hint BUKA hanya untuk admin dan hanya bila teks
 * membuktikan blokir nyata. Auto-block mati / mode pantau /
 * blokir gagal tidak diberi hint yang bertentangan, dan tips
 * lama "Buka blokir IP/MAC ..." dibuang agar satu instruksi. */
/** Audit36 #9: peran terbukti boleh BUKA (admin saja). */
function isBukaAdminRole(role) {
  // Audit46 #11: super admin/super-admin/admin.notify/
  // administrator/pemilik sama peran admin terbukti;
  // teknisi/seller/kasir tetap tidak boleh BUKA.
  const r = String(role || '').trim().toLowerCase()
    .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_');
  return ['admin', 'admin_notify', 'admin_ticket', 'owner', 'noc',
    'root', 'super_admin', 'superadmin', 'administrator', 'pemilik']
    .includes(r);
}
function bruteAlertHintText(text, gatewayType = 'baileys', opts = {}) {
  let t = String(text || '');
  if (!/brute|peringatan keamanan/i.test(t)) return t;
  const stripOld = (x) => x
    // Audit36 integrasi + Audit38 #5: SEMUA baris Tips Admin
    // dibuang dari teks peringatan (termasuk tips blokir
    // belum terbukti / auto-block nonaktif / "Blokir IP" /
    // "Aktifkan auto block" yang dulu bocor ke teknisi);
    // admin terbukti + blokir terbukti menerima satu hint
    // resmi di bawah, bukan tips watchdog.
    .replace(/^.*Tips Admin:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n').trimEnd();
  // Audit38 #5: blokir belum ada/belum terbukti dalam
  // rumusan apa pun tidak dijanjikan BUKA.
  const notBlocked = /auto[ -]?block (off|nonaktif|dinonaktifkan|tidak aktif)|mode pantau|hanya pantau|pantau saja|tanpa blokir|tidak (di)?blokir|belum (di)?blokir|belum ada blokir|tidak ada blokir|blokir belum|belum terbukti|tidak terbukti|blokir gagal|gagal (mem)?blokir|gagal diblokir|error (ip-binding|firewall)/i.test(t);
  const blockedProven = /diblokir otomatis|brute force diblokir|aplikasi diblokir|sudah diblokir|telah diblokir|status tindakan:[^\n]*\n[^\n]*✅|dimasukkan ke (hotspot ip-binding|firewall)/i.test(t) ||
    // Peringatan generik lama tanpa status eksplisit tetap
    // diberi hint (kompatibilitas Audit35); teks "terdeteksi"
    // saja tanpa diblokir TIDAK.
    (/peringatan keamanan/i.test(t) && !/terdeteksi/i.test(t));
  if (opts.isAdmin === false || notBlocked || !blockedProven) {
    // Bukan admin / belum terbukti terblokir: jangan tampilkan
    // instruksi BUKA/Blokir IP/aktifkan auto-block sama
    // sekali (termasuk yang sudah menempel di luar Tips).
    return stripOld(t.split(BUKA_HINT).join('').split(BUKA_HINT_WEBHOOK).join('')
      .split('Ketik BUKA untuk daftar blokir terbaru, lalu balas BUKA 1 untuk membuka nomor 1.').join(''))
      .replace(/^.*(ketik BUKA|balas.*BUKA|buka blokir|blokir (IP|MAC)\b|aktifkan auto[ -]?block).*$/gim, '')
      .replace(/\n{3,}/g, '\n\n').trimEnd();
  }
  t = stripOld(t)
    // Hint janji lama gateway webhook dibuang, diganti jujur.
    .split('Ketik BUKA untuk daftar blokir terbaru, lalu balas BUKA 1 untuk membuka nomor 1.').join('')
    .replace(/\n{3,}/g, '\n\n').trimEnd();
  const gw = String(gatewayType || '').trim().toLowerCase();
  const hint = gw === 'baileys' ? BUKA_HINT : BUKA_HINT_WEBHOOK;
  if (t.includes(hint)) return t;
  // Hint gateway lain yang menempel tidak dipertahankan
  // bersama hint yang benar (satu instruksi saja).
  t = t.split(gw === 'baileys' ? BUKA_HINT_WEBHOOK : BUKA_HINT).join('')
    .replace(/\n{3,}/g, '\n\n').trimEnd();
  return t + '\n\n' + hint;
}
const BRUTE_CLAIM_TTL_MS = 5 * 60 * 1000;
function claimBruteUnblock(db, key, phone, nowMs) {
  let out = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM brute_unblock_claims WHERE claim_key=?').get(key);
    if (row && row.status === 'done') { out = { claimed: false, duplicate: true }; }
    else if (row && (row.status === 'uncertain' ||
        (row.status === 'processing' &&
          nowMs - Number(row.created_at_ms || 0) >= BRUTE_CLAIM_TTL_MS))) {
      // Audit36 #9: klaim processing yang lewat TTL = hasil
      // TIDAK PASTI (mungkin sudah terbuka). Pesan yang sama
      // tidak pernah dieksekusi ulang; admin kirim BUKA baru
      // untuk melihat daftar aktif terbaru.
      if (row.status !== 'uncertain')
        db.prepare("UPDATE brute_unblock_claims SET status='uncertain', result='uncertain' WHERE claim_key=?").run(key);
      out = { claimed: false, duplicate: true, uncertain: true };
    }
    else if (row && row.status === 'processing') {
      out = { claimed: false, duplicate: true, processing: true };
    } else {
    db.prepare(`INSERT INTO brute_unblock_claims (claim_key, status, phone, created_at_ms)
      VALUES (?,'processing',?,?)
      ON CONFLICT(claim_key) DO UPDATE SET status='processing',
        created_at_ms=excluded.created_at_ms, result=''`).run(key, phone, nowMs);
    out = { claimed: true };
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  return out;
}
function finishBruteUnblock(db, key, outcome) {
  if (outcome === 'done') {
    db.prepare(`UPDATE brute_unblock_claims SET status='done', result='done',
      finished_at_ms=? WHERE claim_key=?`).run(Date.now(), key);
  } else if (outcome === 'release') {
    db.prepare('DELETE FROM brute_unblock_claims WHERE claim_key=?').run(key);
  }
}
function groupActiveBlocks(blocks) {
  // Audit36 #2: baris IP-saja + MAC-saja (+baris aplikasi) untuk
  // perangkat yang sama digabung satu entri (union by IP/MAC),
  // daftar tidak dobel dan quote IP saja ikut membuka MAC
  // pasangannya (begitu pula sebaliknya).
  const rows = [];
  for (const b of blocks || []) {
    const ipRaw = b.ip || b.address;
    const ip = validIpv4(ipRaw) && ipRaw !== '0.0.0.0' ? ipRaw : '';
    const mac = validMac(b.mac) ? normMac(b.mac) : '';
    if (!ip && !mac) continue;
    rows.push({ ips: ip ? [ip] : [], macs: mac ? [mac] : [],
      routerIds: (b.routerId ?? b.router_id) != null && (b.routerId ?? b.router_id) !== ''
        ? [b.routerId ?? b.router_id] : [],
      label: b.label || b.router || '' });
  }
  const parent = rows.map((_, i) => i);
  const find = (x) => parent[x] === x ? x : (parent[x] = find(parent[x]));
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  const byKey = new Map();
  rows.forEach((r, i) => {
    for (const k of [...r.ips.map((x) => 'ip:' + x), ...r.macs.map((x) => 'mac:' + x)]) {
      if (byKey.has(k)) union(i, byKey.get(k)); else byKey.set(k, i);
    }
  });
  const groups = new Map();
  rows.forEach((r, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, { ips: [], macs: [], routerIds: [], labels: [] });
    const g = groups.get(root);
    for (const x of r.ips) if (!g.ips.includes(x)) g.ips.push(x);
    for (const x of r.macs) if (!g.macs.includes(x)) g.macs.push(x);
    for (const x of r.routerIds) if (!g.routerIds.map(String).includes(String(x))) g.routerIds.push(x);
    if (r.label && !g.labels.includes(r.label)) g.labels.push(r.label);
  });
  return [...groups.values()].map((g) => ({
    ip: g.ips[0] || '', mac: g.macs[0] || '',
    ips: g.ips, macs: g.macs,
    // Banyak router = buka di semua router (routerId null);
    // satu router = persis router itu.
    routerId: g.routerIds.length === 1 ? g.routerIds[0] : null,
    routerIds: g.routerIds,
    label: g.labels.join(', '),
  }));
}
/**
 * Handler BUKA. Semua efek lewat injeksi listBlocks/unblock agar
 * fixture brutal tanpa MikroTik live. unblock({ip}|{mac}) ->
 * {success, found} atau throw (timeout/gagal).
 */
async function handleBukaBlokir(dbIn, opts = {}) {
  ensureBruteUnblockSchema(dbIn);
  const db = dbIn;
  const parsed = parseBukaCommand(opts.text);
  if (!parsed) return { handled: false };
  const phone = String(opts.phone || '').replace(/\D/g, '');
  const nowMs = Number(opts.nowMs) || Date.now();
  if (opts.isAdmin !== true) {
    // Audit37 #3: penolakan lewat webhook diarahkan jujur,
    // tidak menyuruh mengulang BUKA di gateway yang sama.
    return { handled: true, executed: false, denied: true,
      reply: opts.fromWebhook
        ? '❌ Perintah BUKA lewat gateway webhook (Fonnte/Meta) tidak bisa membuktikan admin, jadi tidak dijalankan. Buka blokir dari panel admin, atau balas BUKA lewat nomor Baileys bila aktif.'
        : '❌ Perintah BUKA khusus admin terverifikasi. Tidak ada blokir yang dibuka.' };
  }
  if (opts.maintenance) {
    return { handled: true, executed: false, held: true,
      reply: '⏳ Sistem sedang pemeliharaan/restore; buka blokir ditahan dan belum dijalankan. Kirim BUKA lagi sesudah pemeliharaan selesai.' };
  }
  if (opts.waPaused) {
    return { handled: true, executed: false, held: true,
      reply: '⏸️ WhatsApp sedang dijeda (pause anti-spam); buka blokir belum dijalankan. Kirim BUKA lagi sesudah jeda dibuka.' };
  }
  const messageId = String(opts.messageId || '').trim();
  const claimKey = 'buka35:' + bruteFingerprint([
    phone, messageId || ('bucket:' + Math.floor(nowMs / 300000)),
    parsed.index ?? '', String(opts.quotedId || '')]);
  const claim = claimBruteUnblock(db, claimKey, phone, nowMs);
  if (!claim.claimed) {
    if (claim.uncertain) {
      return { handled: true, executed: false, duplicate: true, uncertain: true, held: true,
        reply: '⏳ Hasil pesan BUKA ini tidak pasti (proses sebelumnya terputus); pesan yang sama tidak dijalankan ulang. Ketik BUKA (pesan baru) untuk melihat daftar blokir aktif terbaru.' };
    }
    return { handled: true, executed: false, duplicate: true,
      reply: 'Pesan BUKA ini sudah pernah diproses; tidak dijalankan dua kali.' };
  }
  const done = (reply, extra = {}) => {
    finishBruteUnblock(db, claimKey, 'done');
    return { handled: true, reply, ...extra };
  };
  const release = (reply, extra = {}) => {
    finishBruteUnblock(db, claimKey, 'release');
    return { handled: true, reply, ...extra };
  };
  // MikroTik menggantung tidak boleh membuat BUKA tanpa
  // konfirmasi sama sekali (Imam 25 Des 19.34/19.35): batas
  // waktu jelas, sesudah itu balas jujur + klaim dilepas.
  const withTimeout = (fn, label) => {
    const ms = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 25000;
    let timer = null;
    return Promise.race([Promise.resolve().then(fn),
      new Promise((_, reject) => { timer = setTimeout(
        () => reject(new Error(label + ' melewati batas ' +
          Math.round(ms / 1000) + ' detik')), ms); })])
      .finally(() => clearTimeout(timer));
  };
  const listActive = async () => {
    if (typeof opts.listBlocks !== 'function') return null;
    const raw = await withTimeout(() => opts.listBlocks(), 'daftar blokir');
    // Wiring nyata boleh mengembalikan {items, partial,
    // failedRouters}: daftar sebagian tidak boleh mengaku
    // lengkap/kosong (Audit36 #1).
    if (raw && !Array.isArray(raw) && Array.isArray(raw.items)) {
      return { items: groupActiveBlocks(raw.items),
        partial: raw.partial === true,
        failedRouters: Array.isArray(raw.failedRouters) ? raw.failedRouters : [] };
    }
    return { items: groupActiveBlocks(raw), partial: false, failedRouters: [] };
  };
  const executeTarget = async (target) => {
    let active = null;
    try { active = await listActive(); }
    catch (e) {
      return release('⏳ Daftar blokir aktif belum terbaca (' +
        String(e.message || e).slice(0, 120) +
        '); buka blokir belum dijalankan, kirim BUKA lagi untuk mencoba ulang.',
        { executed: false, held: true });
    }
    const targetIps = new Set([...(target.ips || []), target.ip].filter((x) => validIpv4(x)));
    const targetMacs = new Set([...(target.macs || []), target.mac]
      .filter((x) => validMac(x)).map(normMac));
    if (active !== null) {
      const hits = active.items.filter((b) =>
        (b.ips || [b.ip]).some((x) => targetIps.has(x)) ||
        (b.macs || [b.mac]).some((x) => targetMacs.has(normMac(x))));
      if (!hits.length) {
        if (active.partial) {
          return release('⏳ Daftar blokir aktif hanya terbaca sebagian' +
            (active.failedRouters.length ? ' (router belum terbaca: ' +
              active.failedRouters.map((r) => String(r.name || r.id || 'router').slice(0, 40)).join(', ') + ')' : '') +
            '; sasaran belum bisa dipastikan sudah terbuka. Buka blokir belum dijalankan, kirim BUKA lagi sesudah router terbaca.',
            { executed: false, held: true, partial: true });
        }
        return done('ℹ️ ' + blockTargetLabel(target) +
          ' tidak ada di daftar blokir aktif (mungkin sudah dibuka). Tidak ada yang dijalankan.',
          { executed: false, notActive: true });
      }
      // Lengkapi SEMUA pasangan IP/MAC perangkat itu dari
      // catatan aktif (quote IP saja -> MAC pasangan ikut).
      const routerIds = new Set();
      for (const hit of hits) {
        for (const x of (hit.ips || [hit.ip])) if (validIpv4(x)) targetIps.add(x);
        for (const x of (hit.macs || [hit.mac])) if (validMac(x)) targetMacs.add(normMac(x));
        for (const x of (hit.routerIds || [])) routerIds.add(String(x));
      }
      target = { ...target, ip: [...targetIps][0] || '', mac: [...targetMacs][0] || '',
        ips: [...targetIps], macs: [...targetMacs],
        routerId: routerIds.size === 1 ? [...routerIds][0]
          : routerIds.size > 1 ? null : (target.routerId ?? null) };
    }
    const parts = [];
    for (const ip of targetIps) parts.push({ kind: 'ip', value: ip });
    for (const mac of targetMacs) parts.push({ kind: 'mac', value: mac });
    if (!parts.length) {
      return done('⚠️ Sasaran blokir tidak terbaca dari pesan itu. Balas pesan peringatan brute-force yang benar lalu ketik BUKA, atau ketik BUKA saja untuk daftar bernomor.',
        { executed: false });
    }
    const results = [];
    for (const part of parts) {
      try {
        const r = await withTimeout(() => opts.unblock(part.kind === 'ip'
          ? { ip: part.value, routerId: target.routerId }
          : { mac: part.value, routerId: target.routerId }), 'buka blokir');
        results.push({ ...part, ok: Boolean(r && r.success === true),
          found: r ? r.found : undefined,
          message: r && r.message ? String(r.message) : '' });
      } catch (e) {
        results.push({ ...part, ok: false, error: String(e.message || e) });
      }
    }
    const okParts = results.filter((r) => r.ok);
    const badParts = results.filter((r) => !r.ok);
    if (!badParts.length) {
      try {
        for (const ip of targetIps)
          db.prepare("UPDATE brute_alert_messages SET status='unblocked' WHERE ip=?").run(ip);
        for (const mac of targetMacs)
          db.prepare("UPDATE brute_alert_messages SET status='unblocked' WHERE mac=?").run(mac);
        db.prepare('DELETE FROM brute_unblock_pending WHERE phone=?').run(phone);
      } catch (_) {}
      return done('✅ Blokir dibuka: ' + blockTargetLabel(target) +
        '. Perangkat itu sudah boleh mencoba login lagi.',
        { executed: true, results });
    }
    if (okParts.length) {
      // Parsial: jujur, klaim dilepas agar retry aman membuka sisa.
      return release('⚠️ Buka blokir SEBAGIAN: ' +
        okParts.map((r) => (r.kind === 'ip' ? 'IP ' + r.value : 'MAC ' + normMac(r.value)) + ' terbuka').join(', ') +
        '; ' +
        badParts.map((r) => (r.kind === 'ip' ? 'IP ' + r.value : 'MAC ' + normMac(r.value)) + ' GAGAL').join(', ') +
        '. Belum berhasil penuh. Kirim BUKA lagi untuk mencoba membuka sisanya.',
        { executed: true, partial: true, results });
    }
    return release('❌ Buka blokir ' + blockTargetLabel(target) +
      ' gagal di MikroTik (' + String(badParts[0].error || badParts[0].message || 'tidak diketahui').slice(0, 140) +
      '). Belum ada yang terbuka; kirim BUKA lagi untuk mencoba ulang.',
      { executed: false, failed: true, results });
  };

  if (parsed.ip || parsed.mac) {
    return executeTarget({ ip: parsed.ip || '', mac: parsed.mac || '' });
  }
  const quotedId = String(opts.quotedId || '').trim();
  const quotedText = String(opts.quotedText || '').trim();
  if (parsed.index !== null) {
    const row = db.prepare('SELECT * FROM brute_unblock_pending WHERE phone=?').get(phone);
    if (!row || nowMs - Number(row.created_at_ms || 0) > 10 * 60 * 1000) {
      return done('⚠️ Daftar blokir belum diminta/sudah kedaluwarsa. Ketik BUKA saja dulu untuk daftar terbaru, lalu BUKA 1.',
        { executed: false });
    }
    let items = [];
    try { items = JSON.parse(row.items_json || '[]'); } catch (_) {}
    const target = items[parsed.index - 1];
    if (!target) {
      return done('⚠️ Nomor ' + parsed.index + ' tidak ada di daftar terakhir (' +
        items.length + ' blokir). Ketik BUKA untuk daftar terbaru.',
        { executed: false });
    }
    return executeTarget(target);
  }
  if (quotedId || quotedText) {
    if (quotedId) {
      const row = db.prepare('SELECT * FROM brute_alert_messages WHERE message_id=?').get(quotedId);
      if (row && (row.ip || row.mac)) {
        if (row.status === 'unblocked') {
          return done('ℹ️ Blokir pada peringatan itu sudah dibuka sebelumnya. Tidak dijalankan ulang.',
            { executed: false, alreadyUnblocked: true });
        }
        return executeTarget({ ip: row.ip || '', mac: row.mac || '',
          routerId: row.router_id || null });
      }
    }
    const parsedAlert = parseBruteAlertTargets(quotedText);
    if (!quotedText || !parsedAlert.isAlert) {
      return done('⚠️ Pesan yang dibalas bukan peringatan brute-force. Balas pesan peringatan yang benar lalu ketik BUKA, atau ketik BUKA saja untuk daftar bernomor. Tidak ada yang dijalankan.',
        { executed: false });
    }
    if (parsedAlert.ambiguous) {
      return done('⚠️ Peringatan itu memuat lebih dari satu IP/MAC, ambigu dan tidak ditebak. Ketik BUKA saja untuk daftar bernomor lalu pilih BUKA 1.',
        { executed: false, ambiguous: true });
    }
    if (parsedAlert.ipMalformed || parsedAlert.macMalformed) {
      return done('⚠️ Format IP/MAC pada peringatan itu rusak/tidak terbaca utuh; tidak ditebak. Ketik BUKA saja untuk daftar bernomor.',
        { executed: false, malformed: true });
    }
    const target = { ip: parsedAlert.ips[0] || '', mac: parsedAlert.macs[0] || '' };
    if (!target.ip && !target.mac) {
      return done('⚠️ IP/MAC tidak ditemukan pada peringatan itu. Ketik BUKA saja untuk daftar blokir bernomor. Tidak ada yang dijalankan.',
        { executed: false });
    }
    return executeTarget(target);
  }
  // Tanpa quote: daftar bernomor IP/MAC utuh (admin saja).
  let active = null;
  try { active = await listActive(); }
  catch (e) {
    return release('⏳ Daftar blokir aktif belum terbaca (' +
      String(e.message || e).slice(0, 120) + '); kirim BUKA lagi untuk mencoba ulang.',
      { executed: false, held: true });
  }
  if (active && active.partial) {
    return release('⏳ Daftar blokir aktif hanya terbaca sebagian' +
      (active.failedRouters.length ? ' (router belum terbaca: ' +
        active.failedRouters.map((r) => String(r.name || r.id || 'router').slice(0, 40)).join(', ') + ')' : '') +
      '; daftar bernomor belum ditampilkan agar tidak salah sasaran. Kirim BUKA lagi sesudah router terbaca.',
      { executed: false, held: true, partial: true });
  }
  if (!active || !active.items.length) {
    return done('✅ Tidak ada blokir brute-force aktif saat ini.', { executed: false });
  }
  const items = active.items.slice(0, 10);
  db.prepare(`INSERT INTO brute_unblock_pending (phone, items_json, created_at_ms)
    VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET
      items_json=excluded.items_json, created_at_ms=excluded.created_at_ms`)
    .run(phone, JSON.stringify(items), nowMs);
  const lines = items.map((b, i) => (i + 1) + '. ' + blockTargetLabel(b) +
    (b.label ? ' (' + String(b.label).slice(0, 40) + ')' : ''));
  return done('🔓 *Blokir brute-force aktif:*\n' + lines.join('\n') +
    '\n\nBalas *BUKA 1* untuk membuka nomor 1 (berlaku 10 menit).',
    { executed: false, listed: items.length });
}


module.exports = {
  ensureBruteUnblockSchema, bruteMaintenanceActive,
  BUKA_HINT, BUKA_HINT_WEBHOOK, BUKA_HINT_NOMOR,
  parseBukaCommand, validIpv4, validMac, normMac,
  maskIp, maskMac, maskBlockTarget, blockTargetLabel, parseBruteAlertTargets,
  extractQuotedAlert, recordBruteAlertMessage, bruteAlertHintText, isBukaAdminRole,
  groupActiveBlocks, handleBukaBlokir, claimBruteUnblock,
};
