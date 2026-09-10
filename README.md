# ⚔️ Kesatria Penghubung Baja Hitam

Ruang kerja SillyTavern untuk kendali roleplay, bridge lokal/LAN/global, penyedia model per tugas, Telegram, dan usulan perbaikan kode.

**Versi 4.0.0-beta.1 — untuk pengujian dan review.** Pengujian otomatis tersedia; validasi pada instalasi SillyTavern, browser seluler, Telegram, penyedia, Cloudflare, dan Docker nyata masih menjadi syarat rilis. Lihat [ROADMAP](ROADMAP.md) dan [panduan QA](docs/QA-v4.md).

## Yang berubah

- Tampilan baja hitam dan emas, navigasi ruang kerja, kartu penyedia, progres pekerjaan, dan tampilan perubahan kode.
- URL lokal, IP LAN, dan URL global menggunakan transport yang sama, dengan token dan pemeriksaan identitas bridge saat pindah jalur.
- Model pengendali user, asisten/pelapor Telegram, dan self-improvement dipilih terpisah. Karakter tetap memakai konfigurasi SillyTavern.
- Takeover menunggu pesan user baru, balasan karakter baru, dan selesainya generation native. Laporan model dibuat setelah hasil terverifikasi.
- Telegram hanya menerima kontrol dari identitas pengguna yang dipasangkan melalui percakapan privat.
- Self-improvement mengusulkan maksimal lima file, menguji salinan dalam Docker, lalu menunggu persetujuan untuk patch yang sama. Backup dibuat sebelum Apply.
- Approval tidak menghalangi penerimaan event lain. Timeout, pembatalan, pencabutan izin, dan pergantian chat diperiksa sebelum eksekusi.

## Memulai beta

Gunakan Node.js 22 atau lebih baru. Bridge tidak membutuhkan paket npm eksternal.

Jika cabang beta sudah diterbitkan ke remote, jalankan pada repository extension yang digunakan SillyTavern (untuk paket patch lokal, ikuti PETUNJUK.md di dalam paket):

```bash
git fetch origin
git switch work/v4-command-center
```

Cadangkan chat dan pengaturan sebelum menguji migrasi. Jika repository memiliki perubahan lokal, simpan perubahan tersebut sebelum berganti cabang. Setelah pembaruan, muat ulang halaman SillyTavern.

Jalankan bridge dari folder repository:

```bash
node bridge/start.js
```

Launcher membuat `bridge/config.json` jika diperlukan, menyimpan token acak dan `bridgeId` yang tetap. Masukkan token itu di **Kesatria → Koneksi**, isi URL lokal `http://127.0.0.1:8787`, pilih **Hybrid**, simpan, lalu hubungkan. Jangan mengganti `bridgeId` saat hanya mengganti URL.

Konfigurasi opsional dapat dimulai dari [bridge/config.example.json](bridge/config.example.json). Isi `telegram.botToken` untuk mengaktifkan bot. Origin browser SillyTavern harus cocok dengan `allowedOrigins`, termasuk protokol dan port. Config atau state yang rusak harus diperbaiki; launcher/worker tidak menghapusnya diam-diam.

Variabel lingkungan: `KESATRIA_HOST`, `KESATRIA_PORT`, `KESATRIA_TOKEN`, `TELEGRAM_BOT_TOKEN`, dan `CLOUDFLARED_PATH`. Pengaturan `projectRoot` dan `backupDir` pada config mengarahkan worker perbaikan; default-nya repository extension dan folder `kesatria-backups` di sebelahnya. Backup harus berada di luar extension.

## Lokal, LAN, dan URL global

| Penggunaan | URL bridge di browser | Konfigurasi host |
|---|---|---|
| Browser dan bridge di komputer yang sama | `http://127.0.0.1:8787` | Default `127.0.0.1` |
| Browser ponsel ke komputer di Wi-Fi yang sama | `http://IP-LAN-KOMPUTER:8787` | `host: "0.0.0.0"`, firewall mengizinkan LAN |
| Browser dari jaringan lain | URL HTTPS tunnel milik bridge yang sama | Jalankan Cloudflare Quick Tunnel |

