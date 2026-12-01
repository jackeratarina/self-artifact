// Cover pictures for link-preview cards: PNG decoding, scene helpers, the background worker
// against fake OpenAI-compatible endpoints, the /api/artifacts/<id>/cover routes and the card.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { encodePng, decodePng, crc32 } from '../src/server/og/png.js';
import { renderCard, CARD_WIDTH, CARD_HEIGHT } from '../src/server/og/card.js';
import { cleanScene, sceneFromObjects, topicOf, SCENE_MAX } from '../src/server/covers.js';
import { loadConfig, resolveSettings } from '../src/server/config.js';
import { startTestServer, file, viewerData, TOKEN } from './helpers/server-harness.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 5000, label = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
}

// ------------------------------------------------------------------ PNG building blocks

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A PNG of any 8-bit colour type, every row with the given filter (0..4) applied for real. */
function makePng({ width, height, type, pixels, filter = 0, palette = null, interlace = 0, depth = 8 }) {
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  const stride = width * ch;
  const raw = Buffer.alloc((stride + 1) * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const v = pixels[y * stride + x];
      const a = x >= ch ? pixels[y * stride + x - ch] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = y > 0 && x >= ch ? pixels[(y - 1) * stride + x - ch] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
      raw[y * (stride + 1) + 1 + x] = (v - pred) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth; ihdr[9] = type; ihdr[12] = interlace;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(palette ? [chunk('PLTE', Buffer.from(palette))] : []),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A w×h test picture: a different colour in each quadrant. */
function quadrants(w, h) {
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const q = (y < h / 2 ? 0 : 2) + (x < w / 2 ? 0 : 1);
      rgb.set([[220, 40, 40], [40, 200, 60], [40, 70, 220], [240, 220, 40]][q], (y * w + x) * 3);
    }
  }
  return rgb;
}

describe('decodePng', () => {
  test('RGB with every row filter round-trips exactly', () => {
    const w = 13;
    const h = 9;
    const px = Buffer.alloc(w * h * 3);
    for (let i = 0; i < px.length; i++) px[i] = (i * 37 + (i >> 3)) & 0xff;
    for (const filter of [0, 1, 2, 3, 4]) {
      const out = decodePng(makePng({ width: w, height: h, type: 2, pixels: px, filter }));
      assert.equal(out.width, w);
      assert.equal(out.height, h);
      assert.deepEqual(Buffer.from(out.rgb), px, `filter ${filter}`);
    }
  });

  test('our own encoder round-trips', () => {
    const rgb = quadrants(40, 30);
    const out = decodePng(encodePng(40, 30, rgb));
    assert.deepEqual(Buffer.from(out.rgb), Buffer.from(rgb));
  });

  test('grey, grey+alpha, palette and RGBA come out as RGB, alpha blended onto white', () => {
    const grey = decodePng(makePng({ width: 2, height: 1, type: 0, pixels: Buffer.from([0, 200]) }));
    assert.deepEqual([...grey.rgb], [0, 0, 0, 200, 200, 200]);
    const ga = decodePng(makePng({ width: 2, height: 1, type: 4, pixels: Buffer.from([0, 255, 0, 0]) }));
    assert.deepEqual([...ga.rgb], [0, 0, 0, 255, 255, 255]);
    const pal = decodePng(makePng({ width: 3, height: 1, type: 3, pixels: Buffer.from([2, 0, 1]), palette: [10, 20, 30, 40, 50, 60, 70, 80, 90] }));
    assert.deepEqual([...pal.rgb], [70, 80, 90, 10, 20, 30, 40, 50, 60]);
    const rgba = decodePng(makePng({ width: 2, height: 1, type: 6, pixels: Buffer.from([255, 0, 0, 255, 0, 0, 0, 128]), filter: 4 }));
    assert.deepEqual([...rgba.rgb.subarray(0, 3)], [255, 0, 0]);
    assert.deepEqual([...rgba.rgb.subarray(3)], [127, 127, 127]);
  });

  test('refuses what it does not support or what is damaged', () => {
    const px = Buffer.alloc(4 * 4 * 3, 9);
    const good = makePng({ width: 4, height: 4, type: 2, pixels: px });
    assert.throws(() => decodePng(Buffer.from('GIF89a........')), /not a PNG/);
    assert.throws(() => decodePng(makePng({ width: 4, height: 4, type: 2, pixels: px, interlace: 1 })), /interlaced/);
    assert.throws(() => decodePng(makePng({ width: 2, height: 2, type: 2, pixels: Buffer.alloc(24), depth: 16 })), /8-bit/);
    const badCrc = Buffer.from(good);
    badCrc[30] ^= 0xff; // inside IHDR or IDAT
    assert.throws(() => decodePng(badCrc), /checksum|PNG/);
    assert.throws(() => decodePng(good.subarray(0, good.length - 20)), /truncated|PNG/);
    assert.throws(() => decodePng(makePng({ width: 2, height: 1, type: 3, pixels: Buffer.from([5, 0]), palette: [1, 2, 3] })), /palette/);
    const huge = Buffer.from(good);
    huge.writeUInt32BE(5000, 16); // width in IHDR
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
    assert.throws(() => decodePng(huge), /too large/);
  });
});

