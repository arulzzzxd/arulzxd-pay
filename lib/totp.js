import crypto from 'node:crypto';
import { config } from './config.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

function getEncryptionKey() {
    const source = String(process.env.TOTP_ENCRYPTION_KEY || config.jwtSecret || '').trim();
    if (!source || (config.isProd && source.length < 32)) {
        throw new Error('TOTP_ENCRYPTION_KEY atau JWT_SECRET minimal 32 karakter wajib dikonfigurasi.');
    }
    return crypto.createHash('sha256').update(`arulzxd-pay:totp:v1:${source}`).digest();
}

export function generateTotpSecret(bytes = 20) {
    const input = crypto.randomBytes(bytes);
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of input) {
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

function decodeBase32(value) {
    const clean = String(value || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0;
    let buffer = 0;
    const output = [];
    for (const char of clean) {
        const index = BASE32_ALPHABET.indexOf(char);
        if (index < 0) throw new Error('Secret authenticator tidak valid.');
        buffer = (buffer << 5) | index;
        bits += 5;
        if (bits >= 8) {
            output.push((buffer >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(output);
}

function hotp(secret, counter) {
    const key = decodeBase32(secret);
    const counterBuffer = Buffer.alloc(8);
    counterBuffer.writeBigUInt64BE(BigInt(counter));
    const digest = crypto.createHmac('sha1', key).update(counterBuffer).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary = ((digest[offset] & 0x7f) << 24)
        | ((digest[offset + 1] & 0xff) << 16)
        | ((digest[offset + 2] & 0xff) << 8)
        | (digest[offset + 3] & 0xff);
    return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

function safeEqualText(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function verifyTotpCode(secret, submittedCode, now = Date.now(), window = 1) {
    const code = String(submittedCode || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code) || !secret) return false;
    const currentCounter = Math.floor(now / 1000 / TOTP_STEP_SECONDS);
    for (let offset = -window; offset <= window; offset += 1) {
        if (safeEqualText(hotp(secret, currentCounter + offset), code)) return true;
    }
    return false;
}

export function encryptTotpSecret(secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptTotpSecret(payload) {
    const [version, ivPart, tagPart, dataPart] = String(payload || '').split('.');
    if (version !== 'v1' || !ivPart || !tagPart || !dataPart) throw new Error('Data authenticator tidak valid.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivPart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    return Buffer.concat([
        decipher.update(Buffer.from(dataPart, 'base64url')),
        decipher.final()
    ]).toString('utf8');
}

export function createRecoveryCodes(count = 10) {
    return Array.from({ length: count }, () => {
        const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
        return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    });
}

export function normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code) {
    return crypto.createHmac('sha256', getEncryptionKey())
        .update(normalizeRecoveryCode(code))
        .digest('hex');
}

export function verifyRecoveryCodeHash(code, hash) {
    const actual = hashRecoveryCode(code);
    return safeEqualText(actual, String(hash || ''));
}
