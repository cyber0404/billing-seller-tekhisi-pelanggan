# Portal Isolir GobesNet (Captive Portal MikroTik)

Halaman: `/isolated` — navy premium, pilihan warna **Gelap / Redup / Terang**
(sama seperti `/customer/login`, tersimpan di HP pelanggan). Halaman mandiri
tanpa CDN agar tetap terbuka saat internet pelanggan terisolir.

## Alur pelanggan

1. Billing mengisolir pelanggan: profil PPPoE diganti profil isolir,
   IP masuk address-list `LIST_ISOLIR` lewat hook on-up profil.
2. HP mendeteksi captive portal (probe HTTP Android/iPhone/Windows
   di-dstnat MikroTik ke server Billing, dibalas redirect ke `/isolated`)
   dan menampilkan notif login / masuk ke jaringan.
3. Klik notif membuka halaman isolir: nama, paket, total + rincian tagihan,
   tombol **Bayar Sekarang via QRIS** (nominal unik sama seperti broadcast),
   cek status, dan WhatsApp admin.
4. Yang diloloskan internetnya hanya: DNS, server portal Billing, dan
   payment gateway (Tripay/Midtrans/Xendit/Duitku). Sisa internet diblokir.
   HTTPS sengaja tidak di-dstnat agar tidak error sertifikat.
5. Pembayaran lunas: Billing mengembalikan profil PPPoE normal dan membuka
   sesi ulang otomatis. Logika pembayaran/QR tidak diubah fitur ini.

Catatan jujur: aplikasi bank/e-wallet di HP yang sama mungkin tidak bisa
internet lewat WiFi terisolir. Pelanggan bisa scan QRIS memakai data seluler
atau HP lain; halaman isolir mendeteksi lunas otomatis. Checkout gateway
yang domainnya diloloskan tetap bisa dibuka dari halaman isolir.

## Cara pasang skrip MikroTik (siap paste)

Skrip resmi digenerate Billing: **Admin → Router → Script Isolir → Salin
Skrip RouterOS**, supaya IP LAN/port/profil sesuai pengaturan server.
Jangan paste sebelum memeriksa baris portal di kepala skrip:

- `Server LAN` = IP LAN server Billing yang bisa dijangkau MikroTik
  (Gobes Net: `192.168.4.53`, port `3001`). Bila beda, isi
  `isolir_portal_ip` / `isolir_portal_port` di settings lalu generate ulang.
  Tujuan dstnat wajib IP privat (10/8, 172.16/12, 192.168/16); IP publik/
  Cloudflare hasil resolve hostname publik ditolak otomatis dan diganti
  preset `192.168.4.53:3001`.
- Nama profil isolir harus sama dengan `isolir_profile` pelanggan
  (bawaan `isolir`).

Urutan aman:

1. Backup MikroTik dulu (skrip sudah diawali backup + export, tetap cek
   file backup benar-benar terbentuk).
2. Paste skrip di WinBox Terminal **MikroTik PPPoE** (bukan Voucher).
   Skrip idempoten: rule lama Billing dibersihkan, hook on-up/on-down
   ditambah tanpa menghapus isi lama.
3. Pastikan tidak ada rule `drop forward` lain di atas rule
   `BILLING_ISOLIR_*` yang menelan trafik `LIST_ISOLIR` lebih dulu.
4. Tes **satu** pelanggan isolir: putus-sambung PPPoE, HP harus dapat
   notif login, klik membuka `/isolated`, QRIS tampil, situs lain tertutup,
   sesudah lunas internet pulih otomatis.
5. Baru pakai untuk semua. Jangan terapkan ke MikroTik live tanpa
   konfirmasi pemilik.

## Rollback

Paste bagian ROLLBACK di akhir skrip (menghapus rule NAT/filter/gateway
Billing), lalu hapus manual hanya bagian `LIST_ISOLIR` dari on-up/on-down
profil isolir — jangan hapus isi lama lain. Cara paling bersih: restore
backup `gobesnet-sebelum-portal-isolir` dari sebelum pemasangan.
