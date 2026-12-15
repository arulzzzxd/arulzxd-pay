(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
  const parseDate = (value) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? null : date; };
  const dateKey = (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const time = (value) => {
    const date = parseDate(value); if (!date) return '';
    return new Intl.DateTimeFormat('id-ID', { hour:'2-digit', minute:'2-digit', hour12:false, timeZone:'Asia/Jakarta' }).format(date);
  };
  const dayLabel = (date) => {
    const today = new Date(); const yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
    if (dateKey(date) === dateKey(today)) return 'Hari ini';
    if (dateKey(date) === dateKey(yesterday)) return 'Kemarin';
    return new Intl.DateTimeFormat('id-ID', { day:'numeric', month:'short', year:'numeric', timeZone:'Asia/Jakarta' }).format(date);
  };
  async function api(url, options = {}) {
    const response = await fetch(url, { credentials:'same-origin', ...options });
    let data = {}; try { data = await response.json(); } catch { /* API returned no JSON. */ }
    if (!response.ok) throw new Error(data.message || `Permintaan gagal (${response.status})`);
    return data;
  }

  let selected = '';
  let selectedSignature = null;
  let selectedRequest = 0;
  let listLoading = false;
  let sending = false;
  let picked = null;
  let previewUrl = '';
  let replyTarget = null;
  let selectedMessages = [];
  let sessions = [];
  const notice = $('adminNotice');

  function notify(message = '') {
    if (!notice) return;
    notice.textContent = message;
    notice.hidden = !message;
  }
  function validImage(file) {
    return file && ['image/png','image/jpeg','image/webp'].includes(file.type) && file.size <= 4 * 1024 * 1024;
  }
  function clearPicked() {
    picked = null; $('photo').value = '';
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    $('preview').replaceChildren();
  }
  function setActiveUser() {
    document.querySelectorAll('.user[data-id]').forEach((button) => {
      const active = button.dataset.id === selected;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }
  async function loadSessions() {
    if (listLoading) return;
    listLoading = true;
    try {
      const data = await api('/api/admin/chat/sessions');
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
      $('users').innerHTML = sessions.map((session) => `
        <button class="user ${session.userId === selected ? 'active' : ''}" type="button" data-id="${esc(session.userId)}" aria-pressed="${session.userId === selected}">
          <strong>${esc(session.userName || 'Pengguna')}</strong><small>${esc(session.userEmail || '')}</small>
          ${session.unreadAdmin ? `<span class="unread">${Number(session.unreadAdmin)} pesan belum dibaca</span>` : ''}
        </button>`).join('') || '<p class="empty-state">Belum ada percakapan. Pesan baru dari pengguna akan tampil di sini.</p>';
      setActiveUser();
    } catch (error) { notify(error.message || 'Daftar percakapan gagal dimuat.'); }
    finally { listLoading = false; }
  }
  function renderMessages(messages, forceScroll = false) {
    const container = $('messages');
    const shouldScroll = forceScroll || container.scrollHeight - container.scrollTop - container.clientHeight < 90;
    let previousDay = '';
    container.innerHTML = (Array.isArray(messages) ? messages : []).map((message) => {
      const date = parseDate(message.createdAt);
      let separator = '';
      if (date && dateKey(date) !== previousDay) {
        separator = `<div class="day-separator">${esc(dayLabel(date))}</div>`;
        previousDay = dateKey(date);
      }
      const image = /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/=]+$/i.test(String(message.imageUrl || '')) || /^https:\/\//i.test(String(message.imageUrl || '')) ? message.imageUrl : '';
      const own = message.senderRole === 'admin';
      const senderName = esc(message.senderName || (own ? 'Cs Arulzxd Pay' : (sessions.find(item => item.userId === selected)?.userName || 'Pengguna')));
      const quoted = message.replyTo ? `<div class="quoted-message"><strong>${esc(message.replyTo.senderName || 'Pesan')}</strong><span>${esc(message.replyTo.text || (message.replyTo.imageUrl ? 'Foto' : 'Pesan'))}</span></div>` : '';
      return `${separator}<article class="bubble ${own ? 'admin' : ''}" data-message-id="${esc(message._id || '')}"><strong class="sender-name">${senderName}</strong>${quoted}${image ? `<img src="${image}" alt="Lampiran gambar" loading="lazy">` : ''}${message.text ? `<div>${esc(message.text)}</div>` : ''}<div class="message-actions"><small>${esc(time(message.createdAt))}${own ? ` <span class="axp-admin-read-ticks ${message.readAt ? 'is-read' : ''}" aria-label="${message.readAt ? 'Dibaca pengguna' : 'Terkirim'}">✓✓</span>` : ''}</small><button type="button" class="axp-admin-reply-btn" data-admin-reply-id="${esc(message._id || '')}">↩ Balas</button></div></article>`;
    }).join('') || '<p class="empty-state">Belum ada pesan dalam percakapan ini.</p>';
    if (shouldScroll) requestAnimationFrame(() => { container.scrollTop = container.scrollHeight; });
  }
  async function openChat(id, forceScroll = false) {
    if (!id) return;
    selected = id; selectedSignature = null; selectedMessages = []; clearReplyTarget(); setActiveUser();
    const sessionMeta = sessions.find((item) => item.userId === id);
    $('chatTitle').textContent = sessionMeta ? `${sessionMeta.userName} · ${sessionMeta.userEmail}` : 'Memuat percakapan…';
    await refreshSelected(forceScroll);
  }
  async function refreshSelected(forceScroll = false) {
    if (!selected) return;
    const id = selected;
    const requestId = ++selectedRequest;
    try {
      const data = await api('/api/admin/chat/' + encodeURIComponent(id));
      if (id !== selected || requestId !== selectedRequest) return;
      const session = data.session || {};
      $('chatTitle').textContent = `${session.userName || 'Pengguna'} · ${session.userEmail || ''}`;
      const messages = Array.isArray(session.messages) ? session.messages : [];
      selectedMessages = messages;
      const signature = messages.map((message) => message._id || `${message.createdAt}:${message.senderRole}:${message.text}`).join('|');
      if (signature !== selectedSignature) {
        selectedSignature = signature;
        renderMessages(messages, forceScroll);
      }
      notify('');
    } catch (error) { if (id === selected && requestId === selectedRequest) notify(error.message || 'Percakapan gagal dimuat.'); }
    finally { /* Older responses are ignored by requestId. */ }
  }
  function clearReplyTarget() {
    replyTarget = null;
    $('replyContext').hidden = true;
    $('replyContext').replaceChildren();
  }
  function selectReplyTarget(message) {
    replyTarget = message;
    const box = $('replyContext');
    const title = document.createElement('strong');
    title.textContent = `Membalas ${message.senderName || (message.senderRole === 'admin' ? 'Cs Arulzxd Pay' : 'Pengguna')}`;
    const excerpt = document.createElement('span');
    excerpt.textContent = message.text || (message.imageUrl ? 'Foto' : 'Pesan');
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = '×'; cancel.setAttribute('aria-label', 'Batal membalas');
    cancel.addEventListener('click', clearReplyTarget);
    box.replaceChildren(title, excerpt, cancel);
    box.hidden = false;
    $('reply').focus({ preventScroll: true });
  }
  $('messages').addEventListener('click', event => {
    const replyButton = event.target.closest('[data-admin-reply-id]');
    if (replyButton) {
      const message = selectedMessages.find(item => String(item._id) === String(replyButton.dataset.adminReplyId));
      if (message) selectReplyTarget(message);
      return;
    }
    const image=event.target.closest('.bubble img'); if(!image)return;
    let viewer=document.getElementById('axp-admin-image-viewer');
    if(!viewer){viewer=document.createElement('div');viewer.id='axp-admin-image-viewer';viewer.innerHTML='<button type="button" aria-label="Tutup gambar">×</button><img alt="Foto diperbesar">';document.body.appendChild(viewer);viewer.addEventListener('click',e=>{if(e.target===viewer||e.target.tagName==='BUTTON')viewer.classList.remove('open')});}
    viewer.querySelector('img').src=image.src;viewer.classList.add('open');
  });
  // Touchscreen reply: swipe a message to the right. No reply button is rendered.
  let swipeStart = null;
  const startSwipe = (x, y, target) => {
    const article = target?.closest?.('.bubble');
    if (!article || target.closest('button,a,input,textarea')) return;
    swipeStart = { x, y, id: article.dataset.messageId, pointerId: null };
  };
  const finishSwipe = (x, y) => {
    if (!swipeStart) return;
    const dx = x - swipeStart.x, dy = y - swipeStart.y, id = swipeStart.id;
    swipeStart = null;
    if (dx > 58 && Math.abs(dy) < 76) {
      const message = selectedMessages.find(item => String(item._id) === id);
      if (message) selectReplyTarget(message);
    }
  };
  $('messages').addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    startSwipe(e.clientX, e.clientY, e.target);
    if (swipeStart) swipeStart.pointerId = e.pointerId;
  }, { passive:true });
  window.addEventListener('pointerup', e => {
    if (swipeStart && swipeStart.pointerId !== null && swipeStart.pointerId !== e.pointerId) return;
    finishSwipe(e.clientX, e.clientY);
  }, { passive:true });
  window.addEventListener('pointercancel', () => { swipeStart = null; }, { passive:true });
  $('messages').addEventListener('touchstart', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) startSwipe(touch.clientX, touch.clientY, event.target);
  }, { passive:true });
  $('messages').addEventListener('touchend', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) finishSwipe(touch.clientX, touch.clientY);
  }, { passive:true });
  $('messages').addEventListener('touchcancel', () => { swipeStart = null; }, { passive:true });
  async function sendReply() {
    if (sending) return;
    if (!selected) { notify('Pilih percakapan terlebih dahulu.'); return; }
    const text = $('reply').value.trim();
    if (!text && !picked) return;
    if (picked && !validImage(picked)) { notify('Pilih gambar PNG, JPG, atau WEBP maksimal 4 MB.'); return; }
    const form = new FormData(); form.append('text', text); if (replyTarget?._id) form.append('replyTo', replyTarget._id); if (picked) form.append('image', picked);
    sending = true; $('send').disabled = true; notify('Mengirim pesan…');
    try {
      await api('/api/admin/chat/' + encodeURIComponent(selected) + '/messages', { method:'POST', body:form });
      $('reply').value = ''; clearPicked(); clearReplyTarget(); selectedSignature = null;
      await refreshSelected(true); await loadSessions(); notify('');
    } catch (error) { notify(error.message || 'Pesan gagal dikirim.'); }
    finally { sending = false; $('send').disabled = false; }
  }

  $('users').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-id]');
    if (button) openChat(button.dataset.id, true);
  });
  $('photo').addEventListener('change', () => {
    const file = $('photo').files?.[0] || null;
    if (!file) { clearPicked(); return; }
    if (!validImage(file)) { clearPicked(); notify('Pilih gambar PNG, JPG, atau WEBP maksimal 4 MB.'); return; }
    clearPicked(); picked = file; previewUrl = URL.createObjectURL(file);
    const image = document.createElement('img'); image.src = previewUrl; image.alt = 'Pratinjau lampiran';
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label','Hapus lampiran'); remove.addEventListener('click', clearPicked);
    $('preview').append(image, remove); notify('');
  });
  $('send').addEventListener('click', sendReply);
  $('reply').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendReply(); } });
  loadSessions();
  window.setInterval(() => { if (!document.hidden) { loadSessions(); refreshSelected(); } }, 5000);
})();
