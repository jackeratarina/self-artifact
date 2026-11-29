// HTML routes (/, /login, /a/<id>, /a/<id>/raw, /a/<id>/og.png), static assets, favicon, health check.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import * as pages from '../web/pages.js';
import { notFound, methodNotAllowed, send, redirect, escapeHtml, HTML_NO_STORE } from './http.js';
import { ID_RE, VERSION_RE } from './validate.js';
import { contentUrl } from './tokens.js';
import { ASSET_TYPES } from './mime.js';
import { rateLimited } from './auth.js';
import { renderCard } from './og/card.js';

const ASSET_RE = /^[a-z0-9][a-z0-9._-]*\.(css|js|svg|png|ico|woff2)$/;
const VIEWER_RE = /^\/a\/([^/]+)(\/|\/raw|\/og\.png)?$/;

// The agent guide at /skill.md: skills/self-artifact/SKILL.md (a Claude Code skill file) with its
// example server URL replaced by this server's PUBLIC_URL. Public on purpose: instructions, no secrets.
const AGENT_GUIDE_FILE = new URL('../../skills/self-artifact/SKILL.md', import.meta.url);
const AGENT_GUIDE_EXAMPLE_URL = 'https://artifact.example.com';
let agentGuideSource = null;

const TITLES = {
  400: 'Bad request',
  401: 'Sign in required',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Too large',
  429: 'Too many attempts',
  500: 'Something went wrong',
};

const NEXT_BASE = new URL('http://sa.invalid/');

/**
 * `next` must stay on this site. Beyond the raw checks (starts with "/", not "//" or "/\", no
 * control characters or backslashes) it is normalized exactly like a browser would resolve it,
 * which collapses dot segments ("/..//evil.example/", "/%2e%2e//x", "/a/..//x" → "//…"): the
 * result must keep our origin and its path must not start with "//". Returns the normalized,
 * percent-encoded `pathname + search + hash` (header-safe ASCII), else "/".
 */
export function sanitizeNext(v) {
  if (typeof v !== 'string' || v === '' || v.length > 2048) return '/';
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(v)) return '/';
  let u;
  try {
    u = new URL(v, NEXT_BASE);
  } catch {
    return '/';
  }
  if (u.origin !== NEXT_BASE.origin) return '/';
  if (u.pathname.startsWith('//') || u.pathname.includes('\\')) return '/';
  return u.pathname + u.search + u.hash;
}

