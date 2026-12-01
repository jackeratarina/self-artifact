// The link script the server adds to artifact HTML: where it is inserted, and what it does on click.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { injectLinkShim, shimOffset, LINK_SHIM } from '../src/server/linkshim.js';

const inject = (html) => injectLinkShim(Buffer.from(html, 'utf8')).toString('utf8');
const SHIM = LINK_SHIM.toString();

describe('insertion point', () => {
  test('after <head>, else <html>, else the doctype, else the start (after a BOM)', () => {
    assert.equal(inject('<!doctype html><html><head><meta charset="utf-8"></head><body>x'),
      `<!doctype html><html><head>${SHIM}<meta charset="utf-8"></head><body>x`);
    assert.equal(inject('<!DOCTYPE html>\n<HTML lang="vi">\n<HEAD data-x="1">\n<title>t</title>'),
      `<!DOCTYPE html>\n<HTML lang="vi">\n<HEAD data-x="1">${SHIM}\n<title>t</title>`);
    assert.equal(inject('<!doctype html><html lang="en"><body><header>h</header>'),
      `<!doctype html><html lang="en">${SHIM}<body><header>h</header>`, '<header> is not <head>');
    assert.equal(inject('<!doctype html><title>t</title><p>x'), `<!doctype html>${SHIM}<title>t</title><p>x`);
    assert.equal(inject('<p>fragment</p>'), `${SHIM}<p>fragment</p>`);
    assert.equal(inject('\ufeff<p>bom</p>'), `\ufeff${SHIM}<p>bom</p>`);
    assert.equal(inject(''), SHIM);
  });

  test('byte offsets stay right with multi-byte text before the tag', () => {
    const html = '<!-- Tài liệu hệ thống — ghi chú --><!doctype html><html><head><title>Điểm</title>';
    const out = inject(html);
    assert.ok(out.startsWith('<!-- Tài liệu hệ thống — ghi chú --><!doctype html><html><head><script>'));
    assert.ok(out.endsWith('</script><title>Điểm</title>'));
  });

  test('only the first 64 KB are scanned', () => {
    const late = `${'x'.repeat(70 * 1024)}<head>`;
    assert.equal(shimOffset(Buffer.from(late)), 0);
  });
});

const ORIGIN = 'https://artifact.example.com';
const PAGE_PATH = '/c/abc123/2/1999999999.v.sig/docs/index.html';
const PREFIX = `${ORIGIN}/c/abc123/2/1999999999.v.sig/`;

/**
 * A tiny DOM for the snapshot code: el(tag, attrs, children, style) and plain strings for text.
 * Elements get the properties the script reads (href/src resolved, input state, textContent).
 */
function el(tag, attrs = {}, children = [], style = {}) {
  const node = {
    nodeType: 1,
    localName: tag,
    attrs: { ...attrs },
    style,
    childNodes: children.map((c) => (typeof c === 'string' ? { nodeType: 3, nodeValue: c } : c)),
    getAttribute(n) { return Object.hasOwn(this.attrs, n) ? this.attrs[n] : null; },
    hasAttribute(n) { return Object.hasOwn(this.attrs, n); },
    get textContent() { return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join(''); },
    querySelector(sel) {
      const m = /^annotation\[encoding="([^"]+)"\]$/.exec(sel);
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType !== 1) continue;
          if (m && c.localName === 'annotation' && c.attrs.encoding === m[1]) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    },
  };
  node.childNodes.forEach((c, i) => { c.nextSibling = node.childNodes[i + 1] || null; });
  node.firstChild = node.childNodes[0] || null;
  if (tag === 'a' && 'href' in attrs) node.href = new URL(attrs.href, ORIGIN + PAGE_PATH).href;
  if (tag === 'img' || tag === 'iframe') { node.src = new URL(attrs.src, ORIGIN + PAGE_PATH).href; node.currentSrc = ''; }
  if (tag === 'input') { node.type = attrs.type || 'text'; node.checked = 'checked' in attrs; }
  return node;
}

