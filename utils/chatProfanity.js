/**
 * Deteksi kata kasar chat teknisi <-> pelanggan (pengawasan admin).
 *
 * Prinsip:
 * - Pesan TIDAK diblokir/dihapus: bukti utuh untuk admin, hanya ditandai
 *   dan admin diberi notifikasi. Menghapus bukti justru merugikan pengawasan.
 * - Tahan akal-akalan ejaan umum: pemisah titik/spasi/strip antar huruf
 *   (a.n.j.i.n.g), leetspeak (4nj1ng), huruf berulang (anjiiing).
 * - Anti salah tuduh: pencocokan per kata utuh sesudah normalisasi, jadi
 *   "masuk", "detail", "tadi", "bantuan" tidak ikut tertandai.
 * - Kata yang terbaca dilaporkan apa adanya ke admin (bukan ke suara/TTS).
 */

// Kata kasar kuat (severity high bila dari teknisi).
const STRONG = [
  'anjing', 'bangsat', 'kontol', 'memek', 'ngentot', 'jancuk', 'jancok',
  'cukimai', 'pukimak', 'kimak', 'pantek', 'lonte', 'pelacur', 'sundal',
  'perek', 'bajingan', 'keparat', 'brengsek', 'fuck', 'fucking', 'bitch',
  'bastard', 'asshole', 'dickhead', 'motherfucker'
];
// Kata kasar ringan/sedang.
const MILD = [
  'asu', 'babi', 'tolol', 'goblok', 'idiot', 'sialan', 'kampret', 'tai',
  'bodoh', 'dungu', 'bangke', 'setan', 'iblis', 'shit', 'damn', 'stupid'
];
const ALL = [...STRONG.map(w => ({ word: w, strong: true })),
  ...MILD.map(w => ({ word: w, strong: false }))];

const LEET = { '4': 'a', '@': 'a', '1': 'i', '!': 'i', '3': 'e', '0': 'o', '5': 's', '$': 's', '7': 't', '8': 'b' };

/** Normalisasi satu token: leet -> huruf, buang non-huruf, rapatkan huruf berulang. */
function normalizeToken(token) {
  let s = String(token || '').toLowerCase();
  // '!' hanya leet 'i' bila di tengah kata (anj!ng), bukan tanda seru akhir.
  s = s.replace(/^!+|!+$/g, '');
  s = s.split('').map(ch => LEET[ch] || ch).join('');
  s = s.replace(/[^a-z]/g, '');
  // huruf sama berurutan >=2 dirapatkan jadi 1 (anjiiing -> anjing, toloool -> tolol)
  s = s.replace(/(.)\1+/g, '$1');
  return s;
}

/**
 * Token kandidat dari teks:
 * 1) kata per kata biasa,
 * 2) gabungan huruf tunggal berurutan yang dipisah spasi/titik/strip
 *    (a n j i n g / a.n.j.i.n.g -> anjing).
 */
function candidateTokens(text) {
  const raw = String(text || '').toLowerCase();
  const tokens = raw.split(/[^a-z0-9@$!]+/i).filter(Boolean);
  const out = tokens.slice();
  // Rangkaian token pendek (<=2 huruf) berurutan digabung sebagai kandidat,
  // untuk menangkap ejaan dipisah-pisah tanpa menggabung kalimat normal
  // (kata normal panjang memutus rangkaian).
  let run = '';
  const flush = () => { if (run.length >= 3) out.push(run); run = ''; };
  for (const t of tokens) {
    const n = normalizeToken(t);
    if (n.length >= 1 && n.length <= 2) run += n;
    else { flush(); }
  }
  flush();
  return out;
}

/**
 * detectProfanity(text) -> { flagged, words: [...], strong: bool }
 * words = kata kasar baku yang cocok (unik, urut kemunculan).
 */
function detectProfanity(text) {
  const found = [];
  let strong = false;
  for (const token of candidateTokens(text)) {
    const n = normalizeToken(token);
    if (!n) continue;
    for (const entry of ALL) {
      if (n === normalizeToken(entry.word)) {
        if (!found.includes(entry.word)) found.push(entry.word);
        if (entry.strong) strong = true;
      }
    }
  }
  return { flagged: found.length > 0, words: found, strong };
}

/** Samarkan kata kasar untuk tampilan non-admin (admin tetap lihat asli). */
function maskProfanity(text) {
  const raw = String(text || '');
  return raw.replace(/[A-Za-z0-9@$!]+/g, (token) => {
    const hit = detectProfanity(token);
    if (!hit.flagged) return token;
    return token.length <= 2 ? '**' : token[0] + '*'.repeat(token.length - 2) + token[token.length - 1];
  });
}

module.exports = { detectProfanity, maskProfanity, normalizeToken, STRONG, MILD };
