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
})();
