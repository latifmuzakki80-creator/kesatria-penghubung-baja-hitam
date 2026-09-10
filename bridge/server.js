'use strict';
/**
 * Kesatria Bridge Server — Fase 5 (Jembatan Hermes + Telegram).
 *
 * Zero-dependency Node HTTP server yang jadi perantara:
 *   SillyTavern extension  <--poll/push-->  bridge server  <--events-->  Telegram bot / CLI Hermes
 *
 * Endpoints:
 *   GET  /health              — status server (no auth)
 *   POST /register?session=X  — extension daftarkan sesi
 *   GET  /poll?session_id=X   — extension ambil event (long-poll ~8s): action_request / approval_decision
 *   POST /response            — extension balas action_request
 *   POST /action              — CLI/Hermes minta extension jalankan aksi (opsional wait=true)
 *   POST /approval/request    — extension push permission request baru (diteruskan ke Telegram)
 *   GET  /approval/list       — CLI lihat pending approvals
 *   POST /approval/decide     — CLI/Hermes approve/reject
 *   POST /pair/code           — CLI buat kode pairing Telegram (10 menit)
 */

const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');

const PROTOCOL = 'kesatria/4';
const POLL_WAIT_MS = 8000;
const MAX_SESSION_EVENTS = 100;
const MAX_RESPONSE_HISTORY = 100;

function createId(prefix) {
    return `${prefix}-${crypto.randomUUID()}`;
}

function safeParse(body) {
    try { return JSON.parse(body || '{}'); } catch { return null; }
}

