import mongoose from 'mongoose';
import { sqlite, sqliteInfo } from './sqlite.js';
import { config } from './config.js';

mongoose.set('strictQuery', true);
mongoose.set('bufferCommands', false);

let chatConnectionPromise = null;

/** SQLite is the primary operational database. Opening the local file is synchronous and immediate. */
export async function connectDB() {
    if (!sqlite.open) throw new Error('SQLite database sudah ditutup.');
    return sqlite;
}

/** MongoDB is reserved for the live chat collection only. */
export async function connectChatDB() {
    if (mongoose.connection.readyState === 1) return mongoose.connection;
    if (!config.chatMongoUri) throw new Error('CHAT_MONGODB_URI belum diatur. MongoDB hanya diperlukan untuk fitur live chat.');
    if (!chatConnectionPromise) {
        chatConnectionPromise = mongoose.connect(config.chatMongoUri, {
            maxPoolSize: 10,
            minPoolSize: 0,
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 20000,
            connectTimeoutMS: 5000,
            heartbeatFrequencyMS: 10000,
            maxIdleTimeMS: 60000,
            family: 4,
            compressors: ['zlib']
        }).then((connection) => connection).catch((error) => {
            chatConnectionPromise = null;
            throw error;
        });
    }
    return chatConnectionPromise;
}

export { sqliteInfo };