describe('scene helpers', () => {
  test('cleanScene: one line, no control characters, cut at a word', () => {
    assert.equal(cleanScene('  a\tcup\n\nof\u0000 coffee\u202e '), 'a cup of coffee');
    const long = 'word '.repeat(100);
    const cut = cleanScene(long);
    assert.ok(cut.length <= SCENE_MAX && !cut.endsWith(' ') && cut.endsWith('word'));
  });

  test('sceneFromObjects: "a still life of" the named objects; ones it draws badly are dropped', () => {
    assert.equal(sceneFromObjects('clock, signal, keys'), 'a still life of clock, signal and keys');
    assert.equal(sceneFromObjects('Scales, gears, and wheels.'), 'a still life of scales, gears and wheels');
    assert.equal(sceneFromObjects('1. A brass key\n2. A padlock\n3. A laptop'), 'a still life of a brass key and a padlock');
    assert.equal(sceneFromObjects('<think>hmm, coffee?</think>Objects: a compass, a paper map and a suitcase'), 'a still life of a compass, a paper map and a suitcase');
    assert.equal(sceneFromObjects('kettle, a kettle, teapot, cup, saucer'), 'a still life of kettle, teapot and cup', 'duplicates dropped, at most 3');
    assert.equal(sceneFromObjects('a red umbrella'), 'a still life of a red umbrella');
    assert.equal(sceneFromObjects('a road sign, a signal flag'), 'a still life of a signal flag', '"sign" goes, "signal" stays');
    // Nothing usable: a neutral still life rather than a screen full of garbled text.
    for (const bad of ['a developer, a screen with code, a logo', '', '<think>never closed', 'one two three four five six seven']) {
      assert.equal(sceneFromObjects(bad), 'a still life of an open notebook, a pencil and a cup of tea', JSON.stringify(bad));
    }
  });

  test('topicOf: h1–h3 from HTML (entities decoded, scripts and styles skipped) and some text', () => {
    const html = '<html><head><title>T</title><style>h1{}</style></head><body><script>"<h2>no</h2>"</script>' +
      '<h1>Pha c&#224; ph&#xea; <em>phin</em></h1><h2>Chuẩn bị &amp; dụng cụ</h2><h4>skip</h4><p>Phin, nước sôi.</p><h3>Mẹo</h3><h2>Chuẩn bị &amp; dụng cụ</h2></body></html>';
    const t = topicOf(Buffer.from(html), 'text/html; charset=utf-8');
    assert.deepEqual(t.headings, ['Pha cà phê phin', 'Chuẩn bị & dụng cụ', 'Mẹo']);
    assert.match(t.text, /Phin, nước sôi\./);
    assert.doesNotMatch(t.text, /no|h1\{\}/);
  });

  test('topicOf and sceneFromObjects stay fast on hostile input (unclosed tags, comments, think blocks)', () => {
    const t = Date.now();
    const evil = '<h1'.repeat(60000) + '<script'.repeat(5000) + '<'.repeat(50000) + '<!--'.repeat(5000);
    assert.deepEqual(topicOf(Buffer.from(evil), 'text/html').headings, []);
    assert.deepEqual(topicOf(Buffer.from('<h2>Kept</h2>' + '<'.repeat(200000)), 'text/html').headings, ['Kept']);
    assert.match(sceneFromObjects('<think>'.repeat(50000)), /notebook/);
    assert.match(sceneFromObjects('a, '.repeat(100000)), /notebook/);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    // Comments and unclosed blocks hide what's inside them.
    const t2 = topicOf(Buffer.from('<!-- <h1>no</h1> --><h1>A <b>b</b></h1><svg><h3>no</h3></svg><h2>C</h2><style>'), 'text/html');
    assert.deepEqual(t2.headings, ['A b', 'C']);
  });

  test('topicOf: Markdown headings', () => {
    const t = topicOf(Buffer.from('# Runbook\n\nSome text\n## Drain nodes\n### Rollback\n#### deep\n'), 'text/markdown');
    assert.deepEqual(t.headings, ['Runbook', 'Drain nodes', 'Rollback']);
  });
});

