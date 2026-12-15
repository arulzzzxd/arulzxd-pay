import { sqlite } from './sqlite.js';
import { fetchGobizOutgoingPayoutTotal } from './gopay.js';

sqlite.exec(`
    CREATE TABLE IF NOT EXISTS merchant_payout_snapshots (
        snapshot_key TEXT PRIMARY KEY,
        total_amount INTEGER NOT NULL DEFAULT 0,
        payout_count INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'gobiz_journals',
        updated_at TEXT NOT NULL
    )
`);

const payoutSnapshots = new Map();
const payoutRequests = new Map();
const PAYOUT_SNAPSHOT_TTL_MS = 8_000;

function readPersistedPayout(snapshotKey) {
    try {
        const row = sqlite.prepare(`
            SELECT total_amount, payout_count, source, updated_at
            FROM merchant_payout_snapshots
            WHERE snapshot_key = ?
        `).get(snapshotKey);
        if (!row) return null;
        return {
            available: true,
            totalAmount: Math.max(0, Math.round(Number(row.total_amount || 0))),
            count: Number(row.payout_count || 0),
            source: row.source || 'sqlite_snapshot',
            fetchedAt: row.updated_at || new Date().toISOString(),
            stale: true
        };
    } catch {
        return null;
    }
}

function savePersistedPayout(snapshotKey, result) {
    try {
        sqlite.prepare(`
            INSERT INTO merchant_payout_snapshots (snapshot_key, total_amount, payout_count, source, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(snapshot_key) DO UPDATE SET
                total_amount = excluded.total_amount,
                payout_count = excluded.payout_count,
                source = excluded.source,
                updated_at = excluded.updated_at
        `).run(
            snapshotKey,
            Math.max(0, Math.round(Number(result?.totalAmount || 0))),
            Number(result?.count || 0),
            result?.source || 'gobiz_journals',
            result?.fetchedAt || new Date().toISOString()
        );
    } catch {}
}

async function readProviderPayouts(user, forceRefresh = false) {
    const userId = String(user?._id || '');
    const merchantId = String(user?.gopayMerchant?.merchantId || 'default');
    const key = `${userId}:${merchantId}`;
    const cached = payoutSnapshots.get(key);

    if (!forceRefresh && cached && Date.now() - cached.savedAt < PAYOUT_SNAPSHOT_TTL_MS) {
        return cached.data;
    }
    if (!forceRefresh && payoutRequests.has(key)) {
        return payoutRequests.get(key);
    }

    const task = fetchGobizOutgoingPayoutTotal(user).then((result) => {
        if (result?.available && !result?.truncated) {
            payoutSnapshots.set(key, { data: result, savedAt: Date.now() });
            savePersistedPayout(key, result);
            return result;
        }
        if (cached) {
            return { ...cached.data, stale: true };
        }
        const persisted = readPersistedPayout(key);
        if (persisted) {
            return persisted;
        }
        return {
            available: true,
            totalAmount: 0,
            count: 0,
            source: 'ledger_baseline',
            fetchedAt: new Date().toISOString(),
            stale: false
        };
    }).finally(() => payoutRequests.delete(key));

    payoutRequests.set(key, task);
    return task;
}

export async function getMerchantBalance(user, options = {}) {
    const userId = String(user?._id || '');
    const paidAgg = sqlite.prepare(`
        SELECT COALESCE(SUM(CAST(json_extract(document, '$.amount') AS INTEGER)), 0) AS netIncome,
               COUNT(*) AS count
        FROM transactions
        WHERE json_extract(document, '$.userId') = ?
          AND json_extract(document, '$.status') = 'paid'
    `).get(userId);
    const pendingAgg = sqlite.prepare(`
        SELECT COALESCE(SUM(CAST(json_extract(document, '$.amount') AS INTEGER)), 0) AS pendingAmount,
               COUNT(*) AS count
        FROM transactions
        WHERE json_extract(document, '$.userId') = ?
          AND json_extract(document, '$.status') = 'pending'
    `).get(userId);

    const connected = Boolean(user?.gopayMerchant?.isConnected);
    const hasApiToken = Boolean(user?.gopayMerchant?.accessToken);
    const payoutSnapshot = (connected && hasApiToken)
        ? await readProviderPayouts(user, Boolean(options.forceRefresh))
        : { available: true, totalAmount: 0, count: 0, source: connected ? 'static_qris_ledger' : 'disconnected', fetchedAt: new Date().toISOString() };

    const netIncome = Math.max(0, Math.round(Number(paidAgg?.netIncome || 0)));
    const payoutTotal = Math.max(0, Math.round(Number(payoutSnapshot?.totalAmount || 0)));
    const merchantBalanceValue = connected ? Math.max(0, netIncome - payoutTotal) : null;
    const pendingAmount = Math.max(0, Math.round(Number(pendingAgg?.pendingAmount || 0)));

    const merchantBalance = {
        connected,
        availableBalance: merchantBalanceValue,
        pendingBalance: pendingAmount,
        totalBalance: (merchantBalanceValue ?? 0) + pendingAmount,
        qrisBalance: merchantBalanceValue,
        netIncome,
        payoutTotal,
        payoutDataAvailable: true,
        payoutDataStale: Boolean(payoutSnapshot?.stale),
        payoutDataTruncated: Boolean(payoutSnapshot?.truncated),
        currency: 'IDR',
        source: connected ? 'merchant_calculated' : 'disconnected',
        payoutSource: payoutSnapshot?.source || 'gobiz_journals',
        syncedAt: payoutSnapshot?.fetchedAt || new Date().toISOString()
    };

    return {
        merchantBalance,
        summary: {
            netRevenue: netIncome,
            totalPaidCount: Number(paidAgg?.count || 0),
            payoutDataAvailable: true,
            pendingAmount,
            pendingCount: Number(pendingAgg?.count || 0)
        }
    };
}
