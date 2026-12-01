# self-artifact — design spec (source of truth for all components)

self-artifact is a self-hosted version of the "Claude artifact" workflow: an agent (or a
person) writes an HTML page locally, publishes it with one command or tool call, and gets a
private URL on the owner's own server. Re-publishing the same file updates the same URL
(new version). Artifacts are private by default and can be shared with anyone who has the
link, optionally behind a passcode. Pages can optionally keep a small shared database (the `db`
capability).

Single owner (one admin token). Zero runtime npm dependencies: Node.js >= 22 built-ins only
(`node:http`, `node:fs`, `node:crypto`, `node:path`, `node:url`, `node:test`, global `fetch`).
ES modules everywhere (`"type": "module"`). 2-space indent, semicolons, single quotes.

## Repo layout and ownership

```
package.json                 (exists)
bin/self-artifact.js         CLI entry. Subcommands incl. `serve` (starts server) and `mcp`.
src/server/index.js          exports loadConfig, createApp, startServer, main
src/server/*.js              config, store, auth, content, db, runtime, http helpers ...
src/web/pages.js             server-side HTML render functions (signatures below)
src/web/assets/*             static UI files served at /assets/<name>
src/cli/*.js                 CLI implementation + API client (shared with MCP)
src/mcp/server.js            MCP stdio server
src/server/covers.js         cover pictures: background worker, scene writing, status
src/server/og/*              link-preview card: TrueType reader, rasterizer, PNG encode/decode
docker/covers/               sd-server image (Dockerfile) and models.sh (pinned model downloads)
docker-compose.covers.yml    optional overlay: the two model servers on an internal network
skills/self-artifact/SKILL.md  Claude Code skill, also served as the agent guide at /skill.md
test/*.test.js               node:test tests (`npm test` = `node --test test/*.test.js`)
test/helpers/*               test helpers (never named *.test.js)
docs/SPEC.md                 this file
```

## Configuration (environment variables, read by `loadConfig(env)`)

| var | default | meaning |
|---|---|---|
| `ADMIN_TOKEN` | — (required, >= 24 chars) | owner secret: API bearer token, also accepted as web login secret |
| `ADMIN_PASSWORD` | unset | optional alternative web-login secret, ≥ 12 chars (not valid as bearer token) |
| `SESSION_SECRET` | derived from ADMIN_TOKEN | master key for session cookies and content tokens |
| `PORT` | `8080` | listen port |
| `HOST` | `127.0.0.1` (Docker image sets `0.0.0.0`) | listen address |
| `DATA_DIR` | `./data` | storage root |
| `PUBLIC_URL` | `http://localhost:<PORT>` | absolute base for links in API responses / share links (no trailing slash) |
| `CONTENT_URL` | unset | optional separate origin for artifact content (iframe src). Unset → same origin, relative URLs |
| `TRUST_PROXY` | `false` | `1`/`true`: trust `CF-Connecting-IP`, `X-Forwarded-For`, `X-Forwarded-Proto` |
| `MAX_FILE_MB` | `25` | max decoded size of one uploaded file |
| `MAX_PUBLISH_MB` | `64` | max total decoded bytes uploaded in one publish |
| `MAX_FILES` | `500` | max files in one version |
| `CONTENT_TOKEN_TTL_HOURS` | `24` | lifetime of content capability URLs |
| `DB_MAX_KB` | `2048` | max serialized size of one artifact's database |
| `COVER_IMAGE_URL` | unset | cover pictures on: base of an OpenAI-compatible image API (`<base>/images/generations`) |
| `COVER_PROMPT_URL` | unset | base of an OpenAI-compatible chat API (`<base>/chat/completions`) that writes the scene |
| `COVER_IMAGE_MODEL`, `COVER_PROMPT_MODEL` | unset | `model` field to send |
| `COVER_IMAGE_KEY`, `COVER_PROMPT_KEY` | unset | `Authorization: Bearer` keys to send |
| `COVER_STYLE` | `hand-drawn ink illustration with a light watercolor wash, loose lines, white background` | appended to every scene (≤ 300 chars) |
| `COVER_SIZE` | `512x512` | `size` to ask for (each side 64–2048) |
| `COVER_PAUSE_SEC` | `10` | pause after each picture before the next background one (0–3600) |
| `COVER_TIMEOUT_SEC` | `180` | time limit per image request (the chat request: at most 60 s) |

Derived keys: `sessionKey = HMAC-SHA256(SESSION_SECRET || ADMIN_TOKEN, 'self-artifact:session:' + sha256hex(ADMIN_TOKEN + '\0' + (ADMIN_PASSWORD || '')))`
(so rotating the token or password always signs out every session),
`contentKey = HMAC-SHA256(SESSION_SECRET || ADMIN_TOKEN, 'self-artifact:content')`,
`unlockKey = HMAC-SHA256(SESSION_SECRET || ADMIN_TOKEN, 'self-artifact:unlock')` (passcode unlock cookies).
`loadConfig` throws a clear Error if ADMIN_TOKEN is missing/short.

## Identifiers and validation

- Artifact id: 24 chars `[a-z0-9]`, cryptographically random (`/^[a-z0-9]{24}$/`).
- Doc id (db): `/^[A-Za-z0-9_.-]{1,64}$/`; generated ids are 16 chars `[a-z0-9]`.
- Collection name: `/^[A-Za-z0-9_.-]{1,64}$/`.
- Published file path: 1..512 chars; no leading `/`; no `\`; no control chars (C0, DEL, C1) or
  bidi overrides/isolates (U+202A–U+202E, U+2066–U+2069); split on `/` → no empty segment (so no
  `//`, no trailing `/`), no segment starting with `.` (covers `.`, `..`, `.git`, `.env`); must not
  be `_sa` or start with `_sa/` (reserved). Case-sensitive.
- `title` ≤ 200 chars, `description` ≤ 1000, `icon` ≤ 40 (one short generic word, e.g. `chart`),
  `label` ≤ 60. Control characters are cleaned (tab/CR/LF/VT/FF → space; other C0, DEL, C1 and
  bidi overrides/isolates removed), then strings are trimmed; empty → unset.
- `visibility`: `"private"` (owner only, default) or `"link"` (anyone with the URL).
- `capabilities`: object; only key so far `db` (boolean, default false).
- `passcode` (PATCH only): compared after `normalize('NFC')` and trimming, so composed and
  decomposed Vietnamese match and stray spaces don't matter; then 6–128 code points, no C0/DEL/C1
  control characters. Stored only as a scrypt hash.

## Storage (filesystem, JSON + content-addressed blobs)

```
DATA_DIR/artifacts/<id>/meta.json        metadata (below)
DATA_DIR/artifacts/<id>/blobs/<sha256>   file contents (dedup within the artifact)
DATA_DIR/artifacts/<id>/db.json          database (only if used)
```

meta.json:
```json
{
  "id": "k3m9x0...", "title": "Sales dashboard", "description": "", "icon": "chart",
  "visibility": "private", "capabilities": { "db": false },
  "passcode": null,
  "createdAt": "2026-11-19T03:00:00.000Z", "updatedAt": "2026-11-19T03:05:00.000Z",
  "epoch": 1, "latest": 2,
  "cover": { "scene": "", "off": false,
             "picture": { "sha256": "…hex…", "width": 512, "height": 512, "scene": "A wooden table …",
                          "source": "model", "key": "…", "createdAt": "…" } },
  "versions": [
    { "version": 1, "createdAt": "…", "label": "Draft", "entry": "index.html", "size": 1234,
      "files": [ { "path": "index.html", "sha256": "…hex…", "size": 1234,
                   "type": "text/html; charset=utf-8" } ] }
  ]
}
```
- Writes are atomic (write temp file in same dir, then rename). Writes to one artifact are
  serialized (per-artifact async mutex). All metas are loaded into memory at startup.
- `epoch` increments whenever visibility changes from `link` to `private` or on `revokeLinks`;
  it is part of every content-token signature, so old content URLs stop working.
- `passcode`: `null`, or `{ "alg": "scrypt", "N": 16384, "r": 8, "p": 1, "salt": "<base64url, 16 bytes>",
  "hash": "<base64url, 32 bytes>", "setAt": "…" }` (a new random salt every time a passcode is set;
  loading accepts N 1024–65536, r 1–8, p 1–2). A malformed record makes the artifact fail to load
  (skipped with a warning) rather than become open.
- On disk only, a link-shared artifact with a passcode has `"visibility": "link+passcode"` (in memory
  and in the API it is `link` + `hasPasscode`). Builds before 0.5.0 ignore `passcode` but turn an
  unknown visibility into `private`, so running an older build fails closed (owner-only; if it saves
  the meta, the artifact stays private). `link+passcode` without a valid passcode record loads as
  `private`.
- `cover` (cover pictures, see below): `scene` is the owner's own description ("" = automatic),
  `off` turns the picture off, `picture` is `null` or the current picture, a blob of this artifact
  that no version file refers to. `source`: `owner` (their scene), `model` (written by the
  language model) or `title` (title and description as they are). `key` hashes what the picture
  was drawn from (scene or title + description, and the style); a different key means stale.
  A damaged or missing `cover` loads as `{ scene: "", off: false, picture: null }`. Builds before
  0.7.0 drop the field when they save the meta.
- Delete removes the whole artifact directory.

## Auth

- Owner = request with `Authorization: Bearer <ADMIN_TOKEN>` (timing-safe compare), or a valid
  session cookie.
- Session cookie `sa_session` = `v1.<expUnixSeconds>.<base64url(HMAC(sessionKey, "v1.<exp>"))>`;
  30 days; `HttpOnly; SameSite=Lax; Path=/`; `Secure` when the request is HTTPS: socket TLS,
  `X-Forwarded-Proto: https` with TRUST_PROXY, or a `Host` equal to the host of an https
  `PUBLIC_URL`/`CONTENT_URL`. HTTPS responses also carry `Strict-Transport-Security: max-age=31536000`.
- CSRF: cookie-authenticated requests with method POST/PUT/PATCH/DELETE to `/api/*` must carry
  header `X-SA-CSRF: 1`, else `403 {"error":"csrf"}`. Bearer requests don't need it.
  `/api/login` and `/api/logout` always require it.
- Failed logins and failed bearer auth are rate limited per client IP (IPv6 per /64): 10 failures /
  15 min → `429 {"error":"rate_limited"}` with `Retry-After`. `/api/login` also has a global budget
  of 100 failures / 15 min across all clients (bearer auth unaffected). The login body is read
  first, then check + compare + record happen synchronously (no race). Client IP =
  `CF-Connecting-IP`, else first `X-Forwarded-For` (both only with TRUST_PROXY), else socket address.

## Passcodes (link sharing with a passcode)

- While `visibility` is `link` and `passcode` is set, every non-owner request to `/a/<id>` or
  `/a/<id>/raw` gets the passcode form (`renderPasscodePage`, `200`) instead of the artifact,
  unless the request carries a valid unlock cookie. The form names nothing about the artifact (no
  title, description, version or content URL). Private artifacts still redirect to `/login`; the
  passcode never opens a private artifact. The owner never sees the form.
- `POST /a/<id>` or `POST /a/<id>/raw`, `Content-Type: application/x-www-form-urlencoded`, field
  `passcode`, body ≤ 4 KB. Works without JavaScript. Right → `303` to the same path with
  `Set-Cookie: sa_unlock=v1.<exp>.<sig>; Path=/a/<id>; Max-Age=604800; HttpOnly; SameSite=Lax`
  (+ `Secure` over HTTPS), `sig` = `base64url(HMAC-SHA256(unlockKey, "unlock/v1/<id>/<epoch>/<salt>/<exp>"))`,
  7 days. Wrong → the form again with `403`; empty → `400`; limits below (`429`, `503`); other content types → `415`; owner,
  no passcode or already unlocked → `303` to the page; private or missing → `303` to `/login`.
- An unlock is valid only for that artifact, its current `epoch` and its current passcode
  (salt): changing or removing the passcode, `revokeLinks`, or making the artifact private and
  sharing it again ends every unlock. Setting the passcode it already has changes nothing. People
  who know the passcode can of course enter it again: only a new passcode shuts them out.
- Limits (all configurable through `rateLimits`, see `DEFAULT_RATE_LIMITS` in config.js):
  - wrong passcodes per (artifact + current passcode, client IP or IPv6 /64): 10 / 15 min, and per
    (artifact + current passcode) across all clients: 50 / 15 min → the form with `429` "Too many
    wrong passcodes" and `Retry-After`, even for the right passcode. Each attempt is counted before
    the (async, ~40 ms) scrypt check and taken back when it succeeds, so concurrent guesses can't
    exceed the limits. The budgets are keyed by the passcode's salt: setting a new passcode starts
    fresh ones, which is how the owner ends a lockout. When the per-artifact budget runs out, one
    warning is logged (artifact id only; no guesses, no addresses).
  - every attempt, right or wrong, per client: token bucket 0.2/s, burst 10 → `429` "Too many
    attempts" (knowing the passcode doesn't buy unlimited scrypt work).
  - at most 2 scrypt checks at once server-wide (scrypt shares libuv's thread pool with file I/O);
    up to 32 more wait, the rest get the form with `503` "The server is busy" and `Retry-After: 2`.
    The wrong-passcode budgets are checked once a check slot is held.
- Content tokens: see below; every token of a passcode-protected artifact (owner tokens too) is
  signed over its salt, so all of them stop working when the passcode changes or is removed, and a
  leaked owner URL can't outlive a passcode change.

## Content capability URLs (how artifact pages are served)

Artifact files are never served from an unguarded path. The viewer page embeds the artifact in
a sandboxed iframe whose `src` is a capability URL:

```
<CONTENT_URL or ''>/c/<id>/<version>/<exp>.<k>.<sig>/<path>
```
- `exp` = unix seconds, `Math.ceil((nowSec + ttlSec) / 3600) * 3600` (stable within an hour).
- `k` = `o` (issued to owner) or `v` (issued to a link viewer).
- `sig` = first 32 chars of `base64url(HMAC-SHA256(contentKey, "<id>/<version>/<exp>/<k>/<epoch>"))`;
  while the artifact has a passcode, the signed string ends in `/<passcode salt>` (both kinds).
- Valid iff sig matches (timing-safe), `exp > now`, artifact exists, version exists, epoch is
  current. Invalid/expired → 403 small HTML page "This link has expired" with a link to `/a/<id>`.
- Path: URL-decode each segment; empty path or trailing `/` → append `index.html`; exact match
  against the version's file list; otherwise 404. Relative URLs inside a page (e.g. `style.css`)
  resolve under the same capability prefix, so multi-file artifacts work. Path-absolute URLs
  (`/style.css`) do not — artifacts must use relative paths.
- Reserved: `_sa/runtime.js` (runtime script, always available for a valid token) and `_sa/db/...`
  (database endpoints, only when `capabilities.db` is true, else `404 {"error":"db_disabled"}`).
- Headers on every `/c/` response:
  - `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads`
    (opaque origin even when opened top-level: no access to the app's cookies or API)
  - `Access-Control-Allow-Origin: *` (sandboxed pages have origin `null`; module scripts,
    fonts and fetch() of sibling files need CORS)
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`
  - files: `Cache-Control: private, max-age=3600` (HTML files add `no-transform`), `ETag: "<sha256>"` (304 on If-None-Match),
    `Accept-Ranges: bytes` with single-range `Range` support (206/416), HEAD supported.
  - HTML files get the link script (`src/server/linkshim.js`) inserted after `<head …>`, else
    after `<html …>`, else after the doctype, else at the start (after a BOM); only the first
    64 KB are scanned. While framed, a click on an http(s) link whose URL is outside this
    artifact's `/c/<id>/<version>/<cap>/` prefix (and has no target other than `_self`, `_top`
    or `_parent`, and no `download`) gets `target="_blank"` and `rel` + `noopener`. ETag:
    `"<sha256>-<LINK_SHIM_VERSION>"`; Content-Length, Range and HEAD use the served bytes. The
    owner file API (`/api/artifacts/<id>/files/…`) returns the stored bytes. The same script
    answers the viewer's Export menu (see "Export" below).
  - `no-transform` on every HTML response (artifact files, the expired-link page, app pages and
    error pages) keeps proxies from rewriting markup: behind Cloudflare, HTML otherwise gets the
    Web Analytics beacon injected and email addresses obfuscated. Other types stay compressible.
  - `OPTIONS /c/...` → 204 with `Access-Control-Allow-Methods: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`,
    `Access-Control-Allow-Headers: content-type`, `Access-Control-Max-Age: 600`.

### Export (viewer ↔ framed page)

The viewer's Export menu (`src/web/assets/export.js`) talks to the link script in the artifact
frame with `postMessage`. Requests, sent to `frame.contentWindow` with target `'*'` (the frame's
origin is opaque): `{ type: "self-artifact:export", op, id }`, `op` = `print` (+ `title`) or
`snapshot`. The script (only while framed) ignores messages whose `source` isn't
`window.parent`, and replies to `event.source` at `event.origin` (`'*'` when that is `"null"`)
with the same `type` and `id`:
- `print` → `{ ok: true }` at once, then (50 ms later) adds a `<style>`
  (`@media print { html { print-color-adjust: exact } }` and an `@page` `@bottom-right`
  page-number box, which also replaces Chrome's own footer and the content URL it would print),
  sets `document.title` to `title` (the suggested PDF name), calls `window.print()`, and undoes
  both on `afterprint`.
- `snapshot` → `{ received: true }` at once, then, once the page has loaded (or after 3 s),
  `{ ok: true, url: location.href, base: document.baseURI, prefix: "<origin>/c/<id>/<v>/<cap>/", tree }`
  (or `{ ok: false, error }`). `tree` node: a text string, or `[tag, attrs, children]` with
  only `href` (absolute) and `title` on `a`; `src` (absolute), `alt`, `title` on `img`; `src`,
  `title` on `iframe`/`video`/`audio` (no children); `colspan`/`rowspan` on cells; `start` on
  `ol`; `class` on `pre`/`code`; `type`, `checked` on `input`; `tex` (from a KaTeX-style
  `annotation[encoding="application/x-tex"]`) and `display` on `math`; `ws: 1` where computed
  `white-space` keeps line breaks. Whitespace-only text outside `pre` becomes `" "`. Left out:
  `script style noscript template head title meta link base svg canvas object embed button
  select textarea datalist option slot annotation annotation-xml`, and elements that are
  `display: none`, `visibility: hidden|collapse` or `aria-hidden="true"`, unless the element is
  a hidden alternative: a sibling with the same tag and a class token or `role` in common (or
  both `section`/`article`) is shown, and the element's text is non-empty and differs from
  every such shown sibling's text. Inside an included alternative, inherited
  `visibility: hidden` doesn't count. Depth ≤ 200, at most 200 000 elements.

The viewer waits 2.5 s for the print answer (none: "can't be printed from here", unless the
wait itself took over 6 s, which means the print dialog blocked the tab), and 1.5 s for
`received` then 15 s for the snapshot. Without a snapshot it fetches the frame's `src` itself
(same origin only): `text/markdown` or `text/plain` is used as is, HTML is parsed with
`DOMParser` and converted with `treeFromNode`, anything else is an error.
`src/web/assets/markdown.js` (`window.SAMarkdown.toMarkdown(tree, { url, base, prefix, title })`)
turns the tree into CommonMark plus GFM tables, task items and strikethrough: URLs under `prefix`
become relative paths, links to the same page (`url` + `#…`) keep only their text, only
http(s)/mailto/tel/ftp URLs are kept, and `title` becomes a `#` heading when the page has no
`<h1>`. Downloads are named `<title>.md` (` (v<n>)` added when not the latest version).

Iframe attributes used by the viewer page:
`sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"`
`allow="fullscreen; clipboard-write; autoplay; picture-in-picture"` — never `allow-same-origin`.

## Runtime script `_sa/runtime.js` and the page database

A page opts in with `<script src="_sa/runtime.js"></script>` (relative path). The server
generates the script per request; it defines a frozen `window.artifact`:
```js
window.artifact = {
  id, version, isOwner,          // isOwner from token kind k === 'o'
  dbEnabled,                     // capabilities.db
  db: {
    collections(),                         // -> [{ name, count }]
    list(collection, { limit, offset, where }), // -> { docs:[Doc], total, rev }
    get(collection, docId),                // -> Doc | null
    set(collection, docId, data),          // replace -> Doc
    update(collection, docId, fields),     // shallow merge into object data (creates) -> Doc
    add(collection, data),                 // random id -> Doc
    delete(collection, docId),             // -> true
    subscribe(collection, callback, { intervalMs = 3000, where, limit = 1000, onError }) // polls list; calls callback(docs) when rev changes; backs off on errors/429; returns unsubscribe()
  }
};
// Doc = { id, data, createdAt, updatedAt, updatedBy }   updatedBy: 'owner' | 'viewer'
```
Base URL for requests = `new URL('db/', document.currentScript.src)`; requests use `fetch` with
`Content-Type: application/json` (only when there is a body), no credentials. Errors reject with an
`Error(message)` carrying `.status`, `.code` and, for 429, `.retryAfter` (seconds).

Database storage `db.json`:
`{ "rev": 12, "collections": { "<name>": { "<docId>": { "data": <any JSON>, "createdAt": "…", "updatedAt": "…", "updatedBy": "owner" } } } }`
Limits: whole db ≤ DB_MAX_KB serialized; one doc's `data` ≤ 64 KB serialized and nested ≤ 100
levels; write bodies ≤ 96 KB; ≤ 100 collections; ≤ 10000 docs per collection →
`413 {"error":"too_large"}` / `400`. The in-memory db is authoritative; `db.json` is flushed at most
every 500 ms per artifact and on shutdown (a `kill -9` can lose the last ~0.5 s of writes).
Page requests (`/c/…/_sa/db`) are rate limited with token buckets → `429 {"error":"rate_limited"}`
+ `Retry-After` (exposed via `Access-Control-Expose-Headers`): writes 10/s (burst 30) per client and
30/s (burst 60) per artifact; reads 30/s (burst 90) per client and 100/s (burst 200) per artifact.
`rev` increments on every write. List order: `createdAt` ascending, then id. `where` = JSON
object; a doc matches when every key strictly equals (`===` on primitives, JSON-equal on
objects) the same top-level key of an object `data`.

Database HTTP endpoints — identical sub-paths under two bases:
- owner API: `/api/artifacts/<id>/db` (bearer/cookie auth; works even if capability disabled)
- page: `/c/<id>/<version>/<cap>/_sa/db` (capability auth; requires `capabilities.db`)

| method + sub-path | body | response |
|---|---|---|
| `GET /` | — | `{ collections: [{ name, count }], rev }` |
| `GET /<col>?limit=100&offset=0&where=<urlencoded JSON>` | — | `{ docs: [Doc], total, rev }` (limit max 1000) |
| `POST /<col>` | `{ data }` | `201 Doc` (generated id) |
| `GET /<col>/<doc>` | — | `Doc` or `404 {"error":"not_found"}` |
| `PUT /<col>/<doc>` | `{ data }` | `Doc` (create or replace) |
| `PATCH /<col>/<doc>` | `{ data: { …fields } }` | `Doc` (shallow merge; creates; 400 if existing data isn't an object) |
| `DELETE /<col>/<doc>` | — | `204` (404 if missing) |
| `DELETE /<col>` | — | `204` (drops collection) |

## HTTP routes

### Pages (HTML)

All page responses (not `/c/`) carry:
`Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self' <CONTENT_URL origin if set>; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
`Cache-Control: no-store` (HTML responses: `no-store, no-transform`).

| route | behavior |
|---|---|
| `GET /` | owner → gallery page; else 302 `/login?next=%2F` |
| `GET /login?next=<path>` | login page; if already owner → 302 to next. `next` must be a local path (starts with `/`, not `//` or `/\`), else `/` |
| `GET /a/<id>` (`?v=<n>` owner only) | viewer page. Owner: full data, `k=o`. Non-owner + `visibility=link`: latest version only, `k=v` (with a passcode: only after unlocking, else the passcode form). Non-owner otherwise (private or missing) → 302 `/login?next=/a/<id>`. Owner + missing artifact/version → 404 page. `/a/<id>/` → 301 to `/a/<id>` |
| `POST /a/<id>`, `POST /a/<id>/raw` | passcode form submission (see Passcodes). Other methods on these paths → 405 with `Allow: GET, HEAD, POST` |
| `GET /a/<id>/og.png` | link-preview card (`src/server/og/`): 1200×630 PNG with title, description, `preview.details`, the PUBLIC_URL host and the gallery tile's tint and initial (Be Vietnam Pro, SIL OFL). Owner always; others only while `visibility=link`, else 404. While the artifact has a passcode, non-owners always get the same generic card ("Protected artifact", a padlock tile, the host and the tile's tint) whatever their cookies. `Cache-Control: private, max-age=3600`, `ETag: "og-<hash>"` (304), in-memory LRU of 64 cards. Dates use the process time zone (`TZ`, default UTC). The viewer page links it with Open Graph / Twitter tags (`og:title`, `og:description` = description or details, `og:url`, `og:image` + type/size/alt, `twitter:card=summary_large_image`) |
| `GET /a/<id>/raw` (`?v=<n>` owner only) | same access rules; 302 to a fresh content URL of the entry file (full-page view without the shell) |
| `GET /c/...` | content (above) |
| `GET /assets/<name>` | static file from `src/web/assets/`; name must match `/^[a-z0-9][a-z0-9._-]*\.(css|js|svg|png|ico|woff2)$/`; `Cache-Control: public, max-age=86400` |
| `GET /favicon.ico` | serves `src/web/assets/favicon.svg` as `image/svg+xml` |
| `GET /healthz` | `200 ok` (text/plain), not logged |
| `GET /skill.md` | public agent guide: `skills/self-artifact/SKILL.md` with every `https://artifact.example.com` replaced by PUBLIC_URL; `text/plain; charset=utf-8`, `Access-Control-Allow-Origin: *`, `X-Robots-Tag: noindex`; 404 if the file is missing |

### Web render functions (`src/web/pages.js`)

Each returns a complete HTML document string; all dynamic text HTML-escaped. Assets are
referenced as `/assets/<name>?v=<assetVersion>`. No inline `<script>` code (CSP) — the only
inline script element allowed is a JSON data block.

```js
renderLoginPage({ next, error, assetVersion })        // form → POST /api/login (login.js)
renderGalleryPage({ assetVersion, publicUrl })          // gallery.js fetches /api/artifacts
renderViewerPage({ assetVersion, data })                // see `data` below; viewer.js
renderErrorPage({ status, title, message, assetVersion, showLogin }) // showLogin: link to /login
renderPasscodePage({ assetVersion, action, error, loginUrl, shareUrl, preview }) // form → POST action; no scripts
```

`renderViewerPage` embeds `data` as
`<script type="application/json" id="sa-data">…</script>` with `<`, `>`, `&`, U+2028, U+2029
escaped as `\u003c` `\u003e` `\u0026` `\u2028` `\u2029`. `data`:
```json
{
  "artifact": { "id", "title", "description", "icon", "visibility", "hasPasscode", "capabilities",
                "createdAt", "updatedAt", "latest", "versionCount" },
  "versions": [ { "version", "createdAt", "label", "size" } ],   // owner: all (ascending); viewer: only the shown one
  "version":  { "version", "createdAt", "label", "size", "entry" },
  "contentSrc": "/c/<id>/<n>/<cap>/index.html",                  // iframe src (entry path appended)
  "rawUrl": "/a/<id>/raw?v=<n>",                                  // owner; viewers: "/a/<id>/raw"
  "shareUrl": "https://artifact.example.com/a/<id>",             // PUBLIC_URL based
  "preview": { "image": "https://artifact.example.com/a/<id>/og.png?v=<hash>",  // hash of the card's content
               "details": "Updated 29 Nov 2026, 18:29 GMT+7 · Version 2 · 4 files" },
  "cover": null,                                                  // owner with cover pictures on: CoverStatus
  "isOwner": true
}
```
Export menu: owners get items `#exp-pdf`, `#exp-md` and `#exp-zip` (a plain
`<a href="/api/artifacts/<id>/zip?version=<shown version>" download>`) in the More menu; link
viewers get `#export-btn` opening `#export-menu` with `#exp-pdf` and `#exp-md`. Scripts:
`icons.js common.js viewer.js markdown.js export.js`.
Owner actions in the viewer (fetch, same-origin credentials, header `X-SA-CSRF: 1`):
`PATCH /api/artifacts/<id>` `{visibility}` / `{title}` / `{passcode}` (set from the share panel's
Passcode box; `null` removes; the value is cleared from the page when the box closes),
`DELETE /api/artifacts/<id>` then go to `/`, `POST /api/artifacts/<id>/cover` `{}` / `{off: true}`
(the share panel's Link preview box `#lp`: `#lp-img`, `#lp-status`, `#lp-new`, `#lp-off`; wording
from `coverText()` in pages.js, which viewer.js repeats). Version switch = navigate to `/a/<id>?v=<n>`.
Gallery: `GET /api/artifacts?q=&limit=200`; logout = `POST /api/logout` then go to `/login`.
Login: `POST /api/login` `{secret}` → 204 → navigate to `next`; 401 → "Wrong token"; 429 → "Too many attempts".

### JSON API

JSON in/out (`application/json; charset=utf-8`). Errors: `{ "error": "<code>", "message": "<text>" }`
— codes: `bad_request` 400, `unauthorized` 401, `csrf` 403, `not_found` 404, `conflict` 409,
`too_large` 413, `unsupported_media_type` 415, `rate_limited` 429, `internal` 500.
Everything owner-only except `/api/me`, `/api/login`, `/api/logout`.
Request body limit: `ceil(MAX_PUBLISH_MB * 1.4) + 1` MB for publish, 4 KB for `/api/login`, 96 KB for
database writes, 1 MB for everything else. `headersTimeout` is 30 s. Wrong methods → `405
{"error":"method_not_allowed"}` with `Allow`.

`ArtifactSummary`:
```json
{ "id", "title", "description", "icon", "visibility", "hasPasscode", "capabilities", "createdAt", "updatedAt",
  "latest", "versionCount", "size", "url" }   // size = latest version total bytes; url = PUBLIC_URL + "/a/" + id
```
`ArtifactDetail` = summary + `"versions": [ { "version", "createdAt", "label", "entry", "size", "files": [ { "path", "size", "sha256", "type" } ] } ]` (ascending).

| route | body / query | response |
|---|---|---|
| `GET /api/me` | — | `{ "owner": bool, "publicUrl", "version" }` |
| `POST /api/login` | `{ "secret" }` | `204` + Set-Cookie, `401`, `429` |
| `POST /api/logout` | — | `204` + expired cookie |
| `GET /api/artifacts` | `?q=&limit=100&offset=0` (limit max 500; q = case-insensitive substring of title/description/id) | `{ "artifacts": [ArtifactSummary], "total" }` sorted by updatedAt desc |
| `POST /api/artifacts` | PublishBody | `201 PublishResult` |
| `GET /api/artifacts/<id>` | — | `ArtifactDetail` |
| `PUT /api/artifacts/<id>` | PublishBody (+ `mode`, `remove`, `baseVersion`) | `200 PublishResult` (new version) |
| `PATCH /api/artifacts/<id>` | `{ title?, description?, icon?, visibility?, capabilities?, revokeLinks?, passcode? }` | `200 ArtifactDetail` (no new version). `passcode`: string sets it, `null` or `""` removes it; the response only says `hasPasscode` |
| `DELETE /api/artifacts/<id>` | — | `204` |
| `GET /api/artifacts/<id>/files/<path>?version=<n>` | — | raw bytes, `Content-Type: application/octet-stream`, `Content-Disposition: attachment`, `CSP: sandbox`, `X-Content-Type-Options: nosniff` (real type is in ArtifactDetail) |
| `GET\|HEAD /api/artifacts/<id>/zip?version=<n>` | — | all files of the version (default latest) as a ZIP archive, streamed without Content-Length: `Content-Type: application/zip`, `Content-Disposition: attachment; filename="<slug>-v<n>.zip"`, `CSP: sandbox`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. Entries `<slug>-v<n>/<path>` in the version's file order. Bad `version` 400, missing 404 (as for files); `413 too_large` when the archive would need zip64 (a file or the total over 4 GiB, more than 65 534 files); every blob is checked before the 200, so a missing one is a JSON 500, and a failure after the 200 cuts the connection |
| `GET\|HEAD /api/artifacts/<id>/cover` | — | `CoverStatus` (below) |
| `POST /api/artifacts/<id>/cover` | `{ scene?: string\|null, off?: boolean }` (unknown keys 400; `scene` cleaned to one line, ≤ 300 chars) | `202 CoverStatus`. `{ "off": true }` removes the picture (and its blob) and stops drawing one; anything else turns pictures on and draws a new one now, with `scene` replacing the owner's scene (`null` or `""` = automatic). `409 covers_off` when `COVER_IMAGE_URL` is unset |
| `… /api/artifacts/<id>/db…` | see database table | |

CoverStatus: `{ "enabled": bool, "state": "disabled"|"off"|"queued"|"drawing"|"failed"|"ready"|"missing",
"scene": "" (owner's scene), "off": bool, "picture": null | { "scene", "source": "owner"|"model"|"title",
"width", "height", "createdAt", "current": bool (false = stale, a new one is due) },
"error"?: "…" (state failed), "preview": "/a/<id>/og.png?v=<hash>" }`.

`<slug>` (ZIP names): the title NFD-normalized with combining marks removed, `đ`/`Đ` → `d`,
lowercased, each run of other characters → `-`, `-` trimmed from both ends, at most 60 characters,
`artifact` when empty ("Đề xuất và kế hoạch Q4" → `de-xuat-va-ke-hoach-q4`). Server: `slugify` in
`src/server/zip.js`; the CLI's copy is `zipFileName` in `src/cli/refs.js` (a test keeps them equal).

PublishBody (JSON):
```json
{
  "title": "optional", "fallbackTitle": "optional", "description": "optional", "icon": "optional",
  "visibility": "private|link (optional; create default private)", "label": "optional",
  "entry": "index.html (default; must exist in the resulting file set)",
  "capabilities": { "db": true },
  "files": [ { "path": "index.html", "content": "<base64>", "encoding": "base64|utf8 (default base64)",
               "contentType": "optional, e.g. text/css" } ],
  "mode": "merge|replace (PUT only, default merge)",
  "remove": [ "old.css" ],          // PUT merge mode only
  "baseVersion": 2                  // PUT only: 409 conflict if latest !== baseVersion
}
```
- `merge`: start from the latest version's files, add/replace the uploaded ones, drop `remove`.
  `replace`: the version contains exactly the uploaded files. Create always behaves like replace.
- At least one file on create. Duplicate paths in one request → 400.
- Raw shortcut: `Content-Type: text/html` body = the entry file; metadata via query params
  (`title`, `fallbackTitle`, `description`, `icon`, `visibility`, `label`). Works for POST and PUT.
- Title precedence: explicit `title` > `<title>` of the entry HTML when the entry file was
  uploaded in this request (first 64 KB scanned, entities `&amp; &lt; &gt; &quot; &#39;` decoded,
  whitespace collapsed) > existing title (PUT) > `fallbackTitle` > `"Untitled"`.
- Content type: valid `contentType` given (`/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/`) else by extension
  (html, htm, css, js, mjs, json, map, txt, md, csv, xml, svg, png, jpg, jpeg, gif, webp, avif,
  ico, bmp, woff, woff2, ttf, otf, mp3, wav, ogg, m4a, mp4, webm, mov, pdf, wasm, glb, gltf, zip)
  else `application/octet-stream`; `text/*`, JSON, JS, SVG and XML types get `; charset=utf-8`.
- Limits: decoded file ≤ MAX_FILE_MB, uploaded total ≤ MAX_PUBLISH_MB, files in version ≤ MAX_FILES → 413/400.

PublishResult: `{ "artifact": ArtifactDetail, "version": <n>, "url": "<PUBLIC_URL>/a/<id>", "created": bool }`

## Logging

One line per request to stdout: `<iso> <method> <path> <status> <ms>ms`, with content
capabilities redacted (`/c/<id>/<n>/***/…`), query strings dropped, `/healthz` skipped.
Never log tokens, cookies or bodies.

## CLI (`bin/self-artifact.js`)

```
self-artifact login [--server URL] [--token TOKEN]   save server + token (prompt / stdin if missing), verify with GET /api/artifacts?limit=1
self-artifact logout                                  forget the token
self-artifact status                                  show server, token source, whether auth works
self-artifact publish <file.html|dir> [options]       print "Published v<n> · <visibility> · <url>"
    --title T --description D --icon I --label L
    --private | --link            visibility (default: server default on create, unchanged on update)
    --file <published>=<source>   extra file for single-file publish (repeatable)
    --entry <path>                directory mode entry (default index.html)
    --id <id|url>                 update this artifact explicitly
    --new                         create a new artifact even if this path was published before
    --db                          enable the page database capability
    --base-version N              conflict check
    --json                        print the PublishResult JSON
