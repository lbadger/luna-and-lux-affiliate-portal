(function () {
  'use strict';
  const menu = document.querySelector('[data-menu-toggle]');
  if (menu) menu.addEventListener('click', function () {
    const open = this.getAttribute('aria-expanded') === 'true';
    this.setAttribute('aria-expanded', String(!open));
    document.getElementById('primary-nav').classList.toggle('is-open', !open);
  });
  let toastTimer;
  const toast = (text) => {
    const el = document.getElementById('copy-status');
    if (!el) return;
    el.textContent = text;
    el.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('visible'), 3200);
  };
  document.querySelectorAll('[data-copy-target]').forEach(button => {
    button.addEventListener('click', async function () {
      const target = document.getElementById(this.dataset.copyTarget);
      if (!target) return;
      const text = 'value' in target ? target.value : target.textContent.trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        toast('Copied. Ready to share.');
      } catch (_) {
        if (typeof target.select === 'function') target.select();
        toast('Select and copy the text above.');
      }
    });
  });
  const builder = document.getElementById('campaign-builder');
  if (builder) builder.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!this.reportValidity()) return;
    const code = document.getElementById('campaign-code').value;
    const campaign = document.getElementById('campaign-name').value.trim();
    if (!code || !/^[a-zA-Z0-9_-]{1,80}$/.test(campaign)) return;
    const url = new URL('/r/' + encodeURIComponent(code) + '/', this.dataset.publicUrl || window.location.origin);
    url.searchParams.set('campaign', campaign);
    const output = document.getElementById('generated-link');
    output.value = url.href;
    document.getElementById('generated-link-wrap').hidden = false;
    output.focus();
    toast('Campaign link ready.');
  });
})();
