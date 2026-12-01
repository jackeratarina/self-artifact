/* self-artifact: the viewer's Export menu (owners: in the More menu; link viewers: an Export button).
 * PDF: the artifact frame prints itself, and the print dialog offers "Save as PDF". Markdown: the
 * frame sends a snapshot of what it shows and markdown.js turns it into a .md file. Both go through
 * the link script the server adds to artifact HTML (src/server/linkshim.client.js). The source ZIP
 * (owners only) is a plain download link and needs nothing here. */
(function () {
  'use strict';

  const SA = window.SA;
  const MD = window.SAMarkdown;
  const $ = (id) => document.getElementById(id);

  let data;
  try {
    data = JSON.parse($('sa-data').textContent);
  } catch (_) {
    return;
  }
  const frame = $('artifact-frame');
  if (!data || !frame || !SA || !MD) return;
  const art = data.artifact || {};
  const ver = data.version || {};

  const btn = $('export-btn');
  const menu = $('export-menu');
  if (btn && menu) SA.popover(btn, menu);

  // ------------------------------------------------------- frame messages

  const TYPE = 'self-artifact:export';
  const pending = new Map();
  let seq = 0;

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== frame.contentWindow || !d || typeof d !== 'object' || d.type !== TYPE) return;
    const p = pending.get(d.id);
    if (!p) return;
    if (d.received === true && !('ok' in d)) {
      if (p.acked) return; // only one extension, so a page can't stall the export forever
      p.acked = true;
      clearTimeout(p.timer);
      p.timer = setTimeout(p.expire, p.workMs); // the page is on it
      return;
    }
    clearTimeout(p.timer);
    pending.delete(d.id);
    p.resolve(d);
  });

  /**
   * Ask the frame to do `op`. Resolves with its reply, or null when the frame stays silent for
   * `ms` (no link script there), or acknowledges but has no answer within `workMs`.
   */
  function ask(op, extra, ms, workMs = ms) {
    return new Promise((resolve) => {
      const id = `${Date.now().toString(36)}.${++seq}`;
      const expire = () => {
        pending.delete(id);
        resolve(null);
      };
      const timer = setTimeout(expire, ms);
      pending.set(id, { resolve, timer, expire, workMs });
      try {
        // The frame's origin is opaque (sandboxed), so '*' is the only target that reaches it.
        frame.contentWindow.postMessage(Object.assign({ type: TYPE, op, id }, extra), '*');
      } catch (_) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(null);
      }
    });
  }

  // ------------------------------------------------------------ helpers

  /** The artifact's title, plus the version when it isn't the latest. */
  function docTitle() {
    const title = String(art.title || 'Untitled');
    return ver.version && art.latest && ver.version !== art.latest ? `${title} (v${ver.version})` : title;
  }

  function fileName(ext) {
    const base = docTitle().normalize('NFC')
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, 120)
      .trim();
    return `${base || 'artifact'}.${ext}`;
  }

  function save(text, name, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = SA.el('a', { href: url, download: name, hidden: '' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const contentPrefix = (u) => {
    const m = /^\/c\/[^/]+\/[^/]+\/[^/]+\//.exec(u.pathname);
    return m ? u.origin + m[0] : null;
  };

  /** Markdown from the page's source, for when the page doesn't answer (scripts can't run here). */
  async function markdownFromSource() {
    const src = new URL(frame.getAttribute('src') || '', location.href);
    const unreadable = new Error('Couldn’t read this page to make Markdown.');
    if (src.origin !== location.origin) throw unreadable;
    let res;
    try {
      res = await fetch(src.href, { credentials: 'omit', cache: 'no-store' });
    } catch (_) {
      throw unreadable;
    }
    if (res.status === 403) throw new Error('This page’s link has expired. Reload the page, then export again.');
    if (!res.ok) throw unreadable;
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const body = await res.text();
    if (/^text\/(markdown|plain)/.test(type)) return body;
    if (!/^(text\/html|application\/xhtml\+xml)/.test(type)) throw new Error('Markdown export works for HTML pages only.');
    // DOMParser documents run no scripts and load nothing.
    const doc = new DOMParser().parseFromString(body, 'text/html');
    return MD.toMarkdown(MD.treeFromNode(doc.body || doc.documentElement), {
      url: src.href, base: src.href, prefix: contentPrefix(src), title: art.title,
    });
  }

  // ------------------------------------------------------------ actions

  async function exportPdf() {
    SA.toast('Opening the print dialog. Choose “Save as PDF” as the printer.', null, 5000);
    const started = Date.now();
    const reply = await ask('print', { title: docTitle() }, 2500);
    if (reply && reply.ok) return;
    // No answer in time. If the dialog was already up (some browsers pause the whole tab while it
    // shows), this runs late: that isn't a failure.
    if (Date.now() - started > 6000) return;
    throw new Error('This page can’t be printed from here. Use “Open full page”, then print it and choose “Save as PDF”.');
  }

  async function exportMarkdown() {
    const reply = await ask('snapshot', {}, 1500, 15000);
    let text;
    let note = 'Markdown downloaded';
    if (reply && reply.ok && reply.tree) {
      text = MD.toMarkdown(reply.tree, { url: reply.url, base: reply.base, prefix: reply.prefix, title: art.title });
    } else {
      text = await markdownFromSource();
      note = 'Markdown downloaded. It was made from the page source, so parts drawn by scripts may be missing.';
    }
    if (!text.trim()) throw new Error('This page has no text to export.');
    save(text, fileName('md'), 'text/markdown;charset=utf-8');
    SA.toast(note, null, note.length > 40 ? 6000 : 0);
  }

  let busy = false;
  function bind(id, action) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      try {
        await action();
      } catch (err) {
        SA.toast(err && err.message ? err.message : 'Export failed', 'error');
      } finally {
        busy = false;
      }
    });
  }
  bind('exp-pdf', exportPdf);
  bind('exp-md', exportMarkdown);
})();
