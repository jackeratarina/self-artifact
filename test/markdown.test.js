// Markdown export: the converter in src/web/assets/markdown.js, from snapshot trees (the format
// the link script sends, see linkshim.test.js) to Markdown text.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ window: {}, URL });
vm.runInContext(readFileSync(new URL('../src/web/assets/markdown.js', import.meta.url), 'utf8'), context);
const { toMarkdown } = context.window.SAMarkdown;

const PREFIX = 'https://artifact.example.com/c/abc123/2/1999999999.v.sig/';
const PAGE = `${PREFIX}index.html`;
const OPTS = { url: PAGE, base: PAGE, prefix: PREFIX };

/** el('p', 'text', el(...)) or el('a', { href }, ...): attrs are optional. */
function el(tag, ...rest) {
  const attrs = rest[0] && typeof rest[0] === 'object' && !Array.isArray(rest[0]) ? rest.shift() : {};
  return [tag, attrs, rest];
}
const md = (...kids) => toMarkdown(el('body', ...kids), OPTS);

describe('text and inline formatting', () => {
  test('headings, paragraphs, emphasis, whitespace like HTML', () => {
    assert.equal(md(el('h1', 'Báo cáo  ', el('em', 'tháng 11')), '\n  ', el('p', ' Hello\n   ', el('b', 'world '), 'and ', el('i', 'you'), ' ')),
      '# Báo cáo *tháng 11*\n\nHello **world** and *you*\n');
    assert.equal(md(el('h3', 'a', el('br'), 'b'), el('h6', ' ')), '### a b\n', 'headings are one line; empty ones vanish');
    assert.equal(md(el('p', el('strong', 'x ', el('b', 'y'), ' z'), ' ', el('del', 'old'), ' ', el('s', el('em', ' ')))),
      '**x y z** ~~old~~\n', 'no doubled markers; empty emphasis vanishes');
    assert.equal(md(el('p', 'a', el('q', 'b'), el('sup', '2'), el('mark', 'c'), el('wbr'), 'd')), 'a“b”2cd\n');
  });

  test('line breaks: <br> is a hard break, two or more start a new paragraph, none at the edges', () => {
    assert.equal(md(el('p', el('br'), 'one', el('br'), ' two ', el('br'), el('br'), 'three', el('br'))), 'one  \ntwo\n\nthree\n');
    assert.equal(md(el('div', { ws: 1 }, 'line 1\n   line 2\n\n\nline 3\n')), 'line 1  \nline 2\n\nline 3\n',
      'white-space: pre-line text keeps its line breaks');
  });

  test('loose text and inline wrappers around blocks become paragraphs', () => {
    assert.equal(md('top text ', el('div', 'block'), ' tail ', el('span', el('div', 'inner')), el('div', el('div', ' deep '))),
      'top text\n\nblock\n\ntail\n\ninner\n\ndeep\n');
  });

  test('characters that would be Markdown syntax are escaped', () => {
    assert.equal(md(el('p', 'a*b* [x](y) `c` \\ ~d~ <div> 3 < 4 &amp; &x snake_case _under_ a_ _b')),
      'a\\*b\\* \\[x\\](y) \\`c\\` \\\\ \\~d\\~ \\<div> 3 < 4 \\&amp; &x snake_case \\_under\\_ a\\_ \\_b\n');
    assert.equal(md(el('p', '# not a heading'), el('p', '> not a quote'), el('p', '- not a list'), el('p', '+ nor this'),
      el('p', '1. no'), el('p', '2) no'), el('p', '==='), el('p', '---'), el('p', '-dash and 1.5 fine')),
    '\\# not a heading\n\n\\> not a quote\n\n\\- not a list\n\n\\+ nor this\n\n1\\. no\n\n2\\) no\n\n\\===\n\n\\---\n\n-dash and 1.5 fine\n');
    assert.equal(md(el('p', 'a', el('br'), '# b', el('br'), '3. c')), 'a  \n\\# b  \n3\\. c\n', 'after line breaks too');
    assert.equal(md(el('h2', 'Item #'), el('h2', 'C#')), '## Item \\#\n\n## C#\n', 'a trailing # would be eaten');
  });

  test('inline code keeps its text; the fence outgrows backticks inside', () => {
    assert.equal(md(el('p', 'Run ', el('code', 'npm *test*'), ', ', el('kbd', 'Ctrl'), '+', el('kbd', 'P'), ', ', el('code', 'a `b` c'),
      ', ', el('code', '`x'), ', ', el('samp', el('span', 'multi\nline')))),
    'Run `npm *test*`, `Ctrl`+`P`, ``a `b` c``, `` `x ``, `multi line`\n');
  });
});

