// Passcodes on link-shared artifacts: hashing, the unlock cookie, the viewer gate, content tokens,
// link previews, rate limits, persistence.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizePasscode, passcodeError, hashPasscode, verifyPasscode, normalizePasscodeRecord, unlockValue, verifyUnlock,
  passcodeStamp, UNLOCK_TTL_SEC,
} from '../src/server/passcode.js';
import { RateLimiter } from '../src/server/auth.js';
import { renderCard } from '../src/server/og/card.js';
import {
  startTestServer, tempDir, file, viewerData, parseContentSrc, forgeCap, unlockKey, TOKEN,
} from './helpers/server-harness.js';

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const form = (passcode) => new URLSearchParams({ passcode }).toString();
const cookieOf = (r) => {
  const sc = r.headers.get('set-cookie');
  return sc ? sc.split(';')[0] : null;
};

async function withServer(env, overrides, fn) {
  const s = await startTestServer(env, overrides);
  try {
    return await fn(s);
  } finally {
    await s.stop({ keepData: Boolean(env.DATA_DIR) });
  }
}

/** Publish a link-shared page with a passcode; returns { id }. */
async function protectedArtifact(s, passcode = 'open sesame', extra = {}) {
  const r = await s.publish({
    title: 'Secret plan', description: 'Quarterly numbers', visibility: 'link',
    files: [file('index.html', '<!doctype html><title>Secret plan</title><p>top secret marker-7731</p>')], ...extra,
  });
  assert.equal(r.status, 201, r.text);
  const id = r.body.artifact.id;
  const p = await s.patch(id, { passcode });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.body.hasPasscode, true);
  return { id };
}

const unlock = (s, id, passcode, { raw = false, headers = {} } = {}) =>
  s.request('POST', `/a/${id}${raw ? '/raw' : ''}`, { bearer: false, body: form(passcode), headers: { ...FORM, ...headers } });

const view = (s, id, cookie, { raw = false, headers = {} } = {}) =>
  s.get(`/a/${id}${raw ? '/raw' : ''}`, { bearer: false, headers: { ...(cookie ? { cookie } : {}), ...headers } });

