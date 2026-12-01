/**
 * Outlet link token (SCRATCH-CARD-MODULE-DESIGN.md §8.1) — TENANT-SCOPED.
 * 128-bit random (`crypto.randomBytes(16)`) as 22-char base64url; the DB stores ONLY `sha256(token)` (hex) in
 * `ScratchRedemption.linkTokenHash`. The redemption submit / resend / rotation (W5) MUST mint with `mintLinkToken`
 * so the public endpoints can resolve it with `hashLinkToken`.
 */
import { createHash, randomBytes } from 'node:crypto';

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{22}$/;

export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function mintLinkToken(): { token: string; hash: string } {
  const token = randomBytes(16).toString('base64url');
  return { token, hash: hashLinkToken(token) };
}

/** Cheap shape check so junk never reaches the database. */
export function isLinkTokenShaped(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_SHAPE.test(token);
}
