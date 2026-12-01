/**
 * Scratch public outlet page — SCRATCH-SCOPED rate limits (security audit 2026-11-30). TENANT-SCOPED by construction
 * (only ScratchPublicService uses it); the shared global throttler is NOT touched (the public controller keeps
 * @SkipThrottle because behind the Next rewrite req.ip is one value for every outlet — the 2026-11 shared-bucket
 * incident).
 *
 * Two kinds of key:
 *  - per TOKEN (sha256 of the link token) — always on: caps /reveal and /opened taps on one link.
 *  - per CLIENT IP — only when the request carries a client IP stamped by the trusted edge (see `trustedClientIp`):
 *    caps wrong-token lookups (enumeration / DoS) and total writes from one network. With no trusted IP these limits
 *    are INACTIVE (never a shared bucket) and the service logs that loudly once at boot.
 *
 * In-memory, fixed window, per API instance (Cloud Run may run several — an attacker gets at most N× the limit, which
 * is still a hard ceiling; the token itself is 128-bit so enumeration is hopeless anyway — these limits are against
 * load, not guessing).
 */
import { Logger } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

export const SCRATCH_PUBLIC_LIMITS = {
  /** Lookups of a token that matches nothing (INVALID) from one client IP. */
  WRONG_TOKEN_PER_IP: { limit: 20, windowMs: 10 * 60_000 },
  /** Reveal taps on one link (a grid has 6 cards; retries + two tabs fit easily). */
  REVEAL_PER_TOKEN: { limit: 30, windowMs: 60_000 },
  /** "Opened" pings on one link. */
  OPENED_PER_TOKEN: { limit: 10, windowMs: 60_000 },
  /** All POSTs (opened / upi / reveal) from one client IP. */
  WRITES_PER_IP: { limit: 120, windowMs: 60_000 },
} as const;

export type ScratchPublicLimit = (typeof SCRATCH_PUBLIC_LIMITS)[keyof typeof SCRATCH_PUBLIC_LIMITS];

export const SCRATCH_PUBLIC_LIMIT_MESSAGES = {
  WRONG_TOKEN: 'Too many links that do not work were opened from this network. Wait 10 minutes, then open the full link from your message.',
  TOO_FAST: 'Too many taps in a short time. Wait a minute and try again.',
} as const;

/** Header the edge worker would stamp with the real client IP (from cf-connecting-ip) next to x-edge-secret. */
export const EDGE_CLIENT_IP_HEADER = 'x-edge-client-ip';
const IP_SHAPE = /^[0-9A-Fa-f:.]{2,45}$/;

type HeaderBag = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

const edgeLogger = new Logger('ScratchPublicLimits');
/** One warning per problem kind per process — a misconfiguration must be visible, but never flood the logs. */
const warned = { secretMismatch: false, missingClientIp: false };

/** Test-only: forget which one-time warnings were already logged. */
export function __resetEdgeTrustWarningsForTests(): void {
  warned.secretMismatch = false;
  warned.missingClientIp = false;
}

/** Constant-time equality that does not leak the length either (both sides hashed to 32 bytes first). */
function sameSecret(got: string, secret: string): boolean {
  const a = createHash('sha256').update(got).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * The real client IP, ONLY when the request provably came through the edge worker: the API must have EDGE_SECRET set
 * and the request must carry the same value in `x-edge-secret` (the worker strips any client-sent value and stamps
 * its own — the platform `edge-trust.ts` precedent). Anything else ⇒ null (caller-supplied headers are never trusted).
 *
 * Misconfiguration is logged LOUDLY, once per process (never a secret value): EDGE_SECRET set but a request carries a
 * different `x-edge-secret` (worker and API secrets differ), or the secret matches but no valid client-IP header came
 * with it (worker not stamping it). Either way per-IP limits are off. EDGE_SECRET unset is reported once at boot by
 * ScratchPublicService; a request with no `x-edge-secret` at all simply did not come through the edge — no warning.
 */
export function trustedClientIp(headers: HeaderBag | undefined | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = (env.EDGE_SECRET ?? '').trim();
  if (!secret || !headers) return null;
  const got = one(headers['x-edge-secret']);
  if (got === undefined) return null;
  if (!sameSecret(got, secret)) {
    if (!warned.secretMismatch) {
      warned.secretMismatch = true;
      edgeLogger.warn(
        '[scratch-public] EDGE_SECRET is set on the API, but a request arrived with an x-edge-secret header that does not ' +
          'match it — the Cloudflare worker and the API are probably configured with DIFFERENT secrets. Per-client-IP ' +
          'limits on the public outlet page (wrong links, writes per network) are INACTIVE for such requests; per-link ' +
          'limits still apply. Set the same EDGE_SECRET on the worker and the API. (Logged once per process.)',
      );
    }
    return null;
  }
  const ip = (one(headers[EDGE_CLIENT_IP_HEADER]) ?? '').trim();
  if (IP_SHAPE.test(ip)) return ip;
  if (!warned.missingClientIp) {
    warned.missingClientIp = true;
    edgeLogger.warn(
      `[scratch-public] A request carried the correct x-edge-secret but no valid ${EDGE_CLIENT_IP_HEADER} header — the ` +
        'Cloudflare worker is not stamping the client IP (older worker deployed?). Per-client-IP limits on the public ' +
        'outlet page are INACTIVE for such requests; per-link limits still apply. (Logged once per process.)',
    );
  }
  return null;
}

/** Fixed-window counters keyed by string. */
export class ScratchPublicLimiter {
  private readonly windows = new Map<string, { start: number; n: number }>();
  private static readonly MAX_KEYS = 50_000;

  private current(key: string, windowMs: number, now: number): { start: number; n: number } {
    let w = this.windows.get(key);
    if (!w || now - w.start >= windowMs) {
      if (this.windows.size >= ScratchPublicLimiter.MAX_KEYS) this.prune(now);
      w = { start: now, n: 0 };
      this.windows.set(key, w);
    }
    return w;
  }

  /** Counts one hit; false when this hit is over the limit (the hit is still counted). */
  take(key: string, l: ScratchPublicLimit, now = Date.now()): boolean {
    const w = this.current(key, l.windowMs, now);
    w.n++;
    return w.n <= l.limit;
  }

  /** True when the key has already used up its window (does not count a hit). */
  exhausted(key: string, l: ScratchPublicLimit, now = Date.now()): boolean {
    const w = this.windows.get(key);
    return !!w && now - w.start < l.windowMs && w.n >= l.limit;
  }

  private prune(now: number): void {
    const longest = Math.max(...Object.values(SCRATCH_PUBLIC_LIMITS).map((l) => l.windowMs));
    for (const [k, w] of this.windows) if (now - w.start >= longest) this.windows.delete(k);
    // Still full (a flood of distinct keys) — drop the oldest half rather than grow without bound.
    if (this.windows.size >= ScratchPublicLimiter.MAX_KEYS) {
      let i = 0;
      for (const k of this.windows.keys()) {
        if (i++ >= ScratchPublicLimiter.MAX_KEYS / 2) break;
        this.windows.delete(k);
      }
    }
  }
}
