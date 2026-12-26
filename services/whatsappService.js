const { logger } = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const db = require('../config/database');
const metaWAService = require('./metaWhatsappService');
const fonnteWAService = require('./fonnteWhatsappService');
const waGuard = require('../utils/waGuard');
const ticketGreeting = require('../utils/ticketGreeting');

/**
 * Unified WhatsApp Gateway Service
 * Menangani routing pengiriman pesan baik via Baileys (Unofficial Socket), Fonnte API, maupun Meta Cloud API (Official Meta).
 */

/**
 * Kirim pesan WhatsApp universal
 * @param {string} toPhone Nomor HP tujuan
 * @param {string} messageText Teks pesan
 * @param {object} options Opsi tambahan: { templateName, parameters, langCode, url, filename }
 */
async function sendWhatsAppMessage(toPhone, messageText, options = {}) {
  // Kontrak hasil SATU bentuk untuk semua gateway:
  // { sent:true, success:true, provenFailed:false, unknownShape:false,
  //   gateway, messageId } hanya bila gateway menyatakan terkirim.
  // Gagal/ditahan/bentuk tak dikenal = throw, tidak pernah sukses palsu
  // dan tidak pernah false/objek mentah yang terbaca truthy.
  const moneyPolicy = require('../utils/moneyRolePolicy');
  // Audit43 integrasi: satu definisi boolean settings di jalur
  // baca juga ('tidak'/'nonaktif' = mati, 'ya'/'aktif' = hidup).
  const enabled = require('../utils/backupSchedule')
    .parseBooleanSetting(getSetting('whatsapp_enabled', true), true);
  if (!enabled) throw new Error('WA_DISABLED: WhatsApp dimatikan di pengaturan.');
  if (!String(messageText || '').trim() && !options.templateName && !options.image) {
    throw new Error('Isi pesan WhatsApp kosong; tidak dikirim.');
  }
  const gatewayType = String(getSetting('wa_gateway_type', 'baileys') || 'baileys')
    .trim().toLowerCase();
  if (!['baileys', 'fonnte', 'meta'].includes(gatewayType)) {
    throw new Error('Gateway WhatsApp tidak dikenal; pesan tidak dikirim. Periksa Pengaturan WhatsApp.');
  }
  // Spintax {A|B} diurai SATU pintu sebelum gateway apa pun
  // (Audit33 #13): dulu hanya Baileys yang mengurai, Fonnte/
  // Meta menerima literal {A|B}. Template Meta resmi
  // (templateName) parameternya tidak diubah di sini.
  // Audit34 #6: opt-out eksplisit spintax:false DIHORMATI
  // untuk admin/internal — antrean teknisi (techWaNotify)
  // + securityWatchdog mengirim pola {a|b} sebagai
  // isi/fakta utuh, bukan pilihan. Audit35 #4: penerima
  // PELANGGAN tidak boleh literal {A|B} templat; opt-out
  // spintax:false untuk customer/payment_customer diabaikan
  // di pintu ini (pendaftaran/tiket selesai teks akhir).
  // Audit43 #6: recipientRole legacy (' Payment Customer ',
  // 'customer ') sama pelanggan untuk sapaan + spintax;
  // kategori legacy sama untuk konteks sapaan.
  const recipientRoleNorm = waGuard.normalizeRecipientRole(options.recipientRole);
  const categoryNorm = waGuard.normalizeCategory(options.category);
  const spintaxOptOut = options.spintax === false &&
    !['customer', 'payment_customer'].includes(recipientRoleNorm);
  if (String(messageText || '').trim() && !options.templateName &&
      !spintaxOptOut) {
    messageText = ticketGreeting.parseSpintax(messageText);
  } else if (messageText) {
    // Audit38 #9: jalur tanpa spintax tetap memulihkan
    // kurung fakta bertanda renderer, penanda tidak bocor.
    messageText = ticketGreeting.restoreFactBraces(messageText);
  }
  // Sapaan sopan semua WA pelanggan (Imam): hanya recipientRole
  // pelanggan/pembeli; admin/teknisi/seller/briefing tidak diubah.
  // Nama eksplisit (termasuk '' untuk broadcast gabungan satu
  // nomor banyak pelanggan -> cukup "Kak") dihormati; tanpa nama
  // eksplisit dicari dari data pelanggan nomor tujuan, dan bila
  // satu nomor dipakai banyak pelanggan nama tidak ditebak.
  const isCustomerRecipient = ['customer', 'payment_customer']
    .includes(recipientRoleNorm) &&
    !/(?:payment_seller|seller_topup|seller_deposit|agent_topup)/i.test(String(options.eventType || '')) &&
    !options.noCustomerGreeting;
  if (isCustomerRecipient && String(messageText || '').trim()) {
    let greetingName = options.customerName !== undefined
      ? options.customerName
      : (options.greetingName !== undefined ? options.greetingName : undefined);
    if (greetingName === undefined) {
      greetingName = '';
      try {
        const digits = String(toPhone || '').replace(/\D/g, '');
        const suffix = digits.slice(-10);
        if (suffix.length >= 9) {
          const rows = db.prepare(
            'SELECT name, phone FROM customers WHERE phone LIKE ?')
            .all('%' + suffix).filter((r) =>
              String(r.phone || '').replace(/\D/g, '').slice(-10) === suffix);
          if (rows.length === 1) greetingName = rows[0].name || '';
        }
      } catch (_) {}
    }
    messageText = ticketGreeting.ensureCustomerMessage(messageText, {
      name: greetingName || '',
      context: options.customerContext || options.context ||
        (categoryNorm === 'otp' ? 'otp'
          : categoryNorm === 'broadcast' ? 'broadcast'
          : categoryNorm === 'isolir' ? 'isolir'
          : categoryNorm === 'payment' ? 'payment_success'
          : categoryNorm === 'manual' ? 'manual' : ''),
    });
  }
  // Audit36 #9: corong semua gateway (Fonnte/Meta tidak lewat
  // sendWA Baileys) — hint BUKA hanya admin terbukti, teknisi
  // tanpa hint. Template Meta resmi tidak diubah.
  if (String(messageText || '').trim() && !options.templateName) {
    try {
      const brute36 = require('./bruteUnblockService');
      messageText = brute36.bruteAlertHintText(messageText, gatewayType,
        { isAdmin: brute36.isBukaAdminRole(options.recipientRole) });
    } catch (_) {}
  }
  let heldReason = null;
  const guardOpts = {
    to: toPhone, text: messageText, category: options.category,
    allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey,
    eventType: options.eventType, recipientRole: options.recipientRole,
    onHeld: (reason) => {
      heldReason = reason;
      if (typeof options.onHeld === 'function') {
        try { options.onHeld(reason); } catch (_) {}
      }
    }
  };
  const finish = (result) => {
    if (!result && heldReason) throw waGuard.heldError(heldReason);
    const norm = moneyPolicy.normalizeWaSendResult(result);
    if (!norm.sent) {
      // Audit 26 #2: hasil uncertain mempertahankan kodenya
      // WA_SEND_UNCERTAIN sampai antrean (techWaNotify), bukan
      // diratakan jadi error generik yang di-retry membabi buta.
      if (norm.uncertain) {
        throw waGuard.uncertainError(new Error(norm.message ||
          'hasil kirim WhatsApp tidak pasti'));
      }
      throw new Error(norm.message ||
        'WhatsApp belum terbukti terkirim; jangan anggap sukses.');
    }
    // imageSent jujur per gateway: hanya true bila gateway
    // menyatakan gambar ikut terkirim (Baileys/Fonnte file
    // multipart/Meta upload media). Fallback teks sesudah
    // gambar gagal = imageSent:false, bukan sukses gambar.
    const imageSent = options.image
      ? Boolean(result && typeof result === 'object' &&
          result.imageSent === true)
      : undefined;
    return { sent: true, success: true, provenFailed: false,
      unknownShape: false, gateway: gatewayType,
      messageId: norm.messageId || null,
      ...(options.image
        ? { imageSent,
            ...(imageSent ? {} : {
              warning: 'Gambar tidak terkirim; hanya teks yang terkirim.' }) }
        : {}) };
  };
  // Gambar (QRIS BC28/isolir) jalan lewat gateway AKTIF apa pun:
  // Baileys socket, Fonnte file multipart, Meta upload media.
  // Dulu Fonnte/Meta gambar dibuang diam-diam (hanya teks) dan
  // BC28 bertunggakan ditahan total di cron.
  if (gatewayType === 'fonnte') {
    return finish(await waGuard.run(guardOpts, async () =>
      fonnteWAService.sendFonnteMessage(toPhone, messageText, options)));
  }
  if (gatewayType === 'meta') {
    if (options.templateName && options.image) {
      throw new Error('Template Meta dengan gambar belum didukung; pesan tidak dikirim agar gambar tidak hilang diam-diam.');
    }
    return finish(await waGuard.run(guardOpts, async () =>
      options.templateName
        ? metaWAService.sendMetaTemplateMessage(
            toPhone, options.templateName, options.langCode || 'id',
            options.parameters || [], options)
        : options.image
          ? metaWAService.sendMetaImageMessage(
              toPhone, messageText, options.image, options)
          : metaWAService.sendMetaTextMessage(toPhone, messageText, options)));
  }
  // Baileys: sendWA sendiri lewat penjaga yang sama (satu antrean).
  const { sendWA, whatsappStatus } = await import('./whatsappBot.mjs');
  if (!whatsappStatus || whatsappStatus.connection !== 'open') {
    throw new Error('Bot WhatsApp (Baileys) belum terhubung / offline. Silakan scan QR Code di menu /admin/whatsapp.');
  }
  const result = finish(await sendWA(toPhone, messageText,
    { ...options, onHeld: guardOpts.onHeld }));
  try {
    const phone = metaWAService.normalizePhone(toPhone);
    let custName = '';
    let custId = null;
    const cust = db.prepare('SELECT id, name FROM customers WHERE phone LIKE ? OR phone LIKE ?').get(`%${phone.slice(-8)}%`, `%${phone}%`);
    if (cust) { custName = cust.name; custId = cust.id; }
    db.prepare(`
      INSERT INTO wa_chat_messages
      (direction, gateway, sender_phone, recipient_phone, customer_id, customer_name, message_text, status)
      VALUES ('outbound', 'baileys', 'baileys_bot', ?, ?, ?, ?, 'sent')
    `).run(phone, custId, custName, messageText);
  } catch (e) {}
  return result;
}

