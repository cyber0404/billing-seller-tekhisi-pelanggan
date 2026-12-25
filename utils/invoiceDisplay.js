'use strict';
/* Label tampilan kolom "Dibayar Oleh" + catatan tagihan.
   Data tersimpan tidak diubah (jalur pembayaran tidak disentuh);
   teks debug/Inggris lama diterjemahkan dan potongan debug
   (ref/token/idempotency/JSON/false) tidak ditampilkan. */

const KOSONG = /^(|-|false|true|null|undefined|nan|\[object object\]|n\/a)$/i;

function bersihDasar(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return '';
  let s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (KOSONG.test(s)) return '';
  if (/^[{[]/.test(s)) return ''; /* JSON mentah bukan label manusia */
  return s;
}

/* Potongan debug di dalam catatan: "ref=...", "token: ...",
   idempotency key, payload, dsb. dibuang per segmen. */
function segmenDebug(s) {
  return /(^|\b)(ref|reference|trx|transaction[_ ]?id|order[_ ]?id|external[_ ]?id|idempotency|token|payload|debug|signature|hash|uuid|request[_ ]?id|trace[_ ]?id)\s*[:=]/i
    .test(s) || /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(s);
}

function terjemahkan(s) {
  let out = s;
  out = out.replace(/^paid via whatsapp command(\s*\(nominal[^)]*\))?$/i,
    'Dibayar lewat perintah WhatsApp');
  out = out.replace(/^paid via telegram command(\s*\(nominal[^)]*\))?$/i,
    'Dibayar lewat perintah Telegram');
  out = out.replace(/^otomatis via webhook\s+(.+)$/i,
    'Otomatis lewat $1');
  out = out.replace(/^via\s+(admin|kasir|kolektor)\s+apk(?:\s+native)?\s*\(([^)]+)\)$/i,
    '$1 lewat aplikasi ($2)');
  out = out.replace(/^via\s+(admin|kasir|kolektor)\s+apk(?:\s+native)?$/i,
    '$1 lewat aplikasi');
  out = out.replace(/^via\s+kolektor\s+(.+)$/i, 'Kolektor $1');
  out = out.replace(/^agent\s+/i, 'Seller ');
  out = out.replace(/^wa bot admin$/i, 'Admin lewat WhatsApp');
  out = out.replace(/^admin wa bot$/i, 'Admin lewat WhatsApp');
  out = out.replace(/^telegram bot admin$/i, 'Admin lewat Telegram');
  out = out.replace(/^admin telegram bot$/i, 'Admin lewat Telegram');
  out = out.replace(/^gateway\s+/i, 'Otomatis lewat ');
  out = out.replace(/\bwebhook\b/gi, 'notifikasi otomatis');
  return out.trim();
}

function paidByLabel(value) {
  const s = bersihDasar(value);
  if (!s) return '-';
  /* Nama orang yang kebetulan mengandung kata debug tidak dibuang
     utuh; hanya label yang seluruhnya potongan debug. */
  if (segmenDebug(s) && !/\s/.test(s.replace(/[:=].*$/, ''))) return '-';
  return terjemahkan(s) || '-';
}

function invoiceNotesLabel(value) {
  const raw = bersihDasar(value);
  if (!raw) return '';
  const bagian = raw.split(/\s*\|\s*/)
    .map((x) => bersihDasar(x))
    .filter(Boolean)
    .filter((x) => !segmenDebug(x))
    .map(terjemahkan)
    .filter(Boolean);
  /* Segmen sama berulang (catatan ditempel tiap lunas lagi)
     tampil sekali. */
  const unik = [...new Set(bagian.map((x) => x.toLowerCase()))]
    .map((k) => bagian.find((x) => x.toLowerCase() === k));
  return unik.join(' • ');
}