`localhost` selalu menunjuk perangkat yang membuka browser. Halaman SillyTavern HTTPS dapat menolak bridge HTTP sebagai mixed content; gunakan URL HTTPS pada situasi tersebut.

Endpoint aktif dicoba dahulu, lalu lokal, remote, dan URL legacy. Failover hanya dilakukan untuk kegagalan jaringan. Permintaan yang memiliki efek samping dan belum memiliki jaminan replay, termasuk tes provider, tidak diulang otomatis setelah hasil pengiriman menjadi tidak pasti. HTTP 401/403 tidak dialihkan ke endpoint lain. `bridgeId` mencegah kekeliruan memasang dua bridge berbeda; ini bukan pengganti TLS atau autentikasi. Jika berpindah ke bridge yang benar-benar berbeda, atur ulang URL/token dan reload halaman.

Untuk membuat URL global, instal `cloudflared` dari [dokumentasi resmi Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), letakkan pada PATH atau `bridge/tools/`, atau isi `CLOUDFLARED_PATH`. Pilih **Buat URL Cloudflare** di Koneksi atau **URL Global → Buat URL** di bot. Token bridge minimal 24 karakter wajib ada. Tombol **Ambil URL Tunnel** mengisi URL remote; **Matikan** menghentikan tunnel. URL Quick Tunnel bersifat sementara.

Bot memakai koneksi keluar ke Telegram, sehingga menerima perintah bot tidak membutuhkan URL global. Browser SillyTavern harus tetap terbuka, aktif polling, dan memilih chat yang dituju. Bridge tidak dapat mengeksekusi chat pada tab yang ditutup atau ditangguhkan browser.

## Memilih penyedia dan cara kerjanya

Buka **Penyedia**, buat profil, lalu tekan **Tes respons**. Tes benar-benar meminta jawaban singkat dan dapat memakai kuota API. Tentukan ID model yang tersedia pada penyedia; kompatibilitas API dan model harus diuji pada profil tersebut.

| Peran | Pekerjaan model | Dampak pada chat |
|---|---|---|
| Pengendali roleplay | Membaca maksimal 20 pesan terbaru dan instruksi, lalu menulis giliran user | Pesan dikirim melalui aksi `chat.send_as_user` yang berizin |
| Asisten Telegram | Menjawab pertanyaan bot atau merangkum hasil roleplay terverifikasi | Tidak menjalankan tool dari teks model |
| Self-improvement | Memilih file relevan lalu mengusulkan isi penggantinya | Tidak mengubah kode sebelum Apply manusia |
| Karakter | Menjawab user melalui generation native SillyTavern | Mengikuti model/preset SillyTavern sendiri |

Adapter yang tersedia: **OpenAI-compatible** (`baseUrl` berakhir misalnya `/v1`), **Gemini melalui Google AI Studio**, dan **preset aktif SillyTavern** melalui quiet generation. Vertex, Hermes sebagai penyedia, streaming jawaban bot, dan pengaturan reasoning khusus vendor belum tersedia.

Profil API langsung menyimpan key di `bridge/data/providers.json`, bukan mengirimkannya kembali ke dashboard atau Telegram. File memakai izin terbatas pada sistem yang mendukungnya, tetapi key tetap berupa data plaintext pada host: lindungi akses host dan backup. Key kosong saat edit mempertahankan key lama. Saat jenis/host penyedia berubah, masukkan key baru atau buat profil terpisah. Untuk menghapus key sepenuhnya, hapus dan buat ulang profil tanpa key.

Tombol **Pindahkan profil versi lama** meminta konfirmasi pemindahan key ke bridge terhubung. Profil yang berhasil dipindahkan dihapus dari settings lama; profil Hermes tidak dimigrasikan. Setelahnya, pilih kembali peran model. Tidak ada fallback model berbayar secara diam-diam.

Batas token dan timeout profil berlaku pada API langsung. Adapter SillyTavern mengikuti preset aktif untuk batas output; timeout tetap membatasi aksi. Provider SillyTavern memerlukan session aktif dan izin `generation.run`. Jangan menjalankan prompt privat bersamaan dengan generation manual.

