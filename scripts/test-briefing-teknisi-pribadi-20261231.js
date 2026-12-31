'use strict';
const assert = require('assert');
const fs = require('fs');
const Database = require('better-sqlite3');
const b = require('../services/morningBriefingService');
const today = b._internals.jakartaDateString();
const yesterday = b._internals.addDaysDateString(today, -1);

const dbx = new Database(':memory:');
dbx.exec(`
CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER, subject TEXT, status TEXT,
  technician_id INTEGER, scheduled_at TEXT, due_at TEXT, completed_at TEXT,
  created_at TEXT, updated_at TEXT);
CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
  employee_name TEXT, check_in_time TEXT, check_out_time TEXT);
INSERT INTO technicians VALUES (1,'AYUNG SIHAB','6281','Utara',1),(2,'TEK LAIN','6282','Selatan',1);
INSERT INTO customers VALUES (10,'Budi','Utara'),(11,'Sari','Selatan'),(12,'Rina','Utara');
INSERT INTO tickets VALUES
 (1,10,'Internet mati','in_progress',1,'${today} 09:00:00',NULL,NULL,'${today} 06:00:00','${today} 06:00:00'),
 (2,12,'RX lemah','open',1,NULL,NULL,NULL,'${yesterday} 10:00:00','${yesterday} 10:00:00'),
 (3,11,'Tugas teknisi lain','open',2,NULL,NULL,NULL,'${today} 06:00:00','${today} 06:00:00'),
 (4,10,'Selesai hari ini','resolved',1,NULL,NULL,'${today} 15:00:00','${today} 08:00:00','${today} 15:00:00'),
 (5,11,'Selesai kemarin','resolved',1,NULL,NULL,'${yesterday} 15:00:00','${yesterday} 08:00:00','${yesterday} 15:00:00'),
 (6,12,'Gangguan wilayah belum ada teknisi','open',NULL,NULL,NULL,NULL,'${today} 05:00:00','${today} 05:00:00'),
 (7,11,'Gangguan wilayah lain','open',NULL,NULL,NULL,NULL,'${today} 05:00:00','${today} 05:00:00');
INSERT INTO attendance VALUES
 (1,'technician',1,'AYUNG SIHAB','${yesterday} 07:00:00',NULL),
 (2,'technician',2,'TEK LAIN','${today} 07:00:00','${today} 16:00:00');
`);

const metricsOk = { network: { categories: {
  pppoeSecrets: { online: 150, enabled: 157 },
  apVoucher: { available: true } },
  acsConfigured: true, acsAvailable: true, offlineAcs: 0,
  criticalCount: 0, weakCount: 0, nocAlerts: [] }, olt: null };

const pagi = b.formatTechBriefing(
  { id: 1, name: 'AYUNG SIHAB' }, 'pagi', today, metricsOk, dbx);
assert.ok(pagi.includes('BRIEFING PAGI TEKNISI — GOBES NET'));
assert.ok(pagi.includes('Tugas Kakak hari ini: 1 tugas'));
assert.ok(pagi.includes('1. Budi — Internet mati (sedang dikerjakan)'));
assert.ok(pagi.includes(
  'Gangguan wilayah Kakak: 1 tiket belum ada teknisi'));
assert.ok(pagi.includes(
  `Absensi Kakak: sesi ${yesterday} belum absen pulang`));
assert.ok(pagi.includes('Kondisi jaringan: normal'));
assert.ok(pagi.startsWith('Ini pesan sistem Billing Gobes Net.\n\n' +
  'Assalamualaikum, selamat pagi Kak AYUNG SIHAB.\n' +
  'Semangat bekerja hari ini, jaga keselamatan dan kesehatan.\n\n' +
  'BRIEFING PAGI TEKNISI — GOBES NET\n'));
assert.ok(pagi.endsWith(
  'Buka aplikasi teknisi untuk absen dan melihat tugas.\n' +
  'Salam, Tim Gobes Net'));
assert.ok(!pagi.includes('Tugas teknisi lain'));
assert.ok(!pagi.includes('Gangguan wilayah lain'));
assert.ok(!/Total|CPU|RAM|ULANG TAHUN|Rp/.test(pagi));

// Sore: selesai HARI INI (bukan kemarin), sisa tugas dia.
dbx.prepare("UPDATE attendance SET check_out_time=? WHERE id=1")
  .run(`${today} 16:30:00`);
const sore = b.formatTechBriefing(
  { id: 1, name: 'AYUNG SIHAB' }, 'sore', today, metricsOk, dbx);
assert.ok(sore.includes('BRIEFING SORE TEKNISI — GOBES NET'));
assert.ok(sore.includes('Tugas Kakak selesai hari ini: 1 tugas'));
assert.ok(sore.includes('Budi — Selesai hari ini'));
assert.ok(!sore.includes('Selesai kemarin'));
assert.ok(sore.includes('Sisa tugas Kakak: 2 tugas'));
assert.ok(sore.includes('Absensi Kakak: sudah absen pulang'));
assert.ok(sore.startsWith('Ini pesan sistem Billing Gobes Net.\n\n' +
  'Assalamualaikum, selamat sore Kak AYUNG SIHAB.\n' +
  'Terima kasih atas kerja keras Kakak hari ini.\n\n' +
  'BRIEFING SORE TEKNISI — GOBES NET\n'));
assert.ok(sore.endsWith(
  'Jangan lupa absen pulang di aplikasi teknisi. Istirahat yang cukup.\n' +
  'Salam, Tim Gobes Net'));

// Data jaringan gagal dibaca: belum terbaca, bukan NORMAL/0.
const belum = b.formatTechBriefing(
  { id: 1, name: 'AYUNG SIHAB' }, 'pagi', today,
  { network: { categories: null, activePppoe: 0 } }, dbx);
assert.ok(belum.includes('Kondisi jaringan: belum terbaca'));
assert.ok(!belum.includes('Kondisi jaringan: normal'));

// Kondisi bermasalah disebut, bukan NORMAL bohong.
const masalah = b.formatTechBriefing(
  { id: 1, name: 'AYUNG SIHAB' }, 'pagi', today,
  { network: { categories: {
      pppoeSecrets: { online: 150, enabled: 157 },
      apVoucher: { available: true } },
    acsConfigured: true, acsAvailable: true, offlineAcs: 3,
    criticalCount: 2, weakCount: 0, nocAlerts: [] },
    olt: null }, dbx);
assert.ok(masalah.includes('Kondisi jaringan: perlu perhatian'));

// Popup = teks WA persis; retry sore kedaluwarsa akhir hari.
const src = fs.readFileSync('services/morningBriefingService.js', 'utf8');
assert.ok(src.includes('body: this.formatTechBriefing('),
  'popup teknisi = teks WA persis');
const exp = b._internals.briefingExpiresAt(today, 'sore', 'teknisi');
assert.equal(new Date(exp).toISOString(),
  new Date(`${today}T23:59:59+07:00`).toISOString());
const expAdmin = b._internals.briefingExpiresAt(today, 'sore', 'admin');
assert.ok(expAdmin > exp, 'admin sore tetap 07.15 besok');

console.log('briefing teknisi pribadi pagi+sore lulus');
