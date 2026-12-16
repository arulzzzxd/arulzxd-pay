import 'dotenv/config';
import mongoose from 'mongoose';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const entries = [
  ['CHAT_MONGODB_URI', process.env.CHAT_MONGODB_URI],
  ['MONGODB_URI', process.env.MONGODB_URI],
  ['LEGACY_MONGODB_URI', process.env.LEGACY_MONGODB_URI]
].filter(([, uri]) => typeof uri === 'string' && uri.trim());

const unique = [];
const seenUris = new Set();
for (const [label, uri] of entries) {
  const normalized = uri.trim();
  if (!seenUris.has(normalized)) {
    seenUris.add(normalized);
    unique.push({ label, uri: normalized });
  }
}

if (!unique.length) {
  console.log('[SKIP] Tidak ada CHAT_MONGODB_URI, MONGODB_URI, atau LEGACY_MONGODB_URI.');
  process.exit(0);
}

const rl = readline.createInterface({ input, output });
const opened = [];
try {
  for (const entry of unique) {
    const connection = await mongoose.createConnection(entry.uri, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 20000,
      maxPoolSize: 2
    }).asPromise();
    opened.push(connection);

    const databaseName = connection.db.databaseName;
    const hosts = connection.client?.options?.hosts;
    const endpoint = Array.isArray(hosts) && hosts.length
      ? hosts.map((host) => host.host).join(',')
      : (connection.host || 'MongoDB endpoint');

    if (!databaseName || ['admin', 'local', 'config'].includes(databaseName)) {
      throw new Error(`Database ${databaseName || '(kosong)'} tidak diizinkan untuk reset otomatis.`);
    }

    console.log('');
    console.log(`[TARGET] Variabel: ${entry.label}`);
    console.log(`[TARGET] Server : ${endpoint}`);
    console.log(`[TARGET] Database: ${databaseName}`);
    console.log('[WARNING] Seluruh koleksi dan dokumen pada database ini akan dihapus.');
    const answer = await rl.question(`Ketik "DROP ${databaseName}" untuk menghapus database ini: `);
    if (answer.trim() !== `DROP ${databaseName}`) {
      console.log(`[SKIP] Database ${databaseName} tidak dihapus.`);
      continue;
    }

    await connection.db.dropDatabase();
    console.log(`[DONE] Database ${databaseName} telah dikosongkan.`);
  }
} finally {
  rl.close();
  await Promise.allSettled(opened.map((connection) => connection.close()));
}
