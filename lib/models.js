import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { SqliteModel } from './sqlite.js';

const newApiKey = () => 'axp_live_' + crypto.randomBytes(24).toString('hex');
const newWebhookSecret = () => 'whsec_' + crypto.randomBytes(20).toString('hex');
export const newUserId = () => 'AXP-' + crypto.randomBytes(4).toString('hex').toUpperCase();

export function formatUserId(rawId) {
    const value = String(rawId || '').trim().toUpperCase();
    if (!value) return '';
    if (/^AXP-[A-F0-9]{8}$/.test(value)) return value;
    return `AXP-${value.slice(-8)}`;
}

export const User = new SqliteModel('users', {
    idGenerator: newUserId,
    defaults: {
        name: '', email: '', passwordHash: null, googleId: null, avatar: '', role: 'user', purpose: '',
        sessionVersion: 0, totpEnabled: false, totpSecretEnc: '', totpPendingSecretEnc: '', totpPendingExpiresAt: null,
        totpEnabledAt: null, totpLastUsedStep: -1, totpRecoveryCodeHashes: [],
        moderationStatus: 'approved', suspensionReason: '', moderationReviewedAt: null, moderationReviewedBy: '', feePayer: 'merchant',
        apiKey: newApiKey,
        webhookUrl: '', integrationFeePercent: 0, webhookSecret: newWebhookSecret,
        gopayMerchant: {
            isConnected: false, connectedAt: null, phoneNumber: '', merchantId: '', merchantName: '',
            accessToken: '', refreshToken: '', tokenExpiresAt: null, staticQris: '', otpToken: ''
        },
        merchantAccounts: [],
        merchantAuthDraft: { phoneNumber: '', otpToken: '', expiresAt: null }
    }
});

export const Transaction = new SqliteModel('transactions', {
    defaults: {
        referenceId: '', paymentToken: '', uniqueCode: 0, feeAmount: 0, depositFee: 0, feePayer: 'merchant', walletCredit: 0, settlementAt: null, status: 'pending', gopayTrxId: '',
        customerName: '', paidAt: null, invoiceApiQuotaCharged: false, webhookSent: false, webhookLastStatus: 0
    }
});

export const ApiLog = new SqliteModel('api_logs', { defaults: { latencyMs: 0, ip: '' } });
export const Withdrawal = new SqliteModel('withdrawals', { defaults: { amount: 0, feeAmount: 0, payoutAmount: 0, category: 'ewallet', status: 'pending', reviewedBy: '', reviewedAt: null, rejectionReason: '', settlementAt: null } });
export const ApiRateCounter = new SqliteModel('api_rate_counters', { defaults: { count: 0 }, timestamps: false });
export const ProcessedMerchantPayment = new SqliteModel('processed_merchant_payments', {
    defaults: { claimedAt: () => new Date() },
    timestamps: false
});

// Chat intentionally remains in MongoDB, independently connected only for chat routes.
const chatReplySchema = new mongoose.Schema({
    messageId: { type: String, default: '' },
    senderName: { type: String, default: '' },
    senderRole: { type: String, enum: ['user', 'admin'], default: 'user' },
    text: { type: String, default: '', maxlength: 500 },
    imageUrl: { type: String, default: '' }
}, { _id: false });

const chatMessageSchema = new mongoose.Schema({
    senderRole: { type: String, enum: ['user', 'admin'], required: true },
    senderName: { type: String, default: '' },
    text: { type: String, default: '', maxlength: 4000 },
    imageUrl: { type: String, default: '' },
    replyTo: { type: chatReplySchema, default: null },
    readAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
}, { _id: true });

const chatSessionSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true, index: true },
    userName: { type: String, required: true },
    userEmail: { type: String, required: true, lowercase: true },
    status: { type: String, enum: ['open', 'closed'], default: 'open', index: true },
    lastMessageAt: { type: Date, default: Date.now, index: true },
    unreadAdmin: { type: Number, default: 0 },
    unreadUser: { type: Number, default: 0 },
    messages: { type: [chatMessageSchema], default: [] }
}, { timestamps: true });
chatSessionSchema.index({ lastMessageAt: -1 });

export const ChatSession = mongoose.models.ChatSession || mongoose.model('ChatSession', chatSessionSchema);

const globalChatReplySchema = new mongoose.Schema({
    messageId: { type: String, default: '' },
    senderName: { type: String, default: '' },
    text: { type: String, default: '', maxlength: 500 }
}, { _id: false });
const globalChatMessageSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    senderRole: { type: String, enum: ['user', 'admin'], default: 'user', index: true },
    senderName: { type: String, required: true, maxlength: 80 },
    text: { type: String, required: true, maxlength: 1200 },
    replyTo: { type: globalChatReplySchema, default: null },
    deletedAt: { type: Date, default: null },
    deletedByRole: { type: String, enum: ['user', 'admin', null], default: null },
    deletedByName: { type: String, default: '' }
}, { timestamps: true });
globalChatMessageSchema.index({ createdAt: -1 });
export const GlobalChatMessage = mongoose.models.GlobalChatMessage || mongoose.model('GlobalChatMessage', globalChatMessageSchema);