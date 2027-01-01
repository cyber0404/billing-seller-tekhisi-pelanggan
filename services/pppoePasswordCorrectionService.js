'use strict';
/*
 * Koreksi password PPPoE Billing kelebihan "@" — lingkup sempit
 * keputusan Imam 1 Jan 2027:
 * - HANYA baris database yang nilainya PERSIS pola salah yang
 *   dimasukkan admin saat penerapan (wrongValue) dan secret
 *   MikroTik-nya terbukti PERSIS nilai benar tanpa "@"
 *   (correctValue, wrongValue wajib = "@" + correctValue)
 *   yang diubah, menjadi correctValue.
 * - Nilai lain apa pun tidak disentuh. MikroTik tidak pernah
 *   ditulis alat ini, sesi tidak dikick: pelanggan tidak DC.
 * - Pelanggan bernama Adang dikecualikan apa pun nilainya.
 *   Nama mengandung "adang" bukan kata utuh = ambigu, juga
 *   tidak diubah, dilaporkan jumlahnya saja.
 * - Nilai password tidak pernah masuk log/laporan/daftar ID.
 *   wrongValue/correctValue tidak ditanam di kode: admin
 *   memasukkannya saat dry-run/penerapan.
 */
const crypto = require('crypto');

// Pelanggan terverifikasi Imam 1 Jan 2027: jangan diubah
// passwordnya apa pun nilainya. Kecualikan persis username ini
// (tidak peka huruf), selain pengecualian nama Adang.
const EXCLUDED_USERNAMES = ['@@clg-adang69'];
function isExcludedUsername(username) {
  return EXCLUDED_USERNAMES.includes(
    String(username || '').trim().toLowerCase());
}
function normalizeName(v) {
  return String(v || '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
// 'persis' = ada kata utuh adang; 'ambigu' = mengandung adang
// di dalam kata lain; null = bukan.
function adangMatch(name) {
  const norm = normalizeName(name);
  if (!norm) return null;
  const tokens = norm.split(' ');
  if (tokens.includes('adang')) return 'persis';
  if (tokens.some((t) => t.includes('adang'))) return 'ambigu';
  return null;
}

function validatePattern(wrongValue, correctValue) {
  const wrong = String(wrongValue ?? '');
  const correct = String(correctValue ?? '');
  if (!correct || wrong !== '@' + correct) {
    throw new Error('Pola koreksi tidak sah: nilai salah wajib ' +
      'persis "@" + nilai benar, dan nilai benar tidak boleh kosong.');
  }
  return { wrong, correct };
}

/*
 * Klasifikasi satu pelanggan. secretRow null = secret tidak
 * ditemukan di router pelanggan itu.
 * Kelas: kosong | cocok-persis | kelebihan-at-terbukti |
 *        beda-lain | secret-hilang | dikecualikan-adang |
 *        ambigu-adang
 * Hanya kelebihan-at-terbukti yang boleh diubah, dan itu pun
 * hanya bila nilai database PERSIS wrongValue serta secret
 * PERSIS correctValue.
 */
function classifyCustomer(customer, secretRow, pattern) {
  const { wrong, correct } = validatePattern(
    pattern && pattern.wrongValue, pattern && pattern.correctValue);
  const dbPass = String((customer && customer.pppoe_password) ?? '');
  if (isExcludedUsername(customer && customer.pppoe_username)) {
    return 'dikecualikan-adang';
  }
  const adang = adangMatch(customer && customer.name);
  if (adang === 'persis') return 'dikecualikan-adang';
  if (adang === 'ambigu') return 'ambigu-adang';
  if (!dbPass) return 'kosong';
  if (!secretRow) return 'secret-hilang';
  const secretPass = String(secretRow.password ?? '');
  if (dbPass === wrong && secretPass === correct) {
    return 'kelebihan-at-terbukti';
  }
  if (dbPass === secretPass) return 'cocok-persis';
  return 'beda-lain';
}

const CLASSES = ['cocok-persis', 'kelebihan-at-terbukti', 'beda-lain',
  'secret-hilang', 'kosong', 'dikecualikan-adang', 'ambigu-adang'];

/*
 * Rencana murni dari baris pelanggan + secret per router.
 * customers: [{id,name,pppoe_username,pppoe_password,router_id}]
 * secretsByRouter: Map/object routerKey -> [{name,password}]
 * routerKeyOf(customer) -> kunci router efektif pelanggan.
 * Hasil hanya jumlah + daftar ID per kelas, tanpa nilai password.
 * Baris yang akan diubah disimpan terpisah di plan._applyRows
 * (id saja; nilai lama dibaca ulang saat transaksi).
 */
function buildPlan(customers, secretsByRouter, pattern, routerKeyOf) {
  validatePattern(pattern && pattern.wrongValue,
    pattern && pattern.correctValue);
  const counts = {};
  const ids = {};
  for (const c of CLASSES) { counts[c] = 0; ids[c] = []; }
  const secretIndex = new Map();
  const entries = secretsByRouter instanceof Map
    ? [...secretsByRouter.entries()]
    : Object.entries(secretsByRouter || {});
  for (const [routerKey, rows] of entries) {
    const byName = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const svc = String((r && r.service) || '').trim().toLowerCase();
      if (!['pppoe', 'any', ''].includes(svc)) continue;
      const name = String((r && r.name) || '').trim().toLowerCase();
      if (name && !byName.has(name)) byName.set(name, r);
    }
    secretIndex.set(String(routerKey), byName);
  }
  let total = 0;
  for (const cust of (Array.isArray(customers) ? customers : [])) {
    const username = String((cust && cust.pppoe_username) || '').trim();
    if (!username) continue;
    total++;
    const routerKey = String(routerKeyOf ? routerKeyOf(cust)
      : (cust.router_id ?? ''));
    const byName = secretIndex.get(routerKey);
    const secretRow = byName
      ? (byName.get(username.toLowerCase()) || null) : null;
    const cls = classifyCustomer(cust, secretRow, pattern);
    counts[cls]++;
    ids[cls].push(Number(cust.id));
  }
  return {
    total,
    counts,
    ids,
    applyIds: ids['kelebihan-at-terbukti'].slice(),
    excludedAdang: counts['dikecualikan-adang'],
    ambiguousAdang: counts['ambigu-adang']
  };
}

function ensureBackupTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pppoe_password_correction_backup (
    run_id TEXT NOT NULL,
    customer_id INTEGER NOT NULL,
    old_password TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    rolled_back_at TEXT,
    PRIMARY KEY (run_id, customer_id)
  )`);
}

/*
 * Terapkan rencana: satu transaksi, backup nilai lama per ID,
 * UPDATE hanya baris yang nilainya masih PERSIS wrongValue
 * (balapan edit = batal seluruhnya, rollback). MikroTik tidak
 * disentuh, sesi tidak dikick. Mengembalikan runId + jumlah.
 */
function applyPlan(db, plan, pattern, opts = {}) {
  const { wrong, correct } = validatePattern(
    pattern && pattern.wrongValue, pattern && pattern.correctValue);
  const applyIds = [...new Set((plan && plan.applyIds) || [])]
    .map(Number).filter((id) => Number.isInteger(id) && id > 0);
  const runId = String(opts.runId ||
    ('pppoe-pw-' + new Date().toISOString().replace(/[^0-9]/g, '')
      .slice(0, 14) + '-' + crypto.randomBytes(4).toString('hex')));
  ensureBackupTable(db);
  const tx = db.transaction(() => {
    const getRow = db.prepare(
      'SELECT id, name, pppoe_username, pppoe_password FROM customers WHERE id = ?');
    const insertBackup = db.prepare(
      `INSERT INTO pppoe_password_correction_backup
         (run_id, customer_id, old_password) VALUES (?, ?, ?)`);
    const update = db.prepare(
      'UPDATE customers SET pppoe_password = ? WHERE id = ? AND pppoe_password = ?');
    let changed = 0;
    for (const id of applyIds) {
      const row = getRow.get(id);
      if (!row) throw new Error(`Pelanggan #${id} tidak ditemukan; koreksi dibatalkan.`);
      // Pengecualian Adang diperiksa ulang di dalam transaksi.
      if (adangMatch(row.name) || isExcludedUsername(row.pppoe_username)) {
        throw new Error(`Pelanggan #${id} termasuk pengecualian nama; koreksi dibatalkan.`);
      }
      if (String(row.pppoe_password ?? '') !== wrong) {
        throw new Error(`Nilai pelanggan #${id} berubah sejak dry-run; koreksi dibatalkan, dry-run ulang.`);
      }
      insertBackup.run(runId, id, wrong);
      const res = update.run(correct, id, wrong);
      if (!res || res.changes !== 1) {
        throw new Error(`Update pelanggan #${id} tidak terbukti 1 baris; koreksi dibatalkan.`);
      }
      changed++;
    }
    return changed;
  });
  const changed = tx();
  return { runId, changed, applyIds };
}

