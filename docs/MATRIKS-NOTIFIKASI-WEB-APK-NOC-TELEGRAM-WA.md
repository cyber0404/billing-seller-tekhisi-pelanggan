# Matriks Notifikasi GobesNet — Web / APK / NOC / Telegram / WA

Patokan: git AliJaya (`billing-rtrw` upstream) untuk notifikasi + suara web,
ditambah seluruh keinginan Imam. Branding tetap GobesNet / Created by Cyber 004.
Sumber kebenaran kode: `utils/notificationMatrix.js` (matriks per peran),
`services/adminNotifyService.js` (satu sumber kejadian), `public/js/gobes-audio.js`
(inti suara web/NOC), `public/js/soundbox.js`, `public/js/web-notifications.js`.

## 1. Perbandingan patokan AliJaya vs GobesNet (notif + suara web)

| Permukaan AliJaya | Keadaan di GobesNet |
|---|---|
| Soundbox kasir: bel 2 nada + ucapan TTS nama/nominal (invoice, voucher, donasi, top-up) | Tetap ada, sama persis + klaim tepat-sekali, jam tenang, tombol Aktifkan Suara |
| Sirine keamanan (brute-force, gangguan massal) | Tetap ada, tembus jam tenang |
| Toast popup pembayaran pojok layar (judul, nominal, nama/paket) | Tetap ada + anti-dobel antar tab/jalur |
| Toggle Soundbox di sidebar + halaman Voice Assistant (status, tombol tes, live feed) | Tetap ada semua |
| Briefing pagi dibacakan soundbox | Tetap ada, diperluas pagi+sore per peran + status kirim jujur |
| Pulih jaringan dibacakan soundbox (`network_recovery`) | Tetap ada |
| NOC: tombol Suara AI (Cindy) + tombol Audio alarm + pintasan keyboard V/A | Tetap ada + notifikasi web bersesi admin/kasir |
| WA pelanggan: lunas, voucher, top-up, tagihan/BC, isolir, OTP, live chat | Tetap ada + sapaan sopan, anti-spam satu pintu, jam tenang |
| Telegram admin: pembayaran, gangguan, brute-force, briefing | Tetap ada, diperluas: SEMUA notifikasi server ke Telegram |
| — (tidak ada di AliJaya) | Lonceng+badge+popup+suara web semua peran (teknisi/kasir/seller/kolektor), pembayaran admin popup+bunyi di web/NOC, report 1 jam, briefing per peran, klaim tepat-sekali antar refresh/tab |

Tidak ditemukan permukaan notifikasi/suara AliJaya yang hilang di GobesNet.
Selisih judul yang tampak (mis. "Peringatan Gangguan Massal" →
"Gangguan Massal Terverifikasi", Digiflazz dihapus) adalah keputusan Imam,
bukan fitur hilang.

## 2. Aturan bunyi web + NOC (sesudah perbaikan 25 Des 2026)

- AudioContext hanya dibuat/dibangunkan dari gestur pengguna
  (klik/sentuh/keyboard pertama, atau tombol **🔊 Aktifkan Suara** yang
  selalu tampil selama suara belum aktif). Polling tidak pernah membuat
  konteks audio — itu akar pembayaran web/NOC dulu tidak bunyi.
- Bunyi yang datang sebelum suara aktif ditahan maks 10 menit, tombol
  menunjukkan jumlahnya, lalu dibunyikan tepat sekali saat diaktifkan.
- Tepat sekali antar refresh/tab dan antar jalur (notifikasi web vs
  soundbox): klaim bersama `localStorage`, kunci persis 48 jam, kunci
  alias antar-jalur 20 menit. Cursor polling persisten: refresh tidak
  mengulang, kejadian segar terlewat (≤30 menit) tetap popup+bunyi sekali.
- Jam tenang **21.00–06.00 WIB**: popup normal ditunda persisten, dilepas
  pagi sebagai popup senyap + satu bunyi ringkasan. Kritis
  (gangguan/darurat/keamanan/backup/WA mati) dan laporan selesai teknisi
  tembus jam tenang.
- Saklar Soundbox Kasir mati = pembayaran admin/kasir popup saja.
- NOC: skrip notifikasi hanya dimuat bila sesi admin/kasir login
  (`nocNotifyEnabled`). NOC publik/TV LAN tanpa login tidak memuatnya —
  nama+nominal pembayaran tidak bocor ke layar publik.

## 3. Matriks kanal per kategori

Keterangan: ● tampil/bunyi sesuai peran · ○ badge+riwayat senyap ·
— tidak · WA hanya daftar pilihan Imam (anti-banned), sisanya
Telegram+aplikasi saja.

