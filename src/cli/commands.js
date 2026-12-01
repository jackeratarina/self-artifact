// CLI subcommands. Each takes (argv, env) and returns an exit code (undefined = keep running).

import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, intFlag, expectPositionals, UsageError, HelpRequest } from './args.js';
import { loadSettings, normalizeServerUrl, saveLogin, forgetToken, configDir, CONFIG_FILE, readJsonObject, plainHttpWarning } from './config.js';
import { createClient, ApiError, MAX_FILE_BYTES } from './client.js';
import { loadContext } from './context.js';
import { publishArtifact, parseFileSpec } from './publish.js';
import { pickVersion, pickFile, downloadVersion, saveStreamed } from './download.js';
import { SCENE_MAX, cleanScene, coverPending, coverUnavailable } from './cover.js';
import {
  parseArtifactRef, isTextType, formatBytes, formatDate, plural, isDbName, isValidToken, TOKEN_RULE, viewerUrl, zipFileName,
} from './refs.js';
import { readStdin, promptLine, promptHidden, confirm, openInBrowser } from './io.js';
import { protectedPathReason } from './guard.js';
import { safeLine, safeBlock, safeJson } from './text.js';

// Human-readable output is escaped (server-provided strings may carry terminal control
// sequences); JSON output is plain JSON with risky characters as \uXXXX escapes.
const out = (s = '') => process.stdout.write(`${safeLine(s)}\n`);
const note = (s) => process.stderr.write(`${safeLine(s)}\n`);
const printJson = (v) => process.stdout.write(`${safeJson(v, 2)}\n`);

function writeStdout(bytes) {
  return new Promise((resolve, reject) => {
    process.stdout.write(bytes, (err) => (err ? reject(err) : resolve()));
  });
}

function parse(command, argv, spec = {}) {
  const res = parseArgs(argv, {
    ...spec,
    boolean: [...(spec.boolean || []), 'help'],
    alias: { h: 'help', ...(spec.alias || {}) },
  });
  if (res.flags.help) throw new HelpRequest(command);
  return res;
}

function requireRef(value) {
  const id = parseArtifactRef(value);
  if (!id) throw new UsageError(`not an artifact id or URL: "${value}"`);
  return id;
}

/** Give 404s from artifact endpoints a clear message. */
async function withArtifact(id, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new ApiError(`artifact ${id} not found`, { status: 404, code: 'not_found' });
    }
    throw err;
  }
}

const titleOf = (a) => (a?.title ? `"${a.title}"` : a?.id || 'artifact');

/** "link+passcode" for a shared artifact with a passcode, else its visibility. */
const visibilityOf = (a) => (a?.visibility === 'link' && a?.hasPasscode === true ? 'link+passcode' : a?.visibility || '');

// ---------------------------------------------------------------- passcodes

const PASSCODE_MIN = 6;
const PASSCODE_MAX = 128; // Unicode code points, like the server
const PASSCODE_FLAGS = { string: ['passcode'], negatable: ['passcode'] };
const isControl = (c) => c <= 0x1f || (c >= 0x7f && c <= 0x9f); // C0, DEL, C1
const normalizePasscode = (s) => String(s ?? '').normalize('NFC').trim();

/**
 * `--passcode CODE`, `--passcode -` (stdin, or a hidden prompt asked twice) or `--no-passcode`
 * → the value for PATCH: undefined (not given), null (remove) or the normalized passcode.
 * Checked like the server checks it, before any request; the passcode is never printed.
 */
async function passcodeField(argv, flags) {
  // parseArgs keeps only the last of the two forms: refuse the combination instead.
  const end = argv.indexOf('--');
  const options = end === -1 ? argv : argv.slice(0, end);
  if (options.includes('--no-passcode') && options.some((a) => a === '--passcode' || a.startsWith('--passcode='))) {
    throw new UsageError('--passcode and --no-passcode cannot be combined');
  }
  if (flags.passcode === undefined) return undefined;
  if (flags.passcode === false) return null;

  let code;
  if (flags.passcode === '-') {
    const none = 'no passcode given (pipe it on stdin or type it at the prompt; --no-passcode removes it)';
    if (!process.stdin.isTTY) {
      code = normalizePasscode((await readStdin()).split(/\r?\n/).find((line) => line.trim()));
      if (!code) throw new UsageError(none);
    } else {
      code = normalizePasscode(await promptHidden('Passcode: '));
      if (!code) throw new UsageError(none);
      if (normalizePasscode(await promptHidden('Repeat passcode: ')) !== code) {
        throw new UsageError('the two passcodes do not match — nothing was changed');
      }
    }
  } else {
    code = normalizePasscode(flags.passcode);
    if (!code) throw new UsageError('the passcode is empty — use --no-passcode to remove it');
  }
  const points = [...code];
  if (points.some((c) => isControl(c.codePointAt(0)))) throw new UsageError('the passcode must not contain control characters');
  if (points.length < PASSCODE_MIN || points.length > PASSCODE_MAX) {
    throw new UsageError(`the passcode must be ${PASSCODE_MIN} to ${PASSCODE_MAX} characters (got ${points.length})`);
  }
  return code;
}

