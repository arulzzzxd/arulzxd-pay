// lib/sqlite.js - ArulzXD Pay
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

const configuredPath = process.env.SQLITE_DB_PATH;
const isVercelRuntime = Boolean(process.env.VERCEL);
// Vercel's deployment bundle is read-only. A relative sample path must not point
// into /var/task; /tmp is only a temporary fallback, not persistent production DB.
const databasePath = isVercelRuntime
    ? (configuredPath && path.isAbsolute(configuredPath)
        ? path.resolve(configuredPath)
        : '/tmp/arulzxd-pay.sqlite')
    : (configuredPath
        ? path.resolve(configuredPath)
        : path.resolve(process.cwd(), 'data', 'arulzxd-pay.sqlite'));

fs.mkdirSync(path.dirname(databasePath), { recursive: true });

export const sqlite = new Database(databasePath);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('synchronous = NORMAL');
sqlite.pragma('foreign_keys = ON');
sqlite.pragma('busy_timeout = 5000');
sqlite.pragma('temp_store = MEMORY');
sqlite.function('REGEXP', (pattern, value, flags) => {
    if (value == null) return 0;
    try { return new RegExp(String(pattern), String(flags)).test(String(value)) ? 1 : 0; }
    catch { return 0; }
});

const TABLES = [
    'users', 'transactions', 'api_logs', 'api_rate_counters',
    'processed_merchant_payments', 'withdrawals'
];
for (const table of TABLES) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        document TEXT NOT NULL CHECK (json_valid(document)),
        created_at TEXT,
        updated_at TEXT
    )`);
}

sqlite.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
`);
const configuredExtraTransactions = Number(process.env.JUMLAH_TRANSAKSI_TAMBAHAN || 30);
const safeExtraTransactions = Number.isFinite(configuredExtraTransactions)
    ? Math.max(1, Math.min(200, Math.round(configuredExtraTransactions)))
    : 30;
sqlite.prepare(`
    INSERT OR IGNORE INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
`).run('JUMLAH_TRANSAKSI_TAMBAHAN', String(safeExtraTransactions), new Date().toISOString());

// Remove fields left by the retired subscription/quota and premium QRIS-background modules.
// The current product uses account roles plus ApiRateCounter (4 requests/minute), not per-user daily quota plans.
sqlite.exec('DROP INDEX IF EXISTS users_plan_expiry_idx;');

sqlite.prepare(`
    UPDATE users
    SET document = json_remove(
        document,
        '$.premiumQrisBackground', '$.premiumQrisTheme',
        '$.plan', '$.planExpiredAt', '$.planExpiryReminderSentAt',
        '$.dailyQuotaLimit', '$.dailyQuotaUsed', '$.quotaResetDate'
    ), updated_at = ?
    WHERE json_type(document, '$.premiumQrisBackground') IS NOT NULL
       OR json_type(document, '$.premiumQrisTheme') IS NOT NULL
       OR json_type(document, '$.plan') IS NOT NULL
       OR json_type(document, '$.planExpiredAt') IS NOT NULL
       OR json_type(document, '$.planExpiryReminderSentAt') IS NOT NULL
       OR json_type(document, '$.dailyQuotaLimit') IS NOT NULL
       OR json_type(document, '$.dailyQuotaUsed') IS NOT NULL
       OR json_type(document, '$.quotaResetDate') IS NOT NULL
`).run(new Date().toISOString());

sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(json_extract(document, '$.email'));
    CREATE UNIQUE INDEX IF NOT EXISTS users_api_key_unique ON users(json_extract(document, '$.apiKey'));
    CREATE UNIQUE INDEX IF NOT EXISTS transactions_invoice_unique ON transactions(json_extract(document, '$.invoiceId'));
    CREATE UNIQUE INDEX IF NOT EXISTS transactions_payment_token_unique ON transactions(json_extract(document, '$.paymentToken')) WHERE json_extract(document, '$.paymentToken') IS NOT NULL AND json_extract(document, '$.paymentToken') <> '';
    CREATE INDEX IF NOT EXISTS transactions_payment_token_idx ON transactions(json_extract(document, '$.paymentToken'));
    CREATE INDEX IF NOT EXISTS transactions_user_status_created_idx ON transactions(json_extract(document, '$.userId'), json_extract(document, '$.status'), json_extract(document, '$.createdAt'));
    CREATE INDEX IF NOT EXISTS transactions_status_expiry_idx ON transactions(json_extract(document, '$.status'), json_extract(document, '$.expiredAt'));
    CREATE INDEX IF NOT EXISTS api_logs_user_created_idx ON api_logs(json_extract(document, '$.userId'), json_extract(document, '$.createdAt'));
    CREATE INDEX IF NOT EXISTS api_logs_created_idx ON api_logs(json_extract(document, '$.createdAt'));
    CREATE UNIQUE INDEX IF NOT EXISTS api_rate_counter_user_window_unique ON api_rate_counters(json_extract(document, '$.userId'), json_extract(document, '$.windowStart'));
    CREATE INDEX IF NOT EXISTS api_rate_counter_expiry_idx ON api_rate_counters(json_extract(document, '$.expiresAt'));
    CREATE UNIQUE INDEX IF NOT EXISTS processed_payment_key_unique ON processed_merchant_payments(json_extract(document, '$.key'));
    CREATE INDEX IF NOT EXISTS processed_payment_claimed_idx ON processed_merchant_payments(json_extract(document, '$.claimedAt'));
    CREATE INDEX IF NOT EXISTS withdrawals_user_status_idx ON withdrawals(json_extract(document, '$.userId'), json_extract(document, '$.status'));
    CREATE INDEX IF NOT EXISTS withdrawals_created_idx ON withdrawals(json_extract(document, '$.createdAt'));
`);

// Keep the same retention intent as the previous MongoDB TTL indexes.
sqlite.exec(`
    DELETE FROM api_logs WHERE julianday(json_extract(document, '$.createdAt')) < julianday('now', '-30 days');
    DELETE FROM processed_merchant_payments WHERE julianday(json_extract(document, '$.claimedAt')) < julianday('now', '-180 days');
    DELETE FROM api_rate_counters WHERE julianday(json_extract(document, '$.expiresAt')) < julianday('now');