self-artifact list [-q TEXT] [--limit N] [--json]
self-artifact info <id|url> [--json]                  metadata + versions
self-artifact read <id|url> [--version N] [--path P] [--out DIR [--force]]   no --out: print file (default entry) to stdout; --out: download all files of the version (refuses to overwrite existing files without --force)
self-artifact export <id|url> [--version N] [--out FILE|-] [--force]   GET /api/artifacts/<id>/zip → ./<slug>-v<n>.zip; --out DIR (existing, or ending in /) puts that name inside DIR; --out -: stdout, refused on a TTY; no overwrite without --force; streamed into a temp file, renamed when complete; same protected-path rules as read --out
self-artifact share <id|url> [--private] [--passcode CODE | --no-passcode]   visibility link (or private); --passcode - reads stdin / prompts twice
self-artifact cover <id|url> [--new | --scene TEXT | --auto | --off] [--wait] [--json]   GET (no action) or POST /api/artifacts/<id>/cover ({} / {scene} / {scene: null} / {off: true}); one action at a time; --scene cleaned like the server does, empty or > 300 chars is a usage error (exit 2); prints "Picture: <scene> (<source>)" or the state, plus "Card: <server><preview>"; --wait polls every 2 s while queued/drawing (5 min limit, exit 1; a failed picture exits 1); 409 covers_off and the pre-0.7 404 become clear errors
self-artifact edit <id|url> [--title T] [--description D] [--icon I] [--db | --no-db] [--passcode CODE | --no-passcode]
self-artifact delete <id|url> [--yes]                 asks for confirmation on a TTY unless --yes
self-artifact open <id|url>                           print URL and open it in the browser (xdg-open / open / start)
self-artifact db <id|url> collections
self-artifact db <id|url> list <collection> [--limit N] [--offset N] [--where JSON]
self-artifact db <id|url> get <collection> <docId>
self-artifact db <id|url> set|update <collection> <docId> <json | @file | ->
self-artifact db <id|url> add <collection> <json | @file | ->
self-artifact db <id|url> delete <collection> [docId]
self-artifact mcp                                     MCP server on stdio
self-artifact serve                                   run the server (env config, see table above)
self-artifact help | --help | --version
```
- Single-file mode: the file must be `.html`/`.htm`; it is uploaded as the entry `index.html`.
  `--file` adds supporting files. Update uses `mode: "merge"` (supporting files from earlier
  publishes are kept, like Claude's artifact tool).
- Directory mode: every regular file under the dir (skip dotfiles/dot-dirs and `node_modules`,
  don't follow symlinks) with its relative POSIX path; `mode: "replace"`; entry must exist.
- Protected sources (CLI and MCP): the page, every `--file`/`files` source and a directory root are
  refused (checked as given and via realpath) when inside the config dir, under `/proc`, `/sys`,
  `/dev`, `/etc`, `/run`, `/var/run`, or when any path segment starts with `.`. `read --out` /
  `out_dir` refuse the same locations and file names with `.`-prefixed segments or names that are
  unsafe on Windows, validate the whole list before writing, and write via temp file + rename.
- The token must be printable ASCII (0x21–0x7E); it is never printed (`status` shows the last 4 chars).
- `open` only opens `<http(s) origin>/a/<id>` rebuilt from the server's URL (Windows: `rundll32 url.dll,FileProtocolHandler`).
- Republish memory: `published.json` maps `"<server>|<absolute source path>"` → `{ id, updatedAt }`.
  Without `--id`/`--new`, a remembered path updates that artifact (PUT); if the server answers 404
  (deleted), create a new one and remember it. First publish of a path creates (POST).
  `--id` also records the mapping.
- `fallbackTitle` = source file/dir basename without extension (sent on every publish).
- `<id|url>`: bare id, or any URL containing `/a/<id>` or `/c/<id>/`.
- Config dir: `$SELF_ARTIFACT_CONFIG_DIR` || `$XDG_CONFIG_HOME/self-artifact` || `~/.config/self-artifact`;
  files `config.json` `{ "server", "token" }` and `published.json`, both written with mode 0600
  (dir 0700). Env `SELF_ARTIFACT_URL` / `SELF_ARTIFACT_TOKEN` override the config file.
- Errors: `self-artifact: <message>` on stderr, exit code 1; 401 → hint to run `self-artifact login`.

## MCP server (`self-artifact mcp`)

JSON-RPC 2.0 over stdio, one JSON message per line; stdout carries only protocol messages
(logs → stderr). Handles `initialize` (reply `protocolVersion` = the client's requested version
when it looks like `YYYY-MM-DD`, else `2025-06-18`; `capabilities: { tools: { listChanged: false } }`;
`serverInfo: { name: "self-artifact", version }`; short `instructions`), `notifications/initialized`
(ignored), `ping`, `tools/list`, `tools/call`; unknown request methods → error `-32601`;
notifications never get a response. Tool results: `{ content: [{ type: "text", text }], structuredContent?, isError? }`.

Tools (same config, API client and republish memory as the CLI):
- `publish_artifact` `{ file_path (required: .html file or directory; absolute, or relative to the server cwd), files? (object: published path → local source path), title?, description?, icon?, label?, visibility? ("private"|"link"), url? (existing artifact URL/id to update), new? (boolean), db? (boolean), cover_scene? (≤ 300 chars) }`; with `cover_scene`, POSTs it to `/cover` after publishing (on a republish: not when the artifact already uses that scene and its picture is ready or being drawn, nor when the owner turned pictures off); cover problems become a `Note:` line, never a failed publish
- `list_artifacts` `{ query?, limit? }`
- `read_artifact` `{ url (required), version?, path?, out_dir?, overwrite? }` → metadata (with a `Link-preview picture:` line when the server has cover pictures on) + text of the file (default entry; text up to 200 KB) or, with out_dir, writes all files there (existing files only with overwrite: true)
- `update_artifact` `{ url (required), title?, description?, icon?, visibility?, db?, passcode?, cover_scene? }` → metadata only (share / unshare / rename / passcode; `passcode: ""` removes it; `cover_scene` draws a new link-preview picture of it, `""` = automatic, after the PATCH when there is one; alone, a cover error fails the call)
- `delete_artifact` `{ url (required) }`
- `artifact_data` `{ url (required), action ("collections"|"list"|"get"|"set"|"update"|"add"|"delete"), collection?, doc_id?, data?, where?, limit?, offset? }`

## Implementation notes (behavior beyond the tables above)

- Unknown fields in publish bodies, file entries, PATCH bodies and `capabilities` → 400 (catches typos).
  In PATCH, `null` or `""` clears a field (a cleared title becomes `"Untitled"`, a cleared passcode is
  removed); empty strings in a publish body mean "not given". A whitespace-only passcode is a 400,
  never a removal. Publish bodies don't take a passcode (400 unknown field). PUT without `entry` keeps the previous entry if it is still present.
- `next` is normalized like a browser would (`new URL(next, base)`) before validation; anything that
  leaves the origin or normalizes to a `//…` path becomes `/`.
