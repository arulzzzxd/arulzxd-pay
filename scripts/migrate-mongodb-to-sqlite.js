import 'dotenv/config';
import mongoose from 'mongoose';
import { SqliteModel, sqliteInfo } from '../lib/sqlite.js';

const legacyUri = process.env.LEGACY_MONGODB_URI || process.env.MONGODB_URI;
if (!legacyUri) {
    throw new Error('Isi LEGACY_MONGODB_URI dengan URI MongoDB lama sebelum menjalankan migrasi.');
}

const collections = [
    ['users', 'users'],
    ['transactions', 'transactions'],
    ['apilogs', 'api_logs'],
    ['apiratecounters', 'api_rate_counters'],
    ['processedmerchantpayments', 'processed_merchant_payments']
];

function normalizeBson(value) {
    if (value == null) return value;
    if (value instanceof Date) return value.toISOString();
    if (typeof value?.toHexString === 'function') return value.toHexString();
    if (Array.isArray(value)) return value.map(normalizeBson);
    if (typeof value === 'object') {
        const result = {};
        for (const [key, child] of Object.entries(value)) {
            if (key === '__v') continue;
            result[key] = normalizeBson(child);
        }
        return result;
    }
    return value;
}

const db = await mongoose.connect(legacyUri, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    maxPoolSize: 3
});

try {
    const source = db.connection.db;
    const summary = [];
    for (const [collectionName, tableName] of collections) {
        const documents = await source.collection(collectionName).find({}).toArray();
        const model = new SqliteModel(tableName, { timestamps: false });
        const normalized = documents.map(normalizeBson);
        const imported = model.importDocuments(normalized);
        summary.push({ collection: collectionName, found: documents.length, imported });
    }
    console.log(JSON.stringify({
        status: 'completed',
        sqlite: sqliteInfo.path,
        collections: summary,
        note: 'ChatSession tidak dipindahkan; tetap berada di MongoDB.'
    }, null, 2));
} finally {
    await mongoose.disconnect();
}
