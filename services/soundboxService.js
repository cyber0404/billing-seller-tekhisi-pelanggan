const db = require('../config/database');
const { logger } = require('../config/logger');

// Pastikan tabel soundbox_events ada
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS soundbox_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      speech_text TEXT NOT NULL,
      amount INTEGER DEFAULT 0,
      customer_name TEXT DEFAULT '',
      is_read INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_soundbox_created ON soundbox_events(created_at);
  `);
} catch (e) {
  logger.error('[Soundbox] Init table error: ' + e.message);
}

/**
 * Konversi angka nominal ke kalimat terbilang bahasa Indonesia alami
 */
function terbilang(n) {
  const bilangan = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
  n = Math.floor(Number(n) || 0);
  if (n < 0) return 'minus ' + terbilang(Math.abs(n));
  if (n === 0) return 'nol';
  if (n < 12) return bilangan[n];
  if (n < 20) return terbilang(n - 10) + ' belas';
  if (n < 100) return terbilang(Math.floor(n / 10)) + ' puluh' + (n % 10 !== 0 ? ' ' + terbilang(n % 10) : '');
  if (n < 200) return 'seratus' + (n - 100 !== 0 ? ' ' + terbilang(n - 100) : '');
  if (n < 1000) return terbilang(Math.floor(n / 100)) + ' ratus' + (n % 100 !== 0 ? ' ' + terbilang(n % 100) : '');
  if (n < 2000) return 'seribu' + (n - 1000 !== 0 ? ' ' + terbilang(n - 1000) : '');
  if (n < 1000000) return terbilang(Math.floor(n / 1000)) + ' ribu' + (n % 1000 !== 0 ? ' ' + terbilang(n % 1000) : '');
  if (n < 1000000000) return (Math.floor(n / 1000000) === 1 ? 'satu juta' : terbilang(Math.floor(n / 1000000)) + ' juta') + (n % 1000000 !== 0 ? ' ' + terbilang(n % 1000000) : '');
  if (n < 1000000000000) return terbilang(Math.floor(n / 1000000000)) + ' miliar' + (n % 1000000000 !== 0 ? ' ' + terbilang(n % 1000000000) : '');
  return n.toLocaleString('id-ID');
}

/**
 * Format nominal uang untuk diucapkan lisan oleh TTS / Soundbox Kasir
 */
function formatRupiahSpoken(n) {
  const num = Math.floor(Number(n || 0));
  if (num <= 0) return 'nol rupiah';
  return terbilang(num) + ' rupiah';
}

/**
 * Memasukkan notifikasi pembayaran masuk ke antrean Soundbox
 */
try { db.exec('ALTER TABLE soundbox_events ADD COLUMN dedupe_key TEXT'); } catch (_) {}
function queueSoundboxEvent({ type = 'payment', title = 'Pembayaran Masuk', speechText = '', amount = 0, customerName = '', dedupeKey = '' }) {
  try {
    const numAmount = Math.floor(Number(amount || 0));
    if (!speechText) {
      const hasAmount = numAmount > 0;
      const spokenAmt = hasAmount ? formatRupiahSpoken(numAmount) : '';
      const amtPhrase = hasAmount ? `sebesar ${spokenAmt} ` : '';

      if (type === 'voucher') {
        const pkgText = customerName ? `paket ${customerName} ` : '';
        speechText = `Pembayaran voucher hotspot ${pkgText}${amtPhrase}berhasil diterima.`;
      } else if (type === 'invoice') {
        const custText = customerName ? `atas nama ${customerName} ` : '';
        speechText = `Pembayaran tagihan ${custText}${amtPhrase}berhasil lunas.`;
      } else if (type === 'donation') {
        const donorText = customerName ? `dari ${customerName} ` : '';
        speechText = `Donasi masuk ${amtPhrase}${donorText}berhasil diterima.`;
      } else if (type === 'topup') {
        const custText = customerName ? `atas nama ${customerName} ` : '';
        speechText = `Top up saldo ${custText}${amtPhrase}berhasil masuk.`;
      } else {
        speechText = `Pembayaran ${amtPhrase}berhasil diterima.`;
      }
      speechText = speechText.replace(/\s+/g, ' ').trim();
    }

    // Dedupe ditegakkan, bukan hanya dicatat: satu pembayaran
    // satu bunyi kasir walau beberapa jalur (markAsPaid +
    // webhook + scanner) mengantre kunci kejadian yang sama.
    const dk = String(dedupeKey || '').trim();
    if (dk) {
      try {
        const existing = db.prepare(
          'SELECT id FROM soundbox_events WHERE dedupe_key = ? ORDER BY id ASC LIMIT 1'
        ).get(dk);
        if (existing && existing.id) return existing.id;
      } catch (_) { /* kolom dedupe belum ada di skema sangat lama */ }
    }
    const res = db.prepare(`
      INSERT INTO soundbox_events (type, title, speech_text, amount, customer_name, dedupe_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, (NOW_LOCAL()))
    `).run(type, title, speechText, numAmount, customerName, dk || null);

    // Bersihkan entri lama jika > 200 agar database tetap ramping
    db.prepare('DELETE FROM soundbox_events WHERE id < (SELECT COALESCE(MAX(id), 0) - 1000 FROM soundbox_events)').run();

    logger.info(`[Soundbox] Event #${res.lastInsertRowid} (${type}): ${speechText}`);
    return res.lastInsertRowid;
  } catch (err) {
    logger.error('[Soundbox] Queue error: ' + err.message);
    return null;
  }
}

