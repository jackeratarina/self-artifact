// Content capability tokens: /c/<id>/<version>/<exp>.<k>.<sig>/<path>
import crypto from 'node:crypto';
import { safeEqual } from './auth.js';
import { encodePath } from './http.js';

const CAP_RE = /^(\d{1,12})\.([ov])\.([A-Za-z0-9_-]{32})$/;

export function contentExp(nowSec, ttlSec) {
  return Math.ceil((nowSec + ttlSec) / 3600) * 3600;
}

export function contentSig(key, { id, version, exp, k, epoch }) {
  return crypto.createHmac('sha256', key).update(`${id}/${version}/${exp}/${k}/${epoch}`).digest('base64url').slice(0, 32);
}

/** Capability path segment "<exp>.<k>.<sig>" for one artifact version. */
export function makeCap(settings, meta, version, k, now = Date.now()) {
  const exp = contentExp(Math.floor(now / 1000), settings.limits.contentTtlSec);
  return `${exp}.${k}.${contentSig(settings.contentKey, { id: meta.id, version, exp, k, epoch: meta.epoch })}`;
}

/** Content URL of a file (absolute when CONTENT_URL is set, else root-relative). */
export function contentUrl(settings, meta, version, k, filePath, now) {
  return `${settings.contentUrl || ''}/c/${meta.id}/${version}/${makeCap(settings, meta, version, k, now)}/${encodePath(filePath)}`;
}

/**
 * Verify a capability for (meta, version). Returns { k } when valid, null otherwise.
 * Valid iff signature matches, not expired, epoch current (meta is the live meta), and — as an
 * extra guard — viewer tokens only while the artifact is shared by link.
 */
export function verifyCap(settings, meta, version, cap, now = Date.now()) {
  const m = CAP_RE.exec(cap);
  if (!m || !meta) return null;
  const exp = Number(m[1]);
  const k = m[2];
  const expected = contentSig(settings.contentKey, { id: meta.id, version, exp, k, epoch: meta.epoch });
  const sigOk = safeEqual(m[3], expected);
  if (!sigOk || exp <= Math.floor(now / 1000)) return null;
  if (k === 'v' && meta.visibility !== 'link') return null;
  return { k };
}