/* Rollback satu run dari backup: hanya baris yang nilainya
   masih correctValue yang dikembalikan; beda = batal. */
function rollbackRun(db, runId, pattern) {
  const { wrong, correct } = validatePattern(
    pattern && pattern.wrongValue, pattern && pattern.correctValue);
  ensureBackupTable(db);
  const rows = db.prepare(
    `SELECT customer_id, old_password FROM pppoe_password_correction_backup
      WHERE run_id = ? AND rolled_back_at IS NULL`).all(String(runId));
  if (!rows.length) {
    throw new Error('Run koreksi tidak ditemukan atau sudah di-rollback.');
  }
  const tx = db.transaction(() => {
    const update = db.prepare(
      'UPDATE customers SET pppoe_password = ? WHERE id = ? AND pppoe_password = ?');
    let restored = 0;
    for (const r of rows) {
      if (String(r.old_password) !== wrong) {
        throw new Error('Backup run ini tidak cocok pola koreksi; rollback dibatalkan.');
      }
      const res = update.run(wrong, Number(r.customer_id), correct);
      if (!res || res.changes !== 1) {
        throw new Error(`Rollback pelanggan #${r.customer_id} gagal; nilai sekarang berubah.`);
      }
      restored++;
    }
    db.prepare(
      `UPDATE pppoe_password_correction_backup
          SET rolled_back_at = CURRENT_TIMESTAMP WHERE run_id = ?`)
      .run(String(runId));
    return restored;
  });
  return { runId: String(runId), restored: tx() };
}

