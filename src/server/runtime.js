// Generator for the per-request page runtime script served at /c/<id>/<n>/<cap>/_sa/runtime.js.

/** JSON that is also safe to embed anywhere in a script or HTML context. */
export function safeJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

const RUNTIME_BODY = String.raw`
  var script = document.currentScript;
  var base;
  try {
    base = new URL('db/', script && script.src ? script.src : new URL(cfg.basePath, location.href)).href;
  } catch (e) {
    base = cfg.basePath + 'db/';
  }

  function fail(message) {
    return Promise.reject(new Error(message));
  }

  function checkName(value, what) {
    if (typeof value !== 'string' || value === '') throw new Error(what + ' must be a non-empty string');
    return encodeURIComponent(value);
  }

  function request(method, path, body) {
    var opts = { method: method, credentials: 'omit', cache: 'no-store', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(base + path, opts).then(function (res) {
      if (res.status === 204) return null;
      return res.text().then(function (text) {
        var json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
        if (!res.ok) {
          var err = new Error((json && (json.message || json.error)) || ('Request failed with HTTP ' + res.status));
          err.status = res.status;
          err.code = (json && json.error) || null;
          var retry = Number(res.headers.get('Retry-After'));
          if (retry > 0) err.retryAfter = retry; // seconds (HTTP 429 rate_limited)
          throw err;
        }
        return json;
      });
    });
  }

  function call(fn) {
    try { return fn(); } catch (e) { return fail(e && e.message ? e.message : String(e)); }
  }

  function listQuery(opts) {
    opts = opts || {};
    var q = [];
    if (opts.limit !== undefined && opts.limit !== null) q.push('limit=' + encodeURIComponent(String(opts.limit)));
    if (opts.offset !== undefined && opts.offset !== null) q.push('offset=' + encodeURIComponent(String(opts.offset)));
    if (opts.where !== undefined && opts.where !== null) q.push('where=' + encodeURIComponent(JSON.stringify(opts.where)));
    return q.length ? '?' + q.join('&') : '';
  }

  function list(collection, opts) {
    return call(function () {
      return request('GET', checkName(collection, 'collection') + listQuery(opts));
    });
  }

  var db = {
    collections: function () {
      return request('GET', '').then(function (r) { return r.collections; });
    },
    list: list,
    get: function (collection, docId) {
      return call(function () {
        var path = checkName(collection, 'collection') + '/' + checkName(docId, 'docId');
        return request('GET', path).catch(function (err) {
          if (err.status === 404 && err.code === 'not_found') return null;
          throw err;
        });
      });
    },
    set: function (collection, docId, data) {
      return call(function () {
        return request('PUT', checkName(collection, 'collection') + '/' + checkName(docId, 'docId'), { data: data });
      });
    },
    update: function (collection, docId, fields) {
      return call(function () {
        return request('PATCH', checkName(collection, 'collection') + '/' + checkName(docId, 'docId'), { data: fields });
      });
    },
    add: function (collection, data) {
      return call(function () {
        return request('POST', checkName(collection, 'collection'), { data: data });
      });
    },
    delete: function (collection, docId) {
      return call(function () {
        var path = checkName(collection, 'collection') + '/' + checkName(docId, 'docId');
        return request('DELETE', path).then(function () { return true; }, function (err) {
          if (err.status === 404 && err.code === 'not_found') return false;
          throw err;
        });
      });
    },
    subscribe: function (collection, callback, opts) {
      opts = opts || {};
      if (typeof callback !== 'function') throw new Error('subscribe(collection, callback): callback must be a function');
      checkName(collection, 'collection');
      var interval = Math.max(250, Number(opts.intervalMs) || 3000);
      var query = { where: opts.where, limit: opts.limit === undefined ? 1000 : opts.limit };
      var stopped = false;
      var timer = null;
      var lastRev = null;
      var delay = interval;
      function tick() {
        timer = null;
        if (stopped) return;
        list(collection, query).then(function (r) {
          delay = interval;
          if (stopped || r.rev === lastRev) return;
          lastRev = r.rev;
          try { callback(r.docs); } catch (e) { setTimeout(function () { throw e; }, 0); }
        }, function (err) {
          // Keep polling, but back off (doubling, at least Retry-After, at most 60 s).
          var retryMs = err && err.retryAfter ? err.retryAfter * 1000 : 0;
          delay = Math.min(60000, Math.max(interval, delay * 2, retryMs));
          if (typeof opts.onError === 'function') {
            try { opts.onError(err); } catch (e) { /* ignore */ }
          }
        }).then(function () {
          if (!stopped) timer = setTimeout(tick, delay);
        });
      }
      tick();
      return function unsubscribe() {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    }
  };
  Object.freeze(db);

  var api = Object.freeze({
    id: cfg.id,
    version: cfg.version,
    isOwner: cfg.isOwner,
    dbEnabled: cfg.dbEnabled,
    db: db
  });
  try {
    Object.defineProperty(window, 'artifact', { value: api, enumerable: true, configurable: false, writable: false });
  } catch (e) {
    try { window.artifact = api; } catch (e2) { /* page defined its own non-writable artifact */ }
  }
`;

/**
 * @param {{ id: string, version: number, isOwner: boolean, dbEnabled: boolean, basePath: string }} cfg
 *   basePath: absolute path of the "_sa/" directory for this capability, used only when
 *   document.currentScript is unavailable (e.g. loaded as a module).
 */
export function renderRuntime({ id, version, isOwner, dbEnabled, basePath }) {
  const cfg = safeJson({ id, version, isOwner: Boolean(isOwner), dbEnabled: Boolean(dbEnabled), basePath });
  return `/* self-artifact page runtime */\n(function () {\n  'use strict';\n  var cfg = ${cfg};\n${RUNTIME_BODY}})();\n`;
}