`);

sqlite.exec('DROP TABLE IF EXISTS merchant_payouts; DROP TABLE IF EXISTS merchant_hold_settings; DROP TABLE IF EXISTS plan_orders;');

const DATE_KEYS = new Set([
    'createdAt', 'updatedAt', 'connectedAt',
    'paidAt', 'expiredAt', 'windowStart', 'expiresAt', 'processedAt', 'claimedAt', 'reviewedAt', 'moderationReviewedAt', 'settlementAt', 'readAt',
    'tokenExpiresAt', 'lastMessageAt'
]);
function reviveDates(value) {
    if (Array.isArray(value)) return value.map(reviveDates);
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        if (child == null) result[key] = child;
        else if (DATE_KEYS.has(key) && typeof child === 'string' && !Number.isNaN(Date.parse(child))) result[key] = new Date(child);
        else result[key] = reviveDates(child);
    }
    return result;
}
function plain(value) {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(plain);
    if (value && typeof value === 'object') {
        const output = {};
        for (const [key, child] of Object.entries(value)) {
            if (key === '_model' || typeof child === 'function' || child === undefined) continue;
            output[key] = plain(child);
        }
        return output;
    }
    return value;
}
function jsonPath(field) {
    if (field === '_id') return null;
    return '$.' + String(field).split('.').map((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part) ? part : `"${part.replaceAll('"', '\\"')}"`).join('.');
}
function columnFor(field) {
    return field === '_id' ? 'id' : `json_extract(document, '${jsonPath(field)}')`;
}
function comparable(value) {
    if (value instanceof Date) return value.toISOString();
    if (value && typeof value === 'object' && typeof value.toHexString === 'function') return value.toHexString();
    return value;
}
function compileCondition(field, condition, params) {
    const col = columnFor(field);
    if (condition instanceof RegExp) {
        params.push(condition.source, condition.flags);
        return `REGEXP(?, ${col}, ?) = 1`;
    }
    if (condition && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof Date)) {
        const clauses = [];
        for (const [operator, raw] of Object.entries(condition)) {
            const values = Array.isArray(raw) ? raw.map(comparable) : [comparable(raw)];
            switch (operator) {
                case '$in':
                    if (!values.length) clauses.push('0');
                    else { params.push(...values); clauses.push(`${col} IN (${values.map(() => '?').join(',')})`); }
                    break;
                case '$nin':
                    if (!values.length) clauses.push('1');
                    else { params.push(...values); clauses.push(`(${col} IS NULL OR ${col} NOT IN (${values.map(() => '?').join(',')}))`); }
                    break;
                case '$ne': params.push(comparable(raw)); clauses.push(`(${col} IS NULL OR ${col} <> ?)`); break;
                case '$gt': params.push(comparable(raw)); clauses.push(`${col} > ?`); break;
                case '$gte': params.push(comparable(raw)); clauses.push(`${col} >= ?`); break;
                case '$lt': params.push(comparable(raw)); clauses.push(`${col} < ?`); break;
                case '$lte': params.push(comparable(raw)); clauses.push(`${col} <= ?`); break;
                case '$exists': clauses.push(raw ? `${col} IS NOT NULL` : `${col} IS NULL`); break;
                case '$regex': {
                    const flags = condition.$options || '';
                    params.push(String(raw), flags);
                    clauses.push(`REGEXP(?, ${col}, ?) = 1`);
                    break;
                }
                case '$options': break;
                case '$not': clauses.push(`NOT (${compileCondition(field, raw, params)})`); break;
                default: break;
            }
        }
        return clauses.length ? clauses.join(' AND ') : '1';
    }
    if (condition === null) return `${col} IS NULL`;
    params.push(comparable(condition));
    return `${col} = ?`;
}
function compileFilter(filter = {}, params = []) {
    const clauses = [];
    for (const [field, condition] of Object.entries(filter || {})) {
        if (field === '$or' || field === '$and' || field === '$nor') {
            const items = Array.isArray(condition) ? condition : [];
            const nested = items.map((item) => `(${compileFilter(item, params)})`);
            if (!nested.length) clauses.push(field === '$or' ? '0' : '1');
            else clauses.push(field === '$or' ? `(${nested.join(' OR ')})` : field === '$nor' ? `NOT (${nested.join(' OR ')})` : `(${nested.join(' AND ')})`);
            continue;
        }
        clauses.push(compileCondition(field, condition, params));
    }
    return clauses.length ? clauses.join(' AND ') : '1';
}
function setPath(target, dottedPath, value) {
    const parts = String(dottedPath).split('.');
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
        if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
        cursor = cursor[part];
    }
    cursor[parts.at(-1)] = value;
}
function unsetPath(target, dottedPath) {
    const parts = String(dottedPath).split('.');
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
        if (!cursor?.[part] || typeof cursor[part] !== 'object') return;
        cursor = cursor[part];
    }
    delete cursor[parts.at(-1)];
}
function getPath(target, dottedPath) {
    return String(dottedPath).split('.').reduce((value, part) => value?.[part], target);
}
function applyUpdate(document, update, inserting = false) {
    const next = { ...document };
    if (!update || typeof update !== 'object') return next;
    const hasOperators = Object.keys(update).some((key) => key.startsWith('$'));
    if (!hasOperators) return { ...next, ...update };
    for (const [operator, fields] of Object.entries(update)) {
        if (!fields || typeof fields !== 'object') continue;
        if (operator === '$set' || (operator === '$setOnInsert' && inserting)) {
            for (const [key, value] of Object.entries(fields)) setPath(next, key, value);
        } else if (operator === '$inc') {
            for (const [key, value] of Object.entries(fields)) setPath(next, key, Number(getPath(next, key) || 0) + Number(value || 0));
        } else if (operator === '$unset') {
            for (const key of Object.keys(fields)) unsetPath(next, key);
        } else if (operator === '$push' || operator === '$addToSet') {
            for (const [key, value] of Object.entries(fields)) {
                const current = Array.isArray(getPath(next, key)) ? [...getPath(next, key)] : [];
                if (operator === '$push') current.push(value);
                else if (!current.some((item) => JSON.stringify(item) === JSON.stringify(value))) current.push(value);
                setPath(next, key, current);
            }
        } else if (operator === '$pull') {
            for (const [key, value] of Object.entries(fields)) {
                const current = Array.isArray(getPath(next, key)) ? getPath(next, key) : [];
                setPath(next, key, current.filter((item) => JSON.stringify(item) !== JSON.stringify(value)));
            }
        }
    }
    return next;
}
function duplicateKeyError(error) {
    if (/UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(error?.message || '')) {
        error.code = 11000;
    }
    return error;
}

class SqliteDocument {
    constructor(model, data) {
        Object.assign(this, reviveDates(data));
        Object.defineProperty(this, '_model', { value: model, enumerable: false });
    }
    toObject() { return plain(this); }
    toJSON() { return plain(this); }
    async save() {
        this._model._save(this);
        return this;
    }
}

class SqliteQuery {
    constructor(model, filter = {}, single = false) {
        this.model = model;
        this.filter = filter;
        this.single = single;
        this.sortSpec = null;
        this.offset = 0;
        this.max = null;
        this.projection = '';
    }
    sort(spec) { this.sortSpec = spec; return this; }
    skip(value) { this.offset = Math.max(0, Number(value) || 0); return this; }
    limit(value) { this.max = Math.max(0, Number(value) || 0); return this; }
    select(value) { this.projection = String(value || ''); return this; }
    lean() { return this; }
    exec() {
        const params = [];
        const where = compileFilter(this.filter, params);
        let sql = `SELECT id, document FROM ${this.model.table} WHERE ${where}`;
        if (this.sortSpec && typeof this.sortSpec === 'object') {
            const ordering = Object.entries(this.sortSpec).map(([field, direction]) => `${columnFor(field)} ${Number(direction) < 0 ? 'DESC' : 'ASC'}`);
            if (ordering.length) sql += ` ORDER BY ${ordering.join(', ')}`;
        }
        if (this.max != null) { sql += ' LIMIT ?'; params.push(this.max); }
        else if (this.offset > 0) sql += ' LIMIT -1';
        if (this.offset > 0) { sql += ' OFFSET ?'; params.push(this.offset); }
        const rows = sqlite.prepare(sql).all(...params);
        const docs = rows.map((row) => this.model._hydrate(row.document));
        const selected = docs.map((doc) => applyProjection(doc, this.projection));
        return this.single ? (selected[0] || null) : selected;
    }
    then(resolve, reject) { return Promise.resolve().then(() => this.exec()).then(resolve, reject); }
    catch(reject) { return this.then((value) => value, reject); }
}
function applyProjection(document, projection) {
    if (!projection) return document;
    const fields = projection.split(/\s+/).filter(Boolean);
    const excluded = fields.filter((field) => field.startsWith('-')).map((field) => field.slice(1));
    if (excluded.length) {
        const result = plain(document);
        for (const field of excluded) unsetPath(result, field);
        return result;
    }
    const included = fields.filter((field) => !field.startsWith('+'));
    if (!included.length) return document;
    const result = { _id: document._id };
    for (const field of included) {
        const value = getPath(document, field);
        if (value !== undefined) setPath(result, field, value);
    }
    return result;
}

function evalExpression(expression, document) {
    if (typeof expression === 'string' && expression.startsWith('$')) return getPath(document, expression.slice(1));
    if (expression instanceof Date) return expression;
    if (Array.isArray(expression)) return expression.map((item) => evalExpression(item, document));
    if (!expression || typeof expression !== 'object') return expression;
    if ('$ifNull' in expression) {
        for (const item of expression.$ifNull || []) {
            const value = evalExpression(item, document);
            if (value !== null && value !== undefined) return value;
        }
        return null;
    }
    if ('$cond' in expression) {
        const [condition, yes, no] = expression.$cond;
        return evalExpression(condition, document) ? evalExpression(yes, document) : evalExpression(no, document);
    }
    if ('$gte' in expression) {
        const [left, right] = expression.$gte.map((item) => evalExpression(item, document));
        return comparable(left) >= comparable(right);
    }
    if ('$dateToString' in expression) {
        const date = new Date(evalExpression(expression.$dateToString.date, document));
        if (Number.isNaN(date.getTime())) return null;
        return expression.$dateToString.format === '%Y-%m-%d' ? date.toISOString().slice(0, 10) : date.toISOString();
    }
    const result = {};
    for (const [key, value] of Object.entries(expression)) result[key] = evalExpression(value, document);
    return result;
}

const defaultIdGenerator = () => crypto.randomBytes(12).toString('hex');

export class SqliteModel {
    constructor(table, { defaults = {}, timestamps = true, idGenerator = null } = {}) {
        this.table = table;
        this.defaults = defaults;
        this.timestamps = timestamps;
        this.generateId = typeof idGenerator === 'function' ? idGenerator : defaultIdGenerator;
    }
    _defaults() {
        const result = {};
        for (const [key, value] of Object.entries(this.defaults)) result[key] = typeof value === 'function' ? value() : structuredClone(value);
        return result;
    }
    _hydrate(document) {
        const data = JSON.parse(document);
        return new SqliteDocument(this, data);
    }
    _persist(data, insert = false) {
        const doc = plain(data);
        if (!doc._id) doc._id = this.generateId();
        const now = new Date().toISOString();
        if (this.timestamps) {
            if (!doc.createdAt) doc.createdAt = now;
            doc.updatedAt = now;
        }
        const serialized = JSON.stringify(doc);
        try {
            if (insert) {
                sqlite.prepare(`INSERT INTO ${this.table} (id, document, created_at, updated_at) VALUES (?, ?, ?, ?)`)
                    .run(String(doc._id), serialized, doc.createdAt || null, doc.updatedAt || null);
            } else {
                const result = sqlite.prepare(`UPDATE ${this.table} SET document = ?, created_at = ?, updated_at = ? WHERE id = ?`)
                    .run(serialized, doc.createdAt || null, doc.updatedAt || null, String(doc._id));
                if (!result.changes) {
                    sqlite.prepare(`INSERT INTO ${this.table} (id, document, created_at, updated_at) VALUES (?, ?, ?, ?)`)
                        .run(String(doc._id), serialized, doc.createdAt || null, doc.updatedAt || null);
                }
            }
        } catch (error) { throw duplicateKeyError(error); }
        return doc;
    }
    _save(document) {
        const data = this._persist(document, false);
        Object.assign(document, reviveDates(data));
    }
    create(input = {}) {
        const data = { ...this._defaults(), ...plain(input) };
        data._id ||= this.generateId();
        const saved = this._persist(data, true);
        return this._hydrate(JSON.stringify(saved));
    }
    insertMany(items = []) {
        const insertAll = sqlite.transaction((rows) => rows.map((input) => {
            const data = { ...this._defaults(), ...plain(input), _id: plain(input)._id || this.generateId() };
            return this._hydrate(JSON.stringify(this._persist(data, true)));
        }));
        return insertAll(items);
    }
    find(filter = {}) { return new SqliteQuery(this, filter, false); }
    findOne(filter = {}) { return new SqliteQuery(this, filter, true); }
    findById(id) { return new SqliteQuery(this, { _id: id }, true); }
    countDocuments(filter = {}) {
        const params = [];
        const where = compileFilter(filter, params);
        return sqlite.prepare(`SELECT COUNT(*) AS count FROM ${this.table} WHERE ${where}`).get(...params).count;
    }
    findOneAndUpdate(filter, update, options = {}) {
        const tx = sqlite.transaction(() => {
            const current = this.findOne(filter).exec();
            if (!current && !options.upsert) return null;
            const base = current ? plain(current) : { ...this._defaults(), ...Object.fromEntries(Object.entries(filter || {}).filter(([key, value]) => !key.startsWith('$') && !(value && typeof value === 'object' && Object.keys(value).some((k) => k.startsWith('$')))).map(([key, value]) => [key, comparable(value)])) };
            const next = applyUpdate(base, update, !current);
            if (!next._id) next._id = this.generateId();
            const saved = this._persist(next, !current);
            return options.new === false || options.returnDocument === 'before' ? current : this._hydrate(JSON.stringify(saved));
        });
        try { return tx(); } catch (error) { throw duplicateKeyError(error); }
    }
    async updateOne(filter, update, options = {}) {
        const result = this.findOneAndUpdate(filter, update, { ...options, new: true });
        return { acknowledged: true, matchedCount: result ? 1 : 0, modifiedCount: result ? 1 : 0, upsertedId: options.upsert && result ? result._id : null };
    }
    async deleteOne(filter = {}) {
        const params = [];
        const where = compileFilter(filter, params);
        const result = sqlite.prepare(`DELETE FROM ${this.table} WHERE id = (SELECT id FROM ${this.table} WHERE ${where} LIMIT 1)`).run(...params);
        return { acknowledged: true, deletedCount: result.changes };
    }
    async deleteMany(filter = {}) {
        const params = [];
        const where = compileFilter(filter, params);
        const result = sqlite.prepare(`DELETE FROM ${this.table} WHERE ${where}`).run(...params);
        return { acknowledged: true, deletedCount: result.changes };
    }
    aggregate(pipeline = []) {
        let rows = this.find({}).exec().map((item) => plain(item));
        for (const stage of pipeline) {
            if (stage.$match) rows = rows.filter((item) => matchesInMemory(item, stage.$match));
            else if (stage.$group) {
                const groups = new Map();
                for (const item of rows) {
                    const id = evalExpression(stage.$group._id, item);
                    const key = JSON.stringify(plain(id));
                    if (!groups.has(key)) {
                        const group = { _id: id };
                        for (const [field, accumulator] of Object.entries(stage.$group)) {
                            if (field === '_id') continue;
                            if ('$sum' in accumulator) group[field] = 0;
                            else if ('$avg' in accumulator) { group[field] = 0; group[`__count_${field}`] = 0; }
                        }
                        groups.set(key, group);
                    }
                    const group = groups.get(key);
                    for (const [field, accumulator] of Object.entries(stage.$group)) {
                        if (field === '_id') continue;
                        if ('$sum' in accumulator) group[field] += Number(evalExpression(accumulator.$sum, item) || 0);
                        else if ('$avg' in accumulator) {
                            const value = Number(evalExpression(accumulator.$avg, item) || 0);
                            group[field] += value; group[`__count_${field}`] += 1;
                        }
                    }
                }
                rows = [...groups.values()].map((group) => {
                    for (const key of Object.keys(group).filter((name) => name.startsWith('__count_'))) {
                        const field = key.slice(8); group[field] = group[key] ? group[field] / group[key] : 0; delete group[key];
                    }
                    return group;
                });
            } else if (stage.$sort) {
                const entries = Object.entries(stage.$sort);
                rows.sort((a, b) => {
                    for (const [field, direction] of entries) {
                        const left = getPath(a, field), right = getPath(b, field);
                        const cmp = comparable(left) < comparable(right) ? -1 : comparable(left) > comparable(right) ? 1 : 0;
                        if (cmp) return cmp * (Number(direction) < 0 ? -1 : 1);
                    }
                    return 0;
                });
            } else if (stage.$limit) rows = rows.slice(0, Number(stage.$limit));
            else if (stage.$project) rows = rows.map((item) => Object.fromEntries(
                Object.entries(stage.$project)
                    .filter(([, enabled]) => enabled)
                    .map(([field, expression]) => [field, evalExpression(expression, item)])
            ));
        }
        return rows;
    }
    importDocuments(documents = []) {
        let imported = 0;
        const insertAll = sqlite.transaction((items) => {
            for (const item of items) {
                const data = { ...this._defaults(), ...plain(item) };
                data._id = String(data._id || this.generateId());
                const exists = sqlite.prepare(`SELECT 1 FROM ${this.table} WHERE id = ?`).get(data._id);
                if (exists) continue;
                this._persist(data, true);
                imported += 1;
            }
        });
        insertAll(documents);
        return imported;
    }
}

function matchesInMemory(document, filter = {}) {
    const compare = (left, operator, right) => {
        const a = comparable(left), b = comparable(right);
        switch (operator) {
            case '$in': return right.some((item) => comparable(item) === a);
            case '$ne': return a !== b;
            case '$gt': return a > b;
            case '$gte': return a >= b;
            case '$lt': return a < b;
            case '$lte': return a <= b;
            case '$exists': return right ? left !== undefined : left === undefined;
            case '$nin': return !right.some((item) => comparable(item) === a);
            default: return true;
        }
    };
    return Object.entries(filter).every(([field, condition]) => {
        if (field === '$or') return condition.some((item) => matchesInMemory(document, item));
        if (field === '$and') return condition.every((item) => matchesInMemory(document, item));
        if (field === '$nor') return !condition.some((item) => matchesInMemory(document, item));
        const value = getPath(document, field);
        if (condition instanceof RegExp) return condition.test(String(value ?? ''));
        if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition))
            return Object.entries(condition).every(([op, expected]) => op === '$regex' ? new RegExp(expected, condition.$options || '').test(String(value ?? '')) : op === '$options' ? true : compare(value, op, expected));
        return condition instanceof Date ? comparable(value) === condition.toISOString() : comparable(value) === comparable(condition);
    });
}

function migrateLegacyUserIds() {
    const legacyUsers = sqlite.prepare(`SELECT id, document FROM users WHERE id NOT LIKE 'AXP-%'`).all();
    if (!legacyUsers.length) return;

    const idMap = new Map();
    const usedIds = new Set(
        sqlite.prepare(`SELECT id FROM users WHERE id LIKE 'AXP-%'`).all().map((row) => String(row.id).toUpperCase())
    );

    for (const row of legacyUsers) {
        const oldId = String(row.id);
        let candidate = `AXP-${oldId.slice(-8).toUpperCase()}`;
        while (!/^AXP-[A-F0-9]{8}$/.test(candidate) || usedIds.has(candidate)) {
            candidate = `AXP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        }
        usedIds.add(candidate);
        idMap.set(oldId, candidate);
    }

    const runMigration = sqlite.transaction(() => {
        const updateUserStmt = sqlite.prepare(`UPDATE users SET id = ?, document = ? WHERE id = ?`);
        for (const row of legacyUsers) {
            const oldId = String(row.id);
            const newId = idMap.get(oldId);
            const doc = JSON.parse(row.document);
            doc._id = newId;
            if (doc.userId) doc.userId = newId;
            updateUserStmt.run(newId, JSON.stringify(doc), oldId);
        }

        const refTables = ['transactions', 'api_logs', 'api_rate_counters', 'processed_merchant_payments', 'withdrawals'];
        for (const table of refTables) {
            const rows = sqlite.prepare(`SELECT id, document FROM ${table}`).all();
            const updateDocStmt = sqlite.prepare(`UPDATE ${table} SET document = ? WHERE id = ?`);
            for (const row of rows) {
                const doc = JSON.parse(row.document);
                let changed = false;
                if (doc.userId && idMap.has(String(doc.userId))) {
                    doc.userId = idMap.get(String(doc.userId));
                    changed = true;
                }
                if (doc.gatewayMerchantUserId && idMap.has(String(doc.gatewayMerchantUserId))) {
                    doc.gatewayMerchantUserId = idMap.get(String(doc.gatewayMerchantUserId));
                    changed = true;
                }
                if (changed) {
                    updateDocStmt.run(JSON.stringify(doc), row.id);
                }
            }
        }

        const hasSnapshotTable = sqlite.prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merchant_payout_snapshots'`
        ).get();
        if (hasSnapshotTable) {
            const snapshots = sqlite.prepare(`SELECT snapshot_key FROM merchant_payout_snapshots`).all();
            const updateSnapStmt = sqlite.prepare(`UPDATE merchant_payout_snapshots SET snapshot_key = ? WHERE snapshot_key = ?`);
            for (const snap of snapshots) {
                const [prefix, ...rest] = String(snap.snapshot_key).split(':');
                if (idMap.has(prefix)) {
                    updateSnapStmt.run([idMap.get(prefix), ...rest].join(':'), snap.snapshot_key);
                }
            }
        }
    });

    runMigration();
}

migrateLegacyUserIds();

export const sqliteInfo = Object.freeze({ path: databasePath, tables: TABLES });
