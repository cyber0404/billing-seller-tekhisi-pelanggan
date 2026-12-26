const { logger } = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const db = require('../config/database');
const waGuard = require('../utils/waGuard');
const moneyPolicy = require('../utils/moneyRolePolicy');

/**
 * Service untuk Fonnte WhatsApp API Gateway (Cloud & Self-Hosted)
 */

/**
 * Format nomor telepon ke format standar (misal 08123456789 atau 628123456789)
 */
function normalizePhone(phone) {
  let cleaned = String(phone || '').replace(/\D/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('0')) {
    cleaned = '62' + cleaned.slice(1);
  }
  return cleaned;
}


function fonnteSendError(message, uncertain) {
  const err = new Error(message);
  err.uncertain = Boolean(uncertain);
  err.provenFailed = !uncertain;
  err.unknownShape = Boolean(uncertain);
  return err;
}
/** URL API Fonnte sah: http(s), tanpa kredensial/fragment.
 * Dipakai saat simpan pengaturan dan saat kirim (token tidak
 * pernah dikirim ke URL skema lain / URL rusak). */
function validateFonnteApiUrl(raw) {
  const text = String(raw || '').trim() || 'https://api.fonnte.com/send';
  let url;
  try { url = new URL(text); } catch (_) {
    throw fonnteSendError('URL API Fonnte tidak valid; pesan tidak dikirim.', false);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw fonnteSendError('URL API Fonnte harus http:// atau https:// tanpa kredensial; pesan tidak dikirim.', false);
  }
  return url.toString();
}

/**
 * Kirim Pesan Teks via Fonnte API
 * @param {string} toPhone Nomor tujuan
 * @param {string} messageText Teks pesan WhatsApp
 * @param {object} options Opsi tambahan (delay, schedule, typing, dll)
 */
