# GobesNet Billing

**Created by Cyber 004**

Sistem billing dan manajemen ISP GobesNet: pelanggan PPPoE/hotspot/voucher,
tagihan dan pembayaran, portal admin/kasir/teknisi/agen/kolektor/pelanggan,
MikroTik, GenieACS/built-in ACS, OLT SNMP, peta jaringan/ODP, inventaris,
tiket, WhatsApp/Telegram, RADIUS, dan aplikasi Android pendamping.

> Proyek ini berbasis perangkat lunak open source `billing-rtrw` oleh
> Alijaya Net berlisensi ISC. Copyright dan lisensi upstream dipertahankan
> di `LICENSE`; lihat juga `NOTICE`. Rebranding GobesNet tidak mengklaim
> kode upstream sebagai karya asli Cyber 004.

## Prasyarat

- Node.js 20 atau lebih baru
- Git (untuk update dari GitHub di STB)
- PM2 (disarankan di STB) atau Docker/CasaOS
- Akses jaringan ke MikroTik/GenieACS/OLT hanya bila integrasi diaktifkan

## Instalasi cepat (STB Armbian/Linux)

```bash
git clone <URL-REPO-GITHUB-ANDA> gobesnet-billing
cd gobesnet-billing
cp settings.example.json settings.json
cp .env.example .env
# WAJIB: edit settings.json - isi admin_password yang kuat, session_secret acak,
# company_phone/address, dan biarkan automation_enabled=false pada awalnya.
npm install --omit=dev
pm2 start app-customer.js --name gobesnet-billing
pm2 save
```

Panel: `http://IP-STB:3001/admin/login` - Portal pelanggan:
`http://IP-STB:3001/customer/login` - Health: `http://IP-STB:3001/health`

Panduan lengkap: [docs/DEPLOY-STB.md](docs/DEPLOY-STB.md)

## Keamanan awal (penting)

- Tidak ada password admin bawaan yang aktif. Login admin hanya bekerja
  setelah `admin_password` di `settings.json` diisi.
- `automation_enabled=false` secara bawaan: cron generate tagihan, isolir
  otomatis, pengingat WhatsApp, usage/FUP, dan monitoring GenieACS tidak
  berjalan sebelum diaktifkan sadar setelah data dan integrasi terverifikasi.
- WhatsApp, Telegram, payment gateway, QRIS statis, dan RADIUS juga mati
  secara bawaan di `settings.example.json`.
- Jangan commit `settings.json`, `.env`, database, sesi WhatsApp, upload,
  backup, atau log. Semuanya sudah masuk `.gitignore`.

## Update dari GitHub (tanpa remote STB)

1. Perbaikan/fitur dikerjakan dan di-push ke repo GitHub GobesNet Billing.
2. Di STB, admin membuka menu **Update GitHub** lalu menekan
   **Cek Versi** dan **Update Sekarang**.
3. Aplikasi membackup `settings.json`, `.env`, `database/`, `data/`, dan
   sesi WhatsApp ke `backups/update-<waktu>`, mengambil commit terbaru dari
   `origin/<branch>`, memasang dependency produksi bila `package.json`
   berubah, menjalankan syntax-check, lalu me-reload PM2.
4. Bila install/syntax-check gagal, kode dikembalikan ke commit sebelumnya
   (rollback) dan data yang dilindungi dipulihkan.

Syaratnya: folder aplikasi di STB adalah clone Git dari repo GitHub Anda
(remote `origin`), branch sesuai `GITHUB_UPDATE_BRANCH`/`github_update_branch`
(bawaan `main`), dan proses PM2 bernama sesuai `PM2_APP_NAME`/`pm2_app_name`
(bawaan `gobesnet-billing`). Untuk repo private, gunakan deploy key SSH
read-only di STB; jangan menaruh token di kode.

Data yang **tidak ditimpa** update: `settings.json`, `.env`, `database/`,
`data/`, sesi WhatsApp (`auth_info_baileys/`), `public/uploads/`, `backups/`.

## Android

Source aplikasi Android ada di `android-app/` (paket `net.gobes.billing`)
dan NOC TV di `android-tv-noc/` (paket `net.gobes.nocdisplay`). APK lama
berbranding upstream sengaja tidak disertakan. Bangun APK dengan Android
Studio/Gradle dan tandatangani dengan keystore GobesNet sendiri; unggah
hasilnya sebagai GitHub Release, bukan ke dalam repo.

## Lisensi

ISC - lihat `LICENSE` dan `NOTICE`.