/**
 * Ambil riwayat chat / percakapan dengan nomor tertentu untuk Live Chat
 */
function getChatHistory(phone, limit = 50) {
  const normalized = metaWAService.normalizePhone(phone);
  if (!normalized) return [];

  // Ambil pesan TERBARU (bukan 100 tertua), tampil urut lama -> baru.
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT * FROM wa_chat_messages
      WHERE sender_phone LIKE ? OR recipient_phone LIKE ? OR sender_phone LIKE ? OR recipient_phone LIKE ?
      ORDER BY id DESC
      LIMIT ?
    ) ORDER BY id ASC
  `).all(`%${normalized.slice(-8)}%`, `%${normalized.slice(-8)}%`, `%${normalized}%`, `%${normalized}%`, Number(limit) || 50);

  return rows || [];
}

/**
 * Ambil daftar percakapan terbaru (Inbox Live Chat)
 */
function getRecentConversations(limit = 30) {
  const rows = db.prepare(`
    SELECT 
      m.id,
      m.direction,
      m.gateway,
      CASE WHEN m.direction = 'inbound' THEN m.sender_phone ELSE m.recipient_phone END as phone,
      m.customer_id,
      m.customer_name,
      m.message_text,
      m.status,
      m.created_at
    FROM wa_chat_messages m
    INNER JOIN (
      SELECT MAX(id) as max_id
      FROM wa_chat_messages
      GROUP BY CASE WHEN direction = 'inbound' THEN sender_phone ELSE recipient_phone END
    ) latest ON m.id = latest.max_id
    ORDER BY m.id DESC
    LIMIT ?
  `).all(Number(limit) || 30);

  return rows || [];
}

const DEFAULT_PAYMENT_SUCCESS_TEMPLATE = 
`{{sapaan}}

🧾 *BUKTI PEMBAYARAN RESMI (LUNAS)*
🏢 *{{company}}*
────────────────────────────
👤 *Pelanggan:* {{nama}}

Terima kasih, pembayaran tagihan internet Anda telah kami terima dan diverifikasi.

📋 *Rincian Pembayaran:*
• *No. Invoice:* #INV-{{no_invoice}}
• *ID Pelanggan:* {{username}}
• *Paket Layanan:* {{paket}}
• *Periode:* {{periode}}
• *Waktu Bayar:* {{waktu}}
• *Metode Bayar:* {{metode}}
• *Total Bayar:* *Rp {{total}}*
• *Status:* *LUNAS ✅*

🌐 *Status Layanan:*
Layanan internet Anda saat ini dalam status *AKTIF* dan dapat digunakan dengan nyaman.

────────────────────────────
🔗 *Cek Tagihan / Riwayat:*
{{link_portal}}

📞 *Bantuan & Layanan Pelanggan:*
WhatsApp: {{company_phone}}

_Simpan pesan ini sebagai bukti pembayaran yang sah dari {{company}}._\n\nSalam,\nTim Gobes Net`;

/**
 * Template lunas lama di database bisa memuat metode tetap
 * "Bank Transfer" walau pembayaran sebenarnya QRIS/tunai/dll,
 * termasuk format live "{{metode}} Bank Transfer" yang lolos
 * normalisasi lama. Baris Metode Bayar diluruskan menjadi
 * {{metode}} saja. Logika/QR pembayaran tidak diubah.
 */
function normalizePaymentSuccessTemplate(template) {
  const cleaned = String(template || '').replace(
    /^([^\n]*?\b(?:Metode\s+(?:Bayar|Pembayaran)|Payment\s+Method)\b\s*(?:\*?\s*:\s*\*?)\s*)[^\n]*$/gim,
    (line, prefix) => /bank\s+transfer/i.test(line) ? prefix + '{{metode}}' : line
  );
  return cleaned.trim()
    ? ticketGreeting.ensureCustomerTemplate(cleaned, 'payment_success')
    : cleaned;
}

const DEFAULT_BROADCAST_PAID_TEMPLATE =
`{{sapaan}}

Terima kasih atas kepercayaan dan pembayaran tepat waktu Kakak. Dengan senang hati kami kabarkan tagihan Kakak saat ini *sudah lunas / tidak ada tunggakan*, layanan dapat Kakak nikmati dengan nyaman.

👤 *Pelanggan:* {{nama}}
📦 *Paket:* {{paket}}
Portal pelanggan: {{link}}

