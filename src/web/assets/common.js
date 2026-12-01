/* self-artifact: shared client helpers (window.SA). Load after icons.js, before page scripts. */
(function () {
  'use strict';

  const SA = (window.SA = window.SA || {});

  // ---------------------------------------------------------------- API

  class ApiError extends Error {
    constructor(status, code, message) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code || '';
    }
  }
  SA.ApiError = ApiError;

  const STATUS_TEXT = {
    400: 'The server rejected that request.',
    403: 'The request was blocked by the server.',
    404: 'Not found. It may have been deleted.',
    409: 'It was changed somewhere else. Reload and try again.',
    413: 'That is too large.',
    429: 'Too many requests. Try again in a few minutes.',
  };

  SA.loginUrl = function () {
    return '/login?next=' + encodeURIComponent(location.pathname + location.search);
  };

  // fetch wrapper: same-origin cookie + CSRF header; 401 sends the user to /login.
  // Resolves to the parsed JSON body (null for 204); rejects with ApiError.
  SA.api = async function (method, url, body, options) {
    const init = {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-SA-CSRF': '1' },
      cache: 'no-store',
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (options && options.signal) init.signal = options.signal;
    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new ApiError(0, 'network', "Can't reach the server. Check your connection.");
    }
    if (res.status === 401) {
      location.href = SA.loginUrl();
      throw new ApiError(401, 'unauthorized', 'Your session has ended. Sign in again.');
    }
    let payload = null;
    if (res.status !== 204) {
      const text = await res.text().catch(() => '');
      if (text) {
        try { payload = JSON.parse(text); } catch (_) { payload = null; }
      }
    }
    if (!res.ok) {
      const code = payload && typeof payload.error === 'string' ? payload.error : '';
      const message = (payload && typeof payload.message === 'string' && payload.message) ||
        STATUS_TEXT[res.status] ||
        (res.status >= 500 ? 'Something went wrong on the server' : 'Request failed') + ' (HTTP ' + res.status + ').';
      throw new ApiError(res.status, code, message);
    }
    return payload;
  };

  // --------------------------------------------------------------- time

  SA.relTime = function (iso, now) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const sec = Math.floor(((now == null ? Date.now() : now) - t) / 1000);
    if (sec < 45) return 'just now';
    if (sec < 3600) return Math.max(1, Math.floor(sec / 60)) + ' min ago';
    if (sec < 86400) return Math.floor(sec / 3600) + ' h ago';
    if (sec < 7 * 86400) return Math.floor(sec / 86400) + ' d ago';
    const d = new Date(t);
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts);
  };

  SA.exactTime = function (iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    try {
      return new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    } catch (_) {
      return new Date(t).toLocaleString();
    }
  };

  // <time datetime data-rel> elements show relative text with the exact time as tooltip.
  SA.refreshTime = function (el) {
    const iso = el.getAttribute('datetime');
    const rel = SA.relTime(iso);
    if (rel) el.textContent = rel;
    el.title = SA.exactTime(iso);
  };
  SA.refreshTimes = function (root) {
    (root || document).querySelectorAll('time[data-rel]').forEach(SA.refreshTime);
  };
  SA.timeEl = function (iso) {
    const el = document.createElement('time');
    if (iso) el.setAttribute('datetime', iso);
    el.setAttribute('data-rel', '');
    SA.refreshTime(el);
    return el;
  };
  setInterval(() => SA.refreshTimes(), 60 * 1000);

  // ---------------------------------------------------------------- DOM

  // SA.el('a', { class: 'x', href, text, onclick: fn }, [children]) — never parses HTML.
  SA.el = function (tag, props, children) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value == null || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else if (key.slice(0, 2) === 'on') {
          if (typeof value === 'function') el.addEventListener(key.slice(2), value);
        } else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    if (children != null) {
      for (const child of [].concat(children)) {
        if (child == null || child === false) continue;
        el.append(child instanceof Node ? child : document.createTextNode(String(child)));
      }
    }
    return el;
  };

  // UI icons are server-rendered once into <template id="sa-icons"> and cloned here.
  SA.icon = function (name) {
    const tpl = document.getElementById('sa-icons');
    const src = tpl && tpl.content.querySelector('[data-icon="' + name + '"]');
    return src ? src.cloneNode(true) : document.createElement('span');
  };

  SA.plural = function (n, word) {
    return n + ' ' + word + (n === 1 ? '' : 's');
  };

  // Icon tile: emoji for known icon words, else the title's first letter on a tint.
  SA.tile = function (artifact, size) {
    const emoji = SA.iconEmoji(artifact.icon);
    const el = SA.el('span', {
      class: 'tile' + (size ? ' tile-' + size : '') + (emoji ? ' tile-emoji' : ''),
      'aria-hidden': 'true',
    });
    if (emoji) {
      el.textContent = emoji;
    } else {
      el.textContent = SA.initialOf(artifact.title);
      el.setAttribute('data-tint', String(SA.tintIndex(artifact.id || artifact.title)));
    }
    return el;
  };

  // ---------------------------------------------------------- clipboard

  SA.copyText = async function (text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) { /* fall back below */ }
    }
    const active = document.activeElement;
    const ta = SA.el('textarea', { class: 'sa-offscreen', readonly: true, 'aria-hidden': 'true', 'data-sa-temp': '' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    if (active && typeof active.focus === 'function') active.focus({ preventScroll: true });
    return ok;
  };

  // -------------------------------------------------------------- toast

  let toastTimer = 0;
  // kind: 'error' or nothing; ms: how long it stays (default 2.4 s, errors 5 s)
  SA.toast = function (message, kind, ms) {
    let t = document.getElementById('toast');
    if (!t) {
      t = SA.el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(t);
    }
    t.textContent = message;
    t.classList.toggle('toast-error', kind === 'error');
    t.classList.remove('is-visible');
    void t.offsetWidth; // restart the transition
    t.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('is-visible'), ms || (kind === 'error' ? 5000 : 2400));
  };

  // ------------------------------------------------------ popovers/menus

  const openPops = [];

  SA.closePopovers = function (except) {
    for (const p of openPops.slice()) if (p !== except) p.close(false);
  };

  // trigger: <button aria-haspopup>, panel: [hidden] element. Panels with role="menu" get
  // arrow-key navigation over [role="menuitem"]. Esc closes and returns focus to the trigger.
  SA.popover = function (trigger, panel, options) {
    const opts = options || {};
    const isMenu = panel.getAttribute('role') === 'menu';

    const items = () => Array.from(panel.querySelectorAll('[role="menuitem"]'))
      .filter((el) => !el.disabled && el.getClientRects().length > 0);

    const api = {
      panel,
      trigger,
      isOpen: () => !panel.hidden,
      contains: (node) => panel.contains(node) || trigger.contains(node),
      open(focusLast) {
        if (!panel.hidden) return;
        SA.closePopovers(api);
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        openPops.push(api);
        if (opts.onOpen) opts.onOpen();
        let target = opts.initialFocus ? opts.initialFocus() : null;
        if (!target && isMenu) {
          const list = items();
          target = focusLast ? list[list.length - 1] : list[0];
        }
        if (target) target.focus();
      },
      close(restoreFocus) {
        if (panel.hidden) return;
        panel.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        const i = openPops.indexOf(api);
        if (i >= 0) openPops.splice(i, 1);
        if (opts.onClose) opts.onClose();
        if (restoreFocus) trigger.focus();
      },
      toggle() {
        if (panel.hidden) api.open(); else api.close(false);
      },
    };

    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', (e) => {
      e.preventDefault();
      api.toggle();
    });
    trigger.addEventListener('keydown', (e) => {
      if (isMenu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        if (panel.hidden) api.open(e.key === 'ArrowUp');
      }
    });
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        api.close(true);
        return;
      }
      if (!isMenu) return;
      const list = items();
      if (!list.length) return;
      const i = list.indexOf(document.activeElement);
      let next = null;
      if (e.key === 'ArrowDown') next = list[i + 1] || list[0];
      else if (e.key === 'ArrowUp') next = list[i - 1] || list[list.length - 1];
      else if (e.key === 'Home') next = list[0];
      else if (e.key === 'End') next = list[list.length - 1];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    });
    panel.addEventListener('focusout', (e) => {
      const to = e.relatedTarget;
      if (to && !api.contains(to) && !to.hasAttribute('data-sa-temp')) api.close(false);
    });
    if (isMenu) {
      panel.addEventListener('click', (e) => {
        if (e.target.closest('[role="menuitem"]')) api.close(false);
      });
    }
    return api;
  };

  document.addEventListener('pointerdown', (e) => {
    for (const p of openPops.slice()) if (!p.contains(e.target)) p.close(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openPops.length) openPops[openPops.length - 1].close(true);
  });
  // Clicking into the artifact iframe never reaches this document; the window blurs instead.
  window.addEventListener('blur', () => {
    setTimeout(() => {
      const a = document.activeElement;
      if (a && a.tagName === 'IFRAME') SA.closePopovers();
    }, 0);
  });
})();
