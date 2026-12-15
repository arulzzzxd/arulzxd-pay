import 'dotenv/config';

const configuredBackupHours = Number(process.env.BACKUP_INTERVAL_HOURS || 2);

export const config = {
    port: Number(process.env.PORT) || 3000,
    chatMongoUri: process.env.CHAT_MONGODB_URI || process.env.MONGODB_URI || '',
    sqlitePath: process.env.SQLITE_DB_PATH || '',
    jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'dev_only_change_me_with_32_random_chars_minimum'),
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    googleCallbackUrl: process.env.GOOGLE_CALLBACK_URL || '',
    baseUrl: process.env.BASE_URL || process.env.APP_URL || '',
    appUrl: process.env.APP_URL || process.env.BASE_URL || '',
    gobizBaseUrl: process.env.GOBIZ_BASE_URL || 'https://api.gobiz.co.id',
    gobizOauthUrl: process.env.GOBIZ_OAUTH_URL || 'https://accounts.go-jek.com',
    isProd: process.env.NODE_ENV === 'production',
    adminWhatsapp: (process.env.ADMIN_WHATSAPP || '6285122629940').replace(/\D/g, ''),
    adminTelegram: (process.env.ADMIN_TELEGRAM || 'arulzxd').replace(/^@/, ''),
    adminSecretKey: process.env.ADMIN_SECRET_KEY || '',
    adminEmail: (process.env.ADMIN_EMAIL || 'haqqi.official13@gmail.com').trim().toLowerCase(),
    totpEncryptionKey: process.env.TOTP_ENCRYPTION_KEY || process.env.JWT_SECRET || '',
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: process.env.ADMIN_TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_BACKUP_CHAT_ID || '',
    backupIntervalHours: Number.isFinite(configuredBackupHours) ? Math.max(1, Math.min(24, configuredBackupHours)) : 2,
    backupDirectory: process.env.BACKUP_DIR || './backups'
};

