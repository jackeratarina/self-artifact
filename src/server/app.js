// createApp(config): wires settings, store, db, auth and the request dispatcher.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSettings } from './config.js';
import { createLogger, redactPath } from './log.js';
import { Store } from './store.js';
import { DbStore } from './db.js';
import { createAuth } from './auth.js';
import { createDbLimiter } from './ratelimit.js';
import { createPasscodes } from './passcode.js';
import { createCovers } from './covers.js';
import {
  HttpError, parseTarget, applyPageHeaders, applyContentHeaders, send, sendJson, jsonError, HTML_NO_STORE,
} from './http.js';
import { handleApi } from './api.js';
import { handleContent } from './content.js';
import { handlePage, renderError } from './views.js';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('../web/assets/', import.meta.url));

function respondError(app, req, res, ctx, err) {
  let e = err;
  if (!(err instanceof HttpError)) {
    app.logger.error(`${req.method} ${redactPath(ctx.path)} failed: ${err && err.stack ? err.stack : err}`);
    e = new HttpError(500, 'internal', 'internal server error');
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const headers = { ...(e.headers || {}) };
  if (ctx.kind === 'api' || ctx.kind === 'content-db') {
    sendJson(res, e.status, jsonError(e), headers);
  } else if (ctx.kind === 'content' || ctx.kind === 'asset') {
    send(res, e.status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers }, `${e.message}\n`);
  } else {
    let showLogin = false;
    try {
      showLogin = !ctx.identity().owner;
    } catch { /* ignore */ }
    const body = renderError(app, { status: e.status, message: e.message, showLogin });
    send(res, e.status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': HTML_NO_STORE, ...headers }, body);
  }
}

/**
 * @param {object} config  result of loadConfig(env), optionally with overrides spread on top
 *   (e.g. { ...loadConfig(env), log: false, assetsDir }).
 * @returns {{ handler(req, res): Promise<void>, app, store, db, config, settings, logger, close(): Promise<void> }}
 */
export function createApp(config) {
  const settings = resolveSettings(config);
  const logger = createLogger(settings.log);
  const store = new Store({ dataDir: settings.dataDir, logger });
  store.init();
  const db = new DbStore({ store, limits: settings.limits, logger });
  const auth = createAuth(settings);
  const dbLimiter = createDbLimiter(settings.rateLimits);
  const passcodes = createPasscodes(settings, auth, logger);
  const covers = createCovers({ settings: settings.covers, store, logger });
  const app = {
    settings,
    store,
    db,
    auth,
    dbLimiter,
    passcodes,
    covers,
    logger,
    version: VERSION,
    assetsDir: settings.assetsDir ? path.resolve(settings.assetsDir) : DEFAULT_ASSETS_DIR,
  };
  const sweeper = setInterval(() => {
    auth.limiter.sweep();
    auth.loginBudget.sweep();
    dbLimiter.sweep();
    passcodes.sweep();
  }, 60_000);
  sweeper.unref();
  covers.start();

  async function handler(req, res) {
    const started = performance.now();
    const target = parseTarget(req.url);
    const ctx = {
      path: target ? target.path : '/',
      search: target ? target.search : '',
      query: target ? target.query : new URLSearchParams(),
      kind: 'page',
    };
    let ident = null;
    ctx.identity = () => {
      ident ??= auth.identify(req);
      return ident;
    };
    if (ctx.path !== '/healthz') {
      const logPath = target ? target.path : '(invalid request target)';
      res.once('close', () => logger.request(req.method, logPath, res.statusCode, performance.now() - started));
    }
    try {
      if (auth.isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      if (ctx.path.startsWith('/c/')) {
        ctx.kind = 'content';
        applyContentHeaders(res);
      } else {
        applyPageHeaders(res, settings);
        if (ctx.path === '/api' || ctx.path.startsWith('/api/')) ctx.kind = 'api';
      }
      if (!target) throw new HttpError(400, 'bad_request', 'invalid request target');
      if (ctx.kind === 'content') await handleContent(app, req, res, ctx);
      else if (ctx.kind === 'api') await handleApi(app, req, res, ctx);
      else await handlePage(app, req, res, ctx);
    } catch (err) {
      try {
        respondError(app, req, res, ctx, err);
      } catch (err2) {
        logger.error(`error response failed: ${err2 && err2.stack ? err2.stack : err2}`);
        res.destroy();
      }
    }
  }

  return {
    handler,
    app,
    store,
    db,
    covers,
    config: settings,
    settings,
    logger,
    /** Stop timers, wait for in-flight writes, flush pending page-database writes. */
    async close() {
      clearInterval(sweeper);
      await covers.stop();
      await store.drain();
      await db.flushAll();
    },
  };
}
