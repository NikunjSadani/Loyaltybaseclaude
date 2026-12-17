/**
 * WP-W6 — ScratchPublicService (design §5.3, §8.1–8.4, M6, D1′, D14, D15, OQ-7, module switch-off).
 * Token = sole authority; tenant derived from the token AND checked against the request host; the GET never writes
 * and never returns an unrevealed amount; reveal is SKIP LOCKED + one retry + idempotent; every write is blocked when
 * the campaign is off / ended or the tenant's scratchCards flag is off.
 */
import { Prisma } from '@prisma/client';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { ScratchPublicService, PUBLIC_UPI_ATTEMPT_LIMIT } from './scratch-public.service';
import { hashLinkToken, mintLinkToken } from './link-token';
import { SCRATCH_PUBLIC_LIMITS, ScratchPublicLimiter, trustedClientIp } from './scratch-public-limits';

/* eslint-disable @typescript-eslint/no-explicit-any */

const TOKEN = mintLinkToken().token;
const HOST = 'pladisindia';
const DAY = 24 * 3600 * 1000;

function campaign(over: Record<string, unknown> = {}) {
  return {
    name: 'Diwali Bonanza',
    redemptionOn: true,
    startsAt: new Date(Date.now() - 5 * DAY),
    endsAt: new Date(Date.now() + 5 * DAY),
    settings: {
      gradient: { from: '#F8BBD0', to: '#D1C4E9' },
      productLabel: 'Pladis Biscuits',
      termsUrl: 'https://example.com/terms',
      payoutPromiseText: 'Paid to your UPI within 15 days of approval.',
      whatsapp: { amountRevealed: { templateName: 'sc_amount', bodyVars: ['totalAmount'] } },
    },
    ...over,
  };
}

/** Cards: slot 1 revealed ₹50, slot 2 + 3 unrevealed with DISTINCTIVE amounts we can grep for leaks. */
function cards() {
  return [
    { slot: 1, revealedAt: new Date(), amountPaise: 5000n },
    { slot: 2, revealedAt: null, amountPaise: 777700n },
    { slot: 3, revealedAt: null, amountPaise: 888800n },
  ];
}

function redemption(over: Record<string, unknown> = {}) {
  return {
    id: 'red1',
    clientId: HOST,
    campaignId: 'camp1',
    ref: 'SC-DIW-000001',
    outletMobile: '9876543210',
    casesBefore: new Prisma.Decimal(0),
    casesAfter: new Prisma.Decimal('14.9'),
    cardCount: 3,
    totalAmountPaise: 1671500n,
    outletProgress: 'SCRATCHING',
    firstOpenedAt: new Date(),
    upiIdSnapshot: 'shop@ybl',
    publicAttempts: 0,
    scratchCompletedAt: null,
    campaign: campaign(),
    outlet: { id: 'out1', outletCode: '123456', name: 'Sharma Stores', upiId: 'shop@ybl', upiKey: 'shop@ybl' },
    club: { name: 'Gold' },
    cards: cards(),
    ...over,
  };
}

function makePrisma(opts: { red?: any; features?: unknown; clientStatus?: string; replaced?: boolean } = {}) {
  const red = opts.red === undefined ? redemption() : opts.red;
  const p: any = {
    scratchRedemption: {
      // By link hash (resolve) or by id (the UPI write re-reads the row under its lock — Gifsy edit / delete).
      findUnique: jest.fn(async ({ where }: any) =>
        red && (where.linkTokenHash === hashLinkToken(TOKEN) || (where.id && where.id === red.id))
          ? where.id
            ? { outletId: red.outlet?.id, deletedAt: red.deletedAt ?? null, linkTokenHash: red.linkTokenHash ?? hashLinkToken(TOKEN) }
            : red
          : null,
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn(async () => ({})),
    },
    scratchOutlet: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUnique: jest.fn(async () => red?.outlet ?? null),
    },
    scratchCard: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => (red?.cards ?? []).filter((c: any) => c.revealedAt)),
      count: jest.fn(async () => (red?.cards ?? []).filter((c: any) => !c.revealedAt).length),
    },
    scratchMessage: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: 'm2', ...data })),
    },
    scratchLinkToken: {
      findUnique: jest.fn(async () => (opts.replaced ? { clientId: HOST } : null)),
    },
    client: {
      findUnique: jest.fn(async () => ({
        features: opts.features === undefined ? { scratchCards: true } : opts.features,
        status: opts.clientStatus ?? 'ACTIVE',
      })),
    },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(async () => 0),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  return p;
}

function svc(p: any) {
  const s = new ScratchPublicService(p);
  s.retryDelayMs = 0;
  return s;
}

const sqlOf = (call: any[]) => (call[0] as TemplateStringsArray).join('?');

function expectNoWrites(p: any) {
  expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled();
  expect(p.scratchRedemption.update).not.toHaveBeenCalled();
  expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
  expect(p.scratchMessage.create).not.toHaveBeenCalled();
  expect(p.auditLog.create).not.toHaveBeenCalled();
  expect(p.$executeRaw).not.toHaveBeenCalled();
  expect(p.$queryRaw).not.toHaveBeenCalled();
}

async function stateOf(promise: Promise<unknown>): Promise<{ status: number; state?: string }> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof HttpException) {
      const body = e.getResponse() as any;
      return { status: e.getStatus(), state: body?.details?.state };
    }
    throw e;
  }
  throw new Error('expected a refusal');
}