Salam hormat,
Tim Gobes Net`;

/** Baris invoice PDF + login OTP, satu ejaan di semua pesan tagihan. */
const PDF_OTP_LINE =
  '🧾 *Invoice PDF:* tersedia di www.gobes.my.id — silakan masuk ' +
  'portal pelanggan dengan kode OTP WhatsApp, lalu unduh PDF ' +
  'tagihan Kakak di sana.';

/**
 * Pastikan fakta wajib BC28 tampil sopan+elegan walau template
 * tersimpan lama belum memuatnya: paket asli, periode, masa
 * layanan isolir-ke-isolir, batas pembayaran eksplisit
 * "tanggal isolir pukul 12.00 WIB" beserta tanggalnya, total,
 * nominal QRIS, dan baris PDF OTP www.gobes.my.id. Fakta yang
 * sudah tampil tidak didobel. Pelanggan lunas (paid=true)
 * tidak diberi batas/total/QRIS/Rp0. Murni teks; nominal
 * tidak dihitung ulang di sini.
 */
function ensureBroadcast28Facts(message, facts = {}) {
  let text = String(message || '').trim();
  const rp = (v) => 'Rp ' + Number(v).toLocaleString('id-ID');
  const lines = [];
  const paket = String(facts.paket || '').trim();
  if (paket && paket !== '-' && !text.includes(paket)) {
    lines.push(`📦 *Paket:* ${paket}`);
  }
  const periode = String(facts.periode || '').trim();
  if (periode && periode !== '-' && !text.includes(periode)) {
    lines.push(`📅 *Periode:* ${periode}`);
  }
  const masa = String(facts.masaLayanan || '').trim();
  if (masa && !text.includes(masa)) {
    lines.push(`🗓️ *Masa layanan:* ${masa}`);
  }
  // Batas eksplisit: frasa persis + tanggal isolir pelanggan.
  // Template lama yang hanya menulis "sebelum tanggal isolir"
  // (tanpa jam/tanggal) dilengkapi; yang sudah eksplisit utuh
  // tidak didobel.
  const batas = String(facts.batasIsolir || '').trim();
  if (!facts.paid && batas &&
      !(text.includes('tanggal isolir pukul 12.00 WIB') &&
        text.includes(batas))) {
    lines.push('⏰ *Batas pembayaran:* sebelum tanggal isolir ' +
      `pukul 12.00 WIB (${batas}).`);
  }
  if (!facts.paid && Number(facts.total) > 0 &&
      !text.includes(Number(facts.total).toLocaleString('id-ID'))) {
    lines.push(`💰 *Total Tagihan:* ${rp(facts.total)}`);
  }
  if (!facts.paid && Number(facts.qrisNominal) > 0 &&
      !/nominal qris/i.test(text)) {
    lines.push(`💰 *Nominal QRIS (termasuk kode unik):* ${rp(facts.qrisNominal)}`);
  }
  if (!(/www\.gobes\.my\.id/i.test(text) && /pdf/i.test(text) &&
      /otp/i.test(text))) {
    lines.push(PDF_OTP_LINE);
  }
  if (!lines.length) return text;
  const block = lines.join('\n');
  const closing = text.search(/\n\s*Salam(?: hormat)?\s*,/i);
  if (closing >= 0) {
    return text.slice(0, closing) + '\n\n' + block + text.slice(closing);
  }
  return text + '\n\n' + block;
}

/**
 * Kabar lunas broadcast tanggal 28 template terpisah dari pengingat
 * tunggakan. Baris "abaikan...", nominal Rp0, QRIS, dan variabel
 * tagihan/QRIS dibuang agar pelanggan lunas tidak menerima tagihan
 * Rp0/QRIS. Bila hasil bersih kosong, pakai template bawaan.
 */
function normalizeBroadcastPaidTemplate(template) {
  const cleaned = String(template || '')
    .split(/\r?\n/)
    .filter((line) => !/\babaikan\b/i.test(line)
      && !/\bRp\s*0(?:[.,]0+)?\b/i.test(line)
      && !/qris/i.test(line)
      && !/\{\{\s*(?:tagihan|qris_nominal|qris_kode|qris_qr)\s*\}\}/i.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return ticketGreeting.ensureCustomerTemplate(
    cleaned || DEFAULT_BROADCAST_PAID_TEMPLATE, 'broadcast_paid');
}

function renderBroadcastPaidTemplate(template, values = {}) {
  const portal = values.link || values.linkPortal || '-';
  const greetingName = values.greetingName !== undefined
    ? values.greetingName : values.nama;
  // Audit38 integrasi: nilai fakta (nama/paket/periode) yang
  // berisi {{...}}/{A|B}/$& bukan placeholder template; tandai
  // kurungnya + replacer fungsi agar tidak ikut terganti
  // berurutan. Parser spintax pengirim memulihkannya persis.
  const fact = (v) => ticketGreeting.protectFactBraces(v ?? '');
  return normalizeBroadcastPaidTemplate(template)
    .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
      () => fact(ticketGreeting.sapaanPelanggan(greetingName || '')))
    .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
      () => ticketGreeting.waktuSapaan())
    .replace(/{{nama}}/gi, () => fact(values.nama || 'Pelanggan'))
    .replace(/{{paket}}/gi, () => fact(values.paket || '-'))
    .replace(/{{periode}}/gi, () => fact(values.periode || '-'))
    .replace(/{{rincian}}/gi, () => fact(values.rincian || values.periode || '-'))
    .replace(/{{company}}/gi, () => fact(values.company || 'GOBESNET'))
    .replace(/{{link_portal}}/gi, () => portal)
    .replace(/{{link}}/gi, () => portal);
}


const DEFAULT_ISOLIR_TEMPLATE =
`{{sapaan}}

Mohon maaf yang sebesar-besarnya atas ketidaknyamanannya, Kak. Layanan Kakak saat ini terisolir sementara, dan kami sangat berterima kasih atas pengertian Kakak.

👤 *Pelanggan:* {{nama}}
Layanan internet Kakak (Paket {{paket}}) saat ini ditangguhkan (Terisolir) karena belum melunasi tagihan sebesar *Rp {{tagihan}}*. Begitu pembayaran kami terima, layanan Kakak kami buka kembali secepatnya.

{{qris_qr}}

Portal pelanggan: {{link}}

