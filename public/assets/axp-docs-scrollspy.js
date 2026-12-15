(() => {
  'use strict';
  const sideLinks = [...document.querySelectorAll('.side-nav a[href^="#"]')];
  if (!sideLinks.length) return;

  const sections = sideLinks
    .map(link => document.querySelector(link.getAttribute('href')))
    .filter(Boolean);
  if (!sections.length) return;

  const updateActiveNav = () => {
    const scrollPosition = window.scrollY + 130;
    let activeId = sections[0].id;
    for (const section of sections) {
      if (section.offsetTop <= scrollPosition) activeId = section.id;
    }
    sideLinks.forEach(link => {
      link.classList.toggle('is-current', link.getAttribute('href') === `#${activeId}`);
    });
  };

  window.addEventListener('scroll', updateActiveNav, { passive: true });
  window.addEventListener('resize', updateActiveNav, { passive: true });
  updateActiveNav();
})();