describe('links and images', () => {
  test('files of the artifact become relative paths; spots on the same page and scripts lose the link', () => {
    assert.equal(md(el('p',
      el('a', { href: `${PREFIX}docs/page 2.html?x=1#s` }, 'page 2'), ' ',
      el('a', { href: PREFIX }, 'home'), ' ',
      el('a', { href: `${PAGE}#section` }, 'jump'), ' ',
      el('a', { href: '#' }, 'hash'), ' ',
      el('a', { href: 'javascript:alert(1)' }, 'js'), ' ',
      el('a', { href: 'data:text/html,x' }, 'data'), ' ',
      el('a', 'no href'))),
    '[page 2](docs/page%202.html?x=1#s) [home](./) jump hash js data no href\n');
  });

  test('other links stay absolute; bare URLs become autolinks; titles and parentheses are handled', () => {
    assert.equal(md(el('p',
      el('a', { href: 'https://example.com/wiki/A_(b)', title: 'Say "hi"' }, 'wiki'), ' ',
      el('a', { href: 'https://example.com/x' }, 'https://example.com/x'), ' ',
      el('a', { href: 'mailto:me@example.com' }, 'me@example.com'), ' ',
      el('a', { href: 'tel:+84000' }, 'call'), ' ',
      el('a', { href: '/a/otherartifact00000000' }, 'other artifact'))),
    '[wiki](https://example.com/wiki/A_%28b%29 "Say \\"hi\\"") <https://example.com/x> <me@example.com> [call](tel:+84000) ' +
      '[other artifact](https://artifact.example.com/a/otherartifact00000000)\n');
  });

  test('icon-only links vanish, nested links flatten, a link around a card keeps its text', () => {
    assert.equal(md(el('p', el('a', { href: 'https://x.example' }, el('img', { src: 'data:,' })), 'after ',
      el('a', { href: 'https://x.example' }, el('b', ' bold '), el('a', { href: 'https://y.example' }, 'inner')))),
    'after [**bold** inner](https://x.example/)\n');
    assert.equal(md(el('a', { href: 'https://x.example/card' }, el('div', el('h3', 'Card title'), el('p', 'Some text')))),
      '[Card title Some text](https://x.example/card)\n');
  });

  test('images: alt text escaped, artifact files relative, inline data images keep only their words', () => {
    assert.equal(md(el('p', el('img', { src: `${PREFIX}img/chart 1.png`, alt: 'Q3 [draft]', title: 'Chart' }), ' ',
      el('img', { src: 'https://cdn.example/x.png' }), ' ',
      el('img', { src: 'data:image/png;base64,AAAA', alt: 'inline pic' }), ' ',
      el('img', { src: 'blob:https://x/1' }))),
    '![Q3 \\[draft\\]](img/chart%201.png "Chart") ![](https://cdn.example/x.png) inline pic\n');
    assert.equal(md(el('p', el('a', { href: `${PREFIX}big.png` }, el('img', { src: `${PREFIX}small.png`, alt: 'pic' })))),
      '[![pic](small.png)](big.png)\n');
  });

  test('embedded frames and media become links', () => {
    assert.equal(md(el('p', el('iframe', { src: 'https://maps.example/embed?q=1', title: 'Map' }), ' ', el('video', { src: `${PREFIX}clip.mp4` }),
      ' ', el('audio', { src: 'blob:x' }))), '[Map](https://maps.example/embed?q=1) [Video](clip.mp4)\n');
  });

  test('without options, relative URLs are dropped and absolute ones kept', () => {
    assert.equal(toMarkdown(el('body', el('p', el('a', { href: 'x.html' }, 'rel'), ' ', el('a', { href: 'https://e.example/' }, 'abs')))),
      'rel [abs](https://e.example/)\n');
  });
});

