'use strict';
/* Tugas Teknisi: migrasi FK + integrasi database asli lokal.
   Bukan bukti live/HP fisik/WA asli.
   Jalankan:
   NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/tugas-teknisi-fk-migrasi-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const Database = require('better-sqlite3');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const { migrateTicketsCustomerNullable } =
  require('../config/ticketsCustomerNullableMigration');

function fixtureDb() {
  const db = new Database(':memory:');
  db.function('NOW_LOCAL', () => '2026-12-30 11:00:00');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, phone TEXT DEFAULT '', address TEXT DEFAULT '',
      area TEXT DEFAULT '');
    CREATE TABLE technicians (id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT, password TEXT, name TEXT, phone TEXT DEFAULT '',
      area TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
    CREATE TABLE tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      subject TEXT NOT NULL, message TEXT NOT NULL,
      status TEXT DEFAULT 'open',
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      technician_notes TEXT DEFAULT '', photos TEXT DEFAULT '',
      photo_metadata TEXT DEFAULT '', customer_photos TEXT DEFAULT '',
      customer_photo_metadata TEXT DEFAULT '',
      priority TEXT DEFAULT 'normal', category TEXT DEFAULT '',
      scheduled_at DATETIME, due_at DATETIME, source TEXT DEFAULT '',
      is_emergency INTEGER DEFAULT 0, started_trip_at DATETIME,
      arrived_at DATETIME, work_started_at DATETIME,
      completed_at DATETIME, completion_notes TEXT DEFAULT '',
      checklist_json TEXT DEFAULT '', client_ticket_id TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE INDEX idx_tickets_tech_status ON tickets(technician_id, status);
    CREATE TRIGGER trg_tickets_touch AFTER UPDATE ON tickets
      BEGIN SELECT 1; END;
    CREATE TABLE tech_ticket_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER, event_type TEXT, note TEXT DEFAULT '',
      lat REAL, lng REAL, created_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE TABLE tech_ticket_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER, phase TEXT, file_path TEXT,
      captured_at DATETIME, lat REAL, lng REAL,
      created_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE tech_ticket_materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER, item_id INTEGER, quantity INTEGER,
      unit TEXT, note TEXT DEFAULT '');
    INSERT INTO customers (id,name,phone,address,area)
      VALUES (1,'ASEP','0812','Mendem','Utara'),(2,'Budi','0813','Lain','Selatan');
    INSERT INTO technicians (id,username,password,name,area,is_active) VALUES
      (1,'tek1','x','Teknisi Aktif','Utara',1),
      (2,'tek2','x','Teknisi Legacy','Utara','aktif'),
      (3,'tek3','x','Teknisi Nonaktif','Utara',0);
    INSERT INTO tickets (id,customer_id,subject,message,status,technician_id,category,source)
      VALUES (10,1,'Internet mati','Keluhan ASEP','open',NULL,'','customer'),
             (11,2,'Perbaikan ODP','Tugas perbaikan','In Progress',3,'perbaikan','admin');
    INSERT INTO tech_ticket_events (ticket_id,technician_id,event_type,lat,lng)
      VALUES (11,3,'arrived',-7.3,108.2);
    INSERT INTO tech_ticket_photos (ticket_id,phase,file_path,lat,lng)
      VALUES (11,'before','/uploads/tech/before.jpg',-7.3,108.2),
             (11,'after','javascript:alert(1)',0,0);
  `);
  // Baris legacy customer_id=0 + celah sequence.
  db.pragma('foreign_keys = OFF');
  db.prepare(`INSERT INTO tickets (id,customer_id,subject,message,status,category,source)
    VALUES (12,0,'Tugas lama','Umum lama','open','umum','admin-sop')`).run();
  db.prepare(`INSERT INTO tickets (id,customer_id,subject,message,status)
    VALUES (20,1,'Hapus','x','open')`).run();
  db.prepare('DELETE FROM tickets WHERE id=20').run();
  db.pragma('foreign_keys = ON');
  return db;
}

test('migrasi customer_id nullable: backup, data/anak/index/trigger/sequence utuh, idempotent', () => {
  const db = fixtureDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-mig-'));
  try {
    fs.writeFileSync(path.join(dir,
      'billing-before-tickets-customer-nullable-lama.db'), 'lama');
    const out = migrateTicketsCustomerNullable(db, { backupDir: dir });
    assert.equal(out.migrated, true);
    assert.ok(fs.existsSync(out.backupPath));
    assert.ok(fs.statSync(out.backupPath).size > 0);
    const backups = fs.readdirSync(dir)
      .filter(n => n.startsWith('billing-before-tickets-customer-nullable-'));
    assert.equal(backups.length, 1, 'rotasi menyisakan 1 backup migrasi');
    const col = db.prepare('PRAGMA table_info(tickets)').all()
      .find(c => c.name === 'customer_id');
    assert.equal(col.notnull, 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM tickets').get().c, 3);
    assert.equal(db.prepare('SELECT customer_id FROM tickets WHERE id=12').get().customer_id, null);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM tech_ticket_events').get().c, 1);
    assert.ok(db.prepare(`SELECT name FROM sqlite_master
      WHERE type='index' AND name='idx_tickets_tech_status'`).get());
    assert.ok(db.prepare(`SELECT name FROM sqlite_master
      WHERE type='trigger' AND name='trg_tickets_touch'`).get());
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    // FK tetap hidup: NULL boleh, pelanggan asing ditolak, cascade jalan.
    const ins = db.prepare(`INSERT INTO tickets (customer_id,subject,message)
      VALUES (NULL,'Umum baru','cek jalur')`).run();
    assert.ok(Number(ins.lastInsertRowid) > 20, 'sequence dipertahankan');
    assert.throws(() => db.prepare(
      `INSERT INTO tickets (customer_id,subject,message) VALUES (999,'x','y')`).run(),
      /FOREIGN KEY/);
    db.prepare('DELETE FROM customers WHERE id=1').run();
    assert.equal(db.prepare('SELECT COUNT(*) c FROM tickets WHERE id=10').get().c, 0);
    assert.ok(db.prepare('SELECT id FROM tickets WHERE customer_id IS NULL').get());
    const again = migrateTicketsCustomerNullable(db, { backupDir: dir });
    assert.equal(again.migrated, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('service: buat umum NULL idempotent, validasi ketat, pool wilayah, update atomik', () => {
  const db = fixtureDb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-svc-'));
  migrateTicketsCustomerNullable(db, { backupDir: dir });
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request.endsWith('config/database') || request === './database') return db;
    if (request.endsWith('config/settingsManager') || request === './settingsManager') {
      return { getSetting: (k, d) => d };
    }
    if (request.endsWith('services/adminService')) {
      return { cleanPersonName: (v) => String(v || '').replace(/^"|"$/g, '') };
    }
    if (request.endsWith('services/techStockReportService')) {
      return { validTicketStockReport: () => null };
    }
    return originalLoad.apply(this, arguments);
  };
  let techTaskSvc; let ticketSvc; let techSvc;
  try {
    for (const mod of ['../services/techTaskService',
      '../services/ticketService', '../services/techService']) {
      delete require.cache[require.resolve(mod)];
    }
    techTaskSvc = require('../services/techTaskService');
    ticketSvc = require('../services/ticketService');
    techSvc = require('../services/techService');
  } finally {
    Module._load = originalLoad;
  }
  try {
    const task = techTaskSvc.createGeneralTask({
      kind: 'cek-jalur', subject: 'Cek ODP Mendem',
      message: 'Foto sebelum/sesudah', technician_id: '',
      priority: 'tinggi', scheduled_at: '2026-12-31T08:00',
      client_request_id: 'req-test-1234'
    });
    assert.equal(task.customer_id, null);
    assert.equal(task.category, 'cek-jalur');
    assert.equal(task.priority, 'high');
    assert.equal(task.due_at, '2026-12-31 08:00:00');
    const dup = techTaskSvc.createGeneralTask({
      kind: 'cek-jalur', subject: 'Cek ODP Mendem',
      message: 'Foto sebelum/sesudah', client_request_id: 'req-test-1234'
    });
    assert.equal(dup.id, task.id);
    assert.equal(dup.duplicate, true);
    assert.throws(() => techTaskSvc.createGeneralTask({
      kind: 'asing', subject: 'x', message: 'y' }), /Jenis tugas tidak valid/);
    assert.throws(() => techTaskSvc.createGeneralTask({
      kind: 'umum', subject: 'x', message: 'y', technician_id: '3abc' }),
      /Teknisi tidak valid/);
    assert.throws(() => techTaskSvc.createGeneralTask({
      kind: 'umum', subject: 'x', message: 'y', technician_id: 3 }),
      /nonaktif/);
    assert.throws(() => ticketSvc.createTicket(999, 'x', 'y'),
      /Pelanggan yang dipilih tidak ditemukan/);
    assert.throws(() => ticketSvc.createTicket('abc', 'x', 'y'),
      /Pelanggan tidak valid/);
    // Pool teknisi wilayah terbatas melihat tugas umum.
    const pool = techSvc.getOpenTickets(1);
    assert.ok(pool.some(t => t.id === task.id &&
      /Tugas Umum/.test(t.customer_name)));
    // Daftar + cari langsung + statistik global bukan filter.
    const found = techTaskSvc.listTechTasksPage({ q: 'asep' });
    assert.ok(found.tasks.some(t => t.id === 10));
    const stats = techTaskSvc.techTaskStats();
    assert.ok(stats.total >= 4 && stats.general >= 2);
    // Perbaikan berpelanggan: bukan keluhan, tetapi tetap
    // berpelanggan (checklist pelanggan, anomali teknisi
    // 31 Des); foto javascript dibuang.
    const repair = techTaskSvc.listTechTasksPage({ q: 'Perbaikan ODP' }).tasks[0];
    assert.equal(repair.is_consumer, true);
    assert.equal(repair.checklist_type, 'pelanggan');
    assert.equal(repair.after_photos.length, 0);
    assert.equal(repair.status_key, 'in_progress');
    // Simpan tanpa ubah prioritas/status legacy tidak berubah sendiri,
    // teknisi nonaktif lama tidak dilepas diam-diam.
    const noChange = techTaskSvc.updateTechTask(11, {
      technician_id: '3', priority: 'normal', status: 'in_progress' });
    assert.equal(noChange.changed, false);
    assert.equal(noChange.after.technician_id, 3);
    // Penugasan baru ke nonaktif ditolak atomik.
    assert.throws(() => techTaskSvc.updateTechTask(task.id, {
      technician_id: '3', priority: 'urgent', status: 'open' }), /nonaktif/);
    assert.equal(ticketSvc.getTicketById(task.id).priority, 'high');
    // Batal tugas umum; keluhan konsumen ditolak.
    const cancelled = techTaskSvc.cancelGeneralTask(task.id, 'Jadwal berubah');
    assert.equal(cancelled.after.status, 'cancelled');
    assert.throws(() => techTaskSvc.cancelGeneralTask(10, 'alasan cukup'),
      /Keluhan konsumen/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kontrak statis: wiring migrasi, partial, menu, error manusiawi', () => {
  const database = read('config/database.js');
  assert.match(database, /ticketsCustomerNullableMigration/);
  assert.match(database, /customer_id INTEGER REFERENCES customers\(id\) ON DELETE CASCADE/);
  const routes = read('routes/adminPortal.js');
  assert.match(routes, /router\.get\('\/tech-tasks', requireAdminSession, restrictToAdmin, \(req, res\)/);
  assert.doesNotMatch(routes, /router\.post\('\/tech-tasks\/create', requireAdminSession, restrictToAdmin,\s*\n\s*requireSidebarMenuAccess/);
  assert.match(routes, /partial/);
  assert.match(routes, /_techTaskForm/);
  assert.match(routes, /retry-notify/);
  const view = read('views/admin/tech_tasks.ejs');
  assert.match(view, /partials\/tech_tasks_list/);
  assert.match(view, /client_request_id/);
  assert.match(view, /Pencarian langsung gagal/);
  const sidebar = read('services/sidebarMenuService.js');
  assert.match(sidebar, /isPremiumMenu\(menu\.key\)/);
});
