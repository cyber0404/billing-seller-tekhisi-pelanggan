'use strict';
/* Audit putaran 12 kelompok WEBHOOK/VOICE/AI/PORTAL PELANGGAN.
 * Fixture murni: fungsi diekstrak dari sumber dan dijalankan nyata
 * (signature Meta, gerbang konfirmasi AI, magic bytes, trust proxy)
 * + asersi struktural untuk jalur yang butuh server/DB hidup.
 * Tidak membuka database dan tidak menjalankan server. */
const fs = require('fs'), path = require('path'), assert = require('assert');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; console.log('ok -', m); };
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
function slice(src, start, end) {
  const a = src.indexOf(start); assert(a >= 0, 'awal potongan: ' + start);
  const b = src.indexOf(end, a); assert(b > a, 'akhir potongan: ' + end);
  return src.slice(a, b);
}

const app = read('app-customer.js');
const meta = read('services/metaWhatsappService.js');
const adminTools = read('services/adminAiTools.js');
const telegramAi = read('services/telegramAiService.js');
const sysadmin = read('services/sysadminService.js');
const portal = read('routes/customerPortal.js');
const tech = read('routes/techPortal.js');
const finance = read('routes/financePortal.js');
const device = read('services/customerDeviceService.js');

// ── 1. Fonnte: secret kosong ditolak ────────────────────────────────
ok(app.includes("fonnte_webhook_secret") && app.includes('status(503)') &&
   app.includes('Fonnte webhook secret khusus belum dikonfigurasi'),
   'Fonnte: secret kosong -> 503, webhook tidak terbuka');
