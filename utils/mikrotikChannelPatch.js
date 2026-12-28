'use strict';
/**
 * Patch runtime node-routeros untuk RouterOS v7.
 *
 * RouterOS 7 membalas "!empty" untuk perintah yang tidak punya
 * data untuk dibalas (mis. print yang hasilnya kosong, set,
 * remove), lalu "!done" sebagai balasan terakhir. Library
 * node-routeros lama tidak kenal "!empty": balasan itu masuk
 * jalur unknown dan promise ditolak dengan
 * "Tried to process unknown reply: !empty".
 *
 * Akibatnya di Hapus Permanen pelanggan: query sesi aktif yang
 * kosong dan query ulang secret sesudah remove (hasil kosong)
 * selalu gagal, pelanggan tidak pernah terhapus.
 *
 * Di sini "!empty" diperlakukan apa adanya: bukan data, bukan
 * error — tunggu "!done", hasil akhirnya daftar kosong.
 * Balasan unknown lain (mis. "!fatal") tetap ditolak jujur.
 */
function applyMikrotikChannelPatches({ Channel, Receiver, RosException, logger } = {}) {
  if (!Channel || !Channel.prototype) return false;
  if (Channel.prototype.__gobesnetChannelPatched) return true;
  const log = logger && typeof logger.warn === 'function'
    ? logger : { warn: () => {} };

  // 1. onUnknown bawaan melempar exception sinkron yang bisa
  //    menjatuhkan proses; cukup catat.
  Channel.prototype.onUnknown = function (reply) {
    if (reply === '!empty') return;
    log.warn(`[MikroTik Channel] Received unknown reply: ${reply}`);
  };

  // 2. "!empty" bukan unknown: abaikan paketnya dan tunggu
  //    "!done" sesudahnya, supaya hasil kosong terbaca [].
  const originalProcessPacket = Channel.prototype.processPacket;
  Channel.prototype.processPacket = function (packet) {
    if (Array.isArray(packet) && packet[0] === '!empty') return;
    return originalProcessPacket.call(this, packet);
  };

  // 3. Promise write ditolak saat unknown agar bisa ditangani
  //    try-catch pemanggil — kecuali "!empty" yang sah.
  const originalWrite = Channel.prototype.write;
  Channel.prototype.write = function (params, isStream = false, returnPromise = true) {
    if (returnPromise) {
      this.streaming = isStream;
      params.push('.tag=' + this.id);
      this.on('data', (packet) => this.data.push(packet));
      return new Promise((resolve, reject) => {
        this.once('done', (data) => resolve(data));
        this.once('trap', (data) => reject(new Error(data.message)));
        const onUnknown = (reply) => {
          if (reply === '!empty') {
            // Pertahanan lapis kedua bila "!empty" sampai ke sini:
            // pasang lagi pendengarnya dan tunggu "!done".
            this.once('unknown', onUnknown);
            return;
          }
          reject(RosException
            ? new RosException('UNKNOWNREPLY', { reply })
            : new Error(`Tried to process unknown reply: ${reply}`));
        };
        this.once('unknown', onUnknown);
        this.readAndWrite(params);
      });
    }
    return originalWrite.call(this, params, isStream, returnPromise);
  };

  // 4. sendTagData bawaan melempar exception sinkron bila tag
  //    sudah tidak terdaftar; cukup catat.
  if (Receiver && Receiver.prototype) {
    Receiver.prototype.sendTagData = function (currentTag) {
      const tag = this.tags.get(currentTag);
      if (tag) {
        tag.callback(this.currentPacket);
      } else {
        log.warn(`[MikroTik Receiver] Received data for unregistered tag: ${currentTag}`);
      }
      this.cleanUp();
    };
  }

  Channel.prototype.__gobesnetChannelPatched = true;
  return true;
}

module.exports = { applyMikrotikChannelPatches };
