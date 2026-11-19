// Content types for published files and static assets.

const BY_EXTENSION = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  zip: 'application/zip',
};

const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/;

export function extensionOf(p) {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

function needsCharset(base) {
  return base.startsWith('text/') ||
    base === 'application/json' || base.endsWith('+json') ||
    base === 'application/javascript' || base === 'application/ecmascript' ||
    base === 'application/xml' || base.endsWith('+xml');
}

function withCharset(type) {
  const semi = type.indexOf(';');
  const base = (semi === -1 ? type : type.slice(0, semi)).trim().toLowerCase();
  if (semi !== -1) return base + type.slice(semi);
  return needsCharset(base) ? `${base}; charset=utf-8` : base;
}

export function typeForPath(p) {
  return withCharset(BY_EXTENSION[extensionOf(p)] || 'application/octet-stream');
}

/** Stored content type of a published file: a valid explicit contentType wins, else by extension. */
export function resolveContentType(p, given) {
  if (typeof given === 'string') {
    const t = given.trim();
    if (t.length <= 200 && /^[\x20-\x7e]+$/.test(t) && CONTENT_TYPE_RE.test(t)) return withCharset(t);
  }
  return typeForPath(p);
}

export function isHtmlType(type) {
  const base = String(type).split(';')[0].trim().toLowerCase();
  return base === 'text/html' || base === 'application/xhtml+xml';
}

export const ASSET_TYPES = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
};
