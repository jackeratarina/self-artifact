/* self-artifact: gallery — GET /api/artifacts?q=&limit=200, search, sign-out. */
(function () {
  'use strict';

  const SA = window.SA;
  const $ = (id) => document.getElementById(id);

  const root = $('gallery');
  const grid = $('grid');
  const search = $('search');
  const countEl = $('count');
  const states = {
    loading: $('state-loading'),
    error: $('state-error'),
    empty: $('state-empty'),
    nomatch: $('state-nomatch'),
    grid,
  };

  let controller = null;
  let debounce = 0;
  let currentQuery = '';

  function show(name) {
    for (const key of Object.keys(states)) states[key].hidden = key !== name;
  }

  function sep() {
    return SA.el('span', { class: 'sep', 'aria-hidden': 'true', text: '·' });
  }

  function card(a) {
    const shared = a.visibility === 'link';
    const passcode = shared && a.hasPasscode === true;
    const title = a.title || 'Untitled';
    const href = '/a/' + encodeURIComponent(a.id);
    const vis = SA.el('span', {
      class: 'vis' + (shared ? ' vis-shared' : ''),
      title: passcode ? 'Shared with a passcode' : shared ? 'Anyone with the link can view' : 'Only you can view',
    }, [SA.icon(passcode ? 'key' : shared ? 'globe' : 'lock'), passcode ? 'Passcode' : shared ? 'Shared' : 'Private']);
    const meta = SA.el('div', { class: 'card-meta' },
      [SA.el('span', { text: 'v' + (a.latest || 1) }), sep(), SA.timeEl(a.updatedAt), sep(), vis]);
    const link = SA.el('a', { class: 'card', href }, [
      SA.tile(a),
      SA.el('h2', { class: 'card-title', text: title, title }),
      a.description ? SA.el('p', { class: 'card-desc', text: a.description }) : null,
      meta,
    ]);
    const copy = SA.el('button', {
      type: 'button',
      class: 'icon-btn card-copy',
      title: 'Copy link',
      'aria-label': 'Copy link to ' + title,
    }, [SA.icon('link')]);
    copy.addEventListener('click', async () => {
      const ok = await SA.copyText(a.url || location.origin + href);
      if (!ok) SA.toast("Couldn't copy the link.", 'error');
      else SA.toast(!shared ? 'Link copied. It is private, so only you can open it.'
        : passcode ? 'Link copied. Viewers also need the passcode.' : 'Link copied');
    });
    return SA.el('li', { class: 'card-item' }, [link, copy]);
  }

  function render(data, q) {
    const list = data && Array.isArray(data.artifacts) ? data.artifacts : [];
    const total = data && typeof data.total === 'number' ? data.total : list.length;
    grid.replaceChildren(...list.map(card));
    if (!list.length) {
      countEl.textContent = q ? 'No results' : '';
      if (q) {
        $('state-nomatch-q').textContent = q;
        show('nomatch');
      } else {
        show('empty');
      }
      return;
    }
    let text = q ? SA.plural(total, 'result') : SA.plural(total, 'artifact');
    if (total > list.length) text += ' · showing ' + list.length;
    countEl.textContent = text;
    show('grid');
  }

  async function load(q) {
    if (controller) controller.abort();
    const mine = (controller = new AbortController());
    if (grid.hidden) show('loading');
    root.setAttribute('aria-busy', 'true');
    const url = '/api/artifacts?' + (q ? 'q=' + encodeURIComponent(q) + '&' : '') + 'limit=200';
    try {
      const data = await SA.api('GET', url, undefined, { signal: mine.signal });
      if (mine === controller) render(data, q);
    } catch (err) {
      if (mine !== controller || (err && err.name === 'AbortError') || (err && err.status === 401)) return;
      $('state-error-msg').textContent = (err && err.message) || 'Something went wrong.';
      countEl.textContent = '';
      show('error');
    } finally {
      if (mine === controller) root.removeAttribute('aria-busy');
    }
  }

  function runSearch() {
    clearTimeout(debounce);
    const q = search.value.trim();
    if (q === currentQuery) return;
    currentQuery = q;
    const url = new URL(location.href);
    if (q) url.searchParams.set('q', q);
    else url.searchParams.delete('q');
    history.replaceState(null, '', url.pathname + url.search);
    load(q);
  }

  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(runSearch, 220);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) {
      e.preventDefault();
      search.value = '';
      runSearch();
    }
  });
  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    e.preventDefault();
    search.focus();
    search.select();
  });

  $('retry').addEventListener('click', () => load(currentQuery));
  $('clear-search').addEventListener('click', () => {
    search.value = '';
    runSearch();
    search.focus();
  });

  // Copy buttons in the empty state (commands live in data-copy).
  for (const btn of document.querySelectorAll('button[data-copy]')) {
    const label = btn.textContent;
    let timer = 0;
    btn.addEventListener('click', async () => {
      const ok = await SA.copyText(btn.getAttribute('data-copy'));
      btn.textContent = ok ? 'Copied' : 'Copy failed';
      clearTimeout(timer);
      timer = setTimeout(() => { btn.textContent = label; }, 1600);
    });
  }

  const signOut = $('sign-out');
  signOut.addEventListener('click', async () => {
    signOut.disabled = true;
    try {
      await SA.api('POST', '/api/logout');
      location.href = '/login';
    } catch (err) {
      if (err && err.status === 401) return;
      signOut.disabled = false;
      SA.toast((err && err.message) || "Couldn't sign out.", 'error');
    }
  });

  currentQuery = (new URLSearchParams(location.search).get('q') || '').trim();
  search.value = currentQuery;
  load(currentQuery);
})();
