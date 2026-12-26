'use strict';
/**
 * Jadwal isolir + broadcast tagihan (logika murni, teruji fixture).
 * Keputusan Imam 21 Des 2026:
 * - Auto isolir mengikuti tanggal yang diinput per pelanggan
 *   (isolate_day): tanggal 2 ya tanggal 2, tanggal 5 ya tanggal 5,
 *   dan seterusnya. Tidak boleh sebelum tanggalnya; server yang
 *   sempat mati mengejar sesudah tanggalnya pada bulan yang sama.
 *   Terlewat sampai ganti bulan: menunggu tanggal isolir bulan
 *   berikutnya (tidak dimajukan ke tanggal 1, supaya tidak ada
 *   isolir sebelum tanggal pelanggan).
 * - Broadcast berlaku KESELURUHAN: satu tanggal untuk SEMUA
 *   pelanggan PPPoE aktif, tanggal 28 pukul 09.00 WIB, bukan
 *   hanya penunggak dan bukan per tanggal isolir pelanggan.
 */

function lastDayOfMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate();
}

/** Tanggal isolir efektif pelanggan pada bulan tertentu. */
function effectiveIsolateDay(isolateDay, fallbackDay, year, month1to12) {
  const raw = Number(isolateDay) > 0 ? Number(isolateDay)
    : (Number(fallbackDay) > 0 ? Number(fallbackDay) : 2);
  const day = Math.min(31, Math.max(1, Math.floor(raw)));
  // Tanggal 29/30/31 di bulan pendek jatuh di hari terakhir bulan itu,
  // bukan loncat ke bulan berikutnya / tidak pernah isolir.
  return Math.min(day, lastDayOfMonth(year, month1to12));
}

/**
 * Pascabayar: isolir hanya bila hari ini sudah mencapai tanggal
 * isolir pelanggan itu sendiri DAN ada tagihan belum lunas s.d.
 * periode berjalan. Sebelum tanggalnya: tidak, walau menunggak.
 */
function postpaidIsolationDue({ now, isolateDay, fallbackDay, unpaidCount }) {
  if (!(Number(unpaidCount) > 0)) return false;
  const day = effectiveIsolateDay(
    isolateDay, fallbackDay, now.getFullYear(), now.getMonth() + 1);
  return now.getDate() >= day;
}

/** Prabayar: isolir tepat saat masa aktif berakhir, tidak sebelum. */
function prepaidIsolationDue({ now, expiredAt }) {
  if (!expiredAt) return false;
  const exp = new Date(expiredAt);
  return !isNaN(exp.getTime()) && now.getTime() >= exp.getTime();
}

function broadcastKey(year, month1to12) {
  return 'gobesnet_broadcast_' + year + '-' +
    String(month1to12).padStart(2, '0');
}

/**
 * Broadcast keseluruhan tanggal 28 pukul 09.00 (cron harian 09.00
 * yang memanggil), isinya tagihan BULAN DEPAN. Server mati
 * tanggal 28: dikejar 29-akhir bulan, dan bila masih belum
 * terkirim juga dikejar SETIAP hari bulan berikutnya pukul 09.00
 * — lewat tanggal 1 Januari pun tetap dikejar, tidak hangus
 * hanya karena server mati melewati tanggal 1. Bulan lama yang
 * belum selesai didahulukan dari campaign bulan berjalan
 * (mis. server hidup lagi 28 Jan: campaign Des dikejar dulu,
 * campaign Jan menyusul hari berikutnya), supaya tidak ada
 * campaign yang hilang. Kunci+progres per bulan mencegah kirim
 * dobel; bulan yang sudah done tidak dikirim lagi.
 * Mengembalikan { due, key, catchUp } — key = bulan broadcastnya.
 */