/** What to say after a passcode was set (never the passcode itself). */
const passcodeSetNote = (a) => (a.visibility === 'link'
  ? 'Passcode set — send it separately from the link (it can\'t be shown again).'
  : 'Passcode set — it applies once the artifact is shared; send it separately from the link (it can\'t be shown again).');

// ---------------------------------------------------------------- login / logout / status

export async function login(argv, env) {
  const usage = 'self-artifact login [--server URL] [--token TOKEN]';
  const { flags, positionals } = parse('login', argv, { string: ['server', 'token'] });
  expectPositionals(positionals, { max: 0, usage });

  let saved = {};
  try {
    saved = readJsonObject(path.join(configDir(env), CONFIG_FILE)) || {};
  } catch { /* a broken config file is simply replaced */ }

  let serverInput;
  let serverFrom = null;
  if (flags.server !== undefined) {
    serverInput = flags.server;
  } else if (env.SELF_ARTIFACT_URL?.trim()) {
    serverInput = env.SELF_ARTIFACT_URL;
    serverFrom = 'SELF_ARTIFACT_URL';
  } else if (typeof saved.server === 'string' && saved.server) {
    serverInput = saved.server;
    serverFrom = 'the saved login';
  } else {
    if (!process.stdin.isTTY) throw new UsageError(`missing --server URL — usage: ${usage}`);
    serverInput = await promptLine('Server URL: ');
  }
  const server = normalizeServerUrl(serverInput);
  const httpWarning = plainHttpWarning(server);
  if (httpWarning) note(`self-artifact: warning: ${httpWarning}`);

  let token = flags.token;
  if (token === undefined) {
    if (!process.stdin.isTTY) {
      token = (await readStdin()).split(/\r?\n/).find((line) => line.trim()) ?? '';
    } else {
      token = await promptHidden(`Token for ${server}: `);
    }
  }
  token = String(token).trim();
  if (!token) throw new UsageError('no token given (use --token, pipe it on stdin, or type it at the prompt)');
  if (!isValidToken(token)) throw new UsageError(`the token is not usable: ${TOKEN_RULE}`);

  note(`Checking the token with ${server}${serverFrom ? ` (server from ${serverFrom})` : ''} …`);
  const client = createClient({ server, token });
  let res;
  try {
    res = await client.listArtifacts({ limit: 1 });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      throw new Error(`${server} rejected the token (401 unauthorized) — nothing was saved`);
    }
    throw new Error(`could not verify the login with ${server}: ${err.message} — nothing was saved`);
  }
  if (!res || !Array.isArray(res.artifacts)) {
    throw new Error(`${server} does not look like a self-artifact server — nothing was saved`);
  }
  const file = saveLogin(env, { server, token });
  out(`Logged in to ${server} · ${plural(res.total ?? res.artifacts.length, 'artifact')}`);
  out(`Saved to ${file}`);
  return 0;
}

export async function logout(argv, env) {
  const { positionals } = parse('logout', argv);
  expectPositionals(positionals, { max: 0, usage: 'self-artifact logout' });
  const removed = forgetToken(env);
  out(removed ? `Logged out: removed the saved token from ${path.join(configDir(env), CONFIG_FILE)}` : 'No saved token.');
  if (env.SELF_ARTIFACT_TOKEN) note('note: SELF_ARTIFACT_TOKEN is still set in the environment');
  return 0;
}

