'use strict';
/**
 * Gambar voucher WhatsApp seperti voucher fisik (Imam 31 Des 2026):
 * kartu putih, kepala berwarna profil cetak, QR masuk hotspot asli.
 * Username=password -> satu baris "Kode Voucher"; beda -> dua baris.
 * Gagal membuat gambar TIDAK boleh menggagalkan voucher/WA teks:
 * pemanggil wajib fallback teks (lihat sendVoucherWa).
 */
const { colorForVoucherProfile } = require('./mikhmonPrintTemplate');
const { qrPayload, hostFromSettings } = require('./hotspotLoginQr');

function hexToInt(hex) {
  const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
  const n = m ? parseInt(m[1], 16) : 0x000000;
  return ((n << 8) | 0xff) >>> 0;
}

/** Baris kredensial jujur: sama = satu kode, beda = dua baris. */
function credentialLines(code, password) {
  const c = String(code || '').trim();
  const p = String(password || '').trim();
  if (!c) return [];
  if (!p || p === c) return [{ label: 'Kode Voucher', value: c }];
  return [
    { label: 'Nama pengguna', value: c },
    { label: 'Kata sandi', value: p },
  ];
}

/** Teks WA: baris Username/Password template diringkas bila sama. */
function collapseSameCredentialText(text, code, password) {
  const c = String(code || '').trim();
  const p = String(password || '').trim();
  let out = String(text || '');
  if (!c || (p && p !== c)) return out;
  const lines = out.split('\n');
  const kept = [];
  let inserted = false;
  for (const line of lines) {
    const isUser = /username|nama pengguna/i.test(line) && line.includes(c);
    const isPass = /password|kata sandi/i.test(line) && (!p || line.includes(p));
    if (isUser || isPass) {
      if (!inserted) { kept.push(`🎫 *Kode Voucher:* \`${c}\``); inserted = true; }
      continue;
    }
    kept.push(line);
  }
  out = kept.join('\n');
  if (!inserted && !out.includes(c)) out += `\n🎫 *Kode Voucher:* \`${c}\``;
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

async function renderVoucherWaImage({ profile = '', validity = '', code = '',
  password = '', price = '', priceNumber = 0, ssid = 'gobes.net.wifi.id',
  hotspotHost = '', company = 'GOBES NET' } = {}) {
  const c = String(code || '').trim();
  const p = String(password || '').trim() || c;
  if (!c) throw new Error('Kode voucher kosong; gambar tidak dibuat.');
  const { Jimp, loadFont } = require('jimp');
  const fonts = require('jimp/fonts');
  const QRCode = require('qrcode');
  const W = 900, H = 560;
  const colorHex = colorForVoucherProfile({
    profile_name: profile, validity, price: priceNumber });
  const color = hexToInt(colorHex);
  const white = 0xffffffff, black = 0x000000ff, grey = 0xf0f0f0ff;
  const img = new Jimp({ width: W, height: H, color: white });
  const rect = (x, y, w, h, col) => {
    for (let yy = y; yy < y + h; yy++)
      for (let xx = x; xx < x + w; xx++) img.setPixelColor(col, xx, yy);
  };
  // Bingkai + kepala berwarna profil.
  rect(0, 0, W, 8, color); rect(0, H - 8, W, 8, color);
  rect(0, 0, 8, H, color); rect(W - 8, 0, 8, H, color);
  rect(8, 8, W - 16, 97, color);
  const fWhite = await loadFont(fonts.SANS_32_WHITE);
  const fBlack = await loadFont(fonts.SANS_32_BLACK);
  const fBig = await loadFont(fonts.SANS_64_BLACK);
  img.print({ font: fWhite, x: 45, y: 38, text: String(company || 'GOBES NET').toUpperCase() });
  const prof = String(profile || '').toUpperCase();
  if (prof) {
    const { measureText } = require('jimp');
    img.print({ font: fWhite, x: W - 45 - measureText(fWhite, prof), y: 38, text: prof });
  }
  img.print({ font: fBlack, x: 45, y: 130, text: 'VOUCHER HOTSPOT INTERNET' });
  const creds = credentialLines(c, p);
  let y = creds.length > 1 ? 175 : 190;
  for (const line of creds) {
    img.print({ font: fBlack, x: 45, y, text: line.label });
    y += 38;
    const boxH = creds.length > 1 ? 66 : 78;
    rect(45, y, 475, boxH, grey);
    rect(45, y, 475, 3, color); rect(45, y + boxH - 3, 475, 3, color);
    rect(45, y, 3, boxH, color); rect(517, y, 3, boxH, color);
    const useBig = line.value.length <= 10;
    img.print({ font: useBig ? fBig : fBlack, x: 65, y: y + (useBig ? 2 : 18),
      text: line.value });
    y += boxH + 12;
  }
  const meta = [validity ? `Masa aktif: ${validity}` : '',
    price ? `Harga: ${price}` : ''].filter(Boolean).join('  ');
  if (meta) img.print({ font: fBlack, x: 45, y, text: meta });
  img.print({ font: fBlack, x: 45, y: H - 55, text: `WiFi: ${ssid}` });
  // QR masuk hotspot asli; host kosong -> preset SSID GobesNet.
  const payload = qrPayload(hotspotHost || ssid, c, p);
  if (payload) {
    const qrBuf = await QRCode.toBuffer(payload, { width: 300, margin: 1 });
    const qr = await Jimp.read(qrBuf);
    img.composite(qr, 560, 140);
    img.print({ font: fBlack, x: 575, y: 455, text: 'Pindai untuk masuk' });
  }
  return img.getBuffer('image/png');
}

/**
 * Kirim WA voucher: gambar+caption dulu; gagal terbukti -> teks
 * saja tetap terkirim. Hasil tidak pasti TIDAK diulang (anti dobel).
 * sendFn(phone, text, options) = whatsappService.sendWhatsAppMessage.
 */
async function sendVoucherWa(sendFn, phone, text, options = {}, imageOpts = null) {
  if (!imageOpts) return sendFn(phone, text, options);
  let image = null;
  try { image = await renderVoucherWaImage(imageOpts); } catch (_) { image = null; }
  if (!image) return sendFn(phone, text, options);
  try {
    // sendWA Baileys lama: fallback teks sudah di dalamnya dan
    // hasil false tidak diulang di sini (anti dobel).
    return await sendFn(phone, text,
      { ...options, image, mimetype: 'image/png', filename: 'voucher-gobesnet.png' });
  } catch (e) {
    const uncertain = e && (e.uncertain === true ||
      /WA_SEND_UNCERTAIN|tidak pasti/i.test(String(e.code || e.message || '')));
    const held = e && (e.heldReason || /jam tenang|antre|ditahan/i.test(String(e.message || '')));
    if (uncertain || held) throw e;
    // Gambar terbukti gagal: teks tetap jalan, voucher tidak gagal.
    return sendFn(phone, text, options);
  }
}

module.exports = { credentialLines, collapseSameCredentialText,
  renderVoucherWaImage, sendVoucherWa, hostFromSettings };