describe('ScratchPublicService — GET (read-only, M6)', () => {
  it('a well-formed but unknown token ⇒ 404 INVALID', async () => {
    const p = makePrisma({ red: null });
    expect(await stateOf(svc(p).view(TOKEN, HOST))).toEqual({ status: 404, state: 'INVALID' });
  });

  it('a malformed token ⇒ 404 INVALID with NO database lookup', async () => {
    const p = makePrisma();
    expect(await stateOf(svc(p).view('not-a-token', HOST))).toEqual({ status: 404, state: 'INVALID' });
    expect(p.scratchRedemption.findUnique).not.toHaveBeenCalled();
  });

  it('a rotated token (OQ-7) ⇒ REPLACED, distinct from INVALID', async () => {
    const p = makePrisma({ red: null, replaced: true });
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v.state).toBe('REPLACED');
    // Audit 2026-11-30: an INDEXED unique lookup on the link-token history — never a JSON scan of the messages.
    expect(p.scratchLinkToken.findUnique.mock.calls[0][0]).toEqual({ where: { hash: hashLinkToken(TOKEN) }, select: { clientId: true, revokedAt: true } });
    expect(p.scratchMessage.findFirst).not.toHaveBeenCalled();
  });

  it('a rotated token of ANOTHER tenant on this host ⇒ INVALID (no cross-tenant hint)', async () => {
    const p = makePrisma({ red: null, replaced: true });
    p.scratchLinkToken.findUnique.mockResolvedValue({ clientId: 'bajaj' });
    expect(await stateOf(svc(p).view(TOKEN, HOST))).toEqual({ status: 404, state: 'INVALID' });
  });

  it('host ≠ the token tenant ⇒ INVALID; a missing host ⇒ INVALID (fails closed)', async () => {
    expect(await stateOf(svc(makePrisma()).view(TOKEN, 'bajaj'))).toEqual({ status: 404, state: 'INVALID' });
    expect(await stateOf(svc(makePrisma()).view(TOKEN, ''))).toEqual({ status: 404, state: 'INVALID' });
    expect(await stateOf(svc(makePrisma()).view(TOKEN, undefined))).toEqual({ status: 404, state: 'INVALID' });
  });

  it('host comparison ignores case/whitespace', async () => {
    const v: any = await svc(makePrisma()).view(TOKEN, ' PladisIndia ');
    expect(v.state).toBe('OK');
  });

  it('payout summary: PAID revealed cards only (amount, count, latest IST day) — never approval / rejection (owner 2026-12-04)', async () => {
    const day = (d: string) => new Date(`${d}T00:00:00+05:30`); // paidAt = start of an IST day
    const p = makePrisma({
      red: redemption({
        cards: [
          { slot: 1, revealedAt: new Date(), amountPaise: 5000n, payoutStatus: 'PAID', paidAt: day('2026-12-01') },
          { slot: 2, revealedAt: new Date(), amountPaise: 10000n, payoutStatus: 'PAID', paidAt: day('2026-12-03') },
          { slot: 3, revealedAt: new Date(), amountPaise: 2000n, payoutStatus: 'FAILED', paidAt: null },
          { slot: 4, revealedAt: null, amountPaise: 9900n, payoutStatus: 'NONE', paidAt: null },
        ],
      }),
    });
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v.payout).toEqual({ paidCards: 2, paidPaise: 15000, lastPaidOn: '2026-12-03' });
    expect(JSON.stringify(v)).not.toMatch(/REJECTED|APPROVED|approvalStatus/);
    const none: any = await svc(makePrisma({ red: redemption({ cards: [{ slot: 1, revealedAt: new Date(), amountPaise: 5000n, payoutStatus: 'NONE', paidAt: null }] }) })).view(TOKEN, HOST);
    expect(none.payout).toEqual({ paidCards: 0, paidPaise: 0, lastPaidOn: null });
  });

  it.each([
    ['tenant flag off', { features: { scratchCards: false } }, 'MODULE_OFF'],
    ['tenant flag absent', { features: {} }, 'MODULE_OFF'],
    ['client inactive', { clientStatus: 'INACTIVE' }, 'MODULE_OFF'],
    ['campaign switched off', { red: redemption({ campaign: campaign({ redemptionOn: false }) }) }, 'SWITCHED_OFF'],
    ['campaign ended', { red: redemption({ campaign: campaign({ endsAt: new Date(Date.now() - DAY) }) }) }, 'ENDED'],
  ])('%s ⇒ CLOSED with a reason and an honest message, no amounts', async (_l, opts, reason) => {
    const p = makePrisma(opts as any);
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v.state).toBe('CLOSED');
    expect(v.reason).toBe(reason);
    expect(v.message).toEqual(expect.any(String));
    expect(JSON.stringify(v)).not.toMatch(/amount/i);
    expectNoWrites(p);
  });

  it('live ⇒ OK view carrying ONLY revealed amounts (never-leak) and performing NO write', async () => {
    const p = makePrisma();
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v).toMatchObject({
      state: 'OK',
      clientSlug: HOST,
      campaign: {
        name: 'Diwali Bonanza',
        productLabel: 'Pladis Biscuits',
        gradient: { from: '#F8BBD0', to: '#D1C4E9' },
        termsUrl: 'https://example.com/terms',
        live: true,
      },
      ref: 'SC-DIW-000001',
      outletCode: '123456',
      outletName: 'Sharma Stores',
      maskedMobile: '******3210',
      club: 'Gold',
      cardCount: 3,
      gridSize: 6,
      progress: 'SCRATCHING',
      casesBought: '14.9',
      // The campaign measure (scratch/measure.ts): no `measure` in settings ⇒ CASES.
      measure: 'CASES',
      upi: { present: true, maskedUpi: 'sh**@ybl', locked: true },
      revealed: [{ slot: 1, amountPaise: 5000 }],
    });
    const json = JSON.stringify(v);
    expect(json).not.toContain('7777');
    expect(json).not.toContain('8888');
    expect(json).not.toContain('16715'); // the redemption total (liability) is never sent
    expect(json).not.toContain('9876543210');
    expect(json).not.toContain('shop@ybl');
    expect(json).not.toContain(hashLinkToken(TOKEN));
    expectNoWrites(p);
  });

  it('a campaign without a gradient gets the default pink → lavender (D23)', async () => {
    const p = makePrisma({ red: redemption({ campaign: campaign({ settings: {} }) }) });
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v.campaign.gradient).toEqual({ from: '#F8BBD0', to: '#D1C4E9' });
    expect(v.campaign.productLabel).toBeNull();
  });

  it('upi.locked reflects the OUTLET (earlier redemption), present reflects THIS link', async () => {
    const p = makePrisma({ red: redemption({ upiIdSnapshot: null, outletProgress: 'OPENED', cards: [] }) });
    const v: any = await svc(p).view(TOKEN, HOST);
    expect(v.upi).toEqual({ present: false, maskedUpi: 'sh**@ybl', locked: true });
  });
});

