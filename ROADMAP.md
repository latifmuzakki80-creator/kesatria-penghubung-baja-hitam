# ROADMAP — Kesatria v4: Agent Bridge

> Branch: `v4-agent-bridge`
> Base: v3.0.3 (latifmuzakki144-beep)
> Owner: latifmuzakki80-creator

## Tujuan v4

Ubah Kesatria dari "bridge command center" menjadi **agen yang bisa mengambil alih chat SillyTavern** dengan:
- Dua antarmuka: (A) model bertindak di dalam chat SillyTavern, (B) dashboard Kesatria menampilkan progress berantai.
- Provider LLM preset (manual, tersimpan): SillyTavern sendiri, VansRouter, 9router, DeepSeek, Google, Hermes terminal.
- Sistem izin (permission request) dengan satpam ganda: approve di dashboard lokal ATAU lewat Hermes terminal / Telegram.
- Self-edit yang aman: model propose patch → tampil diff → manusia Apply → auto-backup.

## Prinsip arsitektur

1. **Step-event, bukan hardcode langkah.** Setiap tahap kerja emit event → dashboard render. Tambah langkah baru tidak perlu ubah UI.
2. **Model tidak pernah tulis langsung tanpa izin.** Semua aksi berisiko lewat permission queue.
3. **Backup dulu sebelum self-edit.** Snapshot di luar folder extension, restore manual selalu mungkin.
4. **Satu satpam, dua pintu.** Approval flow: extension → bridge → Hermes lokal → (opsional) Telegram. Telegram jadi remote control Hermes, bukan sistem terpisah.
5. **Approval timeout.** Request tanpa jawaban 10 menit = batal otomatis.
6. **Audit log wajib.** Semua request + keputusan tercatat.

---

## Fase 1 — Provider Preset System

Fondasi. Model bisa dipilih & disimpan.

- [ ] Schema `providers[]` di settings: `id, name, type (sillytavern|openai-compat|gemini|hermes-bridge), baseUrl, key, defaultModel, extra`
- [ ] Adapter `openai-compat` (satu kode, semua OpenAI-compatible endpoint: VansRouter, 9router, DeepSeek, OpenRouter, dll)
- [ ] Adapter `gemini` (Google AI Studio / Vertex)
- [ ] Adapter `sillytavern` (pakai `generateQuietPrompt`, ikut preset ST, effort disabled)
- [ ] Adapter `hermes-bridge` (delegasi ke Hermes terminal lewat bridge yang sudah ada)
- [ ] UI tab Settings → daftar provider, add/edit/delete, set default
- [ ] Field per-provider: model default, thinking effort (disable saat type=sillytavern), system prompt tambahan
- [ ] Test koneksi per provider (tombol "Test")

**File baru:**
- `src/core/providers/registry.js` — daftar provider tersimpan
- `src/adapters/providers/openai-compat.js`
- `src/adapters/providers/gemini.js`
- `src/adapters/providers/sillytavern.js`
- `src/adapters/providers/hermes-bridge.js`
- `html/providers-tab.html` (atau gabung settings.html)

## Fase 2 — Step Event System + Dashboard Progress

- [ ] `src/core/step-events.js` — emitter + listener, step punya: id, label, status (pending/active/done/error), detail bebas
- [ ] Run model: setiap run punya `runId`, langkah-langkah emit ke bus
- [ ] Dashboard tab baru "Runs" — list run, expand per run lihat langkah berantai
- [ ] Persist riwayat run terakhir (max 50) di state store

## Fase 3 — Aksi Takeover Chat