/** Run the served script against a minimal fake browser. */
function setup({ framed = true, pathname = PAGE_PATH, body = el('body'), readyState = 'complete' } = {}) {
  const location = { pathname, origin: ORIGIN, href: ORIGIN + pathname };
  const listeners = {};
  const timers = [];
  let click = null;
  const parent = { posted: [], postMessage(msg, target) { this.posted.push({ msg, target }); } };
  const head = el('head');
  head.appendChild = (n) => { head.childNodes.push(n); n.parentNode = head; };
  head.removeChild = (n) => { head.childNodes.splice(head.childNodes.indexOf(n), 1); n.parentNode = null; };
  const document = {
    baseURI: location.href,
    readyState,
    title: 'Page title',
    body,
    head,
    documentElement: el('html'),
    addEventListener(type, fn, capture) {
      if (type === 'click' && capture === true) click = fn;
    },
    createElement(tag) { return { localName: tag, textContent: '', parentNode: null }; },
  };
  const win = {
    parent,
    printed: [],
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    getComputedStyle: (node) => ({
      display: node.style.display || 'block',
      visibility: node.style.visibility || 'visible',
      whiteSpace: node.style.whiteSpace || 'normal',
    }),
    print() { win.printed.push({ title: document.title, styles: head.childNodes.map((n) => n.textContent) }); },
  };
  win.top = framed ? parent : win;
  const context = vm.createContext({ window: win, location, URL, document, setTimeout: (fn) => timers.push(fn) });
  vm.runInContext(SHIM.replace(/^<script>/, '').replace(/<\/script>$/, ''), context);
  const fire = (type, event) => { for (const fn of listeners[type] || []) fn(event); };
  const runTimers = () => { while (timers.length) timers.shift()(); };
  const message = (data, { source = parent, origin = ORIGIN } = {}) => fire('message', { data, source, origin });
  // Replies as plain objects of this realm (the script's objects come from the vm context).
  parent.replies = () => parent.posted.map((p) => JSON.parse(JSON.stringify(p.msg)));
  return { click, parent, win, document, head, listeners, fire, runTimers, message };
}

/** The click handler (or null when the script didn't install one). */
const load = (opts) => setup(opts).click;

function anchor(attrs) {
  return {
    attrs: { ...attrs },
    getAttribute(n) { return Object.hasOwn(this.attrs, n) ? this.attrs[n] : null; },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    hasAttribute(n) { return Object.hasOwn(this.attrs, n); },
    closest(sel) { return sel === 'a[href]' && Object.hasOwn(this.attrs, 'href') ? this : null; },
  };
}

describe('click behavior', () => {
  const click = (handler, attrs) => {
    const a = anchor(attrs);
    handler({ target: a });
    return a.attrs;
  };

  test('links that leave the artifact open in a new tab with noopener', () => {
    const h = load();
    assert.deepEqual(click(h, { href: 'https://jira.example/browse/X-1' }),
      { href: 'https://jira.example/browse/X-1', target: '_blank', rel: 'noopener' });
    assert.deepEqual(click(h, { href: 'https://gitlab.example/mr/1', rel: 'noreferrer', target: '_top' }),
      { href: 'https://gitlab.example/mr/1', rel: 'noreferrer noopener', target: '_blank' });
    assert.equal(click(h, { href: '/a/otherartifactid0000000' }).target, '_blank', 'the app outside the artifact');
    assert.equal(click(h, { href: '../../../../other/1/x.y.z/index.html' }).target, '_blank', 'climbs out of the prefix');
    assert.equal(click(h, { href: 'https://artifact.example.com/c/abc123/2/1999999999.v.sig/a.html', target: '_self' }).target,
      '_self', 'absolute URL inside the artifact stays in the frame');
  });

  test('links inside the artifact, explicit targets, other schemes and downloads are left alone', () => {
    const h = load();
    for (const attrs of [
      { href: 'about.html' },
      { href: '../index.html' },
      { href: '#section-2' },
      { href: '?tab=2' },
      { href: 'https://x.example', target: '_blank' },
      { href: 'https://x.example', target: 'preview' },
      { href: 'mailto:a@example.com' },
      { href: 'tel:+84000' },
      { href: 'javascript:void(0)' },
      { href: 'https://x.example/file.zip', download: '' },
    ]) {
      assert.deepEqual(click(h, attrs), attrs, JSON.stringify(attrs));
    }
    h({ target: { closest: () => null } }); // not a link
    h({ target: null });
  });

  test('full-page view (not framed): no handler, links behave normally', () => {
    assert.equal(load({ framed: false }), null);
  });
});

