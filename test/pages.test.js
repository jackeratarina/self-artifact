import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  renderErrorPage, renderGalleryPage, renderLoginPage, renderPasscodePage, renderViewerPage, shareTexts, coverText,
} from '../src/web/pages.js';

const ASSETS = new URL('../src/web/assets/', import.meta.url);
const ASSET_NAME = /^[a-z0-9][a-z0-9._-]*\.(css|js|svg|png|ico|woff2)$/;
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const HOSTILE = `</script><script>alert("x")</script> "dq" 'sq' & <img src=x onerror=alert(1)> <!-- ${LS}${PS} \`t\` \${x}`;
const SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
const ALLOW = 'fullscreen; clipboard-write; autoplay; picture-in-picture';
const ID = 'k3m9x0abcdefghijklmnopqr';

const asset = (name) => readFileSync(new URL(name, ASSETS), 'utf8');

// icons.js evaluated the way a browser would (window.SA.*)
const SA = (() => {
  const ctx = { window: {} };
  vm.runInNewContext(asset('icons.js'), ctx);
  return ctx.window.SA;
})();

function viewerData(overrides = {}) {
  const versions = [1, 2, 3, 4, 5].map((n) => ({
    version: n, createdAt: `2026-11-1${n}T03:00:00.000Z`, label: n === 2 ? 'Draft' : '', size: 1000 + n,
  }));
  return {
    artifact: {
      id: ID, title: 'Sales dashboard', description: 'Weekly numbers', icon: 'chart', visibility: 'private',
      capabilities: { db: false }, createdAt: '2026-11-11T03:00:00.000Z', updatedAt: '2026-11-15T03:00:00.000Z',
      latest: 5, versionCount: 5,
    },
    versions,
    version: { ...versions[4], entry: 'index.html' },
    contentSrc: `/c/${ID}/5/1763600000.o.abcdefabcdefabcdefabcdefabcdefab/index.html`,
    rawUrl: `/a/${ID}/raw?v=5`,
    shareUrl: `https://artifact.example.com/a/${ID}`,
    isOwner: true,
    ...overrides,
  };
}

function linkViewerData() {
  const d = viewerData({ isOwner: false, rawUrl: `/a/${ID}/raw` });
  d.versions = [d.versions[4]];
  d.contentSrc = d.contentSrc.replace('.o.', '.v.');
  return d;
}

const count = (s, sub) => s.split(sub).length - 1;
const tagsOf = (html) => html.match(/<[a-zA-Z][^>]*>/g) || [];

