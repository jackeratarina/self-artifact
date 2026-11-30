// JSON API: /api/me, /api/login, /api/logout, /api/artifacts[...]
import {
  HttpError, badRequest, notFound, methodNotAllowed, readBody, readJson, parseJsonBuffer, sendJson,
  sendNoContent, mediaType, intParam, decodeSegment, hasBody,
} from './http.js';
import { ID_RE, VERSION_RE } from './validate.js';
import { rateLimited } from './auth.js';
import { parsePublishJson, parsePublishRaw, createArtifact, updateArtifact, patchArtifact } from './publish.js';
import { handleDbRequest } from './db.js';
import { streamBlob } from './content.js';

export function summary(settings, meta) {
  const latest = meta.versions[meta.versions.length - 1];
  return {
    id: meta.id,
    title: meta.title,
    description: meta.description,
    icon: meta.icon,
    visibility: meta.visibility,
    hasPasscode: Boolean(meta.passcode), // the passcode and its hash are never sent
    capabilities: { ...meta.capabilities },
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    latest: meta.latest,
    versionCount: meta.versions.length,
    size: latest.size,
    url: `${settings.publicUrl}/a/${meta.id}`,
  };
}

export function detail(settings, meta) {
  return {
    ...summary(settings, meta),
    versions: meta.versions.map((v) => ({
      version: v.version,
      createdAt: v.createdAt,
      label: v.label,
      entry: v.entry,
      size: v.size,
      files: v.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, type: f.type })),
    })),
  };
}

function publishResult(settings, { meta, version, created }) {
  return { artifact: detail(settings, meta), version, url: `${settings.publicUrl}/a/${meta.id}`, created };
}

async function readPublishInput(app, req, ctx) {
  const limits = app.settings.limits;
  if (!hasBody(req)) throw badRequest('a request body is required (JSON PublishBody or text/html)');
  const type = mediaType(req);
  if (type === 'text/html') {
    const buf = await readBody(req, limits.publishBodyBytes);
    return parsePublishRaw(buf, ctx.query, req.headers['content-type'], limits);
  }
  if (type !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', 'expected Content-Type: application/json or text/html');
  }
  const buf = await readBody(req, limits.publishBodyBytes);
  return parsePublishJson(parseJsonBuffer(buf), limits);
}

function listArtifacts(app, ctx) {
  const q = (ctx.query.get('q') || '').trim().toLowerCase();
  const limit = intParam(ctx.query, 'limit', 100, { max: 500 });
  const offset = intParam(ctx.query, 'offset', 0);
  let metas = app.store.all();
  if (q) {
    metas = metas.filter((m) => m.id.includes(q) || m.title.toLowerCase().includes(q) ||
      m.description.toLowerCase().includes(q));
  }
  metas.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1));
  return {
    artifacts: metas.slice(offset, offset + limit).map((m) => summary(app.settings, m)),
    total: metas.length,
  };
}

function downloadName(p) {
  const base = p.slice(p.lastIndexOf('/') + 1) || 'file';
  const ascii = base.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

async function downloadFile(app, req, res, ctx, meta, rawSegments) {
  const segs = rawSegments.map(decodeSegment);
  if (segs.length === 0 || segs.some((s) => s === null || s === '')) throw notFound('file not found');
  const p = segs.join('/');
  const vRaw = ctx.query.get('version');
  let ver;
  if (vRaw === null || vRaw === '') ver = meta.versions[meta.versions.length - 1];
  else if (VERSION_RE.test(vRaw)) ver = meta.versions.find((v) => v.version === Number(vRaw));
  else throw badRequest('version must be a positive integer');
  if (!ver) throw notFound('version not found');
  const file = ver.files.find((f) => f.path === p);
  if (!file) throw notFound('file not found');
  await streamBlob(app, req, res, meta, file, 200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': downloadName(p),
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  }, null);
}