describe('ScratchPublicService — POST /opened', () => {
  it('sets firstOpenedAt once and LINK_SENT → OPENED, both conditional', async () => {
    const p = makePrisma({ red: redemption({ outletProgress: 'LINK_SENT', firstOpenedAt: null, upiIdSnapshot: null }) });
    await svc(p).opened(TOKEN, HOST);
    const calls = p.scratchRedemption.updateMany.mock.calls.map((c: any) => c[0]);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ where: { id: 'red1', firstOpenedAt: null, deletedAt: null }, data: { firstOpenedAt: expect.any(Date) } }),
        expect.objectContaining({ where: { id: 'red1', outletProgress: 'LINK_SENT', deletedAt: null }, data: { outletProgress: 'OPENED' } }),
      ]),
    );
  });

  it('closed campaign / module off ⇒ 403 CLOSED and no write', async () => {
    const p = makePrisma({ features: { scratchCards: false } });
    expect(await stateOf(svc(p).opened(TOKEN, HOST))).toEqual({ status: 403, state: 'CLOSED' });
    expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled();
  });

  it('rotated token ⇒ 410 REPLACED', async () => {
    const p = makePrisma({ red: null, replaced: true });
    expect(await stateOf(svc(p).opened(TOKEN, HOST))).toEqual({ status: 410, state: 'REPLACED' });
  });
});

const KEY_R = 'reveal-key-stale-0001';

describe('ScratchPublicService — a link Gifsy stopped (redemption deleted / mobile changed, owner 2026-12-15)', () => {
  it('a DELETED redemption: GET ⇒ NO_LONGER_VALID ("This link is no longer valid."); every write ⇒ 410 NO_LONGER_VALID, nothing written', async () => {
    const p = makePrisma({ red: redemption({ deletedAt: new Date() }) });
    await expect(svc(p).view(TOKEN, HOST)).resolves.toEqual({ state: 'NO_LONGER_VALID', message: 'This link is no longer valid.' });
    expect(await stateOf(svc(p).opened(TOKEN, HOST))).toEqual({ status: 410, state: 'NO_LONGER_VALID' });
    expect(await stateOf(svc(p).reveal(TOKEN, HOST))).toEqual({ status: 410, state: 'NO_LONGER_VALID' });
    expect(await stateOf(svc(p).captureUpi(TOKEN, HOST, { upiId: 'a@ybl', method: 'MANUAL', acceptTerms: true, acceptConsent: true }))).toEqual({
      status: 410,
      state: 'NO_LONGER_VALID',
    });
    expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled();
    expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
  });

  it('an older link revoked by Gifsy (revokedAt) ⇒ NO_LONGER_VALID, not "replaced"; on another tenant host ⇒ INVALID', async () => {
    const p = makePrisma({ red: null });
    p.scratchLinkToken.findUnique.mockResolvedValue({ clientId: HOST, revokedAt: new Date() });
    await expect(svc(p).view(TOKEN, HOST)).resolves.toEqual({ state: 'NO_LONGER_VALID', message: 'This link is no longer valid.' });
    p.scratchLinkToken.findUnique.mockResolvedValue({ clientId: 'other-tenant', revokedAt: new Date() });
    expect(await stateOf(svc(p).view(TOKEN, HOST))).toEqual({ status: 404, state: 'INVALID' });
  });

  it('UPI: a delete that committed after the link was read wins — the UPI is never saved on the deleted redemption', async () => {
    const red = redemption({ upiIdSnapshot: null, outlet: { id: 'out1', outletCode: '123456', name: 'S', upiId: null, upiKey: null }, outletProgress: 'OPENED' });
    const p = makePrisma({ red });
    p.scratchRedemption.findUnique.mockImplementation(async ({ where }: any) => (where.id ? { outletId: 'out1', deletedAt: new Date() } : red));
    expect(await stateOf(svc(p).captureUpi(TOKEN, HOST, { upiId: 'new@ybl', method: 'MANUAL', acceptTerms: true, acceptConsent: true }))).toEqual({
      status: 410,
      state: 'NO_LONGER_VALID',
    });
    expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
  });

  it('a Gifsy mobile edit / resend that rotated the link AFTER it was read wins — under the row lock, UPI capture and reveal re-check the link', async () => {
    const upiBody = { upiId: 'new@ybl', method: 'MANUAL' as const, acceptTerms: true, acceptConsent: true };
    const fresh = () => redemption({ upiIdSnapshot: null, outlet: { id: 'out1', outletCode: '123456', name: 'S', upiId: null, upiKey: null }, outletProgress: 'OPENED' });
    for (const [revokedAt, state] of [[new Date(), 'NO_LONGER_VALID'], [null, 'REPLACED']] as const) {
      // Capture: resolved on the old link; under the lock the redemption now carries ANOTHER link hash.
      const red = fresh();
      const p = makePrisma({ red });
      p.scratchRedemption.findUnique.mockImplementation(async ({ where }: any) => (where.id ? { outletId: 'out1', deletedAt: null, linkTokenHash: 'a-newer-link' } : red));
      p.scratchLinkToken.findUnique.mockResolvedValue({ clientId: HOST, revokedAt });
      expect(await stateOf(svc(p).captureUpi(TOKEN, HOST, upiBody))).toEqual({ status: 410, state });
      expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
      expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled();
      // Reveal (with and without a key): nothing claimed.
      const q = makePrisma();
      const r0 = redemption();
      q.scratchRedemption.findUnique.mockImplementation(async ({ where }: any) => (where.id ? { outletId: 'out1', deletedAt: null, linkTokenHash: 'a-newer-link' } : r0));
      q.scratchLinkToken.findUnique.mockResolvedValue({ clientId: HOST, revokedAt });
      expect(await stateOf(svc(q).reveal(TOKEN, HOST, null, KEY_R))).toEqual({ status: 410, state });
      expect(await stateOf(svc(q).reveal(TOKEN, HOST))).toEqual({ status: 410, state });
      expect(q.$queryRaw).not.toHaveBeenCalled();
    }
  });
});

