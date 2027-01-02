// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { shouldRedirectOnAuth } from '../SessionExpiryGuard';

describe('shouldRedirectOnAuth', () => {
  it('H1: a 401 WITHOUT the session marker (business 401, e.g. a wrong OTP) is never a session expiry', () => {
    expect(shouldRedirectOnAuth(401, '/api/rewards/redeem/confirm', '/partner/rewards', null)).toBe(false);
    expect(shouldRedirectOnAuth(401, '/api/rewards/redeem/confirm', '/partner/rewards', 'other')).toBe(false);
    expect(shouldRedirectOnAuth(401, '/api/rewards/redeem/confirm', '/partner/rewards', 'session')).toBe(true);
  });

  it('redirects on a 401 from a same-origin /api call while on an app page', () => {
    expect(shouldRedirectOnAuth(401, '/api/admin/credits/fields', '/admin/credits-payouts/fields', 'session')).toBe(true);
    expect(shouldRedirectOnAuth(401, 'https://uat.deoleoloyalty.gifsy.in/api/wallet', '/partner/dashboard', 'session')).toBe(true);
  });

  it('does NOT redirect on 403 (Forbidden = authenticated but not permitted)', () => {
    expect(shouldRedirectOnAuth(403, '/api/admin/credits/fields', '/admin/credits-payouts/fields', 'session')).toBe(false);
  });

  it('does NOT redirect on non-401 statuses (400/200/500)', () => {
    expect(shouldRedirectOnAuth(400, '/api/admin/credits/fields', '/admin/x', 'session')).toBe(false);
    expect(shouldRedirectOnAuth(200, '/api/admin/credits/fields', '/admin/x', 'session')).toBe(false);
    expect(shouldRedirectOnAuth(500, '/api/admin/credits/fields', '/admin/x', 'session')).toBe(false);
  });

  it('does NOT redirect for the login flow itself (/api/auth/*)', () => {
    expect(shouldRedirectOnAuth(401, '/api/auth/verify-otp', '/auth/login', 'session')).toBe(false);
    expect(shouldRedirectOnAuth(401, '/api/auth/send-otp', '/auth/login', 'session')).toBe(false);
  });

  it('does NOT redirect for non-/api requests (RSC / static / external)', () => {
    expect(shouldRedirectOnAuth(401, '/_next/data/x.json', '/admin/x', 'session')).toBe(false);
    expect(shouldRedirectOnAuth(401, 'https://other.example/thing', '/admin/x', 'session')).toBe(false);
  });

  it('does NOT redirect when already on an /auth page (no loop)', () => {
    expect(shouldRedirectOnAuth(401, '/api/admin/x', '/auth/login', 'session')).toBe(false);
  });

  // Scratch-card module (design §7.3, owner D25-2): the outlet microsite /sc/<token> has no session by design —
  // an outlet must never be bounced to a staff login page, whatever an API call answers.
  it('does NOT redirect on the public scratch outlet pages (/sc/*)', () => {
    expect(shouldRedirectOnAuth(401, '/api/public/scratch/links/t', '/sc/abc123', 'session')).toBe(false);
    expect(shouldRedirectOnAuth(401, '/api/anything', '/sc/abc123', 'session')).toBe(false);
  });

  it('does NOT redirect on the public wheel link (/spin/*), but does on /partner/spin, /wheel and look-alikes', () => {
    expect(shouldRedirectOnAuth(401, '/api/public/spin/c', '/spin/DIWALI25', 'session')).toBe(false);
    for (const p of ['/spin', '/spinner/x', '/partner/spin', '/partner/spin/x', '/wheel', '/wheel/home']) {
      expect(shouldRedirectOnAuth(401, '/api/x', p, 'session')).toBe(true);
    }
  });

  it('regression: the staff scratch portal (/scratch) and look-alike paths still redirect like every app page', () => {
    expect(shouldRedirectOnAuth(401, '/api/scratch/me', '/scratch', 'session')).toBe(true);
    expect(shouldRedirectOnAuth(401, '/api/scratch/me', '/scratch/redeem', 'session')).toBe(true);
    expect(shouldRedirectOnAuth(401, '/api/x', '/sc', 'session')).toBe(true);
    expect(shouldRedirectOnAuth(401, '/api/x', '/scx/abc', 'session')).toBe(true);
  });
});