function broadcastDue(now, doneKeys) {
  const done = doneKeys instanceof Set ? doneKeys : new Set(doneKeys || []);
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const prevKey = broadcastKey(prev.y, prev.m);
  if (now.getDate() >= 28) {
    if (!done.has(prevKey)) return { due: true, key: prevKey, catchUp: true };
    const key = broadcastKey(y, m);
    return { due: !done.has(key), key, catchUp: now.getDate() > 28 };
  }
  // Tanggal 1-27: hanya kejar campaign bulan lalu yang belum
  // tercatat selesai (server mati / gagal sebagian / WA putus).
  return { due: !done.has(prevKey), key: prevKey, catchUp: true };
}

/** Bulan campaign dari kunci broadcast; null bila kunci asing. */
function parseBroadcastKey(key) {
  const hit = /^gobesnet_broadcast_(\d{4})-(\d{2})$/.exec(String(key || ''));
  if (!hit) return null;
  const year = Number(hit[1]);
  const month = Number(hit[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

const MONTHS_ID = ['', 'Januari', 'Februari', 'Maret', 'April', 'Mei',
  'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/**
 * Masa layanan tagihan bulan depan campaign BC28, dari tanggal
 * isolir pelanggan ke tanggal isolir berikutnya. Contoh campaign
 * Des 2026, isolir tgl 2: tagihan Januari 2027 masa
 * 2 Januari 2027 – 2 Februari 2027 (isolir berikutnya 2 Feb 12.00, sesuai kata Imam).
 * Tanggal 29/30/31 di bulan pendek memakai hari terakhir bulan
 * itu, sama effectiveIsolateDay. Murni, tanpa mengubah nominal.
 */
function broadcastServiceWindow({ isolateDay, fallbackDay,
  campaignYear, campaignMonth } = {}) {
  const cy = Number(campaignYear);
  const cm = Number(campaignMonth);
  if (!Number.isSafeInteger(cy) || !Number.isSafeInteger(cm) ||
      cm < 1 || cm > 12) return null;
  const start = cm === 12 ? { y: cy + 1, m: 1 } : { y: cy, m: cm + 1 };
  const next = start.m === 12 ? { y: start.y + 1, m: 1 }
    : { y: start.y, m: start.m + 1 };
  const startDay = effectiveIsolateDay(isolateDay, fallbackDay, start.y, start.m);
  const nextDay = effectiveIsolateDay(isolateDay, fallbackDay, next.y, next.m);
  const end = new Date(next.y, next.m - 1, nextDay);
  // Imam: masa ditulis sampai tanggal isolir berikutnya (2 Jan–2 Feb).
  const fmt = (d, m, y) => `${d} ${MONTHS_ID[m]} ${y}`;
  return {
    invoiceYear: start.y, invoiceMonth: start.m,
    periodLabel: `${MONTHS_ID[start.m]} ${start.y}`,
    startLabel: fmt(startDay, start.m, start.y),
    endLabel: fmt(end.getDate(), end.getMonth() + 1, end.getFullYear()),
    nextIsolateLabel: fmt(nextDay, next.m, next.y),
    label: `${fmt(startDay, start.m, start.y)} – ` +
      `${fmt(end.getDate(), end.getMonth() + 1, end.getFullYear())}`
  };
}

/**
 * Catatan progres broadcast tersimpan di app_settings kunci bulan:
 * - string ISO lama = bulan itu sudah selesai (kompatibel mundur);
 * - JSON {sentIds:[...], done:bool} = progres per pelanggan, supaya
 *   kegagalan sebagian dikejar tanpa mengirim dobel ke yang sudah
 *   menerima.
 */
function parseBroadcastProgress(raw) {
  if (!raw) return { sentIds: new Set(), done: false };
  if (typeof raw === 'object') {
    return {
      sentIds: new Set((raw.sentIds || []).map(Number)),
      done: raw.done === true
    };
  }
  const text = String(raw).trim();
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      return {
        sentIds: new Set((obj.sentIds || []).map(Number)),
        done: obj.done === true
      };
    } catch (_) { return { sentIds: new Set(), done: false }; }
  }
  return { sentIds: new Set(), done: true }; // kunci lama = selesai
}

/**
 * Nomor WA ternormalisasi untuk dedupe broadcast: semua ejaan
 * nomor yang sama jadi satu kunci — 0812…, +62 812…, 62812…,
 * 812… (tanpa 0/62), dan +62 0812… semuanya 62812…. Dulu
 * ejaan 812… lolos sebagai kunci berbeda sehingga nomor yang
 * sama bisa menerima broadcast dobel.
 */
function broadcastPhoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('620')) digits = '62' + digits.slice(3);
  else if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  return digits;
}

