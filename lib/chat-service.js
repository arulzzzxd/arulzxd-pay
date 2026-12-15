import { ChatSession } from './models.js';

export function chatPublic(session) {
    const messages = (session.messages || []).map((message) => ({
        ...(message.toObject ? message.toObject() : message),
        senderName: message.senderRole === 'admin' ? 'Cs Arulzxd Pay' : (message.senderName || session.userName)
    }));
    return { id: session._id, userId: session.userId, userName: session.userName, userEmail: session.userEmail,
        status: session.status, lastMessageAt: session.lastMessageAt, unreadAdmin: session.unreadAdmin,
        unreadUser: session.unreadUser, messages };
}
export async function saveChatMessage(user, role, text, imageUrl = '', options = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText && !imageUrl) throw new Error('Pesan teks atau foto wajib diisi.');
    if (cleanText.length > 4000) throw new Error('Pesan maksimal 4.000 karakter.');
    let session = await ChatSession.findOne({ userId: user._id });
    if (!session) session = new ChatSession({ userId: user._id, userName: user.name, userEmail: user.email });
    session.userName = user.name; session.userEmail = user.email;

    let replyTo = null;
    const replyToId = String(options.replyToId || '').trim();
    if (replyToId) {
        const referenced = session.messages.id(replyToId);
        if (!referenced) throw new Error('Pesan yang ingin dibalas tidak ditemukan.');
        replyTo = {
            messageId: String(referenced._id),
            senderName: referenced.senderRole === 'admin' ? 'Cs Arulzxd Pay' : (referenced.senderName || session.userName),
            senderRole: referenced.senderRole,
            text: String(referenced.text || '').slice(0, 500),
            imageUrl: referenced.imageUrl || ''
        };
    }

    session.messages.push({
        senderRole: role,
        senderName: role === 'admin' ? 'Cs Arulzxd Pay' : String(options.senderName || user.name || 'Pengguna').trim().slice(0, 80),
        text: cleanText,
        imageUrl,
        replyTo
    });
    session.lastMessageAt = new Date();
    if (role === 'user') session.unreadAdmin += 1;
    else session.unreadUser += 1;
    session.status = 'open';
    await session.save();
    return session;
}
