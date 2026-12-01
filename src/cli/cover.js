// Cover pictures for link-preview cards (GET/POST /api/artifacts/<id>/cover), shared by
// `self-artifact cover` and the MCP tools. Only servers set up with COVER_IMAGE_URL draw them,
// and servers from before cover pictures don't know the endpoint at all.

import { ApiError } from './client.js';

/** The longest scene the server accepts, counted after cleanScene(). */
export const SCENE_MAX = 300;

/**
 * A scene the way the server stores it (src/server/covers.js cleanScene): NFC, control,
 * zero-width and bidi characters turned into spaces, whitespace collapsed, trimmed.
 */
export function cleanScene(value) {
  return String(value ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True while the server is still working on a picture (waiting for its turn, or drawing it). */
export const coverPending = (status) => status?.state === 'queued' || status?.state === 'drawing';

/**
 * Why a cover request can't work on this server, or null for any other error:
 * "old_server" (404 "no such API endpoint": a server from before cover pictures) or
 * "covers_off" (409: the server has no image model, COVER_IMAGE_URL).
 */
export function coverUnavailable(err) {
  if (!(err instanceof ApiError)) return null;
  if (err.status === 404 && err.message === 'no such API endpoint') return 'old_server';
  if (err.status === 409 && err.code === 'covers_off') return 'covers_off';
  return null;
}