class KesatriaBridgeServer extends EventEmitter {
    constructor({
        port = 8787,
        host = '127.0.0.1',
        authToken = '',
        approvalTimeoutMs = 10 * 60 * 1000,
        logger = () => {},
        allowedOrigins = [],
        runtimeDir = null,
        bridgeId = null,
    } = {}) {
        super();
        this.port = port;
        this.host = host;
        this.authToken = authToken;
        this.approvalTimeoutMs = approvalTimeoutMs;
        this.logger = logger;
        this.allowedOrigins = new Set(allowedOrigins);
        this.bridgeId = bridgeId || crypto.randomUUID();
        this.runtimeDir = runtimeDir;
        this.actionRecords = new Map();
        this.pairAttempts = new Map();
        this.startedAt = Date.now();

        this.sessions = new Map();      // sessionId -> { info, registeredAt, lastPollAt, events: [], waiters: Set }
        this.approvals = new Map();     // requestId -> approval record
        this.approvalTimers = new Map();
        this.pairCodes = new Map();     // code -> expiresAt
        this.responseWaiters = new Map(); // requestId -> fn(response)
        this.recentResponses = [];
        this.httpServer = null;
        this.sessionActiveMs = 30 * 1000; // lastPollAt dalam 30s = session dianggap hidup
        this.tunnel = null; // { child, url, startedAt, stderrTail }
        this.cloudflaredPath = process.env.CLOUDFLARED_PATH
            || path.join(__dirname, 'tools', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
    }

    // ---------- cloudflare quick tunnel ----------

    tunnelStatus() {
        const t = this.tunnel;
        return {
            running: Boolean(t?.child && !t.child.killed && t.child.exitCode === null),
            url: t?.url || null,
            startedAt: t?.startedAt || null,
            error: t?.error || this.lastTunnelError || null,
        };
    }

    startTunnel() {
        if (!this.authToken || this.authToken.length < 24) return { ok: false, error: 'Set token bridge minimal 24 karakter sebelum membuka tunnel' };
        const current = this.tunnelStatus();
        if (current.running && current.url) return { ok: true, ...current, reused: true };
        if (current.running && !current.url) return { ok: true, ...current, reused: true };

        const exe = fs.existsSync(this.cloudflaredPath) ? this.cloudflaredPath : 'cloudflared';
        if (!fs.existsSync(this.cloudflaredPath)) {
            // fallback: cek apakah cloudflared ada di PATH nanti saat spawn gagal
            this.logger('info', `cloudflared portable tidak ditemukan di ${this.cloudflaredPath} — coba dari PATH`);
        }

        let child;
        try {
            this.lastTunnelError = null;
            const tunnelHost = this.host === '0.0.0.0' ? '127.0.0.1' : this.host === '::' ? '[::1]' : this.host;
            const tunnelPort = this.httpServer?.address()?.port || this.port;
            child = spawn(exe, ['tunnel', '--url', `http://${tunnelHost}:${tunnelPort}`, '--no-autoupdate'], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
        } catch (error) {
            return { ok: false, error: `Gagal spawn cloudflared: ${error.message}` };
        }

        const tunnel = { child, url: null, startedAt: Date.now(), stderrTail: '', error: null };
        this.tunnel = tunnel;
        const collect = (buf) => {
            const text = String(buf || '');
            tunnel.stderrTail = (tunnel.stderrTail + text).slice(-4000);
            const match = tunnel.stderrTail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            if (match && !tunnel.url) {
                tunnel.url = match[0];
                this.logger('success', `Cloudflare tunnel aktif: ${tunnel.url}`);
                this.emit('tunnel:started', { url: tunnel.url });
            }
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('error', (err) => { tunnel.error = err.message; this.lastTunnelError = 'cloudflared gagal dijalankan; periksa instalasi dan izin executable'; this.logger('error', `cloudflared error: ${err.message}`); });
        child.on('close', (code) => {
            if (code && !child.killed) this.lastTunnelError = `cloudflared berhenti dengan kode ${code}; periksa log bridge`;
            this.logger('warn', `cloudflared keluar (code=${code})${tunnel.url ? ` — tunnel ${tunnel.url} mati` : ''}`);
            this.emit('tunnel:stopped', { url: tunnel.url, code });
            if (this.tunnel === tunnel) this.tunnel = null;
        });
        return { ok: true, ...this.tunnelStatus() };
    }

    stopTunnel() {
        if (!this.tunnel?.child) return { ok: false, error: 'Tidak ada tunnel aktif' };
        try { this.tunnel.child.kill(); } catch { /* sudah mati */ }
        return { ok: true, stopped: this.tunnel.url || true };
    }

    // ---------- session health ----------

    isSessionActive(session) {
        return Boolean(session?.lastPollAt && (Date.now() - session.lastPollAt) <= this.sessionActiveMs);
    }

    sessionSummary() {
        const entries = [...this.sessions.entries()];
        const active = entries.filter(([, s]) => this.isSessionActive(s));
        let latest = null;
        for (const [id, s] of entries) {
            if (!latest || s.registeredAt > latest.registeredAt) {
                latest = { sessionId: id, registeredAt: s.registeredAt, lastPollAt: s.lastPollAt, client: s.info?.client || 'unknown', mode: s.info?.mode || '?' };
            }
        }
        return {
            registered: entries.length,
            active: active.length,
            extensionConnected: active.length > 0,
            latest: latest ? {
                ...latest,
                lastPollAgeMs: latest.lastPollAt ? Date.now() - latest.lastPollAt : null,
                active: this.isSessionActive(this.sessions.get(latest.sessionId)),
            } : null,
        };
    }

    // ---------- session / event plumbing ----------

    getSession(sessionId, create = false) {
        if (!sessionId) return null;
        let session = this.sessions.get(sessionId);
        if (!session && create) {
            session = { info: {}, registeredAt: Date.now(), lastPollAt: null, events: [], waiters: new Set() };
            this.sessions.set(sessionId, session);
        }
        return session || null;
    }

    latestSessionId() {
        let latest = null;
        let newest = -1;
        for (const [id, s] of this.sessions.entries()) {
            if (s.registeredAt > newest) { newest = s.registeredAt; latest = id; }
        }
        return latest;
    }

    addSessionEvent(sessionId, event) {
        const session = this.getSession(sessionId);
        if (!session) return false;
        event.eventId = event.eventId || createId('event');
        event.queuedAt = Date.now();
        session.events.push(event);
        // Never drop accepted actions silently; submitAction enforces capacity.
        session.events = session.events.filter(e => !e.request?.deadline || e.request.deadline > Date.now());
        const waiters = [...session.waiters];
        session.waiters.clear();
        waiters.forEach(resolve => resolve());
        return true;
    }

    takeSessionEvents(sessionId) {
        const session = this.getSession(sessionId);
        if (!session) return null;
        const events = session.events;
        // Events stay until the extension acknowledges their handling.
        return events;
    }

    waitForSessionEvents(sessionId, timeoutMs) {
        const session = this.getSession(sessionId);
        if (!session) return Promise.resolve();
        if (session.events.length > 0) return Promise.resolve();
        return new Promise(resolve => {
            session.waiters.add(resolve);
            setTimeout(() => {
                if (session.waiters.delete(resolve)) resolve();
            }, timeoutMs);
        });
    }

    // ---------- remote actions (CLI/Hermes -> extension) ----------

    submitAction({ sessionId, action, payload = {}, timeoutMs = 600000, wait = false, waitTimeoutMs = 610000, requestId, deadline }) {
        const target = sessionId || (this.sessions.size === 1 ? this.latestSessionId() : null);
        const session = this.sessions.get(target);
        if (!session || !this.isSessionActive(session)) return Promise.resolve({ ok: false, error: 'Pilih session extension yang aktif' });
        const id = requestId || createId('req');
        const fingerprint = JSON.stringify({ target, action, payload });
        const existing = this.actionRecords.get(id);
        if (existing) {
            if (existing.fingerprint !== fingerprint) return Promise.resolve({ ok: false, error: 'Request ID conflict' });
            return Promise.resolve(existing.response ? { ok: true, requestId: id, response: existing.response } : { ok: true, requestId: id, pending: true });
        }
        if (session.events.filter(e => e.type === 'action_request').length >= MAX_SESSION_EVENTS) return Promise.resolve({ ok: false, error: 'Action queue full' });
        const expiresAt = Math.min(deadline || Infinity, Date.now() + Math.min(900000, Math.max(1000, Number(timeoutMs) || 600000)));
        this.actionRecords.set(id, { fingerprint, sessionId: target, deadline: expiresAt });
        for (const [key, record] of this.actionRecords) if (record.deadline < Date.now() - 600000) this.actionRecords.delete(key);
        this.addSessionEvent(target, { type: 'action_request', request: { request_id: id, action, payload, timeout_ms: timeoutMs, deadline: expiresAt } });
        if (!wait) return Promise.resolve({ ok: true, requestId: id, sessionId: target });
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.responseWaiters.delete(id);
                this.addSessionEvent(target, { type: 'action_cancel', requestId: id });
                resolve({ ok: false, error: 'Timed out waiting for extension response', requestId: id });
            }, Math.max(1000, Math.min(waitTimeoutMs, expiresAt - Date.now())));
            this.responseWaiters.set(id, response => { clearTimeout(timer); resolve({ ok: true, requestId: id, sessionId: target, response }); });
        });
    }

    handleExtensionResponse(body) {
        const requestId = body.request_id || body.requestId;
        if (!requestId) return { ok: false, error: 'request_id required' };
        const expected = this.actionRecords.get(requestId);
        if (!expected || body.session_id !== expected.sessionId) return { ok: false, error: 'Response session mismatch' };
        const record = { ...body, receivedAt: Date.now() };
        expected.response = record;
        this.recentResponses.unshift(record);
        if (this.recentResponses.length > MAX_RESPONSE_HISTORY) this.recentResponses.pop();
        const waiter = this.responseWaiters.get(requestId);
        if (waiter) {
            this.responseWaiters.delete(requestId);
            waiter(record);
        }
        this.logger('info', `Extension response for ${requestId}: ${body.status || 'unknown'}`);
        return { ok: true };
    }

    // ---------- approvals (extension -> Telegram/CLI) ----------

    pushApproval(body) {
        const sessionId = body.session_id || body.sessionId || this.latestSessionId();
        if (!sessionId || !this.sessions.has(sessionId)) {
            return { ok: false, error: 'Unknown session — extension belum register ke bridge' };
        }
        const id = body.requestId || body.request_id || createId('appr');
        if (this.approvals.has(id)) return { ok: true, requestId: id, status: this.approvals.get(id).status };
        const now = Date.now();
        const approval = {
            id,
            sessionId,
            actionId: body.actionId || body.action || 'unknown',
            title: body.title || body.actionId || 'Approval request',
            reason: body.reason || '',
            payload: body.payload ?? null,
            diff: body.diff ?? null,
            source: body.source || 'extension',
            status: 'pending',
            createdAt: body.createdAt || now,
            decidedAt: null,
            decidedBy: null,
            expiresAt: Math.min(body.expiresAt || Infinity, now + this.approvalTimeoutMs),
        };
        this.approvals.set(id, approval);
        const timer = setTimeout(() => this.expireApproval(id), Math.max(1, approval.expiresAt - now));
        this.approvalTimers.set(id, timer);

        this.logger('info', `Approval requested: ${approval.actionId} (${id}) from ${sessionId}`);
        this.emit('approval:created', approval);
        return { ok: true, requestId: id, status: 'pending', timeoutMs: this.approvalTimeoutMs };
    }

    expireApproval(id) {
        const approval = this.approvals.get(id);
        if (!approval || approval.status !== 'pending') return;
        approval.status = 'expired';
        approval.decidedAt = Date.now();
        approval.decidedBy = 'timeout';
        this.clearApprovalTimer(id);
        this.addSessionEvent(approval.sessionId, {
            type: 'approval_decision',
            requestId: id,
            status: 'expired',
            decidedBy: 'timeout',
        });
        this.logger('warn', `Approval expired: ${approval.actionId} (${id})`);
        this.emit('approval:decided', approval);
    }

    clearApprovalTimer(id) {
        const timer = this.approvalTimers.get(id);
        if (timer) clearTimeout(timer);
        this.approvalTimers.delete(id);
    }

    decideApproval({ requestId, decision, decidedBy = 'cli', reason = '' }) {
        const approval = this.approvals.get(requestId);
        if (!approval) return { ok: false, error: `Unknown approval: ${requestId}` };
        if (approval.status !== 'pending') {
            return { ok: false, error: `Approval already ${approval.status}`, status: approval.status };
        }
        if (Date.now() >= approval.expiresAt) { this.expireApproval(requestId); return { ok: false, error: 'Approval expired' }; }
        const status = decision === 'approved' || decision === 'approve' || decision === 'yes'
            ? 'approved'
            : 'rejected';
        approval.status = status;
        approval.decidedAt = Date.now();
        approval.decidedBy = decidedBy;
        approval.decideReason = reason;
        this.clearApprovalTimer(requestId);

        this.addSessionEvent(approval.sessionId, {
            type: 'approval_decision',
            requestId,
            status,
            decidedBy,
            reason,
        });
        this.logger('info', `Approval ${status}: ${approval.actionId} (${requestId}) by ${decidedBy}`);
        this.emit('approval:decided', approval);
        return { ok: true, requestId, status };
    }

    listApprovals({ includeDecided = false } = {}) {
        const all = [...this.approvals.values()];
        const pending = all.filter(a => a.status === 'pending')
            .sort((a, b) => b.createdAt - a.createdAt);
        if (!includeDecided) return pending;
        const decided = all.filter(a => a.status !== 'pending')
            .sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)).slice(0, 25);
        return { pending, decided };
    }

    // Local decision made in extension dashboard — sync status so Telegram/CLI tidak nunggu.
    syncLocalDecision({ requestId, status, decidedBy }) {
        const approval = this.approvals.get(requestId);
        if (!approval || approval.status !== 'pending') return { ok: false };
        approval.status = ['approved', 'rejected', 'expired', 'cancelled'].includes(status) ? status : 'rejected';
        approval.decidedAt = Date.now();
        approval.decidedBy = decidedBy || 'local-dashboard';
        this.clearApprovalTimer(requestId);
        this.emit('approval:decided', approval);
        return { ok: true };
    }

    // ---------- pairing (Telegram) ----------

    createPairCode(sessionId = null) {
        const code = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 chars
        this.pairCodes.set(code, { expiresAt: Date.now() + 10 * 60 * 1000, sessionId });
        return { code, expiresInMs: 10 * 60 * 1000 };
    }

    consumePairCode(code) {
        const pair = this.pairCodes.get(String(code || '').toUpperCase());
        const expiresAt = pair?.expiresAt;
        if (!expiresAt || Date.now() > expiresAt) {
            this.pairCodes.delete(String(code || '').toUpperCase());
            return false;
        }
        this.pairCodes.delete(String(code || '').toUpperCase());
        return pair;
    }

    // ---------- HTTP ----------

    authorized(req) {
        if (!this.authToken) return true;
        const header = req.headers.authorization || '';
        return header === `Bearer ${this.authToken}`;
    }

    sendJson(res, status, payload) {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        });
        res.end(body);
    }

    async handle(req, res) {
        const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const path = url.pathname.replace(/\/+$/, '') || '/';
        const method = req.method || 'GET';
        const origin = req.headers.origin;
        if (origin) {
            if (!this.allowedOrigins.has(origin)) return this.sendJson(res, 403, { ok: false, error: 'Origin belum diizinkan di config.allowedOrigins' });
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, ngrok-skip-browser-warning, Bypass-Tunnel-Reminder');
        }
        if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (path !== '/health' && !this.authorized(req)) return this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });


        let body = {};
        if (method === 'POST' || method === 'PUT') {
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                size += chunk.length;
                if (size > 1024 * 1024) return this.sendJson(res, 413, { ok: false, error: 'Request too large' });
                chunks.push(chunk);
            }
            body = safeParse(Buffer.concat(chunks).toString('utf8')) || {};
        }

        try {
            if (path === '/health' && method === 'GET') {
                const pending = this.listApprovals().length;
                return this.sendJson(res, 200, {
                    ok: true,
                    protocol: PROTOCOL,
                    version: '4.0.0-beta.1',
                    bridgeId: this.bridgeId,
                    uptimeMs: Date.now() - this.startedAt,
                    sessions: this.sessions.size,
                    approvalsPending: pending,
                    extension: this.authorized(req) ? this.sessionSummary() : undefined,
                });
            }

            if (!this.authorized(req)) {
                return this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
            }

            if (this.apiHandler && await this.apiHandler(req, res, path, body)) return;

            if (path === '/ack' && method === 'POST') {
                const session = this.getSession(body.sessionId);
                if (session) session.events = session.events.filter(e => !(body.eventIds || []).includes(e.eventId));
                return this.sendJson(res, 200, { ok: Boolean(session) });
            }
            if (path === '/sessions' && method === 'GET') return this.sendJson(res, 200, { ok: true, sessions: [...this.sessions].map(([id, s]) => ({ id, active: this.isSessionActive(s), ...s.info, lastPollAt: s.lastPollAt })) });

            if (path === '/register' && method === 'POST') {
                const sessionId = url.searchParams.get('session') || body.session_id;
                if (!sessionId) return this.sendJson(res, 400, { ok: false, error: 'session required' });
                const session = this.getSession(sessionId, true);
                const isNew = session.registeredAt === undefined || session.registeredAt < Date.now() - this.sessionActiveMs;
                session.info = { protocol: body.protocol, client: body.client, mode: body.mode, chatId: body.chatId, character: body.character, capabilities: body.capabilities || [] };
                session.registeredAt = Date.now();
                if (isNew || !this.isSessionActive(session)) this.emit('session:connected', { sessionId, ...session.info });
                this.logger('info', `Session registered: ${sessionId} (${body.client || 'unknown'}, mode=${body.mode || '?'})`);
                return this.sendJson(res, 200, { ok: true, protocol: PROTOCOL, sessionId });
            }

            if (path === '/poll' && method === 'GET') {
                const sessionId = url.searchParams.get('session_id') || url.searchParams.get('session');
                const session = this.getSession(sessionId);
                if (!session) return this.sendJson(res, 404, { ok: false, error: 'Unknown session — register dulu' });
                session.lastPollAt = Date.now();
                await this.waitForSessionEvents(sessionId, POLL_WAIT_MS);
                const events = this.takeSessionEvents(sessionId) || [];
                const actionEvent = events.find(e => e.type === 'action_request');
                return this.sendJson(res, 200, {
                    ok: true,
                    has_pending_request: Boolean(actionEvent),
                    request: actionEvent ? actionEvent.request : null,
                    events,
                    protocol: PROTOCOL,
                });
            }

            if (path === '/response' && method === 'POST') {
                return this.sendJson(res, 200, this.handleExtensionResponse(body));
            }

            if (path === '/action' && method === 'POST') {
                const result = await this.submitAction(body);
                return this.sendJson(res, result.ok ? 200 : 404, result);
            }

            if (path === '/approval/request' && method === 'POST') {
                return this.sendJson(res, 200, this.pushApproval(body));
            }

            if (path === '/approval/list' && method === 'GET') {
                const includeDecided = url.searchParams.get('all') === '1';
                const data = this.listApprovals({ includeDecided });
                return this.sendJson(res, 200, { ok: true, approvals: Array.isArray(data) ? data : data.pending, decided: Array.isArray(data) ? [] : data.decided });
            }

            if (path === '/approval/decide' && method === 'POST') {
                const result = this.decideApproval(body);
                return this.sendJson(res, result.ok ? 200 : 409, result);
            }

            if (path === '/approval/sync' && method === 'POST') {
                // Extension keputusan lokal (dashboard) → sinkron status di bridge
                return this.sendJson(res, 200, this.syncLocalDecision(body));
            }

            if (path === '/pair/code' && method === 'POST') {
                return this.sendJson(res, 200, { ok: true, ...this.createPairCode(body.sessionId) });
            }

            if (path === '/notify' && method === 'POST') {
                // Extension push event chat (mis. char selesai menjawab) -> diteruskan ke Telegram.
                const kind = String(body.kind || 'info');
                const notification = {
                    kind,
                    title: String(body.title || 'Notifikasi Kesatria'),
                    text: String(body.text || '').slice(0, 3500),
                    sessionId: body.session_id || body.sessionId || this.latestSessionId() || null,
                    meta: body.meta ?? null,
                    at: Date.now(),
                };
                this.logger('info', `Notify [${kind}]: ${notification.title}`);
                this.emit('notify', notification);
                return this.sendJson(res, 200, { ok: true });
            }

            if (path === '/tunnel/status' && method === 'GET') {
                return this.sendJson(res, 200, { ok: true, tunnel: this.tunnelStatus() });
            }

            if (path === '/tunnel/start' && method === 'POST') {
                const result = this.startTunnel();
                return this.sendJson(res, result.ok ? 200 : 500, result);
            }

            if (path === '/tunnel/stop' && method === 'POST') {
                return this.sendJson(res, 200, this.stopTunnel());
            }

            return this.sendJson(res, 404, { ok: false, error: `No route: ${method} ${path}` });
        } catch (error) {
            this.logger('error', `HTTP ${method} ${path} failed: ${error.message}`);
            return this.sendJson(res, 500, { ok: false, error: error.message });
        }
    }

    listen() {
        if (this.httpServer) return Promise.resolve();
        this.httpServer = http.createServer((req, res) => void this.handle(req, res).catch(error => { this.logger('error', error.message); if (!res.headersSent) this.sendJson(res, 400, { ok: false, error: 'Invalid request' }); else res.end(); }));
        return new Promise((resolve, reject) => {
            this.httpServer.once('error', reject);
            this.httpServer.listen(this.port, this.host, () => {
                this.httpServer.removeListener('error', reject);
                this.logger('success', `Kesatria bridge listening on http://${this.host}:${this.port}`);
                resolve();
            });
        });
    }

    close() {
        this.stopTunnel();
        for (const timer of this.approvalTimers.values()) clearTimeout(timer);
        this.approvalTimers.clear();
        if (this.httpServer) {
            this.httpServer.close();
            this.httpServer = null;
        }
    }
}

module.exports = { KesatriaBridgeServer, PROTOCOL };