/*
 * Audit dry-run live (baca-saja): baca pelanggan PPPoE dari DB,
 * secret tiap router efektif lewat fetchSecrets(routerId)
 * yang disediakan pemanggil. Router yang gagal dibaca =
 * secret-hilang jujur per pelanggan router itu + warning,
 * tidak ditebak. Tidak menulis apa pun.
 */
async function auditDryRun({ db, fetchSecrets, pattern, routerKeyOf }) {
  validatePattern(pattern && pattern.wrongValue,
    pattern && pattern.correctValue);
  const customers = db.prepare(
    `SELECT id, name, pppoe_username, pppoe_password, router_id
       FROM customers
      WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''`)
    .all();
  const routerKeys = [...new Set(customers.map((c) =>
    String(routerKeyOf ? routerKeyOf(c) : (c.router_id ?? ''))))];
  const secretsByRouter = new Map();
  const warnings = [];
  for (const key of routerKeys) {
    try {
      const rows = await fetchSecrets(key === '' ? null : key);
      if (!Array.isArray(rows)) throw new Error('daftar secret tidak terbaca');
      secretsByRouter.set(key, rows);
    } catch (e) {
      secretsByRouter.set(key, []);
      warnings.push(`Router ${key || 'default'}: secret gagal dibaca ` +
        `(${String((e && e.message) || e).slice(0, 120)}); ` +
        'pelanggannya dihitung secret-hilang, tidak diubah.');
    }
  }
  const plan = buildPlan(customers, secretsByRouter, pattern, routerKeyOf);
  return { ...plan, warnings, dryRun: true };
}

module.exports = {
  adangMatch, isExcludedUsername, EXCLUDED_USERNAMES,
  validatePattern, classifyCustomer, buildPlan,
  applyPlan, rollbackRun, auditDryRun, CLASSES
};