// ---------------------------------------------------------------------------------------------
describe('passcode values and hashing', () => {
  test('normalized with NFC and trimmed; 6–128 code points; no control characters', () => {
    const composed = 'Mật khẩu';
    assert.equal(normalizePasscode(`  ${composed.normalize('NFD')}\t`), composed);
    assert.equal(passcodeError('123456'), null);
    assert.equal(passcodeError('😀'.repeat(6)), null, 'code points, not UTF-16 units');
    assert.match(passcodeError('😀'.repeat(5)), /6 to 128/);
    assert.match(passcodeError('12345'), /6 to 128/);
    assert.match(passcodeError('x'.repeat(129)), /6 to 128/);
    assert.equal(passcodeError('😀'.repeat(128)), null);
    assert.match(passcodeError('ab\ncd'), /control/);
    assert.match(passcodeError('ab\u0085cd'), /control/);
    assert.match(passcodeError(42), /string/);
  });

  test('scrypt record: salted, verifies normalized input only, never the plaintext', async () => {
    const a = await hashPasscode('Mật khẩu');
    const b = await hashPasscode('Mật khẩu');
    assert.deepEqual(Object.keys(a).sort(), ['N', 'alg', 'hash', 'p', 'r', 'salt', 'setAt']);
    assert.equal(a.alg, 'scrypt');
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.hash, b.hash);
    assert.ok(!JSON.stringify(a).includes('khẩu'));
    assert.equal(await verifyPasscode(a, 'Mật khẩu'), true);
    assert.equal(await verifyPasscode(a, ` ${'Mật khẩu'.normalize('NFD')} `), true);
    assert.equal(await verifyPasscode(a, 'Mat khau'), false);
    assert.equal(await verifyPasscode(a, ''), false);
    assert.equal(await verifyPasscode(null, 'Mật khẩu'), false);
  });

  test('stored records are validated; damaged ones throw instead of turning into "no passcode"', async () => {
    const good = await hashPasscode('1234');
    assert.equal(normalizePasscodeRecord(null), null);
    assert.equal(normalizePasscodeRecord(undefined), null);
    assert.deepEqual(normalizePasscodeRecord({ ...good, extra: 1 }), good);
    for (const bad of [
      'x', [], {}, { ...good, alg: 'md5' }, { ...good, N: 1000 }, { ...good, N: 1 << 17 }, { ...good, r: 0 }, { ...good, r: 9 },
      { ...good, p: 3 },
      { ...good, salt: 'a+b' }, { ...good, salt: 'AAAA' }, { ...good, hash: good.hash.slice(0, 20) }, { ...good, setAt: 1 },
      { ...good, hash: undefined },
    ]) {
      assert.throws(() => normalizePasscodeRecord(bad), /meta\.json passcode/, JSON.stringify(bad));
    }
  });

  test('unlock values: bound to artifact, epoch, passcode and expiry', async () => {
    const key = Buffer.alloc(32, 7);
    const meta = { id: 'a'.repeat(24), epoch: 3, passcode: await hashPasscode('1234') };
    const now = 1_800_000_000;
    const v = unlockValue(key, meta, now);
    assert.match(v, /^v1\.\d+\.[A-Za-z0-9_-]{43}$/);
    assert.equal(verifyUnlock(key, meta, v, now), true);
    assert.equal(verifyUnlock(key, meta, v, now + UNLOCK_TTL_SEC - 1), true);
    assert.equal(verifyUnlock(key, meta, v, now + UNLOCK_TTL_SEC), false, 'expired');
    assert.equal(verifyUnlock(Buffer.alloc(32, 8), meta, v, now), false, 'other key');
    assert.equal(verifyUnlock(key, { ...meta, id: 'b'.repeat(24) }, v, now), false, 'other artifact');
    assert.equal(verifyUnlock(key, { ...meta, epoch: 4 }, v, now), false, 'links revoked');
    assert.equal(verifyUnlock(key, { ...meta, passcode: await hashPasscode('1234') }, v, now), false, 'passcode set again');
    assert.equal(verifyUnlock(key, { ...meta, passcode: null }, v, now), false, 'no passcode: nothing to unlock');
    const [, exp, sig] = v.split('.');
    assert.equal(verifyUnlock(key, meta, `v1.${Number(exp) + 3600}.${sig}`, now), false, 'extended expiry');
    assert.equal(verifyUnlock(key, meta, `v1.${exp}.${sig.slice(0, -1)}A`, now), false);
    assert.equal(verifyUnlock(key, meta, 'garbage', now), false);
    assert.equal(passcodeStamp(meta), meta.passcode.salt);
    assert.equal(passcodeStamp({ passcode: null }), '');
  });

  test('RateLimiter.forgive takes back exactly one failure', () => {
    const rl = new RateLimiter({ max: 2, windowMs: 60_000 });
    rl.fail('k', 1000);
    rl.fail('k', 2000);
    assert.ok(rl.retryAfter('k', 3000) > 0);
    rl.forgive('k', 2000);
    assert.equal(rl.retryAfter('k', 3000), 0);
    rl.forgive('k', 1000);
    rl.forgive('k', 1000);
    rl.forgive('nope', 1);
    assert.equal(rl.hits.size, 0);
  });

  test('the locked card is a padlock card, not the letter tile', () => {
    const lock = renderCard({ title: 'Protected artifact', tint: 2, lock: true });
    const letter = renderCard({ title: 'Protected artifact', tint: 2, initial: 'P' });
    assert.notDeepEqual(lock, letter);
  });
});