/* ── Laporan Kasir: definisi penerima kasir yang sama dengan
   kolom penerima di Tagihan (paid_by_name apa adanya).
   Dulu laporan hanya cocok PERSIS "Kasir Nama (@username)"
   dari akun kasir saat ini, padahal pembayaran kasir yang
   sama tercatat dalam bentuk lain yang sah di Tagihan:
   "Kasir Nama" (kas masuk web/API saldo pelanggan), nama
   saja / username saja (diterima-oleh diisi admin, riwayat
   APK), "Kasir username (@username)" (nama kosong di APK),
   huruf/spasi beda, nama terkuotasi, nama/username kasir
   berubah sesudah pembayaran, sampai label generik "Kasir".
   Akibatnya Laporan Kasir Rp0/0 padahal Tagihan penuh.
   Pencocokan laporan (baca saja, jalur bayar tidak diubah):
   - alias persis ternormalisasi (huruf kecil, spasi rapat)
     dari nama+username kasir dalam semua bentuk di atas;
   - pola "kasir % (@username)" (nama berubah) dan
     "kasir nama (@%)" (username berubah), hanya bila
     nama/username itu unik antar-kasir;
   - alias yang diklaim >1 kasir (nama sama, "Kasir"
     generik) tidak diatribusikan ke kasir terpilih,
     tetapi tetap terhitung sekali di Semua Kasir;
   - Semua Kasir juga menghitung label "Kasir ..." apa
     pun, termasuk akun yang sudah dihapus/berganti nama;
   - label polos cadangan sistem (Admin/QRIS/Seller/dll)
     tidak pernah jadi alias kasir, dan "Agent/Kolektor
     Nama (@username)" tidak ikut hanya karena username
     kebetulan sama dengan username kasir. */
const CASHIER_RESERVED_ACTORS = new Set([
  'admin', 'kasir', 'seller', 'agent', 'kolektor', 'collector',
  'qris', 'sistem', 'gateway', 'saldo pelanggan', 'wa bot admin',
  'telegram bot admin', 'admin wa bot', 'admin telegram bot'
]);