Salam hormat,
Tim Gobes Net`;

/**
 * Template isolir lama di database bisa dobel/kontradiktif sesudah
 * gambar QRIS ditambahkan. Pola live persis (audit 130237/133354):
 * baris tagihan "Rp {{tagihan}} {{qris_nominal}}" berdampingan tanpa
 * label, "Silakan scan QRIS terlampir...:" + {{qris_qr}}, lalu
 * "Pembayaran WAJIB dilakukan melalui {{qris_qr}} di link berikut:"
 * + link portal yang tampil lagi sebagai baris portal, dan ajakan
 * kirim bukti transfer. Normalisasi satu jalur (tampil/simpan/render):
 * - satu instruksi QRIS saja, sebagai baris {{qris_qr}} tunggal;
 * - satu baris portal berlabel saja, berapa pun varian {{link}}/
 *   {{link_portal}} dan kalimat portal yang tersimpan;
 * - {{tagihan}} = total tunggakan tampil sekali per baris, tidak
 *   menggantung dobel; {{qris_nominal}} tidak hilang dan tidak
 *   menempel tanpa label: selalu dipindah ke baris berlabel
 *   "Nominal QRIS (termasuk kode unik)" sesudah {{qris_qr}};
 * - konteks "tagihan sebesar" memakai {{tagihan}}, konteks
 *   "scan QRIS sebesar" memakai {{qris_nominal}} berlabel.
 * Logika/nominal/QR pembayaran tidak diubah.
 */
function normalizeIsolirTemplate(template) {
  const raw = String(template || '').trim();
  if (!raw) return DEFAULT_ISOLIR_TEMPLATE;
  const LABELED_NOMINAL =
    '💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}';
  const CANONICAL_PORTAL = 'Portal pelanggan: {{link}}';
  const out = [];
  let seenQris = false;
  let seenPortal = false;
  let needsNominalLabel = false;
  let nominalLabelPlaced = false;

  const hasVar = (line, name) =>
    new RegExp('\\{\\{\\s*' + name + '\\s*\\}\\}', 'i').test(line);
  const stripVar = (line, name) =>
    line.replace(new RegExp('\\{\\{\\s*' + name + '\\s*\\}\\}', 'gi'), '');
  // Bersihkan sisa menggantung sesudah variabel dicabut dari baris:
  // "Rp *.", "* *", spasi ganda, spasi sebelum tanda baca.
  const cleanDangling = (line) => line
    .replace(/\bRp\s*(?=[*.,;:!?)]|$)/gi, '')
    .replace(/\*\s*\*/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+\*(?=[.,;:!?]|$)/g, '*')
    .trimEnd();
  const isLabeledNominalLine = (line) =>
    hasVar(line, 'qris_nominal') && /nominal\s+qris/i.test(line) &&
    /kode\s+unik/i.test(line);
  const placeNominalLabel = () => {
    if (!needsNominalLabel || nominalLabelPlaced) return;
    const qrisIdx = out.indexOf('{{qris_qr}}');
    if (qrisIdx >= 0) out.splice(qrisIdx + 1, 0, LABELED_NOMINAL);
    else out.push(LABELED_NOMINAL);
    nominalLabelPlaced = true;
  };
  const pushLine = (line) => {
    // Baris identik berurutan (selain baris kosong) tampil sekali.
    const prev = [...out].reverse().find((l) => l.trim() !== '');
    if (line.trim() !== '' && prev === line) return;
    out.push(line);
  };
  const ensurePortal = () => {
    if (seenPortal) return;
    seenPortal = true;
    pushLine(CANONICAL_PORTAL);
  };

  for (const originalLine of raw.split(/\r?\n/)) {
    let line = originalLine;

    // Ajakan bukti transfer kontradiktif dengan QRIS otomatis.
    if (/kirim\s+bukti\s+(?:transfer|bayar|pembayaran)/i.test(line)) continue;
    // Sisa menggantung "di link berikut:" tanpa link.
    if (/^\s*(?:di\s+)?link\s+berikut\s*:?\s*$/i.test(line)) continue;

    // --- Nominal: {{qris_nominal}} selalu berlabel, tidak hilang ---
    if (isLabeledNominalLine(line)) {
      needsNominalLabel = true;
      if (!nominalLabelPlaced) {
        pushLine(LABELED_NOMINAL);
        nominalLabelPlaced = true;
      }
      continue;
    }
    if (hasVar(line, 'qris_nominal')) {
      needsNominalLabel = true;
      if (!hasVar(line, 'tagihan') && /tagihan\s+sebesar/i.test(line)) {
        // Kalimat tagihan memakai total tunggakan; nominal unik
        // tetap tampil terpisah berlabel (tidak hilang).
        line = line.replace(/\{\{\s*qris_nominal\s*\}\}/gi, '{{tagihan}}');
      } else {
        // Cabut dari baris ini (termasuk pola live berdampingan
        // "Rp {{tagihan}} {{qris_nominal}}"); label dipasang
        // sesudah {{qris_qr}} oleh placeNominalLabel().
        line = cleanDangling(stripVar(line, 'qris_nominal'));
        // Baris sisa hanya label nominal kosong -> buang.
        if (/^[\s💰*]*(?:nominal(?:\s+qris)?|total\s+tagihan|tagihan)?\s*:?\s*\*?\s*$/i.test(line)) {
          if (seenQris) placeNominalLabel();
          continue;
        }
      }
    }
    // "scan QRIS sebesar Rp {{tagihan}}" = nominal unik berlabel.
    if (!hasVar(line, 'qris_nominal') && hasVar(line, 'tagihan') &&
        /(?:scan|qris)[^\n]*sebesar/i.test(line) &&
        !/tagihan\s+sebesar/i.test(line)) {
      needsNominalLabel = true;
      line = cleanDangling(stripVar(line, 'tagihan'));
    }
    // {{tagihan}} dobel dalam satu baris tampil sekali.
    if ((line.match(/\{\{\s*tagihan\s*\}\}/gi) || []).length > 1) {
      let kept = false;
      line = cleanDangling(line.replace(/\{\{\s*tagihan\s*\}\}/gi, () => {
        if (kept) return '';
        kept = true;
        return '{{tagihan}}';
      }));
    }

    // --- Portal/link: satu baris berlabel, varian apa pun ---
    if (hasVar(line, 'link') || hasVar(line, 'link_portal')) {
      const remainder = cleanDangling(
        stripVar(stripVar(line, 'link'), 'link_portal'));
      const otherVars = /\{\{\s*(?:nama|paket|tagihan|periode|rincian|rincian_detail|company|qris_kode)\s*\}\}/i.test(remainder);
      const portalInstruction =
        /portal/i.test(remainder) || /link\s+berikut/i.test(remainder) ||
        remainder.replace(/[^\p{L}\p{N}]/gu, '').length < 4;
      if (otherVars && !portalInstruction) {
        // Kalimat lain yang kebetulan memuat link: teksnya tetap,
        // link dipindah ke baris portal berlabel satu-satunya.
        pushLine(remainder);
        ensurePortal();
      } else {
        ensurePortal();
      }
      continue;
    }
    // Kalimat portal tanpa variabel link (mis. "Pembayaran WAJIB
    // dilakukan melalui portal pelanggan di link berikut:") adalah
    // portal kedua yang menggantung; baris portal berlabel cukup.
    if (/portal/i.test(line) &&
        (/(?:melalui|di\s+link|link\s+berikut)/i.test(line) || /:\s*$/.test(line)) &&
        !/\{\{/.test(line)) {
      ensurePortal();
      continue;
    }

    // --- Instruksi QRIS: satu baris {{qris_qr}} tunggal ---
    const isQrisInstruction = hasVar(line, 'qris_qr') ||
      (/qris/i.test(line) && /(?:scan|terlampir|gambar)/i.test(line));
    if (isQrisInstruction) {
      const remainder = cleanDangling(stripVar(line, 'qris_qr'));
      const otherVars = /\{\{\s*(?:nama|paket|tagihan|periode|rincian|rincian_detail|company|qris_kode)\s*\}\}/i.test(remainder);
      if (!seenQris) {
        seenQris = true;
        pushLine('{{qris_qr}}');
        placeNominalLabel();
      }
      // Teks lain di baris yang sama jangan hilang; kalimat
      // instruksi/WAJIB/link-berikut memang dibuang.
      if (otherVars) pushLine(remainder);
      continue;
    }

    pushLine(line);
  }

  const insertBeforeClosing = (text, addition) => {
    const closing = text.search(/\n\s*(?:Terima kasih|Salam\b)/i);
    if (closing >= 0) return text.slice(0, closing) + '\n\n' + addition + text.slice(closing);
    return text + '\n\n' + addition;
  };
  let cleaned = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return DEFAULT_ISOLIR_TEMPLATE;
  if (!seenQris) {
    cleaned = insertBeforeClosing(cleaned, '{{qris_qr}}');
    seenQris = true;
  }
  if (needsNominalLabel && !nominalLabelPlaced) {
    // Label tepat sesudah baris {{qris_qr}}.
    cleaned = cleaned.replace(/^\{\{qris_qr\}\}$/m,
      '{{qris_qr}}\n' + LABELED_NOMINAL);
    nominalLabelPlaced = true;
  }
  if (!seenPortal) cleaned = insertBeforeClosing(cleaned, CANONICAL_PORTAL);
  return ticketGreeting.ensureCustomerTemplate(
    cleaned.replace(/\n{3,}/g, '\n\n').trim() ||
      DEFAULT_ISOLIR_TEMPLATE, 'isolir');
}

/**
 * Render template isolir ternormalisasi. {{qris_qr}} satu kalimat:
 * gambar terlampir bila ada, arahan portal bila QRIS gagal dibuat;
 * link portal tidak diulang di dalamnya (baris portal terpisah).
 * values.tagihan = total tunggakan, values.qrisNominal = nominal
 * unik QRIS; keduanya tidak dicampur.
 */
function renderIsolirTemplate(template, values = {}) {
  const link = values.link || values.linkPortal || '-';
  const qrisText = values.qrisAttached
    ? 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.'
    : 'Silakan lakukan pembayaran melalui portal pelanggan di bawah ini.';
  // Audit38 integrasi: sama seperti broadcast lunas, nilai
  // fakta ditandai kurungnya + replacer fungsi.
  const fact = (v) => ticketGreeting.protectFactBraces(v ?? '');
  const renderedIsolir = normalizeIsolirTemplate(template)
    .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
      () => fact(ticketGreeting.sapaanPelanggan(
        values.greetingName !== undefined ? values.greetingName
          : (values.nama || ''))))
    .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
      () => ticketGreeting.waktuSapaan())
    .replace(/{{nama}}/gi, () => fact(values.nama || 'Pelanggan'))
    .replace(/{{paket}}/gi, () => fact(values.paket || '-'))
    .replace(/{{tagihan}}/gi, () => String(values.tagihan || '-'))
    .replace(/{{qris_nominal}}/gi, () => String(values.qrisNominal || values.tagihan || '-'))
    .replace(/{{qris_kode}}/gi, () => String(values.qrisKode || '000'))
    .replace(/{{qris_qr}}/gi, () => qrisText)
    .replace(/{{rincian_detail}}/gi, () => fact(values.rincianDetail || ''))
    .replace(/{{rincian}}/gi, () => fact(values.rincian || values.periode || '-'))
    .replace(/{{periode}}/gi, () => fact(values.periode || values.rincian || '-'))
    .replace(/{{link_portal}}/gi, () => link)
    .replace(/{{link}}/gi, () => link)
    .replace(/{{company}}/gi, () => fact(values.company || 'GOBESNET'))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Baris PDF OTP sama seperti BC28, tidak dobel bila template
  // tersimpan sudah memuatnya.
  return ensureBroadcast28Facts(renderedIsolir, { paid: true });
}


const DEFAULT_REMINDER_TEMPLATE =
`{{sapaan}}

