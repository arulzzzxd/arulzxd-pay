import express from 'express';
import path from 'path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import sharp from 'sharp';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import os from 'node:os';

import { config } from '../lib/config.js';
import { connectDB, connectChatDB } from '../lib/db.js';
import { memCache, enqueueApiLog, invalidateUserCache } from '../lib/cache.js';
import { sqlite } from '../lib/sqlite.js';
import { createAndSendBackup, getBackupStatus, startBackupScheduler } from '../lib/backup-service.js';
import { chatPublic, saveChatMessage } from '../lib/chat-service.js';
import { User, Transaction, ApiLog, ApiRateCounter, ProcessedMerchantPayment, Withdrawal, ChatSession, GlobalChatMessage, formatUserId } from '../lib/models.js';

// Dedicated ledger for manual administrator balance changes. These entries are
// intentionally kept separate from QRIS invoices so they cannot appear as fake
// paid transactions or affect QRIS settlement/reporting statistics.
sqlite.exec(`
    CREATE TABLE IF NOT EXISTS admin_balance_adjustments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        delta INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT 'Penyesuaian saldo oleh administrator',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS admin_balance_adjustments_user_time_idx
        ON admin_balance_adjustments(user_id, created_at DESC);
`);

function migrateLegacyAdminBalanceAdjustments() {
    const rows = sqlite.prepare(`
        SELECT id, document, created_at
        FROM transactions
        WHERE COALESCE(json_extract(document, '$.referenceId'), '') LIKE 'ADJ-%'
          AND COALESCE(json_extract(document, '$.paymentToken'), '') = ''
          AND COALESCE(json_extract(document, '$.customerName'), '') IN (
              'Penambahan Saldo Admin',
              'Pengurangan Saldo Admin',
              'Penambahan Transaksi Admin'
          )
    `).all();
    if (!rows.length) return;

    const insert = sqlite.prepare(`
        INSERT OR IGNORE INTO admin_balance_adjustments
            (id, user_id, delta, note, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    const remove = sqlite.prepare('DELETE FROM transactions WHERE id = ?');
    const migrate = sqlite.transaction((items) => {
        const batches = new Map();
        for (const row of items) {
            let doc = {};
            try { doc = JSON.parse(row.document || '{}'); } catch {}
            const customerName = String(doc.customerName || '');
            const walletCreditValue = doc.walletCredit;
            let delta = Number(walletCreditValue);
            if (walletCreditValue === undefined || walletCreditValue === null || !Number.isFinite(delta) || delta === 0) {
                delta = Number(doc.amount || 0);
            }
            if (customerName === 'Pengurangan Saldo Admin' && delta > 0) delta = -delta;
            const parsedDate = new Date(doc.createdAt || doc.paidAt || row.created_at || Date.now());
            const safeDate = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
            const invoiceMatch = String(doc.invoiceId || '').match(/^(INV-\d+)-(\d+)$/);
            const batchKey = invoiceMatch ? `${String(doc.userId || '')}:${invoiceMatch[1]}` : `single:${row.id}`;
            if (!batches.has(batchKey)) batches.set(batchKey, []);
            batches.get(batchKey).push({ row, doc, customerName, delta: Number.isFinite(delta) ? Math.trunc(delta) : 0, safeDate, sequence: invoiceMatch ? Number(invoiceMatch[2]) : 0 });
        }

        for (const batch of batches.values()) {
            const nonZero = batch.filter((item) => item.delta !== 0)
                .sort((a, b) => a.sequence - b.sequence || a.row.id.localeCompare(b.row.id));
            const latestMs = nonZero.reduce((max, item) => {
                const value = new Date(item.safeDate).getTime();
                return Number.isFinite(value) ? Math.max(max, value) : max;
            }, 0);
            nonZero.forEach((item, index) => {
                const timestamp = latestMs > 0
                    ? new Date(latestMs - ((nonZero.length - 1 - index) * 60000)).toISOString()
                    : item.safeDate;
                insert.run(
                    `legacy-${item.row.id}`,
                    String(item.doc.userId || ''),
                    item.delta,
                    item.customerName || 'Penyesuaian saldo admin',
                    String(item.doc.createdBy || 'legacy-admin'),
                    timestamp
                );
            });
            // Zero-value legacy rows were fake transaction placeholders. Remove
            // them from the QRIS transaction table instead of showing Rp 0 invoices.
            for (const item of batch) remove.run(item.row.id);
        }
    });
    migrate(rows);
}

migrateLegacyAdminBalanceAdjustments();
import {
    gobizRequestOtp,
    gobizVerifyOtp,
    gobizLoginWithPassword,
    gobizConnectWithToken,
    checkGopayIncomingPayment
} from '../lib/gopay.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');
const privateAdminFile = path.join(__dirname, '..', 'private', 'admin.html');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 4 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
        const allowed = ['image/png', 'image/jpeg', 'image/webp'];
        cb(allowed.includes(file.mimetype) ? null : new Error('Format gambar harus PNG, JPG, atau WEBP.'), allowed.includes(file.mimetype));
    }
});
function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a,b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) || a >= 224 ||
            (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
    }
    if (net.isIPv6(ip)) {
        const normalized = ip.toLowerCase();
        // Only globally routable 2000::/3 is allowed; this also blocks mapped IPv4.
        return !(normalized.startsWith('2') || normalized.startsWith('3')) ||
            normalized.startsWith('2001:db8:') || normalized.startsWith('2001:10:');
    }
    return true;
}
async function assertSafeWebhook(raw) {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) throw new Error('Webhook wajib menggunakan HTTPS dan tanpa kredensial URL.');
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw new Error('Host webhook tidak diizinkan.');
    const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(x => x.address);
    if (!ips.length || ips.some(isPrivateIp)) throw new Error('Alamat IP webhook tidak diizinkan.');
    return u.toString();
}


/* =========================================================================
   EMVCo QRIS DINAMIS & CRC16-CCITT (IDENTIK & KOMPATIBEL DENGAN index2.js)
   ========================================================================= */
function normalizeQrisString(qrisString) {
    return String(qrisString || '').replace(/^\uFEFF/, '').trim().replace(/[\r\n\t\u200B-\u200D\u2060]/g, '');
}

function calcCRC16(str) {
    let crc = 0xFFFF;
    for (let c = 0; c < str.length; c++) {
        const code = str.charCodeAt(c);
        if (code > 0x7F) throw new Error('QRIS mengandung karakter non-ASCII yang tidak valid.');
        crc ^= code << 8;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseEmvTlvTags(qrisPayload) {
    const raw = String(qrisPayload || '');
    const tags = [];
    let idx = 0;
    while (idx < raw.length) {
        if (idx + 4 > raw.length) throw new Error(`Struktur TLV QRIS tidak lengkap pada posisi ${idx}.`);
        const tag = raw.slice(idx, idx + 2);
        const lenText = raw.slice(idx + 2, idx + 4);
        if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenText)) {
            throw new Error(`Header TLV QRIS tidak valid pada posisi ${idx}.`);
        }
        const len = Number(lenText);
        if (idx + 4 + len > raw.length) throw new Error(`Panjang tag ${tag} QRIS tidak sesuai.`);
        const value = raw.slice(idx + 4, idx + 4 + len);
        tags.push({ tag, value });
        idx += 4 + len;
    }
    return tags;
}

function decodeQrisPayload(qrisString) {
    const raw = normalizeQrisString(qrisString);
    if (!raw.startsWith('000201') || raw.length < 24) {
        throw new Error('Format string QRIS tidak valid (harus diawali 000201 dan memiliki CRC).');
    }
    if (raw.slice(-8, -4) !== '6304') {
        throw new Error('Format CRC QRIS tidak valid. QRIS harus diakhiri tag 6304 dan 4 digit checksum.');
    }

    const providedCrc = raw.slice(-4).toUpperCase();
    const bodyWithoutCrc = raw.slice(0, -4);
    const computedCrc = calcCRC16(bodyWithoutCrc);
    const tags = parseEmvTlvTags(raw.slice(0, -8));
    const map = {};
    tags.forEach((t) => { map[t.tag] = t.value; });

    return {
        isValidCrc: providedCrc === computedCrc,
        providedCrc,
        computedCrc,
        normalizedQris: raw,
        pointOfInitiation: map['01'] === '12' ? 'dynamic' : 'static',
        merchantName: (map['59'] || 'MERCHANT').trim(),
        merchantCity: (map['60'] || '').trim(),
        postalCode: (map['61'] || '').trim(),
        currencyCode: map['53'] || '360',
        countryCode: map['58'] || 'ID',
        amount: map['54'] ? Number(map['54']) : null
    };
}

function convertStaticToDynamicQris(staticQris, nominal) {
    const raw = normalizeQrisString(staticQris);
    if (!raw.startsWith('000201')) {
        throw new Error('String QRIS statis tidak valid.');
    }
    if (!decodeQrisPayload(raw).isValidCrc) throw new Error('Checksum CRC QRIS statis tidak valid.');

    const amountInt = Math.round(Number(nominal));
    if (!amountInt || amountInt <= 0) {
        throw new Error('Nominal QRIS harus lebih besar dari 0.');
    }

    const amountStr = String(amountInt);
    const tag54Value = `54${String(amountStr.length).padStart(2, '0')}${amountStr}`;

    const tags = parseEmvTlvTags(raw);
    if (tags.length > 0) {
        const rebuilt = [];
        let inserted54 = false;

        for (const item of tags) {
            if (item.tag === '63') break;
            if (item.tag === '54') continue;

            if (item.tag === '01') {
                rebuilt.push('010212');
                continue;
            }

            if (item.tag === '58' && !inserted54) {
                rebuilt.push(tag54Value);
                inserted54 = true;
            }

            const lenStr = String(item.value.length).padStart(2, '0');
            rebuilt.push(`${item.tag}${lenStr}${item.value}`);
        }

        if (!inserted54) {
            rebuilt.push(tag54Value);
        }

        const payloadBeforeCrc = rebuilt.join('') + '6304';
        return payloadBeforeCrc + calcCRC16(payloadBeforeCrc);
    }

    let qrisWithoutCrc = raw.slice(0, -4).replace('010211', '010212');
    const countryTagIndex = qrisWithoutCrc.indexOf('5802ID');
    if (countryTagIndex !== -1) {
        qrisWithoutCrc =
            qrisWithoutCrc.slice(0, countryTagIndex) +
            tag54Value +
            qrisWithoutCrc.slice(countryTagIndex);
    } else {
        const crcTagIndex = qrisWithoutCrc.lastIndexOf('6304');
        qrisWithoutCrc =
            qrisWithoutCrc.slice(0, crcTagIndex) +
            tag54Value +
            qrisWithoutCrc.slice(crcTagIndex);
    }
    return qrisWithoutCrc + calcCRC16(qrisWithoutCrc);
}

function getBaseUrl(req) {
    const envBase = (config.baseUrl || process.env.BASE_URL || '').replace(/\/$/, '');
    if (envBase) return envBase;
    return getRequestOrigin(req);
}

function getRequestOrigin(req) {
    const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim().toLowerCase();
    const proto = rawProto === 'http' ? 'http' : 'https';
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
    const validHost = /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host) || /^\[[a-f0-9:]+\](?::\d{1,5})?$/i.test(host);
    if (validHost) return `${proto}://${host}`;
    return (config.baseUrl || process.env.BASE_URL || '').replace(/\/$/, '');
}

function getGoogleCallbackUrl(req) {
    return (config.googleCallbackUrl || process.env.GOOGLE_CALLBACK_URL || `${getBaseUrl(req)}/auth/google/callback`).trim();
}

function sanitizeReturnTo(rawUrl, fallback = '/proyek') {
    if (!rawUrl || typeof rawUrl !== 'string') return fallback;
    const trimmed = rawUrl.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
    return trimmed;
}

app.use(express.json({ limit: '256kb', verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(express.urlencoded({ extended: true, limit: '64kb', parameterLimit: 100 }));
app.use(cookieParser());
const privatePagePaths = new Set([
    '/login', '/login.html', '/proyek', '/proyek.html', '/dashboard', '/dashboard.html', '/profile', '/profile.html',
    '/transactions', '/transactions.html', '/qris', '/console', '/penarikan', '/status',
    '/qris', '/qris.html', '/admin', '/admin.html'
]);
app.use((req, res, next) => {
    if (privatePagePaths.has(req.path)) {
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        res.set('Cache-Control', 'private, no-store, max-age=0');
    }
    next();
});
app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    next();
});
// Rolling request sampler for the live dashboard monitor (in-memory, last 60 seconds).
const serverRequestTicks = [];
app.use((req, _res, next) => { const now = Date.now(); serverRequestTicks.push(now); while (serverRequestTicks.length && serverRequestTicks[0] < now - 60000) serverRequestTicks.shift(); next(); });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { status: false, message: 'Terlalu banyak percobaan. Coba lagi 15 menit.' } });
const uploadLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
const publicPaymentLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Terlalu banyak permintaan status pembayaran. Coba beberapa saat lagi.' } });
// Per-user API minute quota is enforced after the API key is resolved in requireApiKey.
app.use('/api/merchant', authLimiter);
app.use(['/api/auth/login', '/api/auth/register', '/api/auth/forgot-password'], authLimiter);
// Vercel maps /admin and /admin.html through the protected catch-all function route.
// Normalize those internal rewrite paths before the static handler runs.
app.use((req, _res, next) => {
    if (req.path === '/api/admin') req.url = '/admin';
    else if (req.path === '/api/admin-static-block') req.url = '/admin.html';
    next();
});

app.get('/pay/:paymentToken', (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Cache-Control', 'no-store, max-age=0');
    return res.sendFile(path.join(publicDir, 'pay.html'));
});

const dynamicPublicPages = new Map([
    ['/', { file: 'index.html', canonical: '/' }], ['/index.html', { file: 'index.html', canonical: '/' }],
    ['/docs', { file: 'docs.html', canonical: '/docs' }], ['/docs.html', { file: 'docs.html', canonical: '/docs' }],
    ['/privacy', { file: 'privacy.html', canonical: '/privacy' }], ['/privacy.html', { file: 'privacy.html', canonical: '/privacy' }],
    ['/terms', { file: 'terms.html', canonical: '/terms' }], ['/terms.html', { file: 'terms.html', canonical: '/terms' }],
    ['/proyek', { file: 'project.html', canonical: '/proyek' }], ['/proyek.html', { file: 'project.html', canonical: '/proyek' }],
    ['/profile', { file: 'profile.html' }], ['/profile.html', { file: 'profile.html' }],
    ['/transactions', { file: 'transactions.html' }], ['/transactions.html', { file: 'transactions.html' }],
    ['/login', { file: 'login.html' }], ['/login.html', { file: 'login.html' }],
    ['/qris', { file: 'qris.html' }], ['/qris.html', { file: 'qris.html' }], ['/status', { file: 'status.html' }], ['/penarikan', { file: 'penarikan.html' }]
]);
app.use(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const page = dynamicPublicPages.get(req.path);
    if (!page) return next();
    try {
        const origin = getRequestOrigin(req);
        let html = await fs.readFile(path.join(publicDir, page.file), 'utf8');
        html = html
            .replaceAll('https://www.haqqiofficial.web.id', origin)
            .replaceAll('https://haqqiofficial.web.id', origin)
            .replaceAll('https://arulzxd.biz.id', origin)
            .replaceAll('__SITE_ORIGIN__', origin);
        if (page.canonical) {
            html = html.replace(/<link rel="canonical" href="[^"]*"\s*\/?\s*>/i,
                `<link rel="canonical" href="${origin}${page.canonical}" />`);
            html = html.replace(/<meta property="og:url" content="[^"]*"\s*\/?\s*>/i,
                `<meta property="og:url" content="${origin}${page.canonical}" />`);
        }
        html = html
            .replace(/<meta property="og:image" content="[^"]*"\s*\/?\s*>/i,
                `<meta property="og:image" content="${origin}/assets/og-arulzxd-pay.png" />`)
            .replace(/<meta name="twitter:image" content="[^"]*"\s*\/?\s*>/i,
                `<meta name="twitter:image" content="${origin}/assets/og-arulzxd-pay.png" />`);
        res.type('html').set('Cache-Control', 'public, max-age=0, must-revalidate').set('Vary', 'Host, X-Forwarded-Host, X-Forwarded-Proto').send(html);
    } catch (error) {
        next(error);
    }
});

app.get('/robots.txt', (req, res) => {
    const baseUrl = getRequestOrigin(req);
    res.type('text/plain').set('Cache-Control', 'public, max-age=3600');
    return res.send([
        'User-agent: *', 'Allow: /', 'Disallow: /api/', 'Disallow: /admin', 'Disallow: /admin.html',
        'Disallow: /proyek', 'Disallow: /dashboard', 'Disallow: /dashboard.html', 'Disallow: /profile', 'Disallow: /profile.html',
        'Disallow: /transactions', 'Disallow: /transactions.html', 'Disallow: /qris', 'Disallow: /login',
        'Disallow: /login.html', 'Disallow: /pay/', `Sitemap: ${baseUrl}/sitemap.xml`
    ].join('\n'));
});
app.get('/sitemap.xml', (req, res) => {
    const baseUrl = getRequestOrigin(req);
    const urls = [
        ['/', 'weekly', '1.0'], ['/docs', 'weekly', '0.8'],
        ['/privacy', 'yearly', '0.3'], ['/terms', 'yearly', '0.3']
    ];
    const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        urls.map(([route, frequency, priority]) => `<url><loc>${baseUrl}${route}</loc><changefreq>${frequency}</changefreq><priority>${priority}</priority></url>`).join('') +
        '</urlset>';
    return res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(body);
});

const staticPublicFiles = express.static(publicDir, {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
        if (/\.html?$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        } else {
            // Static assets use a short cache; HTML remains revalidated after deploys.
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        }
    }
});
app.use((req, res, next) => {
    if (req.path === '/admin.html') return res.status(404).end();
    return staticPublicFiles(req, res, next);
});
app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    if (req.path.startsWith('/api/v1/')) return next();
    const origin = req.get('origin');
    if (!origin) return next();
    try {
        if (new URL(origin).host !== req.get('host')) return res.status(403).json({ status: false, message: 'Origin tidak diizinkan.' });
    } catch { return res.status(403).json({ status: false, message: 'Origin tidak valid.' }); }
    next();
});

// Pastikan koneksi database aktif untuk /api dan /auth
app.use(['/api', '/auth'], async (req, res, next) => {
    try {
        await connectDB();
        await cleanupLegacyUserGatewayAccounts();
        next();
    } catch (err) {
        if (req.originalUrl.startsWith('/auth')) {
            return res.redirect('/login?error=' + encodeURIComponent('Koneksi database gagal, silakan coba lagi.'));
        }
        res.status(500).json({ status: false, message: 'Database connection error.' });
    }
});