describe('blocks', () => {
  test('lists: nesting, numbering, task items, loose items', () => {
    assert.equal(md(el('ul',
      el('li', el('input', { type: 'checkbox', checked: true }), ' done'),
      el('li', el('input', { type: 'checkbox', checked: false }), ' todo'),
      el('li', 'parent', el('ul', el('li', 'child', el('ol', el('li', 'one'), el('li', 'two'))))),
      el('li'))),
    '- [x] done\n- [ ] todo\n- parent\n  - child\n    1. one\n    2. two\n-\n');
    assert.equal(md(el('ol', { start: '9' }, el('li', 'nine'), el('li', 'ten', el('p', 'more')), el('li', 'eleven'))),
      '9. nine\n\n10. ten\n\n    more\n\n11. eleven\n', 'a second paragraph makes the list loose and indents by the marker');
    assert.equal(md(el('ul', el('li', 'item', el('ol', { start: '3' }, el('li', 'three'))))),
      '- item\n\n  3. three\n', 'a numbered list not starting at 1 needs a blank line before it');
    assert.equal(md(el('ul', el('li', 'a'), el('ul', el('li', 'b')), el('li', 'c'))), '- a\n  - b\n- c\n',
      'a list right inside a list joins the item before it');
    assert.equal(md(el('li', 'stray')), '- stray\n');
  });

  test('code blocks keep whitespace and the language; the fence outgrows fences inside', () => {
    assert.equal(md(el('pre', { class: 'hljs' }, el('code', { class: 'language-js' }, 'if (a) {\n  b();\n}\n\n'))),
      '```js\nif (a) {\n  b();\n}\n```\n');
    assert.equal(md(el('pre', 'text with\n```\nfence\n')), '````\ntext with\n```\nfence\n````\n');
    assert.equal(md(el('ul', el('li', 'Run:', el('pre', 'make\n\nmake test')))), '- Run:\n\n  ```\n  make\n\n  make test\n  ```\n');
  });

  test('tables: header row, escaped pipes, breaks, spans, caption', () => {
    assert.equal(md(el('table',
      el('caption', 'Sales'),
      el('thead', el('tr', el('th', 'Name'), el('th', 'Value | unit'))),
      el('tbody',
        el('tr', el('td', { rowspan: '2' }, 'A'), el('td', '1', el('br'), el('b', '2'))),
        el('tr', el('td', el('p', 'p1'), el('p', 'p2'))),
        el('tr', el('td', { colspan: '2' }, el('code', 'x|y')))))),
    'Sales\n\n| Name | Value \\| unit |\n| --- | --- |\n| A | 1<br>**2** |\n|  | p1<br>p2 |\n| `x\\|y` |  |\n');
    assert.equal(md(el('table', el('tr', el('td', 'no'), el('td', 'header')), el('tr', el('td', 'x')))),
      '| no | header |\n| --- | --- |\n| x |  |\n', 'without <th> the first row is the header');
    assert.equal(md(el('table', el('tr', el('td', ' ')), el('tr', el('td')))), '', 'an empty table vanishes');
    assert.equal(md(el('table', el('tr', el('td', el('ul', el('li', 'a'), el('li', 'b')))))), '| • a<br>• b |\n| --- |\n');
  });

  test('quotes, rules, definition lists, details, figures', () => {
    assert.equal(md(el('blockquote', el('p', 'quoted'), el('blockquote', '# inner'))), '> quoted\n>\n> > \\# inner\n');
    assert.equal(md(el('p', 'a'), el('hr'), el('p', 'b')), 'a\n\n---\n\nb\n');
    assert.equal(md(el('dl', el('dt', 'Term'), el('dd', 'Meaning'))), '**Term**\n\nMeaning\n');
    assert.equal(md(el('details', el('summary', 'More'), el('p', 'Hidden text'))), '**More**\n\nHidden text\n');
    assert.equal(md(el('figure', el('img', { src: `${PREFIX}a.png`, alt: 'A' }), el('figcaption', 'Figure 1'))),
      '![A](a.png)\n\n*Figure 1*\n');
  });

  test('math: TeX when the page has it, text otherwise', () => {
    assert.equal(md(el('p', 'Area ', el('math', { tex: ' \\pi r^2 ' }), '.'), el('math', { tex: 'E = mc^2', display: 'block' }),
      el('p', el('math', { tex: null }, 'x2'))), 'Area $\\pi r^2$.\n\n$$\nE = mc^2\n$$\n\nx2\n');
  });
});

