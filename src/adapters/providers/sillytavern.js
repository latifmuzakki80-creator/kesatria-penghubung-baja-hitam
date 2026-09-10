/**
 * SillyTavern provider adapter.
 * Uses SillyTavern's built-in generateQuietPrompt — ikut preset ST aktif.
 * Thinking effort / streaming tidak bisa diatur dari sini.
 */

export class SillyTavernProvider {
    constructor(config, dependencies) {
        this.id = config.id;
        this.name = config.name;
        this.generateQuietPrompt = dependencies.generateQuietPrompt;
        this.getContext = dependencies.getContext;
    }

    async test() {
        const startedAt = performance.now();
        try {
            const context = this.getContext();
            const preset = context?.presetSettings || {};
            const latency = Math.round(performance.now() - startedAt);
            return {
                ok: true,
                latency,
                model: preset.model || 'unknown',
                preset: preset.preset || 'default',
                note: 'Uses active SillyTavern preset — no custom model selection',
            };
        } catch (error) {
            throw new Error(`SillyTavern context unavailable: ${error.message}`);
        }
    }

    async chat({ messages, signal }) {
        // Convert chat messages to single prompt string
        const prompt = messages
            .map(msg => {
                const role = msg.role === 'assistant' ? 'Assistant' : msg.role === 'system' ? 'System' : 'User';
                return `${role}: ${msg.content}`;
            })
            .join('\n\n');

        const response = await this.generateQuietPrompt({ quietPrompt: prompt });
        return {
            content: response || '',
            usage: null,
            model: 'sillytavern-active-preset',
            finishReason: 'stop',
        };
    }
}