describe('config', () => {
  const base = { ADMIN_TOKEN: TOKEN, DATA_DIR: '/tmp/sa-covers-config' };
  test('off unless COVER_IMAGE_URL is set; defaults', () => {
    assert.equal(resolveSettings(loadConfig(base)).covers, null);
    const c = resolveSettings(loadConfig({ ...base, COVER_IMAGE_URL: 'http://img:1234/v1/' })).covers;
    assert.equal(c.imageUrl, 'http://img:1234/v1');
    assert.equal(c.promptUrl, null);
    assert.equal(c.size, '512x512');
    assert.equal(c.pauseMs, 10000);
    assert.equal(c.timeoutMs, 180000);
    assert.match(c.style, /illustration/);
  });

  test('every COVER_* variable', () => {
    const c = resolveSettings(loadConfig({
      ...base, COVER_IMAGE_URL: 'https://img.example/v1', COVER_IMAGE_MODEL: 'sdxs', COVER_IMAGE_KEY: 'k1',
      COVER_PROMPT_URL: 'http://llm:8080/v1', COVER_PROMPT_MODEL: 'qwen', COVER_PROMPT_KEY: 'k2',
      COVER_STYLE: '  watercolor,\n soft ', COVER_SIZE: '640x384', COVER_PAUSE_SEC: '0', COVER_TIMEOUT_SEC: '30',
    })).covers;
    assert.deepEqual({ ...c, publishDelayMs: undefined }, {
      imageUrl: 'https://img.example/v1', imageModel: 'sdxs', imageKey: 'k1',
      promptUrl: 'http://llm:8080/v1', promptModel: 'qwen', promptKey: 'k2',
      style: 'watercolor, soft', size: '640x384', pauseMs: 0, timeoutMs: 30000, publishDelayMs: undefined,
    });
  });

  test('bad values are refused at startup', () => {
    const bad = [
      { COVER_IMAGE_URL: 'ftp://x' }, { COVER_IMAGE_URL: 'http://u:p@x/v1' },
      { COVER_IMAGE_URL: 'http://x/v1', COVER_PROMPT_URL: 'nope' },
      { COVER_IMAGE_URL: 'http://x/v1', COVER_SIZE: '32x32' }, { COVER_IMAGE_URL: 'http://x/v1', COVER_SIZE: 'big' },
      { COVER_IMAGE_URL: 'http://x/v1', COVER_TIMEOUT_SEC: '0' }, { COVER_IMAGE_URL: 'http://x/v1', COVER_PAUSE_SEC: '-1' },
      { COVER_IMAGE_URL: 'http://x/v1', COVER_STYLE: 'x'.repeat(301) },
    ];
    for (const env of bad) assert.throws(() => resolveSettings(loadConfig({ ...base, ...env })), /COVER_/, JSON.stringify(env));
  });
});