describe('the document as a whole', () => {
  test('the title becomes a heading only when the page has no <h1>', () => {
    assert.equal(toMarkdown(el('body', el('p', 'x')), { ...OPTS, title: 'My *report* #1' }), '# My \\*report\\* #1\n\nx\n');
    assert.equal(toMarkdown(el('body', el('div', el('h1', 'Own title'))), { ...OPTS, title: 'Other' }), '# Own title\n');
    assert.equal(toMarkdown(el('body'), { title: 'Only a title' }), '# Only a title\n');
    assert.equal(toMarkdown(el('body', ' ')), '');
  });

  test('anything that is not a node is ignored instead of throwing', () => {
    for (const tree of [null, undefined, 42, {}, [], [1, 2], ['p', null, null], ['p', 'attrs', 'kids'], ['body', {}, [null, 7, {}, ['x'], [[]], ['p', {}, [true]]]]]) {
      assert.doesNotThrow(() => toMarkdown(tree, OPTS), JSON.stringify(tree));
    }
    assert.equal(toMarkdown(['P', { href: 5 }, ['ok', ['B', {}, ['!']]]]), 'ok**!**\n', 'tag names in any case');
  });

  test('very deep nesting is cut off instead of overflowing the stack', () => {
    let tree = 'bottom';
    for (let i = 0; i < 20000; i++) tree = ['div', {}, [['span', {}, [tree]]]];
    const out = toMarkdown(['body', {}, [tree, ['p', {}, ['after']]]], OPTS);
    assert.ok(out.endsWith('after\n'));
    assert.ok(!out.includes('bottom'));
  });

  test('a realistic page', () => {
    const page = el('body',
      el('header', el('nav', el('a', { href: `${PAGE}#intro` }, 'Intro'), ' · ', el('a', { href: `${PREFIX}faq.html` }, 'FAQ'))),
      el('main',
        el('h1', 'Đề xuất và kế hoạch Q4'),
        el('p', 'Tóm tắt: ', el('strong', 'đã xử lý'), ' trong ', el('code', 'v2.3'), '.'),
        el('h2', 'Các bước'),
        el('ol', el('li', 'Kiểm tra ', el('a', { href: 'https://docs.example/guide' }, 'tài liệu')), el('li', 'Triển khai')),
        el('table', el('tr', el('th', 'Môi trường'), el('th', 'Trạng thái')), el('tr', el('td', 'stg'), el('td', '✅')))),
      el('footer', el('small', '© 2026')));
    assert.equal(toMarkdown(page, { ...OPTS, title: 'ignored' }),
      'Intro · [FAQ](faq.html)\n\n' + '# Đề xuất và kế hoạch Q4\n\nTóm tắt: **đã xử lý** trong `v2.3`.\n\n## Các bước\n\n' +
      '1. Kiểm tra [tài liệu](https://docs.example/guide)\n2. Triển khai\n\n| Môi trường | Trạng thái |\n| --- | --- |\n| stg | ✅ |\n\n© 2026\n');
  });
});
