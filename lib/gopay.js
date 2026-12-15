import crypto from 'crypto';
import { config } from './config.js';
import { sqlite } from './sqlite.js';

const GOBIZ_BASE = config.gobizBaseUrl || 'https://api.gobiz.co.id';
const GOBIZ_OAUTH = config.gobizOauthUrl || 'https://accounts.go-jek.com';
const CLIENT_ID = 'go-biz-web-new';

function getAdditionalTransactionCount() {
    try {
        const row = sqlite.prepare('SELECT value FROM app_settings WHERE key = ?').get('JUMLAH_TRANSAKSI_TAMBAHAN');
        const value = Number(row?.value ?? process.env.JUMLAH_TRANSAKSI_TAMBAHAN ?? 30);
        return Number.isFinite(value) ? Math.max(1, Math.min(200, Math.round(value))) : 30;
    } catch {
        const fallback = Number(process.env.JUMLAH_TRANSAKSI_TAMBAHAN || 30);
        return Number.isFinite(fallback) ? Math.max(1, Math.min(200, Math.round(fallback))) : 30;
    }
}

function getDeviceId(seed) {
    const hash = crypto.createHash('sha256').update(String(seed || crypto.randomUUID())).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function getAuthHeaders(uniqueId, accessToken = null) {
    return {
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
        'Authentication-Type': 'go-id',
        'Authorization': accessToken ? `Bearer ${accessToken}` : 'Bearer',
        'Connection': 'keep-alive',
        'Content-Type': 'application/json',
        'Gojek-Country-Code': 'ID',
        'Gojek-Timezone': 'Asia/Jakarta',
        'Origin': 'https://portal.gofoodmerchant.co.id',
        'Referer': 'https://portal.gofoodmerchant.co.id/',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
        'X-AppVersion': 'platform-v3.107.0-94ce5d57',
        'X-PhoneMake': 'Windows 10 64-bit',
        'X-PhoneModel': 'Chrome 149.0.0.0 on Windows 10 64-bit',
        'X-Platform': 'Web',
        'X-User-Locale': 'id-ID',
        'X-User-Type': 'merchant',
        'sec-ch-ua': '"Google Chrome";v="149", "Chromium";v="149", "Not)A;Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'x-DeviceOS': 'Web',
        'x-appId': 'go-biz-web-dashboard',
        'x-uniqueid': uniqueId
    };
}

function normalizeLocalPhone(phoneNumber) {
    let digits = String(phoneNumber || '').trim().replace(/\D/g, '');
    if (digits.startsWith('62')) digits = digits.slice(2);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return digits;
}

function extractGobizError(status, rawText, parsedJson, fallback) {
    if (parsedJson) {
        const msg =
            parsedJson?.errors?.[0]?.message ||
            parsedJson?.errors?.[0]?.detail ||
            parsedJson?.error_description ||
            parsedJson?.message ||
            parsedJson?.error;
        if (msg && typeof msg === 'string') return msg.replace(/\bGoBiz\b/gi, 'akun pembayaran');
    }
    if (status === 403 || (rawText && rawText.includes('<!DOCTYPE html>'))) {
        return 'Penyedia layanan menolak permintaan OTP dari server (403). Gunakan metode Email & Password atau Token untuk menghubungkan akun secara langsung.';
    }
    if (status === 429) {
        return 'Permintaan OTP terlalu sering. Tunggu beberapa menit atau gunakan metode Email & Password.';
    }
    return `${fallback} (HTTP ${status || 'ERR'})`;
}

export function computeCRC16(payload) {
    let crc = 0xFFFF;
    for (let i = 0; i < payload.length; i++) {
        crc ^= payload.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) {
            if ((crc & 0x8000) !== 0) {
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
            } else {
                crc = (crc << 1) & 0xFFFF;
            }
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseRootTlv(qrisString) {
    const str = String(qrisString || '').trim();
    const list = [];
    let idx = 0;
    while (idx + 4 <= str.length) {
        const tag = str.slice(idx, idx + 2);
        const len = parseInt(str.slice(idx + 2, idx + 4), 10);
        if (isNaN(len) || len < 0 || idx + 4 + len > str.length) {
            throw new Error(`Struktur TLV QRIS rusak pada posisi ${idx} (tag ${tag}).`);
        }
        const value = str.slice(idx + 4, idx + 4 + len);
        list.push({ tag, value });
        idx += 4 + len;
    }
    if (idx !== str.length || list.length === 0) {
        throw new Error('Panjang data TLV QRIS tidak sesuai.');
    }
    return list;
}

export function convertStaticToDynamicQris(staticQris, amount) {
    const cleanQris = String(staticQris || '').trim().replace(/\s+/g, '');
    if (!cleanQris.startsWith('000201')) {
        throw new Error('Format QRIS statis tidak valid (harus diawali 000201).');
    }

    const amountInt = Math.round(Number(amount));
    if (!amountInt || amountInt <= 0) {
        throw new Error('Nominal transaksi QRIS tidak valid.');
    }

    const amountStr = String(amountInt);
    const tag54 = `54${String(amountStr.length).padStart(2, '0')}${amountStr}`;

    const tlvTags = parseRootTlv(cleanQris);
    const rebuilt = [];
    let insertedAmount = false;

    for (const item of tlvTags) {
        if (item.tag === '63') break;
        if (item.tag === '54') continue;

        if (item.tag === '01') {
            rebuilt.push('010212');
            continue;
        }

        if (item.tag === '58' && !insertedAmount) {
            rebuilt.push(tag54);
            insertedAmount = true;
        }

        const lenStr = String(item.value.length).padStart(2, '0');
        rebuilt.push(`${item.tag}${lenStr}${item.value}`);
    }

    if (!insertedAmount) {
        rebuilt.push(tag54);
    }

    const payloadWithCrcTag = rebuilt.join('') + '6304';
    const crc = computeCRC16(payloadWithCrcTag);
    return payloadWithCrcTag + crc;
}

export function decodeQrisPayload(qrisString) {
    const str = String(qrisString || '').trim().replace(/\s+/g, '');
    const tags = {};
    const tlvList = parseRootTlv(str);
    for (const item of tlvList) {
        tags[item.tag] = item.value;
    }
    return {
        isDynamic: tags['01'] === '12',
        merchantName: tags['59'] || 'MERCHANT',
        merchantCity: tags['60'] || 'INDONESIA',
        amount: tags['54'] ? Number(tags['54']) : null,
        countryCode: tags['58'] || 'ID',
        crcValid: str.length > 8 && computeCRC16(str.slice(0, -4)) === str.slice(-4).toUpperCase()
    };
}

async function exchangeTokenEndpoint(uniqueId, payload) {
    const endpoints = [
        `${GOBIZ_BASE}/goid/token`,
        `${GOBIZ_OAUTH}/oauth2/token`
    ];

    let lastStatus = 0;
    let lastRaw = '';
    let lastData = {};

    for (const url of endpoints) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: getAuthHeaders(uniqueId),
                body: JSON.stringify(payload)
            });
            lastStatus = res.status;
            lastRaw = await res.text();
            let data = {};
            try { data = JSON.parse(lastRaw); } catch {}
            lastData = data;

            if (res.ok && data?.access_token && !(data?.errors?.length > 0)) {
                return { ok: true, data };
            }
            if (res.status !== 404 && res.status !== 502 && res.status !== 503 && res.status !== 403) {
                break;
            }
        } catch (err) {
            lastData = { message: err.message };
        }
    }
    return { ok: false, status: lastStatus, raw: lastRaw, data: lastData };
}