| Kategori | Web | APK | NOC bersesi | Telegram | WA |
|---|---|---|---|---|---|
| Pembayaran lunas / masuk | ● popup+bunyi nama+nominal (admin/kasir/seller/kolektor sesuai hak) + ucapan soundbox admin/kasir | ● popup+bunyi per peran + soundbox aplikasi | ● sama web admin/kasir | ● | ● admin + pelanggan (kecuali voucher seller ke admin: Telegram+aplikasi saja, WA pembeli tetap) |
| Pembayaran gagal / bukti bayar menunggu verifikasi | ● popup+bunyi admin/kasir | ● | ● | ● | ● admin |
| Penjualan voucher seller | ● admin popup+bunyi; seller miliknya | ● | ● | ● | — ke admin; ● pembeli |
| Top-up / saldo / setoran kolektor | ● per peran pemilik | ● | ● admin/kasir | ● | ● pembayaran/top-up |
| Tagihan / BC / isolir / buka blokir | ○ admin badge; kasir ● | ○/● sama web | ○ | ● | ● pelanggan (BC tgl 28, isolir, balas BUKA) |
| Gangguan / darurat jaringan (router/OLT/ONT/AP offline-pulih) | ● kritis popup+bunyi admin/teknisi | ● kritis | ● + Cindy + alarm Audio bila dinyalakan | ● | — (Telegram+aplikasi saja) |
| Keamanan (brute-force, login gagal) | ● kritis admin + sirine soundbox | ● kritis admin | ● | ● | ● darurat pilihan Imam |
| Backup gagal / WA mati | ● kritis admin | ● kritis admin | ● | ● | — |
| Tiket baru / ditugaskan / status / chat | ● teknisi pemilik/pool (popup; bunyi hanya kritis/selesai/report) + admin badge | ● sama | ○ admin | ● | ● teknisi/pelanggan sesuai tiket |
| Laporan selesai teknisi | ● popup+bunyi tembus jam tenang | ● | ● | ● | ● admin+pelanggan |
| Tiket >1 hari | ● | ● | ○ | ● | ● 1x/hari |
| Absen masuk/pulang | ● pemilik + admin badge; NOC Cindy membacakan | ● | ● Cindy | ● | ● admin + pegawai |
| Briefing pagi 07.30 / sore 17.00 | ● popup per peran; bunyi briefing admin segar; teknisi/seller senyap | ● sama | ● | ● | ● per peran (teknisi tanpa nominal) |
| Report ringkasan 1 jam | ● popup+bunyi slot segar 07.00–20.00 admin/teknisi pemilik | ● sama | ● | ● | — |
| Laporan harian teknisi | ● pemilik + admin | ● | ○ | ● | ● |
| Pendaftaran pelanggan baru | ○ admin badge; teknisi ● | ● | ○ | ● | ● admin |
| Stok kritis / laporan stok verifikasi / serah terima stok | ○ admin badge; teknisi serah terima ● | ● | ○ | ● | ● darurat pilihan Imam |
| E-wallet belum cocok menumpuk | ○ admin badge | ○ | ○ | ● | ● ringkasan harian |
| Monitoring teknisi (GPS/baterai) | ○ admin badge | ○ | ○ | ● | — |
| Ulang tahun pelanggan | — | — | — | ● | ● 07.00 anti-dobel, tanpa promo |
| OTP / balasan bot / kirim manual | — | — | — | — | ● (dijaga anti-spam) |
| Sistem / tak dikenal | ○ admin saja (gagal tertutup) | ○ admin | ○ | ● | — |

## 4. Bunyi per peran (web = APK, kecuali pembayaran admin web)

| Peran | Popup | Bunyi |
|---|---|---|
| Admin | Kritis, pembayaran, briefing/report segar, laporan selesai; info lain badge+riwayat | Kritis, pembayaran lunas (bel+ucapan nama/nominal), briefing/report segar, laporan selesai |
| Teknisi | Tugas/tiket/absen/darurat/gangguan/briefing+report miliknya, TANPA nominal | Jam kerja 07.00-21.00 tugas/tiket/absen/briefing miliknya WAJIB bunyi (saklar suara teknisi dicabut, Imam 31 Des 2026); kritis + laporan selesai tembus jam tenang; tiket ditugaskan belum dikerjakan ditegur popup+WA tiap 1 jam jam kerja, admin dikabari lewat 2 jam |
| Kasir | Pembayaran/tagihan/setoran/top-up/absen miliknya | Pembayaran (bel+ucapan soundbox) |
| Seller | Voucher/saldo/top-up/stok/briefing miliknya saja | Penjualan voucher + pembayaran miliknya; briefing senyap |
| Kolektor | Setoran/pembayaran/absen miliknya saja | Setoran/pembayaran miliknya |

## 5. Batas jujur

- Browser mewajibkan gestur pengguna untuk suara pertama di tiap muatan
  halaman; tidak ada cara sah melewatinya. Tombol Aktifkan Suara +
  klik pertama di mana pun adalah jalannya.
- TV NOC tanpa login admin/kasir tidak membunyikan pembayaran
  (keamanan nominal). Login admin di NOC atau buka NOC dari panel
  admin agar bunyi.
- APK tidak diubah pada perbaikan ini; matriks APK tetap seperti semula.