function attrNames(tag) {
  const body = tag.replace(/^<[a-zA-Z][\w:-]*/, '').replace(/\/?>$/, '');
  const re = /([^\s"'=<>/`]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
  return [...body.matchAll(re)].map((m) => m[1].toLowerCase());
}

function assertDocument(html) {
  assert.equal(typeof html, 'string');
  assert.match(html, /^<!doctype html>\n<html lang="en"[^>]*>\n<head>\n<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<title>[^<]+<\/title>/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="[^"]+">/);
  assert.match(html, /<link rel="stylesheet" href="\/assets\/app\.css\?v=[^"]+">/);
  assert.match(html, /<\/head>\n<body class="[a-z -]+">/);
  assert.match(html, /<\/body>\n<\/html>\n$/);
  assert.equal(count(html, '<body'), 1);
}

// No inline handlers, no javascript: URLs, no inline script code, no external resources.
function assertCspSafe(html) {
  for (const tag of tagsOf(html)) {
    for (const name of attrNames(tag)) assert.ok(!name.startsWith('on'), `inline handler "${name}" in ${tag}`);
    assert.doesNotMatch(tag, /javascript:/i);
  }
  const opens = html.match(/<script\b[^>]*>/gi) || [];
  for (const open of opens) {
    if (open === '<script type="application/json" id="sa-data">') continue;
    assert.match(open, /^<script src="\/assets\/[a-z0-9._-]+\.js\?v=[^"]+">$/, `unexpected script tag ${open}`);
  }
  assert.ok(count(html, 'id="sa-data"') <= 1);
  assert.equal(count(html.toLowerCase(), '</script'), opens.length, 'every </script> closes one of ours');
  assert.doesNotMatch(html, /\s(?:src|href|action)="(?:https?:)?\/\//i, 'no external resources');
  assert.doesNotMatch(html, /\sstyle="/i);
}

function assertAssetRefs(html) {
  const refs = [...html.matchAll(/\/assets\/([^"?#\s]+)(\?[^"\s]*)?/g)];
  assert.ok(refs.length >= 2, 'references assets');
  for (const [, name, query] of refs) {
    assert.match(name, ASSET_NAME);
    assert.match(query || '', /^\?v=[^&"]+$/, `asset ${name} carries ?v=`);
    assert.ok(existsSync(new URL(name, ASSETS)), `asset ${name} exists`);
  }
}

function assertPage(html) {
  assertDocument(html);
  assertCspSafe(html);
  assertAssetRefs(html);
}

function dataBlock(html) {
  const m = html.match(/<script type="application\/json" id="sa-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'sa-data block present');
  return m[1];
}

function assertNoRawHostile(html) {
  assert.ok(!html.includes('<script>alert'), 'no raw <script>');
  assert.ok(!html.includes('<img src=x'), 'no raw <img>');
  assert.ok(!html.includes('"dq"'), 'double quotes escaped');
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(&quot;x&quot;)'), 'escaped form present');
}

function tileOf(html) {
  const m = html.match(/<span class="(tile[^"]*)" id="title-tile"(?: data-tint="(\d)")? aria-hidden="true">([^<]*)<\/span>/);
  assert.ok(m, 'title tile present');
  return { cls: m[1], tint: m[2] === undefined ? null : Number(m[2]), text: m[3] };
}

function decodeFavicon(html) {
  const m = html.match(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,([^"]+)">/);
  assert.ok(m, 'data URI favicon');
  return decodeURIComponent(m[1].replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
}

// ---------------------------------------------------------------- login

test('renderLoginPage returns a complete, CSP-safe document', () => {
  const html = renderLoginPage({ next: '/', assetVersion: '1a2b3c' });
  assertPage(html);
  assert.match(html, /<title>Sign in · self-artifact<\/title>/);
  assert.match(html, /<label class="label" for="secret">Access token<\/label>/);
  assert.match(html, /<input [^>]*id="secret"[^>]*type="password"[^>]*autocomplete="current-password"/);
  assert.match(html, /<button [^>]*type="submit">Sign in<\/button>/);
  assert.match(html, /<p class="form-error" id="login-error" role="alert" hidden><\/p>/);
  assert.match(html, /ADMIN_TOKEN/);
  assert.match(html, /<script src="\/assets\/login\.js\?v=1a2b3c"><\/script>/);
  assert.match(html, /method="post" action="\/api\/login"/);
  assert.match(html, /<a href="\/skill\.md">\/skill\.md<\/a>/);
});

test('renderLoginPage only keeps local next paths', () => {
  const nextOf = (next) => renderLoginPage({ next, assetVersion: '1' }).match(/data-next="([^"]*)"/)[1];
  assert.equal(nextOf('/a/abc?v=2'), '/a/abc?v=2');
  assert.equal(nextOf('/'), '/');
  assert.equal(nextOf(undefined), '/');
  assert.equal(nextOf(''), '/');
  assert.equal(nextOf('//evil.example/x'), '/');
  assert.equal(nextOf('/\\evil.example'), '/');
  assert.equal(nextOf('https://evil.example/'), '/');
  assert.equal(nextOf('javascript:alert(1)'), '/');
  assert.equal(nextOf('/\t/evil.example'), '/');
  const html = renderLoginPage({ next: '/x" onmouseover="alert(1)', assetVersion: '1' });
  assertCspSafe(html);
  assert.equal(nextOf('/x" onmouseover="alert(1)'), '/x&quot; onmouseover=&quot;alert(1)');
});

test('renderLoginPage shows an escaped error', () => {
  const html = renderLoginPage({ next: '/', error: HOSTILE, assetVersion: '1' });
  assertPage(html);
  assertNoRawHostile(html);
  assert.match(html, /<p class="form-error" id="login-error" role="alert">&lt;\/script&gt;/);
  assert.match(html, /aria-invalid="true"/);
});

test('render functions tolerate missing arguments', () => {
  for (const html of [renderLoginPage({}), renderGalleryPage({}), renderErrorPage({}), renderViewerPage({ data: {} }), renderPasscodePage({})]) {
    assertDocument(html);
    assertCspSafe(html);
    assert.ok(!html.includes('undefined'), 'no "undefined" leaks into the page');
  }
});

// -------------------------------------------------------------- gallery

test('renderGalleryPage returns the gallery shell with publish instructions', () => {
  const html = renderGalleryPage({ assetVersion: 'v9', publicUrl: 'https://artifact.example.com' });
  assertPage(html);
  for (const name of ['icons.js', 'common.js', 'gallery.js']) {
    assert.ok(html.includes(`<script src="/assets/${name}?v=v9"></script>`), name);
  }
  assert.ok(html.indexOf('icons.js') < html.indexOf('common.js') && html.indexOf('common.js') < html.indexOf('gallery.js'));
  assert.ok(html.includes('self-artifact login --server https://artifact.example.com'));
  assert.ok(html.includes('self-artifact publish page.html'));
  assert.ok(html.includes('publish_artifact'));
  assert.ok(html.includes('<a href="/skill.md">https://artifact.example.com/skill.md</a>'));
  assert.match(html, /<input [^>]*id="search"[^>]*type="search"/);
  assert.match(html, /id="sign-out"/);
  for (const name of ['link', 'lock', 'globe', 'check', 'copy', 'key']) {
    assert.ok(html.includes(`<svg data-icon="${name}" `), `icon template has ${name}`);
  }
});

test('renderGalleryPage escapes publicUrl', () => {
  const html = renderGalleryPage({ assetVersion: '1', publicUrl: `https://x.example/${HOSTILE}` });
  assertPage(html);
  assertNoRawHostile(html);
});

// ------------------------------------------------------------- passcode

test('renderPasscodePage: a plain form that posts to its own path and names nothing', () => {
  const html = renderPasscodePage({
    assetVersion: '7', action: `/a/${ID}/raw`, loginUrl: `/login?next=%2Fa%2F${ID}%2Fraw`,
    shareUrl: `https://artifact.example.com/a/${ID}`, preview: { image: `https://artifact.example.com/a/${ID}/og.png?v=abc` },
  });
  assertPage(html);
  assert.match(html, /<title>Passcode required · self-artifact<\/title>/);
  assert.match(html, /<body class="passcode-page">/);
  assert.ok(html.includes(`<form class="panel-form" id="passcode-form" method="post" action="/a/${ID}/raw">`));
  assert.match(html, /<input class="input" id="passcode" name="passcode" type="password" autocomplete="off"[^>]* required autofocus/);
  assert.match(html, /<p class="form-error" id="passcode-error" role="alert" hidden><\/p>/);
  assert.ok(html.includes(`<a href="/login?next=%2Fa%2F${ID}%2Fraw">Sign in</a>`));
  assert.ok(html.includes('<meta property="og:title" content="Protected artifact">'));
  assert.ok(html.includes(`<meta property="og:image" content="https://artifact.example.com/a/${ID}/og.png?v=abc">`));
  assert.ok(html.includes(`<meta property="og:url" content="https://artifact.example.com/a/${ID}">`));
  assert.ok(!html.includes('<script'), 'works without JavaScript');
});

test('renderPasscodePage escapes the error and keeps action and sign-in links local', () => {
  const html = renderPasscodePage({ assetVersion: '1', action: 'https://evil.example/x', loginUrl: '//evil.example', error: HOSTILE });
  assertPage(html);
  assertNoRawHostile(html);
  assert.match(html, /action="\/"/);
  assert.match(html, /<a href="\/">Sign in<\/a>/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /<p class="form-error" id="passcode-error" role="alert">&lt;\/script&gt;/);
});

test('share panel texts for every visibility/passcode combination; viewer.js uses the same wording', () => {
  const src = asset('viewer.js');
  const m = src.match(/ {2}function shareTexts\(shared, passcode\) \{[\s\S]*?\n {2}\}\n/);
  assert.ok(m, 'viewer.js defines shareTexts');
  const clientShareTexts = vm.runInNewContext(`(${m[0].trim()})`);
  for (const shared of [false, true]) {
    for (const passcode of [false, true]) {
      assert.deepEqual({ ...clientShareTexts(shared, passcode) }, shareTexts(shared, passcode), `shared=${shared} passcode=${passcode}`);
      const data = viewerData();
      data.artifact.visibility = shared ? 'link' : 'private';
      data.artifact.hasPasscode = passcode;
      const html = renderViewerPage({ assetVersion: '1', data });
      assertPage(html);
      const t = shareTexts(shared, passcode);
      assert.ok(html.includes(`title="${t.button}"`), 'share button title');
      assert.ok(html.includes(`<span class="vis-desc" id="vis-desc-link">${t.linkDesc}</span>`));
      assert.ok(html.includes(`<span class="vis-desc" id="pc-desc">${t.passcode}</span>`));
      assert.ok(html.includes(`<p class="share-hint" id="share-hint">${t.hint}</p>`));
      assert.ok(html.includes(`<div class="pc-box${passcode ? ' is-on' : ''}" id="pc-box">`));
      assert.ok(html.includes(`id="pc-set" type="button">${passcode ? 'Change' : 'Set'}</button>`));
      assert.ok(html.includes(`id="pc-remove" type="button"${passcode ? '' : ' hidden'}>Remove</button>`));
      assert.match(html, /<form class="pc-form" id="pc-form" hidden novalidate>/);
      assert.match(html, /<input class="input input-sm" id="pc-input" type="text" autocomplete="off"/);
    }
  }
  assert.equal(shareTexts(true, true).icon, 'key');
  assert.equal(shareTexts(true, false).icon, 'globe');
  assert.equal(shareTexts(false, true).icon, 'lock');
  // Link viewers never see any of it.
  const viewer = renderViewerPage({ assetVersion: '1', data: { ...linkViewerData(), artifact: { ...viewerData().artifact, hasPasscode: true } } });
  assert.ok(!viewer.includes('pc-box') && !viewer.includes('>Passcode<') && !viewer.includes('id="pc-'));
});

// ---------------------------------------------------------------- error

test('renderErrorPage renders status, title, message and optional sign-in', () => {
  const html = renderErrorPage({ status: 404, title: 'Not found', message: 'No such artifact.', assetVersion: '1', showLogin: false });
  assertPage(html);
  assert.match(html, /<title>404 Not found · self-artifact<\/title>/);
  assert.match(html, /Error 404/);
  assert.match(html, /<h1 class="panel-title">Not found<\/h1>/);
  assert.match(html, /No such artifact\./);
  assert.match(html, /href="\/"/);
  assert.doesNotMatch(html, /href="\/login"/);

  const withLogin = renderErrorPage({ status: 403, title: 'Private', message: 'Sign in to view.', assetVersion: '1', showLogin: true });
  assertPage(withLogin);
  assert.match(withLogin, /<a class="btn btn-primary" href="\/login">Sign in<\/a>/);

  assert.match(renderErrorPage({ status: 404, assetVersion: '1' }), /<h1 class="panel-title">Not found<\/h1>/);
});

test('renderErrorPage escapes everything', () => {
  const html = renderErrorPage({ status: HOSTILE, title: HOSTILE, message: HOSTILE, assetVersion: '1', showLogin: true });
  assertPage(html);
  assertNoRawHostile(html);
});

// --------------------------------------------------------------- viewer

test('renderViewerPage (owner) embeds the sandboxed iframe and owner controls', () => {
  const data = viewerData();
  const html = renderViewerPage({ assetVersion: 'abc', data });
  assertPage(html);
  assert.match(html, /<title>Sales dashboard<\/title>/);

  const iframes = html.match(/<iframe [^>]*>/g);
  assert.equal(iframes.length, 1);
  const iframe = iframes[0];
  assert.ok(iframe.includes(` src="${data.contentSrc}"`));
  assert.ok(iframe.includes(` sandbox="${SANDBOX}"`));
  assert.ok(iframe.includes(` allow="${ALLOW}"`));
  assert.ok(!html.includes('allow-same-origin'));

  for (const id of ['share-btn', 'share-pop', 'version-btn', 'version-menu', 'more-btn', 'more-menu', 'act-rename', 'act-delete', 'delete-dialog', 'title-btn']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /<span class="version-cur">v5<\/span><span class="version-of">of 5<\/span>/);
  for (let n = 1; n <= 5; n++) assert.ok(html.includes(`href="/a/${ID}?v=${n}"`), `version ${n} link`);
  assert.match(html, new RegExp(`href="/a/${ID}\\?v=5" aria-current="page"`));
  assert.match(html, /<span class="vi-tag">Latest<\/span>/);
  assert.match(html, /<span class="vi-label">Draft<\/span>/);
  assert.doesNotMatch(html, /class="vnotice"/);
  assert.ok(html.includes(`value="${data.shareUrl}"`), 'share link shown');
  assert.ok(html.includes('Private'));
  assert.ok(html.includes('Anyone with the link'));
  assert.match(html, /<input type="radio" name="visibility" value="private" checked>/);
  assert.ok(html.includes(`href="${data.rawUrl}" target="_blank" rel="noopener"`), 'open full page');
  assert.deepEqual(JSON.parse(dataBlock(html)), data);
});

test('renderViewerPage shows a notice when viewing an older version', () => {
  const data = viewerData();
  data.version = { ...data.versions[1], entry: 'index.html' };
  const html = renderViewerPage({ assetVersion: '1', data });
  assertPage(html);
  assert.ok(html.includes('Viewing v2 — latest is v5'));
  assert.ok(html.includes(`<a href="/a/${ID}">View latest</a>`));
  assert.match(html, new RegExp(`href="/a/${ID}\\?v=2" aria-current="page"`));
  assert.match(html, /<span class="version-cur">v2<\/span>/);
});

test('renderViewerPage (link viewer) has no owner controls', () => {
  const data = linkViewerData();
  data.artifact.visibility = 'link';
  const html = renderViewerPage({ assetVersion: '1', data });
  assertPage(html);
  for (const id of ['share-btn', 'version-menu', 'more-menu', 'delete-dialog', 'title-btn', 'act-delete']) {
    assert.ok(!html.includes(`id="${id}"`), `no ${id}`);
  }
  assert.ok(!html.includes('href="/"'), 'no gallery link for link viewers');
  assert.ok(html.includes(`href="/a/${ID}/raw" target="_blank"`));
  assert.ok(html.includes('Open full page'));
  assert.match(html, /<span class="powered-text">self-artifact<\/span>/);
  assert.ok(html.includes(` sandbox="${SANDBOX}"`));
  assert.deepEqual(JSON.parse(dataBlock(html)), data);
});

test('renderViewerPage: Export (PDF and Markdown for everyone who can view, source ZIP for the owner)', () => {
  const owner = renderViewerPage({ assetVersion: '1', data: { ...viewerData(), version: { ...viewerData().versions[1], entry: 'index.html' } } });
  const more = owner.match(/<div class="popover menu" id="more-menu"[\s\S]*?<\/div>\n<\/div>/)[0];
  for (const id of ['exp-pdf', 'exp-md', 'exp-zip']) assert.equal(count(more, `id="${id}"`), 1, `${id} in the More menu`);
  assert.ok(more.includes(`href="/api/artifacts/${ID}/zip?version=2" download`), 'the ZIP is of the version on screen');
  assert.ok(more.indexOf('id="exp-pdf"') < more.indexOf('id="act-delete"'));
  assert.ok(!owner.includes('id="export-btn"'), 'owners use the More menu');

  const viewer = renderViewerPage({ assetVersion: '1', data: linkViewerData() });
  assert.equal(count(viewer, 'id="export-btn"'), 1);
  assert.match(viewer, /<button class="btn btn-ghost btn-sm lv-export" id="export-btn" type="button" aria-haspopup="menu" aria-controls="export-menu"/);
  const menu = viewer.match(/<div class="popover menu" id="export-menu"[\s\S]*?<\/div>/)[0];
  assert.ok(menu.includes('id="exp-pdf"') && menu.includes('id="exp-md"'));
  assert.ok(!viewer.includes('exp-zip') && !viewer.includes('/api/'), 'no source download for link viewers');

  for (const html of [owner, viewer]) {
    const scripts = html.match(/<script src="[^"]+"/g).map((t) => t.slice(13, -1).replace(/\?.*$/, ''));
    assert.deepEqual(scripts, ['/assets/icons.js', '/assets/common.js', '/assets/viewer.js', '/assets/markdown.js', '/assets/export.js']);
  }
});

test('renderViewerPage escapes hostile data and the JSON block round-trips', () => {
  const data = viewerData();
  data.artifact.title = HOSTILE;
  data.artifact.description = HOSTILE;
  data.artifact.icon = HOSTILE;
  data.versions[3].label = HOSTILE;
  data.shareUrl = `https://artifact.example.com/a/${ID}?${HOSTILE}`;
  data.extra = { nested: [HOSTILE, '</SCRIPT>', '<!--', ']]>'] };
  for (const isOwner of [true, false]) {
    const html = renderViewerPage({ assetVersion: '1', data: { ...data, isOwner } });
    assertPage(html);
    assertNoRawHostile(html);
    assert.match(html, /<title>&lt;\/script&gt;&lt;script&gt;alert\(&quot;x&quot;\)/);
    const block = dataBlock(html);
    for (const ch of ['<', '>', '&', LS, PS]) assert.ok(!block.includes(ch), `JSON block has no raw ${JSON.stringify(ch)}`);
    assert.ok(block.includes('\\u003c/script\\u003e'));
    assert.deepEqual(JSON.parse(block), { ...data, isOwner });
  }
});

test('renderViewerPage refuses non-http URLs in attributes', () => {
  const data = viewerData({ contentSrc: 'javascript:alert(1)', rawUrl: 'javascript:alert(2)' });
  const html = renderViewerPage({ assetVersion: '1', data });
  assertCspSafe(html);
  assert.match(html, /<iframe [^>]*src="about:blank"/);
  assert.ok(html.includes(`href="/a/${ID}/raw"`));
});

test('viewer icon tile and favicon use the shared icon map', () => {
  assert.ok(Object.keys(SA.icons).length >= 40);
  for (const word of ['chart', 'calendar', 'recipe', 'code', 'map', 'doc', 'game', 'music', 'photo', 'list', 'table',
    'mail', 'chat', 'book', 'star', 'rocket', 'globe', 'tool', 'idea', 'lock', 'money', 'clock', 'weather', 'travel',
    'food', 'health', 'science', 'math', 'art', 'video', 'news', 'home', 'user', 'team', 'cart', 'form', 'quiz', 'dashboard']) {
    assert.ok(SA.iconEmoji(word), `icon word ${word}`);
  }

  const emojiHtml = renderViewerPage({ assetVersion: '1', data: viewerData() });
  const tile = tileOf(emojiHtml);
  assert.equal(tile.text, SA.icons.chart);
  assert.match(tile.cls, /tile-emoji/);
  assert.ok(decodeFavicon(emojiHtml).includes(SA.icons.chart));

  const upper = viewerData();
  upper.artifact.icon = '  Chart ';
  assert.equal(tileOf(renderViewerPage({ assetVersion: '1', data: upper })).text, SA.icons.chart);

  for (const [id, title] of [[ID, 'zebra notes'], ['aaaaaaaaaaaaaaaaaaaaaaaa', '  émile'], ['zzzzzzzzzzzzzzzzzzzzzzzz', '42 things'],
    ['abcabcabcabcabcabcabcabc', '<b>bold'], ['qwertyqwertyqwertyqwerty', '🚀 launch day']]) {
    const data = viewerData();
    data.artifact.id = id;
    data.artifact.title = title;
    data.artifact.icon = 'no-such-icon';
    const html = renderViewerPage({ assetVersion: '1', data });
    const t = tileOf(html);
    assert.equal(t.text, SA.initialOf(title), `letter for ${title}`);
    assert.equal(t.tint, SA.tintIndex(id), `tint for ${id}`);
    assert.ok(decodeFavicon(html).includes(`>${SA.initialOf(title)}</text>`));
  }
});

// --------------------------------------------------------------- assets

test('assets: valid names, JS parses, no HTML injection sinks, no external resources', () => {
  const names = readdirSync(ASSETS);
  for (const n of ['app.css', 'favicon.svg', 'icons.js', 'common.js', 'login.js', 'gallery.js', 'viewer.js']) {
    assert.ok(names.includes(n), `asset ${n}`);
  }
  for (const name of names) {
    assert.match(name, ASSET_NAME, `asset name ${name}`);
    const src = asset(name);
    const external = src.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.doesNotMatch(external, /https?:\/\//, `${name} references no external URL`);
    if (!name.endsWith('.js')) continue;
    execFileSync(process.execPath, ['--check', fileURLToPath(new URL(name, ASSETS))]);
    assert.doesNotMatch(src, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write/, `${name} builds DOM safely`);
    assert.ok(!src.includes(LS) && !src.includes(PS), `${name} has no raw U+2028/U+2029`);
  }
  const css = asset('app.css');
  assert.doesNotMatch(css, /@import|url\(/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test('every element id the client scripts look up exists in its page', () => {
  const idsIn = (src) => [...src.matchAll(/(?:\$|getElementById)\('([\w-]+)'\)/g)].map((m) => m[1]);
  const pages = {
    'login.js': renderLoginPage({ next: '/', assetVersion: '1' }),
    'gallery.js': renderGalleryPage({ assetVersion: '1', publicUrl: 'https://a.example' }),
    // With cover pictures on, so the link-preview box (#lp …) is there too.
    'viewer.js': renderViewerPage({ assetVersion: '1', data: { ...viewerData(), cover: { enabled: true, state: 'ready', scene: '', off: false, picture: null, preview: '/a/x/og.png?v=1' } } }),
  };
  for (const [script, html] of Object.entries(pages)) {
    const ids = idsIn(asset(script));
    assert.ok(ids.length > 0, `${script} looks up ids`);
    for (const id of ids) assert.ok(html.includes(`id="${id}"`), `${script}: #${id} exists`);
  }
  for (const script of ['gallery.js', 'viewer.js']) {
    for (const id of ['toast', 'sa-icons']) assert.ok(pages[script].includes(`id="${id}"`), `${script} page has #${id}`);
  }
});

test('renderViewerPage: the link-preview box (cover pictures) for the owner', () => {
  const page = (cover, extra = {}) => renderViewerPage({ assetVersion: '1', data: { ...viewerData(), ...extra, cover } });
  // Off on the server, or not the owner: no box.
  assert.doesNotMatch(page(null), /id="lp"/);
  assert.doesNotMatch(page({ enabled: false, state: 'disabled' }), /id="lp"/);
  const ready = page({ enabled: true, state: 'ready', scene: '', off: false, preview: '/a/x/og.png?v=abc', picture: { scene: HOSTILE, source: 'model' } });
  assertNoRawHostile(ready);
  assert.match(ready, /<img class="lp-img" id="lp-img" src="\/a\/x\/og\.png\?v=abc"/);
  assert.match(ready, /<p class="lp-status" id="lp-status" role="status" aria-live="polite">Picture: &lt;\/script&gt;/);
  assert.match(ready, /id="lp-new" type="button">/);
  assert.match(ready, />Remove picture</);
  const busy = page({ enabled: true, state: 'drawing', off: false, preview: '/a/x/og.png?v=1' });
  assert.match(busy, /class="lp is-busy"/);
  assert.match(busy, /id="lp-new" type="button" disabled>/);
  assert.match(busy, /Drawing a picture…/);
  const off = page({ enabled: true, state: 'off', off: true, preview: '/a/x/og.png?v=1' });
  assert.match(off, />Add picture</);
  assert.match(off, /No picture on the card\./);
  assert.match(page({ enabled: true, state: 'failed', error: 'out of memory', preview: '/a/x/og.png?v=1' }), /Couldn&#39;t draw a picture: out of memory|Couldn't draw a picture: out of memory/);
  // Only a same-origin path is used as the image.
  assert.doesNotMatch(page({ enabled: true, state: 'ready', preview: 'javascript:alert(1)' }), /id="lp-img"/);
  assert.doesNotMatch(page({ enabled: true, state: 'ready', preview: '//evil.example/x.png' }), /id="lp-img"/);
});

test('coverText: viewer.js uses the same wording', () => {
  const src = asset('viewer.js');
  for (const c of [
    { state: 'ready', picture: { scene: 'X' } }, { state: 'ready' }, { state: 'queued' }, { state: 'drawing' },
    { state: 'failed', error: 'X' }, { state: 'off' }, { state: 'disabled' }, { state: 'missing' },
  ]) {
    const text = coverText(c).replace(/X$/, '');
    assert.ok(src.includes(text), `viewer.js says "${text}"`);
  }
});

test('renderViewerPage: link-preview tags are escaped and need absolute http(s) URLs', () => {
  const data = viewerData();
  data.artifact.title = HOSTILE;
  data.artifact.description = '';
  data.preview = { image: 'https://a.example/a/x/og.png?v=1&b="2"', details: HOSTILE };
  let html = renderViewerPage({ assetVersion: '1', data });
  assertNoRawHostile(html);
  assert.ok(html.includes('<meta property="og:image" content="https://a.example/a/x/og.png?v=1&amp;b=&quot;2&quot;">'));
  assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.match(html, /<meta property="og:description" content="&lt;\/script&gt;/);
  data.preview = { image: 'javascript:alert(1)', details: 'x' };
  html = renderViewerPage({ assetVersion: '1', data });
  assert.doesNotMatch(html, /og:image"/);
  assert.ok(html.includes('<meta name="twitter:card" content="summary">'));
});