describe('the card with a picture', () => {
  const card = { title: 'Hướng dẫn pha cà phê phin', description: 'Từng bước', details: 'Updated 1 Dec 2026 · Version 3 · 4 files', host: 'artifact.example.com', tint: 2, initial: 'H' };

  test('the picture fills a rounded square on the right; the corners stay background', () => {
    const plain = decodePng(renderCard(card));
    const withPic = decodePng(renderCard(card, { width: 64, height: 64, rgb: quadrants(64, 64) }));
    assert.equal(withPic.width, CARD_WIDTH);
    assert.equal(withPic.height, CARD_HEIGHT);
    const at = (img, x, y) => [...img.rgb.subarray((y * CARD_WIDTH + x) * 3, (y * CARD_WIDTH + x) * 3 + 3)];
    // Box: x 680..1130, y 90..540. Quadrant centres get the picture's colours.
    assert.deepEqual(at(withPic, 790, 200), [220, 40, 40]);
    assert.deepEqual(at(withPic, 1020, 200), [40, 200, 60]);
    assert.deepEqual(at(withPic, 790, 430), [40, 70, 220]);
    assert.deepEqual(at(withPic, 1020, 430), [240, 220, 40]);
    // The rounded corner is not painted with the picture.
    assert.notDeepEqual(at(withPic, 681, 91), [220, 40, 40]);
    // The left column (text) is the same background as the plain card at a spot without text.
    assert.deepEqual(at(withPic, 40, 600), at(plain, 40, 600));
  });

  test('a non-square picture is centre-cropped; a big one is averaged down', () => {
    const wide = decodePng(renderCard(card, { width: 300, height: 100, rgb: quadrants(300, 100) }));
    const at = (x, y) => [...wide.rgb.subarray((y * CARD_WIDTH + x) * 3, (y * CARD_WIDTH + x) * 3 + 3)];
    assert.deepEqual(at(800, 150), [220, 40, 40]);
    assert.deepEqual(at(1000, 500), [240, 220, 40]);
    const big = decodePng(renderCard(card, { width: 1400, height: 1400, rgb: quadrants(1400, 1400) }));
    assert.equal(big.width, CARD_WIDTH);
  });
});

// ------------------------------------------------------------------ fake model endpoints