- Viewer-kind (`v`) content tokens additionally require the artifact to still be shared by link;
  owner-kind (`o`) tokens work until they expire, the epoch changes (`revokeLinks`) or the passcode
  is set, changed or removed. Treat
  owner full-page URLs as bearer links.
- An expired token on `_sa/db/*` → `403 {"error":"expired"}` (JSON, for fetch callers); files and
  `runtime.js` get the HTML "expired" page. A bare `/c/<id>/<n>/<cap>` redirects (301) to `…/<cap>/`.
- Base64 decoding is strict (400 on malformed input) and also accepts the URL-safe alphabet.
- `ADMIN_TOKEN` must be printable ASCII without spaces (it travels in a header).

### Cover pictures (`src/server/covers.js`)

- Off unless `COVER_IMAGE_URL` is set (`settings.covers` is then non-null). One background worker
  draws one picture at a time. Jobs are queued by artifact id (one pending job each). After a
  publish, update or PATCH, a picture that is missing or stale is queued with a 4 s delay, so a
  `POST …/cover` with a scene right after publishing replaces it. The owner's POSTs go first.
- The scene: the owner's `cover.scene` if set (`source: owner`); else, with `COVER_PROMPT_URL`, a
  chat completion (`max_tokens` 80, `temperature` 0.4) asking for 3 physical objects, comma
  separated, whose user message holds the title, description, up to 8 h1–h3 headings of the
  latest entry file (HTML, or Markdown `#` lines; first 256 KB) and, when there are fewer than 3
  headings, 400 characters of its text (`source: model`). `sceneFromObjects()` splits the answer
  (without `<think>…</think>`) on commas, semicolons, newlines and "and", drops list markers,
  labels, quotes, duplicates, items over 6 words and anything with people, screens, devices,
  text, logos, charts, code or signs, keeps 3 and returns "a still life of A, B and C" (nothing
  left: "an open notebook, a pencil and a cup of tea"); else the title and description
  (`source: title`). A failed chat request fails the job (it does not fall back to the title).
