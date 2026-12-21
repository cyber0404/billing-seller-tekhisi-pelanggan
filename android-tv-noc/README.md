# GobesNet NOC Display TV - Native Android TV / STB Wallboard

Aplikasi Android TV / STB mandiri (native Kotlin) khusus untuk display wallboard NOC (Network Operations Center) monitoring MikroTik secara real-time 24/7.

Aplikasi ini terkoneksi **langsung ke port API MikroTik (Port 8728/8729)** secara **read-only**, tanpa bergantung pada server billing atau web browser.

---

## 🚀 Fitur Unggulan

1. **Standalone Direct MikroTik API:**
   - Berkomunikasi langsung melalui raw TCP socket port 8728 / 8729.
   - Kompatibel penuh dengan RouterOS v6 (Challenge-Response MD5) dan RouterOS v7 (Plain Auth).
   - Auto-reconnect otomatis jika koneksi jaringan TV terputus.

2. **Liquid Real-time Traffic Throughput Wave:**
   - Grafik wave area dual-layer (Download RX & Upload TX) dengan kurva Bezier halus dan efek neon glow.
   - Auto-scaling dinamis (50M, 100M, 250M, 500M, 1G+).
   - Peak indicator line & live throughput heads-up display (HUD).

3. **Custom Donut Gauges (CPU & RAM):**
   - Donut gauge melingkar 270° modern dengan animasi rotasi sweep halus.
   - Indikator warna dinamis sesuai beban:
     - Normal: Neon Cyan / Emerald
     - Warning (> 70%): Neon Amber
     - Critical (> 85%): Neon Red
   - Sub-label detail core CPU (misal: `4 Cores @ 1400MHz`) dan RAM (`452 MB / 1024 MB`).

4. **Active Interface Matrix:**
   - Grid horizontal status port fisik (ether1..10, sfp-sfpplus, VLAN).
   - Indikator lampu status (Hijau = Running, Merah = Down, Abu-abu = Disabled).
   - Live kecepatan RX / TX pada setiap port.

5. **Pilihan 5 Tema Tampilan (Theme Engine):**
   - **Cyberpunk Neon (Default):** Obsidian dark dengan aksen Electric Cyan, Emerald, dan Magenta.
   - **Emerald Matrix:** Hitam pekat dengan aksen Matrix Green & Lime.
   - **Sapphire Blue:** Deep Midnight Navy dengan aksen Ice Blue & Electric Azure.
   - **AMOLED Pure Dark:** True Black #000000 hemat daya dengan aksen kontras tinggi.
   - **Amber Sunset:** Dark Charcoal dengan aksen Gold & Warm Amber.

6. **Desain Khusus TV Landscape 16:9 & D-Pad Remote Control:**
   - Tampilan Fullscreen Immersive `100vh` tanpa scrollbar.
   - Navigasi D-Pad remote control (fokus card, tombol menu).
   - Shortcut remote TV:
     - Tombol **[MENU]**: Buka pop-up Pengaturan.
     - Tombol angka **[1] - [5]**: Ganti tema warna secara instan.
   - **Keep Screen On:** Mencegah TV/STB masuk mode screensaver atau tidur.
   - **Auto-Boot:** Otomatis berjalan saat STB dinyalakan.

---

## 📦 Cara Pasang di STB / Android TV (ZTE B860H, Fiberhome HG680P, Mi TV, dll.)

### Metode 1: Menggunakan Flashdisk / USB OTG
1. Salin file `gobesnet-noc-tv-v1.0.0.apk` ke Flashdisk.
2. Colokkan Flashdisk ke port USB STB / Android TV.
3. Buka File Manager di STB, cari file APK dan pilih **Install**.
4. Buka aplikasi **GobesNet NOC Display**.

### Metode 2: Menggunakan ADB (Android Debug Bridge)
```bash
adb connect 192.168.8.x:5555
adb install -r gobesnet-noc-tv-v1.0.0.apk
```

### Metode 3: Download via Browser TV
Buka browser di STB / Android TV dan akses URL download:
`http://192.168.8.8:3000/download/noc-tv.apk`

---

## ⚙️ Konfigurasi Awal di Layar TV
1. Tekan tombol **[MENU]** pada Remote TV atau klik tombol **[⚙ PENGATURAN]**.
2. Masukkan:
   - **IP Address:** `192.168.8.1` (atau IP MikroTik router Anda)
   - **Port:** `8728`
   - **Username:** Username API (misal `admin` atau user khusus grup read)
   - **Password:** Password router MikroTik
   - **Interface WAN:** `ether1-ISP`
   - **Pilihan Tema:** Pilih tema favorit Anda
3. Klik **[⚡ TEST KONEKSI]** untuk memastikan status terhubung sukses.
4. Klik **[💾 SIMPAN & TERAPKAN]**.


---

## ⬆ Update Online (v1.0.4+)

v1.0.5 menurunkan `minSdk` ke 23 agar mendukung Android 6 (mis. STB B860H API 23). v1.0.6: preset mencoba server lokal LAN 192.168.4.53:3001 dulu lalu https://www.gobes.my.id, root CA publik modern dibundel untuk koneksi HTTPS di TV lama, tombol Pengaturan kontras tinggi.

Pola sama seperti APK Billing, file versi terpisah agar tidak bentrok:

- File versi: `public/noc-app-version.json` (GitHub raw, cadangan
  `https://www.gobes.my.id/noc-app-version.json` dan lokal
  `http://192.168.4.53:3001/noc-app-version.json`).
- APK rilis: `public/downloads/GobesNet-NOC-TV-vNNN.apk`, nama unik per versi.
- Aplikasi mengecek otomatis sekali saat dibuka (sesudah wallboard siap + 20 detik, gagal
  diam-diam, popup hanya bila versi lebih baru, tidak pernah paksa) dan
  ada tombol besar **CEK UPDATE APLIKASI** di Pengaturan.
- Unduhan hanya HTTPS dari repo GitHub GobesNet / www.gobes.my.id; paket
  diverifikasi (package sama, versi lebih tinggi) sebelum installer dibuka.
  Izin "pasang aplikasi tidak dikenal" diminta sekali bila belum diberikan.
- Preset server wallboard: `https://www.gobes.my.id/noc`
  (lokal: `http://192.168.4.53:3001/noc`).

v1.0.7: loading premium dengan status/progres nyata (bukan persen palsu),
probe TCP ringan tanpa memanggil API data berat, timeout lalu fallback
server berikutnya, tombol Coba Lagi/Pengaturan, retry backoff anti-spam,
cache aset statis, proksi TLS root bundel juga untuk CDN font/ikon
wallboard, cek update sesudah data wallboard benar-benar tampil.

GobesNet NOC TV — Created by Cyber 004.
