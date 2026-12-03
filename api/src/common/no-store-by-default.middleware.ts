import type { NextFunction, Request, Response } from 'express';

/**
 * Every API response defaults to `Cache-Control: private, no-store`.
 *
 * WHY (2026-12-03, staging screen pass): responses had NO Cache-Control, so Cloudflare applied its defaults to
 * any URL ending in a "static" extension (`…/redemption-history.xlsx`, `…/errors.xlsx`, `…/unmatched.csv`):
 * it stored the file at its EDGE for 4 h keyed by URL only and served it to the next caller WITHOUT a login
 * (`CF-Cache-Status: HIT` for an anonymous curl), and told browsers `max-age=14400`, so a second user on the same
 * device got the first user's file. Authenticated API data must never be cached by a shared cache or reused by a
 * browser across sessions.
 *
 * Runs before every handler, so a handler that deliberately sets its own Cache-Control (public branding assets,
 * tenant routing, photo thumbnails) still overrides this default — they call `res.setHeader` / `@Header` later.
 */
export function noStoreByDefault(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
}
