(() => {
  'use strict';
  if (window.__AXP_SWAL_AURORA_READY) return;
  window.__AXP_SWAL_AURORA_READY = true;

  const defaultClass = {
    popup: 'axp-swal-popup',
    confirmButton: 'axp-swal-confirm',
    cancelButton: 'axp-swal-cancel',
    denyButton: 'axp-swal-deny'
  };

  // Normalize every SweetAlert call so older pages also receive Aurora buttons.
  // Toasts must never paint a page-wide backdrop.
  if (window.Swal && typeof window.Swal.fire === 'function' && !window.Swal.__AXP_AURORA_PATCHED) {
    const nativeFire = window.Swal.fire.bind(window.Swal);
    window.Swal.fire = options => {
      const config = options && typeof options === 'object'
        ? options
        : { title: String(options ?? '') };
      const suppliedClass = config.customClass && typeof config.customClass === 'object'
        ? config.customClass
        : {};
      return nativeFire({
        ...config,
        buttonsStyling: false,
        backdrop: config.toast === true ? false : (config.backdrop ?? 'rgba(111, 132, 220, .18)'),
        customClass: { ...defaultClass, ...suppliedClass }
      });
    };
    window.Swal.__AXP_AURORA_PATCHED = true;
  }

  const fire = options => {
    const config = options && typeof options === 'object'
      ? options
      : { text: String(options ?? '') };
    if (window.Swal && typeof window.Swal.fire === 'function') {
      return window.Swal.fire(config);
    }
    return Promise.resolve({ isConfirmed: false, isDismissed: true });
  };

  window.axpSwalFire = fire;

  // Route legacy alert() calls through the same Aurora notification system.
  window.alert = message => {
    fire({ icon: 'info', title: 'Informasi', text: String(message ?? '') });
  };

  // Replace native constraint-validation bubbles with an Aurora dialog.
  let validationDialogOpen = false;
  document.addEventListener('invalid', event => {
    event.preventDefault();
    if (validationDialogOpen) return;
    validationDialogOpen = true;
    const input = event.target;
    fire({
      icon: 'warning',
      title: 'Periksa kembali isian',
      text: input?.validationMessage || 'Periksa data yang dimasukkan.',
      confirmButtonText: 'Perbaiki'
    }).finally(() => {
      validationDialogOpen = false;
      try { input?.focus({ preventScroll: true }); } catch {}
    });
  }, true);
})();
