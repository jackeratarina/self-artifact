// Cover pictures for link-preview cards. Optional: off unless COVER_IMAGE_URL is set.
//
// A background worker gives each artifact one picture of its topic. The scene comes from the owner
// (or their agent), else a small language model writes it from the title, description and headings
// (any OpenAI-compatible /chat/completions endpoint, e.g. llama.cpp's llama-server), else the
// title and description are used as they are. An image model draws it (any OpenAI-compatible
// /images/generations endpoint returning PNG, e.g. stable-diffusion.cpp's sd-server).
//
// Jobs run one at a time with a pause between them, so a small server's CPU gets to cool down.
// The picture is stored as a blob of the artifact and recorded in meta.cover (see store.js).
// Nothing is sent anywhere but the two configured endpoints.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { decodePng } from './og/png.js';
import { isHtmlType } from './mime.js';

export const SCENE_MAX = 300;
const SCAN_EVERY_MS = 15 * 60 * 1000;
const FIRST_SCAN_MS = 30 * 1000;
const RETRY_AFTER_MS = 30 * 60 * 1000;
const TOPIC_BYTES = 256 * 1024;
const PROMPT_TIMEOUT_MS = 60 * 1000;
const MAX_ANSWER_BYTES = 48 * 1024 * 1024; // a 2048×2048 PNG in base64 fits

/** The response body as text, refusing more than `max` bytes. */
async function readCapped(res, max, host) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new Error(`${host} sent too much (${declared} bytes)`);
  if (!res.body) return '';
  const parts = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) throw new Error(`${host} sent too much (over ${max} bytes)`);
    parts.push(chunk);
  }
  return Buffer.concat(parts.map((c) => Buffer.from(c.buffer, c.byteOffset, c.length))).toString('utf8');
}

// The language model only names objects: a small one follows that far better than "write a scene
// without screens or people", and the server builds the scene from them (sceneFromObjects).
const SYSTEM_PROMPT = [
  'You help an illustrator draw a cover picture for a web page.',
  'Given the page title, description and headings in any language, name 3 physical objects',
  'that together hint at what the page is about and are easy to draw.',
  'Things only: no people, no screens or computers, no text, letters, logos or charts.',
  'Reply in English with the 3 objects separated by commas, nothing else.',
].join(' ');

// Objects a small image model draws badly or that bring garbled text in: dropped from the list.
const UNDRAWABLE = new RegExp('\\b(?:people|persons?|man|men|woman|women|boys?|girls?|child(?:ren)?|kids?|developers?|' +
  'engineers?|users?|team|crowd|faces?|hands?|screens?|monitors?|laptops?|computers?|displays?|smartphones?|phones?|' +
  'tablets?|text|letters?|words?|logos?|charts?|graphs?|code|diagrams?|signs?)\\b', 'i');
const FALLBACK_OBJECTS = ['an open notebook', 'a pencil', 'a cup of tea'];

/** One line of plain text: no control characters, whitespace collapsed. */
export function cleanScene(s, max = SCENE_MAX) {
  const text = String(s ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max).replace(/\s+\S*$/, '') || text.slice(0, max) : text;
}

/** A model's answer without <think>…</think> blocks (an unclosed one hides the rest). */
function stripThinking(answer) {
  let text = String(answer ?? '').slice(0, 4000);
  for (let i = text.search(/<think>/i); i >= 0; i = text.search(/<think>/i)) {
    const end = text.toLowerCase().indexOf('</think>', i);
    text = text.slice(0, i) + ' ' + (end < 0 ? '' : text.slice(end + 8));
  }
  return text;
}

/**
 * "a still life of X, Y and Z" from a model's list of objects (commas, "and", one per line or
 * numbered all work). Objects it can't draw well (people, screens, text …) are dropped; with
 * nothing left, a neutral still life.
 */