async function fetchPrimaryMerchant(uniqueId, accessToken) {
    try {
        const res = await fetch(`${GOBIZ_BASE}/v1/merchants/search`, {
            method: 'POST',
            headers: getAuthHeaders(uniqueId, accessToken),
            body: JSON.stringify({
                from: 0,
                to: 50,
                _source: ['id', 'merchant_name']
            })
        });
        if (!res.ok) return { ok: false, merchantId: '', merchantName: 'akun pembayaran' };
        const merchants = await res.json().catch(() => ({}));
        let merchantList = [];
        if (Array.isArray(merchants)) {
            merchantList = merchants;
        } else if (Array.isArray(merchants?.merchants)) {
            merchantList = merchants.merchants;
        } else if (Array.isArray(merchants?.hits)) {
            merchantList = merchants.hits;
        } else if (Array.isArray(merchants?.hits?.hits)) {
            merchantList = merchants.hits.hits.map((h) => h._source || h);
        } else if (Array.isArray(merchants?.data)) {
            merchantList = merchants.data;
        }

        if (merchantList.length > 0) {
            return {
                ok: true,
                merchantId: merchantList[0].id || merchantList[0].merchant_id || '',
                merchantName: merchantList[0].merchant_name || merchantList[0].name || 'akun pembayaran'
            };
        }
        return { ok: true, merchantId: '', merchantName: 'akun pembayaran' };
    } catch {
        return { ok: false, merchantId: '', merchantName: 'akun pembayaran' };
    }
}

