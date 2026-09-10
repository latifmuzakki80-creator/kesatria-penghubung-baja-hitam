# Changelog

## 4.0.0-beta.1 — Ruang kerja, Telegram, dan self-improvement

### Ditambahkan
- UI baja hitam/emas dengan navigasi roleplay, penyedia, pekerjaan, koneksi, persetujuan, dan review patch.
- Runtime bridge untuk profil model per peran, job persisten, monitor jawaban, dan outbox notifikasi.
- Self-improvement dengan allowlist file, tes Docker terisolasi, persetujuan hash patch, backup di luar extension, dan rollback.
- Dokumentasi setup/migrasi, matriks QA, tes portabel, serta workflow CI Node 22/24.

### Diperbaiki
- Event approval tidak lagi tertahan oleh aksi yang sedang menunggu persetujuan; seluruh event batch diproses dan diakui.
- Timeout/cancel dan izin yang dicabut tidak dapat dihidupkan kembali oleh approval terlambat; target chat diperiksa ulang.
- Reconnect 404 mendaftarkan session kembali. Hasil tersimpan mencegah replay aksi hanya karena respons jaringan hilang.
- Token default acak, CORS origin eksplisit, body terbatas, redirect ditolak, dan identitas bridge diperiksa sebelum pindah jalur.
- Takeover membaca percakapan terbaru, mempertahankan draf user, menolak slash command, serta menunggu putaran generation native selesai.
- Telegram memeriksa private chat dan identitas pengguna, membatasi pairing, menampilkan payload panjang lengkap, dan memisahkan kontrol dari generation job.

### Migrasi dan batas beta
- Perbarui bridge dan extension bersama: protocol sekarang kesatria/4. Pairing lama perlu diulang.
- Teks Telegram biasa menjadi pertanyaan asisten; gunakan /send atau /takeover untuk menulis chat.
- Izin aksi berlaku untuk sumber lokal dan bridge. Profil lama dipindahkan ke host bridge setelah konfirmasi.
- Hermes/Vertex, streaming bot, ACL per session, dan resume job otomatis belum tersedia.
- Uji visual dan integrasi SillyTavern/Telegram/provider/Cloudflare/Docker nyata masih wajib sebelum rilis; lihat ROADMAP.md.


## v3.6.0 — Fase 5.6: Tunnel dari Bot + UI Refresh

### Added
- **Tunnel Cloudflare dari bot**: perintah `/tunnel` + tombol menu "?? Tunnel Cloudflare" — bridge spawn cloudflared portable (ridge/tools/), URL *.trycloudflare.com otomatis terdeteksi, tombol Nyalakan/Matikan/Refresh inline. Tidak perlu bikin URL manual lagi.
- Endpoint bridge: POST /tunnel/start, GET /tunnel/status, POST /tunnel/stop + event 	unnel:started.
- Extension: tombol "?? Ambil URL Tunnel" di tab Connection — ambil URL tunnel aktif dari bridge, isi otomatis ke field Bridge URL Remote, langsung tersimpan.
- **UI refresh layer (v3.6.0)**: palet baja hitam baru (aksen emas hangat), header gradien + teks emas, kartu terangkat saat hover, connection pill berdenyut saat connected, launcher glow, scrollbar emas, focus ring input. Honor Reduce motion.

### Fixed
- Paired chat ID bot kini persist di ridge/config.json (dari 5.5).
## v3.5.0 — Fase 5.5: Jalur Ganda + Bot Telegram Interaktif

### Added
- **Jalur ganda bridge**: extension dukung `bridgeUrlLocal` (utama, langsung `127.0.0.1:8787`) + `bridgeUrlRemote` (cadangan Cloudflare tunnel untuk antar perangkat) + legacy `bridgeUrl`. Failover otomatis hanya saat kegagalan jaringan; endpoint aktif tampil sebagai chip di dashboard.
- `BridgeClient.notify()` — push notifikasi chat dari extension ke bridge (fire-and-forget).
- Endpoint `POST /notify` di bridge + event `session:connected`; `/health` kini laporkan liveness extension (`sessionSummary`: registered/active/lastPollAge).
- **Bot Telegram interaktif**: menu inline (Status, Cek Koneksi, Kirim Pesan, Baca Chat, Approvals, Bantuan), `/check` diagnosa koneksi (bot layak dipakai atau belum), `/chat` baca 6 pesan terakhir, teks bebas dari chat paired otomatis dikirim **sebagai user** ke SillyTavern lalu bot edit pesan status jadi laporan "proses berhasil" + jawaban karakter.
- Notifikasi Telegram: approval baru, extension connect, dan `char_reply` (model selesai menjawab pesan user di SillyTavern).
- Paired chat ID persist di `bridge/config.json` — bot restart tidak perlu pairing ulang.
- Migration otomatis: legacy `bridgeUrl` pindah ke slot lokal/remote sesuai bentuk URL.

### Changed
- Reconnect poll sukses kini auto re-register session ke bridge.
- UI Connection: dua field URL baru + chip jalur aktif (🏠 lokal / ☁️ remote).

## v3.4.0-alpha — Fase 5: Jembatan Hermes + Telegram (Satpam Remote)

### Added
- `bridge/server.js` — bridge server zero-dependency: long-poll event queue untuk extension, endpoint approval (`/approval/request|list|decide|sync`), remote action (`/action` wait/async), pairing (`/pair/code`)
- `bridge/telegram-bot.js` — satpam remote via Telegram: pairing `/start <KODE>`, notif approval dengan tombol inline Approve/Reject, `/status`, `/list`
- `bridge/start.js` — launcher + CLI: `--status`, `--list`, `--approve/--reject <id>`, `--action <id> [--payload ...] [--wait]`, `--pair`
- Extension: forward permission request ke bridge, handle event `approval_decision` dari poll, sync keputusan dashboard → bridge, tombol Generate kode pairing di tab settings
- Dashboard field "Telegram Pairing Code"
- `bridge/config.example.json` (config asli gitignored), `.gitignore` untuk `bridge/config.json`

