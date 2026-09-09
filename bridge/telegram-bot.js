'use strict';
/**
 * Kesatria Telegram Bot — remote control interaktif (Fase 5.5).
 *
 * Fitur:
 *   1. Pairing: /start <KODE> (kode dari dashboard / CLI --pair). Chat ID persist di bridge/config.json.
 *   2. Menu interaktif (inline keyboard): status, cek koneksi, riwayat chat, kirim pesan, approvals.
 *   3. /check — diagnosa koneksi: bridge hidup? extension SillyTavern terhubung & polling?
 *   4. Teks bebas dari chat paired → dikirim ke SillyTavern SEBAGAI USER, tunggu jawaban model,
 *      lalu bot lapor "proses berhasil" + cuplikan jawaban karakter.
 *   5. Notifikasi: approval baru, extension connect, dan event chat dari extension (/notify)
 *      — mis. "model sudah menjawab pesanmu".
 *
 * Hanya chat paired yang boleh memutuskan approval / mengirim aksi.
 * Token dibaca dari env TELEGRAM_BOT_TOKEN atau config.json (telegram.botToken).
 */

const fs = require('fs');
const TG_API = 'https://api.telegram.org';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function truncate(text, max = 1200) {
    const value = String(text ?? '').trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

class KesatriaTelegramBot {
    constructor({ bridge, botToken, logger = () => {}, pollTimeoutSec = 50, chatsPath = null } = {}) {
        this.bridge = bridge;
        this.botToken = botToken;
        this.logger = logger;
        this.pollTimeoutSec = pollTimeoutSec;
        this.chatsPath = chatsPath;
        this.authorizedChats = new Set();
        this.running = false;
        this.offset = 0;
        this.botInfo = null;
        this.busyActions = new Map(); // chatId -> true saat menunggu eksekusi aksi
    }

    // ---------- persistence ----------

    loadChats() {
        if (!this.chatsPath) return;
        try {
            const raw = JSON.parse(fs.readFileSync(this.chatsPath, 'utf8'));
            for (const id of raw.telegramChats || []) this.authorizedChats.add(String(id));
            if (this.authorizedChats.size) this.logger('info', `Paired chats dipulihkan: ${this.authorizedChats.size}`);
        } catch { /* belum ada file */ }
    }

    saveChats() {
        if (!this.chatsPath) return;
        try {
            const raw = JSON.parse(fs.readFileSync(this.chatsPath, 'utf8'));
            raw.telegramChats = [...this.authorizedChats];
            fs.writeFileSync(this.chatsPath, JSON.stringify(raw, null, 2));
        } catch (err) {
            this.logger('warn', `Gagal simpan paired chats: ${err.message}`);
        }
    }

    // ---------- telegram api ----------

    async api(method, params = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), (this.pollTimeoutSec + 15) * 1000);
        try {
            const res = await fetch(`${TG_API}/bot${this.botToken}/${method}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...params, ...(method === 'getUpdates' ? { timeout: this.pollTimeoutSec, offset: this.offset } : {}) }),
                signal: controller.signal,
            });
            const data = await res.json().catch(() => ({ ok: false, description: 'invalid JSON' }));
            if (!data.ok) throw new Error(`${method}: ${data.description || res.status}`);
            return data.result;
        } finally {
            clearTimeout(timer);
        }
    }

    async start() {
        this.botInfo = await this.api('getMe');
        this.running = true;
        this.loadChats();
        this.bridge.on('approval:created', approval => void this.notifyApproval(approval));
        this.bridge.on('notify', notification => void this.relayNotify(notification));
        this.bridge.on('session:connected', info => void this.onSessionConnected(info));
        this.bridge.on('tunnel:started', info => void this.onTunnelStarted(info));
        this.logger('success', `Telegram bot @${this.botInfo.username} connected`);
        void this.pollLoop();
    }

    stop() { this.running = false; }

    async pollLoop() {
        while (this.running) {
            try {
                const updates = await this.api('getUpdates', { allowed_updates: ['message', 'callback_query'] });
                for (const update of updates) {
                    this.offset = update.update_id + 1;
                    try {
                        if (update.message) await this.onMessage(update.message);
                        if (update.callback_query) await this.onCallback(update.callback_query);
                    } catch (err) {
                        this.logger('error', `Update handler failed: ${err.message}`);
                    }
                }
            } catch (err) {
                if (!this.running) return;
                this.logger('error', `getUpdates failed: ${err.message}`);
                await new Promise(r => setTimeout(r, 5000));
            }
        }
    }

    // ---------- helpers ----------

    isPaired(chatId) { return this.authorizedChats.has(String(chatId)); }

    mainMenuKeyboard() {
        const pending = this.bridge.listApprovals().length;
        return {
            inline_keyboard: [
                [
                    { text: '🔌 Cek Koneksi', callback_data: 'menu:check' },
                    { text: '📊 Status', callback_data: 'menu:status' },
                ],
                [
                    { text: '➤ Kirim Pesan (sebagai user)', callback_data: 'menu:send' },
                    { text: '📖 Baca Chat', callback_data: 'menu:chat' },
                ],
                [
                    { text: '☁️ Tunnel Cloudflare', callback_data: 'menu:tunnel' },
                    { text: `🛡 Approvals${pending ? ` (${pending})` : ''}`, callback_data: 'menu:approvals' },
                ],
                [
                    { text: '❓ Bantuan', callback_data: 'menu:help' },
                ],
            ],
        };
    }

    async sendMenu(chatId, intro = '⚔️ <b>Kesatria Control</b>') {
        await this.api('sendMessage', {
            chat_id: chatId,
            text: `${intro}\nPilih aksi:`,
            parse_mode: 'HTML',
            reply_markup: this.mainMenuKeyboard(),
        });
    }

    connectionReport() {
        const summary = this.bridge.sessionSummary();
        const lines = [];
        if (!summary.registered) {
            lines.push('❌ <b>Extension belum terhubung</b>');
            lines.push('Tidak ada sesi SillyTavern yang terdaftar di bridge.');
            lines.push('Buka SillyTavern → Kesatria → Connection → Connect Bridge.');
        } else if (!summary.extensionConnected) {
            lines.push('⚠️ <b>Extension terdaftar tapi tidak aktif</b>');
            lines.push(`Sesi: <code>${escapeHtml(summary.latest?.sessionId || '-')}</code>`);
            const age = summary.latest?.lastPollAgeMs;
            lines.push(`Poll terakhir: ${age == null ? 'tidak pernah' : `${Math.round(age / 1000)}s lalu`}`);
            lines.push('Kemungkinan SillyTavern lagi mati / tertidur. Cek ulang tab SillyTavern-nya.');
        } else {
            lines.push('✅ <b>Terhubung — bot siap dipakai</b>');
            lines.push(`Sesi: <code>${escapeHtml(summary.latest?.sessionId || '-')}</code>`);
            lines.push(`Klien: ${escapeHtml(summary.latest?.client || '-')} · mode ${escapeHtml(summary.latest?.mode || '-')}`);
            lines.push(`Latensi poll terakhir: ${Math.round(summary.latest?.lastPollAgeMs ?? 0) / 1000}s lalu`);
        }
        const pending = this.bridge.listApprovals().length;
        lines.push('');
        lines.push(`🛡 Approval pending: <b>${pending}</b>`);
        return lines.join('\n');
    }

    statusReport() {
        const summary = this.bridge.sessionSummary();
        const pending = this.bridge.listApprovals();
        const state = summary.extensionConnected ? '🟢 Terhubung' : summary.registered ? '🟡 Stale' : '🔴 Offline';
        return [
            '⚔️ <b>Kesatria Bridge</b>',
            '',
            `Extension: <b>${state}</b> (${summary.active}/${summary.registered} aktif)`,
            `Approval pending: <b>${pending.length}</b>`,
            `Paired chats: <b>${this.authorizedChats.size}</b>`,
            pending.length ? '\nGunakan /list atau tombol Approvals untuk melihat.' : '',
        ].filter(Boolean).join('\n');
    }

    async runAction({ action, payload = {}, wait = true, waitTimeoutMs = 150000 }) {
        const body = { action, payload, wait, waitTimeoutMs };
        const res = await fetch(`http://127.0.0.1:${this.bridge.port || 8787}/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        return res.json();
    }

    // ---------- inbound messages ----------

    async onMessage(msg) {
        const chatId = msg.chat?.id;
        if (!chatId || !msg.text) return;
        const text = msg.text.trim();

        const startMatch = text.match(/^\/start(?:\s+([A-Za-z0-9]{4,12}))?/);
        if (startMatch) {
            const code = startMatch[1];
            if (!code && this.isPaired(chatId)) {
                await this.sendMenu(chatId, '⚔️ <b>Kesatria Control</b> — chat ini sudah paired.');
                return;
            }
            if (!code) {
                await this.api('sendMessage', {
                    chat_id: chatId,
                    text: '⚔️ Kesatria remote control.\nPairing: kirim <code>/start &lt;KODE&gt;</code> — kode dari dashboard Kesatria atau CLI <code>--pair</code>.',
                    parse_mode: 'HTML',
                });
                return;
            }
            if (this.bridge.consumePairCode(code)) {
                this.authorizedChats.add(String(chatId));
                this.saveChats();
                await this.api('sendMessage', {
                    chat_id: chatId,
                    text: '✅ <b>Pairing OK.</b> Chat ini resmi jadi remote Kesatria.\n\nTeks bebas yang kamu kirim akan diteruskan ke SillyTavern <b>sebagai pesan user</b>, lalu bot lapor hasilnya.',
                    parse_mode: 'HTML',
                });
                await this.sendMenu(chatId);
                this.logger('success', `Telegram chat ${chatId} paired`);
            } else {
                await this.api('sendMessage', { chat_id: chatId, text: '❌ Kode invalid / expired. Buat kode baru dari dashboard atau CLI <code>--pair</code>.', parse_mode: 'HTML' });
            }
            return;
        }

        if (!this.isPaired(chatId)) {
            await this.api('sendMessage', { chat_id: chatId, text: '🔒 Chat belum paired. Kirim /start &lt;KODE&gt; dulu.', parse_mode: 'HTML' });
            return;
        }

        if (text === '/menu') { await this.sendMenu(chatId); return; }

        if (text === '/status') {
            await this.api('sendMessage', { chat_id: chatId, text: this.statusReport(), parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            return;
        }

        if (text === '/check') {
            await this.api('sendMessage', { chat_id: chatId, text: `<b>🔌 Diagnosa Koneksi</b>\n\n${this.connectionReport()}`, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            return;
        }

        if (text === '/list') {
            const approvals = this.bridge.listApprovals();
            if (!approvals.length) {
                await this.api('sendMessage', { chat_id: chatId, text: '✅ Tidak ada approval pending.' });
                return;
            }
            for (const approval of approvals) await this.notifyApproval(approval, chatId);
            return;
        }

        if (text === '/chat') { await this.handleReadChat(chatId); return; }

        if (text === '/tunnel') { await this.handleTunnel(chatId); return; }

        if (text.startsWith('/send ')) {
            await this.handleSendAsUser(chatId, text.slice(6).trim());
            return;
        }

        if (text === '/help') { await this.handleHelp(chatId); return; }

        if (text.startsWith('/')) {
            await this.api('sendMessage', {
                chat_id: chatId,
                text: 'Perintah: /menu · /status · /check · /list · /chat · /send &lt;pesan&gt; · /tunnel · /help\n\nAtau langsung tulis pesannya — otomatis dikirim sebagai user di SillyTavern.',
                parse_mode: 'HTML',
            });
            return;
        }

        // Teks bebas → kirim sebagai user.
        await this.handleSendAsUser(chatId, text);
    }

    async handleHelp(chatId) {
        await this.api('sendMessage', {
            chat_id: chatId,
            text: [
                '<b>❓ Cara pakai</b>',
                '',
                '• Tulis teks apa pun → dikirim ke SillyTavern <b>sebagai user</b>, model lanjutkan cerita, bot lapor jawabannya.',
                '• <code>/check</code> — cek apakah extension sudah terhubung (bot layak dipakai atau belum).',
                '• <code>/chat</code> — baca pesan terakhir di chat SillyTavern.',
                '• <code>/send &lt;pesan&gt;</code> — sama dengan tulis teks bebas.',
                '• Approval high-risk muncul otomatis dengan tombol ✅ / ❌.',
                '',
                '<i>Butuh extension online: buka SillyTavern → Kesatria → Connection → Connect Bridge.</i>',
            ].join('\n'),
            parse_mode: 'HTML',
            reply_markup: this.mainMenuKeyboard(),
        });
    }

    async handleReadChat(chatId) {
        const check = this.bridge.sessionSummary();
        if (!check.extensionConnected) {
            await this.api('sendMessage', { chat_id: chatId, text: `<b>🔌 Diagnosa Koneksi</b>\n\n${this.connectionReport()}`, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            return;
        }
        const status = await this.api('sendMessage', { chat_id: chatId, text: '📖 Mengambil riwayat chat…' });
        try {
            const result = await this.runAction({ action: 'chat.history', payload: { limit: 6, newestFirst: true } });
            if (!result.ok || result.response?.status !== 'success') {
                throw new Error(result.response?.message || result.error || 'Aksi gagal');
            }
            const data = result.response.data || {};
            const lines = [`📖 <b>${escapeHtml(data.character || 'Chat')}</b> · ${data.totalMessages ?? '?'} pesan`, ''];
            for (const message of (data.messages || []).slice().reverse()) {
                const role = message.role === 'user' ? '🧑' : message.role === 'system' ? '⚙️' : '🎭';
                lines.push(`${role} <b>${escapeHtml(message.name || message.role)}</b>`);
                lines.push(truncate(message.content, 350));
                lines.push('');
            }
            await this.api('editMessageText', {
                chat_id: chatId,
                message_id: status.message_id,
                text: lines.join('\n'),
                parse_mode: 'HTML',
                reply_markup: this.mainMenuKeyboard(),
            });
        } catch (err) {
            await this.api('editMessageText', {
                chat_id: chatId,
                message_id: status.message_id,
                text: `❌ Gagal baca chat: ${escapeHtml(err.message)}`,
                reply_markup: this.mainMenuKeyboard(),
            });
        }
    }

    async handleSendAsUser(chatId, message) {
        const text = String(message || '').trim();
        if (!text) {
            await this.api('sendMessage', { chat_id: chatId, text: 'Pesan kosong. Tulis teksnya dulu.' });
            return;
        }
        const check = this.bridge.sessionSummary();
        if (!check.extensionConnected) {
            await this.api('sendMessage', { chat_id: chatId, text: `<b>🔌 Belum bisa kirim — extension tidak terhubung</b>\n\n${this.connectionReport()}`, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            return;
        }
        if (this.busyActions.has(String(chatId))) {
            await this.api('sendMessage', { chat_id: chatId, text: '⏳ Masih ada permintaan yang diproses. Tunggu sampai selesai dulu ya.' });
            return;
        }

        const status = await this.api('sendMessage', {
            chat_id: chatId,
            text: `➤ <b>Mengirim sebagai user…</b>\n\n${escapeHtml(truncate(text, 300))}`,
            parse_mode: 'HTML',
        });
        this.busyActions.set(String(chatId), true);
        try {
            const result = await this.runAction({ action: 'chat.send_as_user', payload: { message: text, waitForReply: true } });
            if (!result.ok) throw new Error(result.error === 'No registered extension session' ? 'Extension tidak terhubung ke bridge.' : (result.error || 'Aksi gagal'));
            const response = result.response || {};
            if (response.status !== 'success') throw new Error(response.message || 'Extension melaporkan kegagalan');

            const reply = response.data?.reply;
            const lines = [
                '✅ <b>Proses berhasil.</b>',
                '',
                `🧑 Pesan user terkirim: <i>${escapeHtml(truncate(text, 200))}</i>`,
            ];
            if (reply?.content) {
                lines.push('');
                lines.push(`🎭 <b>${escapeHtml(reply.name || 'Character')}</b> menjawab:`);
                lines.push(truncate(reply.content, 1500));
            } else {
                lines.push('');
                lines.push('ℹ️ Belum ada jawaban karakter terekam (mungkin masih generate atau waitForReply dimatikan).');
            }
            await this.api('editMessageText', {
                chat_id: chatId,
                message_id: status.message_id,
                text: lines.join('\n'),
                parse_mode: 'HTML',
                reply_markup: this.mainMenuKeyboard(),
            });
            this.logger('success', `send_as_user OK untuk chat ${chatId}`);
        } catch (err) {
            await this.api('editMessageText', {
                chat_id: chatId,
                message_id: status.message_id,
                text: `❌ <b>Proses gagal.</b>\n\n${escapeHtml(err.message)}\n\nCek /check untuk diagnosa koneksi.`,
                parse_mode: 'HTML',
                reply_markup: this.mainMenuKeyboard(),
            });
            this.logger('error', `send_as_user gagal untuk chat ${chatId}: ${err.message}`);
        } finally {
            this.busyActions.delete(String(chatId));
        }
    }

    // ---------- tunnel cloudflare ----------

    tunnelReport() {
        const t = this.bridge.tunnelStatus ? this.bridge.tunnelStatus() : { running: false, url: null };
        if (t.running && t.url) {
            return [
                '☁️ <b>Tunnel Cloudflare aktif</b>',
                '',
                `URL remote: <code>${escapeHtml(t.url)}</code>`,
                '',
                'Salin URL itu ke extension Kesatria → Connection → ☁️ Bridge URL Remote (atau pakai tombol "Ambil URL Tunnel" di dashboard).',
            ].join('\n');
        }
        if (t.running && !t.url) {
            return '☁️ Tunnel sedang dimulai… URL muncul beberapa detik lagi. Coba lagi dengan /tunnel atau /check.';
        }
        if (t.error) return `❌ Tunnel gagal: ${escapeHtml(t.error)}`;
        return '☁️ Tunnel tidak aktif. Kirim /tunnel lagi untuk memulai, atau matikan dengan tombol di bawah.';
    }

    async handleTunnel(chatId, { silentStart = false } = {}) {
        const before = this.bridge.tunnelStatus ? this.bridge.tunnelStatus() : {};
        if (!before.running && !silentStart) {
            const status = await this.api('sendMessage', { chat_id: chatId, text: '☁️ Menyalakan cloudflared…' });
            const result = this.bridge.startTunnel ? this.bridge.startTunnel() : { ok: false, error: 'Bridge versi lama — update bridge dulu.' };
            if (!result.ok) {
                await this.api('editMessageText', { chat_id: chatId, message_id: status.message_id, text: `❌ ${escapeHtml(result.error || 'Gagal menyalakan tunnel')}`, reply_markup: this.mainMenuKeyboard() });
                return;
            }
            // beri waktu URL muncul
            await new Promise(r => setTimeout(r, 6000));
            await this.api('editMessageText', { chat_id: chatId, message_id: status.message_id, text: this.tunnelReport(), parse_mode: 'HTML', reply_markup: this.tunnelKeyboard() });
            return;
        }
        if (before.running && before.url) {
            await this.api('sendMessage', { chat_id: chatId, text: this.tunnelReport(), parse_mode: 'HTML', reply_markup: this.tunnelKeyboard() });
            return;
        }
        if (before.running) {
            const status = await this.api('sendMessage', { chat_id: chatId, text: '☁️ Tunnel masih memulai… tunggu sebentar.' });
            await new Promise(r => setTimeout(r, 6000));
            await this.api('editMessageText', { chat_id: chatId, message_id: status.message_id, text: this.tunnelReport(), parse_mode: 'HTML', reply_markup: this.tunnelKeyboard() });
            return;
        }
    }

    tunnelKeyboard() {
        const t = this.bridge.tunnelStatus ? this.bridge.tunnelStatus() : {};
        return { inline_keyboard: [[
            t.running && t.url
                ? { text: '🛑 Matikan Tunnel', callback_data: 'tunnel:stop' }
                : { text: '☁️ Nyalakan Tunnel', callback_data: 'tunnel:start' },
            { text: '🔄 Refresh', callback_data: 'tunnel:refresh' },
        ]] };
    }

    async onTunnelStarted(info) {
        if (!this.authorizedChats.size) return;
        for (const chatId of this.authorizedChats) {
            try {
                await this.api('sendMessage', { chat_id: chatId, text: this.tunnelReport(), parse_mode: 'HTML', reply_markup: this.tunnelKeyboard() });
            } catch { /* offline chat — abaikan */ }
        }
    }

    // ---------- callbacks ----------

    async onCallback(query) {
        const chatId = query.message?.chat?.id;
        if (!chatId) return;
        if (!this.isPaired(chatId)) {
            await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Chat belum paired' });
            return;
        }

        const data = String(query.data || '');
        if (data.startsWith('apr:')) return this.onApprovalCallback(query, data);

        if (data.startsWith('tunnel:')) {
            const action = data.split(':')[1];
            if (action === 'stop') {
                this.bridge.stopTunnel ? this.bridge.stopTunnel() : null;
                await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Tunnel dimatikan' });
            } else if (action === 'start') {
                await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Menyalakan tunnel…' });
                this.bridge.startTunnel ? this.bridge.startTunnel() : null;
                await new Promise(r => setTimeout(r, 6000));
            } else {
                await this.api('answerCallbackQuery', { callback_query_id: query.id });
            }
            try {
                await this.api('editMessageText', { chat_id: chatId, message_id: query.message.message_id, text: this.tunnelReport(), parse_mode: 'HTML', reply_markup: this.tunnelKeyboard() });
            } catch { /* sudah diedit */ }
            return;
        }

        await this.api('answerCallbackQuery', { callback_query_id: query.id });
        if (data === 'menu:check') {
            await this.api('sendMessage', { chat_id: chatId, text: `<b>🔌 Diagnosa Koneksi</b>\n\n${this.connectionReport()}`, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
        } else if (data === 'menu:status') {
            await this.api('sendMessage', { chat_id: chatId, text: this.statusReport(), parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
        } else if (data === 'menu:chat') {
            await this.handleReadChat(chatId);
        } else if (data === 'menu:send') {
            await this.api('sendMessage', {
                chat_id: chatId,
                text: '➤ Tulis pesan yang mau dikirim <b>sebagai user</b> di SillyTavern. Balas chat ini dengan teksnya.',
                parse_mode: 'HTML',
            });
        } else if (data === 'menu:approvals') {
            const approvals = this.bridge.listApprovals();
            if (!approvals.length) {
                await this.api('sendMessage', { chat_id: chatId, text: '✅ Tidak ada approval pending.', reply_markup: this.mainMenuKeyboard() });
                return;
            }
            for (const approval of approvals) await this.notifyApproval(approval, chatId);
        } else if (data === 'menu:tunnel') {
            await this.api('answerCallbackQuery', { callback_query_id: query.id });
            await this.handleTunnel(chatId);
        } else if (data === 'menu:help') {
            await this.handleHelp(chatId);
        }
    }

    async onApprovalCallback(query, data) {
        const chatId = query.message?.chat?.id;
        const [, decision, requestId] = data.split(':');
        if (!requestId) {
            await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Data tombol invalid' });
            return;
        }

        const result = this.bridge.decideApproval({ requestId, decision, decidedBy: `telegram:${chatId}` });
        const approval = this.bridge.approvals.get(requestId);
        const label = result.ok ? (result.status === 'approved' ? '✅ Approved' : '❌ Rejected') : `⚠️ ${result.error}`;
        await this.api('answerCallbackQuery', { callback_query_id: query.id, text: label });

        const baseText = approval ? this.formatApprovalText(approval) : `Approval ${requestId}`;
        try {
            await this.api('editMessageText', {
                chat_id: chatId,
                message_id: query.message.message_id,
                text: `${baseText}\n\n${label} (oleh ${escapeHtml(approval?.decidedBy || 'telegram')})`,
                parse_mode: 'HTML',
                reply_markup: this.mainMenuKeyboard(),
            });
        } catch { /* pesan mungkin sudah diedit */ }
    }

    // ---------- outbound notifications ----------

    formatApprovalText(approval) {
        const age = Math.round((Date.now() - approval.createdAt) / 1000);
        const lines = [
            '🛡️ <b>Approval dibutuhkan</b>',
            `Aksi: <code>${escapeHtml(approval.actionId)}</code>`,
            `Judul: ${escapeHtml(approval.title)}`,
        ];
        if (approval.reason) lines.push(`Alasan: ${escapeHtml(approval.reason)}`);
        lines.push(`ID: <code>${escapeHtml(approval.id)}</code>`, `Umur: ${age}s`, `Sumber: ${escapeHtml(approval.source)}`);
        return lines.join('\n');
    }

    async notifyApproval(approval, chatId = null) {
        const targets = chatId ? [chatId] : [...this.authorizedChats];
        if (!targets.length) {
            this.logger('warn', `Approval ${approval.id} tidak diteruskan — tidak ada chat Telegram yang paired`);
            return;
        }
        for (const id of targets) {
            try {
                await this.api('sendMessage', {
                    chat_id: id,
                    text: this.formatApprovalText(approval),
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '✅ Approve', callback_data: `apr:yes:${approval.id}` },
                            { text: '❌ Reject', callback_data: `apr:no:${approval.id}` },
                        ]],
                    },
                });
            } catch (err) {
                this.logger('error', `Notify ${id} failed: ${err.message}`);
            }
        }
    }

    async relayNotify(notification) {
        if (!this.authorizedChats.size) return;
        let text;
        if (notification.kind === 'char_reply') {
            text = [
                '💬 <b>Model sudah menjawab di SillyTavern</b>',
                notification.meta?.character ? `Karakter: <b>${escapeHtml(notification.meta.character)}</b>` : '',
                '',
                truncate(notification.text, 2000),
                '',
                '<i>Permintaanmu sebagai user sudah diproses.</i>',
            ].filter(Boolean).join('\n');
        } else if (notification.kind === 'user_sent') {
            text = `➤ <b>Pesan user terkirim di SillyTavern</b>\n\n${escapeHtml(truncate(notification.text, 500))}`;
        } else {
            text = `ℹ️ <b>${escapeHtml(notification.title)}</b>\n\n${escapeHtml(truncate(notification.text, 1000))}`;
        }
        for (const chatId of this.authorizedChats) {
            try {
                await this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            } catch (err) {
                this.logger('error', `Relay ${chatId} failed: ${err.message}`);
            }
        }
    }

    async onSessionConnected(info) {
        if (!this.authorizedChats.size) return;
        const text = `🔌 <b>SillyTavern terhubung ke bridge</b>\nSesi: <code>${escapeHtml(info.sessionId || '-')}</code>\nMode: ${escapeHtml(info.mode || '-')}`;
        for (const chatId of this.authorizedChats) {
            try {
                await this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: this.mainMenuKeyboard() });
            } catch { /* offline chat — abaikan */ }
        }
    }
}

module.exports = { KesatriaTelegramBot };
