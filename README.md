# GobesNet Billing — RTRWNET Management & Billing System

Created by Cyber 004

![ISP Management Hero](public/img/hero.png)

Sistem manajemen ISP yang mengintegrasikan **penagihan**, **GenieACS**, **OLT (SNMP)**, **MikroTik** (PPPoE/hotspot/voucher), **peta jaringan (GIS)**, **inventaris**, **WhatsApp/Telegram**, dan **multi-portal** (admin, teknisi, pelanggan, agen) dalam satu platform.

[![GitHub license](https://img.shields.io/github/license/cyber0404/billing-seller-tekhisi-pelanggan)](https://github.com/cyber0404/billing-seller-tekhisi-pelanggan/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/cyber0404/billing-seller-tekhisi-pelanggan)](https://github.com/cyber0404/billing-seller-tekhisi-pelanggan/stargazers)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)


---

## Galeri Fitur

> Semua gambar memakai **data contoh/dummy**. Nama, nomor HP, alamat IP, kode voucher, dan password disensor — bukan data pelanggan asli.

| Dashboard Admin | NOC Live |
|---|---|
| ![Dashboard omzet PPPoE dan voucher data dummy](docs/screenshots/dashboard-omzet.svg) | ![NOC live traffic PPPoE dan voucher data dummy](docs/screenshots/noc-live.svg) |
| **Laporan Omzet Voucher** | **Portal Pelanggan** |
| ![Laporan omzet voucher per seller data dummy](docs/screenshots/laporan-voucher-seller.svg) | ![Portal pelanggan login OTP data dummy](docs/screenshots/portal-pelanggan.svg) |
| **Peta PPPoE & Voucher** | **Teknisi & Seller Voucher** |
| ![Peta jaringan server OLT ODP AP data dummy](docs/screenshots/peta-jaringan.svg) | ![Teknisi dan seller voucher data dummy](docs/screenshots/teknisi-seller.svg) |

---

## Daftar fitur (sesuai modul di aplikasi)

### Peta jaringan & geografis
- **Koordinat kantor / pusat peta**: `office_lat` dan `office_lng` di `settings.json` menjadi titik acuan peta.
- **Peta admin** (`/admin/map`): **Leaflet** dengan basemap **OpenStreetMap** dan **satelit (hybrid)**; marker **pelanggan** dan **ODP**; garis hubung pelanggan–ODP; penyimpanan **jalur kabel** (polyline) per pelanggan; popup detail, status paket, dan **grafik/trafik PPPoE** (real-time dari MikroTik saat online).
- **Peta teknisi** (`/tech/map`): tampilan geografis pelanggan & ODP, garis ke ODP, popup dengan **chat WhatsApp** dan **buka rute di Google Maps**; opsi **lokasi GPS** perangkat teknisi di peta.
- **Pemilih lokasi di form pelanggan**: dialog peta (satelit) untuk mengisi **latitude/longitude** saat tambah/edit data pelanggan.

### Billing, tagihan & pembayaran
- **Promo & prorata (per paket)**: harga promo untuk **N siklus tagihan pertama** per pelanggan (`promo_price` + `promo_cycles` di paket; counter `promo_cycles_used` di pelanggan, di-reset saat **ganti paket**). **Prorata** untuk **invoice pertama** bila tanggal pasang (`install_date`) jatuh di **bulan yang sama** dengan periode tagihan dan opsi prorata diaktifkan di paket (proporsi sisa hari dalam bulan). Rincian ditulis di kolom catatan invoice (`AUTO: …`).
- **Admin — alat billing**: **Reset siklus promo** (tombol di daftar pelanggan, hanya admin) mengembalikan `promo_cycles_used` ke 0. **Susulan prorata bulan pasang** membuat satu invoice untuk **bulan kalender tanggal pasang** jika belum ada, dengan nominal prorata dari **harga reguler** (bukan promo), untuk menutup kasus tagihan bulan pasang yang terlewat.
- Generate tagihan **per pelanggan** atau **massal**; status lunas/belum bayar; cetak invoice; batalkan pembayaran (unpay) jika diperlukan.
- **Bayar tunggal / bayar massal** dari panel admin; integrasi pembayaran online: **Midtrans**, **Tripay**, **Xendit**, **Duitku** (aktif/nonaktif lewat `settings.json`).
- **Notifikasi WhatsApp pelanggan saat tagihan dibayar**: otomatis terkirim ketika invoice ditandai lunas melalui **agent**, **admin**, **kasir**, atau **approval kolektor** (jika fitur WhatsApp diaktifkan).
- **QRIS / nominal unik**: penugasan & pembersihan kode unik invoice; cocokkan pembayaran dari notifikasi.
- **Webhook pembayaran generik**: endpoint `POST /api/webhook/v1/payment-notif` (dengan `MY_WEBHOOK_SECRET` di `.env`) untuk mencatat notifikasi teks bank/e-wallet dan **otomatis menandai lunas** jika nominal cocok dengan tagihan unik; log tampilan & pembersihan di admin.
- Callback/redirect pembayaran dari portal pelanggan; halaman **isolir** statis `/isolated` (mis. untuk redirect dari MikroTik).

### MikroTik & jaringan
- **Multi-router**: daftar router MikroTik, tes koneksi, **setup firewall** bawaan, pemilihan router per pelanggan.
- Dukungan **RouterOS 7** (menggunakan client API yang kompatibel untuk menghindari error balasan `!empty` pada library lama).
- **PPPoE**: profil, user/secret, sesi aktif, **monitor trafik**; **jam kalong** (ganti profil malam/hari lewat cron); **FUP** (ganti profil saat pemakaian bulanan melewati batas paket).
- **Pencatatan pemakaian (usage)**: sinkron periodik dari counter sesi PPPoE ke database (dapat dimatikan lewat pengaturan `usage_tracking_enabled`).
- **Hotspot**: profil user, user hotspot, sesi aktif hotspot.
- **Voucher hotspot**: template voucher, **batch** generate, sinkron ke MikroTik, cetak batch, export **CSV**, hapus batch.
- **Backup konfigurasi** MikroTik dari panel.

### GenieACS (TR-069 / perangkat pelanggan)
- Daftar perangkat, detail per **tag**; ubah **SSID** / **password Wi‑Fi**, **reboot** CPE; operasi **bulk SSID**.
- Integrasi ke data pelanggan (tag GenieACS) untuk monitoring dari admin/teknisi.

### OLT PON (SNMP)
- Manajemen **OLT** (host, community SNMP, port, merek, kredensial web/Telnet, opsional **port Telnet** & **password enable** ZTE, opsional **API Base URL** untuk delegasi ke [go-api-c320](https://github.com/s4lfanet/go-api-c320)).
- **Statistik ONU** per port; aksi **reboot ONU**, **rename**, **otorisasi ONU**, **konfigurasi WAN** (Telnet OMCI, TR069 GenieACS, atau **REST go-api** untuk ZTE: `POST /api/v1/vlan/onu` — bridge/VLAN; PPPoE tetap Telnet/TR069).

### ODP & infrastruktur pasif
- CRUD **ODP** (titik distribusi) dengan koordinat; ditampilkan di peta bersama pelanggan.

### Pelanggan & data
- CRUD pelanggan: paket, PPPoE, profil isolir, **hari isolir per pelanggan**, **isolir otomatis** per pelanggan, tag GenieACS, **tipe koneksi** / ODP / koordinat.
- **Isolir / buka isolir** manual dari admin (sinkron ke MikroTik).
- **Ekspor** daftar pelanggan; **impor** dari berkas (Excel) dengan upload.
- **Bulk tools** untuk operasi terhadap banyak peranggan/perangkat sekaligus.

### Paket layanan
- CRUD paket harga, kecepatan, deskripsi; opsi **jam kalong** (profil malam); opsi **FUP** (batas GB + profil turun kecepatan).

### Inventaris (gudang)
- Kategori & item; penyesuaian stok; peringatan stok rendah (sesuai implementasi di panel).

### Tiket dukungan
- Daftar tiket (admin); pelanggan dapat **membuat tiket** dari portal; teknisi **ambil tiket** dan **update** penanganan.

### Laporan & dashboard
- Laporan keuangan/agregasi di panel admin; dashboard ringkasan (sesuai halaman utama admin).

### Monitoring & kesehatan sistem
- Halaman **monitoring** (admin/teknisi): CPU, RAM, disk, konektivitas ke layanan terkait.
- API **`/health`** (publik ringan) dan API metrik/stats untuk panel.

### WhatsApp (Baileys)
- Status koneksi, **broadcast** massal dengan jeda/antrian, jeda/lanjut/stop broadcast.
- Pengaturan **pengingat tagihan otomatis** (template pesan + jadwal via cron).
- Tes notifikasi, reset sesi autentikasi bot; integrasi ke tagihan (kirim info invoice via WhatsApp).
- Perintah via WhatsApp:
  - **Admin**: menu admin, billing tools, Mikrotik tools, **topup saldo agent**.
  - **Agent**: jual voucher dan bayar tagihan pelanggan.

### Telegram (opsional)
- Bot admin (aktifkan di `settings.json`); sinkronisasi dari panel bila tersedia.

### Manajemen pengguna internal
- **Super admin / admin / kasir**: sesi terpisah; pembatasan aksi sensitif untuk peran tertentu (`restrictToAdmin`).
- **Teknisi**: akun terpisah, area tugas.
- **Kasir**: akun untuk operasi kasir.
- **Kolektor**: akun untuk **cek tagihan pelanggan** (lunas/belum), buat **pengajuan pembayaran** yang menunggu approval admin/kasir.
- **Audit log**: riwayat aktivitas sensitif (super admin).

### Agen / mitra penjualan
- Portal agen: **bayar tagihan** pelanggan (uang saldo agen), **jual voucher**, **cetak struk** transaksi.
- Admin: kelola agen, **top-up saldo**, **harga khusus** per agen, laporan agen.

### Portal pelanggan (self-service)
- Halaman informasi: **syarat & ketentuan**, **privasi**, **tentang**, **kontak**.
- **Cek tagihan** tanpa login (nomor/ID sesuai alur di aplikasi).
- **Registrasi** pelanggan baru (online); login; opsi **login OTP** bila diaktifkan di pengaturan.
- **Dashboard**: status layanan, tagihan, pembayaran; **grafik/trafik PPPoE** untuk akun sendiri.
- Ubah **SSID / password Wi‑Fi**, **reboot** CPE, ubah identitas/tag perangkat (sesuai kebijakan yang diaktifkan).
- **Beli voucher** (publik/halaman voucher) dengan alur pembayaran.
- Buat **tiket** keluhan ke provider.

### Portal teknisi
- Ringkasan tugas, **pool** tiket, **riwayat** penanganan.
- **Peta jaringan** (lihat bagian peta).
- **Monitoring** sistem.
- **Input pelanggan baru** dari lapangan (dengan bantuan API MikroTik & ODP/port).
- Akses ringkas ke **perangkat GenieACS** (detail, SSID, password, reboot) untuk pelanggan yang ditangani.

### Otomatisasi terjadwal (cron)
- Tanggal **1 jam 00:01**: generate **tagihan bulanan**.
- Setiap hari **jam 02:00**: **isolir otomatis** pelanggan aktif yang lewat jatuh tempo/isolir (sesuai hari & flag per pelanggan).
- **Jam 09:00**: pengingat tagihan via **WhatsApp** (H-1 dari hari isolir, jika fitur diaktifkan).
- **00:00 & 06:00**: **jam kalong** — ganti profil PPPoE malam/siang untuk paket yang mengaktifkannya.
- Setiap **10 menit**: **sinkron pemakaian data** dari sesi **PPPoE aktif** di MikroTik (jika tracking diaktifkan).
- Setiap **jam**: pengecekan **FUP** dan penurunan profil bila kuota habis.

### Backup & pemeliharaan
- **Backup & restore** database dari panel admin; pembersihan file backup lama.
- **Update GobesNet** satu tombol di panel admin dari GitHub GobesNet (backup, health check, rollback otomatis); tidak ada update upstream.

### Bahasa antarmuka (i18n)
- Pilihan bahasa lewat **query `?lang=`**, sesi, atau pintasan **`/lang/:lang`**; berkas teks di folder `locales/`.

---

## Ringkasan tech stack

- **Runtime**: Node.js **≥ 20** (disarankan LTS terbaru 20.x)
- **Backend**: Express.js
- **Database**: SQLite lewat **better-sqlite3** (file utama: `database/billing.db` — dibuat/dimigrasi otomatis saat pertama jalan)
- **Tampilan**: EJS, Bootstrap 5, Bootstrap Icons
- **Peta**: Leaflet + tile OpenStreetMap / satelit (Google hybrid) di panel admin & teknisi
- **Integrasi**: GenieACS REST API, MikroTik RouterOS API, SNMP (`net-snmp`) untuk OLT, Baileys (WhatsApp), bot Telegram (opsional), gateway pembayaran (sesuai konfigurasi), parsing spreadsheet (**xlsx**) untuk impor data

---

## Instalasi

### Prasyarat
- Node.js **20 atau lebih baru** (`engines` di `package.json`)
- Git dan PM2 (`npm install -g pm2`)
- Akses jaringan ke GenieACS / MikroTik jika fitur tersebut dipakai

### Langkah (instal baru)

```bash
git clone https://github.com/cyber0404/billing-seller-tekhisi-pelanggan.git billing-rtrw
cd billing-rtrw
cp .env.example .env
cp settings.example.json settings.json
npm install --omit=dev
```

Folder hasil clone di atas bernama `billing-rtrw`. Bila clone tanpa nama
folder, masuk ke folder `billing-seller-tekhisi-pelanggan`.

### Konfigurasi

1. Edit **`settings.json`** sebelum start pertama:
   - `admin_password`: isi password kuat (kosong = login admin tidak bisa).
   - `session_secret`: isi acak panjang (mis. hasil `openssl rand -hex 32`).
   - `server_port`: **3001** dan `server_host`: `0.0.0.0`.
   - `pm2_app_name`: **`billing-rtrw`** (samakan dengan `PM2_APP_NAME` di `.env`).
   - `company_phone`, `company_address`, `public_base_url` bila sudah ada domain.
   - Biarkan automasi, WhatsApp, Telegram, payment gateway, dan RADIUS
     nonaktif sampai data pelanggan/MikroTik/GenieACS terverifikasi manual.
2. Edit **`.env`**: `NODE_ENV=production`, `PORT=3001` (harus sama dengan
   `server_port`), `PM2_APP_NAME=billing-rtrw`. Rahasia hanya di `.env` /
   `settings.json` di server, jangan pernah di-commit ke GitHub.
3. Database SQLite dibuat otomatis di `database/billing.db` saat pertama jalan.

### Menu premium & donasi aktivasi

Instalasi **baru** (database belum ada sebelum start pertama): menu premium
terkunci secara bawaan — NOC Wallboard, RADIUS Server, Peta PPPoE,
GenieACS Pro, ONU Provision, Manajemen OLT, Broadcast WhatsApp, Live Chat
WA, Voice AI, Promo Slides, Gaji & Payroll, Backup & Recovery,
Monitoring Sistem, dan Log Aktivitas. Aktivasi dengan **donasi lifetime
minimal Rp250.000 sekali donasi** (boleh lebih), berlaku **lifetime untuk
1 device/instalasi**. Setiap instalasi mempunyai **ID instalasi unik** di
menu **Pengaturan Sidebar**. Donatur mengirim bukti donasi + ID instalasi
lewat WhatsApp **082316968658** untuk **verifikasi manual**; kunci tidak
terbuka otomatis sesudah transfer. Sesudah terverifikasi, Imam mengirim
**kode aktivasi sekali pakai khusus ID/device itu** lewat WhatsApp.
Donatur memasukkan kode di **Pengaturan Sidebar**, mengubah menu premium
menjadi **Tampil**, lalu menyimpan. Kode tidak bisa dipakai ulang atau di
device lain; sesudah aktif lifetime, kode tidak perlu dimasukkan lagi. Menu inti (Dashboard, MikroTik, WhatsApp, Pelanggan,
Paket, Voucher, Tagihan/pembayaran, laporan dasar, Keluhan, Inventaris,
Absensi, Teknisi, Kasir, Kolektor, Agent, Pengaturan, Update GobesNet)
tetap gratis dan tidak pernah dikunci.

Instalasi **lama** (database sudah ada, termasuk hasil restore backup):
status menu dipertahankan persis, tidak ada menu yang tiba-tiba terkunci
sesudah update. Kunci privat pembuat kode aktivasi hanya milik Imam di
luar repo (APK generator khusus privat); aplikasi hanya memuat kunci
publik pemeriksa tanda tangan kode, jadi kode tidak bisa dibuat dari isi
repo. Generator cadangan untuk Imam: `scripts/generate-activation-code.js`
dengan berkas kunci privat di luar repo.

### Menjalankan aplikasi

Uji jalan dulu:

```bash
npm start
curl http://127.0.0.1:3001/health
```

Mode pengembangan (auto-restart dengan nodemon): `npm run dev`.
Entry point aplikasi adalah **`app-customer.js`** (bukan `app.js`).

### PM2 (proses daemon, jalan lagi sesudah reboot)

```bash
pm2 start app-customer.js --name billing-rtrw
pm2 save
pm2 startup
# Jalankan perintah yang ditampilkan pm2 startup (sekali saja, pakai sudo bila diminta),
# lalu simpan lagi:
pm2 save
pm2 status billing-rtrw
curl http://127.0.0.1:3001/health
```

Di STB lambat, unit systemd bawaan PM2 (`TimeoutStartSec=8`) bisa
membunuh `pm2 resurrect` saat boot (`start operation timed out`) dan
aplikasi pulih `stopped`. Pasang drop-in permanen ini sekali, simpan
keadaan online, lalu buktikan reboot tanpa `pm2 restart` manual:

```bash
mkdir -p /etc/systemd/system/pm2-root.service.d
cat > /etc/systemd/system/pm2-root.service.d/override.conf <<'EOF'
[Service]
TimeoutStartSec=180
RestartSec=5
EOF
systemctl daemon-reload
systemctl show pm2-root -p TimeoutStartUSec
pm2 save
reboot
```

### Update

Menu admin **Update GobesNet** > **Cek Update** > **Update GobesNet Sekarang**.
Sumbernya GitHub GobesNet (`gobesnet-update.json`); file kode dibackup,
diverifikasi hash, dipasang, PM2 restart, health check versi, dan rollback
otomatis bila gagal. `settings.json`, `.env`, `database/`, `data/`, sesi
WhatsApp, dan `public/uploads/` tidak disentuh. Backup update lama dipangkas
otomatis (simpan 5 terbaru).

Bila `package.json` di GitHub berubah (dependensi baru), tombol Update
**menolak dengan pesan jelas** dan tidak memasang apa pun. Jalankan manual:
backup dulu, salin `package.json` + `package-lock.json` baru,
`npm install --omit=dev`, `pm2 restart billing-rtrw`, lalu pencet Update lagi.

### Restore data dari backup (pindah server / instal ulang)

Jangan timpa data asli dengan contoh konfigurasi. Urutannya:

```bash
cd billing-rtrw
pm2 stop billing-rtrw
# Salin dari backup lama ke folder ini:
#   settings.json, .env, database/billing.db (beserta -wal/-shm bila ada),
#   data/, auth_info_baileys/ (sesi WhatsApp), public/uploads/
npm install --omit=dev
pm2 start app-customer.js --name billing-rtrw
pm2 save
curl http://127.0.0.1:3001/health
```

Periksa `server_port` di `settings.json` hasil restore dan `PORT` di `.env`
tetap sama (bawaan 3001), serta `pm2_app_name`/`PM2_APP_NAME` tetap
`billing-rtrw`. Jangan menjalankan dua salinan aplikasi dengan automasi/WA/
isolir aktif bersamaan ke pelanggan dan router yang sama.

---

## Built-in ACS (TR-069)

Aplikasi ini dilengkapi dengan **Built-in ACS (Auto Configuration Server)** internal berbasis protokol TR-069/CWMP. Fitur ini memungkinkan aplikasi mengelola perangkat ONU/CPE secara langsung tanpa memerlukan server GenieACS eksternal (sangat menghemat resource server/VPS Anda).

### Fitur & Keuntungan:
- **Lightweight / Ringan**: Berjalan langsung di dalam proses Node.js aplikasi billing (tidak perlu MongoDB/Redis/GenieACS terpisah).
- **Kompatibilitas Luas**: Mendukung monitoring redaman (RX Power/Optical Signal), ganti SSID/password Wi-Fi, reboot, serta provision WAN untuk berbagai macam brand ONU di pasaran (termasuk ZTE, Huawei, FiberHome, VSOL, C-Data, China Mobile, China Telecom, China Unicom, dll).
- **Pengambilan Otomatis**: Otomatis mendeteksi detail perangkat saat bootstrap.

### Konfigurasi di Aplikasi:
Pastikan parameter berikut sudah diset ke `true` di file `settings.json`:
```json
"use_builtin_acs": true
```

### Konfigurasi TR-069 di ONU (CPE):
Pada halaman admin panel ONU Anda, arahkan konfigurasi TR-069 ke URL built-in ACS:

* **ACS URL**: `http://[IP-SERVER-BILLING]:[PORT-BILLING]/acs`
  * *Contoh*: `http://192.168.1.100:3001/acs` *(Sesuaikan IP dengan IP server Anda dan port dengan `server_port` di `settings.json`)*
* **ACS Username**: *(Bisa dikosongkan atau diisi sembarang)*
* **ACS Password**: *(Bisa dikosongkan atau diisi sembarang)*
* **Periodic Inform**: `Enable` (Aktifkan)
* **Periodic Inform Interval**: `300` atau `600` detik (disarankan 5 - 10 menit)
* **Connection Request Username**: *(Bisa dikosongkan / dibaca otomatis oleh sistem)*
* **Connection Request Password**: *(Bisa dikosongkan / dibaca otomatis oleh sistem)*

---

## Akses portal (setelah server jalan)

Port mengikuti **`server_port`** di `settings.json` (default **3001**). Ganti `[IP-SERVER]` dengan IP atau hostname mesin Anda.

| Portal | URL contoh |
|--------|------------|
| Beranda | `http://[IP-SERVER]:3001/` → mengarah ke login pelanggan |
| Pelanggan | `http://[IP-SERVER]:3001/customer/login` (alias singkat: `/login`) |
| Admin | `http://[IP-SERVER]:3001/admin/login` |
| Teknisi | `http://[IP-SERVER]:3001/tech/login` |
| Agen | `http://[IP-SERVER]:3001/agent/login` |
| Kolektor | `http://[IP-SERVER]:3001/collector/login` |
| Health check | `http://[IP-SERVER]:3001/health` |
| **Download APK Android** | `http://[IP-SERVER]:3001/downloads/gobesnet-billing.apk` |

Kredensial admin sesuai `admin_username` / `admin_password` di `settings.json` hasil salinan `settings.example.json`. `admin_password` contoh kosong dan **wajib diisi password kuat sendiri** sebelum start pertama; tidak ada password bawaan.

---

## 📱 Aplikasi Android Native (APK)

Aplikasi Android resmi **Gobes Net** adalah aplikasi native multifungsi untuk semua peran (**Pelanggan**, **Agen Mitra**, **Teknisi Lapangan**, **Kolektor**, dan **Admin**) yang terhubung langsung ke backend server billing ini.

### 📥 Download File APK
1. **Langsung dari Web Server**:
   Akses link berikut melalui browser di smartphone Anda:
   ```text
   /downloads/gobesnet-billing.apk
   ```
   Route ini otomatis mengirim APK versi tertinggi di `public/downloads/`.
   *(Ganti `[IP-SERVER]` dan `3001` sesuai IP/Domain dan Port server billing Anda)*.
2. **File Lokal di Repository**:
   File APK siap install ada di `public/downloads/GobesNet-Billing-v<versi>.apk`
   (mis. `public/downloads/GobesNet-Billing-v144.apk`); pakai versi tertinggi.

---

### ⚙️ Cara Mengganti Server URL di Aplikasi Android:

Agar aplikasi Android dapat terhubung ke server billing Anda (lokal IP, VPN, atau domain publik):

#### Cara 1: Melalui Halaman Login (Sebelum Masuk)
1. Buka aplikasi **Gobes Net** di smartphone Android.
2. Pada layar login awal, tap tombol **⚙️ Icon Pengaturan / Server** di pojok kanan atas (atau tombol **Ganti Server**).
3. Masukkan URL server billing Anda:
   - **Format**: `http://IP-SERVER:PORT` atau `https://DOMAIN-ANDA.COM`
   - *Contoh IP Lokal*: `http://192.168.1.100:3001`
   - *Contoh IP Publik / VPS*: `http://103.150.xxx.xxx:3001`
   - *Contoh Domain*: `https://billing.myisp.net`
4. Tap tombol **💾 Simpan & Tes Koneksi**.
5. Jika server aktif dan terjangkau, aplikasi akan menampilkan pesan *Koneksi Server Berhasil* dan Anda siap login sesuai peran akun Anda.

#### Cara 2: Melalui Menu Pengaturan Setelah Login
1. Login ke aplikasi (sebagai Agen, Pelanggan, Teknisi, atau Admin).
2. Buka menu **Profil** atau **Riwayat & Pengaturan**.
3. Tap menu **⚙️ Setup Server & Printer Bluetooth**.
4. Ubah **Server Base URL** ke alamat server yang baru, lalu tap **Simpan**.

#### 🖨️ Pengaturan Printer Thermal Bluetooth (58mm / 80mm):
Di menu **Setup Server & Printer Bluetooth**, Anda juga dapat menghubungkan printer thermal Bluetooth untuk cetak struk voucher hotspot dan bukti pelunasan tagihan secara nirkabel.

---

## Catatan platform

- **Linux (Ubuntu / Armbian)**: pola di atas langsung dipakai.
- **Windows**: sama (`npm install` / `npm start`); pastikan Node 20+ dan firewall mengizinkan port yang dipakai aplikasi.

---

## Troubleshooting

### Error: "no such column: hotspot_username"

Jika Anda mendapat error ini di server produksi, artinya database belum memiliki kolom-kolom baru yang ditambahkan. Solusi:

**Opsi 1: Jalankan Script Fix (Recommended)**

```bash
cd billing-rtrw
bash scripts/fix-database.sh
```

Script akan otomatis:
- Backup database
- Menambahkan kolom yang hilang
- Memberikan instruksi restart aplikasi

**Opsi 2: Restart Aplikasi**

Jika file `config/database.js` sudah ter-update, cukup restart:

```bash
pm2 restart billing-rtrw
```

**Opsi 3: Manual Verification**

```bash
cd billing-rtrw
node scripts/verify-database.js
```

Lihat dokumentasi lengkap di **`FIX_DATABASE_COLUMNS.md`**

### Login Pelanggan Lambat

Aplikasi sudah dioptimasi untuk login cepat dengan:
- Lazy loading CSS & Icons
- Parallel database queries
- Service worker caching

Jika masih lambat, periksa:
- Koneksi internet ke CDN Bootstrap
- Performa server (CPU/RAM)
- Ukuran database (vacuum jika perlu)

### Hotspot Users Lambat Ditampilkan

Optimasi yang sudah diterapkan:
- Cache 15 detik untuk hotspot users
- Batch rendering untuk dataset besar
- Map-based lookup untuk sesi aktif

Jika masih lambat:
- Kurangi jumlah user hotspot yang tidak aktif
- Upgrade RouterOS ke versi terbaru
- Pertimbangkan split router jika user > 1000

---

## Kontribusi

Fork, buat branch fitur, lalu kirim Pull Request.

## Lisensi

**ISC** — lihat berkas `LICENSE`.

Dibuat untuk operasional ISP lokal & RTRW-Net.  
Managed by [Gobes Net](https://github.com/cyber0404)

## Info & donasi

082316968658 — https://wa.me/6282316968658 (WA & DANA). QRIS donasi aktivasi premium sudah terpasang di halaman `/donasi` dan **Pengaturan Sidebar**: Mutiara Computer System, NMID ID1020048396748, lifetime minimal Rp250.000 sekali donasi untuk 1 device, verifikasi manual lewat WhatsApp dengan ID instalasi, kode aktivasi sekali pakai khusus device tersebut.

---

## Catatan GobesNet

- Update dari GitHub GobesNet: menu **Update GobesNet** di panel admin, pencet tombolnya (backup otomatis, data dipertahankan, rollback bila gagal).
- QR donasi: QRIS bawaan Gobes Net sudah terpasang; ganti/nonaktifkan hanya bila perlu di **Pengaturan → QR Donasi Gobes Net**. QRIS ini terpisah dari QRIS pembayaran pelanggan.
- Lisensi ISC upstream dipertahankan, lihat `LICENSE` dan `NOTICE`. Basis upstream terbaru: https://git.alijaya.com/alijayanet/billing-rtrw (HEAD 7a47954).
