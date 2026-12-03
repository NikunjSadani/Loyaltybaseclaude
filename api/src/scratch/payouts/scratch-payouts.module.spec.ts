import { Global, Module, ForbiddenException, BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Msg91Service } from '../../notifications/msg91.service';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchPayoutsModule } from './scratch-payouts.module';
import { ScratchPayoutsService } from './scratch-payouts.service';
import { ScratchOutletMessagesService } from './scratch-outlet-messages.service';
import { ScratchPayoutFileController, ScratchPayoutsController } from './scratch-payouts.controller';
import { NoopScratchPayoutHook, ScratchPayoutHook, TDS_NOT_RECORDED_NOTE } from './scratch-payout-hook';
import { ScratchOffPortalRecorder } from '../tds/off-portal-recorder.service';

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: StorageService, useValue: {} },
    { provide: NotificationsService, useValue: {} },
    { provide: Msg91Service, useValue: {} },
  ],
  exports: [PrismaService, StorageService, NotificationsService, Msg91Service],
})
class FakeGlobals {}

const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as Record<string, object>)[name]) ?? [];
const guards = (cls: object): unknown[] => Reflect.getMetadata('__guards__', cls) ?? [];

describe('ScratchPayoutsModule (WP-B2)', () => {
  it('resolves its providers; the B5b hook point is bound to the 194R recorder', async () => {
    const mod = await Test.createTestingModule({ imports: [FakeGlobals, ScratchPayoutsModule] }).compile();
    expect(mod.get(ScratchPayoutsService)).toBeInstanceOf(ScratchPayoutsService);
    expect(mod.get(ScratchOutletMessagesService)).toBeInstanceOf(ScratchOutletMessagesService);
    expect(mod.get(ScratchPayoutHook)).toBeInstanceOf(ScratchOffPortalRecorder);
    expect(mod.get(ScratchPayoutsController)).toBeDefined();
    expect(mod.get(ScratchPayoutFileController)).toBeDefined();
    await mod.close();
  });

  it('role matrix: GIFSY_ADMIN only on every route (no HO, MIS, SALES, GIFSY_STAFF); module-flag guard on both controllers', () => {
    for (const n of ['overview', 'createExport', 'importPreview', 'importConfirm', 'importProgress', 'outlet', 'upiCorrection', 'unsent', 'sendNow']) {
      expect(roles(ScratchPayoutsController.prototype, n)).toEqual(['GIFSY_ADMIN']);
    }
    expect(roles(ScratchPayoutFileController.prototype, 'download')).toEqual(['GIFSY_ADMIN']);
    expect(guards(ScratchPayoutsController)).toContain(ScratchFeatureGuard);
    expect(guards(ScratchPayoutFileController)).toContain(ScratchFeatureGuard);
  });

  it('the no-op hook says loudly that 194R is not recorded yet', async () => {
    const h = new NoopScratchPayoutHook();
    expect(await h.previewNotes(null, { clientId: 't', campaign: { id: 'k', code: 'C' }, paid: [{ cardId: 'c', amountPaise: 1n }], returned: [] })).toEqual([TDS_NOT_RECORDED_NOTE]);
    expect(await h.previewNotes(null, { clientId: 't', campaign: { id: 'k', code: 'C' }, paid: [], returned: [] })).toEqual([]);
  });
});

describe('ScratchPayoutsService — refusals before any DB work', () => {
  const prisma = { $transaction: jest.fn(), scratchCampaign: { findFirst: jest.fn() } } as unknown as PrismaService;
  const svc = new ScratchPayoutsService(prisma, {} as never, new NoopScratchPayoutHook());
  const msgs = new ScratchOutletMessagesService(prisma, {} as never);
  const u = (role: string, assumed?: boolean): JwtPayload => ({ sub: 'u1', role, clientId: 't1', phone: '', name: 'x', ...(assumed ? { assumed } : {}) }) as JwtPayload;

  it.each(['CLIENT_ADMIN', 'MIS_USER', 'SALES_ASM', 'SALES_ISR', 'GIFSY_STAFF'])('%s is refused (403) on every action', async (role) => {
    await expect(svc.overview(u(role, true), 'k1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.createExport(u(role, true), 'k1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.importConfirm(u(role, true), 'k1', undefined, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.correctUpi(u(role, true), 'k1', 'o1', { newUpiId: 'a@b', reason: 'typo fix' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(msgs.sendNow(u(role, true), 'k1', 'm1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an un-assumed Gifsy admin is refused', async () => {
    await expect(svc.overview(u('GIFSY_ADMIN'), 'k1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('UPI correction: reason < 5 chars and a malformed UPI are refused before any write', async () => {
    await expect(svc.correctUpi(u('GIFSY_ADMIN', true), 'k1', 'o1', { newUpiId: 'shop@upi', reason: 'abc' })).rejects.toThrow(/at least 5 characters/);
    await expect(svc.correctUpi(u('GIFSY_ADMIN', true), 'k1', 'o1', { newUpiId: 'not a upi', reason: 'typo by outlet' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction as jest.Mock).not.toHaveBeenCalled();
  });

  it('import: no file / changed file is refused', async () => {
    await expect(svc.importPreview(u('GIFSY_ADMIN', true), 'k1', undefined)).rejects.toThrow();
    await expect(svc.importConfirm(u('GIFSY_ADMIN', true), 'k1', undefined, 'x')).rejects.toThrow(/Choose the payment result Excel file/);
  });
});
