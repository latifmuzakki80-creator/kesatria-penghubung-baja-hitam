/**
 * Provider Registry — manages saved providers and active selection.
 */

import { OpenAICompatProvider } from '../../adapters/providers/openai-compat.js';
import { SillyTavernProvider } from '../../adapters/providers/sillytavern.js';
import { GeminiProvider } from '../../adapters/providers/gemini.js';
import { HermesBridgeProvider } from '../../adapters/providers/hermes-bridge.js';

export class ProviderRegistry {
    constructor({ getSettings, saveSettings, dependencies }) {
        this.getSettings = getSettings;
        this.saveSettings = saveSettings;
        this.dependencies = dependencies;
    }

    list() {
        const providers = this.getSettings().providers || [];
        return providers.map(p => ({
            id: p.id,
            name: p.name,
            type: p.type,
            defaultModel: p.defaultModel || '',
            isDefault: p.id === this.getSettings().activeProviderId,
        }));
    }

    get(providerId) {
        const providers = this.getSettings().providers || [];
        return providers.find(p => p.id === providerId);
    }

    getActive() {
        const activeId = this.getSettings().activeProviderId;
        if (!activeId) return null;
        return this.get(activeId);
    }

    instantiate(providerId) {
        const config = this.get(providerId);
        if (!config) throw new Error(`Provider not found: ${providerId}`);

        switch (config.type) {
            case 'openai-compat':
                return new OpenAICompatProvider(config);
            case 'sillytavern':
                return new SillyTavernProvider(config, this.dependencies);
            case 'gemini':
                return new GeminiProvider(config);
            case 'hermes-bridge':
                return new HermesBridgeProvider(config, this.dependencies);
            default:
                throw new Error(`Unknown provider type: ${config.type}`);
        }
    }

    add(config) {
        const settings = this.getSettings();
        if (!settings.providers) settings.providers = [];

        const id = config.id || `provider-${Date.now()}`;
        if (settings.providers.some(p => p.id === id)) {
            throw new Error(`Provider ID already exists: ${id}`);
        }

        const provider = { id, ...config };
        settings.providers.push(provider);

        // Auto-set as active if first provider
        if (settings.providers.length === 1) {
            settings.activeProviderId = id;
        }

        this.saveSettings();
        return provider;
    }

    update(providerId, patch) {
        const settings = this.getSettings();
        const provider = settings.providers?.find(p => p.id === providerId);
        if (!provider) throw new Error(`Provider not found: ${providerId}`);

        Object.assign(provider, patch);
        this.saveSettings();
        return provider;
    }

    remove(providerId) {
        const settings = this.getSettings();
        const index = settings.providers?.findIndex(p => p.id === providerId) ?? -1;
        if (index === -1) throw new Error(`Provider not found: ${providerId}`);

        settings.providers.splice(index, 1);

        // Clear active if removed
        if (settings.activeProviderId === providerId) {
            settings.activeProviderId = settings.providers[0]?.id || null;
        }

        this.saveSettings();
    }

    setActive(providerId) {
        const settings = this.getSettings();
        if (!settings.providers?.some(p => p.id === providerId)) {
            throw new Error(`Provider not found: ${providerId}`);
        }
        settings.activeProviderId = providerId;
        this.saveSettings();
    }

    async test(providerId) {
        const provider = this.instantiate(providerId);
        return await provider.test();
    }
}
