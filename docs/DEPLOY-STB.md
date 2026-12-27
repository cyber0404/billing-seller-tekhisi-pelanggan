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
cd /root
git clone https://github.com/cyber0404/billing-seller-tekhisi-pelanggan.git billing-rtrw
cd billing-rtrw
cp .env.example .env
cp settings.example.json settings.json
npm install --omit=dev
```

Update GobesNet mengambil manifest dari GitHub lewat HTTPS raw; tidak perlu
remote git, deploy key, atau token di STB. Jangan memakai password/token
pribadi di kode atau settings.

## 3. Konfigurasi awal wajib

Edit `settings.json` sebelum start pertama:

- `admin_password`: isi password kuat (kosong = login admin tidak bisa).
- `session_secret`: isi acak panjang (mis. hasil `openssl rand -hex 32`).
- `server_port`: 3001, `pm2_app_name`: `billing-rtrw`.
- Di `.env`: `PORT=3001` (sama dengan `server_port`) dan
  `PM2_APP_NAME=billing-rtrw`.
- `company_phone`, `company_address`, `public_base_url` bila sudah ada domain.
- Biarkan `automation_enabled=false`, `whatsapp_enabled=false`,
  `telegram_enabled=false`, semua payment gateway `false`, `radius_enabled="0"`
  sampai data pelanggan, MikroTik, dan GenieACS terverifikasi manual.
- Kredensial MikroTik/GenieACS/OLT/payment hanya di `settings.json`/`.env`
  di STB, tidak pernah di-commit ke GitHub.

## 3b. Menu premium & donasi aktivasi

Instalasi **baru** (database belum ada sebelum start pertama): menu premium
terkunci secara bawaan — NOC Wallboard, RADIUS Server, Peta Jaringan,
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

## 4. Install dan jalankan

```bash
pm2 start app-customer.js --name billing-rtrw
pm2 save
pm2 startup   # jalankan perintah yang ditampilkan (sekali), lalu pm2 save lagi
pm2 save
curl http://127.0.0.1:3001/health
```

Wajib di STB lambat: unit systemd bawaan PM2 hanya memberi
`TimeoutStartSec=8`, sehingga saat boot `pm2 resurrect` bisa dibunuh
systemd (`start operation timed out`) dan aplikasi pulih dalam keadaan
`stopped` sampai `pm2 restart` manual. Pasang drop-in permanen ini
(bertahan walau `pm2 startup` dijalankan lagi), lalu simpan keadaan
online dan buktikan dengan reboot sekali tanpa `pm2 restart`:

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

Menu admin **Update GobesNet** > **Cek Update** > **Update GobesNet Sekarang**.

- Sumber update hanya GitHub GobesNet
  (`cyber0404/billing-seller-tekhisi-pelanggan`), file permanen di
  `gobesnet-update.json`. Tidak ada update upstream dan tidak ada
  `git pull`/`git reset` dari remote mana pun.
- Sebelum pasang, file kode lama dibackup ke `backups/gobesnet-update-<waktu>`;
  `settings.json`, `.env`, `database/`, `data/`, sesi WhatsApp, dan
  `public/uploads/` tidak disentuh.
- Download diverifikasi sha256 + ukuran + syntax check, dipasang atomik,
  lalu PM2 restart dan health check status + versi aplikasi di `/health`;
  bila tidak sehat, otomatis rollback ke file lama.
- Versi GitHub yang lebih lama (downgrade) ditolak. Versi lebih baru dengan
  isi file sama tetap memasang manifest barunya.
- Bila `package.json` di GitHub berubah, update ditolak dengan pesan jelas
  dan tidak memasang apa pun: salin `package.json` + `package-lock.json`
  baru, `npm install --omit=dev`, `pm2 restart billing-rtrw`, lalu Update lagi.
- Backup update lama dipangkas otomatis, simpan 5 terbaru.
- `update.sh` hanya pengingat untuk memakai tombol di atas.
- `gobesnet-branding.sh` membaca daftar file dari `gobesnet-update.json`
  (bukan daftar manual), memverifikasi hash, lalu menerapkan branding/patch
  permanen. Folder bawaan adalah folder script itu sendiri; folder salah
  membuat script gagal dengan exit bukan nol.

## 7. Backup dan rollback manual

- Backup berkala: salin `database/billing.db` (saat aplikasi berhenti atau
  memakai menu Backup), `settings.json`, `.env`, dan folder sesi WhatsApp ke
  media lain. Jangan unggah backup ke GitHub.
- Rollback kode update: otomatis oleh tombol Update GobesNet bila health
  check gagal; backup kode lama ada di `backups/gobesnet-update-<waktu>`.
- Backup update lama (`backups/gobesnet-update-*`) dipangkas otomatis
  (simpan 5 terbaru); backup data di luar folder itu tetap tanggung jawab admin.
- Restore data: `pm2 stop billing-rtrw`, salin `settings.json`, `.env`,
  `database/billing.db` (beserta `-wal`/`-shm` bila ada), `data/`,
  `auth_info_baileys/`, dan `public/uploads/` dari backup, lalu
  `npm install --omit=dev`, `pm2 start app-customer.js --name billing-rtrw`,
  `pm2 save`, dan cek `curl http://127.0.0.1:3001/health`.
- APK Android: unduh dari `http://IP-STB:3001/downloads/gobesnet-billing.apk`
  (otomatis versi tertinggi di `public/downloads/GobesNet-Billing-v<versi>.apk`).

## 8. Peringatan

- Jangan menjalankan dua salinan aplikasi dengan automasi/WA/isolir aktif
  bersamaan ke pelanggan dan router yang sama.
- Jangan membuka panel ke internet tanpa HTTPS/reverse-proxy dan password kuat.
- Ganti semua kredensial yang pernah tampil di repo upstream sebelum produksi.

## 9. QR Donasi Gobes Net

QRIS donasi aktivasi premium sudah terpasang sebagai bawaan dan terpisah
dari QRIS billing/pembayaran pelanggan: **Mutiara Computer System**, NMID
**ID1020048396748**, Kab. Ciamis, lifetime minimal **Rp250.000** sekali donasi untuk 1 device, verifikasi manual, kode sekali pakai khusus ID instalasi.
Halaman `/donasi` membuat QR nominal unik dari payload bawaan itu, dan QR
yang sama tampil di **Pengaturan Sidebar**. Payload/URL khusus di menu
admin **Pengaturan → QR Donasi Gobes Net** mengalahkan bawaan; pilihan
Nonaktif di sana mematikan QR donasi saja, tidak menyentuh pembayaran
pelanggan.