describe('ScratchPublicService — POST /upi', () => {
  const fresh = () =>
    redemption({
      outletProgress: 'OPENED',
      upiIdSnapshot: null,
      outlet: { id: 'out1', outletCode: '123456', name: 'Sharma Stores', upiId: null, upiKey: null },
      cards: [],
    });
  const body = (over: Record<string, unknown> = {}) => ({
    upiId: 'Shop.Owner@YBL',
    method: 'MANUAL' as const,
    acceptTerms: true,
    acceptConsent: true,
    ...over,
  });

  it('captures with a CONDITIONAL outlet update (upiKey IS NULL) + snapshot + progress + audit', async () => {
    const p = makePrisma({ red: fresh() });
    const out: any = await svc(p).captureUpi(TOKEN, HOST, body());
    expect(p.scratchOutlet.updateMany).toHaveBeenCalledWith({
      where: { id: 'out1', upiKey: null },
      data: expect.objectContaining({
        upiId: 'Shop.Owner@YBL',
        upiKey: 'shop.owner@ybl',
        upiCaptureMethod: 'MANUAL',
        upiCapturedAt: expect.any(Date),
      }),
    });
    expect(p.scratchRedemption.updateMany).toHaveBeenCalledWith({
      where: { id: 'red1', upiIdSnapshot: null },
      data: expect.objectContaining({ upiIdSnapshot: 'Shop.Owner@YBL', upiCapturedAt: expect.any(Date) }),
    });
    expect(p.scratchRedemption.updateMany).toHaveBeenCalledWith({
      where: { id: 'red1', outletProgress: { in: ['LINK_SENT', 'OPENED'] } },
      data: { outletProgress: 'UPI_CAPTURED' },
    });
    expect(p.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: null,
        entityType: 'ScratchRedemption',
        entityId: 'red1',
        metadata: expect.objectContaining({ source: 'outlet-link', redemptionId: 'red1' }),
      }),
    });
    expect(out.upi).toEqual({ present: true, maskedUpi: 'Sh******er@YBL', locked: true });
  });

  it('an invalid UPI ⇒ 400 with a clear message AND the per-token counter is incremented', async () => {
    const p = makePrisma({ red: fresh() });
    await expect(svc(p).captureUpi(TOKEN, HOST, body({ upiId: 'not a upi' }))).rejects.toThrow(/valid UPI ID/);
    expect(p.scratchRedemption.update).toHaveBeenCalledWith({
      where: { id: 'red1' },
      data: { publicAttempts: { increment: 1 } },
    });
    expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
  });

  it('terms / consent not accepted ⇒ 400 (counted)', async () => {
    const p = makePrisma({ red: fresh() });
    await expect(svc(p).captureUpi(TOKEN, HOST, body({ acceptTerms: false }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc(p).captureUpi(TOKEN, HOST, body({ acceptConsent: false }))).rejects.toBeInstanceOf(BadRequestException);
    expect(p.scratchRedemption.update).toHaveBeenCalledTimes(2);
  });

  it(`≥ ${PUBLIC_UPI_ATTEMPT_LIMIT} failed attempts ⇒ 429 for that token, nothing written`, async () => {
    const p = makePrisma({ red: { ...fresh(), publicAttempts: PUBLIC_UPI_ATTEMPT_LIMIT } });
    const r = await stateOf(svc(p).captureUpi(TOKEN, HOST, body()));
    expect(r.status).toBe(429);
    expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
  });

  it('UPI already used by another outlet in the campaign (P2002) ⇒ 409 with an honest message (counted)', async () => {
    const p = makePrisma({ red: fresh() });
    p.scratchOutlet.updateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(svc(p).captureUpi(TOKEN, HOST, body())).rejects.toThrow(/another outlet/);
    expect(p.scratchRedemption.update).toHaveBeenCalledWith({ where: { id: 'red1' }, data: { publicAttempts: { increment: 1 } } });
  });

  it('two tabs race: the conditional update lost to a DIFFERENT UPI ⇒ 409, never overwritten', async () => {
    const p = makePrisma({ red: fresh() });
    p.scratchOutlet.updateMany.mockResolvedValue({ count: 0 });
    p.scratchOutlet.findUnique.mockResolvedValue({ id: 'out1', upiId: 'other@ybl', upiKey: 'other@ybl' });
    await expect(svc(p).captureUpi(TOKEN, HOST, body())).rejects.toBeInstanceOf(ConflictException);
  });

  it('two tabs race with the SAME UPI ⇒ success (idempotent)', async () => {
    const p = makePrisma({ red: fresh() });
    p.scratchOutlet.updateMany.mockResolvedValue({ count: 0 });
    p.scratchOutlet.findUnique.mockResolvedValue({ id: 'out1', upiId: 'shop.owner@ybl', upiKey: 'shop.owner@ybl' });
    await expect(svc(p).captureUpi(TOKEN, HOST, body())).resolves.toBeDefined();
  });

  it('outlet UPI locked from an earlier redemption: omitted ⇒ confirms the saved one; different ⇒ 409', async () => {
    const locked = () =>
      redemption({ upiIdSnapshot: null, outletProgress: 'OPENED', cards: [] }); // outlet.upiKey = shop@ybl
    const p1 = makePrisma({ red: locked() });
    await svc(p1).captureUpi(TOKEN, HOST, { method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    expect(p1.scratchOutlet.updateMany).not.toHaveBeenCalled();
    expect(p1.scratchRedemption.updateMany).toHaveBeenCalledWith({
      where: { id: 'red1', upiIdSnapshot: null },
      data: expect.objectContaining({ upiIdSnapshot: 'shop@ybl' }),
    });
    const p2 = makePrisma({ red: locked() });
    await expect(svc(p2).captureUpi(TOKEN, HOST, body({ upiId: 'new@ybl' }))).rejects.toThrow(/already saved/);
  });

  it('UPI missing on a fresh outlet ⇒ 400', async () => {
    const p = makePrisma({ red: fresh() });
    await expect(
      svc(p).captureUpi(TOKEN, HOST, { method: 'QR', acceptTerms: true, acceptConsent: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('campaign ended ⇒ 403 CLOSED, nothing written, nothing counted', async () => {
    const p = makePrisma({ red: { ...fresh(), campaign: campaign({ endsAt: new Date(Date.now() - DAY) }) } });
    expect(await stateOf(svc(p).captureUpi(TOKEN, HOST, body()))).toEqual({ status: 403, state: 'CLOSED' });
    expect(p.scratchOutlet.updateMany).not.toHaveBeenCalled();
    expect(p.scratchRedemption.update).not.toHaveBeenCalled();
  });

  it('host mismatch ⇒ 404 INVALID', async () => {
    const p = makePrisma({ red: fresh() });
    expect(await stateOf(svc(p).captureUpi(TOKEN, 'bajaj', body()))).toEqual({ status: 404, state: 'INVALID' });
  });
});

describe('ScratchPublicService — POST /reveal', () => {
  it('claims the next slot with FOR UPDATE SKIP LOCKED and returns ONLY that card value + revealed list', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    p.scratchCard.findMany.mockResolvedValue([
      { slot: 1, amountPaise: 5000n },
      { slot: 2, amountPaise: 777700n },
    ]);
    const out: any = await svc(p).reveal(TOKEN, HOST);
    const sql = sqlOf(p.$queryRaw.mock.calls[0]);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/"revealedAt" IS NULL/);
    expect(sql).toMatch(/ORDER BY "slot"/);
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
    expect(out.revealed).toEqual([
      { slot: 1, amountPaise: 5000 },
      { slot: 2, amountPaise: 777700 },
    ]);
    expect(JSON.stringify(out)).not.toContain('8888'); // slot 3 still hidden
    expect(p.scratchCard.findMany.mock.calls[0][0].where).toEqual({ redemptionId: 'red1', revealedAt: { not: null } });
  });

  it('0 rows while unrevealed cards remain (another tap holds the lock) ⇒ ONE retry, then the current list — never a 500', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValue([]);
    p.scratchCard.count.mockResolvedValue(2);
    const out: any = await svc(p).reveal(TOKEN, HOST);
    expect(p.$queryRaw).toHaveBeenCalledTimes(2);
    expect(out.card).toBeNull();
    expect(out.revealed).toEqual([{ slot: 1, amountPaise: 5000 }]);
  });

  it('retry succeeds ⇒ returns that card', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    p.scratchCard.count.mockResolvedValue(2);
    const out: any = await svc(p).reveal(TOKEN, HOST);
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
  });

  it('nothing left ⇒ idempotent full list, no retry, no second completion message', async () => {
    const all = cards().map((c) => ({ ...c, revealedAt: new Date() }));
    const p = makePrisma({ red: redemption({ cards: all, outletProgress: 'SCRATCHED', scratchCompletedAt: new Date() }) });
    p.scratchCard.findMany.mockResolvedValue(all.map((c) => ({ slot: c.slot, amountPaise: c.amountPaise })));
    p.scratchCard.count.mockResolvedValue(0);
    p.$executeRaw.mockResolvedValue(0);
    const out: any = await svc(p).reveal(TOKEN, HOST);
    expect(p.$queryRaw).toHaveBeenCalledTimes(1);
    expect(out.card).toBeNull();
    expect(out.done).toBe(true);
    expect(out.totalPaise).toBe(5000 + 777700 + 888800);
    expect(p.scratchMessage.create).not.toHaveBeenCalled();
  });

  it('the last reveal marks SCRATCHED via a conditional update and queues ONE amount-revealed message + audit', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([{ slot: 3, amountPaise: 888800n }]);
    // the completion UPDATE wins (the link-check FOR SHARE lock is another $executeRaw)
    p.$executeRaw.mockImplementation(async (...a: any[]) => (/scratchCompletedAt/.test(sqlOf(a)) ? 1 : 0));
    const out: any = await svc(p).reveal(TOKEN, HOST);
    const sql = p.$executeRaw.mock.calls.map((c: any[]) => sqlOf(c)).find((q: string) => /scratchCompletedAt/.test(q)) ?? '';
    expect(sql).toMatch(/"scratchCompletedAt" IS NULL/);
    expect(sql).toMatch(/NOT EXISTS/);
    expect(p.scratchMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        clientId: HOST,
        campaignId: 'camp1',
        redemptionId: 'red1',
        kind: 'AMOUNT_REVEALED',
        channel: 'WHATSAPP',
        status: 'QUEUED',
        phoneMasked: '******3210',
        templateRef: 'sc_amount',
      }),
    });
    expect(JSON.stringify(p.scratchMessage.create.mock.calls[0][0].data)).not.toContain('9876543210');
    expect(p.auditLog.create).toHaveBeenCalled();
    expect(out.card).toEqual({ slot: 3, amountPaise: 888800 });
  });

  it('amount-revealed template missing ⇒ the outbox row is NOT_CONFIGURED with a reason (loud, not silent)', async () => {
    const p = makePrisma({ red: redemption({ campaign: campaign({ settings: {} }) }) });
    p.$queryRaw.mockResolvedValueOnce([{ slot: 3, amountPaise: 888800n }]);
    // the completion UPDATE wins (the link-check FOR SHARE lock is another $executeRaw)
    p.$executeRaw.mockImplementation(async (...a: any[]) => (/scratchCompletedAt/.test(sqlOf(a)) ? 1 : 0));
    await svc(p).reveal(TOKEN, HOST);
    expect(p.scratchMessage.create.mock.calls[0][0].data).toMatchObject({
      status: 'NOT_CONFIGURED',
      error: expect.stringMatching(/template/i),
    });
  });

  it('a non-final reveal moves UPI_CAPTURED → SCRATCHING (conditional)', async () => {
    const p = makePrisma({ red: redemption({ outletProgress: 'UPI_CAPTURED' }) });
    p.$queryRaw.mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    await svc(p).reveal(TOKEN, HOST);
    expect(p.scratchRedemption.updateMany).toHaveBeenCalledWith({
      where: { id: 'red1', outletProgress: 'UPI_CAPTURED', deletedAt: null },
      data: { outletProgress: 'SCRATCHING' },
    });
  });

  it('no UPI confirmed on this link ⇒ 409, nothing claimed', async () => {
    const p = makePrisma({ red: redemption({ upiIdSnapshot: null }) });
    await expect(svc(p).reveal(TOKEN, HOST)).rejects.toThrow(/UPI/);
    expect(p.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['module off', { features: { scratchCards: false } }],
    ['switched off', { red: redemption({ campaign: campaign({ redemptionOn: false }) }) }],
    ['ended', { red: redemption({ campaign: campaign({ endsAt: new Date(Date.now() - 1000) }) }) }],
  ])('%s ⇒ 403 CLOSED, no card claimed', async (_l, opts) => {
    const p = makePrisma(opts as any);
    expect(await stateOf(svc(p).reveal(TOKEN, HOST))).toEqual({ status: 403, state: 'CLOSED' });
    expect(p.$queryRaw).not.toHaveBeenCalled();
  });

  it('invalid / rotated tokens are refused', async () => {
    await expect(svc(makePrisma({ red: null })).reveal(TOKEN, HOST)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc(makePrisma({ red: null, replaced: true })).reveal(TOKEN, HOST)).rejects.toBeInstanceOf(GoneException);
  });

  it('CLOSED is a ForbiddenException carrying the reason', async () => {
    const p = makePrisma({ features: {} });
    await expect(svc(p).reveal(TOKEN, HOST)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ScratchPublicService — POST /reveal with a reveal key (lost-reply retry, 2026-12-04)', () => {
  const KEY = '3f2c9a1e-7b4d-4c1a-9e2f-0a1b2c3d4e5f';
  const uniqueViolation = () =>
    new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `23505`. Message: `duplicate key value violates unique constraint`', {
      code: 'P2010',
      clientVersion: 'test',
      meta: { code: '23505', message: 'duplicate key value violates unique constraint "scratch_cards_redemptionId_revealKey_key"' },
    });

  it('a new key ⇒ claims the next card and stores the key IN THE SAME UPDATE', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    const out: any = await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.scratchCard.findFirst).toHaveBeenCalledWith({
      where: { redemptionId: 'red1', revealKey: KEY, revealedAt: { not: null } },
      select: { slot: true, amountPaise: true },
    });
    const call = p.$queryRaw.mock.calls[0];
    expect(sqlOf(call)).toMatch(/SET "revealedAt" = NOW\(\), "revealKey" = \?/);
    expect(call.slice(1)).toContain(KEY);
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
  });

  it('the SAME key again (the first reply was lost) ⇒ that SAME card, NO new claim, no progress write', async () => {
    const p = makePrisma();
    p.scratchCard.findFirst.mockResolvedValue({ slot: 2, amountPaise: 777700n });
    p.scratchCard.findMany.mockResolvedValue([
      { slot: 1, amountPaise: 5000n },
      { slot: 2, amountPaise: 777700n },
    ]);
    const out: any = await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.$queryRaw).not.toHaveBeenCalled(); // slot 3 untouched
    expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled();
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
    expect(out.revealed).toEqual([
      { slot: 1, amountPaise: 5000 },
      { slot: 2, amountPaise: 777700 },
    ]);
    expect(JSON.stringify(out)).not.toContain('8888');
  });

  it('a DIFFERENT key ⇒ the next card (a new tap is a new reveal)', async () => {
    const p = makePrisma();
    p.scratchCard.findFirst.mockResolvedValue(null);
    p.$queryRaw.mockResolvedValueOnce([{ slot: 3, amountPaise: 888800n }]);
    const out: any = await svc(p).reveal(TOKEN, HOST, null, 'another-key-123456');
    expect(p.$queryRaw).toHaveBeenCalledTimes(1);
    expect(p.$queryRaw.mock.calls[0].slice(1)).toContain('another-key-123456');
    expect(out.card).toEqual({ slot: 3, amountPaise: 888800 });
  });

  it('no key ⇒ the old behaviour (no key lookup; the UPDATE stores NULL)', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    const out: any = await svc(p).reveal(TOKEN, HOST);
    expect(p.scratchCard.findFirst).not.toHaveBeenCalled();
    expect(p.$queryRaw.mock.calls[0].slice(1)).toContain(null);
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
  });

  it.each([['short'], ['has spaces in it'], ['x'.repeat(101)], ['semi;colon-key'], [''], ['ünïcode-key-1']])(
    'an invalid key %p ⇒ 400, nothing looked up or claimed',
    async (bad) => {
      const p = makePrisma();
      const r = await stateOf(svc(p).reveal(TOKEN, HOST, null, bad));
      expect(r.status).toBe(400);
      expect(p.scratchRedemption.findUnique).not.toHaveBeenCalled();
      expect(p.$queryRaw).not.toHaveBeenCalled();
    },
  );

  it('an invalid key still uses up the per-link reveal limit (the endpoint stays rate-limited)', async () => {
    const p = makePrisma();
    const s = svc(p);
    s.limiter = new ScratchPublicLimiter();
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.REVEAL_PER_TOKEN.limit; i++) await stateOf(s.reveal(TOKEN, HOST, null, 'bad key'));
    expect(await stateOf(s.reveal(TOKEN, HOST, null, KEY))).toEqual({ status: 429, state: 'RATE_LIMITED' });
  });

  it('a concurrent same-key request won first (unique violation on our UPDATE) ⇒ answer with ITS card, no error', async () => {
    const p = makePrisma();
    // lookups: before the claim, again under the same-key lock (both empty), then after the unique violation.
    p.scratchCard.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ slot: 2, amountPaise: 777700n });
    p.$queryRaw.mockRejectedValueOnce(uniqueViolation());
    const out: any = await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.$queryRaw).toHaveBeenCalledTimes(1);
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
    expect(p.scratchRedemption.updateMany).not.toHaveBeenCalled(); // the winner already moved the progress
  });

  it('a unique violation WITHOUT a key (or with no card behind the key) is rethrown — never swallowed', async () => {
    const p = makePrisma();
    p.$queryRaw.mockRejectedValueOnce(uniqueViolation());
    await expect(svc(p).reveal(TOKEN, HOST)).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    const q = makePrisma();
    q.$queryRaw.mockRejectedValueOnce(uniqueViolation());
    await expect(svc(q).reveal(TOKEN, HOST, null, KEY)).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });

  it('the row lock was held by our OWN first try (SKIP LOCKED skipped it) ⇒ the retry finds the key and returns that card', async () => {
    const p = makePrisma();
    // first try: lookup + lookup under the lock (empty), claim skipped; retry: the key is found ⇒ no second claim.
    p.scratchCard.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ slot: 2, amountPaise: 777700n });
    p.$queryRaw.mockResolvedValueOnce([]);
    p.scratchCard.count.mockResolvedValue(1);
    const out: any = await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.$queryRaw).toHaveBeenCalledTimes(1); // no second claim
    expect(out.card).toEqual({ slot: 2, amountPaise: 777700 });
  });
});

