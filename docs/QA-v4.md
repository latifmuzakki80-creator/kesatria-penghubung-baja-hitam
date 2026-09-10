# QA penerimaan Kesatria v4 beta

Catat commit, versi SillyTavern, Node, OS, browser, perangkat, mode streaming, dan profil/model yang dipakai. Gunakan instalasi/chat uji dan akun Telegram milik penguji. Jangan memasukkan token, key, atau isi chat pribadi ke laporan publik.

## Bukti otomatis saat pengerjaan

- Syntax seluruh JavaScript diperiksa sesuai batas package ESM/CommonJS.
- Tes v4 meliputi HTTP auth/origin, expiry/cancel, pencabutan izin, poll paralel, ack/deduplikasi, failover, monitor/native group promise, profil/key, job/report, Telegram privat/outbox, dan proposal/backup/rollback fixture.
- Tes regresi fase 4: 47 pemeriksaan; tes HTTP fase 5: 10 pemeriksaan pada server sementara yang dibuat otomatis.
- Tidak ada panggilan provider produksi atau pengiriman Telegram nyata.
- Test runner Docker nyata belum dijalankan. Browser pengujian menolak navigasi ke fixture lokal; belum ada screenshot atau verifikasi visual.

## Matriks uji manual

| Area | Skenario | Hasil yang diharapkan | Bukti/hasil |
|---|---|---|---|
| Migrasi | Perbarui extension dan bridge dari PR #1; reload | Pengaturan kompatibel; token terisi; pairing lama diminta ulang; profil dipindahkan setelah konfirmasi | Belum diuji |
| UI | Buka seluruh halaman pada desktop dan 360 px | Input/tombol terbaca, fokus jelas, tidak ada area kontrol yang terpotong, dialog dapat ditutup | Belum diuji |
| Lokal/LAN | PC lokal dan ponsel pada LAN; origin benar/salah | Jalur benar terhubung; origin/token salah ditolak; status session berdasarkan heartbeat | Belum diuji |
| HTTPS | SillyTavern HTTPS dengan bridge HTTP lalu HTTPS | Mixed content dijelaskan; jalur HTTPS dapat dihubungkan | Belum diuji |
| Tunnel | Buat dari bot/UI, ambil URL, gunakan dari jaringan lain, hentikan | URL diterima peminta; token tetap wajib; status offline/error terlihat saat tunnel berhenti | Belum diuji |
| Failover | Putuskan jalur lokal di tengah job; URL alternatif bridge sama dan berbeda | Aksi tidak dikirim ulang sebagai job baru; bridge berbeda ditolak sebelum token dikirim | Belum diuji |
| Mode/izin | Lokal/Hybrid/Bridge; matikan chat.write atau generation.run | Aksi yang dilarang gagal; pengubahan izin saat approval pending tetap dihormati | Belum diuji |
| Approval | High-risk, payload panjang, approve/reject/expire; stop saat pending | Payload dapat ditinjau lengkap; keputusan terlambat tidak menjalankan aksi; stop tetap diterima | Belum diuji |
| Takeover | Single chat, streaming/non-streaming, draf composer terisi | User terkirim sekali; draf tidak ditimpa; laporan hanya setelah jawaban selesai | Belum diuji |
| Grup | Dua karakter menjawab dengan jeda; auto-continue | Putaran takeover menunggu promise native; semua balasan baru tercatat sebelum laporan | Belum diuji |
| Gangguan RP | Stop, ganti chat, timeout, provider error | Gagal/dibatalkan, tidak membaca jawaban lama sebagai sukses, tidak replay side effect | Belum diuji |
| Pelapor | Provider laporan gagal setelah karakter selesai | Fakta selesai tetap ada; kegagalan ringkasan terlihat; roleplay tidak diulang | Belum diuji |
| Telegram | Dua akun, grup, salah identitas, session berbeda, /unpair | Hanya paired private identity berwenang; callback sesuai session; revoke membatalkan pekerjaan pemilik | Belum diuji |
| Provider | OpenAI-compatible, Gemini AI Studio, SillyTavern; key salah/timeout | Tes meminta respons nyata; key tidak muncul pada respons API/log; kegagalan jujur | Belum diuji |
| Restart | Restart bridge/browser ketika job berjalan | Job terputus, tidak replay otomatis, review chat diperlukan | Belum diuji |
| Notifikasi | Jaringan Telegram putus kemudian pulih | Outbox retry tanpa mengulang job; kemungkinan duplikat pesan karena konfirmasi jaringan dicatat | Belum diuji |
| Sandbox | Build image, proposal valid dan gagal tes, lalu cancel | Network/key host tidak tersedia; tes gagal tidak membuka Apply; container cancel berhenti | Belum diuji |
| Patch | Ganti sumber setelah proposal; hash salah; proposal lewat satu jam | Apply ditolak tanpa menimpa perubahan lain | Belum diuji |
| Pemulihan | Apply patch kecil; reload/restart; rollback; ubah kode setelah Apply | Backup ada; fungsi benar setelah reload; rollback tidak menimpa perubahan berikutnya | Belum diuji |

Fixture lokal dapat dijalankan dengan `npm run preview`, lalu membuka `http://127.0.0.1:8091` dan `/mobile` pada browser penguji. Fixture hanya membantu menguji UI; tetap jalankan matriks di atas pada SillyTavern nyata sebelum menandai rilis siap.
