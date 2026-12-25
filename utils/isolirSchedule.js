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
 * yang memanggil). Server mati tanggal 28: dikejar 29-akhir bulan,
 * dan bila masih belum terkirim juga dikejar tanggal 1 bulan
 * berikutnya pukul 09.00 (sebelum isolir tanggal 2 mayoritas).
 * Kunci per bulan mencegah kirim dobel; bulan yang kuncinya sudah
 * ada tidak dikirim lagi.
 * Mengembalikan { due, key, catchUp } — key = bulan broadcastnya.
 */
function broadcastDue(now, doneKeys) {
  const done = doneKeys instanceof Set ? doneKeys : new Set(doneKeys || []);
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  if (now.getDate() >= 28) {
    const key = broadcastKey(y, m);
    return { due: !done.has(key), key, catchUp: now.getDate() > 28 };
  }
  if (now.getDate() === 1) {
    const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
    const key = broadcastKey(prev.y, prev.m);
    // Hanya kejar bila broadcast bulan lalu memang belum tercatat.
    return { due: !done.has(key), key, catchUp: true };
  }
  return { due: false, key: broadcastKey(y, m), catchUp: false };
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

/** Nomor WA ternormalisasi untuk dedupe broadcast (0… -> 62…). */
function broadcastPhoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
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
 */
function broadcastTargets(customers) {
  return (Array.isArray(customers) ? customers : []).filter((c) => {
    if (!c) return false;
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
  parseBroadcastProgress,
  serializeBroadcastProgress,
  broadcastPhoneKey,
  groupBroadcastRecipients
};
