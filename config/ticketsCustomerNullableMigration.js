'use strict';
/* Migrasi tickets.customer_id NOT NULL -> boleh NULL (tugas umum
   SOP tanpa pelanggan, Imam 2026-12-30). Dulu tugas umum disimpan
   customer_id=0 dan ditolak FOREIGN KEY karena pelanggan 0 tidak
   ada. Migrasi bangun-ulang tabel SQLite secara hati-hati:
   - hanya jalan bila kolom masih NOT NULL (idempotent);
   - backup VACUUM INTO dulu (rotasi 1 berkas migrasi ini);
   - transaksi tunggal, foreign_keys OFF selama bangun ulang,
     foreign_key_check wajib bersih sebelum COMMIT;
   - indeks/trigger pada tickets dibuat ulang persis;
   - sqlite_sequence (AUTOINCREMENT) dipertahankan;
   - gagal di tengah = ROLLBACK, tabel lama utuh.
   FK customer_id -> customers(id) ON DELETE CASCADE dipertahankan;
   yang berubah hanya NOT NULL dilepas. */
const fs = require('fs');
const path = require('path');

const NEW_TABLE = 'tickets_new_gobes_customer_nullable';
const BACKUP_PREFIX = 'billing-before-tickets-customer-nullable-';

function customerIdColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(tickets)').all()
      .find(c => c.name === 'customer_id') || null;
  } catch (_) { return null; }
}

function needsMigration(db) {
  const col = customerIdColumn(db);
  return !!(col && Number(col.notnull) === 1);
}

function backupDatabase(db, backupDir) {
  if (!backupDir) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `${BACKUP_PREFIX}${stamp}.db`);
  // VACUUM INTO: salinan konsisten termasuk isi WAL, tanpa
  // menghentikan server. Gagal backup = migrasi tidak jalan.
  db.prepare('VACUUM INTO ?').run(target);
  if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
    throw new Error('Backup database sebelum migrasi tiket gagal dibuat.');
  }
  return target;
}

function rotateBackups(backupDir, keepPath) {
  if (!backupDir || !keepPath) return;
  try {
    for (const name of fs.readdirSync(backupDir)) {
      if (name.startsWith(BACKUP_PREFIX) && name.endsWith('.db')) {
        const full = path.join(backupDir, name);
        if (full !== keepPath) { try { fs.unlinkSync(full); } catch (_) {} }
      }
    }
  } catch (_) {}
}

function migrateTicketsCustomerNullable(db, options = {}) {
  if (!needsMigration(db)) return { migrated: false, backupPath: null };
  const master = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='tickets'").get();
  if (!master || !master.sql) return { migrated: false, backupPath: null };
  // Definisi kolom customer_id: lepas NOT NULL saja, FK tetap.
  let newSql = String(master.sql)
    .replace(/CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?["'`\[]?tickets["'`\]]?/i,
      `CREATE TABLE ${NEW_TABLE}`)
    .replace(/(["'`\[]?customer_id["'`\]]?\s+INTEGER)\s+NOT\s+NULL/i, '$1');
  if (!newSql.includes(NEW_TABLE) ||
      /customer_id["'`\]]?\s+INTEGER\s+NOT\s+NULL/i.test(newSql)) {
    throw new Error('Skema tickets tidak dikenali; migrasi customer_id dibatalkan, data lama utuh.');
  }
  const columns = db.prepare('PRAGMA table_info(tickets)').all().map(c => c.name);
  if (!columns.length) return { migrated: false, backupPath: null };
  const colList = columns.map(c => `"${String(c).replace(/"/g, '""')}"`).join(', ');
  const dependents = db.prepare(
    `SELECT type, name, sql FROM sqlite_master
      WHERE tbl_name = 'tickets' AND type IN ('index','trigger')
        AND sql IS NOT NULL AND name NOT LIKE 'sqlite_autoindex%'`).all();
  const sequence = (() => {
    try {
      const row = db.prepare(
        "SELECT seq FROM sqlite_sequence WHERE name='tickets'").get();
      return row ? Number(row.seq) : null;
    } catch (_) { return null; }
  })();
  const backupPath = backupDatabase(db, options.backupDir);
  const fkWasOn = (() => {
    try { return Number(db.pragma('foreign_keys', { simple: true })) === 1; }
    catch (_) { return true; }
  })();
  try {
    db.pragma('foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`DROP TABLE IF EXISTS ${NEW_TABLE}`);
      db.exec(newSql);
      // customer_id 0 lama (bila pernah lolos FK mati) menjadi NULL
      // tugas umum; pelanggan asli tidak diubah.
      const selectList = columns.map(c => c === 'customer_id'
        ? 'CASE WHEN "customer_id" = 0 THEN NULL ELSE "customer_id" END'
        : `"${String(c).replace(/"/g, '""')}"`).join(', ');
      db.exec(`INSERT INTO ${NEW_TABLE} (${colList}) SELECT ${selectList} FROM tickets`);
      const before = db.prepare('SELECT COUNT(*) AS c FROM tickets').get().c;
      const after = db.prepare(`SELECT COUNT(*) AS c FROM ${NEW_TABLE}`).get().c;
      if (Number(before) !== Number(after)) {
        throw new Error('Jumlah tiket berubah saat migrasi; dibatalkan.');
      }
      db.exec('DROP TABLE tickets');
      db.exec(`ALTER TABLE ${NEW_TABLE} RENAME TO tickets`);
      for (const dep of dependents) db.exec(dep.sql);
      if (sequence !== null) {
        const upd = db.prepare(
          "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'tickets'")
          .run(sequence);
        if (!upd.changes) {
          db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('tickets', ?)")
            .run(sequence);
        }
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) {
        throw new Error('foreign_key_check menemukan ' + violations.length +
          ' pelanggaran sesudah migrasi tiket; dibatalkan.');
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  } finally {
    try { db.pragma(`foreign_keys = ${fkWasOn ? 'ON' : 'OFF'}`); } catch (_) {}
  }
  rotateBackups(options.backupDir, backupPath);
  return { migrated: true, backupPath };
}

module.exports = { migrateTicketsCustomerNullable, needsMigration, BACKUP_PREFIX };