export async function gobizRequestOtp(phoneNumber) {
    const localPhone = normalizeLocalPhone(phoneNumber);
    if (!localPhone || localPhone.length < 8) {
        throw new Error('Nomor HP akun pembayaran tidak valid. Contoh: 081234567890');
    }

    const normalizedPhone = '62' + localPhone;
    const uniqueId = getDeviceId(normalizedPhone);

    const requestEndpoints = [
        `${GOBIZ_BASE}/goid/login/request`,
        `${GOBIZ_OAUTH}/goid/login/request`
    ];

    let lastStatus = 0;
    let lastRaw = '';
    let lastJson = null;

    for (const endpoint of requestEndpoints) {
        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: getAuthHeaders(uniqueId),
                body: JSON.stringify({
                    client_id: CLIENT_ID,
                    phone_number: localPhone,
                    country_code: '62',
                    login_type: 'otp'
                })
            });

            lastStatus = res.status;
            lastRaw = await res.text();
            lastJson = null;
            try { lastJson = JSON.parse(lastRaw); } catch {}

            if (res.ok && !(lastJson?.errors?.length > 0)) {
                const responseData = lastJson?.data || lastJson || {};
                const otpToken = responseData.otp_token || responseData.token || 'OTP_SENT_' + Date.now();
                return {
                    otpToken,
                    phoneNumber: normalizedPhone
                };
            }
        } catch (err) {
            lastJson = { message: err.message };
        }
    }

    throw new Error(extractGobizError(lastStatus, lastRaw, lastJson, 'Gagal meminta OTP akun pembayaran'));
}

export async function gobizVerifyOtp(phoneNumber, otpToken, otpCode) {
    if (!otpCode) {
        throw new Error('Kode OTP wajib diisi.');
    }

    const localPhone = normalizeLocalPhone(phoneNumber);
    const normalizedPhone = '62' + localPhone;
    const uniqueId = getDeviceId(normalizedPhone);

    const hasRealToken = otpToken && !String(otpToken).startsWith('OTP_SENT_');
    const tokenRes = await exchangeTokenEndpoint(uniqueId, {
        client_id: CLIENT_ID,
        grant_type: 'otp',
        data: {
            otp: String(otpCode).trim(),
            ...(hasRealToken ? { otp_token: String(otpToken).trim() } : { phone_number: localPhone, country_code: '62' })
        }
    });

    const tokenData = tokenRes.data;
    if (!tokenRes.ok || !tokenData?.access_token) {
        throw new Error(extractGobizError(tokenRes.status, tokenRes.raw, tokenData, 'Kode OTP salah atau kedaluwarsa'));
    }

    const merchant = await fetchPrimaryMerchant(uniqueId, tokenData.access_token);

    return {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || '',
        expiresIn: Number(tokenData.expires_in || 3600),
        merchantId: merchant.merchantId,
        merchantName: merchant.merchantName
    };
}