// MongoDB is kept exclusively for live chat; other API requests never wait for MongoDB.
app.use(['/api/chat', '/api/admin/chat', '/api/global-chat'], async (_req, res, next) => {
    try { await connectChatDB(); next(); }
    catch { res.status(503).json({ status: false, message: 'Database chat MongoDB tidak tersedia.' }); }
});

function setAuthCookie(res, userId) {
    const currentUser = typeof userId === 'object' ? userId : null;
    const uid = currentUser ? currentUser._id : userId;
    const token = jwt.sign({ uid, sv: Number(currentUser?.sessionVersion || 0) }, config.jwtSecret, { expiresIn: '7d' });
    const isSecure = Boolean(config.isProd || process.env.VERCEL || process.env.NODE_ENV === 'production');
    res.cookie('axp_session', token, {
        httpOnly: true,
        secure: isSecure,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000
    });
    return token;
}

async function syncUserQuotaAndPlan(user) {
    // Backward-compatible cleanup for old rows. The current rate limit is stored
    // in ApiRateCounter and does not need per-user plan/quota fields.
    const retiredFields = [
        'premiumQrisBackground', 'premiumQrisTheme', 'plan', 'planExpiredAt',
        'planExpiryReminderSentAt', 'dailyQuotaLimit', 'dailyQuotaUsed', 'quotaResetDate'
    ];
    let changed = false;
    for (const field of retiredFields) {
        if (Object.prototype.hasOwnProperty.call(user, field)) {
            delete user[field];
            changed = true;
        }
    }
    if (changed) await user.save();
}

async function requireUser(req, res, next) {
    try {
        const token = req.cookies?.axp_session || (req.headers.authorization || '').replace('Bearer ', '');
        if (!token) return res.status(401).json({ status: false, message: 'Sesi tidak valid. Silakan login.' });

        const decoded = jwt.verify(token, config.jwtSecret);
        let user = await User.findById(decoded.uid);
        if (!user && decoded.uid && !/^AXP-/i.test(String(decoded.uid))) {
            user = await User.findById(formatUserId(decoded.uid));
            if (user) setAuthCookie(res, user);
        }
        if (!user) return res.status(401).json({ status: false, message: 'Akun tidak ditemukan.' });
        if (Number(decoded.sv ?? 0) !== Number(user.sessionVersion || 0)) return res.status(401).json({ status: false, message: 'Sesi telah dicabut. Silakan login kembali.' });

        await syncConfiguredAdminRole(user);
        await syncUserQuotaAndPlan(user);
        req.user = user;
        next();
    } catch {
        res.status(401).json({ status: false, message: 'Sesi kedaluwarsa. Silakan login kembali.' });
    }
}

function accountModerationStatus(user) {
    if (isUnlimitedAdmin(user)) return 'approved';
    return ['pending', 'approved', 'suspended'].includes(user?.moderationStatus)
        ? user.moderationStatus : 'approved';
}
function requireNotSuspended(req, res, next) {
    return requireUser(req, res, (error) => {
        if (error) return next(error);
        if (accountModerationStatus(req.user) === 'suspended') return res.status(403).json({ status: false, code: 'ACCOUNT_SUSPENDED', message: req.user.suspensionReason || 'Akun ditangguhkan administrator.' });
        return next();
    });
}
function requireApprovedUser(req, res, next) {
    return requireUser(req, res, (error) => {
        if (error) return next(error);
        const status = accountModerationStatus(req.user);
        if (status === 'suspended') {
            return res.status(403).json({ status: false, code: 'ACCOUNT_SUSPENDED', message: req.user.suspensionReason || 'Akun ditangguhkan oleh administrator.' });
        }
        if (status !== 'approved') {
            return res.status(403).json({ status: false, code: 'ACCOUNT_REVIEW_PENDING', message: 'Akun belum aktif. Lengkapi tujuan penggunaan dan tunggu persetujuan administrator.' });
        }
        return next();
    });
}

function sendApiError(res, httpStatus, errorCode, message, extra = {}) {
    return res.status(httpStatus).json({
        success: false,
        status: false,
        provider: 'ArulzXD Pay',
        error_code: errorCode,
        message,
        ...extra
    });
}

async function syncConfiguredAdminRole(user) {
    const isConfiguredAdmin = String(user?.email || '').trim().toLowerCase() === config.adminEmail;
    const expectedRole = isConfiguredAdmin ? 'admin' : 'user';
    if (user && user.role !== expectedRole) {
        user.role = expectedRole;
        await user.save();
    }
    return user;
}

let legacyGatewayCleanupPromise = null;
async function cleanupLegacyUserGatewayAccounts() {
    if (!legacyGatewayCleanupPromise) {
        legacyGatewayCleanupPromise = (async () => {
            const legacyUsers = await User.find({ email: { $ne: config.adminEmail } });
            let cleaned = 0;
            for (const user of legacyUsers) {
                const gateway = user.gopayMerchant || {};
                const hasLegacyCredentials = Boolean(
                    gateway.isConnected || gateway.accessToken || gateway.refreshToken || gateway.staticQris ||
                    (Array.isArray(user.merchantAccounts) && user.merchantAccounts.length) ||
                    user.merchantAuthDraft?.otpToken
                );
                if (!hasLegacyCredentials) continue;
                user.gopayMerchant = {
                    isConnected: false, connectedAt: null, phoneNumber: '', merchantId: '', merchantName: '',
                    accessToken: '', refreshToken: '', tokenExpiresAt: null, staticQris: '', otpToken: ''
                };
                user.merchantAccounts = [];
                user.merchantAuthDraft = { phoneNumber: '', otpToken: '', expiresAt: null };
                await user.save();
                cleaned++;
            }
            return cleaned;
        })().catch((error) => {
            legacyGatewayCleanupPromise = null;
            throw error;
        });
    }
    return legacyGatewayCleanupPromise;
}

const isUnlimitedAdmin = (user) => user?.role === 'admin' && String(user?.email || '').trim().toLowerCase() === config.adminEmail;
const adminPlanInfo = Object.freeze({
    id: 'admin', name: 'Administrator', price: 0, quota: null, dailyQuota: null, rpm: null,
    description: 'Akses administrator tanpa batas request.', features: ['Akses panel administrator', 'Tanpa batas request']
});
function planInfoFor(user) {
    return isUnlimitedAdmin(user) ? adminPlanInfo : {
        id: 'account', name: 'Akun', price: 0, quota: null, dailyQuota: null, rpm: 4,
        description: 'Akun aktif dengan batas 4 request per menit.', features: ['Saldo akun', 'Riwayat transaksi', 'Statistik dan log API']
    };
}