// ---------------------------------------------------------------------------------------------
describe('setting a passcode (PATCH)', () => {
  test('set, keep, change and remove; only hasPasscode is ever returned; scrypt hash on disk', async () => {
    await withServer({}, {}, async (s) => {
      const r = await s.publish({ visibility: 'link', files: [file('index.html', 'x')] });
      const id = r.body.artifact.id;
      assert.equal(r.body.artifact.hasPasscode, false);
      const set = await s.patch(id, { passcode: '  correct horse  ' });
      assert.equal(set.status, 200);
      assert.equal(set.body.hasPasscode, true);
      assert.ok(!set.text.includes('correct horse'));
      const metaFile = path.join(s.dataDir, 'artifacts', id, 'meta.json');
      const stored = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      assert.equal(stored.passcode.alg, 'scrypt');
      assert.ok(!fs.readFileSync(metaFile, 'utf8').includes('correct horse'));
      for (const p of ['/api/artifacts', `/api/artifacts/${id}`]) {
        const g = await s.get(p);
        assert.ok(!g.text.includes(stored.passcode.salt) && !g.text.includes(stored.passcode.hash), p);
        assert.ok(g.text.includes('"hasPasscode":true'), p);
      }

      // The same passcode again: no change at all (record and updatedAt kept).
      const again = await s.patch(id, { passcode: 'correct horse' });
      assert.equal(again.body.updatedAt, set.body.updatedAt);
      assert.equal(JSON.parse(fs.readFileSync(metaFile, 'utf8')).passcode.salt, stored.passcode.salt);

      const changed = await s.patch(id, { passcode: 'battery staple' });
      assert.equal(changed.body.hasPasscode, true);
      assert.notEqual(JSON.parse(fs.readFileSync(metaFile, 'utf8')).passcode.salt, stored.passcode.salt);

      for (const off of [null, '']) {
        await s.patch(id, { passcode: 'battery staple' });
        const removed = await s.patch(id, { passcode: off });
        assert.equal(removed.status, 200);
        assert.equal(removed.body.hasPasscode, false);
        assert.equal(JSON.parse(fs.readFileSync(metaFile, 'utf8')).passcode, null);
      }
    });
  });

  test('invalid passcodes → 400 and nothing changes', async () => {
    await withServer({}, {}, async (s) => {
      const r = await s.publish({ title: 'Keep', visibility: 'link', files: [file('index.html', 'x')] });
      const id = r.body.artifact.id;
      for (const [value, re] of [
        ['abc', /6 to 128/], ['12345', /6 to 128/], ['   ', /6 to 128/], ['x'.repeat(129), /6 to 128/], ['abc\u0000def', /control/],
        [1234, /must be a string/], [true, /must be a string/], [{}, /must be a string/], [['1234'], /must be a string/],
      ]) {
        const p = await s.patch(id, { title: 'Changed', passcode: value });
        assert.equal(p.status, 400, JSON.stringify(value));
        assert.match(p.body.message, re);
      }
      const g = await s.get(`/api/artifacts/${id}`);
      assert.equal(g.body.title, 'Keep');
      assert.equal(g.body.hasPasscode, false);
    });
  });

  test('publish bodies do not take a passcode (PATCH only)', async () => {
    await withServer({}, {}, async (s) => {
      const r = await s.publish({ passcode: '1234', files: [file('index.html', 'x')] });
      assert.equal(r.status, 400);
      assert.match(r.body.message, /unknown field in body: passcode/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('the viewer gate', () => {
  test('link viewers get the passcode form: nothing about the artifact, no content URL', async () => {
    await withServer({ PUBLIC_URL: 'https://artifact.example.com' }, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      for (const raw of [false, true]) {
        const r = await view(s, id, null, { raw });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
        assert.equal(r.headers.get('set-cookie'), null);
        assert.match(r.text, /This artifact is protected/);
        assert.match(r.text, new RegExp(`<form class="panel-form" id="passcode-form" method="post" action="/a/${id}${raw ? '/raw' : ''}">`));
        assert.match(r.text, /name="passcode" type="password"/);
        for (const leak of ['Secret plan', 'Quarterly', 'marker-7731', '/c/', 'sa-data', 'hasPasscode']) {
          assert.ok(!r.text.includes(leak), `${leak} must not appear`);
        }
        assert.match(r.text, /<title>Passcode required · self-artifact<\/title>/);
        assert.match(r.text, /<meta property="og:title" content="Protected artifact">/);
        assert.match(r.text, new RegExp(`<meta property="og:image" content="https://artifact\\.example\\.com/a/${id}/og\\.png\\?v=[A-Za-z0-9_-]{16}">`));
        assert.match(r.text, new RegExp(`href="/login\\?next=%2Fa%2F${id}${raw ? '%2Fraw' : ''}"`));
        assert.ok(!/<script(?![^>]*\bsrc=)/.test(r.text), 'no inline scripts');
      }
    });
  });

  test('wrong passcode → 403 form with an error; right one → cookie + 303; then the viewer and content work', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const wrong = await unlock(s, id, 'open says me');
      assert.equal(wrong.status, 403);
      assert.match(wrong.text, /That passcode is not right\./);
      assert.match(wrong.text, /aria-invalid="true"/);
      assert.equal(wrong.headers.get('set-cookie'), null);

      const ok = await unlock(s, id, '  open sesame ');
      assert.equal(ok.status, 303);
      assert.equal(ok.headers.get('location'), `/a/${id}`);
      const sc = ok.headers.get('set-cookie');
      assert.match(sc, new RegExp(`^sa_unlock=v1\\.\\d+\\.[A-Za-z0-9_-]{43}; Path=/a/${id}; Max-Age=${UNLOCK_TTL_SEC}; HttpOnly; SameSite=Lax$`));
      const cookie = cookieOf(ok);

      const page = await view(s, id, cookie);
      assert.equal(page.status, 200);
      const data = viewerData(page.text);
      assert.equal(data.isOwner, false);
      assert.equal(data.artifact.title, 'Secret plan');
      const src = parseContentSrc(data.contentSrc);
      assert.equal(src.cap.split('.')[1], 'v');
      const content = await s.get(data.contentSrc, { bearer: false });
      assert.equal(content.status, 200);
      assert.match(content.text, /marker-7731/);

      const raw = await view(s, id, cookie, { raw: true });
      assert.equal(raw.status, 302);
      assert.match(raw.headers.get('location'), new RegExp(`^/c/${id}/1/\\d+\\.v\\.`));

      // POST /raw unlocks and returns to /raw.
      const rawUnlock = await unlock(s, id, 'open sesame', { raw: true });
      assert.equal(rawUnlock.status, 303);
      assert.equal(rawUnlock.headers.get('location'), `/a/${id}/raw`);
    });
  });

  test('Secure cookie over HTTPS', async () => {
    await withServer({ PUBLIC_URL: 'https://artifact.example.com' }, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const body = form('open sesame');
      const ok = await s.raw({
        method: 'POST', path: `/a/${id}`, body,
        headers: { host: 'artifact.example.com', ...FORM, 'content-length': String(Buffer.byteLength(body)) },
      });
      assert.equal(ok.status, 303);
      assert.match(String(ok.headers['set-cookie']), /; HttpOnly; SameSite=Lax; Secure$/);
      assert.equal(ok.headers['strict-transport-security'], 'max-age=31536000');
    });
  });

  test('Vietnamese passcodes match in composed and decomposed form', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s, 'Mật khẩu 2026');
      const ok = await unlock(s, id, 'Mật khẩu 2026'.normalize('NFD'));
      assert.equal(ok.status, 303);
    });
  });

  test('the owner never needs it; private artifacts still ask for sign-in, not a passcode', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const owner = await s.get(`/a/${id}`);
      assert.equal(owner.status, 200);
      const data = viewerData(owner.text);
      assert.equal(data.isOwner, true);
      assert.equal(data.artifact.hasPasscode, true);
      assert.match(owner.text, /id="pc-box"/);
      assert.match(owner.text, /On: viewers must enter it/);
      const post = await s.request('POST', `/a/${id}`, { body: form('anything'), headers: FORM });
      assert.equal(post.status, 303);
      assert.equal(post.headers.get('location'), `/a/${id}`);

      await s.patch(id, { visibility: 'private' });
      const anon = await view(s, id);
      assert.equal(anon.status, 302);
      assert.equal(anon.headers.get('location'), `/login?next=${encodeURIComponent(`/a/${id}`)}`);
      const anonPost = await unlock(s, id, 'open sesame');
      assert.equal(anonPost.status, 303);
      assert.equal(anonPost.headers.get('location'), `/login?next=${encodeURIComponent(`/a/${id}`)}`);
      assert.equal(anonPost.headers.get('set-cookie'), null, 'a private artifact cannot be unlocked');
    });
  });

  test('without a passcode nothing changes for link viewers; POST just goes back to the page', async () => {
    await withServer({}, {}, async (s) => {
      const r = await s.publish({ visibility: 'link', files: [file('index.html', 'x')] });
      const id = r.body.artifact.id;
      const page = await view(s, id);
      assert.equal(page.status, 200);
      assert.ok(viewerData(page.text).contentSrc);
      const post = await unlock(s, id, 'whatever');
      assert.equal(post.status, 303);
      assert.equal(post.headers.get('set-cookie'), null);
    });
  });

  test('changing or removing the passcode, revoking links and re-sharing all end old unlocks', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const fresh = async () => cookieOf(await unlock(s, id, 'open sesame'));
      const locked = async (cookie) => !(await view(s, id, cookie)).text.includes('id="sa-data"');

      let cookie = await fresh();
      assert.equal(await locked(cookie), false);
      await s.patch(id, { title: 'Renamed' });
      assert.equal(await locked(cookie), false, 'metadata changes keep the unlock');
      await s.patch(id, { passcode: 'open sesame' });
      assert.equal(await locked(cookie), false, 'the same passcode again is not a change');

      await s.patch(id, { passcode: 'new passcode' });
      assert.equal(await locked(cookie), true, 'changed passcode');
      cookie = cookieOf(await unlock(s, id, 'new passcode'));
      assert.equal(await locked(cookie), false);

      await s.patch(id, { revokeLinks: true });
      assert.equal(await locked(cookie), true, 'revokeLinks');
      cookie = cookieOf(await unlock(s, id, 'new passcode'));

      await s.patch(id, { visibility: 'private' });
      await s.patch(id, { visibility: 'link' });
      assert.equal(await locked(cookie), true, 'private and shared again');
      cookie = cookieOf(await unlock(s, id, 'new passcode'));

      await s.patch(id, { passcode: null });
      assert.equal(await locked(null), false, 'no passcode: open to link viewers');
      await s.patch(id, { passcode: 'new passcode' });
      assert.equal(await locked(cookie), true, 'a passcode set again is a new passcode');
    });
  });

  test('cookies only unlock their own artifact; forged or expired ones are ignored', async () => {
    await withServer({}, {}, async (s) => {
      const a = await protectedArtifact(s, 'same code');
      const b = await protectedArtifact(s, 'same code');
      const cookieA = cookieOf(await unlock(s, a.id, 'same code'));
      assert.ok(!(await view(s, b.id, cookieA)).text.includes('id="sa-data"'), "A's cookie does not open B");
      // Even sent explicitly to B's path (the browser would not), it is bound to A's id.
      const metaA = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', a.id, 'meta.json'), 'utf8'));
      const key = unlockKey(TOKEN);
      const nowSec = Math.floor(Date.now() / 1000);
      const expired = `sa_unlock=${unlockValue(key, metaA, nowSec - UNLOCK_TTL_SEC - 10)}`;
      assert.ok(!(await view(s, a.id, expired)).text.includes('id="sa-data"'), 'expired');
      const valid = `sa_unlock=${unlockValue(key, metaA, nowSec)}`;
      assert.ok((await view(s, a.id, valid)).text.includes('id="sa-data"'), 'a correctly signed cookie works');
      const otherKey = `sa_unlock=${unlockValue(unlockKey('another-admin-token-xxxxxxxxx'), metaA, nowSec)}`;
      assert.ok(!(await view(s, a.id, otherKey)).text.includes('id="sa-data"'), 'other server key');
      assert.ok((await view(s, a.id, `sa_unlock=junk; ${valid}`)).text.includes('id="sa-data"'), 'one valid cookie among several');
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('content tokens follow the passcode', () => {
  test('tokens from before a passcode, or from an older passcode, stop working (owner tokens too)', async () => {
    await withServer({}, {}, async (s) => {
      const r = await s.publish({ visibility: 'link', capabilities: { db: true }, files: [file('index.html', 'hello')] });
      const id = r.body.artifact.id;
      const openSrc = viewerData((await view(s, id)).text).contentSrc;
      const ownerSrc = viewerData((await s.get(`/a/${id}`)).text).contentSrc;
      assert.equal((await s.get(openSrc, { bearer: false })).status, 200);

      await s.patch(id, { passcode: 'first code' });
      assert.equal((await s.get(openSrc, { bearer: false })).status, 403, 'issued before the passcode');
      assert.equal((await s.get(ownerSrc, { bearer: false })).status, 403, 'a leaked owner URL dies too');
      const ownerSrc2 = viewerData((await s.get(`/a/${id}`)).text).contentSrc;
      assert.equal((await s.get(ownerSrc2, { bearer: false })).status, 200, 'the owner just reloads');

      const cookie = cookieOf(await unlock(s, id, 'first code'));
      const lockedSrc = viewerData((await view(s, id, cookie)).text).contentSrc;
      const { prefix } = parseContentSrc(lockedSrc);
      assert.equal((await s.get(lockedSrc, { bearer: false })).status, 200);
      const add = await s.request('POST', `${prefix}_sa/db/notes`, { bearer: false, json: { data: 'hi' } });
      assert.equal(add.status, 201);

      await s.patch(id, { passcode: 'second code' });
      assert.equal((await s.get(lockedSrc, { bearer: false })).status, 403, 'older passcode');
      const db = await s.request('GET', `${prefix}_sa/db/notes`, { bearer: false });
      assert.equal(db.status, 403);
      assert.equal(db.body.error, 'expired');
      assert.equal((await s.get(ownerSrc2, { bearer: false })).status, 403, 'owner URL under the older passcode');

      await s.patch(id, { passcode: null });
      assert.equal((await s.get(lockedSrc, { bearer: false })).status, 403, 'passcode removed');
      assert.equal((await s.get(viewerData((await view(s, id)).text).contentSrc, { bearer: false })).status, 200);
    });
  });

  test('a forged token needs the current stamp too', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const meta = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', id, 'meta.json'), 'utf8'));
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const noStamp = forgeCap({ id, version: 1, exp, k: 'v', epoch: meta.epoch });
      assert.equal((await s.get(`/c/${id}/1/${noStamp}/index.html`, { bearer: false })).status, 403);
      const withStamp = forgeCap({ id, version: 1, exp, k: 'v', epoch: meta.epoch, stamp: meta.passcode.salt });
      assert.equal((await s.get(`/c/${id}/1/${withStamp}/index.html`, { bearer: false })).status, 200);
      const ownerNoStamp = forgeCap({ id, version: 1, exp, k: 'o', epoch: meta.epoch });
      assert.equal((await s.get(`/c/${id}/1/${ownerNoStamp}/index.html`, { bearer: false })).status, 403);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('link previews of protected artifacts', () => {
  test('others get the generic padlock card; the owner gets the real one', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const anon = await s.get(`/a/${id}/og.png`, { bearer: false });
      const owner = await s.get(`/a/${id}/og.png`);
      assert.equal(anon.status, 200);
      assert.equal(anon.headers.get('content-type'), 'image/png');
      assert.notEqual(anon.headers.get('etag'), owner.headers.get('etag'));
      const formImage = /og:image" content="[^"]*\/og\.png\?v=([A-Za-z0-9_-]{16})"/.exec((await view(s, id)).text)[1];
      assert.equal(anon.headers.get('etag'), `"og-${formImage}"`, 'the form links the locked card');
      const cookie = cookieOf(await unlock(s, id, 'open sesame'));
      const unlockedAnon = await s.get(`/a/${id}/og.png`, { bearer: false, headers: { cookie } });
      assert.equal(unlockedAnon.headers.get('etag'), anon.headers.get('etag'), 'crawlers never unlock: always the locked card');

      // Two protected artifacts with different titles get the same card (only the tint may differ).
      await s.patch(id, { title: 'Something else entirely' });
      assert.equal((await s.get(`/a/${id}/og.png`, { bearer: false })).headers.get('etag'), anon.headers.get('etag'));
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('rate limits and request handling', () => {
  test('per client and artifact: wrong guesses → 429 with Retry-After, even for the right passcode', async () => {
    const rateLimits = { passcodePerClient: { max: 3, windowMs: 60_000 }, passcodePerArtifact: { max: 100, windowMs: 60_000 } };
    await withServer({ TRUST_PROXY: '1' }, { rateLimits }, async (s) => {
      const { id } = await protectedArtifact(s);
      const other = await protectedArtifact(s);
      const ip = (a) => ({ headers: { 'cf-connecting-ip': a } });
      for (let i = 0; i < 3; i++) assert.equal((await unlock(s, id, `wrong ${i}`, ip('203.0.113.5'))).status, 403);
      const blocked = await unlock(s, id, 'open sesame', ip('203.0.113.5'));
      assert.equal(blocked.status, 429);
      assert.match(blocked.text, /Too many wrong passcodes\. Try again in (a minute|\d+ minutes)\./);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      assert.equal(blocked.headers.get('set-cookie'), null);
      assert.equal((await unlock(s, id, 'open sesame', ip('203.0.113.6'))).status, 303, 'another client');
      assert.equal((await unlock(s, other.id, 'open sesame', ip('203.0.113.5'))).status, 303, 'another artifact');
    });
  });

  test('per artifact across clients', async () => {
    const rateLimits = { passcodePerClient: { max: 100, windowMs: 60_000 }, passcodePerArtifact: { max: 4, windowMs: 60_000 } };
    await withServer({ TRUST_PROXY: '1' }, { rateLimits }, async (s) => {
      const { id } = await protectedArtifact(s);
      for (let i = 0; i < 4; i++) {
        assert.equal((await unlock(s, id, 'nope', { headers: { 'cf-connecting-ip': `198.51.100.${i + 1}` } })).status, 403);
      }
      assert.equal((await unlock(s, id, 'open sesame', { headers: { 'cf-connecting-ip': '198.51.100.99' } })).status, 429);
      assert.equal((await s.get(`/a/${id}`)).status, 200, 'the owner is never blocked');
    });
  });

  test('correct passcodes do not use up the budget; concurrent guesses never exceed it', async () => {
    const rateLimits = {
      passcodePerClient: { max: 5, windowMs: 60_000 }, passcodePerArtifact: { max: 5, windowMs: 60_000 },
      passcodeAttemptsPerClient: { rate: 1, burst: 1000 },
    };
    await withServer({}, { rateLimits }, async (s) => {
      const { id } = await protectedArtifact(s);
      for (let i = 0; i < 12; i++) assert.equal((await unlock(s, id, 'open sesame')).status, 303);
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => unlock(s, id, `guess ${i}`)));
      const tally = results.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
      assert.deepEqual(tally, { 403: 5, 429: 25 });
      assert.deepEqual(s.app.app.passcodes.stats(), { active: 0, waiting: 0 });
    });
  });

  test('every attempt, right or wrong, takes from the client\'s bucket', async () => {
    const rateLimits = { passcodeAttemptsPerClient: { rate: 0.001, burst: 4 } };
    await withServer({ TRUST_PROXY: '1' }, { rateLimits }, async (s) => {
      const { id } = await protectedArtifact(s);
      const as = (ip) => ({ headers: { 'cf-connecting-ip': ip } });
      for (let i = 0; i < 4; i++) assert.equal((await unlock(s, id, 'open sesame', as('192.0.2.7'))).status, 303);
      const r = await unlock(s, id, 'open sesame', as('192.0.2.7'));
      assert.equal(r.status, 429);
      assert.match(r.text, /Too many attempts\. Try again in/);
      assert.ok(Number(r.headers.get('retry-after')) > 0);
      assert.equal((await unlock(s, id, 'open sesame', as('192.0.2.8'))).status, 303, 'other clients are unaffected');
    });
  });

  test('at most passcodeChecks.active checks run at once; past the queue → 503 busy', async () => {
    const rateLimits = {
      passcodeChecks: { active: 1, waiting: 2 }, passcodeAttemptsPerClient: { rate: 1, burst: 1000 },
      passcodePerClient: { max: 1000, windowMs: 60_000 }, passcodePerArtifact: { max: 1000, windowMs: 60_000 },
    };
    await withServer({}, { rateLimits }, async (s) => {
      const { id } = await protectedArtifact(s);
      const results = await Promise.all(Array.from({ length: 12 }, () => unlock(s, id, 'open sesame')));
      const busy = results.filter((r) => r.status === 503);
      assert.ok(busy.length >= 1, `some turned away: ${results.map((r) => r.status)}`);
      assert.ok(results.filter((r) => r.status === 303).length >= 3, 'the active one and the queued ones succeed');
      assert.ok(results.every((r) => r.status === 303 || r.status === 503));
      assert.match(busy[0].text, /The server is busy\. Try again in a moment\./);
      assert.equal(busy[0].headers.get('retry-after'), '2');
      assert.deepEqual(s.app.app.passcodes.stats(), { active: 0, waiting: 0 });
      assert.equal((await unlock(s, id, 'open sesame')).status, 303, 'free again afterwards');
    });
  });

  test('a lockout is logged once, and setting a new passcode ends it', async () => {
    const rateLimits = { passcodePerArtifact: { max: 2, windowMs: 60_000 } };
    const warnings = [];
    await withServer({ TRUST_PROXY: '1' }, { rateLimits, log: (line, level) => level === 'warn' && warnings.push(line) }, async (s) => {
      const { id } = await protectedArtifact(s);
      const as = (ip) => ({ headers: { 'cf-connecting-ip': ip } });
      assert.equal((await unlock(s, id, 'nope one', as('192.0.2.1'))).status, 403);
      assert.equal((await unlock(s, id, 'nope two', as('192.0.2.2'))).status, 403);
      assert.equal((await unlock(s, id, 'open sesame', as('192.0.2.3'))).status, 429, 'locked for everyone');
      assert.equal((await unlock(s, id, 'nope three', as('192.0.2.4'))).status, 429);
      assert.equal(warnings.filter((w) => w.includes(id)).length, 1, warnings.join('\n'));
      assert.match(warnings[0], /2 wrong passcodes within 1 min; passcode entry is paused/);
      assert.ok(!warnings[0].includes('nope') && !warnings[0].includes('192.0.2'), 'no guesses or addresses in the log');
      await s.patch(id, { passcode: 'brand new code' });
      assert.equal((await unlock(s, id, 'brand new code', as('192.0.2.3'))).status, 303, 'a new passcode has a fresh budget');
    });
  });

  test('form body: empty → 400, wrong type → 415, oversized → 413; other methods → 405', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const empty = await unlock(s, id, '   ');
      assert.equal(empty.status, 400);
      assert.match(empty.text, /Enter the passcode\./);
      const json = await s.request('POST', `/a/${id}`, { bearer: false, json: { passcode: 'open sesame' } });
      assert.equal(json.status, 415);
      const big = await s.request('POST', `/a/${id}`, { bearer: false, body: `passcode=${'x'.repeat(5000)}`, headers: FORM });
      assert.equal(big.status, 413);
      const put = await s.request('PUT', `/a/${id}`, { bearer: false, body: form('x'), headers: FORM });
      assert.equal(put.status, 405);
      assert.equal(put.headers.get('allow'), 'GET, HEAD, POST');
      const og = await s.request('POST', `/a/${id}/og.png`, { bearer: false, body: form('x'), headers: FORM });
      assert.equal(og.status, 405);
      assert.equal(og.headers.get('allow'), 'GET, HEAD');
      const slash = await s.request('POST', `/a/${id}/`, { bearer: false, body: form('x'), headers: FORM });
      assert.equal(slash.status, 405);
      const unknown = await unlock(s, 'z'.repeat(24), 'open sesame');
      assert.equal(unknown.status, 303);
      assert.match(unknown.headers.get('location'), /^\/login\?next=/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('persistence', () => {
  test('on disk, protected sharing is "link+passcode", which older builds read as private', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await protectedArtifact(s);
      const metaFile = path.join(s.dataDir, 'artifacts', id, 'meta.json');
      const disk = () => JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      assert.equal(disk().visibility, 'link+passcode');
      assert.equal((await s.get(`/api/artifacts/${id}`)).body.visibility, 'link', 'the API still says link');
      // What a build before 0.5.0 does with it: unknown visibility → private.
      const oldVisibility = (v) => (new Set(['private', 'link']).has(v) ? v : 'private');
      assert.equal(oldVisibility(disk().visibility), 'private');
      await s.patch(id, { visibility: 'private' });
      assert.equal(disk().visibility, 'private');
      assert.ok(disk().passcode, 'the passcode is kept while private');
      await s.patch(id, { visibility: 'link' });
      assert.equal(disk().visibility, 'link+passcode');
      await s.patch(id, { passcode: null });
      assert.equal(disk().visibility, 'link');
    });
  });

  test('"link+passcode" without a passcode record loads as private (fail closed)', async () => {
    const dataDir = tempDir();
    try {
      let id;
      await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
        ({ id } = await protectedArtifact(s));
      });
      const metaFile = path.join(dataDir, 'artifacts', id, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      fs.writeFileSync(metaFile, JSON.stringify({ ...meta, passcode: null }));
      await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
        assert.equal((await s.get(`/api/artifacts/${id}`)).body.visibility, 'private');
        const anon = await view(s, id);
        assert.equal(anon.status, 302);
        assert.match(anon.headers.get('location'), /^\/login/);
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('passcodes and unlocks survive a restart; a damaged record keeps the artifact closed', async () => {
    const dataDir = tempDir();
    try {
      let id;
      let cookie;
      await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
        ({ id } = await protectedArtifact(s));
        cookie = cookieOf(await unlock(s, id, 'open sesame'));
      });
      await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
        assert.match((await view(s, id)).text, /This artifact is protected/);
        assert.ok((await view(s, id, cookie)).text.includes('id="sa-data"'));
      });

      const metaFile = path.join(dataDir, 'artifacts', id, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      fs.writeFileSync(metaFile, JSON.stringify({ ...meta, passcode: { ...meta.passcode, hash: 'short' } }));
      const warnings = [];
      await withServer({ DATA_DIR: dataDir }, { log: (line, level) => level === 'warn' && warnings.push(line) }, async (s) => {
        assert.notEqual((await view(s, id, cookie)).status, 200, 'not served at all');
        assert.equal((await s.get(`/api/artifacts/${id}`)).status, 404);
        assert.ok(warnings.some((w) => w.includes(id) && /passcode/.test(w)), warnings.join('\n'));
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
