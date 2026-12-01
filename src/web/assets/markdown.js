/* self-artifact: Markdown from a page snapshot, for the viewer's Export menu (export.js).
 * A snapshot is the tree the link script in each artifact page sends back
 * (src/server/linkshim.client.js): a node is a text string or [tag, attrs, children].
 * Everything here is a pure function of that tree, except treeFromNode, which builds the same
 * tree from parsed page source when the page itself can't answer. test/markdown.test.js loads
 * this file in a vm context. */
(function (root) {
  'use strict';

  const BR = String.fromCharCode(0xe000); // a hard line break while inline text is put together
  const MAX_DEPTH = 300;
  const MAX_COLUMNS = 200;

  const words = (s) => new Set(s.split(' '));
  const BLOCK = words('address article aside blockquote body caption center dd details dialog div dl dt fieldset ' +
    'figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html legend li main menu nav ol p pre search ' +
    'section summary table tbody td tfoot th thead tr ul');
  const SKIP = words('script style noscript template head title meta link base svg canvas object embed button ' +
    'select textarea datalist option slot annotation annotation-xml');
  const CODE = words('code kbd samp tt');
  const STRONG = words('strong b');
  const EM = words('em i cite dfn var');
  const DEL = words('del s strike');
  // A nested list can follow its item's text directly, without a blank line, only if it is a
  // bullet list or a numbered list starting at 1 (otherwise CommonMark reads it as more text).
  const HUG_RE = /^(?:[-*+]|1[.)])(?: |$)/;
  const WORD_RE = /[\p{L}\p{N}]/u;

  const isEl = (n) => Array.isArray(n) && typeof n[0] === 'string';
  const tagOf = (n) => n[0].toLowerCase();
  const attrsOf = (n) => (n[1] && typeof n[1] === 'object' ? n[1] : {});
  const kidsOf = (n) => (Array.isArray(n[2]) ? n[2] : []);
  function attr(n, name) {
    const v = attrsOf(n)[name];
    return v === undefined || v === null ? null : String(v);
  }
  const isGap = (ch) => ch === BR || /\s/.test(ch);

  /** [leading space, core, trailing space], where line breaks count as space. */
  function splitEdges(s) {
    let a = 0;
    let b = s.length;
    while (a < b && isGap(s[a])) a++;
    while (b > a && isGap(s[b - 1])) b--;
    return [s.slice(0, a), s.slice(a, b), s.slice(b)];
  }

  function textOf(n, depth = 0) {
    if (typeof n === 'string') return n;
    if (!isEl(n) || depth > MAX_DEPTH) return '';
    const t = tagOf(n);
    if (t === 'br') return '\n';
    if (SKIP.has(t)) return '';
    if (t === 'math' && attr(n, 'tex') !== null) return attr(n, 'tex');
    let s = '';
    for (const k of kidsOf(n)) s += textOf(k, depth + 1);
    return s;
  }

  function hasTag(n, tag, depth = 0) {
    if (!isEl(n) || depth > MAX_DEPTH) return false;
    if (tagOf(n) === tag) return true;
    return kidsOf(n).some((k) => hasTag(k, tag, depth + 1));
  }

  // ------------------------------------------------------------ escaping

  /** Text as Markdown: characters that would start syntax are backslash-escaped. */
  function escapeText(s) {
    const out = s.replace(/[\\`*[\]~]/g, '\\$&')
      .replace(/<(?=[A-Za-z/!?])/g, '\\<')
      .replace(/&(?=#?[A-Za-z0-9]+;)/g, '\\&');
    // An underscore between two letters (snake_case) can't start emphasis, so leave it readable.
    return out.replace(/_/g, (u, i) => (WORD_RE.test(out[i - 1] || '') && WORD_RE.test(out[i + 1] || '') ? u : '\\_'));
  }

  /** A paragraph line that would read as a heading, quote, list item or rule. */
  function escapeLineStart(line) {
    if (/^[#>]/.test(line)) return `\\${line}`;
    if (/^[-+](\s|$)/.test(line) || /^[-=][-=\s]*$/.test(line)) return `\\${line}`;
    return line.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
  }

  /** Link and image destinations: percent-encode what would end or break them. */
  const dest = (url) => url.replace(/[()\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  const titlePart = (t) => (t && t.trim() ? ` "${t.replace(/\s+/g, ' ').trim().replace(/["\\]/g, '\\$&')}"` : '');

  /**
   * Where a link or image points, as written in the Markdown, or null to drop it. Files of the
   * artifact itself become relative paths (their URLs carry a temporary capability), links to a
   * spot on the same page are dropped, and only web, mail and phone links are kept.
   */
  function mapUrl(raw, opts, isLink) {
    const s = raw === null ? '' : raw.trim();
    if (!s) return null;
    let u;
    try {
      u = opts.base ? new URL(s, opts.base) : new URL(s);
    } catch (_) {
      return null;
    }
    if (!/^(https?|mailto|tel|ftp):$/.test(u.protocol)) return null;
    if (isLink && opts.page && u.href.includes('#') && u.href.replace(/#.*$/, '') === opts.page) return null;
    if (opts.prefix && u.href.startsWith(opts.prefix)) return u.href.slice(opts.prefix.length) || './';
    return u.href;
  }

  // -------------------------------------------------------------- inline

  /** Inline content → Markdown with BR marks for hard breaks; whitespace collapses like HTML's. */
  function inline(nodes, ctx) {
    let out = '';
    for (const n of nodes) {
      const piece = inlineNode(n, ctx);
      if (!piece) continue;
      out = out.endsWith(' ') && piece.startsWith(' ') ? out + piece.slice(1) : out + piece;
    }
    return out;
  }

  function text(s, ctx) {
    if (ctx.ws) return s.replace(/\r\n?/g, '\n').split('\n').map((l) => escapeText(l.replace(/[ \t\f]+/g, ' '))).join(BR);
    return escapeText(s.replace(/[ \t\n\r\f]+/g, ' '));
  }

  function inlineNode(n, ctx) {
    if (typeof n === 'string') return text(n, ctx);
    if (!isEl(n) || ctx.depth > MAX_DEPTH) return '';
    const t = tagOf(n);
    if (SKIP.has(t)) return '';
    const kids = kidsOf(n);
    const c = { ...ctx, depth: ctx.depth + 1, ws: ctx.ws || attr(n, 'ws') !== null };
    if (t === 'br') return BR;
    if (t === 'wbr') return '';
    if (t === 'img') return image(n, c);
    if (t === 'a') return link(n, c);
    if (t === 'input') return attr(n, 'type') === 'checkbox' ? (isChecked(n) ? '[x] ' : '[ ] ') : '';
    if (t === 'math') {
      const tex = attr(n, 'tex');
      return tex !== null && tex.trim() ? `$${tex.trim()}$` : text(textOf(n), c);
    }
    if (t === 'iframe' || t === 'video' || t === 'audio') {
      const src = mapUrl(attr(n, 'src'), c.opts, false);
      if (!src) return '';
      const label = attr(n, 'title') || { iframe: 'Embedded page', video: 'Video', audio: 'Audio' }[t];
      return `[${escapeText(label.replace(/\s+/g, ' ').trim())}](${dest(src)})`;
    }
    if (t === 'q') return `“${inline(kids, c)}”`;
    if (STRONG.has(t)) return wrap('**', 'strong', kids, c);
    if (EM.has(t)) return wrap('*', 'em', kids, c);
    if (DEL.has(t)) return wrap('~~', 'del', kids, c);
    if (CODE.has(t) || t === 'pre') return codeSpan(textOf(n));
    if (BLOCK.has(t)) {
      // A block inside inline-only content (a table cell, a link around a card): keep its text,
      // separated by line breaks in cells and by spaces elsewhere.
      if (t === 'hr') return c.cell ? BR : ' ';
      const sep = c.cell ? BR : ' ';
      return sep + (t === 'li' && c.cell ? '• ' : '') + inline(kids, c) + sep;
    }
    return inline(kids, c);
  }

  const isChecked = (n) => attrsOf(n).checked === true || attrsOf(n).checked === 'true' || attrsOf(n).checked === '';

  function wrap(marker, flag, kids, ctx) {
    if (ctx[flag]) return inline(kids, ctx);
    const [lead, core, trail] = splitEdges(inline(kids, { ...ctx, [flag]: true }));
    return core ? lead + marker + core + marker + trail : lead + trail;
  }

  function codeSpan(s) {
    const code = s.replace(/\r\n?|\n/g, ' ');
    if (!code) return '';
    if (!code.trim()) return ' ';
    let longest = 0;
    for (const run of code.match(/`+/g) || []) longest = Math.max(longest, run.length);
    const fence = '`'.repeat(longest + 1);
    const pad = /^`|`$/.test(code) || (code.startsWith(' ') && code.endsWith(' ')) ? ' ' : '';
    return fence + pad + code + pad + fence;
  }

  function link(n, ctx) {
    const kids = kidsOf(n);
    if (ctx.link) return inline(kids, ctx);
    const [lead, core, trail] = splitEdges(inline(kids, { ...ctx, link: true }));
    if (!core) return lead + trail; // nothing to click on, e.g. an icon-only link
    const href = mapUrl(attr(n, 'href'), ctx.opts, true);
    if (!href) return lead + core + trail;
    const plain = textOf(n).trim();
    const auto = plain && (plain === href || `mailto:${plain}` === href) && /^(https?:|mailto:)/.test(href) &&
      !/[\s<>]/.test(href);
    if (auto) return `${lead}<${plain}>${trail}`;
    return `${lead}[${core}](${dest(href)}${titlePart(attr(n, 'title'))})${trail}`;
  }

  function image(n, ctx) {
    const alt = (attr(n, 'alt') || '').replace(/\s+/g, ' ').trim();
    const src = mapUrl(attr(n, 'src'), ctx.opts, false);
    if (!src) return alt ? escapeText(alt) : ''; // data: and blob: images: keep only the words
    return `![${alt.replace(/[\\[\]]/g, '\\$&')}](${dest(src)}${titlePart(attr(n, 'title'))})`;
  }

  const BR_RUN = new RegExp(`[ \\t]*${BR}(?:[ \\t]*${BR})*[ \\t]*`, 'g');
  const EDGES = new RegExp(`^[\\s${BR}]+|[\\s${BR}]+$`, 'g');

  /** Trim, and turn BR marks into Markdown: a line break, a blank line for two or more, <br> in cells. */
  function finish(s, cell) {
    return s.replace(EDGES, '').replace(BR_RUN, (m) => {
      if (cell) return '<br>';
      return m.split(BR).length > 2 ? '\n\n' : '  \n';
    });
  }

  // --------------------------------------------------------------- blocks

  const blockCache = new WeakMap();
  function hasBlock(n, depth = 0) {
    if (!isEl(n) || depth > MAX_DEPTH) return false;
    if (blockCache.has(n)) return blockCache.get(n);
    const r = kidsOf(n).some((k) => isEl(k) && !SKIP.has(tagOf(k)) && (BLOCK.has(tagOf(k)) || hasBlock(k, depth + 1)));
    blockCache.set(n, r);
    return r;
  }

  function isBlock(n) {
    if (!isEl(n)) return false;
    const t = tagOf(n);
    if (SKIP.has(t)) return false;
    if (t === 'math') return attr(n, 'display') === 'block';
    return BLOCK.has(t) || hasBlock(n); // e.g. a <span> or <a> wrapped around <div>s
  }

  /** Block content → an array of Markdown blocks (joined by blank lines). */
  function blocks(nodes, ctx) {
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length) out.push(paragraph(run, ctx));
      run = [];
    };
    for (const n of nodes) {
      if (!isBlock(n)) {
        run.push(n);
        continue;
      }
      flush();
      out.push(...block(n, ctx));
    }
    flush();
    return out.filter(Boolean);
  }

  function paragraph(nodes, ctx) {
    return finish(inline(nodes, ctx), false).split('\n').map(escapeLineStart).join('\n');
  }

  function block(n, ctx) {
    const t = tagOf(n);
    const c = { ...ctx, depth: ctx.depth + 1, ws: ctx.ws || attr(n, 'ws') !== null };
    if (c.depth > MAX_DEPTH) return [];
    const kids = kidsOf(n);
    switch (t) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const s = finish(inline(kids, c).split(BR).join(' '), false).replace(/(^|\s)(#+)$/, '$1\\$2');
        return s ? [`${'#'.repeat(Number(t[1]))} ${s}`] : [];
      }
      case 'p': return [paragraph(kids, c)];
      case 'hr': return ['---'];
      case 'pre': return [codeBlock(n)];
      case 'blockquote': {
        const inner = blocks(kids, c);
        return inner.length ? [inner.join('\n\n').split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')] : [];
      }
      case 'ul': case 'ol': case 'menu': return [list(n, c)];
      case 'li': return [list(['ul', {}, [n]], c)];
      case 'table': return table(n, c);
      case 'dt': case 'summary': case 'caption': case 'legend': return [paragraph([['strong', {}, kids]], c)];
      case 'figcaption': return [paragraph([['em', {}, kids]], c)];
      case 'a': return [paragraph([n], c)];
      case 'math': {
        const tex = attr(n, 'tex');
        return tex !== null && tex.trim() ? [`$$\n${tex.trim()}\n$$`] : [paragraph([textOf(n)], c)];
      }
      default: return blocks(kids, c);
    }
  }

  function codeBlock(n) {
    const code = textOf(n).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    let longest = 2;
    for (const run of code.match(/`+/g) || []) longest = Math.max(longest, run.length);
    const fence = '`'.repeat(longest + 1);
    return `${fence}${langOf(n)}\n${code}\n${fence}`;
  }

  function langOf(n) {
    const classes = [attr(n, 'class') || ''];
    const code = kidsOf(n).find((k) => isEl(k) && tagOf(k) === 'code');
    if (code) classes.push(attr(code, 'class') || '');
    for (const cls of classes) {
      const m = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(cls);
      if (m) return m[1];
    }
    return '';
  }

  function list(n, ctx) {
    const ordered = tagOf(n) === 'ol';
    let start = parseInt(attr(n, 'start') || '1', 10);
    if (!Number.isFinite(start) || start < 0 || start > 999999999) start = 1;
    const items = [];
    for (const k of kidsOf(n)) {
      if (typeof k === 'string') {
        if (k.trim()) items.push({ kids: [k], ws: false });
        continue;
      }
      if (!isEl(k) || SKIP.has(tagOf(k))) continue;
      const t = tagOf(k);
      if ((t === 'ul' || t === 'ol') && items.length) {
        items[items.length - 1].kids.push(k); // a list right inside a list belongs to the item before it
        continue;
      }
      items.push(t === 'li' ? { kids: kidsOf(k).slice(), ws: attr(k, 'ws') !== null } : { kids: [k], ws: false });
    }
    let loose = false;
    const out = items.map((item, i) => {
      const parts = blocks(item.kids, { ...ctx, ws: ctx.ws || item.ws });
      let body = '';
      parts.forEach((b, j) => {
        if (j === 0) body = b;
        else if (HUG_RE.test(b)) body += `\n${b}`; // a nested list hugs the text above it
        else {
          body += `\n\n${b}`;
          loose = true;
        }
      });
      const marker = ordered ? `${start + i}. ` : '- ';
      const pad = ' '.repeat(marker.length);
      return body.split('\n').map((l, j) => (j === 0 ? marker + l : l ? pad + l : '')).join('\n').replace(/ +$/, '');
    });
    return out.join(loose ? '\n\n' : '\n');
  }

  function table(n, ctx) {
    const rows = [];
    let caption = null;
    (function collect(node, depth) {
      for (const k of kidsOf(node)) {
        if (!isEl(k)) continue;
        const t = tagOf(k);
        if (t === 'tr') rows.push(k);
        else if ((t === 'thead' || t === 'tbody' || t === 'tfoot') && depth === 0) collect(k, 1);
        else if (t === 'caption' && !caption && depth === 0) caption = k;
      }
    })(n, 0);

    const cellCtx = { ...ctx, cell: true, link: false };
    const clamp = (v, max) => {
      const x = parseInt(v || '1', 10);
      return Number.isFinite(x) && x >= 1 ? Math.min(x, max) : 1;
    };
    const grid = [];
    const carry = []; // rows still covered by a rowspan, per column
    for (const tr of rows) {
      const row = [];
      let col = 0;
      const fillCarried = () => {
        while (carry[col] > 0) {
          carry[col]--;
          row.push('');
          col++;
        }
      };
      for (const cell of kidsOf(tr)) {
        if (!isEl(cell) || (tagOf(cell) !== 'td' && tagOf(cell) !== 'th')) continue;
        fillCarried();
        const span = clamp(attr(cell, 'colspan'), MAX_COLUMNS);
        const down = clamp(attr(cell, 'rowspan'), 10000);
        const s = finish(inline(kidsOf(cell), cellCtx), true).replace(/\n/g, ' ').replace(/\|/g, '\\|');
        for (let i = 0; i < span && col < MAX_COLUMNS; i++, col++) {
          row.push(i === 0 ? s : '');
          if (down > 1) carry[col] = down - 1;
        }
      }
      for (; col < carry.length; col++) {
        if (carry[col] > 0) carry[col]--;
        row.push('');
      }
      if (row.length) grid.push(row);
    }

    const out = [];
    if (caption) {
      const cap = paragraph(kidsOf(caption), ctx);
      if (cap) out.push(cap);
    }
    if (!grid.some((r) => r.some(Boolean))) return out;
    const width = grid.reduce((w, r) => Math.max(w, r.length), 1);
    const line = (r) => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`;
    out.push([line(grid[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...grid.slice(1).map(line)].join('\n'));
    return out;
  }

  // ------------------------------------------------------------------ API

  /**
   * Markdown for a snapshot. options: url (the page's address; links to a spot on it are dropped),
   * base (to resolve relative URLs), prefix (the artifact's content URL prefix: files under it become
   * relative paths) and title (added as a heading when the page has no <h1>).
   */
  function toMarkdown(tree, options) {
    const o = options || {};
    const base = typeof o.base === 'string' && o.base ? o.base : null;
    const url = typeof o.url === 'string' && o.url ? o.url : base;
    const opts = {
      base,
      page: url ? url.replace(/#.*$/, '') : null,
      prefix: typeof o.prefix === 'string' && o.prefix ? o.prefix : null,
    };
    const nodes = isEl(tree) ? [tree] : typeof tree === 'string' ? [tree] : [];
    const out = blocks(nodes, { depth: 0, opts }).map((b) => b.replace(/\s+$/, '')).filter(Boolean);
    const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim() : '';
    if (title && !nodes.some((n) => hasTag(n, 'h1'))) out.unshift(`# ${escapeText(title).replace(/(^|\s)(#+)$/, '$1\\$2')}`);
    return out.length ? `${out.join('\n\n')}\n` : '';
  }

  /**
   * The snapshot tree for a DOM node from parsed page source (DOMParser). Without layout there is
   * no computed style, so only the hidden attribute and inline display:none / visibility:hidden
   * count as hidden.
   */
  function treeFromNode(node, depth = 0, pre = false) {
    if (!node) return null;
    if (node.nodeType === 3) return pre || /\S/.test(node.nodeValue) ? node.nodeValue : ' ';
    if (node.nodeType !== 1 || depth > MAX_DEPTH) return null;
    const tag = node.localName;
    if (SKIP.has(tag) || node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return null;
    const style = (node.getAttribute('style') || '').toLowerCase().replace(/\s+/g, '');
    if (/(^|;)(display:none|visibility:hidden)/.test(style)) return null;
    const a = {};
    for (const name of ['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'start', 'class']) {
      const v = node.getAttribute(name);
      if (v !== null) a[name] = v;
    }
    if (tag === 'input') {
      a.type = (node.getAttribute('type') || 'text').toLowerCase();
      a.checked = node.hasAttribute('checked');
    }
    if (tag === 'math') {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]');
      return ['math', { tex: tex ? tex.textContent : null, display: node.getAttribute('display') }, tex ? [] : [node.textContent]];
    }
    const kids = [];
    for (let c = node.firstChild; c; c = c.nextSibling) {
      const k = treeFromNode(c, depth + 1, pre || tag === 'pre');
      if (k !== null) kids.push(k);
    }
    return [tag, a, kids];
  }

  root.SAMarkdown = { toMarkdown, treeFromNode };
})(typeof window !== 'undefined' ? window : globalThis);
