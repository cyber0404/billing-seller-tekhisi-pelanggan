# Panduan Pasang GobesNet Billing di STB

Created by Cyber 004. Berbasis proyek open source berlisensi ISC (lihat LICENSE/NOTICE).

## 1. Persiapan

- STB Armbian/Debian, Node.js >= 20, Git, PM2.
- Port bawaan aplikasi 3001. Pastikan tidak bentrok dengan GobesNet Monitoring
  System atau layanan lain di STB yang sama; ubah `server_port` bila perlu.
- Cadangkan STB sebelum memasang. Aplikasi ini terpisah dari GobesNet
  Monitoring System dan tidak boleh memakai database/folder yang sama.

## 2. Clone dari GitHub

```bash
cd /opt
git clone <URL-REPO-GITHUB-ANDA> gobesnet-billing
cd gobesnet-billing
cp settings.example.json settings.json
cp .env.example .env
```

Repo private: buat deploy key SSH read-only khusus STB di GitHub repo
(Settings > Deploy keys), simpan private key hanya di STB. Jangan memakai
password/token pribadi di kode atau settings.

## 3. Konfigurasi awal wajib

Edit `settings.json` sebelum start pertama:

- `admin_password`: isi password kuat (kosong = login admin tidak bisa).
- `session_secret`: isi acak panjang (mis. hasil `openssl rand -hex 32`).
- `company_phone`, `company_address`, `public_base_url` bila sudah ada domain.
- Biarkan `automation_enabled=false`, `whatsapp_enabled=false`,
  `telegram_enabled=false`, semua payment gateway `false`, `radius_enabled="0"`
  sampai data pelanggan, MikroTik, dan GenieACS terverifikasi manual.
- Kredensial MikroTik/GenieACS/OLT/payment hanya di `settings.json`/`.env`
  di STB, tidak pernah di-commit ke GitHub.

## 4. Install dan jalankan

```bash
npm install --omit=dev
pm2 start app-customer.js --name gobesnet-billing
pm2 save
pm2 startup   # ikuti perintah yang ditampilkan agar jalan setelah reboot
curl http://127.0.0.1:3001/health
```

Buka `http://IP-STB:3001/admin/login`. Database SQLite dibuat otomatis di
`database/billing.db`. Buat paket dan pelanggan uji dulu; jangan langsung
menghubungkan automasi ke pelanggan asli.

## 5. Mengaktifkan integrasi bertahap

1. MikroTik: isi host/user/password, tes koneksi, periksa profil PPPoE/hotspot
   terbaca benar. PPPoE dan voucher tetap dipisahkan sesuai router masing-masing.
2. GenieACS atau built-in ACS: pilih salah satu, tes satu modem uji.
3. WhatsApp: hubungkan nomor khusus, tes ke nomor sendiri dulu.
4. Payment/QRIS: isi kredensial gateway dan QRIS GobesNet sendiri, tes nominal kecil.
5. Terakhir aktifkan `automation_enabled=true` lalu restart. Setelah itu cron
   generate tagihan, isolir otomatis, pengingat WA, usage, dan FUP mulai jalan.
   Pantau log pada siklus pertama.

## 6. Update dari aplikasi

Menu admin **Update GitHub** > **Cek Versi** > **Update Sekarang**.

- Sumber update adalah remote `origin` dan branch `main`
  (dapat diubah lewat `GITHUB_UPDATE_BRANCH` di `.env` atau
  `github_update_branch` di settings).
- Sebelum update, `settings.json`, `.env`, `database/`, `data/`, dan sesi
  WhatsApp dibackup ke `backups/update-<waktu>` dan backup itu dipertahankan.
- `public/uploads/` dan `backups/` tidak dihapus update.
- Dependency produksi dipasang ulang hanya bila `package.json` berubah.
- Syntax-check dijalankan; bila gagal, kode rollback ke commit sebelumnya.
- Layanan di-reload via PM2 dengan nama `gobesnet-billing`
  (ubah lewat `PM2_APP_NAME`/`pm2_app_name` bila berbeda).
- Setelah update, cek `/health`, login admin, dan satu menu billing.
  Health-check otomatis pasca-restart dan verifikasi checksum release belum
  tersedia; update berbasis commit branch, bukan paket release bertanda tangan.

## 7. Backup dan rollback manual

- Backup berkala: salin `database/billing.db` (saat aplikasi berhenti atau
  memakai menu Backup), `settings.json`, `.env`, dan folder sesi WhatsApp ke
  media lain. Jangan unggah backup ke GitHub.
- Rollback kode: `git log --oneline`, lalu `git reset --hard <commit-lama>`,
  pulihkan `settings.json`/database dari `backups/update-<waktu>` bila perlu,
  `npm install --omit=dev`, `pm2 reload gobesnet-billing`.
- Bersihkan backup update lama berkala agar storage STB tidak penuh.

## 8. Peringatan

- Jangan menjalankan dua salinan aplikasi dengan automasi/WA/isolir aktif
  bersamaan ke pelanggan dan router yang sama.
- Jangan membuka panel ke internet tanpa HTTPS/reverse-proxy dan password kuat.
- Ganti semua kredensial yang pernah tampil di repo upstream sebelum produksi.

## 9. QR Donasi Gobes Net

QR donasi terpisah dari QRIS billing dan belum dipasang. Nanti isi lewat menu
admin **Pengaturan** bagian **QR Donasi Gobes Net** (payload QRIS Imam atau
URL gambar QR), lalu ubah statusnya menjadi Aktif. Alternatifnya edit
`settings.json`: `donation_qris_enabled`, `donation_qris_payload`,
`donation_qris_qr_url`. Selama kosong/nonaktif, `/donasi` tampil tanpa QR dan
tidak membuat pesanan donasi.