async function enforcePlanRpm(user, res) {
    if (isUnlimitedAdmin(user)) return true;
    const limit = 4;
    const now = new Date();
    const windowStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
    const expiresAt = new Date(windowStart.getTime() + 2 * 60000);
    let counter;
    try {
        counter = await ApiRateCounter.findOneAndUpdate(
            { userId: user._id, windowStart },
            { $inc: { count: 1 }, $setOnInsert: { expiresAt } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
    } catch (error) {
        if (error?.code !== 11000) {
            sendApiError(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Layanan pembatasan request sementara tidak tersedia. Coba lagi sebentar.');
            return false;
        }
        try { counter = await ApiRateCounter.findOneAndUpdate(
            { userId: user._id, windowStart }, { $inc: { count: 1 } }, { new: true }
        ); } catch {
            sendApiError(res, 503, 'RATE_LIMIT_UNAVAILABLE', 'Layanan pembatasan request sementara tidak tersedia. Coba lagi sebentar.');
            return false;
        }
    }
    const count = Number(counter?.count || 1);
    const resetAt = windowStart.getTime() + 60000;
    res.set('X-RateLimit-Limit', String(limit));
    res.set('X-RateLimit-Remaining', String(Math.max(0, limit - count)));
    res.set('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
    if (count > limit) {
        res.set('Retry-After', String(Math.max(1, Math.ceil((resetAt - now.getTime()) / 1000))));
        sendApiError(res, 429, 'RATE_LIMIT_EXCEEDED', `Batas akun adalah ${limit} request per menit.`, {
            rate_limit: { limit, window_seconds: 60 }
        });
        return false;
    }
    return true;
}

function connectedAccountSnapshot(gm) {
    return {
        isConnected: true, connectedAt: gm.connectedAt || new Date(), phoneNumber: gm.phoneNumber || '',
        merchantId: gm.merchantId || '', merchantName: gm.merchantName || '', accessToken: gm.accessToken || '',
        refreshToken: gm.refreshToken || '', tokenExpiresAt: gm.tokenExpiresAt || null, staticQris: gm.staticQris || ''
    };
}
function merchantAccountKey(account) {
    return String(account?.merchantId || account?.phoneNumber || '').trim().toLowerCase();
}
function currentMerchantCount(user) {
    const ids = new Set();
    for (const account of user.merchantAccounts || []) {
        const key = merchantAccountKey(account);
        if (key) ids.add(key);
    }
    if (user.gopayMerchant?.isConnected) {
        const activeKey = merchantAccountKey(user.gopayMerchant);
        if (activeKey) ids.add(activeKey);
    }
    return ids.size;
}
function canLinkMerchant(user, merchantId = '') {
    if (isUnlimitedAdmin(user)) return true;
    const key = String(merchantId || '').trim().toLowerCase();
    if (!key) return false;
    const exists = (user.merchantAccounts || []).some((account) => merchantAccountKey(account) === key) ||
        (user.gopayMerchant?.isConnected && merchantAccountKey(user.gopayMerchant) === key);
    return false;
}
async function setConnectedMerchant(user, merchant) {
    const now = new Date();
    const incoming = { ...merchant, isConnected: true, connectedAt: now, otpToken: '' };
    const newKey = merchantAccountKey(incoming);
    if (!newKey) throw new Error('Identitas akun akun pembayaran tidak dapat diverifikasi.');

    const accounts = user.merchantAccounts || [];
    const old = user.gopayMerchant?.isConnected ? connectedAccountSnapshot(user.gopayMerchant) : null;
    const oldKey = merchantAccountKey(old);

    // Keep the previous active account available for switching, without duplicates.
    if (old && oldKey && oldKey !== newKey) {
        const oldIndex = accounts.findIndex((account) => merchantAccountKey(account) === oldKey);
        if (oldIndex >= 0) accounts[oldIndex] = old;
        else accounts.push(old);
    }

    // Always upsert the newly verified account. The previous implementation could
    // set it as active without persisting it in merchantAccounts when a limit was hit.
    const incomingIndex = accounts.findIndex((account) => merchantAccountKey(account) === newKey);
    if (incomingIndex >= 0) accounts[incomingIndex] = incoming;
    else accounts.push(incoming);

    // De-duplicate legacy records so the UI count and activation list stay consistent.
    const unique = new Map();
    for (const account of accounts) {
        const key = merchantAccountKey(account);
        if (key) unique.set(key, account?.toObject ? account.toObject() : account);
    }
    user.merchantAccounts = [...unique.values()];
    user.gopayMerchant = { ...incoming };
    user.merchantAuthDraft = { phoneNumber: '', otpToken: '', expiresAt: null };
    invalidateUserCache(user._id, user.apiKey);
}
function merchantDisconnectAt(user) {
    if (!user.gopayMerchant?.isConnected || isUnlimitedAdmin(user)) return null;
    const connectedAt = user.gopayMerchant.connectedAt || user.createdAt || new Date();
    // Keep the existing standard-account cooldown (7 days) without storing a legacy plan.
    return new Date(new Date(connectedAt).getTime() + 7 * 86400000);
}
async function chargeSingleApiQuotaAndLog(user, req, res, startTime) {
    let recorded = false;
    const record = () => {
        if (recorded) return;
        recorded = true;
        enqueueApiLog({ userId:user._id, endpoint:req.originalUrl.split('?')[0], method:req.method,
            statusCode:Number(res.statusCode || 500), latencyMs:Math.max(1, Date.now()-startTime), ip:req.ip || '' });
    };
    res.once('finish', record);
    res.once('close', record);
    return true;
}

async function requireApiKey(req, res, next) {
    const startTime = Date.now();
    req.apiStartTime = startTime;
    const apiKey = req.headers['x-api-key'];
    if (!apiKey || !String(apiKey).trim()) return sendApiError(res, 401, 'MISSING_API_KEY', 'Header X-API-Key wajib disertakan.', { hint: 'Gunakan API key dari halaman Profil.' });
    const user = await User.findOne({ apiKey: String(apiKey).trim() });
    if (!user) return sendApiError(res, 401, 'INVALID_API_KEY', 'API key tidak valid atau sudah dirotasi.');
    await syncConfiguredAdminRole(user);
    const moderationStatus = accountModerationStatus(user);
    if (moderationStatus !== 'approved') return sendApiError(res, 403, moderationStatus === 'suspended' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_REVIEW_PENDING', moderationStatus === 'suspended' ? (user.suspensionReason || 'Akun ditangguhkan administrator.') : 'Akun belum disetujui administrator. Lengkapi tujuan penggunaan pada halaman Profil.');
    await syncUserQuotaAndPlan(user);
    req.merchantUser = user;
    await chargeSingleApiQuotaAndLog(user, req, res, startTime);
    if (!await enforcePlanRpm(user, res)) return;
    next();
}


/* =========================================================================
   LIVE CHAT CUSTOMER SERVICE
   ========================================================================= */
async function requireAdmin(req, res, next) {
    await requireUser(req, res, async (err) => {
        if (err) return next(err);
        if (!isUnlimitedAdmin(req.user)) return res.status(403).json({ status: false, message: 'Akses administrator tidak tersedia untuk akun ini.' });
        next();
    });
}
async function compressedChatImage(req) {
    if (!req.file) return '';
    const output = await sharp(req.file.buffer).rotate().resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 76, mozjpeg: true }).toBuffer();
    if (output.length > 900 * 1024) throw new Error('Foto terlalu besar setelah kompresi.');
    return `data:image/jpeg;base64,${output.toString('base64')}`;
}
app.get('/api/chat', requireApprovedUser, async (req, res) => {
    const session = await ChatSession.findOne({ userId: req.user._id });
    if (!session) return res.json({ status: true, session: null, messages: [] });
    session.unreadUser = 0;
    const now = new Date();
    for (const message of session.messages || []) if (message.senderRole === 'admin' && !message.readAt) message.readAt = now;
    await session.save();
    const publicSession = chatPublic(session);
    res.json({ status: true, session: publicSession, messages: publicSession.messages });
});
app.post('/api/chat/messages', requireApprovedUser, uploadLimiter, imageUpload.single('image'), async (req, res) => {
    try {
        const imageUrl = await compressedChatImage(req);
        const session = await saveChatMessage(req.user, 'user', req.body.text, imageUrl, { replyToId: req.body.replyTo, senderName: req.user.name });
        res.json({ status: true, session: chatPublic(session) });
    } catch (err) { res.status(400).json({ status: false, message: err.message }); }
});
app.get('/api/admin/chat/sessions', requireAdmin, async (_req, res) => {
    const sessions = await ChatSession.find({}).sort({ lastMessageAt: -1 }).select('-messages').lean();
    res.json({ status: true, sessions });
});
app.get('/api/admin/chat/:userId', requireAdmin, async (req, res) => {
    const session = await ChatSession.findOne({ userId: req.params.userId });
    if (!session) return res.status(404).json({ status: false, message: 'Percakapan tidak ditemukan.' });
    session.unreadAdmin = 0;
    const now = new Date();
    for (const message of session.messages || []) if (message.senderRole === 'user' && !message.readAt) message.readAt = now;
    await session.save();
    res.json({ status: true, session: chatPublic(session) });
});
app.post('/api/admin/chat/:userId/messages', requireAdmin, uploadLimiter, imageUpload.single('image'), async (req, res) => {
    try {
        const user = await User.findById(req.params.userId);
        if (!user) return res.status(404).json({ status: false, message: 'User tidak ditemukan.' });
        const imageUrl = await compressedChatImage(req);
        const session = await saveChatMessage(user, 'admin', req.body.text, imageUrl, { replyToId: req.body.replyTo, senderName: req.user?.name || 'Admin' });
        res.json({ status: true, session: chatPublic(session) });
    } catch (err) { res.status(400).json({ status: false, message: err.message }); }
});
app.get('/api/global-chat', requireApprovedUser, async (req, res) => {
    const rows = await GlobalChatMessage.find({}).sort({ createdAt: -1 }).limit(120).lean();
    rows.reverse();
    const admin = isUnlimitedAdmin(req.user);
    const messages = rows.map(message => {
        const deleted = Boolean(message.deletedAt);
        const owner = formatUserId(message.userId) === formatUserId(req.user._id);
        return {
            id: String(message._id), userId: formatUserId(message.userId), senderRole: message.deletedByRole === 'admin' ? 'admin' : message.senderRole,
            senderName: message.deletedByRole === 'admin' || message.senderRole === 'admin' ? 'Cs Arulzxd Pay' : message.senderName,
            isOwn: owner,
            text: message.text, replyTo: message.replyTo || null, createdAt: message.createdAt, deletedAt: message.deletedAt || null,
            canDelete: !deleted && (admin || owner)
        };
    });
    return res.json({ status: true, messages });
});

app.post('/api/global-chat', requireApprovedUser, async (req, res) => {
    try {
        const text = String(req.body.text || '').trim();
        if (!text || text.length > 1200) return res.status(400).json({ status: false, message: 'Pesan wajib diisi dan maksimal 1.200 karakter.' });
        let replyTo = null;
        const replyToId = String(req.body.replyTo || '').trim();
        if (replyToId) {
            if (!/^[a-f0-9]{24}$/i.test(replyToId)) return res.status(400).json({ status: false, message: 'Referensi pesan balasan tidak valid.' });
            const referenced = await GlobalChatMessage.findById(replyToId).lean();
            if (!referenced || referenced.deletedAt) return res.status(404).json({ status: false, message: 'Pesan yang ingin dibalas tidak ditemukan.' });
            replyTo = {
                messageId: String(referenced._id),
                senderName: referenced.senderRole === 'admin' ? 'Cs Arulzxd Pay' : referenced.senderName,
                text: String(referenced.text || '').slice(0, 500)
            };
        }
        const message = await GlobalChatMessage.create({
            userId: req.user._id, senderRole: isUnlimitedAdmin(req.user) ? 'admin' : 'user',
            senderName: isUnlimitedAdmin(req.user) ? 'Cs Arulzxd Pay' : String(req.user.name || 'Pengguna').slice(0, 80), text, replyTo
        });
        return res.status(201).json({ status: true, message: { id: String(message._id), text: message.text, createdAt: message.createdAt } });
    } catch (error) { return res.status(400).json({ status: false, message: error.message || 'Pesan gagal dikirim.' }); }
});
app.delete('/api/global-chat/:messageId', requireApprovedUser, async (req, res) => {
    const message = await GlobalChatMessage.findById(req.params.messageId);
    if (!message) return res.status(404).json({ status: false, message: 'Pesan tidak ditemukan.' });
    const admin = isUnlimitedAdmin(req.user);
    const owner = formatUserId(message.userId) === formatUserId(req.user._id);
    if (!admin && !owner) return res.status(403).json({ status: false, message: 'Anda hanya dapat menghapus pesan sendiri.' });
    if (!message.deletedAt) {
        message.deletedAt = new Date();
        message.deletedByRole = admin ? 'admin' : 'user';
        message.deletedByName = admin ? 'Cs Arulzxd Pay' : String(req.user.name || 'Pengguna').slice(0, 80);
        message.text = admin ? 'Pesan telah dihapus oleh Cs Arulzxd Pay' : 'Pesan telah dihapus oleh pengguna';
        await message.save();
    }
    return res.json({ status: true, message: 'Pesan berhasil dihapus.' });
});

app.get('/api/admin/settings', requireAdmin, (_req, res) => {
    try {
        const row = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?').get('JUMLAH_TRANSAKSI_TAMBAHAN');
        const value = Math.max(1, Math.min(200, Math.round(Number(row?.value || 30))));
        return res.json({ status: true, settings: { JUMLAH_TRANSAKSI_TAMBAHAN: value } });
    } catch {
        return res.status(500).json({ status: false, message: 'Pengaturan sistem gagal dibaca.' });
    }
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
    const value = Number(req.body?.JUMLAH_TRANSAKSI_TAMBAHAN);
    if (!Number.isInteger(value) || value < 1 || value > 200) {
        return res.status(400).json({ status: false, message: 'JUMLAH_TRANSAKSI_TAMBAHAN harus berupa bilangan bulat 1 sampai 200.' });
    }
    try {
        sqlite.prepare(`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run('JUMLAH_TRANSAKSI_TAMBAHAN', String(value), new Date().toISOString());
        return res.json({ status: true, settings: { JUMLAH_TRANSAKSI_TAMBAHAN: value }, message: 'Jumlah transaksi tambahan berhasil disimpan.' });
    } catch {
        return res.status(500).json({ status: false, message: 'Pengaturan sistem gagal disimpan.' });
    }
});

app.get('/api/admin/gateway/overview', requireAdmin, async (_req, res) => {
    try {
        const stats = sqlite.prepare(`
            SELECT
                (SELECT COUNT(*) FROM users) AS totalUsers,
                (SELECT COUNT(*) FROM users WHERE json_extract(document, '$.gopayMerchant.isConnected') = 1) AS connectedMerchants,
                (SELECT COUNT(*) FROM transactions) AS totalTransactions,
                (SELECT COUNT(*) FROM transactions WHERE json_extract(document, '$.status') = 'paid') AS successfulTransactions,
                (SELECT COUNT(*) FROM transactions WHERE json_extract(document, '$.status') = 'pending') AS pendingTransactions,
                (SELECT COALESCE(SUM(CAST(json_extract(document, '$.amount') AS INTEGER)), 0) FROM transactions WHERE json_extract(document, '$.status') = 'paid') AS netRevenue,
                (SELECT COUNT(*) FROM api_logs WHERE julianday(json_extract(document, '$.createdAt')) >= julianday('now', '-24 hours')) AS apiRequests24h
        `).get();
        const recentTransactions = sqlite.prepare(`
            SELECT
                t.id,
                json_extract(t.document, '$.invoiceId') AS invoiceId,
                json_extract(t.document, '$.referenceId') AS referenceId,
                json_extract(t.document, '$.amount') AS amount,
                json_extract(t.document, '$.status') AS status,
                json_extract(t.document, '$.createdAt') AS createdAt,
                json_extract(t.document, '$.paidAt') AS paidAt,
                json_extract(t.document, '$.paymentToken') AS paymentToken,
                json_extract(u.document, '$.name') AS userName,
                json_extract(u.document, '$.email') AS userEmail
            FROM transactions t
            LEFT JOIN users u ON u.id = json_extract(t.document, '$.userId')
            ORDER BY COALESCE(json_extract(t.document, '$.paidAt'), json_extract(t.document, '$.createdAt')) DESC
            LIMIT 15
        `).all();
        const transactionsWithPaymentUrl = recentTransactions.map((row) => ({
            ...row,
            paymentUrl: row.paymentToken ? `${getRequestOrigin(_req)}/pay/${encodeURIComponent(row.paymentToken)}` : null
        }));
        return res.json({ status: true, stats, recentTransactions: transactionsWithPaymentUrl, baseUrl: getBaseUrl(_req) });
    } catch (error) {
        return res.status(500).json({ status: false, message: 'Gagal memuat ringkasan gateway admin.' });
    }
});

app.get('/api/admin/backup/status', requireAdmin, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json({ status: true, backup: await getBackupStatus() });
});

app.post('/api/admin/backup/run', requireAdmin, async (_req, res) => {
    try {
        const result = await createAndSendBackup({ trigger: 'manual-admin' });
        return res.json({ status: true, backup: result, message: 'Backup ZIP berhasil dikirim ke Telegram.' });
    } catch (error) {
        return res.status(503).json({ status: false, message: error?.message || 'Backup gagal.' });
    }
});

app.get('/admin', requireAdmin, (_req, res) => res.sendFile(privateAdminFile));

/* =========================================================================
   1. AUTH ROUTES — PASSWORD + GOOGLE AUTHENTICATOR (TOTP)
   ========================================================================= */

// Retire persisted email-OTP challenges from older versions.
sqlite.exec('DROP TABLE IF EXISTS auth_otp_challenges;');

const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW_STEPS = 1;
const TOTP_PENDING_TTL_MS = 10 * 60 * 1000;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function totpEncryptionKey() {
    const configured = String(config.totpEncryptionKey || config.jwtSecret || '').trim();
    if (configured.length < 32) {
        throw new Error('TOTP_ENCRYPTION_KEY wajib diisi minimal 32 karakter (atau gunakan JWT_SECRET yang kuat).');
    }
    return crypto.createHash('sha256').update(`ArulzXD Pay TOTP v1:${configured}`).digest();
}

function encryptTotpSecret(secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', totpEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptTotpSecret(payload) {
    const [version, ivText, tagText, dataText] = String(payload || '').split('.');
    if (version !== 'v1' || !ivText || !tagText || !dataText) throw new Error('Secret authenticator tidak valid.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', totpEncryptionKey(), Buffer.from(ivText, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8');
}

function base32Encode(buffer) {
    let bits = 0, value = 0, output = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(input) {
    const clean = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '').replace(/=+$/g, '');
    if (!clean) throw new Error('Secret authenticator kosong.');
    let bits = 0, value = 0;
    const output = [];
    for (const char of clean) {
        const index = BASE32_ALPHABET.indexOf(char);
        if (index < 0) throw new Error('Format secret authenticator tidak valid.');
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            output.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(output);
}

function generateTotpSecret() {
    return base32Encode(crypto.randomBytes(20));
}

function totpAtStep(secret, step) {
    const key = base32Decode(secret);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = crypto.createHmac('sha1', key).update(counter).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary = ((digest[offset] & 0x7f) << 24) |
        ((digest[offset + 1] & 0xff) << 16) |
        ((digest[offset + 2] & 0xff) << 8) |
        (digest[offset + 3] & 0xff);
    return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

function verifyTotpCode(secret, submittedCode, lastUsedStep = -1) {
    const code = String(submittedCode || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) return null;
    const currentStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_SECONDS);
    for (let offset = -TOTP_WINDOW_STEPS; offset <= TOTP_WINDOW_STEPS; offset++) {
        const candidateStep = currentStep + offset;
        if (candidateStep <= Number(lastUsedStep ?? -1)) continue;
        const expected = totpAtStep(secret, candidateStep);
        const a = Buffer.from(expected);
        const b = Buffer.from(code);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) return candidateStep;
    }
    return null;
}

function recoveryCodeHash(code) {
    const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!normalized) return '';
    return crypto.createHmac('sha256', totpEncryptionKey()).update(`recovery:${normalized}`).digest('hex');
}

function generateRecoveryCodes(count = 8) {
    const codes = [];
    for (let i = 0; i < count; i++) {
        const raw = crypto.randomBytes(8).toString('hex').toUpperCase();
        codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`);
    }
    return codes;
}

function consumeRecoveryCode(user, suppliedCode) {
    const hashes = Array.isArray(user.totpRecoveryCodeHashes) ? user.totpRecoveryCodeHashes : [];
    const target = recoveryCodeHash(suppliedCode);
    if (!target) return false;
    const targetBuffer = Buffer.from(target, 'hex');
    const index = hashes.findIndex((stored) => {
        try {
            const candidate = Buffer.from(String(stored), 'hex');
            return candidate.length === targetBuffer.length && crypto.timingSafeEqual(candidate, targetBuffer);
        } catch { return false; }
    });
    if (index < 0) return false;
    user.totpRecoveryCodeHashes = hashes.filter((_, i) => i !== index);
    return true;
}

async function verifyTotpOrRecovery(user, { totpCode, recoveryCode } = {}) {
    if (!user?.totpEnabled || !user.totpSecretEnc) return { valid: false };
    if (String(totpCode || '').trim()) {
        let secret;
        try { secret = decryptTotpSecret(user.totpSecretEnc); } catch { return { valid: false }; }
        const step = verifyTotpCode(secret, totpCode, Number(user.totpLastUsedStep ?? -1));
        if (step === null) return { valid: false };
        user.totpLastUsedStep = step;
        return { valid: true, method: 'totp', step };
    }
    if (consumeRecoveryCode(user, recoveryCode)) return { valid: true, method: 'recovery' };
    return { valid: false };
}

function buildTotpUri(secret, email) {
    const label = `ArulzXD Pay:${String(email || '').trim()}`;
    const params = new URLSearchParams({
        secret, issuer: 'ArulzXD Pay', algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_SECONDS)
    });
    return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

async function verifyCurrentPasswordIfAvailable(user, password) {
    if (user.passwordHash && !await bcrypt.compare(String(password || ''), user.passwordHash)) {
        throw Object.assign(new Error('Password saat ini tidak sesuai.'), { statusCode: 401 });
    }
}

app.get('/api/auth/me', async (req, res) => {
    try {
        const token = req.cookies?.axp_session || (req.headers.authorization || '').replace('Bearer ', '');
        if (!token) return res.json({ status: true, authenticated: false });

        const decoded = jwt.verify(token, config.jwtSecret);
        let user = await User.findById(decoded.uid);
        if (!user && decoded.uid && !/^AXP-/i.test(String(decoded.uid))) {
            user = await User.findById(formatUserId(decoded.uid));
            if (user) setAuthCookie(res, user);
        }
        if (!user || Number(decoded.sv ?? 0) !== Number(user.sessionVersion || 0)) return res.json({ status: true, authenticated: false });

        await syncConfiguredAdminRole(user);
        await syncUserQuotaAndPlan(user);
        const formattedId = formatUserId(user._id);
        return res.json({
            status: true,
            authenticated: true,
            user: {
                id: formattedId,
                userId: formattedId,
                purpose: user.purpose || '',
                moderationStatus: accountModerationStatus(user),
                suspensionReason: user.suspensionReason || '',
                name: user.name,
                email: user.email,
                avatar: user.avatar,
                role: user.role,
                adminPlan: isUnlimitedAdmin(user),
                plan: isUnlimitedAdmin(user) ? 'admin' : 'account',
                planInfo: planInfoFor(user),
                rateLimitPerMinute: isUnlimitedAdmin(user) ? null : 4,
                maxAccounts: null,
                accountCount: 0
            }
        });
    } catch {
        return res.json({ status: true, authenticated: false });
    }
});

app.get('/api/auth/config', (_req, res) => {
    res.json({ status: true, googleEnabled: Boolean(config.googleClientId && config.googleClientSecret) });
});

// Safe auth diagnostic endpoint; no email transport is used by authentication.
app.get('/api/auth/health', (_req, res) => {
    return res.status(200).json({
        status: true, service: 'auth', runtime: process.version,
        database: Boolean(sqlite && sqlite.open), totpAvailable: true,
        timestamp: new Date().toISOString()
    });
});

// Registration no longer requires email delivery or an email challenge.
app.post('/api/auth/register', async (req, res) => {
    try {
        const name = String(req.body.name || '').trim().slice(0, 80);
        const email = String(req.body.email || '').toLowerCase().trim();
        const password = String(req.body.password || '');
        const purpose = String(req.body.purpose || '').trim().slice(0, 1000);
        if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || purpose.length < 10) {
            return res.status(400).json({ status: false, message: 'Nama, email valid, password minimal 8 karakter, dan tujuan penggunaan minimal 10 karakter wajib diisi.' });
        }
        if (await User.findOne({ email })) return res.status(409).json({ status: false, message: 'Email sudah terdaftar. Silakan masuk akun.' });
        const user = await User.create({
            name, email, passwordHash: await bcrypt.hash(password, 12), purpose,
            role: email === config.adminEmail ? 'admin' : 'user',
            moderationStatus: email === config.adminEmail ? 'approved' : 'pending'
        });
        setAuthCookie(res, user);
        return res.status(201).json({
            status: true, moderationStatus: accountModerationStatus(user),
            message: email === config.adminEmail ? 'Akun administrator berhasil dibuat.' : 'Pendaftaran berhasil. Akun menunggu peninjauan administrator sebelum dapat digunakan.'
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ status: false, message: error.message || 'Pendaftaran gagal diproses.' });
    }
});

// Password login; TOTP is required only when the account has enabled it.
app.post('/api/auth/login', async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        const password = String(req.body.password || '');
        const user = await User.findOne({ email });
        if (!user || !user.passwordHash || !await bcrypt.compare(password, user.passwordHash)) {
            return res.status(401).json({ status: false, message: 'Email atau password salah.' });
        }
        if (accountModerationStatus(user) === 'suspended') return res.status(403).json({ status: false, message: user.suspensionReason || 'Akun ditangguhkan administrator.' });
        if (user.totpEnabled) {
            const code = String(req.body.totpCode || '').trim();
            const recoveryCode = String(req.body.recoveryCode || '').trim();
            if (!code && !recoveryCode) {
                return res.status(200).json({ status: false, code: 'TOTP_REQUIRED', message: 'Masukkan kode 6 digit dari Google Authenticator atau recovery code.' });
            }
            const verification = await verifyTotpOrRecovery(user, { totpCode: code, recoveryCode });
            if (!verification.valid) return res.status(401).json({ status: false, code: 'TOTP_INVALID', message: 'Kode authenticator atau recovery code tidak valid / sudah digunakan.' });
            await user.save();
        }
        setAuthCookie(res, user);
        return res.json({ status: true, moderationStatus: accountModerationStatus(user), message: 'Login berhasil.' });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ status: false, message: error.message || 'Login gagal diproses.' });
    }
});

// Password reset is available only for accounts that have configured TOTP.
// Accounts without an authenticator must use the existing administrator support process.
app.post('/api/auth/forgot-password', async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        const newPassword = String(req.body.newPassword || '');
        if (newPassword.length < 8) return res.status(400).json({ status: false, message: 'Password baru minimal 8 karakter.' });
        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ status: false, message: 'Email atau kode pemulihan tidak valid.' });
        if (!user.totpEnabled) return res.status(403).json({ status: false, code: 'TOTP_NOT_ENABLED', message: 'Google Authenticator belum terhubung. Hubungi CS ArulzXD Pay untuk pemulihan akun.' });
        const verification = await verifyTotpOrRecovery(user, {
            totpCode: String(req.body.totpCode || '').trim(), recoveryCode: String(req.body.recoveryCode || '').trim()
        });
        if (!verification.valid) return res.status(401).json({ status: false, message: 'Kode Google Authenticator atau recovery code tidak valid.' });
        user.passwordHash = await bcrypt.hash(newPassword, 12);
        user.sessionVersion = Number(user.sessionVersion || 0) + 1;
        await user.save();
        setAuthCookie(res, user);
        return res.json({ status: true, message: 'Password berhasil diperbarui menggunakan verifikasi authenticator.' });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ status: false, message: error.message || 'Reset password gagal diproses.' });
    }
});

const totpActionLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { status: false, message: 'Terlalu banyak percobaan keamanan. Coba lagi 15 menit.' } });

app.post('/api/auth/totp/google-verify', totpActionLimiter, async (req, res) => {
    try {
        const rawChallenge = String(req.cookies?.axp_totp_challenge || '');
        if (!rawChallenge) return res.status(401).json({ status: false, message: 'Sesi verifikasi Google tidak ditemukan. Ulangi login Google.' });
        const challenge = jwt.verify(rawChallenge, config.jwtSecret);
        if (challenge.purpose !== 'google_totp') return res.status(401).json({ status: false, message: 'Sesi verifikasi Google tidak valid.' });
        const user = await User.findById(challenge.uid);
        if (!user || Number(challenge.sv ?? 0) !== Number(user.sessionVersion || 0)) {
            res.clearCookie('axp_totp_challenge', { path: '/' });
            return res.status(401).json({ status: false, message: 'Sesi verifikasi telah kedaluwarsa. Silakan login Google kembali.' });
        }
        if (accountModerationStatus(user) === 'suspended') return res.status(403).json({ status: false, message: user.suspensionReason || 'Akun ditangguhkan administrator.' });
        const verification = await verifyTotpOrRecovery(user, {
            totpCode: String(req.body.totpCode || '').trim(),
            recoveryCode: String(req.body.recoveryCode || '').trim()
        });
        if (!verification.valid) return res.status(401).json({ status: false, message: 'Kode Google Authenticator atau recovery code tidak valid.' });
        await user.save();
        res.clearCookie('axp_totp_challenge', { path: '/' });
        setAuthCookie(res, user);
        const destination = accountModerationStatus(user) === 'pending' ? '/profile?review=pending' : sanitizeReturnTo(challenge.redirectTo, '/profile');
        return res.json({ status: true, moderationStatus: accountModerationStatus(user), redirectTo: destination, message: 'Verifikasi authenticator berhasil.' });
    } catch (error) {
        return res.status(401).json({ status: false, message: error.message || 'Verifikasi Google Authenticator gagal.' });
    }
});

app.get('/api/profile/totp/status', requireNotSuspended, async (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    return res.json({
        status: true,
        enabled: Boolean(req.user.totpEnabled && req.user.totpSecretEnc),
        enabledAt: req.user.totpEnabledAt || null,
        recoveryCodesRemaining: Array.isArray(req.user.totpRecoveryCodeHashes) ? req.user.totpRecoveryCodeHashes.length : 0
    });
});

app.post('/api/profile/totp/setup', requireNotSuspended, totpActionLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    try {
        if (req.user.totpEnabled) return res.status(409).json({ status: false, message: 'Google Authenticator sudah terhubung pada akun ini.' });
        await verifyCurrentPasswordIfAvailable(req.user, req.body.currentPassword);
        const secret = generateTotpSecret();
        const expiresAt = new Date(Date.now() + TOTP_PENDING_TTL_MS);
        req.user.totpPendingSecretEnc = encryptTotpSecret(secret);
        req.user.totpPendingExpiresAt = expiresAt;
        await req.user.save();
        const otpauthUrl = buildTotpUri(secret, req.user.email);
        const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { errorCorrectionLevel: 'M', margin: 2, width: 280 });
        return res.json({
            status: true, qrDataUrl, manualKey: secret,
            expiresAt: expiresAt.toISOString(),
            message: 'Pindai QR atau masukkan kunci setup secara manual ke aplikasi authenticator, lalu verifikasi kode 6 digit.'
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ status: false, message: error.message || 'Tidak dapat membuat konfigurasi authenticator.' });
    }
});