export async function gobizLoginWithPassword(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
        throw new Error('Email dan password akun pembayaran wajib diisi.');
    }

    const uniqueId = getDeviceId(cleanEmail);
    const tokenRes = await exchangeTokenEndpoint(uniqueId, {
        client_id: CLIENT_ID,
        grant_type: 'password',
        data: {
            email: cleanEmail,
            password: String(password),
            user_type: 'merchant'
        }
    });

    const tokenData = tokenRes.data;
    if (!tokenRes.ok || !tokenData?.access_token) {
        throw new Error(extractGobizError(tokenRes.status, tokenRes.raw, tokenData, 'Login Email/Password akun pembayaran gagal'));
    }

    const merchant = await fetchPrimaryMerchant(uniqueId, tokenData.access_token);

    return {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || '',
        expiresIn: Number(tokenData.expires_in || 3600),
        merchantId: merchant.merchantId,
        merchantName: merchant.merchantName
    };
}

export async function gobizConnectWithToken(rawAccessToken, rawRefreshToken = '') {
    let accessToken = String(rawAccessToken || '').trim().replace(/^Bearer\s+/i, '');
    let refreshToken = String(rawRefreshToken || '').trim();
    let expiresIn = 3600;

    if (accessToken.startsWith('{')) {
        try {
            const parsed = JSON.parse(accessToken);
            accessToken = parsed.access_token || parsed.data?.access_token || '';
            refreshToken = parsed.refresh_token || parsed.data?.refresh_token || refreshToken;
            expiresIn = Number(parsed.expires_in || 3600);
        } catch {}
    }

    const uniqueId = getDeviceId(accessToken || refreshToken);

    if (!accessToken && refreshToken) {
        const refreshed = await exchangeTokenEndpoint(uniqueId, {
            client_id: CLIENT_ID,
            grant_type: 'refresh_token',
            refresh_token: refreshToken
        });
        if (!refreshed.ok || !refreshed.data?.access_token) {
            throw new Error('Refresh token akun pembayaran tidak valid atau sudah kedaluwarsa.');
        }
        accessToken = refreshed.data.access_token;
        refreshToken = refreshed.data.refresh_token || refreshToken;
        expiresIn = Number(refreshed.data.expires_in || 3600);
    }

    if (!accessToken) {
        throw new Error('Access Token akun pembayaran wajib diisi.');
    }

    const merchant = await fetchPrimaryMerchant(uniqueId, accessToken);
    if (!merchant.ok) {
        throw new Error('Access Token akun pembayaran tidak valid atau sesi sudah kedaluwarsa.');
    }

    return {
        accessToken,
        refreshToken,
        expiresIn,
        merchantId: merchant.merchantId,
        merchantName: merchant.merchantName
    };
}

export async function gobizRefreshToken(userDoc) {
    const gm = userDoc.gopayMerchant;
    if (!gm?.refreshToken) return gm?.accessToken || '';

    const uniqueId = getDeviceId(gm.phoneNumber || gm.merchantId || userDoc.email);
    const tokenRes = await exchangeTokenEndpoint(uniqueId, {
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: gm.refreshToken
    });

    const data = tokenRes.data;
    if (tokenRes.ok && data?.access_token) {
        const nextExpiresAt = new Date(Date.now() + (Number(data.expires_in || 3600) - 120) * 1000);
        userDoc.gopayMerchant.accessToken = data.access_token;
        if (data.refresh_token) userDoc.gopayMerchant.refreshToken = data.refresh_token;
        userDoc.gopayMerchant.tokenExpiresAt = nextExpiresAt;

        const activeKey = String(gm.merchantId || gm.phoneNumber || '').trim().toLowerCase();
        if (activeKey && Array.isArray(userDoc.merchantAccounts)) {
            const idx = userDoc.merchantAccounts.findIndex(
                (acc) => String(acc?.merchantId || acc?.phoneNumber || '').trim().toLowerCase() === activeKey
            );
            if (idx >= 0) {
                userDoc.merchantAccounts[idx].accessToken = data.access_token;
                if (data.refresh_token) userDoc.merchantAccounts[idx].refreshToken = data.refresh_token;
                userDoc.merchantAccounts[idx].tokenExpiresAt = nextExpiresAt;
            }
        }

        await userDoc.save();
        return data.access_token;
    }
    return gm.accessToken;
}

