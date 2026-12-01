// JSON API: /api/me, /api/login, /api/logout, /api/artifacts[...]
import {
  HttpError, badRequest, notFound, tooLarge, methodNotAllowed, readBody, readJson, parseJsonBuffer, sendJson,
  sendNoContent, mediaType, intParam, decodeSegment, hasBody,
} from './http.js';
import { ID_RE, VERSION_RE, rejectUnknownKeys } from './validate.js';
import { emptyCover } from './store.js';
import { cleanScene, SCENE_MAX } from './covers.js';
import { previewOf } from './views.js';
import { rateLimited } from './auth.js';
import { parsePublishJson, parsePublishRaw, createArtifact, updateArtifact, patchArtifact } from './publish.js';
import { handleDbRequest } from './db.js';
import { streamBlob, openBlob, readBlob } from './content.js';
import { planZip, writeZip, slugify, ZipLimitError, ZipAbortedError } from './zip.js';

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

/** The version named by ?version= (default: the latest). */
function versionParam(meta, query) {
  const raw = query.get('version');
  let ver;
  if (raw === null || raw === '') ver = meta.versions[meta.versions.length - 1];
  else if (VERSION_RE.test(raw)) ver = meta.versions.find((v) => v.version === Number(raw));
  else throw badRequest('version must be a positive integer');
  if (!ver) throw notFound('version not found');
  return ver;
}

async function downloadFile(app, req, res, ctx, meta, rawSegments) {
  const segs = rawSegments.map(decodeSegment);
  if (segs.length === 0 || segs.some((s) => s === null || s === '')) throw notFound('file not found');
  const p = segs.join('/');
  const ver = versionParam(meta, ctx.query);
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

/** All files of a version as <slug>-v<N>.zip, under the folder <slug>-v<N>/. */
async function downloadZip(app, req, res, ctx, meta) {
  const ver = versionParam(meta, ctx.query);
  const folder = `${slugify(meta.title)}-v${ver.version}`;
  const files = ver.files.map((f) => ({ path: f.path, size: f.size, type: f.type, read: () => readBlob(app, meta, f) }));
  let plan;
  try {
    plan = planZip(files, { folder, date: new Date(ver.createdAt) });
  } catch (err) {
    throw err instanceof ZipLimitError ? tooLarge(err.message) : err;
  }
  // There is no Content-Length to warn the client (it is only known after compressing), so a
  // missing or damaged blob has to fail here, as a JSON error, not halfway through the download.
  for (const f of ver.files) await (await openBlob(app, meta, f)).close();
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': downloadName(`${folder}.zip`),
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  try {
    await writeZip(res, plan);
    res.end();
  } catch (err) {
    // The 200 is out: cutting the connection is the only way to make it a failed download rather
    // than a damaged archive. A client that went away is not worth a log line.
    if (!(err instanceof ZipAbortedError)) {
      app.logger.error(`zip of artifact ${meta.id} v${ver.version} broke off: ${err && err.stack ? err.stack : err}`);
    }
    res.destroy();
  }
}

/** GET /api/artifacts/<id>/cover, and the answer to a POST. */
function coverStatus(app, meta) {
  return { ...app.covers.status(meta), preview: `/a/${meta.id}/og.png?v=${previewOf(app, meta).hash}` };
}

/**
 * POST /api/artifacts/<id>/cover: draw a new picture, optionally of a new `scene` (null or "" =
 * automatic), or turn the picture off with { off: true }.
 */
async function coverRequest(app, req, res, id) {
  const { store, settings } = app;
  const body = await readJson(req, settings.limits.bodyBytes, { allowEmpty: true });
  rejectUnknownKeys(body, new Set(['scene', 'off']));
  let scene;
  if (Object.hasOwn(body, 'scene')) {
    if (body.scene !== null && typeof body.scene !== 'string') throw badRequest('scene must be a string (or null for an automatic one)');
    scene = cleanScene(body.scene ?? '', Infinity);
    if (scene.length > SCENE_MAX) throw badRequest(`scene is too long (max ${SCENE_MAX} characters)`);
  }
  if (Object.hasOwn(body, 'off') && typeof body.off !== 'boolean') throw badRequest('off must be true or false');
  const off = body.off === true;
  if (!app.covers.enabled) {
    throw new HttpError(409, 'covers_off', 'cover pictures are not set up on this server (see COVER_IMAGE_URL)');
  }
  const meta = await store.lock(id, async () => {
    const cur = store.get(id);
    if (!cur) throw notFound('artifact not found');
    const cover = { ...emptyCover(), ...cur.cover };
    if (scene !== undefined) cover.scene = scene;
    cover.off = off;
    const drop = off && cover.picture ? cover.picture.sha256 : null;
    if (off) cover.picture = null;
    if (cover.scene === cur.cover?.scene && cover.off === Boolean(cur.cover?.off) && !drop) return cur;
    const next = { ...cur, cover };
    await store.saveMeta(next);
    if (drop) await store.removeBlob(id, drop);
    return next;
  });
  if (off) app.covers.forget(id);
  else app.covers.redraw(id);
  return sendJson(res, 202, coverStatus(app, meta));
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
      const result = await createArtifact(app, input);
      app.covers.changed(result.meta);
      return sendJson(res, 201, publishResult(settings, result));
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
      const result = await updateArtifact(app, id, input);
      app.covers.changed(result.meta);
      return sendJson(res, 200, publishResult(settings, result));
    }
    if (method === 'PATCH') {
      if (!store.get(id)) throw notFound('artifact not found');
      const body = await readJson(req, settings.limits.bodyBytes, { allowEmpty: true });
      const meta = await patchArtifact(app, id, body);
      app.covers.changed(meta);
      return sendJson(res, 200, detail(settings, meta));
    }
    await store.lock(id, async () => {
      if (!store.get(id)) throw notFound('artifact not found');
      app.db.forget(id); // drop unflushed page-database writes before the directory goes away
      await store.remove(id);
    });
    app.covers.forget(id);
    return sendNoContent(res);
  }

  if (segs[2] === 'cover' && segs.length === 3) {
    if (!isGet && method !== 'POST') throw methodNotAllowed(['GET', 'HEAD', 'POST']);
    owner();
    if (!store.get(id)) throw notFound('artifact not found');
    if (isGet) return sendJson(res, 200, coverStatus(app, store.get(id)));
    return coverRequest(app, req, res, id);
  }

  if (segs[2] === 'files') {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    owner();
    const meta = store.get(id);
    if (!meta) throw notFound('artifact not found');
    return downloadFile(app, req, res, ctx, meta, segs.slice(3));
  }

  if (segs[2] === 'zip' && segs.length === 3) {
    if (!isGet) throw methodNotAllowed(['GET', 'HEAD']);
    owner();
    const meta = store.get(id);
    if (!meta) throw notFound('artifact not found');
    return downloadZip(app, req, res, ctx, meta);
  }

  if (segs[2] === 'db') {
    owner();
    if (!store.get(id)) throw notFound('artifact not found');
    return handleDbRequest(app, req, res, { id, segments: segs.slice(3), query: ctx.query, actor: 'owner' });
  }

  throw notFound('no such API endpoint');
}