function html(res, status, body, headers = {}) {
  send(res, status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': HTML_NO_STORE, ...headers }, body);
}

export function renderError(app, { status, message, showLogin }) {
  const title = TITLES[status] || 'Error';
  try {
    return pages.renderErrorPage({ status, title, message, assetVersion: app.version, showLogin: Boolean(showLogin) });
  } catch (err) {
    app.logger.error(`renderErrorPage failed: ${err.stack || err}`);
    return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
      `<body><h1>${escapeHtml(status)} ${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
  }
}

function loginRedirect(res, next) {
  redirect(res, 302, `/login?next=${encodeURIComponent(next)}`);
}

async function serveAgentGuide(app, res) {
  if (agentGuideSource === null) {
    try {
      agentGuideSource = await fsp.readFile(AGENT_GUIDE_FILE, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') throw notFound('The agent guide is not installed on this server.');
      throw err;
    }
  }
  const body = agentGuideSource.replaceAll(AGENT_GUIDE_EXAMPLE_URL, app.settings.publicUrl.replace(/\/+$/, ''));
  send(res, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'X-Robots-Tag': 'noindex',
  }, body);
}

async function serveAssetFile(app, res, name, type) {
  const file = path.join(app.assetsDir, name);
  if (path.dirname(file) !== path.resolve(app.assetsDir)) throw notFound();
  let buf;
  try {
    buf = await fsp.readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR') throw notFound();
    throw err;
  }
  send(res, 200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' }, buf);
}

function viewerData(app, meta, ver, k, isOwner) {
  const s = app.settings;
  const preview = previewOf(app, meta);
  const versionInfo = (v) => ({ version: v.version, createdAt: v.createdAt, label: v.label, size: v.size });
  return {
    artifact: {
      id: meta.id,
      title: meta.title,
      description: meta.description,
      icon: meta.icon,
      visibility: meta.visibility,
      capabilities: { ...meta.capabilities },
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      latest: meta.latest,
      versionCount: meta.versions.length,
    },
    versions: isOwner ? meta.versions.map(versionInfo) : [versionInfo(ver)],
    version: { ...versionInfo(ver), entry: ver.entry },
    contentSrc: contentUrl(s, meta, ver.version, k, ver.entry),
    rawUrl: isOwner ? `/a/${meta.id}/raw?v=${ver.version}` : `/a/${meta.id}/raw`,
    shareUrl: `${s.publicUrl}/a/${meta.id}`,
    preview: { image: `${s.publicUrl}/a/${meta.id}/og.png?v=${preview.hash}`, details: preview.details },
    isOwner,
  };
}

// ---------------------------------------------------------------- link-preview card (Open Graph image)

// Dates on cards use the process time zone (TZ, default UTC), with the zone shown.
const CARD_DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
});
const PREVIEW_CACHE_MAX = 64;
const previewCache = new Map(); // key → { png, etag }, least recently used first

/** What the card shows, plus a short hash of it for the og:image URL and the ETag. */
export function previewOf(app, meta) {
  const latest = meta.versions[meta.versions.length - 1];
  const parts = [`Updated ${CARD_DATE.format(new Date(latest.createdAt))}`, `Version ${latest.version}`];
  if (latest.files.length > 1) parts.push(`${latest.files.length} files`);
  const details = parts.join(' · ');
  let host = '';
  try {
    host = new URL(app.settings.publicUrl).host;
  } catch { /* validated at startup */ }
  const card = {
    title: meta.title, description: meta.description || '', details, host,
    tint: pages.tintIndex(meta.id), initial: pages.initialOf(meta.title),
  };
  const key = JSON.stringify(card);
  const hash = crypto.createHash('sha256').update(key).digest('base64url').slice(0, 16);
  return { card, key, hash, details };
}

/**
 * GET /a/<id>/og.png: the card for link previews. Owner always; others only while the artifact is
 * shared by link (a private artifact's title never reaches link crawlers).
 */
function previewImage(app, req, res, ctx, id) {
  const ident = ctx.identity();
  if (ident.retryAfter > 0) throw rateLimited(ident.retryAfter);
  const meta = app.store.get(id);
  if (!meta || (!ident.owner && meta.visibility !== 'link')) throw notFound('This artifact does not exist or is not shared.');
  const { card, key, hash } = previewOf(app, meta);
  let entry = previewCache.get(key);
  if (entry) {
    previewCache.delete(key); // move to the most recently used end
  } else {
    entry = { png: renderCard(card), etag: `"og-${hash}"` };
    if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value);
  }
  previewCache.set(key, entry);
  const headers = { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600', ETag: entry.etag };
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === entry.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  send(res, 200, headers, entry.png);
}

function viewer(app, res, ctx, id, raw) {
  const ident = ctx.identity();
  if (ident.retryAfter > 0) throw rateLimited(ident.retryAfter);
  const meta = app.store.get(id);
  let ver;
  let k;
  if (ident.owner) {
    if (!meta) throw notFound('This artifact does not exist or was deleted.');
    const vRaw = ctx.query.get('v');
    if (vRaw !== null && vRaw !== '') {
      ver = VERSION_RE.test(vRaw) ? meta.versions.find((v) => v.version === Number(vRaw)) : undefined;
      if (!ver) throw notFound(`Version ${vRaw.slice(0, 20)} of this artifact does not exist.`);
    } else {
      ver = meta.versions[meta.versions.length - 1];
    }
    k = 'o';
  } else {
    if (!meta || meta.visibility !== 'link') return loginRedirect(res, raw ? `/a/${id}/raw` : `/a/${id}`);
    ver = meta.versions[meta.versions.length - 1];
    k = 'v';
  }
  if (raw) return redirect(res, 302, contentUrl(app.settings, meta, ver.version, k, ver.entry));
  const data = viewerData(app, meta, ver, k, ident.owner);
  return html(res, 200, pages.renderViewerPage({ assetVersion: app.version, data }));
}

export async function handlePage(app, req, res, ctx) {
  const p = ctx.path;
  const isGet = req.method === 'GET' || req.method === 'HEAD';

  if (p === '/healthz') {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8' }, 'ok');
  }
  if (p === '/skill.md') {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    return serveAgentGuide(app, res);
  }
  if (p.startsWith('/assets/') || p === '/favicon.ico') {
    ctx.kind = 'asset';
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    if (p === '/favicon.ico') return serveAssetFile(app, res, 'favicon.svg', 'image/svg+xml');
    const name = p.slice('/assets/'.length);
    if (!ASSET_RE.test(name)) throw notFound();
    return serveAssetFile(app, res, name, ASSET_TYPES[name.slice(name.lastIndexOf('.') + 1)]);
  }

  const viewerMatch = VIEWER_RE.exec(p);
  if (p !== '/' && p !== '/login' && !viewerMatch) throw notFound('There is nothing at this address.');
  if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);

  if (p === '/') {
    const ident = ctx.identity();
    if (ident.retryAfter > 0) throw rateLimited(ident.retryAfter);
    if (!ident.owner) return loginRedirect(res, '/');
    return html(res, 200, pages.renderGalleryPage({ assetVersion: app.version, publicUrl: app.settings.publicUrl }));
  }

  if (p === '/login') {
    const next = sanitizeNext(ctx.query.get('next'));
    if (ctx.identity().owner) return redirect(res, 302, next);
    return html(res, 200, pages.renderLoginPage({ next, error: null, assetVersion: app.version }));
  }

  const [, id, suffix] = viewerMatch;
  if (!ID_RE.test(id)) throw notFound('This artifact does not exist or was deleted.');
  if (suffix === '/') return redirect(res, 301, `/a/${id}${ctx.search ? `?${ctx.search}` : ''}`);
  if (suffix === '/og.png') return previewImage(app, req, res, ctx, id);
  return viewer(app, res, ctx, id, suffix === '/raw');
}

