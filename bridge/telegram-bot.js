'use strict';
const fs = require('fs');
const crypto = require('crypto');
const escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
class KesatriaTelegramBot {
    constructor({ bridge, botToken, logger = () => {}, pollTimeoutSec = 30, chatsPath = null } = {}) {
        Object.assign(this, { bridge, botToken, logger, pollTimeoutSec, chatsPath });
        this.authorizedChats = new Set(); this.bindings = {}; this.offset = 0; this.running = false;
        this.limits = new Map(); this.updates = new Set(); this.sent = new Set(); this.confirmations = new Map();
        this.tunnelSubscribers = new Set();
    }
    loadChats() {
        try {
            const state = JSON.parse(fs.readFileSync(this.chatsPath, 'utf8'));
            // Migration intentionally requires old chat-only pairings to pair with a user identity again.
            this.bindings = state.telegramBindings || {};
            for (const [chatId, binding] of Object.entries(this.bindings)) if (String(binding.userId) === chatId && Number(chatId) > 0) this.authorizedChats.add(chatId);
            this.offset = state.telegramOffset || 0;
        } catch (error) { if (error.code !== 'ENOENT' && this.chatsPath) this.logger('warn', 'Pairing state belum terbaca'); }
    }
    saveChats() {
        if (!this.chatsPath) return;
        let state = {};
        try { state = JSON.parse(fs.readFileSync(this.chatsPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        state.telegramBindings = this.bindings; state.telegramOffset = this.offset;
        delete state.telegramChats;
        fs.writeFileSync(this.chatsPath + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
        fs.renameSync(this.chatsPath + '.tmp', this.chatsPath);
    }
    isPaired(chatId, userId = chatId) { return this.authorizedChats.has(String(chatId)) && String(this.bindings[String(chatId)]?.userId) === String(userId); }
    async api(method, params = {}) {
        const response = await fetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...params, ...(method === 'getUpdates' ? { offset: this.offset, timeout: this.pollTimeoutSec } : {}) }),
            signal: AbortSignal.timeout((this.pollTimeoutSec + 10) * 1000),
        });
        const body = await response.json();
        if (!body.ok) throw new Error(`${method}: ${body.description || response.status}`);
        return body.result;
    }
    async say(chatId, text, keyboard) {
        const raw = Array.from(String(text));
        for (let i = 0; i < raw.length; i += 600) await this.api('sendMessage', {
            chat_id: chatId, text: escapeHtml(raw.slice(i, i + 600).join('')), parse_mode: 'HTML',
            ...(i + 600 >= raw.length && keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        });
    }
    menu() { return [
        [{ text: '🔌 Status', callback_data: 'm:status' }, { text: '📍 Session', callback_data: 'm:session' }],
        [{ text: '🎭 Roleplay', callback_data: 'm:roleplay' }, { text: '📋 Pekerjaan', callback_data: 'm:jobs' }],
        [{ text: '☁ URL Global', callback_data: 'm:tunnel' }, { text: '⚡ Penyedia', callback_data: 'm:providers' }],
        [{ text: '🛡 Persetujuan', callback_data: 'm:approvals' }, { text: '🛠 Self-improvement', callback_data: 'm:improvements' }],
    ]; }
    session(chatId) {
        const id = this.bindings[String(chatId)]?.sessionId;
        if (!id) throw new Error('Pilih session dari menu Session dahulu');
        return id;
    }
    async start() {
        this.botInfo = await this.api('getMe'); this.loadChats(); this.running = true;
        this.onApproval = approval => void this.notifyApproval(approval).catch(e => this.logger('error', e.message));
        this.onFinished = () => void this.flushNotifications().catch(e => this.logger('error', e.message));
        this.bridge.on('approval:created', this.onApproval);
        this.bridge.runtime?.jobs.on('finished', this.onFinished);
        this.bridge.runtime?.improvement.on('finished', this.onFinished);
        this.onTunnel = ({ url }) => {
            const subscribers = [...this.tunnelSubscribers]; this.tunnelSubscribers.clear();
            for (const id of subscribers) if (this.isPaired(id)) void this.say(id, 'URL global siap: ' + url).catch(e => this.logger('error', e.message));
        };
        this.bridge.on('tunnel:started', this.onTunnel);
        this.retryTimer = setInterval(this.onFinished, 15000); this.retryTimer.unref?.();
        this.onFinished(); void this.pollLoop();
    }
    stop() {
        this.running = false; clearInterval(this.retryTimer);
        if (this.onApproval) this.bridge.off('approval:created', this.onApproval);
        if (this.onTunnel) this.bridge.off('tunnel:started', this.onTunnel);
        if (this.onFinished) { this.bridge.runtime?.jobs.off('finished', this.onFinished); this.bridge.runtime?.improvement.off('finished', this.onFinished); }
    }
    async pollLoop() {
        while (this.running) {
            try {
                for (const update of await this.api('getUpdates', { allowed_updates: ['message', 'callback_query'] })) {
                    if (this.updates.has(update.update_id)) continue;
                    this.updates.add(update.update_id); if (this.updates.size > 500) this.updates.delete(this.updates.values().next().value);
                    this.offset = update.update_id + 1;
                    // Handlers enqueue jobs and return quickly; provider generation runs outside this loop.
                    try { if (update.message) await this.onMessage(update.message); if (update.callback_query) await this.onCallback(update.callback_query); }
                    catch (error) { const id = update.message?.chat.id || update.callback_query?.message?.chat.id; if (id) await this.say(id, '❌ ' + error.message).catch(() => {}); }
                    this.saveChats();
                }
            } catch (error) { if (this.running) { this.logger('error', error.message); await new Promise(r => setTimeout(r, 3000)); } }
        }
    }
    async onMessage(msg) {
        const id = String(msg.chat?.id || '');
        if (msg.chat?.type !== 'private' || String(msg.from?.id) !== id) return;
        const text = String(msg.text || '').trim(); if (!text) return;
        if (text.startsWith('/start ')) {
            const cutoff = Date.now() - 600000;
            const attempts = (this.limits.get(id) || []).filter(t => t > cutoff);
            if (attempts.length >= 5) throw new Error('Terlalu banyak percobaan; tunggu 10 menit');
            attempts.push(Date.now()); this.limits.set(id, attempts);
            const pair = this.bridge.consumePairCode(text.slice(7).trim());
            if (!pair) throw new Error('Kode pairing invalid/kedaluwarsa');
            this.bindings[id] = { userId: msg.from.id, sessionId: pair.sessionId || null };
            this.authorizedChats.add(id); this.saveChats();
            return this.say(id, 'Pairing berhasil. Teks biasa sekarang masuk asisten bot. Gunakan /send untuk pesan cerita atau /takeover untuk kendali persona user.', this.menu());
        }
        if (!this.isPaired(id, msg.from.id)) return this.say(id, 'Pair dahulu melalui /start KODE dari dashboard Kesatria.');
        if (text === '/unpair') {
            for (const j of this.bridge.runtime.jobs.list()) if (j.actor === `telegram:${id}`) this.bridge.runtime.jobs.cancel(j.id);
            for (const p of this.bridge.runtime.improvement.list()) if (p.actor === `telegram:${id}`) this.bridge.runtime.improvement.cancel(p.id);
            delete this.bindings[id]; this.authorizedChats.delete(id); this.tunnelSubscribers.delete(id);
            this.saveChats(); return this.say(id, 'Akses Telegram dicabut dan pembatalan pekerjaanmu dikirim.');
        }
        if (text === '/start' || text === '/menu' || text === '/help') return this.say(id, 'Kesatria v4\n/send pesan — kirim ke cerita\n/takeover instruksi — satu giliran user oleh model\n/improve tujuan — usulan perbaikan kode\n/stop — batalkan pekerjaan session\n/unpair — cabut akses', this.menu());
        const commands = { '/status': 'status', '/check': 'status', '/session': 'session', '/jobs': 'jobs', '/tunnel': 'tunnel', '/providers': 'providers', '/list': 'approvals', '/improvements': 'improvements' };
        if (commands[text]) return this.show(id, commands[text]);
        if (text === '/stop') {
            const jobs = this.bridge.runtime.jobs; let count = 0;
            for (const j of jobs.list(this.session(id))) if (jobs.cancel(j.id)) count++;
            this.bridge.addSessionEvent(this.session(id), { type: 'generation_stop' });
            return this.say(id, `${count} pekerjaan dibatalkan. Perintah stop generation dikirim.`);
        }
        if (text.startsWith('/improve ')) {
            const proposal = this.bridge.runtime.improvement.create({ instruction: text.slice(9), sessionId: this.session(id), actor: `telegram:${id}` });
            return this.say(id, `Self-improvement ${proposal.id} dimulai. Lihat menu Self-improvement untuk diff, tes, dan persetujuan.`, this.menu());
        }
        if (text.startsWith('/')) {
            if (!text.startsWith('/send ') && !text.startsWith('/takeover ')) return this.say(id, 'Perintah tidak dikenali. /menu untuk bantuan.');
        }
        const kind = text.startsWith('/send ') ? 'send' : text.startsWith('/takeover ') ? 'takeover' : 'assistant';
        const job = this.bridge.runtime.jobs.create({ sessionId: this.session(id), kind, instruction: kind === 'send' ? text.slice(6) : kind === 'takeover' ? text.slice(10) : text, actor: `telegram:${id}`, requestId: `tg:${id}:${msg.message_id}` });
        return this.say(id, `Tugas ${job.id}\nStatus: ${job.stage}`, this.menu());
    }
    async show(id, page) {
        const { jobs, providers, improvement } = this.bridge.runtime;
        if (page === 'status') {
            const sid = this.bindings[id]?.sessionId, s = this.bridge.sessions.get(sid), t = this.bridge.tunnelStatus();
            return this.say(id, `Bridge: hidup\nSession: ${sid || 'belum dipilih'}\nExtension: ${this.bridge.isSessionActive(s) ? 'terhubung' : 'offline/basi'}\nChat: ${s?.info?.chatId || '-'}\nKarakter: ${s?.info?.character || '-'}\nHeartbeat: ${s?.lastPollAt ? Math.round((Date.now() - s.lastPollAt) / 1000) + ' detik lalu' : '-'}\nTunnel: ${t.url || (t.running ? 'menyiapkan URL' : 'mati')}\nTugas aktif: ${jobs.list(sid).filter(j => j.status === 'running').length}`, this.menu());
        }
        if (page === 'session') {
            const entries = [...this.bridge.sessions].filter(([, s]) => this.bridge.isSessionActive(s));
            // Opaque short callback token avoids Telegram's 64-byte limit for long session IDs.
            for (const [key, choice] of this.confirmations) if (choice.expiresAt < Date.now()) this.confirmations.delete(key);
            const keyboard = entries.slice(0, 30).map(([sid, s]) => {
                const token = crypto.randomBytes(8).toString('hex');
                this.confirmations.set(`${id}:session:${token}`, { sid, expiresAt: Date.now() + 600000 });
                return [{ text: `${s.info.character || sid.slice(-8)}`, callback_data: `s:${token}` }];
            });
            return this.say(id, entries.length ? 'Pilih session untuk kendali Telegram:' : 'Tidak ada extension aktif.', keyboard);
        }
        if (page === 'roleplay') return this.say(id, '/takeover instruksi — model menulis satu giliran sebagai user.\n/send pesan — kirim teksmu langsung.\n/stop — batalkan.\nPilih model pengendali dan pelapor di menu Penyedia.', this.menu());
        if (page === 'jobs') {
            for (const j of jobs.list(this.session(id)).slice(0, 5)) await this.say(id, `${j.id}\n${j.status} · ${j.stage}\n${j.report || j.error || ''}`, [[{ text: 'Lihat balasan', callback_data: `j:reply:${j.id}` }, { text: 'Stop', callback_data: `j:stop:${j.id}` }]]);
            return;
        }
        if (page === 'providers') {
            const data = providers.list();
            await this.say(id, 'Profil dibuat di dashboard; key tidak dimasukkan melalui Telegram. Pilih model per tugas:');
            for (const p of data.profiles) {
                // provider UUID and short role keep callbacks below 64 bytes.
                await this.say(id, `${p.name} · ${p.defaultModel || p.type}`, [[{ text: 'Pengendali', callback_data: `p:c:${p.id}` }, { text: 'Bot', callback_data: `p:t:${p.id}` }, { text: 'Perbaikan', callback_data: `p:i:${p.id}` }]]);
            } return;
        }
        if (page === 'tunnel') return this.say(id, `URL global: ${this.bridge.tunnelStatus().url || this.bridge.tunnelStatus().error || 'belum tersedia'}\nQuick Tunnel bersifat sementara; token bridge tetap wajib.`, [[{ text: 'Buat URL', callback_data: 't:start' }, { text: 'Periksa', callback_data: 'm:tunnel' }, { text: 'Matikan', callback_data: 't:stop' }]]);
        if (page === 'approvals') {
            const approvals = this.bridge.listApprovals().filter(a => a.sessionId === this.session(id));
            if (!approvals.length) return this.say(id, 'Tidak ada persetujuan pending.');
            for (const a of approvals) await this.notifyApproval(a, id); return;
        }
        if (page === 'improvements') {
            await this.say(id, 'Mulai dengan /improve tujuan. Apply hanya tersedia setelah tes sandbox lulus.');
            for (const p of improvement.list().filter(p => p.sessionId === this.session(id)).slice(0, 4)) await this.say(id, `${p.id}\n${p.status}\n${p.summary || p.instruction}\n${p.tests?.output?.slice(-800) || p.error || ''}`, [
                [{ text: 'Diff lengkap', callback_data: `i:diff:${p.id}` }],
                ...(p.status === 'ready' ? [[{ text: 'Setujui Apply', callback_data: `i:apply:${p.id}:${p.patchHash.slice(0, 10)}` }]] : []),
                [{ text: 'Batalkan', callback_data: `i:cancel:${p.id}` }, { text: 'Rollback', callback_data: `i:rollback:${p.id}` }],
            ]); return;
        }
    }
    async onCallback(query) {
        const id = String(query.message?.chat?.id || '');
        if (query.message?.chat?.type !== 'private' || !this.isPaired(id, query.from?.id)) return this.api('answerCallbackQuery', { callback_query_id: query.id, text: 'Akses ditolak' });
        await this.api('answerCallbackQuery', { callback_query_id: query.id });
        const [kind, verb, key, digest] = String(query.data || '').split(':');
        if (kind === 'm') return this.show(id, verb);
        if (kind === 's') {
            const choice = this.confirmations.get(`${id}:session:${verb}`);
            if (!choice || choice.expiresAt < Date.now() || !this.bridge.isSessionActive(this.bridge.sessions.get(choice.sid))) throw new Error('Pilihan session kedaluwarsa/offline; buka menu lagi');
            this.confirmations.delete(`${id}:session:${verb}`);
            this.bindings[id].sessionId = choice.sid; this.saveChats(); return this.show(id, 'status');
        }
        if (kind === 't') {
            const result = verb === 'start' ? this.bridge.startTunnel() : this.bridge.stopTunnel();
            if (!result.ok) throw new Error(result.error);
            if (verb === 'start' && !result.url) this.tunnelSubscribers.add(id);
            return this.show(id, 'tunnel');
        }
        if (kind === 'p') { this.bridge.runtime.providers.role({ c: 'controller', t: 'telegram', i: 'improvement' }[verb], key); return this.say(id, 'Penyedia untuk peran tersebut disimpan.'); }
        if (kind === 'a') {
            const a = this.bridge.approvals.get(key);
            if (!a || a.sessionId !== this.session(id)) throw new Error('Approval bukan milik session ini');
            if (verb === 'details') {
                await this.sendTextDocument(id, `approval-${a.id}.txt`, JSON.stringify({ action: a.actionId, session: a.sessionId, payload: a.payload, expiresAt: a.expiresAt }, null, 2));
                return this.say(id, 'Tinjau payload lengkap pada dokumen sebelum memutuskan.', [[{ text: 'Setujui', callback_data: `a:yes:${a.id}` }, { text: 'Tolak', callback_data: `a:no:${a.id}` }]]);
            }
            const result = this.bridge.decideApproval({ requestId: key, decision: verb === 'yes' ? 'approved' : 'rejected', decidedBy: `telegram:${query.from.id}` });
            return this.say(id, result.ok ? `Approval ${result.status}` : result.error);
        }
        if (kind === 'j') {
            const j = this.bridge.runtime.jobs.list(this.session(id)).find(j => j.id === key);
            if (!j) throw new Error('Job tidak ditemukan');
            if (verb === 'stop') this.bridge.runtime.jobs.cancel(key);
            return this.say(id, verb === 'reply' ? j.reply?.content || j.report || 'Belum ada balasan' : 'Permintaan pembatalan dikirim.');
        }
        if (kind === 'i') {
            const worker = this.bridge.runtime.improvement, p = worker.list().find(p => p.id === key && p.sessionId === this.session(id));
            if (!p) throw new Error('Proposal tidak ditemukan');
            if (verb === 'diff') return this.sendDiff(id, p);
            if (verb === 'cancel') { worker.cancel(key); return this.say(id, 'Proposal dibatalkan.'); }
            if (this.bridge.runtime.jobs.running.size) throw new Error('Hentikan roleplay sebelum mengubah extension');
            if (verb === 'apply') {
                if (p.patchHash?.slice(0, 10) !== digest) throw new Error('Patch berubah; tinjau kembali');
                worker.apply({ id: key, patchHash: p.patchHash, actor: `telegram:${query.from.id}` });
            } else if (verb === 'rollback') {
                if (digest !== 'confirm') return this.say(id, 'Pulihkan backup sebelum Apply? Perubahan setelah Apply akan diperiksa dahulu.', [[{ text: 'Konfirmasi rollback', callback_data: `i:rollback:${key}:confirm` }]]);
                worker.rollback({ id: key, actor: `telegram:${query.from.id}` });
            }
            return this.say(id, `Proposal ${p.status}. Reload SillyTavern jika diperlukan.`);
        }
    }
    async sendDiff(id, p) {
        if (!p.changes?.length) return this.say(id, 'Belum ada perubahan untuk ditinjau.');
        const text = (p.changes || []).map(c => `FILE ${c.path}\nSEBELUM\n${c.before}\nSESUDAH\n${c.content}`).join('\n\n');
        return this.sendTextDocument(id, `proposal-${p.id}.txt`, text);
    }
    async sendTextDocument(id, filename, text) {
        const form = new FormData(); form.set('chat_id', id); form.set('document', new Blob([text], { type: 'text/plain' }), filename);
        const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
        if (!(await res.json()).ok) throw new Error('Gagal kirim dokumen review');
    }
    async notifyApproval(a, chatId) {
        for (const id of chatId ? [chatId] : [...this.authorizedChats]) {
            if (this.bindings[id]?.sessionId !== a.sessionId) continue;
            const payload = JSON.stringify(a.payload);
            await this.say(id, `Persetujuan diperlukan\n${a.actionId}\n${a.reason}\nTarget session: ${a.sessionId}\nPayload: ${payload.slice(0, 2200)}${payload.length > 2200 ? '\n… Buka payload lengkap untuk melanjutkan review.' : ''}\nBerlaku sampai ${new Date(a.expiresAt).toISOString()}`, [[
                payload.length > 2200 ? { text: 'Payload lengkap', callback_data: `a:details:${a.id}` } : { text: 'Setujui', callback_data: `a:yes:${a.id}` },
                { text: 'Tolak', callback_data: `a:no:${a.id}` },
            ]]);
        }
    }
    async flushNotifications() {
        if (this.flushing) return; this.flushing = true;
        try {
            for (const type of ['jobs', 'improvement']) {
                const store = this.bridge.runtime?.[type]?.store; if (!store) continue;
                for (const n of store.data.notifications.filter(n => n.state === 'pending')) {
                    const item = (store.data.jobs || store.data.proposals).find(j => j.id === n.id);
                    if (!item) { n.state = 'skipped'; continue; }
                    const targets = [...this.authorizedChats].filter(id => this.bindings[id]?.sessionId === n.sessionId && (!n.actor?.startsWith('telegram:') || n.actor === `telegram:${id}`));
                    n.delivered ||= [];
                    for (const id of targets.filter(id => !n.delivered.includes(id))) {
                        const label = type === 'jobs' ? 'Tugas' : 'Self-improvement';
                        await this.say(id, `${label} ${item.id}\nStatus: ${item.status}\n${item.report || item.error || item.summary || item.stage}\n${type === 'improvement' ? 'Buka menu Self-improvement untuk diff dan hasil tes.' : ''}`, this.menu());
                        n.delivered.push(id); store.save();
                    }
                    if (targets.length) n.state = 'delivered';
                }
                store.data.notifications = store.data.notifications.slice(-200); store.save();
            }
        } finally { this.flushing = false; }
    }
}
module.exports = { KesatriaTelegramBot };