### Test
- 10/10 E2E bridge pass (`tests/fase5-e2e.test.js`): health, register, approval push/list/decide, double-decide ditolak, decision event ke extension, action round-trip wait, pair code
- 47/47 regresi fase 4 tetap pass

## v3.3.0-alpha — Fase 4: Permission Request Queue (Satpam Lokal)

### Added
- `PermissionQueue` — antrian approval untuk aksi high-risk: request → approve/reject/expire
- Timeout approval 10 menit default (`approvalTimeoutMs` configurable), sweep tiap 15 detik
- `AuditLog` — audit trail persist dari semua request + keputusan (max 500 entri, masuk extension settings)
- `ActionRegistry.beforeExecute` hook — gate approval jalan sebelum eksekusi aksi
- Scope per aksi: `always-allow` (bypass) / `ask-every-time` (default) / `never` (block), persist di settings
- Tab "Approvals" — daftar request pending dengan tombol Approve/Reject, badge jumlah pending di sidebar
- Selector scope untuk semua aksi `risk:high` di tab approvals
- Audit trail view di tab approvals

### Covered actions (risk:high → butuh approval)
- `chat.send_as_character`, `chat.send_as_narrator`, `chat.reload`, `generation.regenerate`, `preset.apply`, `character.create`

### Test
- 47/47 integration test passed (`tests/fase4-integration.test.js`)

## v3.2.0-alpha — Fase 3: Aksi Takeover Chat

### Added
- `chat.send_as_character` — tulis langsung ke `chat[]` sebagai karakter aktif, group-aware via `characterName`
- `chat.send_as_narrator` — pesan system/narrator (`is_system=true`)
- Verifikasi render dua lapis: chat array + DOM (`#chat .mes.last_mes .mes_text`)
- `lorebook.read` — baca lorebook aktif (chat, karakter, global) via `/api/worldinfo/get`
- `lorebook.search` — cari keyword di semua lorebook aktif
- `preset.read` — baca sampler settings + model aktif (chat completion & text completion)
- `preset.apply` — patch sampler whitelisted (temperature, top_p, top_k, max_tokens, penalties)
- `group.info` — member group chat (nama, avatar, muted, generation mode)
- `chat_metadata.read` — author's note, chat lorebook, metadata keys
- `character.create` — buat character card via `/api/characters/create`, scope `character.write` (default OFF)
- Toggle permission baru "Create characters" di settings
- Anti-loop: 1 run takeover = 1 pesan, lalu berhenti

### Changed
- Runner.takeover pakai adapter methods + verifyMessage dua lapis (bukan cek array saja)
- Schema settings v4 (migrate otomatis, `character.write` default false)
- Version bump 3.1.0 → 3.2.0

## v3.0.3
- Consolidated release of the v3.0.2 mobile-dialog-fix.
- Use a native `<dialog>` so the app opens above SillyTavern popups on mobile.
- Add a native mobile launcher beside the SillyTavern composer.
- Rebuild desktop, tablet, and mobile layout rules.
- Keep command sheets, result panels, and toasts inside the dialog top layer.
- Harden pointer/touch activation for the Open button.

## v3.0.2
- Use a native `<dialog>` so the app opens above SillyTavern popups on mobile.
- Add a native mobile launcher beside the SillyTavern composer.
- Rebuild desktop, tablet, and mobile layout rules.
- Keep command sheets, result panels, and toasts inside the dialog top layer.
- Harden pointer/touch activation for the Open button.

## v3.0.2
- Fix SillyTavern mobile portal mounting by attaching the UI under `<html>` instead of the fixed/clipped `<body>`.
- Force the launcher and modal above mobile drawers.
- Add pointer, touch, and click capture for the Open control.
- Re-mount the extension entry when SillyTavern rebuilds mobile drawer content.
- Export an idempotent `activate()` function while preserving automatic SillyTavern startup.

## v3.0.2
- Fix SillyTavern mobile compatibility for the Open button.
- Re-mount the command center UI when SillyTavern re-renders panels.
- Force the floating launcher to stay visible above mobile UI layers.
- Add direct click/touch handlers for the extension entry and launcher.

# Changelog

## 3.0.2

### Added

- Local-first command execution inside SillyTavern
- Action Registry and serialized Action Queue
- Queue cancellation, timeout, history, and result inspection
- Local, Hybrid, and Bridge operating modes
- Remote permission scopes
- Optional Bearer authentication token
- Bridge capability registration using protocol `kesatria/3`
- Remote request deduplication
- Exponential reconnect backoff
- Floating responsive Command Center UI
- Draggable launcher with persisted position
- Searchable command palette and `Ctrl/Command + K` shortcut
- Activity audit trail
- Reduced-motion setting
- New actions for status, last response, save, reload, continue, regenerate, and stop

### Changed

- UI-originated commands no longer submit to `/submit` and wait to be polled back
- Bridge polling is now sequential, abortable, timeout-aware, and backoff-enabled
- Remote generic actions are rejected unless explicitly registered
- Session IDs use `crypto.randomUUID()` when available
- Code is split into core and adapter modules

### Compatibility

Legacy remote action names remain mapped to the v3 registry:
`send_message`, `get_chat_history`, `get_character_info`, `get_chat_list`, and `generate`.