function normalizeGobizMoneyToRupiah(rawValue, isCents = true) {
    const num = Number(rawValue);
    if (!Number.isFinite(num)) return null;
    return isCents ? Math.round(num / 100) : Math.round(num);
}

/**
 * Membaca total payout/disbursement yang benar-benar tercatat pada GoBiz Journals API.
 * Fungsi ini hanya READ-ONLY: tidak membuat, mengubah, atau membatalkan payout.
 */
export async function fetchGobizOutgoingPayoutTotal(userDoc) {
    const gm = userDoc?.gopayMerchant;
    if (!gm?.isConnected || !gm?.accessToken) {
        return { available: false, totalAmount: 0, count: 0, source: 'disconnected' };
    }

    try {
        let token = gm.accessToken;
        if (gm.tokenExpiresAt && new Date(gm.tokenExpiresAt).getTime() <= Date.now()) {
            token = await gobizRefreshToken(userDoc);
        }

        const uniqueId = getDeviceId(gm.phoneNumber || gm.merchantId || userDoc.email);
        let merchantId = gm.merchantId;
        if (!merchantId) {
            const primary = await fetchPrimaryMerchant(uniqueId, token);
            merchantId = primary?.merchantId || '';
            if (merchantId) {
                userDoc.gopayMerchant.merchantId = merchantId;
                await userDoc.save();
            }
        }

        const journalBody = {
            from: 0,
            size: 100,
            sort: { time: { order: 'desc' } },
            included_categories: { incoming: [], outgoing: ['payout', 'disbursement'] }
        };

        let response = await fetch(`${GOBIZ_BASE}/journals/search`, {
            method: 'POST',
            headers: {
                ...getAuthHeaders(uniqueId, token),
                Accept: 'application/json, text/plain, */*, application/vnd.journal.v1+json'
            },
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify(journalBody)
        });

        if (response.status === 401 && gm.refreshToken) {
            token = await gobizRefreshToken(userDoc);
            response = await fetch(`${GOBIZ_BASE}/journals/search`, {
                method: 'POST',
                headers: {
                    ...getAuthHeaders(uniqueId, token),
                    Accept: 'application/json, text/plain, */*, application/vnd.journal.v1+json'
                },
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify(journalBody)
            });
        }

        if (!response.ok) {
            return { available: false, totalAmount: 0, count: 0, source: 'gobiz_journals', httpStatus: response.status };
        }

        const payload = await response.json().catch(() => ({}));
        const hits = Array.isArray(payload?.hits)
            ? payload.hits
            : (Array.isArray(payload?.hits?.hits)
                ? payload.hits.hits.map((hit) => hit?._source || hit)
                : (Array.isArray(payload?.data) ? payload.data : []));

        const totalHitsRaw = payload?.hits?.total?.value ?? payload?.hits?.total ?? payload?.total ?? payload?.pagination?.total;
        const totalHits = Number(totalHitsRaw);
        const truncated = Number.isFinite(totalHits) ? totalHits > hits.length : hits.length >= 100;
        const seen = new Set();
        let totalAmount = 0;
        let count = 0;

        for (const item of hits) {
            const category = String(item?.category || item?.type || item?.metadata?.category || '').toLowerCase();
            const isOutgoingPayout = category.includes('payout') || category.includes('disbursement') || category.includes('withdrawal');
            if (!isOutgoingPayout) continue;

            const detail = item?.metadata?.payout || item?.metadata?.disbursement || item?.metadata?.transaction || item;
            const recordMerchantId = String(
                detail?.merchant_id ||
                item?.metadata?.payout?.merchant_id ||
                item?.metadata?.disbursement?.merchant_id ||
                item?.metadata?.transaction?.merchant_id ||
                item?.merchant_id ||
                ''
            ).trim();
            if (merchantId && recordMerchantId && recordMerchantId !== String(merchantId).trim()) continue;

            const status = String(detail?.status || item?.status || '').toLowerCase();
            if (['failed', 'cancelled', 'canceled', 'rejected', 'void'].includes(status)) continue;

            const identity = String(item?.id || item?.journal_id || detail?.id || detail?.payout_id || `${category}:${detail?.created_at || item?.time || ''}:${detail?.amount ?? item?.amount ?? ''}`);
            if (seen.has(identity)) continue;
            seen.add(identity);

            const raw = detail?.net_amount ?? detail?.amount ?? item?.amount ?? item?.net_amount ?? item?.gross_amount;
            let amount = 0;
            if (raw && typeof raw === 'object') {
                const value = Number(raw.amount ?? raw.value ?? raw.balance ?? 0);
                const hasMinorUnit = raw.minor_unit != null || raw.scale != null;
                const minorUnit = Number(raw.minor_unit ?? raw.scale ?? 0);
                if (Number.isFinite(value)) {
                    amount = Math.round(Math.abs(value) / (hasMinorUnit ? (10 ** Math.max(0, Math.min(4, minorUnit))) : 1));
                }
            } else if (raw != null && Number.isFinite(Number(raw))) {
                const value = Math.abs(Number(raw));
                const unit = String(item?.unit || item?.amount_unit || detail?.unit || detail?.amount_unit || '').toLowerCase();
                const isMinor = ['cent', 'cents', 'minor', 'minor_unit', 'sen'].includes(unit);
                amount = isMinor ? Math.round(value / 100) : Math.round(value);
            }

            if (amount > 0) {
                totalAmount += amount;
                count += 1;
            }
        }

        return {
            available: true,
            totalAmount: Math.max(0, Math.round(totalAmount)),
            count,
            source: 'gobiz_journals',
            fetchedAt: new Date().toISOString(),
            truncated
        };
    } catch (error) {
        return { available: false, totalAmount: 0, count: 0, source: 'gobiz_journals', error: error?.message || 'Journals API unavailable' };
    }
}

