# Roadmap Kesatria v4

Status: **4.0.0-beta.1, implementasi untuk review**. Checklist implementasi tidak menyatakan sebuah fitur sudah lulus pengujian pada perangkat/provider nyata. Cabang ini melanjutkan PR #1; kode legacy provider/runner dipertahankan untuk kompatibilitas, sedangkan UI baru memakai runtime bridge v4.

## Implementasi beta

- [x] Perbaikan event bridge: handler kontrol, batch event, ack/replay, deduplikasi, register ulang setelah session hilang.
- [x] Timeout/cancel membatalkan approval; izin dan target chat diperiksa ulang sebelum aksi berjalan.
- [x] Token default acak, origin allowlist, batas body, dan syarat token sebelum tunnel publik.
- [x] URL lokal/LAN/remote dengan pemeriksaan identitas bridge sebelum mengirim token ke jalur alternatif.
- [x] UI ruang kerja, navigasi mobile, kartu penyedia, pekerjaan, persetujuan, dan diff self-improvement.
- [x] Profil OpenAI-compatible, Gemini AI Studio, dan SillyTavern; tes generation dan pemilihan peran pengendali/bot/perbaikan.
- [x] Migrasi profil lama melalui konfirmasi pengguna; key hanya dikembalikan sebagai indikator tersimpan.
- [x] Job takeover/send/assistant, riwayat tahapan, batas giliran, penghentian, dan penandaan terputus setelah restart.
- [x] Monitor pesan user baru + balasan karakter baru + lifecycle native, menunggu promise generation untuk putaran grup takeover.
- [x] Bot privat dengan identitas pengguna, pairing sekali pakai, pemilihan session, status, pekerjaan, penyedia, persetujuan, dan pencabutan akses diri.
- [x] Pembuatan URL Cloudflare dari UI/bot; pemberitahuan kepada peminta ketika URL tersedia.
- [x] Laporan model setelah respons terverifikasi; outbox notifikasi job/perbaikan tanpa mengulang roleplay untuk retry notifikasi.
- [x] Worker proposal kode: allowlist path, batas ukuran, salinan terpisah, tes Docker, review, hash patch, backup, Apply, rollback.
- [x] Dokumentasi setup/migrasi, metadata versi, tes portabel, dan workflow CI Node 22/24.

## Syarat sebelum siap merge/rilis

- [ ] Workflow CI pada commit PR final lulus di GitHub.
- [ ] Instal/migrasi dari versi PR #1 pada SillyTavern yang benar-benar digunakan pengguna; catat versinya.
- [ ] Review visual semua halaman desktop dan 360 px, dialog/fokus/keyboard, reduced motion, dan composer. Browser lingkungan pengerjaan memblokir halaman fixture lokal sehingga belum ada hasil visual.
- [ ] Uji local/LAN/HTTPS/tunnel, URL kedaluwarsa, auth salah, reload, koneksi terputus, serta browser ditangguhkan pada perangkat nyata.
- [ ] Uji roleplay streaming/non-streaming dan grup nyata; cancel, ganti chat, generation error, auto-continue, dan perintah berulang.
- [ ] Uji bot Telegram privat dengan dua akun/session; approval panjang, pairing ulang, revoke, notifikasi retry, dan tombol tetap responsif saat model berjalan.
- [ ] Uji minimal satu profil nyata dari setiap adapter yang akan dinyatakan didukung.
- [ ] Build/jalankan image Docker nyata; buktikan isolasi, cancel container, backup/Apply/rollback dan pemulihan setelah restart pada instalasi uji.
- [ ] Uji runtime/UI setelah reload dari patch model yang disetujui. Tes hash file tidak menggantikan pengujian perilaku.

Panduan langkah dan kolom pencatatan: [docs/QA-v4.md](docs/QA-v4.md). Item di atas tetap terbuka sampai ada bukti hasil; mergeability GitHub saja belum berarti siap rilis.

## Sesudah fondasi beta terverifikasi

- [ ] Hermes sebagai penyedia model sungguhan; adapter stub lama tidak ditawarkan di UI baru.
- [ ] Vertex AI dan kontrol reasoning/effort khusus vendor, berdasarkan capability yang diuji.
- [ ] Chat asisten dengan history percakapan dan streaming; beta saat ini menjawab satu pertanyaan per job.
- [ ] ACL per session/pengguna dan daftar pencabutan akses operator pada dashboard; beta menggunakan operator paired tepercaya.
- [ ] Proposal file baru, pengujian yang lebih spesifik, dan mode proposal tanpa checkout Git.
- [ ] Migrasi data/pengaturan tambahan serta penghapusan modul UI/provider legacy setelah kompatibilitas teruji.
- [ ] Penjadwalan dan pemulihan job otomatis lintas restart, hanya dengan kebijakan replay yang jelas.

Setiap perubahan berikutnya harus menyertakan alasan, batas izin, hasil tes yang relevan, dan catatan migrasi. Jangan menandai jalur integrasi sebagai selesai hanya karena stub atau pemeriksaan struktur lulus.