export async function status(argv, env) {
  const { positionals } = parse('status', argv);
  expectPositionals(positionals, { max: 0, usage: 'self-artifact status' });
  const s = loadSettings(env);
  out(`Config  ${s.dir}`);
  out(`Server  ${s.server ? `${s.server} (${s.serverSource === 'env' ? 'from SELF_ARTIFACT_URL' : 'from config.json'})` : 'not set'}`);
  let tokenLine = 'not set';
  if (s.token) {
    tokenLine = s.tokenSource === 'env' ? 'from SELF_ARTIFACT_TOKEN' : 'from config.json';
    if (s.token.length >= 16) tokenLine += ` (ends in …${s.token.slice(-4)})`;
  } else if (s.tokenNote) {
    tokenLine = `not used: ${s.tokenNote}`;
  }
  out(`Token   ${tokenLine}`);
  if (!s.server || !s.token) {
    out('Auth    not logged in — run `self-artifact login`');
    return 1;
  }
  try {
    const res = await createClient({ server: s.server, token: s.token }).listArtifacts({ limit: 1 });
    out(`Auth    ok · ${plural(res?.total ?? 0, 'artifact')}`);
    return 0;
  } catch (err) {
    out(`Auth    failed: ${err.message}${err.status === 401 ? ' — run `self-artifact login`' : ''}`);
    return 1;
  }
}

// ---------------------------------------------------------------- publish

export async function publish(argv, env) {
  const usage = 'self-artifact publish <file.html|dir> [options]';
  const { flags, positionals } = parse('publish', argv, {
    string: ['title', 'description', 'icon', 'label', 'entry', 'id', 'base-version'],
    multiple: ['file'],
    boolean: ['private', 'link', 'new', 'db', 'json'],
  });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  if (flags.private && flags.link) throw new UsageError('--private and --link cannot be combined');
  if (flags.new && flags.id !== undefined) throw new UsageError('--new and --id cannot be combined');
  const id = flags.id !== undefined ? requireRef(flags.id) : undefined;
  const baseVersion = intFlag(flags, 'base-version', { min: 1 });
  const files = (flags.file || []).map(parseFileSpec);

  const ctx = loadContext({ env });
  const res = await publishArtifact(ctx, {
    source: positionals[0],
    files,
    entry: flags.entry,
    title: flags.title,
    description: flags.description,
    icon: flags.icon,
    label: flags.label,
    visibility: flags.link ? 'link' : flags.private ? 'private' : undefined,
    id,
    new: Boolean(flags.new),
    db: Boolean(flags.db),
    baseVersion,
    cwd: process.cwd(),
  });
  for (const w of res.warnings) note(`self-artifact: warning: ${w}`);
  if (flags.json) {
    printJson(res.result);
    return 0;
  }
  if (res.action === 'created') out(`Created new artifact ${titleOf(res)}`);
  else if (res.action === 'recreated') out(`Artifact ${res.previousId} no longer exists — created new artifact ${titleOf(res)}`);
  else out(`Updated ${titleOf(res)}`);
  out(`Published v${res.version} · ${visibilityOf({ visibility: res.visibility, hasPasscode: res.result?.artifact?.hasPasscode })} · ${res.url}`);
  return 0;
}

// ---------------------------------------------------------------- list / info / read