- The picture: `POST <COVER_IMAGE_URL>/images/generations` with `{ prompt: "<scene>, <COVER_STYLE>",
  n: 1, size: COVER_SIZE, output_format: "png", model? }`; `data[0].b64_json` must decode as an
  8-bit non-interlaced PNG ≤ 4096 px a side. It is written as a blob, and `meta.cover.picture`
  replaced under the artifact's lock (unless the artifact was deleted or turned off meanwhile);
  the replaced picture's blob is removed unless a version file has the same content.
  `updatedAt` does not change.
- After each job that did work (or failed), the worker waits `COVER_PAUSE_SEC` before the next
  background job; an owner's request ends the wait. A failure is kept in memory (state `failed`,
  with the error) and not retried for 30 minutes, unless the owner asks.
- A scan 30 s after startup and every 15 minutes queues every artifact whose picture is missing
  or stale (and not off), most recently updated first.
- Shutdown aborts the request in flight.
- The card: `previewOf()` adds the picture's sha256 (when pictures are on and the artifact has one)
  to the card key, so the og:image URL and ETag change with the picture. The card then puts the
  picture in a 450 px rounded square on the right (centre-cropped, averaged down), and the
  title, description and details in the narrower left column. `lockedPreviewOf()` never has a
  picture. An unreadable picture blob is logged and the card is drawn without it.
- Viewer data for the owner gets `cover: CoverStatus` when pictures are on; the share panel shows the
  card with **New picture** / **Remove picture** (**Add picture** when off) and polls the status
  every 2 s while a picture is queued or drawing (up to 4 minutes).
