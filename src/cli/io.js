// Terminal helpers: stdin, prompts (hidden input via raw mode), confirmation, browser opener.

import { spawn } from 'node:child_process';
import readline from 'node:readline';

export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
    this.exitCode = 130;
  }
}

export async function readStdin(stdin = process.stdin) {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Ask for one line with echo (prompt on stderr). */
export function promptLine(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY) });
    let answered = false;
    rl.on('SIGINT', () => { rl.close(); reject(new CancelledError()); });
    rl.on('close', () => { if (!answered) resolve(''); });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}

/** Ask for a secret with echo disabled (raw mode). Prompt on stderr. */
export function promptHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    let value = '';
    let escape = false;
    const wasRaw = Boolean(input.isRaw);
    input.setRawMode(true);
    input.setEncoding('utf8');
    const finish = (fn) => {
      input.removeListener('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      fn();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (escape) {
          // Skip terminal escape sequences (arrow keys etc.): ESC [ … final byte.
          if (ch !== '[' && ch >= '@' && ch <= '~') escape = false;
          continue;
        }
        if (ch === '\r' || ch === '\n') return finish(() => resolve(value));
        if (ch === '\u0003') return finish(() => reject(new CancelledError())); // Ctrl-C
        if (ch === '\u0004') { // Ctrl-D
          if (!value) return finish(() => resolve(''));
          continue;
        }
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch === '\u0015') { value = ''; continue; } // Ctrl-U
        if (ch === '\u001b') { escape = true; continue; }
        if (ch < ' ') continue;
        value += ch;
      }
      return undefined;
    };
    input.on('data', onData);
    input.resume();
  });
}

export async function confirm(question, options) {
  const answer = await promptLine(question, options);
  return /^\s*y(es)?\s*$/i.test(answer);
}

// http(s) URL made only of RFC 3986 characters (no spaces, quotes, ^, |, <, >, backslash …).
const OPENABLE_URL_RE = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;

/**
 * Best-effort: open an http(s) URL in the default browser. Never throws; returns false for
 * anything else (other schemes are refused, not handed to the OS). No shell is involved:
 * xdg-open / open / rundll32 url.dll,FileProtocolHandler (never cmd.exe, which would
 * interpret |, &, ^, > in the URL).
 */
export function openInBrowser(url) {
  if (typeof url !== 'string' || !OPENABLE_URL_RE.test(url)) return false;
  let cmd;
  if (process.platform === 'darwin') cmd = ['open', url];
  else if (process.platform === 'win32') cmd = ['rundll32', 'url.dll,FileProtocolHandler', url];
  else cmd = ['xdg-open', url];
  try {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {}); // no opener installed: ignore
    child.unref();
    return true;
  } catch {
    return false;
  }
}
