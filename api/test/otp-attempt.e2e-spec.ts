/**
 * claimOtpAttempt against a REAL Postgres (audit 2026-11-11): proves the single
 * `UPDATE "otp_codes" … RETURNING "attempts"` claim on the real table — post-increment values,
 * the maxAttempts cap, the verifiedAt guard, the expiresAt guard (L1) and 30 PARALLEL claims.
 *
 * Runs on the DISPOSABLE harness (test/support/disposable-postgres.ts — `npm run test:db`, or WRE_PG_ADMIN_URL /
 * WRE_PG_EMBEDDED=pglite): a brand-new, fully migrated database dropped at the end — never DATABASE_URL / a shared DB.
 * The 30-parallel case needs a real multi-connection server (PGlite = one session; 30 sockets at once break it), so
 * on PGlite it is SKIPPED with a printed reason; the pre-release CI run (server mode) runs it.
 */
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { claimOtpAttempt } from '../src/common/otp-attempt';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(180_000);
const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, '30 claims must run on 30 parallel connections; PGlite is one serialised session');

d(`claimOtpAttempt × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaService;
  const phone = `e2e-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma({ poolSize: 30 }) as unknown as PrismaService;
  });

  afterAll(async () => {
    if (db) await db.dispose();
  });

  const row = (over: { expiresAt?: Date; verifiedAt?: Date | null } = {}) =>
    prisma.otpCode.create({
      data: {
        phone, code: '000000', purpose: 'LOGIN', maxAttempts: 3,
        expiresAt: over.expiresAt ?? new Date(Date.now() + 10 * 60 * 1000),
        verifiedAt: over.verifiedAt ?? null,
      },
    });

  it('returns the post-increment attempts 1, 2, 3 then null, and the row holds 3', async () => {
    const r = await row();
    const rec = { id: r.id, maxAttempts: 3 };
    expect(await claimOtpAttempt(prisma, rec)).toBe(1);
    expect(await claimOtpAttempt(prisma, rec)).toBe(2);
    expect(await claimOtpAttempt(prisma, rec)).toBe(3);
    expect(await claimOtpAttempt(prisma, rec)).toBeNull();
    expect((await prisma.otpCode.findUnique({ where: { id: r.id } }))!.attempts).toBe(3);
  });

  itServer('30 parallel claims → exactly 3 win with distinct values 1, 2, 3', async () => {
    const r = await row();
    const res = await Promise.all(Array.from({ length: 30 }, () => claimOtpAttempt(prisma, { id: r.id, maxAttempts: 3 })));
    expect(res.filter((v): v is number => v !== null).sort()).toEqual([1, 2, 3]);
  });

  it('never claims a verified row or an expired row (L1)', async () => {
    const verified = await row({ verifiedAt: new Date() });
    expect(await claimOtpAttempt(prisma, { id: verified.id, maxAttempts: 3 })).toBeNull();
    const expired = await row({ expiresAt: new Date(Date.now() - 1000) });
    expect(await claimOtpAttempt(prisma, { id: expired.id, maxAttempts: 3 })).toBeNull();
    expect((await prisma.otpCode.findUnique({ where: { id: expired.id } }))!.attempts).toBe(0);
  });
});
