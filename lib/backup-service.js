import fs from 'node:fs/promises';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import archiver from 'archiver';
import { sqlite } from './sqlite.js';
import { connectChatDB } from './db.js';
import { ChatSession } from './models.js';
import { config } from './config.js';

const backupDirectory = path.resolve(process.cwd(), config.backupDirectory || './backups');
const statusFile = path.join(backupDirectory, 'backup-status.json');
let backupInFlight = null;
let schedulerTimer = null;

const state = {
    lastRunAt: null,
    lastSuccessAt: null,
    lastFileName: null,
    telegramSentAt: null,
    lastError: null,
    busy: false
};

async function persistStatus() {
    await fs.mkdir(backupDirectory, { recursive: true });
    await fs.writeFile(statusFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function readPreviousStatus() {
    try {
        const saved = JSON.parse(await fs.readFile(statusFile, 'utf8'));
        Object.assign(state, saved, { busy: false });
    } catch {}
}

function createZipArchive(zipPath, sqliteSnapshotPath, chatSessions, manifest) {
    return new Promise((resolve, reject) => {
        const output = createWriteStream(zipPath, { mode: 0o600 });
        const archive = archiver('zip', { zlib: { level: 7 } });
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        output.on('close', () => {
            if (settled) return;
            settled = true;
            resolve({ bytes: archive.pointer() });
        });
        output.on('error', fail);
        archive.on('error', fail);
        archive.on('warning', (error) => {
            if (error?.code !== 'ENOENT') fail(error);
        });
        archive.pipe(output);
        archive.file(sqliteSnapshotPath, { name: 'sqlite/arulzxd-pay.sqlite' });
        archive.append(JSON.stringify({ exportedAt: manifest.createdAt, count: chatSessions.length, sessions: chatSessions }), {
            name: 'mongodb/chat-sessions.json'
        });
        archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
        Promise.resolve(archive.finalize()).catch(fail);
    });
}

async function sendZipToTelegram(zipPath, manifest) {
    if (!config.telegramBotToken || !config.telegramChatId) {
        throw new Error('TELEGRAM_BOT_TOKEN dan TELEGRAM_BACKUP_CHAT_ID belum diatur.');
    }
    const buffer = await fs.readFile(zipPath);
    if (buffer.length > 49 * 1024 * 1024) {
        throw new Error('Ukuran ZIP melebihi batas aman 49 MB untuk pengiriman Telegram.');
    }

    const form = new FormData();
    form.append('chat_id', config.telegramChatId);
    form.append('caption', [
        'ArulzXD Pay · Backup otomatis',
        `Waktu: ${new Date(manifest.createdAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`,
        `Transaksi: ${manifest.sqlite?.transactions ?? 0}`,
        `Chat sessions: ${manifest.mongodb?.chatSessions ?? 0}`,
        'Arsip: SQLite + MongoDB Chat'
    ].join('\n'));
    form.append('document', new Blob([buffer], { type: 'application/zip' }), path.basename(zipPath));

    const response = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(45_000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result?.ok) {
        throw new Error(`Telegram sendDocument gagal: ${result?.description || response.statusText || response.status}`);
    }
    return result;
}

async function pruneOldBackups(keep = 10) {
    const entries = await fs.readdir(backupDirectory, { withFileTypes: true });
    const backups = await Promise.all(entries
        .filter((entry) => entry.isFile() && /^arulzxd-pay-backup-.*\.zip$/i.test(entry.name))
        .map(async (entry) => {
            const fullPath = path.join(backupDirectory, entry.name);
            const stat = await fs.stat(fullPath);
            return { fullPath, mtimeMs: stat.mtimeMs };
        }));
    backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
    await Promise.all(backups.slice(keep).map((file) => fs.rm(file.fullPath, { force: true })));
}

export async function createAndSendBackup({ trigger = 'schedule' } = {}) {
    if (backupInFlight) return backupInFlight;
    backupInFlight = (async () => {
        const startedAt = new Date();
        const timestamp = startedAt.toISOString().replace(/[:.]/g, '-');
        const zipPath = path.join(backupDirectory, `arulzxd-pay-backup-${timestamp}.zip`);
        const sqliteSnapshotPath = path.join(backupDirectory, `.sqlite-snapshot-${process.pid}-${Date.now()}.db`);
        state.busy = true;
        state.lastRunAt = startedAt.toISOString();
        state.lastError = null;
        await persistStatus();

        try {
            await fs.mkdir(backupDirectory, { recursive: true });
            await sqlite.backup(sqliteSnapshotPath);

            // Chat MongoDB is included as JSON so the archive covers both data stores.
            await connectChatDB();
            const chatSessions = await ChatSession.find({}).lean().exec();
            const counts = sqlite.prepare(`
                SELECT
                    (SELECT COUNT(*) FROM users) AS users,
                    (SELECT COUNT(*) FROM transactions) AS transactions,
                    (SELECT COUNT(*) FROM api_logs) AS apiLogs
            `).get();
            const manifest = {
                application: 'ArulzXD Pay',
                formatVersion: 1,
                createdAt: new Date().toISOString(),
                trigger,
                sqlite: counts,
                mongodb: { collection: 'chatsessions', chatSessions: chatSessions.length },
                included: ['sqlite/arulzxd-pay.sqlite', 'mongodb/chat-sessions.json']
            };

            const zipped = await createZipArchive(zipPath, sqliteSnapshotPath, chatSessions, manifest);
            const telegramResult = await sendZipToTelegram(zipPath, manifest);
            state.lastSuccessAt = manifest.createdAt;
            state.lastFileName = path.basename(zipPath);
            state.telegramSentAt = new Date().toISOString();
            state.lastError = null;
            await pruneOldBackups(10);
            await persistStatus();
            return {
                success: true,
                fileName: path.basename(zipPath),
                bytes: zipped.bytes,
                chatSessions: chatSessions.length,
                records: counts,
                telegramMessageId: telegramResult?.result?.message_id || null,
                createdAt: manifest.createdAt
            };
        } catch (error) {
            state.lastError = String(error?.message || error).slice(0, 500);
            await persistStatus().catch(() => {});
            throw error;
        } finally {
            state.busy = false;
            await fs.rm(sqliteSnapshotPath, { force: true }).catch(() => {});
            await persistStatus().catch(() => {});
        }
    })().finally(() => { backupInFlight = null; });
    return backupInFlight;
}

export async function getBackupStatus() {
    await readPreviousStatus();
    return {
        ...state,
        intervalHours: config.backupIntervalHours,
        telegramConfigured: Boolean(config.telegramBotToken && config.telegramChatId),
        directory: config.backupDirectory
    };
}

export function startBackupScheduler() {
    if (process.env.VERCEL || !config.telegramBotToken || !config.telegramChatId || schedulerTimer) return false;
    const intervalMs = config.backupIntervalHours * 60 * 60 * 1000;
    schedulerTimer = setInterval(() => {
        createAndSendBackup({ trigger: 'automatic' }).catch((error) => {
            console.error('[Backup] Scheduled backup failed:', error?.message || error);
        });
    }, intervalMs);
    schedulerTimer.unref?.();
    return true;
}
