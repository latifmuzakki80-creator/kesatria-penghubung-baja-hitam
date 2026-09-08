const DEFAULT_HEADERS = {
    Accept: 'application/json',
    'ngrok-skip-browser-warning': 'true',
    'Bypass-Tunnel-Reminder': 'true',
};

function trimUrl(url = '') {
    return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * BridgeClient — konektor extension ke bridge.
 *
 * Fase 5.5: dukung DUA jalur sekaligus (mis. lokal http://127.0.0.1:8787 dan
 * cadangan Cloudflare tunnel untuk akses antar perangkat). Urutan coba:
 * endpoint aktif terakhir yang sehat → lokal → remote → legacy bridgeUrl.
 * Failover hanya untuk kegagalan jaringan; error HTTP (404/401) tidak pindah jalur.
 */
export class BridgeClient {
    constructor({ getSettings, onRequest, onState, logger } = {}) {
        this.getSettings = getSettings;
        this.onRequest = onRequest;
        this.onState = onState || (() => {});
        this.logger = logger || (() => {});
        this.running = false;
        this.timer = null;
        this.controller = null;
        this.failureCount = 0;
        this.activeEndpoint = null; // URL yang sedang dipakai
        this.state = {
            status: 'offline',
            latency: null,
            lastError: '',
            connectedAt: null,
            lastPollAt: null,
            pollCount: 0,
            activeEndpoint: null,
        };
    }

    endpoints() {
        const settings = this.getSettings();
        const list = [
            settings.bridgeUrlLocal,
            settings.bridgeUrlRemote,
            settings.bridgeUrl, // legacy, tetap didukung
        ].map(trimUrl).filter(Boolean);
        return [...new Set(list)];
    }

    headers(extra = {}) {
        const settings = this.getSettings();
        const headers = { ...DEFAULT_HEADERS, ...extra };
        if (settings.authToken) headers.Authorization = `Bearer ${settings.authToken}`;
        return headers;
    }

    setState(patch) {
        this.state = { ...this.state, ...patch };
        this.onState({ ...this.state });
    }

    /**
     * Fetch ke endpoint aktif. Kalau jaringan gagal, coba endpoint lain secara
     * berurutan. Endpoint pertama yang sukses jadi activeEndpoint.
     */
    async fetchJson(path, options = {}, timeoutMs = 15000) {
        const endpoints = this.endpoints();
        if (!endpoints.length) throw new Error('Bridge URL is empty');

        // Endpoint aktif dicoba duluan, sisanya mengikuti urutan lokal → remote → legacy.
        const order = this.activeEndpoint && endpoints.includes(this.activeEndpoint)
            ? [this.activeEndpoint, ...endpoints.filter(url => url !== this.activeEndpoint)]
            : endpoints;

        let lastNetworkError = null;
        for (const baseUrl of order) {
            const controller = new AbortController();
            this.controller = controller;
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const startedAt = performance.now();

            try {
                const response = await fetch(`${baseUrl}${path}`, {
                    ...options,
                    headers: this.headers(options.headers),
                    signal: controller.signal,
                });

                const latency = Math.round(performance.now() - startedAt);
                const contentType = response.headers.get('content-type') || '';
                const data = contentType.includes('application/json') ? await response.json() : null;

                if (!response.ok) {
                    // Error protokol — endpoint reachable, jangan failover.
                    if (this.activeEndpoint !== baseUrl) {
                        this.activeEndpoint = baseUrl;
                        this.setState({ activeEndpoint: baseUrl });
                        this.logger('info', `Bridge endpoint switched: ${baseUrl}`);
                    }
                    throw new Error(data?.message || `Bridge HTTP ${response.status}`);
                }

                if (this.activeEndpoint !== baseUrl) {
                    this.activeEndpoint = baseUrl;
                    this.setState({ activeEndpoint: baseUrl });
                    this.logger('success', `Bridge endpoint switched: ${baseUrl}`);
                }
                return { data, latency, response, endpoint: baseUrl };
            } catch (error) {
                const isNetworkError = error.name === 'TypeError' || error.name === 'AbortError';
                if (!isNetworkError) throw error;
                lastNetworkError = error;
                this.logger('warn', `Endpoint ${baseUrl} tidak tembus (${error.message}); coba jalur lain…`);
            } finally {
                clearTimeout(timeoutId);
                if (this.controller === controller) this.controller = null;
            }
        }

        throw lastNetworkError || new Error('Bridge unreachable');
    }

    async register() {
        const settings = this.getSettings();
        const query = new URLSearchParams({ session: settings.sessionId });
        await this.fetchJson(`/register?${query}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                protocol: 'kesatria/3',
                client: 'sillytavern-extension',
                mode: settings.mode,
                capabilities: settings.capabilities || [],
            }),
        });
    }

    async test() {
        const { data, latency, endpoint } = await this.fetchJson('/health', {}, 10000);
        return { ...(data || {}), latency, endpoint };
    }

    async start() {
        this.stop({ silent: true });
        const settings = this.getSettings();
        if (!this.endpoints().length) throw new Error('Bridge URL is empty');

        this.running = true;
        this.failureCount = 0;
        this.setState({ status: 'connecting', lastError: '' });

        try {
            await this.register();
        } catch (error) {
            this.logger('warn', `Registration failed: ${error.message}`);
        }

        this.schedule(0);
    }

    stop({ silent = false } = {}) {
        this.running = false;
        clearTimeout(this.timer);
        this.timer = null;
        this.controller?.abort();
        this.controller = null;
        this.failureCount = 0;
        this.setState({
            status: 'offline',
            latency: null,
            connectedAt: null,
            lastError: silent ? this.state.lastError : '',
        });
    }

    schedule(delay) {
        clearTimeout(this.timer);
        if (!this.running) return;
        this.timer = setTimeout(() => void this.poll(), delay);
    }

    async poll() {
        if (!this.running) return;
        const settings = this.getSettings();
        const query = new URLSearchParams({ session_id: settings.sessionId });

        try {
            const { data, latency } = await this.fetchJson(`/poll?${query}`, {}, Math.max(10000, settings.pollingInterval * 4));
            const wasConnected = this.state.status === 'connected';
            this.failureCount = 0;
            this.setState({
                status: 'connected',
                latency,
                lastError: '',
                connectedAt: this.state.connectedAt || Date.now(),
                lastPollAt: Date.now(),
                pollCount: this.state.pollCount + 1,
            });

            if (!wasConnected) {
                this.logger('success', `Bridge connected (${latency}ms)`);
                // Sesinya mungkin hilang di bridge setelah reconnect — daftar ulang diam-diam.
                try { await this.register(); } catch { /* coba lagi di poll berikutnya */ }
            }

            if (data?.has_pending_request && data.request) {
                await this.onRequest(data.request);
            }

            for (const event of (Array.isArray(data?.events) ? data.events : [])) {
                if (event?.type === 'action_request') continue; // sudah lewat data.request
                try { this.onEvent?.(event); } catch (err) {
                    this.logger('error', `Event handler failed: ${err.message}`);
                }
            }

            this.schedule(Math.max(750, Number(settings.pollingInterval) || 2000));
        } catch (error) {
            if (!this.running) return;
            this.failureCount += 1;
            const base = Math.max(1000, Number(settings.pollingInterval) || 2000);
            const backoff = Math.min(30000, base * (2 ** Math.min(this.failureCount - 1, 4)));
            this.setState({ status: 'error', lastError: error.message, latency: null });
            this.logger('error', `Bridge poll failed; retry in ${Math.round(backoff / 1000)}s: ${error.message}`);
            this.schedule(backoff);
        }
    }

    async sendResponse(payload) {
        await this.fetchJson('/response', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
    }

    /**
     * Push notifikasi ke bridge (diteruskan ke Telegram). Fire-and-forget;
     * gagal hanya log, tidak pernah mengganggu chat SillyTavern.
     */
    async notify({ kind = 'info', title = '', text = '', meta = null } = {}) {
        try {
            await this.fetchJson('/notify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind, title, text, meta, session_id: this.getSettings().sessionId }),
            }, 8000);
        } catch (error) {
            this.logger('warn', `Notify gagal: ${error.message}`);
        }
    }
}
