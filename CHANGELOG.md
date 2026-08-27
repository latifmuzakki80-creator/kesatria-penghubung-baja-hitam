# Changelog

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
