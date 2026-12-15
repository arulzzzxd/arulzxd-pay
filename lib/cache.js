import { ApiLog } from './models.js';

/** Bounded in-process TTL cache. Values are process-local and never persisted. */
class TtlCache {
    constructor(maxEntries = 2000) {
        this.store = new Map();
        this.maxEntries = Math.max(1, Number(maxEntries) || 2000);
    }

    get(key) {
        const entry = this.store.get(key);
        if (!entry) return null;
        if (Date.now() >= entry.expiresAt) {
            this.store.delete(key);
            return null;
        }
        // Refresh insertion order so eviction behaves like a small LRU cache.
        this.store.delete(key);
        this.store.set(key, entry);
        return entry.value;
    }

    set(key, value, ttlMs = 15000) {
        const ttl = Math.max(1, Number(ttlMs) || 15000);
        this.store.delete(key);
        while (this.store.size >= this.maxEntries) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey === undefined) break;
            this.store.delete(oldestKey);
        }
        this.store.set(key, { value, expiresAt: Date.now() + ttl });
        return value;
    }

    del(key) {
        this.store.delete(key);
    }

    delPrefix(prefix) {
        for (const key of this.store.keys()) {
            if (String(key).startsWith(prefix)) this.store.delete(key);
        }
    }

    clear() {
        this.store.clear();
    }
}

export const memCache = new TtlCache(2000);

export function invalidateUserCache(userId, apiKey = '') {
    const uid = String(userId || '');
    if (uid) {
        memCache.del(`user:id:${uid}`);
        memCache.del(`dash:${uid}`);
        memCache.del(`merchant:balance:${uid}`);
    }
    if (apiKey) memCache.del(`user:key:${apiKey}`);
}

// Buffer lightweight API telemetry so logging writes do not delay API responses.
const pendingApiLogs = [];
let flushScheduled = false;
let flushing = false;

async function flushApiLogs() {
    if (flushing) return;
    flushScheduled = false;
    if (!pendingApiLogs.length) return;

    flushing = true;
    const batch = pendingApiLogs.splice(0, 200);
    try {
        await ApiLog.insertMany(batch, { ordered: false });
    } catch {
        // Telemetry must never interrupt primary payment or API operations.
    } finally {
        flushing = false;
    }

    if (pendingApiLogs.length && !flushScheduled) {
        flushScheduled = true;
        const timer = setTimeout(flushApiLogs, 2000);
        timer.unref?.();
    }
}

export function enqueueApiLog(doc) {
    if (!doc || typeof doc !== 'object') return;
    // Bound memory consumption during prolonged database outages.
    if (pendingApiLogs.length >= 5000) pendingApiLogs.shift();
    pendingApiLogs.push({ ...doc, createdAt: new Date() });

    if (pendingApiLogs.length >= 25) {
        void flushApiLogs();
    } else if (!flushScheduled) {
        flushScheduled = true;
        const timer = setTimeout(flushApiLogs, 2000);
        timer.unref?.();
    }
}