/**
 * Mengambil event terbaru untuk polling browser
 */
const CASHIER_SOUNDBOX_FILTER =
  "AND type IN ('payment','invoice','voucher','donation','topup','payment_failed','payment_proof_admin')";
function soundboxRoleFilter(role) {
  // Matriks kasir: hanya pembayaran/tagihan/top-up. Briefing
  // (omzet), security_alert, dan pemulihan jaringan/gangguan
  // tidak bocor ke web kasir.
  return String(role || '').toLowerCase() === 'cashier'
    ? CASHIER_SOUNDBOX_FILTER : '';
}
/**
 * ID event terbaru yang BOLEH dilihat peran ini, eksplisit untuk
 * baseline client (audit 14): tabel kosong/filter kasir kosong
 * tetap 0 terbaca, dan cursor client yang lebih besar dari ID
 * ini (DB direset/diganti) wajib baseline ulang ke sini, bukan
 * menunggu selamanya event ber-ID lebih besar dari cursor lama.
 */
function getLatestEventId(role = '') {
  try {
    const filter = soundboxRoleFilter(role);
    const row = db.prepare(
      `SELECT COALESCE(MAX(id), 0) AS latest_id FROM soundbox_events WHERE 1=1 ${filter}`
    ).get();
    return Number(row && row.latest_id) || 0;
  } catch (err) {
    logger.error('[Soundbox] Latest ID error: ' + err.message);
    return null;
  }
}
function getLatestEvents(afterId = 0, limit = 10, role = '') {
  try {
    const after = Number.isSafeInteger(Number(afterId)) && Number(afterId) > 0
      ? Number(afterId) : 0;
    const safeLimit = Number.isSafeInteger(Number(limit)) && Number(limit) > 0
      ? Math.min(100, Number(limit)) : 10;
    const filter = soundboxRoleFilter(role);
    if (after > 0) {
      return db.prepare(`SELECT * FROM soundbox_events WHERE id > ? ${filter} ORDER BY id ASC LIMIT ?`).all(after, safeLimit);
    } else {
      return db.prepare(`SELECT * FROM soundbox_events WHERE 1=1 ${filter} ORDER BY id DESC LIMIT ?`).all(safeLimit).reverse();
    }
  } catch (err) {
    logger.error('[Soundbox] Fetch error: ' + err.message);
    return [];
  }
}

module.exports = {
  queueSoundboxEvent,
  getLatestEvents,
  getLatestEventId,
  formatRupiahSpoken,
  terbilang
};