export async function checkGopayIncomingPayment(userDoc, expectedTotalAmount, createdAfterDate) {
    const gm = userDoc.gopayMerchant;
    if (!gm.isConnected || !gm.accessToken) {
        return { matched: false };
    }

    let token = gm.accessToken;
    if (gm.tokenExpiresAt && new Date(gm.tokenExpiresAt).getTime() <= Date.now()) {
        token = await gobizRefreshToken(userDoc);
    }

    const uniqueId = getDeviceId(gm.phoneNumber || gm.merchantId || userDoc.email);
    let merchantId = gm.merchantId;
    if (!merchantId) {
        const fetched = await fetchPrimaryMerchant(uniqueId, token);
        if (fetched.merchantId) {
            merchantId = fetched.merchantId;
            userDoc.gopayMerchant.merchantId = merchantId;
            await userDoc.save();
        }
    }

    const expectedRp = Math.round(Number(expectedTotalAmount));
    const fromMs = new Date(createdAfterDate).getTime() - 120000;
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(Date.now() + 60000).toISOString();

    const isAmountMatch = (rawVal) => {
        const num = Number(rawVal);
        if (!Number.isFinite(num) || num <= 0) return false;
        return Math.round(num) === expectedRp || Math.round(num / 100) === expectedRp;
    };

    // Use an administrator-managed result window for payment matching.
    const extraTransactionCount = getAdditionalTransactionCount();

    // 1. Cek via GoBiz Journals Search (tanpa filter payment_type ketat)
    const clauses = [
        {
            field: "metadata.transaction.status",
            op: "in",
            value: ["settlement", "capture", "settled", "completed", "SETTLEMENT", "CAPTURE"]
        },
        {
            field: "metadata.transaction.transaction_time",
            op: "gte",
            value: fromIso
        }
    ];

    if (merchantId) {
        clauses.push({
            field: "metadata.transaction.merchant_id",
            op: "equal",
            value: merchantId
        });
    }

    try {
        const journalPayload = JSON.stringify({
            from: 0,
            size: extraTransactionCount,
            sort: { time: { order: "desc" } },
            included_categories: { incoming: ["transaction_share", "action"] },
            query: [{ clauses, op: "and" }]
        });

        let res = await fetch(`${GOBIZ_BASE}/journals/search`, {
            method: "POST",
            headers: {
                ...getAuthHeaders(uniqueId, token),
                "Accept": "application/json, text/plain, */*, application/vnd.journal.v1+json"
            },
            body: journalPayload
        });

        if (res.status === 401 && gm.refreshToken) {
            token = await gobizRefreshToken(userDoc);
            res = await fetch(`${GOBIZ_BASE}/journals/search`, {
                method: "POST",
                headers: {
                    ...getAuthHeaders(uniqueId, token),
                    "Accept": "application/json, text/plain, */*, application/vnd.journal.v1+json"
                },
                body: journalPayload
            });
        }

        if (res.ok) {
            const json = await res.json().catch(() => ({}));
            const hits = Array.isArray(json?.hits)
                ? json.hits
                : (Array.isArray(json?.hits?.hits) ? json.hits.hits.map((h) => h._source || h) : (json?.data || []));
            for (const item of hits) {
                const trx = item?.metadata?.transaction || item;
                const rawAmt = trx?.gross_amount ?? trx?.amount ?? item?.amount ?? 0;
                if (isAmountMatch(rawAmt)) {
                    return {
                        matched: true,
                        gopayTrxId: trx?.transaction_id || trx?.order_id || trx?.id || item?.id || "",
                        customerName: trx?.customer_name || trx?.payment_type || "QRIS Customer",
                        paidAt: trx?.transaction_time ? new Date(trx.transaction_time) : new Date()
                    };
                }
            }
        } else {
            console.warn("[GoBiz Poll] journals/search HTTP", res.status);
        }
    } catch (err) {
        console.warn("[GoBiz Poll] journals/search error:", err.message);
    }

    // 2. Fallback via Merchant Analytics API dengan header lengkap
    if (merchantId) {
        try {
            const analyticsUrl = new URL("https://api.gojekapi.com/merchant-analytics/v2/merchants/transactions");
            analyticsUrl.searchParams.append("from", "0");
            analyticsUrl.searchParams.append("size", String(extraTransactionCount));
            analyticsUrl.searchParams.append("statuses", "SETTLEMENT,CAPTURE");
            analyticsUrl.searchParams.append("start_time", fromIso);
            analyticsUrl.searchParams.append("end_time", toIso);
            analyticsUrl.searchParams.append("merchant_ids", merchantId);

            const aRes = await fetch(analyticsUrl.toString(), {
                method: "GET",
                headers: getAuthHeaders(uniqueId, token)
            });

            if (aRes.ok) {
                const aJson = await aRes.json().catch(() => ({}));
                const txs = Array.isArray(aJson?.transactions) ? aJson.transactions : [];
                for (const tx of txs) {
                    if (isAmountMatch(tx?.gross_amount ?? tx?.amount)) {
                        return {
                            matched: true,
                            gopayTrxId: tx?.transaction_id || tx?.order_id || tx?.id || "",
                            customerName: tx?.customer_name || tx?.payment_type || "QRIS Customer",
                            paidAt: tx?.transaction_time ? new Date(tx.transaction_time) : new Date()
                        };
                    }
                }
            } else {
                console.warn("[GoBiz Poll] merchant-analytics HTTP", aRes.status);
            }
        } catch (err) {
            console.warn("[GoBiz Poll] merchant-analytics error:", err.message);
        }
    }

    return { matched: false };
}
