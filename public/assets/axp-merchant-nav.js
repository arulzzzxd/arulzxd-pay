(() => {
  'use strict';
  const links = Array.from(document.querySelectorAll('a[data-merchant-only="true"]'));
  if (!links.length) return;

  const setVisible = (connected) => {
    for (const link of links) {
      if (connected) {
        link.hidden = false;
        link.style.removeProperty('display');
        link.removeAttribute('aria-hidden');
      } else {
        link.hidden = true;
        link.style.setProperty('display', 'none', 'important');
        link.setAttribute('aria-hidden', 'true');
      }
    }
  };
  window.axpSetMerchantNavigation = setVisible;
  window.addEventListener('axp:merchant-status', (event) => {
    if (typeof event.detail?.connected === 'boolean') setVisible(event.detail.connected);
  });

  (async () => {
    try {
      const response = await fetch('/api/merchant/connection-status', {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (response.ok) {
        const data = await response.json();
        if (data?.status === true && typeof data.connected === 'boolean') {
          setVisible(data.connected);
          return;
        }
      }
    } catch {}

    // Fallback prevents hidden merchant navigation if the lightweight endpoint fails.
    try {
      const response = await fetch('/api/dashboard/me', {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) return setVisible(false);
      const data = await response.json();
      setVisible(data?.status === true && data?.user?.gopayMerchant?.isConnected === true);
    } catch {
      setVisible(false);
    }
  })();
})();
