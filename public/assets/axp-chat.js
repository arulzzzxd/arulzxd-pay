(() => {
  'use strict';
  if (window.__AXP_CHAT_WIDGET_READY || document.getElementById('axpLiveChat')) return;
  window.__AXP_CHAT_WIDGET_READY = true;

  const ROOT_LABELS = {
    id: {
      title: 'Layanan Pelanggan', online: 'Siap membantu Anda', welcome: 'Selamat datang! Ada yang dapat kami bantu hari ini?',
      suggestions: ['Cara menggunakan API', 'Kendala pembayaran QRIS', 'Cara Setup Webhook', 'Hubungi Admin'],
      placeholder: 'Tulis pesan…', send: 'Kirim pesan', attach: 'Lampirkan foto', close: 'Tutup chat', open: 'Buka layanan pelanggan',
      login: 'Silakan login terlebih dahulu untuk menghubungi tim layanan pelanggan.', loginLink: 'Login',
      empty: 'Belum ada pesan. Silakan tulis pesan atau pilih topik bantuan di bawah.', error: 'Pesan belum dapat dimuat. Periksa koneksi lalu coba lagi.',
      imageError: 'Pilih gambar PNG, JPG, atau WEBP maksimal 4 MB.', today: 'Hari ini', yesterday: 'Kemarin', now: 'Anda', support: 'Tim layanan pelanggan'
    },
    en: {
      title: 'Customer Support', online: 'Here to help', welcome: 'Welcome! How can we help you today?',
      suggestions: ['Using the API', 'QRIS payment issue', 'Webhook setup guide', 'Contact admin'],
      placeholder: 'Type a message…', send: 'Send message', attach: 'Attach an image', close: 'Close chat', open: 'Open customer support',
      login: 'Please sign in before contacting customer support.', loginLink: 'Sign in',
      empty: 'No messages yet. Write a message or choose a help topic below.', error: 'Messages could not be loaded. Check your connection and try again.',
      imageError: 'Choose a PNG, JPG, or WEBP image up to 4 MB.', today: 'Today', yesterday: 'Yesterday', now: 'You', support: 'Customer support'
    }
  };
  const language = () => {
    try { return String(localStorage.getItem('axp-language') || 'id').toLowerCase().split('-')[0]; }
    catch { return 'id'; }
  };
  const t = (key) => (ROOT_LABELS[language()] || ROOT_LABELS.id)[key] || ROOT_LABELS.id[key] || key;
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
  const safeImage = (value) => {
    const url = String(value || '');
    return /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/=]+$/i.test(url) || /^https:\/\//i.test(url) ? url : '';
  };
  const parseDate = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const dayKey = (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const formatTime = (value) => {
    const date = parseDate(value);
    if (!date) return '';
    try { return new Intl.DateTimeFormat(language() === 'id' ? 'id-ID' : 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Jakarta' }).format(date); }
    catch { return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  };
  const formatDay = (date) => {
    const today = new Date();
    const yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
    if (dayKey(date) === dayKey(today)) return t('today');
    if (dayKey(date) === dayKey(yesterday)) return t('yesterday');
    try { return new Intl.DateTimeFormat(language() === 'id' ? 'id-ID' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }).format(date); }
    catch { return date.toLocaleDateString(); }
  };

  const root = document.createElement('div');
  root.id = 'axpLiveChat';
  root.innerHTML = `
    <section id="axpChatPanel" aria-label="${escapeHtml(t('title'))}" aria-hidden="true">
      <header class="axp-chat-head">
        <div class="axp-chat-brand">
          <span class="axp-chat-brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="12" width="4" height="7" rx="2"/><rect x="17" y="12" width="4" height="7" rx="2"/><path d="M17 19a5 5 0 0 1-5 3h-1"/></svg></span>
          <span class="axp-chat-brand-copy"><strong>${escapeHtml(t('title'))}</strong><small><i aria-hidden="true"></i>${escapeHtml(t('online'))}</small></span>
        </div>
        <button id="axpChatClose" type="button" aria-label="${escapeHtml(t('close'))}" title="${escapeHtml(t('close'))}">×</button>
      </header>
      <div class="axp-chat-body" id="axpChatMessages" role="log" aria-live="polite" aria-relevant="additions text">
        <p class="axp-chat-welcome">${escapeHtml(t('welcome'))}</p>
      </div>
      <div class="axp-chat-quick" id="axpChatQuick"></div>
      <div id="axpChatPreview" aria-live="polite"></div>
      <div id="axpChatError" class="axp-chat-error" role="status" hidden></div>
      <div id="axpChatReplyBar" class="axp-chat-reply-bar" hidden></div>
      <form class="axp-chat-compose" id="axpChatForm">
        <div class="axp-wa-input-pill">
          <input id="axpChatText" type="text" autocomplete="off" maxlength="4000" placeholder="${escapeHtml(t('placeholder'))}" aria-label="${escapeHtml(t('placeholder'))}">
          <label class="axp-wa-attach-btn" title="${escapeHtml(t('attach'))}" aria-label="${escapeHtml(t('attach'))}">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg>
            <input id="axpChatFile" type="file" accept="image/png,image/jpeg,image/webp" hidden>
          </label>
        </div>
        <button id="axpChatSend" type="submit" class="axp-wa-send-btn" aria-label="${escapeHtml(t('send'))}" title="${escapeHtml(t('send'))}">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
        </button>
      </form>
    </section>
    <button id="axpChatToggle" type="button" aria-label="${escapeHtml(t('open'))}" aria-expanded="false" aria-controls="axpChatPanel" title="${escapeHtml(t('open'))}">
      <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="12" width="4" height="7" rx="2"/><rect x="17" y="12" width="4" height="7" rx="2"/><path d="M17 19a5 5 0 0 1-5 3h-1"/><path d="M8 10h8"/></svg>
      <span class="axp-chat-toggle-label">CS</span>
    </button>`;
  document.body.appendChild(root);

  const panel = root.querySelector('#axpChatPanel');
  const body = root.querySelector('#axpChatMessages');
  const form = root.querySelector('#axpChatForm');
  const input = root.querySelector('#axpChatText');
  const fileInput = root.querySelector('#axpChatFile');
  const preview = root.querySelector('#axpChatPreview');
  const errorBox = root.querySelector('#axpChatError');
  const replyBar = root.querySelector('#axpChatReplyBar');
  const sendButton = root.querySelector('#axpChatSend');
  const quick = root.querySelector('#axpChatQuick');
  const toggle = root.querySelector('#axpChatToggle');
  let selectedFile = null;
  let previewUrl = '';
  let lastSignature = null;
  let isLoading = false;
  let isSending = false;
  let isOpen = false;
  let hasLoaded = false;
  let replyTarget = null;
  let chatMessages = [];

  function renderQuickReplies() {
    quick.innerHTML = '';
    t('suggestions').forEach((label) => {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = label;
      button.addEventListener('click', () => { input.value = label; sendMessage(); });
      quick.appendChild(button);
    });
    quick.hidden = hasLoaded && body.querySelector('.axp-chat-msg') !== null;
  }
  function applyLocale() {
    const close = root.querySelector('#axpChatClose');
    const title = root.querySelector('.axp-chat-brand-copy strong');
    const status = root.querySelector('.axp-chat-brand-copy small');
    title.textContent = t('title');
    status.innerHTML = `<i aria-hidden="true"></i>${escapeHtml(t('online'))}`;
    panel.setAttribute('aria-label', t('title'));
    close.setAttribute('aria-label', t('close'));
    close.title = t('close');
    toggle.setAttribute('aria-label', t('open'));
    toggle.title = t('open');
    input.placeholder = t('placeholder');
    input.setAttribute('aria-label', t('placeholder'));
    sendButton.setAttribute('aria-label', t('send'));
    sendButton.title = t('send');
    renderQuickReplies();
  }
  function showError(message) {
    errorBox.textContent = message || '';
    errorBox.hidden = !message;
  }
  function nearBottom() { return body.scrollHeight - body.scrollTop - body.clientHeight < 90; }
  function renderMessages(messages, forceScroll = false) {
    const shouldScroll = forceScroll || !hasLoaded || nearBottom();
    const validMessages = Array.isArray(messages) ? messages : [];
    chatMessages = validMessages;
    window.__axpChatMessages = validMessages;
    let previousDay = '';
    const html = validMessages.map((message) => {
      const date = parseDate(message.createdAt);
      const key = date ? dayKey(date) : '';
      let separator = '';
      if (key && key !== previousDay) {
        separator = `<div class="axp-chat-day">${escapeHtml(formatDay(date))}</div>`;
        previousDay = key;
      }
      const mine = message.senderRole === 'user';
      const imageUrl = safeImage(message.imageUrl);
      const text = escapeHtml(message.text || '');
      const time = formatTime(message.createdAt);
      const senderName = escapeHtml(message.senderRole === 'admin' ? 'Cs Arulzxd Pay' : (message.senderName || t('now')));
      const quoted = message.replyTo ? `<div class="axp-chat-quoted"><strong>${escapeHtml(message.replyTo.senderName || t('support'))}</strong><span>${escapeHtml(message.replyTo.text || (message.replyTo.imageUrl ? 'Foto' : 'Pesan'))}</span></div>` : '';
      return `${separator}<article class="axp-chat-msg ${mine ? 'mine' : ''}" data-message-id="${escapeHtml(message._id || '')}"><strong class="axp-chat-sender">${senderName}</strong>${quoted}${imageUrl ? `<img src="${imageUrl}" alt="${escapeHtml(language() === 'id' ? 'Lampiran gambar' : 'Image attachment')}" loading="lazy">` : ''}${text ? `<div>${text}</div>` : ''}<div class="axp-chat-message-foot"><small title="${escapeHtml(date ? date.toLocaleString() : '')}">${escapeHtml(time)}${mine ? ` <span class="axp-chat-read-ticks ${message.readAt ? 'is-read' : ''}" aria-label="${message.readAt ? 'Dibaca administrator' : 'Terkirim'}">✓✓</span>` : ''}</small><button type="button" class="axp-chat-reply-btn" data-chat-reply-id="${escapeHtml(message._id || '')}" aria-label="Balas pesan ini">↩ Balas</button></div></article>`;
    }).join('');
    body.innerHTML = html || `<p class="axp-chat-welcome">${escapeHtml(t('empty'))}</p>`;
    hasLoaded = true;
    quick.hidden = validMessages.length > 0;
    if (shouldScroll) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
  }
  async function requestJson(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', ...options });
    let data = {};
    try { data = await response.json(); } catch { /* Non-JSON server response. */ }
    if (!response.ok) {
      if (response.status === 401) return { __unauthorized: true };
      throw new Error(data.message || `Permintaan gagal (${response.status})`);
    }
    return data;
  }
  async function loadMessages({ forceScroll = false } = {}) {
    if (isLoading || !isOpen) return;
    isLoading = true;
    try {
      const data = await requestJson('/api/chat');
      if (data.__unauthorized) {
        body.innerHTML = `<p class="axp-chat-welcome">${escapeHtml(t('login'))} <a href="/login" style="color:#2563eb;font-weight:800;text-decoration:underline">${escapeHtml(t('loginLink'))}</a></p>`;
        quick.hidden = true; hasLoaded = true; lastSignature = 'unauthorized'; return;
      }
      const messages = Array.isArray(data.messages) ? data.messages : [];
      window.__axpChatMessages = messages;
      const signature = messages.map((m) => m._id || `${m.createdAt || ''}:${m.senderRole || ''}:${m.text || ''}:${m.imageUrl ? 'img' : ''}`).join('|');
      if (signature !== lastSignature) {
        lastSignature = signature;
        renderMessages(messages, forceScroll);
      }
      showError('');
    } catch (error) {
      if (!hasLoaded) body.innerHTML = `<p class="axp-chat-welcome">${escapeHtml(t('error'))}</p>`;
      showError(error.message || t('error'));
    } finally { isLoading = false; }
  }
  function clearPickedFile() {
    selectedFile = null;
    fileInput.value = '';
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    preview.replaceChildren();
  }
  function clearReplyTarget() {
    replyTarget = null;
    replyBar.hidden = true;
    replyBar.replaceChildren();
  }
  function selectReplyTarget(message) {
    replyTarget = message;
    const title = document.createElement('strong');
    title.textContent = `${language() === 'id' ? 'Membalas' : 'Replying to'} ${message.senderName || (message.senderRole === 'user' ? t('now') : t('support'))}`;
    const excerpt = document.createElement('span');
    excerpt.textContent = message.text || (message.imageUrl ? (language() === 'id' ? 'Foto' : 'Photo') : (language() === 'id' ? 'Pesan' : 'Message'));
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = '×'; cancel.setAttribute('aria-label', language() === 'id' ? 'Batal membalas' : 'Cancel reply');
    cancel.addEventListener('click', clearReplyTarget);
    replyBar.replaceChildren(title, excerpt, cancel);
    replyBar.hidden = false;
    input.focus({ preventScroll: true });
  }
  body.addEventListener('click', (event) => {
    const replyButton = event.target.closest('[data-chat-reply-id]');
    if (replyButton) {
      const message = chatMessages.find(item => String(item._id) === String(replyButton.dataset.chatReplyId));
      if (message) selectReplyTarget(message);
      return;
    }
    const image = event.target.closest('.axp-chat-msg img');
    if (!image) return;
    let viewer = document.getElementById('axp-chat-image-viewer');
    if (!viewer) { viewer=document.createElement('div'); viewer.id='axp-chat-image-viewer'; viewer.innerHTML='<button type="button" aria-label="Tutup gambar">×</button><img alt="Foto diperbesar">'; document.body.appendChild(viewer); viewer.addEventListener('click',e=>{if(e.target===viewer||e.target.tagName==='BUTTON')viewer.classList.remove('open')}); }
    viewer.querySelector('img').src=image.src; viewer.classList.add('open');
  });
  let swipeStart = null;
  const beginReplySwipe = (x, y, target) => {
    const article = target?.closest?.('.axp-chat-msg');
    if (!article || target.closest('button,a,input,textarea')) return;
    swipeStart = { x, y, id: article.dataset.messageId, pointerId: null };
  };
  const endReplySwipe = (x, y) => {
    if (!swipeStart) return;
    const dx = x - swipeStart.x, dy = y - swipeStart.y, id = swipeStart.id;
    swipeStart = null;
    if (dx > 62 && Math.abs(dy) < 76) {
      const message = chatMessages.find(item => String(item._id) === id);
      if (message) selectReplyTarget(message);
    }
  };
  body.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    beginReplySwipe(event.clientX, event.clientY, event.target);
    if (swipeStart) swipeStart.pointerId = event.pointerId;
  }, { passive:true });
  window.addEventListener('pointerup', event => {
    if (swipeStart && swipeStart.pointerId !== null && swipeStart.pointerId !== event.pointerId) return;
    endReplySwipe(event.clientX, event.clientY);
  }, { passive:true });
  window.addEventListener('pointercancel', () => { swipeStart = null; }, { passive:true });
  body.addEventListener('touchstart', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) beginReplySwipe(touch.clientX, touch.clientY, event.target);
  }, { passive:true });
  body.addEventListener('touchend', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) endReplySwipe(touch.clientX, touch.clientY);
  }, { passive:true });
  body.addEventListener('touchcancel', () => { swipeStart = null; }, { passive:true });
  async function sendMessage() {
    if (isSending) return;
    const messageText = input.value.trim();
    if (!messageText && !selectedFile) return;
    if (selectedFile && (selectedFile.size > 4 * 1024 * 1024 || !['image/png','image/jpeg','image/webp'].includes(selectedFile.type))) {
      showError(t('imageError')); return;
    }
    const formData = new FormData();
    formData.append('text', messageText);
    if (replyTarget?._id) formData.append('replyTo', replyTarget._id);
    if (selectedFile) formData.append('image', selectedFile);
    isSending = true; sendButton.disabled = true; showError('');
    try {
      const data = await requestJson('/api/chat/messages', { method: 'POST', body: formData });
      if (data.__unauthorized) {
        showError(t('login'));
        return;
      }
      input.value = '';
      clearPickedFile();
      clearReplyTarget();
      lastSignature = null;
      await loadMessages({ forceScroll: true });
      input.focus({ preventScroll: true });
    } catch (error) {
      showError(error.message || t('error'));
    } finally { isSending = false; sendButton.disabled = false; }
  }
  function syncChatOverlayState() {
    const anyOpen = Boolean(document.querySelector('#axpChatPanel.open, #axpGlobalChatPanel.open'));
    document.documentElement.classList.toggle('axp-chat-overlay-open', anyOpen);
  }
  function setOpen(open) {
    const nextOpen = Boolean(open);
    if (nextOpen) window.dispatchEvent(new CustomEvent('axp:close-other-chat', { detail: 'support' }));
    isOpen = nextOpen;
    panel.classList.toggle('open', isOpen);
    panel.setAttribute('aria-hidden', String(!isOpen));
    toggle.setAttribute('aria-expanded', String(isOpen));
    syncChatOverlayState();
    if (isOpen) {
      loadMessages({ forceScroll: true });
      requestAnimationFrame(() => {
        syncChatViewport();
        input.focus({ preventScroll: true });
      });
    }
  }
  window.addEventListener('axp:close-other-chat', (event) => {
    if (event.detail !== 'support' && isOpen) setOpen(false);
  });
  toggle.addEventListener('click', () => setOpen(!isOpen));
  root.querySelector('#axpChatClose').addEventListener('click', () => setOpen(false));
  form.addEventListener('submit', (event) => { event.preventDefault(); sendMessage(); });
  fileInput.addEventListener('change', () => {
    const candidate = fileInput.files?.[0] || null;
    if (!candidate) { clearPickedFile(); return; }
    if (candidate.size > 4 * 1024 * 1024 || !['image/png','image/jpeg','image/webp'].includes(candidate.type)) {
      clearPickedFile(); showError(t('imageError')); return;
    }
    clearPickedFile(); selectedFile = candidate; previewUrl = URL.createObjectURL(candidate);
    const image = document.createElement('img'); image.src = previewUrl; image.alt = t('attach');
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', language() === 'id' ? 'Hapus lampiran' : 'Remove attachment');
    remove.addEventListener('click', clearPickedFile);
    preview.append(image, remove); showError('');
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && isOpen) setOpen(false); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && isOpen) loadMessages(); });
  window.addEventListener('axp:language-change', applyLocale);
  window.addEventListener('storage', (event) => {
    if (event.key === 'axp-language' && event.newValue) applyLocale();
  });
  window.setInterval(() => { if (isOpen && !document.hidden) loadMessages(); }, 5000);
  const visualViewport = window.visualViewport;
  let stableViewportHeight = Math.max(window.innerHeight, visualViewport?.height || 0);
  function syncChatViewport() {
    const height = Math.max(220, visualViewport?.height || window.innerHeight);
    const top = Math.max(0, visualViewport?.offsetTop || 0);
    const editableFocused = Boolean(document.activeElement?.matches?.('input, textarea, select, [contenteditable="true"]'));
    if (!editableFocused) stableViewportHeight = Math.max(window.innerHeight, top + height);
    const keyboardInset = Math.max(0, Math.max(window.innerHeight, stableViewportHeight) - (top + height));
    root.style.setProperty('--axp-chat-vv-height', `${height}px`);
    root.style.setProperty('--axp-chat-vv-top', `${top}px`);
    root.style.setProperty('--axp-chat-keyboard-inset', `${keyboardInset}px`);
    if (!isOpen) return;

    const rect = toggle.getBoundingClientRect();
    const right = Math.max(10, window.innerWidth - rect.right);
    root.style.setProperty('--axp-chat-panel-right', `${right}px`);
    if (keyboardInset > 120) {
      root.style.setProperty('--axp-chat-panel-top', `${top + 8}px`);
      root.style.setProperty('--axp-chat-panel-bottom', `${keyboardInset + 8}px`);
      root.style.setProperty('--axp-chat-panel-height', 'auto');
      root.style.setProperty('--axp-chat-panel-max-height', 'none');
    } else {
      const bottom = Math.max(12, window.innerHeight - rect.top + 12);
      const available = Math.max(190, height - 16);
      root.style.setProperty('--axp-chat-panel-top', 'auto');
      root.style.setProperty('--axp-chat-panel-bottom', `${bottom}px`);
      root.style.setProperty('--axp-chat-panel-height', `min(640px, ${available}px)`);
      root.style.setProperty('--axp-chat-panel-max-height', `${available}px`);
    }
  }
  syncChatViewport();
  visualViewport?.addEventListener('resize', syncChatViewport);
  visualViewport?.addEventListener('scroll', syncChatViewport);
  window.addEventListener('resize', syncChatViewport);
  input.addEventListener('focus', () => requestAnimationFrame(syncChatViewport));
  input.addEventListener('blur', () => requestAnimationFrame(syncChatViewport));
  applyLocale();
})();