app.post('/api/profile/totp/cancel', requireNotSuspended, totpActionLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    try {
        if (req.user.totpEnabled) return res.status(409).json({ status: false, message: 'Authenticator sudah aktif; gunakan tombol Putuskan Koneksi untuk menonaktifkannya.' });
        req.user.totpPendingSecretEnc = '';
        req.user.totpPendingExpiresAt = null;
        await req.user.save();
        return res.json({ status: true, message: 'Pemasangan authenticator dibatalkan dan kunci sementara telah dihapus.' });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message || 'Tidak dapat membatalkan pemasangan authenticator.' });
    }
});

app.post('/api/profile/totp/verify', requireNotSuspended, totpActionLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    try {
        if (req.user.totpEnabled) return res.status(409).json({ status: false, message: 'Google Authenticator sudah aktif.' });
        const expiry = req.user.totpPendingExpiresAt ? new Date(req.user.totpPendingExpiresAt).getTime() : 0;
        if (!req.user.totpPendingSecretEnc || !expiry || expiry <= Date.now()) {
            req.user.totpPendingSecretEnc = '';
            req.user.totpPendingExpiresAt = null;
            await req.user.save();
            return res.status(400).json({ status: false, message: 'Sesi pemasangan kedaluwarsa. Buat QR baru dari Profile.' });
        }
        const secret = decryptTotpSecret(req.user.totpPendingSecretEnc);
        const step = verifyTotpCode(secret, req.body.totpCode, -1);
        if (step === null) return res.status(400).json({ status: false, message: 'Kode 6 digit tidak cocok. Periksa waktu perangkat dan coba lagi.' });
        const recoveryCodes = generateRecoveryCodes(8);
        req.user.totpSecretEnc = req.user.totpPendingSecretEnc;
        req.user.totpPendingSecretEnc = '';
        req.user.totpPendingExpiresAt = null;
        req.user.totpEnabled = true;
        req.user.totpEnabledAt = new Date();
        req.user.totpLastUsedStep = step;
        req.user.totpRecoveryCodeHashes = recoveryCodes.map(recoveryCodeHash);
        req.user.sessionVersion = Number(req.user.sessionVersion || 0) + 1;
        await req.user.save();
        setAuthCookie(res, req.user);
        return res.json({
            status: true, recoveryCodes,
            message: 'Google Authenticator berhasil diaktifkan. Simpan recovery code ini sekarang; kode tidak akan ditampilkan lagi.'
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message || 'Verifikasi authenticator gagal.' });
    }
});

app.post('/api/profile/totp/disable', requireNotSuspended, totpActionLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    try {
        await verifyCurrentPasswordIfAvailable(req.user, req.body.currentPassword);
        const verification = await verifyTotpOrRecovery(req.user, {
            totpCode: String(req.body.totpCode || '').trim(), recoveryCode: String(req.body.recoveryCode || '').trim()
        });
        if (!verification.valid) return res.status(401).json({ status: false, message: 'Masukkan kode authenticator aktif atau recovery code yang belum digunakan.' });
        req.user.totpEnabled = false;
        req.user.totpSecretEnc = '';
        req.user.totpPendingSecretEnc = '';
        req.user.totpPendingExpiresAt = null;
        req.user.totpEnabledAt = null;
        req.user.totpLastUsedStep = -1;
        req.user.totpRecoveryCodeHashes = [];
        req.user.sessionVersion = Number(req.user.sessionVersion || 0) + 1;
        await req.user.save();
        setAuthCookie(res, req.user);
        return res.json({ status: true, message: 'Google Authenticator berhasil diputus dari akun ArulzXD Pay. Hapus juga entri ArulzXD Pay dari aplikasi authenticator Anda.' });
    } catch (error) {
        return res.status(error.statusCode || 500).json({ status: false, message: error.message || 'Gagal memutus Google Authenticator.' });
    }
});

function googleOAuthCookieOptions() {
    return { httpOnly: true, secure: Boolean(config.isProd || process.env.VERCEL || process.env.NODE_ENV === 'production'), sameSite: 'lax', maxAge: 10 * 60 * 1000, path: '/' };
}
app.get('/auth/google', (req, res) => {
    if (!config.googleClientId || !config.googleClientSecret) {
        return res.redirect('/login?error=' + encodeURIComponent('Login Google belum dikonfigurasi. Tambahkan GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET pada environment server.'));
    }
    const state = crypto.randomBytes(32).toString('hex');
    const returnTo = sanitizeReturnTo(req.query.returnTo, '/profile');
    res.cookie('axp_google_state', state, googleOAuthCookieOptions());
    res.cookie('axp_google_return_to', returnTo, googleOAuthCookieOptions());
    const params = new URLSearchParams({
        client_id: config.googleClientId,
        redirect_uri: getGoogleCallbackUrl(req),
        response_type: 'code',
        scope: 'openid email profile',
        state,
        prompt: 'select_account'
    });
    return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});
app.get('/auth/google/callback', async (req, res) => {
    const cookieState = String(req.cookies?.axp_google_state || '');
    const queryState = String(req.query.state || '');
    const returnTo = sanitizeReturnTo(String(req.cookies?.axp_google_return_to || '/profile'), '/profile');
    res.clearCookie('axp_google_state', { path: '/' });
    res.clearCookie('axp_google_return_to', { path: '/' });
    if (!config.googleClientId || !config.googleClientSecret) return res.redirect('/login?error=' + encodeURIComponent('Login Google belum dikonfigurasi.'));
    if (!cookieState || !queryState || cookieState !== queryState) return res.redirect('/login?error=' + encodeURIComponent('Verifikasi keamanan login Google gagal. Silakan coba lagi.'));
    if (req.query.error) return res.redirect('/login?error=' + encodeURIComponent('Login Google dibatalkan atau tidak dapat dilanjutkan.'));
    const code = String(req.query.code || '');
    if (!code) return res.redirect('/login?error=' + encodeURIComponent('Kode otorisasi Google tidak ditemukan.'));
    try {
        const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code, client_id: config.googleClientId, client_secret: config.googleClientSecret,
                redirect_uri: getGoogleCallbackUrl(req), grant_type: 'authorization_code'
            }), signal: AbortSignal.timeout(12000)
        });
        const tokenData = await tokenResponse.json();
        if (!tokenResponse.ok || !tokenData.access_token) throw new Error('Google tidak memberikan token akses yang valid.');
        const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
            headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(12000)
        });
        const profile = await profileResponse.json();
        const email = String(profile.email || '').trim().toLowerCase();
        if (!profileResponse.ok || !email || profile.email_verified !== true || !profile.sub) throw new Error('Email Google belum terverifikasi atau profil tidak lengkap.');
        let user = await User.findOne({ email });
        if (!user) {
            user = await User.create({
                name: String(profile.name || email.split('@')[0]).trim().slice(0, 80),
                email, googleId: String(profile.sub),
                avatar: /^https:\/\//i.test(String(profile.picture || '')) ? String(profile.picture).slice(0, 1000) : '',
                purpose: '', role: email === config.adminEmail ? 'admin' : 'user',
                moderationStatus: email === config.adminEmail ? 'approved' : 'pending'
            });
        } else {
            if (accountModerationStatus(user) === 'suspended') throw new Error(user.suspensionReason || 'Akun ini telah ditangguhkan administrator.');
            user.googleId = String(profile.sub);
            if (!user.avatar && /^https:\/\//i.test(String(profile.picture || ''))) user.avatar = String(profile.picture).slice(0, 1000);
            if (email !== config.adminEmail && !String(user.purpose || '').trim()) user.moderationStatus = 'pending';
            await user.save();
        }
        await syncConfiguredAdminRole(user);
        if (user.totpEnabled && user.totpSecretEnc) {
            const challengeToken = jwt.sign({
                uid: user._id, sv: Number(user.sessionVersion || 0),
                purpose: 'google_totp', redirectTo: returnTo
            }, config.jwtSecret, { expiresIn: '5m' });
            res.clearCookie('axp_session');
            res.cookie('axp_totp_challenge', challengeToken, {
                httpOnly: true, secure: Boolean(config.isProd || process.env.VERCEL || process.env.NODE_ENV === 'production'),
                sameSite: 'lax', maxAge: 5 * 60 * 1000, path: '/'
            });
            return res.redirect('/login?totpChallenge=google');
        }
        setAuthCookie(res, user);
        const destination = accountModerationStatus(user) === 'pending' ? '/profile?setupPurpose=1' : returnTo;
        return res.redirect(destination);
    } catch (error) {
        return res.redirect('/login?error=' + encodeURIComponent(error.message || 'Login Google gagal.'));
    }
});

app.post('/api/auth/logout', (req, res) => {
    res.clearCookie('axp_session');
    res.clearCookie('axp_totp_challenge', { path: '/' });
    res.json({ status: true });
});

/* Endpoint lama tetap menolak permintaan paket agar klien versi lama tidak membuat order. */
app.get('/api/plans', (_req, res) => res.status(410).json({ status: false, message: 'Fitur paket sudah tidak tersedia.' }));
app.post('/api/plans/order', (_req, res) => res.status(410).json({ status: false, message: 'Fitur paket sudah tidak tersedia.' }));

/* Gateway tunggal: kredensial provider hanya dibaca dari akun administrator. */
async function getPlatformMerchantUser() {
    const email = String(config.adminEmail || '').trim().toLowerCase();
    if (!email) return null;
    const admin = await User.findOne({ email });
    if (!admin) return null;
    await syncConfiguredAdminRole(admin);
    return isUnlimitedAdmin(admin) ? admin : null;
}

async function verifySingleTransaction(_owner, trx) {
    if (!trx || trx.status !== 'pending') return false;
    if (trx.expiredAt && new Date(trx.expiredAt).getTime() <= Date.now()) {
        trx.status = 'expired';
        await trx.save();
        return false;
    }
    const admin = await getPlatformMerchantUser();
    const merchant = admin?.gopayMerchant || {};
    // QRIS statis saja tidak cukup untuk memeriksa mutasi; dibutuhkan sesi admin yang valid.
    if (!admin || !merchant.isConnected || !merchant.staticQris || !merchant.accessToken) return false;
    try {
        const matched = await checkGopayIncomingPayment(admin, Number(trx.totalAmount || 0), trx.createdAt || new Date());
        if (!matched?.matched) return false;
        const providerTransactionId = String(matched.gopayTrxId || '').trim();
        if (providerTransactionId) {
            const key = `gobiz:${providerTransactionId}`;
            let claim = await ProcessedMerchantPayment.findOne({ key });
            if (claim && String(claim.invoiceId || '') !== String(trx.invoiceId)) return false;
            if (!claim) {
                try {
                    claim = await ProcessedMerchantPayment.create({ key, invoiceId: trx.invoiceId, userId: trx.userId, claimedAt: new Date() });
                } catch (claimError) {
                    if (claimError?.code !== 11000) throw claimError;
                    claim = await ProcessedMerchantPayment.findOne({ key });
                    if (!claim || String(claim.invoiceId || '') !== String(trx.invoiceId)) return false;
                }
            }
        }
        trx.status = 'paid';
        trx.gopayTrxId = String(matched.gopayTrxId || '');
        trx.customerName = String(matched.customerName || 'QRIS Customer');
        trx.paidAt = matched.paidAt ? new Date(matched.paidAt) : new Date();
        // Jadwal settlement mengikuti waktu transaksi benar-benar lunas, bukan waktu invoice dibuat.
        trx.settlementAt = await calculateSettlementAt(trx.paidAt);
        await trx.save();
        const owner = await User.findById(trx.userId);
        if (owner?.webhookUrl) {
            try {
                await assertSafeWebhook(owner.webhookUrl);
                const payload = {
                    event: 'payment.paid', invoice_id: trx.invoiceId, reference_id: trx.referenceId || '',
                    amount: Number(trx.amount || 0), fee_amount: Number(trx.feeAmount || 0),
                    wallet_credit: Number(trx.walletCredit ?? trx.amount ?? 0), total_amount: Number(trx.totalAmount || 0),
                    status: trx.status, paid_at: trx.paidAt
                };
                const raw = JSON.stringify(payload);
                const signature = crypto.createHmac('sha256', String(owner.webhookSecret || '')).update(raw).digest('hex');
                const response = await fetch(owner.webhookUrl, {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ArulzXD-Signature': signature },
                    body: raw, signal: AbortSignal.timeout(7000)
                });
                trx.webhookSent = response.ok;
                trx.webhookLastStatus = response.status;
                await trx.save();
            } catch (webhookError) {
                trx.webhookSent = false;
                trx.webhookLastStatus = 0;
                await trx.save().catch(() => {});
                console.warn('[Payment webhook]', webhookError.message);
            }
        }
        return true;
    } catch (error) {
        console.warn('[Payment status check]', error.message);
        return false;
    }
}

/* =========================================================================
   SALDO AKUN, BIAYA, SETTLEMENT, PENARIKAN, DAN DATA ADMIN
   ========================================================================= */
