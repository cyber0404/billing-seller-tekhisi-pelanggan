#!/usr/bin/env node
'use strict';
/* Imam 2026-12-25: backup utama Telegram 00.00, lokal 3 pasang/100MB. */
const fs=require('fs'),path=require('path'),assert=require('assert');
const root=path.join(__dirname,'..'); const read=f=>fs.readFileSync(path.join(root,f),'utf8');
let n=0; const ok=(c,m)=>{assert(c,m);n++;console.log('ok -',m);};
const b=require('../utils/backupSchedule');
assert.strictEqual(b.DEFAULT_AUTO_BACKUP_SCHEDULE,'0 0 * * *');n++;
assert.strictEqual(b.LOCAL_BACKUP_KEEP_PAIRS,3);n++;
assert.strictEqual(b.LOCAL_BACKUP_MAX_MB,100);n++;
assert.strictEqual(b.describeCronSchedule(b.DEFAULT_AUTO_BACKUP_SCHEDULE),'Setiap hari pukul 00.00');n++;
// 25 Des 19.30 WIB -> 26 Des 00.00 WIB = 25 Des 17.00 UTC
assert.strictEqual(b.nextCronRun('0 0 * * *','Asia/Jakarta',new Date('2026-12-25T12:30:00Z')).toISOString(),'2026-12-25T17:00:00.000Z');n++;
const svc=read('services/backupService.js');
ok(svc.includes('function rotateLocalBackups'),'rotasi ketat ada');
ok(svc.includes("schedule === LEGACY_AUTO_BACKUP_SCHEDULE"),'jadwal lama 02.00 dimigrasi 00.00');
ok(svc.includes('backup_policy_telegram_20261225_v1'),'kebijakan sekali jalan berflag');
ok(svc.includes('auto_backup_enabled: true'),'kebijakan mengaktifkan backup otomatis sekali');
ok(svc.includes('rotateLocalBackups({ protect: [dbResult.fileName, settingsResult.fileName] })'),'backupAll rotasi lindungi pasangan baru');
ok(!svc.includes('checkBackupCapacity(500)'),'batas 500MB hilang');
ok(svc.includes('uploaded_uploads_'),'tar unggahan basi dibersihkan rotasi');
ok(read('services/gobesnetUpdateService.js').includes('const KEEP_BACKUPS = 2'),'rollback update simpan 2');
ok(read('services/gobesnetUpdateHelper.js').includes('const KEEP_BACKUPS = 2'),'helper rollback simpan 2');
ok(read('views/admin/backup.ejs').includes('value="3" min="1" max="7"'),'retensi UI maks 7 hari');
ok(read('routes/adminPortal.js').includes("savedFileName.startsWith('uploaded_uploads_')"),'tar unggahan dihapus sesudah restore');
console.log(`\n${n} tes lulus`);
