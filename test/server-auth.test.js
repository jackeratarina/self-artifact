// Auth: login/logout cookies, CSRF rule, bearer vs cookie, rate limiting, next validation,
// page security headers.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  startTestServer, file, TOKEN, PAGE_CSP, sessionCookieValue, rawRequest,
} from './helpers/server-harness.js';

const PASSWORD = 'correct horse battery';
let s;

before(async () => {
  s = await startTestServer({ ADMIN_PASSWORD: PASSWORD, TRUST_PROXY: 'true' });
});
after(() => s.stop());

let ipCounter = 1;
const freshIp = () => `203.0.113.${ipCounter++}`;

async function login(secret, { csrf = true, ip = freshIp(), headers = {} } = {}) {
  return s.request('POST', '/api/login', {
    bearer: false,
    json: { secret },
    headers: { ...(csrf ? { 'x-sa-csrf': '1' } : {}), 'cf-connecting-ip': ip, ...headers },
  });
}

function cookieFrom(res) {
  const set = res.headers.getSetCookie();
  assert.equal(set.length, 1);
  return set[0];
}

describe('login / logout', () => {
  test('login with ADMIN_TOKEN sets a 30-day HttpOnly SameSite=Lax session cookie', async () => {
    const r = await login(TOKEN);
    assert.equal(r.status, 204);
    const c = cookieFrom(r);
    assert.match(c, /^sa_session=v1\.\d+\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/);
    const exp = Number(/^sa_session=v1\.(\d+)\./.exec(c)[1]);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(Math.abs(exp - (now + 30 * 24 * 3600)) <= 5);
  });

  test('login with ADMIN_PASSWORD works; the password is not a bearer token', async () => {
    const r = await login(PASSWORD);
    assert.equal(r.status, 204);
    const bad = await s.get('/api/artifacts', { bearer: false, headers: { authorization: `Bearer ${PASSWORD}`, 'cf-connecting-ip': freshIp() } });
    assert.equal(bad.status, 401);
  });

  test('wrong secret → 401; missing CSRF header → 403 csrf; missing secret → 400', async () => {
    let r = await login('nope');
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'unauthorized');
    assert.equal(r.headers.getSetCookie().length, 0);
    r = await login(TOKEN, { csrf: false });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'csrf');
    r = await s.request('POST', '/api/login', { bearer: false, json: {}, headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': freshIp() } });
    assert.equal(r.status, 400);
    r = await s.request('POST', '/api/login', { bearer: false, body: `secret=${TOKEN}`, headers: { 'x-sa-csrf': '1', 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 415);
  });

  test('Secure flag only for HTTPS (X-Forwarded-Proto trusted with TRUST_PROXY)', async () => {
    let r = await login(TOKEN, { headers: { 'x-forwarded-proto': 'https' } });
    assert.match(cookieFrom(r), /; Secure$/);
    const plain = await startTestServer();
    try {
      r = await plain.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1', 'x-forwarded-proto': 'https' } });
      assert.equal(r.status, 204);
      assert.doesNotMatch(cookieFrom(r), /Secure/);
    } finally {
      await plain.stop();
    }
  });

  test('logout requires CSRF and expires the cookie', async () => {
    let r = await s.request('POST', '/api/logout', { bearer: false });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'csrf');
    r = await s.request('POST', '/api/logout', { bearer: false, headers: { 'x-sa-csrf': '1' } });
    assert.equal(r.status, 204);
    assert.equal(cookieFrom(r), 'sa_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  });
});

describe('session cookie auth and CSRF', () => {
  let cookie;
  before(async () => {
    const r = await login(TOKEN);
    cookie = cookieFrom(r).split(';')[0];
  });

  test('cookie authenticates reads; writes need X-SA-CSRF: 1', async () => {
    let r = await s.get('/api/artifacts', { bearer: false, headers: { cookie } });
    assert.equal(r.status, 200);
    r = await s.get('/api/me', { bearer: false, headers: { cookie } });
    assert.equal(r.body.owner, true);

    const body = { files: [file('index.html', 'x')] };
    r = await s.request('POST', '/api/artifacts', { bearer: false, json: body, headers: { cookie } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'csrf');
    r = await s.request('POST', '/api/artifacts', { bearer: false, json: body, headers: { cookie, 'x-sa-csrf': 'yes' } });
    assert.equal(r.status, 403, 'header value must be exactly 1');
    r = await s.request('POST', '/api/artifacts', { bearer: false, json: body, headers: { cookie, 'x-sa-csrf': '1' } });
    assert.equal(r.status, 201);
    const id = r.body.artifact.id;

    for (const [method, p, json] of [['PATCH', `/api/artifacts/${id}`, { title: 'x' }], ['PUT', `/api/artifacts/${id}`, body],
      ['DELETE', `/api/artifacts/${id}`, undefined], ['POST', `/api/artifacts/${id}/db/c`, { data: 1 }]]) {
      r = await s.request(method, p, { bearer: false, json, headers: { cookie } });
      assert.equal(r.status, 403, `${method} without CSRF`);
      assert.equal(r.body.error, 'csrf');
    }
    r = await s.request('PATCH', `/api/artifacts/${id}`, { bearer: false, json: { title: 'ok' }, headers: { cookie, 'x-sa-csrf': '1' } });
    assert.equal(r.status, 200);
    r = await s.request('DELETE', `/api/artifacts/${id}`, { bearer: false, headers: { cookie, 'x-sa-csrf': '1' } });
    assert.equal(r.status, 204);
  });

  test('bearer requests need no CSRF header', async () => {
    const r = await s.publish({ files: [file('index.html', 'x')] });
    assert.equal(r.status, 201);
    const d = await s.request('DELETE', `/api/artifacts/${r.body.artifact.id}`);
    assert.equal(d.status, 204);
  });

  test('forged, expired or malformed cookies are rejected', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const cases = [
      `sa_session=${sessionCookieValue({ exp: Math.floor(Date.now() / 1000) - 10, password: PASSWORD })}`,
      `sa_session=${sessionCookieValue({ exp: future })}`, // signed without the password fingerprint
      `sa_session=${sessionCookieValue({ exp: future, token: 'some-other-admin-token-000000' })}`,
      `sa_session=v1.${future}.${'A'.repeat(43)}`,
      'sa_session=v2.1.x',
      'sa_session=',
      `other=${sessionCookieValue({ exp: future, password: PASSWORD })}`,
    ];
    for (const c of cases) {
      const r = await s.get('/api/artifacts', { bearer: false, headers: { cookie: c } });
      assert.equal(r.status, 401, c);
    }
    const ok = await s.get('/api/artifacts', { bearer: false, headers: { cookie: `x=1; sa_session=${sessionCookieValue({ exp: future, password: PASSWORD })}` } });
    assert.equal(ok.status, 200, 'a valid self-made cookie works (keys derive from ADMIN_TOKEN + ADMIN_PASSWORD)');
  });

  test('a wrong bearer token is a 401 even with a valid cookie', async () => {
    const r = await s.get('/api/artifacts', { bearer: false, headers: { cookie, authorization: 'Bearer nope', 'cf-connecting-ip': freshIp() } });
    assert.equal(r.status, 401);
  });

  test('pages accept the cookie and bearer', async () => {
    let r = await s.get('/', { bearer: false, headers: { cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    r = await s.get('/');
    assert.equal(r.status, 200);
    r = await s.get('/', { bearer: false });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login?next=%2F');
  });
});

describe('rate limiting', () => {
  test('10 failed logins per IP → 429 with Retry-After, even for the right secret', async () => {
    const ip = freshIp();
    for (let i = 0; i < 10; i++) {
      const r = await login('wrong', { ip });
      assert.equal(r.status, 401, `attempt ${i + 1}`);
    }
    let r = await login('wrong', { ip });
    assert.equal(r.status, 429);
    assert.equal(r.body.error, 'rate_limited');
    const retry = Number(r.headers.get('retry-after'));
    assert.ok(retry > 0 && retry <= 900, `Retry-After ${retry}`);
    r = await login(TOKEN, { ip });
    assert.equal(r.status, 429);
    r = await s.get('/api/artifacts', { bearer: true, headers: { 'cf-connecting-ip': ip } });
    assert.equal(r.status, 429, 'bearer auth from a blocked IP is refused too');
    r = await login(TOKEN, { ip: freshIp() });
    assert.equal(r.status, 204, 'other IPs are unaffected');
    r = await s.get('/api/me', { bearer: false, headers: { 'cf-connecting-ip': ip } });
    assert.equal(r.status, 200, 'requests without credentials still work');
  });

  test('failed bearer auth counts too (API and pages)', async () => {
    const ip = freshIp();
    const wrong = { authorization: 'Bearer wrong-wrong-wrong-wrong-wrong', 'cf-connecting-ip': ip };
    for (let i = 0; i < 5; i++) assert.equal((await s.get('/api/artifacts', { bearer: false, headers: wrong })).status, 401);
    for (let i = 0; i < 5; i++) assert.equal((await s.get('/', { bearer: false, headers: wrong })).status, 302);
    const r = await s.get('/api/artifacts', { bearer: true, headers: { 'cf-connecting-ip': ip } });
    assert.equal(r.status, 429);
    const page = await s.get('/', { headers: { 'cf-connecting-ip': ip } });
    assert.equal(page.status, 429);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.ok(Number(page.headers.get('retry-after')) > 0);
  });

  test('X-Forwarded-For first hop is used when CF-Connecting-IP is absent; IPv6 grouped by /64', async () => {
    for (let i = 0; i < 10; i++) {
      await s.request('POST', '/api/login', { bearer: false, json: { secret: 'x' }, headers: { 'x-sa-csrf': '1', 'x-forwarded-for': `2001:db8:1:2::${i + 1}, 10.0.0.1` } });
    }
    let r = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1', 'x-forwarded-for': '2001:db8:1:2:ffff::1' } });
    assert.equal(r.status, 429);
    r = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1', 'x-forwarded-for': '2001:db8:1:3::1' } });
    assert.equal(r.status, 204);
  });

  test('without TRUST_PROXY, client IP headers are ignored', async () => {
    const plain = await startTestServer();
    try {
      for (let i = 0; i < 10; i++) {
        const r = await plain.request('POST', '/api/login', { bearer: false, json: { secret: 'x' }, headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': `198.51.100.${i}` } });
        assert.equal(r.status, 401);
      }
      const r = await plain.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': '198.51.100.200' } });
      assert.equal(r.status, 429, 'all attempts came from the same socket address');
    } finally {
      await plain.stop();
    }
  });
});

describe('login page and next', () => {
  const cases = [
    ['/a/abc?v=2', '/a/abc?v=2'],
    ['/', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['https://evil.example/', '/'],
    ['javascript:alert(1)', '/'],
    ['/\t/evil.example', '/'],
    ['/x\r\nSet-Cookie: a=b', '/'],
    ['', '/'],
    ['/ü page', '/%C3%BC%20page'],
  ];
  for (const [next, expected] of cases) {
    test(`owner visiting /login?next=${JSON.stringify(next)} → ${expected}`, async () => {
      const r = await s.get(`/login?next=${encodeURIComponent(next)}`);
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), expected);
    });
  }

  test('non-owner gets the login page', async () => {
    const r = await s.get('/login?next=%2Fa%2Fxyz', { bearer: false });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/html; charset=utf-8/);
    assert.match(r.text, /<html/i);
    const r2 = await s.get('/login', { bearer: false });
    assert.equal(r2.status, 200);
  });
});

describe('security headers on pages and API', () => {
  const expectPageHeaders = (r, what) => {
    assert.equal(r.headers.get('content-security-policy'), PAGE_CSP, what);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', what);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', what);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', what);
    const isHtml = /^text\/html/.test(r.headers.get('content-type') || '');
    assert.equal(r.headers.get('cache-control'), isHtml ? 'no-store, no-transform' : 'no-store', what);
    assert.equal(r.headers.get('access-control-allow-origin'), null, what);
  };

  test('gallery, login, redirects, 404 page, API JSON', async () => {
    expectPageHeaders(await s.get('/'), 'gallery');
    expectPageHeaders(await s.get('/', { bearer: false }), 'redirect');
    expectPageHeaders(await s.get('/login', { bearer: false }), 'login');
    const nf = await s.get('/nope', { bearer: false });
    assert.equal(nf.status, 404);
    assert.match(nf.headers.get('content-type'), /^text\/html/);
    expectPageHeaders(nf, '404');
    expectPageHeaders(await s.get('/api/me'), 'api');
    expectPageHeaders(await s.get('/api/artifacts', { bearer: false }), 'api 401');
    const health = await s.get('/healthz', { bearer: false });
    assert.equal(health.status, 200);
    assert.equal(health.text, 'ok');
    assert.match(health.headers.get('content-type'), /^text\/plain/);
  });

  test('non-GET on pages → 405; OPTIONS on the API gets no CORS', async () => {
    let r = await s.request('POST', '/', { bearer: false, body: 'x', headers: { 'content-type': 'text/plain' } });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'GET, HEAD');
    r = await s.request('OPTIONS', '/api/artifacts', { bearer: false, headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  });

  test('CONTENT_URL origin is added to frame-src', async () => {
    const other = await startTestServer({ CONTENT_URL: 'https://usercontent.example.net/' });
    try {
      const r = await other.get('/');
      assert.equal(r.headers.get('content-security-policy'),
        PAGE_CSP.replace("frame-src 'self'", "frame-src 'self' https://usercontent.example.net"));
    } finally {
      await other.stop();
    }
  });

  test('a malformed request target gets a 400, not a crash', async () => {
    const r = await rawRequest(s.base, { method: 'OPTIONS', path: '*' });
    assert.equal(r.status, 400);
    const ok = await s.get('/healthz');
    assert.equal(ok.status, 200);
  });
});
