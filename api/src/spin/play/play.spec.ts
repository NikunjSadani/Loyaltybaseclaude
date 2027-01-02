/** Outlet side of the wheel: pure rules, and pins on the source. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HEADERS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { networkOf, scrub, SPIN_LIMITS, SPIN_OTP_MAX_ATTEMPTS } from './play-rules';
import { SpinLinkController } from './spin-link.controller';
import { SpinPortalController } from './spin-portal.controller';
import { clearedSessionCookie, newSessionToken, readSessionToken, sessionCookie, SPIN_COOKIE } from './spin-session';

describe('visitor network', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['2401:4900:1234:5678:aaaa:bbbb:cccc:dddd', '2401:4900:1234:5678'],
    ['2401:4900:1234:5678::1', '2401:4900:1234:5678'],
    ['2401:4900::1', '2401:4900:0:0'],
    ['::1', '0:0:0:0'],
    ['abc:def', null],
    [null, null],
  ])('%s → %s', (ip, expected) => expect(networkOf(ip)).toBe(expected));
});

describe('session cookie', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
  });

  it('is Secure in production, and read back only in the exact shape', () => {
    const token = newSessionToken();
    expect(sessionCookie('diwali', token)).not.toContain('Secure');
    process.env.NODE_ENV = 'production';
    expect(sessionCookie('diwali', token)).toBe(`${SPIN_COOKIE}=${token}; Path=/api/public/spin/campaigns/diwali; Max-Age=43200; HttpOnly; SameSite=Strict; Secure`);
    expect(clearedSessionCookie('diwali')).toContain('Max-Age=0');
    expect(readSessionToken(`a=b; ${SPIN_COOKIE}=${token}; c=d`)).toBe(token);
    for (const bad of [undefined, '', `x${SPIN_COOKIE}=${token}`, `${SPIN_COOKIE}=${token}x`, `${SPIN_COOKIE}=`]) expect(readSessionToken(bad)).toBeNull();
  });
});

it('hides numbers and PANs in provider and database texts', () => {
  expect(scrub(new Error('to 919876543210 otp 123456 pan ABCDE1234F'))).toBe('to [hidden] otp [hidden] pan [hidden]');
  expect(scrub('pan ABCDE-1234-F or A B C D E 12 34 F')).toBe('pan [hidden] or [hidden]');
});

it("one network's allowance is always smaller than the mobile's total, so a stranger cannot use it up alone", () => {
  expect(SPIN_LIMITS.OTP_SEND_PAIR.limit).toBeLessThan(SPIN_LIMITS.OTP_SEND_MOBILE.limit);
});

it('the most guesses anyone can make at one mobile, as stated in the plan (§10)', () => {
  const windows = SPIN_LIMITS.OTP_GUESS_IP.windowMs / SPIN_LIMITS.OTP_SEND_MOBILE.windowMs;
  const perHalfHour = SPIN_LIMITS.OTP_SEND_MOBILE.limit * windows * SPIN_OTP_MAX_ATTEMPTS;
  expect(perHalfHour).toBe(150);
  expect(perHalfHour / 900_000).toBeLessThan(1 / 5_000); // a code is one of 900,000
  expect(SPIN_LIMITS).not.toHaveProperty('OTP_GUESS_MOBILE');
});

it('every handler answers no-store', () => {
  for (const cls of [SpinLinkController, SpinPortalController]) {
    const proto = cls.prototype as unknown as Record<string, object>;
    const handlers = Object.getOwnPropertyNames(proto).filter((m) => Reflect.getMetadata(METHOD_METADATA, proto[m]) !== undefined);
    expect(handlers.length).toBeGreaterThanOrEqual(5);
    for (const m of handlers) expect([m, Reflect.getMetadata(HEADERS_METADATA, proto[m])]).toEqual([m, [{ name: 'Cache-Control', value: 'private, no-store' }]]);
  }
});

it('no other API reads the wheel cookie or the session table', () => {
  const src = join(__dirname, '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.ts$/.test(e.name) && !/spec\.ts$/.test(e.name) ? [join(dir, e.name)] : []));
  const users = files(src).filter((f) => !f.startsWith(__dirname) && /spin_session\b|\.spinSession\b|spin-session'/.test(readFileSync(f, 'utf8')));
  expect(users).toEqual([]);
});
