/**
 * Spin-the-Wheel: the link door's own login (SPIN-WHEEL-MODULE-PLAN.md §4.3).
 *
 * The API sets the cookie itself with a Set-Cookie header. The browser calls /api/public/spin/… on the client's own domain
 * and Next.js forwards that to the API and the header back, so the cookie belongs to that domain. The web app never sees or
 * handles the token: a plain same-origin fetch sends it.
 *
 *   HttpOnly           page scripts cannot read it
 *   Path               only this campaign's wheel requests carry it; two campaigns keep two separate cookies
 *   SameSite=Strict    other websites cannot make the browser use it
 *   Secure             in production
 *
 * It is not a JWT and nothing outside this folder reads the cookie or the table, so no other API can accept it.
 */
import { randomBytes } from 'node:crypto';
import { SPIN_SESSION_MS } from './play-rules';

export const SPIN_COOKIE = 'spin_session';
/** As the browser sees it: /api/* is forwarded to /v1/*. `code` is the stored (lower-case) campaign code. */
export const spinCookiePath = (code: string): string => `/api/public/spin/campaigns/${code}`;

export const newSessionToken = (): string => randomBytes(32).toString('base64url');

export function sessionCookie(code: string, token: string): string {
  return cookie(code, token, SPIN_SESSION_MS / 1000);
}

export const clearedSessionCookie = (code: string): string => cookie(code, '', 0);

function cookie(code: string, value: string, maxAge: number): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${SPIN_COOKIE}=${value}; Path=${spinCookiePath(code)}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

/** The token in a Cookie header, only if it has the exact shape we issue. */
export function readSessionToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === SPIN_COOKIE && value && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return null;
}