export async function list(argv, env) {
  const { flags, positionals } = parse('list', argv, {
    string: ['query', 'limit'], boolean: ['json'], alias: { q: 'query' },
  });
  expectPositionals(positionals, { max: 0, usage: 'self-artifact list [-q TEXT] [--limit N] [--json]' });
  const limit = intFlag(flags, 'limit', { min: 1, max: 500 });
  const { client } = loadContext({ env });
  const res = await client.listArtifacts({ q: flags.query, limit });
  if (flags.json) {
    printJson(res);
    return 0;
  }
  const items = Array.isArray(res?.artifacts) ? res.artifacts : [];
  if (!items.length) {
    out(flags.query ? `No artifacts match "${flags.query}".` : 'No artifacts yet — publish one with `self-artifact publish page.html`.');
    return 0;
  }
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const rows = items.map((a) => [
    clip(a.title || 'Untitled', 40), visibilityOf(a), `v${a.latest ?? '?'}`, formatDate(a.updatedAt), a.url || a.id,
  ]);
  const header = ['TITLE', 'VISIBILITY', 'VER', 'UPDATED', 'URL'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  out(line(header));
  for (const r of rows) out(line(r));
  if ((res.total ?? items.length) > items.length) out(`(${items.length} of ${res.total} shown — use --limit for more)`);
  return 0;
}

export async function info(argv, env) {
  const { flags, positionals } = parse('info', argv, { boolean: ['json'] });
  expectPositionals(positionals, { min: 1, max: 1, usage: 'self-artifact info <id|url> [--json]' });
  const id = requireRef(positionals[0]);
  const { client } = loadContext({ env });
  const a = await withArtifact(id, () => client.getArtifact(id));
  if (flags.json) {
    printJson(a);
    return 0;
  }
  const versions = Array.isArray(a.versions) ? a.versions : [];
  out(a.title || 'Untitled');
  const rows = [
    ['URL', a.url],
    ['ID', a.id],
    ['Visibility', a.visibility === 'link'
      ? `link (anyone with the URL${a.hasPasscode === true ? ' and the passcode' : ''} can view)`
      : `${a.visibility || 'private'} (only you)`],
    // Older servers don't report hasPasscode: no row then.
    ['Passcode', typeof a.hasPasscode === 'boolean' ? (a.hasPasscode ? 'on (link viewers must enter it)' : 'off') : undefined],
    ['Database', a.capabilities?.db ? 'on' : 'off'],
    ['Icon', a.icon],
    ['Description', a.description],
    ['Created', formatDate(a.createdAt)],
    ['Updated', formatDate(a.updatedAt)],
    ['Versions', `${a.versionCount ?? versions.length} (latest v${a.latest})`],
  ].filter(([, v]) => v !== undefined && v !== null && v !== '');
  for (const [k, v] of rows) out(`  ${k.padEnd(12)} ${v}`);
  if (versions.length) {
    out('');
    for (const v of [...versions].reverse()) {
      const files = Array.isArray(v.files) ? v.files.length : 0;
      out(`  v${String(v.version).padEnd(4)} ${formatDate(v.createdAt)}  ${formatBytes(v.size).padStart(9)}  ${v.label ? `${plural(files, 'file').padEnd(9)}  ${v.label}` : plural(files, 'file')}`);
    }
    const latest = versions.find((v) => v.version === a.latest) || versions.at(-1);
    if (Array.isArray(latest?.files) && latest.files.length) {
      out('');
      out(`Files in v${latest.version} (entry ${latest.entry}):`);
      const w = Math.max(...latest.files.map((f) => f.path.length));
      for (const f of latest.files) out(`  ${f.path.padEnd(w)}  ${formatBytes(f.size).padStart(9)}  ${f.type || ''}`);
    }
  }
  return 0;
}

export async function read(argv, env) {
  const usage = 'self-artifact read <id|url> [--version N] [--path P] [--out DIR [--force]]';
  const { flags, positionals } = parse('read', argv, { string: ['version', 'path', 'out'], boolean: ['force'] });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  const id = requireRef(positionals[0]);
  const version = intFlag(flags, 'version', { min: 1 });
  if (flags.force && flags.out === undefined) throw new UsageError('--force only applies together with --out');
  const { client, settings } = loadContext({ env });
  if (flags.out !== undefined) {
    const reason = await protectedPathReason(flags.out, { configDir: settings.dir });
    if (reason) throw new Error(`refusing to download into ${path.resolve(flags.out)}: ${reason}`);
  }
  const detail = await withArtifact(id, () => client.getArtifact(id));

  if (flags.out !== undefined) {
    const res = await downloadVersion(client, detail, { version, path: flags.path, outDir: flags.out, overwrite: Boolean(flags.force) });
    for (const f of res.files) out(`  ${f.path}  ${formatBytes(f.size)}`);
    out(`Saved ${plural(res.files.length, 'file')} of v${res.version} to ${res.outDir}`);
    return 0;
  }
  const v = pickVersion(detail, version);
  const file = pickFile(detail, v, flags.path);
  if (process.stdout.isTTY && file.type && !isTextType(file.type)) {
    throw new Error(`"${file.path}" is a binary file (${file.type}) — use --out DIR or redirect stdout`);
  }
  const bytes = await client.downloadFile(id, file.path, { version: v.version });
  // Raw bytes when redirected; on a terminal, control sequences in the file are escaped.
  await writeStdout(process.stdout.isTTY ? safeBlock(bytes.toString('utf8')) : bytes);
  return 0;
}

// ---------------------------------------------------------------- export

// The server stores a file uncompressed whenever deflating would not shrink it, so a version's
// zip is at most its files plus a few KB of headers per file (paths are at most 512 characters).
const zipLimit = (v) => Math.max(MAX_FILE_BYTES, (Number(v.size) || 0) + (v.files?.length || 0) * 8192 + 65536);

/** Stream the zip of version `v` into sink → the number of bytes. */
async function fetchZip(client, id, v, sink) {
  try {
    return await client.downloadZip(id, { version: v.version, maxBytes: zipLimit(v) }, sink);
  } catch (err) {
    // What a server from before zip export answers for any route it doesn't know.
    if (err instanceof ApiError && err.status === 404 && err.message === 'no such API endpoint') {
      throw new ApiError(`${client.server} can't export zip archives yet — update the server`, { code: 'not_supported' });
    }
    throw err;
  }
}

/**
 * Where `export` saves the archive, spelled for the "Saved …" line: the default name in the
 * current directory, the default name inside --out DIR (an existing directory, or a path ending
 * in a slash), or --out FILE as given.
 */
async function zipTarget(outFlag, name) {
  if (outFlag === undefined) return name;
  if (/[\\/]$/.test(outFlag)) return path.join(outFlag, name);
  const st = await fsp.stat(outFlag).catch(() => null);
  return st?.isDirectory() ? path.join(outFlag, name) : outFlag;
}

export async function exportZip(argv, env) {
  const usage = 'self-artifact export <id|url> [--version N] [--out FILE|-] [--force]';
  const { flags, positionals } = parse('export', argv, { string: ['version', 'out'], boolean: ['force'] });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  const id = requireRef(positionals[0]);
  const version = intFlag(flags, 'version', { min: 1 });
  const toStdout = flags.out === '-';
  if (toStdout && flags.force) throw new UsageError('--force does not apply to --out - (stdout)');
  if (toStdout && process.stdout.isTTY) {
    throw new Error('refusing to write a zip archive to the terminal — redirect stdout or use --out FILE');
  }
  const { client, settings } = loadContext({ env });
  const detail = await withArtifact(id, () => client.getArtifact(id));
  const v = pickVersion(detail, version);
  // It goes into the file name, and names from the server are not trusted ("../" …).
  if (!Number.isSafeInteger(v.version) || v.version < 1) {
    throw new ApiError(`the server sent an invalid version number for artifact ${id}`, { code: 'bad_response' });
  }
  // The version is asked for by number, so a publish in the meantime can't change what is saved.
  const download = (sink) => withArtifact(id, () => fetchZip(client, id, v, sink));
  if (toStdout) {
    await download(writeStdout);
    return 0;
  }
  const shown = await zipTarget(flags.out, zipFileName(detail.title, v.version));
  const target = path.resolve(shown);
  const reason = await protectedPathReason(target, { configDir: settings.dir });
  if (reason) throw new Error(`refusing to write ${target}: ${reason}`);
  const size = await saveStreamed(target, { overwrite: Boolean(flags.force) }, download);
  out(`Saved ${shown} (${formatBytes(size)}) · v${v.version}`);
  return 0;
}

// ---------------------------------------------------------------- share / edit / delete / open

export async function share(argv, env) {
  const usage = 'self-artifact share <id|url> [--private] [--passcode CODE | --no-passcode]';
  const { flags, positionals } = parse('share', argv, { ...PASSCODE_FLAGS, boolean: ['private', 'json'] });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  const id = requireRef(positionals[0]);
  const passcode = await passcodeField(argv, flags);
  const { client } = loadContext({ env });
  const visibility = flags.private ? 'private' : 'link';
  const fields = passcode === undefined ? { visibility } : { visibility, passcode };
  const a = await withArtifact(id, () => client.patchArtifact(id, fields));
  if (flags.json) {
    printJson(a);
    return 0;
  }
  if (visibility === 'link') {
    out(`Shared ${titleOf(a)} — anyone with the link${a.hasPasscode === true ? ' and the passcode' : ''} can view it:`);
  } else {
    out(`${titleOf(a)} is private — only you can view it (earlier share links stop working):`);
  }
  out(a.url);
  if (passcode === null) out('Passcode removed.');
  else if (passcode !== undefined) out(passcodeSetNote(a));
  else if (visibility === 'private' && a.hasPasscode === true) out('It has a passcode, which applies once it is shared.');
  return 0;
}

export async function edit(argv, env) {
  const usage = 'self-artifact edit <id|url> [--title T] [--description D] [--icon I] [--db | --no-db] [--passcode CODE | --no-passcode]';
  const { flags, positionals } = parse('edit', argv, {
    string: ['title', 'description', 'icon', ...PASSCODE_FLAGS.string], boolean: ['db', 'json'],
    negatable: ['db', ...PASSCODE_FLAGS.negatable],
  });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  const id = requireRef(positionals[0]);
  const fields = {};
  for (const key of ['title', 'description', 'icon']) if (flags[key] !== undefined) fields[key] = flags[key];
  if (flags.db !== undefined) fields.capabilities = { db: flags.db };
  if (!Object.keys(fields).length && flags.passcode === undefined) {
    throw new UsageError('nothing to change — pass --title, --description, --icon, --db, --no-db, --passcode or --no-passcode');
  }
  const passcode = await passcodeField(argv, flags);
  if (passcode !== undefined) fields.passcode = passcode;
  const { client } = loadContext({ env });
  const a = await withArtifact(id, () => client.patchArtifact(id, fields));
  if (flags.json) {
    printJson(a);
    return 0;
  }
  out(`Updated ${titleOf(a)} · ${a.url}`);
  if (flags.db !== undefined) out(`Page database ${a.capabilities?.db ? 'enabled' : 'disabled'}`);
  if (passcode === null) out('Passcode removed.');
  else if (passcode !== undefined) out(passcodeSetNote(a));
  return 0;
}

export async function remove(argv, env) {
  const { flags, positionals } = parse('delete', argv, { boolean: ['yes'], alias: { y: 'yes' } });
  expectPositionals(positionals, { min: 1, max: 1, usage: 'self-artifact delete <id|url> [--yes]' });
  const id = requireRef(positionals[0]);
  if (!flags.yes && !process.stdin.isTTY) {
    throw new Error('refusing to delete without confirmation — pass --yes (stdin is not a terminal)');
  }
  const { client, server, memory } = loadContext({ env });
  let label = id;
  if (!flags.yes) {
    const a = await withArtifact(id, () => client.getArtifact(id));
    const versions = a.versionCount ?? a.versions?.length ?? 0;
    const ok = await confirm(`Delete ${titleOf(a)} (${id}, ${plural(versions, 'version')}) and its data? This cannot be undone. [y/N] `);
    if (!ok) {
      note('Cancelled; nothing was deleted.');
      return 1;
    }
    label = `${titleOf(a)} (${id})`;
  }
  await withArtifact(id, () => client.deleteArtifact(id));
  try {
    memory.forgetId(server, id);
  } catch { /* the memory is only an optimisation */ }
  out(`Deleted ${label}`);
  return 0;
}

export async function open(argv, env) {
  const { positionals } = parse('open', argv);
  expectPositionals(positionals, { min: 1, max: 1, usage: 'self-artifact open <id|url>' });
  const id = requireRef(positionals[0]);
  const { client, server } = loadContext({ env });
  const a = await withArtifact(id, () => client.getArtifact(id));
  // Only ever open "<http(s) origin>/a/<id>", rebuilt from validated parts: the server's
  // value is not trusted (other schemes, shell metacharacters …).
  const url = viewerUrl(a.url || `${server}/a/${id}`, id);
  if (!url) throw new Error(`the server returned an unusable URL for artifact ${id}; not opening it`);
  out(url);
  openInBrowser(url);
  return 0;
}

// ---------------------------------------------------------------- cover

/** How `cover --wait` polls the server (tests shorten these). */
export const COVER_WAIT = { intervalMs: 2000, timeoutMs: 5 * 60 * 1000 };

const PICTURE_SOURCES = { owner: 'your description', model: 'written by the language model', title: 'from the title' };

/** What is on the card, in one line. */
function coverLine(c) {
  switch (c?.state) {
    case 'ready': {
      const scene = c.picture?.scene;
      if (!scene) return 'Picture ready';
      return `Picture: ${scene}${Object.hasOwn(PICTURE_SOURCES, c.picture.source) ? ` (${PICTURE_SOURCES[c.picture.source]})` : ''}`;
    }
    case 'queued':
    case 'drawing': return 'Drawing a picture…';
    case 'failed': return `Couldn't draw a picture: ${c.error || 'unknown error'}`;
    case 'off': return 'No picture (turned off)';
    case 'missing': return 'No picture yet (one is drawn soon; --new draws it now)';
    case 'disabled': return 'Cover pictures are not set up on this server (COVER_IMAGE_URL).';
    default: return `Picture state: ${c?.state ?? 'unknown'}`;
  }
}

/** The card image's URL: the server's root-relative `preview` path on the server URL, else null. */
const cardUrl = (server, preview) => (typeof preview === 'string' && /^\/(?!\/)[\x21-\x7e]*$/.test(preview) ? server + preview : null);

const duration = (ms) => (ms >= 60_000 ? plural(Math.round(ms / 60_000), 'minute') : plural(Math.max(1, Math.round(ms / 1000)), 'second'));

export async function cover(argv, env) {
  const usage = 'self-artifact cover <id|url> [--new | --scene TEXT | --auto | --off] [--wait] [--json]';
  const { flags, positionals } = parse('cover', argv, { string: ['scene'], boolean: ['new', 'auto', 'off', 'wait', 'json'] });
  expectPositionals(positionals, { min: 1, max: 1, usage });
  const id = requireRef(positionals[0]);
  const actions = ['new', 'scene', 'auto', 'off'].filter((k) => (k === 'scene' ? flags.scene !== undefined : flags[k] === true));
  if (actions.length > 1) throw new UsageError(`--${actions[0]} and --${actions[1]} cannot be combined`);
  let body; // undefined: only show the status
  if (flags.new) body = {};
  else if (flags.auto) body = { scene: null };
  else if (flags.off) body = { off: true };
  else if (flags.scene !== undefined) {
    // Checked like the server checks it, before any request.
    const scene = cleanScene(flags.scene);
    if (!scene) throw new UsageError('the scene is empty — use --auto to let the server pick one');
    if (scene.length > SCENE_MAX) throw new UsageError(`the scene must be at most ${SCENE_MAX} characters (got ${scene.length})`);
    body = { scene };
  }

  const { client, server } = loadContext({ env });
  const call = (fn) => withArtifact(id, async () => {
    try {
      return await fn();
    } catch (err) {
      const why = coverUnavailable(err);
      if (why === 'old_server') throw new ApiError(`${server} does not support cover pictures yet — update the server`, { code: 'not_supported' });
      if (why === 'covers_off') throw new ApiError(`cover pictures are not set up on ${server} (COVER_IMAGE_URL)`, { status: 409, code: 'covers_off' });
      throw err;
    }
  });
  let c = await call(() => (body === undefined ? client.getCover(id) : client.setCover(id, body)));
  if (flags.wait && coverPending(c)) {
    if (!flags.json) note(coverLine(c));
    const deadline = Date.now() + COVER_WAIT.timeoutMs;
    while (coverPending(c)) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`gave up after ${duration(COVER_WAIT.timeoutMs)}: the picture is still ${c.state === 'queued' ? 'waiting for its turn' : 'being drawn'} — check again later with: self-artifact cover ${id}`);
      }
      await sleep(Math.min(COVER_WAIT.intervalMs, left));
      c = await call(() => client.getCover(id));
    }
  }
  if (flags.json) {
    printJson(c);
  } else {
    out(coverLine(c));
    const card = cardUrl(server, c?.preview);
    if (card) out(`Card: ${card}`);
  }
  // Waiting for a picture that could not be drawn is a failure; just showing that state is not.
  return flags.wait && c?.state === 'failed' ? 1 : 0;
}