Terima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net. Mohon berkenan melakukan pembayaran sebelum jatuh tempo agar layanan Kakak tetap lancar.

👤 *Pelanggan:* {{nama}}
Ini adalah pengingat sebelum tanggal jatuh tempo/isolir.

📦 *Paket:* {{paket}}
💰 *Total Tagihan:* Rp {{tagihan}}
💰 *Nominal QRIS:* Rp {{qris_nominal}}
📅 *Periode:* {{rincian}}

Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}

Terima kasih atas kerja samanya.
Salam,
Tim Gobes Net`;

const DEFAULT_QRIS_MANUAL_TEMPLATE =
`{{sapaan}}

Terima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net. Mohon berkenan melakukan pembayaran sebelum jatuh tempo agar layanan Kakak tetap lancar.

👤 *Pelanggan:* {{nama}}
Berikut rincian tagihan manual + Kode Bayar QRIS Kakak:

📦 *Paket:* {{paket}}
📅 *Periode:* {{periode}}
💰 *Total Tagihan:* Rp {{tagihan}}
💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}

{{qris_qr}}

Portal pelanggan: {{link}}

Terima kasih.
Salam,
Tim Gobes Net`;

/**
 * Normalisasi template pengingat tagihan dan QRIS manual satu jalur
 * (tampil/simpan/render), melanjutkan sapuan kelas cacat isolir:
 * - {{tagihan}} selalu total tagihan (ditambahkan berlabel bila
 *   template lama belum memuatnya), {{qris_nominal}} selalu tampil
 *   sekali pada baris berlabel sendiri (pengingat: "Nominal QRIS";
 *   QRIS manual: "Nominal QRIS (termasuk kode unik)"), tidak pernah
 *   menempel tanpa label di samping {{tagihan}} atau berlabel
 *   "Nominal"/"Total Tagihan" yang membingungkan;
 * - template QRIS manual selalu memuat satu {{qris_qr}} dan satu
 *   tautan portal berlabel; pengingat mempertahankan satu tautan
 *   portal (kalimat portal yang sudah ada tidak didobel);
 * - instruksi scan + {{qris_qr}} diringkas satu baris, varian
 *   {{link}}/{{link_portal}} tampil sekali.
 * Spintax {A|B} dan teks lain dipertahankan. Nominal/status/QR
 * pembayaran tidak diubah; ini hanya label template.
 */
function normalizeBillingTemplate(template, options = {}) {
  const manual = !!options.manual;
  const raw = String(template || '').trim();
  if (!raw) return manual ? DEFAULT_QRIS_MANUAL_TEMPLATE : DEFAULT_REMINDER_TEMPLATE;
  const LABELED_NOMINAL = manual
    ? '💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}'
    : '💰 *Nominal QRIS:* Rp {{qris_nominal}}';
  const CANONICAL_PORTAL = 'Portal pelanggan: {{link}}';
  const out = [];
  let seenQris = false;
  let seenPortal = false;

  const hasVar = (line, name) =>
    new RegExp('\\{\\{\\s*' + name + '\\s*\\}\\}', 'i').test(line);
  const stripVar = (line, name) =>
    line.replace(new RegExp('\\{\\{\\s*' + name + '\\s*\\}\\}', 'gi'), '');
  const cleanDangling = (line) => line
    .replace(/\bRp\s*(?=[*.,;:!?)]|$)/gi, '')
    .replace(/\*\s*\*/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+\*(?=[.,;:!?]|$)/g, '*')
    .trimEnd();
  const pushLine = (line) => {
    const prev = [...out].reverse().find((l) => l.trim() !== '');
    if (line.trim() !== '' && prev === line) return;
    out.push(line);
  };
  const ensurePortal = () => {
    if (seenPortal) return;
    seenPortal = true;
    pushLine(CANONICAL_PORTAL);
  };

  for (const originalLine of raw.split(/\r?\n/)) {
    let line = originalLine;
    if (/^\s*(?:di\s+)?link\s+berikut\s*:?\s*$/i.test(line)) continue;

    // {{qris_nominal}} dicabut dari baris mana pun; baris berlabel
    // dipasang sekali sesudah perulangan (posisi sesudah tagihan).
    if (hasVar(line, 'qris_nominal')) {
      if (!hasVar(line, 'tagihan') &&
          /(?:total\s+tagihan|tagihan\s+sebesar)/i.test(line) &&
          !/qris/i.test(line)) {
        // "Total Tagihan: Rp {{qris_nominal}}" = total memakai
        // {{tagihan}}; nominal QRIS tetap tampil berlabel terpisah.
        line = line.replace(/\{\{\s*qris_nominal\s*\}\}/gi, '{{tagihan}}');
      } else {
        line = cleanDangling(stripVar(line, 'qris_nominal'));
        if (/^[\s💰📌*]*(?:nominal(?:\s+qris)?(?:\s*\(termasuk kode unik\))?|total\s+tagihan|tagihan)?\s*:?\s*\*?\s*$/i.test(line)) {
          continue;
        }
      }
    }
    // "scan QRIS sebesar Rp {{tagihan}}" adalah nominal QRIS.
    if (!hasVar(line, 'qris_nominal') && hasVar(line, 'tagihan') &&
        /(?:scan|qris)[^\n]*sebesar/i.test(line) &&
        !/tagihan\s+sebesar/i.test(line)) {
      line = cleanDangling(stripVar(line, 'tagihan'));
      if (/^[\s💰📌*]*(?:silakan\s+|mohon\s+)?(?:scan\s+)?qris(?:\s+sebesar)?\s*:?\s*\*?\s*$/i.test(line)) {
        if (manual && !seenQris) { seenQris = true; pushLine('{{qris_qr}}'); }
        continue;
      }
    }
    // {{tagihan}} dobel dalam satu baris tampil sekali.
    if ((line.match(/\{\{\s*tagihan\s*\}\}/gi) || []).length > 1) {
      let kept = false;
      line = cleanDangling(line.replace(/\{\{\s*tagihan\s*\}\}/gi, () => {
        if (kept) return '';
        kept = true;
        return '{{tagihan}}';
      }));
    }

    // Portal/link: satu tautan saja. Kalimat portal pengingat yang
    // sudah berlabel dipertahankan; sisanya baris portal kanonis.
    if (hasVar(line, 'link') || hasVar(line, 'link_portal')) {
      const remainder = cleanDangling(
        stripVar(stripVar(line, 'link'), 'link_portal'));
      const otherVars = /\{\{\s*(?:nama|paket|tagihan|periode|rincian|rincian_detail|company|qris_kode)\s*\}\}/i.test(remainder);
      const portalSentence = /portal/i.test(remainder) &&
        remainder.replace(/[^\p{L}\p{N}]/gu, '').length >= 4 &&
        !/link\s+berikut\s*:?\s*$/i.test(remainder);
      if (!seenPortal && portalSentence && !otherVars) {
        seenPortal = true;
        let keptLink = false;
        pushLine(cleanDangling(line
          .replace(/\{\{\s*link(?:_portal)?\s*\}\}/gi, () => {
            if (keptLink) return '';
            keptLink = true;
            return '{{link}}';
          })));
      } else {
        if (otherVars) pushLine(remainder);
        ensurePortal();
      }
      continue;
    }
    if (/portal/i.test(line) &&
        (/(?:melalui|di\s+link|link\s+berikut)/i.test(line) || /:\s*$/.test(line)) &&
        !/\{\{/.test(line)) {
      ensurePortal();
      continue;
    }

    // Instruksi QRIS: satu baris {{qris_qr}} tunggal (manual).
    const isQrisInstruction = hasVar(line, 'qris_qr') ||
      (manual && /qris/i.test(line) && /(?:scan|terlampir|gambar)/i.test(line));
    if (isQrisInstruction) {
      const remainder = cleanDangling(stripVar(line, 'qris_qr'));
      const otherVars = /\{\{\s*(?:nama|paket|tagihan|periode|rincian|rincian_detail|company|qris_kode)\s*\}\}/i.test(remainder);
      if (!seenQris) {
        seenQris = true;
        pushLine('{{qris_qr}}');
      }
      if (otherVars) pushLine(remainder);
      continue;
    }

    pushLine(line);
  }

  const insertBeforeClosing = (text, addition) => {
    const closing = text.search(/\n\s*(?:Terima kasih|Salam\b)/i);
    if (closing >= 0) return text.slice(0, closing) + '\n\n' + addition + text.slice(closing);
    return text + '\n\n' + addition;
  };
  let cleaned = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return manual ? DEFAULT_QRIS_MANUAL_TEMPLATE : DEFAULT_REMINDER_TEMPLATE;

  // Baris nominal QRIS berlabel tepat sesudah baris total tagihan;
  // tanpa baris tagihan, sesudah periode/paket; terakhir sebelum
  // {{qris_qr}}/portal/penutup.
  const lines = cleaned.split('\n');
  const tagihanIdx = lines.findIndex((l) => hasVar(l, 'tagihan'));
  let nominalIdx = tagihanIdx;
  if (nominalIdx < 0) nominalIdx = lines.findIndex((l) => hasVar(l, 'periode') || hasVar(l, 'rincian'));
  if (nominalIdx < 0) nominalIdx = lines.findIndex((l) => hasVar(l, 'paket'));
  if (nominalIdx >= 0) {
    // Tanpa baris total, total + nominal QRIS masuk berurutan.
    const additions = tagihanIdx >= 0
      ? [LABELED_NOMINAL]
      : ['💰 *Total Tagihan:* Rp {{tagihan}}', LABELED_NOMINAL];
    lines.splice(nominalIdx + 1, 0, ...additions);
    cleaned = lines.join('\n');
  } else {
    cleaned = insertBeforeClosing(cleaned,
      '💰 *Total Tagihan:* Rp {{tagihan}}\n' + LABELED_NOMINAL);
  }

  if (manual && !seenQris) {
    cleaned = insertBeforeClosing(cleaned, '{{qris_qr}}');
    seenQris = true;
  }
  if (!seenPortal) cleaned = insertBeforeClosing(cleaned, CANONICAL_PORTAL);
  return ticketGreeting.ensureCustomerTemplate(
    cleaned.replace(/\n{3,}/g, '\n\n').trim() ||
      (manual ? DEFAULT_QRIS_MANUAL_TEMPLATE : DEFAULT_REMINDER_TEMPLATE),
    'billing');
}

function normalizeReminderTemplate(template) {
  return normalizeBillingTemplate(template, { manual: false });
}

function normalizeQrisManualTemplate(template) {
  return normalizeBillingTemplate(template, { manual: true });
}

const INDONESIAN_MONTH_NAMES = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

function getIndonesianMonthName(monthNumber) {
  const m = parseInt(monthNumber, 10);
  if (m >= 1 && m <= 12) {
    return INDONESIAN_MONTH_NAMES[m - 1];
  }
  return String(monthNumber || '').trim();
}

/**
 * Format periode bulan dan tahun ke dalam bahasa Indonesia, misal: "Oktober 2026"
 * @param {string|number} month - Bulan (angka 1-12 atau string nama bulan atau "10/2026")
 * @param {string|number} [year] - Tahun (misal 2026)
 * @returns {string} Contoh: "Oktober 2026"
 */
function formatIndonesianPeriod(month, year) {
  if (!month && !year) return 'periode belum terbaca';
  let m = String(month || '').trim();
  let y = String(year || '').trim();

  if (!y && m.includes('/')) {
    const parts = m.split('/');
    m = parts[0].trim();
    y = parts[1].trim();
  } else if (!y && m.includes('-')) {
    const parts = m.split('-');
    if (parts[0].length === 4) {
      y = parts[0].trim();
      m = parts[1].trim();
    } else {
      m = parts[0].trim();
      y = parts[1].trim();
    }
  }

  // Tahun yang hadir wajib sah; periode rusak tidak ditampilkan mentah.
  if (y && (!/^\d+$/.test(y) || Number(y) < 2000 || Number(y) > 2100)) {
    return 'periode belum terbaca';
  }
  // Jika terdapat koma (banyak bulan)
  if (m.includes(',')) {
    const monthItems = m.split(',').map(x => x.trim()).filter(Boolean);
    if (monthItems.some(x => /^\d+$/.test(x) && (Number(x) < 1 || Number(x) > 12))) {
      return 'periode belum terbaca';
    }
    const formattedMonths = monthItems.map(x => getIndonesianMonthName(x));
    if (formattedMonths.length === 2) {
      return `${formattedMonths[0]} & ${formattedMonths[1]}${y ? ' ' + y : ''}`;
    } else if (formattedMonths.length > 2) {
      const last = formattedMonths.pop();
      return `${formattedMonths.join(', ')} & ${last}${y ? ' ' + y : ''}`;
    }
    return `${formattedMonths.join(', ')}${y ? ' ' + y : ''}`;
  }

  if (/^\d+$/.test(m) && (Number(m) < 1 || Number(m) > 12)) {
    return 'periode belum terbaca';
  }
  if (!m) return 'periode belum terbaca';
  const mName = getIndonesianMonthName(m);
  return y ? `${mName} ${y}` : mName;
}

/**
 * Format daftar tagihan belum lunas (unpaid invoices) menjadi ringkasan yang jelas:
 * - count: jumlah tagihan belum lunas
 * - totalAmount: akumulasi nominal rupiah
 * - totalAmountStr: format string rupiah (misal "220.000")
 * - periodText: nama bulan dalam huruf (misal "September & Oktober 2026 (2 Bulan)")
 * - breakdownText: rincian baris per bulan
 * - isMultiple: boolean apakah menunggak > 1 bulan
 */
function formatUnpaidInvoicesSummary(unpaidInvoices) {
  if (!unpaidInvoices || !Array.isArray(unpaidInvoices) || unpaidInvoices.length === 0) {
    return {
      count: 0,
      totalAmount: 0,
      totalAmountStr: '0',
      periodText: '-',
      breakdownText: '',
      isMultiple: false
    };
  }

  const formatter = new Intl.NumberFormat('id-ID');
  const count = unpaidInvoices.length;
  const totalAmount = unpaidInvoices.reduce((sum, inv) => sum + (Number(inv.amount) || 0), 0);
  const totalAmountStr = formatter.format(totalAmount);

  // Urutkan invoice berdasarkan period_year asc, period_month asc, id asc
  const sorted = [...unpaidInvoices].sort((a, b) => {
    const yA = Number(a.period_year) || 0;
    const yB = Number(b.period_year) || 0;
    if (yA !== yB) return yA - yB;
    const mA = Number(a.period_month) || 0;
    const mB = Number(b.period_month) || 0;
    if (mA !== mB) return mA - mB;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });

  const periodStrings = sorted.map(inv => formatIndonesianPeriod(inv.period_month, inv.period_year));

  let periodText = '';
  if (periodStrings.length === 1) {
    periodText = periodStrings[0];
  } else if (periodStrings.length === 2) {
    periodText = `${periodStrings[0]} & ${periodStrings[1]}`;
  } else {
    const last = periodStrings[periodStrings.length - 1];
    periodText = `${periodStrings.slice(0, -1).join(', ')} & ${last}`;
  }

  const breakdownLines = sorted.map(inv => {
    const pStr = formatIndonesianPeriod(inv.period_month, inv.period_year);
    const amtStr = formatter.format(Number(inv.amount) || 0);
    return `• *${pStr}:* Rp ${amtStr}${inv.id ? ` (Inv #${inv.id})` : ''}`;
  });

  return {
    count,
    totalAmount,
    totalAmountStr,
    periodText: count > 1 ? `${periodText} (${count} Bulan)` : periodText,
    breakdownText: breakdownLines.join('\n'),
    isMultiple: count > 1
  };
}

/**
 * Format Payment Success WhatsApp Message
 */
function formatPaymentSuccessMessage({
  customerName = '',
  invoiceId = '',
  customerUsername = '',
  packageName = '',
  periodMonth = '',
  periodYear = '',
  amount = null,
  paymentMethod = '',
  paidAt = null,
  companyName = '',
  companyPhone = '',
  portalUrl = '',
  customTemplate = '',
  remainingUnpaidInvoices = null,
  customerId = null
}) {
  let template = normalizePaymentSuccessTemplate(customTemplate || DEFAULT_PAYMENT_SUCCESS_TEMPLATE).trim();
  if (!template) template = DEFAULT_PAYMENT_SUCCESS_TEMPLATE;

  const periodText = formatIndonesianPeriod(periodMonth, periodYear);

  const tz = getSetting('timezone', 'Asia/Jakarta');
  let tzSuffix = 'WIB';
  if (/Makassar|Ujung_Pandang|Bali|Pontianak|Banjarmasin|Manado|Mataram|Kupang/i.test(tz)) {
    tzSuffix = 'WITA';
  } else if (/Jayapura|Ambon|Papua|Maluku/i.test(tz)) {
    tzSuffix = 'WIT';
  } else if (!/Jakarta|Bangkok|Asia\/Jakarta/i.test(tz)) {
    tzSuffix = tz;
  }

  let formattedTime = '';
  try {
    const { formatDateLocal } = require('../config/settingsManager');
    formattedTime = `${formatDateLocal(paidAt || new Date())} ${tzSuffix}`;
  } catch {
    const now = new Date();
    formattedTime = `${now.toLocaleDateString('id-ID')} ${now.toLocaleTimeString('id-ID')} ${tzSuffix}`;
  }

  const formattedAmount = (amount === null || amount === undefined || amount === '' ||
    !Number.isFinite(Number(amount)))
    ? 'nominal belum terbaca'
    : Number(amount).toLocaleString('id-ID');

  let remainingList = remainingUnpaidInvoices;
  if (remainingList === null && customerId) {
    try {
      const billingSvc = require('./billingService.js');
      const allUnpaid = billingSvc.getUnpaidInvoicesByCustomerId(customerId) || [];
      remainingList = allUnpaid.filter(inv => String(inv.id) !== String(invoiceId));
    } catch (e) {}
  }

  // Format informasi sisa tunggakan jika ada
  let tunggakanInfo = '';
  if (remainingList && Array.isArray(remainingList) && remainingList.length > 0) {
    const summary = formatUnpaidInvoicesSummary(remainingList);
    tunggakanInfo = `\n⚠️ *Perhatian Tunggakan Lain:*\nMasih ada *${summary.count} tagihan lain* belum lunas:\n${summary.breakdownText}\n💰 *Total Sisa Tunggakan:* *Rp ${summary.totalAmountStr}*\n_Mohon segera diselesaikan agar layanan tetap lancar._\n`;
  }

  // Audit38 #9: nilai fakta dilindungi kurungnya dan
  // pola $ pada nilai tidak mengembang jadi placeholder.
  const fact = (v) => ticketGreeting.protectFactBraces(v ?? '');
  let rendered = template
    .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
      () => fact(ticketGreeting.sapaanPelanggan(customerName || '')))
    .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
      () => fact(ticketGreeting.waktuSapaan()))
    .replace(/{{nama}}/gi, () => fact(customerName || 'Pelanggan'))
    .replace(/{{no_invoice}}/gi, () => fact(String(invoiceId || '-')))
    .replace(/{{invoice_id}}/gi, () => fact(String(invoiceId || '-')))
    .replace(/{{username}}/gi, () => fact(customerUsername || '-'))
    .replace(/{{id_pelanggan}}/gi, () => fact(customerUsername || '-'))
    .replace(/{{paket}}/gi, () => fact(packageName || '-'))
    .replace(/{{periode}}/gi, () => fact(periodText))
    .replace(/{{total}}/gi, () => fact(formattedAmount))
    .replace(/{{metode}}/gi, () => fact(paymentMethod || 'Admin / Kasir'))
    .replace(/{{waktu}}/gi, () => fact(formattedTime))
    .replace(/{{tanggal}}/gi, () => fact(formattedTime))
    .replace(/{{company}}/gi, () => fact(companyName || 'GOBESNET'))
    .replace(/{{company_phone}}/gi, () => fact(companyPhone || '-'))
    .replace(/{{link_portal}}/gi, () => fact(portalUrl || '-'))
    .replace(/{{link}}/gi, () => fact(portalUrl || '-'))
    .replace(/{{tunggakan_info}}/gi, () => fact(tunggakanInfo));

  // Jika template belum memiliki placeholder {{tunggakan_info}} tapi ada tunggakan lain, sisipkan sebelum link atau footer
  if (tunggakanInfo && !template.includes('{{tunggakan_info}}')) {
    if (rendered.includes('───')) {
      const idx = rendered.lastIndexOf('───');
      rendered = rendered.slice(0, idx) + `${tunggakanInfo}\n` + rendered.slice(idx);
    } else {
      rendered += `\n${tunggakanInfo}`;
    }
  }

  // Spintax {A|B|C} parser bersama (satu pintu juga di
  // sendWhatsAppMessage sebelum gateway).
  rendered = ticketGreeting.parseSpintax(rendered);

  return ticketGreeting.ensureCustomerMessage(rendered, {
    name: customerName || '', context: 'payment_success' });
}

/* Template kelompok pelanggan lain yang bisa diedit Imam di
 * WhatsApp -> Templat Pesan. Variabel sapaan/nama + rincian
 * kelompok; fakta kritis (kode OTP/voucher, nominal) ditambah
 * kembali bila template editan Imam menghilangkannya. */
const DEFAULT_CUSTOMER_TEMPLATES = {
  whatsapp_gangguan_message:
    '{{sapaan}}\n\nMohon maaf atas ketidaknyamanannya. ' +
    'Terima kasih atas kesabaran dan pengertian Kakak.\n\n' +
    '⚠️ *Info Gangguan / Pemeliharaan*\n{{rincian}}\n\n' +
    'Tim kami sedang menangani dan akan mengabari perkembangannya. ' +
    'Mohon ditunggu ya, Kak.\n\nSalam,\nTim Gobes Net',
  whatsapp_broadcast_message:
    '{{sapaan}}\n\nTerima kasih atas perhatian Kakak.\n\n' +
    '{{rincian}}\n\nSalam,\nTim Gobes Net',
  whatsapp_voucher_message:
    '{{sapaan}}\n\nTerima kasih sudah membeli voucher Gobes Net, Kak.\n\n' +
    '🎫 *VOUCHER HOTSPOT INTERNET*\n📦 *Paket:* {{paket}}\n' +
    '⏱️ *Masa Aktif:* {{masa_aktif}}\n👤 *Username:* `{{kode}}`\n' +
    '🔑 *Password:* `{{password}}`\n💰 *Harga:* {{harga}}\n' +
    '{{rincian}}\n\nSimpan voucher ini untuk login di halaman WiFi. ' +
    'Terima kasih.\n\nSalam,\nTim Gobes Net',
  whatsapp_topup_message:
    '{{sapaan}}\n\nTerima kasih, Kak.\n\n✅ *TOP-UP SALDO BERHASIL*\n' +
    '👤 *Nama:* {{nama}}\n💰 *Nominal:* {{nominal}}\n' +
    '💳 *Total Saldo Sekarang:* {{saldo}}\n{{rincian}}\n\n' +
    'Saldo tercatat di akun pelanggan Gobes Net.\n\nSalam,\nTim Gobes Net',
  whatsapp_registration_message:
    '{{sapaan}}\n\nTerima kasih sudah mendaftar di Gobes Net, Kak. ' +
    'Pendaftaran Kakak sudah kami terima. ✅\n\n📦 *Paket:* {{paket}}\n' +
    '📍 *Alamat pemasangan:* {{alamat}}\n{{rincian}}\n\n' +
    'Tim kami akan menghubungi Kakak melalui WhatsApp untuk jadwal ' +
    'survei/pemasangan. Bila ada koreksi data, balas pesan ini.\n\n' +
    'Salam,\nTim Gobes Net',
  whatsapp_otp_message:
    '{{sapaan}}\n\n🛡️ *KODE VERIFIKASI (OTP)*\n\n' +
    'Kode Kakak adalah: *{{kode}}*\n\nJangan bagikan kode ini ' +
    'kepada siapa pun, termasuk yang mengaku petugas Gobes Net. ' +
    'Kode berlaku selama {{masa_berlaku}}. Terima kasih.',
  whatsapp_briefing_message: `{{sapaan}}

Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.

