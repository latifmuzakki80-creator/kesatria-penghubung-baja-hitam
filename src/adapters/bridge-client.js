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
    constructor({ getSettings, onRequest, onEvent, onState, logger } = {}) {
        this.getSettings = getSettings;
        this.onRequest = onRequest;
        this.onEvent = onEvent;
        this.inFlight = new Set();
        this.completed = new Set();
        this.controllers = new Set();
        this.epoch = 0;
        this.onState = onState || (() => {});
        this.logger = logger || (() => {});
        this.running = false;
        this.timer = null;
        this.controller = null;
        this.failureCount = 0;
        this.bridgeId = null;
        this.verifiedEndpoints = new Map();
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

        const epoch = this.epoch;
        const method = String(options.method || 'GET').toUpperCase();
        let requestId;
        try { requestId = JSON.parse(options.body || '{}').requestId; } catch { /* not a replayable JSON command */ }
        const replayable = method === 'GET' || ['/register', '/ack', '/response', '/approval/request', '/approval/sync'].includes(path)
            || path === '/v4/jobs/start' && Boolean(requestId);
        let lastNetworkError = null;
        for (const baseUrl of order) {
            let requestSent = false;
            const controller = new AbortController();
            if (epoch !== this.epoch) throw new DOMException('Connection stopped', 'AbortError');
            this.controller = controller;
            this.controllers.add(controller);
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const startedAt = performance.now();

            try {
                // Validate alternative URLs against the same bridge before sending the bearer token.
                if (!this.verifiedEndpoints.has(baseUrl)) {
                    const healthResponse = await fetch(`${baseUrl}/health`, { signal: controller.signal, headers: { Accept: 'application/json' }, redirect: 'error' });
                    if (!healthResponse.ok) throw new Error('Endpoint bridge health gagal');
                    const health = await healthResponse.json();
                    if (!health.bridgeId) throw new Error('Bridge v4 diperlukan');
                    if (this.bridgeId && health.bridgeId !== this.bridgeId) throw new Error('URL alternatif mengarah ke bridge berbeda');
                    this.bridgeId = health.bridgeId; this.verifiedEndpoints.set(baseUrl, health.bridgeId);
                }
                requestSent = true;
                const response = await fetch(`${baseUrl}${path}`, {
                    ...options,
                    headers: this.headers(options.headers),
                    signal: controller.signal,
                    redirect: 'error',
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
                    const error = new Error(data?.error || data?.message || `Bridge HTTP ${response.status}`);
                    error.status = response.status;
                    throw error;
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
                if (requestSent && !replayable) throw new Error('Hasil permintaan belum dapat dipastikan. Periksa status sebelum mencoba lagi.', { cause: error });
                lastNetworkError = error;
                this.logger('warn', `Endpoint ${baseUrl} tidak tembus (${error.message}); coba jalur lain…`);
            } finally {
                this.controllers.delete(controller);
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
                protocol: 'kesatria/4',
                client: 'sillytavern-extension',
                mode: settings.mode,
                chatId: settings.chatId,
                character: settings.character,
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

        this.epoch += 1;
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
        this.epoch += 1;
        this.running = false;
        for (const controller of this.controllers) controller.abort();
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

            const events = Array.isArray(data?.events) ? data.events : [];
            if (!events.some(e => e.type === 'action_request') && data?.request) events.push({ type: 'action_request', request: data.request });
            const ack = async event => {
                if (event.eventId) await this.fetchJson('/ack', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId: settings.sessionId, eventIds: [event.eventId] }),
                });
            };
            for (const event of events) {
                const id = event.eventId || event.request?.request_id;
                if (this.completed.has(id)) { void ack(event).catch(() => {}); continue; }
                if (this.inFlight.has(id)) continue;
                this.inFlight.add(id);
                // Receiving approval/cancel must never wait for the action it controls.
                void Promise.resolve().then(() => event.type === 'action_request'
                    ? this.onRequest(event.request) : this.onEvent?.(event))
                    .then(async () => {
                        this.completed.add(id);
                        if (this.completed.size > 500) this.completed.delete(this.completed.values().next().value);
                        await ack(event);
                    }).catch(err => this.logger('error', `Event: ${err.message}`))
                    .finally(() => this.inFlight.delete(id));
            }

            this.schedule(Math.max(750, Number(settings.pollingInterval) || 2000));
        } catch (error) {
            if (!this.running) return;
            if (error.status === 404) {
                try { await this.register(); this.schedule(0); return; } catch { /* show registration failure next poll */ }
            }
            this.failureCount += 1;
            const base = Math.max(1000, Number(settings.pollingInterval) || 2000);
            const backoff = Math.min(30000, base * (2 ** Math.min(this.failureCount - 1, 4)));
            this.setState({ status: 'error', lastError: error.message, latency: null });
            this.logger('error', `Bridge poll failed; retry in ${Math.round(backoff / 1000)}s: ${error.message}`);
            this.schedule(backoff);
        }
    }

    async sendResponse(payload) {
        const { data } = await this.fetchJson('/response', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!data?.ok) throw new Error(data?.error || 'Bridge menolak hasil aksi');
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
