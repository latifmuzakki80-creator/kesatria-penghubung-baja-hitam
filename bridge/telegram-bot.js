'use strict';
/**
 * Kesatria Telegram Bot — satpam remote (Fase 5).
 *
 * Alur:
 *   1. `/start <kode>` — pairing dengan bridge (kode dari CLI `kesatria pair` / dashboard).
 *   2. Setiap approval baru → pesan dengan tombol inline ✅ Approve / ❌ Reject.
 *   3. Tekan tombol → decideApproval ke bridge → event `approval_decision` → extension.
 *   4. `/status`, `/list` — cek pending approvals.
 *
 * Hanya chat ID yang sudah pairing yang boleh approve. Token dibaca dari
 * env TELEGRAM_BOT_TOKEN atau config.json (telegram.botToken).
 */

const TG_API = 'https://api.telegram.org';

class KesatriaTelegramBot {
    constructor({ bridge, botToken, logger = () => {}, pollTimeoutSec = 50 } = {}) {
        this.bridge = bridge;
        this.botToken = botToken;
        this.logger = logger;
        this.pollTimeoutSec = pollTimeoutSec;
        this.authorizedChats = new Set(); // chatId -> true
        this.running = false;
        this.offset = 0;
        this.botInfo = null;
    }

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
        this.bridge.on('approval:created', approval => void this.notifyApproval(approval));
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

    isPaired(chatId) { return this.authorizedChats.has(chatId); }

    async onMessage(msg) {
        const chatId = msg.chat?.id;
        if (!chatId || !msg.text) return;
        const text = msg.text.trim();

        // /start <kode> — pairing
        const startMatch = text.match(/^\/start(?:\s+([A-Za-z0-9]{4,12}))?/);
        if (startMatch) {
            const code = startMatch[1];
            if (!code) {
                await this.api('sendMessage', {
                    chat_id: chatId,
                    text: '⚔️ Kesatria satpam remote.\nPairing: kirim `/start <KODE>` — kode dari `kesatria pair`.',
                    parse_mode: 'Markdown',
                });
                return;
            }
            if (this.bridge.consumePairCode(code)) {
                this.authorizedChats.add(chatId);
                await this.api('sendMessage', {
                    chat_id: chatId,
                    text: `✅ Pairing OK. Chat ini resmi jadi satpam Kesatria.\nApproval baru akan diteruskan ke sini.`,
                });
                this.logger('success', `Telegram chat ${chatId} paired`);
            } else {
                await this.api('sendMessage', { chat_id: chatId, text: '❌ Kode invalid / expired. Buat kode baru: `kesatria pair`.' });
            }
            return;
        }

        if (!this.isPaired(chatId)) {
            await this.api('sendMessage', { chat_id: chatId, text: '🔒 Chat belum paired. Kirim /start <KODE> dulu.' });
            return;
        }

        if (text === '/status') {
            const approvals = this.bridge.listApprovals();
            const sessions = this.bridge.sessions.size;
            await this.api('sendMessage', {
                chat_id: chatId,
                text: `⚔️ Kesatria bridge\nExtension terhubung: ${sessions}\nApproval pending: ${approvals.length}`,
            });
            return;
        }

        if (text === '/list') {
            const approvals = this.bridge.listApprovals();
            if (!approvals.length) {
                await this.api('sendMessage', { chat_id: chatId, text: 'Tidak ada approval pending.' });
                return;
            }
            for (const approval of approvals) {
                await this.notifyApproval(approval, chatId);
            }
            return;
        }

        await this.api('sendMessage', { chat_id: chatId, text: 'Perintah: /status, /list' });
    }

    formatApprovalText(approval) {
        const age = Math.round((Date.now() - approval.createdAt) / 1000);
        const lines = [
            `🛡️ *Approval dibutuhkan*`,
            `Aksi: \`${approval.actionId}\``,
            `Judul: ${approval.title}`,
        ];
        if (approval.reason) lines.push(`Alasan: ${approval.reason}`);
        lines.push(`ID: \`${approval.id}\``, `Umur: ${age}s`, `Sumber: ${approval.source}`);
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
                    parse_mode: 'Markdown',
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

    async onCallback(query) {
        const chatId = query.message?.chat?.id;
        if (!chatId) return;
        if (!this.isPaired(chatId)) {
            await this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Chat belum paired' });
            return;
        }

        const [, decision, requestId] = String(query.data || '').split(':');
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
                text: `${baseText}\n\n${label} (oleh ${approval?.decidedBy || 'telegram'})`,
                parse_mode: 'Markdown',
            });
        } catch { /* pesan mungkin sudah diedit */ }
    }
}

module.exports = { KesatriaTelegramBot };
