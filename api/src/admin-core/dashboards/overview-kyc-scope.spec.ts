// Overview approved-KYC scope helpers (owner 2026-12-09).
// Run: npx jest src/admin-core/dashboards/overview-kyc-scope.spec.ts
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  kycNotCountedWords,
  loadApprovedOutletCodes,
  loadApprovedPartnerIds,
  parseKycScope,
} from './overview-kyc-scope';

const sub = (partnerId: string, status: string, t: number, id = `${partnerId}-${t}`) => ({
  partnerId, status, createdAt: new Date(t), updatedAt: new Date(t), id,
});

describe('overview-kyc-scope', () => {
  it('kycNotCountedWords: null for 0, singular / plural, Indian grouping', () => {
    expect(kycNotCountedWords(0)).toBeNull();
    expect(kycNotCountedWords(1)).toBe('1 outlet with KYC not yet approved is not counted');
    expect(kycNotCountedWords(1290)).toBe('1,290 outlets with KYC not yet approved are not counted');
  });

  it('parseKycScope: absent / blank → default; APPROVED / ALL any case; anything else → 400', () => {
    expect(parseKycScope(undefined, 'ALL')).toBe('ALL');
    expect(parseKycScope('  ', 'APPROVED')).toBe('APPROVED');
    expect(parseKycScope('approved', 'ALL')).toBe('APPROVED');
    expect(parseKycScope('All', 'APPROVED')).toBe('ALL');
    expect(() => parseKycScope('PENDING', 'ALL')).toThrow(BadRequestException);
    expect(() => parseKycScope(['APPROVED'], 'ALL')).toThrow(BadRequestException);
  });

  it('loadApprovedPartnerIds = isPartnerPayable over the LATEST submission (re-KYC, inactive, removed, none → out)', async () => {
    const prisma = {
      channelPartner: {
        findMany: jest.fn(async () => [
          { id: 'ok', isActive: true, deletedAt: null },
          { id: 'rekyc', isActive: true, deletedAt: null },
          { id: 'inactive', isActive: false, deletedAt: null },
          { id: 'removed', isActive: true, deletedAt: new Date() },
          { id: 'none', isActive: true, deletedAt: null },
          { id: 'reapproved', isActive: true, deletedAt: null },
        ]),
      },
      kycSubmission: {
        findMany: jest.fn(async () => [
          sub('ok', 'APPROVED', 1),
          sub('rekyc', 'APPROVED', 1),
          sub('rekyc', 'RE_KYC_REQUIRED', 2),
          sub('inactive', 'APPROVED', 1),
          sub('removed', 'APPROVED', 1),
          sub('reapproved', 'REJECTED', 1),
          sub('reapproved', 'APPROVED', 2),
        ]),
      },
    };
    const ids = await loadApprovedPartnerIds(prisma as unknown as PrismaService, 'bajaj');
    expect([...ids].sort()).toEqual(['ok', 'reapproved']);
    expect(prisma.channelPartner.findMany.mock.calls[0]).toEqual([{ where: { clientId: 'bajaj' }, select: { id: true, isActive: true, deletedAt: true } }]);
    expect((prisma.kycSubmission.findMany.mock.calls[0] as unknown as [{ where: unknown }])[0].where).toEqual({
      partnerId: { not: null },
      partner: { clientId: 'bajaj' },
    });
  });

  it('loadApprovedOutletCodes: the engine gate per outlet — no owner / another client’s owner are never approved; no read for no outlets', async () => {
    const prisma = {
      kycSubmission: {
        findMany: jest.fn(async () => [sub('p1', 'APPROVED', 1), sub('p2', 'PENDING_GIFSY', 1)]),
      },
    };
    const partner = { clientId: 'bajaj', isActive: true, deletedAt: null };
    const codes = await loadApprovedOutletCodes(prisma as unknown as PrismaService, 'bajaj', [
      { outletCode: 'A', partnerId: 'p1', partner },
      { outletCode: 'B', partnerId: 'p2', partner },
      { outletCode: 'C', partnerId: null, partner: null },
      { outletCode: 'D', partnerId: 'p9', partner: { ...partner, clientId: 'deoleo' } },
    ]);
    expect([...codes]).toEqual(['A']);
    expect(await loadApprovedOutletCodes({ kycSubmission: { findMany: jest.fn() } } as unknown as PrismaService, 'bajaj', [])).toEqual(new Set());
  });
});
