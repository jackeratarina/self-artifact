// Server-side HTML for the self-artifact web UI.
// Every dynamic string goes through esc(); the only inline <script> element is the viewer's
// JSON data block (CSP: script-src 'self'). Assets are referenced as /assets/<name>?v=<assetVersion>.
import { readFileSync } from 'node:fs';

const PRODUCT = 'self-artifact';
const IFRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
const IFRAME_ALLOW = 'fullscreen; clipboard-write; autoplay; picture-in-picture';
const TINTS = 6;
const TINT_SOLID = ['#b4532f', '#a16207', '#4d7c0f', '#0f766e', '#2f56c9', '#7e3bc4'];
const CLIENT_ICONS = ['link', 'lock', 'globe', 'check', 'copy', 'key'];

// ------------------------------------------------------------------ escaping

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

// JSON safe inside <script type="application/json">: "<", ">", "&", U+2028, U+2029 → \uXXXX.
function jsonForScript(value) {
  return JSON.stringify(value ?? null).replace(/[<>&\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// `next` must be a local path: starts with "/", not "//" or "/\" (and no control chars).
function localPath(next) {
  const s = typeof next === 'string' ? next : '';
  if (!s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f]/.test(s)) return '/';
  return s;
}

// Only root-relative or http(s) URLs end up in href/src attributes.
function safeUrl(url, fallback) {
  const s = String(url ?? '');
  return /^(?:\/(?![/\\])|https?:\/\/)/i.test(s) ? s : fallback;
}

function toInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function assetUrl(name, assetVersion) {
  const v = assetVersion == null || assetVersion === '' ? '0' : String(assetVersion);
  return `/assets/${name}?v=${encodeURIComponent(v)}`;
}

// ------------------------------------------------------------ artifact icons

// The icon word → emoji map lives in assets/icons.js (shared with the client); parse its JSON.
const ICONS = loadIcons();

function loadIcons() {
  try {
    const src = readFileSync(new URL('./assets/icons.js', import.meta.url), 'utf8');
    const m = src.match(/\/\* icons:begin \*\/([\s\S]*?)\/\* icons:end \*\//);
    const map = m ? JSON.parse(m[1]) : null;
    return map && typeof map === 'object' ? map : {};
  } catch {
    return {};
  }
}

function iconEmoji(word) {
  const key = String(word ?? '').trim().toLowerCase();
  return Object.hasOwn(ICONS, key) ? ICONS[key] : '';
}

// Same algorithm as SA.tintIndex in assets/icons.js.
export function tintIndex(seed) {
  const s = String(seed ?? '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % TINTS;
}

// Same algorithm as SA.initialOf in assets/icons.js.
export function initialOf(title) {
  const s = String(title ?? '').trim();
  const m = s.match(/[\p{L}\p{N}]/u);
  return (m ? m[0] : (Array.from(s)[0] || '?')).toUpperCase();
}

function tileHtml(artifact, size, id) {
  const emoji = iconEmoji(artifact.icon);
  const cls = `tile${size ? ` tile-${size}` : ''}${emoji ? ' tile-emoji' : ''}`;
  const idAttr = id ? ` id="${esc(id)}"` : '';
  if (emoji) return `<span class="${cls}"${idAttr} aria-hidden="true">${esc(emoji)}</span>`;
  const tint = tintIndex(artifact.id || artifact.title);
  return `<span class="${cls}"${idAttr} data-tint="${tint}" aria-hidden="true">${esc(initialOf(artifact.title))}</span>`;
}

// Per-artifact favicon: the emoji, or the initial on a solid tint, as an SVG data URI.
function faviconUri(artifact) {
  const emoji = iconEmoji(artifact.icon);
  let svg;
  if (emoji) {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">${esc(emoji)}</text></svg>`;
  } else {
    const fill = TINT_SOLID[tintIndex(artifact.id || artifact.title)];
    svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
      `<rect width="100" height="100" rx="24" fill="${fill}"/>` +
      '<text x="50" y="50" dy=".35em" text-anchor="middle" font-family="system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif" font-size="60" font-weight="700" fill="#fff">' +
      `${esc(initialOf(artifact.title))}</text></svg>`;
  }
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// ------------------------------------------------------------------ UI icons

const UI_ICONS = {
  back: '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  more: '<path d="M5 12h.01"/><path d="M12 12h.01"/><path d="M19 12h.01"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  trash: '<path d="M3 6h18"/><path d="m19 6-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
  pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  printer: '<path d="M6 9V3h12v6"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8" rx="1"/>',
  doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h6"/>',
  archive: '<rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  key: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
};

function uiIcon(name, extraClass) {
  return `<svg class="i i-${name}${extraClass ? ` ${extraClass}` : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${UI_ICONS[name]}</svg>`;
}

// Client scripts clone icons from here (SA.icon) instead of building SVG markup.
function iconTemplate() {
  return `<template id="sa-icons">${CLIENT_ICONS.map((n) => uiIcon(n).replace('<svg ', `<svg data-icon="${n}" `)).join('')}</template>`;
}

const MARK = '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">' +
  '<rect class="mark-bg" width="32" height="32" rx="8"/>' +
  '<rect class="mark-back" x="11.5" y="6.5" width="13" height="16" rx="2.5"/>' +
  '<rect class="mark-front" x="7.5" y="9.5" width="13" height="16" rx="2.5"/>' +
  '<path class="mark-lines" d="M10.5 15h7M10.5 18.5h7M10.5 22h4"/></svg>';

function timeHtml(iso, cls) {
  const t = Date.parse(iso);
  const fallback = Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
  return `<time class="${cls}" datetime="${esc(iso)}" data-rel>${esc(fallback)}</time>`;
}

// ------------------------------------------------------------ document shell

function documentHtml({ title, assetVersion, htmlClass, bodyClass, head = '', body, scripts = [], favicon }) {
  const icon = favicon || assetUrl('favicon.svg', assetVersion);
  return `<!doctype html>
<html lang="en"${htmlClass ? ` class="${htmlClass}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f7f5">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151514">
<title>${esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="${esc(icon)}">
<link rel="stylesheet" href="${esc(assetUrl('app.css', assetVersion))}">
${head}</head>
<body class="${bodyClass}">
${body}
${scripts.map((name) => `<script src="${esc(assetUrl(name, assetVersion))}"></script>`).join('\n')}
</body>
</html>
`;
}

const SCRIPTS_BASE = ['icons.js', 'common.js'];

// -------------------------------------------------------------------- login

export function renderLoginPage({ next, error, assetVersion } = {}) {
  const body = `<main class="center-page">
<div class="panel">
<div class="brand">${MARK}<span>${PRODUCT}</span></div>
<h1 class="panel-title">Sign in</h1>
<p class="panel-sub">Enter your access token to manage your artifacts.</p>
<form class="panel-form" id="login-form" method="post" action="/api/login" data-next="${esc(localPath(next))}" novalidate>
<input class="visually-username" type="text" name="username" value="${PRODUCT}" autocomplete="username" tabindex="-1" aria-hidden="true">
<div class="field">
<label class="label" for="secret">Access token</label>
<input class="input" id="secret" name="secret" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus aria-describedby="login-error"${error ? ' aria-invalid="true"' : ''}>
</div>
<p class="form-error" id="login-error" role="alert"${error ? '' : ' hidden'}>${esc(error)}</p>
<button class="btn btn-primary btn-block" id="login-submit" type="submit">Sign in</button>
</form>
<p class="panel-hint">The token is the server's <code>ADMIN_TOKEN</code> (or <code>ADMIN_PASSWORD</code>, if one is set).</p>
<p class="panel-hint">Connecting an AI agent? Have it read <a href="/skill.md">/skill.md</a> to learn how to publish here.</p>
<noscript><p class="noscript">Signing in needs JavaScript.</p></noscript>
</div>
</main>`;
  return documentHtml({
    title: `Sign in · ${PRODUCT}`,
    assetVersion,
    bodyClass: 'login-page',
    body,
    scripts: ['login.js'],
  });
}

// -------------------------------------------------------------------- error

const ERROR_TITLES = {
  400: 'Bad request',
  401: 'Sign in required',
  403: 'Access denied',
  404: 'Not found',
  405: 'Method not allowed',
  410: 'Gone',
  413: 'Too large',
  429: 'Too many requests',
  500: 'Something went wrong',
  503: 'Service unavailable',
};

export function renderErrorPage({ status, title, message, assetVersion, showLogin } = {}) {
  const code = status == null ? '' : String(status);
  const heading = title || ERROR_TITLES[code] || 'Something went wrong';
  const body = `<main class="center-page">
<div class="panel">
<div class="brand">${MARK}<span>${PRODUCT}</span></div>
${code ? `<p class="status-code">Error ${esc(code)}</p>\n` : ''}<h1 class="panel-title">${esc(heading)}</h1>
${message ? `<p class="panel-sub">${esc(message)}</p>\n` : ''}<div class="panel-actions">
${showLogin ? '<a class="btn btn-primary" href="/login">Sign in</a>\n' : ''}<a class="btn${showLogin ? '' : ' btn-primary'}" href="/">Go to gallery</a>
</div>
</div>
</main>`;
  return documentHtml({
    title: `${code ? `${code} ` : ''}${heading} · ${PRODUCT}`,
    assetVersion,
    bodyClass: 'error-page',
    body,
  });
}

// ----------------------------------------------------------------- passcode

/**
 * The form a link viewer sees instead of a passcode-protected artifact. It names nothing about
 * the artifact; `preview.image` is the generic "protected" card. Works without JavaScript:
 * a plain form POST to `action` (the page's own path).
 */
export function renderPasscodePage({ assetVersion, action, error, loginUrl, shareUrl, preview } = {}) {
  const title = 'Protected artifact';
  const description = 'Ask the person who shared it for the passcode.';
  const body = `<main class="center-page">
<div class="panel">
<div class="brand">${MARK}<span>${PRODUCT}</span></div>
<span class="lock-mark" aria-hidden="true">${uiIcon('lock')}</span>
<h1 class="panel-title">This artifact is protected</h1>
<p class="panel-sub">Enter the passcode to view it. If you don't have it, ask the person who shared the link.</p>
<form class="panel-form" id="passcode-form" method="post" action="${esc(localPath(action))}">
<div class="field">
<label class="label" for="passcode">Passcode</label>
<input class="input" id="passcode" name="passcode" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus aria-describedby="passcode-error"${error ? ' aria-invalid="true"' : ''}>
</div>
<p class="form-error" id="passcode-error" role="alert"${error ? '' : ' hidden'}>${esc(error)}</p>
<button class="btn btn-primary btn-block" type="submit">Open</button>
</form>
<p class="panel-hint">Is this your artifact? <a href="${esc(localPath(loginUrl))}">Sign in</a> to open it without the passcode.</p>
</div>
</main>`;
  return documentHtml({
    title: `Passcode required · ${PRODUCT}`,
    assetVersion,
    bodyClass: 'passcode-page',
    head: previewMeta({ title, description, preview, url: shareUrl }),
    body,
  });
}

// ------------------------------------------------------------------ gallery

function commandHtml(text) {
  return `<div class="cmd"><code>${esc(text)}</code><button class="btn btn-ghost btn-xs" type="button" data-copy="${esc(text)}" title="Copy command">Copy</button></div>`;
}

export function renderGalleryPage({ assetVersion, publicUrl } = {}) {
  const server = String(publicUrl ?? '').replace(/\/+$/, '') || 'https://your-server';
  const skeleton = '<li class="skel-card"><span class="skel skel-tile"></span><span class="skel skel-w60"></span>' +
    '<span class="skel skel-w90"></span><span class="skel skel-w40"></span></li>';
  const body = `<header class="topbar">
<div class="topbar-inner container">
<a class="brand" href="/">${MARK}<span>${PRODUCT}</span></a>
<form class="search" id="search-form" role="search" action="/" method="get">
${uiIcon('search', 'search-icon')}
<input class="search-input" id="search" name="q" type="search" placeholder="Search artifacts" aria-label="Search artifacts" autocomplete="off" spellcheck="false" enterkeyhint="search">
<kbd class="search-kbd" aria-hidden="true">/</kbd>
</form>
<button class="btn btn-ghost btn-sm sign-out" id="sign-out" type="button">${uiIcon('logout')}<span>Sign out</span></button>
</div>
</header>
<main class="container" id="gallery">
<div class="page-head"><h1 class="page-title">Artifacts</h1><span class="count" id="count" aria-live="polite"></span></div>
<ul class="grid" id="state-loading" aria-hidden="true">${skeleton.repeat(6)}</ul>
<ul class="grid" id="grid" aria-label="Artifacts" hidden></ul>
<div class="state-box state-error" id="state-error" role="alert" hidden>
<p class="state-title">Couldn't load your artifacts</p>
<p class="state-text" id="state-error-msg"></p>
<button class="btn btn-sm" id="retry" type="button">Try again</button>
</div>
<div class="state-box" id="state-nomatch" hidden>
<p class="state-title">No artifacts match “<span id="state-nomatch-q"></span>”</p>
<p class="state-text">Search looks at titles, descriptions and ids.</p>
<button class="btn btn-sm" id="clear-search" type="button">Clear search</button>
</div>
<section class="empty" id="state-empty" aria-labelledby="empty-title" hidden>
${MARK}
<h2 class="empty-title" id="empty-title">Publish your first artifact</h2>
<p class="empty-lead">Write an HTML page, publish it with one command and get a private link on this server. Publishing the same file again updates that link with a new version.</p>
<ol class="steps">
<li class="step"><span class="step-n">1</span><div class="step-body"><p class="step-title">Connect the CLI to this server</p>${commandHtml(`self-artifact login --server ${server}`)}</div></li>
<li class="step"><span class="step-n">2</span><div class="step-body"><p class="step-title">Publish a page</p>${commandHtml('self-artifact publish page.html')}</div></li>
</ol>
<p class="empty-note">Using Claude Code? Add the MCP server with <code>claude mcp add self-artifact -- self-artifact mcp</code> and ask Claude to publish a page. It calls the <code>publish_artifact</code> tool and hands you the link. Any other agent can learn the workflow from <a href="/skill.md">${esc(server)}/skill.md</a>.</p>
</section>
<noscript><p class="noscript">The gallery needs JavaScript.</p></noscript>
</main>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
${iconTemplate()}`;
  return documentHtml({
    title: `Artifacts · ${PRODUCT}`,
    assetVersion,
    bodyClass: 'gallery-page',
    body,
    scripts: [...SCRIPTS_BASE, 'gallery.js'],
  });
}

// ------------------------------------------------------------------- viewer

function visibilityOption(value, name, desc, icon, checked) {
  return `<label class="vis-opt"><input type="radio" name="visibility" value="${value}"${checked ? ' checked' : ''}>` +
    `<span class="vis-ico">${uiIcon(icon)}</span>` +
    `<span class="vis-txt"><span class="vis-name">${esc(name)}</span><span class="vis-desc" id="vis-desc-${value}">${esc(desc)}</span></span></label>`;
}

// Share texts; assets/viewer.js keeps the same wording when sharing or the passcode change.
export function shareTexts(shared, passcode) {
  return {
    button: shared ? (passcode ? 'Anyone with the link and the passcode can view' : 'Anyone with the link can view') : 'Private — only you',
    icon: shared ? (passcode ? 'key' : 'globe') : 'lock',
    linkDesc: passcode ? 'Can view the latest version after entering the passcode' : 'Can view the latest version, no sign-in needed',
    passcode: passcode ? (shared ? 'On: viewers must enter it' : 'On: needed once you share the link') : 'Off',
    hint: shared
      ? (passcode
        ? 'Anyone with the link and the passcode can view the latest version. Send the passcode separately from the link. To shut out people who know it, change it or switch back to Private.'
        : 'Anyone with the link can view the latest version. Switch back to Private to revoke access.')
      : (passcode
        ? 'Only you can open this link. Once you share it, viewers will need the passcode.'
        : 'Only you can open this link. Others are asked to sign in.'),
  };
}

function passcodeBox(passcode, texts) {
  return `<div class="pc-box${passcode ? ' is-on' : ''}" id="pc-box">
<div class="pc-row">
<span class="vis-ico pc-ico">${uiIcon('key')}</span>
<span class="vis-txt"><span class="vis-name">Passcode</span><span class="vis-desc" id="pc-desc">${esc(texts.passcode)}</span></span>
<span class="pc-actions">
<button class="btn btn-sm" id="pc-set" type="button">${passcode ? 'Change' : 'Set'}</button>
<button class="btn btn-ghost btn-sm" id="pc-remove" type="button"${passcode ? '' : ' hidden'}>Remove</button>
</span>
</div>
<form class="pc-form" id="pc-form" hidden novalidate>
<label class="sr-only" for="pc-input">New passcode</label>
<input class="input input-sm" id="pc-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="New passcode" enterkeyhint="done">
<button class="btn btn-primary btn-sm" id="pc-save" type="submit">Save</button>
<button class="btn btn-ghost btn-sm" id="pc-cancel" type="button">Cancel</button>
</form>
</div>`;
}

/**
 * Export menu items (export.js): PDF and Markdown for everyone who can view the artifact, the
 * source files as a .zip only for the owner (zipUrl).
 */
function exportItems(zipUrl, { head = true } = {}) {
  return `${head ? '<div class="menu-head" role="presentation">Export</div>\n' : ''}<button class="menu-item" id="exp-pdf" type="button" role="menuitem">${uiIcon('printer')}<span>PDF document (.pdf)</span></button>
<button class="menu-item" id="exp-md" type="button" role="menuitem">${uiIcon('doc')}<span>Markdown (.md)</span></button>
${zipUrl ? `<a class="menu-item" id="exp-zip" role="menuitem" href="${esc(zipUrl)}" download>${uiIcon('archive')}<span>Source files (.zip)</span></a>\n` : ''}`;
}

// Cover-picture texts; assets/viewer.js keeps the same wording when the state changes.
export function coverText(cover) {
  const c = cover && typeof cover === 'object' ? cover : {};
  switch (c.state) {
    case 'ready': return c.picture && c.picture.scene ? `Picture: ${c.picture.scene}` : 'Picture ready';
    case 'queued':
    case 'drawing': return 'Drawing a picture… This takes about 10 seconds.';
    case 'failed': return `Couldn't draw a picture: ${c.error || 'unknown error'}`;
    case 'off': return 'No picture on the card.';
    case 'disabled': return 'Cover pictures are turned off on this server.';
    default: return 'No picture yet. One will be drawn shortly.';
  }
}

/** The link-preview card with its cover picture and controls (owner, cover pictures set up). */
function previewBox(cover) {
  if (!cover || typeof cover !== 'object' || !cover.enabled) return '';
  const src = safeUrl(cover.preview, '');
  const busy = cover.state === 'queued' || cover.state === 'drawing';
  return `<div class="lp${busy ? ' is-busy' : ''}" id="lp">
<p class="lp-title">Link preview</p>
${src ? `<img class="lp-img" id="lp-img" src="${esc(src)}" alt="The card shown where the link is shared" width="1200" height="630" decoding="async">` : ''}
<p class="lp-status" id="lp-status" role="status" aria-live="polite">${esc(coverText(cover))}</p>
<div class="lp-actions">
<button class="btn btn-sm" id="lp-new" type="button"${busy ? ' disabled' : ''}>${uiIcon('refresh')}<span>New picture</span></button>
<button class="btn btn-ghost btn-sm" id="lp-off" type="button">${cover.off ? 'Add picture' : 'Remove picture'}</button>
</div>
</div>`;
}

function ownerBar({ id, title, tile, current, latest, versions, shared, passcode, rawUrl, shareUrl, cover }) {
  const base = `/a/${encodeURIComponent(id)}`;
  const items = versions
    .map((v) => ({ ...v, n: toInt(v && v.version) }))
    .filter((v) => v.n)
    .sort((x, y) => y.n - x.n)
    .map((v) => `<a class="menu-item version-item" role="menuitem" href="${esc(`${base}?v=${v.n}`)}"${v.n === current ? ' aria-current="page"' : ''}>` +
      `${uiIcon('check', 'vi-check')}<span class="vi-num">v${v.n}</span><span class="vi-label">${esc(v.label || '')}</span>` +
      `${v.n === latest ? '<span class="vi-tag">Latest</span>' : ''}${timeHtml(v.createdAt, 'vi-time')}</a>`)
    .join('\n');
  const texts = shareTexts(shared, passcode);
  return `<header class="vbar">
<a class="icon-btn vbar-back" href="/" aria-label="All artifacts" title="All artifacts">${uiIcon('back')}</a>
<div class="vbar-title">
${tile}
<h1 class="vbar-h1"><button class="title-btn" id="title-btn" type="button" title="${esc(title)} — click to rename"><span class="title-text" id="title-text">${esc(title)}</span></button></h1>
<form class="title-form" id="title-form" hidden><input class="input title-input" id="title-input" type="text" maxlength="200" aria-label="Artifact title" autocomplete="off" spellcheck="false" enterkeyhint="done"></form>
</div>
<div class="vbar-actions">
<div class="pop-wrap">
<button class="btn btn-ghost btn-sm version-btn" id="version-btn" type="button" aria-haspopup="menu" aria-controls="version-menu" title="Version history">${uiIcon('history')}<span class="version-cur">v${current}</span>${latest > 1 ? `<span class="version-of">of ${latest}</span>` : ''}${uiIcon('chevron')}</button>
<div class="popover menu version-menu" id="version-menu" role="menu" aria-label="Versions" hidden>
<div class="menu-head" role="presentation">Versions</div>
${items}
</div>
</div>
<div class="pop-wrap">
<button class="btn btn-primary btn-sm share-btn${shared ? ' is-shared' : ''}" id="share-btn" type="button" aria-haspopup="dialog" aria-controls="share-pop" title="${esc(texts.button)}"><span class="share-icon">${uiIcon(texts.icon)}</span><span class="btn-text">Share</span></button>
<div class="popover share-pop" id="share-pop" role="dialog" aria-labelledby="share-title" hidden>
<p class="pop-title" id="share-title">Share</p>
<fieldset class="vis-group">
<legend class="sr-only">Who can view this artifact</legend>
${visibilityOption('private', 'Private', 'Only you', 'lock', !shared)}
${visibilityOption('link', 'Anyone with the link', texts.linkDesc, 'globe', shared)}
</fieldset>
${passcodeBox(passcode, texts)}
<p class="share-status" id="share-status" role="status" aria-live="polite"></p>
<div class="share-link">
<input class="input input-sm" id="share-url" type="text" readonly value="${esc(shareUrl)}" aria-label="Share link">
<button class="btn btn-sm copy-btn" id="copy-link" type="button"><span class="copy-icon">${uiIcon('copy')}</span><span class="btn-text">Copy link</span></button>
</div>
<p class="share-hint" id="share-hint">${esc(texts.hint)}</p>
${previewBox(cover)}</div>
</div>
<a class="btn btn-ghost btn-sm hide-narrow" href="${esc(rawUrl)}" target="_blank" rel="noopener">${uiIcon('external')}<span>Open full page</span></a>
<div class="pop-wrap">
<button class="icon-btn" id="more-btn" type="button" aria-haspopup="menu" aria-controls="more-menu" aria-label="More actions" title="More actions">${uiIcon('more')}</button>
<div class="popover menu" id="more-menu" role="menu" aria-label="More actions" hidden>
<button class="menu-item" id="act-rename" type="button" role="menuitem">${uiIcon('pencil')}<span>Rename</span></button>
<button class="menu-item" id="act-copy" type="button" role="menuitem">${uiIcon('link')}<span>Copy link</span></button>
<a class="menu-item only-narrow" role="menuitem" href="${esc(rawUrl)}" target="_blank" rel="noopener">${uiIcon('external')}<span>Open full page</span></a>
<div class="menu-sep" role="separator"></div>
${exportItems(`/api/artifacts/${encodeURIComponent(id)}/zip?version=${current}`)}<div class="menu-sep" role="separator"></div>
<button class="menu-item menu-danger" id="act-delete" type="button" role="menuitem">${uiIcon('trash')}<span>Delete…</span></button>
</div>
</div>
</div>
</header>
${current < latest ? `<div class="vnotice" role="status">${uiIcon('history')}<span>Viewing v${current} — latest is v${latest}</span><a href="${esc(base)}">View latest</a></div>\n` : ''}`;
}

function viewerBar({ title, tile, rawUrl }) {
  return `<header class="vbar">
<div class="vbar-title">
${tile}
<h1 class="vbar-h1"><span class="title-text" title="${esc(title)}">${esc(title)}</span></h1>
</div>
<div class="vbar-actions">
<div class="pop-wrap">
<button class="btn btn-ghost btn-sm lv-export" id="export-btn" type="button" aria-haspopup="menu" aria-controls="export-menu" aria-label="Export" title="Export">${uiIcon('download')}<span class="btn-text">Export</span></button>
<div class="popover menu" id="export-menu" role="menu" aria-label="Export" hidden>
${exportItems(null, { head: false })}</div>
</div>
<a class="btn btn-ghost btn-sm lv-open" href="${esc(rawUrl)}" target="_blank" rel="noopener" aria-label="Open full page" title="Open full page">${uiIcon('external')}<span class="btn-text">Open full page</span></a>
<span class="powered" title="Published with ${PRODUCT}">${MARK}<span class="powered-text">${PRODUCT}</span></span>
</div>
</header>
`;
}

function deleteDialog(title) {
  return `<dialog class="dialog" id="delete-dialog" aria-labelledby="delete-title" aria-describedby="delete-text">
<div class="dialog-body">
<h2 class="dialog-title" id="delete-title">Delete this artifact?</h2>
<p class="dialog-text" id="delete-text">“<span id="delete-name">${esc(title)}</span>”, all of its versions and its share link will be permanently deleted. This can't be undone.</p>
<p class="form-error" id="delete-error" role="alert" hidden></p>
<div class="dialog-actions">
<button class="btn" id="delete-cancel" type="button">Cancel</button>
<button class="btn btn-danger" id="delete-confirm" type="button">Delete</button>
</div>
</div>
</dialog>
`;
}

/**
 * Link-preview tags (Open Graph + Twitter) for the viewer page. `preview` comes from the server:
 * { image: absolute URL of /a/<id>/og.png, details: "Updated … · Version …" }.
 */
function previewMeta({ title, description, preview, url }) {
  const p = preview && typeof preview === 'object' ? preview : {};
  const image = /^https?:\/\//i.test(String(p.image ?? '')) ? String(p.image) : '';
  const pageUrl = /^https?:\/\//i.test(String(url ?? '')) ? String(url) : '';
  const summary = description || String(p.details ?? '');
  const tags = [
    ['name', 'description', summary],
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', PRODUCT],
    ['property', 'og:title', title],
    ['property', 'og:description', summary],
    ['property', 'og:url', pageUrl],
    ['property', 'og:image', image],
    ['property', 'og:image:type', image && 'image/png'],
    ['property', 'og:image:width', image && '1200'],
    ['property', 'og:image:height', image && '630'],
    ['property', 'og:image:alt', image && title],
    ['name', 'twitter:card', image ? 'summary_large_image' : 'summary'],
    ['name', 'twitter:title', title],
    ['name', 'twitter:description', summary],
    ['name', 'twitter:image', image],
  ];
  return tags.filter(([, , v]) => v).map(([attr, key, v]) => `<meta ${attr}="${key}" content="${esc(v)}">\n`).join('');
}

export function renderViewerPage({ assetVersion, data } = {}) {
  const d = data && typeof data === 'object' ? data : {};
  const a = d.artifact && typeof d.artifact === 'object' ? d.artifact : {};
  const isOwner = d.isOwner === true;
  const id = String(a.id ?? '');
  const title = String(a.title || 'Untitled');
  const description = String(a.description || '');
  const latest = toInt(a.latest) || 1;
  const current = toInt(d.version && d.version.version) || latest;
  const shared = a.visibility === 'link';
  const passcode = a.hasPasscode === true;
  const rawUrl = safeUrl(d.rawUrl, `/a/${encodeURIComponent(id)}/raw`);
  const contentSrc = safeUrl(d.contentSrc, 'about:blank');
  const tile = tileHtml({ ...a, title }, 'sm', 'title-tile');

  const bar = isOwner
    ? ownerBar({
      id, title, tile, current, latest, shared, passcode, rawUrl,
      versions: Array.isArray(d.versions) ? d.versions : [],
      shareUrl: String(d.shareUrl ?? ''),
      cover: d.cover,
    })
    : viewerBar({ title, tile, rawUrl });

  const body = `${bar}<main class="frame-wrap">
<iframe class="artifact-frame" id="artifact-frame" src="${esc(contentSrc)}" title="${esc(title)}" sandbox="${IFRAME_SANDBOX}" allow="${IFRAME_ALLOW}"></iframe>
</main>
${isOwner ? deleteDialog(title) : ''}<div class="toast" id="toast" role="status" aria-live="polite"></div>
${iconTemplate()}
<script type="application/json" id="sa-data">${jsonForScript(d)}</script>`;

  const head = previewMeta({ title, description, preview: d.preview, url: d.shareUrl });

  return documentHtml({
    title,
    assetVersion,
    htmlClass: 'viewer-root',
    bodyClass: 'viewer',
    head,
    body,
    favicon: faviconUri({ ...a, title }),
    scripts: [...SCRIPTS_BASE, 'viewer.js', 'markdown.js', 'export.js'],
  });
}
