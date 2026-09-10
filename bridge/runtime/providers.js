'use strict';
const { randomUUID } = require('crypto');
const { Store } = require('./store');
class Providers {
    constructor({ file, bridge, fetchImpl = fetch }) {
        this.store = new Store(file, { profiles: [], roles: {} });
        this.bridge = bridge;
        this.fetch = fetchImpl;
    }
    list() {
        return { profiles: this.store.data.profiles.map(({ apiKey, ...p }) => ({ ...p, hasKey: Boolean(apiKey) })), roles: this.store.data.roles };
    }
    save(profile) {
        if (!['openai-compat', 'gemini', 'sillytavern'].includes(profile.type)) throw new Error('Adapter belum didukung');
        if (!String(profile.name || '').trim()) throw new Error('Nama penyedia wajib diisi');
        if (profile.type === 'openai-compat') {
            const url = new URL(profile.baseUrl);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('URL provider invalid');
        }
        const all = this.store.data.profiles;
        const index = all.findIndex(p => p.id === profile.id);
        const previous = all[index] || {};
        const destinationChanged = previous.type && (previous.type !== profile.type || (profile.type === 'openai-compat' && new URL(previous.baseUrl).origin !== new URL(profile.baseUrl).origin));
        if (destinationChanged && previous.apiKey && !profile.apiKey) throw new Error('Tujuan provider berubah; masukkan key baru atau buat profil terpisah');
        const next = {
            id: previous.id || randomUUID(), name: String(profile.name).slice(0, 100), type: profile.type,
            baseUrl: String(profile.baseUrl || '').replace(/\/+$/, ''), defaultModel: String(profile.defaultModel || ''),
            apiKey: profile.apiKey === undefined || profile.apiKey === '' ? previous.apiKey || '' : String(profile.apiKey),
            maxTokens: Math.min(16000, Math.max(64, Number(profile.maxTokens) || 2048)),
            timeoutMs: Math.min(600000, Math.max(5000, Number(profile.timeoutMs) || 120000)),
        };
        if (index >= 0) all[index] = next; else all.push(next);
        this.store.save(); return { id: next.id };
    }
    remove(id) {
        this.store.data.profiles = this.store.data.profiles.filter(p => p.id !== id);
        for (const role of Object.keys(this.store.data.roles)) if (this.store.data.roles[role] === id) delete this.store.data.roles[role];
        this.store.save();
    }
    role(role, id) {
        if (!['controller', 'telegram', 'improvement'].includes(role)) throw new Error('Peran invalid');
        if (!this.store.data.profiles.some(p => p.id === id)) throw new Error('Provider tidak ditemukan');
        this.store.data.roles[role] = id; this.store.save();
    }
    async chat({ role, providerId, sessionId, messages, signal, maxTokens }) {
        const profile = this.store.data.profiles.find(p => p.id === (providerId || this.store.data.roles[role]));
        if (!profile) throw new Error(`Pilih penyedia untuk ${role || 'tugas'} dahulu`);
        signal?.throwIfAborted();
        const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(profile.timeoutMs)]) : AbortSignal.timeout(profile.timeoutMs);
        if (profile.type === 'sillytavern') {
            const requestId = 'model-' + randomUUID();
            const abort = () => this.bridge.addSessionEvent(sessionId, { type: 'action_cancel', requestId });
            combined.addEventListener('abort', abort, { once: true });
            try {
                const result = await this.bridge.submitAction({ sessionId, action: 'generation.quiet', payload: {
                    prompt: messages.map(m => `${m.role}: ${m.content}`).join('\n\n'),
                }, requestId, timeoutMs: profile.timeoutMs, wait: true });
                combined.throwIfAborted();
                if (!result.ok || result.response?.status !== 'success') throw new Error(result.response?.message || result.error || 'SillyTavern gagal');
                return String(result.response.data?.response || '');
            } finally { combined.removeEventListener('abort', abort); }
        }
        let url, headers, body;
        const limit = Math.min(profile.maxTokens, maxTokens || profile.maxTokens);
        if (profile.type === 'gemini') {
            if (!profile.defaultModel) throw new Error('Isi model Gemini');
            url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(profile.defaultModel)}:generateContent`;
            headers = { 'Content-Type': 'application/json', 'x-goog-api-key': profile.apiKey };
            body = { contents: messages.filter(m => m.role !== 'system').map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), systemInstruction: { parts: [{ text: messages.filter(m => m.role === 'system').map(m => m.content).join('\n') }] }, generationConfig: { maxOutputTokens: limit } };
        } else {
            if (!profile.defaultModel) throw new Error('Isi model penyedia');
            url = profile.baseUrl + '/chat/completions';
            headers = { 'Content-Type': 'application/json', ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}) };
            body = { model: profile.defaultModel, messages, max_tokens: limit, stream: false };
        }
        const response = await this.fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: combined, redirect: 'error' });
        if (!response.ok) throw new Error(`Penyedia ${profile.name}: HTTP ${response.status}`);
        const data = await response.json();
        const content = profile.type === 'gemini' ? data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') : data.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) throw new Error('Penyedia tidak mengembalikan teks');
        return content;
    }
    async test(id, sessionId) {
        const startedAt = Date.now();
        const text = await this.chat({ providerId: id, sessionId, messages: [{ role: 'user', content: 'Reply only: OK' }], maxTokens: 64 });
        return { ok: true, latency: Date.now() - startedAt, text: text.slice(0, 200) };
    }
}
module.exports = { Providers };
