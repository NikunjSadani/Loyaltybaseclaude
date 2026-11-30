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
import { timingSafeEqual } from 'node:crypto';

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

/**
 * The real client IP, ONLY when the request provably came through the edge worker: the API must have EDGE_SECRET set
 * and the request must carry the same value in `x-edge-secret` (the worker strips any client-sent value and stamps
 * its own — the platform `edge-trust.ts` precedent). Anything else ⇒ null (caller-supplied headers are never trusted).
 */
export function trustedClientIp(headers: HeaderBag | undefined | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = (env.EDGE_SECRET ?? '').trim();
  if (!secret || !headers) return null;
  const got = one(headers['x-edge-secret']) ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const ip = (one(headers[EDGE_CLIENT_IP_HEADER]) ?? '').trim();
  return IP_SHAPE.test(ip) ? ip : null;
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