## Roleplay dan pekerjaan

1. Pilih chat, kosongkan draf composer, dan aktifkan bridge dalam mode Hybrid atau Bridge.
2. Pilih **Model mengambil alih user**, **Kirim teks saya sebagai user**, atau **Tanya asisten Telegram**.
3. Isi instruksi. Takeover pada dashboard dibatasi 1–5 giliran; tiap giliran menunggu balasan karakter selesai. Telegram `/takeover` menjalankan satu giliran.
4. Pantau tahapan, balasan, dan laporan pada **Pekerjaan**. **Hentikan** mengirim pembatalan tanpa menunggu model selesai.

Slash command tidak dikirim melalui pesan takeover. Draf yang sudah ada tidak ditimpa. Pergantian chat, generation stop, timeout, atau balasan yang tidak terverifikasi menjadi kegagalan/pembatalan, bukan laporan sukses. Pembatalan tidak menghapus pesan yang terlanjur dikirim.

Satu session hanya menjalankan satu job pada satu waktu. Reconnect mengulang pengiriman event/hasil yang belum diakui, dengan ID permintaan yang sama. Hasil terakhir disimpan agar aksi tidak diulang hanya karena respons jaringan hilang. Ini bukan jaminan exactly-once lintas kerusakan host atau kehilangan seluruh state. Setelah restart, pekerjaan yang belum selesai ditandai terputus dan tidak dilanjutkan otomatis; periksa chat sebelum memulai ulang.

Jika model pelapor gagal setelah karakter selesai, status menyertakan laporan faktual dan kegagalan ringkasan. Roleplay tidak diulang untuk memperbaiki notifikasi. Outbox Telegram mencoba ulang pengiriman; gangguan setelah Telegram menerima pesan tetapi sebelum konfirmasi dapat menghasilkan notifikasi ganda.

## Telegram

Buat kode pairing pada Koneksi, lalu kirim `/start KODE` ke bot dalam chat privat. Kode sekali pakai berlaku 10 menit; identitas pengguna disimpan bersama session. Pairing lama yang hanya menyimpan chat ID perlu diulang.

| Perintah/menu | Fungsi |
|---|---|
| `/menu`, `/help` | Navigasi dan bantuan |
| `/status`, `/check` | Kesehatan bridge, bot, dan session terpilih |
| `/session` | Memilih session aktif dengan tombol yang memiliki masa berlaku |
| Teks biasa | Bertanya kepada asisten model |
| `/send pesan` | Mengirim teks sebagai user dan menunggu karakter |
| `/takeover instruksi` | Model menulis satu giliran sebagai user |
| `/jobs`, `/stop` | Melihat pekerjaan atau mengirim pembatalan |
| `/tunnel` | Membuat, memeriksa, dan menghentikan URL global |
| `/providers` | Memilih profil tersimpan untuk setiap peran |
| `/list` | Meninjau persetujuan session terpilih |
| `/improve tujuan`, `/improvements` | Memulai dan meninjau usulan perbaikan, tes, Apply, rollback |
| `/unpair` | Mencabut akses diri dan mengirim pembatalan pekerjaan milik pengguna tersebut |

Pengguna paired merupakan operator tepercaya: dapat memilih session, peran model, tunnel, dan memutus proposal yang tersedia. Ini belum merupakan model multi-tenant dengan ACL per session. Pembatasan private chat, kecocokan `from.id`, session pada callback, dan masa berlaku approval tetap berlaku. Jangan bagikan kode pairing atau token bridge kepada pihak yang tidak boleh mengendalikan instalasi.

Notifikasi job dikirim ke pengguna paired pada session yang sama. Job yang dimulai dari Telegram hanya dilaporkan ke pemulainya. Self-improvement juga memberi notifikasi saat review siap, tes gagal, atau analisis gagal. Output model diperlakukan sebagai teks; markup tidak dieksekusi.

## Izin aksi