/**
 * Kelompokkan penerima broadcast per nomor: beberapa pelanggan bisa
 * berbagi satu nomor WA. Satu kiriman menandai SEMUA id di nomor itu
 * sudah menerima; bila salah satu id sudah tercatat terkirim bulan
 * ini, nomor itu tidak dikirimi lagi dan id sisanya dilaporkan
 * sebagai alreadyNotifiedIds (dulu id kedua justru dikirimi dobel
 * pada hari kejar berikutnya).
 * customers: yang sudah lolos saringan target, urutan dipertahankan.
 */
function groupBroadcastRecipients(customers, sentIds) {
  const sent = sentIds instanceof Set ? sentIds : new Set(sentIds || []);
  const byPhone = new Map();
  for (const c of (Array.isArray(customers) ? customers : [])) {
    const key = broadcastPhoneKey(c && c.phone);
    if (!key) continue;
    if (!byPhone.has(key)) byPhone.set(key, { customer: c, ids: [] });
    byPhone.get(key).ids.push(Number(c.id));
  }
  const targets = [];
  const alreadyNotifiedIds = [];
  for (const group of byPhone.values()) {
    if (group.ids.some((id) => sent.has(id))) {
      for (const id of group.ids) if (!sent.has(id)) alreadyNotifiedIds.push(id);
    } else {
      targets.push(group);
    }
  }
  return { targets, alreadyNotifiedIds };
}

function serializeBroadcastProgress(sentIds, done) {
  return JSON.stringify({
    sentIds: [...sentIds].map(Number),
    done: done === true,
    at: new Date().toISOString()
  });
}


/**
 * Target broadcast tagihan tgl 28 (Imam 22 Des): SEMUA pelanggan
 * PPPoE aktif yang punya nomor WA, termasuk yang sudah lunas dan
 * prabayar. Bukan hanya penunggak. Pelanggan nonaktif/terisolir,
 * tanpa secret PPPoE (mis. hotspot/voucher saja), atau tanpa nomor
 * tidak dikirimi. Dedupe nomor bersama di groupBroadcastRecipients.
 * Centang admin no_broadcast_tagihan=1 ("Jangan kirim Broadcast
 * Tagihan (tgl 28)") mengeluarkan pelanggan ITU saja di sini,
 * SEBELUM pengelompokan nomor: pelanggan lain yang berbagi nomor
 * WA yang sama tetap jadi target dan rincian tagihannya tetap
 * terkirim (rincian pelanggan yang dicentang tidak ikut).
 */
function broadcastTargets(customers) {
  return (Array.isArray(customers) ? customers : []).filter((c) => {
    if (!c) return false;
    if (require('./moneyStatus').parseMoneyBoolean(c.no_broadcast_tagihan) === true) return false;
    // Audit45 #3: alias 'aktif' = aktif; status kosong/asing
    // TIDAK dianggap aktif (dulu kosong jatuh ke 'active').
    if (!require('./moneyStatus').isCustomerActiveStatus(c.status)) return false;
    if (!String(c.pppoe_username || '').trim()) return false;
    const phone = String(c.phone || '').trim();
    if (phone.length < 9 || !broadcastPhoneKey(phone)) return false;
    return true;
  });
}

module.exports = {
  broadcastTargets,
  lastDayOfMonth,
  effectiveIsolateDay,
  postpaidIsolationDue,
  prepaidIsolationDue,
  broadcastKey,
  broadcastDue,
  parseBroadcastKey,
  broadcastServiceWindow,
  parseBroadcastProgress,
  serializeBroadcastProgress,
  broadcastPhoneKey,
  groupBroadcastRecipients
};
