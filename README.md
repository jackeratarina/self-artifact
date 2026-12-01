# self-artifact

Self-hosted artifacts for Claude Code and anything else with a shell. You (or your agent)
write an HTML page, publish it with one command or MCP tool call, and get back a **private
URL on your own server**. Publishing the same file again updates the same URL as a new
version. Share a page with anyone who has the link, or keep it owner-only. A page can also
keep a small shared database.

It follows the Claude artifact workflow but runs on your own server with your own domain,
and it works from any agent.

- **Publish**: one `.html` file, a file plus supporting assets, or a whole directory (`index.html` + assets).
- **Versions**: every publish is a new immutable version. The URL always shows the latest, and the owner can browse history.
- **Private by default**: the owner signs in with a token. Sharing is one click ("Anyone with the link") or one tool call, optionally behind a passcode.
- **Sandboxed**: pages run in an opaque-origin sandbox and are served only from short-lived signed URLs. A page can't touch your session or the API.
- **Agent-native**: a CLI, an MCP server (6 tools) and a Claude Code skill. Re-publishing the same path from either one updates the same artifact.
- **Page database**: `<script src="_sa/runtime.js">` gives a page `window.artifact.db` for trackers, polls, shared checklists and similar.
- **Export**: PDF (through the browser's print dialog) and Markdown for anyone who can view a page, plus the source files as a ZIP for the owner.
- **Cover pictures** (optional): link previews get a picture of each page's topic, drawn on your own machine by small open models (CPU is enough, about 10 s a picture). Nothing goes to an outside service.
- **Boring to run**: no npm dependencies and no database server. Files plus JSON live under `data/`. The Docker image is plain `node:alpine` plus the source.

```
 you / Claude Code ──publish──▶ self-artifact ──▶ data/artifacts/<id>/{meta.json, blobs/<sha256>, db.json}
                                     │
 browser ──▶ /a/<id>   viewer: title bar, versions, share, export, rename, delete
               └─ <iframe sandbox src="/c/<id>/<version>/<signed-token>/index.html">
```

## Run it (Docker)

```bash
git clone https://github.com/jackeratarina/self-artifact.git && cd self-artifact
cp .env.example .env          # set ADMIN_TOKEN and PUBLIC_URL
mkdir -p data                 # owned by you (uid 1000 = the image's node user)
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/healthz   # → ok
```

Generate a token with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
The compose file binds to `127.0.0.1:8787` only, so put a reverse proxy or a tunnel in front.

### Cloudflare Tunnel

If `cloudflared` runs as a Docker container, attach self-artifact to its network:

```bash
# in .env
COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel.yml
TUNNEL_NETWORK=<the cloudflared container's network>
PUBLIC_URL=https://artifact.example.com
TRUST_PROXY=1
```

Then, in Cloudflare Zero Trust → Networks → Tunnels → your tunnel → **Public hostname** → Add:
subdomain `artifact`, your domain, service type **HTTP**, URL `self-artifact:8080`.
If `cloudflared` runs on the host instead, use `http://127.0.0.1:8787` and skip the overlay.

Cloudflare's Web Analytics auto-injection and Email Address Obfuscation rewrite HTML in transit.
self-artifact sends `Cache-Control: no-transform` on every HTML response, so app pages and
artifacts arrive exactly as published. As a result Cloudflare doesn't compress HTML; other files
are still compressed.

### Without Docker

```bash
ADMIN_TOKEN=... PUBLIC_URL=https://artifact.example.com DATA_DIR=./data node src/server/index.js
```

Node.js 22 or newer.

## CLI

```bash
npm install -g github:jackeratarina/self-artifact   # or, from a clone: npm link
self-artifact login --server https://artifact.example.com   # prompts for ADMIN_TOKEN
self-artifact publish report.html                            # → Published v1 · private · https://…/a/<id>
self-artifact publish report.html                            # same file again → v2 at the same URL
```

| command | what it does |
|---|---|
| `publish <file.html\|dir>` | publish or update (`--title --description --icon --label --link/--private --file pub=src --entry --id --new --db --json`) |
| `list [-q text]` | your artifacts, newest first |
| `info <url\|id>` | metadata and version history |
| `read <url\|id> [--version N] [--path P] [--out DIR [--force]]` | print a file or download a version |
| `export <url\|id> [--version N] [--out FILE\|DIR\|-] [--force]` | download a version's files as one `.zip` (`--out -`: to stdout) |
| `share <url\|id> [--private] [--passcode CODE\|- / --no-passcode]` | anyone with the link / owner only; set or remove the passcode |
| `edit <url\|id> --title … --description … --icon … --db/--no-db --passcode …/--no-passcode` | change metadata |
| `cover <url\|id> [--new \| --scene TEXT \| --auto \| --off] [--wait] [--json]` | the link-preview picture: show it, draw a new one, describe it yourself, back to automatic, or remove it ([cover pictures](#cover-pictures)) |
| `delete <url\|id> [--yes]` | delete permanently |
| `open <url\|id>` | open in the browser |
| `db <url\|id> collections\|list\|get\|set\|update\|add\|delete …` | read and write a page's database |
| `login`, `logout`, `status` | manage the saved server and token |
| `mcp` | run the MCP server on stdio |
| `serve` | run the server (same env vars as Docker) |

The CLI reads its config from `~/.config/self-artifact/config.json` (mode 0600).
`SELF_ARTIFACT_URL` and `SELF_ARTIFACT_TOKEN` override it. The saved token is only ever sent
to the saved server, so pointing `SELF_ARTIFACT_URL` elsewhere also needs `SELF_ARTIFACT_TOKEN`.
The CLI remembers which local path became which artifact in `published.json`, and that
memory is how republishing hits the same URL.

To make prompt-injected agents less dangerous, the CLI and MCP server refuse to publish
files from hidden directories (any `.`-prefixed path segment, like `~/.ssh` or `.env`), from
the CLI's config dir and from `/proc`, `/sys`, `/dev`, `/etc` and `/run`. `read --out` won't
write dot-files and won't overwrite existing files without `--force`.

## Claude Code

```bash
claude mcp add --scope user self-artifact -- self-artifact mcp
mkdir -p ~/.claude/skills/self-artifact
curl -fsS https://artifact.example.com/skill.md -o ~/.claude/skills/self-artifact/SKILL.md
```

The last line installs the skill from your server with your URL filled in. Copying
`skills/self-artifact` from this repo works too.

Then ask Claude for what you want, for example: *"make a dashboard of these numbers and
publish it as a self-artifact"*. The MCP server provides these tools:

- `publish_artifact`
- `update_artifact` (share, unshare, passcode, rename)
- `list_artifacts`
- `read_artifact`
- `delete_artifact`
- `artifact_data`

The skill teaches Claude the page contract, covering relative paths, sandbox limits, dark
mode, phone widths and the database. Any other MCP client (Codex, Cursor and others) can
run `self-artifact mcp` the same way.

### Any other agent

The server publishes an agent guide at **`/skill.md`**, e.g.
`https://artifact.example.com/skill.md`. It is the skill file from `skills/self-artifact/` with
your server's URL filled in. It covers the page contract and three ways to connect: the MCP
tools, the CLI, and plain HTTP with `curl` for agents that have neither. Tell the agent to read
it, for example *"read https://artifact.example.com/skill.md, then publish this report there"*.
For the HTTP route, put the token in the agent's `SELF_ARTIFACT_TOKEN` environment variable
rather than pasting it into the chat. The guide is public, holds no secrets, and is linked from
the sign-in page so an agent that only knows the server URL can find it.

## The page contract

Each artifact runs in an `<iframe sandbox>` without `allow-same-origin` and is also served
with `Content-Security-Policy: sandbox`. That has a few consequences for the pages you
publish:

- Reference your own files with relative paths (`style.css`, not `/style.css`). The `_sa/`
  prefix is reserved.
- Cookies, `localStorage` and IndexedDB are unavailable (the origin is opaque), so wrap
  them in `try/catch`. Use the page database for anything that must persist.
- CDN scripts, `fetch()` to public APIs, forms, `alert`, downloads and `target="_blank"`
  links all work. Navigating the top window does not.
- Links that leave the artifact open in a new tab when the page is shown in the viewer, so
  sites that refuse to be framed (GitLab, Jira and most others) still open. To do this, the
  server inserts a small script after `<head>` in every HTML file it serves. Stored files are
  unchanged: the API and `self-artifact read` return them exactly as published. Links between
  the artifact's own pages stay in the frame.

### Page database

Publish with `--db` (or `db: true` in the MCP tool), then in the page:

```html
<script src="_sa/runtime.js"></script>
<script type="module">
  const db = window.artifact.db;
  await db.add('votes', { choice: 'B' });
  db.subscribe('votes', (docs) => render(docs));   // polls; fires when anything changes
</script>
```

The API is `collections()`, `list(col, {limit, offset, where})`, `get(col, id)`,
`set(col, id, data)`, `update(col, id, fields)`, `add(col, data)`, `delete(col, id)` and
`subscribe(col, cb)`. `window.artifact.isOwner` tells you whether the viewer is the owner.
Anyone who can open the page can read and write its database, so render stored values as
text. Limits: 64 KB per document and 2 MB per artifact by default, plus per-client request rate
limits (writes 10/s, reads 30/s; a `429` rejects with `err.retryAfter`, and `subscribe` backs off).

## Passcodes

A shared artifact can also require a passcode (6 to 128 characters). Set it in the viewer under
**Share → Passcode**, with `self-artifact share <url> --passcode -` (prompts for it, or reads it
from stdin), or with `update_artifact { url, visibility: "link", passcode }`. While the artifact is
shared, everyone except you sees a "This artifact is protected" form first. It names nothing about
the artifact: no title, no description, no content. A correct passcode unlocks it in that browser
for 7 days.

- The passcode is stored only as a salted scrypt hash, so nobody can show it again, you included.
  Send it separately from the link. To change it, set a new one.
- Setting a new passcode locks out everyone who unlocked with the old one, and all earlier content
  URLs stop working, yours included (just reload). Making the artifact private or revoking links
  also ends every unlock, but people who know an unchanged passcode can enter it again once the
  link works.
- To avoid a moment where the page is shared without its passcode, set both in one step:
  `share --passcode` and `update_artifact { visibility: "link", passcode }` do, or set the passcode
  while the artifact is still private.
- Wrong guesses are limited to 10 per 15 minutes per client and 50 per 15 minutes per artifact
  across all clients, and every attempt counts against a per-client bucket. Someone with the link
  can use up the per-artifact budget and pause passcode entry for 15 minutes (the server logs a
  warning). Setting a new passcode starts a fresh budget. People who have already unlocked are not
  affected.
- The passcode applies to link sharing only. A private artifact stays owner-only, and you never
  need the passcode yourself.
- Link previews of a protected artifact show a generic "Protected artifact" card instead of the
  title.
- Downgrading to a release before 0.5.0 keeps protected artifacts owner-only rather than opening
  them (they are stored as `link+passcode`).

## Link previews

When you paste the link of a shared artifact into Slack, Zalo, Messenger, Telegram, Discord or
X, the preview shows a generated card with the title, description, last update (date and time),
version and server. The viewer page carries Open Graph and Twitter tags pointing at
`/a/<id>/og.png`, a 1200×630 PNG in the artifact's gallery colour. Private artifacts get no card
for anyone but you, so their titles never reach link crawlers. Set `TZ` (for example
`Asia/Ho_Chi_Minh`) to show times in your zone. The server renders the card itself, with no
dependencies, using the bundled [Be Vietnam Pro](https://github.com/bettergui/BeVietnamPro)
fonts (SIL Open Font License, `src/server/og/fonts/OFL.txt`).

## Cover pictures

Optionally, each card also gets a picture of what the artifact is about, drawn on your own
machine. A small language model reads the title, description and headings (in any language)
and names three objects that hint at the topic, for example "bowl of rice, fresh vegetables,
chopsticks" for a Vietnamese 7-day meal plan. A small image model then draws them as a
hand-drawn ink and watercolour still life. Nothing is sent to an outside service.

```bash
docker/covers/models.sh   # once: ~2 GB into ./covers-models
# .env: add docker-compose.covers.yml to COMPOSE_FILE, e.g.
# COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel.yml:docker-compose.covers.yml
docker compose up -d --build
```

| | model | server | time on a 6-core laptop CPU (i7-8750H) |
|---|---|---|---|
| objects | [Qwen3.5-2B-Instruct](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF) Q4_K_M, 1.3 GB, Apache-2.0 | [llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server` | 1–3 s |
| picture | [SDXS-512-DreamShaper](https://huggingface.co/concedo/sdxs-512-tinySDdistilled-GGUF) Q8_0, 0.7 GB, OpenRAIL++ | [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) `sd-server` | about 7 s for 512×512 |

- No GPU is needed. The two model servers sit on an internal Docker network that only
  self-artifact can reach, and they can't reach the internet.
- New artifacts get a picture a few seconds after publishing. A content update with the same
  title and description keeps the picture; a new title or description draws a new one. When
  cover pictures are first turned on, existing artifacts get theirs in the background, one at a
  time, with a 10-second pause between pictures (`COVER_PAUSE_SEC`) so a small machine can cool
  down.
- In the viewer, **Share** shows the link preview with **New picture** and **Remove picture**.
  You can also describe the picture yourself: `self-artifact cover <id> --scene "…"`, the MCP
  tools' `cover_scene`, or `POST /api/artifacts/<id>/cover`.
- A passcode-protected artifact's card stays generic for everyone but you, without the picture.
- People, screens, text, logos and charts come out garbled from a model this small, so they're
  dropped from the list, and the scene is "a still life of …" those objects. A scene you write
  yourself is drawn as written, in the same style (`COVER_STYLE`).
- Any OpenAI-compatible endpoints work: `COVER_IMAGE_URL` takes `/images/generations` returning
  PNG (`b64_json`), and `COVER_PROMPT_URL` takes `/chat/completions`. Without `COVER_PROMPT_URL`,
  the title and description are the scene as they are, which suits English titles. If you point
  these at a cloud service, titles, descriptions and headings are sent there.

## Export

The viewer has an Export menu: in **More** (⋯) for you, and as an **Export** button for people
you share the link with.

| Format | Who | What you get |
|---|---|---|
| PDF | anyone who can view | The page prints itself and the browser's print dialog opens. Choose **Save as PDF**. Colours and backgrounds print as on screen. The suggested file name is the artifact's title. |
| Markdown (`.md`) | anyone who can view | Made in your browser from the page as it is on screen, after its scripts ran: headings, lists, tables, code blocks, links, images, and TeX from KaTeX. Hidden alternatives to what's shown, such as the other slides of a deck or the other tabs, are included. Hidden copies (a mobile menu), one-off hidden bits (an error message), buttons, and canvas or SVG drawings are not. Images and links to the artifact's own files become relative paths, which line up with the ZIP. |
| Source files (`.zip`) | owner | Every file of the version on screen, exactly as published, in one folder named after the title and version in plain ASCII ("Đề xuất và kế hoạch Q4" v3 → `de-xuat-va-ke-hoach-q4-v3/`, in `de-xuat-va-ke-hoach-q4-v3.zip`). Also `self-artifact export <id>` and `GET /api/artifacts/<id>/zip`. |

- PDF and Markdown go through the small script the server adds to each artifact page. When a
  page can't answer (its entry isn't HTML), Markdown is made from the page source instead, and
  the PDF option asks you to use **Open full page** and print from there.
- A PDF prints what the page shows. Some slide decks show one slide at a time, so their PDF has
  only that slide; Markdown has them all.
- In Chrome and Edge, the PDF gets page numbers in place of the browser's own footer, because
  that footer would print the page's temporary content link. Firefox and Safari print their own
  header and footer when they're turned on in the print dialog, including that link: switch
  them off before saving a PDF you plan to share.

## Security model

- **One owner.** `ADMIN_TOKEN` is the API bearer token and the web login. An optional
  `ADMIN_PASSWORD` (12+ chars) also works for the web login. Web sessions are HMAC-signed
  cookies (`HttpOnly`, `SameSite=Lax`, `Secure` + HSTS over HTTPS, 30 days). Rotating the token
  or password signs out every session. Cookie-authenticated writes need an `X-SA-CSRF` header,
  and the API never sends CORS headers.
- **Rate limits.** Failed logins and bad tokens are limited to 10 per 15 min per client IP
  (IPv6 per /64), and failed logins to 100 per 15 min overall. Wrong passcodes are limited per
  artifact and client, and per artifact overall. Page-database requests have per-client and
  per-artifact token buckets.
- **Artifact content never runs with your origin's privileges.** It is served only under
  `/c/<id>/<version>/<exp>.<kind>.<sig>/…`, and every response carries
  `Content-Security-Policy: sandbox …` without `allow-same-origin`. A page, even opened in its own
  tab, gets an opaque origin, so it can't read your cookies, storage or the app's DOM. The
  browser may still attach the session cookie to requests the page makes, but those requests
  can't pass the CSRF check or read API responses. The owner's file-download API forces
  `attachment` + `octet-stream`.
- **Content URLs are signed capabilities.** They are bound to the artifact, version, expiry
  (24 h by default) and passcode. A link viewer's URL dies as soon as the artifact goes private,
  and every URL dies when the passcode changes. The iframe and
  "Open full page" URLs you get as the owner work as bearer links until they expire, so share the
  `/a/<id>` link instead (`PATCH {revokeLinks: true}` invalidates all of them).
- **Link sharing** relies on the unguessable artifact id (~124 random bits), plus the passcode
  when one is set. Unlock cookies are HMAC-signed, scoped to `/a/<id>`, bound to the current
  passcode and link epoch, `HttpOnly` and `SameSite=Lax`.
- **Export** runs in the browser. The viewer asks its own artifact frame, by `postMessage`, to
  print itself or to send a snapshot of its page. The frame's script answers only its parent
  window, and the viewer treats the snapshot as data: it turns it into Markdown text and never
  inserts it into a page. Exported Markdown contains no content links (the artifact's own files
  become relative paths). The source ZIP is an owner-only API route.
- **Cover pictures** are made only by the endpoints in `COVER_IMAGE_URL` and `COVER_PROMPT_URL`.
  With `docker-compose.covers.yml` those are two local containers on an internal network with no
  internet access, run read-only, as an unprivileged user and without capabilities. Only the
  owner can see or change a picture's status, and a passcode-protected card shows no picture to
  anyone else. The model's answer is untrusted: the server keeps only a PNG it can decode (8-bit,
  at most 4096 px a side) and the first line of the scene text.
- **App pages** use a strict CSP (`script-src 'self'`, `frame-ancestors 'none'`, and
  similar) and make no third-party requests.
- **Agent safety.** Database docs written by viewers are labelled as untrusted in MCP results.
  The CLI and MCP refuse to publish hidden files, the CLI config and system paths, and refuse to
  download dot-files.
- **Defense in depth.** Set `CONTENT_URL` to a hostname on a different registrable domain
  (e.g. `artifacts-content.net` rather than `content.example.com`) that points at the same
  server. Artifact content is then served from another site entirely. Enable `TRUST_PROXY` only
  when the port is reachable solely through your proxy.

## Configuration

| variable | default | |
|---|---|---|
| `ADMIN_TOKEN` | — | **required**, ≥ 24 chars |
| `PUBLIC_URL` | `http://localhost:<PORT>` | base for share links |
| `ADMIN_PASSWORD` | — | optional extra web-login secret (≥ 12 chars) |
| `SESSION_SECRET` | derived from token | signing key for cookies and content URLs |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | the Docker image listens on `0.0.0.0:8080` |
| `DATA_DIR` | `./data` | storage root (`/data` in Docker) |
| `CONTENT_URL` | — | separate origin for artifact content |
| `TRUST_PROXY` | `false` | trust `CF-Connecting-IP` / `X-Forwarded-*` |
| `MAX_FILE_MB` / `MAX_PUBLISH_MB` / `MAX_FILES` | `25` / `64` / `500` | upload limits |
| `CONTENT_TOKEN_TTL_HOURS` | `24` | lifetime of signed content URLs |
| `TZ` | `UTC` | time zone for dates on link-preview cards, e.g. `Asia/Ho_Chi_Minh` |
| `DB_MAX_KB` | `2048` | page database size per artifact |
| `COVER_IMAGE_URL` | — | turns cover pictures on: an OpenAI-compatible image API base, e.g. `http://covers-image:1234/v1` |
| `COVER_PROMPT_URL` | — | OpenAI-compatible chat API base that writes the scene, e.g. `http://covers-prompt:8080/v1` |
| `COVER_IMAGE_MODEL` / `COVER_PROMPT_MODEL` | — | `model` to send, if the API needs one |
| `COVER_IMAGE_KEY` / `COVER_PROMPT_KEY` | — | bearer keys, if the API needs them |
| `COVER_STYLE` | `hand-drawn ink illustration with a light watercolor wash, loose lines, white background` | appended to every scene |
| `COVER_SIZE` | `512x512` | picture size to ask for |
| `COVER_PAUSE_SEC` / `COVER_TIMEOUT_SEC` | `10` / `180` | pause between pictures; time limit per request |
| `COVER_THREADS` | `6` | CPU threads of the two model servers (docker-compose.covers.yml) |

## HTTP API

Send `Authorization: Bearer <ADMIN_TOKEN>`. All bodies are JSON (file contents are base64).

```bash
# quickest possible publish: raw HTML body
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/html' \
  --data-binary @page.html "https://artifact.example.com/api/artifacts?visibility=link"
```

| | |
|---|---|
| `GET /api/artifacts?q=` | list |
| `POST /api/artifacts` | create `{title?, description?, icon?, visibility?, label?, entry?, capabilities?, files:[{path, content, encoding?, contentType?}]}` |
| `PUT /api/artifacts/:id` | new version (`mode: merge\|replace`, `remove: [...]`, `baseVersion`) |
| `GET / PATCH / DELETE /api/artifacts/:id` | details, metadata (`{title, description, icon, visibility, capabilities, passcode, revokeLinks}`), delete |
| `GET /api/artifacts/:id/files/<path>?version=N` | download a file |
| `GET /api/artifacts/:id/zip?version=N` | download all files of a version as a `.zip` |
| `GET / POST /api/artifacts/:id/cover` | cover picture status; `POST {}` draws a new one, `{scene: "…"\|null}` sets your own scene (null = automatic), `{off: true}` removes it |
| `/api/artifacts/:id/db/<collection>/<doc>` | page database (GET, PUT, PATCH, POST, DELETE) |

The full contract is in [docs/SPEC.md](docs/SPEC.md).

## Data and backups

Everything lives in `DATA_DIR`: `artifacts/<id>/meta.json`, content-addressed
`blobs/<sha256>`, and `db.json`. To back up, copy the directory; it is safe to copy while
the server runs. To move to a new server, copy `data/` and `.env`.

## Development

```bash
npm test                     # node:test, no dependencies
ADMIN_TOKEN=dev-token-dev-token-dev-token node src/server/index.js
```