describe('ScratchPublicService — same-key reveals are serialised (real-PG race fix 2026-12-15)', () => {
  const KEY = 'reveal-key-race-0001';
  it('a keyed claim runs in ONE transaction: advisory lock on (redemption, key) → key looked up again → claim', async () => {
    const p = makePrisma();
    const order: string[] = [];
    p.$executeRaw.mockImplementation(async (...a: any[]) => {
      order.push(`lock:${sqlOf(a)}|${a.slice(1).join(',')}`);
      return 0;
    });
    p.scratchCard.findFirst.mockImplementation(async () => {
      order.push('lookup');
      return null;
    });
    p.$queryRaw.mockImplementationOnce(async () => {
      order.push('claim');
      return [{ slot: 1, amountPaise: 5000n }];
    });
    await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.$transaction).toHaveBeenCalled();
    expect(order[0]).toBe('lookup'); // fast path outside the lock
    expect(order[1]).toMatch(/^lock:.*pg_advisory_xact_lock/);
    expect(order[1]).toContain(`scratch:reveal-key:red1:${KEY}`);
    expect(order[2]).toMatch(/^lock:.*FOR SHARE/); // the redemption row: the link must still be THE link
    expect(order.slice(3, 5)).toEqual(['lookup', 'claim']); // looked up AGAIN under the lock, then claimed
  });

  it('a second same-key request that waited on the lock finds the first one\'s card — no claim of its own', async () => {
    const p = makePrisma();
    p.scratchCard.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ slot: 1, amountPaise: 5000n });
    const out: any = await svc(p).reveal(TOKEN, HOST, null, KEY);
    expect(p.$queryRaw).not.toHaveBeenCalled();
    expect(out.card).toEqual({ slot: 1, amountPaise: 5000 });
  });

  it('no key ⇒ not serialised (no transaction, no lock) — the old behaviour', async () => {
    const p = makePrisma();
    p.$queryRaw.mockResolvedValueOnce([{ slot: 2, amountPaise: 777700n }]);
    await svc(p).reveal(TOKEN, HOST);
    // (the completion check's own UPDATE still runs — but never the same-key advisory lock)
    expect(p.$executeRaw.mock.calls.map((c: any[]) => sqlOf(c)).join(' ')).not.toMatch(/pg_advisory_xact_lock/);
  });
});

