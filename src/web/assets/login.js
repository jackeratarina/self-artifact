/* self-artifact: sign-in form → POST /api/login { secret } → navigate to `next`. */
(function () {
  'use strict';

  const form = document.getElementById('login-form');
  if (!form) return;
  const input = document.getElementById('secret');
  const button = document.getElementById('login-submit');
  const errorBox = document.getElementById('login-error');
  const buttonLabel = button.textContent;

  // Only same-origin local paths: starts with "/", not "//" or "/\"; anything else → "/".
  // Returns an absolute same-origin URL: re-joining the normalized pathname would turn
  // "/..//evil.example/" into the protocol-relative "//evil.example/".
  function safeNext(value) {
    const home = location.origin + '/';
    if (typeof value !== 'string' || value.charAt(0) !== '/') return home;
    if (value.charAt(1) === '/' || value.charAt(1) === '\\') return home;
    if (/[\u0000-\u001f\u007f\\]/.test(value)) return home; // browsers drop tabs/newlines: "/\t/x" → "//x"
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== location.origin || url.pathname.startsWith('//')) return home;
      return url.href;
    } catch (_) {
      return home;
    }
  }

  function nextTarget() {
    const fromForm = form.getAttribute('data-next');
    const fromQuery = new URLSearchParams(location.search).get('next');
    return safeNext(fromForm || fromQuery || '/');
  }

  function showError(message) {
    errorBox.textContent = message || '';
    errorBox.hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function setBusy(busy) {
    button.disabled = busy;
    button.textContent = busy ? 'Signing in…' : buttonLabel;
    if (busy) form.setAttribute('aria-busy', 'true');
    else form.removeAttribute('aria-busy');
  }

  input.addEventListener('input', () => {
    if (!errorBox.hidden) showError('');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const secret = input.value;
    if (!secret) {
      showError('Enter your access token.');
      input.focus();
      return;
    }
    showError('');
    setBusy(true);
    let res = null;
    try {
      res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-SA-CSRF': '1' },
        body: JSON.stringify({ secret }),
      });
    } catch (_) {
      res = null;
    }
    if (res && res.ok) {
      location.replace(nextTarget());
      return;
    }
    setBusy(false);
    if (!res) showError("Can't reach the server. Check your connection and try again.");
    else if (res.status === 401) showError("That token didn't work.");
    else if (res.status === 429) showError('Too many attempts. Try again in a few minutes.');
    else showError('Sign-in failed (HTTP ' + res.status + '). Try again.');
    input.focus();
    input.select();
  });
})();
