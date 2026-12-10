import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchApprovalsModule } from './scratch-approvals.module';
import { ScratchApprovalsService } from './scratch-approvals.service';
import { ScratchApprovalsController, ScratchCardDecisionController } from './scratch-approvals.controller';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchApproversController } from './scratch-approvers.controller';

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: NotificationsService, useValue: {} },
    { provide: Msg91Service, useValue: {} },
  ],
  exports: [PrismaService, NotificationsService, Msg91Service],
})
class FakeGlobals {}

const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as Record<string, object>)[name]) ?? [];
const guards = (cls: object): unknown[] => Reflect.getMetadata('__guards__', cls) ?? [];

describe('ScratchApprovalsModule (WP-B1)', () => {
  it('resolves its providers and controllers', async () => {
    const mod = await Test.createTestingModule({ imports: [FakeGlobals, ScratchApprovalsModule] }).compile();
    expect(mod.get(ScratchApprovalsService)).toBeInstanceOf(ScratchApprovalsService);
    expect(mod.get(ScratchApprovalsController)).toBeDefined();
    expect(mod.get(ScratchCardDecisionController)).toBeDefined();
    expect(mod.get(ScratchApproversController)).toBeDefined();
    await mod.close();
  });

  it('role matrix: HO + Gifsy + MIS (MIS only with a grant — checked in the service); never SALES or GIFSY_STAFF; module-flag guard on both', () => {
    const want = ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER'];
    for (const n of ['list', 'export', 'preview', 'confirm']) expect(roles(ScratchApprovalsController.prototype, n)).toEqual(want);
    for (const n of ['approve', 'reject']) expect(roles(ScratchCardDecisionController.prototype, n)).toEqual(want);
    expect(guards(ScratchApprovalsController)).toContain(ScratchFeatureGuard);
    expect(guards(ScratchCardDecisionController)).toContain(ScratchFeatureGuard);
  });
});

describe('ScratchApprovalsService — refusals before any DB work', () => {
  // No approver grant exists ⇒ an MIS user is refused like any other read-only role (scratch-approvers.spec.ts has the grant cases).
  const prisma = {
    $transaction: jest.fn(),
    scratchCampaign: { findFirst: jest.fn() },
    scratchApproverGrant: { findFirst: jest.fn(async () => null) },
    user: { findFirst: jest.fn(async () => null) },
  } as unknown as PrismaService;
  const svc = new ScratchApprovalsService(prisma, {} as never);
  const u = (role: string, assumed?: boolean): JwtPayload => ({ sub: 'u1', role, clientId: 't1', phone: '', name: 'x', ...(assumed ? { assumed } : {}) }) as JwtPayload;

  it.each(['MIS_USER', 'SALES_ASM', 'SALES_ISR', 'GIFSY_STAFF'])('%s is refused (403)', async (role) => {
    await expect(svc.decideOne(u(role), 'c1', 'APPROVED', undefined)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.list(u(role), 'k1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an un-assumed Gifsy admin is refused', async () => {
    await expect(svc.decideOne(u('GIFSY_ADMIN'), 'c1', 'APPROVED', undefined)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a rejection without a remark is refused with a plain message', async () => {
    await expect(svc.decideOne(u('CLIENT_ADMIN'), 'c1', 'REJECTED', '  ')).rejects.toThrow(BadRequestException);
    await expect(svc.decideOne(u('CLIENT_ADMIN'), 'c1', 'REJECTED', undefined)).rejects.toThrow(/needs a remark/);
    expect((prisma.$transaction as jest.Mock)).not.toHaveBeenCalled();
  });

  it('import: no file / unreadable file is a 400 with the reason', async () => {
    (prisma.scratchCampaign.findFirst as jest.Mock).mockResolvedValue({ id: 'k1', code: 'DIW', name: 'D', settings: {} });
    await expect(svc.importPreview(u('CLIENT_ADMIN'), 'k1', undefined)).rejects.toThrow(/Choose the approvals Excel file/);
    await expect(
      svc.importPreview(u('CLIENT_ADMIN'), 'k1', { buffer: Buffer.from('nope'), originalname: 'x.xlsx' } as Express.Multer.File),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
