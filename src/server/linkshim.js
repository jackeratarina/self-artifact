// Artifact HTML is shown in a sandboxed iframe. A plain link to another site navigates that frame,
// and most sites (GitLab, Jira, …) refuse to be framed, so the click ends on an error page. When
// serving an HTML file from /c/, the server adds a small script (linkshim.client.js) that opens links
// leaving the artifact in a new tab while the page is framed. The same script answers the viewer's
// Export menu: it prints the page (Save as PDF) or sends a snapshot of it for Markdown. Stored files
// are unchanged: the API and the CLI's `read` return them exactly as published.
import fs from 'node:fs';

/** Bump when the script changes, so ETags (and cached copies) change with it. */
export const LINK_SHIM_VERSION = 'l2';

// The client script without its comment lines and indentation, plus a one-line marker.
const SOURCE = fs.readFileSync(new URL('./linkshim.client.js', import.meta.url), 'utf8')
  .split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('//')).join('\n');
export const LINK_SHIM = Buffer.from(
  `<script>/* self-artifact: open outside links in a new tab; export (print, snapshot) */\n${SOURCE}</script>`, 'utf8');

const SCAN_BYTES = 64 * 1024;
const HEAD_RE = /<head(?=[\s>/])[^>]*>/i;
const HTML_RE = /<html(?=[\s>/])[^>]*>/i;
const DOCTYPE_RE = /<!doctype[^>]*>/i;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Byte offset where the script goes: right after <head …>, else after <html …>, else after the
 * doctype (never before it, which would switch the page to quirks mode), else at the start (after
 * a UTF-8 BOM). Only the first 64 KB are scanned.
 */
export function shimOffset(buf) {
  const head = buf.subarray(0, SCAN_BYTES).toString('latin1'); // one char per byte: offsets match
  for (const re of [HEAD_RE, HTML_RE, DOCTYPE_RE]) {
    const m = re.exec(head);
    if (m) return m.index + m[0].length;
  }
  return buf.subarray(0, 3).equals(BOM) ? 3 : 0;
}

/** The HTML file with the link script inserted. */
export function injectLinkShim(buf) {
  const at = shimOffset(buf);
  return Buffer.concat([buf.subarray(0, at), LINK_SHIM, buf.subarray(at)]);
}
