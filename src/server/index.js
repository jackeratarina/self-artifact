// self-artifact HTTP server entry point.
//   loadConfig(env)      → config object (see config.js)
//   createApp(config)    → { handler(req, res), store, config, close(), ... }
//   startServer(config)  → Promise<{ server, port, url, publicUrl, app, store, config, close() }>
//   main(env)            → start from environment, graceful shutdown on SIGTERM/SIGINT
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createApp, VERSION } from './app.js';

export { loadConfig, createApp, VERSION };

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

/**
 * Start the HTTP server. `config` is the result of loadConfig() (overrides may be spread on top,
 * e.g. { ...loadConfig(env), port: 0, log: false }). Port 0 picks a free port; when PUBLIC_URL
 * was not set explicitly, publicUrl becomes http://localhost:<actual port>.
 * `url` is the local base URL to reach this listener (not necessarily the public URL).
 */
export async function startServer(config) {
  const app = createApp(config);
  const server = http.createServer(app.handler);
  // Keep idle connections longer than reverse proxies keep their pools (cloudflared: 90 s), so
  // the proxy never reuses a socket we are closing (which would turn a POST/PUT into a 502).
  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 30_000; // slow/stalled request headers are dropped after 30 s
  try {
    await listen(server, app.settings.port, app.settings.host);
  } catch (err) {
    await app.close();
    throw err;
  }
  const port = server.address().port;
  if (!app.settings.publicUrlExplicit) app.settings.publicUrl = `http://localhost:${port}`;
  const host = app.settings.host;
  const local = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
  const url = `http://${local.includes(':') ? `[${local}]` : local}:${port}`;

  let closing = null;
  /** Stop accepting connections, let in-flight requests finish (up to timeoutMs), flush writes. */
  function close({ timeoutMs = 5000 } = {}) {
    if (!closing) {
      closing = new Promise((resolve) => {
        const timer = setTimeout(() => server.closeAllConnections(), timeoutMs);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections();
      }).then(() => app.close());
    }
    return closing;
  }

  return { server, port, url, publicUrl: app.settings.publicUrl, app, store: app.store, config: app.settings, close };
}

/** Run the server from environment variables until SIGTERM/SIGINT. Resolves to startServer()'s result (or null on error). */
export async function main(env = process.env) {
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    process.stderr.write(`self-artifact: ${err.message}\n`);
    process.exitCode = 1;
    return null;
  }
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`${new Date().toISOString()} error: unhandled rejection: ${reason && reason.stack ? reason.stack : reason}\n`);
  });
  let srv;
  try {
    srv = await startServer(config);
  } catch (err) {
    process.stderr.write(`self-artifact: could not start the server: ${err.message}\n`);
    process.exitCode = 1;
    return null;
  }
  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) {
      process.stderr.write('self-artifact: forced exit\n');
      process.exit(1);
    }
    stopping = true;
    process.stdout.write(`${new Date().toISOString()} ${signal} received, shutting down\n`);
    srv.close({ timeoutMs: 10_000 }).then(() => {
      process.exitCode = 0;
      setTimeout(() => process.exit(0), 250).unref();
    }, (err) => {
      process.stderr.write(`self-artifact: shutdown failed: ${err.message}\n`);
      process.exit(1);
    });
  };
  // Install the handlers before announcing readiness, so a signal sent right after the
  // "listening" line is never handled by the default disposition (immediate termination).
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.stdout.write(`${new Date().toISOString()} self-artifact ${VERSION} listening on ${srv.url} ` +
    `(public URL ${srv.publicUrl}, data ${srv.config.dataDir})\n`);
  return srv;
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMain()) main();
