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

/** Run the served script against a minimal fake DOM; returns the click handler (or null). */
function load({ framed = true, pathname = '/c/abc123/2/1999999999.v.sig/docs/index.html' } = {}) {
  const origin = 'https://artifact.example.com';
  const location = { pathname, origin, href: origin + pathname };
  let handler = null;
  const win = {};
  win.top = framed ? {} : win;
  const context = vm.createContext({
    window: win,
    location,
    URL,
    document: {
      baseURI: location.href,
      addEventListener(type, fn, capture) {
        if (type === 'click' && capture === true) handler = fn;
      },
    },
  });
  vm.runInContext(SHIM.replace(/^<script>/, '').replace(/<\/script>$/, ''), context);
  return handler;
}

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