{{rincian}}`,
  whatsapp_briefing_admin_message: `{{sapaan}}

Berikut ringkasan operasional Gobes Net untuk Kakak. Terima kasih atas perhatian dan arahan Kakak.

{{rincian}}`,
  whatsapp_briefing_teknisi_message: `{{sapaan}}

Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.

{{rincian}}`,
  whatsapp_briefing_seller_message: `{{sapaan}}

Semangat berjualan hari ini, semoga laris dan berkah. Terima kasih sudah menjadi mitra Gobes Net.

{{rincian}}`,
  whatsapp_birthday_message:
    '{{sapaan}}\n\n🎂 *Selamat Ulang Tahun, Kak {{nama}}!*\n\n' +
    'Keluarga besar Gobes Net mengucapkan selamat ulang tahun' +
    '{{rincian}}. Semoga panjang umur, sehat selalu, rezeki lancar, ' +
    'dan semua harapan baik terkabul. 🙏\n\nTerima kasih sudah ' +
    'menjadi pelanggan setia Gobes Net.\n\nSalam,\nTim Gobes Net',
};
const CUSTOMER_TEMPLATE_CONTEXTS = {
  whatsapp_gangguan_message: 'gangguan',
  whatsapp_broadcast_message: 'broadcast',
  whatsapp_voucher_message: 'voucher',
  whatsapp_topup_message: 'topup',
  whatsapp_registration_message: 'registration',
  whatsapp_otp_message: 'otp',
  whatsapp_briefing_message: `{{sapaan}}

Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.

