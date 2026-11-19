// Terminal-safe rendering of untrusted text (server-provided titles, paths, error messages …).
//
// Escapes C0 controls, DEL, C1 controls and bidi overrides/isolates (U+202A–U+202E,
// U+2066–U+2069) as visible \uXXXX sequences, so a crafted string can't move the cursor, set
// the clipboard (OSC 52), forge hyperlinks, fake extra output lines or reorder text.

const BIDI = '\\u202a-\\u202e\\u2066-\\u2069';
const LINE_UNSAFE = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${BIDI}]`, 'g');
// Like LINE_UNSAFE but keeps \t and \n (multi-line text such as a page's source).
const BLOCK_UNSAFE = new RegExp(`[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f${BIDI}]`, 'g');
// JSON.stringify already escapes C0; these are the remaining risky characters.
const JSON_UNSAFE = new RegExp(`[\\u007f-\\u009f${BIDI}]`, 'g');

const hex = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
const NAMED = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
const escapeChar = (c) => NAMED[c] || hex(c);

/** One line of output: every control character is escaped, including newlines. */
export const safeLine = (value) => String(value ?? '').replace(LINE_UNSAFE, escapeChar);

/** Multi-line text: newlines and tabs are kept (CRLF becomes LF), everything else is escaped. */
export const safeBlock = (value) => String(value ?? '').replace(/\r\n/g, '\n').replace(BLOCK_UNSAFE, escapeChar);

/**
 * JSON.stringify whose output is also terminal-safe: DEL, C1 and bidi characters (which can only
 * occur inside string literals) become \uXXXX escapes, so the JSON parses to the same value.
 */
export function safeJson(value, space) {
  const json = JSON.stringify(value, null, space);
  return json === undefined ? 'null' : json.replace(JSON_UNSAFE, hex);
}