describe('ScratchPublicService — scratch-scoped rate limits (audit 2026-11-30)', () => {
  const IP = '203.0.113.9';

  it('wrong-token lookups from one trusted IP are capped; the cap blocks BEFORE any DB lookup; other IPs unaffected', async () => {
    const p = makePrisma({ red: null });
    const s = svc(p);
    const L = SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP.limit;
    for (let i = 0; i < L; i++) expect(await stateOf(s.view(TOKEN, HOST, IP))).toEqual({ status: 404, state: 'INVALID' });
    const calls = p.scratchRedemption.findUnique.mock.calls.length;
    expect(await stateOf(s.view(TOKEN, HOST, IP))).toEqual({ status: 429, state: 'RATE_LIMITED' });
    expect(p.scratchRedemption.findUnique.mock.calls.length).toBe(calls);
    expect(await stateOf(s.view(TOKEN, HOST, '198.51.100.1'))).toEqual({ status: 404, state: 'INVALID' });
  });

  it('malformed tokens count as wrong lookups too (no DB hit either way)', async () => {
    const s = svc(makePrisma());
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP.limit; i++) await stateOf(s.view('junk', HOST, IP));
    expect(await stateOf(s.view(TOKEN, HOST, IP))).toEqual({ status: 429, state: 'RATE_LIMITED' });
  });

  it('with NO trusted IP the per-IP limit is inactive (never one shared bucket for every outlet)', async () => {
    const s = svc(makePrisma({ red: null }));
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP.limit + 5; i++) {
      expect(await stateOf(s.view(TOKEN, HOST, null))).toEqual({ status: 404, state: 'INVALID' });
    }
  });

  it('a REPLACED (old) link is not a wrong token — it never counts', async () => {
    const s = svc(makePrisma({ red: null, replaced: true }));
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.WRONG_TOKEN_PER_IP.limit + 2; i++) expect(((await s.view(TOKEN, HOST, IP)) as any).state).toBe('REPLACED');
  });

  it('/reveal is capped per link even without an IP; the cap answers 429 before any card is claimed', async () => {
    const p = makePrisma({ red: redemption({ cards: [{ slot: 1, revealedAt: new Date(), amountPaise: 5000n }] }) });
    const s = svc(p);
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.REVEAL_PER_TOKEN.limit; i++) await s.reveal(TOKEN, HOST);
    const q = p.$queryRaw.mock.calls.length;
    expect(await stateOf(s.reveal(TOKEN, HOST))).toEqual({ status: 429, state: 'RATE_LIMITED' });
    expect(p.$queryRaw.mock.calls.length).toBe(q);
  });

  it('/opened is capped per link', async () => {
    const p = makePrisma();
    const s = svc(p);
    for (let i = 0; i < SCRATCH_PUBLIC_LIMITS.OPENED_PER_TOKEN.limit; i++) await s.opened(TOKEN, HOST);
    const w = p.scratchRedemption.updateMany.mock.calls.length;
    expect(await stateOf(s.opened(TOKEN, HOST))).toEqual({ status: 429, state: 'RATE_LIMITED' });
    expect(p.scratchRedemption.updateMany.mock.calls.length).toBe(w);
  });

  it('total writes from one trusted IP are capped across links', async () => {
    const s = svc(makePrisma());
    (s as any).limiter = new ScratchPublicLimiter();
    const L = SCRATCH_PUBLIC_LIMITS.WRITES_PER_IP.limit;
    // Pre-load the IP window, then one more write is refused.
    for (let i = 0; i < L; i++) (s as any).limiter.take(`w:${IP}`, SCRATCH_PUBLIC_LIMITS.WRITES_PER_IP);
    expect(await stateOf(s.opened(TOKEN, HOST, IP))).toEqual({ status: 429, state: 'RATE_LIMITED' });
  });
});

