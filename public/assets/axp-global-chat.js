(() => {
  'use strict';
  if (window.__AXP_GLOBAL_CHAT_READY || document.getElementById('axpGlobalChatRoot')) return;
  window.__AXP_GLOBAL_CHAT_READY = true;

  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
  const time = value => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('id-ID', { hour:'2-digit', minute:'2-digit', hour12:false, timeZone:'Asia/Jakarta' }).format(date);
  };
  const root = document.createElement('div');
  root.id = 'axpGlobalChatRoot';
  root.innerHTML = `
    <button type="button" id="axpGlobalChatToggle" aria-expanded="false" aria-controls="axpGlobalChatPanel" title="Buka Live Chat Global">
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18M5.2 6.5h13.6M5.2 17.5h13.6"/></svg>
      <span>Global</span>
    </button>
    <section id="axpGlobalChatPanel" aria-label="Live Chat Global" aria-hidden="true">
      <header class="axp-global-head">
        <span class="axp-global-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18M5.2 6.5h13.6M5.2 17.5h13.6"/></svg></span>
        <div><strong>Live Chat Global</strong><small><i></i>Ruang obrolan seluruh pengguna</small></div>
        <button type="button" id="axpGlobalChatClose" aria-label="Tutup chat">×</button>
      </header>
      <div id="axpGlobalChatNotice" class="axp-global-notice" role="status" hidden></div>
      <div id="axpGlobalChatMessages" class="axp-global-messages" role="log" aria-live="polite"><p class="axp-global-empty">Hubungkan akun untuk ikut berbicara dengan pengguna lain.</p></div>
      <div id="axpGlobalChatReplyBar" class="axp-global-reply-bar" hidden></div>
      <form id="axpGlobalChatForm" class="axp-global-compose">
        <input id="axpGlobalChatInput" type="text" maxlength="1200" autocomplete="off" placeholder="Tulis pesan ke semua pengguna…" aria-label="Pesan global" required>
        <button type="submit" aria-label="Kirim pesan global"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg></button>
      </form>
    </section>`;
  document.body.appendChild(root);

  const panel = root.querySelector('#axpGlobalChatPanel');
  const toggle = root.querySelector('#axpGlobalChatToggle');
  const close = root.querySelector('#axpGlobalChatClose');
  const messagesBox = root.querySelector('#axpGlobalChatMessages');
  const form = root.querySelector('#axpGlobalChatForm');
  const input = root.querySelector('#axpGlobalChatInput');
  const notice = root.querySelector('#axpGlobalChatNotice');
  const replyBar = root.querySelector('#axpGlobalChatReplyBar');
  let replyTarget = null;
  let open = false;
  let loading = false;
  let sending = false;
  let signature = '';
  let items = [];

  function setNotice(message) {
    notice.textContent = message || '';
    notice.hidden = !message;
  }
  function scrollBottom() { messagesBox.scrollTop = messagesBox.scrollHeight; }
  function render(list, force = false) {
    const wasNearBottom = messagesBox.scrollHeight - messagesBox.scrollTop - messagesBox.clientHeight < 100;
    const nextSignature = list.map(item => `${item.id}:${item.text}:${item.deletedAt || ''}:${item.replyTo?.messageId || ''}`).join('|');
    items = list;
    if (!force && nextSignature === signature) return;
    signature = nextSignature;
    messagesBox.innerHTML = list.map(item => {
      const mine = item.isOwn === true;
      const admin = item.senderRole === 'admin';
      const deleted = Boolean(item.deletedAt);
      const label = admin ? 'Cs Arulzxd Pay' : (item.senderName || 'Pengguna');
      const quoted = item.replyTo ? `<div class="axp-global-quoted"><strong>${esc(item.replyTo.senderName || 'Pesan')}</strong><span>${esc(item.replyTo.text || 'Pesan')}</span></div>` : '';
      return `<article class="axp-global-message ${admin ? 'is-admin' : ''} ${mine ? 'is-own' : ''} ${deleted ? 'is-deleted' : ''}" data-id="${esc(item.id)}">
        <div class="axp-global-message-head"><strong>${esc(label)}</strong><time>${esc(time(item.createdAt))}</time></div>
        ${quoted}<p>${esc(item.text)}</p>
        <div class="axp-global-message-actions">
          <button class="axp-global-reply-btn" type="button" data-reply-id="${esc(item.id)}" aria-label="Balas pesan ini">↩ Balas</button>
          ${!deleted && item.canDelete ? `<button class="axp-global-delete" type="button" data-delete-id="${esc(item.id)}" aria-label="Hapus pesan">Hapus</button>` : ''}
        </div>
      </article>`;
    }).join('') || '<p class="axp-global-empty">Belum ada pesan. Jadilah yang pertama menyapa komunitas.</p>';
    if (force || wasNearBottom) requestAnimationFrame(scrollBottom);
  }
  function clearReplyTarget() {
    replyTarget = null;
    replyBar.hidden = true;
    replyBar.replaceChildren();
  }
  function selectReplyTarget(message) {
    if (!message || message.deletedAt) return;
    replyTarget = message;
    const title = document.createElement('strong');
    title.textContent = `Membalas ${message.senderName || 'Pengguna'}`;
    const excerpt = document.createElement('span');
    excerpt.textContent = message.text || 'Pesan';
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = '×'; cancel.setAttribute('aria-label', 'Batal membalas');
    cancel.addEventListener('click', clearReplyTarget);
    replyBar.replaceChildren(title, excerpt, cancel);
    replyBar.hidden = false;
    input.focus({ preventScroll:true });
  }
  let swipeStart = null;
  const beginSwipe = (x, y, target) => {
    const article = target?.closest?.('.axp-global-message');
    if (!article || target.closest('button,a,input,textarea')) return;
    swipeStart = { x, y, id: article.dataset.id, pointerId: null };
  };
  const endSwipe = (x, y) => {
    if (!swipeStart) return;
    const dx = x - swipeStart.x, dy = y - swipeStart.y, id = swipeStart.id;
    swipeStart = null;
    if (dx > 58 && Math.abs(dy) < 76) {
      const message = items.find(item => String(item.id) === id);
      if (message) selectReplyTarget(message);
    }
  };
  messagesBox.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    beginSwipe(event.clientX, event.clientY, event.target);
    if (swipeStart) swipeStart.pointerId = event.pointerId;
  }, { passive:true });
  window.addEventListener('pointerup', event => {
    if (swipeStart && swipeStart.pointerId !== null && swipeStart.pointerId !== event.pointerId) return;
    endSwipe(event.clientX, event.clientY);
  }, { passive:true });
  window.addEventListener('pointercancel', () => { swipeStart = null; }, { passive:true });
  messagesBox.addEventListener('touchstart', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) beginSwipe(touch.clientX, touch.clientY, event.target);
  }, { passive:true });
  messagesBox.addEventListener('touchend', event => {
    const touch = event.changedTouches && event.changedTouches[0];
    if (touch) endSwipe(touch.clientX, touch.clientY);
  }, { passive:true });
  messagesBox.addEventListener('touchcancel', () => { swipeStart = null; }, { passive:true });

  async function request(url, options = {}) {
    const response = await fetch(url, { credentials:'same-origin', cache:'no-store', ...options, headers:{ Accept:'application/json', ...(options.headers || {}) } });
    let data = {}; try { data = await response.json(); } catch {}
    if (!response.ok || data.status === false) {
      if (response.status === 401) throw new Error('Login terlebih dahulu untuk menggunakan Live Chat Global.');
      if (response.status === 403) throw new Error(data.message || 'Akun belum disetujui untuk menggunakan chat global.');
      throw new Error(data.message || 'Permintaan chat global gagal.');
    }
    return data;
  }
  async function load(force = false) {
    if (loading || !open) return;
    loading = true;
    try {
      const data = await request('/api/global-chat');
      render(Array.isArray(data.messages) ? data.messages : [], force);
      setNotice('');
    } catch (error) {
      if (!items.length) messagesBox.innerHTML = `<p class="axp-global-empty">${esc(error.message)} <a href="/login">Login</a></p>`;
      setNotice(error.message);
    } finally { loading = false; }
  }
  function syncChatOverlayState() {
    const anyOpen = Boolean(document.querySelector('#axpChatPanel.open, #axpGlobalChatPanel.open'));
    document.documentElement.classList.toggle('axp-chat-overlay-open', anyOpen);
  }
  function setOpen(value) {
    const nextOpen = Boolean(value);
    if (nextOpen) window.dispatchEvent(new CustomEvent('axp:close-other-chat', { detail: 'global' }));
    open = nextOpen;
    panel.classList.toggle('open', open);
    panel.setAttribute('aria-hidden', String(!open));
    toggle.setAttribute('aria-expanded', String(open));
    syncChatOverlayState();
    if (open) {
      load(true);
      requestAnimationFrame(() => {
        syncViewport();
        input.focus({ preventScroll:true });
      });
    }
  }
  window.addEventListener('axp:close-other-chat', (event) => {
    if (event.detail !== 'global' && open) setOpen(false);
  });
  toggle.addEventListener('click', () => setOpen(!open));
  close.addEventListener('click', () => setOpen(false));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || sending) return;
    sending = true;
    form.querySelector('button').disabled = true;
    try {
      await request('/api/global-chat', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ text, replyTo: replyTarget?.id || '' }) });
      input.value = '';
      clearReplyTarget();
      signature = '';
      await load(true);
      input.focus({ preventScroll:true });
    } catch (error) { setNotice(error.message); }
    finally { sending = false; form.querySelector('button').disabled = false; }
  });
  messagesBox.addEventListener('click', async event => {
    const replyButton = event.target.closest('[data-reply-id]');
    if (replyButton) {
      const message = items.find(item => String(item.id) === String(replyButton.dataset.replyId));
      if (message) selectReplyTarget(message);
      return;
    }
    const button = event.target.closest('[data-delete-id]');
    if (!button) return;
    const confirmResult = await (window.Swal?.fire ? window.Swal.fire({
      icon:'warning',title:'Hapus pesan?',text:'Pesan ini akan dihapus dari ruang obrolan global.',
      showCancelButton:true,confirmButtonText:'Hapus pesan',cancelButtonText:'Batal',
      customClass:{popup:'axp-swal-popup',confirmButton:'axp-swal-confirm',cancelButton:'axp-swal-cancel'},buttonsStyling:false
    }) : Promise.resolve({isConfirmed:false}));
    if (!confirmResult.isConfirmed) return;
    button.disabled = true;
    try {
      await request(`/api/global-chat/${encodeURIComponent(button.dataset.deleteId)}`, { method:'DELETE' });
      signature = '';
      await load(true);
      setNotice('Pesan berhasil dihapus.');
    } catch (error) { setNotice(error.message); button.disabled = false; }
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && open) setOpen(false); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && open) { signature = ''; load(); } });
  window.setInterval(() => { if (open && !document.hidden) load(); }, 4000);

  const viewport = window.visualViewport;
  let stableViewportHeight = Math.max(window.innerHeight, viewport?.height || 0);
  function syncViewport() {
    const height = Math.max(220, viewport?.height || window.innerHeight);
    const top = Math.max(0, viewport?.offsetTop || 0);
    const editableFocused = Boolean(document.activeElement?.matches?.('input, textarea, select, [contenteditable="true"]'));
    if (!editableFocused) stableViewportHeight = Math.max(window.innerHeight, top + height);
    const keyboardInset = Math.max(0, Math.max(window.innerHeight, stableViewportHeight) - (top + height));
    root.style.setProperty('--axp-global-vv-height', `${height}px`);
    root.style.setProperty('--axp-global-vv-top', `${top}px`);
    root.style.setProperty('--axp-global-keyboard-inset', `${keyboardInset}px`);
    if (!open) return;

    const rect = toggle.getBoundingClientRect();
    const right = Math.max(10, window.innerWidth - rect.right);
    root.style.setProperty('--axp-global-panel-right', `${right}px`);
    if (keyboardInset > 120) {
      root.style.setProperty('--axp-global-panel-top', `${top + 8}px`);
      root.style.setProperty('--axp-global-panel-bottom', `${keyboardInset + 8}px`);
      root.style.setProperty('--axp-global-panel-height', 'auto');
      root.style.setProperty('--axp-global-panel-max-height', 'none');
    } else {
      const bottom = Math.max(12, window.innerHeight - rect.top + 12);
      const available = Math.max(190, height - 16);
      root.style.setProperty('--axp-global-panel-top', 'auto');
      root.style.setProperty('--axp-global-panel-bottom', `${bottom}px`);
      root.style.setProperty('--axp-global-panel-height', `min(610px, ${available}px)`);
      root.style.setProperty('--axp-global-panel-max-height', `${available}px`);
    }
  }
  syncViewport();
  viewport?.addEventListener('resize', syncViewport);
  viewport?.addEventListener('scroll', syncViewport);
  window.addEventListener('resize', syncViewport);
  input.addEventListener('focus', () => requestAnimationFrame(syncViewport));
  input.addEventListener('blur', () => requestAnimationFrame(syncViewport));
})();