function normalizeCashierActor(value) {
  return bersihDasar(value).toLowerCase();
}
function cleanCashierName(value) {
  let s = bersihDasar(value);
  while (s.length >= 2 &&
      ((s[0] === '"' && s[s.length - 1] === '"') ||
       (s[0] === "'" && s[s.length - 1] === "'") ||
       (s[0] === '“' && s[s.length - 1] === '”'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}
function cashierIdentity(cashier) {
  const name = cleanCashierName(cashier && cashier.name);
  const username = bersihDasar(cashier && cashier.username)
    .replace(/^@+/, '').trim();
  /* Nama akun bisa sudah berawalan "Kasir " (mis. "Kasir Satu");
     inti namanya dipakai juga agar "Kasir Satu" dan
     "Kasir Kasir Satu (@..)" sama-sama dikenali. */
  const core = name.replace(/^kasir\s+/i, '').trim() || name;
  return { name, core, username };
}
function cashierCanonicalActor(cashier) {
  const { name, username } = cashierIdentity(cashier);
  if (!name && !username) return '';
  return ('Kasir ' + name +
    (username ? ' (@' + username + ')' : '')).trim();
}
function cashierActorAliases(cashier) {
  const { name, core, username } = cashierIdentity(cashier);
  const out = new Set(['kasir']);
  const names = [...new Set([name, core].filter(Boolean))];
  for (const nm of names) {
    out.add(normalizeCashierActor('Kasir ' + nm));
    out.add(normalizeCashierActor('Kasir "' + nm + '"'));
    out.add(normalizeCashierActor("Kasir '" + nm + "'"));
    if (username) {
      out.add(normalizeCashierActor('Kasir ' + nm + ' (@' + username + ')'));
      out.add(normalizeCashierActor('Kasir "' + nm + '" (@' + username + ')'));
      if (!CASHIER_RESERVED_ACTORS.has(normalizeCashierActor(nm))) {
        out.add(normalizeCashierActor(nm + ' (@' + username + ')'));
      }
      out.add(normalizeCashierActor(
        'Kasir ' + nm + ' (@' + username + ') (APK Native)'));
    }
    /* Nama polos = penerima yang diisi admin di Tagihan;
       cadangan sistem tidak boleh diklaim kasir. */
    const bare = normalizeCashierActor(nm);
    if (bare.length >= 2 && !CASHIER_RESERVED_ACTORS.has(bare)) out.add(bare);
  }
  if (username) {
    out.add(normalizeCashierActor('Kasir ' + username));
    out.add(normalizeCashierActor('Kasir ' + username + ' (@' + username + ')'));
    out.add(normalizeCashierActor('@' + username));
    const bareUser = normalizeCashierActor(username);
    if (bareUser.length >= 2 && !CASHIER_RESERVED_ACTORS.has(bareUser)) {
      out.add(bareUser);
    }
  }
  return [...out].filter(Boolean);
}
function likeEscapeCashier(value) {
  return String(value).replace(/[\\%_]/g, (ch) => '\\' + ch);
}
/* { aliases, patterns } untuk laporan: selectedCashier null =
   Semua Kasir. patterns adalah pola LIKE ternormalisasi. */
function cashierReportMatch(allCashiers, selectedCashier) {
  const all = Array.isArray(allCashiers) ? allCashiers : [];
  const owners = new Map();
  const perCashier = all.map((c) => cashierActorAliases(c));
  perCashier.forEach((aliases, idx) => {
    for (const a of aliases) {
      if (!owners.has(a)) owners.set(a, new Set());
      owners.get(a).add(idx);
    }
  });
  const nameCount = new Map();
  const userCount = new Map();
  for (const c of all) {
    const { core, username } = cashierIdentity(c);
    if (core) nameCount.set(core.toLowerCase(),
      (nameCount.get(core.toLowerCase()) || 0) + 1);
    if (username) userCount.set(username.toLowerCase(),
      (userCount.get(username.toLowerCase()) || 0) + 1);
  }
  const patternsFor = (c, { requireUnique }) => {
    const { core, username } = cashierIdentity(c);
    const pats = [];
    if (username && (!requireUnique ||
        userCount.get(username.toLowerCase()) === 1)) {
      pats.push('kasir % (@' + likeEscapeCashier(username.toLowerCase()) + ')');
    }
    if (core && (!requireUnique ||
        nameCount.get(core.toLowerCase()) === 1)) {
      pats.push('kasir ' + likeEscapeCashier(core.toLowerCase()) + ' (@%)');
      if (!CASHIER_RESERVED_ACTORS.has(core.toLowerCase())) {
        pats.push(likeEscapeCashier(core.toLowerCase()) + ' (@%)');
      }
    }
    return pats;
  };
  if (!selectedCashier) {
    return {
      aliases: [...new Set(perCashier.flat())],
      /* Label kasir apa pun tetap pembayaran kasir walau
         akunnya sudah dihapus / namanya sudah berganti. */
      patterns: [...new Set(['kasir %',
        ...all.flatMap((c) => patternsFor(c, { requireUnique: false }))])]
    };
  }
  const selIdx = all.findIndex((c) => c === selectedCashier ||
    (selectedCashier.id != null && c && c.id != null &&
     Number(c.id) === Number(selectedCashier.id)));
  const canonical = normalizeCashierActor(
    cashierCanonicalActor(selectedCashier));
  const own = selIdx >= 0 ? perCashier[selIdx]
    : cashierActorAliases(selectedCashier);
  return {
    aliases: own.filter((a) => a === canonical ||
      !owners.has(a) || owners.get(a).size === 1),
    patterns: [...new Set(patternsFor(selectedCashier,
      { requireUnique: true }))]
  };
}
function safeCashierColumn(column) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(String(column || ''))
    ? column : 'paid_by_name';
}
/* Normalisasi SQL sama persis normalizeCashierActor:
   huruf kecil + tab/newline jadi spasi + spasi rapat. */
function cashierActorSql(column) {
  let expr = `COALESCE(${safeCashierColumn(column)}, '')`;
  for (const ch of ['char(9)', 'char(10)', 'char(13)']) {
    expr = `REPLACE(${expr}, ${ch}, ' ')`;
  }
  for (let i = 0; i < 5; i++) expr = `REPLACE(${expr}, '  ', ' ')`;
  return `LOWER(TRIM(${expr}))`;
}
function cashierActorMatchSql(column, match) {
  const aliases = (match && match.aliases) || [];
  const patterns = (match && match.patterns) || [];
  const expr = cashierActorSql(column);
  const parts = [];
  const params = [];
  if (aliases.length) {
    parts.push(`${expr} IN (${aliases.map(() => '?').join(',')})`);
    params.push(...aliases);
  }
  for (const p of patterns) {
    parts.push(`${expr} LIKE ? ESCAPE '\\'`);
    params.push(p);
  }
  return { sql: parts.length ? '(' + parts.join(' OR ') + ')' : '1=0', params };
}
/* Catatan topup lama berawalan "<penerima kasir>: ...". */
function cashierNotePrefixMatchSql(column, match) {
  const aliases = (match && match.aliases) || [];
  const patterns = (match && match.patterns) || [];
  const expr = cashierActorSql(column);
  const parts = [];
  const params = [];
  for (const a of aliases) {
    parts.push(`substr(${expr}, 1, ?) = ?`);
    params.push(a.length + 1, a + ':');
  }
  for (const p of patterns) {
    parts.push(`${expr} LIKE ? ESCAPE '\\'`);
    params.push(p + ':%');
  }
  return { sql: parts.length ? '(' + parts.join(' OR ') + ')' : '1=0', params };
}

module.exports = { paidByLabel, invoiceNotesLabel,
  normalizeCashierActor, cashierCanonicalActor, cashierActorAliases,
  cashierReportMatch, cashierActorSql, cashierActorMatchSql,
  cashierNotePrefixMatchSql };