ok(!/if \(fonnteSecret\) \{/.test(app), 'Fonnte: tidak ada cabang "secret kosong = lewati auth"');
ok(app.includes('timingSafeSecretEqual(provided, fonnteSecret)'),
   'Fonnte: perbandingan secret timing-safe');
ok(!app.includes('Message: "${data.message'), 'Fonnte: isi pesan tidak masuk log');

// ── 2. Payment-notif ────────────────────────────────────────────────
ok(app.includes('paymentNotifPreAuth') &&
   app.indexOf('paymentNotifPreAuth, paymentNotifUpload.any()') > 0,
   'payment-notif: auth sebelum multer');
ok(app.includes("fileSize: 256 * 1024, files: 1, fields: 32"),
   'payment-notif: limits multer kecil');
ok(app.includes('secret_in_query_rejected') &&
   !app.includes('req.query?.secret_key ??'),
   'payment-notif: secret query ditolak, tidak dibaca handler');
ok(app.includes('header_secret_required_for_multipart'),
   'payment-notif: multipart wajib secret header sebelum multer');
ok(app.includes('timingSafeSecretEqual(gotTrim, expectedTrim)'),
   'payment-notif: timing-safe compare');
ok(!/gotTrim\.slice|expectedTrim\.slice/.test(app),
   'payment-notif: potongan secret tidak masuk log');
ok(!app.includes('Debug params') && !app.includes('content="${rawText'),
   'payment-notif: isi notifikasi tidak masuk log');
ok(app.includes('idx_webhook_payment_notifs_event_id') &&
   app.includes("duplicate: true"),
   'payment-notif: dedupe event_id persisten sebelum matching');

// ── 3. Meta signature (fixture nyata) ───────────────────────────────
const metaFn = slice(meta, 'function timingSafeEqualStr', '/**\n * Verifikasi Webhook dari Meta');
const metaBox = {};
new Function('crypto', 'getSetting', 'exports',
  metaFn + '\nexports.verifyMetaSignature = verifyMetaSignature;'
)(crypto, () => '', metaBox);
const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret-uji')
  .update(raw).digest('hex');
ok(metaBox.verifyMetaSignature(raw, sig, 'app-secret-uji') === true,
   'Meta: signature sah diterima');
ok(metaBox.verifyMetaSignature(raw + ' ', sig, 'app-secret-uji') === false,
   'Meta: raw body diubah -> signature ditolak');
ok(metaBox.verifyMetaSignature(raw, sig, '') === false,
   'Meta: app secret kosong -> ditolak');
ok(metaBox.verifyMetaSignature(raw, 'sha256=abc', 'app-secret-uji') === false,
   'Meta: format signature rusak ditolak');
ok(meta.includes("req.headers['x-hub-signature-256']") &&
   meta.includes('meta_app_secret belum dikonfigurasi'),
   'Meta POST: wajib X-Hub-Signature-256, secret kosong 503');
ok(!meta.includes('antigravity_meta_wa_secret'),
   'Meta: token verify default tidak ada lagi di kode service');
ok(meta.includes('KNOWN_DEFAULT_VERIFY_TOKEN_SHA256'),
   'Meta: token default lama yang tersimpan diperlakukan belum dikonfigurasi');

// ── 4. Voice AI ─────────────────────────────────────────────────────
ok(app.includes('if (payload.scope) return null;'),
   'Voice: token ber-scope apa pun (app_map) ditolak');
const voiceAuth = slice(app, 'function requireVoiceApiAuth', 'app.post([\'/api/voice-assistant/ask\'');
ok(!voiceAuth.includes('req.query?.token') && !voiceAuth.includes('req.body?.apiToken'),
   'Voice: token hanya header, bukan query/body');
ok(app.includes('voiceRateLimit(voiceAskLimiter)') &&
   app.includes('voiceRateLimit(voiceTtsLimiter)'),
   'Voice: rate limit ask + TTS');
ok(!app.includes("'Cache-Control': 'public, max-age=86400'") &&
   app.includes("'Cache-Control': 'private, no-store'"),
   'Voice TTS: tidak ada Cache-Control public');
ok(app.includes('nocAiChat.redactSensitiveOutput(rawText)') &&
   app.includes('nocAiChat.LIMITS.ttsTextMax'),
   'Voice TTS: redaksi + batas 600 seperti NOC');
ok(app.includes("req.voiceRole = 'voice_service'") &&
   app.includes("restrictDangerousTools: req.voiceRole !== 'admin'"),
   'Voice: token layanan bukan admin penuh, tool berbahaya dibatasi');

// ── 5. Konfirmasi AI (fixture nyata) ────────────────────────────────
const gate = slice(adminTools, 'const DANGEROUS_ADMIN_TOOLS',
  '/**\n * Eksekutor Tool');
const executed = [];
const gateBox = {};
new Function('crypto', 'logger', 'executeAdminTool', 'exports',
  gate + '\nexports.isDangerousAdminTool = isDangerousAdminTool;' +
  '\nexports.createPendingConfirmation = createPendingConfirmation;' +
  '\nexports.confirmPendingAdminTool = confirmPendingAdminTool;' +
  '\nexports.extractConfirmationCode = extractConfirmationCode;'
)(crypto, { info() {}, warn() {} },
  async (tool, args, ctx) => { executed.push({ tool, args, ctx }); return 'TEREKSEKUSI ' + tool; },
  gateBox);
ok(gateBox.isDangerousAdminTool('manage_system_upgrade', {}) === true &&
   gateBox.isDangerousAdminTool('add_customer', {}) === true &&
   gateBox.isDangerousAdminTool('broadcast_wa', {}) === true &&
   gateBox.isDangerousAdminTool('check_modem_status', {}) === false &&
   gateBox.isDangerousAdminTool('auto_heal_network', { mode: 'scan' }) === false,
   'AI: upgrade/tambah pelanggan/broadcast berbahaya, baca-saja & scan tidak');
ok(adminTools.includes('delete args.confirm'),
   'AI: argumen confirm dari model diabaikan server');
ok(sysadmin.includes('if (!serverConfirmed)') &&
   adminTools.includes('serverConfirmed: true'),
   'Sysadmin: confirm boolean saja tidak mengeksekusi upgrade');
ok(telegramAi.includes('extractConfirmationCode(cleanQ)') &&
   telegramAi.indexOf('confirmPendingAdminTool(confirmCode') <
   telegramAi.indexOf('getAdminGlobalContext(cleanQ)'),
   'Telegram/Voice: kode konfirmasi ditukar server sebelum model');

(async () => {
  const adminCtx = { contextSource: 'telegram_admin', adminName: 'Imam', chatId: 7, role: 'admin' };
  const code = gateBox.createPendingConfirmation(
    'manage_system_upgrade', { target: 'all' }, adminCtx);
  ok(/^[A-Z0-9]{8}$/.test(code), 'AI: kode konfirmasi 8 karakter dibuat server');
  ok(gateBox.extractConfirmationCode('KONFIRMASI ' + code) === code,
     'AI: balasan KONFIRMASI <kode> terbaca');
  const wrong = await gateBox.confirmPendingAdminTool(code,
    { contextSource: 'telegram_admin', adminName: 'OrangLain', chatId: 9, role: 'admin' });
  ok(executed.length === 0 && /bukan untuk admin/.test(wrong),
     'AI: kode admin lain ditolak dan tidak mengeksekusi');
  const code2 = gateBox.createPendingConfirmation(
    'add_customer', { name: 'Uji', phone: '0812' }, adminCtx);
  const done = await gateBox.confirmPendingAdminTool(code2, adminCtx);
  ok(done === 'TEREKSEKUSI add_customer' && executed.length === 1 &&
     executed[0].ctx.__serverConfirmedTool === 'add_customer',
     'AI: usulan -> konfirmasi admin sama -> eksekusi argumen usulan');
  const replay = await gateBox.confirmPendingAdminTool(code2, adminCtx);
  ok(executed.length === 1 && /tidak ditemukan|kedaluwarsa/.test(replay),
     'AI: kode sekali pakai, replay ditolak');
  const code3 = gateBox.createPendingConfirmation(
    'manage_system_upgrade', { target: 'os' }, adminCtx);
  const restricted = await gateBox.confirmPendingAdminTool(code3,
    { ...adminCtx, restrictDangerousTools: true });
  ok(executed.length === 1 && /Token layanan/.test(restricted),
     'AI: token layanan Voice tidak bisa mengonfirmasi aksi berbahaya');

  // ── 6. Change-tag ─────────────────────────────────────────────────
  ok(portal.includes('sudah dipakai pelanggan lain') &&
     portal.includes('normPhone(c.phone)') &&
     portal.includes('c.pppoe_username') && portal.includes('c.genieacs_tag'),
     'change-tag: tabrakan phone/PPPoE/genieacs_tag pelanggan lain ditolak');
  ok(portal.includes("UPDATE customers SET genieacs_tag = ? WHERE id = ?") &&
     !portal.includes('...profileToUpdate'),
     'change-tag: update hanya kolom genieacs_tag, bukan spread profil');
  const changeTag = slice(portal, "router.post('/change-tag'", "router.post('/logout'");
  ok(changeTag.indexOf('updateCustomerTag(oldTag, newTag)') <
     changeTag.indexOf('req.session.phone = newTag'),
     'change-tag: sesi diganti sesudah ACS+DB terbukti');
  ok(device.includes('sudah dipakai perangkat pelanggan lain'),
     'change-tag ACS: tag perangkat lain ditolak di service');

  // ── 7. Reconnect jujur ────────────────────────────────────────────
  ok(portal.includes('const reconnected = attempts.some') &&
     portal.includes('Tidak ada sesi aktif yang berhasil diputus') &&
     !portal.includes('reconnected = true;'),
     'reconnect: sukses hanya bila kick RADIUS/MikroTik benar-benar berhasil');

  // ── 8. Topup portal ───────────────────────────────────────────────
  ok(portal.includes('TOPUP_MAX = 2000000') && portal.includes('amount > TOPUP_MAX'),
     'topup: batas atas nominal');
  ok(portal.includes("moneyPolicy.idempotencyKeyOf(req)") &&
     portal.includes('web-customer-topup:'),
     'topup: idempotency per dialog/form');
  ok(portal.includes('TOPUP_MAX_ACTIVE_PENDING = 3') &&
     portal.includes('expireStaleTopupPending'),
     'topup: maks pending aktif + expire pending lama 24 jam');

  // ── 9. Upload gambar (fixture magic bytes) ────────────────────────
  const detectSrc = slice(portal, 'function detectImageKind', 'function verifyUploadedImageFile');
  const detectBox = {};
  new Function('exports', detectSrc + '\nexports.detectImageKind = detectImageKind;')(detectBox);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
  ok(detectBox.detectImageKind(jpeg)?.ext === '.jpg' &&
     detectBox.detectImageKind(png)?.ext === '.png' &&
     detectBox.detectImageKind(webp)?.ext === '.webp',
     'upload: magic bytes JPEG/PNG/WebP terdeteksi');
  ok(detectBox.detectImageKind(Buffer.from('<?php echo 1; ?>      ')) === null &&
     detectBox.detectImageKind(Buffer.from('bukan gambar sama sekali')) === null,
     'upload: isi bukan gambar ditolak walau nama/mimetype mengaku gambar');
  ok((portal.match(/crypto\.randomBytes\(16\)/g) || []).length >= 2 &&
     tech.includes('crypto.randomBytes(16)'),
     'upload: nama acak kuat 128-bit di portal pelanggan + teknisi');
  ok(portal.includes('verifiedImageUpload(uploadProof.single') &&
     tech.includes('verifiedImageUpload(upload.fields'),
     'upload: verifikasi isi terpasang di bukti bayar + foto tiket teknisi');
  ok(portal.includes('/uploads/payment_proofs/${req.file.filename}') &&
     !portal.includes('/uploads/proofs/'),
     'upload: path bukti top-up menunjuk folder simpan sebenarnya');

  // ── 10. XSS kecil ─────────────────────────────────────────────────
  const createCat = slice(finance, "router.post('/expense-categories',",
    "router.post('/expense-categories/:id/edit'");
  ok(createCat.includes('/^#[0-9a-fA-F]{6}$/') &&
     createCat.includes('/^bi bi-[a-z0-9-]+$/'),
     'kategori pengeluaran: color/icon create divalidasi sama dengan edit');
  const catView = read('views/admin/finance/expense_categories.ejs');
  ok(catView.includes('safeColor') && !catView.includes("cat.color + '20"),
     'kategori pengeluaran view: color mentah tidak masuk style');
  for (const f of ['views/about.ejs', 'views/tos.ejs']) {
    const v = read(f);
    ok(v.includes(".replace('{company}', String(company).replace(/&/g,'&amp;')"),
       f + ': company name di-escape sebelum render raw');
  }

  // ── 11. Trust proxy (fixture nyata) ───────────────────────────────
  const proxyFn = slice(app, 'function normalizeProxyIp', "app.set('trust proxy'");
  const proxyBox = {};
  new Function('exports', 'trustProxySetting', 'getSetting',
    proxyFn + '\nexports.isTrustedProxyPeer = isTrustedProxyPeer;')(
    proxyBox, true, (k, d) => d);
  ok(proxyBox.isTrustedProxyPeer('127.0.0.1') === true &&
     proxyBox.isTrustedProxyPeer('::1') === true &&
     proxyBox.isTrustedProxyPeer('::ffff:192.168.4.51') === false &&
     proxyBox.isTrustedProxyPeer('172.16.0.5') === false,
     'trust proxy audit16: hanya loopback + IP persis terkonfigurasi');
  ok(proxyBox.isTrustedProxyPeer('8.8.8.8') === false &&
     proxyBox.isTrustedProxyPeer('172.32.0.5') === false &&
     proxyBox.isTrustedProxyPeer('') === false,
     'trust proxy: peer publik tidak dipercaya X-Forwarded-For/-Proto');
  ok(app.includes("app.set('trust proxy', trustProxyEnabled ? isTrustedProxyPeer : false)"),
     'trust proxy: Express hanya percaya loopback/proxy persis');
  ok(!/req\.headers\['x-forwarded-(for|proto)'\]/.test(
       portal + tech + finance),
     'portal/teknisi/finance: tidak membaca forwarded header mentah');
  ok(app.includes("secure: cookieSecure === true") && app.includes("'auto'"),
     'cookie Secure: auto dari protokol efektif proxy tepercaya');

  console.log(`\n${n} pemeriksaan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
