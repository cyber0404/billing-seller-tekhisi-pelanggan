const crypto = require('crypto');
const { logger } = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const db = require('../config/database');
const waGuard = require('../utils/waGuard');

/**
 * Service untuk Meta WhatsApp Cloud API (Official Meta Graph API)
 */

/**
 * Format nomor telepon ke format E.164 tanpa tanda '+' (misal 628123456789)
 */
function normalizePhone(phone) {
  let cleaned = String(phone || '').replace(/\D/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('0')) {
    cleaned = '62' + cleaned.slice(1);
  }
  return cleaned;
}

// Token verify bawaan lama yang pernah tertulis di kode: nilai ini
// publik, jadi diperlakukan sebagai BELUM dikonfigurasi.
const KNOWN_DEFAULT_VERIFY_TOKEN_SHA256 =
  'a9c401b2b9895552c0a167b66511d24ec5c6a47125fd892ed85e25393c6839e5';

function timingSafeEqualStr(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function configuredVerifyToken() {
  const token = String(getSetting('meta_verify_token', '') || '').trim();
  if (!token) return '';
  const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  return hash === KNOWN_DEFAULT_VERIFY_TOKEN_SHA256 ? '' : token;
}

function configuredAppSecret() {
  return String(
    getSetting('meta_app_secret', '') ||
    getSetting('meta_whatsapp_app_secret', '') ||
    process.env.META_APP_SECRET ||
    process.env.META_WHATSAPP_APP_SECRET || ''
  ).trim();
}

/**
 * Verifikasi X-Hub-Signature-256 Meta atas raw body persis.
 * @returns {boolean}
 */
function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  const secret = String(appSecret || '').trim();
  const header = String(signatureHeader || '').trim();
  if (!secret || !header.startsWith('sha256=')) return false;
  const provided = header.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8'))
    .digest('hex');
  return timingSafeEqualStr(provided, expected);
}

/**
 * Verifikasi Webhook dari Meta (GET request saat pendaftaran Webhook di Meta Developer Console)
 * Verify token WAJIB diisi Imam sendiri di Pengaturan WhatsApp;
 * tidak ada token bawaan dari kode.
 */
function verifyWebhook(req, res) {
  try {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    const expected = configuredVerifyToken();
    if (!expected) {
      logger.warn('[Meta WA Webhook] Ditolak: meta_verify_token belum dikonfigurasi (isi di Pengaturan WhatsApp).');
      return res.sendStatus(503);
    }

    if (mode === 'subscribe' && timingSafeEqualStr(token, expected)) {
      logger.info('[Meta WA Webhook] Webhook successfully verified by Meta!');
      return res.status(200).send(challenge);
    } else {
      logger.warn('[Meta WA Webhook] Webhook verification failed! Invalid token.');
      return res.sendStatus(403);
    }
  } catch (err) {
    logger.error('[Meta WA Webhook] Verification error:', err.message);
    return res.sendStatus(500);
  }
}

/**
 * Memproses Event Masuk dari Meta Webhook (Pesan Baru & Status Delivery)
 */