function jakartaDateParts(value = new Date()) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(value);
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return { year: Number(map.year), month: Number(map.month), day: Number(map.day), hour: Number(map.hour), minute: Number(map.minute) };
}
function dateKeyUtc(year, month, day) {
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
// Kalender libur nasional Indonesia diambil otomatis; tidak membutuhkan ENV.
// Cache in-memory 24 jam dan tetap menggunakan data terakhir jika layanan kalender gagal.
const indonesiaHolidayCache = new Map();
const HOLIDAY_CACHE_TTL = 24 * 60 * 60 * 1000;
async function getIndonesiaPublicHolidays(year) {
    const cached = indonesiaHolidayCache.get(year);
    if (cached && Date.now() - cached.fetchedAt < HOLIDAY_CACHE_TTL) return cached.dates;
    try {
        const response = await fetch(`https://date.nager.at/api/v3/PublicHolidays/${year}/ID`, {
            headers: { Accept: 'application/json', 'User-Agent': 'ArulzXD-Pay/1.0' },
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`Holiday API HTTP ${response.status}`);
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error('Format kalender libur tidak valid');
        // Hanya hari libur publik; observance/opsional tidak otomatis dianggap hari libur.
        const dates = rows.filter(row => Array.isArray(row.types) && row.types.includes('Public'))
            .map(row => String(row.date || '').slice(0, 10)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date));
        const result = new Set([...(cached?.dates || []), ...dates]);
        indonesiaHolidayCache.set(year, { dates: result, fetchedAt: Date.now() });
        return result;
    } catch (error) {
        console.warn(`[Holiday calendar ${year}]`, error.message);
        return cached?.dates || new Set();
    }
}
async function calculateSettlementAt(value = new Date()) {
    const local = jakartaDateParts(value);
    const businessDays = (local.hour === 23 && local.minute >= 30) ? 2 : 1;
    const holidays = new Set();
    // Ambil kalender tahun berjalan dan tahun berikutnya untuk kasus pergantian tahun.
    for (const year of [local.year, local.year + 1]) {
        for (const date of await getIndonesiaPublicHolidays(year)) holidays.add(date);
    }
    let cursor = new Date(Date.UTC(local.year, local.month - 1, local.day));
    let added = 0;
    while (added < businessDays) {
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        const weekday = cursor.getUTCDay();
        const key = dateKeyUtc(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, cursor.getUTCDate());
        if (weekday === 0 || weekday === 6 || holidays.has(key)) continue;
        added++;
    }
    return new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), 12) - 7 * 60 * 60 * 1000);
}
function calculateDepositFee(amount) {
    const nominal = Math.round(Number(amount) || 0);
    if (nominal < 1000 || nominal > 10000000) throw new Error('Nominal deposit harus Rp1.000 sampai Rp10.000.000.');
    return nominal <= 100000 ? Math.ceil(nominal * 0.007) + 100 : Math.ceil(nominal * 0.008) + 50;
}
async function getWalletSummary(userId) {
    const id = String(userId);
    const credits = sqlite.prepare(`
        SELECT COALESCE(SUM(COALESCE(CAST(json_extract(document, '$.walletCredit') AS INTEGER), CAST(json_extract(document, '$.amount') AS INTEGER))),0) AS credited,
               COUNT(*) AS paidCount
        FROM transactions
        WHERE json_extract(document, '$.userId') = ? AND json_extract(document, '$.status') = 'paid'
    `).get(id);
    const adminAdjustments = sqlite.prepare(`
        SELECT COALESCE(SUM(delta), 0) AS netAdjustment,
               COUNT(*) AS adjustmentCount
        FROM admin_balance_adjustments
        WHERE user_id = ?
    `).get(id);
    const reserved = sqlite.prepare(`
        SELECT COALESCE(SUM(CAST(json_extract(document, '$.amount') AS INTEGER) + CAST(json_extract(document, '$.feeAmount') AS INTEGER)),0) AS reserved,
               COALESCE(SUM(CASE WHEN json_extract(document, '$.status') = 'approved' THEN CAST(json_extract(document, '$.amount') AS INTEGER) ELSE 0 END),0) AS withdrawn
        FROM withdrawals
        WHERE json_extract(document, '$.userId') = ? AND json_extract(document, '$.status') IN ('pending','approved')
    `).get(id);
    const credited = Math.max(0, Number(credits?.credited || 0) + Number(adminAdjustments?.netAdjustment || 0));
    const reservedAmount = Math.max(0, Number(reserved?.reserved || 0));
    const available = Math.max(0, credited - reservedAmount);
    return {
        balance: { availableBalance: available, totalBalance: credited, pendingBalance: reservedAmount, netIncome: credited, source: 'account_ledger', currency: 'IDR' },
        summary: { totalIncome: credited, totalWithdrawn: Number(reserved?.withdrawn || 0), reservedWithdrawal: reservedAmount, paidTransactions: Number(credits?.paidCount || 0), adjustmentEntries: Number(adminAdjustments?.adjustmentCount || 0), availableBalance: available }
    };
}
async function sendAdminTelegramNotification(message) {
    if (!config.telegramBotToken || !config.telegramChatId) return { sent: false, reason: 'Telegram belum dikonfigurasi.' };
    try {
        const response = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: config.telegramChatId, text: message, parse_mode: 'HTML', disable_web_page_preview: true }),
            signal: AbortSignal.timeout(8000)
        });
        return { sent: response.ok };
    } catch { return { sent: false }; }
}
function escapeTelegram(value) {
    return String(value ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

/* =========================================================================
   3. DASHBOARD, PROFILE, DAN MERCHANT LINKING (OTP / PASSWORD / TOKEN)
   ========================================================================= */
app.get('/api/dashboard/me', requireNotSuspended, async (req, res) => {
    const u = req.user;
    const [qrisTransactions, adminAdjustmentRows, recentLogs] = await Promise.all([
        Transaction.find({ userId: u._id }).sort({ createdAt: -1 }).limit(100),
        Promise.resolve(sqlite.prepare(`
            SELECT id, delta, note, created_at AS createdAt
            FROM admin_balance_adjustments
            WHERE user_id = ?
            ORDER BY datetime(created_at) DESC, id DESC
            LIMIT 100
        `).all(String(u._id))),
        ApiLog.find({ userId: u._id }).sort({ createdAt: -1 }).limit(100)
    ]);
    const adminAdjustmentTransactions = adminAdjustmentRows.map((row) => {
        const delta = Math.trunc(Number(row.delta || 0));
        return {
            id: row.id,
            invoiceId: `ADJ-${String(row.id).replace(/^legacy-/, '').slice(-12).toUpperCase()}`,
            referenceId: row.id,
            amount: Math.abs(delta),
            totalAmount: Math.abs(delta),
            feeAmount: 0,
            feePayer: 'merchant',
            walletCredit: delta,
            status: 'adjustment',
            createdAt: row.createdAt,
            paidAt: row.createdAt,
            paymentToken: '',
            qrisString: '',
            customerName: row.note || 'Penyesuaian saldo admin',
            isAdminAdjustment: true,
            adjustmentDirection: delta >= 0 ? 'credit' : 'debit'
        };
    });
    const recentTransactions = [...qrisTransactions, ...adminAdjustmentTransactions]
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
        .slice(0, 100);
    const wallet = await getWalletSummary(u._id);
    const sevenDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    sevenDaysAgo.setHours(0, 0, 0, 0);
    const dailyLogs = sqlite.prepare(`
        SELECT substr(json_extract(document, '$.createdAt'), 1, 10) AS _id, COUNT(*) AS requests,
               AVG(COALESCE(json_extract(document, '$.latencyMs'), 0)) AS avgLatency,
               SUM(CASE WHEN CAST(json_extract(document, '$.statusCode') AS INTEGER) >= 400 THEN 1 ELSE 0 END) AS errors
        FROM api_logs WHERE json_extract(document, '$.userId') = ? AND json_extract(document, '$.createdAt') >= ?
        GROUP BY substr(json_extract(document, '$.createdAt'), 1, 10) ORDER BY _id ASC
    `).all(String(u._id), sevenDaysAgo.toISOString());
    const platformAdmin = await getPlatformMerchantUser();
    const adminGateway = platformAdmin?.gopayMerchant || null;
    const gatewayReady = Boolean(adminGateway?.isConnected && adminGateway?.staticQris && adminGateway?.accessToken);
    const formattedId = formatUserId(u._id);
    return res.json({
        status: true,
        user: {
            id: formattedId, userId: formattedId,
            name: u.name, email: u.email, purpose: u.purpose || '', avatar: u.avatar, role: u.role,
            moderationStatus: accountModerationStatus(u), suspensionReason: u.suspensionReason || '',
            adminPlan: isUnlimitedAdmin(u), plan: isUnlimitedAdmin(u) ? 'admin' : 'account',
            planInfo: planInfoFor(u),
            integrationFeePercent: 0, feePayer: u.feePayer === 'customer' ? 'customer' : 'merchant',
            twoFactorEnabled: Boolean(u.totpEnabled && u.totpSecretEnc), hasPassword: Boolean(u.passwordHash),
            unlimitedQuota: true,
            rateLimitPerMinute: isUnlimitedAdmin(u) ? null : 4,
            maxAccounts: null, accountCount: 0, apiKey: u.apiKey, webhookUrl: u.webhookUrl,
            webhookSecret: u.webhookSecret, createdAt: u.createdAt,
            gopayMerchant: { isConnected: gatewayReady, merchantName: gatewayReady ? 'Layanan Pembayaran Aktif' : '', merchantId: '', hasStaticQris: gatewayReady }
        },
        summary: wallet.summary,
        merchantBalance: wallet.balance, wallet, recentTransactions, dailyLogs, recentLogs,
        gatewayReady
    });
});

app.get('/api/public/top-users', (_req, res) => {
    try {
        const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const rows = sqlite.prepare(`
            SELECT json_extract(t.document, '$.userId') AS userId,
                   COALESCE(json_extract(u.document, '$.name'), 'Pengguna') AS name,
                   COALESCE(json_extract(u.document, '$.avatar'), '') AS avatar,
                   SUM(COALESCE(CAST(json_extract(t.document, '$.totalAmount') AS INTEGER), CAST(json_extract(t.document, '$.amount') AS INTEGER))) AS totalAmount,
                   COUNT(*) AS transactionCount
            FROM transactions t LEFT JOIN users u ON u.id = json_extract(t.document, '$.userId')
            WHERE json_extract(t.document, '$.status') = 'paid' AND json_extract(t.document, '$.paidAt') >= ?
            GROUP BY json_extract(t.document, '$.userId')
            ORDER BY totalAmount DESC, transactionCount DESC LIMIT 10
        `).all(since);
        const users = rows.map((row, index) => {
            const name = String(row.name || 'Pengguna').trim();
            const words = name.split(/\s+/);
            const masked = words.length > 1 ? `${words[0]} ${words.at(-1).slice(0,1)}***` : `${name.slice(0, Math.min(4,name.length))}***`;
            return { rank: index + 1, name: masked, avatar: String(row.avatar || ''), totalAmount: Number(row.totalAmount || 0), transactionCount: Number(row.transactionCount || 0) };
        });
        return res.json({ status: true, period: '7d', users });
    } catch { return res.status(500).json({ status: false, message: 'Daftar pengguna teratas belum tersedia.' }); }
});

app.get('/api/withdrawals', requireApprovedUser, async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    const [withdrawals, total, wallet] = await Promise.all([
        Withdrawal.find({ userId: req.user._id }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
        Withdrawal.countDocuments({ userId: req.user._id }), getWalletSummary(req.user._id)
    ]);
    res.json({ status: true, withdrawals, total, page, wallet: wallet.balance });
});
app.post('/api/withdrawals', requireApprovedUser, async (req, res) => {
    try {
        const category = req.body.category === 'bank' ? 'bank' : req.body.category === 'ewallet' ? 'ewallet' : '';
        const amount = Math.round(Number(req.body.amount || 0));
        const accountName = String(req.body.accountName || '').trim().slice(0, 100);
        const accountNumber = String(req.body.accountNumber || '').replace(/[^0-9]/g, '').slice(0, 40);
        const bankName = String(req.body.bankName || '').trim().slice(0, 80);
        const walletProvider = String(req.body.walletProvider || '').trim().slice(0, 80);
        if (!category) return res.status(400).json({ status: false, message: 'Pilih kategori penarikan.' });
        if (!Number.isSafeInteger(amount) || amount < 10000) return res.status(400).json({ status: false, message: 'Nominal penarikan minimal Rp10.000.' });
        if (accountName.length < 2 || accountNumber.length < 8) return res.status(400).json({ status: false, message: 'Nama pemilik dan nomor rekening/akun wajib valid.' });
        if (category === 'bank' && !bankName) return res.status(400).json({ status: false, message: 'Pilih nama bank.' });
        if (category === 'ewallet' && !walletProvider) return res.status(400).json({ status: false, message: 'Pilih penyedia e-wallet.' });
        const feeAmount = category === 'bank' ? 2500 : 1500;
        const wallet = await getWalletSummary(req.user._id);
        if (wallet.balance.availableBalance < amount + feeAmount) {
            return res.status(400).json({ status: false, message: `Saldo akun tidak mencukupi. Dibutuhkan ${amount + feeAmount} termasuk biaya penarikan ${feeAmount}.`, availableBalance: wallet.balance.availableBalance });
        }
        const request = await Withdrawal.create({
            userId: req.user._id, userName: req.user.name, userEmail: req.user.email,
            amount, feeAmount, payoutAmount: amount, category, accountName, accountNumber,
            bankName: category === 'bank' ? bankName : '', walletProvider: category === 'ewallet' ? walletProvider : '',
            status: 'pending', settlementAt: await calculateSettlementAt(new Date())
        });
        const destination = category === 'bank' ? `${bankName} · ${accountNumber}` : `${walletProvider} · ${accountNumber}`;
        await sendAdminTelegramNotification(
            `<b>Permintaan penarikan baru</b>\n`+
            `ID: <code>${escapeTelegram(request._id)}</code>\n`+
            `User: ${escapeTelegram(req.user.name)} (${escapeTelegram(req.user.email)})\n`+
            `User ID: <code>AXP-${String(req.user._id).slice(-8).toUpperCase()}</code>\n`+
            `Nominal: <b>Rp${amount.toLocaleString('id-ID')}</b>\nBiaya: Rp${feeAmount.toLocaleString('id-ID')}\n`+
            `Tujuan: ${escapeTelegram(destination)}\n`+
            `Konfirmasi melalui panel administrator: ${escapeTelegram(config.appUrl)}/admin`
        );
        return res.status(201).json({ status: true, withdrawal: request, message: 'Permintaan penarikan terkirim ke administrator untuk ditinjau.' });
    } catch (error) { return res.status(400).json({ status: false, message: error.message || 'Permintaan penarikan gagal.' }); }
});

app.get('/api/admin/users', requireAdmin, async (_req, res) => {
    const users = await User.find({}).sort({ createdAt: -1 }).limit(1000);
    const enriched = await Promise.all(users.map(async (user) => {
        const wallet = await getWalletSummary(user._id);
        const plainDoc = JSON.parse(JSON.stringify(user));
        if (plainDoc.passwordHash) plainDoc.passwordHash = '***HIDDEN***';
        return {
            id: String(user._id),
            userId: /^AXP-/i.test(String(user._id)) ? String(user._id) : `AXP-${String(user._id).slice(-8).toUpperCase()}`,
            name: user.name || '',
            email: user.email || '',
            purpose: user.purpose || '',
            role: user.role || 'user',
            moderationStatus: accountModerationStatus(user),
            suspensionReason: user.suspensionReason || '',
            plan: isUnlimitedAdmin(user) ? 'admin' : 'account',
            feePayer: user.feePayer === 'customer' ? 'customer' : 'merchant',
            integrationFeePercent: Number(user.integrationFeePercent ?? 0),
            apiKey: user.apiKey || '',
            webhookUrl: user.webhookUrl || '',
            webhookSecret: user.webhookSecret || '',
            availableBalance: Number(wallet?.balance?.availableBalance || 0),
            totalIncome: Number(wallet?.summary?.totalIncome || 0),
            totalWithdrawn: Number(wallet?.summary?.totalWithdrawn || 0),
            paidTransactions: Number(wallet?.summary?.paidTransactions || 0),
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            rawDocument: plainDoc
        };
    }));
    return res.json({ status: true, users: enriched });
});

app.get('/api/admin/users/:id', requireAdmin, async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ status: false, message: 'Pengguna tidak ditemukan di SQLite.' });
    const wallet = await getWalletSummary(user._id);
    const plainDoc = JSON.parse(JSON.stringify(user));
    if (plainDoc.passwordHash) plainDoc.passwordHash = '***HIDDEN***';
    return res.json({
        status: true,
        user: {
            ...plainDoc,
            id: String(user._id),
            userId: /^AXP-/i.test(String(user._id)) ? String(user._id) : `AXP-${String(user._id).slice(-8).toUpperCase()}`,
            moderationStatus: accountModerationStatus(user),
            availableBalance: Number(wallet?.balance?.availableBalance || 0),
            paidTransactions: Number(wallet?.summary?.paidTransactions || 0),
            rawDocument: plainDoc
        }
    });
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
    try {
        const name = String(req.body.name || '').trim();
        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        const role = req.body.role === 'admin' ? 'admin' : 'user';
        const moderationStatus = ['approved', 'pending', 'suspended'].includes(req.body.moderationStatus)
            ? req.body.moderationStatus
            : 'approved';
        const purpose = String(req.body.purpose || '').trim();

        if (name.length < 2 || !email.includes('@') || password.length < 6) {
            return res.status(400).json({ status: false, message: 'Nama, email valid, dan password minimal 6 karakter wajib diisi.' });
        }
        const exists = await User.findOne({ email });
        if (exists) {
            return res.status(400).json({ status: false, message: 'Email sudah terdaftar di SQLite.' });
        }

        const passwordHash = await bcrypt.hash(password, 10);
        const created = await User.create({
            name,
            email,
            passwordHash,
            role,
            purpose,
            moderationStatus,
            moderationReviewedAt: new Date(),
            moderationReviewedBy: req.user.email
        });

        return res.status(201).json({ status: true, id: String(created._id), message: 'User baru berhasil dibuat di SQLite.' });
    } catch (error) {
        return res.status(400).json({ status: false, message: error.message || 'Gagal membuat user.' });
    }
});


app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
    try {
        const userId = String(req.params.id || '').trim();
        if (!userId) {
            return res.status(400).json({ ok: false, message: 'ID user tidak valid.' });
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ ok: false, message: 'User tidak ditemukan.' });
        }

        const body = req.body || {};

        if (body.name !== undefined) {
            user.name = String(body.name || '').trim() || user.name;
        }

        if (body.email !== undefined) {
            const nextEmail = String(body.email || '').trim().toLowerCase();
            if (nextEmail && nextEmail !== user.email) {
                const exists = await User.findOne({ email: nextEmail, _id: { $ne: user._id } });
                if (exists) {
                    return res.status(409).json({ ok: false, message: 'Email sudah digunakan user lain.' });
                }
                user.email = nextEmail;
            }
        }

        if (body.role !== undefined) {
            const nextRole = String(body.role || '').trim().toLowerCase();
            if (['user', 'admin'].includes(nextRole)) {
                user.role = nextRole;
            }
        }

        if (body.moderationStatus !== undefined) {
            const requestedStatus = String(body.moderationStatus || '').trim().toLowerCase();
            // The admin UI uses `approved`; accept legacy `active` as an alias.
            const nextStatus = requestedStatus === 'active' ? 'approved' : requestedStatus;
            if (!['approved', 'suspended', 'pending'].includes(nextStatus)) {
                return res.status(400).json({ status: false, ok: false, message: 'Status moderasi tidak valid.' });
            }
            user.moderationStatus = nextStatus;
        }

        // Persist the moderation note sent by both Edit User and quick Suspend.
        if (body.suspensionReason !== undefined) {
            user.suspensionReason = String(body.suspensionReason || '').trim().slice(0, 500);
        } else if (body.moderationStatus !== undefined && ['approved', 'active'].includes(String(body.moderationStatus).trim().toLowerCase())) {
            user.suspensionReason = '';
        }

        if (body.feePayer !== undefined) {
            const nextFeePayer = String(body.feePayer || '').trim().toLowerCase();
            if (['merchant', 'customer'].includes(nextFeePayer)) {
                user.feePayer = nextFeePayer;
            }
        }

        if (body.feePercent !== undefined && Number.isFinite(Number(body.feePercent))) {
            user.feePercent = Math.max(0, Math.min(100, Number(body.feePercent)));
        }

        if (body.invoiceQuota !== undefined && Number.isFinite(Number(body.invoiceQuota))) {
            user.invoiceQuota = Math.max(0, Math.round(Number(body.invoiceQuota)));
        }

        if (body.webhookUrl !== undefined) {
            user.webhookUrl = String(body.webhookUrl || '').trim();
        }

        if (body.purpose !== undefined) {
            user.purpose = String(body.purpose || '').trim();
        }

        if (body.apiKey !== undefined) {
            const nextApiKey = String(body.apiKey || '').trim();
            if (nextApiKey) {
                user.apiKey = nextApiKey;
            }
        } else if (body.rotateApiKey === true) {
            user.apiKey = `arx_live_${crypto.randomBytes(24).toString('hex')}`;
        }

        if (body.webhookSecret !== undefined) {
            const nextWebhookSecret = String(body.webhookSecret || '').trim();
            if (nextWebhookSecret) {
                user.webhookSecret = nextWebhookSecret;
            }
        } else if (body.rotateWebhookSecret === true) {
            user.webhookSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
        }

        if (body.newPassword !== undefined) {
            const rawPassword = String(body.newPassword || '');
            if (rawPassword.length > 0) {
                if (rawPassword.length < 6) {
                    return res.status(400).json({ ok: false, message: 'Password baru minimal 6 karakter.' });
                }
                user.passwordHash = await bcrypt.hash(rawPassword, 10);
            }
        }

        let adjustmentsCreated = 0;
        if (body.targetBalance !== undefined && Number.isFinite(Number(body.targetBalance))) {
            const target = Math.max(0, Math.round(Number(body.targetBalance)));
            const wallet = await getWalletSummary(user._id);
            const current = Math.max(0, Math.round(Number(wallet?.balance?.availableBalance || 0)));
            const delta = target - current;

            // The count is a number of ledger notes, never a number of fake QRIS
            // invoices. A no-op balance edit creates no zero-rupiah history rows.
            if (delta !== 0) {
                const rawCount = Number(body.additionalTransactions ?? body.extraTransactions ?? 1);
                const requestedCount = Number.isFinite(rawCount)
                    ? Math.max(1, Math.min(10000, Math.round(rawCount)))
                    : 1;
                const count = Math.max(1, Math.min(requestedCount, Math.abs(delta)));
                const rawHistoryAt = body.historyAt ? new Date(body.historyAt) : new Date();
                if (Number.isNaN(rawHistoryAt.getTime())) {
                    return res.status(400).json({ status: false, ok: false, message: 'Tanggal dan waktu riwayat tidak valid.' });
                }
                const latestTimestamp = rawHistoryAt.getTime();
                const intervalMs = 60 * 1000;
                const createdBy = String(req.user?.email || req.user?._id || 'admin');
                const insertAdjustment = sqlite.prepare(`
                    INSERT INTO admin_balance_adjustments
                        (id, user_id, delta, note, created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);
                const createAdjustments = sqlite.transaction(() => {
                    const baseAmount = Math.floor(Math.abs(delta) / count);
                    const remainder = Math.abs(delta) % count;
                    for (let i = 0; i < count; i++) {
                        const part = baseAmount + (i < remainder ? 1 : 0);
                        if (!part) continue;
                        const signedPart = delta > 0 ? part : -part;
                        const rowTimestamp = new Date(latestTimestamp - ((count - 1 - i) * intervalMs)).toISOString();
                        const id = `ADJ-${Date.now()}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
                        insertAdjustment.run(
                            id,
                            String(user._id),
                            signedPart,
                            delta > 0 ? 'Penambahan saldo oleh administrator' : 'Pengurangan saldo oleh administrator',
                            createdBy,
                            rowTimestamp
                        );
                        adjustmentsCreated++;
                    }
                });
                createAdjustments();
            }
        }

        await user.save();

        const updatedWallet = await getWalletSummary(user._id);
        return res.json({
            status: true,
            ok: true,
            message: 'Perubahan data user berhasil disimpan ke SQLite.',
            adjustmentsCreated,
            user: {
                id: String(user._id),
                name: user.name,
                email: user.email,
                role: user.role,
                moderationStatus: user.moderationStatus,
                feePayer: user.feePayer,
                feePercent: user.feePercent,
                invoiceQuota: user.invoiceQuota,
                webhookUrl: user.webhookUrl,
                purpose: user.purpose,
                apiKey: user.apiKey,
                webhookSecret: user.webhookSecret
            },
            wallet: updatedWallet
        });
    } catch (error) {
        console.error('[PATCH /api/admin/users/:id]', error);
        return res.status(500).json({
            status: false,
            ok: false,
            message: error?.message || 'Gagal memperbarui data user.'
        });
    }
});