export function sceneFromObjects(answer) {
  const objects = [];
  for (const part of stripThinking(answer).split(/[\r\n,;]+|\s+and\s+/i)) {
    const t = cleanScene(part, 60)
      .replace(/^(?:[-*>#•]+|\d+[.)])\s*/, '')
      .replace(/^(?:objects?|things?|answer)\s*:\s*/i, '')
      .replace(/^(?:and|or)\s+/i, '')
      .replace(/^["'`“”‘’]+|["'`“”‘’.!:]+$/g, '')
      .trim()
      .toLowerCase();
    const bare = t.replace(/^(?:an?|the|some)\s+/, '');
    if (bare.length < 2 || /^(?:an?|the|some|and|or|of)$/.test(bare) || t.split(' ').length > 6 || UNDRAWABLE.test(t)) continue;
    if (!objects.some((o) => o.replace(/^(?:an?|the|some)\s+/, '') === bare)) objects.push(t);
    if (objects.length === 3) break;
  }
  const list = objects.length ? objects : FALLBACK_OBJECTS;
  return `a still life of ${list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]}`;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** `html` without comments and script/style/svg/template/noscript/head blocks, in one pass. */
function stripBlocks(html) {
  const lower = html.toLowerCase();
  const re = /<!--|<(script|style|svg|template|noscript|head)\b/gi;
  let out = '';
  let pos = 0;
  let m;
  while ((m = re.exec(html))) {
    out += html.slice(pos, m.index) + ' ';
    const closer = m[1] ? `</${m[1].toLowerCase()}` : '-->';
    const close = lower.indexOf(closer, re.lastIndex);
    if (close < 0) return out; // unclosed: drop the rest
    const end = m[1] ? html.indexOf('>', close) : close + 2;
    pos = end < 0 ? html.length : end + 1;
    re.lastIndex = pos;
  }
  return out + html.slice(pos);
}

const TAG_RE = /<[^<>]*>/g; // [^<>] keeps this linear on text full of "<"

/** Headings (h1-h3) and a little body text from the start of an HTML or text page. */
export function topicOf(buf, type) {
  const src = buf.subarray(0, TOPIC_BYTES).toString('utf8');
  const headings = [];
  const add = (h) => {
    const t = cleanScene(decodeEntities(h), 100);
    if (t && !headings.includes(t) && headings.length < 8) headings.push(t);
  };
  let text = '';
  if (isHtmlType(type)) {
    const html = stripBlocks(src);
    // Pair each <hN> with the next </hN> (precomputed from the end, so this stays linear).
    const tags = [...html.matchAll(/<(\/?)h([1-3])\b[^<>]*>/gi)];
    const nextClose = new Array(tags.length);
    const seen = { 1: -1, 2: -1, 3: -1 };
    for (let i = tags.length - 1; i >= 0; i--) {
      nextClose[i] = seen[tags[i][2]];
      if (tags[i][1]) seen[tags[i][2]] = i;
    }
    for (let i = 0; i < tags.length && headings.length < 8; i++) {
      const j = nextClose[i];
      if (tags[i][1] || j < 0) continue;
      add(html.slice(tags[i].index + tags[i][0].length, tags[j].index).replace(TAG_RE, ' '));
      i = j;
    }
    text = decodeEntities(html.replace(TAG_RE, ' '));
  } else {
    for (const m of src.matchAll(/^#{1,3}[ \t]+(.+)$/gm)) add(m[1]);
    text = src;
  }
  return { headings, text: cleanScene(text, 400) };
}

const keyOf = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 22);

/**
 * @param {object} deps
 * @param {object|null} deps.settings  settings.covers (null = off)
 * @param {import('./store.js').Store} deps.store
 * @param {object} deps.logger
 * @param {typeof fetch} [deps.fetch]
 */
export function createCovers({ settings, store, logger, fetch: fetchImpl = globalThis.fetch }) {
  const cfg = settings || null;
  const queue = new Map(); // id → { force, notBefore }, in arrival order
  const failures = new Map(); // id → { at, error }
  let current = null; // id being drawn
  let stopped = false;
  let wake = null;
  let timer = null;
  let scanTimer = null;
  let loop = null;
  const stopCtl = new AbortController(); // cancels requests in flight on shutdown

  const enabled = Boolean(cfg);

  /** What should be drawn for this artifact now, and the key that says whether a picture is stale. */
  function wanted(meta) {
    const cover = meta.cover || {};
    if (cover.scene) return { key: keyOf(['owner', cover.scene, cfg.style]), source: 'owner' };
    return { key: keyOf(['auto', meta.title, meta.description, cfg.style, Boolean(cfg.promptUrl)]), source: null };
  }

  function needsPicture(meta) {
    const cover = meta.cover || {};
    if (cover.off) return false;
    return !cover.picture || cover.picture.key !== wanted(meta).key;
  }

  function enqueue(id, { force = false, delayMs = 0 } = {}) {
    if (!enabled || stopped) return;
    const prev = queue.get(id);
    // A later trigger never pushes back a job that is already waiting (e.g. the owner's request).
    const notBefore = Math.min(Date.now() + delayMs, prev ? prev.notBefore : Infinity);
    queue.set(id, { force: force || Boolean(prev && prev.force), notBefore });
    failures.delete(id);
    poke();
  }

  function poke() {
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
  }

  /** The owner's requests (force) first, then the rest in arrival order. */
  function nextJob() {
    const now = Date.now();
    let soonest = Infinity;
    let first = null;
    for (const [id, job] of queue) {
      if (job.notBefore > now) {
        soonest = Math.min(soonest, job.notBefore);
        continue;
      }
      if (job.force) return { id, job, wait: 0 };
      first ??= { id, job, wait: 0 };
    }
    return first || { id: null, job: null, wait: soonest - now };
  }

  const ownerWaiting = () => [...queue.values()].some((j) => j.force && j.notBefore <= Date.now());

  async function sleep(ms) {
    await new Promise((resolve) => {
      wake = resolve;
      if (Number.isFinite(ms)) {
        timer = setTimeout(() => {
          timer = null;
          poke();
        }, Math.max(0, ms));
        timer.unref?.();
      }
    });
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function run() {
    while (!stopped) {
      const { id, job, wait } = nextJob();
      if (!id) {
        await sleep(wait);
        continue;
      }
      queue.delete(id);
      current = id;
      let worked = false;
      try {
        worked = await draw(id, job.force);
        failures.delete(id);
      } catch (err) {
        if (stopped) break;
        failures.set(id, { at: Date.now(), error: String(err && err.message ? err.message : err).slice(0, 300) });
        logger.warn(`cover picture for ${id} failed: ${err && err.message ? err.message : err}`);
        worked = true;
      } finally {
        current = null;
      }
      if (worked && cfg.pauseMs > 0 && !stopped) {
        // Let the CPU cool down before the next background job; the owner's requests don't wait.
        const until = Date.now() + cfg.pauseMs;
        while (!stopped && Date.now() < until && !ownerWaiting()) await sleep(until - Date.now());
      }
    }
  }

  async function callJson(url, key, body, timeoutMs) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    let res;
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), stopCtl.signal]);
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (err) {
      if (stopCtl.signal.aborted) throw new Error('stopped');
      const why = err && err.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (err.cause?.code || err.message);
      throw new Error(`${new URL(url).host}: ${why}`);
    }
    const text = await readCapped(res, MAX_ANSWER_BYTES, new URL(url).host);
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}: ${cleanScene(text.slice(0, 2000), 160)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${new URL(url).host} did not answer with JSON`);
    }
  }

  async function sceneFor(meta) {
    const cover = meta.cover || {};
    if (cover.scene) return { scene: cover.scene, source: 'owner' };
    let topic = { headings: [], text: '' };
    const latest = meta.versions[meta.versions.length - 1];
    const entry = latest.files.find((f) => f.path === latest.entry);
    if (entry && (isHtmlType(entry.type) || /^text\//.test(entry.type))) {
      try {
        const fh = await fsp.open(store.blobPath(meta.id, entry.sha256), 'r');
        try {
          const buf = Buffer.alloc(Math.min(entry.size, TOPIC_BYTES));
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          topic = topicOf(buf.subarray(0, bytesRead), entry.type);
        } finally {
          await fh.close();
        }
      } catch (err) {
        logger.warn(`cover picture for ${meta.id}: could not read the page: ${err.message}`);
      }
    }
    if (!cfg.promptUrl) {
      const scene = cleanScene([meta.title, meta.description].filter(Boolean).join(': '));
      return { scene: scene || 'an abstract shape', source: 'title' };
    }
    const user = [
      `Title: ${cleanScene(meta.title, 200)}`,
      `Description: ${cleanScene(meta.description, 300) || '-'}`,
      `Headings: ${topic.headings.join('; ') || '-'}`,
      topic.headings.length < 3 && topic.text ? `Text: ${topic.text}` : null,
    ].filter(Boolean).join('\n');
    const body = {
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }],
      max_tokens: 80,
      temperature: 0.4,
    };
    if (cfg.promptModel) body.model = cfg.promptModel;
    const answer = await callJson(`${cfg.promptUrl}/chat/completions`, cfg.promptKey, body, Math.min(cfg.timeoutMs, PROMPT_TIMEOUT_MS));
    const content = answer?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('the language model sent no answer');
    return { scene: sceneFromObjects(content), source: 'model' };
  }

  async function picture(prompt) {
    const body = { prompt, n: 1, size: cfg.size, output_format: 'png' };
    if (cfg.imageModel) body.model = cfg.imageModel;
    const answer = await callJson(`${cfg.imageUrl}/images/generations`, cfg.imageKey, body, cfg.timeoutMs);
    const b64 = answer?.data?.[0]?.b64_json;
    if (typeof b64 !== 'string' || !b64) throw new Error('the image model sent no picture (b64_json)');
    const png = Buffer.from(b64, 'base64');
    let img;
    try {
      img = decodePng(png);
    } catch (err) {
      throw new Error(`the image model's picture is not a usable PNG (${err.message})`);
    }
    return { png, width: img.width, height: img.height };
  }

  /** Draw (or redraw) one picture. Returns false when there was nothing to do. */
  async function draw(id, force) {
    const meta = store.get(id);
    if (!meta || (meta.cover || {}).off) return false;
    if (!force && !needsPicture(meta)) return false;
    const { key } = wanted(meta);
    const { scene, source } = await sceneFor(meta);
    const pic = await picture(cfg.style ? `${scene}, ${cfg.style}` : scene);
    const sha256 = crypto.createHash('sha256').update(pic.png).digest('hex');
    let replaced = null;
    await store.lock(id, async () => {
      const cur = store.get(id);
      if (!cur || (cur.cover || {}).off) return;
      await store.writeBlob(id, sha256, pic.png);
      const cover = { scene: '', off: false, ...(cur.cover || {}) };
      replaced = cover.picture && cover.picture.sha256 !== sha256 ? cover.picture.sha256 : null;
      cover.picture = {
        sha256, width: pic.width, height: pic.height, scene, source, key, createdAt: new Date().toISOString(),
      };
      await store.saveMeta({ ...cur, cover });
      if (replaced) await store.removeBlob(id, replaced);
    });
    logger.info(`cover picture for ${id} (${source}): ${scene}`);
    return true;
  }

  /** Queue every artifact whose picture is missing or stale, most recently updated first. */
  function scan() {
    if (!enabled || stopped) return;
    const now = Date.now();
    const metas = store.all().slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    for (const meta of metas) {
      if (queue.has(meta.id) || current === meta.id) continue;
      const failed = failures.get(meta.id);
      if (failed && now - failed.at < RETRY_AFTER_MS) continue;
      if (needsPicture(meta)) {
        queue.set(meta.id, { force: false, notBefore: now });
      }
    }
    poke();
  }

  function stateOf(meta) {
    if (!enabled) return 'disabled';
    const cover = meta.cover || {};
    if (cover.off) return 'off';
    if (current === meta.id) return 'drawing';
    if (queue.has(meta.id)) return 'queued';
    if (failures.has(meta.id)) return 'failed';
    if (cover.picture) return 'ready';
    return 'missing';
  }

  return {
    enabled,

    /** Start the worker and the periodic scan for missing pictures. */
    start() {
      if (!enabled || loop) return;
      loop = run().catch((err) => logger.error(`cover worker stopped: ${err && err.stack ? err.stack : err}`));
      scanTimer = setTimeout(function tick() {
        scan();
        scanTimer = setTimeout(tick, SCAN_EVERY_MS);
        scanTimer.unref?.();
      }, FIRST_SCAN_MS);
      scanTimer.unref?.();
    },

    async stop() {
      stopped = true;
      clearTimeout(scanTimer);
      stopCtl.abort();
      poke();
      if (loop) await loop;
    },

    /** After a publish, update or metadata change: queue a picture if it is missing or stale. */
    changed(meta) {
      if (enabled && meta && needsPicture(meta)) enqueue(meta.id, { delayMs: cfg.publishDelayMs });
    },

    /** Queue a new picture now, even if the current one is fresh. */
    redraw(id) {
      enqueue(id, { force: true });
    },

    forget(id) {
      queue.delete(id);
      failures.delete(id);
    },

    /** Status for the owner: GET /api/artifacts/<id>/cover. */
    status(meta) {
      const cover = meta.cover || {};
      const p = cover.picture;
      const out = {
        enabled,
        state: stateOf(meta),
        scene: cover.scene || '',
        off: cover.off === true,
        // Only what the card shows: nothing while pictures are off (here or server-wide).
        picture: enabled && p && !cover.off
          ? { scene: p.scene, source: p.source, width: p.width, height: p.height, createdAt: p.createdAt, current: p.key === wanted(meta).key }
          : null,
      };
      const failed = failures.get(meta.id);
      if (out.state === 'failed' && failed) out.error = failed.error;
      return out;
    },

    /** For tests: run until the queue is empty and nothing is being drawn. */
    async idle() {
      while (queue.size > 0 || current) await new Promise((r) => setTimeout(r, 10));
    },

    scan,
  };
}
