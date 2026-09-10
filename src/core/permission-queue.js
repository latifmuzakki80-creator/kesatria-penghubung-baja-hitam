/**
 * Permission Queue — "satpam" gate for risky actions.
 *
 * Flow:
 *   1. Action marked risk:high or scope=ask → requestPermission() creates a pending request.
 *   2. Request surfaces in Approvals tab (and later: Hermes/Telegram bridge).
 *   3. Human decides: approve / reject. No answer before timeout → expired.
 *   4. Scope rules can bypass the queue: always-allow | ask-every-time | never.
 *   5. Every request + decision lands in the audit log.
 */

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING = 50;

function createId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `req-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export class PermissionQueue {
    constructor({
        auditLog = null,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxPending = MAX_PENDING,
    } = {}) {
        this.auditLog = auditLog;
        this.timeoutMs = timeoutMs;
        this.maxPending = maxPending;
        this.pending = new Map();
        this.listeners = new Set();
        this.sweepTimer = null;
        this.startSweep();
    }

    subscribe(listener) {
        this.listeners.add(listener);
        listener(this.snapshot());
        return () => this.listeners.delete(listener);
    }

    emit() {
        const snap = this.snapshot();
        this.listeners.forEach(listener => {
            try { listener(snap); } catch { /* listener errors must not break the queue */ }
        });
    }

    snapshot() {
        const requests = [...this.pending.values()].sort((a, b) => b.createdAt - a.createdAt);
        return {
            pendingCount: requests.length,
            requests: requests.map(({ resolve, cleanup, ...record }) => record),
            oldestPendingAt: requests.length ? requests[requests.length - 1].createdAt : null,
        };
    }

    startSweep() {
        if (this.sweepTimer) return;
        this.sweepTimer = setInterval(() => this.sweepExpired(), 15000);
        // Don't keep the page alive just for sweeping
        if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
    }

    sweepExpired() {
        const now = Date.now();
        let changed = false;
        for (const [id, request] of this.pending.entries()) {
            if (request.status === 'pending' && now >= request.expiresAt) {
                this.decide(id, 'expired', 'timeout');
                changed = true;
            }
        }
        if (changed) this.emit();
    }

    /**
     * Evaluate scope for an action. Returns 'allow' | 'deny' | 'ask'.
     * scopes: { [actionId]: 'always-allow' | 'ask-every-time' | 'never' }
     */
    evaluateScope(actionId, scopes = {}) {
        const scope = scopes[actionId];
        if (scope === 'always-allow') return 'allow';
        if (scope === 'never') return 'deny';
        if (scope === 'ask-every-time') return 'ask';
        return null; // no explicit scope → caller falls back to permission flags
    }

    /**
     * Request approval for a risky action. Resolves:
     *   - immediately (granted=false) when scope says never
     *   - immediately (granted=true) when scope says always-allow
     *   - later, when a human decides, for pending requests
     */
    async request({
        actionId,
        title,
        reason = '',
        payload = null,
        diff = null,
        source = 'local',
        signal,
        deadline,
    }) {
        signal?.throwIfAborted();
        // Denied outright?
        const immediateDeny = { granted: false, status: 'rejected', reason: 'scope: never' };

        // Fast path handled by caller via evaluateScope; here we just create the request.
        if (this.pending.size >= this.maxPending) {
            throw new Error('Too many pending permission requests');
        }

        const request = {
            id: createId(),
            actionId,
            title: title || actionId,
            reason,
            payload,
            diff,
            source,
            status: 'pending',
            createdAt: Date.now(),
            expiresAt: Math.min(deadline || Infinity, Date.now() + this.timeoutMs),
            decidedAt: null,
            decidedBy: null,
        };

        const result = new Promise(resolve => { request.resolve = resolve; });
        const abort = () => this.decide(request.id, 'cancelled', 'abort');
        request.cleanup = () => signal?.removeEventListener('abort', abort);
        signal?.addEventListener('abort', abort, { once: true });
        this.pending.set(request.id, request);
        this.auditLog?.append('permission.requested', {
            requestId: request.id,
            actionId,
            title: request.title,
            reason,
            source,
        });
        this.emit();

        return result;
    }

    /** Resolve a pending request. status: approved | rejected | expired */
    decide(id, status, decidedBy = 'user') {
        const request = this.pending.get(id);
        if (!request || request.status !== 'pending') return false;

        if (!['approved', 'rejected', 'expired', 'cancelled'].includes(status)) return false;
        if (Date.now() >= request.expiresAt) status = 'expired';
        request.cleanup?.();
        request.status = status;
        request.decidedAt = Date.now();
        request.decidedBy = decidedBy;

        this.auditLog?.append(`permission.${status}`, {
            requestId: id,
            actionId: request.actionId,
            title: request.title,
            decidedBy,
            waitedMs: request.decidedAt - request.createdAt,
        });

        this.pending.delete(id);

        if (request.resolve) {
            if (status === 'approved') {
                request.resolve({ granted: true, status, request });
            } else {
                request.resolve({
                    granted: false,
                    status,
                    reason: status === 'expired' ? 'Approval timeout' : 'Rejected by user',
                    request,
                });
            }
        }

        // Keep decided requests visible briefly via snapshot history
        this.recentDecisions = [request, ...(this.recentDecisions || [])].slice(0, 25);
        this.emit();
        return true;
    }

    approve(id, decidedBy) { return this.decide(id, 'approved', decidedBy); }
    reject(id, decidedBy) { return this.decide(id, 'rejected', decidedBy); }

    listPending() { return this.snapshot().requests; }

    listDecisions() { return [...(this.recentDecisions || [])]; }

    /** Format a request as a unified-diff preview payload for UI. */
    static formatForDisplay(request) {
        return {
            id: request.id,
            actionId: request.actionId,
            title: request.title,
            reason: request.reason,
            hasDiff: Boolean(request.diff),
            createdAt: request.createdAt,
            ageMinutes: Math.round((Date.now() - request.createdAt) / 60000),
        };
    }

    dispose() {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = null;
        }
        for (const id of this.pending.keys()) this.decide(id, 'cancelled', 'dispose');
        this.listeners.clear();
    }
}
