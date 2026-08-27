/**
 * Audit Log — append-only trail of permission requests and decisions.
 * Persisted in extension settings so decisions survive reloads.
 */

const MAX_ENTRIES = 500;

export class AuditLog {
    constructor({ load = () => [], save = () => {}, maxEntries = MAX_ENTRIES } = {}) {
        this.save = save;
        this.maxEntries = maxEntries;
        this.entries = Array.isArray(load()) ? [...load()] : [];
    }

    append(type, data = {}) {
        const entry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            type,
            ...data,
            at: Date.now(),
        };
        this.entries.unshift(entry);
        if (this.entries.length > this.maxEntries) this.entries.length = this.maxEntries;
        this.save([...this.entries]);
        return entry;
    }

    list({ limit = 100, type = null } = {}) {
        const filtered = type ? this.entries.filter(e => e.type === type) : this.entries;
        return filtered.slice(0, Math.max(1, limit));
    }

    clear() {
        this.entries = [];
        this.save([]);
    }
}
