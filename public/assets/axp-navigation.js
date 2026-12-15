(() => {
  'use strict';
  if (window.__AXP_NAV_READY) return;
  window.__AXP_NAV_READY = true;

  // Shared footer year updater retained from the former page-level scripts.
  document.querySelectorAll('.gp-year').forEach(node => {
    node.textContent = String(new Date().getFullYear());
  });

  const normalizePath = value => {
    try { return new URL(value || '/', location.origin).pathname.replace(/\/$/, '') || '/'; }
    catch { return String(value || '/').split(/[?#]/)[0].replace(/\/$/, '') || '/'; }
  };

  const drawer = document.getElementById('axpRightDrawer');
  const navEl = drawer?.querySelector('nav');
  if (!drawer || !navEl) return;

  // One shared drawer controller for every public page.
  const body = document.body;
  const toggle = document.getElementById('axpMenuToggle');
  const closeButton = document.getElementById('axpDrawerClose');
  const scrim = document.getElementById('axpDrawerScrim');

  if (toggle && closeButton && scrim) {
    const setOpen = (open, restoreFocus = true) => {
      body.classList.toggle('axp-sidebar-open', open);
      document.documentElement.classList.toggle('axp-menu-lock', open);
      toggle.setAttribute('aria-expanded', String(open));
      drawer.setAttribute('aria-hidden', String(!open));
      scrim.setAttribute('tabindex', open ? '0' : '-1');
      if (open) closeButton.focus({ preventScroll: true });
      else if (restoreFocus) toggle.focus({ preventScroll: true });
    };

    toggle.addEventListener('click', () => setOpen(true));
    closeButton.addEventListener('click', () => setOpen(false));
    scrim.addEventListener('click', () => setOpen(false));
    drawer.querySelectorAll('a[href]').forEach(link => {
      link.addEventListener('click', () => setOpen(false, false));
    });

    document.addEventListener('keydown', event => {
      if (!body.classList.contains('axp-sidebar-open')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [...drawer.querySelectorAll('a[href]:not([hidden]), button:not([disabled]):not([hidden])')]
        .filter(el => el.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    });

    // Normalize state when restoring a page from browser history.
    setOpen(false, false);
  }

  // The card menu intentionally contains only the six primary destinations.
  const routeOrder = ['/', '/proyek', '/penarikan', '/docs', '/status', '/profile'];
  const allowedRoutes = new Set(routeOrder);
  const routeRank = path => {
    const index = routeOrder.indexOf(path);
    return index < 0 ? routeOrder.length : index;
  };

  navEl.querySelectorAll('.axp-nav-section').forEach(section => section.remove());
  [...navEl.children].forEach(child => { if (child.tagName !== 'A') child.remove(); });

  const seen = new Set();
  [...navEl.querySelectorAll(':scope > a[href]')].forEach(link => {
    const path = normalizePath(link.dataset.route || link.getAttribute('href'));
    if (!allowedRoutes.has(path) || seen.has(path)) link.remove();
    else seen.add(path);
  });

  [...navEl.querySelectorAll(':scope > a[href]')]
    .sort((a, b) => routeRank(normalizePath(a.dataset.route || a.getAttribute('href'))) - routeRank(normalizePath(b.dataset.route || b.getAttribute('href'))))
    .forEach(link => navEl.appendChild(link));

  const currentPath = normalizePath(location.pathname);
  navEl.querySelectorAll('a[href]').forEach(link => {
    const route = normalizePath(link.dataset.route || link.getAttribute('href'));
    const active = route === currentPath || (route === '/' && currentPath === '/index');
    link.classList.toggle('is-active', active);
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  const protectedPaths = new Set(['/proyek', '/qris', '/transactions', '/penarikan']);
  fetch('/api/auth/me', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  })
    .then(response => response.ok ? response.json() : null)
    .then(data => {
      const authenticated = Boolean(data?.authenticated && data?.user);
      const user = data?.user || {};
      if (!authenticated) {
        if (protectedPaths.has(currentPath)) location.replace('/login?returnTo=' + encodeURIComponent(location.pathname));
        return;
      }
      if (user.moderationStatus === 'suspended') {
        if (location.pathname !== '/login') location.replace('/login?error=' + encodeURIComponent(user.suspensionReason || 'Akun ditangguhkan administrator.'));
        return;
      }
      if (user.moderationStatus === 'pending' && protectedPaths.has(currentPath)) location.replace('/profile?review=pending');
    })
    .catch(() => {
    });
})();
