# GobesNet NOC TV — WebView Wallboard

Aplikasi STB/Android TV (Android 6/API 23 ke atas, landscape fullscreen)
yang membuka langsung NOC live Gobes Net. **WebView saja**: tanpa login,
tanpa input MikroTik (IP/port/username/password/interface), tanpa
pengaturan rumit.

## Cara kerja

1. Buka aplikasi (atau STB menyala — auto-boot) → langsung wallboard.
2. Server dicoba berurutan:
   - Lokal LAN: `http://192.168.4.53:3001/noc`
   - Cadangan publik: `https://www.gobes.my.id/noc`
3. Loading premium dengan status/progres nyata, timeout jelas,
   tombol **Coba Lagi** / **Cek Update**, retry otomatis anti-spam.
4. Tombol **MENU** remote: menu sederhana Muat Ulang / Ganti Tema /
   Cek Update / Tutup. Angka 1–5 ganti tema, 0 muat ulang.
5. HTTPS publik di TV lama memakai root CA modern bundel dengan
   validasi sertifikat penuh (bukan percaya semua).
6. Update online terpisah dari APK Billing:
   `public/noc-app-version.json`, APK
   `public/downloads/GobesNet-NOC-TV-vNNN.apk`. Cek otomatis sesudah
   wallboard siap, tidak pernah paksa; unduhan diverifikasi package,
   versi, dan tanda tangan sebelum installer dibuka.

Pengaturan lama (termasuk password MikroTik yang pernah tersimpan)
dibersihkan otomatis saat v1.0.8 pertama dibuka.

GobesNet NOC TV — Created by Cyber 004.