Mode **Lokal** menolak aksi masuk bridge. Mode **Bridge** menolak aksi lokal. **Hybrid** menyediakan keduanya. Toggle izin aksi sekarang berlaku pada kedua sumber, termasuk job Telegram. Aksi berisiko seperti menulis sebagai karakter/narator, membuat karakter, menerapkan preset, regenerate, dan reload meminta persetujuan kecuali pengguna memilih `always-allow`; `never` menolaknya.

Batas approval adalah nilai paling awal antara timeout aksi dan timeout izin. Keputusan setelah timeout/cancel tidak menghidupkan aksi kembali. Izin dan target chat diperiksa ulang setelah menunggu. Payload lengkap tersedia di dashboard; payload Telegram yang panjang dibuka sebagai dokumen sebelum tombol persetujuan ditampilkan. Stop diproses di luar antrean aksi yang sedang menunggu persetujuan.

## Self-improvement

Worker memerlukan checkout Git pada host bridge. Tujuan dan isi file terpilih dikirim ke penyedia self-improvement yang kamu pilih. Maksimal lima file yang sudah dilacak Git dapat diusulkan: JavaScript di `src/` dan `bridge/runtime/`, HTML di `html/`, serta `index.js` dan `style.css`. Config, data percakapan, key, test runner, dan bootstrap bridge tidak termasuk file yang boleh dipilih. File baru belum didukung.

Siapkan image pengujian satu kali dari Dockerfile yang ditinjau:

```bash
docker build -f bridge/Dockerfile.test -t kesatria-test:node22 .
```

Alurnya: **tujuan → inspeksi file → proposal → syntax check → tes sandbox → review diff → Apply → verifikasi hash file**. Maksimal dua panggilan model digunakan untuk proposal; tidak ada loop perbaikan tanpa batas.

Tes berjalan tanpa jaringan, tanpa key produksi, sebagai pengguna non-root, dengan filesystem read-only dan batas sumber daya. Image tidak diunduh otomatis saat menguji proposal. Jika Docker/image belum siap atau tes gagal, proposal diblokir dan Apply tidak tersedia. Cancel/timeout menghentikan container bernama khusus pekerjaan itu.

Review seluruh perubahan dan hasil tes. Tes yang lulus tidak membuktikan bahwa kode model aman atau bahwa UI berfungsi. Apply memerlukan patch hash yang tepat, sumber yang belum berubah, tes lulus, masa berlaku satu jam, dan tidak ada job roleplay aktif. Backup disimpan di luar extension sebelum penulisan. Kegagalan penulisan/verifikasi memulihkan isi sebelumnya. Penulisan beberapa file tidak merupakan transaksi filesystem tunggal; setelah host mati di tengah Apply, status menjadi terputus dan backup tetap dapat diperiksa.

Rollback menolak menimpa perubahan lain yang dibuat sesudah Apply. Muat ulang SillyTavern untuk perubahan browser dan restart bridge untuk perubahan modul runtime; worker tidak melakukan restart otomatis. Pengujian perilaku setelah reload tetap perlu dilakukan. Instalasi tanpa repository Git belum mendukung alur self-improvement.

## Pengembangan dan verifikasi

```bash
npm run check
npm test
npm run test:legacy
npm run test:bridge
```

Pengujian memakai HTTP loopback dan data sementara. Model dan Telegram dimock; tidak ada pesan atau panggilan model produksi. Tes Apply/rollback menggunakan sumber fixture dan pengujian sandbox yang diinjeksi, sehingga bukan bukti image Docker nyata telah berhasil dijalankan.

`npm run preview` menyediakan fixture UI pada `http://127.0.0.1:8091` dan tampilan 360 px pada `/mobile`. Ini alat QA manual dengan chat/model sintetis, bukan instalasi SillyTavern. Jangan gunakan fixture sebagai server produksi. Lihat [docs/QA-v4.md](docs/QA-v4.md) untuk pemeriksaan pada instalasi nyata.

CLI tetap tersedia: `node bridge/start.js --help`, `--status`, `--list --all`, `--pair --session ID`, `--approve ID`, `--reject ID`, serta `--action system.status --session ID --wait --wait-timeout 5000`. Protocol bridge sekarang `kesatria/4`; perbarui extension dan bridge bersama.
