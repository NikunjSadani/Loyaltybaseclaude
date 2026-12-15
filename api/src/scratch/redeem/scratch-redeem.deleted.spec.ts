/**
 * Redeem × a redemption Gifsy deleted (soft delete, redemptions-admin, owner 2026-12-15): it never counts for the
 * once-only rule or the per-mobile cap, never shows in "My redemptions", is never replayed and gets no new link.
 */
import { ConflictException } from '@nestjs/common';
import { REDEEM_DELETED_MESSAGE, RESEND_DELETED_MESSAGE, ScratchRedeemService } from './scratch-redeem.service';

/** The text of a tagged $queryRaw call (its template strings + any nested Prisma.sql fragments). */
const sqlText = (call: unknown[]): string => {
  const part = (v: unknown): string => {
    if (Array.isArray(v)) return v.join('?');
    if (v && typeof v === 'object') {
      const o = v as { sql?: unknown; strings?: unknown };
      if (typeof o.sql === 'string') return o.sql;
      if (Array.isArray(o.strings)) return o.strings.join('?');
    }
    return '';
  };
  return call.map(part).join(' ');
};

function svcWith(prisma: Record<string, unknown>) {
  return new ScratchRedeemService(prisma as never, {} as never, {} as never, {} as never) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
}

describe('ScratchRedeemService — deleted redemptions', () => {
  it('once-only check: the ONE redemption row of the EXISTS skips deleted rows (covers the outlet, same-shop group and ID twins)', async () => {
    const db = { $queryRaw: jest.fn(async () => [{ given: false }]) };
    const svc = svcWith({});
    await svc.onceAlreadyGiven(db, 'T1', 'c1', { outletId: 'o1', idTwin: { nameKey: 'ravi', beatKey: null } });
    await svc.onceAlreadyGiven(db, 'T1', 'c1', { nameBeat: { nameKey: 'ravi', beatKey: 'b1' } });
    for (const call of db.$queryRaw.mock.calls) {
      const sql = sqlText(call as unknown[]);
      expect(sql.match(/FROM scratch_redemptions r/g)).toHaveLength(1);
      expect(sql).toMatch(/r\."deletedAt" IS NULL/);
    }
  });

  it('per-mobile cap: deleted redemptions are not counted', async () => {
    const groupBy = jest.fn(async () => []);
    await svcWith({}).mobileIssued({ scratchRedemption: { groupBy } }, 'T1', 'c1', '9800000001');
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'T1', campaignId: 'c1', outletMobile: '9800000001', deletedAt: null } }));
  });

  it('"My redemptions": deleted ones are not listed', async () => {
    const findMany = jest.fn(async () => []);
    const prisma = {
      scratchCampaign: { findFirst: jest.fn(async () => ({ id: 'c1' })) },
      salesUser: { findFirst: jest.fn(async () => ({ id: 'su1', isActive: true, hierarchyLevel: { code: 'ISR', name: 'ISR' } })) },
      scratchRedemption: { findMany },
      client: { findUnique: jest.fn(async () => ({ features: {} })) },
    };
    await svcWith(prisma).mine({ sub: 'u1', role: 'SALES_ISR', clientId: 'T1' }, 'c1', {});
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ redeemedBySalesUserId: 'su1', deletedAt: null }) }));
  });

  it('the same form key of a deleted redemption is never replayed', async () => {
    const e = await svcWith({})
      .replayChecked({ deletedAt: new Date(), outlet: { outletCodeKey: 'K' }, outletMobile: 'm', casesAfter: 10, otpCodeId: 'o' }, { outletCodeKey: 'K', mobile: 'm', casesCents: 1000, otpRef: 'o' })
      .catch((x: Error) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe(REDEEM_DELETED_MESSAGE);
  });

  it('Resend / Gifsy link: refused for a deleted redemption, nothing rotated', async () => {
    const update = jest.fn();
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: 'r1' }]),
      scratchRedemption: {
        findFirst: jest.fn(async () => ({ id: 'r1', campaignId: 'c1', outletMobile: 'm', outletProgress: 'OPENED', redeemedBySalesUserId: 'su1', ref: 'SC-1', linkSendCount: 1, deletedAt: new Date() })),
        update,
      },
    };
    const prisma = { $transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)) };
    const e = await svcWith(prisma)
      .rotate({ sub: 'g', role: 'GIFSY_ADMIN', clientId: 'T1', assumed: true }, 'r1', [], 'ROTATE')
      .catch((x: Error) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe(RESEND_DELETED_MESSAGE);
    expect(update).not.toHaveBeenCalled();
  });
});