describe('export: snapshot for Markdown', () => {
  const ask = (env, extra = {}) => env.message({ type: 'self-artifact:export', op: 'snapshot', id: 'r1', ...extra });

  test('answers the parent only, at its origin, with the page address and content prefix', () => {
    const env = setup({ body: el('body', {}, [el('p', {}, ['Hi'])]) });
    env.message({ type: 'self-artifact:export', op: 'snapshot', id: 'r0' }, { source: {} }); // not the parent
    assert.equal(env.parent.posted.length, 0);
    ask(env);
    assert.equal(env.parent.posted.length, 2);
    assert.ok(env.parent.posted.every((p) => p.target === ORIGIN));
    assert.deepEqual(env.parent.replies()[0], { received: true, type: 'self-artifact:export', id: 'r1' }, 'acknowledged first');
    const { target } = env.parent.posted[1];
    const msg = env.parent.replies()[1];
    assert.equal(target, ORIGIN);
    assert.equal(msg.type, 'self-artifact:export');
    assert.equal(msg.id, 'r1');
    assert.equal(msg.ok, true);
    assert.equal(msg.url, ORIGIN + PAGE_PATH);
    assert.equal(msg.base, ORIGIN + PAGE_PATH);
    assert.equal(msg.prefix, PREFIX);
    assert.deepEqual(msg.tree, ['body', {}, [['p', {}, ['Hi']]]]);
  });

  test('an opaque parent origin gets "*"; malformed requests are ignored', () => {
    const env = setup();
    for (const data of [null, 'x', { type: 'other', op: 'snapshot', id: 'a' }, { type: 'self-artifact:export', op: 'snapshot' },
      { type: 'self-artifact:export', op: 'snapshot', id: 7 }, { type: 'self-artifact:export', op: 'nope', id: 'a' }]) {
      env.message(data);
    }
    assert.equal(env.parent.posted.length, 0);
    env.message({ type: 'self-artifact:export', op: 'snapshot', id: 'b' }, { origin: 'null' });
    assert.equal(env.parent.posted[0].target, '*');
  });

  test('leaves out what is not on screen and what is not content', () => {
    const body = el('body', {}, [
      el('p', {}, ['shown']),
      el('div', {}, ['hidden by CSS'], { display: 'none' }),
      el('div', {}, ['invisible'], { visibility: 'hidden' }),
      el('span', { 'aria-hidden': 'true' }, ['decoration']),
      el('script', {}, ['var x = 1;']),
      el('style', {}, ['p{}']),
      el('svg', {}, [el('text', {}, ['chart label'])]),
      el('button', {}, ['Copy']),
      el('canvas'),
      el('textarea', {}, ['typed']),
    ]);
    const env = setup({ body });
    ask(env);
    assert.deepEqual(env.parent.replies().at(-1).tree, ['body', {}, [['p', {}, ['shown']]]]);
  });

  test('keeps what the converter needs: resolved URLs, table spans, list start, code class, checkboxes, TeX', () => {
    const body = el('body', {}, [
      el('a', { href: 'other.html', title: 'T', class: 'x' }, ['link']),
      el('img', { src: 'img/a.png', alt: 'A', width: '10' }),
      el('table', {}, [el('tr', {}, [el('td', { colspan: '2', rowspan: '3', style: 'x' }, ['c'])])]),
      el('ol', { start: '4', class: 'y' }, [el('li', {}, ['four'])]),
      el('pre', { class: 'language-js' }, [el('code', { class: 'hljs' }, ['a  =\n  1'])]),
      el('input', { type: 'checkbox', checked: '' }),
      el('math', { display: 'block' }, [el('mi', {}, ['x']), el('annotation', { encoding: 'application/x-tex' }, ['x^2'])]),
      el('math', {}, [el('mi', {}, ['y'])]),
      el('div', {}, ['line 1\nline 2'], { whiteSpace: 'pre-line' }),
      el('p', {}, ['  ', el('b', {}, ['a']), '\n   ', el('i', {}, ['b'])]),
    ]);
    const env = setup({ body });
    ask(env);
    assert.deepEqual(env.parent.replies().at(-1).tree, ['body', {}, [
      ['a', { href: `${PREFIX}docs/other.html`, title: 'T' }, ['link']],
      ['img', { src: `${PREFIX}docs/img/a.png`, alt: 'A' }, []],
      ['table', {}, [['tr', {}, [['td', { colspan: '2', rowspan: '3' }, ['c']]]]]],
      ['ol', { start: '4' }, [['li', {}, ['four']]]],
      ['pre', { class: 'language-js' }, [['code', { class: 'hljs' }, ['a  =\n  1']]]],
      ['input', { type: 'checkbox', checked: true }, []],
      ['math', { tex: 'x^2', display: 'block' }, []],
      ['math', { tex: null, display: null }, ['y']],
      ['div', { ws: 1 }, ['line 1\nline 2']],
      ['p', {}, [' ', ['b', {}, ['a']], ' ', ['i', {}, ['b']]]],
    ]]);
  });

  test('hidden alternatives to something shown are kept (slides, tabs); copies and one-off hidden bits are not', () => {
    const hiddenP = (text) => el('p', {}, [text], { visibility: 'hidden' }); // visibility is inherited
    const body = el('body', {}, [
      el('section', { class: 'slide active' }, [el('h2', {}, ['Slide 1'])]),
      el('section', { class: 'slide' }, [el('h2', {}, ['Slide 2'])], { display: 'none' }),
      el('section', { class: 'slide', 'aria-hidden': 'true' }, [el('h2', {}, ['Slide 3'])]),
      el('div', { class: 'deck' }, [
        el('div', { class: 'card on' }, ['Card A']),
        el('div', { class: 'card' }, [hiddenP('Card B')], { visibility: 'hidden' }),
        el('div', { class: 'card' }, [el('span', {}, ['nested hidden'], { display: 'none' })], { display: 'none' }),
      ]),
      el('div', { role: 'tabpanel' }, ['Tab 1']),
      el('div', { role: 'tabpanel', hidden: '' }, ['Tab 2'], { display: 'none' }),
      el('nav', { class: 'menu' }, ['Home About']),
      el('nav', { class: 'menu mobile' }, ['Home  About'], { display: 'none' }),
      el('div', { class: 'err' }, ['Could not load'], { display: 'none' }),
      el('p', {}, ['shown']),
      el('p', {}, ['classless hidden'], { display: 'none' }),
      el('section', { class: 'slide' }, [' '], { display: 'none' }),
    ]);
    const env = setup({ body });
    ask(env);
    assert.deepEqual(env.parent.replies().at(-1).tree, ['body', {}, [
      ['section', {}, [['h2', {}, ['Slide 1']]]],
      ['section', {}, [['h2', {}, ['Slide 2']]]],
      ['section', {}, [['h2', {}, ['Slide 3']]]],
      // the third card is an alternative too, but all it holds is hidden: an empty node, which Markdown drops
      ['div', {}, [['div', {}, ['Card A']], ['div', {}, [['p', {}, ['Card B']]]], ['div', {}, []]]],
      ['div', {}, ['Tab 1']],
      ['div', {}, ['Tab 2']],
      ['nav', {}, ['Home About']],
      ['p', {}, ['shown']],
    ]]);
  });

  test('a page still loading answers once it has loaded (once, even if the fallback timer fires too)', () => {
    const env = setup({ readyState: 'loading', body: el('body', {}, ['x']) });
    ask(env);
    assert.equal(env.parent.posted.length, 1, 'only the acknowledgement so far');
    env.fire('load', {});
    env.runTimers();
    assert.equal(env.parent.posted.length, 2);
    assert.deepEqual(env.parent.replies().at(-1).tree, ['body', {}, ['x']]);
  });

  test('very large pages are cut off instead of hanging', () => {
    const many = Array.from({ length: 250001 }, () => el('span', {}, ['w ']));
    const env = setup({ body: el('body', {}, many) });
    ask(env);
    const kids = env.parent.posted.at(-1).msg.tree[2];
    assert.ok(kids.length < 200000 && kids.length > 199000, String(kids.length));
  });

  test('a full-page view (not framed) does not answer', () => {
    const env = setup({ framed: false });
    assert.equal((env.listeners.message || []).length, 0);
  });
});

describe('export: print for PDF', () => {
  test('acknowledges, then prints with the title and print styles, and puts everything back after', () => {
    const env = setup();
    env.message({ type: 'self-artifact:export', op: 'print', id: 'p1', title: 'Báo cáo (v2)' });
    assert.deepEqual(env.parent.replies(), [{ ok: true, type: 'self-artifact:export', id: 'p1' }]);
    assert.equal(env.win.printed.length, 0, 'prints only after answering');
    env.runTimers();
    assert.equal(env.win.printed.length, 1);
    const { title, styles } = env.win.printed[0];
    assert.equal(title, 'Báo cáo (v2)');
    assert.equal(styles.length, 1);
    assert.match(styles[0], /print-color-adjust:exact/);
    assert.match(styles[0], /@bottom-right\{content:counter\(page\)/);
    env.fire('afterprint', {});
    assert.equal(env.document.title, 'Page title');
    assert.equal(env.head.childNodes.length, 0);
  });

  test('without a title the page keeps its own', () => {
    const env = setup();
    env.message({ type: 'self-artifact:export', op: 'print', id: 'p2' });
    env.runTimers();
    assert.equal(env.win.printed[0].title, 'Page title');
  });
});