describe('trustedClientIp — only an edge-stamped IP is trusted', () => {
  const env = { EDGE_SECRET: 's3cret' } as NodeJS.ProcessEnv;
  it('matching x-edge-secret + well-formed x-edge-client-ip ⇒ the IP', () => {
    expect(trustedClientIp({ 'x-edge-secret': 's3cret', 'x-edge-client-ip': '203.0.113.9' }, env)).toBe('203.0.113.9');
    expect(trustedClientIp({ 'x-edge-secret': 's3cret', 'x-edge-client-ip': '2001:db8::1' }, env)).toBe('2001:db8::1');
  });
  it('no secret configured / wrong / missing secret / junk IP ⇒ null (client headers never trusted)', () => {
    expect(trustedClientIp({ 'x-edge-secret': 's3cret', 'x-edge-client-ip': '203.0.113.9' }, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(trustedClientIp({ 'x-edge-secret': 'nope!!', 'x-edge-client-ip': '203.0.113.9' }, env)).toBeNull();
    expect(trustedClientIp({ 'x-edge-client-ip': '203.0.113.9' }, env)).toBeNull();
    expect(trustedClientIp({ 'x-edge-secret': 's3cret', 'x-edge-client-ip': '<script>' }, env)).toBeNull();
    expect(trustedClientIp({ 'x-edge-secret': 's3cret', 'x-forwarded-for': '203.0.113.9' }, env)).toBeNull();
  });
});

describe('outlet page — "Hide the tier from reps and outlets" (owner 2026-12-07)', () => {
  it('ON ⇒ no club name anywhere in the outlet view; OFF / absent ⇒ the club as today', async () => {
    const on: any = await svc(makePrisma({ features: { scratchCards: true, scratchHideTier: true } })).view(TOKEN, HOST);
    expect(on.state).toBe('OK');
    expect(on.club).toBeNull();
    expect(JSON.stringify(on)).not.toContain('Gold');
    const off: any = await svc(makePrisma({ features: { scratchCards: true } })).view(TOKEN, HOST);
    expect(off.club).toBe('Gold');
    const str: any = await svc(makePrisma({ features: { scratchCards: true, scratchHideTier: 'true' } })).view(TOKEN, HOST);
    expect(str.club).toBe('Gold'); // only a real boolean true switches it on
  });
});
