/**
 * OpenAI-compatible provider adapter.
 * Works for VansRouter, 9router, DeepSeek, OpenRouter, Groq, dll.
 */

export class OpenAICompatProvider {
    constructor(config) {
        this.id = config.id;
        this.name = config.name;
        this.baseUrl = (config.baseUrl || '').replace(/\/+$/, '');
        this.apiKey = config.apiKey || '';
        this.defaultModel = config.defaultModel || '';
        this.extraHeaders = config.extraHeaders || {};
    }

    headers() {
        const headers = {
            'Content-Type': 'application/json',
            ...this.extraHeaders,
        };
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
        return headers;
    }

    async test() {
        const startedAt = performance.now();
        const response = await fetch(`${this.baseUrl}/models`, {
            headers: this.headers(),
            signal: AbortSignal.timeout(10000),
        });
        const latency = Math.round(performance.now() - startedAt);

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
        }

        const data = await response.json();
        const models = Array.isArray(data?.data) ? data.data.map(m => m.id).filter(Boolean) : [];
        return { ok: true, latency, models };
    }

    async chat({ messages, model, temperature, maxTokens, stream = false, signal, onToken }) {
        const body = {
            model: model || this.defaultModel,
            messages,
            temperature,
            max_tokens: maxTokens,
            stream,
        };

        // Remove undefined fields
        Object.keys(body).forEach(key => body[key] === undefined && delete body[key]);

        const response = await fetch(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: this.headers(),
            body: JSON.stringify(body),
            signal,
        });

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
        }

        if (!stream) {
            const data = await response.json();
            return {
                content: data?.choices?.[0]?.message?.content || '',
                usage: data?.usage || null,
                model: data?.model || body.model,
                finishReason: data?.choices?.[0]?.finish_reason || null,
            };
        }

        // Streaming via SSE
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullContent = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const payload = trimmed.slice(5).trim();
                if (payload === '[DONE]') continue;

                try {
                    const json = JSON.parse(payload);
                    const delta = json?.choices?.[0]?.delta?.content || '';
                    if (delta) {
                        fullContent += delta;
                        if (onToken) onToken(delta, fullContent);
                    }
                } catch {
                    // Skip malformed chunks
                }
            }
        }

        return { content: fullContent, usage: null, model: body.model, finishReason: 'stop' };
    }
}