app.put('/api/admin/users/:id/raw', requireAdmin, async (req, res) => {
    try {
        const targetId = String(req.params.id || '');
        const existingRow = sqlite.prepare(`SELECT id, document FROM users WHERE id = ?`).get(targetId);
        if (!existingRow) return res.status(404).json({ status: false, message: 'User tidak ditemukan di SQLite.' });

        const incoming = req.body?.document;
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
            return res.status(400).json({ status: false, message: 'Payload JSON document tidak valid.' });
        }

        const existingDoc = JSON.parse(existingRow.document);
        const merged = { ...incoming, _id: targetId };
        if (!merged.passwordHash || merged.passwordHash === '***HIDDEN***') {
            merged.passwordHash = existingDoc.passwordHash || null;
        }
        merged.updatedAt = new Date().toISOString();

        sqlite.prepare(`UPDATE users SET document = ?, updated_at = ? WHERE id = ?`)
            .run(JSON.stringify(merged), merged.updatedAt, targetId);

        if (typeof invalidateUserCache === 'function') invalidateUserCache(targetId);
        return res.json({ status: true, message: 'Dokumen JSON SQLite berhasil diperbarui.' });
    } catch (error) {
        return res.status(400).json({ status: false, message: error.message || 'Gagal menyimpan JSON SQLite.' });
    }
});


app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
    try {
        const targetId = String(req.params.id || '');
        if (targetId === String(req.user._id)) {
            return res.status(400).json({ status: false, message: 'Anda tidak dapat menghapus akun admin yang sedang digunakan.' });
        }

        const existing = sqlite.prepare(`SELECT id FROM users WHERE id = ?`).get(targetId);
        if (!existing) return res.status(404).json({ status: false, message: 'User tidak ditemukan di SQLite.' });

        const cascade = String(req.query.cascade || '1') === '1';

        const removeTx = sqlite.transaction(() => {
            sqlite.prepare(`DELETE FROM users WHERE id = ?`).run(targetId);
            if (cascade) {
                const relatedTables = [
                    'transactions',
                    'withdrawals',
                    'api_logs',
                    'api_rate_counters',
                    'processed_merchant_payments'
                ];
                for (const table of relatedTables) {
                    sqlite.prepare(`DELETE FROM ${table} WHERE json_extract(document, '$.userId') = ?`).run(targetId);
                }
                const hasSnap = sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merchant_payout_snapshots'`).get();
                if (hasSnap) {
                    sqlite.prepare(`DELETE FROM merchant_payout_snapshots WHERE snapshot_key LIKE ?`).run(`${targetId}:%`);
                }
            }
        });
        removeTx();

        if (cascade && ChatSession) {
            await ChatSession.deleteMany({ userId: targetId }).catch(() => {});
        }
        if (typeof invalidateUserCache === 'function') invalidateUserCache(targetId);

        return res.json({ status: true, message: 'User berhasil dihapus permanen dari SQLite.' });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message || 'Gagal menghapus user dari SQLite.' });
    }
}); 

app.post('/api/admin/users/:id/review', requireAdmin, async (req, res) => {
    const decision = String(req.body.decision || '');
    if (!['approve', 'suspend'].includes(decision)) return res.status(400).json({ status: false, message: 'Pilih tindakan setujui atau suspend.' });
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ status: false, message: 'Pengguna tidak ditemukan.' });
    if (isUnlimitedAdmin(user)) return res.status(403).json({ status: false, message: 'Akun administrator utama tidak dapat diubah dari menu ini.' });
    if (decision === 'approve') {
        if (String(user.purpose || '').trim().length < 10) return res.status(400).json({ status: false, message: 'Tujuan penggunaan belum lengkap. Pengguna harus mengisinya terlebih dahulu.' });
        user.moderationStatus = 'approved';
        user.suspensionReason = '';
    } else {
        user.moderationStatus = 'suspended';
        user.suspensionReason = String(req.body.reason || 'Akun tidak disetujui oleh administrator.').trim().slice(0, 500);
    }
    user.moderationReviewedAt = new Date();
    user.moderationReviewedBy = req.user.email;
    await user.save();
    return res.json({ status: true, user: { id: String(user._id), moderationStatus: accountModerationStatus(user), suspensionReason: user.suspensionReason || '' }, message: decision === 'approve' ? 'Akun disetujui dan kini aktif.' : 'Akun ditangguhkan dan tidak dapat menggunakan layanan.' });
});
app.get('/api/admin/withdrawals', requireAdmin, async (_req, res) => {
    const withdrawals = await Withdrawal.find({}).sort({ createdAt: -1 }).limit(500);
    res.json({ status: true, withdrawals });
});
app.post('/api/admin/withdrawals/:id/review', requireAdmin, async (req, res) => {
    const decision = req.body.decision === 'approve' ? 'approved' : req.body.decision === 'reject' ? 'rejected' : '';
    if (!decision) return res.status(400).json({ status: false, message: 'Keputusan harus approve atau reject.' });
    const withdrawal = await Withdrawal.findById(req.params.id);
    if (!withdrawal) return res.status(404).json({ status: false, message: 'Permintaan tidak ditemukan.' });
    if (withdrawal.status !== 'pending') return res.status(409).json({ status: false, message: 'Permintaan sudah ditinjau.' });
    if (decision === 'approve') {
        const wallet = await getWalletSummary(withdrawal.userId);
        // The existing pending request is already reserved in the available amount.
        if (wallet.balance.pendingBalance < withdrawal.amount + withdrawal.feeAmount) return res.status(409).json({ status: false, message: 'Saldo cadangan tidak lagi mencukupi.' });
    }
    withdrawal.status = decision;
    withdrawal.reviewedBy = req.user.email;
    withdrawal.reviewedAt = new Date();
    withdrawal.rejectionReason = decision === 'rejected' ? String(req.body.reason || 'Permintaan tidak disetujui.').trim().slice(0, 500) : '';
    await withdrawal.save();
    const user = await User.findById(withdrawal.userId);
    await sendAdminTelegramNotification(`<b>Permintaan penarikan ${decision === 'approved' ? 'disetujui' : 'ditolak'}</b>\nID: <code>${escapeTelegram(withdrawal._id)}</code>\nUser: ${escapeTelegram(user?.email || withdrawal.userEmail)}\nAlasan: ${escapeTelegram(withdrawal.rejectionReason || '-')}`);
    return res.json({ status: true, withdrawal, message: decision === 'approved' ? 'Penarikan disetujui.' : 'Penarikan ditolak dan saldo tersedia kembali.' });
});
app.get('/api/admin/gateway-settings', requireAdmin, async (req, res) => {
    const admin = await User.findById(req.user._id);
    const merchant = admin?.gopayMerchant || {};
    res.json({ status: true, gateway: {
        connected: Boolean(merchant.isConnected && merchant.accessToken), merchantName: merchant.merchantName || '',
        merchantId: merchant.merchantId || '', phoneNumber: merchant.phoneNumber || '',
        hasQris: Boolean(merchant.staticQris), connectedAt: merchant.connectedAt || null,
        authDraftActive: Boolean(admin.merchantAuthDraft?.otpToken)
    } });
});
app.post('/api/admin/gateway-qris', requireAdmin, async (req, res) => {
    try {
        const decoded = decodeQrisPayload(req.body.staticQris);
        if (!decoded.isValidCrc) return res.status(400).json({ status: false, message: 'Checksum QRIS tidak valid.' });
        req.user.gopayMerchant = { ...(req.user.gopayMerchant || {}), isConnected: true, staticQris: decoded.normalizedQris,
            merchantName: decoded.merchantName || req.user.gopayMerchant?.merchantName || 'Merchant Admin',
            connectedAt: req.user.gopayMerchant?.connectedAt || new Date() };
        await req.user.save();
        return res.json({ status: true, message: 'QRIS pembayaran berhasil disimpan di pengaturan administrator.' });
    } catch (error) { return res.status(400).json({ status: false, message: error.message || 'String QRIS tidak valid.' }); }
});

app.get('/api/merchant/connection-status', requireApprovedUser, async (_req, res) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    const admin = await getPlatformMerchantUser();
    const connected = Boolean(admin?.gopayMerchant?.isConnected && admin.gopayMerchant?.staticQris);
    return res.json({ status: true, connected, isConnected: connected, merchantName: connected ? 'Pembayaran aktif' : '', merchantId: '', hasAccessToken: connected });
});

app.post('/api/merchant/sync-balance', requireApprovedUser, async (req, res) => {
    const wallet = await getWalletSummary(req.user._id);
    return res.json({ status: true, merchantBalance: wallet.balance, summary: wallet.summary, message: 'Saldo akun berhasil diperbarui.' });
});

app.post('/api/dashboard/transactions/:invoiceId/check', requireApprovedUser, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ invoiceId: req.params.invoiceId, userId: req.user._id });
        if (!trx) return res.status(404).json({ status: false, message: 'Transaksi tidak ditemukan.' });

        await verifySingleTransaction(req.user, trx);
        res.json({
            status: true,
            transaction: trx,
            message: trx.status === 'paid' ? 'Pembayaran ditemukan & LUNAS!' : `Status saat ini: ${trx.status.toUpperCase()}`
        });
    } catch (err) {
        res.status(500).json({ status: false, message: err.message });
    }
});

app.post('/api/transactions/:invoiceId/cancel', requireApprovedUser, async (req,res) => {
    try {
        const trx=await Transaction.findOne({invoiceId:req.params.invoiceId,userId:req.user._id,status:'pending'});
        if(!trx) return res.status(404).json({status:false,message:'Transaksi pending tidak ditemukan.'});
        trx.status='cancelled'; await trx.save();
        res.json({status:true,message:'Transaksi berhasil dibatalkan.',transaction:trx});
    } catch(err){res.status(500).json({status:false,message:err.message});}
});

app.get('/api/transactions', requireApprovedUser, async (req, res) => {
    const page = Math.max(1, Math.min(10000, Number(req.query.page) || 1));
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    const filter = { userId: req.user._id };

    // Optional month filter for dashboard charts; month boundaries follow WIB (UTC+7).
    if (req.query.month != null && String(req.query.month).trim() !== '') {
        const monthMatch = String(req.query.month).trim().match(/^(\d{4})-(0[1-9]|1[0-2])$/);
        if (!monthMatch) {
            return res.status(400).json({ status: false, message: 'Format bulan harus YYYY-MM.' });
        }
        const year = Number(monthMatch[1]);
        const monthIndex = Number(monthMatch[2]) - 1;
        const wibOffsetMs = 7 * 60 * 60 * 1000;
        const start = new Date(Date.UTC(year, monthIndex, 1) - wibOffsetMs);
        const end = new Date(Date.UTC(year, monthIndex + 1, 1) - wibOffsetMs);
        filter.createdAt = { $gte: start, $lt: end };
    }

    const [items, total] = await Promise.all([
        Transaction.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).select('-qrisString'),
        Transaction.countDocuments(filter)
    ]);
    res.json({ status: true, page, limit, total, transactions: items });
});

app.post('/api/profile/update', requireNotSuspended, async (req, res) => {
    try {
        const { name, newPassword, currentPassword } = req.body;
        if (name && String(name).trim().length >= 2) {
            req.user.name = String(name).trim();
        }
        if (newPassword) {
            if (!currentPassword || !req.user.passwordHash || !await bcrypt.compare(String(currentPassword), req.user.passwordHash)) return res.status(400).json({ status: false, message: 'Password saat ini tidak sesuai.' });
            if (String(newPassword).length < 8) {
                return res.status(400).json({ status: false, message: 'Password baru minimal 8 karakter.' });
            }
            req.user.passwordHash = await bcrypt.hash(String(newPassword), 10);
        }
        await req.user.save();
        res.json({ status: true, message: 'Profil berhasil diperbarui.' });
    } catch (err) {
        res.status(500).json({ status: false, message: err.message });
    }
});


app.post('/api/profile/purpose', requireNotSuspended, async (req, res) => {
    try {
        const purpose = String(req.body.purpose || '').trim().slice(0, 1000);
        if (purpose.length < 10) return res.status(400).json({ status: false, message: 'Jelaskan tujuan penggunaan minimal 10 karakter, termasuk website atau toko digital yang akan digunakan.' });
        if (accountModerationStatus(req.user) === 'suspended') return res.status(403).json({ status: false, message: 'Akun yang ditangguhkan tidak dapat mengubah data peninjauan.' });
        const changed = purpose !== String(req.user.purpose || '').trim();
        req.user.purpose = purpose;
        if (!isUnlimitedAdmin(req.user) && changed) req.user.moderationStatus = 'pending';
        await req.user.save();
        return res.json({ status: true, moderationStatus: accountModerationStatus(req.user), message: changed && !isUnlimitedAdmin(req.user) ? 'Tujuan penggunaan tersimpan. Akun menunggu peninjauan administrator.' : 'Tujuan penggunaan tersimpan.' });
    } catch (error) { return res.status(500).json({ status: false, message: error.message || 'Gagal menyimpan tujuan penggunaan.' }); }
});
app.post('/api/profile/avatar', requireNotSuspended, uploadLimiter, imageUpload.single('image'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ status: false, message: 'Pilih foto profil terlebih dahulu.' });
        const output = await sharp(req.file.buffer).rotate().resize(420, 420, { fit: 'cover', position: 'attention' }).webp({ quality: 82 }).toBuffer();
        if (output.length > 350 * 1024) return res.status(413).json({ status: false, message: 'Foto profil terlalu besar. Gunakan gambar yang lebih kecil.' });
        req.user.avatar = `data:image/webp;base64,${output.toString('base64')}`;
        await req.user.save();
        return res.json({ status: true, avatar: req.user.avatar, message: 'Foto profil berhasil diperbarui.' });
    } catch (error) { return res.status(400).json({ status: false, message: error.message || 'Foto profil gagal diproses.' }); }
});

app.post('/api/profile/integration', requireApprovedUser, async (req, res) => {
    try {
        const feePayer = req.body.feePayer === 'customer' ? 'customer' : 'merchant';
        const webhook = String(req.body.webhookUrl || '').trim();
        if (webhook) await assertSafeWebhook(webhook);
        req.user.feePayer = feePayer;
        req.user.webhookUrl = webhook;
        await req.user.save();
        res.json({ status: true, feePayer: req.user.feePayer, message: 'Pengaturan integrasi tersimpan.' });
    } catch (err) { res.status(400).json({ status: false, message: err.message }); }
});

app.post('/api/profile/qris-image', requireAdmin, uploadLimiter, imageUpload.single('image'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ status: false, message: 'Pilih gambar QRIS terlebih dahulu.' });
        const { data, info } = await sharp(req.file.buffer).rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height, { inversionAttempts: 'attemptBoth' });
        if (!decoded?.data) return res.status(422).json({ status: false, message: 'QR tidak terbaca. Unggah foto QRIS yang jelas dan tidak terpotong.' });
        const qr = decoded.data.trim();
        if (!qr.startsWith('000201')) return res.status(422).json({ status: false, message: 'QR yang ditemukan bukan QRIS EMVCo.' });
        const details = decodeQrisPayload(qr);
        if (!details.isValidCrc) return res.status(422).json({ status: false, message: 'Checksum QRIS tidak valid. Pastikan gambar QR asli.' });

        req.user.gopayMerchant.staticQris = qr;
        if (details.merchantName && details.merchantName !== 'MERCHANT') {
            req.user.gopayMerchant.merchantName = details.merchantName;
        }

        const activeKey = merchantAccountKey(req.user.gopayMerchant);
        if (activeKey && Array.isArray(req.user.merchantAccounts)) {
            const idx = req.user.merchantAccounts.findIndex((item) => merchantAccountKey(item) === activeKey);
            if (idx >= 0) {
                req.user.merchantAccounts[idx].staticQris = qr;
                if (details.merchantName && details.merchantName !== 'MERCHANT') {
                    req.user.merchantAccounts[idx].merchantName = details.merchantName;
                }
            }
        }

        await req.user.save();
        invalidateUserCache(req.user._id, req.user.apiKey);
        res.json({ status: true, message: 'QRIS berhasil dibaca dan disimpan.', qrisString: qr, merchantName: details.merchantName, merchantCity: details.merchantCity });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message || 'Gagal membaca gambar QRIS.' });
    }
});

// Mode 1: Request & Verify OTP Nomor HP akun pembayaran
app.post('/api/merchant/request-otp', requireAdmin, async (req, res) => {
    try {
        const { phoneNumber } = req.body;
        if (!phoneNumber) return res.status(400).json({ status: false, message: 'Nomor HP akun pembayaran wajib diisi.' });

        const result = await gobizRequestOtp(phoneNumber);
        req.user.merchantAuthDraft = {
            phoneNumber: result.phoneNumber,
            otpToken: result.otpToken,
            expiresAt: new Date(Date.now() + 10 * 60 * 1000)
        };
        await req.user.save();

        res.json({ status: true, message: 'Kode OTP berhasil dikirim ke SMS/WhatsApp akun pembayaran Anda.' });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message });
    }
});

app.post('/api/merchant/verify-otp', requireAdmin, async (req, res) => {
    try {
        const { otpCode, staticQris } = req.body;
        const draft = req.user.merchantAuthDraft || {};
        if (!draft.phoneNumber || !draft.otpToken) {
            return res.status(400).json({ status: false, message: 'Silakan isi nomor HP dan minta kode OTP terlebih dahulu.' });
        }
        if (draft.expiresAt && new Date(draft.expiresAt).getTime() <= Date.now()) {
            req.user.merchantAuthDraft = { phoneNumber: '', otpToken: '', expiresAt: null };
            await req.user.save();
            return res.status(400).json({ status: false, message: 'Kode OTP telah kedaluwarsa. Silakan minta kode baru.' });
        }
        if (!otpCode || String(otpCode).trim().length < 4) {
            return res.status(400).json({ status: false, message: 'Masukkan kode OTP akun pembayaran yang valid.' });
        }
        if (!staticQris || !String(staticQris).trim().startsWith('000201')) {
            return res.status(400).json({ status: false, message: 'String QRIS Statis akun pembayaran tidak valid.' });
        }

        const decodedQr = decodeQrisPayload(staticQris);
        if (!decodedQr.isValidCrc) throw new Error(`Checksum CRC16 QRIS tidak cocok (terbaca ${decodedQr.providedCrc}, seharusnya ${decodedQr.computedCrc}). Pastikan QRIS asli tidak terpotong atau diedit.`);
        const verified = await gobizVerifyOtp(draft.phoneNumber, draft.otpToken, otpCode);

        if (!canLinkMerchant(req.user, verified.merchantId)) return res.status(403).json({ status: false, message: 'Akun pembayaran ini tidak dapat ditautkan.' });
        await setConnectedMerchant(req.user, {
            phoneNumber: draft.phoneNumber,
            merchantId: verified.merchantId,
            merchantName: decodedQr.merchantName !== 'MERCHANT' ? decodedQr.merchantName : verified.merchantName,
            accessToken: verified.accessToken,
            refreshToken: verified.refreshToken,
            tokenExpiresAt: new Date(Date.now() + (verified.expiresIn - 120) * 1000),
            staticQris: decodedQr.normalizedQris,
            otpToken: ''
        });
        await req.user.save();
        invalidateUserCache(req.user._id, req.user.apiKey);


        res.json({
            status: true,
            message: `Berhasil terhubung ke merchant ${req.user.gopayMerchant.merchantName}! Deteksi pembayaran otomatis telah aktif.`
        });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message });
    }
});