- [x] Aksi `chat.send_as_character` — tulis langsung ke `chat[]` sebagai karakter aktif + trigger save + re-render DOM
- [x] Aksi `chat.send_as_narrator` — sebagai system/narrator (is_system=true)
- [x] Aksi `chat.send_as_user` sudah ada, tambah **verifikasi render**: setelah kirim, baca ulang `chat.length` dan DOM last message, bandingkan, retry/log kalau gagal
- [x] Batas anti-loop: 1 run = 1 kirim pesan, berhenti. Lanjut manual atau run baru.
- [x] Aksi `lorebook.read` — baca world info aktif via `getContext()`
- [x] Aksi `lorebook.search <keyword>`
- [x] Aksi `preset.read` — baca sampler settings + instruct/preset aktif (temperature, top_p, top_k, max_tokens, dll)
- [x] Aksi `preset.apply` (butuh approval scope) — tulis/apply preset baru atau modifikasi yang aktif; model boleh usulkan preset sendiri saat butuh hasil khusus
- [x] Aksi `group.info` — baca daftar member group chat aktif (nama, avatar, siapa yang sedang "speaking"), bukan cuma `name2` tunggal
- [x] Group-aware send: `chat.send_as_character` terima param `characterName` untuk pilih member group mana yang bicara
- [x] Aksi `character.create` (butuh approval scope)
- [x] Aksi `chat_metadata.read` — author's note, depth prompts, chat lore

## Fase 4 — Permission Request Queue (Satpam Lokal)

- [x] Schema permission request: `id, actionId, reason, payload, diff (kalau self-edit), status (pending/approved/rejected/expired), createdAt, decidedAt, decidedBy`
- [x] Scope settings per aksi: `always-allow | ask-every-time | never`
- [x] UI tab "Approvals" — list request, tombol Approve/Reject, tampil diff kalau ada
- [x] Timeout 10 menit default (configurable)
- [x] Audit log tab — semua keputusan tercatat

## Fase 5 — Jembatan Hermes + Telegram (Satpam Remote)

- [x] Bridge server (`bridge/server.js`, zero-dependency Node HTTP): `/health`, `/register`, `/poll` (long-poll + event queue), `/response`, `/action` (wait/async), `/approval/request`, `/approval/list`, `/approval/decide`, `/approval/sync`, `/pair/code`
- [x] CLI bridge (`bridge/start.js --status|--list|--approve <id>|--reject <id>|--action <id> --payload '{}' --wait|--pair`) — dipakai Hermes terminal sebagai remote control
- [x] Bot Telegram (`bridge/telegram-bot.js`): pairing via `/start <KODE>` (kode 6 char, expired 10 menit), notif approval baru dengan tombol inline ✅ Approve / ❌ Reject, `/status`, `/list`; hanya chat paired boleh memutus
- [x] Extension forward: `PermissionQueue` request baru diteruskan ke bridge (`/approval/request`), debounce via `approvalForwarded`
- [x] Keputusan balik: bridge kirim event `approval_decision` via `/poll` → `handleBridgeEvent` → `permissionQueue.decide`
- [x] Sinkron dua arah: approve/reject di dashboard lokal ikut di-`sync` ke bridge supaya Telegram/CLI tidak nunggu keputusan basi
- [x] Dashboard: field "Telegram Pairing Code" + tombol Generate (mintakan kode dari bridge)
- [x] Fallback: bridge offline → approval tetap jalan lewat dashboard lokal (forward gagal hanya warning)
- [x] Config: `bridge/config.json` (gitignored; contoh di `bridge/config.example.json`), env `TELEGRAM_BOT_TOKEN`, `KESATRIA_PORT`, `KESATRIA_HOST`, `KESATRIA_TOKEN`

## Fase 5.5 — Jalur Ganda + Bot Telegram Interaktif (DONE)

- [x] Dual endpoint bridge: `bridgeUrlLocal` (utama, langsung) + `bridgeUrlRemote` (cadangan Cloudflare tunnel) + legacy `bridgeUrl`; failover otomatis hanya pada kegagalan jaringan (`src/adapters/bridge-client.js`)
- [x] Reconnect sukses → auto re-register session ke bridge
- [x] Liveness session di bridge: `sessionSummary()` + `/health` laporkan `extensionConnected` + umur poll terakhir
- [x] Endpoint `POST /notify` + event `session:connected` di bridge server
- [x] Bot: menu inline interaktif (Status / Cek Koneksi / Kirim Pesan / Baca Chat / Approvals / Bantuan)
- [x] Bot: `/check` diagnosa koneksi — laporkan apakah extension SillyTavern terhubung (bot layak dipakai atau belum)
- [x] Bot: teks bebas / `/send <pesan>` → aksi `chat.send_as_user` (wait) → laporan "proses berhasil" + jawaban karakter
- [x] Bot: `/chat` baca 6 pesan terakhir via aksi `chat.history`
- [x] Bot: relay notifikasi — approval baru, extension connect, `char_reply` (model menjawab pesan user)
- [x] Extension: `MESSAGE_RECEIVED` (non-user) → `BridgeClient.notify()` → `/notify` → Telegram
- [x] Paired chat ID persist di `bridge/config.json`
- [x] Migration legacy `bridgeUrl` → slot lokal/remote; chip jalur aktif (🏠/☁️) di dashboard