async function processWebhookEvent(req, res) {
  try {
    // POST wajib bertanda tangan Meta. App secret belum diisi =
    // ditolak, bukan diterima terbuka. Imam: isi App Secret Meta
    // (meta_app_secret) bila memakai WhatsApp Cloud API Meta.
    const appSecret = configuredAppSecret();
    if (!appSecret) {
      logger.warn('[Meta WA Webhook] Ditolak: meta_app_secret belum dikonfigurasi.');
      return res.sendStatus(503);
    }
    const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
    if (!rawBody || !verifyMetaSignature(rawBody, req.headers['x-hub-signature-256'], appSecret)) {
      logger.warn('[Meta WA Webhook] Ditolak: X-Hub-Signature-256 tidak valid.');
      return res.sendStatus(401);
    }
    const body = req.body || {};

    if (body.object !== 'whatsapp_business_account') {
      return res.sendStatus(404);
    }

    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value;
        if (!value) continue;

        // 1. Tangani Pesan Masuk dari Pelanggan
        if (value.messages && value.messages.length > 0) {
          for (const msg of value.messages) {
            const senderPhone = msg.from; // format: 628123456789
            const msgId = msg.id;
            let msgText = '';

            if (msg.type === 'text' && msg.text) {
              msgText = msg.text.body;
            } else if (msg.type === 'button' && msg.button) {
              msgText = msg.button.text;
            } else if (msg.type === 'interactive' && msg.interactive) {
              msgText = msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || 'Interactive response';
            } else {
              msgText = `[Pesan ${msg.type}]`;
            }

            logger.info('[Meta WA Webhook] Pesan masuk terverifikasi diterima');

            // Cari nama pelanggan dari DB jika ada
            let customerName = 'Pelanggan';
            let customerId = null;
            try {
              const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${senderPhone.slice(-8)}%`, `%${senderPhone}%`);
              if (cust) {
                customerName = cust.name;
                customerId = cust.id;
              }
            } catch (e) {}

            // Simpan ke tabel wa_chat_messages
            try {
              db.prepare(`
                INSERT INTO wa_chat_messages 
                (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
                VALUES ('inbound', 'meta', ?, ?, ?, ?, ?, 'read', ?)
              `).run(senderPhone, getSetting('meta_business_phone', ''), customerId, customerName, msgText, msgId);
            } catch (dbErr) {
              logger.error('[Meta WA DB Error] Gagal simpan pesan masuk:', dbErr.message);
            }
          }
        }

        // 2. Tangani Update Status Pengiriman (Sent, Delivered, Read, Failed)
        if (value.statuses && value.statuses.length > 0) {
          for (const statusObj of value.statuses) {
            const statusId = statusObj.id;
            const newStatus = statusObj.status; // sent, delivered, read, failed

            try {
              db.prepare(`UPDATE wa_chat_messages SET status = ? WHERE meta_message_id = ?`).run(newStatus, statusId);
            } catch (e) {}
          }
        }
      }
    }

    return res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    logger.error('[Meta WA Webhook] Error processing webhook event:', err.message);
    return res.status(500).send('ERROR');
  }
}


/** Error kirim terstruktur: uncertain = mungkin sudah diterima
 * Meta (respons hilang/tidak memuat ID), jangan fallback/kirim
 * ulang membabi buta. provenFailed = Meta menolak terang. */
function metaSendError(message, uncertain) {
  const err = new Error(message);
  err.uncertain = Boolean(uncertain);
  err.provenFailed = !uncertain;
  err.unknownShape = Boolean(uncertain);
  return err;
}
async function metaPostMessage(phoneNumberId, accessToken, payload) {
  let response;
  try {
    response = await fetch(
      `https://graph.facebook.com/v18.0/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
  } catch (e) {
    throw metaSendError('Meta API Error: jaringan terputus, status kirim belum terbukti (' +
      String(e && e.message || e) + ')', true);
  }
  const resData = await response.json().catch(() => null);
  const metaMsgId = String(resData?.messages?.[0]?.id || '').trim();
  if (!response.ok || !metaMsgId) {
    const errMessage = resData?.error?.message || resData?.error?.error_user_msg ||
      (response.ok ? 'respons Meta tidak memuat ID pesan' : `HTTP ${response.status}`);
    logger.error('[Meta WA API Error] ' + String(errMessage).slice(0, 200));
    // HTTP ok tanpa ID = uncertain; penolakan HTTP = provenFailed.
    throw metaSendError(`Meta API Error: ${errMessage}`, response.ok);
  }
  return metaMsgId;
}

/**
 * Kirim Pesan Teks Bebas via Meta Cloud API (Graph API)
 */
async function sendMetaTextMessage(toPhone, messageText, options = {}) {
  if (!options.__waGuarded) {
    let heldReason = null;
    const res = await waGuard.run(
      { to: toPhone, text: messageText, category: options.category,
        allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey,
        eventType: options.eventType, recipientRole: options.recipientRole,
        onHeld: (r) => { heldReason = r; } },
      () => sendMetaTextMessage(toPhone, messageText, { ...options, __waGuarded: true }));
    if (!res && heldReason) throw waGuard.heldError(heldReason);
    return res;
  }
  const phone = normalizePhone(toPhone);
  if (!/^62\d{8,13}$/.test(phone)) throw new Error('Nomor tujuan tidak valid.');
  if (!String(messageText || '').trim()) throw new Error('Isi pesan WhatsApp kosong; tidak dikirim.');
  const phoneNumberId = String(getSetting('meta_phone_number_id', '') || '').trim();
  const accessToken = String(getSetting('meta_access_token', '') || '').trim();

  if (!phoneNumberId || !accessToken) {
    throw new Error('Meta Cloud API belum dikonfigurasi. Harap isi Phone Number ID dan Access Token di Pengaturan WA.');
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'text',
    text: {
      preview_url: false,
      body: String(messageText || '')
    }
  };

  const metaMsgId = await metaPostMessage(phoneNumberId, accessToken, payload);

  // Simpan ke DB Chat Log
  try {
    let custName = 'Pelanggan';
    let custId = null;
    const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
    if (cust) {
      custName = cust.name;
      custId = cust.id;
    }

    db.prepare(`
      INSERT INTO wa_chat_messages 
      (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
      VALUES ('outbound', 'meta', ?, ?, ?, ?, ?, 'sent', ?)
    `).run(getSetting('meta_business_phone', ''), phone, custId, custName, messageText, metaMsgId);
  } catch (e) {}

  return { success: true, sent: true, provenFailed: false, uncertain: false, unknownShape: false, gateway: 'meta', messageId: metaMsgId };
}


const META_IMAGE_CAPTION_MAX = 1024;

/**
 * Kirim gambar (mis. QRIS BC28) via Meta Cloud API: upload
 * buffer ke /{phone-id}/media lalu kirim type=image dengan
 * media id + caption. Caption Meta maks 1024 karakter: teks
 * lebih panjang dikirim utuh sebagai pesan teks sesudah upload
 * terbukti, lalu gambar menyusul dengan caption pendek —
 * fakta tagihan tidak dipotong. Gagal upload = provenFailed
 * (belum ada pesan ke penerima, aman dicoba lagi).
 */
async function sendMetaImageMessage(toPhone, caption, imageBuffer, options = {}) {
  if (!options.__waGuarded) {
    let heldReason = null;
    const res = await waGuard.run(
      { to: toPhone, text: caption, category: options.category,
        allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey,
        eventType: options.eventType, recipientRole: options.recipientRole,
        onHeld: (r) => { heldReason = r; } },
      () => sendMetaImageMessage(toPhone, caption, imageBuffer,
        { ...options, __waGuarded: true }));
    if (!res && heldReason) throw waGuard.heldError(heldReason);
    return res;
  }
  const phone = normalizePhone(toPhone);
  if (!/^62\d{8,13}$/.test(phone)) throw new Error('Nomor tujuan tidak valid.');
  const buf = Buffer.isBuffer(imageBuffer) ? imageBuffer : null;
  if (!buf || !buf.length) {
    throw metaSendError('Gambar WhatsApp kosong/rusak; tidak dikirim.', false);
  }
  if (buf.length > 5 * 1024 * 1024) {
    throw metaSendError('Gambar WhatsApp melebihi batas 5 MB Meta; tidak dikirim.', false);
  }
  const mime = String(options.mimetype || 'image/jpeg').trim().toLowerCase();
  if (!/^image\/(jpeg|png)$/.test(mime)) {
    throw metaSendError('Format gambar Meta harus JPEG/PNG; tidak dikirim.', false);
  }
  const phoneNumberId = String(getSetting('meta_phone_number_id', '') || '').trim();
  const accessToken = String(getSetting('meta_access_token', '') || '').trim();
  if (!phoneNumberId || !accessToken) {
    throw new Error('Meta Cloud API belum dikonfigurasi. Harap isi Phone Number ID dan Access Token di Pengaturan WA.');
  }
  const text = String(caption || '');

  // 1) Upload media dulu: gagal di sini belum mengirim apa pun
  // ke penerima, jadi provenFailed dan aman di-retry utuh.
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buf], { type: mime }),
    String(options.filename || (mime === 'image/png' ? 'qris.png' : 'qris.jpg'))
      .replace(/[\r\n"]/g, '').slice(0, 180) || 'qris.jpg');
  let mediaId = '';
  try {
    const up = await fetch(
      `https://graph.facebook.com/v18.0/${encodeURIComponent(phoneNumberId)}/media`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${accessToken}` },
        body: form
      });
    const upData = await up.json().catch(() => null);
    mediaId = String(upData?.id || '').trim();
    if (!up.ok || !mediaId) {
      throw metaSendError('Meta API Error: upload gambar gagal (' +
        String(upData?.error?.message || ('HTTP ' + up.status)).slice(0, 200) + ')', false);
    }
  } catch (e) {
    if (e && e.provenFailed !== undefined) throw e;
    throw metaSendError('Meta API Error: upload gambar gagal jaringan (' +
      String(e && e.message || e) + ')', false);
  }

  const sendImage = (imageCaption) => metaPostMessage(phoneNumberId, accessToken, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'image',
    image: { id: mediaId, caption: imageCaption }
  });

  let metaMsgId;
  let textMessageId = null;
  if (text.length <= META_IMAGE_CAPTION_MAX) {
    metaMsgId = await sendImage(text);
  } else {
    // Caption kepanjangan: teks utuh dulu (upload sudah terbukti,
    // gambar tinggal kirim by id), gambar menyusul caption pendek.
    textMessageId = await metaPostMessage(phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: 'text',
      text: { preview_url: false, body: text }
    });
    try {
      metaMsgId = await sendImage(String(options.imageCaption ||
        'Gambar QRIS terlampir. Nominal persis ada pada pesan rincian sebelumnya.')
        .slice(0, META_IMAGE_CAPTION_MAX));
    } catch (e) {
      // Teks sudah sampai: retry utuh akan mendobel teks tagihan.
      // Tandai partial/uncertain agar pemanggil tidak mengulang
      // membabi buta; admin melihatnya sebagai belum tuntas.
      const err = metaSendError('Meta API Error: teks terkirim tetapi gambar ' +
        'gagal menyusul (uncertain, jangan kirim ulang teks): ' +
        String(e && e.message || e), true);
      err.partialSent = true;
      err.textMessageId = textMessageId;
      throw err;
    }
  }

  try {
    let custName = 'Pelanggan';
    let custId = null;
    const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
    if (cust) {
      custName = cust.name;
      custId = cust.id;
    }
    db.prepare(`
      INSERT INTO wa_chat_messages
      (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
      VALUES ('outbound', 'meta', ?, ?, ?, ?, ?, 'sent', ?)
    `).run(getSetting('meta_business_phone', ''), phone, custId, custName, text, metaMsgId);
  } catch (e) {}

  return { success: true, sent: true, provenFailed: false, uncertain: false,
    unknownShape: false, gateway: 'meta', imageSent: true,
    messageId: metaMsgId, textMessageId };
}

/**
 * Kirim Pesan Template Resmi via Meta Cloud API
 * @param {string} toPhone 
 * @param {string} templateName Nama template terdaftar di Meta
 * @param {string} languageCode Kode bahasa, misal 'id'
 * @param {Array} parameters Array parameter string misal ["Budi", "Rp 150.000", "10 Aug"]
 */
async function sendMetaTemplateMessage(toPhone, templateName, languageCode = 'id', parameters = [], options = {}) {
  if (!options.__waGuarded) {
    let heldReason = null;
    const res = await waGuard.run(
      { to: toPhone, text: `template:${templateName}:${(parameters || []).join('|')}`,
        category: options.category, allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey,
        eventType: options.eventType, recipientRole: options.recipientRole, onHeld: (r) => { heldReason = r; } },
      () => sendMetaTemplateMessage(toPhone, templateName, languageCode, parameters,
        { ...options, __waGuarded: true }));
    if (!res && heldReason) throw waGuard.heldError(heldReason);
    return res;
  }
  const phone = normalizePhone(toPhone);
  if (!/^62\d{8,13}$/.test(phone)) throw new Error('Nomor tujuan tidak valid.');
  templateName = String(templateName || '').trim();
  languageCode = String(languageCode || 'id').trim() || 'id';
  if (!templateName) throw new Error('Nama template Meta kosong; tidak dikirim.');
  const phoneNumberId = String(getSetting('meta_phone_number_id', '') || '').trim();
  const accessToken = String(getSetting('meta_access_token', '') || '').trim();

  if (!phoneNumberId || !accessToken) {
    throw new Error('Meta Cloud API belum dikonfigurasi. Harap isi Phone Number ID dan Access Token di Pengaturan WA.');
  }

  const components = [];
  if (Array.isArray(parameters) && parameters.length > 0) {
    components.push({
      type: 'body',
      parameters: parameters.map(val => ({
        type: 'text',
        text: String(val || '')
      }))
    });
  }

  const payload = {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'template',
    template: {
      name: templateName,
      language: {
        code: languageCode
      },
      components: components
    }
  };

  const metaMsgId = await metaPostMessage(phoneNumberId, accessToken, payload);

  // Simpan ke DB Chat Log
  try {
    let custName = 'Pelanggan';
    let custId = null;
    const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
    if (cust) {
      custName = cust.name;
      custId = cust.id;
    }

    const summaryText = `[Template Meta: ${templateName}] Parameter: ${parameters.join(', ')}`;
    db.prepare(`
      INSERT INTO wa_chat_messages 
      (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status, meta_message_id)
      VALUES ('outbound', 'meta', ?, ?, ?, ?, ?, 'sent', ?)
    `).run(getSetting('meta_business_phone', ''), phone, custId, custName, summaryText, metaMsgId);
  } catch (e) {}

  return { success: true, sent: true, provenFailed: false, uncertain: false, unknownShape: false, gateway: 'meta', messageId: metaMsgId };
}

/** Status secret webhook Meta untuk UI: boolean saja, nilai tidak keluar. */
function webhookSecretStatus() {
  return {
    appSecretConfigured: Boolean(configuredAppSecret()),
    verifyTokenConfigured: Boolean(configuredVerifyToken())
  };
}

module.exports = {
  normalizePhone,
  verifyWebhook,
  processWebhookEvent,
  verifyMetaSignature,
  webhookSecretStatus,
  sendMetaTextMessage,
  sendMetaImageMessage,
  META_IMAGE_CAPTION_MAX,
  sendMetaTemplateMessage
};