// Mode 2: Login Langsung Email & Password akun pembayaran (Tanpa OTP)
app.post('/api/merchant/login-password', requireAdmin, async (req, res) => {
    try {
        const { email, password, staticQris } = req.body;
        if (!email || !password) {
            return res.status(400).json({ status: false, message: 'Email dan password akun akun pembayaran wajib diisi.' });
        }
        if (!staticQris || !String(staticQris).trim().startsWith('000201')) {
            return res.status(400).json({ status: false, message: 'String QRIS Statis akun pembayaran wajib diisi atau di-scan.' });
        }

        const decodedQr = decodeQrisPayload(staticQris);
        if (!decodedQr.isValidCrc) throw new Error(`Checksum CRC16 QRIS tidak cocok (terbaca ${decodedQr.providedCrc}, seharusnya ${decodedQr.computedCrc}). Pastikan QRIS asli tidak terpotong atau diedit.`);
        const verified = await gobizLoginWithPassword(email, password);

        if (!canLinkMerchant(req.user, verified.merchantId)) return res.status(403).json({ status: false, message: 'Akun pembayaran ini tidak dapat ditautkan.' });
        await setConnectedMerchant(req.user, {
            phoneNumber: String(email).trim(),
            merchantId: verified.merchantId,
            merchantName: decodedQr.merchantName !== 'MERCHANT' ? decodedQr.merchantName : verified.merchantName,
            accessToken: verified.accessToken,
            refreshToken: verified.refreshToken,
            tokenExpiresAt: new Date(Date.now() + (verified.expiresIn - 120) * 1000),
            staticQris: decodedQr.normalizedQris,
            otpToken: ''
        });
        await req.user.save();
        invalidateUserCache(req.user._id, req.user.apiKey);


        res.json({
            status: true,
            message: `Berhasil terhubung ke merchant ${req.user.gopayMerchant.merchantName}! Deteksi pembayaran otomatis telah aktif.`
        });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message });
    }
});

// Mode 3: Koneksi Langsung via Access/Refresh Token akun pembayaran
app.post('/api/merchant/connect-token', requireAdmin, async (req, res) => {
    try {
        const { accessToken, refreshToken, staticQris } = req.body;
        if (!staticQris || !String(staticQris).trim().startsWith('000201')) {
            return res.status(400).json({ status: false, message: 'String QRIS Statis akun pembayaran wajib diisi atau di-scan.' });
        }

        const decodedQr = decodeQrisPayload(staticQris);
        if (!decodedQr.isValidCrc) throw new Error(`Checksum CRC16 QRIS tidak cocok (terbaca ${decodedQr.providedCrc}, seharusnya ${decodedQr.computedCrc}). Pastikan QRIS asli tidak terpotong atau diedit.`);
        const verified = await gobizConnectWithToken(accessToken, refreshToken);

        if (!canLinkMerchant(req.user, verified.merchantId)) return res.status(403).json({ status: false, message: 'Akun pembayaran ini tidak dapat ditautkan.' });
        await setConnectedMerchant(req.user, {
            phoneNumber: 'Token Session',
            merchantId: verified.merchantId,
            merchantName: decodedQr.merchantName !== 'MERCHANT' ? decodedQr.merchantName : verified.merchantName,
            accessToken: verified.accessToken,
            refreshToken: verified.refreshToken,
            tokenExpiresAt: new Date(Date.now() + (verified.expiresIn - 120) * 1000),
            staticQris: decodedQr.normalizedQris,
            otpToken: ''
        });
        await req.user.save();
        invalidateUserCache(req.user._id, req.user.apiKey);


        res.json({
            status: true,
            message: `Token valid! Terhubung ke merchant ${req.user.gopayMerchant.merchantName}. Deteksi pembayaran otomatis telah aktif.`
        });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message });
    }
});

app.get('/api/merchant/accounts', requireAdmin, (req, res) => {
    const current = req.user.gopayMerchant?.isConnected ? connectedAccountSnapshot(req.user.gopayMerchant) : null;
    const accounts = [...(req.user.merchantAccounts || [])];
    if (current && !accounts.some(a => merchantAccountKey(a) === merchantAccountKey(current))) {
        accounts.push(current);
    }
    const disconnectAt = merchantDisconnectAt(req.user);
    res.json({
        status: true,
        accounts: accounts.map(a => ({
            id: String(a._id || a.merchantId || a.phoneNumber),
            accountKey: merchantAccountKey(a),
            merchantId: a.merchantId,
            merchantName: a.merchantName,
            phoneNumber: a.phoneNumber,
            connectedAt: a.connectedAt
        })),
        activeMerchantId: req.user.gopayMerchant?.merchantId || '',
        activeAccountKey: merchantAccountKey(req.user.gopayMerchant),
        accountCount: currentMerchantCount(req.user),
        maxAccounts: null,
        disconnectAvailableAt: disconnectAt,
        canDisconnectNow: !disconnectAt || disconnectAt <= new Date()
    });
});

app.post('/api/merchant/accounts/activate', requireAdmin, async (req, res) => {
    const wanted = String(req.body.merchantId || '').trim().toLowerCase();
    const accounts = req.user.merchantAccounts || [];
    const account = accounts.find((item) => merchantAccountKey(item) === wanted);
    if (!account) return res.status(404).json({ status: false, message: 'Akun merchant tidak ditemukan.' });
    const old = req.user.gopayMerchant?.isConnected ? connectedAccountSnapshot(req.user.gopayMerchant) : null;
    const oldKey = merchantAccountKey(old);
    const selected = account.toObject ? account.toObject() : { ...account };
    req.user.merchantAccounts = accounts
        .filter((item) => merchantAccountKey(item) !== wanted)
        .map((item) => item.toObject ? item.toObject() : item);
    if (old && oldKey && oldKey !== wanted) {
        const oldIndex = req.user.merchantAccounts.findIndex((item) => merchantAccountKey(item) === oldKey);
        if (oldIndex >= 0) req.user.merchantAccounts[oldIndex] = old;
        else req.user.merchantAccounts.push(old);
    }
    req.user.gopayMerchant = { ...selected, isConnected: true, otpToken: '' };
    invalidateUserCache(req.user._id, req.user.apiKey);
    await req.user.save();
    res.json({ status: true, message: 'Akun merchant aktif berhasil diganti.' });
});

app.post('/api/merchant/disconnect', requireAdmin, async (req, res) => {
    const disconnectAt = merchantDisconnectAt(req.user);
    if (disconnectAt && disconnectAt > new Date()) {
        return res.status(403).json({ status: false, code: 'DISCONNECT_COOLDOWN', disconnectAvailableAt: disconnectAt,
            message: `Akun hanya dapat diputus setelah ${disconnectAt.toLocaleString('id-ID')}.` });
    }
    const current = req.user.gopayMerchant;
    if (current?.isConnected) {
        const key = String(current.merchantId || current.phoneNumber || '');
        req.user.merchantAccounts = (req.user.merchantAccounts || []).filter(a => String(a.merchantId || a.phoneNumber || '') !== key);
    }
    const nextAccount = (req.user.merchantAccounts || []).pop();
    if (nextAccount) req.user.gopayMerchant = { ...(nextAccount.toObject ? nextAccount.toObject() : nextAccount), isConnected: true, otpToken: '' };
    else req.user.gopayMerchant = { isConnected: false, phoneNumber: '', merchantId: '', merchantName: '', accessToken: '', refreshToken: '', tokenExpiresAt: null, staticQris: '', otpToken: '', connectedAt: null };
    await req.user.save();
    invalidateUserCache(req.user._id, req.user.apiKey);
    res.json({ status: true, message: nextAccount ? 'Akun aktif diputus. Akun merchant berikutnya diaktifkan.' : 'Koneksi akun pembayaran diputuskan.' });
});

app.post('/api/dashboard/settings', requireApprovedUser, async (req, res) => {
    try {
        const { webhookUrl, regenerateApiKey } = req.body;
        if (typeof webhookUrl === 'string') {
            const cleanWebhook = webhookUrl.trim();
            if (cleanWebhook) await assertSafeWebhook(cleanWebhook);
            req.user.webhookUrl = cleanWebhook;
        }
        if (regenerateApiKey) {
            req.user.apiKey = 'axp_live_' + crypto.randomBytes(24).toString('hex');
        }
        await req.user.save();
        invalidateUserCache(req.user._id, req.user.apiKey);
        res.json({
            status: true,
            apiKey: req.user.apiKey,
            webhookUrl: req.user.webhookUrl,
            message: 'Pengaturan berhasil disimpan.'
        });
    } catch (err) {
        res.status(400).json({ status: false, message: err.message });
    }
});


app.post('/api/dashboard/plan', (_req, res) => res.status(410).json({ status: false, message: 'Fitur paket sudah dihapus.' }));

/* =========================================================================
   4. PUBLIC PAYMENT GATEWAY API (/api/v1/qris/*) & BACKGROUND CRON
   ========================================================================= */
function toJakartaIso(value) {
    const date = value instanceof Date ? value : new Date(value || Date.now());
    if (Number.isNaN(date.getTime())) return null;
    return new Date(date.getTime() + (7 * 60 * 60 * 1000)).toISOString().slice(0, 19) + '+07:00';
}

function publicTransactionStatus(value) {
    const status = String(value || '').toLowerCase();
    if (['paid', 'success', 'settlement', 'capture', 'completed'].includes(status)) return 'success';
    if (['pending', 'expired', 'cancelled', 'canceled', 'failed'].includes(status)) return status === 'canceled' ? 'cancelled' : status;
    return 'failed';
}

app.get('/api/v1/balance', requireApiKey, async (req, res) => {
    try {
        const wallet = await getWalletSummary(req.merchantUser._id);
        return res.json({
            success: true,
            balance: wallet.balance.availableBalance,
            account_balance: wallet.balance.availableBalance,
            pending: wallet.balance.pendingBalance,
            pending_withdrawal: wallet.balance.pendingBalance,
            balance_source: 'account_ledger',
            total_income: wallet.summary.totalIncome,
            net_income: wallet.balance.netIncome,
            total_withdrawn: wallet.summary.totalWithdrawn,
            payout_total: wallet.summary.totalWithdrawn,
            // Alias lama dipertahankan untuk integrasi terdahulu; nilainya tetap saldo akun internal.
            qris_balance: wallet.balance.availableBalance,
            updated_at: new Date().toISOString()
        });
    } catch {
        return res.status(503).json({ success: false, error_code: 'BALANCE_UNAVAILABLE', message: 'Saldo akun belum dapat dihitung.' });
    }
});

app.get('/api/v1/trxhistory', requireApiKey, async (req, res) => {
    try {
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 50));
        const page = Math.max(1, Math.min(10000, Number.parseInt(req.query.page, 10) || 1));
        const filter = { userId: req.merchantUser._id };
        if (req.query.status) {
            const requestedStatus = String(req.query.status).toLowerCase();
            const localStatus = requestedStatus === 'success' ? 'paid' : requestedStatus === 'canceled' ? 'cancelled' : requestedStatus;
            if (!['paid', 'pending', 'expired', 'cancelled', 'failed'].includes(localStatus)) {
                return res.status(400).json({ success: false, error_code: 'INVALID_STATUS', message: 'Parameter status harus success, pending, expired, cancelled, atau failed.' });
            }
            filter.status = localStatus;
        }
        const transactions = await Transaction.find(filter)
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .select('-qrisString');

        const rows = transactions.map((trx) => ({
            reference_id: trx.referenceId || trx.invoiceId,
            amount: Math.max(0, Math.round(Number(trx.amount || 0))),
            status: publicTransactionStatus(trx.status),
            tx_time: toJakartaIso(trx.paidAt || trx.createdAt)
        }));
        return res.json({ success: true, count: rows.length, transactions: rows, page, limit });
    } catch (error) {
        return res.status(500).json({ success: false, error_code: 'TRX_HISTORY_FAILED', message: 'Riwayat transaksi belum dapat dimuat.' });
    }
});

const publicPaymentVerificationAt = new Map();
const publicPaymentQrCache = new Map();
app.get('/api/public/pay/:paymentToken', publicPaymentLimiter, async (req, res) => {
    try {
        const token = String(req.params.paymentToken || '');
        if (!/^[A-Za-z0-9_-]{24,80}$/.test(token)) {
            return res.status(404).json({ success: false, error_code: 'PAYMENT_LINK_NOT_FOUND', message: 'Link pembayaran tidak ditemukan.' });
        }
        const trx = await Transaction.findOne({ paymentToken: token });
        if (!trx) {
            return res.status(404).json({ success: false, error_code: 'PAYMENT_LINK_NOT_FOUND', message: 'Link pembayaran tidak ditemukan.' });
        }
        const user = await User.findById(trx.userId);
        if (!user) {
            return res.status(404).json({ success: false, error_code: 'MERCHANT_NOT_FOUND', message: 'Merchant untuk pembayaran ini tidak tersedia.' });
        }
        if (trx.status === 'pending') {
            const lastChecked = publicPaymentVerificationAt.get(token) || 0;
            if (Date.now() - lastChecked >= 10_000) {
                publicPaymentVerificationAt.set(token, Date.now());
                await verifySingleTransaction(user, trx);
            }
        }
        let qrImage = publicPaymentQrCache.get(token);
        if (!qrImage && trx.qrisString) {
            qrImage = await QRCode.toDataURL(trx.qrisString, { errorCorrectionLevel: 'M', margin: 2, width: 420 });
            publicPaymentQrCache.set(token, qrImage);
            if (publicPaymentQrCache.size > 500) publicPaymentQrCache.delete(publicPaymentQrCache.keys().next().value);
        }
        return res.json({
            success: true,
            invoice_id: trx.invoiceId,
            reference_id: trx.referenceId || trx.invoiceId,
            merchant_name: (await getPlatformMerchantUser())?.gopayMerchant?.merchantName || 'Merchant QRIS',
            amount: Number(trx.amount || 0),
            fee_amount: Number(trx.feeAmount || 0),
            unique_code: Number(trx.uniqueCode || 0),
            total_amount: Number(trx.totalAmount || 0),
            status: trx.status,
            expires_at: trx.expiredAt,
            paid_at: trx.paidAt || null,
            qr_image: qrImage || null
        });
    } catch (error) {
        return res.status(500).json({ success: false, error_code: 'PAYMENT_PAGE_FAILED', message: 'Detail pembayaran belum dapat dimuat. Silakan muat ulang halaman.' });
    }
});

app.post('/api/v1/qris/create', requireApiKey, async (req, res) => {
    try {
        const user = req.merchantUser;
        const gatewayAdmin = await getPlatformMerchantUser();
        if (!gatewayAdmin?.gopayMerchant?.isConnected || !gatewayAdmin.gopayMerchant.staticQris || !gatewayAdmin.gopayMerchant.accessToken) {
            return sendApiError(res, 503, 'PAYMENT_SERVICE_UNAVAILABLE', 'Layanan pembayaran sedang belum siap. Silakan coba lagi nanti.');
        }

        const amount = Math.round(Number(req.body.amount || 0));
        const referenceId = String(req.body.reference_id || '').trim().slice(0, 100);
        const useUniqueCode = req.body.unique_code !== false && req.body.unique_code !== 'false';
        const requestedExpiry = req.body.expiry_minutes == null ? 15 : Number(req.body.expiry_minutes);
        if (!Number.isInteger(requestedExpiry) || requestedExpiry < 1 || requestedExpiry > 1440) {
            return sendApiError(
                res,
                400,
                'INVALID_EXPIRY',
                'Masa berlaku invoice harus berupa bilangan bulat antara 1 hingga 1440 menit.'
            );
        }
        const expiryMinutes = requestedExpiry;

        if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 10000000) {
            return sendApiError(res, 400, 'INVALID_AMOUNT', 'Nominal transaksi harus berupa bilangan bulat antara Rp1.000 dan Rp10.000.000.');
        }

        let uniqueCode = 0;
        if (useUniqueCode) {
            const activePending = await Transaction.find({
                status: 'pending',
                amount,
                expiredAt: { $gt: new Date() }
            }).select('uniqueCode');
            const usedCodes = new Set(activePending.map((t) => t.uniqueCode));
            for (let c = 1; c <= 99; c++) {
                if (!usedCodes.has(c)) { uniqueCode = c; break; }
            }
            if (useUniqueCode && !uniqueCode) return sendApiError(res, 409, 'UNIQUE_CODE_EXHAUSTED', 'Kode unik untuk nominal ini sedang penuh. Coba nominal berbeda atau ulangi beberapa saat lagi.');
        }

        const feePayer = user.feePayer === 'customer' ? 'customer' : 'merchant';
        const feeAmount = calculateDepositFee(amount);
        const customerFee = feePayer === 'customer' ? feeAmount : 0;
        const walletCredit = feePayer === 'merchant' ? Math.max(0, amount - feeAmount) : amount;
        const totalAmount = amount + customerFee + uniqueCode;
        const qrisString = convertStaticToDynamicQris(gatewayAdmin.gopayMerchant.staticQris, totalAmount);
        const decodedInfo = decodeQrisPayload(qrisString);
        if (!decodedInfo.isValidCrc || decodedInfo.pointOfInitiation !== 'dynamic' || decodedInfo.amount !== totalAmount) {
            throw new Error('Payload QRIS dinamis tidak lolos validasi EMVCo/CRC16.');
        }
        const resolvedMerchantName = gatewayAdmin.gopayMerchant.merchantName || decodedInfo.merchantName || 'ARULZXD PAY';
        const invoiceId = 'INV-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex').toUpperCase();
        const paymentToken = crypto.randomBytes(24).toString('base64url');
        const expiredAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

        const trx = await Transaction.create({
            invoiceId,
            paymentToken,
            userId: user._id,
            referenceId,
            amount,
            uniqueCode,
            feeAmount,
            depositFee: feeAmount,
            feePayer,
            walletCredit,
            gatewayMerchantUserId: gatewayAdmin._id,
            settlementAt: await calculateSettlementAt(new Date()),
            totalAmount,
            qrisString,
            status: 'pending',
            expiredAt
        });


        const responseData = {
            invoice_id: trx.invoiceId,
            invoiceId: trx.invoiceId,
            payment_url: `${getRequestOrigin(req)}/pay/${encodeURIComponent(paymentToken)}`,
            reference_id: trx.referenceId,
            merchant_name: resolvedMerchantName,
            amount: trx.amount,
            unique_code: trx.uniqueCode,
            fee_amount: trx.feeAmount || 0,
            fee_percent: amount <= 100000 ? 0.7 : 0.8,
            fee_payer: feePayer,
            wallet_credit: walletCredit,
            total_amount: trx.totalAmount,
            status: trx.status,
            invoice_status: trx.status,
            qris_string: trx.qrisString,
            qris: trx.qrisString,
            qr_string: trx.qrisString,
            expired_at: trx.expiredAt
        };

        res.json({
            success: true,
            ...responseData,
            data: responseData
        });
    } catch (err) {
        sendApiError(res, 500, 'INVOICE_CREATE_FAILED', 'Gagal membuat invoice QRIS. Silakan coba kembali.');
    }
});

