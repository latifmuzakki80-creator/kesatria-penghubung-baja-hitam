/**
 * Google Gemini provider adapter.
 * Uses AI Studio REST API (generateContent).
 */

export class GeminiProvider {
    constructor(config) {
        this.id = config.id;
        this.name = config.name;
        this.apiKey = config.apiKey || '';
        this.defaultModel = config.defaultModel || 'gemini-2.0-flash-exp';
        this.baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    }

    async test() {
        const startedAt = performance.now();
        const response = await fetch(
            `${this.baseUrl}/models?key=${this.apiKey}`,
            { signal: AbortSignal.timeout(10000) }
        );
        const latency = Math.round(performance.now() - startedAt);

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
        }

        const data = await response.json();
        const models = Array.isArray(data?.models) ? data.models.map(m => m.name?.replace('models/', '')).filter(Boolean) : [];
        return { ok: true, latency, models };
    }

    async chat({ messages, model, temperature, maxTokens, signal }) {
        const targetModel = model || this.defaultModel;

        // Convert OpenAI-style messages to Gemini format
        const contents = [];
        let systemInstruction = null;

        for (const msg of messages) {
            if (msg.role === 'system') {
                systemInstruction = { parts: [{ text: msg.content }] };
            } else {
                contents.push({
                    role: msg.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: msg.content }],
                });
            }
        }

        const body = {
            contents,
            generationConfig: {
                temperature,
                maxOutputTokens: maxTokens,
            },
        };

        if (systemInstruction) body.systemInstruction = systemInstruction;

        // Remove undefined
        Object.keys(body.generationConfig).forEach(key =>
            body.generationConfig[key] === undefined && delete body.generationConfig[key]
        );

        const response = await fetch(
            `${this.baseUrl}/models/${targetModel}:generateContent?key=${this.apiKey}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal,
            }
        );

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
        }

        const data = await response.json();
        const content = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';

        return {
            content,
            usage: data?.usageMetadata || null,
            model: targetModel,
            finishReason: data?.candidates?.[0]?.finishReason || null,
        };
    }
}
