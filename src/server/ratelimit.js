// Token-bucket request rate limiting for the page database (/c/.../_sa/db).

/** Many independent token buckets (rate = tokens per second, burst = bucket size). */
export class TokenBuckets {
  constructor({ rate, burst }, { maxKeys = 20000 } = {}) {
    this.rate = rate;
    this.burst = burst;
    this.maxKeys = maxKeys;
    this.buckets = new Map(); // key → { tokens, at } (Map order = least recently used first)
  }

  tokens(key, now) {
    const b = this.buckets.get(key);
    if (!b) return this.burst;
    return Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.rate);
  }

  /** Seconds until one token is available (0 = available now). Does not consume. */
  wait(key, now = Date.now()) {
    const t = this.tokens(key, now);
    return t >= 1 ? 0 : Math.max(1, Math.ceil((1 - t) / this.rate));
  }

  take(key, now = Date.now()) {
    const t = this.tokens(key, now);
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: t - 1, at: now });
    // Evicting a bucket only ever gives that client a fresh (full) bucket, never less.
    while (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
  }

  /** Drop buckets that have refilled completely (equivalent to having no entry). */
  sweep(now = Date.now()) {
    for (const [key] of this.buckets) {
      if (this.tokens(key, now) >= this.burst) this.buckets.delete(key);
    }
  }
}

/**
 * Page-db limiter: every request needs a token from both its client bucket (rate-limit key of
 * the client IP) and its artifact bucket; reads and writes are limited separately.
 */
export function createDbLimiter(rateLimits) {
  const buckets = {
    read: { ip: new TokenBuckets(rateLimits.dbReadPerIp), artifact: new TokenBuckets(rateLimits.dbReadPerArtifact) },
    write: { ip: new TokenBuckets(rateLimits.dbWritePerIp), artifact: new TokenBuckets(rateLimits.dbWritePerArtifact) },
  };
  return {
    /** Consume a token for (kind, client, artifact). Returns 0 when allowed, else Retry-After seconds. */
    hit(kind, clientKey, artifactId, now = Date.now()) {
      const b = buckets[kind];
      const wait = Math.max(b.ip.wait(clientKey, now), b.artifact.wait(artifactId, now));
      if (wait > 0) return wait;
      b.ip.take(clientKey, now);
      b.artifact.take(artifactId, now);
      return 0;
    },
    sweep(now = Date.now()) {
      for (const kind of Object.values(buckets)) {
        kind.ip.sweep(now);
        kind.artifact.sweep(now);
      }
    },
    buckets,
  };
}