{{rincian}}`,
  whatsapp_briefing_admin_message: `{{sapaan}}

Berikut ringkasan operasional Gobes Net untuk Kakak. Terima kasih atas perhatian dan arahan Kakak.

{{rincian}}`,
  whatsapp_briefing_teknisi_message: `{{sapaan}}

Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.

{{rincian}}`,
  whatsapp_briefing_seller_message: `{{sapaan}}

Semangat berjualan hari ini, semoga laris dan berkah. Terima kasih sudah menjadi mitra Gobes Net.

{{rincian}}`,
  whatsapp_birthday_message: 'birthday',
  whatsapp_briefing_message: 'briefing',
  whatsapp_briefing_admin_message: 'briefing_admin',
  whatsapp_briefing_teknisi_message: 'briefing_teknisi',
  whatsapp_briefing_seller_message: 'briefing_seller',
};
function normalizeCustomerTemplate(key, template) {
  const fallback = DEFAULT_CUSTOMER_TEMPLATES[key] || '';
  const raw = String(template || '').trim() || fallback;
  return ticketGreeting.ensureCustomerTemplate(raw,
    CUSTOMER_TEMPLATE_CONTEXTS[key] || 'general');
}
function renderCustomerTemplateMessage(key, values = {}, opts = {}) {
  // Template briefing lama satu untuk semua = template teknisi;
  // template per peran kosong memakai bawaan perannya.
  if (key === 'whatsapp_briefing_teknisi_message') {
    try {
      const legacy = db.getAppSetting('whatsapp_briefing_message', '');
      const own = db.getAppSetting(key, '');
      if (!own && legacy) key = 'whatsapp_briefing_message';
    } catch (_) {}
  }
  let stored = '';
  try { stored = db.getAppSetting(key, '') || ''; } catch (_) {}
  const template = normalizeCustomerTemplate(key, stored);
  const vars = { rincian: '', ...values };
  let out = ticketGreeting.renderCustomerTemplate(template, vars,
    CUSTOMER_TEMPLATE_CONTEXTS[key] || 'general',
    opts.date || new Date());
  // Fakta kritis tidak hilang karena editan template.
  // Audit34 #9: periksa per LABEL/baris, bukan substring
  // global — username=password membuat baris Password hilang
  // tak terdeteksi, kode OTP/nominal yang kebetulan muncul
  // sebagai substring angka lain juga lolos palsu.
  const hasFactLine = (labelRe, value) => {
    if (value === undefined || value === null || value === '') return true;
    const v = String(value);
    return out.split('\n').some((line) =>
      labelRe.test(line) && line.includes(v));
  };
  const critical = [];
  if (key === 'whatsapp_otp_message' && values.kode &&
      !hasFactLine(/kode/i, values.kode)) {
    critical.push(`Kode Kakak adalah: *${values.kode}*`);
  }
  if (key === 'whatsapp_voucher_message') {
    if (values.kode &&
        !hasFactLine(/username|kode|user/i, values.kode)) {
      critical.push(`👤 *Username:* \`${values.kode}\``);
    }
    if (values.password &&
        !hasFactLine(/password|sandi/i, values.password)) {
      critical.push(`🔑 *Password:* \`${values.password}\``);
    }
    if (values.harga &&
        !hasFactLine(/harga/i, values.harga)) {
      critical.push(`💰 *Harga:* ${values.harga}`);
    }
  }
  if (key === 'whatsapp_topup_message') {
    if (values.nominal &&
        !hasFactLine(/nominal/i, values.nominal)) {
      critical.push(`💰 *Nominal:* ${values.nominal}`);
    }
    if (values.saldo &&
        !hasFactLine(/saldo/i, values.saldo)) {
      critical.push(`💳 *Total Saldo Sekarang:* ${values.saldo}`);
    }
  }
  if (critical.length) {
    out = out.replace(/\n\nSalam,\nTim Gobes Net$/,
      '\n\n' + critical.join('\n') + '\n\nSalam,\nTim Gobes Net');
    if (!critical.every((c) => out.includes(c))) {
      out += '\n\n' + critical.join('\n');
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = {
  sendWhatsAppMessage,
  sendWA: sendWhatsAppMessage, // Alias untuk kompatibilitas fungsi lama
  getChatHistory,
  getRecentConversations,
  INDONESIAN_MONTH_NAMES,
  getIndonesianMonthName,
  formatIndonesianPeriod,
  formatUnpaidInvoicesSummary,
  formatPaymentSuccessMessage,
  normalizePaymentSuccessTemplate,
  normalizeBroadcastPaidTemplate,
  renderBroadcastPaidTemplate,
  ensureBroadcast28Facts,
  PDF_OTP_LINE,
  normalizeIsolirTemplate,
  renderIsolirTemplate,
  normalizeReminderTemplate,
  normalizeQrisManualTemplate,
  DEFAULT_REMINDER_TEMPLATE,
  DEFAULT_QRIS_MANUAL_TEMPLATE,
  DEFAULT_ISOLIR_TEMPLATE,
  DEFAULT_PAYMENT_SUCCESS_TEMPLATE,
  DEFAULT_BROADCAST_PAID_TEMPLATE,
  DEFAULT_CUSTOMER_TEMPLATES,
  CUSTOMER_TEMPLATE_CONTEXTS,
  normalizeCustomerTemplate,
  renderCustomerTemplateMessage,
  parseSpintax: ticketGreeting.parseSpintax
};
