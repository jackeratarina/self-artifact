(function () {
  // Added by self-artifact to HTML it serves from /c/. In the viewer the page sits in a sandboxed
  // frame, where a plain link to another site navigates the frame itself, and most sites refuse to
  // be framed. When framed, links that leave this artifact open in a new tab instead.
  if (window.top === window) return;
  var m = location.pathname.match(/^\/c\/[^/]+\/[^/]+\/[^/]+\//);
  var prefix = m ? m[0] : null;
  document.addEventListener('click', function (e) {
    var el = e.target;
    var a = el && el.closest ? el.closest('a[href]') : null;
    if (!a || a.hasAttribute('download')) return;
    var t = (a.getAttribute('target') || '').toLowerCase();
    if (t && t !== '_self' && t !== '_top' && t !== '_parent') return;
    var u;
    try { u = new URL(a.getAttribute('href'), document.baseURI); } catch (_) { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    if (prefix && u.origin === location.origin && u.pathname.indexOf(prefix) === 0) return;
    a.setAttribute('target', '_blank');
    var rel = (a.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
    if (rel.indexOf('noopener') < 0) { rel.push('noopener'); a.setAttribute('rel', rel.join(' ')); }
  }, true);

  // Export, for the viewer's Export menu. The viewer (the parent window, nobody else) can ask the
  // page to print itself (the print dialog offers Save as PDF), or for a snapshot of its content,
  // which the viewer turns into Markdown. Replies go back to the asking window only. A snapshot
  // node is a text string or [tag, attrs, children]. It has what is on screen, plus hidden
  // alternatives to something shown (the other slides of a deck, the other tabs), but not hidden
  // copies of what is shown (a mobile menu) or one-off hidden bits (an error message).
  var MSG = 'self-artifact:export';
  var SKIP = /^(script|style|noscript|template|head|title|meta|link|base|svg|canvas|object|embed|button|select|textarea|datalist|option|slot|annotation|annotation-xml)$/;
  var budget = 0;
  var norm = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  var classes = function (el) { return norm(el.getAttribute('class')).split(' ').filter(Boolean); };

  // Inside an included alternative, the visibility:hidden it passes down doesn't count.
  function hiddenNow(el, cs, inAlt) {
    return cs.display === 'none' || el.getAttribute('aria-hidden') === 'true' ||
      (!inAlt && (cs.visibility === 'hidden' || cs.visibility === 'collapse'));
  }

  // Is this hidden element one of a set (same tag, plus a class or role in common, or both
  // <section> or <article>) whose other members include a shown one, and not a copy of it?
  function isAlternative(item, items) {
    var el = item.el;
    var text = norm(el.textContent);
    if (!text) return false;
    var cls = classes(el);
    var role = el.getAttribute('role');
    var found = false;
    for (var i = 0; i < items.length; i++) {
      var o = items[i].el;
      if (!o || items[i].hidden || o.localName !== el.localName) continue;
      var kin = /^(section|article)$/.test(el.localName) || (role && o.getAttribute('role') === role) ||
        classes(o).some(function (c) { return cls.indexOf(c) >= 0; });
      if (!kin) continue;
      if (norm(o.textContent) === text) return false;
      found = true;
    }
    return found;
  }

  function snap(node, cs, depth, pre, inAlt) {
    if (depth > 200 || --budget < 0) return null;
    var tag = node.localName;
    var a = {};
    var get = function (name) { var v = node.getAttribute(name); if (v !== null) a[name] = v; };
    if (tag === 'math') {
      // KaTeX and others keep the TeX source in an annotation; prefer it over the glyph soup.
      var tex = node.querySelector('annotation[encoding="application/x-tex"]');
      return ['math', { tex: tex ? tex.textContent : null, display: node.getAttribute('display') }, tex ? [] : [node.textContent]];
    }
    if (tag === 'a') { if (node.hasAttribute('href')) a.href = String(node.href); get('title'); }
    else if (tag === 'img') { a.src = node.currentSrc || node.src; get('alt'); get('title'); }
    else if (tag === 'iframe' || tag === 'video' || tag === 'audio') { a.src = node.currentSrc || node.src; get('title'); }
    else if (tag === 'td' || tag === 'th') { get('colspan'); get('rowspan'); }
    else if (tag === 'ol') get('start');
    else if (tag === 'pre' || tag === 'code') get('class');
    else if (tag === 'input') { a.type = String(node.type); a.checked = node.checked === true; }
    // Line breaks that CSS keeps (white-space: pre-line and friends) become Markdown line breaks.
    if (tag !== 'pre' && /^(pre|break-spaces)/.test(cs.whiteSpace)) a.ws = 1;
    var kids = [];
    if (tag === 'iframe' || tag === 'video' || tag === 'audio') return [tag, a, kids];
    var keep = pre || tag === 'pre' || a.ws === 1;
    var items = [];
    for (var c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) items.push({ text: keep || /\S/.test(c.nodeValue) ? c.nodeValue : ' ' });
      else if (c.nodeType === 1 && !SKIP.test(c.localName)) {
        var ccs = window.getComputedStyle(c);
        items.push({ el: c, cs: ccs, hidden: hiddenNow(c, ccs, inAlt) });
      }
    }
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it.el) { kids.push(it.text); continue; }
      var alt = it.hidden && isAlternative(it, items);
      if (it.hidden && !alt) continue;
      var s = snap(it.el, it.cs, depth + 1, keep, inAlt || alt);
      if (s !== null) kids.push(s);
    }
    return [tag, a, kids];
  }

  function print(title) {
    var style = document.createElement('style');
    // Print colors and backgrounds as they look on screen. Our page-number footer also takes the
    // place of Chrome's own footer, which would print this page's address: a temporary content link
    // (browsers without page margin boxes ignore it).
    style.textContent = '@media print{html{-webkit-print-color-adjust:exact;print-color-adjust:exact}}' +
      '@page{@bottom-right{content:counter(page) " / " counter(pages);font:9pt system-ui,sans-serif;color:#777}}';
    var setTitle = typeof title === 'string' && title !== '';
    var oldTitle = document.title;
    var done = false;
    var restore = function () {
      if (done) return;
      done = true;
      window.removeEventListener('afterprint', restore);
      if (style.parentNode) style.parentNode.removeChild(style);
      if (setTitle) document.title = oldTitle;
    };
    (document.head || document.documentElement).appendChild(style);
    // The browser suggests the document title as the PDF's file name.
    if (setTitle) document.title = title.slice(0, 200);
    window.addEventListener('afterprint', restore);
    try { window.print(); } catch (_) { restore(); }
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== window.parent || !d || d.type !== MSG || typeof d.id !== 'string') return;
    var reply = function (msg) {
      msg.type = MSG;
      msg.id = d.id;
      e.source.postMessage(msg, e.origin === 'null' ? '*' : e.origin);
    };
    if (d.op === 'print') {
      // Answer first: while the print dialog is up, some browsers pause the page (and the viewer).
      reply({ ok: true });
      setTimeout(function () { print(d.title); }, 50);
    } else if (d.op === 'snapshot') {
      // Say so at once: a big or still-loading page can take a while, and silence means "no script here".
      reply({ received: true });
      var sent = false;
      var send = function () {
        if (sent) return;
        sent = true;
        var msg = { ok: true, url: location.href, base: document.baseURI, prefix: prefix ? location.origin + prefix : null };
        try {
          budget = 200000;
          var root = document.body || document.documentElement;
          msg.tree = snap(root, window.getComputedStyle(root), 0, false, false);
        } catch (err) {
          msg = { ok: false, error: String(err && err.message || err) };
        }
        reply(msg);
      };
      if (document.readyState === 'complete') send();
      else {
        window.addEventListener('load', send);
        setTimeout(send, 3000);
      }
    }
  });
})();