function startFakeModels() {
  const calls = { chat: [], images: [] };
  const opts = {
    scene: 'Coffee cup, phin filter, wooden table.',
    imageStatus: 200,
    imageBody: null, // override the JSON answer
    imageDelayMs: 0,
    colour: [200, 120, 40],
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const json = body ? JSON.parse(body) : null;
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
      };
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        calls.chat.push({ body: json, headers: req.headers });
        return send(200, { choices: [{ message: { role: 'assistant', content: opts.scene } }] });
      }
      if (req.method === 'POST' && req.url === '/v1/images/generations') {
        calls.images.push({ body: json, headers: req.headers });
        if (opts.imageDelayMs) await sleep(opts.imageDelayMs);
        if (opts.imageStatus !== 200) return send(opts.imageStatus, { error: { message: 'out of memory' } });
        if (opts.imageBody) return send(200, opts.imageBody);
        const n = calls.images.length;
        const rgb = new Uint8Array(32 * 32 * 3);
        for (let i = 0; i < rgb.length; i += 3) rgb.set([opts.colour[0], opts.colour[1], (opts.colour[2] + n * 20) & 0xff], i);
        return send(200, { created: 1, data: [{ b64_json: encodePng(32, 32, rgb).toString('base64') }] });
      }
      send(404, { error: 'no' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}/v1`;
      resolve({ url, calls, opts, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
    });
  });
}

function coverConfig(models, extra = {}) {
  return {
    covers: {
      imageUrl: models.url, promptUrl: models.url, pauseSec: 0, publishDelayMs: 0, timeoutSec: 5, ...extra,
    },
  };
}

const PAGE = '<!doctype html><title>Hướng dẫn pha cà phê phin</title><h1>Pha cà phê phin</h1><h2>Chuẩn bị</h2><p>Phin, cà phê xay, nước sôi.</p><h2>Các bước</h2>';

describe('the cover worker and API', () => {
  let models;
  let srv;
  before(async () => {
    models = await startFakeModels();
    srv = await startTestServer({}, coverConfig(models, { promptKey: 'llm-key', imageKey: 'img-key', imageModel: 'sdxs', promptModel: 'qwen' }));
  });
  after(async () => {
    await srv.stop();
    await models.close();
  });

  const cover = async (id) => (await srv.get(`/api/artifacts/${id}/cover`)).body;
  const ready = (id, label) => waitFor(async () => {
    const c = await cover(id);
    return c.state === 'ready' || c.state === 'failed' ? c : null;
  }, 5000, label);

  test('a new artifact gets a picture of a scene the language model wrote from its title and headings', async () => {
    const chatBefore = models.calls.chat.length;
    const r = await srv.publish({ description: 'Từng bước pha một ly', files: [file('index.html', PAGE)] });
    assert.equal(r.status, 201);
    const id = r.body.artifact.id;
    const c = await ready(id, 'picture');
    assert.equal(c.state, 'ready');
    assert.equal(c.enabled, true);
    assert.equal(c.picture.source, 'model');
    assert.equal(c.picture.scene, 'a still life of coffee cup, phin filter and wooden table');
    assert.equal(c.picture.width, 32);
    assert.equal(c.picture.current, true);
    assert.match(c.preview, new RegExp(`^/a/${id}/og\\.png\\?v=`));

    const chat = models.calls.chat[chatBefore];
    assert.equal(chat.headers.authorization, 'Bearer llm-key');
    assert.equal(chat.body.model, 'qwen');
    const user = chat.body.messages.find((m) => m.role === 'user').content;
    assert.match(user, /Title: Hướng dẫn pha cà phê phin/);
    assert.match(user, /Description: Từng bước pha một ly/);
    assert.match(user, /Headings: Pha cà phê phin; Chuẩn bị; Các bước/);

    const img = models.calls.images.at(-1);
    assert.equal(img.headers.authorization, 'Bearer img-key');
    assert.deepEqual({ ...img.body, prompt: undefined }, { prompt: undefined, n: 1, size: '512x512', output_format: 'png', model: 'sdxs' });
    assert.match(img.body.prompt, /^a still life of coffee cup, phin filter and wooden table, hand-drawn ink illustration/);

    // Stored as a blob of the artifact and recorded in meta.json.
    const meta = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'artifacts', id, 'meta.json'), 'utf8'));
    assert.equal(meta.cover.picture.source, 'model');
    assert.ok(fs.existsSync(path.join(srv.dataDir, 'artifacts', id, 'blobs', meta.cover.picture.sha256)));
    assert.equal(meta.updatedAt, meta.createdAt, 'a picture is not an update');

    // The card has it, and its URL changed with it.
    const page = await srv.get(`/a/${id}`);
    const data = viewerData(page.text);
    assert.equal(data.cover.state, 'ready');
    assert.equal(data.cover.preview, c.preview);
    assert.ok(data.preview.image.endsWith(c.preview));
    const og = await srv.get(c.preview);
    assert.equal(og.res.headers.get('content-type'), 'image/png');
    const png = decodePng(Buffer.from(await (await fetch(srv.base + c.preview, { headers: srv.auth })).arrayBuffer()));
    const px = [...png.rgb.subarray((300 * CARD_WIDTH + 900) * 3, (300 * CARD_WIDTH + 900) * 3 + 3)];
    assert.deepEqual(px.slice(0, 2), [200, 120]);
  });

  test('a new version with the same title keeps the picture; a new title draws a new one', async () => {
    const id = (await srv.publish({ title: 'Kubernetes upgrade runbook', files: [file('index.html', '<h1>Upgrade</h1>')] })).body.artifact.id;
    const first = await ready(id);
    const imagesBefore = models.calls.images.length;
    await srv.update(id, { files: [file('index.html', '<h1>Upgrade</h1><h2>Rollback</h2>')] });
    await sleep(150);
    assert.equal(models.calls.images.length, imagesBefore, 'no new picture for a content change');
    assert.equal((await cover(id)).picture.createdAt, first.picture.createdAt);

    await srv.patch(id, { title: 'Kubernetes rollback runbook' });
    const second = await waitFor(async () => {
      const c = await cover(id);
      return c.state === 'ready' && c.picture.createdAt !== first.picture.createdAt ? c : null;
    });
    assert.equal(second.picture.current, true);
    assert.match(models.calls.chat.at(-1).body.messages[1].content, /Kubernetes rollback runbook/);
    // The replaced picture's blob is gone.
    const blobs = fs.readdirSync(path.join(srv.dataDir, 'artifacts', id, 'blobs'));
    assert.equal(blobs.length, 3, 'two page versions + one picture');
  });

  test("the owner's own scene skips the language model; null goes back to automatic", async () => {
    const id = (await srv.publish({ title: 'Đà Lạt 3 ngày', files: [file('index.html', '<h1>Đà Lạt</h1>')] })).body.artifact.id;
    await ready(id);
    const chatBefore = models.calls.chat.length;
    const r = await srv.request('POST', `/api/artifacts/${id}/cover`, { json: { scene: '  a pine forest\nby a misty lake ' } });
    assert.equal(r.status, 202);
    assert.equal(r.body.scene, 'a pine forest by a misty lake');
    assert.ok(['queued', 'drawing', 'ready'].includes(r.body.state));
    const c = await waitFor(async () => {
      const s = await cover(id);
      return s.state === 'ready' && s.picture.source === 'owner' ? s : null;
    });
    assert.equal(c.picture.scene, 'a pine forest by a misty lake');
    assert.equal(models.calls.chat.length, chatBefore, 'no language model call');
    assert.match(models.calls.images.at(-1).body.prompt, /^a pine forest by a misty lake, /);

    await srv.request('POST', `/api/artifacts/${id}/cover`, { json: { scene: null } });
    const auto = await waitFor(async () => {
      const s = await cover(id);
      return s.state === 'ready' && s.picture.source === 'model' ? s : null;
    });
    assert.equal(auto.scene, '');
  });

  test('{} draws a new picture now even when the current one is fresh', async () => {
    const id = (await srv.publish({ title: 'Weekly notes', files: [file('index.html', '<h1>Notes</h1>')] })).body.artifact.id;
    const first = await ready(id);
    const r = await srv.request('POST', `/api/artifacts/${id}/cover`, { json: {} });
    assert.equal(r.status, 202);
    const next = await waitFor(async () => {
      const s = await cover(id);
      return s.state === 'ready' && s.picture.createdAt !== first.picture.createdAt ? s : null;
    });
    assert.notEqual(next.preview, first.preview, 'the card URL changes with the picture');
  });

  test('off removes the picture and its blob; the card goes back to plain; {} turns it on again', async () => {
    const id = (await srv.publish({ title: 'Plain card please', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
    const first = await ready(id);
    const sha = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'artifacts', id, 'meta.json'), 'utf8')).cover.picture.sha256;
    const r = await srv.request('POST', `/api/artifacts/${id}/cover`, { json: { off: true } });
    assert.equal(r.status, 202);
    assert.equal(r.body.state, 'off');
    assert.equal(r.body.off, true);
    assert.equal(r.body.picture, null);
    assert.notEqual(r.body.preview, first.preview);
    assert.ok(!fs.existsSync(path.join(srv.dataDir, 'artifacts', id, 'blobs', sha)));
    // Stays off: a rename doesn't draw one.
    const imagesBefore = models.calls.images.length;
    await srv.patch(id, { title: 'Plain card, renamed' });
    await sleep(150);
    assert.equal(models.calls.images.length, imagesBefore);
    assert.equal((await cover(id)).state, 'off');

    const on = await srv.request('POST', `/api/artifacts/${id}/cover`, { json: {} });
    assert.equal(on.body.off, false);
    assert.equal((await ready(id)).state, 'ready');
  });

  test('failures are reported, not retried in a loop, and a new request tries again', async () => {
    models.opts.imageStatus = 500;
    try {
      const id = (await srv.publish({ title: 'Will fail', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const c = await ready(id);
      assert.equal(c.state, 'failed');
      assert.match(c.error, /answered 500: .*out of memory/);
      const n = models.calls.images.length;
      srv.app.covers.scan(); // a scan right away leaves a recent failure alone
      await sleep(150);
      assert.equal(models.calls.images.length, n);
      models.opts.imageStatus = 200;
      await srv.request('POST', `/api/artifacts/${id}/cover`, { json: {} });
      assert.equal((await ready(id)).state, 'ready');
    } finally {
      models.opts.imageStatus = 200;
    }
  });

  test('an answer that is not a usable PNG is a failure', async () => {
    models.opts.imageBody = { data: [{ b64_json: Buffer.from('not a png').toString('base64') }] };
    try {
      const id = (await srv.publish({ title: 'Bad picture', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const c = await ready(id);
      assert.equal(c.state, 'failed');
      assert.match(c.error, /not a usable PNG/);
      models.opts.imageBody = { data: [{ url: 'https://elsewhere.example/x.png' }] };
      await srv.request('POST', `/api/artifacts/${id}/cover`, { json: {} });
      const c2 = await waitFor(async () => {
        const s = await cover(id);
        return s.state === 'failed' && /b64_json/.test(s.error) ? s : null;
      });
      assert.match(c2.error, /sent no picture/);
    } finally {
      models.opts.imageBody = null;
    }
  });

  test('a passcode-protected card shows no picture to link viewers; the owner still sees it', async () => {
    const id = (await srv.publish({ title: 'Secret plans', visibility: 'link', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
    await ready(id);
    await srv.patch(id, { passcode: 'correct horse' });
    const anon = await fetch(`${srv.base}/a/${id}/og.png`);
    const anonPng = decodePng(Buffer.from(await anon.arrayBuffer()));
    const at = (img) => [...img.rgb.subarray((300 * CARD_WIDTH + 900) * 3, (300 * CARD_WIDTH + 900) * 3 + 3)];
    assert.notDeepEqual(at(anonPng).slice(0, 2), [200, 120]);
    const own = decodePng(Buffer.from(await (await fetch(`${srv.base}/a/${id}/og.png`, { headers: srv.auth })).arrayBuffer()));
    assert.deepEqual(at(own).slice(0, 2), [200, 120]);
  });

  test('bad requests', async () => {
    const id = (await srv.publish({ title: 'Validation', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
    const post = (json) => srv.request('POST', `/api/artifacts/${id}/cover`, { json });
    assert.equal((await post({ nope: 1 })).status, 400);
    assert.equal((await post({ scene: 5 })).status, 400);
    assert.equal((await post({ scene: 'x'.repeat(SCENE_MAX + 1) })).status, 400);
    assert.equal((await post({ off: 'yes' })).status, 400);
    assert.equal((await srv.request('PUT', `/api/artifacts/${id}/cover`, { json: {} })).status, 405);
    assert.equal((await srv.request('POST', '/api/artifacts/zzzzzzzzzzzzzzzzzzzzzzzz/cover', { json: {} })).status, 404);
    assert.equal((await srv.request('GET', `/api/artifacts/${id}/cover`, { bearer: false })).status, 401);
  });

  test('deleting an artifact while its picture is queued is harmless', async () => {
    models.opts.imageDelayMs = 300;
    try {
      const id = (await srv.publish({ title: 'Short-lived', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      await sleep(50); // drawing
      assert.equal((await srv.request('DELETE', `/api/artifacts/${id}`)).status, 204);
      await srv.app.covers.idle();
      assert.ok(!fs.existsSync(path.join(srv.dataDir, 'artifacts', id)));
    } finally {
      models.opts.imageDelayMs = 0;
    }
  });
});

describe('without a language model, or turned off', () => {
  test('no COVER_PROMPT_URL: the title and description are the scene', async () => {
    const models = await startFakeModels();
    const srv = await startTestServer({}, coverConfig(models, { promptUrl: null }));
    try {
      const id = (await srv.publish({ title: 'A red bicycle', description: 'by the lake', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const c = await waitFor(async () => {
        const s = (await srv.get(`/api/artifacts/${id}/cover`)).body;
        return s.state === 'ready' ? s : null;
      });
      assert.equal(c.picture.source, 'title');
      assert.equal(c.picture.scene, 'A red bicycle: by the lake');
      assert.equal(models.calls.chat.length, 0);
    } finally {
      await srv.stop();
      await models.close();
    }
  });

  test('no COVER_IMAGE_URL: nothing is drawn, the API says so and the card is unchanged', async () => {
    const srv = await startTestServer();
    try {
      const id = (await srv.publish({ title: 'Plain', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const get = await srv.get(`/api/artifacts/${id}/cover`);
      assert.equal(get.status, 200);
      assert.equal(get.body.enabled, false);
      assert.equal(get.body.state, 'disabled');
      const post = await srv.request('POST', `/api/artifacts/${id}/cover`, { json: {} });
      assert.equal(post.status, 409);
      assert.equal(post.body.error, 'covers_off');
      assert.equal(viewerData((await srv.get(`/a/${id}`)).text).cover, null);
    } finally {
      await srv.stop();
    }
  });

  test('pictures survive a restart; a damaged cover record is just "no picture"', async () => {
    const models = await startFakeModels();
    const srv = await startTestServer({}, coverConfig(models));
    const id = (await srv.publish({ title: 'Survivor', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
    const bad = (await srv.publish({ title: 'Damaged', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
    await waitFor(async () => (await srv.get(`/api/artifacts/${bad}/cover`)).body.state === 'ready');
    const first = await waitFor(async () => {
      const s = (await srv.get(`/api/artifacts/${id}/cover`)).body;
      return s.state === 'ready' ? s : null;
    });
    await srv.stop({ keepData: true });
    const metaFile = path.join(srv.dataDir, 'artifacts', bad, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    meta.cover = { scene: 7, off: 'yes', picture: { sha256: 'nope' } };
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    const srv2 = await startTestServer({ DATA_DIR: srv.dataDir }, coverConfig(models));
    try {
      const again = (await srv2.get(`/api/artifacts/${id}/cover`)).body;
      assert.equal(again.state, 'ready');
      assert.equal(again.picture.createdAt, first.picture.createdAt);
      const damaged = (await srv2.get(`/api/artifacts/${bad}/cover`)).body;
      assert.equal(damaged.picture, null);
      assert.equal(damaged.off, false);
      srv2.app.covers.scan(); // the periodic scan draws missing pictures
      assert.equal((await waitFor(async () => {
        const s = (await srv2.get(`/api/artifacts/${bad}/cover`)).body;
        return s.state === 'ready' ? s : null;
      })).state, 'ready');
    } finally {
      await srv2.stop();
      await models.close();
    }
  });

  test('shutting down cancels a picture in progress', async () => {
    const models = await startFakeModels();
    models.opts.imageDelayMs = 4000;
    const srv = await startTestServer({}, coverConfig(models, { timeoutSec: 30 }));
    try {
      await srv.publish({ title: 'Slow', files: [file('index.html', '<h1>x</h1>')] });
      await waitFor(() => models.calls.images.length === 1, 3000, 'drawing to start');
      const t = Date.now();
      await srv.stop();
      assert.ok(Date.now() - t < 2000, `stopped in ${Date.now() - t} ms`);
    } finally {
      await models.close();
    }
  });

  test("a rename or republish doesn't push back a picture the owner already asked for", async () => {
    const models = await startFakeModels();
    models.opts.imageDelayMs = 400;
    const srv = await startTestServer({}, coverConfig(models, { publishDelayMs: 1500 }));
    try {
      const a = (await srv.publish({ title: 'Kite festival', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const b = (await srv.publish({ title: 'Busy worker', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      await srv.request('POST', `/api/artifacts/${b}/cover`, { json: {} }); // keeps the worker busy for 400 ms
      await waitFor(() => models.calls.images.length === 1, 2000, 'b drawing');
      const t = Date.now();
      await srv.request('POST', `/api/artifacts/${a}/cover`, { json: { scene: 'a red kite over a beach' } });
      await srv.patch(a, { title: 'Kite festival 2026' }); // would queue a picture 1.5 s from now
      await waitFor(() => models.calls.images.some((c) => /red kite/.test(c.body.prompt)), 3000, "the owner's picture");
      assert.ok(Date.now() - t < 1200, `drawn after ${Date.now() - t} ms`);
    } finally {
      await srv.stop();
      await models.close();
    }
  });

  test('the pause between background jobs; the owner does not wait for it', async () => {
    const models = await startFakeModels();
    const srv = await startTestServer({}, coverConfig(models, { pauseSec: 1.5 }));
    try {
      const a = (await srv.publish({ title: 'First', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      const b = (await srv.publish({ title: 'Second', files: [file('index.html', '<h1>x</h1>')] })).body.artifact.id;
      await waitFor(() => models.calls.images.length === 1, 3000, 'first picture');
      await sleep(400);
      assert.equal(models.calls.images.length, 1, 'the second waits for the pause');
      await waitFor(() => models.calls.images.length === 2, 4000, 'second picture after the pause');
      // Right after a job: an owner request goes ahead without waiting out the pause.
      await waitFor(async () => (await srv.get(`/api/artifacts/${b}/cover`)).body.state === 'ready', 3000);
      const t = Date.now();
      await srv.request('POST', `/api/artifacts/${a}/cover`, { json: {} });
      await waitFor(() => models.calls.images.length === 3, 3000, 'owner request');
      assert.ok(Date.now() - t < 1200, `owner waited ${Date.now() - t} ms`);
    } finally {
      await srv.stop();
      await models.close();
    }
  });
});
