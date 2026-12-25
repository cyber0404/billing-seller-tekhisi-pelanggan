/* Pesan tampil pengguna yang aman: undefined/objek/angka/teks server
   jadi Bahasa Indonesia yang jujur, tidak pernah 'undefined',
   '[object Object]', atau 'NaN'. Pesan server Indonesia dipertahankan.
   Salinan sama ada di gobes-ui.js (halaman admin lewat sidebar);
   halaman peran/publik memuat berkas ini lewat theme_bootstrap. */
(function () {
  'use strict';
  window.gobesErrorText=function(err,fallback){
   var fb=fallback||'Terjadi kesalahan \u2014 coba lagi.';
   var v=err,depth=0;
   while(v&&typeof v==='object'&&depth<4){
    if(Array.isArray(v)){v=v.map(function(x){return window.gobesErrorText(x,'');}).filter(Boolean).join(', ');break;}
    v=(v.message!==undefined&&v.message!==null&&v.message!=='')?v.message
      :(v.error!==undefined&&v.error!==null&&v.error!=='')?v.error
      :(v.warning!==undefined?v.warning:'');
    depth++;
   }
   if(typeof v==='number')return Number.isFinite(v)?String(v):fb;
   if(typeof v!=='string')return fb;
   var msg=v.trim()
    .replace(/\[object Object\]/gi,'belum terbaca')
    .replace(/\bundefined\b/gi,'belum terbaca')
    .replace(/\bnull\b/gi,'belum terbaca')
    .replace(/Rp\s*NaN/g,'nominal belum terbaca')
    .replace(/NaN/g,'belum terbaca');
   msg=msg
    /* Audit40 S3: nama field mentah terpetakan juga tanpa '=1'
       (mis. '(confirm_used)' / '(confirm_money_settings)'). */
    .replace(/\bconfirm_used\s*=\s*1\b/gi,'konfirmasi voucher terpakai')
    .replace(/\bconfirm_used\b(?!\s*=)/gi,'konfirmasi voucher terpakai')
    .replace(/\bdefault_gateway\b/gi,'gerbang pembayaran utama')
    .replace(/\bqris_static_payload\b/gi,'payload QRIS statis')
    .replace(/\bprice_override_reason\b/gi,'alasan perubahan harga')
    .replace(/\bexpired_at_reason\b/gi,'alasan perubahan tanggal kedaluwarsa')
    .replace(/\bconfirm_money_settings\s*=\s*1\b/gi,'centang konfirmasi pengaturan pembayaran')
    .replace(/\bconfirm_money_settings\b(?!\s*=)/gi,'centang konfirmasi pengaturan pembayaran')
    .replace(/\bhourly_report_enabled\b/gi,'saklar report tiap 1 jam');
   if(!msg||msg==='-'||/^error$/i.test(msg)||/^belum terbaca$/i.test(msg))return fb;
   if(/device not found/i.test(msg))
    return 'Perangkat tidak ditemukan \u2014 periksa lagi perangkatnya.';
   if(/unauthorized|not authenticated|authentication (failed|required)|auth(entication)? (failed|error)|invalid token|token (expired|invalid)|session expired/i.test(msg))
    return 'Sesi masuk sudah berakhir atau tidak berizin \u2014 masuk lagi.';
   if(/^(forbidden|access denied)\b/i.test(msg))
    return 'Akses ditolak \u2014 akun ini tidak berizin.';
   if(/internal server error|service unavailable|bad gateway|gateway timeout/i.test(msg))
    return 'Server belum menjawab dengan benar \u2014 coba lagi.';
   if(/^not found\.?$/i.test(msg))return 'Data tidak ditemukan.';
   if(/failed to fetch|networkerror|load failed|network request failed/i.test(msg))
    return 'Koneksi ke server gagal \u2014 periksa internet lalu coba lagi.';
   if(/geolocation|position unavailable|secure origins? are allowed|location.*denied|denied.*location/i.test(msg))
    return 'izin lokasi ditolak atau sinyal GPS belum terbaca';
   if(/abort|timeout|timed out/i.test(msg))
    return 'Permintaan terlalu lama \u2014 coba lagi.';
   if(/notallowederror|permission denied|document is not focused|clipboard/i.test(msg))
    return 'Izin ditolak browser \u2014 coba lagi sesudah memberi izin.';
   if(/unexpected token|is not valid json|failed to execute 'json'/i.test(msg))
    return 'Jawaban server belum terbaca \u2014 coba lagi.';
   if(/cannot read propert|is not a function|is not defined|undefined is not|null is not/i.test(msg))
    return fb;
   return msg;
  };
  /* Nama Indonesia helper yang sama: pesan apa pun (undefined, objek,
     angka, teks server) jadi teks aman tampil, tidak pernah
     'undefined'/'[object Object]'/'NaN'. */
  window.gobesPesanAman=window.gobesErrorText;
})();