async function sendFonnteMessage(toPhone, messageText, options = {}) {
  // Satu pintu waGuard walau dipanggil langsung; pemanggil yang sudah
  // di dalam penjaga tidak mengantre ulang (anti-deadlock di waGuard).
  if (!options.__waGuarded) {
    let heldReason = null;
    const res = await waGuard.run(
      { to: toPhone, text: messageText, category: options.category,
        allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey,
        eventType: options.eventType, recipientRole: options.recipientRole,
        onHeld: (r) => { heldReason = r; } },
      () => sendFonnteMessage(toPhone, messageText, { ...options, __waGuarded: true }));
    if (!res && heldReason) throw waGuard.heldError(heldReason);
    return res;
  }
  const phone = normalizePhone(toPhone);
  if (!/^62\d{8,13}$/.test(phone)) throw new Error('Nomor tujuan WhatsApp tidak valid.');
  const imageBuffer = Buffer.isBuffer(options.image) && options.image.length
    ? options.image : null;
  if (options.image && !imageBuffer) {
    throw fonnteSendError('Gambar WhatsApp kosong/rusak; tidak dikirim.', false);
  }
  if (imageBuffer && imageBuffer.length > 10 * 1024 * 1024) {
    throw fonnteSendError('Gambar WhatsApp melebihi batas 10 MB Fonnte; tidak dikirim.', false);
  }
  if (!String(messageText || '').trim() && !options.url && !imageBuffer) {
    throw new Error('Isi pesan WhatsApp kosong; tidak dikirim.');
  }
  // Secret kosong/spasi ditolak, tidak pernah dikirim sebagai header kosong.
  const token = String(getSetting('fonnte_token', '') || '').trim();
  if (!token) {
    throw new Error('Token Fonnte belum dikonfigurasi. Harap isi API Token Fonnte di menu Pengaturan WhatsApp.');
  }

  const apiUrl = validateFonnteApiUrl(getSetting('fonnte_api_url', 'https://api.fonnte.com/send'));
  const countryCode = String(getSetting('fonnte_country_code', '62') || '62').trim() || '62';
  if (!/^\d{1,4}$/.test(countryCode)) {
    throw fonnteSendError('Kode negara Fonnte tidak valid; pesan tidak dikirim.', false);
  }

  const payload = {
    target: phone,
    message: String(messageText || ''),
    countryCode: countryCode
  };

  if (options.url && !imageBuffer) {
    // Media Fonnte hanya lewat URL http(s) yang bisa diambil
    // gateway. Skema lain (data:/file:/javascript:) ditolak jujur,
    // bukan dikirim sebagai caption yang diklaim media.
    let mediaUrl = null;
    try { mediaUrl = new URL(String(options.url).trim()); } catch (_) {}
    if (!mediaUrl || !['http:', 'https:'].includes(mediaUrl.protocol) ||
        mediaUrl.username || mediaUrl.password) {
      throw fonnteSendError('URL media Fonnte tidak valid; media tidak dikirim.', false);
    }
    payload.url = mediaUrl.toString();
  }
  if (options.filename) {
    payload.filename = String(options.filename).replace(/[\r\n"]/g, '').slice(0, 180);
  }
  if (options.schedule) {
    payload.schedule = options.schedule;
  }
  if (options.delay) {
    payload.delay = options.delay;
  }
  if (options.inboxid) {
    payload.inboxid = options.inboxid;
  }

  logger.info('[Fonnte WA] Mengirim pesan via Fonnte' +
    (imageBuffer ? ' dengan gambar.' : '.'));

  try {
    // Gambar (mis. QRIS BC28) dikirim sebagai file multipart
    // parameter `file` Fonnte, message menjadi caption-nya;
    // tanpa URL publik. Teks biasa tetap JSON seperti semula.
    let fetchOptions;
    if (imageBuffer) {
      const mime = String(options.mimetype || 'image/jpeg').trim().toLowerCase();
      if (!/^image\/(jpeg|png)$/.test(mime)) {
        throw fonnteSendError('Format gambar Fonnte harus JPEG/PNG; tidak dikirim.', false);
      }
      const form = new FormData();
      form.append('target', payload.target);
      form.append('message', payload.message);
      form.append('countryCode', payload.countryCode);
      if (payload.filename) form.append('filename', payload.filename);
      if (payload.schedule) form.append('schedule', String(payload.schedule));
      if (payload.delay) form.append('delay', String(payload.delay));
      if (payload.inboxid) form.append('inboxid', String(payload.inboxid));
      form.append('file', new Blob([imageBuffer], { type: mime }),
        payload.filename || (mime === 'image/png' ? 'qris.png' : 'qris.jpg'));
      fetchOptions = {
        method: 'POST',
        headers: { 'Authorization': token },
        body: form
      };
    } else {
      fetchOptions = {
        method: 'POST',
        headers: {
          'Authorization': token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      };
    }
    const response = await fetch(apiUrl, fetchOptions);

    const resData = await response.json().catch(() => null);

    // Sukses HANYA bila Fonnte menyatakan status:true.
    // status:false / HTTP 4xx = provenFailed (fallback aman).
    // Respons hilang/non-JSON/status tak dikenal/HTTP 5xx =
    // uncertain (mungkin sudah diterima): jangan fallback dobel.
    if (!response.ok || !resData || resData.status !== true) {
      const errMsg = (resData && (resData.reason || resData.message)) ||
        (response.ok ? 'respons Fonnte tidak menyatakan terkirim' : `HTTP ${response.status}`);
      const uncertain = !(resData && resData.status === false) &&
        !(response.status >= 400 && response.status < 500);
      logger.error('[Fonnte WA Error] Gagal kirim: ' + moneyPolicy.redactSensitiveText(String(errMsg)).slice(0, 200));
      throw fonnteSendError(`Fonnte API Error: ${errMsg}`, uncertain);
    }
    logger.info('[Fonnte WA Sukses] Pesan dinyatakan terkirim oleh Fonnte.');

    // Log ke tabel wa_chat_messages
    try {
      let custName = 'Pelanggan';
      let custId = null;
      const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
      if (cust) {
        custName = cust.name;
        custId = cust.id;
      }

      const msgId = resData?.id?.[0] || resData?.id || '';
      db.prepare(`
        INSERT INTO wa_chat_messages 
        (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
        VALUES ('outbound', 'fonnte', 'fonnte_gateway', ?, ?, ?, ?, 'sent', ?)
      `).run(phone, custId, custName, messageText, String(msgId));
    } catch (dbErr) {
      logger.error('[Fonnte WA DB Log Error]', dbErr.message);
    }

    const rawId = Array.isArray(resData.id) ? resData.id[0] : resData.id;
    return { success: true, sent: true, provenFailed: false, uncertain: false,
      unknownShape: false, gateway: 'fonnte',
      imageSent: Boolean(imageBuffer || payload.url),
      messageId: rawId ? String(rawId) : null };
  } catch (err) {
    logger.error(`[Fonnte WA Exception] ${moneyPolicy.redactSensitiveText(err.message)}`);
    if (err && (err.uncertain !== undefined || err.provenFailed !== undefined)) throw err;
    // Jaringan putus sesudah permintaan berangkat: uncertain.
    throw fonnteSendError('Fonnte API Error: jaringan terputus, status kirim belum terbukti (' +
      String(err && err.message || err) + ')', true);
  }
}

/**
 * Test Koneksi / Kirim Pesan Uji Coba Fonnte
 */
async function testFonnteConnection(targetPhone, customMessage) {
  const msg = customMessage || '🔔 *Tes Koneksi Fonnte WhatsApp Gateway Berhasil!*\n\nSistem GobesNet Billing siap mengirimkan notifikasi otomatis melalui gateway Fonnte.';
  // Tes manual tetap satu antrean anti-spam yang sama.
  let heldReason = null;
  const res = await waGuard.run(
    { to: targetPhone, text: msg, category: 'manual', onHeld: (r) => { heldReason = r; } },
    () => sendFonnteMessage(targetPhone, msg));
  if (!res && heldReason) throw waGuard.heldError(heldReason);
  return res;
}

/**
 * Memproses Webhook Event Masuk dari Fonnte (Inbound Message & Bot Auto-Reply)
 * @param {object} data Payload dari Fonnte webhook
 */
async function processFonnteWebhook(data = {}) {
  const rawSender = data.sender || data.from || '';
  const messageText = String(data.message || data.text || '').trim();
  const senderName = data.name || 'Pelanggan';
  const inboxid = data.inboxid || null;

  if (!rawSender || !messageText) {
    return { ok: false, reason: 'Sender atau message kosong' };
  }

  const phone = normalizePhone(rawSender);

  // 1. Simpan pesan masuk ke database wa_chat_messages untuk Live Chat
  let customerName = senderName;
  let customerId = null;
  try {
    const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
    if (cust) {
      customerName = cust.name;
      customerId = cust.id;
    }
  } catch (e) {}

  try {
    db.prepare(`
      INSERT INTO wa_chat_messages 
      (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
      VALUES ('inbound', 'fonnte', ?, ?, ?, ?, ?, 'read', ?)
    `).run(phone, getSetting('company_phone', 'fonnte_bot'), customerId, customerName, messageText, String(data.id || inboxid || ''));
  } catch (dbErr) {
    logger.error('[Fonnte WA Webhook DB Error]', dbErr.message);
  }

  // 2. Cek apakah WhatsApp aktif di pengaturan
  const waEnabled = require('../utils/backupSchedule')
    .parseBooleanSetting(getSetting('whatsapp_enabled', false), false);
  if (!waEnabled) {
    logger.info('[Fonnte Bot] WhatsApp dinonaktifkan di pengaturan, lewati bot auto-reply.');
    return { ok: true, handled: false };
  }

  // Fungsi reply otomatis via Fonnte API Gateway — lewat antrean
  // anti-spam yang sama (dulu bypass: tanpa jeda/dedupe/batas).
  const reply = async (replyMsg, options = {}) => {
    logger.info('[Fonnte Bot Reply] Mengirim balasan bot.');
    const res = await waGuard.run(
      // allowDuplicate hanya balasan BUKA (perintah admin baru
      // diketik): dedupe balasan 30 detik tidak menahannya.
      { to: phone, text: replyMsg, category: 'reply',
        allowDuplicate: Boolean(options && options.allowDuplicate) },
      () => sendFonnteMessage(phone, replyMsg, { inboxid }));
    return res && res.sent === true ? res : false;
  };

  try {
    const botMod = await import('./whatsappBot.mjs');
    if (typeof botMod.processIncomingCommand === 'function') {
      const handled = await botMod.processIncomingCommand({
        senderPhone: phone,
        text: messageText,
        reply: reply,
        senderName: customerName,
        isFromWebhook: true
      });
      return { ok: true, handled: !!handled };
    }
  } catch (botErr) {
    logger.error('[Fonnte Bot Error] Gagal memproses perintah:', moneyPolicy.redactSensitiveText(botErr.message));
  }

  return { ok: true, handled: false };
}

module.exports = {
  normalizePhone,
  validateFonnteApiUrl,
  sendFonnteMessage,
  testFonnteConnection,
  processFonnteWebhook
};