export async function handleApi(app, req, res, ctx) {
  const { auth, settings, store } = app;
  const segs = ctx.path.split('/').slice(2); // ['', 'api', ...]
  const method = req.method;
  const isGet = method === 'GET' || method === 'HEAD';
  const owner = () => auth.assertOwner(req, ctx.identity());

  if (segs.length === 1 && segs[0] === 'me') {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    const ident = ctx.identity();
    if (ident.retryAfter > 0) throw rateLimited(ident.retryAfter);
    if (ident.invalidBearer) throw new HttpError(401, 'unauthorized', 'invalid token');
    return sendJson(res, 200, { owner: ident.owner, publicUrl: settings.publicUrl, version: app.version });
  }

  if (segs.length === 1 && segs[0] === 'login') {
    if (method !== 'POST') throw methodNotAllowed(['POST']);
    if (!auth.csrfOk(req)) throw new HttpError(403, 'csrf', 'missing X-SA-CSRF header');
    const early = auth.loginRetryAfter(req); // cheap early refusal; the binding check is below
    if (early > 0) throw rateLimited(early);
    const body = await readJson(req, settings.limits.loginBodyBytes);
    if (typeof body.secret !== 'string' || body.secret === '') throw badRequest('secret is required');
    // No await from here on: limit check, comparison and failure recording are one atomic step.
    const attempt = auth.attemptLogin(req, body.secret);
    if (attempt.retryAfter > 0) throw rateLimited(attempt.retryAfter);
    if (!attempt.ok) throw new HttpError(401, 'unauthorized', 'wrong token or password');
    return sendNoContent(res, { 'Set-Cookie': auth.loginCookie(req) });
  }

  if (segs.length === 1 && segs[0] === 'logout') {
    if (method !== 'POST') throw methodNotAllowed(['POST']);
    if (!auth.csrfOk(req)) throw new HttpError(403, 'csrf', 'missing X-SA-CSRF header');
    return sendNoContent(res, { 'Set-Cookie': auth.logoutCookie(req) });
  }

  if (segs[0] !== 'artifacts') throw notFound('no such API endpoint');

  if (segs.length === 1) {
    if (isGet) {
      owner();
      return sendJson(res, 200, listArtifacts(app, ctx));
    }
    if (method === 'POST') {
      owner();
      const input = await readPublishInput(app, req, ctx);
      return sendJson(res, 201, publishResult(settings, await createArtifact(app, input)));
    }
    throw methodNotAllowed(['GET', 'HEAD', 'POST']);
  }

  const id = segs[1];
  if (!ID_RE.test(id)) {
    owner();
    throw notFound('artifact not found');
  }

  if (segs.length === 2) {
    if (!['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw methodNotAllowed(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']);
    }
    owner();
    if (isGet) {
      const meta = store.get(id);
      if (!meta) throw notFound('artifact not found');
      return sendJson(res, 200, detail(settings, meta));
    }
    if (method === 'PUT') {
      if (!store.get(id)) throw notFound('artifact not found');
      const input = await readPublishInput(app, req, ctx);
      return sendJson(res, 200, publishResult(settings, await updateArtifact(app, id, input)));
    }
    if (method === 'PATCH') {
      if (!store.get(id)) throw notFound('artifact not found');
      const body = await readJson(req, settings.limits.bodyBytes, { allowEmpty: true });
      return sendJson(res, 200, detail(settings, await patchArtifact(app, id, body)));
    }
    await store.lock(id, async () => {
      if (!store.get(id)) throw notFound('artifact not found');
      app.db.forget(id); // drop unflushed page-database writes before the directory goes away
      await store.remove(id);
    });
    return sendNoContent(res);
  }

  if (segs[2] === 'files') {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    owner();
    const meta = store.get(id);
    if (!meta) throw notFound('artifact not found');
    return downloadFile(app, req, res, ctx, meta, segs.slice(3));
  }

  if (segs[2] === 'db') {
    owner();
    if (!store.get(id)) throw notFound('artifact not found');
    return handleDbRequest(app, req, res, { id, segments: segs.slice(3), query: ctx.query, actor: 'owner' });
  }

  throw notFound('no such API endpoint');
}