// ---------------------------------------------------------------- db

async function readDataArg(arg) {
  let text;
  let source = null;
  if (arg === '-') {
    text = await readStdin();
    source = 'stdin';
  } else if (arg.startsWith('@')) {
    source = arg.slice(1);
    try {
      text = await fsp.readFile(path.resolve(source), 'utf8');
    } catch (err) {
      throw new Error(`cannot read ${source}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
    }
  } else {
    text = arg;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    if (source) throw new Error(`invalid JSON in ${source}: ${err.message}`);
    throw new UsageError(`invalid JSON data: ${err.message} (quote it for the shell, e.g. '{"done":true}')`);
  }
}

export async function db(argv, env) {
  const usage = 'self-artifact db <id|url> <collections|list|get|set|update|add|delete> …';
  const { flags, positionals } = parse('db', argv, { string: ['limit', 'offset', 'where'], boolean: ['json'] });
  if (positionals.length < 2) {
    throw new UsageError(`missing ${positionals.length ? 'action' : 'artifact id or URL'} — usage: ${usage}`);
  }
  const [ref, action, ...rest] = positionals;
  const id = requireRef(ref);
  const actions = ['collections', 'list', 'get', 'set', 'update', 'add', 'delete'];
  if (!actions.includes(action)) throw new UsageError(`unknown db action "${action}" (${actions.join(', ')})`);
  const listOnly = ['limit', 'offset', 'where'].find((k) => flags[k] !== undefined);
  if (listOnly && action !== 'list') throw new UsageError(`--${listOnly} only applies to "db list"`);
  const args = (min, max, shape) => expectPositionals(rest, { min, max, usage: `self-artifact db <id|url> ${action}${shape ? ` ${shape}` : ''}` });
  const name = (value, what) => {
    if (!isDbName(value)) throw new UsageError(`invalid ${what} "${value}" (1-64 letters, digits, "_", "." or "-"; not "." or "..")`);
    return value;
  };

  let col;
  let docId;
  if (action === 'collections') args(0, 0);
  else if (action === 'list') args(1, 1, '<collection>');
  else if (action === 'get') args(2, 2, '<collection> <docId>');
  else if (action === 'set' || action === 'update') args(3, 3, '<collection> <docId> <json | @file | ->');
  else if (action === 'add') args(2, 2, '<collection> <json | @file | ->');
  else args(1, 2, '<collection> [docId]');
  if (rest.length) col = name(rest[0], 'collection name');
  if (['get', 'set', 'update'].includes(action) || (action === 'delete' && rest.length === 2)) docId = name(rest[1], 'doc id');

  let where;
  if (flags.where !== undefined) {
    try {
      where = JSON.parse(flags.where);
    } catch (err) {
      throw new UsageError(`--where must be a JSON object: ${err.message}`);
    }
    if (!where || typeof where !== 'object' || Array.isArray(where)) throw new UsageError('--where must be a JSON object, e.g. \'{"done":false}\'');
  }
  const limit = intFlag(flags, 'limit', { min: 1, max: 1000 });
  const offset = intFlag(flags, 'offset', { min: 0 });
  let data;
  if (action === 'set' || action === 'update') data = await readDataArg(rest[2]);
  if (action === 'add') data = await readDataArg(rest[1]);
  if (action === 'update' && (!data || typeof data !== 'object' || Array.isArray(data))) {
    throw new UsageError('update needs a JSON object with the fields to merge');
  }

  const { client } = loadContext({ env });
  const call = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
      // Tell "no such artifact" apart from "no such doc".
      await withArtifact(id, () => client.getArtifact(id));
      if (docId !== undefined) throw new ApiError(`no document "${docId}" in collection "${col}"`, { status: 404, code: 'not_found' });
      throw new ApiError(col !== undefined ? `no collection "${col}"` : err.message, { status: 404, code: 'not_found' });
    }
  };
  switch (action) {
    case 'collections': {
      const res = await call(() => client.db.collections(id));
      if (flags.json) printJson(res);
      else if (!res?.collections?.length) out('No collections.');
      else {
        const w = Math.max(...res.collections.map((c) => c.name.length));
        for (const c of res.collections) out(`${c.name.padEnd(w)}  ${plural(c.count, 'doc')}`);
      }
      return 0;
    }
    case 'list':
      printJson(await call(() => client.db.list(id, col, { limit, offset, where })));
      return 0;
    case 'get':
      printJson(await call(() => client.db.get(id, col, docId)));
      return 0;
    case 'set':
      printJson(await call(() => client.db.set(id, col, docId, data)));
      return 0;
    case 'update':
      printJson(await call(() => client.db.update(id, col, docId, data)));
      return 0;
    case 'add':
      printJson(await call(() => client.db.add(id, col, data)));
      return 0;
    default: // delete
      if (docId !== undefined) {
        await call(() => client.db.delete(id, col, docId));
        out(`Deleted ${col}/${docId}`);
      } else {
        await call(() => client.db.drop(id, col));
        out(`Dropped collection ${col}`);
      }
      return 0;
  }
}

// ---------------------------------------------------------------- mcp / serve

export async function mcp(argv, env) {
  const { positionals } = parse('mcp', argv);
  expectPositionals(positionals, { max: 0, usage: 'self-artifact mcp' });
  const { runMcpServer } = await import('../mcp/server.js');
  return runMcpServer({ env });
}

export async function serve(argv) {
  const { positionals } = parse('serve', argv);
  expectPositionals(positionals, { max: 0, usage: 'self-artifact serve' });
  const { main } = await import('../server/index.js');
  await main();
  return undefined; // the server keeps the process alive
}
