/** Correlate a native generation with new messages in the same chat. */
export class GenerationMonitor {
    constructor({ getContext, eventSource, eventTypes, now = () => Date.now() }) {
        this.getContext = getContext; this.now = now; this.active = false;
        this.started = 0; this.ended = 0; this.stopped = 0; this.lastEvent = 0; this.unbind = [];
        for (const [name, fn] of [
            ['GENERATION_STARTED', (type, options, dryRun) => { if (type === 'quiet' || dryRun) return; this.active = true; this.started++; this.lastEvent = this.now(); }],
            ['GENERATION_ENDED', () => { this.active = false; this.ended++; this.lastEvent = this.now(); }],
            ['GENERATION_STOPPED', () => { this.active = false; this.stopped++; this.lastEvent = this.now(); }],
            ['MESSAGE_RECEIVED', () => { this.lastEvent = this.now(); }],
        ]) {
            const event = eventTypes?.[name];
            if (event && eventSource?.on) { eventSource.on(event, fn); this.unbind.push(() => eventSource.removeListener?.(event, fn)); }
        }
        this.supported = Boolean(eventTypes?.GENERATION_STARTED && eventTypes?.GENERATION_ENDED && eventSource?.on);
    }
    baseline() {
        const context = this.getContext();
        return { chatId: context.chatId, chat: context.chat, length: context.chat.length, started: this.started, ended: this.ended, stopped: this.stopped };
    }
    async wait(baseline, text, { signal, timeoutMs = 600000, waitForReply = true } = {}) {
        const until = this.now() + timeoutMs;
        while (this.now() < until) {
            signal?.throwIfAborted();
            const context = this.getContext();
            if (context.chatId !== baseline.chatId || context.chat !== baseline.chat) throw new Error('Chat berubah selama pekerjaan');
            if (this.stopped > baseline.stopped) throw new Error('Generation dihentikan');
            const added = context.chat.slice(baseline.length);
            const user = added.findIndex(m => m.is_user && String(m.mes).trim() === text);
            if (user >= 0 && !waitForReply) return { verified: true, sentMessage: text, reply: null };
            const replies = user < 0 ? [] : added.slice(user + 1).filter(m => !m.is_user && !m.is_system && String(m.mes || '').trim());
            // The native terminal event, a new user message, and new replies are all required.
            if (replies.length && this.started > baseline.started && this.ended > baseline.ended && !this.active && this.now() - this.lastEvent >= 800) {
                const normalized = replies.map(m => ({ name: m.name, content: m.mes, role: 'assistant' }));
                return { verified: true, sentMessage: text, reply: normalized.at(-1), replies: normalized };
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Batas waktu monitor tercapai; balasan belum terverifikasi');
    }
    dispose() { this.unbind.forEach(fn => fn()); }
}
