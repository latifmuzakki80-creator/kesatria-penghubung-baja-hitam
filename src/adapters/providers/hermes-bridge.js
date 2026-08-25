/**
 * Hermes terminal bridge provider.
 * Delegates chat ke Hermes agent di terminal lokal lewat bridge yang sudah ada.
 * Stub untuk sekarang — implementasi penuh di Fase 5.
 */

export class HermesBridgeProvider {
    constructor(config, dependencies) {
        this.id = config.id;
        this.name = config.name;
        this.bridgeClient = dependencies.bridgeClient;
    }

    async test() {
        if (!this.bridgeClient) {
            throw new Error('Bridge client not initialized');
        }
        const state = this.bridgeClient.state || {};
        if (state.status !== 'connected') {
            throw new Error(`Bridge not connected (status: ${state.status || 'unknown'})`);
        }
        return {
            ok: true,
            latency: state.latency || 0,
            note: 'Hermes bridge active — chat delegation ready',
        };
    }

    async chat({ messages, signal }) {
        // TODO Fase 5: kirim request lewat bridge ke Hermes terminal
        // Hermes proses → balikin hasil
        throw new Error('Hermes bridge provider not implemented yet (Fase 5)');
    }
}