async function handleInvoiceStatus(req, res) {
    try {
        const user = req.merchantUser;
        const trx = await Transaction.findOne({
            invoiceId: req.params.invoiceId,
            userId: user._id
        });

        if (!trx) {
            return sendApiError(res, 404, 'INVOICE_NOT_FOUND',
                `Invoice ID "${req.params.invoiceId}" tidak ditemukan atau bukan milik akun API Key ini.`);
        }

        const quotaChargedNow = false;

        await verifySingleTransaction(user, trx);
        const responseData = {
            invoice_id: trx.invoiceId,
            invoiceId: trx.invoiceId,
            reference_id: trx.referenceId,
            merchant_name: (await getPlatformMerchantUser())?.gopayMerchant?.merchantName || 'ARULZXD PAY',
            amount: trx.amount,
            unique_code: trx.uniqueCode,
            fee_amount: trx.feeAmount || 0,
            fee_payer: trx.feePayer || 'merchant',
            wallet_credit: Number(trx.walletCredit ?? trx.amount ?? 0),
            settlement_at: trx.settlementAt || null,
            total_amount: trx.totalAmount,
            status: trx.status,
            gopay_trx_id: trx.gopayTrxId || null,
            customer_name: trx.customerName || null,
            paid_at: trx.paidAt,
            expired_at: trx.expiredAt,
            qris_string: trx.qrisString,
            qris: trx.qrisString,
            qr_string: trx.qrisString,
            quota_charged: quotaChargedNow,
            quota_policy: '1 request per invoice'
        };
        return res.json({ success: true, ...responseData, data: responseData });
    } catch (err) {
        return sendApiError(res, 500, 'INTERNAL_SERVER_ERROR', 'Terjadi kesalahan saat memeriksa status invoice.');
    }
}

app.post('/api/v1/qris/invoice/:invoiceId/cancel', requireApiKey, async (req, res) => {
    try {
        const trx = await Transaction.findOne({ invoiceId: req.params.invoiceId, userId: req.merchantUser._id, status: 'pending' });
        if (!trx) return sendApiError(res, 404, 'INVOICE_NOT_FOUND', 'Invoice pending tidak ditemukan atau sudah diproses.');
        trx.status = 'cancelled';
        await trx.save();
        return res.json({ success: true, status: 'cancelled', invoice_id: trx.invoiceId, invoice_status: 'cancelled', message: 'Invoice berhasil dibatalkan.' });
    } catch {
        return sendApiError(res, 500, 'CANCEL_INVOICE_FAILED', 'Gagal membatalkan invoice.');
    }
});

app.get('/api/v1/qris/invoice/:invoiceId', requireApiKey, handleInvoiceStatus);
app.get('/api/v1/qris/status/:invoiceId', requireApiKey, handleInvoiceStatus);

app.get('/api/dashboard/invoices/poll-background', requireApprovedUser, async (req, res) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    try {
        const pendingTrxs = await Transaction.find({
            userId: req.user._id,
            status: 'pending'
        }).sort({ createdAt: -1 }).limit(30);

        const updates = await Promise.all(pendingTrxs.map(async (trx) => {
            await verifySingleTransaction(req.user, trx);
            return { invoiceId: trx.invoiceId, status: trx.status, paidAt: trx.paidAt || null };
        }));
        return res.json({ status: true, checked: updates.length, updates });
    } catch (err) {
        return res.status(500).json({ status: false, message: err.message });
    }
});

app.post('/api/v1/qris/decode', requireApiKey, (req, res) => {
    try {
        const { qris_string } = req.body;
        if (!qris_string) {
            return sendApiError(res, 400, 'INVALID_QRIS_PAYLOAD', 'Parameter qris_string wajib diisi.');
        }
        const decoded = decodeQrisPayload(qris_string);
        res.json({ success: true, status: true, data: decoded });
    } catch (err) {
        return sendApiError(res, 400, 'INVALID_QRIS_PAYLOAD', err.message);
    }
});

let paymentScannerInFlight = null;
async function runBackgroundPaymentScanner() {
    if (paymentScannerInFlight) return paymentScannerInFlight;
    paymentScannerInFlight = (async () => {
        await connectDB();
        // Include expired pending invoices too, so the same pass marks them expired
        // instead of silently leaving them pending forever.
        const pendingTrxs = await Transaction.find({ status: 'pending' })
            .sort({ createdAt: 1 }).limit(100).lean();
        if (!pendingTrxs.length) return { checked: 0, paid: 0 };

        const userIds = [...new Set(pendingTrxs.map((trx) => String(trx.userId)))];
        const users = await User.find({ _id: { $in: userIds } });
        const userById = new Map(users.map((user) => [String(user._id), user]));
        let checked = 0;
        let paid = 0;
        let cursor = 0;
        const workerCount = Math.min(8, pendingTrxs.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (cursor < pendingTrxs.length) {
                const trxData = pendingTrxs[cursor++];
                const user = userById.get(String(trxData.userId));
                if (!user) continue;
                checked++;
                try {
                    const trx = await Transaction.findById(trxData._id);
                    if (!trx || trx.status !== 'pending') continue;
                    await verifySingleTransaction(user, trx);
                    if (trx.status === 'paid') paid++;
                } catch (error) {
                    console.warn('Payment scanner skipped an invoice:', error?.message || error);
                }
            }
        });
        await Promise.all(workers);
        return { checked, paid };
    })().finally(() => { paymentScannerInFlight = null; });
    return paymentScannerInFlight;
}


app.get('/api/cron/check-payments', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.CRON_SECRET || req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return res.status(403).json({ status: false, message: 'Forbidden' });
    try {
        const result = await runBackgroundPaymentScanner();
        res.json({ status: true, ...result });
    } catch (err) {
        res.status(500).json({ status: false, message: err.message });
    }
});

app.post('/api/cron/backup', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.CRON_SECRET || req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
        return res.status(403).json({ status: false, message: 'Forbidden' });
    }
    try {
        const result = await createAndSendBackup({ trigger: 'external-cron' });
        return res.json({ status: true, backup: result });
    } catch (error) {
        return res.status(503).json({ status: false, message: error?.message || 'Backup gagal.' });
    }
});

app.use((err, req, res, _next) => {
    const status = Number(err.statusCode || err.status) || 500;
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    if (req.originalUrl.startsWith('/api/')) {
        return res.status(safeStatus).json({ status: false, message: safeStatus >= 500 ? 'Terjadi kesalahan server.' : (err.message || 'Request tidak valid.') });
    }
    return res.status(safeStatus).send('Terjadi kesalahan saat memproses permintaan.');
});

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(publicDir, 'login.html')));
app.get('/profile', (req, res) => res.sendFile(path.join(publicDir, 'profile.html')));
app.get('/transactions', (req, res) => res.sendFile(path.join(publicDir, 'transactions.html')));
app.get('/qris', (req, res) => res.sendFile(path.join(publicDir, 'qris.html')));
app.get('/status', (req, res) => res.sendFile(path.join(publicDir, 'status.html')));
app.get('/penarikan', (req, res) => res.sendFile(path.join(publicDir, 'penarikan.html')));
app.get(['/console', '/consoleqris', '/consoleqris.html'], (_req, res) => res.redirect(301, '/qris'));
app.get(['/plans', '/plans.html'], (_req, res) => res.status(410).send('Halaman paket sudah dihapus.'));
app.get('/proyek', (req, res) => res.sendFile(path.join(publicDir, 'project.html')));
app.get(['/dashboard', '/dashboard.html'], (_req, res) => res.redirect(301, '/proyek'));

app.get('/docs', (req, res) => res.sendFile(path.join(publicDir, 'docs.html')));
app.get('/privacy', (req,res)=>res.sendFile(path.join(publicDir,'privacy.html')));
app.get('/terms', (req,res)=>res.sendFile(path.join(publicDir,'terms.html')));

if (config.isProd && (!config.jwtSecret || config.jwtSecret.length < 32 || !config.adminSecretKey || config.adminSecretKey.length < 24)) throw new Error('JWT_SECRET (min 32 karakter) dan ADMIN_SECRET_KEY (min 24 karakter) wajib disetel di production.');

/* =========================================================================
   5. SERVER STATUS MONITOR (NODE.JS OS MODULE)
   ========================================================================= */
function formatUptimeSeconds(totalSeconds) {
    const sec = Math.floor(Number(totalSeconds) || 0);
    const days = Math.floor(sec / 86400);
    const hours = Math.floor((sec % 86400) / 3600);
    const minutes = Math.floor((sec % 3600) / 60);
    const seconds = sec % 60;

    const parts = [];
    if (days > 0) parts.push(`${days} hari`);
    if (hours > 0 || days > 0) parts.push(`${hours} jam`);
    parts.push(`${minutes} menit`);
    parts.push(`${seconds} detik`);
    return parts.join(' ');
}

// Cloudflare GraphQL Analytics (API REST dashboard lama sudah sunset).
// Token hanya berada di server; browser hanya menerima data agregat.
app.get('/api/cloudflare/status', async (req, res) => {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const zoneId = process.env.CLOUDFLARE_ZONE_ID;
    res.set('Cache-Control', 'private, no-store');

    if (!token || !zoneId) {
        return res.status(503).json({
            status: false,
            configured: false,
            message: 'Cloudflare belum dikonfigurasi. Isi CLOUDFLARE_API_TOKEN dan CLOUDFLARE_ZONE_ID pada .env.'
        });
    }

    const range = ['24h', '7d', '30d'].includes(String(req.query.range)) ? String(req.query.range) : '24h';
    const rangeMs = range === '7d' ? 7 * 86400000 : range === '30d' ? 30 * 86400000 : 86400000;
    const until = new Date();
    const since = new Date(until.getTime() - rangeMs);

    const query = `query ArulzXDZoneAnalytics($zoneTag: string, $start: Time, $end: Time) {
      viewer { zones(filter: { zoneTag: $zoneTag }) {
        hourly: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 10000, orderBy: [datetimeHour_ASC]) {
          count dimensions { datetimeHour } sum { edgeResponseBytes }
        }
        cache: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 100, orderBy: [count_DESC]) {
          count dimensions { cacheStatus }
        }
        countries: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { clientCountryName }
        }
        statuses: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { edgeResponseStatus }
        }
        contentTypes: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { edgeResponseContentTypeName }
        }
        ssl: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { clientSSLProtocol }
        }
        colos: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { coloCode }
        }
        hosts: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 10, orderBy: [count_DESC]) {
          count dimensions { clientRequestHTTPHost }
        }
        paths: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 10, orderBy: [count_DESC]) {
          count dimensions { clientRequestPath }
        }
        security: httpRequestsAdaptiveGroups(filter: { datetime_geq: $start, datetime_lt: $end }, limit: 20, orderBy: [count_DESC]) {
          count dimensions { securityAction }
        }
      } }
    }`;

    try {
        const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({ query, variables: {
                zoneTag: zoneId,
                start: since.toISOString(),
                end: until.toISOString()
            }}),
            signal: AbortSignal.timeout(20000)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.errors?.length || !payload.data?.viewer?.zones?.[0]) {
            const detail = payload.errors?.map((item) => item.message).filter(Boolean).join('; ');
            throw new Error(detail || `Cloudflare GraphQL merespons HTTP ${response.status}`);
        }

        const zone = payload.data.viewer.zones[0];
        const rows = (key) => Array.isArray(zone[key]) ? zone[key] : [];
        const sum = (items) => items.reduce((total, item) => total + (Number(item.count) || 0), 0);
        const breakdown = (items, key) => items.map((item) => ({
            label: String(item.dimensions?.[key] ?? 'Unknown'),
            requests: Number(item.count) || 0
        })).sort((a, b) => b.requests - a.requests);
        const hourly = rows('hourly').map((item) => ({
            timestamp: item.dimensions?.datetimeHour || null,
            requests: Number(item.count) || 0,
            bandwidth: Number(item.sum?.edgeResponseBytes) || 0
        })).sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
        const cache = breakdown(rows('cache'), 'cacheStatus');
        const countries = breakdown(rows('countries'), 'clientCountryName');
        const statuses = breakdown(rows('statuses'), 'edgeResponseStatus');
        const contentTypes = breakdown(rows('contentTypes'), 'edgeResponseContentTypeName');
        const ssl = breakdown(rows('ssl'), 'clientSSLProtocol');
        const colos = breakdown(rows('colos'), 'coloCode');
        const hosts = breakdown(rows('hosts'), 'clientRequestHTTPHost');
        const paths = breakdown(rows('paths'), 'clientRequestPath');
        const security = breakdown(rows('security'), 'securityAction');
        const requests = sum(rows('hourly'));
        const bandwidth = hourly.reduce((total, item) => total + item.bandwidth, 0);
        const cachedRequests = cache.filter((item) => /^(hit|stale|updating|revalidated)$/i.test(item.label))
            .reduce((total, item) => total + item.requests, 0);
        const threats = security.filter((item) => !/^(unknown|none|-)$/i.test(item.label))
            .reduce((total, item) => total + item.requests, 0);

        return res.json({
            status: true,
            configured: true,
            provider: 'Cloudflare GraphQL Analytics',
            zone: `${zoneId.slice(0, 6)}…${zoneId.slice(-4)}`,
            range,
            period: { since: since.toISOString(), until: until.toISOString() },
            totals: {
                requests,
                bandwidth,
                cachedRequests,
                uncachedRequests: Math.max(0, requests - cachedRequests),
                cachedPercent: requests ? Number((cachedRequests / requests * 100).toFixed(1)) : 0,
                securityActions: threats,
                dataPoints: hourly.length
            },
            timeseries: hourly,
            breakdown: { cache, countries, statuses, contentTypes, ssl, colos, hosts, paths, security }
        });
    } catch (error) {
        console.error('Cloudflare GraphQL analytics error:', error?.message || error);
        return res.status(502).json({
            status: false,
            configured: true,
            message: 'Gagal mengambil Cloudflare GraphQL Analytics. Pastikan token memiliki Zone Analytics:Read, Zone ID benar, dan dataset tersedia pada paket Cloudflare.'
        });
    }
});

app.get('/api/server/status', (_req, res) => {
    try {
        const cpus = os.cpus() || [];
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = Math.max(0, totalMem - freeMem);
        const memPercent = totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(1)) : 0;

        const loadAvg = os.loadavg();
        const cores = cpus.length || 1;
        const cpuLoadPercent = Math.min(100, Math.max(0, Number(((loadAvg[0] / cores) * 100).toFixed(1))));
        const processMemory = process.memoryUsage();
        const processCpu = process.cpuUsage();
        const parallelism = typeof os.availableParallelism === 'function'
            ? os.availableParallelism()
            : cores;

        const netInterfaces = os.networkInterfaces() || {};
        const activeInterfaces = Object.entries(netInterfaces)
            .flatMap(([name, items]) => (items || []).filter((i) => !i.internal).map((i) => ({
                name,
                family: i.family,
                address: i.address
            })));

        const now = Date.now();
        while (serverRequestTicks.length && serverRequestTicks[0] < now - 60000) serverRequestTicks.shift();
        const requestsPerSecond = serverRequestTicks.filter((tick) => tick >= now - 1000).length;
        res.set('Cache-Control', 'no-store');
        return res.json({
            status: true,
            server: {
                online: true,
                hostname: os.hostname(),
                platform: os.platform(),
                osType: os.type(),
                release: os.release(),
                arch: os.arch(),
                nodeVersion: process.version,
                pid: process.pid,
                uptimeSeconds: Math.floor(os.uptime()),
                uptimeFormatted: formatUptimeSeconds(os.uptime()),
                processUptimeFormatted: formatUptimeSeconds(process.uptime()),
                cpu: {
                    model: cpus[0]?.model?.trim() || 'Unknown CPU',
                    cores,
                    availableParallelism: parallelism,
                    speedMhz: cpus[0]?.speed || 0,
                    loadAvg: loadAvg.map((v) => Number(v.toFixed(2))),
                    usagePercent: cpuLoadPercent
                },
                memory: {
                    totalBytes: totalMem,
                    usedBytes: usedMem,
                    freeBytes: freeMem,
                    usagePercent: memPercent
                },
                processMemory: {
                    rssBytes: processMemory.rss,
                    heapUsedBytes: processMemory.heapUsed,
                    heapTotalBytes: processMemory.heapTotal,
                    externalBytes: processMemory.external,
                    arrayBuffersBytes: processMemory.arrayBuffers || 0
                },
                processCpu: {
                    userMicros: processCpu.user,
                    systemMicros: processCpu.system
                },
                runtime: {
                    v8Version: process.versions.v8,
                    nodeVersion: process.version
                },
                networkCount: activeInterfaces.length,
                networkInterfaces: activeInterfaces.map(({ name, family }) => ({ name, family })),
                requestsPerSecond,
                requestsLastMinute: serverRequestTicks.length,
                timestamp: new Date().toISOString()
            }
        });
    } catch (err) {
        return res.status(500).json({
            status: false,
            message: 'Gagal membaca status server.'
        });
    }
});

if (!process.env.VERCEL) {
    startBackupScheduler();
    const scannerIntervalMs = Math.max(3000, Number(process.env.PAYMENT_SCAN_INTERVAL_MS || 5000));
    const scannerTimer = setInterval(() => {
        runBackgroundPaymentScanner().catch((error) => console.error('Payment scanner error:', error?.message || error));
    }, scannerIntervalMs);
    scannerTimer.unref?.();

    app.listen(config.port, '0.0.0.0', () => {
        const publicUrl = config.appUrl || config.baseUrl;
        console.log(`ArulzXD Pay Gateway berjalan pada port ${config.port} (0.0.0.0)${publicUrl ? ` · ${publicUrl}` : ''}`);
    });
}

export default app;
