(() => {
  'use strict';
  const digits = value => String(value ?? '').replace(/\D/g, '');
  const grouped = value => digits(value).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const parse = value => Number(digits(value) || 0);
  const formatRp = value => `Rp ${parse(value).toLocaleString('id-ID')}`;
  window.axpParseMoney = parse;
  window.axpFormatMoneyDigits = grouped;
  window.axpFormatMoney = formatRp;
  window.axpSetMoneyInput = (target, value) => {
    const input = typeof target === 'string' ? document.getElementById(target) : target;
    if (!input) return;
    input.value = grouped(value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  function caretAfterDigits(value, count) {
    if (count <= 0) return 0;
    let seen = 0;
    for (let i = 0; i < value.length; i++) {
      if (/\d/.test(value[i])) seen++;
      if (seen >= count) return i + 1;
    }
    return value.length;
  }
  function enhance(input) {
    if (!input || input.dataset.moneyEnhanced === 'true') return;
    input.dataset.moneyEnhanced = 'true';
    input.dataset.moneyMin = input.getAttribute('min') || '';
    input.dataset.moneyMax = input.getAttribute('max') || '';
    input.removeAttribute('min'); input.removeAttribute('max'); input.removeAttribute('step');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('pattern', '[0-9.]*');
    const wrap = document.createElement('span');
    wrap.className = 'axp-money-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const prefix = document.createElement('span');
    prefix.className = 'axp-money-prefix';
    prefix.textContent = 'Rp';
    prefix.setAttribute('aria-hidden', 'true');
    wrap.insertBefore(prefix, input);
    input.classList.add('axp-money-input');
    input.value = grouped(input.value);
    input.addEventListener('input', () => {
      const start = input.selectionStart ?? input.value.length;
      const digitsBefore = digits(input.value.slice(0, start)).length;
      const next = grouped(input.value);
      if (next !== input.value) {
        input.value = next;
        const nextCaret = caretAfterDigits(next, digitsBefore);
        try { input.setSelectionRange(nextCaret, nextCaret); } catch {}
      }
    });
  }
  function init() { document.querySelectorAll('[data-money-input]').forEach(enhance); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