## Fase 6 — Self-Edit Aman

- [ ] Aksi `extension.propose_patch` — model kirim diff + penjelasan
- [ ] Preview diff di approval UI (syntax highlighted)
- [ ] Tombol Apply → auto `git commit` file lama sebagai backup (atau copy ke `backups/<timestamp>/`)
- [ ] Tulis patch, reload extension (atau minta user reload SillyTavern)
- [ ] Aksi `extension.rollback` — restore backup terakhir
- [ ] Backup disimpan di luar folder extension: `SillyTavern/user/kesatria-backups/`

## Fase 7 — Kemampuan Tambahan (butuh approval ketat)

- [ ] `web.fetch <url>` — fetch halaman (hati-hati Cloudflare/captcha, log kegagalan)
- [ ] `character.import_from_url <url>` — download card PNG/JSON, simpan ke `characters/`, trigger reload daftar karakter
- [ ] `hermes.browse <query>` — delegasi browsing ke Hermes terminal (bukan extension buka Chrome)
- [ ] `shell.exec` — **default NEVER, hanya aktif kalau user eksplisit nyalakan**

## Fase 8 — UI Chat Hermes di Dashboard

- [ ] Tab "Chat" — panel percakapan bebas dengan model terpilih
- [ ] History per sesi, bisa reset
- [ ] Streaming kalau provider support (SSE untuk openai-compat)
- [ ] Tombol "inject ke chat SillyTavern sebagai user/character/narrator"

---

## File yang akan berubah / baru

```
kesatria-penghubung-baja-hitam/
├─ index.js                          (ubah — init modul baru)
├─ manifest.json                     (ubah — version 4.0.0)
├─ ROADMAP.md                        (file ini)
├─ src/
│  ├─ core/
│  │  ├─ action-registry.js          (tetap)
│  │  ├─ action-queue.js             (tetap)
│  │  ├─ state-store.js              (tetap)
│  │  ├─ step-events.js              (BARU)
│  │  ├─ permission-queue.js         (BARU)
│  │  ├─ audit-log.js                (BARU)
│  │  └─ providers/
│  │     └─ registry.js              (BARU)
│  ├─ adapters/
│  │  ├─ bridge-client.js            (tambah endpoint approval)
│  │  ├─ sillytavern-adapter.js      (tambah aksi lorebook/preset/send_as_*)
│  │  └─ providers/                  (BARU)
│  │     ├─ openai-compat.js
│  │     ├─ gemini.js
│  │     ├─ sillytavern.js
│  │     └─ hermes-bridge.js
│  └─ agent/
│     ├─ runner.js                   (BARU — orkestrasi run + step events)
│     └─ self-edit.js                (BARU — propose/apply/rollback)
├─ html/
│  ├─ settings.html                  (ubah — tambah tab)
│  ├─ providers-tab.html             (BARU)
│  ├─ approvals-tab.html             (BARU)
│  ├─ runs-tab.html                  (BARU)
│  └─ chat-tab.html                  (BARU)
└─ style.css                         (ubah — styling tab & panel baru)
```

## Konvensi

- Satu fase = satu PR/merge ke `main`. Jangan campur fase.
- Setiap fase selesai: update ROADMAP (centang), bump version minor di `manifest.json`, entry di `CHANGELOG.md`.
- Semua aksi baru wajib: punya `permission`, masuk legacy map kalau relevan, terdaftar di capabilities, ada audit trail.
- Test manual di SillyTavern setiap selesai aksi baru sebelum lanjut.

## Open questions (keputusan nanti)

- Apakah Hermes terminal jalan sebagai server lokal persistent, atau extension spawn saat butuh?
- Bot Telegram: pakai bot yang sudah ada atau buat khusus Kesatria?
- Format diff untuk self-edit: unified diff atau JSON patch?
- Streaming chat: SSE cukup atau perlu WebSocket?

